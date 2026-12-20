// Standalone functional regression (synthetic memo only). Run: node test/smoke/memo-close-probe.mjs
import assert from 'node:assert/strict';
import {FRONTEND_ROOT, attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir} from './smoke-harness.mjs';
const browserInfo = findBrowserExecutable();
assert.ok(browserInfo, 'Chromium required');
const profile = tempProfileDir('cadt-synthetic-memo-p4');
let server, browser, page;
try {
    server = await startDevServer({cwd: FRONTEND_ROOT});
    browser = await launchBrowser({exe: browserInfo.path, url: server.url + '?jsonl', profileDir: profile.path});
    page = await attachPage(browser.target);
    await page.navigate(server.url + '?jsonl');
    await page.waitFor('document.body && !document.documentElement.classList.contains("app-booting")', {timeoutMs:20000});
    const result = await page.evaluate(`(async () => {
      const {createBridgeMemoView} = await import('/src/bridge/memo/bridge-memo-view.ts');
      const {defaultMemoData, addItem} = await import('/src/bridge/memo/memo-model.ts');
      const host = document.createElement('main'); document.body.append(host);
      let saved = JSON.stringify(addItem(defaultMemoData(),'','seed').doc), writes=0, releases=0;
      let rejectDisk=true, unblock, markSent;
      const sent = new Promise(r => markSent=r);
      const backend = {
        MemoLeaseAcquire:async()=>({acquired:true}),
        MemoLeaseRelease:async()=>{releases++},
        MemoLoad:async()=>JSON.stringify({data:saved,mtimeMs:1}),
        MemoSave:async(s,w,doc)=>{ writes++;
          if(rejectDisk) return {ok:false,error:'synthetic disk full'};
          markSent(); await new Promise(r=>unblock=r); saved=doc; return {ok:true,mtimeMs:2};
        }
      };
      const bridge = createBridgeMemoView({standaloneMemo:true,backend,flash:()=>{},workspaceFolder:'D:/synthetic-p4',
        initialScope:()=> 'workspace',els:{tabsHost:host,editor:host},docs:[],ctxMenu:{open(){}},settings:{}});
      bridge.createMemoView({memo:true});
      for(let i=0; i<150 && !host.querySelector('.memo-item-text');i++) await new Promise(r=>setTimeout(r,20));
      const text = host.querySelector('.memo-item-text');
      text.click();
      const edit = host.querySelector('.memo-inline-edit');
      edit.value = 'synthetic-last-keystroke'; edit.dispatchEvent(new Event('input',{bubbles:true}));
      let failed=false;
      try { await bridge.memoApi.prepareClose('close'); } catch(e) {failed=String(e).includes('synthetic disk full')}
      const kept = !host.querySelector('.memo-root').inert && releases===0 && !saved.includes('synthetic-last-keystroke');
      rejectDisk=false;
      const a=bridge.memoApi.prepareClose('close'), b=bridge.memoApi.prepareClose('quit');
      await sent;
      const frozen=host.querySelector('.memo-root').inert, early=releases;
      unblock(); await Promise.all([a,b]);
      return {failed,kept,same:a===b,frozen,early,writes,releases,readBack:JSON.parse(saved).blocks[0].items[0].text};
    })()`);
    assert.deepEqual(result,{failed:true,kept:true,same:true,frozen:true,early:0,writes:2,releases:1,readBack:'synthetic-last-keystroke'});
    console.warn('PASS: real memo view; final keystroke, failure retains window/lease, retry, in-flight and idempotent settlement');
} finally {
    page?.close(); if(browser){await browser.stop(); browser.offSignal();}
    profile.cleanup(); if(server) await server.stop();
}
