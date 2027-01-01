import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserToolHandlers} from '../../../src/ai/tools/bundles/browser-bundle.ts';
import {createBrowserLanes} from '../../../src/ai/tools/browser-runtime.ts';
import {planToolBatches} from '../../../src/ai/tools/ai-tool-schedule.ts';
import {validateBrowserBatch} from '../../../src/ai/tools/browser-batch.ts';

const pause=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const filter={id:'q',action:'type',selector:'#search',text:'Apples'};
const select={id:'sort',action:'select',selector:'#sort',value:'price'};
const click={id:'go',action:'click',selector:'#filter',verify:'#ready'};
const wait={id:'done',action:'wait',selector:'#ready',state:'visible'};
const input={steps:[filter,select,click,wait]};
function fixture() {
    const session:any={id:'session',messages:[],browserTabId:'tab',scope:'edit',workspace:'root'};
    const state={id:'tab',url:'https://example.invalid/items',pageEpoch:'document.1'};
    const log:string[]=[], sent:string[]=[], hooks:string[]=[], images:any[]=[];
    let count=0;
    const ctx:any={session,stream:{stopped:false},toolMessage:{toolCallId:'call'},browserHook:(event:string,name:string)=>hooks.push(event+':'+name)};
    const backend:any={
        BrowserState:async()=>({...state}),
        BrowserAction:async(id:string,epoch:string,_op:string,raw:string)=>{
            assert.equal(id,'tab');assert.equal(epoch,state.pageEpoch);
            const {kind,params:p}=JSON.parse(raw);
            log.push(kind);
            const done=(value:any)=>({status:'done',value:{ok:true,...value}});
            if(kind==='snapshot')return done({title:'Local',url:state.url,controls:[],links:[],text:'sample '.repeat(150)});
            if(kind==='check')return done({hallmark:'tag-'+p.id,label:'Filter'});
            if(kind==='apply') {
                assert.equal(p.hallmark,'tag-'+p.id);
                sent.push(p.id);
                return done({verified:p.action!=='click'});
            }
            return done({matched:sent.includes('go')});
        },
        BrowserReadHidden:async()=>({text:'Mock only'}),
        BrowserCancelAction:async()=>{log.push('cancel');},
        BrowserCaptureScreenshot:async()=> 'x'.repeat(100),
    };
    const deps:any={backend,tabs:{ensure:async()=>({id:'tab',state:{...state}})},gate:{
        scopeOf:(s:any)=>s.scope,
        act:async(_ctx:any,t:string)=>{log.push('act:'+t);return '';},
        webRule:async()=>{log.push('rule');return '';},
        webTarget:async()=>''},
        approval:{request:async()=>{log.push('ask');count++;return {approved:true};}},
        persistSessions(){},runHostAppAction:null,queueImage:(_:any,m:any)=>images.push(m)};
    const handlers=createBrowserToolHandlers(deps);
    return {handlers,ctx,backend,state,deps,sent,log,hooks,images,askCount:()=>count};
}

test('快照和差量共用公开字段，分页上限不能伪装成最后一页', async () => {
    const f = fixture();
    const ctrl = {tag:'button',label:'OK',selector:'#ok',ref:'r1',disabled:false};
    const link = {text:'help',href:'https://example.invalid/help'};
    f.backend.BrowserAction = async () => ({status:'done',value:{ok:true,title:'T',url:f.state.url,text:'abc',
        controls:[{...ctrl,value:'private'}],links:[{...link,extra:'private'}],more:true}});
    const read = async (params:any) => JSON.parse(await f.handlers.browser_snapshot(params,f.ctx));
    const first = await read({});
    assert.deepEqual(first,{snapshot:first.snapshot,title:'T',url:f.state.url,text:'abc',
        controls:[ctrl],links:[link],truncated:true,nextCursor:30});
    assert.ok(first.snapshot);
    assert.deepEqual(await read({mode:'changes',since:first.snapshot}),{snapshot:first.snapshot,unchanged:true});
    const last = await read({cursor:1000});
    assert.equal(last.truncated,true);
    assert.equal(last.nextCursor,undefined);
});

test('entry: ordered filter, verified after-state, per-step lifecycle + rule, no value echo or replay',async()=>{
    const f=fixture();
    const raw=await f.handlers.browser_batch(input,f.ctx);
    const result=JSON.parse(raw);
    assert.deepEqual(result.steps.map((r:any)=>r.status),Array(4).fill('verified'));
    assert.deepEqual(f.sent,['q','sort','go']);
    assert.equal(f.askCount(),3);
    assert.equal(f.log.filter(x=>x==='rule').length,4);
    assert.equal(f.hooks.length,8);
    assert.equal(result.observation.title,'Local');
    assert.ok(!raw.includes('Apples'));
    await assert.rejects(()=>f.handlers.browser_batch(input,f.ctx),/重复/);
    assert.equal(f.sent.length,3);
});

