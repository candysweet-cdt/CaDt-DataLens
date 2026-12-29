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
import {decideSqueeze, normalizeFloatMode, SQUEEZE_MIN_WIDTH} from '../panel/pure-misc.ts';
import {aiClamp} from '../core/ai-constants.ts';

/** 消息区绑定（滚动跟随 / 手势 / 长高补底都在模块里，这里只给能力）。 */
export type PanelTranscriptPort = {
    handleMessageClick: (e: any, sessionOverride?: any) => void;
    openTargets?: (...args: any[]) => void;
    showAIMessageContextMenu: (...args: any[]) => void;
    scrollToBottom: (...args: any[]) => void;
    updateScrollButton: (...args: any[]) => void;
    loadEarlierMessages: (newer?: boolean) => void;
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
 * 编辑区收起 / 展开的跨域能力（squeeze 收起编辑区那一侧要落 manual 记账）。
 *
 * tier 分层：editor 域是 tier 2、ai 域是 tier 3，ai 不能反向 import editor-collapse，
 * 所以只声明能力形状，真身由组合根（main.ts 的 editorCollapse）经 ai-panel-deps 注入。
 */
export type PanelEditorCollapsePort = {
    collapse: (next: boolean) => void;
    isCollapsed: () => boolean;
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
    /** 用户从终端胶囊点开网页后，让出被当前面板遮住的编辑区。 */
    revealBrowserFromHud: <T>(doc: T) => T;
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
        | 'desktopEntry' | 'togglePlanMode' | 'showModelPicker' | 'showSessionListMenu'
        | 'startCompact' | 'dismissCtxBanner' | 'archiveSession'> & {showGitMenu: () => void; openExpandEditor?: () => void};
    /** 额度 / 统计 / 上下文 / 变更弹层。 */
    popovers: Pick<AIPanelPopoverBindingsDeps, 'quota' | 'statsPop' | 'ctxPop' | 'changesPop'>;
    sessionModelRef: (session: any) => any;
    transcript: PanelTranscriptPort;
    /** 可编辑元素的右键菜单（撤销/重做/剪贴…）。 */
    showAIEditMenu: (event: any, target: any) => void;
    /** 编辑区收起/展开（squeeze 收起编辑区记 manual；tier 分层由组合根注入）。 */
    editorCollapse: PanelEditorCollapsePort;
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
        // 「有活动文档」看 hasActiveDoc（含工作侧聊等被 activeFile 投影排除的虚拟标签），
        // 只看 activeFile 会把「编辑区正显示着侧聊标签页」误判成无文件 → 隐藏编辑区。
        const fill = geom.mode() === 'dock' && geom.isOpen() && !ctx.activeFile && !ctx.hasActiveDoc;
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

    // 只用于用户显式点「查看」，不影响 AI 在后台开页，也不修改面板模式偏好。
    function revealBrowserFromHud<T>(doc: T): T {
        if (!doc || ports.windowCtl.floatWindow()) return doc;
        if (ports.editorCollapse.isCollapsed()) ports.editorCollapse.collapse(false);
        if (geom.mode() === 'fullscreen' && geom.isOpen()) geom.openPanel(false);
        return doc;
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

    // ---------- 停靠分栏连续挤压收起（方案 docs/finished-plans/ai-panel-squeeze-collapse.md） ----------
    // 稳定态永远是 [280, 60% 视口]；挤压段只存在于手势进行中：宽度压过 280 时面板挂
    // .ai-squeezing 把内容锁宽 280 裁剪（容器变窄、内容不重排 → min-width 防变形的语义不变），
    // 松手时按滞回判定落账：越过收起点就收起该侧，没越过就回弹到稳定区间。
    // 收起的落账一律走既有路径（面板关闭 / setEditorCollapsed manual），不另造状态。

    /** 分割线手柄的兜底宽度（--sp-2，取不到实测值时用）。 */
    const SQUEEZE_HANDLE_FALLBACK = 8;

    function softMaxWidth(): number {
        return Math.max(640, Math.round(ports.window.innerWidth * 0.6));
    }

    /** 停靠容器实测宽度（#top-row：面板 + 手柄 + 编辑区），编辑区剩余宽由它反推。 */
    function dockContainerWidth(): number {
        const box = geom.dockParent;
        return Math.max(SQUEEZE_MIN_WIDTH, Math.round((box && box.clientWidth) || ports.window.innerWidth));
    }

    /** 面板收起（停靠 + 本窗口非浮窗）→ 手柄保留为可拖回/点击展开的竖条。 */
    function syncRail(): void {
        const box = geom.dockParent;
        if (!box) return;
        const collapsed = geom.mode() === 'dock' && !ports.windowCtl.floatWindow() && panel.classList.contains('hidden');
        box.classList.toggle('ai-squeeze-rail', collapsed);
    }

    /** 编辑区当前实测宽度（扣掉面板外边距 / 手柄占位，比容器宽反推准）。
     *  editorEl 在 startResize 时缓存进 drag（不在每次 move 里 querySelector）；
     *  display:none 会量出 0——那不是「编辑区被挤没了」而是「编辑区不可见」，必须走反推兜底
     *  （反推值 > 收起阈值 → 不会误判成该收编辑区）。 */
    function editorPaneWidth(width: number, drag: any): number {
        const editorEl = drag.editorEl;
        if (editorEl && editorEl.getBoundingClientRect) {
            const measured = Math.round(editorEl.getBoundingClientRect().width);
            if (measured > 0) return measured;
        }
        return Math.max(0, drag.containerWidth - width - drag.handleWidth);
    }

    /** 恢复收起的该侧：AI 侧按最小宽度展开，编辑区侧按记忆宽度展开。 */
    function restoreCollapsedSide(kind: string): void {
        if (kind === 'ai') {
            geom.openPanel(true);
            if (geom.dockParent) geom.dockParent.classList.remove('ai-squeeze-rail');
            panel.style.width = SQUEEZE_MIN_WIDTH + 'px';
        } else {
            ports.editorCollapse.collapse(false);
            const restore = aiClamp(Number(geom.settings.aiPanelWidth) || SQUEEZE_MIN_WIDTH, SQUEEZE_MIN_WIDTH, softMaxWidth());
            panel.style.width = restore + 'px';
        }
        geom.onLayout();
        geom.refreshRail();
        // 恢复后按新宽度重排底部浮层（回到底部按钮居中跟随 composer）
        geom.positionOverlays();
    }

    function startResize(e: any, dir: string): void {
        if (ports.windowCtl.floatWindow() || geom.mode() !== 'dock') return;
        if (dir !== 'l' && !(dir === 'r' && panelSide() === 'left')) return;
        if (geom.dockParent && geom.dockParent.classList.contains('ai-dock-fill')) return;
        // 收起态的竖条：按下时**只做「预开」**——面板以 0 宽、锁宽裁剪的状态挂好（视觉上看不见，
        // 但 open 那串同步重活已经做完），拖动时只更新宽度，不会在第一次 move 才卡一下。
        // 真正展开仍是：① 未位移松手 = 点击 → 展开到最小 / 记忆宽度；② 朝展开侧拖 → 跟手长出来。
        const restore = !geom.isOpen() ? 'ai' : (ports.editorCollapse.isCollapsed() ? 'editor' : '');
        let prestored = false;
        const rect = panel.getBoundingClientRect();
        let startWidth = restore ? 0 : rect.width;
        const wsCtx = geom.workspaceContext() || {};
        if (restore === 'ai' && (wsCtx.activeFile || wsCtx.hasActiveDoc)) {
            // 无打开文件时展开会进 ai-dock-fill（占满、无分栏），不预开，留给松手点击
            geom.openPanel(true);
            panel.classList.add('ai-squeezing');
            panel.style.width = '0px';
            prestored = true;
        } else if (restore === 'editor') {
            // 编辑区预开：容器先回来、面板暂占满（编辑区 0 宽），拖动时按指针把面板压窄
            ports.editorCollapse.collapse(false);
            const memory = aiClamp(Number(geom.settings.aiPanelWidth) || SQUEEZE_MIN_WIDTH, SQUEEZE_MIN_WIDTH, softMaxWidth());
            const maxWidth = Math.max(memory, dockContainerWidth() - Math.max(1, Math.round((e.currentTarget && e.currentTarget.offsetWidth) || SQUEEZE_HANDLE_FALLBACK)) - 24);
            panel.style.width = maxWidth + 'px';
            startWidth = maxWidth;
            prestored = true;
        }
        if (prestored) geom.onLayout();
        const target = e.currentTarget;
        geom.drag.set({
            kind: 'resize',
            pointerId: e.pointerId,
            startX: e.clientX,
            // 收起态的宽度没有意义（0 或占满），恢复时再按实测重设基准
            startWidth,
            // 挤压段需要：容器宽反推编辑区剩余宽、手柄宽让出竖条位置、编辑区元素实测缓存
            containerWidth: dockContainerWidth(),
            handleWidth: Math.max(1, Math.round((target && target.offsetWidth) || SQUEEZE_HANDLE_FALLBACK)),
            editorEl: geom.dockParent ? geom.dockParent.querySelector('#main-pane') : null,
            // 本手势内已进入的收起候选（'' / 'ai' / 'editor'），滞回判定要接着上一次的值
            squeeze: '',
            collapse: false,
            restore,
            prestored,
            // 编辑区渐进展开的记忆宽度上限（面板宽度不低于它 = 编辑区不超过记忆大小）
            editorFloor: restore === 'editor'
                ? aiClamp(Number(geom.settings.aiPanelWidth) || SQUEEZE_MIN_WIDTH, SQUEEZE_MIN_WIDTH, softMaxWidth())
                : 0,
            moved: false,
        });
        if (target && target.setPointerCapture) {
            try { target.setPointerCapture(e.pointerId); } catch (err) {}
        }
        geom.cursor('ew');
        ports.document.body.style.userSelect = 'none';
        e.preventDefault();
        e.stopPropagation();
    }

    /** 手势首段：收起态等方向越过阈值再提交；提交后走常规 resize（重活已在按下时做完）。 */
    function beginRestoredGesture(e: any, drag: any): boolean {
        if (!drag.restore) return true;
        const delta = e.clientX - drag.startX;
        if (Math.abs(delta) < 1) return false; // 只是抖动
        if (drag.restore === 'ai') {
            // 展开 AI = 面板变宽：面板在左向右拖、在右向左拖
            const widening = panelSide() === 'left' ? delta > 0 : delta < 0;
            if (!widening) {
                drag.moved = true; // 推反方向算「拖过」，松手不按点击展开
                return false;
            }
            if (!drag.prestored) {
                // 无打开文件（未预开）：展开会变占满态，拖拽语义不存在
                drag.moved = true;
                return false;
            }
            if (geom.dockParent) geom.dockParent.classList.remove('ai-squeeze-rail');
            drag.restore = '';
            drag.moved = true;
            return true;
        }
        // 展开编辑区 = 面板变窄：面板在右向右拖、在左向左拖（与 AI 侧正好相反）
        const editorWidening = panelSide() === 'left' ? delta < 0 : delta > 0;
        if (!editorWidening) {
            drag.moved = true; // 同上：推反方向也算拖过，松手不按点击展开
            return false;
        }
        drag.restore = '';
        drag.moved = true;
        return true;
    }

    function moveResize(e: any): void {
        const drag = geom.drag.get();
        if (!drag || drag.kind !== 'resize') return;
        if (!beginRestoredGesture(e, drag)) return;
        // 恢复后可能落进 ai-dock-fill（面板关闭 + 无打开文件：openPanel 会把面板重新占满）：
        // 占满态没有分栏，内联宽度会被 width:auto !important 压掉——不再跟手。
        if (drag.moved && geom.dockParent && geom.dockParent.classList.contains('ai-dock-fill')) return;
        // 面板在右：向左拖变宽（-dx）；面板在左：向右拖变宽（+dx）。
        // 手势内分段放宽：AI 侧可压到 0，编辑区侧可长到容器满宽（留出竖条宽）；
        // 稳定区间的上下限由 endResize 回弹落账，这里只管跟手。
        const delta = e.clientX - drag.startX;
        const raw = panelSide() === 'left' ? drag.startWidth + delta : drag.startWidth - delta;
        // 上限 = 容器宽 − 手柄占位 − 面板左右外边距（约 16px），再留一点余量防止顶出容器；
        // 编辑区被挤到 0 之前就会命中收起阈值，这个上限只是兜底。
        const hardMax = Math.max(SQUEEZE_MIN_WIDTH, drag.containerWidth - drag.handleWidth - 24);
        let width = Math.max(0, Math.min(raw, hardMax));
        // 编辑区恢复段：面板宽度不低于记忆宽度（编辑区不超过记忆大小），到点即解锁、继续常规调宽
        if (drag.editorFloor) {
            if (width <= drag.editorFloor) {
                width = drag.editorFloor;
                drag.editorFloor = 0;
            }
        }
        // 一帧内挂上锁宽类：错过这帧，容器查询会在 100~200px 区间重排数帧（方案 §10 风险 2）
        panel.classList.toggle('ai-squeezing', width < SQUEEZE_MIN_WIDTH);
        panel.style.width = width + 'px';
        const editorWidth = editorPaneWidth(width, drag);
        // 编辑区侧同样「容器变窄、内容锁宽裁剪」：内容不跟着重排（否则窄到几十像素时
        // Markdown 会逐字换行、表格塌成一条），由 #main-pane 的 overflow:clip 裁掉露出部分。
        if (drag.editorEl) drag.editorEl.classList.toggle('ai-editor-squeezing', editorWidth > 0 && editorWidth < SQUEEZE_MIN_WIDTH);
        const decision = decideSqueeze({active: drag.squeeze, width, editorWidth});
        drag.squeeze = decision.active;
        drag.collapse = decision.collapse;
        // 位移超过 2px 才算「真的拖了」：竖条点击（无位移）在 endResize 里据此跳过落账
        if (Math.abs(delta) > 2) drag.moved = true;
        // 跟手刷新底部浮层（回到底部按钮按 composer 中心定位）：只改宽度时按钮会留在
        // 拖动开始前的中心，松手后偏在一边。positionOverlays 对近 0 宽量测有守卫，
        // 挤压段量到的脏几何不会写死（见 ai-scroll-layout）。
        geom.positionOverlays();
    }

    function endResize(e?: any): void {
        const drag = geom.drag.get();
        if (!drag) return;
        if (drag.kind === 'resize') {
            panel.classList.remove('ai-squeezing');
            if (drag.editorEl) drag.editorEl.classList.remove('ai-editor-squeezing');
            // pointercancel（系统抢走指针 / 触控被打断）：一律走回弹，不落账收起
            const cancelled = !!(e && e.type === 'pointercancel');
            // 收起态手势：没提交展开就说明是「点击」或「推反了」。
            // 预开过的直接给宽度（重活已在按下时做完，这里零延迟）；
            // 未预开的（无打开文件的 AI 侧）走统一恢复路径。
            if (drag.restore) {
                if (!cancelled && !drag.moved) {
                    if (drag.prestored) {
                        panel.style.width = (drag.restore === 'ai' ? SQUEEZE_MIN_WIDTH : (drag.editorFloor || SQUEEZE_MIN_WIDTH)) + 'px';
                        geom.onLayout();
                        geom.refreshRail();
                    } else if (drag.restore === 'ai' && !geom.isOpen()) {
                        restoreCollapsedSide('ai');
                    } else if (drag.restore === 'editor' && ports.editorCollapse.isCollapsed()) {
                        restoreCollapsedSide('editor');
                    }
                } else if (drag.prestored) {
                    // 预开过但没真正展开（推反方向 / 取消）：退回原收起态，不留 0 宽面板
                    panel.style.width = '';
                    if (drag.restore === 'ai') {
                        if (geom.dockParent) geom.dockParent.classList.add('ai-squeeze-rail');
                        ports.windowCtl.open(false);
                    } else {
                        ports.editorCollapse.collapse(true);
                    }
                    geom.onLayout();
                    geom.refreshRail();
                }
            } else if (!cancelled && drag.collapse && drag.squeeze === 'ai') {
                // 挤压收起 AI 面板：走既有关闭路径。面板一关，editor-collapse 的 observer 会把
                // 正收着的编辑区还原（「总有一块可见」的既有兜底，不绕过）。
                // aiPanelWidth 保持原值不动：按钮重开回旧宽度，竖条拖回从最小宽度起。
                panel.style.width = '';
                if (geom.dockParent) geom.dockParent.classList.add('ai-squeeze-rail');
                ports.windowCtl.open(false);
                geom.onLayout();
                geom.refreshRail();
            } else if (!cancelled && drag.collapse && drag.squeeze === 'editor') {
                // 挤压收起编辑区：必须记 manual（回合结束的自动还原只认 auto，不会把用户收的顶开）
                panel.style.width = '';
                ports.editorCollapse.collapse(true);
                geom.onLayout();
            } else {
                // 没越过收起点：回弹到稳定区间并落账（挤压段不留任何残留）
                const width = aiClamp(panel.offsetWidth, SQUEEZE_MIN_WIDTH, softMaxWidth());
                // 防御：面板不可见时 offsetWidth 为 0，不能把 0 / 极端值写进宽度偏好
                if (width > 0) {
                    panel.style.width = width + 'px';
                    geom.settings.aiPanelWidth = width;
                    geom.saveSettings();
                }
                geom.onLayout();
                geom.refreshRail(); // 拖宽后按新宽度刷新滑轨显隐
            }
        }
        // 收尾按落账后的最终宽度重排底部浮层：各分支的 onLayout 只刷编辑器/终端，
        // 不刷浮层——回到底部按钮的 left 还停在拖动前/挤压段量到的中心（展开后不在中间）。
        // 面板收起分支里它量到 0 高会直接返回，不写脏值；下次展开时 open() 会再排一次。
        geom.positionOverlays();
        geom.drag.set(null);
        geom.cursor(null);
        ports.document.body.style.userSelect = '';
    }

    function onWindowResize(): void {
        // 拖拽手势进行中不重排：applyMode 会重置面板宽度，而 drag.collapse / squeeze 还是
        // 上一帧的陈值——按陈值松手会误收。手势优先，窗口 resize 等松手后再由下一次触发消化。
        const activeDrag = geom.drag.get();
        if (activeDrag && activeDrag.kind === 'resize') {
            geom.refreshRail();
            return;
        }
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
        showMoreMenu: ports.menus.showMoreMenu,
        showAttachMenu: ports.menus.showAttachMenu,
        openExpandEditor: ports.menus.openExpandEditor,
        showPermissionMenu: ports.menus.showPermissionMenu,
        desktopEntry: {
            toggle: ports.menus.desktopEntry.toggle,
            openTab: ports.menus.desktopEntry.openTab,
        },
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
        startCompact: ports.menus.startCompact,
    });

    function bind(): void {
        chrome.bind();
        chip.bind();
        popover.bind();
        syncRail();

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
        // 竖条标记（ai-squeeze-rail）：停靠分屏里面板一收起（挤压收起 / 按钮收起 / 命令收起）
        // 就把手柄保留为边缘竖条；面板打开、切全屏、开浮窗（本窗口面板隐藏但那里才是 AI）
        // 都要摘掉。观察器一次兜住所有开关路径——不靠各调用点各记一次。
        if (typeof MutationObserver !== 'undefined') {
            new MutationObserver(() => syncRail()).observe(panel, {attributes: true, attributeFilter: ['class']});
        }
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

    return {bind, window: {refreshDockFill, revealBrowserFromHud, applyMode, setMode, toggleFloatFullscreen, setFloatCollapsed, applyPanelSide, togglePanelSide, resize: resizePort}};
}
