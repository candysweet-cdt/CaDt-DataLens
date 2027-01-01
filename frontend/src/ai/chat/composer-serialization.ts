// composer-serialization.ts：正文标记只作为可读投影，不能从用户键入的字符串创建附件。
// 位置随已有附件进草稿与队列，写时复制，避免后续编辑改动刚提交的快照。
import {relativeToFsRoot,toPosixPath} from '../../core/path-key.ts';
import {AI_QUOTE_KIND,quoteChipLabel,type splitQuotePrefix} from './ai-quote.ts';
import type {ComposerAtom,ComposerPart,ComposerRange} from './composer-document.ts';
import {numberComposerImages} from './composer-resources.ts';
import {newId} from '../../core/id.ts';
import {composerEntityRegistry,composerTextEntity,detectComposerEntity} from './composer-entities.ts';
import {carryObjectProof} from './composer-object-access.ts';
import {resolveSourceLink,type AISourceLinkDeps} from './ai-source-session-link.ts';

// 会话链接是正文的显示属性，不是附件。只检查本次粘贴值，绝不拼接光标两侧的字符。
export type ComposerSessionSpan={start:number;id:string;kind?:string;showRaw?:boolean};
function sessionChip(id:string,links?:AISourceLinkDeps):ComposerAtom|null {
    if(!links || !/^(?:side-v1-)?session-[a-z0-9]{1,64}$/.test(id)) return null;
    const target=resolveSourceLink(links,id);
    if(target?.state!=='open') return null;
    return {kind:'session',id:newId('link-'),sessionId:id,label:target.title || id};
}
export function composerSessionPaste(text:string,links?:AISourceLinkDeps):ComposerPart[] {
    const id=text.trim();
    const chip=sessionChip(id,links);
    if(!chip) return [text];
    const start=text.indexOf(id);
    return [text.slice(0,start),chip,text.slice(start+id.length)].filter(Boolean);
}