test('preflight: no earlier mutation when a later argument is invalid',async()=>{
    for(const step of [filter,{...click,script:'forbidden'},{...filter,id:'2',tabId:'tab'},{...filter,id:'2',text:'password'},
        {...click,selector:'input,button'},{...click,selector:'[name=x]'},{...click,action:'navigate'},{...click,action:'press_key'}]) {
        const f=fixture();
        await assert.rejects(()=>f.handlers.browser_batch({steps:[filter,step]},f.ctx));
        assert.deepEqual(f.log,[]);
    }
    assert.throws(()=>validateBrowserBatch({steps:Array(9).fill(filter)}));
    for(const denied of [{planMode:true},{scope:'read'},{browserTabAdopted:true}]) {
        const f=fixture();Object.assign(f.ctx.session,denied);
        await assert.rejects(()=>f.handlers.browser_batch(input,f.ctx));
        assert.deepEqual(f.log,[]);
    }
});

test('scope, root, adoption, epoch, binding, session stop or changed origin while approving: never send',async()=>{
    for(const transition of [(f:any)=>f.ctx.session.scope='read',(f:any)=>f.ctx.session.workspace='other',
        (f:any)=>f.ctx.session.browserTabAdopted=true,(f:any)=>f.state.pageEpoch='document.2',
        (f:any)=>f.ctx.session.browserTabId='other',(f:any)=>f.ctx.stream.stopped=true,(f:any)=>f.state.url+='/other']) {
        const f=fixture();
        f.deps.approval.request=async()=>{transition(f);return {approved:true};};
        const result=JSON.parse(await f.handlers.browser_batch(input,f.ctx));
        assert.equal(result.complete,false);
        assert.deepEqual(f.sent,[]);
    }
});
test('step 2 denial / missing receipt / approval failure is explicit, tail skipped, no automatic retries',async()=>{
    for(const mode of ['deny','transport','lost','hook']) {
        const f=fixture();
        const base=f.backend.BrowserAction;
        f.backend.BrowserAction=async(...args:any[])=>{
            const req=JSON.parse(args[3]);
            if(req.kind==='apply'&&req.params.id==='sort'&&mode==='lost') return {status:'result_unknown'};
            if(req.kind==='apply'&&req.params.id==='sort'&&mode==='transport') throw Error('lost');
            return base(...args);
        };
        if(mode==='deny') f.deps.gate.act=async(_:any,name:string)=>name==='browser_select'?'blocked':'';
        if(mode==='hook') f.ctx.browserHook=async(_:string,name:string)=>{if(name==='browser_select')throw Error('blocked');};
        const rows=JSON.parse(await f.handlers.browser_batch(input,f.ctx)).steps;
        assert.deepEqual(rows.map((r:any)=>r.status),['verified',mode==='deny'||mode==='hook'?'not_sent':'result_unknown','skipped','skipped']);
        assert.deepEqual(f.sent,['q']);
    }
});

test('in-flight cancellation reports unknown once and sends cancellation to native host',async()=>{
    const f=fixture(), base=f.backend.BrowserAction;
    f.backend.BrowserAction=async(...args:any[])=>{
        if(JSON.parse(args[3]).kind==='apply') {f.ctx.stream.stopped=true;await pause(85);}
        return base(...args);
    };
    const output=JSON.parse(await f.handlers.browser_batch(input,f.ctx));
    assert.equal(output.steps[0].status,'result_unknown');
    assert.equal(f.log.filter(x=>x==='cancel').length,1);
    await pause(95); // the late renderer acknowledgement must not run step 2
    assert.deepEqual(f.sent,['q']);
});

test('lost precondition probe cannot open a write gate; in-flight wait deadline is bounded',async()=>{
    const f=fixture(),base=f.backend.BrowserAction;
    f.backend.BrowserAction=async(...args:any[])=>JSON.parse(args[3]).kind==='probe'?{status:'result_unknown'}:base(...args);
    const output=JSON.parse(await f.handlers.browser_batch({steps:[click]},f.ctx));
    assert.equal(output.steps[0].status,'not_sent');
    assert.deepEqual(f.sent,[]);
    const g=fixture();
    g.backend.BrowserAction=()=>new Promise(()=>{});
    const timeout=JSON.parse(await g.handlers.browser_batch({steps:[{...wait,timeoutMs:200}]},g.ctx));
    assert.equal(timeout.complete,false);
    assert.deepEqual(g.log.filter(x=>x==='cancel'),['cancel']);
});

