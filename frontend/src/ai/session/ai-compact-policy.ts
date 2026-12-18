// ai-compact-policy.ts：只判断是否发起压缩/超窗重试。执行、取消、归档、释放租约仍由 ai-compact-flow 负责。
import type {AIFlash} from '../core/ai-contract-types.ts';
import {takeCompactLoopWarnSlot} from '../core/ai-throttle.ts';
import {compactThresholdOf} from '../chat/ai-compact.ts';
import {compactRetryAnchor, isSameCompactTurn, type RetryAnchor} from './ai-compact-retry.ts';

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
    start: (options: {auto: true; session: Session; force?: true; retryAfter?: RetryAnchor; onAccepted?:()=>void; onDispatched?:()=>void}) => boolean;
    notices: {isOpen: () => boolean; flash: AIFlash; note: (text: string) => void};
};

export function createAICompactPolicy(deps: PolicyDeps) {
    const {sessions, lease, notices} = deps;
    // 一个会话一项策略状态；成功仍受压与实际尝试各有独立预算。
    const automatic = new Map<string,{accepted:number; attempts:number; at:number}>();
    const recoveries = new Map<string, {count: number; at: number}>();

    // 只有一次成功的回合才能重置连击。清除登记同时让还在等租约的旧恢复失效。
    function clearLoopCounts(id: string) {
        automatic.delete(id);
        recoveries.delete(id);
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
        if ((target.messages || []).length <= 6) return false;
        const windowSize = deps.budget.window(target);
        if (windowSize <= 0 || deps.budget.used(target) < windowSize * compactThresholdOf(config)) return false;
        const state = automatic.get(target.id) || {accepted:0,attempts:0,at:0};
        const count = state.accepted;
        if (count >= 2) {
            if (takeCompactLoopWarnSlot(Date.now())) {
                notices.flash('上下文已连续自动压缩 ' + count + ' 次仍接近上限，建议开启新会话或减少附件', true);
            }
            return false;
        }
        const now=Date.now();
        if(state.attempts>=2 && now-state.at<60_000)return false;
        return deps.start({
            auto:true,session:target,
            onDispatched:()=>{
                const at=Date.now();
                state.attempts=at-state.at<60_000?state.attempts+1:1;state.at=at;
                automatic.set(target.id,state);
            },
            onAccepted:()=>{state.accepted++;automatic.set(target.id,state);},
        });
    }

    // 保留原轮询上限。异步探测返回前，本窗口也可能已经重新占用会话。
    function whenSessionLeaseFree(id: string, run: () => void, left = 0) {
        if (sessions.disposed()) return;
        const wait = () => {
            if (left > 0) setTimeout(() => whenSessionLeaseFree(id, run, left - 1), 200);
        };
        if (lease.busy(id)) return wait();
        Promise.resolve().then(() => lease.status(id)).then(status => {
            if (sessions.disposed()) return;
            if (status?.busy || status?.acquired || lease.busy(id)) return wait();
            run();
        }).catch(() => undefined); // 租约状态未知时不冒险重发。
    }

    // 实际超窗独立于「自动压缩」开关。先固定出错的用户轮，再等待释放，绝不补发后来的用户消息。
    function recoverContextOverflow(session: Session) {
        if (!session || !canResume(session)) return;
        const anchor = compactRetryAnchor(session);
        if (!anchor) return;
        const {id} = session;
        const now = Date.now();
        const last = recoveries.get(id);
        const count = last && now - last.at < 60_000 ? last.count : 0;
        if (count >= 2) {
            notices.flash('上下文连续溢出，已停止自动恢复：请切换更大上下文的模型，或开启新会话', true);
            return;
        }
        const ticket = {count: count + 1, at: now};
        recoveries.set(id, ticket);
        if (notices.isOpen() && sessions.current() === session) {
            notices.note('上下文超出模型窗口，正在压缩并自动重试本轮…');
        }

        const attempt = (tries: number) => {
            if (recoveries.get(id) !== ticket || !canResume(session)) return;
            whenSessionLeaseFree(id, () => {
                if (recoveries.get(id) !== ticket || !canResume(session) || !isSameCompactTurn(session, anchor)) return;
                const started = deps.start({auto: true, force: true, session, retryAfter: anchor});
                if (!started && tries < 3) setTimeout(() => attempt(tries + 1), 400);
            }, 8);
        };
        attempt(0);
    }

    return {maybeAutoCompact, clearLoopCounts, whenSessionLeaseFree, recoverContextOverflow, canResume};
}
