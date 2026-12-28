// 只处理网关在流中途断开；溢出必须由 round-runner 先结算、释放租约后再压缩。
import {aiIsContextOverflowError} from '../core/ai-constants.ts';
import {aiStreamRetryBudget, shouldAutoRetryStream, STREAM_RECOVERY_NOTE_KIND} from '../chat/ai-stream-retry.ts';
import type {StreamSessionsPort, StreamUiPort, StreamTurnPort} from '../chat/ai-stream-event-handlers.ts';

type Interrupted = {
    sessionId: string;
    roundId: string;
    assistant: unknown;
    stopped?: boolean;
    finished?: boolean;
    streamRetried?: number;
    thinkStartedAt: number;
    firstTokenAt: number;
    roundStartedAt: number;
    renderTimer?: ReturnType<typeof setTimeout> | 0;
};
type Failure = {id?: string; retryable?: boolean; message?: string};
type Recovery = Pick<StreamTurnPort, 'newAssistantMessage' | 'startRound' | 'cancelLoopGuard'> & {
    owns: (stream: Interrupted) => boolean;
    retryMax: () => unknown;
    persistSessions: () => void;
};

export function createStreamRecovery(sessions: StreamSessionsPort, ui: Pick<StreamUiPort,
    'renderMessages' | 'setStreaming' | 'showNote'>, turn: Recovery) {
    return function retryTruncated(current: Interrupted, payload: Failure) {
        if (!payload?.id || payload.id !== current.roundId || !turn.owns(current) || current.finished) return false;
        const budget = aiStreamRetryBudget(turn.retryMax());
        if (!shouldAutoRetryStream({retryable: payload.retryable, stopped: current.stopped,
            retried: current.streamRetried, budget}) || aiIsContextOverflowError(payload.message || '')) return false;

        const session = sessions.byId(current.sessionId);
        if (!session || session.id !== current.sessionId) return false;
        const idx = session.messages.indexOf(current.assistant);
        if (idx < 0) return false;

        // 只替换自己这一条半截回复；保留插入其后的通知，并继续使用同一条流和租约。
        const fresh = turn.newAssistantMessage(sessions.profileOf(session), sessions.entryOf(session));
        session.messages.splice(idx, 1);
        session.messages.push(fresh);
        current.assistant = fresh;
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
        if (sessions.isOpen() && sessions.current() === session) {
            ui.renderMessages(true);
            ui.showNote('流式连接被中断，正在自动重试（' + current.streamRetried + '/' + budget + '）…',
                false, undefined, STREAM_RECOVERY_NOTE_KIND);
        }
        ui.setStreaming();
        // startRound 同步增加 roundNo 并重签 roundId；旧 ID 从此无法命中。
        turn.startRound(current);
        return true;
    };
}
