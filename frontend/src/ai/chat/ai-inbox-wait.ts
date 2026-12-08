// ai-inbox-wait.ts：等待原语（对齐 dsh 的 wait_agent 语义）——等「我自己下一步的新输入」，
// 不消费输入、不指向具体代理。
//
// 为什么这么设计（五层嵌套实测教训）：旧实现等的是「某个子代理出终态」，于是必须靠守卫补三类坑——子代理把自己算进候选
// （自等满超时）、跨支定向等被拒、终态记录被 LRU 回收后结论取不到。等自己的收件箱从定义上就没有这三个问题：收件箱是消息流，
// 谁完成谁入队，入队即唤醒。
//
// 只做两件事：1) 有 waiter 时被 notify 唤醒（事件驱动，不轮询等待条件）；2) 心跳只用来检查「调用方已被停止」
// （用户点停止 / agent_stop / 代理卸载），保证停止后立刻返回，而不是干等到超时。
//
// 竞态闭合顺序：调用方先**同步判** isStopped / hasPending，**再**注册 waiter——注册之前那个窗口内的入队
// 由 250ms 心跳复查 hasPending 兜住，注册之后的入队由 notify 唤醒；两边都不漏（延迟最多一个 tick）。

const DEFAULT_TICK_MS = 250;

// 唤醒载荷：事件种类 + 一句话摘要 + 可定位 id。id 是**事件身份**（作业 id / 终端 id / 消息 id），
// 不是投递回执的 messageId——两者在合并路径下会分叉，`detail.id === jobId` 只能靠事件身份成立。
// 只给摘要不给正文：正文一律走轮边界折叠，避免同一条通知在两个位置重复呈现。
export type InboxWaitDetail = { kind?: string; label?: string; id?: string };
// 等待结果：false = 有新输入可消费（notify 唤醒时带 source）；true = 超时或被停止。
// detail 只在 notify 明确带了载荷时才出现（缺省保持旧结果形状，既有断言不受影响）。
export type InboxWaitResult = { timedOut: boolean; stopped?: boolean; source?: string; detail?: InboxWaitDetail };

// 第 0 档 notice kind：**延迟会造成不可逆后果**的才进来，`accept` 谓词对它一律无效。
// 目前只有 subagent-ask——下级提问 120s 后按 ai_decide 自行蒙决定（SUB_ASK_TIMEOUT_SEC），
// 上级本该做的决策被静默替掉。新增通知类型必须显式归档（测试逐条对账，漏归即红）。
export const ALWAYS_WAKE_KINDS: ReadonlySet<string> = new Set(['subagent-ask']);

// 这次唤醒是否必须无条件放行（第 0 档）。未知来源保守放行：宁可白醒一轮，不可丢唤醒。
// 分档口径见 docs/unfinished-plans/ai-wait-event.md §1.3 第 4 条。
export function alwaysWake(source: unknown, detail?: unknown): boolean {
    const src = String(source || '');
    if (!src) return true;
    if (src !== 'notice') return true;  // steer / agent 都是「有人在等」
    const kind = detail && (detail as InboxWaitDetail).kind;
    return !!(kind && ALWAYS_WAKE_KINDS.has(String(kind)));
}

// 一条等待（等待期间挂在 waiters 表；settle 后出表且幂等）。
type InboxWaiter = {
    ownerId: string;
    done: boolean;
    resolve: (result: InboxWaitResult) => void;
    deadlineTimer: number;
    pollTimer: number;
    accept: ((result: InboxWaitResult) => boolean) | null;
};