test('two bindings to the same tab cannot interleave batches, even with separate sessions',async()=>{
    const f=fixture(),base=f.backend.BrowserAction;
    f.backend.BrowserAction=async(...args:any[])=>{
        if(JSON.parse(args[3]).kind==='apply') await pause(20);
        return base(...args);
    };
    const second={...f.ctx,session:{...f.ctx.session,id:'session2'},toolMessage:{toolCallId:'other'}};
    await Promise.all([f.handlers.browser_batch({steps:[filter,select]},f.ctx),
        f.handlers.browser_batch({steps:[{...filter,id:'q2'},{...select,id:'sort2'}]},second)]);
    assert.deepEqual(f.sent,['q','sort','q2','sort2']);
});

test('one physical-tab FIFO, cancelled alias and bounded queue, independent context can progress',async()=>{
    const run=createBrowserLanes();
    let release!:()=>void, count=0;
    const held=run('tab',{},()=>new Promise<void>(resolve=>{release=resolve;}));
    const ctx={stream:{stopped:false}};
    const cancelled=run('tab',ctx,async()=>++count);
    const queued=Array.from({length:7},()=>run('tab',{},async()=>++count));
    await assert.rejects(()=>run('tab',{},async()=>++count),/已满/);
    assert.equal(await run('other',{},async()=>count),0);
    ctx.stream.stopped=true;
    await assert.rejects(()=>cancelled,/停止/);
    release();await held;
    assert.deepEqual(await Promise.all(queued),[1,2,3,4,5,6,7]);
});

test('tool-round planning: no overlap across same resource, unbound tabs, local files or barrier',()=>{
    const snap={name:'browser_snapshot',arguments:'{}'};
    const hidden={name:'hidden_browser_read',arguments:'{"url":"https://example.invalid"}'};
    const file={...hidden,arguments:'{"url":"file:///mock"}'};
    const click={name:'browser_click',arguments:'{}'};
    const grid=(calls:any[],bound=true,web=6)=>planToolBatches(calls,undefined,{web},bound).map(x=>x.length);
    assert.deepEqual(grid([snap,hidden,click,hidden,snap]),[2,1,2]);
    for(const pair of [[hidden,hidden],[snap,snap],[snap,file],[snap,click],[hidden,click]])
        assert.deepEqual(grid(pair),[1,1]);
    assert.deepEqual(grid([snap,hidden],false),[1,1]);
    assert.deepEqual(grid([snap,hidden],true,1),[1,1]);
});

test('snapshot delta scoped to session and page + screenshot queued by call id',async()=>{
    const f=fixture();
    const full=await f.handlers.browser_snapshot({},f.ctx);
    const args={mode:'changes',since:JSON.parse(full).snapshot};
    const delta=await f.handlers.browser_snapshot(args,f.ctx);
    assert.equal(JSON.parse(delta).unchanged,true);
    assert.ok(delta.length<full.length/2);
    console.log('static snapshot chars',full.length,delta.length);
    f.state.pageEpoch='document.2';
    await assert.rejects(()=>f.handlers.browser_snapshot(args,f.ctx),/基线/);
    await f.handlers.browser_screenshot({},f.ctx);
    assert.equal(f.ctx.session.messages.length,0);
    assert.equal(f.images[0].sourceToolCallId,'call');
});

test('isolated fake read holds: compare serialized vs actual pair planner + browser handler entry',async()=>{
    const f=fixture(), hold=25, base=f.backend.BrowserAction;
    f.backend.BrowserAction=async(...args:any[])=>{await pause(hold);return base(...args);};
    f.backend.BrowserReadHidden=async()=>{await pause(hold);return {text:'synthetic'};};
    const calls=[{name:'browser_snapshot',arguments:'{}'},{name:'hidden_browser_read',arguments:'{"url":"https://example.invalid"}'}];
    const run=async(web:number)=>{
        const start=performance.now();
        for(const group of planToolBatches(calls,undefined,{web},true))
            await Promise.all(group.map((c:any)=>(f.handlers as any)[c.name](JSON.parse(c.arguments),f.ctx)));
        return performance.now()-start;
    };
    const seq:number[]=[],par:number[]=[];
    await run(2);
    for(let i=0;i<30;i++){seq.push(await run(1));par.push(await run(2));}
    const median=(v:number[])=>v.sort((a,b)=>a-b)[15];
    console.log('synthetic holds (ms; n=30)',hold,median(seq),median(par));
    assert.ok(median(par)<median(seq)*0.75);
});
