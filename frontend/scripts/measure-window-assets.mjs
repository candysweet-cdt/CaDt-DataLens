// 生产 dist 的静态诊断与开发服的独立只读窗冒烟。每次新 profile，关闭网络缓存。
// node scripts/measure-window-assets.mjs [--dev]。原生交互耗时另见 measure-window-boot.mjs。
import {preview} from 'vite';
import {readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {attachPage,findBrowserExecutable,freePort,FRONTEND_ROOT,launchBrowser,startDevServer,tempProfileDir}
    from '../test/smoke/smoke-harness.mjs';

const dev = process.argv.includes('--dev');
const exe = findBrowserExecutable()?.path;
if (!exe) throw Error('找不到 Chromium，请设置 CADT_SMOKE_BROWSER');
const dist = join(FRONTEND_ROOT,'dist');
async function serve() {
    if (dev) return startDevServer();
    const port = await freePort();
    const server = await preview({root:FRONTEND_ROOT,preview:{host:'127.0.0.1',port,strictPort:true,open:false}});
    return {url:'http://127.0.0.1:'+port+'/',stop:()=>server.close()};
}

async function observe(page, path) {
    await page.cdp.send('Network.enable');
    await page.cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await page.navigate(server.url+path);
    await page.waitFor('document.readyState==="complete" && location.pathname==='+JSON.stringify('/'+path));
    if (dev) {
        await page.waitFor("!!window.__mockRt");
        if (path==='preview.html') await page.waitFor("document.querySelector('.preview-view-md')?.textContent.length");
        if (path==='diff.html') await page.waitFor("document.querySelector('.diff-window-summary')?.textContent.includes('文本')");
        if (path==='light-view.html') await page.waitFor("document.querySelector('.light-view-code')?.textContent.length");
        if (path==='debug-console.html') {
            await page.evaluate("window.__mockDebugEntries=[{lv:'info',msg:'export-probe',t:'12:34:56'}]");
            await page.waitFor("document.querySelector('.dbg-msg')?.textContent==='export-probe'");
            await page.evaluate("document.querySelector('.dbg-body').dispatchEvent(new MouseEvent('contextmenu',{clientX:innerWidth-1,clientY:innerHeight-1,bubbles:true}))");
            await page.waitFor(`(()=>{
                const menu=document.querySelector('.ctx-menu');
                if (!menu?.offsetHeight || !menu.querySelector('.mi-key')) return false;
                const rect=menu.getBoundingClientRect();
                return rect.right<=innerWidth && rect.bottom<=innerHeight && menu.innerText.includes('清空');
            })()`);
            await page.evaluate("document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
            await page.waitFor("!document.querySelector('.ctx-menu')");
            await page.click('.dbg-btn[data-act=export]');
            await page.waitFor("window.__mockWrites?.[window.__mockLastSavePath]?.includes('export-probe')");
            await page.waitFor("document.querySelectorAll('.dbg-console').length===1");
        }
        await page.evaluate("window.__mockRt.EventsEmit('settings-changed',{values:{theme:'light'}})");
        await page.waitFor("document.documentElement.dataset.theme==='light'");
        if (path==='debug-console.html') {
            await page.click('.dbg-btn[data-act=close]');
            await page.waitFor("window.__mockForceClosed===1");
        } else {
            await page.click('.aux-window-btn:last-child');
            await page.waitFor("window.__mockRt._calls.includes('close')");
        }
    } else if (path==='light-view.html') {
        await page.waitFor("document.querySelector('#view-start p')?.textContent.startsWith('查看窗启动失败')");
    }
    // 固定观察窗。没有 Wails 绑定，不能据此判断原生控制器是否已就绪。
    await sleep(1000);
    await page.cdp.send('HeapProfiler.collectGarbage');
    const heap = await page.cdp.send('Runtime.getHeapUsage');
    const stats = await page.evaluate(`({
        dom: document.querySelectorAll('*').length,
        resources: [...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')]
            .map(e=>({path:new URL(e.name).pathname,encoded:e.encodedBodySize,decoded:e.decodedBodySize}))
    })`);
    const total = key=>stats.resources.reduce((sum,e)=>sum+e[key],0);
    process.stdout.write(JSON.stringify({path,dev,heap:heap.usedSize,encoded:total('encoded'),decoded:total('decoded'),...stats})+'\n');
}

const server=await serve();
try {
    if(!dev) {
        const files=readdirSync(dist,{recursive:true,withFileTypes:true}).filter(f=>f.isFile());
        const bytes=files.reduce((n,f)=>n+statSync(join(f.parentPath,f.name)).size,0);
        process.stdout.write(JSON.stringify({files:files.length,bytes})+'\n');
    }
    const entries=['light-view.html','preview.html','diff.html','debug-console.html'];
    for (const path of dev?entries:['index.html','light-edit.html','settings.html',...entries]) {
        const profile=tempProfileDir('cadt-window-assets');
        let browser;
        try {
            browser=await launchBrowser({exe,url:'about:blank',profileDir:profile.path});
            const page=await attachPage(browser.target);
            try { await observe(page,path); }
            finally { page.close(); }
        } finally {
            browser?.offSignal();
            await browser?.stop();
            profile.cleanup();
        }
    }
} finally { await server.stop(); }
