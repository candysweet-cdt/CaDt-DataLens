// tools-factory.ts：tools 域的组合工厂（组合工厂改造 B7）。
//
// 把工具卡 / 隔离工作区 / 执行注册表 bundles / MCP / 浏览器工具 / 外部工具 / Git UI 的
// **装配**收进这里；`ai-panel.js` 只付一次端口成本。函数体一律不动——尤其：
//   ① `executeToolInner` 的五段插桩顺序（计划模式闸 → mcp/plugin 旁路 → deny-only 兜底
//      → 查表 → 预载 → switch）留在主文件，本文件只提供 `toolRegistry` 这张执行体表；
//   ② bundles 数组的**注册顺序逐字搬迁**——它决定同名工具谁先生效，不是可以重排的清单；
//   ③ `run_command` 的执行体在 tools/bundles/command-bundle.ts，它的 `approve` 端口接的是
//      approval/command-run-gate.ts（经宿主的 approveCommandForRun），这里只搬接线；
//   ④ toolCards 的 `toolMeta` 会被 takeover / 子代理反向引用（跨域），全部经端口的惰性箭头传，
//      不在工厂里拍快照。
//
// 工厂之间零 import（compose-boundary ①）；跨域能力由主文件经端口传入。宿主状态
// （externalToolsConfig / dismissedPlanApproval 等 `let`）只经 getter / setter 读写，不存副本。
import {createAIMcp} from '../tools/ai-mcp.ts';
import {createAIWorktree} from '../tools/ai-worktree.ts';
import type {EditorSafety} from '../tools/isolation-provider.ts';
import {createAIMcpSettings} from '../tools/ai-mcp-settings.ts';
import {createExternalToolExec} from '../tools/ai-external-tool-exec.ts';
import {createDesktopScreenshotAttach} from '../tools/ai-desktop-screenshot.ts';
import {createAIGitUi} from '../tools/ai-git-ui.ts';
import {createAIToolCards} from '../tools/ai-tool-cards.ts';
import {createAIToolRegistry, forwardEntries} from '../tools/ai-tool-registry.ts';
import {createReminderToolHandlers} from '../chat/ai-reminders.ts';
import {createReadToolHandlers} from '../tools/bundles/read-bundle.ts';
import {createMemoryToolHandlers} from '../tools/bundles/memory-bundle.ts';
import {createBrowserToolHandlers} from '../tools/bundles/browser-bundle.ts';
import {createTimerToolHandlers} from '../tools/bundles/timer-bundle.ts';
import {createCognitionToolHandlers} from '../tools/bundles/cognition-bundle.ts';
import {createEnvToolHandlers} from '../tools/bundles/env-bundle.ts';
import {createTodoToolHandlers} from '../tools/bundles/todo-bundle.ts';
import {createFileWriteToolHandlers} from '../tools/bundles/file-write-bundle.ts';
import {createCommandToolHandlers} from '../tools/bundles/command-bundle.ts';
import {createPlanToolHandlers} from '../tools/bundles/plan-bundle.ts';
import {createGoalToolHandlers} from '../tools/bundles/goal-bundle.ts';
import {createAppControlToolHandlers} from '../tools/bundles/app-bundle.ts';
import {createExternalServiceToolHandlers} from '../tools/bundles/external-service-bundle.ts';
import {createGenToolHandlers} from '../tools/bundles/gen-bundle.ts';
import {createAdvisorToolHandlers, type AdvisorBundleDeps} from '../tools/bundles/advisor-bundle.ts';
import {createSpawnToolHandlers} from '../tools/bundles/spawn-bundle.ts';
import {
    AI_WRITE_LIMIT,
    AI_DELETE_PATHS_LIMIT,
    AI_SHELL_TIMEOUT_MAX_MS,
    AI_SHELL_TIMEOUT_DEFAULT_MS,
    AI_IMAGE_MAX_BASE64,
} from '../core/ai-constants.ts';
import {DESKTOP_AVAILABILITY} from '../tools/ai-desktop-control.ts';
// B16（tools 域长尾）：读授权链与 MCP 配置动作等**函数体**移到 tools-functions-factory.ts
// （1,179 行的装配文件装不下实现，按「接线 / 实现」拆开）。工厂之间零 import（compose-boundary ①），
// 所以成品由 ai-panel.js 先构造，再经下方 ToolsPorts 的 `functions` 端口传入。

// ── MCP 客户端 ────────────────────────────────────────────────────────────────
// 必须最早构造：createSessionData 的启动兜底会读 desktopMod.installedCount()，
// 而 desktopMod 的 mcpToolDefs 读口引用 mcpMod（TDZ 修复，见 ai-panel.js:938）。
export type McpPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
};

// ===== MCP 与 worktree 模块工厂 =====
export function createMcpModule(ports: McpPorts) {
    const {backend, flash} = ports;
    // 原装配来自 ai-panel.js（checkJs:false）：flash 一直是多传的键，TS 契约未声明它；
    // 逐字搬迁故保留，键名仍由 ai-panel-deps-contract 守卫核对。
    return createAIMcp({backend, flash} as any);
}

// ── 隔离工作区 ────────────────────────────────────────────────────────────────
export type WorktreePorts = {
    backend: any;
    onChipSync?: () => void;
    scope: Pick<EditorSafety,'snapshotRules' | 'snapshotDirty'> & {
        rootOf: (session: any) => string;
        current: () => any;
        currentOf: (...args: any[]) => any;
    };
    session: {
        list: () => any[];
        // 子代理域反向引用：惰性箭头，构造期不许读子代理模块
        subWorktrees: (...args: any[]) => any;
    };
    persist: {
        sessions: () => void;
        approvalMutation: (...args: any[]) => void;
    };
    approval: {
        patch: (...args: any[]) => any;
        worktree: (...args: any[]) => any;
    };
    events: {
        recordTool: (...args: any[]) => void;
        patchResultText: (...args: any[]) => string;
        recordChange: (...args: any[]) => void;
        notifyFileChanged: (...args: any[]) => void;
        refreshToolWrap: (...args: any[]) => void;
        toolHalted: (...args: any[]) => boolean;
    };
    ui: {
        flash: (text: string, error?: boolean) => void;
        isRunning: (sessionId: string) => boolean;
    };
    logPermission: (...args: any[]) => void;
    paths: {join: (...args: any[]) => string};
    dialogs: {
        open: (...args: any[]) => any;
        close: (...args: any[]) => void;
        node: (...args: any[]) => any;
        button: (...args: any[]) => any;
    };
    dom: {dialog: any; chipWorktree: any; worktreeToggle: any};
};

