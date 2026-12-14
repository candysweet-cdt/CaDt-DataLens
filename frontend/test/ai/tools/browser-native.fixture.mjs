// Invoked only by TestBrowserActionNative. The stdio bridge admits just
// this test tab's state + fixed operations; never Eval, auth or an external site.
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {createBrowserToolHandlers} from '../../../src/ai/tools/bundles/browser-bundle.ts';
import {createBrowserHost} from '../../../src/ai/tools/ai-browser-host.ts';
import {createEditorBrowserTab} from '../../../src/editor/views/editor-browser-tab.ts';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
const lines=createInterface({input:process.stdin});
const it=lines[Symbol.asyncIterator]();
const stats={};
async function rpc(method,...args) {
    const op=method==='BrowserAction'?JSON.parse(args[3]).kind:method;
    stats[op]=(stats[op]??0)+1;
    process.stdout.write(JSON.stringify({method,args})+'\n');
    const result=await it.next();
    if(result.done) throw Error('test bridge stopped');
    return JSON.parse(result.value);
}
const backend=Object.fromEntries(['BrowserState','BrowserAction','BrowserConfigureActions','BrowserCancelAction']
    .map(m=>[m,(...args)=>rpc(m,...args)]));
const session={id:'local',workspace:'mock',scope:'edit',messages:[],browserTabId:'t-action',browserBackgroundGrant:true};
const scopeOf=s=>s.scope;
const approval={request:async(s,t,spec)=>{
    assert.equal(s,session);assert.equal(spec.action,'browser_act');assert.ok(!spec.rememberPayload);
    stats.approved=(stats.approved||0)+1;
    return {approved:true};
}};
const host=createBrowserHost({backend,view:{},session:{scopeOf,persist(){}},approval,appActions:{run(){throw Error('no new tab');}}});
const handlers=createBrowserToolHandlers({backend,tabs:{ensure:host.ensureBrowserTab},gate:{act:host.browserActGate,scopeOf,webRule:async()=>''},approval});
const defs=createAIToolDefs({appControlOn:()=>false,externalToolsOn:()=>false}).toolsForScope('edit',false,session);
assert.ok(defs.some(d=>d.name==='browser_batch'));
let menu=[];
const tab=createEditorBrowserTab({backend,ctxMenu:{open:items=>menu=items}});
const doc={id:session.browserTabId,browser:true};
const show=()=>tab.showBrowserMoreMenu(doc,{getBoundingClientRect:()=>({left:0,bottom:0})});
await show();
const batch=()=>menu.find(m=>m.label?.includes('批量筛选'));
const cursor=()=>menu.find(m=>m.label?.includes('页内光标'));
assert.equal(batch().checked,true);assert.equal(cursor().checked,false);
await batch().action();await show();assert.equal(batch().checked,false);
await batch().action();await show();assert.equal(batch().checked,true);
await cursor().action();await show();assert.equal(cursor().checked,true);
await cursor().action();
const ctx={session,toolMessage:{toolCallId:'sample-1'},stream:{},browserHook:async()=>{}};
const result=JSON.parse(await handlers.browser_batch({steps:[
    {id:'q',action:'type',selector:'#search',text:'pears'},
    {id:'s',action:'select',selector:'#sort',value:'price'},
    {id:'f',action:'click',selector:'#filter',verify:'#ready'},
    {id:'v',action:'wait',selector:'#ready',state:'visible'},
]},ctx));
assert.equal(result.complete,true,JSON.stringify(result.steps));
assert.deepEqual(result.steps.map(x=>x.status),Array(4).fill('verified'));
assert.equal(stats.apply,3);assert.equal(stats.approved,3);assert.equal(stats.snapshot,1);
assert.ok(result.observation.text.includes('Ready'));
assert.ok(!JSON.stringify(result).includes('pears'));
process.stdout.write(JSON.stringify({method:'done',stats})+'\n');
lines.close();
