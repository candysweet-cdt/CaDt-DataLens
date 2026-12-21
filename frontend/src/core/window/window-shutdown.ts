import {installMemoCloseReview} from './memo-close-review.ts';
import type {MemoCloseReviewPorts} from './memo-close-review.ts';
import type {WindowLifetime} from './window-lifetime.ts';
// 关窗退出结算协议：只依赖事件桥与生命周期，供可写与只读独立入口复用。

type ShutdownDeps = {
    lifetime: WindowLifetime;
    backend: {AppGracefulQuitAck?: (round: string) => unknown; SetAIRunning?: (running: boolean) => unknown};
    flushCsvCellEditor: () => unknown;
    flushMemo: () => unknown;
    settleSettings?: () => boolean | Promise<boolean>;
    panel: () => {settleForShutdown?: () => unknown; hasActiveTurn?: () => boolean} | null;
    clock: Pick<Window, 'setInterval' | 'clearInterval'>;
    memoReview?: Omit<MemoCloseReviewPorts, 'events'>;
};

export function gracefulQuitRound(payload: unknown): string {
    if (typeof payload === 'string') return payload;
    if (payload && typeof payload === 'object' && 'round' in payload) {
        const round = (payload as {round?: unknown}).round;
        return typeof round === 'string' ? round : '';
    }
    return '';
}

// 外部 --quit / 更新退出是无 sender 的全局广播。每个窗口按轮次只应答一次；即使某一路
// 失败，其余保存和 AI 释放租约仍需完成。只让 Go 使用原来的 6s 兜底，不在前端抢先 ack。
// 本轮超时或交接失败由 Go 广播匹配轮次的 canceled 解冻，旧轮次迟到结果不得回执。
export function installWindowShutdown(deps: ShutdownDeps) {
    const {appEvents} = deps.lifetime;
    if (deps.memoReview) installMemoCloseReview({...deps.memoReview, events: appEvents});
    let currentRound = '';
    let lastRound = '';
    const inFlight = new Set<string>();
    async function settle(task: () => unknown, name: string) {
        try { await task(); return true; }
        catch (e) { console.warn('退出时' + name + '失败', e); return false; }
    }
    async function saved(task: () => unknown, name: string) {
        try { return (await task()) !== false; }
        catch (e) { console.warn('退出时' + name + '失败', e); return false; }
    }
    appEvents.onApp('app-graceful-quit', async (payload: unknown) => {
        const round = gracefulQuitRound(payload);
        if (!round || round === lastRound || inFlight.has(round)) return;
        inFlight.add(round);
        currentRound = round;
        try {
            const [, memoSaved, , settingsSaved] = await Promise.all([
                settle(deps.flushCsvCellEditor, '提交单元格'),
                settle(deps.flushMemo, '保存便签'),
                settle(() => deps.panel()?.settleForShutdown?.(), '结束 AI 会话'),
                deps.settleSettings ? saved(deps.settleSettings, '保存设置') : true,
            ]);
            if (memoSaved && settingsSaved && currentRound === round) {
                const acked = await settle(() => deps.backend.AppGracefulQuitAck?.(round), '回执');
                if (acked) lastRound = round;
            }
        } finally {
            // 未 ACK 或本轮已超时取消时释放本轮状态，下一轮新轮次仍可重新结算并 ACK。
            inFlight.delete(round);
            if (currentRound === round) currentRound = '';
        }
    });
    appEvents.onApp('app-graceful-quit-canceled', (payload: unknown) => {
        const round = gracefulQuitRound(payload);
        if (round && currentRound === round) currentRound = '';
    });

    let lastRunning = false;
    const timer = deps.clock.setInterval(() => {
        try {
            const running = !!deps.panel()?.hasActiveTurn?.();
            if (running === lastRunning) return;
            lastRunning = running;
            Promise.resolve(deps.backend.SetAIRunning?.(running))
                .catch(e => console.warn('同步 AI 会话状态失败', e));
        } catch (e) { console.warn('读取 AI 会话状态失败', e); }
    }, 800);
    deps.lifetime.add(() => deps.clock.clearInterval(timer));
}