export function createWorktreeModule(ports: WorktreePorts) {
    const {backend, scope, session, persist, approval, events, ui, dialogs, dom} = ports;
    const getScopeRoot = scope.rootOf;
    const currentSession = scope.current;
    const currentScopeOf = scope.currentOf;
    const persistSessions = persist.sessions;
    const requestPatchApproval = approval.patch;
    const requestWorktreeApproval = approval.worktree;
    const persistApprovalMutation = persist.approvalMutation;
    const recordWorktreeToolEvent = events.recordTool;
    const patchResultText = events.patchResultText;
    const recordChange = events.recordChange;
    const notifyFileChanged = events.notifyFileChanged;
    const refreshToolWrap = events.refreshToolWrap;
    const toolHalted = events.toolHalted;
    const flash = ui.flash;
    const isSessionBusy = ui.isRunning;
    const logPermission = ports.logPermission;
    const getSessions = session.list;
    const getSubWorktrees = session.subWorktrees;
    const aiJoinPath = ports.paths.join;
    const openAIDialog = dialogs.open;
    const closeAIDialog = dialogs.close;
    const dialogNode = dialogs.node;
    const dialogButton = dialogs.button;
    const el = dom;

    return createAIWorktree({
        backend,
        onChipSync: ports.onChipSync,
        // 根按会话取（批次 B）：模块内所有取根都传 ctx.session，后台会话不会串到当前显示的会话
        getScopeRoot: (session) => getScopeRoot(session),
        currentSession,
        currentScopeOf,
        snapshotRules: scope.snapshotRules,
        snapshotDirty: scope.snapshotDirty,
        persistSessions,
        flash,
        requestPatchApproval: (...args: any[]) => requestPatchApproval(...args),
        requestWorktreeApproval: (...args: any[]) => requestWorktreeApproval(...args),
        // 审批通过后执行失败/停止：把 approval.state 落成 failed/cancelled（卡片文案与状态一致）
        persistApprovalMutation: (...args: any[]) => persistApprovalMutation(...args),
        // 用户手点的创建/丢弃合成 worktree_manage 消息对写进会话历史（AI 路径有真实工具卡）
        recordToolEvent: (...args: any[]) => recordWorktreeToolEvent(...args),
        patchResultText: (...args: any[]) => patchResultText(...args),
        recordChange,
        notifyFileChanged,
        refreshToolWrap: (...args: any[]) => refreshToolWrap(...args),
        toolHalted: (...args: any[]) => toolHalted(...args),
        logPermission,
        getSessions: () => getSessions(),
        // 本会话派生的子代理隔离区（含终态记录）：export/discard by name 的归属判定
        getSubWorktrees: (...args: any[]) => getSubWorktrees(...args),
        joinPath: (...args: any[]) => aiJoinPath(...args),
        openDialog: openAIDialog,
        closeDialog: closeAIDialog,
        dialogNode,
        dialogButton,
        dialogEl: el.dialog,
        chip: el.chipWorktree,
        // 输入区常驻开关（对齐 ZCode）：勾上=创建隔离区，取消=确认丢弃；运行中不许切换。
        // 口径与 UI 锁 syncModeTogglesRunning 一致用 isSessionBusy（stream + compact）——
        // 压缩期间 streamOf 为空但写效应仍在，旧口径会让键盘触发绕过守卫建/弃隔离区。
        toggle: el.worktreeToggle,
        isRunning: (sessionId) => isSessionBusy(sessionId),
    });
}

// ── MCP 设置页 ────────────────────────────────────────────────────────────────
export type McpSettingsPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
    confirmAction: (...args: any[]) => any;
    mcp: any;
    dialogs: {
        open: (...args: any[]) => any;
        close: (...args: any[]) => void;
        button: (...args: any[]) => any;
    };
    // openExternalUrl：OAuth 授权时打开系统浏览器（可选）。
    openExternalUrl?: (url: string) => any;
};

export function createMcpSettingsModule(ports: McpSettingsPorts) {
    const {backend, flash, confirmAction, mcp, dialogs} = ports;
    return createAIMcpSettings({
        backend,
        flash,
        confirmAction,
        getMcpState: () => mcp.getState(),
        // 尽力而为：保存后拉一次新配置的快照
        onChanged: () => Promise.resolve(mcp.refresh()).catch(() => {}),
        // 服务器编辑器走独立弹层（与「添加生图模型」同一套居中弹窗）
        openAIDialog: dialogs.open,
        closeAIDialog: dialogs.close,
        dialogButton: dialogs.button,
        openExternalUrl: ports.openExternalUrl,
    });
}

// ── MCP / 插件 / 外部能力来源的审批与执行链 ────────────────────────────────────
export type ExternalToolPorts = {
    permissions: {
        scopeOf: (...args: any[]) => any;
        projectRules: (...args: any[]) => any;
        commandRulesFor: (...args: any[]) => any;
        log: (...args: any[]) => void;
        requestCommandApproval: (...args: any[]) => any;
    };
    mcp: {
        mod: any;
        logActivity: (...args: any[]) => void;
        // externalToolsConfig 是 let（用户改绑定要立刻生效）：传 getter 保活引用，不拍快照。
        config: () => any;
        toolNames: (...args: any[]) => any;
        publicNameOf?: (...args: any[]) => any;
        providerHost: (...args: any[]) => any;
    };
    plugin: {toolsMod: any; auth: (...args: any[]) => any};
    desktop: {
        mod: any;
        hold?: (...args: any[]) => Promise<any>;
        flash?: (msg: string, error?: boolean) => void;
        /** 截图直达模型（desktop-mcp-performance 三期）：外部工具执行链的 desktop.attachScreenshot，可选。 */
        attachScreenshot?: (...args: any[]) => any;
    };
    deliverAgentNotice: (...args: any[]) => any;
    sessionScopeRoot: (...args: any[]) => string;
    aiPathKey: (...args: any[]) => string;
};

// ===== 外部工具 / Git UI 模块工厂 =====
export function createExternalToolModule(ports: ExternalToolPorts) {
    const {permissions, mcp, plugin, desktop, deliverAgentNotice, sessionScopeRoot, aiPathKey} = ports;
    return createExternalToolExec({
        permissions,
        mcp,
        plugin,
        desktop,
        deliverAgentNotice,
        sessionScopeRoot,
        aiPathKey,
    });
}

