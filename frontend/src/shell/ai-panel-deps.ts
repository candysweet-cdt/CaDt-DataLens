import {buildWorkspaceProfileMenu} from './workspace/workspace-profile-menu.ts';
import {workspaceQuickGitMainOnlyHint} from './workspace/workspace-profile-view.ts';
import {registerWorkspaceRootsDrop} from './drop/window-drop.ts';
// shell/ai-panel-deps.ts：createAIPanel 的装配参数（宿主能力清单）。
//
// 从 main.js 的 initAIPanel 搬出。这里只是**清单**，没有逻辑：
// 把宿主（DOM / 服务 / UI 基础设施 / 跨域动作）整理成 ai-panel 认识的形状。
//
// 为什么单独成文件：这段对象字面量是 main.js 类型化时最大的单点
// （实测 181 个类型错误集中在它身上）。搬进 .ts 后可以在这里逐个补类型，
// 而不是在一个 5000 行的 .js 里凭行号摸索。
//
// host 用 any：它装的是 main.js 的顶层状态与函数，那些本身还没有类型。
// 收紧顺序是先给 host 定义接口，再逐个消 any——但那要在所有域边界清晰之后。
import type {SessionBrowserController} from './sessions/session-browser-controller.ts';
import type {AIUserQuestionsService} from '../state/ai-user-questions-service.ts';

/**
 * buildAIPanelDeps 实际读取的宿主能力清单。
 *
 * 类型暂为 any：这些值本身是组合根的顶层状态 / 函数，逐个收窄要在各域边界
 * 清晰之后做。本接口当下解决两件事——「漏传/拼错的属性在编译期报错」和
 * 「拆 initAIPanel 时能一眼看到依赖面」。新增读取 host.xxx 时必须在这里登记。
 */
export interface AIPanelHost {
    APP_ACTIONS: any;
    activityLog: any;
    aiGroupRuntime: any;
    aiGroupSidebar: any;
    aiGroupView: any;
    aiPromptCacheService: any;
    appActionDocCaret: any;
    appTabViewOf: any;
    applyAutoCollapse: any;
    applySessionBadge: any;
    applySettings: any;
    applyViewRoot: any;
    backend: any;
    baseNameOf: any;
    browserViewportLabel: any;
    /** composer 历史召回让路探针：是否有其他已打开弹层占用方向键（排除 bar 查找条）。 */
    hasBlockingOverlay?: () => boolean;
    cjkFonts: any;
    closeDocNow: any;
    closeFolder: any;
    cmdExitHandlers: any;
    cmdOutHandlers: any;
    copyText: any;
    ctxMenu: any;
    currentRoot: any;
    currentSessionScopeRoot: any;
    decideSessionOpen: any;
    docSvc: any;
    editorFonts: any;
    els: {aiPanel?: HTMLElement | null; abAi?: HTMLElement | null; tbAi?: HTMLElement | null};
    failureNotifier: any;
    findDocByPath: any;
    fitActiveTerm: any;
    flash: any;
    getPanel: () => {
        bridgeShowGroupView?: (group: {groupId: string; title: string}) => void;
        bridgeSwitchToWorkspaceSession?: (path: string) => boolean;
        bridgeAdoptEmptySessionToRoot?: (path: string) => boolean;
    } | null | undefined;
    isEditorCollapsed: any;
    /** 编辑区收起/展开（main.ts 的 editorCollapse.setEditorCollapsed：挤压收起该侧时记 manual）。 */
    setEditorCollapsed: any;
    /** AI 浏览器首次创建是否切前台（main.ts 的 browserShouldAutoShow：内容区空 + 面板在本会话）。 */
    browserShouldAutoShow: SessionBrowserController['browserShouldAutoShow'];
    ownsBackgroundBrowser: SessionBrowserController['ownsBackgroundBrowser'];
    /** 终端胶囊点击浏览器行：有 doc 切过去 / 无 doc 的后台实例挂成可见标签页。 */
    showBrowserTab: SessionBrowserController['showBrowserTab'];
    /** 终端胶囊关闭浏览器行：有 doc 走统一关闭 / 无 doc 直接关 Go 实例。 */
    closeBrowserTab: SessionBrowserController['closeBrowserTabById'];
    getPluginCommandClassifiers: any;
    getSemanticReadiness?: () => {pending?: boolean; expectedIds?: readonly string[]; generation?: number};
    getPluginHookBus: any;
    getPluginLoadErrors: any;
    gitRollbackPaths: any;
    gitStateCache: any;
    handleAIWorkspaceFileChanged: any;
    hasWails: any;
    isMultiWorkspace: any;
    lifecycleHooksCtl: any;
    loadPlugins: any;
    logFrontend: any;
    messageCenter: any;
    mockScenario: any;
    openAgentTab: any;
    openAgentTeamTab: any;
    // 桌面控制标签页（胶囊点击 → 内容区看本次操作流水）
    openDesktopOpsTab: any;
    openModelPreview: any;
    openAppPageTab: any;
    openComposerMemo?: (locator:string)=>unknown;
    openBgTermTab: any;
    openBrowserTab: any;
    openConfirmDialog: any;
    openExternalUrl: any;
    openFolderDialog: any;
    openFolderSmart: any;
    openFolderWorkspace: any;
    openGlobalSearch: any;
    openNameDialog: any;
    openPath: any;
    openSettings: any;
    openSideChatTab: any;
    openComposerExpandTab: any;
    openTargets: any;
    openVirtualDoc: any;
    createScratchFile?: (dir: string, ext: string, options: {content: string}) => Promise<string>;
    switchMode?: (mode: string) => void;
    parentDirOf: any;
    pluginHostWiring: any;
    pluginToolsMod: any;
    readRecentOpen: any;
    rememberRecentOpen: any;
    renderMarkdownHtml: any;
    renderMermaidBlocks: any;
    rt: any;
    runAppAction: any;
    saveSessionNow: any;
    selectedText: any;
    sessionPathKey: any;
    setBrowserViewport: any;
    /** 标题栏分支弹层（shell/titlebar 的 showBranchMenu(anchor, dir)）：AI 空会话作用域行点「分支」用。 */
    showBranchMenu: any;
    setDragCursor: any;
    settings: any;
    /** 独立设置窗入口：AI 面板只启动设置域，不接管工作区配置（绑定仅主窗口可用）。 */
    settingsEntry?: boolean;
    /** 本窗口名（跨窗口事件里标识发出方；mock/无窗口名时为 null）。 */
    windowName?: string | null;
    settingsUI: any;
    switchRootLight: any;
    terminalHostApi: any;
    terminalUI: any;
    uiFonts: any;
    updateAiWidthWidget: any;
    /** 窗口提问服务（state/ai-user-questions-service.ts）：B21 起是在途提问的唯一所有者。 */
    userQuestions: AIUserQuestionsService;
    viewRootMod: any;
    wipeguardCtrl: any;
    workspaceHiddenCtl: any;
    wsSvc: any;
}
// ===== AI 面板 deps 装配（buildAIPanelDeps：组合根把宿主状态组装成 AIPanelDeps） =====
/**
 * 构造 ai-panel 的装配参数。
 * @param host 宿主能力（main.js 顶层状态 / 服务 / UI 动作）
 * @returns 参数对象；面板 DOM 不存在时返回 null（调用方据此跳过初始化）
 */
