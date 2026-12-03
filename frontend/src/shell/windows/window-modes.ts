// shell/window-modes.ts：窗口模式（单工作区 / 多工作区）的渲染与切换。
//
// 从 main.js 搬出（2026-12 P1）。这块逻辑原先埋在组合根里 130 行，且它的顺序约束
// 只有注释记得住——搬出来之后，约束和实现待在同一处，改的人不会漏看。
//
// 两条必须遵守的顺序（改之前先读）：
//   1. 切到多工作区：**先存旧槽再切标记**。closeFolder 内部的 saveSessionNow 会把布局
//      存进「当前（普通）槽」，先切标记的话这份布局会被写进 harness 槽。
//   2. 切回单工作区：**先切标记再打开目录**。openFolderWorkspace 的防抖保存自然写进
//      普通槽；弹框分支同理，布局要先存进 harness 槽再切标记。

export type WindowModesDeps = {
    /** 三个标题栏 chip 的 DOM 引用。 */
    node: () => HTMLElement | null;
    nameEl: () => HTMLElement | null;
    iconEl: () => HTMLElement | null;
    isMultiWorkspace: () => boolean;
    /** 置位多工作区标记（window.__harnessWindow）。写入点保持在组合根，本模块只调用。 */
    setHarnessWindow: (multi: boolean) => void;
    /** 工作区服务（读写 folder）。 */
    ws: () => {folder: string | null};
    syncWindowRegRegistration: (root: string) => void;
    iconSvg: (icon: string, size?: number) => string;
    ctxMenu: () => any;
    activeSessionIdNow: () => string;
    closeFolder: () => void;
    viewRootMod: () => {viewRootOrphan: boolean; lastFocusedRoot: string};
    settings: () => any;
    persistSettingsLight: () => void;
    aiPanel: () => any;
    followSessionWorkspace: (id: string) => void;
    renderWorkspaceCrumbs: () => void;
    updateWindowTitle: () => void;
    syncWorkspaceWatcher: () => void;
    restoreActiveSessionAfterModeSwitch: (keepId: string) => void;
    flash: (message: string, isError?: boolean) => void;
    openFolderWorkspace: (dir: string) => Promise<any> | any;
    baseNameOf: (path: string) => string;
    backend: () => any;
    defaultFolderDir: () => string;
    saveSessionNow: (opts?: any) => void;
};

