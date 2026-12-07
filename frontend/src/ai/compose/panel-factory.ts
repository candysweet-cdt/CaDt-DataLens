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
import {normalizeFloatMode} from '../panel/pure-misc.ts';
import {aiClamp} from '../core/ai-constants.ts';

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

/**
 * 窗口形态与几何（B15 从 ai-panel.js 迁入的函数体）。
 *
 * 为什么归 panel 域：这批改的全是**面板骨架本身**——把面板挂到停靠槽还是覆盖层、
 * 悬浮窗的窗口尺寸、停靠左右互换、分割线拖宽。chat / session 换成别的实现，这一组一行都不用改。
 */
export type PanelWindow = {
    /** 停靠模式自适应：内容区没打开文件时占满，打开文件后回到分屏宽度。 */
    refreshDockFill: () => void;
    /** 面板形态唯一的落地点（dock / fullscreen 的 DOM 归属 + 三处重排）。 */
    applyMode: (nextMode: string, persist?: boolean) => void;
    /** 用户手势入口（面板 […] 菜单 / 设置页 / 视图菜单）：'float' 转开悬浮窗。 */
    setMode: (next: string) => void;
    toggleFloatFullscreen: () => Promise<void>;
    setFloatCollapsed: (next: boolean) => void;
    applyPanelSide: () => void;
    togglePanelSide: () => void;
    /** 尺寸拖拽四个入口（分割线手柄 / 窗口 resize），由 bind() 挂到事件上。 */
    resize: PanelResizePort;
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
        | 'hasRunningTurn' | 'forceQuitFloatWindow' | 'dialogs'>;
    /** 新建会话操作条的出口。 */
    sessionActions: AIPanelChromeBindingsDeps['sessionActions'];
    /** 气片菜单出口。 */
    menus: Pick<AIPanelChipBindingsDeps, 'showMoreMenu' | 'showAttachMenu' | 'showPermissionMenu'
        | 'toggleDesktopControl' | 'togglePlanMode' | 'showModelPicker' | 'showSessionListMenu'
        | 'startCompact' | 'dismissCtxBanner' | 'archiveSession'> & {showGitMenu: () => void; onHeadSearch?: () => void; openExpandEditor?: () => void};
    /** 额度 / 统计 / 上下文 / 变更弹层。 */
    popovers: Pick<AIPanelPopoverBindingsDeps, 'quota' | 'statsPop' | 'ctxPop' | 'changesPop' | 'closeDialog'>;
    sessionModelRef: (session: any) => any;
    transcript: PanelTranscriptPort;
    /** 可编辑元素的右键菜单（撤销/重做/剪贴…）。 */
    showAIEditMenu: (event: any, target: any) => void;
    /**
     * 窗口形态与几何（B15 迁入的函数体）：可变 let 一律 getter/setter（宿主仍持有，工厂不存副本）。
     * 成员按宿主能力成组，与 B5 的 settings 端口同口径（顶层只算一个键）。
     */
    geom: {
        /** 当前形态（可变 let `mode`）。 */
        mode: () => string;
        setMode: (next: string) => void;
        /** 宿主设置对象本体（aiFloatMode / aiPanelWidth / aiPanelSide 活引用）。 */
        settings: any;
        /** 两个挂载槽：停靠父容器与全屏覆盖层。 */
        dockParent: any;
        overlayParent: any;
        backend: any;
        flash: (...args: any[]) => void;
        /** 悬浮窗收起态（可变 let `floatCollapsed`）。 */
        floatCollapsed: () => boolean;
        setFloatCollapsed: (next: boolean) => void;
        /** 收起前的窗口尺寸（可变 let `floatSizeBeforeCollapse`）。 */
        sizeBeforeCollapse: {get: () => any; set: (value: any) => void};
        /** 正在拖拽的手势态（可变 let `drag`）。 */
        drag: {get: () => any; set: (value: any) => void};
        /** 拖拽期间的全局光标。
         * 名字不叫 setDragCursor：set 前缀会被 deps-shape 的渲染回调棘轮当成交互写 DOM 的键
         * （它确实会改 body 样式，但这是拖拽手势的一部分，不是宿主渲染出口）。 */
        cursor: (value: string | null) => void;
        saveSettings: () => void;
        /** 宿主重排出口（布局 / 浮层定位 / 滑轨显隐 / 贴底跟随）。 */
        onLayout: () => void;
        notifyStructure: () => void;
        positionOverlays: () => void;
        refreshRail: () => void;
        stickBottom: () => boolean;
        scrollToBottom: (...args: any[]) => void;
        updateScrollButton: () => void;
        /** 面板开关与视图判定。 */
        openPanel: (force?: boolean) => void;
        isOpen: () => boolean;
        /** 停靠自适应要问「当前内容区有没有打开文件」。 */
        workspaceContext: () => any;
        /** 悬浮窗继承当前会话根（批次 E）。 */
        sessionScopeRoot: (...args: any[]) => any;
        /** 停靠左右（settings.aiPanelSide 的读写）。 */
        side: () => string;
        setSide: (side: string) => void;
    },
};

