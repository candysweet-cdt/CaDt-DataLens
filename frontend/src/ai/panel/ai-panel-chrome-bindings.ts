// ai-panel-chrome-bindings.ts：面板头部与新建会话操作条的点击绑定。
//
// 架构评估提交 12（原 ai-panel.js 的 bindPanelInteractions 前两段，共 69 行）。
//
// `bindPanelInteractions` 本身不是「一个职责」，而是四十来条互不相干的绑定的清单——按一个
// 模块整体搬只会造出四十多个 deps 键、却没有名字能概括它。所以按 UI 区块切开，一批一组：
// 本批是**窗口控制**（面板开关 / 悬浮窗关闭 / 全屏 / 收起）与**新建会话操作条**
// （新建、选工作区或沙盒、自动化、投递）。
// 悬浮窗关闭走 ForceClose，忙时先确认；新建分体按钮两个焦点分别响应原生键盘操作。
import {IconButton} from '../../core/ui/public.ts';

export type AIPanelChromeBindingsDeps = {
    /** 面板 DOM 引用表（含 close / floatFullscreen / floatCollapse / newBtn / gitBtn）。 */
    el: any;
    /** 头部与操作条的按钮节点（可能在别的窗口形态下不存在）。 */
    nodes: {
        activityButton?: any;
        toolbarButton?: any;
        sessionActionNewBtn?: any;
        sessionActionAutoBtn?: any;
        sessionActionSendBtn?: any;
    };
    toggle: () => void;
    toggleDockEditor: () => void;
    open: (open: boolean) => void;
    ensureOpen: () => void;
    floatControl: {
        /** 是否悬浮窗形态（决定关闭语义）。 */
        floatWindow: () => boolean;
        /** 是否有进行中的回合（流 / 压缩）：悬浮窗关闭前要问。 */
        hasRunningTurn: () => boolean;
        forceQuitFloatWindow: () => void;
    };
    dialogs: {
        node: (tag: string, className: string, text?: string) => any;
        button: (label: string, className: string, onClick: () => void) => any;
        open: (title: string, nodes: any[], buttons: any[]) => void;
        close: () => void;
    };
    sideWindow: {
        toggleFullscreen: () => void;
        setCollapsed: (collapsed: boolean) => void;
        isCollapsed: () => boolean;
    };
    sessionActions: {
        requestNew: () => void;
        requestNewHere: (anchor: any) => void;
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
        el.head?.addEventListener('dblclick', (e: MouseEvent) => {
            // 只认布局容器本身的空白，标题文字、各按钮及其图标和桌面控制提示都不接管。
            if (e.target instanceof Element && e.target.matches('#ai-head, .ai-head-title-row, .ai-title-wrap, .ai-head-chips, .ai-head-actions')) {
                deps.toggleDockEditor();
            }
        });
        if (el.close) el.close.addEventListener('click', () => {
            if (deps.floatControl.floatWindow()) {
                // 悬浮窗关闭不走 runtime.Quit：它会经过 Go 的 beforeClose，AI 运行中会被
                // 静默拦下（只 emit confirm-close 再弹主对话框，收起态下还看不见），窗口
                // 就像空壳一样点不动。这里自行判定：空闲直接 ForceClose；有进行中的回合
                // 先弹面板内确认框，用户裁定后再 ForceClose。
                if (!deps.floatControl.hasRunningTurn() || !el.dialog) {
                    deps.floatControl.forceQuitFloatWindow();
                    return;
                }
                const body = deps.dialogs.node('div', 'ai-note', 'AI 会话正在进行中，关闭窗口会中断当前任务。');
                const ok = deps.dialogs.button('中断并关闭', 'dlg-btn primary', () => {
                    deps.dialogs.close();
                    deps.floatControl.forceQuitFloatWindow();
                });
                const cancel = deps.dialogs.button('取消', 'dlg-btn', () => deps.dialogs.close());
                deps.dialogs.open('关闭悬浮窗', [body], [cancel, ok]);
                return;
            }
            deps.open(false);
        });
        if (el.floatFullscreen) el.floatFullscreen.addEventListener('click', () => deps.sideWindow.toggleFullscreen());
        if (el.floatCollapse) el.floatCollapse.addEventListener('click', () => deps.sideWindow.setCollapsed(!deps.sideWindow.isCollapsed()));
        if (el.newBtn) el.newBtn.addEventListener('click', () => deps.sessionActions.requestNew());
        if (el.gitBtn) el.gitBtn.addEventListener('click', () => deps.showGitMenu());

        // ---- 新建会话操作条 ----
        if (nodes.sessionActionNewBtn) nodes.sessionActionNewBtn.addEventListener('click', () => {
            deps.ensureOpen();
            deps.sessionActions.requestNew();
        });
        const split = nodes.sessionActionNewBtn?.parentElement;
        if (split && !split.querySelector('#ai-session-action-chev')) {
            const chev = IconButton({icon: 'chevron-down', iconSize: 12, appearance: 'plain', className: 'ai-session-action-chev',
                accessibleName: '选择工作区或会话沙盒', tip: '选择工作区或会话沙盒'});
            chev.id = 'ai-session-action-chev';
            chev.setAttribute('aria-haspopup', 'menu');
            chev.addEventListener('click', () => {
                deps.ensureOpen();
                deps.sessionActions.requestNewHere(chev);
            });
            split.appendChild(chev);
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
