// Run from frontend: node test/ai/steward/browser.mjs. Entirely synthetic:
// two empty windows, a temporary Go ledger, mocked tools and model, no login.
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {mkdtempSync,existsSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

const frontend=fileURLToPath(new URL('../../../',import.meta.url));
const root=resolve(frontend,'..');
const tmp=mkdtempSync(join(tmpdir(),'steward-ui-'));
const exe=join(tmp,process.platform==='win32'?'steward.fixture.exe':'steward.fixture');
const errors=[];
let child,browser,seq=0;
const waiting=new Map();
const env={...process.env,GOWORK:'off',GOPROXY:'off',CADT_STEWARD_FIXTURE:'local-ui-test'};
const bootstrap=`
import {createSteward} from './src/ai/steward/panel.ts';
const panel=document.querySelector('#ai-panel');
let open=0;
window.numOpened=()=>open;
window.called=[];
const steward=createSteward({
 panel, backend:{
    StewardCommand:window.requestFixture,OpenFolderDialog:async()=> 'sample-a',
    BrowserState:async id=>({id}),
 },
 getWindowWorkspaceForScope:()=> 'D:/unrelated',
 toolsForScope:()=>[{name:'read_file',description:'mock',parameters:{type:'object'}}],
 executeTool:async(name,args,ctx)=>{
    if(ctx.session.workspace==='D:/unrelated'||ctx.session.scope!=='read')throw new Error('bad execution');
    window.called.push(name);
    return 'synthetic report';
 },
 decideApproval:()=>{throw new Error('unexpected approval')},cancelPendingApprovals:()=>{},
 runHostAppAction:async(action,params)=>{
    if(action!=='open_browser_tab'||params.url!=='about:blank'||!params.profileKey.startsWith('steward-'))throw new Error('unsafe profile');
    open++;return {browserTab:{id:'stub-'+open}};
 },
 showBrowserTab:async()=>{},closeBrowserTab:async()=>{},
});
steward.mount();`;

try {
 const built=await build({absWorkingDir:frontend,stdin:{contents:bootstrap,resolveDir:frontend,loader:'ts'},
   bundle:true,write:false,format:'iife',outdir:'unused',platform:'browser'});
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
 const makePage=async(name,width)=>{
    const page=await browser.newPage({viewport:{width,height:820}});
    page.setDefaultTimeout(6000);
    await page.route('**/*',route=>route.abort());
    page.on('pageerror',e=>errors.push(e.message));
    await page.exposeFunction('requestFixture',raw=>new Promise((resolve,reject)=>{
        const id=++seq;waiting.set(id,{resolve,reject});
        child.stdin.write(JSON.stringify({id,window:name,raw})+'\n');
    }));
    await page.setContent('<style>#ai-panel{display:flex;height:780px;flex-direction:column}</style><aside id="ai-panel"><span id="ai-session-title">AI</span></aside>');
    for(const f of built.outputFiles)if(f.path.endsWith('.css'))await page.addStyleTag({content:f.text});
    await page.addScriptTag({content:built.outputFiles.find(x=>x.path.endsWith('.js')).text});
    await page.getByRole('button',{name:'打开全局 AI 管家'}).click();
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
 const a=await makePage('A',360);
 await wait(a,'账号和模型');
 await choose(a,'指定账号和模型',1);
 await click(a,'保存绑定');
 await a.waitForFunction(()=>document.querySelector('select[aria-label="指定账号和模型"]')?.selectedIndex===1);
 await click(a,'对话');
 await send(a,'hello');
 await wait(a,'verified mock');
 const b=await makePage('B',510);
 await wait(b,'verified mock');
 await click(a,'设置');
 await click(a,'添加只读项目');
 await wait(a,'撤权');
 await click(a,'对话');
 await a.locator('.st-scope summary').click();
 await a.locator('.st-scope input[type=checkbox]').first().check();
 await send(a,'inspect');
 await wait(a,'确认目标 · read_file');
 await click(a,'核对并继续');
 await click(a,'发送以上片段');
 await a.locator('.st-answer').nth(1).waitFor();
 assert.deepEqual(await a.evaluate(()=>window.called),['read_file']);
 assert.equal(await a.evaluate(()=>window.numOpened()),0);
 await click(a,'设置');
 await choose(a,'专属浏览器',1);
 await click(a,'保存模式');
 await a.waitForFunction(()=>document.querySelector('select[aria-label="专属浏览器"]')?.selectedIndex===1);
 assert.equal(await a.evaluate(()=>window.numOpened()),0);
 await click(a,'打开专属网页');
 await click(a,'接管');
 await click(a,'归还');
 await wait(a,'接管');
 assert.equal(await a.evaluate(()=>window.numOpened()),1);
 await click(b,'跟进');
 await wait(b,'本地跟进');
 await click(b,'返回会话');
 await b.getByRole('button',{name:'打开全局 AI 管家'}).waitFor();
 assert.deepEqual(errors,[]);
 console.log('Steward: shared identity, model, file review, exclusive browser, takeover and inbox passed');
} finally {
 if(browser)await browser.close();
 if(child && child.exitCode===null){const done=once(child,'exit');child.stdin.end();await done}
 if(existsSync(exe))unlinkSync(exe);
 rmdirSync(tmp);
}
