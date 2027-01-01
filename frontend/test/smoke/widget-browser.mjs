// node test/smoke/widget-browser.mjs. Builds a private fixture in a fresh OS temp dir.
// Only synthetic data; loopback-only, blank Chrome profile, no external requests.
import {build} from 'vite';
import {findBrowserExecutable, launchBrowser, attachPage} from './smoke-harness.mjs';
import {mkdtemp, mkdir, copyFile, writeFile, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, extname} from 'node:path';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = await realpath(tmpdir());
const base = await mkdtemp(join(temp, 'cadt-widget-smoke-'));
async function cleanup() {
    // Remove only the newly allocated, private fixture folder, never a supplied path.
    if (dirname(base) !== temp || !/^cadt-widget-smoke-[a-zA-Z0-9]{6}$/.test(basename(base)) ||
        await realpath(base) !== base) throw new Error('Unexpected fixture location');
    await rm(base, {recursive:true, maxRetries:8, retryDelay:150});
}
const site = join(base, 'site');
console.log('Fixture:',base);
await build({root, configFile:false, publicDir:false, logLevel:'error', build:{
    outDir:site, emptyOutDir:false, cssCodeSplit:false,
    rollupOptions:{input:join(root,'test/smoke/widget-fixture.mjs'),
        output:{entryFileNames:'entry.js',assetFileNames:'[name][extname]'}},
}});
for (const path of ['three/three.module.min.js','echarts/echarts.min.js','mermaid/mermaid.min.js']) {
    await mkdir(join(site,'vendor',path.split('/')[0]), {recursive:true});
    await copyFile(join(root,'public/vendor',path),join(site,'vendor',path));
}
// 主题变量定义在 html 上（活卡的主题样式读的是 documentElement 的计算样式）；--accent 故意写成变量链，
// 卡里拿到具体色值才说明变量已展开。
await writeFile(join(site,'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css">' +
    '<style>html{--text:#202020;--panel2:#fff;--border:#aaa;--accent:var(--deep-accent);--deep-accent:#345bba;--panel:#eee;--muted:#666}' +
    'body{width:640px}.model-view-stage{width:620px;height:310px}</style></head><body' + (process.argv.includes('--native') ? ' data-native="yes"' : '') + '><script type="module" src="/entry.js"></script></body></html>');
if (process.argv.includes('--native')) {
    const {runNative} = await import('./widget-wails.mjs');
    try { await runNative(root,base); }
    finally { await cleanup(); }
    process.exit(0);
}
// /PRERENDER-* 是「本不该有」的请求的回环落点，只计数不回内容；/__hits 把计数交给夹具页核对。
const hits = {};
const server = createServer(async (req,res) => {
    const pathname = new URL(req.url, 'http://fixture').pathname;
    if (pathname === '/__hits') {
        res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(hits));
        return;
    }
    if (pathname.startsWith('/PRERENDER-')) {
        hits[pathname.slice(1)] = (hits[pathname.slice(1)] || 0) + 1;
        res.writeHead(204).end();
        return;
    }
    const file = req.url.split('?')[0].slice(1) || 'index.html';
    if (!/^[a-zA-Z0-9_./-]+$/.test(file) || file.includes('..')) return res.writeHead(400).end();
    try {
        const bytes = await readFile(join(site,file));
        res.setHeader('Content-Type', {'.js':'text/javascript','.css':'text/css','.html':'text/html'}[extname(file)] || 'application/octet-stream');
        res.end(bytes);
    } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0,'127.0.0.1',r));
// 夹具页把需要「真实鼠标按键」的位置放进 window.pendingClick（左键）/ window.pendingRight（右键）：脚本模拟的
// 事件 isTrusted 为 false，只有经浏览器输入管线派发的才算。派发完清掉并放行夹具页等待的 Promise。
async function serveClicks(page) {
    for (;;) {
        await page.waitFor('!!window.fixture || window.fixtureErrors?.length>0 || !!window.pendingClick || !!window.pendingRight', {timeoutMs:50000});
        const left = await page.evaluate('window.pendingClick || null');
        const right = left ? null : await page.evaluate('window.pendingRight || null');
        if (!left && !right) return;
        const point = left || right, button = left ? 'left' : 'right';
        await page.cdp.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:point.x, y:point.y});
        await page.cdp.send('Input.dispatchMouseEvent', {type:'mousePressed', x:point.x, y:point.y, button, clickCount:1});
        await page.cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased', x:point.x, y:point.y, button, clickCount:1});
        await page.evaluate(left ? 'window.pendingClick = null; window.pendingClickResolve(); true'
            : 'window.pendingRight = null; window.pendingRightResolve(); true');
    }
}
async function check(search, i) {
    const exe = findBrowserExecutable();
    if (!exe) throw new Error('Chrome or Edge required; set CADT_SMOKE_BROWSER');
    const browser = await launchBrowser({exe:exe.path, url:'about:blank', profileDir:join(base,'profile-'+i)});
    let page;
    try {
        page = await attachPage(browser.target);
        const url = 'http://127.0.0.1:' + server.address().port;
        await page.cdp.send('Emulation.setDeviceMetricsOverride', {
            width:870, height:880, deviceScaleFactor:i === 1 ? 3 : 1, mobile:false,
        });
        await page.addInitScript("window.fixtureErrors=[]; addEventListener('error',e=>fixtureErrors.push(e.message)); addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)))");
        await page.navigate(url+'/'+search);
        await serveClicks(page);
        const errors = await page.evaluate("window.fixtureErrors.concat(performance.getEntriesByType('resource').filter(r=>/^https?:/.test(r.name) && new URL(r.name).origin!==location.origin).map(r=>r.name))");
        const result = await page.evaluate('window.fixture');
        console.log(i,JSON.stringify(result));
        if (!result?.ok || errors.length) throw new Error(errors.join(';') || result.error);
    } finally {
        page?.close();
        await browser.stop();
        browser.offSignal();
    }
}
try {
    const runs = await Promise.allSettled(['','?dual','?cold'].map(check));
    for (const r of runs) if (r.status === 'rejected') throw r.reason;
} finally {
    server.close();
    await cleanup();
}
