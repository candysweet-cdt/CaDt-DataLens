// @ts-check
// 每个窗口一份应用对象表。定位点只携带归属摘要、对象键和版本，不携带标题、路径或权限。
// 来源菜单与拖放只在当前窗口传递选择；provider 永远拿宿主确认的根，不把定位点当路径。
import {sha256Hex} from './model-catalog-v2-digest.ts';
import {legacyPathKey,fsPathEquals} from '../path-key.ts';
import {copyTextToClipboard} from '../clipboard.ts';

export const OBJECT_KINDS={patch:'补丁',plan:'计划',git:'Git 分支',agent:'子代理',term:'终端',job:'后台任务',browser:'浏览器标签'} as const;
export type ObjectKind=keyof typeof OBJECT_KINDS;
export type ObjectTarget={kind:ObjectKind;id:string;version?:string;label?:string;root?:string;sessionId?:string};
export type ObjectContext={root:string;sessionId:string;windowId:string};
export const objectStateLabels={ok:'正常',running:'运行中',done:'已完成',updated:'已更新',expired:'已失效',denied:'无权访问',history:'历史记录'} as const;
export type ObjectResult={state:keyof typeof objectStateLabels;label?:string;text?:string;open?:()=>void;revision?:string};
export type ObjectProvider={kind:ObjectKind;search:(ctx:ObjectContext,query:string)=>Promise<ObjectTarget[]>;resolve:(ctx:ObjectContext,target:ObjectTarget)=>Promise<ObjectResult>};
const live=(kind:ObjectKind)=>['term','job','browser','agent'].includes(kind);
const field=(s:unknown):s is string=>typeof s==='string' && s.length>0 && s.length<=512 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(s) && s!=='.' && s!=='..';
const encode=(s:string)=>encodeURIComponent(s).replace(/~/g,'%7E');
const owner=(root:string)=>sha256Hex(root.startsWith('/') && !root.startsWith('//')?root:legacyPathKey(root)).slice(0,32);
// 辅助请求（压缩、标题、侧聊摘录等）也不能携带对象键。编码后的定位点完全由 ASCII 组成。
export function maskObjectLocators(source:string) {
    return source.replace(/cadt-ref:\/\/[a-z]+\/[a-f0-9]{32}~[\w%~.!'()*-]*\/[\w%~.!'()*-]+/gi,'[本地对象]');
}
function format(t:ObjectTarget,bucket:string,windowKey:string) {
    const scope=[bucket,t.sessionId?encode(t.sessionId):'',windowKey].join('~');
    return `cadt-ref://${t.kind}/${scope}/${encode(t.id)}`+(t.version?'~'+encode(t.version):'');
}
export function parseObjectLocator(raw:string) {
    if(typeof raw!=='string'||raw.length>4096) return;
    const match=/^cadt-ref:\/\/([a-z]+)\/([a-f0-9]{32})~([^/~]*)~([a-f0-9]*)\/([^/~]+)(?:~([^/~]+))?$/.exec(raw);
    if(!match || !Object.hasOwn(OBJECT_KINDS,match[1])) return;
    const [,name,bucket,session,windowKey,id,version]=match,kind=name as ObjectKind;
    if(live(kind)?windowKey.length!==32:!!windowKey) return;
    if(['term','job','browser'].includes(kind)&&!version) return;
    if(['agent','plan','job','browser'].includes(kind) && !session) return;
    try {
        const target:ObjectTarget={kind,id:decodeURIComponent(id),...(session?{sessionId:decodeURIComponent(session)}:{}),...(version?{version:decodeURIComponent(version)}:{})};
        if(!field(target.id)||(session&&!field(target.sessionId))||(version&&!field(target.version))||format(target,bucket,windowKey)!==raw) return;
        return {target,bucket,windowKey};
    } catch {return undefined;}
}
export function objectLocator(t:ObjectTarget,windowId:string) {
    if(!legacyPathKey(t.root)||!field(t.id)||!Object.hasOwn(OBJECT_KINDS,t.kind)||(live(t.kind)&&!windowId)) return;
    try {
        const raw=format(t,owner(t.root!),live(t.kind)?sha256Hex(windowId).slice(0,32):'');
        if(parseObjectLocator(raw)) return raw;
    } catch {return undefined;}
}

type Ports={context:(id?:string)=>ObjectContext|undefined;enabled:(kind:string)=>boolean;
    paths?:{findFiles:(root:string,pattern:string)=>Promise<{files?:{name:string;path:string;dir:string}[];directories?:string[]}|null>;joinPath:(root:string,path:string)=>string};
    sessions:(ctx:ObjectContext,query:string)=>{id:string;label:string}[];
    insert:(target:ObjectTarget)=>boolean;flash:(msg:string,error?:boolean)=>void;
    menu:(items:{label:string;icon:string;action:()=>void}[],x:number,y:number,options:{variant:'compact'})=>void};
