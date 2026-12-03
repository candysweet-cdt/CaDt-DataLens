// panel-factory.ts：panel 域的装配工厂（组合工厂改造 B1）。
//
// 把「面板自身」的那批绑定模块连同装配一起收进这里：三个气片/弹层绑定工厂、
// 消息区绑定、面板级右键菜单、回底按钮、尺寸拖拽手柄。`ai-panel.js` 只剩一次调用。
//
// 为什么这批归 panel 域而不是 chat 域：它们绑定的是**面板骨架**（头部、侧栏、浮动窗、
// 统计弹层、拖拽手柄），换掉 chat 域的实现这批绑定一条都不用改；反之亦然。
// 消息区**点击语义**属 chat（`chat/ai-message-actions.ts`），这里只做「把点击转给谁」的装配。
//
// 三条留在这里的语义（都在原实现里带注释，逐字保留）：
//   ① 消息区右键与面板右键是两条路：点在消息区里直接 return，交给 transcript 绑定处理；
//   ② 面板级 contextmenu 必须 stopPropagation——全屏模式下 AI 面板挂在主编辑区内，不拦就会
//      弹出主编辑区的空白右键菜单；
//   ③ 输入框等可编辑元素在 WebView2 里没有可依赖的原生菜单，要给「撤销/重做/剪贴/复制/粘贴/全选」。
import {createAIPanelChromeBindings} from '../panel/ai-panel-chrome-bindings.ts';
import type {AIPanelChromeBindingsDeps} from '../panel/ai-panel-chrome-bindings.ts';
import {createAIPanelChipBindings} from '../panel/ai-panel-chip-bindings.ts';
import type {AIPanelChipBindingsDeps} from '../panel/ai-panel-chip-bindings.ts';
import {createAIPanelPopoverBindings} from '../panel/ai-panel-popover-bindings.ts';
import type {AIPanelPopoverBindingsDeps} from '../panel/ai-panel-popover-bindings.ts';
import {createAITranscriptBindings} from '../chat/ai-transcript-bindings.ts';

/** 消息区绑定（滚动跟随 / 手势 / 长高补底都在模块里，这里只给能力）。 */
export type PanelTranscriptPort = {
    handleMessageClick: (e: any, sessionOverride?: any) => void;
    openTargets?: (...args: any[]) => void;
    showAIMessageContextMenu: (...args: any[]) => void;
    scrollToBottom: (...args: any[]) => void;
    updateScrollButton: (...args: any[]) => void;
    loadEarlierMessages: (...args: any[]) => void;
    scheduleOutlineSync: (...args: any[]) => void;
    messagesBottomGap: () => number;
    scrollGesture: any;
    shrinkBurst: any;
    getScrollLastTop: () => number;
    setScrollLastTop: (top: number) => void;
};

/** 尺寸拖拽（分割线手柄 + 窗口 resize 重排）。 */
export type PanelResizePort = {
    start: (event: any, side: string) => void;
    move: (event: any) => void;
    end: (event: any) => void;
    onWindowResize: () => void;
};

export type PanelPorts = {
    /** 面板 DOM 引用表与两个根节点。 */
    el: any;
    panel: any;
    document: any;
    window: any;
    /** 当前查看的会话（气片与弹层共用；只读）。 */
    currentSession: () => any;
    /** 头部/操作条的独立节点（不在 el 表里）。 */
    nodes: AIPanelChromeBindingsDeps['nodes'] & {sessionMoreBtn?: any};
    /** 窗口控制：面板开关 / 侧栏 / 悬浮窗 / 全屏 / 收起。 */
    windowCtl: Pick<AIPanelChromeBindingsDeps, 'toggle' | 'open' | 'ensureOpen' | 'floatWindow'
        | 'hasRunningTurn' | 'forceQuitFloatWindow' | 'dialogs' | 'sideWindow'>;
    /** 新建会话操作条的出口。 */
    sessionActions: AIPanelChromeBindingsDeps['sessionActions'];
    /** 气片菜单出口。 */
    menus: Pick<AIPanelChipBindingsDeps, 'showMoreMenu' | 'showAttachMenu' | 'showPermissionMenu'
        | 'toggleDesktopControl' | 'togglePlanMode' | 'showModelPicker' | 'showSessionListMenu'
        | 'startCompact' | 'dismissCtxBanner' | 'archiveSession'> & {showGitMenu: () => void; onHeadSearch?: () => void};
    /** 额度 / 统计 / 上下文 / 变更弹层。 */
    popovers: Pick<AIPanelPopoverBindingsDeps, 'quota' | 'statsPop' | 'ctxPop' | 'changesPop' | 'closeDialog'>;
    sessionModelRef: (session: any) => any;
    transcript: PanelTranscriptPort;
    /** 可编辑元素的右键菜单（撤销/重做/剪贴…）。 */
    showAIEditMenu: (event: any, target: any) => void;
    resize: PanelResizePort;
};

