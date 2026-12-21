// Standalone memo image-paste and external-update fixture (synthetic data only).
// Run: node test/smoke/memo-paste-external-fixture.mjs
import assert from 'node:assert/strict';
import {FRONTEND_ROOT, attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir} from './smoke-harness.mjs';
const browserInfo = findBrowserExecutable();
assert.ok(browserInfo, 'Chromium required');
const profile = tempProfileDir('cadt-synthetic-memo-paste');
let server, browser, page;
try {
    server = await startDevServer({cwd: FRONTEND_ROOT});
    browser = await launchBrowser({exe: browserInfo.path, url: server.url + '?jsonl', profileDir: profile.path});
    page = await attachPage(browser.target);
    await page.navigate(server.url + '?jsonl');
    await page.waitFor('document.body && !document.documentElement.classList.contains("app-booting")', {timeoutMs: 20000});
    const result = await page.evaluate(`(async () => {
      const {createBridgeMemoView} = await import('/src/bridge/memo/bridge-memo-view.ts');
      const {defaultMemoData, addItem} = await import('/src/bridge/memo/memo-model.ts');
      const {prepareImagePayload} = await import('/src/core/image/encode.ts');
      const host = document.createElement('main'); document.body.append(host);
      let doc = addItem(defaultMemoData(),'','seed-text').doc;
      doc.blocks[0].items[0].id = 'it-synthetic';
      let saved = JSON.stringify(doc), externalLoad = saved;
      const images = [], flashes = []; let loads = 0;
      const backend = {
        MemoLeaseAcquire:async()=>({acquired:true}),
        MemoLeaseRelease:async()=>({}),
        MemoLoad:async()=>{loads++;return JSON.stringify({data:externalLoad,mtimeMs:1});},
        MemoSave:async(s,w,value)=>{ externalLoad=value; saved=value; return {ok:true,mtimeMs:2}; },
        MemoSaveImage:async(scope,ws,dataUrl)=>{ images.push({scope,ws,dataUrl}); return 'img/pasted-1.png'; },
        ReadImageAsDataURL:async()=>'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4ZkAAAAASUVORK5CYII=',
      };
      const bridge = createBridgeMemoView({standaloneMemo:true,backend,flash:(m,e)=>flashes.push([String(m),!!e]),workspaceFolder:'D:/synthetic-ws',prepareImagePayload,
        initialScope:()=> 'workspace',els:{tabsHost:host,editor:host},docs:[],ctxMenu:{open(){}},settings:{}});
      bridge.createMemoView({memo:true});
      const wait=async(fn)=>{ for(let i=0;i<250;i++){ const v=await fn(); if(v) return v; await new Promise(r=>setTimeout(r,20)); } throw Error('fixture timeout'); };
      await wait(()=>host.querySelector('.memo-item-text'));
      host.querySelector('.memo-item-text').click();
      await wait(()=>host.querySelector('.memo-inline-edit'));
      const canvas=document.createElement('canvas'); canvas.width=1; canvas.height=1;
      const blob=await new Promise(r=>canvas.toBlob(r,'image/png'));
      const dt=new DataTransfer(); dt.items.add(new File([blob],'synthetic.png',{type:'image/png'}));
      const ev=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}); if(!ev.clipboardData) Object.defineProperty(ev,'clipboardData',{value:dt}); host.querySelector('.memo-root').dispatchEvent(ev);
      await wait(()=>images.length===1);
      await bridge.memoApi.flushAll();
      await wait(()=>JSON.parse(saved).blocks[0].items[0].images?.length===1);
      const pastedImage=JSON.parse(saved).blocks[0].items[0].images[0];
      const external=JSON.parse(saved); external.blocks[0].items[0].text='external-update-text';
      external.updatedAt=Date.now(); externalLoad=JSON.stringify(external);
      bridge.memoOnWorkspaceEvent({paths:['/.cadt/memo/memo.json']});
      await wait(()=>host.textContent.includes('external-update-text'));
      return {flashes,items:dt.items?.length,scope:images[0].scope,workspace:images[0].ws,dataPrefix:images[0].dataUrl.slice(0,22),
        pastedImage,backedUpImage:images.length,loads,
        viewExternal:host.textContent.includes('external-update-text'),
        savedStillHasPasted:JSON.parse(saved).blocks[0].items[0].images?.length===1};
    })()`);
    assert.equal(result.scope, 'workspace');
    assert.equal(result.workspace, 'D:/synthetic-ws');
    assert.ok(result.dataPrefix.startsWith('data:image/png;base64,'), result.dataPrefix);
    assert.ok(result.pastedImage && /pasted-1\.png$/.test(result.pastedImage), JSON.stringify(result));
    assert.equal(result.backedUpImage, 1);
    assert.equal(result.viewExternal, true);
    assert.ok(result.loads >= 2, '重新载入外部版本');
    assert.equal(result.savedStillHasPasted, true, '外部重载不反向写盘');
    console.warn(JSON.stringify({fixture:'memo-paste-external',result}));
} finally {
    page?.close(); if(browser){await browser.stop(); browser.offSignal();}
    profile.cleanup(); if(server) await server.stop();
}
