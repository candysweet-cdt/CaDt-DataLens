// 按会话分发流式提示和保存警告。每个消息区持有自己的提示节点与滚动意图。
import {conversationFollowing,settleConversationScroll} from '../../core/conversation/conversation-scroll.ts';
import {Button} from '../../core/ui/public.ts';
import {nextNoteSeq} from '../core/ai-seq.ts';
import {noteRoundId, paintRetryNote} from '../panel/pure-metrics.ts';
import {paintQueueNote} from '../panel/pure-imports.ts';
import {friendlyRetryReason} from '../tools/ai-terminal-tools.ts';

export type AIMessageNotesDeps = {
    eachBody?: (id:string, visit:(body:HTMLElement)=>void)=>void;
    messages: () => HTMLElement | null;
    /** 切换中选中的会话可能尚未画出，按需同时读取两个标识。 */
    view: () => {selectedId: string | undefined; renderedId: string};
    scrollToBottom: (smooth: boolean) => void;
};

export function createAIMessageNotes(deps: AIMessageNotesDeps) {
    function each(id:string, visit:(body:HTMLElement)=>void) {
        if (id && deps.eachBody) return deps.eachBody(id,visit);
        const body=deps.messages();
        if (body && (!id || id===deps.view().selectedId)) visit(body);
    }
    function bars(current:any,paint:(bar:HTMLElement)=>void){
        if(!current?.sessionId) return;
        each(current.sessionId,body=>{
            const bar=body.querySelector<HTMLElement>('.ai-streaming-bar');
            if(bar) paint(bar);
        });
    }

    // 提示的归属由调用方显式传入（handleEvent 按 roundId 命中的那条流）：不设隐式路由变量，
    // 也不用「当前查看会话」兜底——否则后台会话的权威事件会清掉前台会话的提示。
    // 事件入口：先写流状态，DOM 投影只在目标会话正显示时做
    function showRetryNote(current: any, payload: any) {
        if (!current) return;
        const attempt = Math.max(1, Math.round(Number(payload && payload.attempt) || 1));
        const max = Math.max(1, Math.round(Number(payload && payload.max) || 1));
        const delayMs = Math.max(0, Number(payload && payload.delayMs) || 0);
        // 原始 reason 是「HTTP 429」这类协议描述：进 UI 前翻译成用户能懂的说法，状态里
        // 存的也是翻译结果，倒计时刷新直接复用（原始值只在这里看一次）。
        current.retryNote = {
            reason: friendlyRetryReason(payload && payload.reason),
            attempt, max,
            retryAt: Date.now() + delayMs,
            roundId: noteRoundId(payload, current),
        };
        bars(current,bar=>paintRetryNote(bar,current.retryNote));
    }

    // waitMs=0 是 Go 侧「已放行」的清除信号，必须清状态而不只是摘 DOM
    function showQueueNote(current: any, payload: any) {
        if (!current) return;
        const waitMs = Math.max(0, Number(payload && payload.waitMs) || 0);
        if (waitMs <= 0) {
            clearQueueNote(current);
            return;
        }
        current.queueNote = {
            kind: String((payload && payload.kind) || '').trim() === 'frozen' ? 'frozen' : 'rpm',
            waitMs,
            roundId: noteRoundId(payload, current),
        };
        bars(current,bar=>paintQueueNote(bar,current.queueNote));
    }

    // 权威清除：状态无条件清（后台会话也要清），DOM 只在目标会话正显示时摘
    function clearRetryNote(current: any) {
        if (!current?.retryNote) return;
        current.retryNote = null;
        bars(current,bar=>bar.querySelector('.ai-retry-note')?.remove());
    }

    function clearQueueNote(current: any) {
        if (!current?.queueNote) return;
        current.queueNote = null;
        bars(current,bar=>bar.querySelector('.ai-queue-note')?.remove());
    }

    // 过程胶囊（带 kind）：同一 kind 只留最新一条（重试 1/2 → 2/2 不叠两行），
    // 由 clearNoteKind 在权威事件（恢复出数据 / 本轮结束 / 再次报错）到达时摘掉。
    function clearNoteKind(kind:string,id=deps.view().selectedId || '') {
        each(id,body=>clearKind(body,kind));
    }
    function clearKind(messages:HTMLElement,kind:string) {
        messages.querySelectorAll('.ai-note').forEach((item: any) => {
            if (item && item.dataset && item.dataset.aiNoteKind === kind) item.remove();
        });
    }

    // ttlMs > 0 时提示会自动消失：分类器判定这类过程胶囊只是瞬时反馈，不该永久占在消息流里。
    type NoteArgs=[text:any,isError?:any,ttlMs?:any,kind?:string,retry?:()=>boolean];
    function showNote(...args:NoteArgs){
        return noteForSession(deps.view().selectedId || '',...args);
    }
    function noteForSession(id:string,...args:NoteArgs) {
        let first:HTMLElement|undefined;
        each(id,body=>{
            const note=appendNote(body,args);
            first ??= note;
        });
        return first;
    }
    function appendNote(messages:HTMLElement,[text,isError,ttlMs,kind,retry]:NoteArgs) {
        if (kind) clearKind(messages,kind);
        // 用户已上滚阅读时不强制拉底（判定胶囊/系统提示出现不该劫持滚动位置）：贴底态才跟随。
        // 判贴底只看 stickBottom——它已按用户手势维护，布局变化（任务清单/审批卡出现）不算上翻
        const panel=messages===deps.messages();
        const stick = conversationFollowing(messages);
        const empty = messages.querySelector('.ai-empty');
        if (empty) empty.remove();
        const note = document.createElement('div');
        note.className = 'ai-note' + (isError ? ' error' : '');
        note.textContent = text;
        if (retry) note.appendChild(Button({
            label: '重新压缩', className: 'ai-usage-link-btn',
            onClick: () => { if (retry()) note.remove(); },
        }));
        note.dataset.aiNote = String(nextNoteSeq());
        if (kind) note.dataset.aiNoteKind = String(kind);
        // 流式状态条（看板娘条）钉在消息区最底：提示插到它之前，别让胶囊掉到看板娘下面
        const bar = messages.querySelector('.ai-streaming-bar');
        if (bar) messages.insertBefore(note, bar);
        else messages.appendChild(note);
        while (messages.querySelectorAll('.ai-note').length > 6) {
            const first = messages.querySelector('.ai-note');
            if (first) first.remove();
        }
        if (typeof ttlMs === 'number' && ttlMs > 0) {
            const timer: any = setTimeout(() => { note.remove(); }, ttlMs);
            // node 测试里别把进程拖住（与 ai-auto-classifier 的超时计时器同口径）
            if (timer && typeof timer.unref === 'function') timer.unref();
        }
        if (stick) panel ? deps.scrollToBottom(true) : settleConversationScroll(messages);
        return note;
    }

    // 保存重试可能跨过会话切换。只向已画出且仍被选中的会话投影它自己的警告。
    const saveWarnings=new Map<string,string>();
    const saveNotes=new WeakMap<HTMLElement,HTMLElement>();
    function syncSaveWarning(body=deps.messages(),id=deps.view().selectedId) {
        if (!body) return;
        const message=id && (body!==deps.messages() || deps.view().renderedId===id) ? saveWarnings.get(id) : '';
        const note=saveNotes.get(body);
        if(note && note.parentNode===body && note.dataset.sessionId===id && note.textContent===message) return;
        note?.remove();
        saveNotes.delete(body);
        if(!id || !message) return;
        const next=appendNote(body,[message,true,undefined,'session-save']);
        next.dataset.sessionId=id;
        saveNotes.set(body,next);
    }
    function setSaveWarning(id:string,message?:string) {
        if (!id) return;
        if (message) saveWarnings.set(id,message);
        else saveWarnings.delete(id);
        each(id,body=>syncSaveWarning(body,id));
    }
    return {noteForSession,showRetryNote, showQueueNote, clearRetryNote, clearQueueNote, showNote, clearNoteKind, setSaveWarning, syncSaveWarning};
}