// ── Git 快捷操作 UI ───────────────────────────────────────────────────────────
export type GitUiPorts = {
    el: any;
    getGitRepo: (...args: any[]) => any;
    sessionScopeRoot: (session: any) => string;
    currentScopeOf: (...args: any[]) => any;
    ui: {
        syncStreamView: (...args: any[]) => any;
        flash: (text: string, error?: boolean) => void;
        ensureOpen: (...args: any[]) => void;
        showNote: (...args: any[]) => void;
        showContextMenu: (...args: any[]) => void;
        showGitMainOnlyHint?: (gitRoot: string) => boolean;
    };
    sendAppMessage: (...args: any[]) => any;
    currentSession: () => any;
    compactOf: (...args: any[]) => any;
    // settings 是闭包活引用（settings.aiCognition 显隐「维护认知索引」项）
    getSettings: () => any;
    gitFlowToken: (...args: any[]) => void;
};

export function createGitUiModule(ports: GitUiPorts) {
    const {el, getGitRepo, sessionScopeRoot, currentScopeOf, ui, currentSession, compactOf} = ports;
    return createAIGitUi({
        el,
        getGitRepo,
        // Git 快捷操作针对的仓库 = 当前会话的作用域根（与 AI 工具根同源）。
        // 参数名是 scopeRoot 而不是窗口绑定路径：语义就是「会话根」，用窗口那个名字
        // 会诱导后来者传窗口根（多工作区下恒空 → 头部 Git 按钮永久消失，实测）。
        scopeRoot: () => sessionScopeRoot(currentSession()),
        currentScopeOf,
        syncStreamView: ui.syncStreamView,
        compactOf,
        currentSession,
        flash: ui.flash,
        ensureOpen: ui.ensureOpen,
        showNote: ui.showNote,
        sendAppMessage: ports.sendAppMessage,
        showContextMenu: (items, x, y, root) => ui.showContextMenu(
            ui.showGitMainOnlyHint?.(root) ? [{heading: '仅主仓库'}, ...items] : items, x, y),
        // 「维护认知索引」项随 aiCognition 开关显隐（settings 为闭包活引用）
        getSettings: ports.getSettings,
        // Git 快捷操作一次性窄豁免：动作发送前给会话打令牌（auto 档常规 git 写命令免逐条审批）
        setGitFlowToken: ports.gitFlowToken,
    });
}

// ── 执行体注册表 ──────────────────────────────────────────────────────────────
//
// 端口按「宿主能力的归属」分组；凡是构造晚于本工厂的模块/状态，一律走惰性箭头或 getter。
export type ToolsPorts = {
    backend: any;
    /** 宿主的 aiUiPort 对象（不是刷新回调组）。 */
    uiPort: any;
    ui: {
        renderMessages: (...args: any[]) => any;
        renderTodos: (...args: any[]) => void;
        renderScheduleSettings: (...args: any[]) => void;
        refreshToolWrap: (...args: any[]) => void;
        flash: (...args: any[]) => any;
        isOpen: () => boolean;
    };
    host: {
        persistSessions: () => void;
        currentSession: () => any;
        sessionById: (...args: any[]) => any;
        sessionScopeRoot: (...args: any[]) => string;
        currentScopeOf: (...args: any[]) => any;
        entryOf: (...args: any[]) => any;
        wipeguardRef: (...args: any[]) => any;
        aiRelPath: (...args: any[]) => string;
        aiProjectRoot: (...args: any[]) => string;
        readTextFile: (...args: any[]) => any;
        readOptionalText: (...args: any[]) => any;
        assertNotCognitionPath: (...args: any[]) => any;
        resolveWritePath: (...args: any[]) => any;
        applyWorkspaceWrite: (...args: any[]) => any;
        applyDelete: (...args: any[]) => any;
        resolveDeleteEntry: (...args: any[]) => any;
        sessionTitleById: (...args: any[]) => string;
        stringList: (...args: any[]) => any;
        aiNowId: (...args: any[]) => string;
        syncRemindersUI: (...args: any[]) => void;
        toolHalted: (...args: any[]) => boolean;
        persistApprovalMutation: (...args: any[]) => void;
        listSkillsRaw: (...args: any[]) => any;
        runSessionHistoryQuery: (...args: any[]) => any;
        listEnvVarsForAI: (...args: any[]) => any;
        rootSessionIdOf: (...args: any[]) => string;
        syncBgCardState: (...args: any[]) => void;
        bgLiveAppend: (...args: any[]) => void;
        bgLiveFinish: (...args: any[]) => void;
        notifyBackgroundActivity: () => void;
        /** 后台浏览器读取起止 → HUD「终端」弹层的即时刷新（真源是 BrowserHiddenStatus）。 */
        notifyHiddenBrowserActivity: (phase: 'start' | 'end') => void;
        commandOutput: any;
        commandCwdOf: (...args: any[]) => string;
        subSandboxPolicy: (...args: any[]) => any;
        nextShellRunSeq: () => number;
        terminalHostOf: () => any;
        setPlanMode: (...args: any[]) => void;
        releaseDesktopControl: (...args: any[]) => void;
        desktopInputGuard: () => boolean;
        refreshDesktopAvailability: () => void;
        prepareImagePayload: (...args: any[]) => any;
        queueSessionImage: (...args: any[]) => void;
        ensureBrowserTab: (...args: any[]) => any;
        browserActGate: (...args: any[]) => any;
        /** 「本会话后台浏览器全部操作」授权卡（AI 自己的标签页；接管标签返回空串）。 */
        browserBackgroundAccess: (...args: any[]) => any;
        cognitionToolGate: () => boolean;
        cognitionWorkspace: (session: any) => any;
        cognitionCall: (...args: any[]) => any;
        agentToolHandler: (...args: any[]) => any;
        advisorAvailable?: AdvisorBundleDeps['advisorAvailable'];
        consultAdvisor?: AdvisorBundleDeps['consultAdvisor'];
        // 偏好三件：模块拿不到 config 对象，写必须走宿主 mutate（落盘 + 重绘）
        prefsList: () => any[];
        prefsWorklogEnabled: () => boolean;
        prefsMutate: (mutator: (prefs: any[]) => any) => any;
        addMessage: (...args: any[]) => any;
    };
    fs: {
        // 实现侧是 async（ai-panel 的 resolveMemoryDir 要读盘定根），所有消费方都 await / .then；
        // 早先声明成 `=> string` 是过时契约，被 ai-panel 的 Parameters<typeof> 转发照出来后修正。
        resolveMemoryDir: (...args: any[]) => Promise<any>;
        resolveScanRoot: (...args: any[]) => any;
        formatOutlineText: (...args: any[]) => string;
        redactToolText: (...args: any[]) => string;
        gateWebTarget: (...args: any[]) => any;
        /** 只判项目 Web 规则（内嵌浏览器导航用；不受「网页抓取来源」开关影响）。 */
        gateWebRule: (...args: any[]) => any;
        videoCapableOf: (...args: any[]) => boolean;
        // imageLimits 是 function（返回策略对象）：箭头保活，宿主侧常量替换后仍读最新
        imageLimits: (...args: any[]) => any;
        /** 路径末段（外部能力的审批卡与 ASR 文件名）。 */
        fileNameOf: (...args: any[]) => any;
    };
    approval: {
        ensureProjectRules: (...args: any[]) => any;
        approveCommandForRun: (...args: any[]) => any;
        requestActionApproval: (...args: any[]) => any;
        requestEnvCreation: (...args: any[]) => any;
        runAskQuestion: (...args: any[]) => any;
        // 非阻塞提问（ask_user_async）：提问与撤回两个口，都落到提问适配器
        runAskQuestionAsync: (...args: any[]) => any;
        cancelAsyncQuestion: (...args: any[]) => any;
    };
    actions: {
        runHostAppAction: (...args: any[]) => any;
        hostAppActions: () => any;
        appControlOn: () => boolean;
        runRequestDesktopControl: (...args: any[]) => any;
        runRequestBridgeMailbox: (...args: any[]) => any;
        /**
         * 外部能力来源（B9 收编五工具的端口）：模式判定 / 服务商主机 / 配置活引用 / 预载 /
         * 本地 MCP 转发 / 两条审批口。config 是 `let`，必须传 getter（用户的开关立刻生效）。
         */
        externalModeOf: (...args: any[]) => any;
        externalProviderHost: (...args: any[]) => any;
        externalConfig: () => any;
        loadExternalConfig: () => Promise<any>;
        invokeExternalMcp: (...args: any[]) => any;
        capabilityChain: (...args: any[]) => any;
        approveCapabilityChain: (...args: any[]) => any;
        invokeBackend: (...args: any[]) => any;
        approveProviderUpload: (...args: any[]) => any;
        approveExternalWrite: (...args: any[]) => any;
    };
    /**
     * B16：tools 域函数体成品（读授权链 / MCP 配置动作 / 外部模式判定 / 联网闸 / 扫描根 /
     * 桌面闸 / agent 分发……），实现与端口类型见 compose/tools-functions-factory.ts。
     * 工厂之间零 import（compose-boundary ①），ai-panel.js 先构造整域再整体传入。
     */
    functions: any;
    /** 构造晚于本工厂的模块；一律 getter，禁止在构造期求值。 */
    mods: {
        subagents: () => any;
        todos: () => any;
        timer: () => any;
        cognition: () => any;
        insight: () => any;
        health: () => any;
        permissionsReport: () => any;
        desktop: () => any;
        orchestration: () => any;
        /** 生图 / 视频执行体（generate_image / generate_video / check_gen）。 */
        gen: () => any;
        /** propose_patch 执行体。 */
        patch: () => any;
        /** 隔离工作区模块（worktree_manage）。 */
        worktree: () => any;
    };
    values: {
        browserHost: any;
        memoryNoRootText: string;
        mcpConfigActions: string[];
        countupStopSuppressor: any;
    };
    /** 持续目标完成：宿主负责版本、归属、解锁与持久化确认。 */
    goalCompletion?: (input: any, ctx: any) => unknown;
};

