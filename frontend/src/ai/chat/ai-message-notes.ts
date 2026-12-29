import {Button} from '../../core/ui/public.ts';
import {nextNoteSeq} from '../core/ai-seq.ts';
import {noteRoundId, paintRetryNote} from '../panel/pure-metrics.ts';
import {paintQueueNote} from '../panel/pure-imports.ts';
import {friendlyRetryReason} from '../tools/ai-terminal-tools.ts';

export type AIMessageNotesDeps = {
    messages: () => HTMLElement | null;
    current: () => {id: string} | null;
    stickBottomOn: () => boolean;
    scrollToBottom: (smooth: boolean) => void;
};

export function createAIMessageNotes(deps: AIMessageNotesDeps) {
    const {current: currentSession, stickBottomOn, scrollToBottom} = deps;

    // 请求重试 / 本地排队提示：元数据挂在所属 stream 上（按 sessionId 隔离），DOM 只是投影。重绘（切会话 / 换模型 / 资源变更）
    // 换掉 bar 节点时只按状态重画，绝不清除状态；只有收到数据 / 结束 / 错误等权威事件才清。retryAt 是绝对时刻，重绘后倒计时接着走。
    // 多会话并发：事件先按 payload.id（roundId）路由到具体流，再按「当前查看会话」决定是否落 DOM，后台会话的提示不会画到别人会话的
    // bar 上（切回去时由 transcriptView 从状态恢复）。

    function viewedStream(target: any) {
        const session = currentSession();
        return !!(target && session && session.id === target.sessionId);
    }

    function panelBar() {
        return deps.messages()?.querySelector('.ai-streaming-bar');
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
        if (viewedStream(current)) paintRetryNote(panelBar(), current.retryNote);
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
        if (viewedStream(current)) paintQueueNote(panelBar(), current.queueNote);
    }

    // 权威清除：状态无条件清（后台会话也要清），DOM 只在目标会话正显示时摘
    function clearRetryNote(current: any) {
        if (current) current.retryNote = null;
        if (!viewedStream(current)) return;
        const bar = panelBar();
        const note = bar && bar.querySelector('.ai-retry-note');
        if (note) note.remove();
    }

    function clearQueueNote(current: any) {
        if (current) current.queueNote = null;
        if (!viewedStream(current)) return;
        const bar = panelBar();
        const note = bar && bar.querySelector('.ai-queue-note');
        if (note) note.remove();
    }

    // 过程胶囊（带 kind）：同一 kind 只留最新一条（重试 1/2 → 2/2 不叠两行），
    // 由 clearNoteKind 在权威事件（恢复出数据 / 本轮结束 / 再次报错）到达时摘掉。
    function clearNoteKind(kind: string) {
        const messages = deps.messages();
        if (!messages) return;
        messages.querySelectorAll('.ai-note').forEach((item: any) => {
            if (item && item.dataset && item.dataset.aiNoteKind === kind) item.remove();
        });
    }

    // ttlMs > 0 时提示会自动消失：分类器判定这类过程胶囊只是瞬时反馈，不该永久占在消息流里。
    function showNote(text: any, isError?: any, ttlMs?: any, kind?: string, retry?: () => boolean) {
        const messages = deps.messages();
        if (!messages) return;
        if (kind) clearNoteKind(kind);
        // 用户已上滚阅读时不强制拉底（判定胶囊/系统提示出现不该劫持滚动位置）：贴底态才跟随。
        // 判贴底只看 stickBottom——它已按用户手势维护，布局变化（任务清单/审批卡出现）不算上翻
        const stick = stickBottomOn();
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
        if (stick) scrollToBottom(true);
    }

    return {showRetryNote, showQueueNote, clearRetryNote, clearQueueNote, showNote, clearNoteKind};
}
