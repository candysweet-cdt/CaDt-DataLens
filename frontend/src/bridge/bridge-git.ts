// @ts-check
// git 浅集成：状态缓存、徽标、最近提交/文件历史/diff、回滚。
// 从 bridge-ui.js 拆出；gitStateCache、gitGroupCollapsed 与 gitUncheckedFiles 是跨模块共享的活引用（原地变更，非快照）。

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
    backend: import('../types/backend').Backend;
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

let gitTimer: number | null = null;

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

function restartGitTimer() {
    if (gitTimer) clearInterval(gitTimer);
    const sec = Math.max(1, deps.settings.treeRefreshInterval || 3);
    gitTimer = setInterval(refreshGitStatus, sec * 1000);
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
    if (deps.settings.sidebarView === 'git') deps.switchSidebarView('git');
} catch (e) {
    ( (window) as ({ __gitInitErr?: string; })).__gitInitErr = String((e &&  (e as ({ stack?: string; })).stack) || e);
}
deps.initCodeFoldHover();


return {gitGroupCollapsed, gitStateCache, gitUncheckedFiles, gitRootDir, notifyAIGitEntry, refreshGitStatus,
        showGitDiff, showGitFileHistory, showGitRecentLog, gitRollbackPaths};
}