export function createWindowModes(deps: WindowModesDeps) {
    function renderWindowMode() {
        const chip = deps.node();
        if (!chip) return;
        const multi = deps.isMultiWorkspace();
        // 自愈：多工作区下 workspaceFolder 必须为空（见 currentRoot 的注释——它是
        // activeSessionByWorkspace 的 key / 会话快照槽 / scopeRootOf 兜底的判据）。
        // 万一被某条旧路径写脏（例如「打开…」误走 openFolderWorkspace），这里清掉，
        // 否则脏值会一直污染上面那三处，表现为「徽标与文件树显示两个不同仓库」。
        if (multi && deps.ws().folder) {
            deps.ws().folder = null;
            deps.syncWindowRegRegistration('');
        }
        const nameEl = deps.nameEl();
        const iconEl = deps.iconEl();
        if (nameEl) nameEl.textContent = multi ? '多工作区' : '单工作区';
        if (iconEl) iconEl.innerHTML = deps.iconSvg(multi ? 'layers' : 'folder', 14);
        chip.classList.toggle('is-multi', multi);
        // 不挂 tooltip：模式名与图标本身就说明了状态，鼠标划过再弹一层说明是噪音
        // （标题栏这三枚 chip 统一不给 tip）。差异在点开的菜单里有逐项 description。
        chip.setAttribute('aria-label', '窗口模式：' + (multi ? '多工作区' : '单工作区'));
    }

    function showWindowModeMenu(anchor: HTMLElement) {
        const ctxMenu = deps.ctxMenu();
        if (!ctxMenu) return;
        const multi = deps.isMultiWorkspace();
        ctxMenu.open([
            {
                label: '单工作区',
                icon: 'folder',
                description: '绑定一个目录：树、搜索、Git 与 AI 工具都用它',
                checked: !multi,
                action: () => switchWindowMode(false),
            },
            {
                label: '多工作区',
                icon: 'layers',
                description: '不绑目录：每个 AI 会话带着自己的工作区，未绑定的用会话沙盒',
                checked: multi,
                action: () => switchWindowMode(true),
            },
        ], anchor.getBoundingClientRect().left, anchor.getBoundingClientRect().bottom + 4);
    }

    async function switchWindowMode(multi: boolean) {
        if (multi === deps.isMultiWorkspace()) return;
        // 切换会换 activeSession 的 key，先把当前会话记下来，切完再搬过去
        const keepId = deps.activeSessionIdNow();
        if (multi) {
            // 顺序不能反：closeFolder 内部的 saveSessionNow 要把布局存进**当前（普通）槽**，
            // 先切标记的话这份布局会被写进 harness 槽。
            if (deps.ws().folder) deps.closeFolder();
            deps.setHarnessWindow(true);
            deps.viewRootMod().viewRootOrphan = false;
            // 记住形态：下次启动恢复成多工作区（命令行 --harness 仍优先）
            deps.settings().windowMode = 'multi';
            deps.persistSettingsLight();
            renderWindowMode();
            try {
                const aiPanel = deps.aiPanel();
                const list = aiPanel && aiPanel.bridgeListSessions ? aiPanel.bridgeListSessions() : [];
                const active = list.find((s: any) => s.active);
                if (active) deps.followSessionWorkspace(active.id);
                else { deps.viewRootMod().lastFocusedRoot = ''; deps.renderWorkspaceCrumbs(); deps.updateWindowTitle(); }
            } catch (e) { /* 跟随失败不影响切换本身 */ }
            deps.syncWorkspaceWatcher();
            const aiPanel = deps.aiPanel();
            if (aiPanel && aiPanel.refreshSessionList) aiPanel.refreshSessionList();
            // 排序规则变了（单：当前工作区置顶；多：按名称固定序），当前会话可能被挤出滚动区。
            // 主动定位一次，保证「我一直在看的那个会话」还在眼前。
            // 同时把切换前的会话搬到多工作区的槽（全局回退值），否则会读回多工作区那条历史值。
            deps.restoreActiveSessionAfterModeSwitch(keepId);
            deps.updateWindowTitle();
            deps.flash('已切换到多工作区：AI 会话各自带着自己的工作区');
            return;
        }
        // 切回单工作区：优先**复用当前聚焦会话的工作区**（lastFocusedRoot），别再弹框让用户
        // 重选一遍——用户刚在多工作区里看的就是这个仓库，让他再点一次是多余动作。
        // 只有「当前会话没有工作区」（会话沙盒 / 未绑定 / 面板还没聚焦任何会话）时才弹框。
        const reuse = deps.viewRootMod().lastFocusedRoot || '';
        if (reuse) {
            // 先把多工作区布局存进 harness 槽：openFolderWorkspace 内部只在
            // `workspaceFolder` 非空时 saveSessionNow()，而这里恒空 → 不存就丢。
            // 槽的选择取决于 __harnessWindow，所以必须在切标记**之前**存。
            try { deps.saveSessionNow(); } catch (e) { /* 快照失败不拦切换 */ }
            deps.setHarnessWindow(false);
            deps.viewRootMod().lastFocusedRoot = '';
            deps.viewRootMod().viewRootOrphan = false;
            // 记住形态：下次启动恢复成单工作区
            deps.settings().windowMode = 'single';
            deps.persistSettingsLight();
            renderWindowMode();
            // openFolderWorkspace 会跑完整打开流程（树 / 监听 / Git / 便签 / lifecycle 钩子）——
            // 从多工作区切回单工作区就是「真的打开这个目录」，用它是对的。
            // 它内部会 refreshSessionList（可能还顺带对齐会话），所以定位要等它跑完：
            // 否则会话列表还没按新排序重画，reveal 定位到的是旧 DOM 位置。
            Promise.resolve(deps.openFolderWorkspace(reuse))
                .catch(() => {})
                .then(() => deps.restoreActiveSessionAfterModeSwitch(keepId));
            deps.syncWorkspaceWatcher();
            deps.updateWindowTitle();
            deps.flash('已切换到单工作区：' + (deps.baseNameOf(reuse) || reuse));
            return;
        }
        let dir = '';
        try {
            dir = await deps.backend().OpenFolderDialog(deps.defaultFolderDir());
        } catch (e) {
            deps.flash('打开文件夹失败：' + e, true);
            return;
        }
        if (!dir) {
            // 取消：留在多工作区（不留一个「既非此也非彼」的窗口）
            deps.flash('未选择目录，保持多工作区模式');
            return;
        }
        // 同上：弹框期间仍是多工作区，布局先存进 harness 槽再切。
        try { deps.saveSessionNow(); } catch (e) { /* 快照失败不拦切换 */ }
        deps.setHarnessWindow(false);
        deps.viewRootMod().lastFocusedRoot = '';
        deps.viewRootMod().viewRootOrphan = false;
        // 记住形态：下次启动恢复成单工作区
        deps.settings().windowMode = 'single';
        deps.persistSettingsLight();
        renderWindowMode();
        // 同上一分支：等 openFolderWorkspace 跑完再定位（它会重画会话列表）
        Promise.resolve(deps.openFolderWorkspace(dir))
            .catch(() => {})
            .then(() => deps.restoreActiveSessionAfterModeSwitch(keepId));
        deps.syncWorkspaceWatcher();
        deps.updateWindowTitle();
        deps.flash('已切换到单工作区：' + (deps.baseNameOf(dir) || dir));
    }

    return {renderWindowMode, showWindowModeMenu, switchWindowMode};
}
