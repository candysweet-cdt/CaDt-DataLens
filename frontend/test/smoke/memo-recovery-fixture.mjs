// Standalone memo refusal/abort recovery fixture (synthetic data only).
// Run: node test/smoke/memo-recovery-fixture.mjs
// Exercises the real memo view + store + lease with memo-close-review/memo-close-abort:
// refused flush keeps draft/window, abort thaws input, edit works again, retry persists.
import assert from 'node:assert/strict';
import {FRONTEND_ROOT, attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir} from './smoke-harness.mjs';
const browserInfo = findBrowserExecutable();
assert.ok(browserInfo, 'Chromium required');
const profile = tempProfileDir('cadt-synthetic-memo-abort');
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
      const {installMemoCloseReview} = await import('/src/core/window/memo-close-review.ts');
      const host = document.createElement('main'); document.body.append(host);
      let saved = JSON.stringify(addItem(defaultMemoData(),'','seed').doc), writes=0, releases=0, rejectDisk=true;
      const backend = {
        MemoLeaseAcquire:async()=>({acquired:true}),
        MemoLeaseRelease:async()=>{releases++},
        MemoLoad:async()=>JSON.stringify({data:saved,mtimeMs:1}),
        MemoSave:async(s,w,doc)=>{ writes++; if(rejectDisk) return {ok:false,error:'synthetic disk full'}; saved=doc; return {ok:true,mtimeMs:2}; },
      };
      const bridge = createBridgeMemoView({standaloneMemo:true,backend,flash:()=>{},workspaceFolder:'D:/synthetic-p4',
        initialScope:()=> 'workspace',els:{tabsHost:host,editor:host},docs:[],ctxMenu:{open(){}},settings:{}});
      bridge.createMemoView({memo:true});
      const wait=async(fn)=>{ for(let i=0;i<200;i++){ const v=fn(); if(v) return v; await new Promise(r=>setTimeout(r,20)); } throw Error('fixture timeout'); };
      await wait(()=>host.querySelector('.memo-item-text'));
      const type=async(text)=>{
        host.querySelector('.memo-item-text').click();
        const edit=await wait(()=>host.querySelector('.memo-inline-edit'));
        edit.value=text; edit.dispatchEvent(new Event('input',{bubbles:true}));
        edit.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
      };
      const handlers=new Map();
      const votes=[], notices=[];
      installMemoCloseReview({events:{onWindow:(name,fn)=>{handlers.set(name,fn);return ()=>{};}},
        port:async()=>bridge.memoApi, vote:async(id,status)=>{votes.push(id+':'+status);return true;},
        notify:(message,discard)=>notices.push({message:stringify(message),hasDiscard:typeof discard==='function'})});
      const stringify=v=>String(v);
      await type('aborted-last-keystroke');
      await handlers.get('memo-close-review')({id:'1',canDiscard:true});
      const afterFail={votes:[...votes],inert:host.querySelector('.memo-root').inert,releases,writes,saved:saved};
      await handlers.get('memo-close-abort')('1');
      const afterAbort={votes:[...votes],inert:host.querySelector('.memo-root').inert,notices:[...notices]};
      rejectDisk=false;
      await type('retry-after-abort');
      await handlers.get('memo-close-review')({id:'2',canDiscard:true});
      const afterRetry={votes:[...votes],inert:host.querySelector('.memo-root').inert,releases,writes,
        readBack:JSON.parse(saved).blocks[0].items[0].text};
      return {afterFail,afterAbort,afterRetry};
    })()`);
    assert.equal(result.afterFail.votes[0], '1:failed');
    assert.equal(result.afterFail.inert, false, '拒写后窗口必须恢复可编辑');
    assert.equal(result.afterFail.releases, 0, '拒写不得释放写租约');
    assert.ok(!result.afterFail.saved.includes('aborted-last-keystroke'), '拒写不得虚报落盘');
    assert.equal(result.afterAbort.inert, false);
    assert.match(result.afterAbort.notices[0].message, /未关闭/);
    assert.equal(result.afterAbort.notices[0].hasDiscard, true);
    assert.equal(result.afterRetry.votes.at(-1), '2:saved');
    assert.equal(result.afterRetry.inert, true);
    assert.equal(result.afterRetry.releases, 1, '成功结算后才让出写租约');
    assert.equal(result.afterRetry.readBack, 'retry-after-abort');
    console.warn(JSON.stringify({fixture:'memo-abort-recovery',result}));
} finally {
    page?.close(); if(browser){await browser.stop(); browser.offSignal();}
    profile.cleanup(); if(server) await server.stop();
}
