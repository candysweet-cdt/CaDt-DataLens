// git-poll-cadence.ts：git 状态刷新的节奏计算（纯函数，无 DOM / 无后端，便于单测）。
//
// 背景（Gitee issue IL0NFQ，P0 生产事故）：轮询原先用 setInterval + `treeRefreshInterval || 3`，
// 慢仓库上「单次 git status 耗时 > 间隔」时每轮都跑不完就叠下一轮，git.exe 越堆越多把 CPU 打满；
// 设置里的「关闭」（0）还被 `||` 吞回 3 秒，用户设了关闭照样轮询。
//
// 之后的一轮治理把驱动方式从「按时间轮询」换成「按变化刷新」：文件监听事件（workspace-changed /
// git-changed）是主信号，轮询只做兜底。纯轮询实测一轮 577 ms / 15 个进程，仓库一个字没变也照跑。
// 节奏决策全收在这里，调用方（bridge/views/bridge-git.ts）只负责在飞去重与调度。

/** 设置缺省 / 非法时的轮询间隔（秒），与 core/format-settings.ts 的默认值一致。 */
export const GIT_POLL_DEFAULT_SEC = 3;

/** 轮询退避上限：慢仓库最慢 30 秒扫一次（而不是彻底停掉）。 */
export const GIT_POLL_BACKOFF_CAP_MS = 30000;

/** 事件刷新的防抖：末次事件后静默这么久再刷，把一阵改动合成一次。 */
export const GIT_EVENT_DEBOUNCE_MS = 400;

/** 事件刷新的最大等待：事件一直不停时，从这阵改动的首个事件起最多等到这里必须刷一次。 */
export const GIT_EVENT_MAX_WAIT_MS = 3000;

/** 文件监听覆盖仓库时的兜底轮询间隔：只防监听失灵，不再承担日常刷新。 */
export const GIT_EVENT_FALLBACK_MS = 60000;

/** 切回窗口时的补刷门槛：距上次刷新超过这么久才补，正常情况下监听已经刷过了。 */
export const GIT_FOCUS_MAX_AGE_MS = 10000;

/** 事件过滤最多看多少条路径；再多就不下结论（按「有关」处理，照常刷新）。 */
export const GIT_EVENT_SCAN_LIMIT = 256;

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
 * 纯轮询的下一轮延迟（毫秒；0 = 不再排下一轮）。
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

/**
 * 兜底轮询的下一轮延迟（毫秒；0 = 不排兜底轮询）。
 * 设置里的「关闭」（0）仍然优先：兜底轮询彻底停掉，事件刷新照常。
 * 文件监听覆盖仓库时固定 60 秒——日常刷新已由事件承担，兜底只防监听失灵，
 * 不看耗时退避（退避是给「每一轮都在全仓扫描」的轮询用的）。
 * 覆盖不到（工作区是仓库子目录且仓库根监听没登记成 / 平台不支持）时就是原来的口径。
 */
export function gitFallbackDelayMs(intervalSec: unknown, lastCostMs: number, eventsCovered: boolean): number {
    if (gitPollIntervalMs(intervalSec) <= 0) return 0;
    if (eventsCovered) return GIT_EVENT_FALLBACK_MS;
    return nextGitPollDelayMs(intervalSec, lastCostMs);
}

/**
 * 事件刷新还要等多久（毫秒）。时刻均为 `Date.now()` 口径。
 *
 * 最早可刷的时刻是下面两个里较晚的那个：
 *   · 防抖——末次事件后再静默 DEBOUNCE；
 *   · 最小间隔——距上次刷新起点 ≥ 2×上次耗时（慢仓库上「耗时 : 间隔 ≥ 1:2」，与轮询退避
 *     同口径；少了它，事件不停时会背靠背地刷）。
 * 防抖可以被最大等待截断（事件一直不停时，从首个事件起最多等 MAX_WAIT），最小间隔不能：
 * `firstEventAt` 在每次刷新发起时归零，所以最大等待是按「每阵改动」计的。
 */
export function gitEventFlushDelayMs(now: number, firstEventAt: number, lastEventAt: number, lastRefreshAt: number, lastCostMs: number): number {
    const cost = Number.isFinite(lastCostMs) && lastCostMs > 0 ? lastCostMs : 0;
    const debounced = Math.min(lastEventAt + GIT_EVENT_DEBOUNCE_MS, firstEventAt + GIT_EVENT_MAX_WAIT_MS);
    const at = Math.max(debounced, lastRefreshAt + cost * 2);
    return Math.max(0, at - now);
}

/**
 * 这一批变化的路径是否全部落在已知的被忽略条目之下。那些变化不可能改变 git 状态
 *（已跟踪 / 未跟踪清单与灰显集合都不会动），不值得为它扫仓库——构建产物写进被忽略的
 * build/、应用自己往被忽略的 .cadt/logs 写日志，都是这一类；不过滤的话「空闲时零 git 进程」
 * 就不成立。
 *
 * 保守：一条路径不在任何被忽略条目之下就判「有关」；paths 为空、或多到没扫完（超过
 * scanLimit）也判「有关」——overflow 由调用方单独判，不进这里。
 * @param {ReadonlyArray<unknown>} paths 相对监听根（Windows 下是反斜杠分隔）
 * @param {ReadonlySet<string>} ignoredRel 已忽略条目，相对仓库根、小写、正斜杠、无尾斜杠
 */
export function gitEventsAllIgnored(paths: ReadonlyArray<unknown>, ignoredRel: ReadonlySet<string>, scanLimit: number = GIT_EVENT_SCAN_LIMIT): boolean {
    if (!ignoredRel.size || paths.length === 0) return false;
    if (paths.length > scanLimit) return false;
    for (const raw of paths) {
        if (!gitEventPathIgnored(String(raw == null ? '' : raw), ignoredRel)) return false;
    }
    return true;
}

/** 单条路径（或它的某级祖先）是否是已忽略条目。 */
function gitEventPathIgnored(raw: string, ignoredRel: ReadonlySet<string>): boolean {
    let rel = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
    for (;;) {
        if (ignoredRel.has(rel)) return true;
        const cut = rel.lastIndexOf('/');
        if (cut < 0) return false;
        rel = rel.slice(0, cut);
    }
}
