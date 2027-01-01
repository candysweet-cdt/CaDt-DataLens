// Per physical tab, not per session. Aliases share a queue; absolute caps also
// apply to requests that never reach WebView (e.g. awaiting user approval).
import type {BrowserBundleDeps} from './bundles/browser-bundle.ts';

export function isBrowserStopped(ctx: any) {
    return !!(ctx.stream?.stopped || ctx.signal?.aborted || ctx.stream?.signal?.aborted || ctx.browserLive?.() === false);
}
export function browserPause(ctx: any, ms: number) {
    return new Promise<void>((resolve,reject) => {
        const end = Date.now() + ms;
        const tick = () => {
            if (isBrowserStopped(ctx)) reject(new Error('已停止浏览器操作'));
            else if (Date.now()>=end) resolve();
            else setTimeout(tick, Math.min(40, end-Date.now()));
        };
        tick();
    });
}

type Job = {run: () => void; cancel: () => void};
export function createBrowserLanes() {
    const lanes = new Map<any, Job[]>();
    return async function run<T>(key: any, ctx:any, work:()=> Promise<T>) {
        if (isBrowserStopped(ctx)) throw new Error('已停止浏览器操作');
        const jobs = lanes.get(key) || [];
        if (jobs.length>=9) throw new Error('浏览器等待队列已满（最多 8 个等待项），未发送');
        lanes.set(key, jobs);
        return new Promise<T>((resolve,reject) => {
            const until=Date.now()+5000;
            const dispose=()=>{
                clearInterval(timer);
                const index=jobs.indexOf(job);
                if (index<0) return;
                jobs.splice(index,1);
                if (!jobs.length) lanes.delete(key);
                else if (index===0) jobs[0].run();
            };
            const job:Job = {
                cancel: () => {dispose(); reject(new Error('浏览器排队超时或已停止，未发送'));},
                run: () => {
                    clearInterval(timer);
                    if (isBrowserStopped(ctx) || Date.now()>=until) return job.cancel();
                    Promise.resolve().then(work).then(resolve,reject).finally(dispose);
                },
            };
            const timer=setInterval(()=>{if (isBrowserStopped(ctx) || Date.now()>=until) job.cancel();},40);
            jobs.push(job);
            if (jobs.length===1) job.run();
        });
    };
}

type Target = {id:string; pageEpoch:string; url:string};
type Outcome = {status:'done'|'not_sent'|'result_unknown'; reason?:string; value?:any};
export async function nativeBrowserOperation(deps:BrowserBundleDeps,ctx:any,target:Target,kind:string,params:any,timeout:number):Promise<Outcome> {
    const b=deps.backend;
    if (!b.BrowserAction || !b.BrowserCancelAction || !target.pageEpoch || !target.url || timeout<1 ||
        isBrowserStopped(ctx) || ctx.session.browserTabId!==target.id || ctx.browserRevoked?.())
        return {status:'not_sent',reason:'unavailable_or_cancelled'};
    const opID=crypto.randomUUID();
    const request=JSON.stringify({kind,session:ctx.session.id,url:target.url,params});
    const end=Date.now()+timeout;
    let cancel=false;
    let interrupt!:()=>void;
    const interrupted=new Promise<null>(resolve=>{interrupt=()=>resolve(null);});
    const timer=setInterval(()=>{
        if (!cancel && (isBrowserStopped(ctx) || ctx.session.browserTabId!==target.id || Date.now()>=end || ctx.browserRevoked?.())) {
            cancel=true;
            interrupt();
            // 忽略原因：取消失败不改变本次调用已超时/停止（按 result_unknown 返回）的结论。
            Promise.resolve().then(()=>b.BrowserCancelAction(target.id,opID)).catch(()=>{});
        }
    },40);
    try {
        const result=await Promise.race([b.BrowserAction(target.id,target.pageEpoch,opID,request,Math.ceil(timeout)),interrupted]);
        if (result?.status==='not_sent') return {status:'not_sent',reason:result.reason};
        if (!cancel && Date.now()<=end && !isBrowserStopped(ctx) && ctx.session.browserTabId===target.id && !ctx.browserRevoked?.() &&
            result?.status==='done' && result.value && typeof result.value.ok==='boolean') return result;
    } catch { /* A transport failure cannot prove that the renderer did not act. */ }
    finally { clearInterval(timer); }
    return {status:'result_unknown',reason:'receipt_lost'};
}

function identityOf(deps:BrowserBundleDeps,ctx:any) {
    const s=ctx.session;
    return JSON.stringify([s.id,s.workspace,!!s.noWorkspace,ctx.browserRoot?.(),s.browserTabId,!!s.browserTabAdopted,
        !!s.planMode,deps.gate.scopeOf(s)]);
}