export function buildAIPanelDeps(host: AIPanelHost) {
    const contextFile=()=>{
        const doc=host.docSvc.file;
        if (!doc?.sideChatMeta?.ownerId) return doc;
        return host.docSvc.docs.find((d:any)=>d.path && d.id===doc.sideChatMeta.fileId);
    };
    const pickFolder = () => {
                if (!host.backend || typeof host.backend.OpenFolderDialog !== 'function') return Promise.resolve('');
                return Promise.resolve(host.backend.OpenFolderDialog(host.currentRoot() || ''))
                    .catch((e: any) => {
                        host.flash('打开文件夹失败：' + ((e && (e.message || e)) || e), true);
                        return '';
                    });
            };
    const workspaceProfileMenu = buildWorkspaceProfileMenu({
        backend: host.backend, pickFolder, open: path => host.openFolderSmart(path),
        currentRoot: () => host.currentRoot(), boundRoot: () => host.isMultiWorkspace() ? null : host.wsSvc.folder,
        flash: host.flash,
        registerDrop: registerWorkspaceRootsDrop,
        // 设置窗（只启动设置域）与 AI 浮窗都不是工作区配置的归属窗口：工作区配置绑定只对
        // 主窗口（含多编辑窗口）开放，非编辑器窗口不订阅、不预取，避免误弹「工作区配置不可用」。
        canManage: () => !host.settingsEntry &&
            !(typeof window !== 'undefined' && (window as any).__aiFloatWindow) &&
            !(typeof document !== 'undefined' && document.body?.classList?.contains('ai-float-window')),
    });
    const panelEl = host.els.aiPanel || document.getElementById('ai-panel');
    if (!panelEl) return null;


    // host 解构开始：以下名字来自宿主（main.js 顶层状态 / 服务 / UI 动作）。
    // 对象字面量因此保持原样，搬家时零语义改动。

    const deps = {
        // 操作留痕：面板侧有几个只读/审批动作需要记一行（AI 读他会话统计 / AI 请求压缩）。
        // getter 惰性取值——host.activityLog 在本文件后面才构造，创建期直接取会是 undefined。
        activityLog: () => host.activityLog,
        // 插件 AI 工具注册表（plugin/plugin-tools.js）：面板内部按三层授权过滤下发，
        // 宿主未注入时面板降级为「无插件工具」，不影响既有能力。
        pluginTools: host.pluginToolsMod,
        pluginSkills: host.pluginHostWiring.pluginSkillsMod,
        // 插件钩子总线（S6 插桩点）：getter 延迟求值——总线在 host.loadPlugins 后才初始化。
        // agent/pre-step / agent/request / agent/request-error 三个 waterfall 点经此接线。
        hookBus: () => host.getPluginHookBus(),
        // 插件注入的 AI 上下文注册表（plugin/plugin-context.js）
        pluginContext: host.pluginHostWiring.pluginContextMod,
        pluginContextProviders: host.pluginHostWiring.pluginContextProviderMod,
        // 桌面授权单飞广播出口（desktop-grant-changed）：面板 grant/revoke 时经这里全窗广播，
        // 各窗口副本收敛（订阅在下方 onApp 区）。浏览器 mock（host.rt 为空）时静默降级为单窗口语义。
        emitAppEvent: (name: any, payload: any) => {
            if (host.rt && typeof host.rt.EventsEmit === 'function') host.rt.EventsEmit(name, payload);
        },
        panel: panelEl,
        windowName: host.windowName || '',
        dockParent: document.getElementById('top-row'),
        overlayParent: document.getElementById('main-pane'),
        // 停靠分栏连续挤压收起：收编辑区那一侧要落 manual 记账（tier 分层：editor 域能力
        // 由组合根注入，ai 域不反向 import editor-collapse）。
        editorCollapse: {
            collapse: (next: any) => {
                if (typeof host.setEditorCollapsed === 'function') host.setEditorCollapsed(!!next, 'manual');
            },
            isCollapsed: () => (typeof host.isEditorCollapsed === 'function' ? !!host.isEditorCollapsed() : false),
        },
        backend: host.backend,
        // 每会话系统提示词缓存（state/ai-prompt-cache-service.ts）：状态有唯一所有者，
        // 面板只调方法。必需项——面板构造时缺它会直接抛错，不退回闭包内自建（两套状态更糟）。
        promptCacheService: host.aiPromptCacheService,
        // 窗口提问服务（state/ai-user-questions-service.ts）：在途提问的唯一所有者。
        // 同样是必需项——面板构造时缺它直接抛错，避免退回「宿主自己再存一张表」。
        userQuestions: host.userQuestions,
        settings: host.settings,
        // 工作区破坏防护（ai-wipeguard.ts）：写路径备份 / run_command 指纹保底 / 熔断判定
        wipeguard: host.wipeguardCtrl,
        // 消息中心投递回调：notify_send 工具与「需要用户处理」的通知都走这里（message-center.js）；
        // 是否真的写进列表由 ai-notify-policy 的 centerRecord 决定（任务完成不写）
        addMessage: (...args: any[]) => host.messageCenter.add(...args),
        // 失败 / 后台事件统一通知（消息中心 + toast + 节流）：A/B 级清单专用，
        // 与 notifyDesktop（AI 任务失败 / 提问 / 审批，带会话可见性策略）平行，互不重复。
        notifyFailure: (...args: any[]) => host.failureNotifier.notifyFailure(...args),
        // 前端诊断日志（调试台 / 运行日志）：面板内「预期内的等待」只留痕不打扰用户，
        // 例如后台通知因目标忙而退回队列。缺了它会退化成 console.debug（面板仍可用）。
        logFrontend: (...args: any[]) => host.logFrontend(...args),
        // 搜索会话入口（会话列表「⋯」→ 搜索会话；原头部放大镜按钮已删）：开全局搜索并只勾选「AI 会话」分类
        onHeadSearch: () => host.openGlobalSearch({aiOnly: true}),
        // 汇总卡「撤销」：回滚本轮编辑的文件到 HEAD（Git checkout / 删除新建文件）。
        // root 是可选的第三参（会话根）：harness 下会话根可能与窗口 Git 根不同，
        // 撤销必须落到会话自己的仓库上，否则会 checkout 错仓库的文件。
        rollbackGitPaths: (paths: any, untracked: any, root: any) => host.gitRollbackPaths(paths, untracked, root),
        // 会话换手引起的根变更（批次 F 的 host.switchRootLight）：只切根 + 轻刷，不跑 lifecycle
        // 钩子、不刷 git / 指纹。ai-panel 侧决定换根时调它（未接线 = 旧行为，换手不切树根）。
        switchRootLight: (dir: any) => host.switchRootLight(dir),
        // AI 工具卡超链接：打开文件并跳到指定行（read_file 卡用）
        openTargets: host.openTargets,
        fonts: {latin: host.uiFonts, cjk: host.cjkFonts, mono: host.editorFonts},
        saveSettings: host.applySettings,
        persistSettingsLight: () => (host.settingsUI?.persistSettingsLight ? host.settingsUI.persistSettingsLight() : host.applySettings()),
        // 活引用：activityLog 在本文件之后才构造，构造期取值会拍成 undefined 快照
        get activity() { return host.activityLog; },
        // 插件注册的命令分类器（plugins.js 域状态，端侧分类器聚合时读取）
        getPluginCommandClassifiers: host.getPluginCommandClassifiers,
        getSemanticReadiness: host.getSemanticReadiness,
        // 行式下拉增强器：设置页弹窗（生图条目编辑器）里的 select 也要同样的浮层
        enhanceSelect: (sel: any) => host.settingsUI.enhanceSelect(sel),
        getPluginLoadErrors: host.getPluginLoadErrors,
        refreshPlugins: () => host.loadPlugins(host.backend),
        openTermTab: (...args: any[]) => host.openBgTermTab(...args),
        // AI 终端桥（terminal 工具）：延迟求值——terminal-ui 工厂在本模块后段创建，
        // 创建期直接引用会 TDZ；getter 在工具调用时才读。注意 host.terminalHostApi 挂在
        // terminalMod 模块返回面（sessMod 转发），不在 host.terminalUI（那只是 dock 状态对象）——
        // 以前调错对象导致 terminal 工具一直报「当前版本不支持」。
        get terminalHost() {
            if (typeof host.terminalHostApi !== 'function') return null;
            try {
                return host.terminalHostApi();
            } catch (e) {
                return null;
            }
        },
        // 「自动化」按钮 → 定时任务应用页面标签页（虚拟标签页改造后不再是设置模态框）
        openAppPageTab: (...args: any[]) => host.openAppPageTab(...args),
        openComposerMemo: host.openComposerMemo,
        // 子代理详情视图：在内容区标签页打开（不遮挡面板；悬浮窗由面板自己退回覆盖层）
        openAgentTab: (...args: any[]) => host.openAgentTab(...args),
        // 智能体团队详情：内容区标签页（主代理 + 子代理树）
        openAgentTeamTab: (...args: any[]) => host.openAgentTeamTab(...args),
        // 桌面控制标签页：胶囊点击后看本会话的操作流水（段列表与复制都在视图里）
        openDesktopOpsTab: (...args: any[]) => host.openDesktopOpsTab(...args),
        // ```model 围栏卡片的「预览」：内容区标签页开只读 3D 视图（可旋转缩放）
        openModelPreview: (...args: any[]) => host.openModelPreview(...args),
        // 支线对话标签页：完整会话渲染在内容区，面板继续显示主对话
        openSideChatTab: (...args: any[]) => host.openSideChatTab(...args),
        // 输入区展开编辑标签页：长文大编辑面，与输入区双向同步
        openComposerExpandTab: (...args: any[]) => host.openComposerExpandTab(...args),
        // G6 面板化：群聊视图挂载与群切换枢纽。host.aiGroupView 在本函数后段才创建，
        // 用惰性闭包取最新值；groupHub 供面板更多菜单与群聊视图切换弹层共用。
        mountGroupChatView: (spec: any, container: HTMLElement) => (host.aiGroupView ? host.aiGroupView.mountPanel(spec, container) : null),
        groupHub: {
            list: () => (host.aiGroupRuntime ? host.aiGroupRuntime.groupList() : []),
            open: (groupId: any, title: any) => {
                host.getPanel()?.bridgeShowGroupView?.({groupId, title});
            },
            create: () => {
                if (host.aiGroupSidebar && host.aiGroupSidebar.openCreateDialog) host.aiGroupSidebar.openCreateDialog();
            },
        },
        // 视图变化 → 侧栏高亮当前打开的群
        onViewChange: (view: any, groupId: any) => {
            if (host.aiGroupSidebar && host.aiGroupSidebar.setActiveGroup) host.aiGroupSidebar.setActiveGroup(view === 'group' ? groupId : '');
        },
        runAppAction: host.runAppAction,
        hostAppActions: () => host.APP_ACTIONS,
        // AI 会话开始预指令（shell/lifecycle-hooks.js）：空会话首轮流起轮前 await 执行
        // session-start 条目；失败不阻塞起轮（ai-panel 侧另有 try/catch 双保险）。
        // onWillRun 由控制器在确有条目要跑时回调，ai-panel 用它闪阻塞期提示
        lifecycleAIStart: (ws: any, onWillRun: any) => host.lifecycleHooksCtl.runForAISessionStart(ws, onWillRun),
        // 10 事件通用钩子（app-start 全局 / 工具级按 matchTools 过滤 / 阻塞型 await）：workspace 由调用方
        // 传会话归属，缺省用当前窗口工作区；main.js 只透传，执行与审批全在控制器
        lifecycleEvent: (event: any, toolName: any, ws: any) => host.lifecycleHooksCtl.runForEvent(
            ws || host.wsSvc.folder || '', event, toolName || ''),
        browserHost: {
            ensureTab: async (id: any, url: any, profileKey: any) => {
                const existed = host.docSvc.docs.find((d: any) => d.id === id);
                if (existed && host.backend.BrowserState) {
                    try {
                        const st = await host.backend.BrowserState(id);
                        if (st) return {id, url: st.url, title: st.title};
                    } catch (e) {}
                }
                const doc = host.openBrowserTab(url || 'about:blank', profileKey || '');
                // 同 open_browser_tab 宿主动作：返回前等 webview 就绪，失败原样抛出
                if (doc && doc.browserOpenPromise) await doc.browserOpenPromise;
                return {id: doc.id, url: doc.browserUrl, title: doc.name};
            },
            closeTab: async (id: any) => {
                const doc = host.docSvc.docs.find((d: any) => d.id === id);
                if (doc) host.closeDocNow(doc, false);
                return {closed: true};
            },
            applyViewport: (id: any, viewport: any) => {
                const fixed = !!(viewport && viewport.mode === 'fixed' && viewport.width > 0 && viewport.height > 0);
                const vw = fixed ? Math.round(viewport.width) : 0;
                const vh = fixed ? Math.round(viewport.height) : 0;
                const doc = host.docSvc.docs.find((d: any) => d.id === id && d.browser);
                if (!doc) {
                    // mode=background 的无标签实例：没有 doc 可记视口，直接下发 Go 侧离屏控件
                    if (!host.backend.BrowserSetViewport) return {applied: false};
                    return Promise.resolve(host.backend.BrowserSetViewport(id, vw, vh))
                        .then(() => ({applied: true, viewport: fixed ? vw + '×' + vh : '自适应'}));
                }
                // 后台标签还没建编辑器视图（doc.browserEl 为空）：直接调后端改离屏视口，
                // 并记下意图供用户之后打开标签时沿用（createBrowserView 会读 doc.browserViewport）。
                if (!doc.browserEl) {
                    const fixed = !!(viewport && viewport.mode === 'fixed' && viewport.width > 0 && viewport.height > 0);
                    doc.browserViewport = fixed
                        ? {mode: 'fixed', width: Math.round(viewport.width), height: Math.round(viewport.height)}
                        : {mode: 'fit'};
                    if (host.backend.BrowserSetViewport) {
                        // 固定视口传宽高；自适应传 0（Go 侧清除固定视口、ZoomFactor 复位）
                        const vw = fixed ? Math.round(viewport.width) : 0;
                        const vh = fixed ? Math.round(viewport.height) : 0;
                        return Promise.resolve(host.backend.BrowserSetViewport(id, vw, vh))
                            .then(() => ({applied: true, viewport: fixed ? vw + '×' + vh : '自适应'}));
                    }
                    // 旧后端没有该绑定：只能记下意图，等用户打开标签时再由 SetBounds 应用
                    return {applied: true, viewport: fixed ? Math.round(viewport.width) + '×' + Math.round(viewport.height) : '自适应'};
                }
                // 有编辑器视图但标签不在前台：不能只靠异步 syncBrowserTab（工具返回时后端可能还没变），
                // 直接下发 BrowserSetViewport 并等它完成；doc.browserViewport 同步记下，
                // 用户之后再打开标签时 createBrowserView 会沿用同一视口。
                if (host.docSvc.file !== doc) {
                    const fixed = !!(viewport && viewport.mode === 'fixed' && viewport.width > 0 && viewport.height > 0);
                    doc.browserViewport = fixed
                        ? {mode: 'fixed', width: Math.round(viewport.width), height: Math.round(viewport.height)}
                        : {mode: 'fit'};
                    if (!host.backend.BrowserSetViewport) return {applied: false};
                    const vw = fixed ? Math.round(viewport.width) : 0;
                    const vh = fixed ? Math.round(viewport.height) : 0;
                    return Promise.resolve(host.backend.BrowserSetViewport(id, vw, vh))
                        .then(() => ({applied: true, viewport: fixed ? vw + '×' + vh : '自适应'}));
                }
                const ok = host.setBrowserViewport(doc, viewport);
                return {applied: ok, viewport: host.browserViewportLabel(doc)};
            },
        },
        // AI 浏览器标签页「首次创建时是否切前台」判定（auto/edit/full 都适用）：
        // 内容区为空（无用户正在看的文档 / 编辑区已收起）且 AI 面板正开着发起工具的会话 → 前台一次。
        // 与 app_control open_browser_tab 共用 main.ts 的同一判定；之后 AI 的后续操作不再重新判定。
        browserAutoShow: {
            shouldShow: (sessionId: any) => (typeof host.browserShouldAutoShow === 'function'
                ? !!host.browserShouldAutoShow(sessionId)
                : false),
        },
        flash: host.flash,
        copyText: (...args: any[]) => host.copyText(...args),
        // AI 消息里的 svg / html 围栏按设置渲染成内联可视化卡片；其它 Markdown 视图不传该开关。
        // opts.widgets=false 供思考链调用：思考里的围栏只是 AI 推理时写的代码示例，不是要渲染的图，
        // 且可视化卡片的 mount 只针对最终回答，思考里的占位永远不会挂载，会一直卡在「正在生成可视化…」。
        // opts.visualOff=true 是聊天会话的「禁用配图」档：主回答同样不出卡片，但表格复制照常。
        renderMarkdown: (text: any, opts: any) => host.renderMarkdownHtml(text, {
            aiMath: true,
            aiWidgets: (opts && (opts.widgets === false || opts.visualOff === true)) ? false : host.settings.aiInlineWidgets !== false,
            // 表格「复制原始 Markdown」：渲染期把表格源码 base64 存进 data-md-table，
            // 按钮在 ai-tool-cards 的 enhanceAITables 里挂。思考链不挂按钮（同 widgets=false
            // 口径），但属性无害——关掉省一次切片与 DOM 体积。
            aiTableCopy: !(opts && opts.widgets === false),
            deferCodeHighlight: !!opts?.deferCodeHighlight,
            highlightCache: opts?.highlightCache,
        }),
        // AI 回答里的 ```mermaid 围栏占位渲染（功能验证报告 §1.3.3：原来占位无人渲染，图直接消失）
        renderMermaidBlocks: host.renderMermaidBlocks,
        openExternal: (...args: any[]) => host.openExternalUrl(...args),
        // AI 回答正文里的 http(s) 链接用内置浏览器标签页打开（而非 target=_blank 弹裸 WebView2 窗口）。
        // 箭头函数延迟求值：host.openBrowserTab 在 bridgeUI 解构（约 7342 行）后才可用，直接传会 TDZ。
        openBrowserTab: (url: any) => host.openBrowserTab(url, ''),
        // 终端胶囊「AI 浏览器」行的查看 / 关闭（mode=background 实例没有 doc，必须走宿主适配）
        // 会话里持久化的 tabId 不是当前窗口的凭据；不通过打开或接管来验证归属。
        ownsComposerBrowser: (id: string, sessionId: string) => {
            if (!id || !sessionId) return false;
            const doc = host.docSvc.docs.find((d: any) => d.id === id);
            if (doc) return !!doc.browser && doc.aiSessionId === sessionId && !doc.browserAITakenOver && !doc.browserPersist;
            return host.ownsBackgroundBrowser?.(id, sessionId) === true;
        },
        showBrowserTab: host.showBrowserTab,
        closeBrowserTab: host.closeBrowserTab,
        confirm: host.openConfirmDialog,
        nameDialog: host.openNameDialog,
        openSettings: (pane: any, preset: any) => {
            host.openSettings(pane, preset);
        },
        setDragCursor: (...args: any[]) => host.setDragCursor(...args),
        openVirtualDoc: (...args: any[]) => host.openVirtualDoc(...args),
        blockFiles: {
            root: () => host.currentRoot() || '',
            get scratch() {
                const create = host.createScratchFile;
                return create && ((ext: string, content: string) => create(host.currentRoot(), ext, {content}));
            },
            open: (name: string, text: string, mode: 'code' | 'table') => {
                if (host.isEditorCollapsed?.()) host.setEditorCollapsed(false, 'manual');
                const doc = host.openVirtualDoc(name, text);
                if (doc && host.docSvc.file === doc) host.switchMode?.(mode);
            },
        },
        hasBlockingOverlay: host.hasBlockingOverlay,
        commandOutput: (id: any, handlers: any) => {
            const off = () => {
                host.cmdOutHandlers.delete(id);
                host.cmdExitHandlers.delete(id);
            };
            if (!id || !handlers) return {cancel: off};
            // 流事件归属：cmd-out/cmd-exit 只投本窗口（创建竞态前的广播仍由 id 过滤兜底）
            if (host.backend.RegisterEventOwner) Promise.resolve(host.backend.RegisterEventOwner('cmd', id)).catch(() => {});
            if (handlers.onOut || handlers.onErr) {
                host.cmdOutHandlers.set(id, (stream: any, data: any) => {
                    if (stream === 'err') {
                        if (handlers.onErr) handlers.onErr(data);
                    } else if (handlers.onOut) {
                        handlers.onOut(data);
                    }
                });
            }
            if (handlers.onExit) {
                host.cmdExitHandlers.set(id, (code: any) => {
                    off();
                    handlers.onExit(code);
                });
            }
            return {cancel: off};
        },
        activityButton: host.els.abAi,
        toolbarButton: host.els.tbAi,
        // 活动栏会话图标状态点：会话列表域算好后推这里，映射到 #ab-chats 的颜色 class
        onSessionBadgeChange: host.applySessionBadge,
        isMock: !host.hasWails,
        floatWindow: !!window.__aiFloatWindow || (!host.hasWails && host.mockScenario.has('aifloat')),
        mockEmpty: host.mockScenario.has('aiempty'),
        getWorkspaceContext: () => {
            const file=contextFile();
            const caret = file ? host.appActionDocCaret(file) : {cursor: null, selection: null};
            return {
                workspaceFolder: host.wsSvc.folder || '',
                // 布局口径（给 AI 面板判 ai-dock-fill）：内容区有没有活动文档——工作侧聊等
                // 虚拟标签页也算。不能拿下面的 activeFile 判：那份投影刻意排除了工作侧聊
                // （它们是 AI 的上下文噪音），拿它判会让侧聊标签页一成为活动文档就把编辑区藏掉。
                hasActiveDoc: !!host.docSvc.file,
                activeFile: file ? {
                    path: file.path || '',
                    name: file.name || '',
                    mode: file.mode || '',
                    dirty: !!file.dirty,
                    cursor: caret.cursor,
                    selection: caret.selection ? {
                        start: caret.selection.start,
                        end: caret.selection.end,
                        chars: caret.selection.chars,
                    } : null,
                    viewport: caret.viewport || null,
                } : null,
                // 只收真文件（有 path）：浏览器 / 便签 / 计划视图等虚拟标签页单独进 openViews，
                // 不再被当成「范围外的文件」
                openFiles: host.docSvc.docs.filter((doc: any) => doc.path).map((doc: any) => doc.path),
                openViews: host.docSvc.docs.filter((d:any) => !d.sideChatMeta?.ownerId).map(host.appTabViewOf).filter(Boolean),
            };
        },
        getGitRepo: () => {
            // 面板可能在模块求值早期自动打开：host.gitStateCache 尚未完成初始化时按「无仓库」处理，
            // 随后的 refreshGitStatus 会再次通知刷新。
            try {
                return {
                    available: !!host.gitStateCache.available,
                    root: host.gitStateCache.dir,
                    branch: host.gitStateCache.branch,
                };
            } catch (e) {
                return null;
            }
        },
        // 分支弹层（标题栏的 IDEA 式分支管理）：AI 面板空会话作用域行点「分支」时打开。
        // dir 由面板按**会话根**给出（多工作区下 ≠ 窗口根），缺省才是窗口 git 根。
        // 作用域行空间窄、诉求只有「换分支」，这里走精简模式：只留新建分支 + 本地/远程分支，
        // 提交 / 推送 / 更新项目 / 标签这些操作仍走标题栏入口（完整模式）。
        openBranchMenu: (anchor: any, dir: any) => {
            if (!anchor || !dir) return;
            host.showBranchMenu(anchor, dir, {compact: true});
        },
        // 视图跟随根（多工作区）：面板新建会话 / 复用空会话时用它决定「这条新会话属于谁」。        // 单工作区下是窗口工作区，面板内部会自己用 currentWorkspacePath，不会读这个。
        getViewRoot: () => host.viewRootMod.lastFocusedRoot || '',
        showGitMainOnlyHint: (gitRoot: string) => workspaceQuickGitMainOnlyHint(host.currentRoot(), gitRoot),
        // getScopeRoot 是「没有会话上下文时」的兜底根（composer 超长粘贴落盘 / 可视化卡片
        // 另存为 / 子代理沙箱授权 / 隔离 worktree）。多工作区下 workspaceFolder 恒空，必须走
        // currentRoot()：否则这些功能报「没有打开的工作区」；有活动文件时还会退化成那个文件
        // 所在目录（可能是别的仓库）→ 直接写到错的地方。activeFile 兜底留给「连视图根都没有」。
        getScopeRoot: () => host.currentRoot() || (host.docSvc.file && host.docSvc.file.path ? host.parentDirOf(host.docSvc.file.path) : ''),
        // 「点别的 AI 会话 → 怎么开」的接线（方案 docs/finished-plans/multi-window-session-reuse.md）：
        // 分支决策单一来源在 ai-session-scope.decideSessionOpen（纯函数，测试锁各分支），这里只做探测与执行。
        // 复用探测快路径无感：目标工作区无存活窗口时 WindowReuseForSession 立即返回空，不等待。
        openWorkspaceFolder: async (dir: any, sessionId: any) => {
            if (!dir || window.__aiFloatWindow) return false;
            const targetKey = host.sessionPathKey(dir);
            // 「当前在哪」以**会话根优先**：harness 窗口没有窗口工作区（workspaceFolder 恒空），
            // 若只看它，currentKey 永远为空 ⇒ host.decideSessionOpen 在 `!currentKey` 处先返回 'current'，
            // 原地换手分支（switchInPlace）永远命中不了，每次都退化成全量 host.openFolderWorkspace
            // （独立审查 🟡）。普通窗口下会话根 == 窗口根，行为逐字不变。
            const currentRoot = host.currentSessionScopeRoot() || host.wsSvc.folder;
            const currentKey = currentRoot ? host.sessionPathKey(currentRoot) : '';
            let reuseHit = false;
            if (currentKey && currentKey !== targetKey && host.backend.WindowReuseForSession) {
                try {
                    reuseHit = !!(await host.backend.WindowReuseForSession(dir, sessionId || ''));
                } catch (e) {
                    // 探测失败按「没有可用窗口」处理，退化走软切换
                }
            }
            const decision = host.decideSessionOpen({
                dir,
                isFloat: !!window.__aiFloatWindow,
                currentKey,
                targetKey,
                reuseHit,
                canSoftSwitch: typeof host.backend.OpenWorkspaceForConversation === 'function',
                canNewWindow: typeof host.backend.OpenDirInNewWindow === 'function',
                // harness 窗口不带工作区：切到别的工作区的会话时原地换手（host.switchRootLight），
                // 不再弹一个新窗口（方案 §4.5 的 switchInPlace）。普通窗口保持 'new-window'。
                openMode: host.isMultiWorkspace() ? 'in-place' : 'new-window',
            });
            switch (decision.action) {
                case 'same':
                    return 'same';
                case 'current':
                    host.openFolderWorkspace(dir);
                    return 'current';
                case 'switchInPlace':
                    // 只切根 + 轻刷（不跑 lifecycle 钩子、不刷 git / 指纹）：换手要快，重活按工作区去重。
                    host.switchRootLight(dir);
                    return 'current';
                case 'reused':
                    host.logFrontend('info', '跨窗口会话复用：目标工作区已开在别的存活窗口，已投递');
                    return 'reused';
                case 'window':
                    host.logFrontend('info', '跨窗口会话：软切换另开窗口（复用探测' + (currentKey && host.backend.WindowReuseForSession ? '未命中' : '未执行') + '）：' + dir);
                    host.saveSessionNow();
                    if (host.backend.OpenWorkspaceForConversation) {
                        Promise.resolve(host.backend.OpenWorkspaceForConversation(dir, sessionId || ''))
                            .catch((e: any) => host.flash('打开新窗口失败：' + ((e && e.message) || e), true));
                    } else if (host.backend.OpenDirInNewWindow) {
                        Promise.resolve(host.backend.OpenDirInNewWindow(dir))
                            .catch((e: any) => host.flash('打开新窗口失败：' + ((e && e.message) || e), true));
                    }
                    return 'window';
                default:
                    return false;
            }
        },
        // 会话列表工作区分组头「⋯」的工作区管理菜单：复用宿主已有的工作区能力，
        // 面板只负责组装菜单与转发动作（见 ai-session-list.js 的 buildWorkspaceMenuItems）。
        workspaceMenu: {
            ...workspaceProfileMenu,
            reveal: (path: any) => {
                Promise.resolve(host.backend.ShowInFolder(path))
                    .catch((e: any) => host.flash('打开文件夹位置失败：' + e, true));
            },
            openNewWindow: (path: any) => {
                Promise.resolve(host.backend.OpenDirInNewWindow
                    ? host.backend.OpenDirInNewWindow(path)
                    : host.backend.OpenInNewWindows([path]))
                    .then(() => host.flash('已在新窗口打开：' + (host.baseNameOf(path) || path)))
                    .catch((e: any) => host.flash('打开新窗口失败：' + e, true));
            },
            openFolder: () => host.openFolderDialog(),
            openFolderSmart: (path: any) => host.openFolderSmart(path),
            // 作用域行工作区选择器「打开文件夹…」：只弹目录选择框，不直接切根（由面板改绑空会话后再切）
            pickFolder: () => pickFolder(),
            // 作用域行选定工作区后切视图根（不碰会话归属：改绑由面板先做，见 ai-panel 的 showWorkspacePickerForScope）。
            // 多工作区 = 只切视图根并恢复隐藏 + 记最近；单工作区 = 就地切窗口工作区（同「打开文件夹」）。
            switchRoot: (path: any) => {
                const dir = String(path || '').trim();
                if (!dir) return false;
                if (host.isMultiWorkspace()) {
                    host.workspaceHiddenCtl.revealOnOpen(dir);
                    host.applyViewRoot(dir);
                    try {
                        host.rememberRecentOpen(dir, host.baseNameOf(dir) || dir, true);
                    } catch (e) { /* 最近打开记录失败不影响切换 */ }
                    return true;
                }
                const curKey = host.sessionPathKey(host.currentRoot() || '');
                const nextKey = host.sessionPathKey(dir);
                if (curKey && nextKey && curKey === nextKey) return true;
                host.openFolderWorkspace(dir);
                return true;
            },
            // 「切换到此工作区」：多工作区下把视图（树 / 面包屑 / git / 便签）切到该仓库，
            // 不新建会话、不开新窗口。单工作区下没有这个菜单项（那里换工作区＝开窗口）。
            switchToWorkspace: (path: any) => {
                if (!host.isMultiWorkspace()) {
                    host.openFolderWorkspace(path);
                    return;
                }
                host.workspaceHiddenCtl.revealOnOpen(path);
                host.applyViewRoot(path);
                // 面板会话跟着切到该工作区；该工作区还没有会话时，先把**空对话**改绑过去
                // （有内容的会话不迁，它的归属由用户自己选）；两者都做不到才只提示、不擅自新建。
                let switched = false;
                try {
                    const panel = host.getPanel();
                    if (panel && typeof panel.bridgeSwitchToWorkspaceSession === 'function') {
                        switched = !!panel.bridgeSwitchToWorkspaceSession(path);
                    }
                    if (!switched && panel && typeof panel.bridgeAdoptEmptySessionToRoot === 'function') {
                        switched = !!panel.bridgeAdoptEmptySessionToRoot(path);
                    }
                } catch (e) { /* 切会话失败不影响视图已切换 */ }
                host.flash('已切换到：' + (host.baseNameOf(path) || path) + (switched ? '' : '（该工作区还没有会话）'));
            },
            closeFolder: () => host.closeFolder(),
            // 「关闭此工作区」= 隐藏该工作区及其会话（实现在 workspace-hidden-ctl.js）
            closeWorkspace: (p: any) => host.workspaceHiddenCtl.close(p),
            unhideWorkspace: (p: any) => host.workspaceHiddenCtl.unhide(p),
            baseName: (path: any) => host.baseNameOf(path),
            recent: () => host.readRecentOpen().filter((entry: any) => entry && entry.isDir && entry.path),
        },
        getSelection: () => {
            const file=contextFile();
            const text=file===host.docSvc.file ? host.selectedText() : file?.editor?.getSelectedText?.();
            if (!file || !text) return null;
            const caret = host.appActionDocCaret(file);
            return {
                path: file.path || '',
                name: file.name || '选中内容',
                text,
                selection: caret.selection,
            };
        },
        pickFiles: () => host.backend.OpenFilesDialog(),
        showContextMenu: (items: any, x: any, y: any, options: any) => {
            if (host.ctxMenu) host.ctxMenu.open(items, x, y, Object.assign({ignoreScrollWithin: '#ai-panel'}, options));
        },
        openPath: (path: any) => {
            if (window.__aiFloatWindow && host.backend.OpenInNewWindows) {
                Promise.resolve(host.backend.OpenInNewWindows([path])).catch((e: any) => host.flash('打开失败：' + ((e && e.message) || e), true));
                return;
            }
            host.openPath(path);
        },
        isFileDirty: (path: any) => {
            const doc = host.findDocByPath(path);
            return !!(doc && doc.dirty);
        },
        onFileChanged: (path: any) => host.handleAIWorkspaceFileChanged(path),
        onLayout: () => {
            host.updateAiWidthWidget();
            if (host.docSvc.editor && host.docSvc.editor.resize) {
                try { host.docSvc.editor.resize(); } catch (e) {}
            }
            // host.terminalUI 在模块尾部声明：面板按上次状态自动打开时本回调可能先于其初始化
            // 执行（TDZ），一并用 try/catch 兜底，避免中断整个模块求值。
            try {
                if (host.terminalUI.open) host.fitActiveTerm();
            } catch (e) {}
        },
        // 会话回合开始 / 结束：驱动「AI 工作时自动收起编辑区」（默认关，见 host.settings.aiAutoCollapseEditor）
        onTurnStateChange: (running: any, sessionId: any, isCurrent: any) => host.applyAutoCollapse(running, sessionId, isCurrent),
    };
    return deps;
}
