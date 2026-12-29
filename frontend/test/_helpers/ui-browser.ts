// Real, disposable Chromium DOM. No Wails app, dev server, profile, credentials or network.
import {existsSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const browser = [
    process.env.UI_CHROMIUM,
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .filter(Boolean).flatMap(base => ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
            .map(name => join(base, name))),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p));

/** Bundle only the supplied entry and its imports. The callback runs in the browser without Node globals. */
export function inBrowser(t: TestContext, modules: string[],
    run: (api: any, check: (truthy: unknown, label: string) => void) => Promise<void>,
    css = '', fixtureHtml = '', opts: {strict?: boolean} = {}) {
    if (!browser) {
        if (process.env.CI || process.env.UI_CHROMIUM) assert.fail('Set UI_CHROMIUM to an installed Chromium executable');
        t.skip('No Chromium installed. Set UI_CHROMIUM to run the real-DOM test.');
        return;
    }
    const source = modules.map((spec, i) => 'import * as m' + i + ' from ' + JSON.stringify(spec) + ';').join('\n') +
        '\nconst run = ' + run.toString() + ';' +
        '\nconst check = (value, label) => { if (!value) throw new Error(label); };' +
        '\nconst report = text => document.body.replaceChildren(Object.assign(document.createElement("pre"), {textContent: text}));' +
        '\nrun(Object.assign({}, ' + modules.map((_, i) => 'm' + i).join(',') +
        '), check).then(() => report("UI_OK"), e => report(String(e.stack || e)));';
    // strict：把产物整体置为严格模式。esbuild 的 IIFE 默认是**非严格**的，而 ES 模块在
    // 真实浏览器里恒为严格——「给只读 getter 赋值」（如 `el.children.length = 0`）在非严格
    // 模式下静默失败、在严格模式下抛 TypeError。要守住这类只读写入必须显式打开它。
    const js = buildSync({stdin: {contents: source, resolveDir: root, loader: 'ts'}, write: false,
        platform: 'browser', bundle: true, loader: {'.css': 'empty'}, format: 'iife',
        banner: opts.strict ? {js: '"use strict";'} : undefined}).outputFiles[0].text;
    const parent = resolve(tmpdir());
    const dir = mkdtempSync(join(parent, 'datalens-ui-'));
    try {
        const doc = join(dir, 'index.html');
        writeFileSync(join(dir, 'test.js'), js);
        writeFileSync(doc, '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
            'content="default-src \'none\'; script-src \'self\'; style-src \'unsafe-inline\'"><style>' + css +
            '</style><body>' + fixtureHtml + '<script src="test.js"></script>');
        // 独立配置的冷启动和进程退出也计入墙钟时间；不放宽页面虚拟时间或吞掉超时。
        const output = execFileSync(browser, ['--headless', '--disable-background-networking', '--no-first-run',
            '--no-default-browser-check', '--disable-extensions', '--user-data-dir=' + join(dir, 'profile'),
            '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(doc).href],
            {timeout: 60_000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024});
        assert.ok(output.includes('<pre>UI_OK</pre>'), output.match(/<pre>([\s\S]*?)<\/pre>/)?.[1] || output.slice(-1200));
    } finally {
        assert.equal(dirname(resolve(dir)), parent);
        rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
    }
}
