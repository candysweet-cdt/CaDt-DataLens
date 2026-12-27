// agent-slot-queue.ts：子代理并发空位的 FIFO 等待队列。
//
// 只负责资源排队（不是人工审批）：等待有上限、可被停止、严格先到先得；
// 获得空位会先占一个预约名额，直到调用方真正启动子代理后释放，避免并发欠订。
// 真正创建隔离区 / 启动子代理之前由调用方在拿到空位后再次核对会话与权限。

export type AgentSlotQueueDeps = {
    /** 读取实时并发上限与当前运行中的子代理数。 */
    limit: () => number;
    active: () => number;
    timeoutMs: number;
    pollMs?: number;
    /** 延时原语（测试可注入虚拟时钟）。 */
    delay: (ms: number) => Promise<unknown>;
    now?: () => number;
    isStopped?: () => boolean;
};

export type AgentSlotQueue = ReturnType<typeof createAgentSlotQueue>;

export function createAgentSlotQueue(deps: AgentSlotQueueDeps) {
    const pollMs = Math.max(1, Number(deps.pollMs) || 300);
    const now = deps.now || (() => Date.now());
    const queue: Array<{resolve: (release: () => void) => void; reject: (err: Error) => void}> = [];
    let reserved = 0;

    function hasRoom(): boolean {
        return deps.active() + reserved < deps.limit();
    }

    /** 等待空位；成功返回「归还预约」回调，调用方启动或失败后必须调用一次。
     *  共享队列时，isStopped 由每次调用自己传入（每个派单所在流不同）。 */
    async function wait(opts?: {isStopped?: () => boolean}): Promise<() => void> {
        const stopped = () => !!(opts && opts.isStopped ? opts.isStopped() : deps.isStopped && deps.isStopped());
        // 队列非空时必须排队：即便名额刚释放而队首尚在轮询间隙，也不能让新调用插队。
        if (queue.length === 0 && hasRoom()) {
            reserved++;
            let released = false;
            return () => { if (!released) { released = true; reserved = Math.max(0, reserved - 1); } };
        }
        return new Promise<() => void>((resolve, reject) => {
            const ticket = {resolve, reject};
            queue.push(ticket);
            const startedAt = now();
            const cleanup = () => {
                const i = queue.indexOf(ticket);
                if (i >= 0) queue.splice(i, 1);
            };
            const step = async () => {
                if (stopped()) {
                    cleanup();
                    reject(new Error('用户已停止生成，未派发子代理'));
                    return;
                }
                // 队首先通过；非队首即使此刻有空位也等待（防止插队）。
                if (queue[0] === ticket && hasRoom()) {
                    cleanup();
                    reserved++;
                    let released = false;
                    resolve(() => { if (!released) { released = true; reserved = Math.max(0, reserved - 1); } });
                    return;
                }
                if (deps.timeoutMs > 0 && now() - startedAt >= deps.timeoutMs) {
                    cleanup();
                    reject(new Error('子代理并发已满，排队超过 ' + Math.round(deps.timeoutMs / 1000) + ' 秒，未派发；请稍后重试或减少并发'));
                    return;
                }
                try {
                    await deps.delay(pollMs);
                } catch (e) {
                    cleanup();
                    reject(e instanceof Error ? e : new Error(String(e)));
                    return;
                }
                return step();
            };
            void step();
        });
    }

    return {wait, size: () => queue.length, reserved: () => reserved};
}
