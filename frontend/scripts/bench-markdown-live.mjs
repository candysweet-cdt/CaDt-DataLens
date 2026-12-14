// node frontend/scripts/bench-markdown-live.mjs：本机 Chromium，无扩展、独立临时配置、无外部资源。
// 共享编辑入口 + Ace + Markdown 渲染及净化；真实排版，不含合成器绘制、系统输入法和 Wails I/O。
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const chrome = [
    process.env.UI_CHROMIUM,
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(base =>
        ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].map(name => join(base, name))),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p));
if (!chrome) throw new Error('Set UI_CHROMIUM to Chromium/Chrome/Edge');

function bench({createMarkdownRenderer, createEditorExportMenus, createEditorSplitPreview, normalizeLiveWhitespace}) {
    const editor = document.body.appendChild(document.createElement('div'));
    const ace = window.ace.edit(editor);
    ace.session.setUseWorker(false);
    const md = createMarkdownRenderer();
    const menus = createEditorExportMenus(md);
    const repeat = (n, f) => Array.from({length: n}, (_, i) => f(i));
    const check = (ok, detail) => { if (!ok) throw new Error(detail); };
    function sample(n, run, batch = 1) {
        const once = i => {
            const t = performance.now();
            for (let j = 0; j < batch; j++) run(i * batch + j);
            return (performance.now() - t) / batch;
        };
        once(0); once(1);
        const times = repeat(n, i => once(i + 2)).sort((a, b) => a - b);
        const at = p => Number(times[Math.ceil(p * n) - 1].toFixed(3));
        return {n, batch, median: at(.5), p95: at(.95)};
    }
    const count = 1000;
    const list = repeat(count, i => '- 行' + i + ' **索引' + i + '** 和 ' + String(i / 4)).join('\n');
    const table = '| 名称 | 数值 |\n|---|---:|\n' + repeat(count, i => '| 行' + i + ' | ' + i + ' |').join('\n');
    const sections = repeat(90, i => '## 第 ' + i + ' 节\n\n这是段落 **加粗** 和 [链接](./note.md) 以及 *强调*。\n\n' +
        '- 条目\n- 列表\n\n| 名称 | 数值 |\n|---|---:|\n| a | ' + i + ' |\n\n~~~js\nconst a = ' + i + ';\n~~~').join('\n\n');
    function spaceCase(text) {
        const tpl = document.createElement('template');
        tpl.innerHTML = menus.renderMarkdownBlocksHtml(text);
        const total = tpl.content.querySelector('ul,tbody').childNodes.length;
        const warmed = [];
        for (let i = 0; i < 11; i++) {
            const tree = tpl.content.cloneNode(true);
            const t = performance.now();
            normalizeLiveWhitespace(tree);
            if (i >= 2) warmed.push(performance.now() - t);
            check(tree.querySelector('ul,tbody').childNodes.length === count, 'whitespace count');
        }
        warmed.sort((a, b) => a - b);
        return {total, n: warmed.length, median: +warmed[4].toFixed(2), p95: +warmed.at(-1).toFixed(2)};
    }
    function scenario(text, longList, pos = -1) {
        const pane = document.body.appendChild(document.createElement('section'));
        pane.className = 'jsoneditor-pane active';
        pane.style.cssText = 'position:relative;display:block;width:680px;height:460px';
        ace.setValue(text, -1);
        ace.session.getUndoManager().reset();
        const doc = {pane, path: 'D:/demo/note.md', format: {id: 'markdown', preview: true}, bases: {},
            editor: {aceEditor: ace, getText: () => ace.getValue(), setMode() {}}};
        let renders = 0;
        const host = createEditorSplitPreview({...md, ...menus, file: doc, settings: {}, backend: {},
            renderMarkdownBlocksHtml(value) { renders++; return menus.renderMarkdownBlocksHtml(value); },
            applyReadOnlyToDoc() {}, updateStatus() {}, updateSearchState() {},
            flash(msg) { throw new Error(msg); }, renderMermaidBlocks() {}, resolveMarkdownImages() {}});
        const mount = sample(7, () => {
            if (doc.markdownLive) host.hideMarkdownPreview(doc);
            host.enterMarkdownPreview(doc, 'md-live');
            check(doc.markdownLive && doc.previewBody.offsetWidth && document.activeElement === doc.previewBody, 'mount');
        });
        const body = doc.previewBody;
        const scroller = doc.previewScroll;
        check(scroller.scrollHeight > scroller.clientHeight, 'scroll height');
        const counts = {lines: text.split('\n').length, units: text.length, nodes: body.querySelectorAll('*').length};
        renders = 0;
        const block = [...body.querySelectorAll(longList ? 'li' : 'p')].at(pos);
        block.click();
        const first = [...block.childNodes].find(n => n.nodeType === 3 && n.length > 2);
        check(first && first.nodeType === 3, 'first text node');
        const sel = document.getSelection();
        function move(i) {
            sel.collapse(first, 1 + i % 2);
            document.dispatchEvent(new Event('selectionchange'));
        }
        const selection = sample(25, move, 5);
        const scroll = sample(25, i => {
            scroller.scrollTop = (i * 41) % scroller.scrollHeight;
            scroller.dispatchEvent(new Event('scroll'));
            void scroller.scrollTop;
        }, 10);
        move(0);
        const insertAt = doc.markdownLive.currentSpan().start;
        let inserted = '';
        const typing = sample(21, () => {
            document.activeElement.dispatchEvent(new InputEvent('beforeinput',
                {bubbles: true, cancelable: true, inputType: 'insertText', data: '字'}));
            inserted += '字';
            void scroller.scrollHeight;
        });
        check(ace.getValue() === text.slice(0, insertAt) + inserted + text.slice(insertAt), 'typed source');
        check(doc.markdownLive.currentSpan().start === insertAt + inserted.length, 'typed caret');
        check(renders === 0, 'unexpected full render: ' + renders);
        host.hideMarkdownPreview(doc);
        pane.remove();
        sel.removeAllRanges();
        return {counts, mount, selection, scroll, typing, fullRendersDuringInteraction: renders};
    }
    const results = {unit: 'ms', listWhitespace: spaceCase(list), tableWhitespace: spaceCase(table),
        mixed: scenario(sections, false), list: scenario(list, true), middle: scenario(list, true, 500)};
    ace.destroy();
    return results;
}

