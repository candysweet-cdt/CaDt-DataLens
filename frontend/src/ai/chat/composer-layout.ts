// composer-layout.ts：调整显示偏好时收回行内附件，去掉它们的正文占位但保留实物。
// 不持有 DOM；仅对已确认的结构节点操作，永远不从普通文字猜测附件。
import {composerParts,composerLength, type ComposerAtom,type ComposerPart} from './composer-document.ts';
import {composerTokenKind} from './composer-serialization.ts';
import type {composerDisplayPolicy} from '../../core/ai-settings/composer-display.ts';

type Policy=ReturnType<typeof composerDisplayPolicy>;
export function layoutComposerFrame(parts:ComposerPart[],items:ComposerAtom[],policy:Policy,previous?:Policy) {
    const visible:ComposerPart[]=[],tray:ComposerAtom[]=[];
    const seen=new Set<string>();
    let offset=0;
    let previousSession=false;
    for(const part of parts) {
        const session=typeof part!=='string' && part.kind==='session';
        if(session && previousSession && !policy.inline(part)) {visible.push(' ');offset++;}
        previousSession=session;
        if(typeof part==='string') {visible.push(part);offset+=part.length;continue;}
        seen.add(part.id);
        if(policy.inline(part) || (part.compactRef && policy.rich)) {visible.push(part);offset++;continue;}
        if(part.raw) {visible.push(part.raw);offset+=part.raw.length;continue;}
        if(part.kind==='session') {
            const id=part.sessionId || '';
            visible.push(id);offset+=id.length;
        } else {
            const {composerSpan,...clean}=part;
            tray.push({...clean,trayOffset:offset});
        }
    }
    const returning:ComposerAtom[]=[];
    for(const item of items) {
        if(seen.has(item.id)) continue;
        if(item.kind==='image' && item.trayOwner && parts.some(p=>typeof p!=='string' && p.compactRef && p.resourceId===item.resourceId)) {
            tray.push(item);continue;
        }
        if(composerTokenKind(item.kind) && policy.inline(item) &&
            (item.trayOffset!=null || (previous && !previous.inline(item)))) returning.push(item);
        else tray.push(item);
    }
    // 旧附件栏没有落点，回到末尾；有落点的按原顺序复位。保留首尾空白。
    const end=composerLength(visible);
    const pos=(a:ComposerAtom)=>Math.min(end,Math.max(0,a.trayOffset??end));
    returning.sort((a,b)=>pos(a)-pos(b));
    let index=0;
    const result:ComposerPart[]=[];
    const append=()=>{
        const {trayOffset,...clean}=returning[index++];
        result.push(clean);
    };
    offset=0;
    for(const part of visible) {
        while(index<returning.length && pos(returning[index])<=offset) append();
        if(typeof part!=='string') {result.push(part);offset++;continue;}
        let start=0;
        while(index<returning.length && pos(returning[index])<offset+part.length) {
            const stop=pos(returning[index])-offset;
            result.push(part.slice(start,stop));start=stop;append();
        }
        result.push(part.slice(start));offset+=part.length;
    }
    while(index<returning.length) append();
    return {parts:composerParts(result),tray};
}
