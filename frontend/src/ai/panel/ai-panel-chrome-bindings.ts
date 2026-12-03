// ai-panel-chrome-bindings.ts：面板头部与新建会话操作条的点击绑定。
//
// 2026-12-03 架构评估提交 12（原 ai-panel.js 的 bindPanelInteractions 前两段，共 69 行）。
//
// `bindPanelInteractions` 本身不是「一个职责」，而是四十来条互不相干的绑定的清单——按一个
// 模块整体搬只会造出四十多个 deps 键、却没有名字能概括它。所以按 UI 区块切开，一批一组：
// 本批是**窗口控制**（面板开关 / 悬浮窗关闭 / 侧栏 / 全屏 / 收起）与**新建会话操作条**
// （新建 + ⌄ 选工作区 + ⋯ 其它新建 / 自动化 / 投递）。
//
// 三条逐字保留的语义（每条都对应一次真实事故）：
//   ① 悬浮窗关闭**不走 runtime.Quit**：它会经过 Go 的 beforeClose，AI 运行中被静默拦下
//      （只 emit confirm-close 再弹主对话框，收起态下还看不见），窗口像空壳一样点不动。
//      所以这里自行判定：空闲直接 ForceClose，有回合先弹面板内确认框；
//   ② ⌄ 嵌在新建按钮**内部**：命中它走「选工作区」，其余区域直接在当前根新建；
//   ③ ⌄ 是 span（button 里不能嵌 button）：回车 / 空格也要能触发，保持键盘可达。
export type AIPanelChromeBindingsDeps = {
    /** 面板 DOM 引用表（含 close / sideBtn / floatFullscreen / floatCollapse / newBtn / gitBtn）。 */
    el: any;
    /** 头部与操作条的按钮节点（可能在别的窗口形态下不存在）。 */
    nodes: {
        activityButton?: any;
        toolbarButton?: any;
        sessionActionNewBtn?: any;
        sessionActionNewChev?: any;
        sessionActionNewMoreBtn?: any;
        sessionActionAutoBtn?: any;
        sessionActionSendBtn?: any;
    };
    toggle: () => void;
    open: (open: boolean) => void;
    ensureOpen: () => void;
    /** 是否悬浮窗形态（决定关闭语义）。 */
    floatWindow: () => boolean;
    /** 是否有进行中的回合（流 / 压缩）：悬浮窗关闭前要问。 */
    hasRunningTurn: () => boolean;
    forceQuitFloatWindow: () => void;
    dialogs: {
        node: (tag: string, className: string, text?: string) => any;
        button: (label: string, className: string, onClick: () => void) => any;
        open: (title: string, nodes: any[], buttons: any[]) => void;
        close: () => void;
    };
    sideWindow: {
        toggleSide: () => void;
        toggleFullscreen: () => void;
        setCollapsed: (collapsed: boolean) => void;
        isCollapsed: () => boolean;
    };
    sessionActions: {
        requestNew: () => void;
        requestNewHere: (anchor: any) => void;
        showMenu: () => void;
        openSchedules: () => void;
        openDeliver: () => void;
    };
    showGitMenu: () => void;
};

export type AIPanelChromeBindings = { bind: () => void };

export function createAIPanelChromeBindings(deps: AIPanelChromeBindingsDeps): AIPanelChromeBindings {
    function bind(): void {
        const el = deps.el;
        const nodes = deps.nodes;

        // ---- 面板开关与窗口控制 ----
        for (const button of [nodes.activityButton, nodes.toolbarButton]) {
            if (button) button.addEventListener('click', () => deps.toggle());
        }
        if (el.close) el.close.addEventListener('click', () => {
            if (deps.floatWindow()) {
                // 悬浮窗关闭不走 runtime.Quit：它会经过 Go 的 beforeClose，AI 运行中会被
                // 静默拦下（只 emit confirm-close 再弹主对话框，收起态下还看不见），窗口
                // 就像空壳一样点不动。这里自行判定：空闲直接 ForceClose；有进行中的回合
                // 先弹面板内确认框，用户裁定后再 ForceClose。
                if (!deps.hasRunningTurn() || !el.dialog) {
                    deps.forceQuitFloatWindow();
                    return;
                }
                const body = deps.dialogs.node('div', 'ai-note', 'AI 会话正在进行中，关闭窗口会中断当前任务。');
                const ok = deps.dialogs.button('中断并关闭', 'dlg-btn primary', () => {
                    deps.dialogs.close();
                    deps.forceQuitFloatWindow();
                });
                const cancel = deps.dialogs.button('取消', 'dlg-btn', () => deps.dialogs.close());
                deps.dialogs.open('关闭悬浮窗', [body], [cancel, ok]);
                return;
            }
            deps.open(false);
        });
        if (el.sideBtn) el.sideBtn.addEventListener('click', () => deps.sideWindow.toggleSide());
        if (el.floatFullscreen) el.floatFullscreen.addEventListener('click', () => deps.sideWindow.toggleFullscreen());
        if (el.floatCollapse) el.floatCollapse.addEventListener('click', () => deps.sideWindow.setCollapsed(!deps.sideWindow.isCollapsed()));
        if (el.newBtn) el.newBtn.addEventListener('click', () => deps.sessionActions.requestNew());
        if (el.gitBtn) el.gitBtn.addEventListener('click', () => deps.showGitMenu());

        // ---- 新建会话操作条 ----
        if (nodes.sessionActionNewBtn) nodes.sessionActionNewBtn.addEventListener('click', (e: any) => {
            // ⌄ 嵌在按钮内部：命中它就走「选工作区」，其余区域直接在**当前根**新建。
            const chev = e.target && e.target.closest
                ? e.target.closest('#ai-session-action-chev')
                : null;
            deps.ensureOpen();
            if (chev) {
                e.stopPropagation();
                deps.sessionActions.requestNewHere(nodes.sessionActionNewChev || nodes.sessionActionNewBtn);
                return;
            }
            deps.sessionActions.requestNew();
        });
        // ⌄ 是 span（button 里不能嵌 button）：回车 / 空格也要能触发，保持键盘可达。
        if (nodes.sessionActionNewChev) {
            nodes.sessionActionNewChev.addEventListener('keydown', (e: any) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                e.stopPropagation();
                deps.ensureOpen();
                deps.sessionActions.requestNewHere(nodes.sessionActionNewChev);
            });
        }
        // 右侧「⋯」：其它新建方式（临时会话等）。
        if (nodes.sessionActionNewMoreBtn) {
            nodes.sessionActionNewMoreBtn.addEventListener('click', () => {
                deps.ensureOpen();
                deps.sessionActions.showMenu();
            });
        }
        if (nodes.sessionActionAutoBtn) nodes.sessionActionAutoBtn.addEventListener('click', () => {
            deps.ensureOpen();
            deps.sessionActions.openSchedules();
        });
        // 投递（侧栏按钮）：先选目标、内容自己写。
        // 对话框挂在面板 DOM 里，所以与「自动化」一样先确保面板打开。
        if (nodes.sessionActionSendBtn) nodes.sessionActionSendBtn.addEventListener('click', () => {
            deps.ensureOpen();
            deps.sessionActions.openDeliver();
        });
    }

    return {bind};
}