const source = [
    'import "./public/vendor/jsoneditor.min.js";',
    'import {createMarkdownRenderer} from "./src/core/render/markdown.ts";',
    'import {createEditorExportMenus} from "./src/editor/menus/editor-export-menus.ts";',
    'import {createEditorSplitPreview} from "./src/editor/views/editor-split-preview.ts";',
    'import {normalizeLiveWhitespace} from "./src/editor/views/markdown-live-dom.ts";',
    'const bench = ' + bench.toString() + ';',
    'const out = document.createElement("pre");',
    'try {out.textContent = JSON.stringify(bench({createMarkdownRenderer, createEditorExportMenus, createEditorSplitPreview, normalizeLiveWhitespace}));}' +
        'catch(e){out.textContent = JSON.stringify({error: String(e.stack || e)});}',
    'document.body.replaceChildren(out);',
].join('\n');
const bundled = buildSync({stdin: {contents: source, resolveDir: root}, bundle: true, platform: 'browser',
    loader: {'.css': 'empty'}, format: 'iife', logOverride: {'commonjs-variable-in-esm': 'silent'}, write: false}).outputFiles[0].text;

const parent = resolve(tmpdir());
const dir = mkdtempSync(join(parent, 'datalens-md-bench-'));
try {
    const html = join(dir, 'bench.html');
    const css = readFileSync(join(root, 'src/styles/app.css'), 'utf8');
    writeFileSync(join(dir, 'bench.js'), bundled);
    writeFileSync(html, '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
        'content="default-src \'none\'; script-src \'self\'; style-src \'unsafe-inline\'"><style>' + css +
        '</style><body><script src="bench.js"></script>');
    const output = execFileSync(chrome, ['--headless', '--disable-background-networking', '--no-first-run',
        '--no-default-browser-check', '--disable-extensions', '--user-data-dir=' + join(dir, 'profile'),
        '--dump-dom', pathToFileURL(html).href],
        {timeout: 90000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024});
    const raw = output.match(/<pre>(\{[^\r\n]+\})<\/pre>/)?.[1];
    if (!raw) throw new Error('Benchmark did not complete');
    const report = JSON.parse(raw);
    if (report.error) throw new Error(report.error);
    console.error(JSON.stringify(report, null, 2));
} finally {
    if (dirname(resolve(dir)) !== parent || !dir.startsWith(join(parent, 'datalens-md-bench-'))) throw new Error('temp path');
    rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
}
