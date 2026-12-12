// ai-spin.ts：会话列表「运行中」转环的相位对齐（纯函数）。
//
// 为什么需要：会话列表每次刷新都是 `sessionListEl.innerHTML = ''` 全量重建（ai-session-list.ts 的
// renderSessionList），新建的 `.ai-session-status-spin` 会让 CSS 动画从 0 相位重新开始——只要轮次
// 运行期间列表被刷新（子代理投递 / 后台作业结算 / 自动标题 / 磁盘 watch 等成串事件），用户就看到
// 转环「转一点又归零」，像卡住一样跳动。
// 这里把相位锚到全局单调时钟：每次重建都用同一条取模公式算负的 animation-delay，新元素的当前相位
// 与旧元素连续，重建因此不再可见。
//
// 周期必须与 styles/app.css 的 `.ai-session-status-spin { animation: ai-spin 0.9s linear infinite }`
// 一致；改动其中一侧时同步另一侧。

/** 转环动画周期（毫秒），与 app.css 的 0.9s 同步。 */
export const AI_SPIN_PERIOD_MS = 900;

/**
 * 与全局时钟对齐的 animation-delay（负数毫秒）：元素一创建就处于「已经转了这么久」的相位。
 * nowMs 用 performance.now()（单调，与 CSS 动画时间轴同源）；非有限值按 0 处理。
 */
export function spinPhaseDelayMs(nowMs: number, periodMs: number = AI_SPIN_PERIOD_MS): number {
    const period = Number.isFinite(periodMs) && periodMs > 0 ? periodMs : AI_SPIN_PERIOD_MS;
    const now = Number.isFinite(nowMs) ? nowMs : 0;
    const phase = ((now % period) + period) % period;
    // 相位为 0 时返回正 0：`-0` 写成 CSS 是合法值，但会让断言与日志里出现怪异的负零。
    return phase === 0 ? 0 : -phase;
}