export type PanelDomain = {
    /** 面板交互绑定（init 时调用一次）。 */
    bind: () => void;
};

export function createPanelDomain(ports: PanelPorts): PanelDomain {
    const el = ports.el;

    const chrome = createAIPanelChromeBindings({
        el,
        nodes: ports.nodes,
        toggle: ports.windowCtl.toggle,
        open: ports.windowCtl.open,
        ensureOpen: ports.windowCtl.ensureOpen,
        floatWindow: ports.windowCtl.floatWindow,
        hasRunningTurn: ports.windowCtl.hasRunningTurn,
        forceQuitFloatWindow: ports.windowCtl.forceQuitFloatWindow,
        dialogs: ports.windowCtl.dialogs,
        sideWindow: ports.windowCtl.sideWindow,
        sessionActions: ports.sessionActions,
        showGitMenu: ports.menus.showGitMenu,
    });

    const chip = createAIPanelChipBindings({
        el,
        sessionMoreBtn: ports.nodes.sessionMoreBtn,
        ensureOpen: ports.windowCtl.ensureOpen,
        onHeadSearch: ports.menus.onHeadSearch,
        showMoreMenu: ports.menus.showMoreMenu,
        showAttachMenu: ports.menus.showAttachMenu,
        showPermissionMenu: ports.menus.showPermissionMenu,
        toggleDesktopControl: ports.menus.toggleDesktopControl,
        togglePlanMode: ports.menus.togglePlanMode,
        showModelPicker: ports.menus.showModelPicker,
        showSessionListMenu: ports.menus.showSessionListMenu,
        startCompact: ports.menus.startCompact,
        dismissCtxBanner: ports.menus.dismissCtxBanner,
        currentSession: ports.currentSession,
        archiveSession: ports.menus.archiveSession,
    });

    const popover = createAIPanelPopoverBindings({
        el,
        document: ports.document,
        currentSession: ports.currentSession,
        sessionModelRef: ports.sessionModelRef,
        quota: ports.popovers.quota,
        statsPop: ports.popovers.statsPop,
        ctxPop: ports.popovers.ctxPop,
        changesPop: ports.popovers.changesPop,
        closeDialog: ports.popovers.closeDialog,
        startCompact: ports.menus.startCompact,
    });

    function bind(): void {
        chrome.bind();
        chip.bind();
        popover.bind();

        if (el.messages) {
            // 消息区事件绑定在 chat/ai-transcript-bindings.ts：点击 / 文件芯片 / 右键 /
            // 滚动与贴底跟随 / 滚动手势 / 长高补底。
            createAITranscriptBindings({
                handleMessageClick: ports.transcript.handleMessageClick,
                openTargets: ports.transcript.openTargets,
                showAIMessageContextMenu: ports.transcript.showAIMessageContextMenu,
                scrollToBottom: ports.transcript.scrollToBottom,
                updateScrollButton: ports.transcript.updateScrollButton,
                loadEarlierMessages: ports.transcript.loadEarlierMessages,
                scheduleOutlineSync: ports.transcript.scheduleOutlineSync,
                messagesBottomGap: ports.transcript.messagesBottomGap,
                scrollGesture: ports.transcript.scrollGesture,
                shrinkBurst: ports.transcript.shrinkBurst,
                getScrollLastTop: ports.transcript.getScrollLastTop,
                setScrollLastTop: ports.transcript.setScrollLastTop,
            }).bind(el.messages);
        }
        ports.panel.addEventListener('contextmenu', (e: any) => {
            if (el.messages && el.messages.contains(e.target)) return;
            // 全屏模式下 AI 面板挂在主编辑区内：阻止事件落到主编辑区的空白右键菜单
            e.stopPropagation();
            const editTarget = e.target.closest ? e.target.closest('input, textarea, [contenteditable="true"]') : null;
            if (editTarget && ports.panel.contains(editTarget)) {
                // WebView2 没有可依赖的原生编辑菜单：composer 等输入框给撤销/重做/剪贴/复制/粘贴/全选
                e.preventDefault();
                ports.showAIEditMenu(e, editTarget);
                return;
            }
            if (e.target.closest && e.target.closest('select')) return;
            e.preventDefault();
        });
        if (el.scrollBtn) el.scrollBtn.addEventListener('click', () => ports.transcript.scrollToBottom(true));
        ports.panel.querySelectorAll('.ai-resize').forEach((handle: any) => {
            handle.addEventListener('pointerdown', (e: any) => ports.resize.start(e, handle.dataset.aiResize));
        });
        ports.window.addEventListener('pointermove', ports.resize.move);
        ports.window.addEventListener('pointerup', ports.resize.end);
        ports.window.addEventListener('pointercancel', ports.resize.end);
        ports.window.addEventListener('resize', ports.resize.onWindowResize);
    }

    return {bind};
}
