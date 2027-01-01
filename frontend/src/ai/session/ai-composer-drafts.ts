// ai-composer-drafts.ts：输入框草稿的按会话 / 按工作区暂存。
//
// 架构评估第二阶段切口（原 ai-panel.js:11141-11244，约 104 行）。
//
// 为什么先做这个（而不是方案里的提交 7）：草稿的**状态归属是干净的**——两张表本来就是
// 独立容器，读写规则（何时存、何时删、何时转存到工作区槽、何时取走）可以被单独跑一遍；
// 而提交 7 的 `renderMessagesInner` 是渲染协调者，搬它只是把 36 个依赖换了个文件。
//
// 语义（改动按行为变化评审）：
//   ① **按会话隔离**：在 A 粘的图片 / 写了一半的话绝不能被发到 B；
//   ② **文本落 localStorage、附件只留内存**：附件可能含大体积 dataURL，不能进 KV；
//   ③ 输入框被清空等于「这条草稿不要了」——删掉而不是存一条空的（否则下次切回来自动填回旧字）；
//   ④ **空会话切走会被删掉**，草稿转存到它所属工作区槽，下次在该工作区新建会话时回填
//      ——不同工作区的草稿互不串门；取用即清空（一次性）。
import {createDraftChannel,type ComposerDraft} from './conversation-drafts.ts';
import {AI_QUOTE_KIND} from '../chat/ai-quote.ts';
import {numberComposerImages} from '../chat/composer-resources.ts';
import {newId} from '../../core/id.ts';
import type {ComposerAtom} from '../chat/composer-document.ts';
import type {ComposerSessionSpan} from '../chat/composer-serialization.ts';
import {draftLSKey, wsDraftLSKey} from '../../core/storage-keys.ts';
import {kvGetJson, kvRemove, kvSetJson} from '../../core/kv-store.ts';
import {sessionDrafts, workspaceDraftMap} from './ai-session-list-state.ts';

type SessionLike = any;
/** 一条草稿：正文 + 附件（附件不落盘）。 */
import {carryObjectProof} from '../chat/composer-object-access.ts';
export type {ComposerDraft} from './conversation-drafts.ts';

// 只保留与正文一致的定位信息，不保存会话标题或目标内容。
function linkFields(text:string, spans?:ComposerSessionSpan[]) {
    const links=Array.isArray(spans)?spans.filter(s=>s && Number.isInteger(s.start) && s.start>=0 &&
        typeof s.id==='string' && s.id.length>0 && text.startsWith(s.id,s.start)).map(span=>{
            const {start,id,kind,showRaw}=span;
            return {...carryObjectProof(span),start,id,...(kind?{kind}:{}),...(showRaw?{showRaw:true}:{})};
        }):[];
    return links.length?{links}:{};
}

// 草稿和排队消息共用：不持久化媒体内容，也不把同一张图的多次引用变成多个警告。
export function missingMediaAttachment() {
    return {kind:'missing-media', id:newId('missing-'), label:'图片未恢复，请移除并重新附加'};
}
export function losesComposerImage(items:any[]) {
    return items.some(i=>i?.kind==='image' || (i?.kind==='video' && i.composerSpan) || i?.kind==='missing-media' || (i?.kind==='element' && !!i.shot));
}

type ImageSpan = NonNullable<ComposerAtom['composerSpan']>;
// 只认编辑器实际投影的位置。重复图按同一资源编号，托盘图没有正文位置。
export function trustedImageSpans(text:string,items:any[]):ImageSpan[] {
    const images=items.filter(i=>(i?.kind==='image' || i?.kind==='video') && i.composerSpan?.v===1)
        .sort((a,b)=>a.composerSpan.start-b.composerSpan.start);
    const numbers=numberComposerImages(images);
    const ids=new Set<string>();
    const spans:ImageSpan[]=[];
    for (const image of images) {
        const {start,end,mark}=image.composerSpan;
        if (!image.id || ids.has(image.id) || !Number.isSafeInteger(start) || start<0 || !Number.isSafeInteger(end) ||
            mark!==(image.kind==='video'?'[视频1]':`[图片${numbers.get(image)?.number}]`) || end!==start+mark.length || !text.startsWith(mark,start)) continue;
        ids.add(image.id);
        spans.push({v:1,start,end,mark});
    }
    return spans;
}

