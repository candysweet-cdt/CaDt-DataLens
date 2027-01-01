// panel-goal-runtime.ts：为持续目标装配会话写权、回合调度与面板视图。
// 会话选择与写盘由宿主提供，销毁时先解除切换监听。
import {conversationKind, conversationPolicy} from '../../core/conversation-policy.ts';
import {createContinuousGoalHost, type ContinuousGoalHostDeps} from '../turn/ai-continuous-goal-host.ts';
import {createContinuousGoalView} from '../panel/ai-continuous-goal-view.ts';

type PanelGoalRuntimeDeps = {
    goalButton?: HTMLButtonElement;
    selection: {subscribe: (cb: () => void) => () => unknown};
    sessionById: ContinuousGoalHostDeps['get'];
    currentSession: () => any;
    activeSession: () => any;
    startSessionTurn: ContinuousGoalHostDeps['start'];
    updateComposerState: () => void;
    flash: (message: string, error: boolean) => void;
    persistence: {persist: () => unknown};
    sessionUseDisk: () => boolean;
    sessionStore: {
        whenIdle?: (id: string) => Promise<any>;
        sameLogStat: (a: any, b: any) => boolean;
        reloadSession: (session: any) => Promise<any>;
    };
    recordStat: (session: any, stat: any) => void;
    backend: {AISessionLeaseAcquire?: (id: string, kind: string, label: string, ttl: number) => Promise<any>};
    leaseMod: {releaseLeaseNow: (id: string) => unknown};
    leaseOwnerLabel: () => string;
    errText: (e: unknown) => string;
    isSessionBusy: (id: string, opts: {includeCompactStarting: boolean}) => boolean;
    isSessionReloading: (id: string) => boolean;
    isStarting: (id: string) => boolean;
    compactOf: (id: string) => unknown;
    compactPreparationSessionId: () => unknown;
    planApprovalMessage: (s: any) => unknown;
    currentPendingAskEntry: (id?: string) => unknown;
    askFacade: {hasPending?: (id: string) => boolean; asyncRecords?: () => any[]};
    takeover: {currentPendingApprovalEntry: (id: string) => unknown; currentPendingEnvEntry: (id: string) => unknown};
    systemTakeoverHost: {pick: (id: string) => unknown};
    isSideChat: (s: any) => boolean;
    isArchived: (s: any) => boolean;
    streamOf: (id: string) => any;
    stopGeneration: (stream: any, force: boolean) => unknown;
    redactToolText: (text: string, session: any) => string;
};

