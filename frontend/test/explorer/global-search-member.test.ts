import test from 'node:test';
import assert from 'node:assert/strict';
import {createLatestFileSearchLane} from '../../src/explorer/workspace/workspace-search-lane.ts';
import {projectWorkspaceLiteralReply} from '../../src/explorer/workspace/workspace-search-result.ts';
import type {WorkspaceLiteralRequest} from '../../src/explorer/workspace/workspace-search-result.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

test('only actual active search and the most recent queued request survive old input', async () => {
    const lane = createLatestFileSearchLane<string>();
    const starts: string[] = [];
    const waiting = new Map<string,(value: string) => void>();
    function schedule(q: string) {
        return lane.enqueue(async () => {
            starts.push(q);
            return new Promise(resolve => waiting.set(q,resolve));
        });
    }
    const first = schedule('first');
    await Promise.resolve();
    const old = schedule('old');
    const second = schedule('second');
    assert.equal(await old,undefined);
    lane.discardWaiting();
    assert.equal(await second,undefined);
    const latest = schedule('latest');
    assert.deepEqual(starts,['first']);
    waiting.get('first')?.('first');
    assert.equal(await first,'first');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.deepEqual(starts,['first','latest']);
    waiting.get('latest')?.('latest');
    assert.equal(await latest,'latest');
});

const profile: WorkspaceProfile = {id:'w',revision:7,major:'main', name:'Fixture',icon:'folder',color:'blue',retiredAliases:[],
    roots:[{id:'main',alias:'web',path:'D:/synth/web'},{id:'side',alias:'api',path:'E:/synth/api'}]};
const request: WorkspaceLiteralRequest = {
    workspaceId:profile.id,revision:profile.revision,scope:'member',rootId:'side',kind:'text',
    query:'example',caseSensitive:false,limit:400,
};
const validHit = {workspaceId:'w',rootId:'side',relativePath:'src/config.json', displayPath:'api::src/config.json',line:3};
const validReply = {workspaceId:'w',revision:7,limit:400,reachedLimit:false,
    sources:[{rootId:'side',alias:'api',state:'searched',skippedNonText:0}],results:[validHit]};

