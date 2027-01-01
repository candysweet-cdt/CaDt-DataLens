// 主面板正文的双向窗口。范围是原消息数组的 [start, end)，省略 end 表示跟随真实尾部。
// 页边界始终按完整回合计算，工具链或插话不能脱离所属问题。
import {isTurnBoundaryMessage} from '../session/ai-session-store.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {alignWindowToTurn} from '../panel/pure-metrics.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';

export type TranscriptRange = {start: number; end?: number; len: number; trimFrom?: number};
type Source = {messages: readonly any[]};

// 两个方向共用预算。首轮即使单独超出预算也要完整包含，确保每一步都能前进。
export function transcriptPageEdge(session: Source, from: number, direction: -1 | 1, turns = 16) {
    const messages = session.messages;
    from = Math.max(0, Math.min(messages.length, Math.trunc(from) || 0));
    const limit = direction === 1 ? messages.length : 0;
    let edge = from, chars = 0;
    for (let pos = from; pos !== limit; ) {
        const item = messages[direction === 1 ? pos : pos - 1];
        pos += direction;
        chars += aiTextOf(item?.content).length + aiTextOf(item?.reasoning).length;
        if (edge !== from && (Math.abs(pos - from) > 60 || chars > 120_000)) return edge;
        if (pos !== limit && !isTurnBoundaryMessage(messages[pos])) continue;
        edge = pos;
        if (--turns === 0) break;
    }
    return edge;
}

export function protectTranscriptWindow(host?: HTMLElement | null) {
    if (conversationScrollState(host).scrollHeld() || host?.querySelector?.('.ai-edit, .ai-msg.editing')) return true;
    const selection = host?.ownerDocument?.getSelection();
    return !!(host && selection && !selection.isCollapsed && selection.containsNode(host, true));
}

export function transcriptRangeAt(session: Source, index: number, keep?: TranscriptRange): TranscriptRange {
    const len = session.messages.length;
    const target = alignWindowToTurn(session, index);
    // 尽量留两轮上文，但不能因上文过大把跳转目标挤出页面。
    const before = transcriptPageEdge(session, target, -1, 2);
    let start = transcriptPageEdge(session, before, 1) > index ? before : target;
    let end = transcriptPageEdge(session, start, 1);
    // 远跳时，长回答已有足够下文就不再预建整页。只计轮末回答，
    // 避免折叠的工具输出和思考过程挤掉可见正文。普通滚动仍用原页预算。
    let answerChars = 0, turns = 0;
    for (let i = target; i < end; i++) {
        if (i + 1 < end && !isTurnBoundaryMessage(session.messages[i + 1])) continue;
        const last = session.messages[i];
        if (last?.role === 'assistant') answerChars += aiTextOf(last.content).length;
        if (++turns >= 2 && answerChars >= 3000 && i >= index) {
            end = i + 1;
            break;
        }
    }
    if (keep) {
        start = Math.min(start, keep.start);
        end = Math.max(end, keep.end ?? len);
    }
    return end < len ? {start, end, len} : {start, len};
}

// 加入一页，另一侧保留至少一页以及仍在视口内的所有轮次。
export function transcriptRangeStep(session: Source, state: TranscriptRange, newer: boolean,
        visible: {start: number; end: number}): TranscriptRange {
    const len = session.messages.length;
    const oldEnd = state.end ?? len;
    const start = newer
        ? Math.max(state.start, Math.min(visible.start, transcriptPageEdge(session, oldEnd, -1)))
        : transcriptPageEdge(session, state.start, -1);
    const end = newer
        ? transcriptPageEdge(session, oldEnd, 1)
        : Math.min(oldEnd, Math.max(visible.end, transcriptPageEdge(session, state.start, 1)));
    return end < len ? {start, end, len} : {start, len};
}
