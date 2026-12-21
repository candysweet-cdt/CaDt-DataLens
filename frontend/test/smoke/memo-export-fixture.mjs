// Standalone memo built-in format export fixture (synthetic data only; no OS dialogs).
// Run: node test/smoke/memo-export-fixture.mjs
// Covers Markdown/HTML/Word built-in exports, save choice, cancel, overwrite reuse and
// the explicit "plugin converters unavailable" menu entry without loading plugin code.
import assert from 'node:assert/strict';
import {FRONTEND_ROOT, attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir} from './smoke-harness.mjs';
const browserInfo = findBrowserExecutable();
assert.ok(browserInfo, 'Chromium required');
const profile = tempProfileDir('cadt-synthetic-memo-export');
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
      const host = document.createElement('main'); document.body.append(host);
      let saved = JSON.stringify(addItem(defaultMemoData(),'','seed-text').doc);
      const files = new Map();
      const dialogNames = [], checks = [];
      let choices = [];
      const backend = {
        MemoLeaseAcquire:async()=>({acquired:true}),
        MemoLeaseRelease:async()=>({}),
        MemoLoad:async()=>JSON.stringify({data:saved,mtimeMs:1}),
        MemoSave:async(s,w,value)=>{ saved=value; return {ok:true,mtimeMs:2}; },
        SaveFileDialog:async(name)=>{ dialogNames.push(name); const next=choices.shift(); if(next instanceof Error) throw next; return next ?? ''; },
        SaveFileChecked:async(path,content,eol,bom,enc)=>{ checks.push(path); files.set(path,{kind:'text',content,eol,bom,enc}); return true; },
        SaveDataURL:async(path,dataUrl)=>{ files.set(path,{kind:'binary',dataUrl}); return path; },
      };
      const menus = [];
      const bridge = createBridgeMemoView({standaloneMemo:true,backend,flash:()=>{},workspaceFolder:'D:/synthetic-ws',
        initialScope:()=> 'workspace',els:{tabsHost:host,editor:host},docs:[],
        ctxMenu:{open(items){menus.push(items);}},
        memoConverters:{list:()=>[],unavailable:()=> '插件转换暂不可用：尚未接通已验证的转换宿主'},
        settings:{}});
      bridge.createMemoView({memo:true});
      const wait=async(fn)=>{ for(let i=0;i<200;i++){ const v=await fn(); if(v) return v; await new Promise(r=>setTimeout(r,20)); } throw Error('fixture timeout'); };
      await wait(()=>host.querySelector('.memo-item-text'));
      const openMenu=async()=>{
        const before=menus.length;
        host.querySelector('.memo-export-btn').dispatchEvent(new MouseEvent('mousedown',{button:0,bubbles:true,cancelable:true}));
        await wait(()=>menus.length>before);
        return menus.at(-1);
      };
      const runItem=async(items,prefix,choice)=>{
        const item=items.find(i=>String(i.label||'').startsWith(prefix));
        if(!item) throw Error('missing menu '+prefix);
        choices=[choice]; await item.action();
      };
      let menu=await openMenu();
      const labels=menu.map(i=>String(i.label||''));
      const unavailable=menu.find(i=>String(i.label||'').includes('插件转换暂不可用'));
      await runItem(menu,'导出 Markdown','D:/approved/note.md');
      await wait(()=>files.has('D:/approved/note.md'));
      const md=files.get('D:/approved/note.md');
      const mdDialog=dialogNames.at(-1);
      await runItem(menu,'导出 HTML','D:/approved/note.html');
      await wait(()=>files.has('D:/approved/note.html'));
      const html=files.get('D:/approved/note.html');
      const htmlDialog=dialogNames.at(-1);
      await runItem(menu,'导出 Word','D:/approved/note.docx');
      await wait(()=>files.has('D:/approved/note.docx'));
      const docx=files.get('D:/approved/note.docx');
      const docxDialog=dialogNames.at(-1);
      const checksBeforeCancel=checks.length;
      await runItem(menu,'导出 Markdown','');
      await new Promise(r=>setTimeout(r,80));
      const afterCancelChecks=checks.length;
      await runItem(menu,'导出 Markdown',new Error('user cancelled dialog'));
      await new Promise(r=>setTimeout(r,80));
      const afterRejectChecks=checks.length;
      // Edit then re-export to the same path to verify overwrite reuse.
      host.querySelector('.memo-item-text').click();
      const edit=await wait(()=>host.querySelector('.memo-inline-edit'));
      edit.value='overwrite-text'; edit.dispatchEvent(new Event('input',{bubbles:true}));
      edit.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
      await runItem(menu,'导出 Markdown','D:/approved/note.md');
      await wait(()=>String(files.get('D:/approved/note.md').content).includes('overwrite-text'));
      const mdOverwritten=files.get('D:/approved/note.md');
      const zipHead=docx.kind==='binary'?atob(docx.dataUrl.split('base64,')[1]).slice(0,4):'';
      return {labels,unavailableDisabled:unavailable?.disabled===true,
        mdDialog,mdText:md.content,htmlDialog,htmlText:html.content,
        docxDialog,docxPrefix:docx.kind==='binary'?docx.dataUrl.slice(0,100):'',zipHead,
        checksBeforeCancel,afterCancelChecks,afterRejectChecks,
        overwriteSamePath:String(mdOverwritten.content).includes('overwrite-text')&&mdOverwritten.content!==md.content,
        fileCount:files.size};
    })()`);
    assert.ok(result.labels.some(label => label.startsWith('导出 Markdown')));
    assert.ok(result.labels.some(label => label.startsWith('导出 HTML')));
    assert.ok(result.labels.some(label => label.startsWith('导出 Word')));
    assert.equal(result.unavailableDisabled, true);
    assert.equal(result.mdDialog, '便签-工作区.md');
    assert.ok(result.mdText.includes('seed-text'));
    assert.equal(result.htmlDialog, '便签-工作区.html');
    assert.ok(/<html/i.test(result.htmlText) && result.htmlText.includes('seed-text'));
    assert.equal(result.docxDialog, '便签-工作区.docx');
    assert.ok(result.docxPrefix.startsWith('data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,'));
    assert.equal(result.zipHead, 'PK\u0003\u0004');
    assert.equal(result.afterCancelChecks, result.checksBeforeCancel);
    assert.equal(result.afterRejectChecks, result.checksBeforeCancel);
    assert.equal(result.overwriteSamePath, true);
    assert.equal(result.fileCount, 3);
    console.warn(JSON.stringify({fixture:'memo-export',result}));
} finally {
    page?.close(); if(browser){await browser.stop(); browser.offSignal();}
    profile.cleanup(); if(server) await server.stop();
}