export type ToolsDomain = {
    toolRegistry: any;
    /** 工作区外读授权链（B11 自主文件迁入；主文件的 resolveScanRoot / ocr / 转写等调用点经解构引用）。rest 形态同 ReadApprovalResolver。 */
    resolveReadPathWithApproval: (...args: any[]) => Promise<any>;
    /** MCP 配置动作分发（app_control 代配；app-bundle 经注册表消费，主文件不再直连）。rest 形态同 McpConfigRunner。 */
    runMcpConfigAction: (...args: any[]) => Promise<any>;
    /**
     * 截图直达模型（desktop-mcp-performance 三期）：内置桌面 Screenshot / Snapshot 结果里的图
     * 附进对话，返回最终给模型的文本。主文件把它交给外部工具执行链的 desktop.attachScreenshot。
     */
    attachDesktopScreenshot: (...args: any[]) => Promise<string>;
};

// ===== 工具域组合根（createToolsDomain：装配各工具 bundle 进 toolRegistry） =====
export function createToolsDomain(ports: ToolsPorts): ToolsDomain {
    // 逐字透传的宿主别名：bundles 数组下方保持搬迁前的原文（注册顺序一字不动）。
    const {backend, uiPort, ui, host, fs, approval, actions, functions, mods, values} = ports;
    const {renderMessages, renderTodos, renderScheduleSettings, refreshToolWrap, flash, isOpen} = ui;
    const {
        persistSessions, currentSession, sessionById, sessionScopeRoot, currentScopeOf, entryOf,
        wipeguardRef, aiRelPath, aiProjectRoot, readTextFile,
        readOptionalText, assertNotCognitionPath, resolveWritePath, applyWorkspaceWrite, applyDelete,
        resolveDeleteEntry, sessionTitleById, stringList, aiNowId, syncRemindersUI,
        toolHalted, persistApprovalMutation, listSkillsRaw, runSessionHistoryQuery,
        listEnvVarsForAI, rootSessionIdOf, syncBgCardState, bgLiveAppend, bgLiveFinish,
        notifyBackgroundActivity, notifyHiddenBrowserActivity, commandOutput, commandCwdOf, subSandboxPolicy, nextShellRunSeq,
        terminalHostOf, setPlanMode, releaseDesktopControl, desktopInputGuard,
        refreshDesktopAvailability, prepareImagePayload, queueSessionImage, ensureBrowserTab,
        browserActGate, browserBackgroundAccess, cognitionToolGate, cognitionWorkspace, cognitionCall, agentToolHandler,
        prefsList, prefsWorklogEnabled, prefsMutate, addMessage,
    } = host;
    const {resolveMemoryDir, resolveScanRoot, formatOutlineText, redactToolText, gateWebTarget,
        gateWebRule, videoCapableOf, imageLimits, fileNameOf} = fs;
    const {ensureProjectRules, approveCommandForRun, requestActionApproval,
        requestEnvCreation, runAskQuestion, runAskQuestionAsync, cancelAsyncQuestion} = approval;
    const {runHostAppAction, hostAppActions, appControlOn, runRequestDesktopControl, runRequestBridgeMailbox,
        externalModeOf, externalProviderHost, externalConfig,
        loadExternalConfig, invokeExternalMcp, capabilityChain, approveCapabilityChain, invokeBackend,
        approveProviderUpload, approveExternalWrite} = actions;
    const {browserHost, memoryNoRootText, mcpConfigActions, countupStopSuppressor} = values;

    // B16：读授权链与 MCP 配置动作的执行体已迁 tools-functions-factory.ts，成品由
    // ai-panel.js 经 `functions` 端口传入（工厂之间零 import）；下方 bundle 接线的
    // resolveReadPathWithApproval / runMcpConfigAction 同名绑定不变。
    const {resolveReadPathWithApproval, runMcpConfigAction} = functions;

    // 截图直达模型（desktop-mcp-performance 三期）：内置桌面 Screenshot / Snapshot 的结果图走
    // read_image 同一条授权与归一化链附进对话。用的都是本域已有的宿主端口，不新增端口键。
    const attachDesktopScreenshot = createDesktopScreenshotAttach({
        entryOf: (...args: any[]) => entryOf(...args),
        readPathWithApproval: (...args: any[]) => resolveReadPathWithApproval(...args),
        backend: backend,
        imageLimits: () => imageLimits(),
        prepareImagePayload: (...args: any[]) => prepareImagePayload(...args),
        queueSessionImage: (...args: any[]) => queueSessionImage(...args),
        toolHalted: (...args: any[]) => toolHalted(...args),
    }).attachScreenshot;

    // 工具执行注册表（tool-action-registry P1）：薄分发工具查表直达，case 热区停止生长。
    // 新工具默认落域模块 bundle 后并入此处数组；switch case 仅用于存量工具。
    // 原 switch 尾部两组薄分发（会话消息化 7 标签 → agentToolHandler、编排 4 标签 →
    // orchestration.runTool）迁出于此，各自 case 内的守卫随迁进 run 闭包，异常语义逐字保持。
    const toolRegistry = createAIToolRegistry([
        createGoalToolHandlers({complete: (input, ctx) => {
            if (!ports.goalCompletion) throw new Error('当前版本不支持持续目标提交。');
            return ports.goalCompletion(input, ctx);
        }}),
        forwardEntries(
            ['agent_tree', 'agent_send', 'agent_stop', 'wait_agent', 'agent_compact', 'session_list', 'session_send'],
            (name, input, ctx) => {
                if (typeof agentToolHandler !== 'function') throw new Error('当前版本不支持工具：' + name);
                return agentToolHandler(name, input, ctx);
            },
        ),
        forwardEntries(
            ['orchestration_plan', 'orchestration_report', 'orchestration_status', 'orchestration_control'],
            (name, input, ctx) => {
                const orchestration = mods.orchestration();
                if (!orchestration || typeof orchestration.runTool !== 'function') {
                    throw new Error('当前版本不支持编排工具（宿主未接线）');
                }
                return orchestration.runTool(name, input, ctx);
            },
        ),
        // 任务提醒四工具（tool-action-registry P3 首批）：bundle 工厂落 chat/ai-reminders.js，
        // deps 传工厂内函数引用（persistSessions / syncRemindersUI 是 hoisted function，安全）
        createReminderToolHandlers({aiNowId, persistSessions, syncRemindersUI}),
        // 只读工具七件（AP-15a）：list_dir / read_file / code_outline / read_image / read_video /
        // search_text / glob，执行体在 tools/bundles/read-bundle.ts。deps 一律惰性箭头（多数是
        // 闭包里靠后的 const）；code_outline 的 maintain 模式仍走原写审批链，语义未变。
        // 一律 (...args) 透传：固定参数箭头会静默丢实参（审查实测两处 P0——
        // formatOutlineText 丢 opts 导致分页/过滤失效、resolveScanRoot 丢 {allowFile:true}
        // 导致 search_text 搜不了单文件），两侧签名变化时不会有任何报错。
        createReadToolHandlers({
            aiRelPath: (...args: any[]) => aiRelPath(...args),
            applyWorkspaceWrite: (...args: any[]) => applyWorkspaceWrite(...args),
            assertNotCognitionPath: (...args: any[]) => assertNotCognitionPath(...args),
            backend: backend,
            currentScopeOf: (...args: any[]) => currentScopeOf(...args),
            entryOf: (...args: any[]) => entryOf(...args),
            formatOutlineText: (...args: any[]) => formatOutlineText(...args),
            gateWebTarget: (...args: any[]) => gateWebTarget(...args),
            imageLimits: imageLimits,
            queueSessionImage: (...args: any[]) => queueSessionImage(...args),
            readTextFile: (...args: any[]) => readTextFile(...args),
            redactToolText: (...args: any[]) => redactToolText(...args),
            resolveReadPathWithApproval: (...args: any[]) => resolveReadPathWithApproval(...args),
            resolveScanRoot: (...args: any[]) => resolveScanRoot(...args),
            resolveWritePath: (...args: any[]) => resolveWritePath(...args),
            sessionScopeRoot: (...args: any[]) => sessionScopeRoot(...args),
            videoCapableOf: (...args: any[]) => videoCapableOf(...args),
            wipeguardRef: (...args: any[]) => wipeguardRef(...args),
        } as any),
        // 记忆 / 偏好 / 技能 / 通知 / 工作日志 / 会话检索六族（AP-15b）：执行体在
        // tools/bundles/memory-bundle.ts。这一族按「case 的闭包依赖面」选出来的——14 个工具
        // 只依赖 1~5 个宿主符号，而 app_control（18）/ background_command（17）那类属密集
        // 共享执行体，仍留主文件。deps 一律惰性箭头（多数是闭包里靠后的函数）。
        // 偏好写入走 mutatePreferences：模块拿不到 config 对象，无法绕过落盘与重绘链路。
        createMemoryToolHandlers({
            backend: backend,
            fs: {
                memoryDirOf: (...args: any[]) => resolveMemoryDir(...args),
                readText: (...args: any[]) => readTextFile(...args),
            },
            session: {
                byId: (...args: any[]) => sessionById(...args),
                scopeRoot: (...args: any[]) => sessionScopeRoot(...args),
                projectRoot: (...args: any[]) => aiProjectRoot(...args),
                historyQuery: (...args: any[]) => runSessionHistoryQuery(...args),
            },
            skills: {
                list: (...args: any[]) => listSkillsRaw(...args),
            },
            prefs: {
                list: () => prefsList(),
                worklogEnabled: () => prefsWorklogEnabled(),
                // 写必须经这里：宿主在回调里改列表，再统一落盘 + 重绘设置页。
                // 模块拿不到 config 对象，所以绕不过这条链路。
                mutate: (mutator: any) => prefsMutate(mutator),
            },
            addMessage: (...args: any[]) => addMessage(...args),
            memoryNoRootText: memoryNoRootText,
        } as any),
        // 内置浏览器族 16 个工具 + 后台隐藏式只读浏览器（hidden_browser_read，AP-15c）：
        // 执行体在 tools/bundles/browser-bundle.ts。页面动作闸（站点授权 / 接管态）与
        // browser_evaluate 的审批链原样保留，模块只编排；ctx.session 的标签页身份与截图追加是
        // 工具语义（改传入的 ctx，不是宿主闭包）。hidden_browser_read 的目标域名闸与 web_fetch
        // 同源（项目规则 deny 照样拦住，ask 照样弹审批）。
        createBrowserToolHandlers({
            backend: backend,
            tabs: {
                ensure: (...args: any[]) => ensureBrowserTab(...args),
                host: browserHost,
            },
            gate: {
                act: (...args: any[]) => browserActGate(...args),
                backgroundAccess: (...args: any[]) => browserBackgroundAccess(...args),
                scopeOf: (...args: any[]) => currentScopeOf(...args),
                webTarget: (...args: any[]) => gateWebTarget(...args),
                webRule: (...args: any[]) => gateWebRule(...args),
            },
            approval: {
                request: (...args: any[]) => requestActionApproval(...args),
                readPath: (...args: any[]) => resolveReadPathWithApproval(...args),
            },
            persistSessions: () => persistSessions(),
            runHostAppAction: runHostAppAction,
            // 类型已在 BrowserBundleDeps 上约束；这里不写字符串字面量联合——工具注册表守卫会把
            // 构造块里的单引号串当注册键（'start' / 'end' 会变成幽灵键）。
            queueImage: (session:any, image:any) => queueSessionImage(session, image),
            onHiddenBrowserActivity: (phase: any) => notifyHiddenBrowserActivity(phase),
        }),
        // 计时器与定时任务 7 个工具（AP-15d）：执行体在 tools/bundles/timer-bundle.ts。
        // 正计时停止的抑制表由 createCountupStopSuppressor() 持有，与 handleTimerEvent 共享同一实例
        // （原先它是闭包里的裸 Set，工具侧写、事件侧读，属跨节状态）。
        createTimerToolHandlers({
            backend: backend,
            timer: mods.timer(),
            session: {
                current: () => currentSession(),
                titleById: (...args: any[]) => sessionTitleById(...args),
            },
            ui: {
                flash: (...args: any[]) => flash(...args),
                renderSchedules: () => renderScheduleSettings(),
            },
            stopSuppressor: countupStopSuppressor,
        } as any),
        // T1：认知索引三工具（只读/只写索引，无预载依赖）。deps 一律 (...args) 透传，
        // 理由同 read-bundle：固定参数箭头会静默丢实参。
        createCognitionToolHandlers({
            cognitionToolGate: () => cognitionToolGate(),
            cognitionWorkspace,
            cognitionCall: (...args: any[]) => cognitionCall(...args),
            cognition: {
                baseFor: (...args: any[]) => mods.cognition().baseFor(...args),
                noteRead: (...args: any[]) => mods.cognition().noteRead(...args),
                noteEditSuccess: (...args: any[]) => mods.cognition().noteEditSuccess(...args),
            },
            stringList: (...args: any[]) => stringList(...args),
        }),
        // T1：环境变量两工具（取快照 → 走审批 → 写回，值不入对话）。
        createEnvToolHandlers({
            listEnvVarsForAI: () => listEnvVarsForAI(),
            requestEnvCreation: (...args: any[]) => requestEnvCreation(...args),
            backend: backend,
        }),
        // T1：todo_write（只改本会话 todos + 重画）。
        createTodoToolHandlers({
            todos: mods.todos(),
            session: {
                persist: () => persistSessions(),
                current: () => currentSession(),
            },
            view: {
                isOpen: () => isOpen(),
                render: () => renderTodos(),
            },
        }),
        // T2：文件写路径三工具（write/edit/delete）。共用的「解析→校验→diff→落盘」链路
        // 全在 applyWorkspaceWrite / applyDelete 里，本 bundle 只做前置与参数组装。
        createFileWriteToolHandlers({
            fs: {
                resolveWritePath: (...args: any[]) => resolveWritePath(...args),
                relPath: (...args: any[]) => aiRelPath(...args),
                writeLimit: AI_WRITE_LIMIT,
                readOptional: (...args: any[]) => readOptionalText(...args),
                scopeRoot: (...args: any[]) => sessionScopeRoot(...args),
            },
            wipeguard: () => wipeguardRef(),
            ops: {
                applyWrite: (...args: any[]) => applyWorkspaceWrite(...args),
                applyDelete: (...args: any[]) => applyDelete(...args),
                resolveDeleteEntry: (...args: any[]) => resolveDeleteEntry(...args),
                deletePathsLimit: AI_DELETE_PATHS_LIMIT,
            },
        }),
        // T3-1：命令查询与停止（只读状态 / 停作业，无审批分支）。后台作业的四张表由
        // agent/ai-bg-jobs.ts 持有（B25），这里只调它的窄方法——归属校验与游标必须和事件侧
        // 是同一份，所以不能自己存一份。
        createCommandToolHandlers({
            ui: uiPort,
            backend: backend,
            jobs: {
                ownerOf: (id: string) => mods.subagents().bgJobEntryOf(id),
                rootSessionIdOf: (...args: any[]) => rootSessionIdOf(...args),
                readCursor: (id: string) => mods.subagents().bgJobCursorOf(id),
                writeCursor: (id: string, cursor: number) => { mods.subagents().setBgJobCursor(id, cursor); },
                register: (id: string, entry: any) => { mods.subagents().registerBgJob(id, entry); },
            },
            bgLive: {
                syncCard: (...args: any[]) => syncBgCardState(...args),
                append: (...args: any[]) => bgLiveAppend(...args),
                finish: (...args: any[]) => bgLiveFinish(...args),
                notifyActivity: () => notifyBackgroundActivity(),
                output: commandOutput,
            },
            sandbox: {
                cwdOf: (...args: any[]) => commandCwdOf(...args),
                scopeRoot: (...args: any[]) => sessionScopeRoot(...args),
                policy: (...args: any[]) => subSandboxPolicy(...args),
            },
            approval: {
                projectRules: (...args: any[]) => ensureProjectRules(...args),
                // run_command 的 approve 端口接 approval/command-run-gate.ts（安全路径）：只搬接线
                approve: (...args: any[]) => approveCommandForRun(...args),
                halted: (...args: any[]) => toolHalted(...args),
                persistMutation: (...args: any[]) => persistApprovalMutation(...args),
            },
            wipeguard: () => wipeguardRef(),
            refreshToolWrap: (...args: any[]) => refreshToolWrap(...args),
            shell: {
                timeoutMaxMs: AI_SHELL_TIMEOUT_MAX_MS,
                timeoutDefaultMs: AI_SHELL_TIMEOUT_DEFAULT_MS,
                nextRunSeq: () => nextShellRunSeq(),
                terminalHostOf: () => terminalHostOf(),
            },
        } as any),
        // T4：计划模式与交互工具（提问 / 切计划模式 / 交计划 / 申请桌面控制 / 开启聊天会话的工作工具）。
        // submit_plan 写 session.activePlan（审批卡 / 落盘 / 回注 / 角标都读它）。
        createPlanToolHandlers({
            session: {
                byId: (...args: any[]) => sessionById(...args),
                current: () => currentSession(),
                persist: () => persistSessions(),
                scopeOf: (...args: any[]) => currentScopeOf(...args),
            },
            // work_tools 在完全权限档的确认卡（其余档位直接进入，动作仍逐个审批）
            approval: {
                request: (...args: any[]) => requestActionApproval(...args),
            },
            ask: {
                sub: (...args: any[]) => mods.subagents().runSubAskQuestion(...args),
                user: (...args: any[]) => runAskQuestion(...args),
                userAsync: (...args: any[]) => runAskQuestionAsync(...args),
                cancelAsync: (...args: any[]) => cancelAsyncQuestion(...args),
            },
            planMode: {
                set: (...args: any[]) => setPlanMode(...args),
            },
            view: {
                isOpen: () => isOpen(),
                renderMessages: (...args: any[]) => renderMessages(...args),
            },
            desktop: {
                mod: mods.desktop(),
                release: (...args: any[]) => releaseDesktopControl(...args),
                inputGuard: () => desktopInputGuard(),
                refreshAvailability: () => refreshDesktopAvailability(),
                availability: DESKTOP_AVAILABILITY,
            },
        } as any),
        // T5：app_control（单块最大的一支）。判定顺序即策略，搬动时一行没改。
        createAppControlToolHandlers({
            appControlOn: () => appControlOn(),
            host: {
                lightWindows: functions.lightWindows,
                run: (...args: any[]) => runHostAppAction(...args),
                names: () => hostAppActions(),
                releaseBrowserActions: async(id:string) => {
                    if (backend.BrowserConfigureActions) await backend.BrowserConfigureActions(id,false,false);
                },
            },
            reports: {
                insight: mods.insight(),
                health: mods.health(),
                permissions: mods.permissionsReport(),
            },
            permissions: {
                projectRules: (...args: any[]) => ensureProjectRules(...args),
                scopeOf: (...args: any[]) => currentScopeOf(...args),
                requestAction: (...args: any[]) => requestActionApproval(...args),
                readPath: (...args: any[]) => resolveReadPathWithApproval(...args),
            },
            mcpConfig: {
                actions: mcpConfigActions,
                run: (...args: any[]) => runMcpConfigAction(...args),
            },
            requestDesktopControl: (...args: any[]) => runRequestDesktopControl(...args),
            requestBridgeMailbox: (...args: any[]) => runRequestBridgeMailbox(...args),
            persistSessions: () => persistSessions(),
            entryOf: (...args: any[]) => entryOf(...args),
            images: {
                limits: () => imageLimits(),
                maxBase64: AI_IMAGE_MAX_BASE64,
                preparePayload: (...args: any[]) => prepareImagePayload(...args),
                queueToSession: (...args: any[]) => queueSessionImage(...args),
            },
        }),
        // B9：外部能力来源五工具（web_search / web_fetch / ocr / text_to_speech / transcribe_audio），
        // 原先是 executeToolInner 的存量 switch case。**配置预载由各 handler 首行 self-serve**：
        // 注册表查表发生在主文件那段 `loadExternalToolsConfig()` 之前（插桩顺序是硬规则，不许动），
        // 所以搬进注册表就必须把这步跟着搬，否则模式判定读到默认值——用户关掉的通道静默照跑。
        createExternalServiceToolHandlers({
            backend: backend,
            loadConfig: () => loadExternalConfig(),
            config: () => externalConfig(),
            capabilityChain: (...args: any[]) => capabilityChain(...args),
            approveCapabilityChain: (...args: any[]) => approveCapabilityChain(...args),
            invokeBackend: (...args: any[]) => invokeBackend(...args),
            fileNameOf: (...args: any[]) => fileNameOf(...args),
            gateWebTarget: (...args: any[]) => gateWebTarget(...args),
            resolveReadPathWithApproval: (...args: any[]) => resolveReadPathWithApproval(...args),
            sessionScopeRoot: (...args: any[]) => sessionScopeRoot(...args),
        } as any),
        // B9：spawn_agent（后台 / 阻塞两条派单路径）。派单口从子代理模块取活引用——
        // 它构造在本工厂之后，惰性取值。
        createSpawnToolHandlers({
            start: (...args: any[]) => mods.subagents().startSubAgent(...args),
            run: (...args: any[]) => mods.subagents().runSubAgent(...args),
        } as any),
        // B9：原 switch 尾部的单委托（生图 / 视频 / 查作业在 gen-bundle.ts；补丁与隔离区一行
        // 转发，用 forwardEntries 收编）。执行体本来就在各自模块里，不再占主文件 switch 的位置。
        createGenToolHandlers({gen: mods.gen()}),
        forwardEntries(['propose_patch'], (name, input, ctx) => mods.patch().execute(input, ctx)),
        forwardEntries(['worktree_manage'], (name, input, ctx) => mods.worktree().manageTool(ctx, input)),
        createAdvisorToolHandlers({advisorAvailable: host.advisorAvailable, consultAdvisor: host.consultAdvisor}),
    ]);
    // B11：读授权链与 MCP 配置动作随域返回——主文件的存量调用点（resolveScanRoot / ocr /
    // 转写等）经解构引用同名符号，无需改动。
    return {toolRegistry, resolveReadPathWithApproval, runMcpConfigAction, attachDesktopScreenshot};
}