export function serialBrowserTools<T extends Record<string,(input:any,ctx:any)=>Promise<any>>>(deps:BrowserBundleDeps, handlers:T) {
    const run=createBrowserLanes();
    const out:any={};
    for(const [name,handler] of Object.entries(handlers)) {
        if(name==='hidden_browser_read') {out[name]=handler;continue;}
        out[name]=(input:any,ctx:any)=>{
            const session=ctx.session;
            const before=identityOf(deps,ctx);
            const task=async()=>{
                if (identityOf(deps,ctx)!==before || isBrowserStopped(ctx)) throw new Error('浏览器目标或权限已变化，未发送');
                return handler(input,ctx);
            };
            // Until construction has finished, all calls with a newly assigned
            // tab still queue behind the creator. Bound aliases share the inner lane.
            return run(session,ctx,()=>session.browserTabId?run(session.browserTabId,ctx,task):task());
        };
    }
    return out as T;
}

export async function pinnedPage(deps:BrowserBundleDeps,ctx:any,tab:any):Promise<Target> {
    const st=tab.state || await deps.backend.BrowserState(tab.id);
    if (isBrowserStopped(ctx) || !st?.pageEpoch || !st.url || st.id!==tab.id || ctx.session.browserTabId!==tab.id || st.loading || st.picking)
        throw new Error('页面切换、拾取中或浏览器版本不支持，请等待稳定后重新读取');
    return {id:st.id,pageEpoch:st.pageEpoch,url:st.url};
}

export async function waitOnPage(deps:BrowserBundleDeps,ctx:any,target:Target,cond:any,timeout:number) {
    const end=Date.now()+timeout;
    let interval=50;
    while(Date.now()<end) {
        const result=await nativeBrowserOperation(deps,ctx,target,'probe',cond,Math.min(end-Date.now(),4500));
        if (result.status!=='done' || !result.value.ok) return false;
        if(result.value.matched) return true;
        await browserPause(ctx,Math.max(0,Math.min(end-Date.now(),interval)));
        interval=Math.min(interval*2,350);
    }
    return false;
}

type SavedPage={key:string; token:string; data:string};
export function createBrowserSnapshots(deps:BrowserBundleDeps) {
    const history=new WeakMap<object,SavedPage[]>();
    return async function snapshot(ctx:any,target:Target,options:any={},timeout=4500) {
        const {mode='summary',root='',cursor=0,limit=30,since=''}=options;
        if(!['summary','text','controls','links','changes'].includes(mode) || typeof root!=='string' || root.length>300 ||
            !Number.isInteger(cursor) || cursor<0 || cursor>1000 || !Number.isInteger(limit) || limit<1 || limit>30 ||
            (mode==='changes' && !since)) throw new Error('快照参数无效；changes 需要上一份 summary 的 since 标识');
        const params={mode:mode==='changes'?'summary':mode,root,cursor,limit};
        const key=JSON.stringify([target.id,target.pageEpoch,params,identityOf(deps,ctx)]);
        const prev=history.get(ctx.session)||[];
        const base=prev.find(item=>item.key===key && item.token===since);
        if(since && !base) throw new Error('快照基线已失效，请重新读取页面摘要');
        const result=await nativeBrowserOperation(deps,ctx,target,'snapshot',params,timeout);
        if(result.status!=='done' || !result.value.ok || key!==JSON.stringify([target.id,target.pageEpoch,params,identityOf(deps,ctx)]))
            throw new Error('快照目标已变化、范围不唯一或不可用，未返回过期内容');
        const value=result.value;
        // 只保存观察契约内的字段，完整快照和差量共用这一份投影。
        const controls = Array.isArray(value.controls) ? value.controls.map(({tag,label,selector,ref,disabled}:any) =>
            ({tag,label,selector,ref,disabled})) : [];
        const links = Array.isArray(value.links) ? value.links.map(({text,href}:any) => ({text,href})) : [];
        const data={title:value.title,url:value.url,text:value.text,controls,links,
            truncated: !!value.more, nextCursor:value.more && cursor+limit<=1000 ? cursor+limit : undefined};
        const raw=JSON.stringify(data);
        if(raw.length>32000) throw new Error('页面内容过长，请调低 limit 或缩小 root');
        if(base?.data===raw) return JSON.stringify({snapshot:base.token,unchanged:true});
        const token=crypto.randomUUID().slice(0,12);
        history.set(ctx.session,[{key,token,data:raw},...prev.slice(0,3)]);
        if(!base) return JSON.stringify({snapshot:token,...data});
        const old=JSON.parse(base.data);
        const changed=Object.fromEntries(Object.entries(data).filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(old[k])).map(([k,v])=>[k,v??null]));
        return JSON.stringify({snapshot:token,changed});
    };
}

export function batchTargetValid(deps:BrowserBundleDeps,ctx:any) {
    const s=ctx.session;
    if(!s?.id || !s.browserTabId || s.browserTabAdopted || s.planMode || ctx.agentDepth>0 ||
       !['edit','auto','full'].includes(deps.gate.scopeOf(s)) || isBrowserStopped(ctx) || !ctx.browserHook)
        throw new Error('批量仅限执行模式下本会话自建的浏览器，其他目标请用逐条工具');
    const key=identityOf(deps,ctx);
    const grant=s.browserBackgroundGrant===true;
    return ()=>isBrowserStopped(ctx) || key!==identityOf(deps,ctx) || (grant && s.browserBackgroundGrant!==true);
}