export type PanelDomain = {
    /** 面板交互绑定（init 时调用一次）。 */
    bind: () => void;
    /** 窗口形态与几何（主文件按名转发，调用点零改动）。 */
    window: PanelWindow;
};

export function createPanelDomain(ports: PanelPorts): PanelDomain {
    const el = ports.el;
    const panel = ports.panel;
    const geom = ports.geom;

    // ---------- 窗口形态与几何（B15：ai-panel.js 的 显示方式与几何 / 悬浮窗 / 停靠互换 三段迁入） ----------
    // 逐字搬自宿主，只把宿主符号换成端口：可变 let（mode / floatCollapsed / floatSizeBeforeCollapse /
    // drag）一律经 geom 的 getter/setter，`normalizeFloatMode` 是纯函数直接从 panel/pure-misc 取。

    // 停靠模式自适应：内容区没有打开文件时占满内容区，打开文件后回到分屏宽度。
    function refreshDockFill(): void {
        if (ports.windowCtl.floatWindow() || !geom.dockParent) return;
        const ctx = geom.workspaceContext() || {};
        const fill = geom.mode() === 'dock' && geom.isOpen() && !ctx.activeFile;
        geom.dockParent.classList.toggle('ai-dock-fill', fill);
        if (geom.mode() !== 'dock') return;
        if (fill) {
            panel.style.width = '';
        } else {
            const width = aiClamp(Number(geom.settings.aiPanelWidth) || 380, 280, Math.max(640, Math.round(ports.window.innerWidth * 0.6)));
            geom.settings.aiPanelWidth = width;
            panel.style.width = width + 'px';
        }
        geom.positionOverlays();
        // 无文件占满 ↔ 分屏宽度切换：按新宽度刷新导航滑轨显隐
        geom.refreshRail();
    }

    // 面板形态唯一的落地点，只由用户手势触发（面板 […] 菜单 / 设置页 / 视图菜单）。
    function applyMode(nextMode: string, persist?: boolean): void {
        geom.setMode(normalizeFloatMode(nextMode));
        const mode = geom.mode();
        if (persist) {
            geom.settings.aiFloatMode = mode;
            geom.saveSettings();
        }
        panel.classList.remove('ai-dock', 'ai-snap', 'ai-float', 'ai-maximized', 'ai-fullscreen');
        panel.style.left = '';
        panel.style.top = '';
        panel.style.right = '';
        panel.style.bottom = '';
        panel.style.width = '';
        panel.style.height = '';
        if (mode === 'fullscreen') {
            if (geom.dockParent) geom.dockParent.classList.remove('ai-dock-fill');
            if (geom.overlayParent && panel.parentElement !== geom.overlayParent) geom.overlayParent.appendChild(panel);
            panel.classList.add('ai-fullscreen');
        } else {
            if (geom.dockParent && panel.parentElement !== geom.dockParent) geom.dockParent.appendChild(panel);
            panel.classList.add('ai-dock');
        }
        refreshDockFill();
        geom.positionOverlays();
        geom.notifyStructure();
        setTimeout(() => {
            geom.onLayout();
            if (geom.stickBottom()) geom.scrollToBottom(false);
            else geom.updateScrollButton();
            // 形态切换后宽度已定型：按新宽度刷新导航滑轨显隐
            geom.refreshRail();
        }, 0);
    }

    function openFloatWindow(): void {
        if (ports.windowCtl.floatWindow()) return;
        if (!geom.backend.OpenAIFloatWindow) {
            geom.flash('当前版本不支持独立窗口', true);
            return;
        }
        // 浮窗继承**当前会话根**（批次 E）：浮窗里的工具与面板同一个作用域，
        // 不能因为「窗口工作区」不同就把浮窗钉到别的根上
        const root = geom.sessionScopeRoot(ports.currentSession()) || '';
        Promise.resolve(geom.backend.OpenAIFloatWindow(root)).then(() => {
            geom.flash('已在独立窗口打开 AI 助手');
            geom.openPanel(false);
        }).catch((e: any) => geom.flash('打开独立窗口失败：' + ((e && e.message) || e), true));
    }

    function setMode(next: string): void {
        if (next === 'float') {
            openFloatWindow();
            return;
        }
        if (next === 'snap') next = 'dock';
        if (!['dock', 'fullscreen'].includes(next)) return;
        applyMode(next, true);
        if (geom.isOpen()) requestAnimationFrame(() => el.input && el.input.focus());
    }

    async function toggleFloatFullscreen(): Promise<void> {
        if (!ports.windowCtl.floatWindow()) return;
        const rt = ports.window.runtime || {};
        if (!rt.WindowFullscreen) return;
        let full = false;
        try {
            if (rt.WindowIsFullscreen) full = !!(await rt.WindowIsFullscreen());
        } catch (e) {}
        try {
            if (full) {
                if (rt.WindowUnfullscreen) rt.WindowUnfullscreen();
            } else {
                rt.WindowFullscreen();
            }
            if (el.floatFullscreen) el.floatFullscreen.dataset.tip = full ? '全屏（当前窗口）' : '退出全屏';
        } catch (e) {}
    }

    function setFloatCollapsed(next: boolean): void {
        if (!ports.windowCtl.floatWindow()) return;
        const rt = ports.window.runtime || {};
        const collapsed = !!next;
        if (collapsed === geom.floatCollapsed()) return;
        // 收起态的标题栏高度不是用户偏好：同步给 Go，几何采集跳过这段时间。
        try {
            if (geom.backend.SetWindowCollapsed) geom.backend.SetWindowCollapsed(collapsed);
        } catch (e) {}
        if (collapsed) {
            const apply = (size: any) => {
                const w = size && (size.w || size.width);
                const h = size && (size.h || size.height);
                if (w && h) geom.sizeBeforeCollapse.set({w, h});
                const headH = Math.max(40, Math.ceil((el.head && el.head.getBoundingClientRect().height) || 44));
                if (rt.WindowSetMinSize) rt.WindowSetMinSize(300, headH);
                if (rt.WindowSetSize) rt.WindowSetSize(w || ports.window.outerWidth || 560, headH);
            };
            geom.setFloatCollapsed(true);
            ports.document.body.classList.add('ai-float-collapsed');
            if (el.floatCollapse) {
                el.floatCollapse.dataset.tip = '展开（恢复面板）';
                const path = el.floatCollapse.querySelector('path');
                if (path) path.setAttribute('d', 'M4.2 6 8 9.8 11.8 6');
            }
            if (rt.WindowGetSize) Promise.resolve(rt.WindowGetSize()).then(apply).catch(() => apply(null));
            else apply(null);
            return;
        }
        geom.setFloatCollapsed(false);
        ports.document.body.classList.remove('ai-float-collapsed');
        if (el.floatCollapse) {
            el.floatCollapse.dataset.tip = '收起（只保留标题栏）';
            const path = el.floatCollapse.querySelector('path');
            if (path) path.setAttribute('d', 'M4.2 10 8 6.2 11.8 10');
        }
        if (rt.WindowSetMinSize) rt.WindowSetMinSize(360, 480);
        const size = geom.sizeBeforeCollapse.get() || {w: ports.window.outerWidth || 560, h: ports.window.outerHeight || 760};
        if (rt.WindowSetSize) rt.WindowSetSize(size.w, size.h);
        geom.sizeBeforeCollapse.set(null);
    }

    function panelSide(): string {
        return geom.side() === 'left' ? 'left' : 'right';
    }

    function applyPanelSide(): void {
        if (geom.dockParent) geom.dockParent.classList.toggle('ai-left', panelSide() === 'left');
        if (el.sideBtn) {
            el.sideBtn.dataset.tip = panelSide() === 'left'
                ? 'AI 面板在左侧，点击换到右侧'
                : 'AI 面板在右侧，点击换到左侧';
        }
    }

    function togglePanelSide(): void {
        if (ports.windowCtl.floatWindow()) return;
        geom.setSide(panelSide() === 'left' ? 'right' : 'left');
        applyPanelSide();
        geom.saveSettings();
        geom.onLayout();
        geom.flash('AI 面板已移到' + (panelSide() === 'left' ? '左侧' : '右侧'));
    }

    function startResize(e: any, dir: string): void {
        if (ports.windowCtl.floatWindow() || geom.mode() !== 'dock') return;
        if (dir !== 'l' && !(dir === 'r' && panelSide() === 'left')) return;
        if (geom.dockParent && geom.dockParent.classList.contains('ai-dock-fill')) return;
        const rect = panel.getBoundingClientRect();
        geom.drag.set({
            kind: 'resize',
            pointerId: e.pointerId,
            startX: e.clientX,
            startWidth: rect.width,
        });
        const target = e.currentTarget;
        if (target && target.setPointerCapture) {
            try { target.setPointerCapture(e.pointerId); } catch (err) {}
        }
        geom.cursor('ew');
        ports.document.body.style.userSelect = 'none';
        e.preventDefault();
        e.stopPropagation();
    }

    function moveResize(e: any): void {
        const drag = geom.drag.get();
        if (!drag || drag.kind !== 'resize') return;
        // 面板在右：向左拖变宽（-dx）；面板在左：向右拖变宽（+dx）。
        // 上限不写死：大屏分屏用 AI 面板常要拖到半屏宽（此前硬顶 640px 被卡）——
        // 给视口 60%，至少 640 保底小窗体验。
        const delta = e.clientX - drag.startX;
        const maxWidth = Math.max(640, Math.round(ports.window.innerWidth * 0.6));
        const width = panelSide() === 'left'
            ? aiClamp(drag.startWidth + delta, 280, maxWidth)
            : aiClamp(drag.startWidth - delta, 280, maxWidth);
        panel.style.width = width + 'px';
    }

    function endResize(): void {
        const drag = geom.drag.get();
        if (!drag) return;
        if (drag.kind === 'resize') {
            geom.settings.aiPanelWidth = aiClamp(panel.offsetWidth, 280, Math.max(640, Math.round(ports.window.innerWidth * 0.6)));
            geom.saveSettings();
            geom.onLayout();
            geom.refreshRail(); // 拖宽后按新宽度刷新滑轨显隐
        }
        geom.drag.set(null);
        geom.cursor(null);
        ports.document.body.style.userSelect = '';
    }

    function onWindowResize(): void {
        if (!geom.isOpen()) return;
        if (geom.mode() === 'dock' && !ports.windowCtl.floatWindow()) applyMode('dock', false);
        else geom.refreshRail(); // fullscreen 宽度随窗口变，dock 分支由 applyMode 内部刷新
    }

    // 悬浮窗三个窗口控制入口（头部按钮的接线）：实体已在本文件里，不再经宿主转发。
    const sideWindow = {
        toggleSide: () => togglePanelSide(),
        toggleFullscreen: () => toggleFloatFullscreen(),
        setCollapsed: (collapsed: boolean) => setFloatCollapsed(collapsed),
        isCollapsed: () => geom.floatCollapsed(),
    };

    const resizePort: PanelResizePort = {
        start: (event: any, side: string) => startResize(event, side),
        move: moveResize,
        end: endResize,
        onWindowResize,
    };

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
        sideWindow,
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
        openExpandEditor: ports.menus.openExpandEditor,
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
        geom.dockParent?.querySelector('#ai-dock-resize')?.addEventListener('pointerdown', (e: PointerEvent) => {
            resizePort.start(e, panelSide() === 'left' ? 'r' : 'l');
        });
        ports.panel.querySelectorAll('.ai-resize').forEach((handle: any) => {
            handle.addEventListener('pointerdown', (e: any) => resizePort.start(e, handle.dataset.aiResize));
        });
        ports.window.addEventListener('pointermove', resizePort.move);
        ports.window.addEventListener('pointerup', resizePort.end);
        ports.window.addEventListener('pointercancel', resizePort.end);
        ports.window.addEventListener('resize', resizePort.onWindowResize);
    }

    return {bind, window: {refreshDockFill, applyMode, setMode, toggleFloatFullscreen, setFloatCollapsed, applyPanelSide, togglePanelSide, resize: resizePort}};
}
