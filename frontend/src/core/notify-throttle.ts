// notify-throttle.ts：通知节流纯逻辑（无状态工厂，测试直接导入）。
//
// 背景：失败提醒改走 toast 后，若不节流，某些后台循环（群聊调度、落盘重试、工作区破坏告警）
// 会在几秒内连弹十几条，反而把用户逼烦。这里按「key + 时间窗口」闸门：同一个 key 在窗口期内
// 只放行第一次，之后静默；窗口过后重新放行。
//
// 与「会话保存失败」那处已有的 30s 局部节流（ai-panel.js 的 sessionStoreErrorAt）是同一思路。
// 消费方：shell/workspace/wipeguard-roots.ts（按根的告警投递冷却，窗口由调用方传入）。

/** 节流器：`allow(key, at?, windowMs?)` 返回 true = 放行；`forget` 回收某个 key 的窗口（LRU/退订时用）。 */
export type NotifyThrottle = {
    (key: string | null | undefined, at?: number, windowMs?: number): boolean;
    /** 忘掉某个 key（根被淘汰 / 退订时，避免表随历史单调增长）。 */
    forget(key: string | null | undefined): void;
    /** 清空全部窗口（测试与「换工作区」类整体重置用）。 */
    clear(): void;
    /** 当前在表里的 key 数（诊断 / 测试用）。 */
    readonly size: number;
};

/**
 * 创建节流器：返回 `(key, at?, windowMs?) => boolean`（true=放行，false=窗口内抑制）。
 * opts.windowMs 默认 30000（调用方可按次覆盖）；opts.now 可注入时钟便于测试。
 * key 集合固定且很小（十几种文案 / 十几个监听根），但**长期运行的进程仍应 forget**，
 * 否则历史工作区会把它撑大（wipeguard-roots 在退订时回收）。
 */
export function createNotifyThrottle(opts?: { windowMs?: number; now?: () => number; }): NotifyThrottle {
    const cfg = opts || {};
    const rawWindow = cfg.windowMs;
    const defaultWindowMs = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : 30000;
    const now = typeof cfg.now === 'function' ? cfg.now : Date.now;
    const lastAt = new Map<string, number>();

    function allow(key: string | null | undefined, at?: number, windowMs?: number): boolean {
        const k = String(key == null ? '' : key);
        const t = typeof at === 'number' && Number.isFinite(at) ? at : now();
        const window = typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs > 0 ? windowMs : defaultWindowMs;
        const prev = lastAt.get(k);
        if (Number.isFinite(prev) && t - (prev as number) < window) return false;
        lastAt.set(k, t);
        return true;
    }

    return Object.assign(allow, {
        forget(key: string | null | undefined) { lastAt.delete(String(key == null ? '' : key)); },
        clear() { lastAt.clear(); },
        get size() { return lastAt.size; },
    });
}
