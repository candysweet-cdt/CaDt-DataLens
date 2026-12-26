// shell/app-pages-host.ts：应用页面（APP_PAGES）的宿主侧装配。
//
// 从 main.js 搬出（P2）。这里管三件事：
//   1. perWorkspace 页面的**工厂**（补丁库 / 认知索引）——每个标签页一个独立实例
//   2. 侧栏「应用页面」面板的渲染与开关
//   3. 条件可见页的「开着才刷新」判定
//
// 为什么工厂而不是实例（改之前先读）：
//   这两个页面模块内部有一批模块级状态（els / allPatches / patchFilter / mountedRoot）。
//   共用一个实例的话，第二个标签 mount 会把第一个的 els 覆盖掉——两个标签互相踩，
//   A 标签显示 B 的仓库内容。所以每个标签 mount 时新建一个实例。
//
// cognitionPageInstances 这个 WeakMap 跟着搬：它是「按标签页逐份刷新」的索引，
// 状态与使用它的人待在一起（键是 root 元素，标签关掉自然回收）。

export type AppPagesHostDeps = {
    /** 侧栏导航面板实例（app-pages/app-pages-nav.ts）。 */
    /** 侧栏导航面板实例（延迟取：它在组合根里本模块之后才创建）。 */
    nav: () => {render: () => void};
    /** 打开中的文档（找 appPage 标签）。 */
    getDocs: () => any[];
    elSidebar: () => HTMLElement | null;
    toggleSidebarView: (view: string) => void;
    /** 工作区根（perWorkspace 页绑定的根优先，缺省回落当前根）。 */
    currentRoot: () => string;
    /** 后端绑定面惰性取：组合根传的是 getter；当值透传会让页面的能力检测恒假（认知索引显示「当前版本不支持」）。 */
    backend: () => any;
    settings: () => any;
    flash: (message: string, isError?: boolean) => void;
    openConfirmDialog: (...args: any[]) => void;
    openPath: (path: string) => void;
    openSettingsAtRow: (pane: string, row: HTMLElement | null) => void;
    /** 工厂：补丁库页面（settings/settings-pane-patches.ts）。 */
    createPatchesPane: (deps: any) => any;
    /** 工厂：认知索引页面（ai/settings/ai-cognition-page.ts）。 */
    createCognitionPage: (deps: any) => any;
    /** 外部工具页（应用页面标签，DOM 停靠在 #extcap-park）。 */
    externalToolsPane: () => any;
};

export function createAppPagesHost(deps: AppPagesHostDeps) {
    // 已挂载的认知索引实例（root 元素 → 实例）：refreshCognitionPageIfVisible 要按标签逐个刷。
    const cognitionPageInstances = new WeakMap<object, any>();

    // 补丁库（应用页面，perWorkspace）：最近补丁列表 + 删除（Go 侧 PatchDelete 负责回收文件与摘索引）。
    function makePatchesPane(workspaceRoot: string) {
        return deps.createPatchesPane({
            get backend() { return deps.backend(); },
            get flash() { return deps.flash; },
            get openConfirmDialog() { return deps.openConfirmDialog; },
            // 绑定的根优先：该标签页看哪个仓库由它决定，不随「当前根」漂移
            get root() { return String(workspaceRoot || '') || deps.currentRoot() || ''; },
            // 点补丁行「打开视图」：.patch 文件走 openPath 会由 patch-view 接管（含预检/应用/撤销）
            get openPatchFile() { return (path: string) => deps.openPath(path); },
        });
    }

    // 应用页面「认知索引」：.cadt/cognition/ 卷的只读浏览（APP_PAGES 里条件可见 + perWorkspace 页，
    // visibleWhen=aiCognition）。和补丁库同理——工厂而不是实例。
    // 「去设置开启」定位到 AI 页的开关行。
    function makeCognitionPage(workspaceRoot: string) {
        return deps.createCognitionPage({
            get settings() { return deps.settings(); },
            get backend() { return deps.backend(); },
            get flash() { return deps.flash; },
            // 绑定的根优先：该标签页看哪个仓库由它决定
            get getWorkspace() { return () => String(workspaceRoot || '') || deps.currentRoot() || ''; },
            get openCognitionSettings() {
                return () => deps.openSettingsAtRow('context', document.getElementById('ai-opt-cognition'));
            },
        });
    }

    // 认知索引页挂载时登记实例（供逐份刷新）
    function registerCognitionInstance(root: any, inst: any) {
        if (!root || typeof root !== 'object') return () => false;
        cognitionPageInstances.set(root, inst);
        return () => cognitionPageInstances.get(root) === inst && cognitionPageInstances.delete(root);
    }

    function renderAppPagesNav() {
        deps.nav().render();
    }

    function toggleAppPagesPanel() {
        deps.toggleSidebarView('app-pages');
    }

    function refreshExternalToolsPaneIfVisible() {
        // 外部工具已是应用页面标签页：标签开着才刷新（关着时 DOM 在停靠区，不重绘）
        const doc = deps.getDocs().find((d: any) => d.appPage === 'external-tools');
        if (doc && doc.appPageRoot && doc.appPageRoot.isConnected) {
            const pane = deps.externalToolsPane();
            if (pane && pane.renderExternalToolsPane) pane.renderExternalToolsPane();
        }
    }

    function refreshAppPagesNavIfVisible() {
        const sidebar = deps.elSidebar();
        if (sidebar && sidebar.dataset.sidebarView === 'app-pages') renderAppPagesNav();
    }

    // 认知索引页刷新：多工作区下同一个页面可能开着好几份（各绑一个仓库），要逐份刷。
    // 以前是 `docs.find(...)` 只找第一个 + 调模块单例的 refresh()——开两份时第二份永远不刷。
    function refreshCognitionPageIfVisible() {
        for (const doc of deps.getDocs()) {
            if (!doc || doc.appPage !== 'cognition') continue;
            if (!doc.appPageRoot || !doc.appPageRoot.isConnected) continue;
            const inst = cognitionPageInstances.get(doc.appPageRoot);
            if (inst && typeof inst.refresh === 'function') {
                try { inst.refresh(); } catch (e) { /* 单份刷新失败不影响其它标签 */ }
            }
        }
    }

    return {
        makeCognitionPage,
        makePatchesPane,
        refreshAppPagesNavIfVisible,
        refreshCognitionPageIfVisible,
        refreshExternalToolsPaneIfVisible,
        registerCognitionInstance,
        renderAppPagesNav,
        toggleAppPagesPanel,
    };
}

