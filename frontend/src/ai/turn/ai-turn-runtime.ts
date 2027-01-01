// 每面板一个实例。sessionId 管准备权和流槽；roundId 只路由增量，切换视图不转移所有权。
// 不持有 DOM、审批、持久化和后端服务。发送内核负责租约，round-runner 负责落盘和释放。
import {createLogger} from '../../core/logger.ts';
import {nextStartingTurnSeq, startingTurnSessions} from '../session/ai-session-inflight.ts';
import {publishSession} from '../agent/ai-monitor-owned.ts';
import type {StreamEventHandlers} from '../chat/ai-stream-event-handlers.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

export type AITurnRuntimeDeps = {
    current: () => SessionLike | null;
    clearUnread: (session: SessionLike) => void;
    /** 面板的流镜像和各消息宿主的可见性、刷新通知；不持有宿主表。 */
    view: {
        sync: () => void;
        visible: (id: string) => boolean;
        invalidate?: (id: string) => void;
    };
    onTurnState: (running: boolean, sessionId: string, isCurrent: boolean) => void;
    inner: (session: SessionLike, text: string, options: unknown, token: number) => Promise<unknown>;
    flushNotices: (sessionId: string) => void;
};

export function createAITurnRuntime(deps: AITurnRuntimeDeps) {
    const {view} = deps;
    const streams = new Map<string, any>();
    const log = createLogger('ai.compact');
    const monitors = new WeakMap<object,{key:string;pub:ReturnType<typeof publishSession>}>();
    const startingTurns = startingTurnSessions();
    const startingTurnTokens = new Map<string, number>();

    function beginStartingTurn(sessionId: string): number {
        if (startingTurns.has(sessionId)) return 0;
        const token = nextStartingTurnSeq();
        startingTurns.add(sessionId);
        startingTurnTokens.set(sessionId, token);
        view.invalidate?.(sessionId);
        return token;
    }

    function endStartingTurn(sessionId: string, token: number): void {
        if (startingTurnTokens.get(sessionId) !== token) return;
        startingTurnTokens.delete(sessionId);
        startingTurns.delete(sessionId);
        view.invalidate?.(sessionId);
    }

    function cancelStartingTurn(sessionId: string): number {
        const token = startingTurnTokens.get(sessionId) || 0;
        if (token) endStartingTurn(sessionId, token);
        return token;
    }

    async function startSessionTurn(session: any, text: string, options?: any): Promise<any> {
        const id = session && session.id ? String(session.id) : '';
        if (!id) return {ok: false, reason: 'no_session'};
        const token = beginStartingTurn(id);
        if (!token) return {ok: false, reason: 'starting'};
        try {
            return await deps.inner(session, text, options, token);
        } finally {
            // 停止准备后可立即重发。过期 finally 不能解新令牌，也不能为新一轮触发通知投递。
            if (startingTurnTokens.get(id) === token) {
                endStartingTurn(id, token);
                try { deps.flushNotices(id); } catch { /* 投递失败不阻塞起轮收尾 */ }
            }
        }
    }

    // 停止的是具体流，不是会话。审批 / 队列 / 子代理策略仍归原端口，超时保底只归该次停止。
    const stopTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

    function beginStop(stream: any): boolean {
        if (!owns(stream) || stream.finished) return false;
        stream.stopped = true;
        return true;
    }

    function scheduleStopFallback(stream: any, settle: () => void) {
        if (!owns(stream) || stream.finished || stopTimers.has(stream)) return;
        stopTimers.set(stream, setTimeout(() => {
            stopTimers.delete(stream);
            if (owns(stream) && !stream.finished) settle();
        }, 1200));
    }

    function owns(stream: any): boolean {
        return !!stream && streams.get(stream.sessionId) === stream;
    }

    function attachStream(next: any) {
        streams.set(next.sessionId, next);
        const viewed = deps.current();
        if (viewed && viewed.id === next.sessionId) deps.clearUnread(viewed);
        view.sync();
        view.invalidate?.(next.sessionId);
        deps.onTurnState(true, next.sessionId, !!viewed && viewed.id === next.sessionId);
        return next;
    }

    function detachStream(next: any) {
        if (!owns(next)) return;
        const timer = stopTimers.get(next);
        if (timer !== undefined) {
            clearTimeout(timer);
            stopTimers.delete(next);
        }
        monitors.get(next)?.pub?.finish();
        monitors.delete(next);
        streams.delete(next.sessionId);
        view.sync();
        view.invalidate?.(next.sessionId);
        deps.onTurnState(false, next.sessionId, deps.current()?.id === next.sessionId);
    }

    // 工具回合会更新同一个流的 roundId；不缓存反向索引，避免重试期间同时接受两个 id。
    function byRound(roundId: unknown) {
        if (!roundId) return null;
        for (const candidate of streams.values()) {
            if (candidate.roundId === roundId && candidate.closedRoundId !== roundId && !candidate.finished) return candidate;
        }
        return null;
    }

    // 捕获本次 handler 可能替换的 assistant / roundId；监控只镜像，不负责事件路由。
    function monitorFor(current: Parameters<typeof publishSession>[0]) {
        const previous = monitors.get(current);
        if (previous?.key === current.roundId) return previous;
        previous?.pub?.finish();
        const monitor = {key: current.roundId, pub: publishSession(current, current.assistant, current.roundId)};
        monitors.set(current, monitor);
        return monitor;
    }

    function deliver(name: string, payload: any, streamHandlers: StreamEventHandlers) {
        const current = byRound(payload?.id);
        if (!current || !Object.hasOwn(streamHandlers, name)) return;
        const onScreen = view.visible(current.sessionId);
        // 终态处理可能进入长工具批次或等待压缩，先封闭旧 ID，阻止迟到事件再次执行工具。
        if (name === 'ai-done' || name === 'ai-error') current.closedRoundId = payload.id;
        if (current.compactResult && current.closedRoundId === payload.id) {
            const result = current.compactResult;
            current.compactResult = null;
            log.debug('压后请求', {attempt: result.attempt, sessionId: current.sessionId, roundId: payload.id,
                estimate: current.sentInput, actual: Number(payload.usage?.promptTokens) || null, event: name});
        }
        const handler = streamHandlers[name];
        if (!handler) return;
        const monitor = monitorFor(current);
        handler(current, payload, onScreen);
        if (name === 'ai-done' || name === 'ai-error') {
            monitor.pub?.finish();
            if (monitors.get(current) === monitor) monitors.delete(current);
        } else monitor.pub?.changed();
    }

    return {
        streams: streams as ReadonlyMap<string, any>,
        owns, attachStream, detachStream, byRound, deliver, beginStop, scheduleStopFallback,
        startingTurns: startingTurns as ReadonlySet<string>,
        token: (id: string) => startingTurnTokens.get(id),
        beginStartingTurn, endStartingTurn, cancelStartingTurn, startSessionTurn,
    };
}