// ── 工具卡 / 审批卡渲染 ────────────────────────────────────────────────────────
//
// 构造点必须在 subagentsMod 之后：subAgentTranscripts 是子代理模块持有的 Map（不是函数），
// 不能像别的跨域依赖那样用惰性箭头兜。原装配里其余「本模块之后才构造」的依赖一律惰性转发。
export type ToolCardsPorts = {
    uiPort: any;
    backend: any;
    mod: {
        genJobs: any;
        subagents: any;
        takeover: () => any;
    };
    host: {
        copyText: (...args: any[]) => void;
        flash: (text: string, error?: boolean) => void;
        renderMarkdown: (...args: any[]) => any;
        renderMermaidBlocks: (...args: any[]) => any;
        openExternal: (...args: any[]) => void;
        openTargets: (...args: any[]) => void;
        openWidgetFullscreen: (...args: any[]) => void;
        openModelPreview?: ((...args: any[]) => any) | null;
        openPlan: (...args: any[]) => any;
        /** 对话区异步提问卡点「回答」：把待答提问送回接管区。 */
        openAsyncAsk: (...args: any[]) => any;
        settings: any;
        getScopeRoot: (...args: any[]) => string;
        currentSession: () => any;
        currentScopeOf: (...args: any[]) => any;
        persistSessions: () => void;
        renderMessages: (...args: any[]) => any;
        submitText: (...args: any[]) => void;
        streamOf: (...args: any[]) => any;
        updateScopeUI: (...args: any[]) => void;
        addCommandApprovalRule: (...args: any[]) => void;
        appendActions: (...args: any[]) => void;
        renderPatchApprovalBody: (...args: any[]) => any;
        renderPendingApprovalPlaceholder: (...args: any[]) => any;
        renderThinkBody: (...args: any[]) => any;
        aiThinkKey: (...args: any[]) => string;
        aiThinkLabel: (...args: any[]) => string;
        resolveAIImages: (...args: any[]) => any;
        enhanceAIFileRefs: (...args: any[]) => any;
        toggleThink: (...args: any[]) => void;
        toolArgsSummary: (...args: any[]) => string;
        toolStateText: (...args: any[]) => string;
        approvalTraceNote: (...args: any[]) => string;
        renderMessageQueue: (...args: any[]) => any;
        readOptionalText: (...args: any[]) => any;
        computeLineDiff: (...args: any[]) => any;
        thinkFoldState: Map<string, any>;
        setDismissedPlanApproval: (value: boolean) => void;
        assistantName: (...args: any[]) => string;
        sessionScopeRoot: (...args: any[]) => string;
    };
};

