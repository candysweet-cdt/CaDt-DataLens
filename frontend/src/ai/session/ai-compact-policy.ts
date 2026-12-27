// ai-compact-policy.ts：空闲时判断是否需要预防性压缩。轮内超窗由原请求持有者恢复。
import type {AIFlash} from '../core/ai-contract-types.ts';
import {takeCompactLoopWarnSlot} from '../core/ai-throttle.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';
type Session = {id: string; archivedAt?: number; messages?: unknown[]};
type Status = {busy?: boolean; acquired?: boolean};
type PolicyDeps = {
    getConfig: () => {autoCompact?: boolean; autoCompactThreshold?: number};
    sessions: {
        current: () => Session | null;
        byId: (id: string) => Session | null | undefined;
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
    start: (options: {auto: true; session: Session; onAccepted?:()=>void; onDispatched?:()=>void}) => boolean;
    notices: {isOpen: () => boolean; flash: AIFlash; note: (text: string) => void};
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
            !sessions.awaitingUser(target);
    }

    // 门禁拦截、轮末和换模型走同一预算。传入显式会话，不把当前编辑框的未发送附件计入。
    function maybeAutoCompact(session?: Session | null) {
        const target = session || sessions.current();
        const config = deps.getConfig();
        if (!target || !config.autoCompact || deps.running() || !canResume(target)) return false;
        if ((target.messages || []).length < 2) return false;
        const windowSize = deps.budget.window(target);
        if (deps.lease.busy(target.id) || windowSize <= 0 || deps.budget.used(target) < compactLimitsFor(target, config, windowSize).soft) return false;
        const count = automatic.get(target.id) || 0;
        if (count >= 2) {
            if (takeCompactLoopWarnSlot(Date.now())) {
                notices.flash('上下文已连续自动压缩 ' + count + ' 次仍接近上限，建议开启新会话或减少附件', true);
            }
            return false;
        }
        return deps.start({
            auto: true, session: target,
            onAccepted: () => { automatic.set(target.id, count + 1); },
        });
    }

    return {maybeAutoCompact, clearLoopCounts, canResume};
}
