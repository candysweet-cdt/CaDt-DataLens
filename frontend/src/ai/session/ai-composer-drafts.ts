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
import {AI_QUOTE_KIND} from '../chat/ai-quote.ts';
import {draftLSKey, wsDraftLSKey} from '../../core/storage-keys.ts';
import {kvGetJson, kvRemove, kvSetJson} from '../../core/kv-store.ts';
import {sessionDrafts, workspaceDraftMap} from './ai-session-list-state.ts';

type SessionLike = any;
/** 一条草稿：正文 + 附件（附件不落盘）。 */
export type ComposerDraft = {text: string; attachments: any[]};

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
    const workspaceDrafts = workspaceDraftMap();  // wsKey -> {text, attachments}

    /** 从 localStorage 兜底恢复文本（重开面板 / 重启后内存表是空的）。 */
    function readItems(id:string):any[] {
        const memory=drafts.get(id);
        if (memory) return memory.attachments.slice();
        const stored=kvGetJson(draftLSKey(id),null);
        return Array.isArray(stored?.quotes) ? stored.quotes.filter((q:any)=>q?.kind===AI_QUOTE_KIND &&
            typeof q.content==='string' && typeof q.label==='string') : [];
    }
    function persistText(id:string,text:string,items:any[]) {
        // 引用属于输入正文，只保留纯文本字段。文件和媒体内容始终只存内存。
        const quotes=items.filter(i=>i?.kind===AI_QUOTE_KIND).map(({kind,id,label,source,index,scope,content})=>
            ({kind,id,label,source,index,scope,content}));
        if (text.trim() || quotes.length) kvSetJson(draftLSKey(id),{text,...(quotes.length?{quotes}:{})});
        else kvRemove(draftLSKey(id));
    }
    function textOnly(key: string): string {
        const parsed = kvGetJson(key, null);
        return parsed && typeof parsed.text === 'string' ? parsed.text : '';
    }

    /** 存当前输入区为某会话的草稿；输入区空了就删掉这条（而不是存空的）。 */
    function save(sessionId: string) {
        if (!sessionId) return;
        const {text: rawText, attachments: rawItems} = deps.readComposer();
        const text = String(rawText == null ? '' : rawText);
        const items = (Array.isArray(rawItems) ? rawItems : []).slice();
        if (!text.trim() && !items.length) {
            // 输入框已被清空（用户主动清空 / 发送后清空）：删除该会话草稿，而不是存一条空的。
            drafts.delete(sessionId);
            kvRemove(draftLSKey(sessionId));
            return;
        }
        drafts.set(sessionId, {text, attachments: items});
        persistText(sessionId,text,items);
    }

    /**
     * 切到某会话时把它的草稿灌进输入区。
     * 三级来源：内存表 → localStorage 文本兜底 → （本会话还没被用过时）工作区暂存槽。
     */
    function load(sessionId: string, session: SessionLike) {
        let draft: ComposerDraft | null = sessionId ? drafts.get(sessionId) || null : null;
        if (!draft && sessionId) {
            // 内存里没有（重开面板 / 重启后的首次切换）：从 localStorage 兜底恢复文本草稿
            const text = textOnly(draftLSKey(sessionId));
            const attachments=readItems(sessionId);
            if (text.trim() || attachments.length) {
                draft = {text, attachments};
                drafts.set(sessionId, draft);
            }
        }
        if (!draft && session && deps.isVirginSession(session)) {
            // 本会话没有自己的草稿：接住它所属工作区里暂存的输入——上一个空会话
            // 没发出去就切走了，那些文字 / 图片应该在这里继续，而不是随会话消失。
            draft = takeWorkspace(session);
            if (draft) drafts.set(sessionId, draft);
        }
        deps.applyDraft(draft);
    }

    /** 丢掉某会话的草稿（发出去 / 主动清空之后）。 */
    function drop(sessionId: string) {
        if (!sessionId) return;
        drafts.delete(sessionId);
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
        workspaceDrafts.set(key, {text, attachments});
        if (text.trim()) kvSetJson(wsDraftLSKey(key), {text});
        else kvRemove(wsDraftLSKey(key));
    }

    // 取走该工作区暂存的草稿（**取用即清空**）：交给这个工作区里新建 / 复用的空会话。
    function takeWorkspace(session: SessionLike) {
        const key = deps.workspaceKeyOf(session);
        let draft: ComposerDraft | null = workspaceDrafts.get(key) || null;
        if (!draft) {
            // 重开面板 / 重启后内存槽没了：只剩文本能从 localStorage 恢复（附件本就不落盘）
            const text = textOnly(wsDraftLSKey(key));
            if (text.trim()) draft = {text, attachments: []};
        }
        if (!draft) return null;
        workspaceDrafts.delete(key);
        kvRemove(wsDraftLSKey(key));
        return draft;
    }

    function readText(sessionId: string): string {
        return drafts.get(sessionId)?.text ?? textOnly(draftLSKey(sessionId));
    }

    // Writing only text must not discard pending images or other attachments.
    function setDraft(sessionId: string, text: unknown, temporary = false, items?:any[]) {
        if (!sessionId) return;
        const value = String(text ?? '');
        const attachments = items?.slice() || readItems(sessionId);
        if (value || attachments.length) drafts.set(sessionId, {text: value, attachments});
        else drafts.delete(sessionId);
        if (temporary) return;
        persistText(sessionId,value,attachments);
    }

    function appendText(sessionId: string, text: string, active: boolean) {
        if (!sessionId || !text.trim()) return;
        if (active) save(sessionId);
        const previous = readText(sessionId);
        setDraft(sessionId, previous + (previous ? '\n\n' : '') + text);
        if (active) deps.applyDraft(drafts.get(sessionId) || null);
    }

    return {save, load, drop, stashWorkspace, takeWorkspace, setDraft, readText, readItems, appendText};
}
