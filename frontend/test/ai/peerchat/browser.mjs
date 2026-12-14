// 仅开发验收：node test/ai/peerchat/browser.mjs [--preview]
// 使用本机已有的 playwright-core、Edge/Chrome、Go 和 esbuild；不安装依赖，不启动主应用。
// --preview 打开独立、临时的试用窗口；关窗即清理合成数据库。
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {mkdtempSync, readFileSync, existsSync, unlinkSync, rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {join, resolve} from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import assert from 'node:assert/strict';

const frontend=fileURLToPath(new URL('../../../',import.meta.url));
const root=resolve(frontend,'..');
const preview=process.argv.includes('--preview');
const temp=mkdtempSync(join(tmpdir(),'peerchat-p1-'));
const exe=join(temp,process.platform==='win32'?'fixture.exe':'fixture');
let child, browser;
const pages=[];
const errors=[];
const pending=new Map();
let next=0;
const env={...process.env,GOPROXY:'off',GOWORK:'off',CADT_TEST_PEER_STDIO:'1',CADT_TEST_PEER_PREVIEW:preview?'1':'0'};
const trace=(...args)=>console.log('[PeerChat]',...args);
const bootstrap=`
import {installPeerChat} from './src/ai/peerchat/view.ts';
import {overlayStack} from './src/core/ui/overlay-stack.ts';
overlayStack.install(window);
const listeners=new Set();
window.runtime={EventsOn(name,callback){listeners.add(callback);return ()=>listeners.delete(callback)}};
window.testListeners=()=>listeners.size;
window.testNotify=id=>listeners.forEach(fn=>fn(id));
const api={};
for(const method of ['PeerRooms','PeerRoomCreate','PeerSend','PeerSnapshot','PeerStop']){
 api[method]=(...args)=>window.peerCall(method,args);
}
window.testAPI=api;
installPeerChat(api);
`;
const invoke=(method,args)=>new Promise((resolve,reject)=>{
    const id=++next;pending.set(id,{resolve,reject});
    child.stdin.write(JSON.stringify({method,args,id})+'\n');
});
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const open=page=>button(page,'平等群聊 · 试用').click();
const send=async(page,text)=>{
    const box=page.getByRole('textbox',{name:'群消息'});
    await box.fill(text);await box.press('Enter');
};
const settle=async(page,n)=>page.waitForFunction(count=>document.querySelectorAll('[data-phase]').length===count&&
    !document.querySelector('[data-phase=streaming],[data-phase=queued]'),n);
async function verify(a,b){
    await open(a);
    await button(a,'创建试用群').click();
    await a.getByRole('textbox',{name:'群消息'}).waitFor();
    await open(b);await button(b,'我的试用群 · 4 人').click();
    await b.getByRole('textbox',{name:'群消息'}).waitFor();
    const [room]=await invoke('PeerRooms',[]);
    const snapshot=()=>invoke('PeerSnapshot',[room.id,0]);
    await button(a,'仅分享').click();
    await send(a,'只分享，不调用');
    await settle(b,1);
    assert.equal((await snapshot()).usage.calls,0);
    await a.locator('[data-phase]').first().getByRole('button',{name:'引用'}).click();
    const box=a.getByRole('textbox',{name:'群消息'});
    await box.press('@');
    await a.waitForFunction(()=>document.activeElement?.textContent==='@青禾');
    await a.keyboard.press('ArrowRight');
    await a.keyboard.press('Enter');
    await send(a,'合成接话样例');
    await settle(a,3);
    const quote=await snapshot();
    assert.equal(quote.messages[2].memberId,room.members[1].id);
    assert.equal(quote.messages[1].replyTo,quote.messages[0].id);
    assert.equal(quote.usage.calls,1);
    trace('share=0, keyboard mention + quote=1, assistant @ does not wake peers');
    await button(a,'都回答').click();
    await send(a,'四人独立回答');
    await a.waitForFunction(()=>document.querySelectorAll('[data-phase=streaming]').length===2);
    await a.locator('[data-phase=streaming]').first().getByRole('button',{name:'停止'}).click();
    await settle(b,8);
    const stopped=await snapshot();
    assert.equal(stopped.messages.filter(m=>m.status==='cancelled').length,1);
    assert.equal(stopped.messages.slice(4).filter(m=>m.status==='done').length,3);
    assert.equal(stopped.usage.calls,5);
    trace('4 replies, concurrency=2, stopped exactly 1, second window saw remaining 3');
    await b.keyboard.press('Escape');
    await b.waitForFunction(()=>window.testListeners()===0&&document.activeElement?.hasAttribute('data-peer-launch'));
    const command={clientId:'redelivery',room:room.id,mode:'auto',text:'合成接话样例'};
    await Promise.all([a,b].map(p=>p.evaluate(c=>window.testAPI.PeerSend(c),command)));
    await settle(a,10);
    assert.equal((await snapshot()).usage.calls,6);
    await open(b);await button(b,'我的试用群 · 4 人').click();await settle(b,10);
    trace('duplicate send=1, Escape returned focus, closed subscription=0, rejoin snapshot OK');
    await button(a,'房间列表').click();
    await a.getByRole('textbox',{name:'群名'}).fill('50 轮');
    await button(a,'创建试用群').click();
    await a.getByRole('textbox',{name:'群消息'}).waitFor();
    for(let i=0;i<50;i++){
        await send(a,'合成接话样例');
        await settle(a,2*i+2);
    }
    const [testRoom]=await invoke('PeerRooms',[]);
    const final=await invoke('PeerSnapshot',[testRoom.id,0]);
    assert.equal(final.usage.calls,50);
    assert.equal(final.usage.held,0);
    assert.ok(final.usage.input<=130000);
    assert.ok(await a.getByText('今日 50 次',{exact:false}).isVisible());
    assert.equal(final.messages.length,100);
    assert.equal(await b.locator('[data-phase]').count(),10);
    trace('50 ordinary turns in UI',final.usage);
    await button(a,'填入示例题').click();
    assert.equal(await button(a,'都回答').getAttribute('aria-pressed'),'true');
    await button(a,'发送').click();
    await settle(a,105);
    const demo=await invoke('PeerSnapshot',[testRoom.id,0]);
    assert.equal(new Set(demo.messages.slice(-4).map(m=>m.text)).size,4);
    assert.ok(demo.messages.at(-1).text.includes('跨月'));
    assert.ok(await a.getByText('本条已结束，收到 4 / 4 份回复。',{exact:true}).isVisible());
    trace('preset example, four distinct replies, final status OK');
    for(const width of [840,410]){
        await a.setViewportSize({width,height:720});
        const ok=await a.locator('.peer-dialog').evaluate(n=>n.getBoundingClientRect().width<=innerWidth&&n.scrollWidth<=n.clientWidth+1);
        assert.ok(ok,'horizontal overflow '+width);
    }
    assert.deepEqual(errors,[]);
    trace('PASS');
}

try {
    const compiled=await build({absWorkingDir:frontend,stdin:{contents:bootstrap,resolveDir:frontend,loader:'ts'},
        bundle:true,write:false,outdir:temp,format:'iife',platform:'browser',target:'es2022'});
    const script=compiled.outputFiles.find(o=>o.path.endsWith('.js')).text;
    const css=compiled.outputFiles.find(o=>o.path.endsWith('.css')).text;
    const styles=['base','tokens','app','overlay'].map(f=>readFileSync(join(frontend,'src/styles/'+f+'.css'),'utf8')).join('\n');
    execFileSync('go',['test','-mod=readonly','-c','-o',exe,'./internal/peerchat'],{cwd:root,env,windowsHide:true});
    child=spawn(exe,['-test.run=^TestPeerPreviewBridge$','-test.timeout=0'],{env,cwd:temp,windowsHide:true,stdio:['pipe','pipe','inherit']});
    const line=createInterface({input:child.stdout});
    line.on('line',s=>{
        if(!s.startsWith('{'))return;
        const msg=JSON.parse(s);
        if(msg.changed) {
            for (const p of pages) if(!p.isClosed())void p.evaluate(id=>window.testNotify(id),msg.changed).catch(e=>{if(!p.isClosed())errors.push(String(e))});
            return;
        }
        const q=pending.get(msg.id);
        if(q){pending.delete(msg.id);msg.error?q.reject(new Error(msg.error)):q.resolve(msg.result);}
    });
    child.once('exit',()=>{for(const q of pending.values())q.reject(new Error('fixture exited'));});
    const executablePath=[process.env.PEER_BROWSER,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p=>p&&existsSync(p));
    browser=await chromium.launch({executablePath,headless:!preview,args:['--disable-background-networking']});
    for(let i=0;i<(preview?1:2);i++){
        const p=await browser.newPage({viewport:{width:1050,height:800}});
        p.setDefaultTimeout(7000);
        p.on('pageerror',e=>errors.push(String(e)));
        await p.exposeFunction('peerCall',invoke);
        await p.route('**/*',r=>r.request().url()==='http://127.0.0.1/peerchat-test'
            ?r.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html lang="zh-CN"><title>DataLens · 群聊试用</title><body><main id="ai-group-actions"></main></body></html>'})
            :r.abort());
        await p.goto('http://127.0.0.1/peerchat-test');
        await p.addStyleTag({content:styles+'\n'+css+'\n:root{--text:#1f2937;--panel:white;--panel2:#eef2f6;--muted:#52637a;--mask:#16283e66;--border:#c4d0dd;--accent:#1457ca;--accent-fill:#1457ca;--on-accent:white;}'});
        await p.addScriptTag({content:script});
        pages.push(p);
    }
    if(preview){await open(pages[0]); await pages[0].waitForEvent('close',{timeout:0});}
    else await verify(...pages);
} finally {
    if(browser)await browser.close();
    if(child&&child.exitCode===null){const exit=once(child,'exit');child.stdin.end();await exit;}
    if(existsSync(exe))unlinkSync(exe);
    rmdirSync(temp);
}
