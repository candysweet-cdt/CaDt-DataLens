// git 浅集成：状态缓存、徽标、最近提交/文件历史/diff、回滚。
// 从 bridge-ui.js 拆出；gitStateCache、gitGroupCollapsed 与 gitUncheckedFiles 是跨模块共享的活引用（原地变更，非快照）。

import {onAppEvent} from '../../core/app-events.ts';
import {gitPollIntervalMs, nextGitPollDelayMs} from './git-poll-cadence.ts';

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
};
// git 状态行（GitTreeStatus.entries 的值；d.ts 尚为待补 unknown，本地收窄）。
type BridgeGitEntry = { path: string; state: string; };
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

const gitStateCache: BridgeGitState = {dir: '', repoRoot: '', map: new Map(), branch: '', available: false, reason: '', untrackedSet: new Set(), ignoredSet: new Set()};
const gitGroupCollapsed = {changes: false, untracked: false};
// 提交面板里被取消勾选的文件（归一化路径）。跨轮询重渲染保留，随文件消失（提交/回滚/外部还原）与工作区切换自动清理

const gitUncheckedFiles: Set<string> = new Set();

let gitTimer: ReturnType<typeof setTimeout> | null = null;
// 轮询在飞去重：上一轮没返回就跳过本轮。慢仓库上 setInterval 会叠出十几个并发
// git status（进程与 CPU 一起堆积——Gitee issue IL0NFQ，P0）。
// 守卫放在**轮询入口**而不是 refreshGitStatus 内部：用户动作（回滚后重取、面板刷新按钮）
// 调 refreshGitStatus 时必须能发起一次新查询，否则会读到动作之前的状态。
let gitPollBusy = false;
// 上一轮实测耗时：慢仓库据此退避（见 views/git-poll-cadence.ts）。
let gitPollLastCostMs = 0;
// 已生效的间隔（毫秒；0 = 关闭）：settings-changed 只在间隔真的变了时才重排定时器，
// 否则拖分割线这类高频广播会把下一次轮询一直往后推。
let gitPollAppliedMs = -1;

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
        applyGitBadges();
        deps.renderWorkspaceCrumbs();
        notifyAIGitEntry();
        return;
    }
    if (root !== gitStateCache.dir) {
        gitStateCache.dir = root;
        gitStateCache.repoRoot = '';
        gitStateCache.map.clear();
        gitUncheckedFiles.clear();
    }
    try {
        // d.ts 的 GitTreeStatus 尚为待补 unknown，按 Go 侧形状收窄
        const status =  (await deps.backend.GitStatusFor(root)) as ({ available?: boolean; branch?: string; reason?: string; root?: string; entries?: BridgeGitEntry[]; });
        if (!status || !status.available) {
            gitStateCache.map.clear();
            gitStateCache.branch = '';
            gitStateCache.available = !!status.available;
            gitStateCache.reason = status.reason || '';
        } else {
            gitStateCache.available = true;
            gitStateCache.branch = status.branch || '';
            // entries 的 path 相对仓库根，回滚要以仓库根为 dir 传后端
            //（工作区可能是仓库子目录）；老后端无 root 时退回工作区目录。
            gitStateCache.repoRoot = status.root || root;
            gitStateCache.map.clear();
            gitStateCache.untrackedSet.clear();
            gitStateCache.ignoredSet.clear();
            for (const entry of status.entries || []) {
                const p = entry.path.replace(/\\/g, '/').replace(/\/+$/, '');
                if (entry.state === 'ignored') {
                    gitStateCache.ignoredSet.add(p);
                    continue;
                }
                gitStateCache.map.set(p, entry.state);
                if (entry.state === 'untracked') gitStateCache.untrackedSet.add(p);
            }
        }
    } catch (e) {}
    // 文件已不在变更列表（提交/回滚/外部还原）时同步清理取消勾选记忆
    for (const p of gitUncheckedFiles) {
        if (!gitStateCache.map.has(p)) gitUncheckedFiles.delete(p);
    }
    applyGitBadges();
    applyGitDot();
    deps.renderWorkspaceCrumbs();
    // git 状态变化（提交/回滚/外部改动被定时器捕捉）后刷新已打开文件的行级标记
    for (const d of deps.docs) deps.scheduleGitGutter(d, 400);
    if (deps.currentSidebarView() === 'git' && deps.settings.showSidebar && deps.els.gitChanges) {
        deps.renderGitPanel();
    }
    notifyAIGitEntry();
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