export class ObjectRegistry {
    private providers=new Map<ObjectKind,ObjectProvider>();
    private seen=new Map<string,string>();
    ports:Ports;
    constructor(ports:Ports,providers:ObjectProvider[]) {
        this.ports=ports;
        for(const p of providers) {
            if(this.providers.has(p.kind)) throw Error('重复注册对象来源：'+p.kind);
            this.providers.set(p.kind,p);
        }
    }
    context(id?:string) {
        const c=this.ports.context(id);
        return c && (!id || id===c.sessionId)?{...c}:undefined;
    }
    allows(ctx:ObjectContext,raw:string) {
        const value=parseObjectLocator(raw);
        if(!value || !ctx.root || !ctx.sessionId || !this.ports.enabled(value.target.kind) || !this.providers.has(value.target.kind)) return;
        if(value.bucket!==owner(ctx.root) || (value.windowKey && value.windowKey!==sha256Hex(ctx.windowId).slice(0,32))) return;
        const t=value.target;
        if(t.sessionId && t.sessionId!==ctx.sessionId) return;
        return {...t,root:ctx.root};
    }
    async resolve(ctx:ObjectContext,raw:string):Promise<ObjectResult> {
        const t=this.allows(ctx,raw);
        if(!t) return {state:'denied'};
        try {
            const result=await this.providers.get(t.kind)!.resolve(ctx,t);
            const next=this.context(ctx.sessionId);
            if(!next || next.sessionId!==ctx.sessionId || next.windowId!==ctx.windowId || !fsPathEquals(next.root,ctx.root) || !this.allows(next,raw)) return {state:'denied'};
            if(result.revision && !t.version && !['denied','expired'].includes(result.state)) {
                const prior=this.seen.get(raw);
                if(this.seen.size>=256) this.seen.delete(this.seen.keys().next().value!);
                this.seen.set(raw,result.revision);
                if(prior && prior!==result.revision) return {...result,state:'updated'};
            }
            return result;
        } catch {return {state:'expired'};}
    }
    async search(ctx:ObjectContext,query:string,filter:string) {
        const providers=[...this.providers.values()].filter(p=>(!filter||p.kind===filter)&&this.ports.enabled(p.kind));
        const groups=await Promise.all(providers.map(async p=>{
            try {
                const targets=await p.search(ctx,query);
                return targets.slice(0,filter?12:3).filter(t=>{
                    const raw=t.kind===p.kind && objectLocator(t,ctx.windowId);
                    return !!raw && !!this.allows(ctx,raw);
                });
            } catch {return [];}
        }));
        return groups.flat().slice(0,16);
    }
}
let current:ObjectRegistry|undefined;
export function installComposerObjects(registry:ObjectRegistry) {
    current=registry;
    return ()=>{if(current===registry) current=undefined;};
}
export const composerObjectHub=()=>current;
export function objectSourceActions(targets:ObjectTarget[]) {
    const hub=current,ctx=hub?.context();
    if(!hub || !ctx) return [];
    return targets.flatMap(value=>{
        const t={...value},raw=objectLocator(t,ctx.windowId);
        if(!raw || !hub.allows(ctx,raw)) return [];
        const suffix=targets.length>1?(t.version?'（固定版本）':'（当前）'):'';
        const valid=()=>{
            const next=hub.context();
            return current===hub && next?.sessionId===ctx.sessionId && next.windowId===ctx.windowId && !!hub.allows(next,raw);
        };
        return [{label:'引用到 AI 输入框'+suffix,icon:'quote',run:()=>{
            if(!valid() || !hub.ports.insert(t)) hub.ports.flash('当前输入框无法引用该对象',true);
        }},{label:'复制对象定位点'+suffix,icon:'copy',run:()=>{
            if(!valid()) return hub.ports.flash('会话已切换',true);
            void copyTextToClipboard(raw).then(ok=>hub.ports.flash(ok?'已复制定位点':'复制失败',!ok));
        }}];
    });
}
const mime='application/x-cadt-reference';
let drag:{token:string;target:ObjectTarget;expires:number;owner:HTMLElement;session:string}|undefined;
export function bindObjectDrag(el:HTMLElement,get:()=>ObjectTarget[]) {
    el.draggable=true;
    el.addEventListener('dragstart',event=>{
        const ctx=current?.context(),target=get()[0];
        if(!ctx || !target || !event.dataTransfer || !event.isTrusted) return;
        const raw=objectLocator(target,ctx.windowId);
        if(!raw || !current?.allows(ctx,raw)) return;
        const token=crypto.randomUUID();
        drag={token,target:{...target},expires:Date.now()+30000,owner:el,session:ctx.sessionId};
        event.dataTransfer.setData(mime,token);
    });
    el.addEventListener('dragend',()=>{if(drag?.owner===el) drag=undefined;});
}
export function objectSourceDrag(e:DragEvent,session:string) {
    if(!e.dataTransfer?.types.includes(mime)) return;
    e.preventDefault();e.stopImmediatePropagation();
    if(e.type!=='drop') return;
    const ticket=drag;drag=undefined;
    if(e.isTrusted && ticket && ticket.session===session && ticket.expires>Date.now() && ticket.token===e.dataTransfer.getData(mime)) return ticket.target;
}
export function bindObjectSource(el:HTMLElement,get:()=>ObjectTarget[]) {
    bindObjectDrag(el,get);
    el.addEventListener('contextmenu',event=>{
        const rows=objectSourceActions(get());
        if(!rows.length || event.defaultPrevented) return;
        event.preventDefault();event.stopPropagation();
        current?.ports.menu(rows.map(({label,icon,run})=>({label,icon,action:run})),event.clientX,event.clientY,{variant:'compact'});
    });
}
