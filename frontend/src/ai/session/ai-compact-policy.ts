// ai-compact-policy.ts：空闲时判断是否需要预防性压缩。轮内超窗由原请求持有者恢复。
import {takeCompactLoopWarnSlot} from '../core/ai-throttle.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';
type Session = {id: string; archivedAt?: number; messages?: unknown[]};
type Status = {busy?: boolean; acquired?: boolean};
type PolicyDeps = {
    getConfig: () => {autoCompact?: boolean};
    sessions: {
        current: () => Session | null;
        byId: (id: string) => Session | null | undefined;
        pendingAsk?: (id: string) => unknown;
        awaitingUser: (target: Session) => boolean;
        disposed: () => boolean;
    };
    lease: {
        busy: (id: string) => boolean;
        status: (id: string) => Status | Promise<Status> | undefined;
    };
    budget: {
        window: (session: Session) => number;
        used: (session: Session) => number;
    };
    running: () => boolean;
    start: (options: {auto: true; session: Session; overBudget?: boolean; pendingTokens?: number;
        onAccepted?:()=>void; onDispatched?:()=>void}) => boolean;
    notices: {note: (sessionId: string, text: string) => void};
};

export function createAICompactPolicy(deps: PolicyDeps) {
    const {sessions, notices} = deps;
    // 一个会话一项策略状态；成功仍受压与实际尝试各有独立预算。
    const automatic = new Map<string, number>();

    // 成功结束的回合重置连击。
    function clearLoopCounts(id: string) {
        automatic.delete(id);
    }

    function canResume(target: Session) {
        return !sessions.disposed() && !target.archivedAt && sessions.byId(target.id) === target &&
            !sessions.pendingAsk?.(target.id) && !sessions.awaitingUser(target);
    }

    // 换模型只看目标会话。超限预检另传当次整包大小，绝不读取另一会话的输入框。
    function maybeAutoCompact(session?: Session | null, blocked?: {tokens?: number; percent?: number}) {
        const target = session || sessions.current();
        const config = deps.getConfig();
        if (!target || !config.autoCompact || deps.running() || !canResume(target)) return false;
        if ((target.messages || []).length < 2) return false;
        const windowSize = deps.budget.window(target);
        if (deps.lease.busy(target.id) || windowSize <= 0) return false;
        const used = deps.budget.used(target);
        const total = blocked?.tokens ?? Math.round((blocked?.percent || 0) * windowSize);
        const {soft, hard} = compactLimitsFor(target, config, windowSize);
        const overBudget = Number.isFinite(total) && total >= hard;
        if (!overBudget && used < soft) return false;
        const pendingTokens = overBudget ? Math.max(0, total - used) : 0;
        if (pendingTokens >= hard) return false;
        const count = automatic.get(target.id) || 0;
        if (count >= 2) {
            if (sessions.current()?.id === target.id && takeCompactLoopWarnSlot(Date.now())) {
                notices.note(target.id, '上下文已连续自动压缩 ' + count + ' 次仍接近上限，建议开启新会话或减少附件');
            }
            return false;
        }
        return deps.start({
            auto: true, session: target,
            ...(overBudget ? {overBudget, pendingTokens} : {}),
            onAccepted: () => { automatic.set(target.id, count + 1); },
        });
    }

    function onOverBudget(session: Session, tokens?: number, percent?: number) {
        return maybeAutoCompact(session, {tokens, percent});
    }
    return {maybeAutoCompact, onOverBudget, clearLoopCounts, canResume};
}