// ===== 工具卡模块工厂（createToolCardsModule） =====
export function createToolCardsModule(ports: ToolCardsPorts) {
    const {uiPort, backend, mod, host} = ports;
    const {
        copyText, flash, renderMarkdown, renderMermaidBlocks, openExternal, openTargets,
        openWidgetFullscreen, openPlan, openAsyncAsk, openModelPreview, settings, getScopeRoot, currentSession, currentScopeOf,
        persistSessions, renderMessages, submitText, streamOf, updateScopeUI,
        addCommandApprovalRule, appendActions, renderPatchApprovalBody,
        renderPendingApprovalPlaceholder, renderThinkBody, aiThinkKey, aiThinkLabel,
        resolveAIImages, enhanceAIFileRefs, toggleThink, toolArgsSummary, toolStateText,
        approvalTraceNote, renderMessageQueue, readOptionalText, computeLineDiff,
        thinkFoldState, setDismissedPlanApproval, assistantName, sessionScopeRoot,
    } = host;

    return createAIToolCards({
            ui: uiPort,
        copyText,
        flash,
        backend,
        genStopJob: (jobId: string) => mod.genJobs.stopJob(jobId),
        renderMarkdown,
        renderMermaidBlocks,
        openExternal,
        openTargets,
        openWidgetFullscreen,
        // ```model 围栏卡片的「预览」：内容区标签页开只读 3D 视图（可旋转缩放）
        openModelPreview,
        // submit_plan 工具卡「查看计划」：与接管区同一条落盘 + 打开路径
        openPlan: (...args: any[]) => openPlan(...args),
        // 异步提问卡「回答」：把这条待答提问送回接管区
        openAsyncAsk: (...args: any[]) => openAsyncAsk(...args),
        settings,
        getScopeRoot,
        // 会话根（批次 B）：计划审批卡记命令规则的 cwd 按会话根，不按当前显示的工作区
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        currentSession,
        currentScopeOf,
        persistSessions,
        renderMessages,
        submitText,
        streamOf,
        updateScopeUI,
        addCommandApprovalRule,
        appendActions,
        renderPatchApprovalBody,
        renderPendingApprovalPlaceholder,
        renderThinkBody,
        aiThinkKey,
        aiThinkLabel,
        resolveAIImages,
        enhanceAIFileRefs,
        toggleThink,
        toolArgsSummary,
        toolStateText,
        approvalTraceNote,
        renderMessageQueue,
        updateComposerTakeover: (...args: any[]) => mod.takeover().updateComposerTakeover(...args),
        readOptionalText,
        computeLineDiff,
        thinkFoldState,
        subAgentTranscripts: mod.subagents.subAgentTranscripts,
        setDismissedPlanApproval: (value: boolean) => setDismissedPlanApproval(value),
        // 助手气泡头的角色标签：跟随个性化命名（默认名即「甜澄」），文本产物仍写 'AI'
        assistantName,
    } as any);
}