// 读回时也核对正文；禁止通过搜索或替换同名字符串猜测图片位置。
export function omitImageSpans(text:string,spans:ImageSpan[]) {
    const removed:ImageSpan[]=[];
    let cursor=0, body='';
    for (const s of spans) {
        if (s?.v!==1 || !Number.isSafeInteger(s.start) || s.start<cursor || typeof s.mark!=='string' ||
            !/^\[(?:图片[1-9]\d*|视频1)\]$/.test(s.mark) || s.end!==s.start+s.mark.length || !text.startsWith(s.mark,s.start)) continue;
        body+=text.slice(cursor,s.start);
        cursor=s.end;
        removed.push(s);
    }
    const shift=(start:number)=>{
        let next=start;
        for (const s of removed) {
            if (s.end>start) break;
            next-=s.end-s.start;
        }
        return next;
    };
    const shiftItem=(item:any)=>{
        const s=item?.composerSpan;
        return !s || !removed.length ? item : {...item,composerSpan:{...s,start:shift(s.start),end:shift(s.end)}};
    };
    return {text:body+text.slice(cursor),shift,shiftItem};
}

export type AIComposerDraftsDeps = {
    /** 读当前输入区（正文 + 附件）。 */
    readComposer: () => ComposerDraft;
    /** 把草稿灌进输入区（null = 清空）。渲染细节归宿主，模块只管「给哪条」。 */
    applyDraft: (draft: ComposerDraft | null) => void;
    /** 「这个会话还没被用过」的判定（空会话切走要把草稿转存到工作区槽）。 */
    isVirginSession: (session: SessionLike) => boolean;
    /** 会话归属工作区的**归一化 key**（工作区草稿槽的键）。 */
    workspaceKeyOf: (session: SessionLike) => string;
};