// 将跨域的页面实现装到本窗口；目录、标题和可见性只由 core/app-pages.ts 定义。
// bridge 管理标签页生命周期，并在关闭时调用这里交还的卸载器。
type Mount = (root: HTMLElement, workspace: string) => (() => void) | void;
type Dock = {mount: (root: HTMLElement) => ReturnType<Mount> | null};
type AppPagePorts = {
    activity: Dock;
    usageStats: Dock;
    externalTools: Dock;
    ensureAiPanel: () => {
        bridgeMountSchedules(root: HTMLElement): ReturnType<Mount>;
        bridgeMountAgents(root: HTMLElement): ReturnType<Mount>;
        bridgeMountToolDiagnostics(root: HTMLElement): ReturnType<Mount>;
    } | null;
    mountBoard: Mount;
    mountPlugins: (root: HTMLElement) => ReturnType<Mount>;
    plugins: Record<string, (root: HTMLElement, workspace?: string) => unknown>;
    devtools: Record<string, Mount>;
};

export function createAppPageMounters(appPagesHost: ReturnType<typeof createAppPagesHost>, ports: AppPagePorts): Record<string, Mount> {
    const plugins: Record<string, Mount> = {};
    for (const [id, mount] of Object.entries(ports.plugins)) {
        plugins[id] = (root, ws) => {
            const off = mount(root, ws);
            return typeof off === 'function' ? () => off() : undefined;
        };
    }
    return {
        ...plugins,
        'usage-stats': (root) => ports.usageStats.mount(root) ?? undefined,
        'orchestration': ports.mountBoard,
        'patches': (root, ws) => appPagesHost.makePatchesPane(ws).mount(root, ws),
        'activity': (root) => ports.activity.mount(root) ?? undefined,
        // 首次进入可能早于面板打开。ensure 只在点击时工作，与窗口的惰性入口共享同一面板。
        'schedules': (root) => ports.ensureAiPanel()?.bridgeMountSchedules(root),
        'agents': (root) => ports.ensureAiPanel()?.bridgeMountAgents(root),
        'external-tools': (root) => ports.externalTools.mount(root) ?? undefined,
        'tool-diagnostics': (root) => ports.ensureAiPanel()?.bridgeMountToolDiagnostics(root),
        'plugins': (root) => ports.mountPlugins(root),
        'cognition': (root, ws) => {
            const inst = appPagesHost.makeCognitionPage(ws);
            const unmount = inst.mount(root, ws);
            const forget = appPagesHost.registerCognitionInstance(root, inst);
            return () => {
                if (forget() && typeof unmount === 'function') unmount();
            };
        },
        ...ports.devtools,
    };
}
