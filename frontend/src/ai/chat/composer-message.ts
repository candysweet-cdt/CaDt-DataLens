// composer-message.ts：消息仅存正文偏移、类别与组内序号，不重复存图片、文件内容和标题。
// 位置以剥掉环境与引用前缀后的正文为准。旧消息仅按有对应实物且唯一的标记恢复。
import {carryObjectProof} from './composer-object-access.ts';
import {numberComposerImages} from './composer-resources.ts';
import {newId} from '../../core/id.ts';
import {composerTextEntity,detectComposerEntity} from './composer-entities.ts';
import {composerTokenKind} from './composer-serialization.ts';
import {AI_QUOTE_KIND,quoteChipLabel} from './ai-quote.ts';
import type {ComposerAtom,ComposerPart} from './composer-document.ts';
import {composerSessionPaste,type ComposerSessionSpan} from './composer-serialization.ts';
import type {AISourceLinkDeps} from './ai-source-session-link.ts';
import {composerDisplayPolicy,type ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';

type Resource={kind:string;n:number;number:number;mediaIndex?:number;attachmentIndex?:number;sessionId?:string;tray?:boolean;delivery?:'text'|'path'|'truncated'};
type Placement={start:number;mark:string;kind:string;n:number;resource?:number;compact?:boolean};
type TextPosition={start:number;length:number;kind:string};
export type ComposerMessageLayout={v:1|2;slots:Placement[];resources?:Resource[];entities?:TextPosition[]};
const validIndex=(n:unknown):n is number=>Number.isSafeInteger(n) && Number(n)>=0 && Number(n)<1024;
const isSession=(id:string)=>/^(?:side-v1-)?session-[a-z0-9]{1,64}$/.test(id);
function cleanResource(raw:Resource):Resource|undefined {
    if(!raw || !validIndex(raw.n) || !validIndex(raw.number-1) || typeof raw.number!=='number') return;
    const {kind,n,number}=raw;
    if(kind!=='file' && number!==n+1) return;
    if(kind==='session') return typeof raw.sessionId==='string' && isSession(raw.sessionId)?{kind,n,number,sessionId:raw.sessionId}:undefined;
    if(!composerTokenKind(kind)) return;
    if(kind==='image') return validIndex(raw.mediaIndex)?{kind,n,number,mediaIndex:raw.mediaIndex,...(raw.tray===true?{tray:true}:{})}:undefined;
    if(kind===AI_QUOTE_KIND || kind==='video') return {kind,n,number};
    if(!validIndex(raw.attachmentIndex)) return;
    return {kind,n,number,attachmentIndex:raw.attachmentIndex,...(raw.delivery==='text'||raw.delivery==='path'||raw.delivery==='truncated'?{delivery:raw.delivery}:{})};
}
export function normalizeComposerLayout(value:unknown):ComposerMessageLayout|undefined {
    const raw=value as ComposerMessageLayout;
    if((raw?.v!==1 && raw?.v!==2) || !Array.isArray(raw.slots)) return;
    const resources:Resource[]=[];
    if(raw.v===2) {
        if(!Array.isArray(raw.resources) || raw.resources.length>1024) return;
        let lastMedia=-1,lastFile=-1;
        const counts=new Map<string,number>(),sessions=new Set<string>();
        for(const r of raw.resources) {
            const clean=cleanResource(r);
            if(!clean || clean.n!==(counts.get(clean.kind)||0)) return;
            counts.set(clean.kind,clean.n+1);
            if(clean.mediaIndex!=null) {
                if(clean.mediaIndex<=lastMedia) return;
                lastMedia=clean.mediaIndex;
            }
            if(clean.attachmentIndex!=null) {
                if(clean.attachmentIndex<=lastFile) return;
                lastFile=clean.attachmentIndex;
            }
            if(clean.sessionId) {
                if(sessions.has(clean.sessionId)) return;
                sessions.add(clean.sessionId);
            }
            resources.push(clean);
        }
    }
    const slots:Placement[]=[];
    for(const s of raw.slots.slice(0,1024)) {
        if(!s || !Number.isSafeInteger(s.start) || s.start<0 || !validIndex(s.n) || typeof s.mark!=='string' ||
            !s.mark.length || s.mark.length>4096 || (s.kind!=='session' && !composerTokenKind(s.kind))) continue;
        const {start,mark,kind,n,resource}=s;
        if(raw.v===2 && (!validIndex(resource) || resources[resource]?.kind!==kind || resources[resource].n!==n)) continue;
        if(raw.v===2 && kind==='session' && resources[resource!].sessionId!==mark) continue;
        slots.push({start,mark,kind,n,...(raw.v===2?{resource}:{}),...(s.compact===true?{compact:true}:{})});
    }
    const entities:TextPosition[]=[];
    if(raw.v===2 && Array.isArray(raw.entities)) for(const item of raw.entities.slice(0,256)) {
        if(!item || !composerTextEntity(item.kind) || !Number.isSafeInteger(item.start) || item.start<0 ||
            !Number.isSafeInteger(item.length) || item.length<=0 || item.length>65536) continue;
        entities.push({...carryObjectProof(item),kind:item.kind,start:item.start,length:item.length});
    }
    return raw.v===1?{v:1,slots}:{v:2,resources,slots,...(entities.length?{entities}:{})};
}
export function composerMessageLayout(text:string,items:ComposerAtom[],links:ComposerSessionSpan[]=[],verify=true) {
    const shift=text.length-text.trimStart().length;
    const slots:Placement[]=[],resources:Resource[]=[];
    const counts=new Map<string,number>(),pictures=new Map<number,number>(),sessions=new Map<string,number>();
    const numbers=numberComposerImages(items,verify);
    let media=0,attachment=0,paste=0,file=0;
    for(const item of items) {
        const kind=item.kind;
        if(kind==='element' && (item as {shot?:ComposerAtom}).shot?.kind==='image') media++;
        if(kind==='element' && !item.composerSpan) {attachment++;continue;}
        if(!composerTokenKind(kind)) {if(kind==='selection') attachment++;continue;}
        const n=counts.get(kind)||0;
        let index=resources.length;
        if(kind==='image') {
            const number=numbers.get(item)!.number;
            index=pictures.get(number)??index;
            if(index===resources.length) {
                pictures.set(number,index);resources.push({kind,n:number-1,number,mediaIndex:media++});
            }
            if(item.trayOwner || !item.composerSpan) resources[index].tray=true;
        } else {
            counts.set(kind,n+1);
            const number=kind!=='file'?n+1:item.source==='paste'?++paste:++file;
            resources.push({kind,n,number,...(kind===AI_QUOTE_KIND || kind==='video'?{}:{attachmentIndex:attachment++}),
                ...(kind==='file'?{delivery:item.delivery || (item.source==='paste' && item.path?'path':'text')}:{})});
        }
        const s=item.composerSpan;
        if(s && text.slice(s.start,s.end)===s.mark) slots.push({kind,n:resources[index].n,resource:index,start:s.start-shift,mark:s.mark,...(item.compactRef?{compact:true}:{})});
    }
    const entities:TextPosition[]=[];
    for(const link of links) {
        const {start,id,kind}=link;
        if(kind && composerTextEntity(kind)) {
            if(start>=shift && text.startsWith(id,start) && entities.length<256) entities.push({...carryObjectProof(link),kind,start:start-shift,length:id.length});
            continue;
        }
        if(!isSession(id) || !text.startsWith(id,start)) continue;
        let resource=sessions.get(id);
        if(resource==null) {
            resource=resources.length;sessions.set(id,resource);
            resources.push({kind:'session',n:sessions.size-1,number:sessions.size,sessionId:id});
        }
        slots.push({kind:'session',n:resources[resource].n,resource,start:start-shift,mark:id});
    }
    slots.sort((a,b)=>a.start-b.start);
    return slots.length || items.length || entities.length ? {composerLayout:{v:2 as const,resources,slots,...(entities.length?{entities}:{})}} : {};
}

export function composerEntitySpans(body:string,raw:unknown):ComposerSessionSpan[] {
    const layout=normalizeComposerLayout(raw);
    if(!layout) return [];
    const spans:ComposerSessionSpan[]=layout.slots.filter(s=>s.kind==='session').map(s=>({start:s.start,id:s.mark}));
    let end=0;
    for(const entry of [...layout.entities||[]].sort((a,b)=>a.start-b.start)) {
        const {start,length,kind}=entry;
        if(start<end || start+length>body.length || layout.slots.some(s=>s.start<start+length && start<s.start+s.mark.length)) continue;
        spans.push({...carryObjectProof(entry),start,id:body.slice(start,start+length),kind});end=start+length;
    }
    return spans.sort((a,b)=>a.start-b.start);
}

function legacySlots(body:string,items:ComposerAtom[]) {
    const slots:Placement[]=[];
    const counts=new Map<string,number>();
    let file=0,paste=0;
    for(const item of items) {
        const {kind,label}=item,n=counts.get(kind)||0;
        counts.set(kind,n+1);
        let mark='';
        if(kind==='image') mark=`[图片${n+1}]`;
        if(kind===AI_QUOTE_KIND) mark=`[引用${n+1}：${quoteChipLabel(item)}]`;
        if(kind==='skill') mark=`[技能：${label}]`;
        if(kind==='file') mark=item.source==='paste'?`[粘贴文本${++paste}]`:`[文件${++file}：${label}]`;
        if(!mark) continue;
        const start=body.indexOf(mark);
        if(start>=0 && body.indexOf(mark,start+1)<0) slots.push({kind,n,start,mark});
    }
    return slots;
}

// 气泡与原地编辑共用同一匹配结果；未认领的附件仍留在原卡片区。
export function splitComposerMessage(body:string,items:ComposerAtom[],options:{layout?:unknown;settings?:ComposerDisplaySettings;links?:AISourceLinkDeps}) {
    const policy=composerDisplayPolicy(options.settings);
    const layout=normalizeComposerLayout(options.layout);
    const slots=layout?.slots ?? (options.layout?[]:legacySlots(body,items));
    if(layout?.entities?.length && policy.rich) {
        for(const entry of composerEntitySpans(body,layout)) {
            const {start,kind,id}=entry;
            if(kind && policy.enabled(kind)) slots.push({...carryObjectProof(entry),start,kind,n:0,mark:id});
        }
    }
    const groups=new Map<string,ComposerAtom[]>();
    for(const item of items) {
        if(!groups.has(item.kind)) groups.set(item.kind,[]);
        groups.get(item.kind)!.push(item);
    }
    const used=new Set<ComposerAtom>(),inline=new Set<ComposerAtom>(),parts:ComposerPart[]=[];
    let at=0;
    for(const slot of slots.sort((a,b)=>a.start-b.start)) {
        const {kind,n,start,mark,resource,compact}=slot;
        if(start<at || !body.startsWith(mark,start)) continue;
        const meta=resource==null?undefined:layout?.resources?.[resource];
        let item=composerTextEntity(kind)?detectComposerEntity(mark,policy.enabled,kind):groups.get(kind)?.[n];
        if(item?.raw) Object.assign(item,carryObjectProof(slot));
        if(kind==='video' && (!item?.data || mark!==`[视频${n+1}]`)) continue;
        if(kind==='element' && mark!==`[网页元素${n+1}]`) continue;
        if(kind==='session') {
            if(!policy.inline({kind}) || mark.trim()!==mark) continue;
            const chip=composerSessionPaste(mark,options.links)[0];
            if(typeof chip==='string') continue;
            item=chip;
        }
        if(!item || (used.has(item) && !(kind==='image' && meta))) continue;
        if(kind==='image' && (!item.data || mark!==`[图片${n+1}]`)) continue;
        if(start>at) parts.push(body.slice(at,start));
        used.add(item);
        if(policy.inline(item) || (kind==='image' && policy.rich && compact)) {
            if(!compact || !meta?.tray || policy.inline(item)) inline.add(item);
            parts.push(kind==='image'?{...item,id:newId('pos-'),resourceId:item.resourceId||item.id,compactRef:compact}:item);
        } else if(kind==='image') parts.push(`图 ${n+1}`);
        at=start+mark.length;
    }
    if(at<body.length) parts.push(body.slice(at));
    return {parts,inline,tray:items.filter(i=>!inline.has(i))};
}
