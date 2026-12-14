// git 浅集成：状态缓存、徽标、最近提交/文件历史/diff、回滚。
// 从 bridge-ui.js 拆出；gitStateCache、gitGroupCollapsed 与 gitUncheckedFiles 是跨模块共享的活引用（原地变更，非快照）。
//
// 状态怎么保持新鲜（节奏的纯函数计算在 views/git-poll-cadence.ts）：
//   主信号 = 文件监听事件（workspace-changed / git-changed）：仓库一变，防抖后刷；
//   兜底   = 慢轮询：监听覆盖仓库根时 60 秒一次，只防监听失灵；
//   退路   = 监听覆盖不到时（平台不支持、仓库根监听没登记成），按「设置间隔 + 耗时退避」轮询。
// 以前是纯轮询：仓库一个字没变也每 3 秒扫一遍（实测一轮 577 ms / 15 个进程）。

import {onAppEvent} from '../../core/app-events.ts';
import {pathKey} from '../../core/event-scope.ts';
import {GIT_FOCUS_MAX_AGE_MS, gitEventFlushDelayMs, gitEventsAllIgnored, gitFallbackDelayMs, gitPollIntervalMs} from './git-poll-cadence.ts';

// git 状态缓存（原地变更的活引用，跨模块共享，非快照）。
type BridgeGitState = {
    dir: string;
    repoRoot: string;
    map: Map<string, string>;
    branch: string;
    available: boolean;
    reason: string;
    untrackedSet: Set<string>;
    ignoredSet: Set<string>;
    // HEAD 提交 oid：变了 = 行级色条的对比基线变了。
    head: string;
    // 最近一次没取到状态：界面保留着上一份结果。提交面板据此提示「显示的是上一次的结果」。
    stale: boolean;
    // 完整计数（entries 可能被后端按上限截断）与截断标记；旧后端 / mock 没给时按 entries 现算。
    changesTotal: number;
    untrackedTotal: number;
    truncated: boolean;
};
// git 状态行（GitTreeStatus.entries 的值；d.ts 尚为待补 unknown，本地收窄）。
type BridgeGitEntry = { path: string; state: string; };
// GitTreeStatus（后端 internal/gitinfo/status.go）：head = HEAD 提交；rev = 内容指纹，
// 两份结果指纹相同 ⇔ 仓库状态没变；stale = 这次没取到、entries 是上一份好结果。
type BridgeGitStatus = { available?: boolean; branch?: string; reason?: string; root?: string; head?: string; rev?: string; stale?: boolean; entries?: BridgeGitEntry[]; changesTotal?: number; untrackedTotal?: number; truncated?: boolean; };
// createBridgeGit 依赖（bridge-ui.js 的 git 分域；main.js 组合根传 getter）。
type BridgeGitDeps = {
    backend: import('../../types/backend.d').Backend;
    workspaceFolder: string;
    file?: { path?: string; } | null;
    renderWorkspaceCrumbs: () => void;
    docs: unknown[];
    scheduleGitGutter: (doc: unknown, delay: number) => void;
    currentSidebarView: () => string;
    settings: { showSidebar?: boolean; sidebarView?: string; treeRefreshInterval?: number; };
    els: { abGit?: HTMLElement | null; sbBody?: HTMLElement | null; gitChanges?: HTMLElement | null; };
    renderGitPanel: () => void;
    flash: (msg: string, isErr?: boolean) => void;
    openVirtualDoc: (name: string, content: string, opts?: { readOnlyFixed?: boolean; viewKind?: string; }) => unknown;
    aiPanel?: { refreshGitEntry?: () => void; };
    switchSidebarView: (view: string) => void;
    initCodeFoldHover: () => void;
};

