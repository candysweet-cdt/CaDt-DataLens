// Standalone entry DEV probe. Uses only Vite mock backend, Chromium temp
// profile, and a synthetic memo. It never starts the native application.
import assert from 'node:assert/strict';
import {FRONTEND_ROOT,attachPage,findBrowserExecutable,launchBrowser,startDevServer,tempProfileDir} from './smoke-harness.mjs';

const browserPath=findBrowserExecutable();
assert.ok(browserPath);
const profile=tempProfileDir('cadt-memo-standalone-dev');
let server,browser,page;
try {
    server=await startDevServer({cwd:FRONTEND_ROOT});
    const url=new URL('/memo.html',server.url).href;
    browser=await launchBrowser({exe:browserPath.path,url,profileDir:profile.path});
    page=await attachPage(browser.target);
    await page.navigate(url);
    await page.waitFor('document.querySelector(".memo-quick-btn") && !document.querySelector("#view-start")',
        {timeoutMs:15000});
    const marker='synthetic-standalone-memo-prototype';
    const initial=await page.evaluate('({path:location.pathname,old:!!document.querySelector("#app"),' +
        'memoVisible:document.querySelector(".memo-root").getBoundingClientRect().height>0})');
    assert.deepEqual(initial,{path:'/memo.html',old:false,memoVisible:true});
    await page.evaluate('(() => {const button=[...document.querySelectorAll(".memo-quick-btn")].find(b=>b.textContent.trim()==="文本");' +
        'if(!button)throw Error("missing text");' +
        'button.dispatchEvent(new MouseEvent("mousedown",{button:0,bubbles:true,cancelable:true}));})()');
    await page.waitFor('document.querySelector(".memo-inline-edit")?.value === ""',{timeoutMs:5000});
    await page.cdp.send('Input.insertText',{text:marker});
    assert.equal(await page.evaluate('document.activeElement.value'),marker);
    await page.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true}))');
    await page.waitFor('Array.from(document.querySelectorAll(".memo-item-text")).some(t=>t.textContent.includes(' +
        JSON.stringify(marker)+'))',{timeoutMs:5000});
    await page.waitFor('(async()=>{const mock=await import("/src/dev/mock-backend.ts");' +
        'const note=await mock.mockBackend.MemoLoad("global","");return note.includes('+JSON.stringify(marker)+');})()',
        {timeoutMs:5000});
    const modules=await page.evaluate("performance.getEntriesByType('resource').map(e=>new URL(e.name).pathname)");
    const forbidden=modules.filter(name=>name==='/src/main.ts' || name.includes('/bridge/bridge-ui.') ||
        name.includes('/plugin/plugins.') || name.includes('/ai/ai-panel.'));
    assert.deepEqual(forbidden,[],'standalone loaded main or plugin bootstrap');
    await page.evaluate('document.querySelector(".memo-export-btn").dispatchEvent(' +
        'new MouseEvent("mousedown",{button:0,bubbles:true,cancelable:true}))');
    await page.waitFor('document.body.innerText.includes("插件转换暂不可用：尚未接通已验证的转换宿主")',
        {timeoutMs:5000});
    assert.ok(await page.evaluate('document.body.innerText.includes("导出 Word") && document.body.innerText.includes("导出 HTML")'));
    console.warn(JSON.stringify({path:initial.path,rendered:true,persistedByMock:true,legacyMainRequests:0,
        converter:'explicitly unavailable; no plugin executed',realWails:false}));
} catch (error) {
    if (page) {
        console.warn('DEV 测试页诊断',await page.evaluate('({path:location.pathname,title:document.title,' +
            'start:document.querySelector("#view-start")?.textContent?.trim(),' +
            'view:document.querySelector(".memo-root")?.className,' +
            'controls:[...document.querySelectorAll(".memo-quick-btn")].map(x=>x.textContent)})').catch(() => null));
    }
    throw error;
} finally {
    page?.close();
    if(browser){await browser.stop();browser.offSignal();}
    profile.cleanup();
    if(server)await server.stop();
}