test('transport rejects stale revisions, missing/unknown sources, escaping or rewritten paths and substituted aliases', () => {
    const accepted=projectWorkspaceLiteralReply(validReply,profile,request);
    assert.ok(accepted);
    assert.equal(accepted.hits[0].qualifiedPath,'api::src/config.json');
    assert.equal(accepted.hits[0].line,3);
    assert.doesNotMatch(JSON.stringify(accepted),/[DE]:\//);
    for (const reply of [
        {...validReply, revision:8},
        {...validReply, workspaceId:'another'},
        {...validReply, sources: [{rootId:'main',alias:'web',state:'searched',skippedNonText:0}]},
        {...validReply, results:[{...validHit,rootId:'main'}]},
        {...validReply, results:[{...validHit,relativePath:'../etc.txt',displayPath:'api::../etc.txt'}]},
        {...validReply, results:[{...validHit,relativePath:'src/../config.json',displayPath:'api::config.json'}]},
        {...validReply, results:[{...validHit,relativePath:'D:/no.txt',displayPath:'api::D:/no.txt'}]},
        {...validReply, results:[{...validHit,displayPath:'web::src/config.json'}]},
        {...validReply, results:[{...validHit,line:0}]},
        {...validReply, results:[validHit,validHit]},
    ]) assert.equal(projectWorkspaceLiteralReply(reply,profile,request),null);
});

const markup = '<div id="gs-mask" class="hidden"><div id="gs-panel"><div><input id="gs-input"></div><span id="gs-root"></span><div id="gs-list"></div><span id="gs-count"></span></div></div>';
const styles = '.hidden,[hidden]{display:none} #gs-panel{width:440px} #gs-list{overflow:auto}';

test('native Chromium keyboard and scope flow never send a stale selection or rescan on every input', t => {
    inBrowser(t,['./src/explorer/global-search.ts'],async (api,check) => {
        const node = <E extends Element=HTMLElement>(id: string) => document.querySelector<E>(id)!;
        const input=node<HTMLInputElement>('#gs-input');
        const list=node('#gs-list');
        let root='D:/synth/web';
        let profile={id:'w',revision:7,major:'main',name:'Fixture',icon:'folder',color:'blue',retiredAliases:[],
            roots:[{id:'main',alias:'web',path:root},{id:'side',alias:'api',path:'E:/synth/api'}]};
        const listeners=new Set<()=>void>();
        const legacy: unknown[][]=[];
        const ai: unknown[][]=[];
        const previews: {ref:{rootId:string};line:number;qualifiedPath:string;current:boolean}[]=[];
        const opened: string[][]=[];
        type Probe = {workspaceId:string;revision:number;scope:string;rootId?:string;kind:string;query:string;limit:number};
        const requests: {req:Probe;resolve:(v:unknown)=>void}[]=[];
        const block = (req:Probe) => new Promise<unknown>(resolve=>requests.push({req,resolve}));
        const ctl = api.createGlobalSearch({
            els:{gsInput:input,gsList:list,gsRoot:node('#gs-root'),gsCount:node('#gs-count'),gsMask:node('#gs-mask')},
            get workspaceFolder(){return root;},file:null,
            backend:{
                SearchWorkspace(...args:unknown[]){legacy.push(args);return Promise.resolve({hits:[]});},
                SearchWorkspaceFuzzy(...args:unknown[]){legacy.push(['fuzzy',...args]);return Promise.resolve({hits:[]});},
                AISessionSearchScoped(...args:unknown[]){ai.push(args);return Promise.resolve({hits:[]});},
            },
            focusFindEditor() {},flash() {},
            openPaths(paths: string[]){opened.push(paths);},
            findDocByPath(){return null;},selectLineInDoc(){},
            memberFiles:{
                profile:(path:string)=>path===profile.roots[0].path?profile:undefined,
                observe(fn:()=>void){listeners.add(fn);return ()=>listeners.delete(fn);},
                search:block,
                preview:async (hit:{ref:{rootId:string};line:number;qualifiedPath:string},isCurrent:()=>boolean)=>{
                    previews.push({...hit,current:isCurrent()});
                },
            },
        });
        // Standalone UI harness caps virtual time at 1.5s. The full Vite
        // smoke also exercises the real 180ms debounce; compress only that
        // timer in this sequencing fixture, retaining ordering between plans.
        const browserTimer = window.setTimeout.bind(window);
        // This fixture executes in Chromium, whose setTimeout has no Node __promisify__ property.
        Object.defineProperty(window, 'setTimeout', {configurable: true, value: (handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
            browserTimer(handler, timeout === 180 ? 15 : timeout, ...args)});
        const pause=()=>new Promise(resolve=>browserTimer(resolve,45));
        function type(q:string,composing=false){
            input.value=q;
            input.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:composing}));
        }
        const scope=()=>node<HTMLSelectElement>('#gs-workspace-source');
        function choose(value:string){
            scope().value=value;
            scope().dispatchEvent(new Event('change',{bubbles:true}));
        }
        const publish=()=>[...listeners].forEach(fn=>fn());
        function resolve(index:number) {
            const req=requests[index].req;
            const sources=(req.scope==='all'?profile.roots:profile.roots.slice(1)).map(x=>({
                rootId:x.id,alias:x.alias,state:'searched',skippedNonText:0,
            }));
            const results=sources.map(x=>({workspaceId:'w',rootId:x.rootId,relativePath:'src/config.json',
                displayPath:x.alias+'::src/config.json',line:12}));
            requests[index].resolve({workspaceId:'w',revision:req.revision,limit:400,reachedLimit:false,results,sources});
        }
        ctl.openGlobalSearch();
        check(scope().value==='major','major is the default on a multi-root workspace');
        type('same query');
        await pause();
        check(JSON.stringify(legacy)===JSON.stringify([[root,'same query',false,400]]) && requests.length===0,
            'major preserves legacy search exactly');
        const toggle=node<HTMLInputElement>('#gs-ai-enabled');
        toggle.checked=true;
        toggle.dispatchEvent(new Event('change',{bubbles:true}));
        await pause();
        const aiStart=ai.length;
        choose('all');
        await pause();
        check(requests.length===1 && requests[0].req.scope==='all' && ai.length===aiStart,
            'all members use one RPC and changing file scope does not search AI twice');
        type('later first');
        await pause();
        type('later last');
        await pause();
        choose('member:side');
        await pause();
        check(requests.length===1 && !list.querySelector('.gs-row'),'one in-flight and old rows stay invalid during queued edits');
        resolve(0);
        await pause();
        check(requests.length===2 && requests[1].req.query==='later last' && requests[1].req.rootId==='side',
            'only the last queued plan starts after real active completion');
        profile={...profile,revision:8};
        publish();
        resolve(1);
        await pause();
        check(!list.querySelector('.gs-row') && requests.length===2,'old-revision response is ignored without automatic fallback');
        input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        type('ni',true);
        await pause();
        check(requests.length===2,'IME composition does not scan');
        input.value='你好';
        input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
        await pause();
        check(requests.length===3 && requests[2].req.revision===8 && requests[2].req.query==='你好',
            'composition final value starts a new current-revision plan');
        resolve(2);
        await pause();
        const row=list.querySelector<HTMLElement>('.gs-row')!;
        check(row.textContent?.includes('api::src/config.json:12'),'scoped logical search label with line number');
        row.click();
        await pause();
        check(previews.length===1 && previews[0].line===12 && previews[0].ref.rootId==='side' &&
            previews[0].qualifiedPath==='api::src/config.json' && previews[0].current && opened.length===0 &&
            listeners.size===0,'structured read-only preview; no old arbitrary path and subscription disposed');
        ctl.openGlobalSearch();
        choose('all');
        type('before project changes');
        await pause();
        check(requests.length===4,'follow-up project search started');
        root='D:/synth/other';
        ctl.onSearchWorkspaceChanged();
        resolve(3);
        await pause();
        row.click();
        check(!list.querySelector('.gs-row') && previews.length===1 && opened.length===0,'old project reply and detached hit cannot open a file');
    },styles,markup,{strict:true});
});
