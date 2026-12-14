// Run from frontend: node test/ai/steward/browser.mjs. Entirely synthetic:
// two empty windows, a temporary Go ledger, mocked tools and model, no login.
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {mkdtempSync,existsSync,unlinkSync,rmdirSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {startDevServer} from '../../smoke/smoke-harness.mjs';

const frontend=fileURLToPath(new URL('../../../',import.meta.url));
const root=resolve(frontend,'..');
const tmp=mkdtempSync(join(tmpdir(),'steward-ui-'));
const exe=join(tmp,process.platform==='win32'?'steward.fixture.exe':'steward.fixture');
const errors=[];
let child,browser,seq=0;
const waiting=new Map();
const env={...process.env,GOWORK:'off',GOPROXY:'off',CADT_STEWARD_FIXTURE:'local-ui-test'};
const css=p=>readFileSync(join(frontend,'src/styles',p),'utf8');
const themes=JSON.parse(readFileSync(join(frontend,'src/core/theme/themes.json'),'utf8')).uiThemes;
const bootstrap=`
import {createSteward} from './src/ai/steward/panel.ts';
import {connectStewardTab} from './src/ai/steward/entry.ts';
import {createStewardTabs} from './src/bridge/views/bridge-steward-view.ts';
import {overlayStack} from './src/core/ui/overlay-stack.ts';
overlayStack.install(window);
const panel=document.querySelector('#ai-panel');
const docs=[];
const tabs=document.querySelector('#sample');
const editor={
  addDocToFocusedGroup(){},renderTabs(){},groupOfDoc(){return {id:'main',docIds:docs.map(d=>d.id)}},
  splitDocToGroup(){return {ok:false}},moveDocToGroup(){return {ok:false}},
  activateDoc(doc){if(!doc.pane)port.create(doc)},
};
const port=createStewardTabs({docs,tabs,editor});
connectStewardTab(port);
window.tabCount=()=>docs.filter(d=>d.steward).length;
window.closeDot=()=>{const i=docs.findIndex(d=>d.steward);const d=docs.splice(i,1)[0];d.tabUnmount();d.pane.remove()};
window.tickDot=()=>document.dispatchEvent(new Event('visibilitychange'));
let open=0;
window.numOpened=()=>open;
window.called=[];
const steward=createSteward({
 panel, backend:{
    StewardCommand:window.requestFixture,OpenFolderDialog:async()=> 'sample-a',
    BrowserState:async id=>({id}),
 },
 getWindowWorkspaceForScope:()=> 'D:/unrelated',
 toolsForScope:()=>[{name:'read_file',description:'mock',parameters:{type:'object'}},{name:'browser_snapshot',description:'mock',parameters:{type:'object'}}],
 executeTool:async(name,args,ctx)=>{
    if(ctx.session.workspace==='D:/unrelated'||ctx.session.scope!=='read')throw new Error('bad execution');
    window.called.push(name);
    return 'synthetic report';
 },
 decideApproval:()=>{throw new Error('unexpected approval')},cancelPendingApprovals:()=>{},
 runHostAppAction:async(action,params)=>{
    if(action!=='open_browser_tab'||params.url!=='about:blank'||!params.profileKey.startsWith('steward-'))throw new Error('unsafe profile');
    open++;const pane=document.createElement('div');const toolbar=document.createElement('div');toolbar.className='browser-toolbar';pane.append(toolbar);document.body.append(pane);docs.push({id:'stub-'+open,browser:true,pane});return {browserTab:{id:'stub-'+open}};
 },
 showBrowserTab:async()=>{},closeBrowserTab:async()=>{},
});
steward.mount();`;

try {
 const built=await build({absWorkingDir:frontend,stdin:{contents:bootstrap,resolveDir:frontend,loader:'ts'},
   bundle:true,write:false,format:'iife',outdir:'unused',platform:'browser'});
 if(process.env.CADT_DOT_NATIVE==='1')await (await import('./native.mjs')).nativeFixture(bootstrap,frontend,env);
 execFileSync('go',['test','-c','-o',exe,'./internal/steward'],{cwd:root,env,windowsHide:true});
 child=spawn(exe,['-test.run=^TestSyntheticWindowBridge$'],{cwd:tmp,stdio:['pipe','pipe','pipe'],env,windowsHide:true});
 createInterface({input:child.stdout}).on('line',line=>{
    if(!line.startsWith('{'))return;
    const response=JSON.parse(line);
    const pending=waiting.get(response.id);
    if(!pending)return;
    waiting.delete(response.id);
    if(response.error)pending.reject(new Error(response.error));else pending.resolve(response.result);
 });
 child.stderr.on('data',data=>errors.push(String(data)));
 const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
   'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p=>existsSync(p));
 browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking']});
 const makePage=async(name,width,dark=false)=>{
    const page=await browser.newPage({viewport:{width,height:820}});
    page.setDefaultTimeout(9500);
    await page.route('**/*',route=>route.abort());
    page.on('pageerror',e=>errors.push(e.message));
    await page.exposeFunction('requestFixture',raw=>new Promise((resolve,reject)=>{
        const id=++seq;waiting.set(id,{resolve,reject});
        child.stdin.write(JSON.stringify({id,window:name,raw})+'\n');
    }));
    await page.setContent('<aside id="ai-sessions-panel"><div class="sb-head">AI 会话</div></aside><aside id="ai-panel"><span id="ai-session-title">AI</span></aside><main id="sample"></main>');
    await page.addStyleTag({content:css('tokens.css')+'\n'+css('app.css').replace(/url\([^)]+\)/g,'none')});
    await page.addStyleTag({content:'body{margin:0;font:14px system-ui;color:var(--text);background:var(--bg)} #ai-sessions-panel{position:relative;display:flex;flex-direction:row;width:100%;height:48px;align-items:center} #ai-sessions-panel .st-sidebar-entry{width:180px}#ai-panel{position:absolute;right:8px;top:8px;display:block!important}#sample{position:absolute;inset:48px 0 0} .hidden{display:none!important}'});
    await page.evaluate(vars=>{for(const [key,val]of Object.entries(vars)) document.documentElement.style.setProperty(key,val)}, {...themes[0].vars,...(dark?{}:themes[1].vars)});
    for(const f of built.outputFiles)if(f.path.endsWith('.css'))await page.addStyleTag({content:f.text});
    await page.addScriptTag({content:built.outputFiles.find(x=>x.path.endsWith('.js')).text});
    await page.getByRole('button',{name:'打开全局 AI 管家'}).click();
    // No document origin and all requests blocked in this fixture.
    await page.locator('.st-capsule .st-mascot-fallback').waitFor();
    assert.equal(await page.locator('.st-sidebar-entry .st-mascot-fallback i').count(),2);
    return page;
 };
 const click=async(p,name)=>{
    try{await p.getByRole('button',{name,exact:true}).click()}
    catch(error){console.error('fixture page:',await p.locator('body').innerText(),errors);throw error}
 };
 const wait=(p,text)=>p.getByText(text,{exact:true}).first().waitFor({state:'visible'});
 const send=async(p,text)=>{
    await p.locator('.st-compose textarea').fill(text);
    await click(p,'发送');
 };
 const choose=(page,label,index)=>page.locator('select[aria-label="'+label+'"]').evaluate((node,value)=>{
    node.selectedIndex=value;node.dispatchEvent(new Event('change',{bubbles:true}));
 },index);
 const screen=async(p,key)=>{
     const dir=process.env.CADT_DOT_CAPTURE;
     if(dir){mkdirSync(dir,{recursive:true});await p.screenshot({animations:'disabled',path:join(dir,key+'.png')})}
     const fit=await p.locator('.steward-pane').evaluate(e=>e.scrollWidth<=e.clientWidth+1);
     assert.ok(fit,'horizontal overflow '+key);
 };
 const open=async(p,title)=>{await click(p,'管家中心');await p.locator('.st-links button').filter({hasText:title}).click()};
 const close=async p=>click(p,'关闭弹层');
 const pulse=p=>p.evaluate(()=>window.tickDot());
 const a=await makePage('A',390);
 await screen(a,'setup-light');
 await wait(a,'账号和模型');
 await choose(a,'指定账号和模型',1);
 await click(a,'保存绑定');
 await a.waitForFunction(()=>document.querySelector('select[aria-label="指定账号和模型"]')?.selectedIndex===1);
 await close(a);
 await click(a,'打开全局 AI 管家');
 assert.equal(await a.evaluate(()=>window.tabCount()),1);
 await send(a,'hello');
 await wait(a,'verified mock');
 const b=await makePage('B',1080,true);
 await wait(b,'verified mock');
 await open(a,'设置');
 await click(a,'添加只读项目');
 await wait(a,'撤权');await close(a);
 await click(a,'本次范围');
 await a.locator('.st-content input[type=checkbox]').first().check();
 await click(a,'完成');
 await send(a,'inspect');
 await a.locator('.st-pending').waitFor();
 await a.locator('.st-pending').click();
 await click(a,'核对操作');
 await wait(a,'确认目标 · read_file');
 await click(a,'核对并继续');
 await click(a,'发送以上片段');
 await close(a);
 await a.locator('.st-chat .st-answer').nth(1).waitFor();
 assert.deepEqual(await a.evaluate(()=>window.called),['read_file']);
 assert.equal(await a.evaluate(()=>window.numOpened()),0);
 await open(a,'设置');
 await choose(a,'专属浏览器',1);
 await click(a,'保存模式');
 await a.waitForFunction(()=>document.querySelector('select[aria-label="专属浏览器"]')?.selectedIndex===1);
 assert.equal(await a.evaluate(()=>window.numOpened()),0);
 await click(a,'打开专属网页');
 await click(a,'接管');
 await a.locator('.st-nav button').filter({hasText:'归还并继续'}).click();
 assert.equal(await a.evaluate(()=>window.numOpened()),1);
 await send(a,'alpha');
 await wait(a,'选择 alpha');
 await a.evaluate(()=>window.closeDot());
 await pulse(b);await wait(b,'选择 alpha');
 await send(b,'beta');await wait(b,'选择 beta');
 await send(b,'another task');
 await b.locator('.st-chat .st-answer').nth(2).waitFor();
 await screen(b,'parallel-dark');
 await click(a,'打开全局 AI 管家');
 await wait(a,'选择 beta');
 await screen(a,'parallel-light');
 await a.locator('.st-ask').filter({hasText:'选择 beta'}).getByText('继续',{exact:true}).click();
 await pulse(b);await b.locator('.st-ask').filter({hasText:'选择 beta'}).waitFor({state:'hidden'});
 await wait(b,'选择 alpha');
 await click(b,'管家中心');await screen(b,'center-dark');
 await b.keyboard.press('Escape');
 await b.locator('.st-sheet').waitFor({state:'hidden'});
 assert.ok(await b.locator('.st-capsule').evaluate(e=>document.activeElement===e));
 await open(b,'任务');
 await screen(b,'tasks-dark');
 await b.locator('.st-entry').filter({hasText:'alpha'}).getByRole('button',{name:'停止',exact:true}).click();
 await close(b);await pulse(a);
 await a.locator('.st-ask').waitFor({state:'hidden'});
 await open(a,'记忆');await a.locator('input[placeholder="记下偏好、事实或约定"]').fill('prefer concise replies');
 await click(a,'添加记忆');await wait(a,'prefer concise replies');await close(a);
 await open(b,'跟进');await wait(b,'本地跟进');await close(b);
 await pulse(a);
 await click(a,'本次范围');
 await a.locator('.st-content label').filter({hasText:'按需使用专属网页'}).locator('input').check();
 await click(a,'完成');
 await send(a,'web session');
 await click(a,'接管网页');
 await wait(a,'专属网页由你操作');
 await click(a,'归还网页');
 await a.locator('.st-turn').filter({hasText:'web session'}).getByText('verified mock').waitFor();
 assert.equal(await a.evaluate(()=>window.numOpened()),1);
 if(process.env.CADT_DOT_APP==='1'){
     // Real Vite shell, navigation and editor. Only the dev host binding is
     // replaced, in memory, by the very same temporary Go test process.
     const dev=await startDevServer({cwd:frontend});
     const shell=await browser.newPage({viewport:{width:1350,height:880},serviceWorkers:'block'});
     shell.setDefaultTimeout(16000);
     try{
         shell.on('pageerror',e=>errors.push('app: '+e.message));
         await shell.exposeFunction('requestFixture',raw=>new Promise((resolve,reject)=>{
            const id=++seq;waiting.set(id,{resolve,reject});
            child.stdin.write(JSON.stringify({id,window:'shell',raw})+'\n');
         }));
         await shell.route('**/*',async r=>{
             const url=new URL(r.request().url());
             if(url.origin!==new URL(dev.url).origin)return r.abort();
             if(url.pathname!=='/src/dev/mock-backend.ts')return r.continue();
             const res=await r.fetch(),source=await res.text();
             const start=source.indexOf('async StewardCommand(');
             const stop=source.indexOf('async AIConfigRead(',start);
             if(start<0||stop<start){errors.push('missing dev binding');return r.abort()}
             await r.fulfill({response:res,body:source.slice(0,start)+'async StewardCommand(raw){return window.requestFixture(raw)},'+source.slice(stop)});
         });
         await shell.goto(dev.url+'?jsonl&updatenone',{waitUntil:'domcontentloaded'});
         await shell.getByText('跳过引导',{exact:true}).click();
         await shell.locator('html:not(.app-booting) #ab-chats').click();
         await click(shell,'打开全局 AI 管家');
         await shell.locator('.st-compose textarea').waitFor();
         await click(shell,'打开全局 AI 管家');
         assert.equal(await shell.locator('.steward-pane').count(),1);
         const avatars=await shell.locator('.st-mascot-image').evaluateAll(async items=>Promise.all(items.map(async img=>{
             await img.decode();
             const r=img.getBoundingClientRect();
             return [img.getAttribute('src'),img.alt,img.draggable,r.width,r.height];
         })));
         assert.deepEqual(avatars.sort((a,b)=>a[3]-b[3]),[
             ['/brand/mascot.png','',false,24,24],['/brand/mascot.png','',false,28,28],
         ]);
         assert.equal(await shell.locator('.ai-empty-mascot').first().getAttribute('src'),'/brand/mascot-empty.webp');
         await shell.locator('.st-capsule').press('Enter');
         await shell.locator('.st-sheet').waitFor();
         await shell.keyboard.press('Escape');
         await shell.locator('.st-sheet').waitFor({state:'hidden'});
         const demo=async(text)=>{
            await shell.locator('.st-compose textarea').fill(text);
            await shell.locator('.st-compose textarea').press('Enter');
            await shell.locator('.st-turn').filter({hasText:text}).locator('.st-answer').waitFor();
         };
         await demo('周会上只有三分钟，怎么讲这次导入提速？');
         await demo('同一份样例，原来要 12 秒，现在 3 秒。');
         await demo('帮我把这段整理成演示稿。');
         await shell.getByText('这次主要讲给谁听？').waitFor();
         await shell.locator('.st-compose textarea').blur();
         await shell.mouse.move(8,8);
         const layout=async()=>{
             const geometry=await shell.evaluate(()=>{
                 const rect=s=>document.querySelector(s).getBoundingClientRect();
                 const compose=rect('.st-compose'),reply=rect('.st-answer'),out=rect('.st-user-bubble');
                 const button=rect('.st-send'),icon=rect('.st-send svg');
                 return {column:compose.width,reply:reply.left-compose.left,sent:compose.right-out.right,
                     icon:Math.abs(icon.top+icon.height/2-button.top-button.height/2)+Math.abs(icon.left+icon.width/2-button.left-button.width/2),
                     chat:document.querySelector('.st-chat').scrollWidth-document.querySelector('.st-chat').clientWidth};
             });
             console.log('column',geometry);
             assert.ok(Math.abs(geometry.reply)<=10&&Math.abs(geometry.sent)<=10&&geometry.icon<2&&geometry.chat<2);
         };
         await layout();
         await screen(shell,'DataLens-Dot-Chat-Dark');
         await shell.evaluate(()=>document.documentElement.dataset.theme='light');
         await shell.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
         await screen(shell,'DataLens-Dot-Chat-Light');
         await click(shell,'其他回答…');
         await shell.locator('[data-ask]').fill('示例回答');
         assert.equal(await shell.locator('input[data-ask]').inputValue(),'示例回答');
         await shell.keyboard.press('Escape');
         assert.ok(await shell.getByText('其他回答…').isVisible());
         await click(shell,'管家中心');
         await screen(shell,'DataLens-Dot-Center');
         await shell.locator('.st-links button').filter({hasText:'任务'}).click();
         await screen(shell,'DataLens-Dot-Activity');
         await click(shell,'去回答');
         assert.ok(await shell.locator('.st-ask .st-options button').first().evaluate(b=>b===document.activeElement));
         await shell.setViewportSize({width:1050,height:760});
         await shell.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
         await layout();
         assert.ok(await shell.locator('.st-options').evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector('.st-chat').getBoundingClientRect().bottom+1));
         assert.equal(await shell.locator('#btn-update-close').isVisible(),false);
         await screen(shell,'DataLens-Dot-Narrow');
         assert.ok(await shell.locator('#ai-sessions-panel').isVisible());
         console.log('Full app PASS: Vite shell, AI sessions, native editor groups, singleton and send.');
     }catch(e){
         if(process.env.CADT_DOT_CAPTURE)await shell.screenshot({path:join(process.env.CADT_DOT_CAPTURE,'failure.png'),animations:'disabled'});
         console.error('app failure',errors,(await shell.locator('body').innerText()).slice(0,680));
         throw e;
     }finally{await shell.close();await dev.stop()}
 }
 assert.deepEqual(errors,[]);
 console.log('Dot smoke PASS: tab lifecycle, 2 windows, 3 parallel tasks, choice routing, cancellation, review + result approval, dedicated profile, takeover, memory, follow-ups, light/dark, focus.');
} finally {
 if(browser)await browser.close();
 if(child && child.exitCode===null){const done=once(child,'exit');child.stdin.end();await done}
 if(existsSync(exe))unlinkSync(exe);
 rmdirSync(tmp);
}
