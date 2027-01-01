// composer-document.ts：文档由非空文本段和不可拆分的附件引用组成。
// 偏移只统计文字 UTF-16 长度和原子节点数，不依赖路径或显示标签长度。
export type ComposerAtom = {id:string;kind:string;label:string;path?:string;content?:string;
    trayOffset?:number;sessionId?:string;source?:string;index?:number;scope?:string;name?:string;mime?:string;data?:string;
    delivery?:'text'|'path'|'truncated';resourceId?:string;width?:number;height?:number;compactRef?:boolean;trayOwner?:boolean;
    raw?:string;target?:string;expanded?:boolean;showRaw?:boolean;shot?:ComposerAtom;preview?:string;
    textStats?:{lines:number;bytes:number;chars:number};
    start?:{line:number;column:number};end?:{line:number;column?:number};
    composerSpan?:{v:1;start:number;end:number;mark:string}};
export type ComposerPart = string | ComposerAtom;
export type ComposerRange = {anchor:number;focus:number};
export type ComposerFrame = {parts:ComposerPart[];range:ComposerRange};
export function composerLength(parts:ComposerPart[]) {
    return parts.reduce((n,p)=>n+(typeof p==='string'?p.length:1),0);
}
export function sliceComposer(parts:ComposerPart[], from:number, to=Infinity) {
    const result:ComposerPart[]=[];
    let pos=0;
    for (const part of parts) {
        if (pos>=to) break;
        const next=pos+(typeof part==='string'?part.length:1);
        if (next>from && from<to) result.push(typeof part==='string'?part.slice(Math.max(0,from-pos),to-pos):part);
        pos=next;
    }
    return result;
}
export function composerParts(parts:ComposerPart[]) {
    const result:ComposerPart[]=[];
    for (const part of parts) {
        if (!part) continue;
        const last=result.at(-1);
        if (typeof part==='string' && typeof last==='string') result[result.length-1]=last+part;
        else result.push(part);
    }
    return result;
}
export function spliceComposer(frame:ComposerFrame, insert:ComposerPart[]):ComposerFrame {
    const {parts,range:{anchor,focus}}=frame;
    const start=Math.min(anchor,focus),end=Math.max(anchor,focus);
    const caret=start+composerLength(insert);
    return {parts:composerParts([...sliceComposer(parts,0,start),...insert,...sliceComposer(parts,end)]),
        range:{anchor:caret,focus:caret}};
}
export function composerBoundary(parts:ComposerPart[], offset:number, delta:1|-1) {
    const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
    let start=0;
    for (const p of parts) {
        const end=start+(typeof p==='string'?p.length:1);
        const index=offset-start+(delta<0?-1:0);
        if (index>=0 && index<end-start) {
            if (typeof p!=='string') return offset+delta;
            const cluster=segmenter.segment(p).containing(index)!;
            return start+cluster.index+(delta>0?cluster.segment.length:0);
        }
        start=end;
    }
    return offset;
}