/** @param {BridgeGitDeps} deps */
export function createBridgeGit(deps: BridgeGitDeps) {

// ===== git 浅集成 =====

const gitStateCache: BridgeGitState = {dir: '', repoRoot: '', map: new Map(), branch: '', available: false, reason: '', untrackedSet: new Set(), ignoredSet: new Set(), head: '', stale: false, changesTotal: 0, untrackedTotal: 0, truncated: false};
const gitGroupCollapsed = {changes: false, untracked: false};
// 提交面板里被取消勾选的文件（归一化路径）。跨轮询重渲染保留，随文件消失（提交/回滚/外部还原）与工作区切换自动清理

const gitUncheckedFiles: Set<string> = new Set();

let gitTimer: ReturnType<typeof setTimeout> | null = null;
// 刷新在飞去重：上一轮没返回就跳过本轮。慢仓库上 setInterval 会叠出十几个并发
// git status（进程与 CPU 一起堆积——Gitee issue IL0NFQ，P0）。
// 守卫放在**调度入口**而不是 refreshGitStatus 内部：用户动作（回滚后重取、面板刷新按钮）
// 调 refreshGitStatus 时必须能发起一次新查询，否则会读到动作之前的状态。
let gitPollBusy = false;
// 上一轮实测耗时：慢仓库据此退避（见 views/git-poll-cadence.ts）。
let gitPollLastCostMs = 0;
// 已生效的间隔（毫秒；0 = 关闭）：settings-changed 只在间隔真的变了时才重排定时器，
// 否则拖分割线这类高频广播会把下一次轮询一直往后推。
let gitPollAppliedMs = -1;
// 已应用到界面的那份结果的指纹：下一份指纹相同就整轮跳过（不重贴角标、不重算色条）。
let gitRevApplied = '';
// 已忽略条目，相对仓库根、小写、正斜杠：落在它们之下的文件事件不可能改变 git 状态，不触发刷新。
const gitIgnoredRel: Set<string> = new Set();
// 事件驱动：gitEventDirty = 有一阵改动还没被刷新消费；first / last 是这阵改动的首末事件时刻。
let gitEventTimer: ReturnType<typeof setTimeout> | null = null;
let gitEventDirty = false;
let gitEventFirstAt = 0;
let gitEventLastAt = 0;
// 上次刷新的发起时刻：事件刷新的最小间隔、切回窗口的补刷门槛都以它为基准。
let gitLastRefreshAt = 0;
// 仓库根监听：gitRepoWatched = 文件监听覆盖了仓库根（兜底轮询随之降到 60 秒一次）。
let gitRepoWatched = false;
let gitRepoWatchPending = false;
let gitRepoWatchRoot = '';

// git 状态的根：读 deps.workspaceFolder——main.js 注入的这一层已经是「当前根」
// （单工作区=窗口工作区，多工作区=聚焦会话的仓库），所以这里不需要再分辨窗口模式。
function gitRootDir() {
    return deps.workspaceFolder || (deps.file && deps.file.path ? deps.file.path.replace(/[\\/][^\\/]*$/, '') : '') || '';
}

async function refreshGitStatus() {
    if (!deps.backend.GitStatusFor) return;
    const root = gitRootDir();
    if (!root) {
        gitStateCache.dir = '';
        gitStateCache.repoRoot = '';
        gitStateCache.map.clear();
        gitUncheckedFiles.clear();
        gitStateCache.available = false;
        gitStateCache.branch = '';
        gitStateCache.head = '';
        gitStateCache.stale = false;
        gitStateCache.changesTotal = 0;
        gitStateCache.untrackedTotal = 0;
        gitStateCache.truncated = false;
        gitRevApplied = '';
        gitIgnoredRel.clear();
        releaseGitRepoWatch();
        applyGitBadges();
        deps.renderWorkspaceCrumbs();
        notifyAIGitEntry();
        return;
    }
    if (root !== gitStateCache.dir) {
        gitStateCache.dir = root;
        gitStateCache.repoRoot = '';
        gitStateCache.map.clear();
        gitStateCache.untrackedSet.clear();
        gitStateCache.ignoredSet.clear();
        gitStateCache.head = '';
        gitStateCache.changesTotal = 0;
        gitStateCache.untrackedTotal = 0;
        gitStateCache.truncated = false;
        gitUncheckedFiles.clear();
        gitRevApplied = ''; // 换了目录：已应用到界面的那份指纹作废
    }
    try {
        const status = (await deps.backend.GitStatusFor(root)) as BridgeGitStatus;
        if (!status || !status.available) {
            gitStateCache.map.clear();
            gitStateCache.untrackedSet.clear();
            gitStateCache.ignoredSet.clear();
            gitStateCache.branch = '';
            gitStateCache.available = !!status.available;
            gitStateCache.reason = (status && status.reason) || '';
            gitStateCache.head = '';
            gitStateCache.stale = false;
            gitStateCache.changesTotal = 0;
            gitStateCache.untrackedTotal = 0;
            gitStateCache.truncated = false;
            gitStateCache.repoRoot = ''; // 这个目录不再是仓库：事件过滤与回滚都不该再认旧的仓库根
            gitRevApplied = '';
            gitIgnoredRel.clear();
            releaseGitRepoWatch();
        } else {
            if (status.rev && status.rev === gitRevApplied) {
                // 仓库状态与已应用到界面的那份完全一致（后端指纹）：不重贴角标、
                // 不重渲面包屑、不重算色条、不打扰 AI 面板。
                setGitStale(!!status.stale);
                ensureGitRepoWatch();
                return;
            }
            if (status.stale && gitRevApplied && !(status.entries && status.entries.length)) {
                // 这次没取到、后端也没有上一份可顶：保留现有显示，只把「可能过期」标出来。
                // 「不知道」不能显示成「工作区干净」——否则面板与活动栏圆点都在说谎。
                setGitStale(true);
                ensureGitRepoWatch();
                return;
            }
            // 只记已打开文档的旧状态，供色条判断状态是否变了——不再整份复制 Map
            //（几万条目时这份拷贝本身就是每轮一次的大分配）。
            const prevDocStates = new Map<string, string>();
            for (const d of deps.docs) {
                const p = (d as {path?: string}).path;
                if (!p) continue;
                const key = p.replace(/\\/g, '/');
                const st = gitStateCache.map.get(key);
                if (st) prevDocStates.set(key, st);
            }
            const prevHead = gitStateCache.head;
            gitStateCache.available = true;
            gitStateCache.branch = status.branch || '';
            gitStateCache.stale = !!status.stale;
            // entries 的 path 相对仓库根，回滚要以仓库根为 dir 传后端
            //（工作区可能是仓库子目录）；老后端无 root 时退回工作区目录。
            gitStateCache.repoRoot = status.root || root;
            gitStateCache.map.clear();
            gitStateCache.untrackedSet.clear();
            gitStateCache.ignoredSet.clear();
            gitIgnoredRel.clear();
            let changesCount = 0;
            let untrackedCount = 0;
            for (const entry of status.entries || []) {
                const p = entry.path.replace(/\\/g, '/').replace(/\/+$/, '');
                if (entry.state === 'ignored') {
                    gitStateCache.ignoredSet.add(p);
                    addIgnoredRel(p);
                    continue;
                }
                gitStateCache.map.set(p, entry.state);
                if (entry.state === 'untracked') {
                    gitStateCache.untrackedSet.add(p);
                    untrackedCount++;
                } else {
                    changesCount++;
                }
            }
            gitStateCache.changesTotal = typeof status.changesTotal === 'number' ? status.changesTotal : changesCount;
            gitStateCache.untrackedTotal = typeof status.untrackedTotal === 'number' ? status.untrackedTotal : untrackedCount;
            gitStateCache.truncated = !!status.truncated;
            gitStateCache.head = status.head || '';
            gitRevApplied = status.rev || '';
            scheduleGutterForChanges(prevDocStates, prevHead);
        }
    } catch (e) {}
    // 文件已不在变更列表（提交/回滚/外部还原）时同步清理取消勾选记忆
    for (const p of gitUncheckedFiles) {
        if (!gitStateCache.map.has(p)) gitUncheckedFiles.delete(p);
    }
    applyGitBadges();
    applyGitDot();
    deps.renderWorkspaceCrumbs();
    renderGitPanelIfVisible();
    notifyAIGitEntry();
    ensureGitRepoWatch();
}

function renderGitPanelIfVisible(): void {
    if (deps.currentSidebarView() === 'git' && deps.settings.showSidebar && deps.els.gitChanges) {
        deps.renderGitPanel();
    }
}

// 过期标记变了才重渲面板（提示位的「显示的是上一次的结果」随之出现 / 消失）。
function setGitStale(stale: boolean): void {
    if (gitStateCache.stale === stale) return;
    gitStateCache.stale = stale;
    renderGitPanelIfVisible();
}

// 行级色条只给「这个文件的状态变了」或「HEAD 变了（对比基线变了）且它本来就是修改态」的文档重排。
// 以前每轮都给所有打开文档排一遍：数据没变也重算，每个已修改的文档再拉两条 git。
function scheduleGutterForChanges(prevDocStates: ReadonlyMap<string, string>, prevHead: string): void {
    const headChanged = gitStateCache.head !== prevHead;
    for (const d of deps.docs) {
        const p = (d as {path?: string}).path;
        if (!p) continue;
        const key = p.replace(/\\/g, '/');
        const before = prevDocStates.get(key);
        const after = gitStateCache.map.get(key);
        if (before !== after || (headChanged && !!(before || after))) deps.scheduleGitGutter(d, 400);
    }
}

// 已忽略条目另存一份「相对仓库根、小写」的形态，供事件过滤比对
//（事件路径相对监听根，而事件只在监听根 == 仓库根时才被采纳，所以口径一致）。
function addIgnoredRel(absolute: string): void {
    const root = pathKey(gitStateCache.repoRoot);
    const key = pathKey(absolute);
    gitIgnoredRel.add(root && key.startsWith(root + '/') ? key.slice(root.length + 1) : key);
}

// AI 面板头顶的 Git 图标是否出现，取决于当前工作区是不是 git 仓库。
function notifyAIGitEntry() {
    if (deps.aiPanel && typeof deps.aiPanel.refreshGitEntry === 'function') {
        try { deps.aiPanel.refreshGitEntry(); } catch (e) {}
    }
}

function applyGitBadges() {
    ( (document.querySelectorAll('.sb-row[data-path]')) as (NodeListOf<HTMLElement>)).forEach((row) => {
        for (const cls of Array.from(row.classList)) {
            if (cls.startsWith('git-')) row.classList.remove(cls);
        }
        // 选择器已保证 data-path 存在，按 string 取值
        const key =  (row.dataset.path as (string)).replace(/\\/g, '/').replace(/\/+$/, '');
        const st = gitStateCache.map.get(key);
        // 已删除文件磁盘上不存在、不会出现在文件树；灰色删除态只在 Git 提交面板显示
        if (st && st !== 'deleted') row.classList.add('git-' + st);
        else if (gitStateCache.ignoredSet.has(key)) row.classList.add('git-ignored');
    });
}

const gitBadgeObserver = new MutationObserver(() => applyGitBadges());

// ===== 调度：事件为主，轮询兜底 =====
// 兜底轮询用自调度 setTimeout 而不是 setInterval：间隔每轮现取设置值（设成「关闭」时下一轮就停），
// 且一次只排一轮——setInterval 不等上一轮返回，慢仓库上请求会无限叠加。
// 监听覆盖仓库时它是 60 秒的慢兜底；覆盖不到时才是「设置间隔 + 耗时退避」。

function gitPollInterval(): number {
    return gitPollIntervalMs(deps.settings.treeRefreshInterval);
}

// 辅助窗（调试台 / 终端窗 / 便签·对比·预览·监控等）没有文件树也没有 git 面板，
// 却同样跑组合根：不排掉的话每个这样的窗口都各自扫一遍同一个仓库（进程数 = 窗口数 × 轮询）。
// AI 浮窗**不**在此列：它的面板上有 Git 快捷操作，图标与分支名读的就是这份缓存。
function gitPollSkipForWindow(): boolean {
    const w = window;
    return !!(w.__consoleWindowMode || w.__terminalWindowMode || w.__auxWindowMode);
}

// 排下一轮兜底轮询（间隔 0 = 关闭 = 不再排；覆盖状态变了就按新节奏重排）。
function scheduleGitPoll(): void {
    if (gitTimer !== null) {
        clearTimeout(gitTimer);
        gitTimer = null;
    }
    const delay = gitFallbackDelayMs(deps.settings.treeRefreshInterval, gitPollLastCostMs, gitRepoWatched);
    if (delay <= 0) return;
    gitTimer = setTimeout(gitPollTick, delay);
}

// 一次刷新：设忙锁、计耗时。结束后这阵事件被消费掉了；事件又来了就接着排一轮，并重排兜底轮询。
async function runGitRefresh(): Promise<void> {
    gitEventDirty = false;
    gitEventFirstAt = 0;
    gitLastRefreshAt = Date.now();
    gitPollBusy = true;
    try {
        await refreshGitStatus();
    } catch (e) {
        // 忽略原因：刷新失败保留上一次状态，下一轮自会重试（不弹窗打断用户）
    } finally {
        gitPollLastCostMs = Date.now() - gitLastRefreshAt;
        gitPollBusy = false;
        scheduleGitEventFlush();
        scheduleGitPoll();
    }
}

async function gitPollTick(): Promise<void> {
    gitTimer = null;
    if (gitPollSkipForWindow()) return; // 本窗口不需要 git 状态：彻底停掉，不再排下一轮
    // 不可见（最小化 / 被遮挡）时不做全仓库扫描：恢复可见时会立刻补一次。
    // 在飞或有事件在等：都交给事件刷新收尾，这里只续排下一轮。
    if (gitPollBusy || document.visibilityState === 'hidden' || gitEventDirty) {
        scheduleGitEventFlush();
        scheduleGitPoll();
        return;
    }
    runGitRefresh();
}

// 启动 / 设置变更：按当前间隔重新起跑（并清掉上一轮留下的退避）。
function restartGitTimer(): void {
    gitPollAppliedMs = gitPollInterval();
    gitPollLastCostMs = 0;
    scheduleGitPoll();
}

// 设置 → 刷新间隔：只在间隔真的变了时重排（拖分割线这类广播不值得重排定时器）。
// 「0 = 关闭」也在这里落地：旧代码 `treeRefreshInterval || 3` 把 0 吞成 3 秒，关闭形同虚设。
// 关的是兜底轮询；事件刷新不归它管——和文件树一样，关了自动刷新也照常响应文件变化。
function syncGitPollSetting(): void {
    if (gitPollInterval() !== gitPollAppliedMs) restartGitTimer();
}

// ===== 事件驱动 =====
// 文件一变就刷，仓库没变时一个 git 进程都不拉。只认「监听根 == 仓库根」的事件：
// 多工作区下别的根的 workspace-changed 也会广播到本窗口，那些仓库与本窗口无关。
//   workspace-changed：窗口自己的工作区监听（工作区就是仓库根时走这条）；
//   git-changed：仓库根监听（工作区是仓库子目录时由 ensureGitRepoWatch 登记）。
function onGitWorkspaceEvent(payload: any): void {
    if (!payload || typeof payload.root !== 'string' || gitPollSkipForWindow()) return;
    if (!gitStateCache.repoRoot || pathKey(payload.root) !== pathKey(gitStateCache.repoRoot)) return;
    // 全落在被忽略条目之下的变化不可能改变 git 状态（构建产物、应用自己的日志），不扫。
    // overflow 是「内核丢了事件、不知道丢了什么」，必须扫。
    if (payload.overflow !== true && gitEventsAllIgnored(payload.paths, gitIgnoredRel)) return;
    markGitEvent();
    scheduleGitEventFlush();
}

// 记下「有一阵改动还没被刷新消费」：first 是这阵改动的首个事件（最大等待按它算），last 是末次。
function markGitEvent(): void {
    const now = Date.now();
    gitEventDirty = true;
    if (gitEventFirstAt === 0) gitEventFirstAt = now;
    gitEventLastAt = now;
}

function scheduleGitEventFlush(): void {
    if (gitEventTimer !== null || !gitEventDirty) return;
    const wait = gitEventFlushDelayMs(Date.now(), gitEventFirstAt, gitEventLastAt, gitLastRefreshAt, gitPollLastCostMs);
    gitEventTimer = setTimeout(gitEventFlush, wait);
}

function gitEventFlush(): void {
    gitEventTimer = null;
    if (!gitEventDirty) return;
    if (gitPollSkipForWindow()) {
        gitEventDirty = false;
        gitEventFirstAt = 0;
        return;
    }
    // 在飞 / 不可见：留着脏标记，上一次结束时 / 恢复可见时补刷
    if (gitPollBusy || document.visibilityState === 'hidden') return;
    // 定时器是按「排它时的末次事件」算的；之后又来了事件就按新的末次事件重排（真正的防抖），
    // 否则事件持续时第一个到点的定时器就把刷新放出去了。
    const wait = gitEventFlushDelayMs(Date.now(), gitEventFirstAt, gitEventLastAt, gitLastRefreshAt, gitPollLastCostMs);
    if (wait > 0) {
        gitEventTimer = setTimeout(gitEventFlush, wait);
        return;
    }
    runGitRefresh();
}

// 恢复可见 / 切回窗口时要不要补刷一次：
//   · 监听覆盖了仓库根：变化本来就会由事件送来，只在状态太旧（超过 10 秒）时补——
//     正常情况下监听已经刷过，不必每次 alt-tab 回来都扫一遍；
//   · 覆盖不到（纯轮询兜底）且轮询开着：立刻补，沿用「隐藏期间没扫、恢复就刷」的旧行为。
function gitRefreshDueOnReturn(): boolean {
    if (!gitRepoWatched && gitPollInterval() > 0) return true;
    return Date.now() - gitLastRefreshAt > GIT_FOCUS_MAX_AGE_MS;
}

// 窗口重新可见：隐藏期间暂停了刷新，等自然到期可能要 60 秒，立刻补一次。
// 轮询设成「关闭」且监听覆盖时只补「事件欠下的」那一笔——没有事件、状态也不旧就没有理由扫。
function onGitVisibilityChange(): void {
    if (document.visibilityState !== 'visible' || gitPollSkipForWindow()) return;
    const due = gitEventDirty || gitRefreshDueOnReturn();
    if (gitPollBusy) {
        if (due) markGitEvent();
    } else if (due) {
        runGitRefresh();
    }
    scheduleGitEventFlush();
    scheduleGitPoll();
}

// 切回窗口：状态太旧就补一次。监听万一失灵，这是比 60 秒兜底更快的补救。
function onGitWindowFocus(): void {
    if (gitPollSkipForWindow() || gitPollBusy || document.visibilityState !== 'visible') return;
    if (gitEventDirty || gitRefreshDueOnReturn()) runGitRefresh();
}

// ===== 仓库根监听 =====
// 工作区是仓库子目录时，窗口自己的 workspace-changed 看不到仓库根上的提交 / 切分支
//（gitdir 在监听根之外，实测 0 条事件）。给仓库根再登记一路；它恰好与工作区同根时后端
// 不会重复开路（事件照走 workspace-changed，本模块两个名字都认）。
// 登记成功 = 仓库根被文件监听覆盖，兜底轮询随之降到 60 秒一次。
function ensureGitRepoWatch(): void {
    if (gitPollSkipForWindow()) return;
    const repo = gitStateCache.repoRoot;
    const watch = deps.backend && deps.backend.WatchGitRoot;
    if (!repo || typeof watch !== 'function') return;
    const key = pathKey(repo);
    if ((gitRepoWatched || gitRepoWatchPending) && gitRepoWatchRoot === key) return;
    gitRepoWatchRoot = key;
    gitRepoWatched = false;
    gitRepoWatchPending = true;
    Promise.resolve(watch.call(deps.backend, repo)).then(() => {
        if (gitRepoWatchRoot !== key) return; // 期间换了仓库：这次登记已被取代
        gitRepoWatchPending = false;
        gitRepoWatched = true;
        scheduleGitPoll(); // 覆盖状态变了：兜底从「设置间隔」切到 60 秒
    }, () => {
        // 忽略原因：登记失败（老后端 / 平台不支持 / 目录已没了）就保留设置间隔的轮询兜底，不弹窗
        if (gitRepoWatchRoot === key) {
            gitRepoWatchPending = false;
            gitRepoWatched = false;
        }
    });
}

function releaseGitRepoWatch(): void {
    if (!gitRepoWatchRoot) return;
    gitRepoWatchRoot = '';
    gitRepoWatched = false;
    gitRepoWatchPending = false;
    const watch = deps.backend && deps.backend.WatchGitRoot;
    if (typeof watch === 'function') {
        // 忽略原因：工作区已关闭，退订失败也只是让后端多盯一阵到窗口关闭
        Promise.resolve(watch.call(deps.backend, '')).catch(() => {});
    }
}

function applyGitDot() {
    if (deps.els.abGit) deps.els.abGit.classList.toggle('has-changes', gitStateCache.map.size > 0);
}

async function showGitRecentLog() {
    if (!deps.backend.GitRecentLogFor) {
        deps.flash('当前版本不支持查看提交历史', true);
        return;
    }
    const dir = gitStateCache.dir || gitRootDir();
    if (!dir) {
        deps.flash('请先打开一个文件或目录', true);
        return;
    }
    try {
        const log = await deps.backend.GitRecentLogFor(dir, 100);
        deps.openVirtualDoc('Git 最近提交.gitlog', log || '（没有提交）');
    } catch (e) {
        deps.flash('读取提交历史失败：' + e, true);
    }
}

/** @param {string} path @returns {Promise<void>} */
async function showGitFileHistory(path: string): Promise<void> {
    if (!deps.backend.GitFileHistoryFor) {
        deps.flash('当前版本不支持查看文件历史', true);
        return;
    }
    const dir = gitStateCache.dir || gitRootDir();
    if (!dir) return;
    try {
        const log = await deps.backend.GitFileHistoryFor(dir, path, 50);
        deps.openVirtualDoc('Git 文件历史 — ' + path.replace(/^.*[\\/]/, '') + '.history', log || '（该文件没有提交历史）');
    } catch (e) {
        deps.flash('读取文件历史失败：' + e, true);
    }
}

// 回滚到 HEAD（tracked → git checkout，未跟踪 → 删文件）。
// root 可选（批次 B）：传了就是**会话根**（AI 会话可能属于别的仓库），为空时回落
// gitStateCache.repoRoot ‖ dir ‖ gitRootDir()（旧行为）。放在尾部而非首参是刻意的：
// 首参变 root 会让仍在用旧签名 (paths, untracked) 的包装箭头（main.js，批次 D 才会改）
// 把 root 当 paths、把 untracked 丢掉，撤销新建文件会静默退化成 checkout 而报错。
/** @param {ReadonlyArray<string>} paths @param {ReadonlyArray<string>} untracked @param {string} [root] @returns {Promise<void>} */
async function gitRollbackPaths(paths: ReadonlyArray<string>, untracked: ReadonlyArray<string>, root?: string): Promise<void> {
    if (!deps.backend.GitRollbackFor) {
        deps.flash('当前版本不支持回滚', true);
        return;
    }
    // paths / untracked 来自 git status，相对仓库根；必须配仓库根作为 dir，
    // 否则工作区是仓库子目录时 git checkout 的 pathspec 会解析错位。
    const rootDir = root || gitStateCache.repoRoot || gitStateCache.dir || gitRootDir();
    const tracked = paths.filter((p) => !untracked.includes(p));
    const realUntracked = untracked.filter((p) => untracked.includes(p));
    try {
        await deps.backend.GitRollbackFor(rootDir, tracked, realUntracked);
        deps.flash('已回滚 ' + (tracked.length + realUntracked.length) + ' 个文件');
    } catch (e) {
        deps.flash('回滚失败：' + e, true);
    }
    await refreshGitStatus();
    deps.renderGitPanel();
}

/** @param {string} path @returns {Promise<void>} */
async function showGitDiff(path: string): Promise<void> {
    if (!deps.backend.GitDiffFor) return;
    try {
        // d.ts 的 GitDiffResult 尚为待补 unknown，按 Go 侧形状收窄
        const res =  (await deps.backend.GitDiffFor(gitStateCache.dir || gitRootDir(), path)) as ({ hasChanges?: boolean; diff?: string; });
        if (!res || !res.hasChanges) {
            deps.flash('该文件暂无差异');
            return;
        }
        // hasChanges 为真时 Go 侧必填 diff（不变式），cast 免判空
        deps.openVirtualDoc('Git 差异 — ' + path.replace(/^.*[\\/]/, '') + '.diff',  (res.diff) as (string), {readOnlyFixed: true, viewKind: 'diff'});
    } catch (e) {
        deps.flash('读取差异失败：' + e, true);
    }
}


try {
    if (deps.els.sbBody) gitBadgeObserver.observe(deps.els.sbBody, {childList: true, subtree: false});
    restartGitTimer();
    runGitRefresh();
    // 设置变了要换节奏（含别的窗口广播过来的 changes）。微任务里再读：跨窗合并
    // （applyRemoteSettings）也挂在同一次 settings-changed 分发上，直接读会拿到合并前的值。
    onAppEvent('settings-changed', () => { queueMicrotask(syncGitPollSetting); });
    // 文件变化 → 刷新 git 状态（主信号）：workspace-changed 来自窗口自己的工作区监听，
    // git-changed 来自仓库根监听（工作区是仓库子目录时由 ensureGitRepoWatch 登记）
    onAppEvent('workspace-changed', onGitWorkspaceEvent);
    onAppEvent('git-changed', onGitWorkspaceEvent);
    // 窗口最小化 / 恢复 / 切回：隐藏期间不扫仓库，恢复时立刻补一次；切回时状态太旧也补
    document.addEventListener('visibilitychange', onGitVisibilityChange);
    window.addEventListener('focus', onGitWindowFocus);
    if (deps.settings.sidebarView === 'git') deps.switchSidebarView('git');
} catch (e) {
    ( (window) as ({ __gitInitErr?: string; })).__gitInitErr = String((e &&  (e as ({ stack?: string; })).stack) || e);
}
deps.initCodeFoldHover();


return {gitGroupCollapsed, gitStateCache, gitUncheckedFiles, gitRootDir, notifyAIGitEntry, refreshGitStatus,
        showGitDiff, showGitFileHistory, showGitRecentLog, gitRollbackPaths};
}