// opts 仅供测试注入时钟；生产不传，走全局 setTimeout。
export function createInboxWaiters(opts?: { setTimeout?: (fn: () => void, ms: number) => number; clearTimeout?: (id: number) => void; tickMs?: unknown; }) {
    const options = opts || {};
    const setTimer = options.setTimeout || ((/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms));
    const clearTimer = options.clearTimeout || ((/** @type {number} */ id) => clearTimeout(id));
    const tickMs = Math.max(10, Number(options.tickMs) || DEFAULT_TICK_MS);

    // ownerId（会话 id / 子代理 id）→ Set<waiter>
    
    const waiters: Map<string, Set<InboxWaiter>> = new Map();

    function groupOf(ownerId: unknown): Set<InboxWaiter> {
        const key = String(ownerId || '');
        let set = waiters.get(key);
        if (!set) {
            set = new Set();
            waiters.set(key, set);
        }
        return set;
    }

    // 落定一次等待：清理定时器 + 出表 + resolve。done 标记保证幂等（去重后可能被多次触发）。
    function settle(waiter: InboxWaiter, result: InboxWaitResult): boolean {
        if (waiter.done) return false;
        waiter.done = true;
        if (waiter.deadlineTimer) clearTimer(waiter.deadlineTimer);
        if (waiter.pollTimer) clearTimer(waiter.pollTimer);
        waiter.deadlineTimer = 0;
        waiter.pollTimer = 0;
        const set = waiters.get(waiter.ownerId);
        if (set) {
            set.delete(waiter);
            if (!set.size) waiters.delete(waiter.ownerId);
        }
        waiter.resolve(result);
        return true;
    }

    // 等下一次新输入。timeoutMs：最长等待毫秒数，0 = 不限时；hasPending()：调用方判断「现在有没有待消费输入」
    // （主代理查信箱、子代理查收件箱；定向等待时就是「目标作业是否已结束」——内存查表，不是 IPC 轮询）；
    // isStopped()：调用方是否已被停止（用户停止 / agent_stop）。
    // accept：只收敛**第 1 档**（notice 里的非 ALWAYS_WAKE_KINDS 事件）——返回 false 时该 waiter 不结算、
    // 继续等，第 0 档（steer / agent / subagent-ask）压根不进谓词。优先级内置在本原语，调用方只表达
    // 「第 1 档里我认哪个子集」；被拒的唤醒不碰 deadlineTimer，总等待时长仍严格受原 timeoutMs 约束。
    // 返回 {timedOut, source?, detail?}：false = 有新输入可消费（经 notify 唤醒时 source / detail 标明来源）。
    function wait(ownerId: unknown, config: { hasPending?: () => boolean; isStopped?: () => boolean; timeoutMs?: unknown; accept?: ((result: InboxWaitResult) => boolean) | null; } | null | undefined): Promise<InboxWaitResult> {
        const cfg = config || {};
        const hasPending = typeof cfg.hasPending === 'function' ? cfg.hasPending : () => false;
        const isStopped = typeof cfg.isStopped === 'function' ? cfg.isStopped : () => false;
        const timeoutMs = Math.max(0, Number(cfg.timeoutMs) || 0);
        // 落地即返回。**先判停止**：用户刚点停止时即便信箱有积压，也该如实回「被停止」，
        // 而不是让模型以为「有新输入」继续跑；再判已有输入（避免明明有消息还睡一轮）。
        if (isStopped()) return Promise.resolve({timedOut: true, stopped: true});
        if (hasPending()) return Promise.resolve({timedOut: false});
        return new Promise((resolve) => {
            const waiter = {
                ownerId: String(ownerId || ''),
                done: false,
                resolve,
                deadlineTimer: 0,
                pollTimer: 0,
                accept: typeof cfg.accept === 'function' ? cfg.accept : null,
            };
            groupOf(waiter.ownerId).add(waiter);
            if (timeoutMs > 0) {
                waiter.deadlineTimer = setTimer(() => settle(waiter, {timedOut: true}), timeoutMs);
            }
            const poll = () => {
                if (waiter.done) return;
                if (isStopped()) {
                    settle(waiter, {timedOut: true, stopped: true});
                    return;
                }
                if (hasPending()) {
                    settle(waiter, {timedOut: false});
                    return;
                }
                waiter.pollTimer = setTimer(poll, tickMs);
            };
            waiter.pollTimer = setTimer(poll, tickMs);
        });
    }

    // 有新输入入队：唤醒该 owner 的 waiter（多个 waiter 同时等同一会话是合法的）。注意语义：notify 只表示
    // 「有新东西排队」，真正的注入仍在轮边界做——若把 notify 当成「立即注入」，会破坏轮次模型（消息在工具调用中间插进上下文）。
    // source：唤醒来源（'steer' 用户插话 / 'notice' 代理通知 / 'agent' 子代理收件箱），随结果带回给调用方分文案；
    // detail：可选载荷（kind / label / id），缺省时保持旧结果形状（不带 source / detail 键）。
    // 排队车道（queue）不打扰等待，不走 notify。返回值 = 实际唤醒的 waiter 数（被 accept 拒绝的不计）。
    function notify(ownerId: unknown, source?: string, detail?: InboxWaitDetail): number {
        const set = waiters.get(String(ownerId || ''));
        if (!set || !set.size) return 0;
        const result: InboxWaitResult = {timedOut: false};
        if (source !== undefined) result.source = source;
        if (detail && (detail.kind !== undefined || detail.label !== undefined || detail.id !== undefined)) {
            const copy: InboxWaitDetail = {};
            if (detail.kind !== undefined) copy.kind = String(detail.kind);
            if (detail.label !== undefined) copy.label = String(detail.label);
            if (detail.id !== undefined) copy.id = String(detail.id);
            result.detail = copy;
        }
        // accept 只过滤第 1 档：第 0 档（steer / agent / subagent-ask）无条件放行——
        // 把用户插话或下级提问过滤掉是不可逆失败（见 alwaysWake 与分档表）。
        const tier0 = alwaysWake(source, detail);
        let n = 0;
        for (const waiter of [...set]) {
            if (!tier0 && waiter.accept && !waiter.accept(result)) continue;
            if (settle(waiter, result)) n++;
        }
        return n;
    }

    // 调用方被停止 / 卸载：立刻放行所有等待，别让它干等满超时。
    function cancel(ownerId: unknown): number {
        const set = waiters.get(String(ownerId || ''));
        if (!set || !set.size) return 0;
        let n = 0;
        for (const waiter of [...set]) {
            if (settle(waiter, {timedOut: true, stopped: true})) n++;
        }
        return n;
    }

    function sizeOf(ownerId: unknown): number {
        const set = waiters.get(String(ownerId || ''));
        return set ? set.size : 0;
    }

    // 全部放行（窗口卸载 / 会话清理）：之后 waiter 表为空，不泄漏定时器。
    function clear() {
        let n = 0;
        for (const set of [...waiters.values()]) {
            for (const waiter of [...set]) {
                if (settle(waiter, {timedOut: true, stopped: true})) n++;
            }
        }
        waiters.clear();
        return n;
    }

    return {wait, notify, cancel, sizeOf, clear};
}
