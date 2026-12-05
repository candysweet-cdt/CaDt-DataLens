// git-poll-cadence.ts：git 状态轮询的节奏计算（纯函数，无 DOM / 无后端，便于单测）。
//
// 背景（Gitee issue IL0NFQ，P0 生产事故）：轮询原先用 setInterval + `treeRefreshInterval || 3`，
// 慢仓库上「单次 git status 耗时 > 间隔」时每轮都跑不完就叠下一轮，git.exe 越堆越多把 CPU 打满；
// 设置里的「关闭」（0）还被 `||` 吞回 3 秒，用户设了关闭照样轮询。
// 节奏决策收在这里，调用方（bridge/views/bridge-git.ts）只负责在飞去重与调度。

/** 设置缺省 / 非法时的轮询间隔（秒），与 core/format-settings.ts 的默认值一致。 */
export const GIT_POLL_DEFAULT_SEC = 3;

/** 自适应退避上限：慢仓库最慢 30 秒扫一次（而不是彻底停掉）。 */
export const GIT_POLL_BACKOFF_CAP_MS = 30000;

/**
 * 设置值 → 基础轮询间隔（毫秒）。0（设置里的「关闭」）必须原样返回 0：
 * 写成 `value || 3` 会把关闭吞成 3 秒——这正是事故里「设为关闭仍在轮询」的原因。
 * 缺省 / 非法值退回默认 3 秒（归一化见 settings/runtime/settings-normalize.ts）。
 */
export function gitPollIntervalMs(intervalSec: unknown): number {
    if (intervalSec === null || intervalSec === undefined || intervalSec === '') {
        return GIT_POLL_DEFAULT_SEC * 1000;
    }
    const sec = typeof intervalSec === 'number' ? intervalSec : Number(intervalSec);
    if (!Number.isFinite(sec)) return GIT_POLL_DEFAULT_SEC * 1000;
    if (sec <= 0) return 0;
    return Math.max(1, sec) * 1000;
}

/**
 * 下一轮延迟（毫秒；0 = 不再排下一轮）。
 * 上一轮耗时超过基础间隔（慢仓库）时按 2 倍耗时退避、封顶 30 秒，
 * 保证「单次扫描耗时 : 轮询间隔」至少 1:2，不会出现永远追不上的轮询（3s → 10s → 30s）。
 */
export function nextGitPollDelayMs(intervalSec: unknown, lastCostMs: number): number {
    const base = gitPollIntervalMs(intervalSec);
    if (base <= 0) return 0;
    const cost = Number.isFinite(lastCostMs) && lastCostMs > 0 ? lastCostMs : 0;
    if (cost <= base) return base;
    return Math.min(GIT_POLL_BACKOFF_CAP_MS, Math.round(cost * 2));
}
