// shell/root-switch.ts：轻量换根（方案 §4.6 / §4.9.7 F6）。
//
// 从 main.js 搬出（2026-12 P1）。会话切换引起的根变更只做「切根 + 轻刷」：
// 树、面包屑、标题、监听换根、AI 面板当前根。**不做**重活——不跑 lifecycle 钩子、
// 不强制刷 git / 指纹、不做全量 applySettings 重绘（§4.6 的「重」档正是这些）。
// 真正「打开工作区」仍走 openFolderWorkspace。
//
// 与 shell/view-root.ts 的分工：那边是「视图跟随」（多工作区窗口不改窗口绑定），
// 这边是「轻量换根」（单工作区窗口换绑定 + 轻刷）。多工作区分支直接委托 applyViewRoot。

export type RootSwitchDeps = {
    /** 多工作区窗口：改走视图跟随，不碰窗口绑定。 */
    isMultiWorkspace: () => boolean;
    applyViewRoot: (dir: string) => boolean;
    /** 工作区服务（读写 folder）。 */
    ws: () => {folder: string | null};
    sessionPathKey: (path: string) => string;
    saveSessionNow: (opts?: any) => void;
    syncWindowRegRegistration: (dir: string) => void;
    mavenUi: () => any;
    memoWorkspaceChanged: () => any;
    rememberRecentOpen: (dir: string, name: string, flag?: boolean) => void;
    baseNameOf: (path: string) => string;
    scheduleSessionSave: () => void;
    explorer: () => any;
    syncWorkspaceWatcher: () => void;
    applySidebarUI: () => void;
    /** git 状态缓存（换根后标脏，不主动跑 git status）。 */
    gitStateCache: () => {available: boolean; branch: string; map: Map<string, any>; untrackedSet: Set<string>; ignoredSet: Set<string>; changesTotal?: number; untrackedTotal?: number; truncated?: boolean};
    renderWorkspaceCrumbs: () => void;
    updateWindowTitle: () => void;
    aiPanel: () => any;
    activityLog: {log: (action: string, target?: string | null, meta?: any, opts?: any) => void};
};

export function createRootSwitch(deps: RootSwitchDeps) {
    /** 返回 true = 确实换了根，false = 同根 / 空根（调用方可据此决定要不要刷面板）。 */
    function switchRootLight(dir: string): boolean {
        if (!dir) return false;
        // 多工作区窗口**不能**换「窗口绑定」：workspaceFolder 必须恒为空（它是
        // activeSessionByWorkspace 的 key / 快照槽 / scopeRootOf 兜底的判据，写进去会连环出错）。
        // 这里改走视图跟随，行为上等价于「树切到该目录」，但不碰窗口状态。
        // 当前唯一的调用方是 openWorkspaceFolder 的 switchInPlace 分支（跨工作区会话换手）。
        if (deps.isMultiWorkspace()) return deps.applyViewRoot(dir);
        const ws = deps.ws();
        if (ws.folder && deps.sessionPathKey(dir) === deps.sessionPathKey(ws.folder)) return false;
        // 旧工作区的会话快照先落盘：per-workspace 恢复靠它，延后到切换之后就会把旧根的
        // 打开文件记到新根名下。
        if (ws.folder) deps.saveSessionNow();
        ws.folder = dir;
        // 窗口注册表 / Maven 图标 / 便签作用域都是「跟着根走」的轻活（同步、无 IO 扫描）
        deps.syncWindowRegRegistration(dir);
        const mavenUi = deps.mavenUi();
        if (mavenUi) mavenUi.syncTrigger();
        const memoWorkspaceChanged = deps.memoWorkspaceChanged();
        if (memoWorkspaceChanged) memoWorkspaceChanged();
        deps.rememberRecentOpen(dir, deps.baseNameOf(dir) || dir, true);
        deps.scheduleSessionSave();
        const explorer = deps.explorer();
        if (explorer) {
            explorer.setMode('tree', false);
            explorer.setRoot(dir);
        }
        deps.syncWorkspaceWatcher();
        deps.applySidebarUI();
        // git 是「中档」项（大仓库 status 能到秒级）：轻量换根**不主动跑** git status，只把
        // 缓存标脏。否则面包屑会把上一个仓库的分支名挂在新根上，回滚还会拿旧仓库的
        // untracked 清单；下一次真实刷新（git 面板轮询 / 用户手动刷新）会重新取数。
        deps.gitStateCache().available = false;
        deps.gitStateCache().branch = '';
        deps.gitStateCache().map.clear();
        deps.gitStateCache().untrackedSet.clear();
        deps.gitStateCache().ignoredSet.clear();
        deps.gitStateCache().changesTotal = 0;
        deps.gitStateCache().untrackedTotal = 0;
        deps.gitStateCache().truncated = false;
        deps.renderWorkspaceCrumbs();
        deps.updateWindowTitle();
        // 通知 AI 面板：当前根变了（refreshSessionList 内部会按新工作区对齐当前会话，
        // 只刷列表会把旧对话留在主区）
        const aiPanel = deps.aiPanel();
        if (aiPanel && aiPanel.refreshSessionList) aiPanel.refreshSessionList();
        if (aiPanel && aiPanel.refreshSessionBadge) aiPanel.refreshSessionBadge();
        deps.activityLog.log('workspace.switch-root', dir, {}, {noRel: true});
        return true;
    }

    return {switchRootLight};
}
