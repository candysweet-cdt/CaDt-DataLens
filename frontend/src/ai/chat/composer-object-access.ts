// composer-object-access.ts：来源选择与请求编号是两种不同的凭据。Symbol 不进 JSON、剪贴板或 IPC；
// 请求授权仅在实际发送时建立，绑定会话对象、消息、流及轮号，读取前原子消费。
import {composerObjectHub,objectLocator,parseObjectLocator,OBJECT_KINDS,objectStateLabels,type ObjectTarget} from '../../core/ai-settings/composer-objects.ts';
import {fsPathEquals} from '../../core/path-key.ts';

export const objectProof=Symbol('composer-selection');
type Proof={raw:string;sessionId:string;windowId:string;expires:number};
type Carrier={[objectProof]?:Proof};
const issued=new WeakSet<Proof>();
export function selectComposerObject(target:ObjectTarget,sessionId:string) {
    const hub=composerObjectHub(),ctx=hub?.context(sessionId);
    if(!ctx || ctx.sessionId!==sessionId) return;
    const raw=objectLocator(target,ctx.windowId);
    if(!raw || !hub?.allows(ctx,raw)) return;
    const proof=Object.freeze({raw,sessionId,windowId:ctx.windowId,expires:Date.now()+3600000});
    issued.add(proof);
    return {raw,[objectProof]:proof};
}
export function carryObjectProof(from:unknown) {
    const proof=(from as Carrier)?.[objectProof];
    return proof && issued.has(proof)?{[objectProof]:proof}:{};
}
type Candidate={ref:string;proof:Proof;kind:string};
export function objectRequestRefs() {
    const refs:Candidate[]=[];
    return {refs,add:(raw:string,position:unknown)=>{
        const proof=(position as Carrier)?.[objectProof];
        const t=parseObjectLocator(raw)?.target;
        if(!proof || !t || !issued.has(proof) || proof.raw!==raw || proof.expires<=Date.now() || refs.length>=16) return;
        const ref='R'+Array.from(crypto.getRandomValues(new Uint8Array(8)),b=>b.toString(16).padStart(2,'0')).join('');
        refs.push({ref,proof,kind:t.kind});return ref;
    }};
}
type Source={message:any;body:string;content:string;refs:Candidate[]};
const turns=new WeakMap<object,WeakSet<object>>();
export function bindObjectTurn(stream:object,message:object) {
    const entries=turns.get(stream) || new WeakSet<object>();
    entries.add(message);turns.set(stream,entries);
}
const projected=new WeakMap<object,Source>();
export function stageComposerObjects(item:any,message:any,refs:Candidate[]) {
    if(refs.length && !message.crossSession && !message.app && !message.notice && !message.systemNote)
        projected.set(item,{message,body:message.content,content:item.content,refs:refs.slice()});
}
type Lease={proof:Proof;owns:()=>boolean};
const active=new WeakMap<object,Map<string,Lease>>();
export function releaseObjectRequest(session:object) {active.delete(session);}
// 仅按发出前的原位置与完整内容对账，重号和改写均保守失效，不反查原文。
export function captureObjectRequest(items:any[]) {
    const sources=items.map(item=>projected.get(item));
    let committed=false;
    return (session:any,sent:any[],stream:object,owns:()=>boolean)=>{
        if(committed) return;
        committed=true;
        releaseObjectRequest(session);
        if(!sources.some(Boolean)) return;
        const leases=new Map<string,Lease>();
        active.set(session,leases);
        const hub=composerObjectHub(),ctx=hub?.context(session.id);
        if(!ctx || !hub || !Array.isArray(session.messages)) return;
        const scope=session.scope,workspace=session.workspace,plan=session.planMode;
        for(const [i,source] of sources.entries()) {
            if(!source || !turns.get(stream)?.has(source.message) || sent[i]?.role!=='user' || sent[i].content!==source.content) continue;
            for(const {ref,proof,kind} of source.refs) {
                if(leases.size>=16 || !issued.has(proof) || proof.sessionId!==session.id || proof.windowId!==ctx.windowId || !hub.allows(ctx,proof.raw)) continue;
                const row=`<object ref="${ref}" kind="${kind}"/>`;
                if(!source.content.includes(row) || !source.content.includes(`[${ref}]`) ||
                    sent.reduce((n,m)=>n+(typeof m?.content==='string'?m.content.split(ref).length-1:0),0)!==2) continue;
                leases.set(ref,{proof,owns:()=>owns() && active.get(session)===leases && session.scope===scope && session.workspace===workspace &&
                    session.planMode===plan && session.id===proof.sessionId && session.messages.includes(source.message) && source.message.content===source.body &&
                    hub===composerObjectHub() && fsPathEquals(hub.context(session.id)?.root,ctx.root) && proof.expires>Date.now() && !!hub.allows(ctx,proof.raw)});
            }
        }
    };
}
export async function readComposerObject(session:object,input:Record<string,unknown>,approve:(summary:string)=>Promise<boolean>) {
    const {ref,view='summary',offset=0,limit=2000}=input;
    if(typeof ref!=='string'||!/^R[a-f0-9]{16}$/.test(ref)||!['summary','content'].includes(view as string) ||
        typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||offset>65535 ||
        typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>4096 ||
        Object.keys(input).some(k=>!['ref','view','offset','limit'].includes(k))) throw Error('引用参数无效');
    const leases=active.get(session),lease=leases?.get(ref);
    leases?.delete(ref);
    const reject=()=>{throw Error('引用不可用、已过期或未授权');};
    if(!lease?.owns()) return reject();
    const hub=composerObjectHub(),ctx=hub?.context(lease.proof.sessionId);
    const raw=lease.proof.raw,t=ctx && hub?.allows(ctx,raw);
    if(!hub || !ctx || !t) return reject();
    const name=OBJECT_KINDS[t.kind];
    if(!await approve(`${name} · ${t.id.slice(0,80)} · ${view==='content'?`只读内容 ${offset} 起最多 ${limit} 字符`:'仅状态'}`) || !lease.owns()) return reject();
    const result=await hub.resolve(ctx,raw);
    if(!lease.owns() || result.state==='denied' || result.state==='expired') return reject();
    const summary=`${name} · ${objectStateLabels[result.state]}`;
    if(view==='summary') return summary;
    if(typeof result.text!=='string') return reject();
    const text=result.text.slice(0,65536);
    return `${summary} · ${offset}/${text.length}\n`+text.slice(offset,offset+limit);
}
