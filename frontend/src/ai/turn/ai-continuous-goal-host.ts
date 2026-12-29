// 持续目标运行宿主：只调度本面板由用户激活的版本；会话元数据本身没有起轮权限。
import {aiNowId} from '../core/ai-constants.ts';
import {GOAL_MIN_DELAY, goalCriteria, goalWakeDelay, validateGoalResult, type ContinuousGoal} from '../core/ai-continuous-goal.ts';

type GoalSession = {id: string; continuousGoal?: ContinuousGoal | null; _continuousGoalRun?: string; archivedAt?: number};
type StartResult = {ok: boolean; reason?: string; message?: string; ended?: boolean};
type Gate = {reason: string; park?: boolean};
type Clock = {now: () => number; set: (fn: () => void, ms: number) => unknown; clear: (timer: unknown) => void};
type GoalOptions = {app: {kind: string; label: string}; preserveScroll: boolean; isCancelled: () => boolean;
    prepareGoal?: (session: GoalSession) => boolean};
type Run = {id: string; session: GoalSession; attempts: number; dueAt?: number; timer?: unknown; waiting?: string;
    lastTurn?: number; inFlight?: boolean; completing?: boolean; retryNotBefore?: number};
export type ContinuousGoalHostDeps = {
    get: (id: string) => GoalSession | null;
    supported: (session: GoalSession) => boolean;
    gate: (session: GoalSession, automatic: boolean) => Gate | null;
    start: (session: GoalSession, text: string, options: GoalOptions) => Promise<StartResult>;
    persist: (session: GoalSession) => Promise<boolean>;
    mutateIdle: (session: GoalSession, change: () => boolean) => Promise<void>;
    stop: (session: GoalSession) => void;
    canSubmit: (session: GoalSession, stream: any) => boolean;
    redact: (session: GoalSession, text: string) => string;
    changed: (session: GoalSession) => void;
    clock?: Clock;
};

const FAILURE = new Map<string, string>([
    ['no_profile', '未配置可用模型。'], ['no_backend', 'AI 后端不可用。'],
    ['load_failed', '无法加载会话历史。'], ['save_failed', '无法保存会话。'],
    ['over_budget', '上下文已超限；请先压缩或切换模型。'], ['stale_reload', '无法重读会话。'],
]);
const WAKES = {
    start: '请开始执行已设定的持续目标，按完成标准验证后调用完成工具。',
    resume: '用户已恢复这个持续目标。请核对既有结果，从当前进度继续。',
    auto: '持续目标尚未提交完成。请从已保存的进度继续；先核对中断时可能已生效的操作，不要直接重复。完成并验证后调用完成工具。',
};