export function composerTokenKind(kind:string) {
    return kind!=='paste' && composerEntityRegistry.get(kind)?.form==='atom';
}
// 三类编号分别递增；每次投影重新计数，拖动、删除与恢复都以可见顺序为准。
function markerWriter(root:string,parts:ComposerPart[]) {
    const images=numberComposerImages(parts);
    let quote=0, file=0, paste=0, element=0, video=0;
    return (item:ComposerAtom)=>{
        if (item.kind==='element') return `[网页元素${++element}]`;
        if (item.kind==='video') return `[视频${++video}]`;
        if (item.kind===AI_QUOTE_KIND) return `[引用${++quote}：${item.label}]`;
        if (item.kind==='image') return `[图片${images.get(item)!.number}]`;
        if (item.kind==='file') return item.source==='paste'?`[粘贴文本${++paste}]`:`[文件${++file}：${item.label}]`;
        return composerMarker(item,root);
    };
}
function composerMarker(item:ComposerAtom,root:string) {
    if (item.kind==='skill') return `[技能：${item.label}]`;
    const path=relativeToFsRoot(root,item.path)||toPosixPath(item.path)||item.label;
    const range=item.start && item.end ? `:${item.start.line}:${item.start.column}-${item.end.line}:${item.end.column}`:'';
    return '@'+(/\s/.test(path)?JSON.stringify(path):path)+range;
}
// 选区投影沿用全文编号；仅当两个相邻的会话引用都被选中时保留中间的分隔空格。
export function composerSelectionText(parts:ComposerPart[],root:string,{anchor,focus}:ComposerRange) {
    const start=Math.min(anchor,focus),end=Math.max(anchor,focus);
    if(start===end) return '';
    const marker=markerWriter(root,parts);
    let pos=0,text='',previousSession=false;
    for(const part of parts) {
        if(pos>=end) break;
        if(typeof part==='string') {
            if(pos+part.length>start) text+=part.slice(Math.max(0,start-pos),end-pos);
            pos+=part.length;previousSession=false;continue;
        }
        const selected=pos++>=start;
        if(part.kind.startsWith('pending-')) continue;
        const session=part.kind==='session' && part.sessionId;
        const value=session || part.raw || marker(part);
        if(selected) text+=(session && previousSession?' ':'')+value;
        previousSession=selected && !!session;
    }
    return text;
}
export function projectComposer(parts:ComposerPart[],root:string,links?:ComposerSessionSpan[]) {
    let text='';
    const marker=markerWriter(root,parts);
    const items:ComposerAtom[]=[];
    let previousSession=false;
    for (const part of parts) {
        if (typeof part==='string') { text+=part;previousSession=false;continue; }
        if (part.kind==='session' && part.sessionId) {
            if(previousSession) text+=' ';
            previousSession=true;
            links?.push({start:text.length,id:part.sessionId});
            text+=part.sessionId;
            continue;
        }
        if (part.kind==='pending-image' || part.kind==='pending-file') continue;
        previousSession=false;
        if(composerTextEntity(part.kind) && part.raw) {
            links?.push({...carryObjectProof(part),start:text.length,id:part.raw,kind:part.kind,...(part.showRaw?{showRaw:true}:{})});
            text+=part.raw;continue;
        }
        const mark=marker(part);
        const start=text.length;
        text+=mark;
        const {showRaw,expanded,...attachment}=part;
        items.push({...attachment,composerSpan:{v:1,start,end:text.length,mark}});
    }
    return {text,items};
}
// 入队与侧聊提交都会 trim；位移必须应用于副本，不能污染失败回填持有的原始位置。
export function trimComposerPayload(raw:string,attachments:ComposerAtom[]) {
    const shift=raw.length-raw.trimStart().length;
    return {text:raw.trim(),attachments:attachments.map(item=>{
        const span=item.composerSpan;
        return shift && span ? {...item,composerSpan:{...span,start:span.start-shift,end:span.end-shift}} : item;
    })};
}
export function recoverComposer(text:string,items:ComposerAtom[],root:string,spans?:ComposerSessionSpan[],links?:AISourceLinkDeps) {
    let offset=0;
    // 仅在附件间的原文段内按草稿记录还原；重查标题和归档状态，过期或错位时保留 ID。
    let cursor=0;
    function appendText(end:number) {
        while(spans && cursor<spans.length) {
            const span=spans[cursor++];
            if(!span || !Number.isInteger(span.start) || span.start<offset || typeof span.id!=='string') continue;
            if(span.start>=end) {cursor--;break;}
            if(span.start+span.id.length>end || !text.startsWith(span.id,span.start)) continue;
            const chip=span.kind && composerTextEntity(span.kind)?detectComposerEntity(span.id,()=>true,span.kind):sessionChip(span.id,links);
            if(!chip) continue;
            Object.assign(chip,carryObjectProof(span));
            if(span.showRaw) chip.showRaw=true;
            if(span.start>offset) result.push(text.slice(offset,span.start));
            result.push(chip);
            offset=span.start+span.id.length;
        }
        if(end>offset) result.push(text.slice(offset,end));
    }
    const result:ComposerPart[]=[];
    const seen=new Set<string>();
    const sorted=items.filter(i=>i?.composerSpan?.v===1 && composerTokenKind(i.kind))
        .sort((a,b)=>a.composerSpan!.start-b.composerSpan!.start);
    const marker=markerWriter(root,sorted);
    for (const item of sorted) {
        const {start,end,mark}=item.composerSpan!;
        const expected=marker(item);
        if (!item.id || seen.has(item.id) || !Number.isInteger(start) || !Number.isInteger(end) || start<offset || end>text.length ||
            mark!==text.slice(start,end) || mark!==expected) continue;
        appendText(start);
        result.push(item);
        seen.add(item.id);
        offset=end;
    }
    appendText(text.length);
    return result;
}

// 已发消息只保留引用前缀、图片数组和附件快照。只有能逐项对上的唯一标记才隐藏，
// 重复文本无法区分手写与自动插入，宁可保留。此投影不参与复制、重发或请求构造。
export function composerBubbleText(parsed:ReturnType<typeof splitQuotePrefix>,files:{kind:string;label:string;source?:string}[],images:number) {
    const {body,quotes}=parsed;
    if(!body.includes('[')) return body;
    const marks=quotes.map((q,i)=>`[引用${i+1}：${quoteChipLabel(q)}]`);
    let file=0,paste=0;
    for(const item of files) {
        if(item.kind==='file') marks.push(item.source==='paste'?`[粘贴文本${++paste}]`:`[文件${++file}：${item.label}]`);
        if(item.kind==='skill') marks.push(`[技能：${item.label}]`);
    }
    for(let i=1;i<=images;i++) marks.push(`[图片${i}]`);
    const spans=marks.flatMap(mark=>{
        const start=body.indexOf(mark);
        return start<0 || body.indexOf(mark,start+1)>=0 ? [] : [{start,end:start+mark.length}];
    }).sort((a,b)=>a.start-b.start);
    if(!spans.length) return body;
    let text='',at=0;
    for(const span of spans) {
        if(span.start<at) continue;
        text+=body.slice(at,span.start);
        at=span.end;
    }
    return (text+body.slice(at)).trim();
}