export function createAIComposerDrafts(deps: AIComposerDraftsDeps) {
    // ---- 模块自持状态（宿主不再持有）----
    const drafts = sessionDrafts();          // sessionId -> {text, attachments}
    const channel=createDraftChannel(drafts);
    const workspaceDrafts = workspaceDraftMap();  // wsKey -> {text, attachments}

    // 侧聊分别读取正文、链接和附件，三者必须与主输入框使用同一份恢复投影。
    function storedDraft(key:string):ComposerDraft|null {
        const stored=kvGetJson(key,null);
        const text=typeof stored?.text==='string'?stored.text:'';
        const attachments=Array.isArray(stored?.quotes) ? stored.quotes.filter((q:any)=>q?.kind===AI_QUOTE_KIND &&
            typeof q.content==='string' && typeof q.label==='string') : [];
        if (!text.trim() && !attachments.length) return null;
        if (stored.missingMedia===true) attachments.push(missingMediaAttachment());
        return {text,attachments,...linkFields(text,stored.links),...(stored.detached===true?{detached:true}:{})};
    }
    function readItems(id:string):any[] {
        const draft=drafts.get(id) || storedDraft(draftLSKey(id));
        return draft?.attachments.slice() || [];
    }
    function readLinks(id:string):ComposerSessionSpan[] {
        const draft=drafts.get(id) || kvGetJson(draftLSKey(id),null);
        return linkFields(String(draft?.text || ''),draft?.links).links || [];
    }
    function persistText(key:string,raw:string,items:any[],links?:ComposerSessionSpan[],workspace=false) {
        // 写入的是缺图后的正文投影，内存中的正文、引用和链接仍保留原位置。
        const missingMedia=losesComposerImage(items);
        const {text,shift,shiftItem}=omitImageSpans(raw,trustedImageSpans(raw,items));
        const moved=linkFields(raw,links).links?.map(span=>({...span,start:shift(span.start)}));
        // 工作区槽沿用原有纯文本策略；会话引用只保留文本字段。
        const quotes=workspace?[]:items.filter(i=>i?.kind===AI_QUOTE_KIND).map(shiftItem)
            .map(({kind,id,label,source,index,scope,content,composerSpan})=>
                ({kind,id,label,source,index,scope,content,...(composerSpan ? {composerSpan} : {})}));
        const detached=items.some(i=>i?.composerSpan && i.kind!=='image' && (workspace || i.kind!==AI_QUOTE_KIND));
        if (text.trim() || quotes.length) kvSetJson(key,{text,...linkFields(text,moved),...(quotes.length?{quotes}:{}),
            ...(detached?{detached:true}:{}),...(missingMedia?{missingMedia:true}:{})});
        else kvRemove(key);
    }
    function textOnly(key: string): string {
        const parsed = kvGetJson(key, null);
        return parsed && typeof parsed.text === 'string' ? parsed.text : '';
    }

    /** 存当前输入区为某会话的草稿；输入区空了就删掉这条（而不是存空的）。 */
    function save(sessionId: string) {
        if (!sessionId) return;
        const {text: rawText, attachments: rawItems, links} = deps.readComposer();
        const text = String(rawText == null ? '' : rawText);
        const items = (Array.isArray(rawItems) ? rawItems : []).slice();
        if (!text.trim() && !items.length) return drop(sessionId);
        setDraft(sessionId,text,false,items,links || []);
    }

    /**
     * 切到某会话时把它的草稿灌进输入区。
     * 三级来源：内存表 → localStorage 文本兜底 → （本会话还没被用过时）工作区暂存槽。
     */
    function load(sessionId: string, session: SessionLike) {
        let draft: ComposerDraft | null = sessionId ? drafts.get(sessionId) || null : null;
        if (!draft && sessionId) {
            draft=storedDraft(draftLSKey(sessionId));
            if (draft) channel.write(sessionId,draft);
        }
        if (!draft && session && deps.isVirginSession(session)) {
            // 本会话没有自己的草稿：接住它所属工作区里暂存的输入——上一个空会话
            // 没发出去就切走了，那些文字 / 图片应该在这里继续，而不是随会话消失。
            draft = takeWorkspace(session);
            if (draft) channel.write(sessionId,draft);
        }
        deps.applyDraft(draft);
    }

    /** 丢掉某会话的草稿（发出去 / 主动清空之后）。 */
    function drop(sessionId: string) {
        if (!sessionId) return;
        channel.write(sessionId,{text:'',attachments:[]});
        kvRemove(draftLSKey(sessionId));
    }

    // 把某个会话当前的输入草稿转存到它所属工作区的草稿槽（删空会话前调用）。
    function stashWorkspace(session: SessionLike) {
        if (!session || !session.id) return;
        const draft = drafts.get(session.id);
        if (!draft) return;
        const text = String(draft.text == null ? '' : draft.text);
        const attachments = Array.isArray(draft.attachments) ? draft.attachments.slice() : [];
        if (!text.trim() && !attachments.length) return;
        const key = deps.workspaceKeyOf(session);
        const fields=linkFields(text,draft.links);
        workspaceDrafts.set(key, {text, attachments,...fields});
        persistText(wsDraftLSKey(key),text,attachments,fields.links,true);
    }

    // 取走该工作区暂存的草稿（**取用即清空**）：交给这个工作区里新建 / 复用的空会话。
    function takeWorkspace(session: SessionLike) {
        const key = deps.workspaceKeyOf(session);
        let draft: ComposerDraft | null = workspaceDrafts.get(key) || null;
        if (!draft) draft=storedDraft(wsDraftLSKey(key));
        if (!draft) return null;
        workspaceDrafts.delete(key);
        kvRemove(wsDraftLSKey(key));
        return draft;
    }

    function readText(sessionId: string): string {
        return drafts.get(sessionId)?.text ?? textOnly(draftLSKey(sessionId));
    }

    // Writing only text must not discard pending images or other attachments.
    function setDraft(sessionId: string, text: unknown, temporary = false, items?:any[],links?:ComposerSessionSpan[]) {
        if (!sessionId) return;
        const value = String(text ?? '');
        const attachments = items?.slice() || readItems(sessionId);
        const fields=linkFields(value,links ?? (value===readText(sessionId)?readLinks(sessionId):[]));
        channel.write(sessionId,{text:value,attachments,...fields});
        if (temporary) return;
        persistText(draftLSKey(sessionId),value,attachments,fields.links);
    }

    function appendText(sessionId: string, text: string, active: boolean) {
        if (!sessionId || !text.trim()) return;
        if (active) save(sessionId);
        const previous = readText(sessionId);
        setDraft(sessionId, previous + (previous ? '\n\n' : '') + text,false,undefined,readLinks(sessionId));
        if (active) deps.applyDraft(drafts.get(sessionId) || null);
    }

    return {channel, save, load, drop, stashWorkspace, takeWorkspace, setDraft, readText, readItems, readLinks, appendText};
}