export function createContinuousGoalHost(deps: ContinuousGoalHostDeps) {
    const clock = deps.clock ?? {now: Date.now, set: setTimeout, clear: id => clearTimeout(id as ReturnType<typeof setTimeout>)};
    const runs = new Map<string, Run>();
    const preparing = new Map<string, {cancelled: boolean}>();
    let nextGlobalWake = 0;
    let disposed = false;
    const goalOf = (session: GoalSession) => session.continuousGoal;
    const owns = (run: Run) => !disposed && runs.get(run.session.id) === run && deps.get(run.session.id) === run.session &&
        deps.supported(run.session) && !run.session.archivedAt && goalOf(run.session)?.id === run.id;
    const live = (run: Run) => owns(run) && goalOf(run.session)?.status === 'active' && run.session._continuousGoalRun === run.id;

    function clear(run: Run) {
        if (run.timer !== undefined) clock.clear(run.timer);
        run.timer = undefined;
        run.dueAt = undefined;
    }
    function disarm(run: Run) {
        clear(run);
        if (runs.get(run.session.id) === run) runs.delete(run.session.id);
        if (run.session._continuousGoalRun === run.id) delete run.session._continuousGoalRun;
    }
    function saveState(session: GoalSession) {
        void deps.persist(session).catch(() => { /* 持久化层记录错误；本宿主仍保持停止。 */ });
    }
    function settle(run: Run, status: 'paused' | 'blocked' | 'cancelled', reason?: string) {
        if (!owns(run)) return;
        const goal = goalOf(run.session)!;
        disarm(run);
        run.session.continuousGoal = {id: goal.id, title: goal.title, criteria: goal.criteria, status, reason};
        saveState(run.session);
        deps.changed(run.session);
    }
    function wait(run: Run, dueAt: number, waiting?: string) {
        if (!live(run)) { disarm(run); return; }
        clear(run);
        run.dueAt = dueAt;
        run.waiting = waiting;
        run.timer = clock.set(() => { clear(run); void wake(run); }, Math.max(0, dueAt - clock.now()));
        deps.changed(run.session);
    }
    function appOptions(kind: keyof typeof WAKES, isCancelled: () => boolean): GoalOptions {
        return {app: {kind: 'continuous-goal', label: kind === 'start' ? '持续模式 · 开始目标' : '持续模式 · 继续目标'}, preserveScroll: true, isCancelled};
    }
    async function wake(run: Run) {
        if (!live(run)) { disarm(run); return; }
        if (run.inFlight || run.completing) return;
        const gate = deps.gate(run.session, true);
        if (gate?.park) {
            run.waiting = gate.reason;
            deps.changed(run.session);
            return;
        }
        if (gate) { wait(run, clock.now() + GOAL_MIN_DELAY, gate.reason); return; }
        if (nextGlobalWake > clock.now()) { wait(run, nextGlobalWake); return; }
        nextGlobalWake = clock.now() + 5_000;
        run.inFlight = true;
        run.waiting = undefined;
        deps.changed(run.session);
        const prior = run.lastTurn;
        try {
            // 不重发旧用户消息，也不克隆草稿、附件或原工具请求。
            const result = await deps.start(run.session, WAKES.auto, appOptions('auto', () => disposed || runs.get(run.session.id) !== run));
            if (!live(run) || run.lastTurn !== prior) return;
            if (!result.ok || result.ended) {
                const fatal = FAILURE.get(result.reason || '');
                if (fatal) settle(run, 'blocked', fatal);
                else wait(run, clock.now() + goalWakeDelay(run.attempts));
            }
        } catch {
            if (live(run)) wait(run, clock.now() + goalWakeDelay(run.attempts));
        } finally {
            run.inFlight = false;
            deps.changed(run.session);
        }
    }
    function afterTurn(session: GoalSession | null, stream: any) {
        const run = session && runs.get(session.id);
        if (!run || !live(run) || stream.continuousGoalRun !== run.id || run.lastTurn === stream.baseRound) return;
        run.lastTurn = stream.baseRound;
        if (stream.stopped) { settle(run, 'paused', '本轮已停止，未自动续跑。'); return; }
        if (stream.goalFailure?.kind === 'fatal') {
            settle(run, 'blocked', deps.redact(session, stream.assistant?.error || '模型请求遇到不可恢复的错误。')); return;
        }
        if (stream.budgetPaused) { settle(run, 'blocked', '上下文需要处理后才能继续。'); return; }
        const now = clock.now();
        if (stream.startedAt && now - stream.startedAt >= 120_000 || !stream.continuousGoalWake) run.attempts = 0;
        run.retryNotBefore = now + goalWakeDelay(run.attempts++, Number(stream.goalFailure?.retryAfterMs) || 0);
        // 真实起轮永远还要过统一门禁；计划/审批等需要用户处理时不轮询。
        wait(run, run.retryNotBefore);
    }
    async function activate(session: GoalSession, title: string, criteria: string[], kind: 'start' | 'resume') {
        if (disposed || deps.get(session.id) !== session || !deps.supported(session) || session.archivedAt) throw new Error('此会话不能使用持续模式。');
        if (preparing.has(session.id) || runs.has(session.id)) throw new Error('请先暂停当前目标。');
        const gate = deps.gate(session, false);
        if (gate) throw new Error(gate.reason);
        const previous = goalOf(session);
        const token = {cancelled: false};
        preparing.set(session.id, token);
        const id = aiNowId('goal-');
        const run: Run = {id, session, attempts: 0};
        const isCancelled = () => disposed || token.cancelled || deps.get(session.id) !== session || !!session.archivedAt;
        const options = appOptions(kind, isCancelled);
        options.prepareGoal = (fresh) => {
            if (isCancelled() || fresh !== session || !deps.supported(fresh) || goalOf(fresh)?.id !== previous?.id || goalOf(fresh)?.status !== previous?.status) return false;
            session.continuousGoal = {id, title, criteria, status: 'active'};
            session._continuousGoalRun = id;
            runs.set(session.id, run);
            deps.changed(session);
            return true;
        };
        try {
            const result = await deps.start(session, WAKES[kind], options);
            if (isCancelled()) return;
            deps.changed(session);
            if (!result.ok) {
                if (live(run)) settle(run, 'blocked', FAILURE.get(result.reason || '') || '未能发起目标回合。');
                throw new Error(FAILURE.get(result.reason || '') || result.message || (result.reason === 'other_window' ? '此会话正在另一窗口使用。' : '未能发起目标回合，请重试。'));
            }
            if (result.ended && live(run) && run.lastTurn === undefined) wait(run, clock.now() + GOAL_MIN_DELAY);
        } catch (error) {
            if (live(run)) settle(run, 'blocked', '未能发起目标回合：' + deps.redact(session, (error as Error)?.message || '未知错误'));
            throw error;
        } finally {
            if (preparing.get(session.id) === token) preparing.delete(session.id);
            deps.changed(session);
        }
    }
    function start(session: GoalSession, title: string, raw: string | string[]) {
        const criteria = goalCriteria(raw);
        title = title.trim();
        if (!title || title.length > 2000 || !criteria.length) return Promise.reject(new Error('请填写有效的目标和至少一条完成标准。'));
        return activate(session, title, criteria, 'start');
    }
    function resume(session: GoalSession) {
        const goal = goalOf(session);
        if (!goal || goal.status === 'cancelled') return Promise.reject(new Error('没有可继续的目标。'));
        return activate(session, goal.title, goal.criteria, 'resume');
    }
    function halt(sessionId: string, reason = '用户已暂停持续目标。') {
        const prep = preparing.get(sessionId);
        if (prep) prep.cancelled = true;
        const session = deps.get(sessionId);
        const goal = session && goalOf(session);
        if (session && goal?.status === 'active') {
            const run = runs.get(sessionId);
            if (run) disarm(run);
            session.continuousGoal = {...goal, status: 'paused', reason};
            saveState(session);
            deps.changed(session);
            return;
        }
        const run = runs.get(sessionId);
        if (run) settle(run, 'paused', reason);
    }
    async function pause(session: GoalSession) {
        halt(session.id);
        deps.stop(session);
    }
    async function cancel(session: GoalSession) {
        const prep = preparing.get(session.id);
        if (prep) { prep.cancelled = true; return; }
        const existing = goalOf(session);
        if (!existing || existing.status === 'completed' || existing.status === 'cancelled') return;
        const run = runs.get(session.id);
        if (run && owns(run)) {
            settle(run, 'cancelled');
            deps.stop(session);
            return;
        }
        await deps.mutateIdle(session, () => {
            if (goalOf(session)?.id !== existing.id || goalOf(session)?.status !== existing.status) return false;
            session.continuousGoal = {...existing, status: 'cancelled', reason: undefined};
            deps.changed(session);
            return true;
        });
    }
    async function submit(input: {goalId: string; summary: string; verification: unknown}, ctx: any) {
        const session: GoalSession | undefined = ctx?.session;
        const stream = ctx?.stream;
        const goal = session && goalOf(session);
        if (session && goal?.status === 'completed' && input?.goalId === goal.id) return '此目标已经提交完成。';
        if (!session || !goal || !stream || goal.id !== input.goalId || stream.continuousGoalRun !== goal.id || !stream.continuousGoalOnlyTool ||
            !deps.canSubmit(session, stream)) throw new Error('只能单独提交本轮正在执行的持续目标；不得跳过用户确认。');
        const run = runs.get(session.id);
        if (!run || !live(run) || run.completing) throw new Error('持续目标已暂停、结束或失去会话归属。');
        const result = validateGoalResult(goal, input.summary, input.verification);
        if (!result) throw new Error('请提供总结，并按目标标准逐条提交验证依据；每条标准原文只能出现一次。');
        const completed = {...goal, status: 'completed' as const, reason: undefined, ...result};
        run.completing = true;
        clear(run);
        session.continuousGoal = completed;
        let saved = false;
        try { saved = await deps.persist(session); }
        catch { /* 由持久化层记录详情，此处只报告未完成。 */ }
        finally { run.completing = false; }
        if (session.continuousGoal !== completed || !owns(run) || !deps.canSubmit(session, stream)) throw new Error('完成提交已取消。');
        if (!saved) {
            settle(run, 'blocked', '完成记录保存失败；目标未标记完成。');
            stream.goalStop = true;
            throw new Error('完成记录保存失败；目标未标记完成。');
        }
        stream.goalStop = true;
        disarm(run);
        deps.changed(session);
        return '目标已完成。\n\n' + result.summary + '\n\n' + result.verification.map(x => x.criterion + '：' + x.evidence).join('\n');
    }
    function reconcile(sessionId?: string) {
        for (const run of runs.values()) {
            if (sessionId && run.session.id !== sessionId) continue;
            if (!owns(run)) { disarm(run); continue; }
            if (run.waiting && run.timer === undefined && !run.inFlight && live(run) && !deps.gate(run.session, true)) {
                wait(run, Math.max(clock.now() + GOAL_MIN_DELAY, run.retryNotBefore || 0));
            }
        }
    }
    function snapshot(session: GoalSession) {
        const raw = goalOf(session);
        const run = runs.get(session.id);
        const goal = raw?.status === 'active' && (!run || !live(run)) ? {...raw, status: 'paused' as const, reason: '此窗口未运行目标；点「继续」恢复。'} : raw;
        return {goal: goal || null, dueAt: run?.dueAt, waiting: run?.waiting};
    }
    function dispose() {
        disposed = true;
        for (const run of runs.values()) disarm(run);
        preparing.clear();
    }
    return {start, resume, pause, cancel, afterTurn, submit, halt, reconcile, snapshot, dispose};
}