export function createContinuousGoalDomain(deps: PanelGoalRuntimeDeps) {
    const {goalButton, selection, sessionById, currentSession, startSessionTurn, updateComposerState, flash,
        persistence, sessionUseDisk, sessionStore, recordStat, backend, leaseMod, leaseOwnerLabel, errText,
        isSessionBusy, isSessionReloading, isStarting, compactOf, compactPreparationSessionId, planApprovalMessage,
        currentPendingAskEntry, askFacade, takeover, systemTakeoverHost, isSideChat, isArchived, streamOf,
        stopGeneration, redactToolText} = deps;
    function goalWaitingReason(session: any): string {
        if (planApprovalMessage(session)) return '等待处理计划。';
        if (currentPendingAskEntry(session.id) || currentPendingAskEntry() ||
            askFacade.hasPending?.(session.id) || !!askFacade.asyncRecords?.().some((r: any) => r.sessionId === session.id) ||
            takeover.currentPendingApprovalEntry(session.id) || takeover.currentPendingEnvEntry(session.id) ||
            systemTakeoverHost.pick(session.id)) return '等待你的确认或回答。';
        if (session.pendingCompact?.needsConfirmation) return '等待确认是否压缩上下文。';
        return '';
    }
    function continuousGoalGate(session: any): {reason: string; park?: boolean} | null {
        const id = session.id;
        if (isSessionBusy(id, {includeCompactStarting: true}) || isSessionReloading(id) || isStarting(id) ||
            compactOf(id) || compactPreparationSessionId() === id) {
            return {reason: '会话正忙，稍后自动续跑。', park: true};
        }
        const waiting = goalWaitingReason(session);
        if (waiting) return {reason: waiting, park: true};
        return null;
    }
    async function persistGoalState(session: any): Promise<boolean> {
        persistence.persist();
        if (!sessionUseDisk() || !sessionStore?.whenIdle) return true;
        const result = await sessionStore.whenIdle(session.id);
        return !result || result.ok !== false;
    }

    async function mutateGoalIdle(session: any, change: () => boolean): Promise<void> {
        if (!sessionUseDisk() || !backend.AISessionLeaseAcquire) {
            if (!change()) return;
            if (!await persistGoalState(session)) throw new Error('无法保存会话。');
            return;
        }
        let lease: any = null;
        try {
            lease = await backend.AISessionLeaseAcquire(session.id, 'goal', leaseOwnerLabel(), 0);
        } catch (e) {
            throw new Error('无法获取会话写权：' + errText(e));
        }
        if (!lease || !lease.acquired) throw new Error(lease && lease.busy ? '此会话正在另一窗口使用。' : '无法获取会话写权。');
        try {
            if (isSessionBusy(session.id, {includeCompactStarting: true}) || isStarting(session.id)) throw new Error('会话正在运行，请先暂停。');
            const stat = lease.stat || null;
            const known = session._logStat || null;
            if (stat && !stat.exists && session._logCreated) throw new Error('会话已被删除。');
            const fresh = !session._logCreated && (!stat || !stat.exists);
            if (!fresh && !sessionStore.sameLogStat(known, stat)) {
                if (!(await sessionStore.reloadSession(session))) throw new Error('会话重读失败。');
            }
            if (stat) recordStat(session, stat);
            if (!change()) throw new Error('目标状态已变化，请重试。');
            if (!await persistGoalState(session)) throw new Error('无法保存会话。');
        } finally {
            try { await leaseMod.releaseLeaseNow(session.id); } catch (e) { console.warn('持续目标释放租约失败', e); }
        }
    }
    function goalAvailable(session: any): boolean {
        return !!session && !isSideChat(session) && !isArchived(session);
    }
    const views=new Set<{refresh:()=>void;dispose:()=>void}>();
    const continuousGoalHost = createContinuousGoalHost({
        get: (id) => sessionById(id),
        supported: goalAvailable,
        gate: continuousGoalGate,
        start: startSessionTurn,
        persist: persistGoalState,
        mutateIdle: mutateGoalIdle,
        stop: (session: any) => { const live = streamOf(session.id); if (live) stopGeneration(live, false); },
        canSubmit: (session: any, stream: any) => streamOf(session.id) === stream && !stream.stopped && !stream.goalFailure && !stream.finished && !goalWaitingReason(session),
        redact: (session: any, text: string) => redactToolText(text, session),
        changed: (session: any) => { for(const view of views) view.refresh(); if (currentSession() === session) updateComposerState?.(); },
    });
    function mount(button:HTMLButtonElement|undefined,getCurrent:()=>any,startTarget=getCurrent){
        const view = createContinuousGoalView({
        button,
        getCurrent: () => getCurrent(),
        available: session => goalAvailable(session) && conversationPolicy[conversationKind(session)].continuousGoal,
        snapshot: (session: any) => continuousGoalHost.snapshot(session),
        start: (title: string, criteria: string[]) => continuousGoalHost.start(startTarget(), title, criteria),
        resume: () => continuousGoalHost.resume(getCurrent()),
        pause: () => continuousGoalHost.pause(getCurrent()),
        cancel: () => continuousGoalHost.cancel(getCurrent()),
        flash: (message: string) => flash(message, true),
    });
        views.add(view);
        return {refresh:view.refresh,dispose(){if(views.delete(view)) view.dispose();}};
    }
    const continuousGoalView=mount(goalButton,currentSession,deps.activeSession);
    const unsubscribe = selection.subscribe(() => continuousGoalView?.refresh?.());
    return {
        host: continuousGoalHost, mount:(button:HTMLButtonElement,id:string)=>mount(button,()=>sessionById(id)),
        dispose() {
            unsubscribe();
            try { for(const view of views) view.dispose(); views.clear(); } finally { continuousGoalHost.dispose(); }
        },
    };
}
