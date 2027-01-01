// 只处理网关在流中途断开；溢出必须由 round-runner 先结算、释放租约后再压缩。
import {aiIsContextOverflowError} from '../core/ai-constants.ts';
import {aiStreamRetryBudget, shouldAutoRetryStream, STREAM_RECOVERY_NOTE_KIND} from '../chat/ai-stream-retry.ts';
import {errorContinuationPrompt} from '../chat/ai-truncation.ts';
import type {StreamSessionsPort, StreamUiPort, StreamTurnPort} from '../chat/ai-stream-event-handlers.ts';

type Interrupted = {
    sessionId: string;
    roundId: string;
    assistant: any;
    stopped?: boolean;
    finished?: boolean;
    streamRetried?: number;
    retryOfRoundId?: string;
    /** 断点续写提示：下一轮请求末尾追加（见 ai-round-runner 的 withContinuationPrompt）。 */
    continuationPrompt?: string;
    toolCalls?: {size?: number} | null;
    thinkStartedAt: number;
    firstTokenAt: number;
    roundStartedAt: number;
    renderTimer?: ReturnType<typeof setTimeout> | 0;
};
type Failure = {id?: string; retryable?: boolean; noReplay?: boolean; message?: string; toolCallStarted?: boolean};
type Recovery = Pick<StreamTurnPort, 'newAssistantMessage' | 'startRound' | 'cancelLoopGuard'> & {
    owns: (stream: Interrupted) => boolean;
    retryMax: () => unknown;
    persistSessions: () => void;
};

export function createStreamRecovery(sessions: StreamSessionsPort, ui: Pick<StreamUiPort,
    'renderMessages' | 'setStreaming' | 'showNote'>, turn: Recovery) {
    return function retryTruncated(current: Interrupted, payload: Failure) {
        if (!payload?.id || payload.noReplay === true || payload.id !== current.roundId || !turn.owns(current) || current.finished) return false;
        const budget = aiStreamRetryBudget(turn.retryMax());
        if (!shouldAutoRetryStream({retryable: payload.retryable, stopped: current.stopped,
            retried: current.streamRetried, budget}) || aiIsContextOverflowError(payload.message || '')) return false;

        const session = sessions.byId(current.sessionId);
        if (!session || session.id !== current.sessionId) return false;
        const idx = session.messages.indexOf(current.assistant);
        if (idx < 0) return false;

        // 断点续写：已经写出正文（且还没收到工具调用）就保留这条半截回复——不换消息、不清正文，
        // 尾部片段包进续写提示，随下一轮请求追加在消息末尾（round-runner 的 withContinuationPrompt），
        // 模型接着断点写、新输出继续追加进同一条 assistant。
        // 没有可续正文（空回复 / 只有思考 / 已收到工具调用）时退回原逻辑：整条作废、换空 assistant 整轮重来。
        const partialContent = String(current.assistant && current.assistant.content || '');
        const hasCalls = payload.toolCallStarted || !!(current.toolCalls && Number(current.toolCalls.size) > 0) ||
            !!(Array.isArray(current.assistant && current.assistant.toolCalls) && current.assistant.toolCalls.length > 0);
        const resume = partialContent.trim().length > 0 && !hasCalls;
        if (resume) {
            // 新请求的签名只覆盖它自己的思考，不能把断流前的思考拼进后续工具历史。
            current.assistant.reasoning = '';
            current.assistant.thinkingSignature = '';
            current.assistant.thinkMs = 0;
            current.continuationPrompt = errorContinuationPrompt(partialContent);
        } else {
            current.continuationPrompt = undefined;
            // 只替换自己这一条半截回复；保留插入其后的通知，并继续使用同一条流和租约。
            const fresh = turn.newAssistantMessage(sessions.profileOf(session), sessions.entryOf(session));
            session.messages.splice(idx, 1);
            session.messages.push(fresh);
            current.assistant = fresh;
        }
        current.streamRetried = (current.streamRetried || 0) + 1;
        current.thinkStartedAt = 0;
        current.firstTokenAt = 0;
        current.roundStartedAt = Date.now();
        if (current.renderTimer) {
            clearTimeout(current.renderTimer);
            current.renderTimer = 0;
        }
        turn.cancelLoopGuard(current, 'round-ended');
        turn.persistSessions();
        if (sessions.visible(session.id)) {
            ui.renderMessages(session.id);
            ui.showNote(session.id,resume
                ? '流式连接被中断，已保留已生成内容，正在从断点续写（' + current.streamRetried + '/' + budget + '）…'
                : '流式连接被中断，正在自动重试（' + current.streamRetried + '/' + budget + '）…',
                false, undefined, STREAM_RECOVERY_NOTE_KIND);
        }
        ui.setStreaming(session.id);
        // startRound 同步增加 roundNo 并重签 roundId；旧 ID 从此无法命中。
        current.retryOfRoundId = payload.id;
        turn.startRound(current);
        return true;
    };
}