// ===== 轮询调度 =====
// 自调度 setTimeout 而不是 setInterval：间隔每轮现取设置值（设成「关闭」时下一轮就停），
// 且一次只排一轮——setInterval 不等上一轮返回，慢仓库上请求会无限叠加。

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

// 排下一轮；不传 delay 时按设置间隔 + 上一轮耗时退避（间隔 0 = 关闭 = 不再排）。
function scheduleGitPoll(delayOverride?: number): void {
    if (gitTimer !== null) {
        clearTimeout(gitTimer);
        gitTimer = null;
    }
    const delay = typeof delayOverride === 'number'
        ? delayOverride
        : nextGitPollDelayMs(deps.settings.treeRefreshInterval, gitPollLastCostMs);
    if (delay <= 0) return;
    gitTimer = setTimeout(gitPollTick, delay);
}

async function gitPollTick(): Promise<void> {
    gitTimer = null;
    if (gitPollSkipForWindow()) return; // 本窗口不需要 git 状态：彻底停掉，不再排下一轮
    // 不可见（最小化 / 被遮挡）时不做全仓库扫描：恢复可见时 visibilitychange 会立刻补一次
    if (gitPollBusy || document.visibilityState === 'hidden') {
        scheduleGitPoll();
        return;
    }
    gitPollBusy = true;
    const startedAt = Date.now();
    try {
        await refreshGitStatus();
    } catch (e) {
        // 忽略原因：轮询失败保留上一次状态，下一轮自会重试（不弹窗打断用户）
    } finally {
        gitPollLastCostMs = Date.now() - startedAt;
        gitPollBusy = false;
    }
    scheduleGitPoll();
}

// 启动 / 设置变更：按当前间隔重新起跑（并清掉上一轮留下的退避）。
function restartGitTimer(): void {
    gitPollAppliedMs = gitPollInterval();
    gitPollLastCostMs = 0;
    scheduleGitPoll();
}

// 设置 → 刷新间隔：只在间隔真的变了时重排（拖分割线这类广播不值得重排定时器）。
// 「0 = 关闭」也在这里落地：旧代码 `treeRefreshInterval || 3` 把 0 吞成 3 秒，关闭形同虚设。
function syncGitPollSetting(): void {
    if (gitPollInterval() !== gitPollAppliedMs) restartGitTimer();
}

// 窗口重新可见：隐藏期间暂停了轮询，等自然到期可能还要 30 秒，立刻补一次。
function onGitVisibilityChange(): void {
    if (document.visibilityState !== 'visible') return;
    if (gitPollSkipForWindow() || gitPollInterval() <= 0) return;
    // 忽略原因：恢复可见时的补刷失败保留上一次状态，下一轮轮询自会重试
    refreshGitStatus().catch(() => {});
    scheduleGitPoll();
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
    refreshGitStatus();
    // 设置变了要换节奏（含别的窗口广播过来的 changes）。微任务里再读：跨窗合并
    // （applyRemoteSettings）也挂在同一次 settings-changed 分发上，直接读会拿到合并前的值。
    onAppEvent('settings-changed', () => { queueMicrotask(syncGitPollSetting); });
    // 窗口最小化 / 恢复：隐藏期间不扫仓库，恢复时立刻补一次
    document.addEventListener('visibilitychange', onGitVisibilityChange);
    if (deps.settings.sidebarView === 'git') deps.switchSidebarView('git');
} catch (e) {
    ( (window) as ({ __gitInitErr?: string; })).__gitInitErr = String((e &&  (e as ({ stack?: string; })).stack) || e);
}
deps.initCodeFoldHover();


return {gitGroupCollapsed, gitStateCache, gitUncheckedFiles, gitRootDir, notifyAIGitEntry, refreshGitStatus,
        showGitDiff, showGitFileHistory, showGitRecentLog, gitRollbackPaths};
}
