// ai-throttle.ts：跨轮询 / 重入路径的时间闸门。S0-4 自 ai-panel.js 闭包迁出。
//
// 两处都是「同一条路径短时间内会被反复触发，只允许按窗口放行一次」：
//   · 自动压缩连触发两次后要提醒用户开新会话——重复提醒只是噪音（60 秒窗口）；
//   · 后台作业对账在弹层重绘 / 再打开时会被反复调用，1 秒内重入没有意义（1 秒窗口）。
//
// 为什么能搬（2026-12 实测）：各自只有一个读者，除了「上次放行的时刻」没有任何别的状态。
// 搬到这里后，宿主不必为一个 let 单独负责，判定口径也能用注入了 now 的纯调用单测。
//
// 两个窗口的边界口径**不一样**，是照搬原实现，别顺手统一：
//   · 压缩提醒：`now - at > 60000` 才放行（恰好 60000 仍拦）；
//   · 作业对账：`now - at < 1000` 才拦（恰好 1000 就放行）。

/** 自动压缩连续触发的提醒窗口。 */
const COMPACT_LOOP_WARN_WINDOW_MS = 60000;
/** 后台作业对账的最小重入间隔。 */
const BG_RECONCILE_WINDOW_MS = 1000;

let compactLoopWarnAt = 0;
let bgReconcileAt = 0;

/**
 * 自动压缩「连续触发仍接近上限」的提醒闸门。
 * 返回 true = 这次该提示，并已占用窗口；false = 窗口内已提示过，静默。
 */
export function takeCompactLoopWarnSlot(now: number): boolean {
    if (now - compactLoopWarnAt <= COMPACT_LOOP_WARN_WINDOW_MS) return false;
    compactLoopWarnAt = now;
    return true;
}

/**
 * 后台作业对账闸门：1 秒内重复调用直接跳过（返回 false），放行时占用窗口。
 * 注意它不负责「后端是否支持查询」，那一步由宿主先判。
 */
export function takeBgReconcileSlot(now: number): boolean {
    if (now - bgReconcileAt < BG_RECONCILE_WINDOW_MS) return false;
    bgReconcileAt = now;
    return true;
}
