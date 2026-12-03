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
import {createAIMcpSettings} from '../tools/ai-mcp-settings.ts';
import {createExternalToolExec} from '../tools/ai-external-tool-exec.ts';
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
import {createAppControlToolHandlers} from '../tools/bundles/app-bundle.ts';
import {createExternalServiceToolHandlers} from '../tools/bundles/external-service-bundle.ts';
import {createGenToolHandlers} from '../tools/bundles/gen-bundle.ts';
import {createSpawnToolHandlers} from '../tools/bundles/spawn-bundle.ts';
import {
    AI_WRITE_LIMIT,
    AI_DELETE_PATHS_LIMIT,
    AI_SHELL_TIMEOUT_MAX_MS,
    AI_SHELL_TIMEOUT_DEFAULT_MS,
    AI_IMAGE_MAX_BASE64,
    aiTextOf,
} from '../core/ai-constants.ts';
import {DESKTOP_AVAILABILITY} from '../tools/ai-desktop-control.ts';
// B11（tools 域函数体迁入）：读授权链与 MCP 配置动作的判定层是安全 / 配置纯函数，
// 直接 import（单一来源，不在端口里转发）；宿主闭包能力（作用域解析 / 已批准读根 /
// 审批登记 / 审计落盘 / mcp 模块）仍走端口。
import {
    appDataAccessVerdict,
    isArtifactPath,
    normalizeReadRoot,
    normalizeReadRoots,
    readRootCoversAny,
    userNamedPath,
} from '../security/ai-read-roots.ts';
import {decidePermission, writeRuleSubject} from '../security/ai-permissions.ts';
import {readRootDirOf} from '../panel/pure-imports.ts';
import {mcpConfigView, mcpServerCommandPreview, mergeMcpServerConfig, planMcpServerDelete} from '../tools/ai-mcp-config.ts';

// ── MCP 客户端 ────────────────────────────────────────────────────────────────
// 必须最早构造：createSessionData 的启动兜底会读 desktopMod.installedCount()，
// 而 desktopMod 的 mcpToolDefs 读口引用 mcpMod（2026-12 TDZ 修复，见 ai-panel.js:938）。
export type McpPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
};

export function createMcpModule(ports: McpPorts) {
    const {backend, flash} = ports;
    // 原装配来自 ai-panel.js（checkJs:false）：flash 一直是多传的键，TS 契约未声明它；
    // 逐字搬迁故保留，键名仍由 ai-panel-deps-contract 守卫核对。
    return createAIMcp({backend, flash} as any);
}

// ── 隔离工作区 ────────────────────────────────────────────────────────────────
export type WorktreePorts = {
    backend: any;
    scope: {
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
        // 根按会话取（批次 B）：模块内所有取根都传 ctx.session，后台会话不会串到当前显示的会话
        getScopeRoot: (session) => getScopeRoot(session),
        currentSession,
        currentScopeOf,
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
        providerHost: (...args: any[]) => any;
    };
    plugin: {toolsMod: any; auth: (...args: any[]) => any};
    desktop: {mod: any};
    deliverAgentNotice: (...args: any[]) => any;
    sessionScopeRoot: (...args: any[]) => string;
    aiPathKey: (...args: any[]) => string;
};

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
        showContextMenu: ui.showContextMenu,
        // 「维护认知索引」项随 aiCognition 开关显隐（settings 为闭包活引用）
        getSettings: ports.getSettings,
        // Git 快捷操作一次性窄豁免：动作发送前给会话打令牌（auto 档常规 git 写命令免逐条审批）
        setGitFlowToken: ports.gitFlowToken,
    });
}

// ── 工作区外读授权链（B11，函数体自 ai-panel.js 迁入；安全路径）─────────────────
//
// 判定层（appDataAccessVerdict / decidePermission / userNamedPath / readRootCoversAny）
// 是安全模块的单一来源，直接 import；宿主闭包能力（路径解析 / 已批准读根 / 审批登记 /
// 审计）走端口。行为测试：frontend/test/ai/security/ai-read-approval.test.mjs。
export type ReadApprovalPorts = {
    currentScopeOf: (session: any) => any;
    sessionById: (id: any) => any;
    /** 工作区作用域路径解析（越界抛 {outOfWorkspace:true, absPath}）。 */
    aiResolveScopePath: (value: any, session: any) => string;
    /** 应用数据根（宿主缓存的 Promise，见 ai-panel.js 的 getAIAppDir）。 */
    getAIAppDir: () => Promise<string>;
    /** config.approvedReadRoots 的活引用（审批卡「总是」记住的读根）。 */
    approvedReadRoots: () => any;
    /** 审批卡登记（宿主 pending 链路的唯一入口）。 */
    registerPendingApproval: (...args: any[]) => any;
    ensureProjectRules: (...args: any[]) => any;
    logPermission: (...args: any[]) => void;
};

/** 读授权链成品。故意放宽为 rest 形态：bundle 接线一律 `(...args)` 展开透传
 * （deps-contract 第二层守卫的硬规则），固定参数签名会让展开调用报 TS2556。 */
export type ReadApprovalResolver = {
    resolveReadPathWithApproval: (...args: any[]) => Promise<any>;
};

export function createReadApprovalResolver(ports: ReadApprovalPorts): ReadApprovalResolver {
    const {currentScopeOf, sessionById, aiResolveScopePath, getAIAppDir, approvedReadRoots,
        registerPendingApproval, ensureProjectRules, logPermission} = ports;

    function readRootsOf(session: any) {
        return normalizeReadRoots(session && session.readRoots);
    }

    // 工作区外读取的授权链（各读类工具共用）。按「谁想读」分流：
    // ⓪ 应用数据目录按档位分流（appDataAccessVerdict，2026-11-29 作者裁定）：full 放行
    //    （命令通道本就能读，硬拒只是纸面约束）；read 硬拒（只读档没有命令通道，这是唯一
    //    防线，连审批卡都不给）；edit/auto 强制弹审批卡交用户审核（auto 本会静默放行，
    //    这里拦下转成 ask）。产物/沙盒子树不敏感，照常走。
    // ① 用户点名（含子代理回查父会话）直接读——审批只区分「谁想读」；
    // ② 已批准读根（会话 readRoots / config.approvedReadRoots / 项目规则 Read(...)）直接读；
    // ③ auto 档直接读（契约即非风险自主执行，命令通道本就绕行）；read/edit 档弹审批卡；
    // ④ 子代理永不弹卡（接管卡按 currentSession 匹配，子会话不可达会永久悬挂），指引报回主代理。
    // 留痕口径：点名/已批准的例行读不记审计，只记「模型起意」的放行（auto / 项目规则）与全部拒绝。
    // opts.scanRoot：扫描类工具（search_text / glob）的目录起点——多挡一层「起点包含应用数据目录」，
    // 且审批「记住」的粒度是目录本身（单文件读取记父目录）。
    async function resolveReadPathWithApproval(ctx: any, toolName: string, inputPath: any, opts?: any) {
        const session = ctx && ctx.session;
        const scope = currentScopeOf(session);
        let abs = '';
        let inScope = false;
        try {
            abs = aiResolveScopePath(inputPath, session);
            inScope = true;
        } catch (e) {
            const err = e as any;
            if (!err || !err.outOfWorkspace) throw e;
            abs = err.absPath;
        }
        const appDir = await getAIAppDir();
        // 应用数据目录档位裁决必须先于「在范围内」提前返回：full 档下 appdata 路径
        // inScope=true，read 档下若工作区恰好是 appdata 的祖先也会 inScope=true，漏了顺序就绕开。
        const verdict = appDataAccessVerdict(scope, abs, appDir, 'read', opts);
        if (verdict.verdict === 'deny') return {ok: false, message: verdict.reason};
        // 产物子树是宿主给模型自己落盘的区域（appdata/ai-artifacts）：读它不需要
        // 工作区授权——路径天然在工作区外，走审批只会打断「读回上下文指针」这件事。
        if (verdict.verdict === 'pass' && isArtifactPath(abs, appDir)) return {ok: true, path: abs};
        if (verdict.verdict === 'pass' && inScope) return {ok: true, path: abs};
        // 走到这里：verdict=ask（appdata 敏感路径，edit/auto 档），或普通工作区外路径。
        const isAppDataAsk = verdict.verdict === 'ask';
        const parent = session && session.parentSessionId ? sessionById(session.parentSessionId) : null;
        const named = userNamedPath(session, abs) || (parent ? userNamedPath(parent, abs) : false);
        const covered = readRootCoversAny(readRootsOf(session), abs) ||
            (parent ? readRootCoversAny(readRootsOf(parent), abs) : false) ||
            readRootCoversAny(approvedReadRoots(), abs);
        let decision = decidePermission({
            scope,
            kind: 'read',
            rules: await ensureProjectRules(false),
            subject: writeRuleSubject(abs),
            // appdata 敏感路径：文本点名（named）不算授权——模型复述路径就能绕过审批卡；
            // 只认用户通过审批卡记住的读根 / 项目 allow 规则（covered），那是真正审核过的。
            sessionAllow: isAppDataAsk ? covered : (named || covered),
        });
        // appdata 敏感路径：auto 档的静默放行（source=auto）强制转 ask，交用户审核。
        // session（已记住读根）/ project（显式 allow 规则）的放行予以保留，尊重用户显式授权。
        if (isAppDataAsk && decision.decision === 'allow' && decision.source === 'auto') {
            decision = {decision: 'ask', source: 'appdata', rule: ''};
        }
        if (decision.decision === 'deny') {
            logPermission('read', abs, 'deny', decision.source, decision.rule);
            return {ok: false, message: '项目权限规则禁止读取该路径（' + decision.rule + '）。'};
        }
        if (decision.decision === 'allow') {
            if (!named && !covered) logPermission('read', abs, 'allow', decision.source, decision.rule);
            return {ok: true, path: abs};
        }
        if (session && session.parentSessionId) {
            return {ok: false, message: '该路径在工作区外且未获授权（权限档 ' + scope +
                '）。子代理不弹审批卡：请通过 agent_send 向主代理说明需要读取的目录，' +
                '由主代理发起授权；获准后重试本读取。'};
        }
        const answer = await requestReadApproval(ctx, toolName, abs, opts,
            isAppDataAsk ? (verdict.reason || '') : '');
        if (!answer || !answer.approved) {
            return {ok: false, message: '用户未授权读取工作区外路径：' + abs +
                '。不要重复尝试该路径；如确有必要，向用户说明需要读取该目录并等待其授权。'};
        }
        return {ok: true, path: abs};
    }

    function requestReadApproval(ctx: any, toolName: string, abs: string, opts: any, sensitiveHint: string) {
        const session = ctx && ctx.session;
        const toolMessage = ctx && ctx.toolMessage;
        if (!session || !toolMessage) return Promise.resolve({approved: false});
        const approval = {
            state: 'pending',
            kind: 'read',
            tool: toolName || 'read_file',
            path: abs,
            relPath: abs,
            // 扫描类工具的授权对象就是目录本身，记住它；单文件读取记住父目录。
            // 应用数据目录敏感卡例外：rootDir 设为文件自身——父目录就是 appdata 根，
            // 若按父目录记住，一次单文件批准会把整个 appdata 子树（含所有密钥/会话）放行。
            rootDir: sensitiveHint ? normalizeReadRoot(abs)
                : (opts && opts.scanRoot ? normalizeReadRoot(abs) : readRootDirOf(abs)),
            isDir: !!(opts && opts.scanRoot),
            remember: '',
            // 应用数据目录审批卡带敏感提示，让用户看清批准的是密钥/会话数据目录
            ...(sensitiveHint ? {sensitiveHint} : {}),
        };
        // scanRoot 只是「授权粒度记目录本身」；动词按工具名取——递归 list_dir 也走 scanRoot，
        // 但它不是搜索（此前会误弹「想搜索工作区外…」）
        const verb = toolName === 'list_dir' ? '列目录' : (opts && opts.scanRoot ? '搜索' : '读取');
        const hint = sensitiveHint ? '（' + sensitiveHint + '）' : '工作区外';
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · 想' + verb + hint + ' ' + abs + '，需要你确认');
    }

    return {resolveReadPathWithApproval};
}

// ── MCP 配置动作分发（B11，函数体自 ai-panel.js 迁入）──────────────────────────
//
// app_control 的 MCP 代配动作（MCP_CONFIG_ACTIONS，常量留在 ai-panel.js——
// ai-app-actions 三方对账按主文件源码取它，经 values 端口传入 app-bundle）。
export type McpConfigRunnerPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
    /** mcp 客户端模块（构造早于本工厂，ai-panel.js 侧先建）：getter 保活。 */
    mcp: () => any;
    /** MCP 设置页模块（原 `if (mcpSettingsMod)` 守卫语义保留：可能为 null）。 */
    mcpSettings: () => any;
    /** externalToolsConfig 是宿主 let 状态（用户改绑定立刻生效）：getter，不拍快照。 */
    externalToolsConfig: () => any;
    requestCommandApproval: (...args: any[]) => any;
};

/** MCP 配置动作成品（rest 形态理由同 ReadApprovalResolver：展开透传接线）。 */
export type McpConfigRunner = {
    runMcpConfigAction: (...args: any[]) => Promise<any>;
};

export function createMcpConfigRunner(ports: McpConfigRunnerPorts): McpConfigRunner {
    const {backend, flash, mcp, mcpSettings, externalToolsConfig, requestCommandApproval} = ports;

    // ---- MCP 配置桥（app_control：get_mcp_servers / set_mcp_server / delete_mcp_server）----
    // 与生图条目同构，但边界更严：env 键可由 AI 登记（值留空）、env 值不可写、
    // enabledTools 永远由用户勾选；新增/修改/删除每次都要用户确认本机命令。
    async function runMcpConfigAction(action: string, params: any, ctx: any) {
        if (action === 'list_mcp_samples') {
            if (typeof backend.MCPSamplesList !== 'function') {
                throw new Error('当前后端版本不支持内置 MCP 示例（请重新构建或更新应用）');
            }
            return {samples: await backend.MCPSamplesList()};
        }
        if (typeof backend.MCPGetConfig !== 'function' || typeof backend.MCPWriteConfig !== 'function') {
            throw new Error('当前后端版本不支持 MCP 配置（请重新构建或更新应用）');
        }
        const current = await backend.MCPGetConfig();
        if (action === 'get_mcp_servers') {
            return mcpConfigView(current, mcp().getState(), externalToolsConfig().mcpBindings);
        }
        const session = ctx && ctx.session;
        if (!session || !ctx.toolMessage) throw new Error('MCP 配置缺少会话上下文，无法请求确认');
        if (session.planMode === true) throw new Error('计划模式不修改 MCP 配置；退出计划模式后再操作');
        if (action === 'install_mcp_sample') {
            if (typeof backend.MCPSamplesList !== 'function' || typeof backend.MCPInstallSample !== 'function') {
                throw new Error('当前后端版本不支持内置 MCP 示例（请重新构建或更新应用）');
            }
            const id = aiTextOf(params.id).trim();
            if (!id) throw new Error('install_mcp_sample 需要 id');
            const list = await backend.MCPSamplesList();
            const sample = (list || []).find((item: any) => item.id === id);
            if (!sample) throw new Error('未知内置示例：' + id);
            if (sample.installed) return {installed: false, note: '该示例已经安装（同名服务器已存在）。'};
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '安装内置 MCP 示例「' + sample.name + '」：\n' + sample.commandPreview +
                    '\n将启用工具 ' + sample.toolName + '（本机执行）。',
                cwd: 'MCP 内置示例',
                tool: 'install_mcp_sample',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未安装示例。' : '用户未允许安装该内置示例。';
            }
            const result = await backend.MCPInstallSample(id);
            Promise.resolve(mcp().refresh()).catch(() => {});
            // 必须走 render()（重读 mcp.json）而非 renderAll()：后者读的是模块内存里的旧 config，
            // 装完新 server 列表不会出现，要重开页面才刷新（用户实测）。
            mcpSettings()?.render();
            flash('AI 已安装内置 MCP 示例「' + sample.name + '」');
            return result;
        }
        if (action === 'set_mcp_server') {
            const source = params.server && typeof params.server === 'object' ? params.server : params;
            const plan = mergeMcpServerConfig(current, source);
            const preview = mcpServerCommandPreview(plan.server);
            const envKeys = Object.keys(plan.server.env || {}).sort();
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: (plan.created ? '新增' : '修改') + ' MCP 服务器「' + plan.name + '」\n' + preview +
                    (envKeys.length ? '\n环境变量键（值由用户填写）：' + envKeys.join(', ') : '') +
                    '\n该命令会在本机执行；工具授权仍需你在设置里勾选。',
                cwd: 'MCP 服务器（本机）',
                tool: 'set_mcp_server',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，MCP 配置未修改。' : '用户未允许修改 MCP 配置。';
            }
            await backend.MCPWriteConfig(plan.config);
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            flash('AI 已' + (plan.created ? '新增' : '修改') + ' MCP 服务器「' + plan.name + '」');
            return {
                ok: true,
                created: plan.created,
                name: plan.name,
                command: plan.server.command,
                argCount: plan.server.args.length,
                envKeys,
                note: '配置已保存。请让用户在 应用页面 → 外部工具 → MCP 服务器 → 该行「工具」里勾选要授权给 AI 的工具（默认全不勾）' +
                    (envKeys.length ? '，并在「编辑」里填写环境变量的值' : '') +
                    (plan.config.enabled === false ? '；MCP 客户端总开关当前是关闭的，需要用户开启' : '') + '。',
            };
        }
        if (action === 'delete_mcp_server') {
            const plan = planMcpServerDelete(current, params.name);
            if (!plan.deleted) return {deleted: false, note: plan.note};
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '删除 MCP 服务器「' + plan.name + '」：' + mcpServerCommandPreview(plan.server) +
                    '\n其进程会停止，配置将被删除。',
                cwd: 'MCP 服务器（本机）',
                tool: 'delete_mcp_server',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未删除。' : '用户未允许删除该 MCP 服务器。';
            }
            await backend.MCPWriteConfig(plan.config);
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            flash('AI 已删除 MCP 服务器「' + plan.name + '」');
            return {deleted: true, name: plan.name};
        }
        throw new Error('未知 MCP 配置动作：' + action);
    }

    return {runMcpConfigAction};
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
        /** 工作区作用域路径解析（读授权链 B11 用，越界抛 outOfWorkspace）。 */
        aiResolveScopePath: (value: any, session: any) => string;
        /** 应用数据根（宿主缓存的 Promise）。 */
        getAIAppDir: () => Promise<string>;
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
        logPermission: (...args: any[]) => void;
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
        cognitionToolGate: () => boolean;
        cognitionWorkspace: () => any;
        cognitionCall: (...args: any[]) => any;
        agentToolHandler: (...args: any[]) => any;
        // 偏好三件：模块拿不到 config 对象，写必须走宿主 mutate（落盘 + 重绘）
        prefsList: () => any[];
        prefsWorklogEnabled: () => boolean;
        prefsMutate: (mutator: (prefs: any[]) => any) => any;
        addMessage: (...args: any[]) => any;
    };
    fs: {
        resolveMemoryDir: (...args: any[]) => string;
        resolveScanRoot: (...args: any[]) => any;
        formatOutlineText: (...args: any[]) => string;
        redactToolText: (...args: any[]) => string;
        gateWebTarget: (...args: any[]) => any;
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
        /** 命令审批卡（MCP 配置动作 B11 用：新增/修改/删除都要用户确认本机命令）。 */
        requestCommandApproval: (...args: any[]) => any;
        /** config.approvedReadRoots 活引用（读授权链 B11 用）。 */
        approvedReadRoots: () => any;
        /** 审批卡登记（读授权链 B11 用）。 */
        registerPendingApproval: (...args: any[]) => any;
        requestEnvCreation: (...args: any[]) => any;
        runAskQuestion: (...args: any[]) => any;
    };
    actions: {
        runHostAppAction: (...args: any[]) => any;
        hostAppActions: () => any;
        appControlOn: () => boolean;
        runRequestDesktopControl: (...args: any[]) => any;
        /**
         * 外部能力来源（B9 收编五工具的端口）：模式判定 / 服务商主机 / 配置活引用 / 预载 /
         * 本地 MCP 转发 / 两条审批口。config 是 `let`，必须传 getter（用户的开关立刻生效）。
         */
        externalModeOf: (...args: any[]) => any;
        externalProviderHost: (...args: any[]) => any;
        externalConfig: () => any;
        loadExternalConfig: () => Promise<any>;
        invokeExternalMcp: (...args: any[]) => any;
        approveProviderUpload: (...args: any[]) => any;
        approveExternalWrite: (...args: any[]) => any;
    };
    /** MCP 相关宿主件（B11）：模块与 let 状态一律 getter 保活。 */
    mcp: {
        mod: () => any;
        settings: () => any;
        externalConfig: () => any;
    };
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
};

export type ToolsDomain = {
    toolRegistry: any;
    /** 工作区外读授权链（B11 自主文件迁入；主文件的 resolveScanRoot / ocr / 转写等调用点经解构引用）。rest 形态同 ReadApprovalResolver。 */
    resolveReadPathWithApproval: (...args: any[]) => Promise<any>;
    /** MCP 配置动作分发（app_control 代配；app-bundle 经注册表消费，主文件不再直连）。rest 形态同 McpConfigRunner。 */
    runMcpConfigAction: (...args: any[]) => Promise<any>;
};

export function createToolsDomain(ports: ToolsPorts): ToolsDomain {
    // 逐字透传的宿主别名：bundles 数组下方保持搬迁前的原文（注册顺序一字不动）。
    const {backend, uiPort, ui, host, fs, approval, actions, mods, values, mcp} = ports;
    const {renderMessages, renderTodos, renderScheduleSettings, refreshToolWrap, flash, isOpen} = ui;
    const {
        persistSessions, currentSession, sessionById, sessionScopeRoot, currentScopeOf, entryOf,
        wipeguardRef, aiRelPath, aiProjectRoot, aiResolveScopePath, getAIAppDir, readTextFile,
        readOptionalText, assertNotCognitionPath, resolveWritePath, applyWorkspaceWrite, applyDelete,
        resolveDeleteEntry, sessionTitleById, stringList, aiNowId, syncRemindersUI, logPermission,
        toolHalted, persistApprovalMutation, listSkillsRaw, runSessionHistoryQuery,
        listEnvVarsForAI, rootSessionIdOf, syncBgCardState, bgLiveAppend, bgLiveFinish,
        notifyBackgroundActivity, commandOutput, commandCwdOf, subSandboxPolicy, nextShellRunSeq,
        terminalHostOf, setPlanMode, releaseDesktopControl, desktopInputGuard,
        refreshDesktopAvailability, prepareImagePayload, queueSessionImage, ensureBrowserTab,
        browserActGate, cognitionToolGate, cognitionWorkspace, cognitionCall, agentToolHandler,
        prefsList, prefsWorklogEnabled, prefsMutate, addMessage,
    } = host;
    const {resolveMemoryDir, resolveScanRoot, formatOutlineText, redactToolText, gateWebTarget,
        videoCapableOf, imageLimits, fileNameOf} = fs;
    const {ensureProjectRules, approveCommandForRun, requestActionApproval, requestCommandApproval,
        approvedReadRoots, registerPendingApproval, requestEnvCreation, runAskQuestion} = approval;
    // runMcpConfigAction 不在这里取：B11 已把它的执行体搬进本工厂（mcpConfigRunner），
    // 下方 `const {runMcpConfigAction} = mcpConfigRunner;` 提供同名绑定。
    const {runHostAppAction, hostAppActions, appControlOn, runRequestDesktopControl,
        externalModeOf, externalProviderHost, externalConfig,
        loadExternalConfig, invokeExternalMcp, approveProviderUpload, approveExternalWrite} = actions;
    const {browserHost, memoryNoRootText, mcpConfigActions, countupStopSuppressor} = values;

    // B11：读授权链与 MCP 配置动作的执行体在本工厂内（原 ai-panel.js 闭包函数迁入，
    // 函数体逐字保持；宿主符号经端口，见 createReadApprovalResolver / createMcpConfigRunner）。
    const readApproval = createReadApprovalResolver({
        currentScopeOf, sessionById, aiResolveScopePath, getAIAppDir, approvedReadRoots,
        registerPendingApproval, ensureProjectRules, logPermission,
    });
    const {resolveReadPathWithApproval} = readApproval;
    const mcpConfigRunner = createMcpConfigRunner({
        backend, flash,
        mcp: () => mcp.mod(),
        mcpSettings: () => mcp.settings(),
        externalToolsConfig: () => mcp.externalConfig(),
        requestCommandApproval,
    });
    const {runMcpConfigAction} = mcpConfigRunner;

    // 工具执行注册表（tool-action-registry P1）：薄分发工具查表直达，case 热区停止生长。
    // 新工具默认落域模块 bundle 后并入此处数组；switch case 仅用于存量工具。
    // 原 switch 尾部两组薄分发（会话消息化 7 标签 → agentToolHandler、编排 4 标签 →
    // orchestration.runTool）迁出于此，各自 case 内的守卫随迁进 run 闭包，异常语义逐字保持。
    const toolRegistry = createAIToolRegistry([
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
        // 一律 (...args) 透传：固定参数箭头会静默丢实参（2026-12-01 审查实测两处 P0——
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
        // 内置浏览器族 16 个工具（AP-15c）：执行体在 tools/bundles/browser-bundle.ts。
        // 页面动作闸（站点授权 / 接管态）与 browser_evaluate 的审批链原样保留，模块只编排；
        // ctx.session 的标签页身份与截图追加是工具语义（改传入的 ctx，不是宿主闭包）。
        createBrowserToolHandlers({
            backend: backend,
            tabs: {
                ensure: (...args: any[]) => ensureBrowserTab(...args),
                host: browserHost,
            },
            gate: {
                act: (...args: any[]) => browserActGate(...args),
                scopeOf: (...args: any[]) => currentScopeOf(...args),
            },
            approval: {
                request: (...args: any[]) => requestActionApproval(...args),
                readPath: (...args: any[]) => resolveReadPathWithApproval(...args),
            },
            persistSessions: () => persistSessions(),
            runHostAppAction: runHostAppAction,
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
            cognitionWorkspace: () => cognitionWorkspace(),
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
        // T3-1：命令查询与停止（只读状态 / 停作业，无审批分支）。后台作业四张表由
        // createAISubagents 自持，这里取活引用——归属校验与游标必须和事件侧是同一份。
        createCommandToolHandlers({
            ui: uiPort,
            backend: backend,
            jobs: {
                ownerOf: (id: string) => mods.subagents().bgJobIndexRef().get(id),
                rootSessionIdOf: (...args: any[]) => rootSessionIdOf(...args),
                readCursor: (id: string) => mods.subagents().bgJobCursorsRef().get(id) || 0,
                writeCursor: (id: string, cursor: number) => { mods.subagents().bgJobCursorsRef().set(id, cursor); },
                register: (id: string, entry: any) => { mods.subagents().bgJobIndexRef().set(id, entry); },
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
        // T4：计划模式与交互四工具（提问 / 切计划模式 / 交计划 / 申请桌面控制）。
        // submit_plan 写 session.activePlan（审批卡 / 落盘 / 回注 / 角标都读它）。
        createPlanToolHandlers({
            session: {
                byId: (...args: any[]) => sessionById(...args),
                current: () => currentSession(),
                persist: () => persistSessions(),
                scopeOf: (...args: any[]) => currentScopeOf(...args),
            },
            ask: {
                sub: (...args: any[]) => mods.subagents().runSubAskQuestion(...args),
                user: (...args: any[]) => runAskQuestion(...args),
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
                run: (...args: any[]) => runHostAppAction(...args),
                names: () => hostAppActions(),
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
            modeOf: (...args: any[]) => externalModeOf(...args),
            providerHost: (...args: any[]) => externalProviderHost(...args),
            fileNameOf: (...args: any[]) => fileNameOf(...args),
            gateWebTarget: (...args: any[]) => gateWebTarget(...args),
            resolveReadPathWithApproval: (...args: any[]) => resolveReadPathWithApproval(...args),
            sessionScopeRoot: (...args: any[]) => sessionScopeRoot(...args),
            invokeExternalMcp: (...args: any[]) => invokeExternalMcp(...args),
            approveProviderUpload: (...args: any[]) => approveProviderUpload(...args),
            approveExternalWrite: (...args: any[]) => approveExternalWrite(...args),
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
    ]);
    // B11：读授权链与 MCP 配置动作随域返回——主文件的存量调用点（resolveScanRoot / ocr /
    // 转写等）经解构引用同名符号，无需改动。
    return {toolRegistry, resolveReadPathWithApproval, runMcpConfigAction};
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
        openPlan: (...args: any[]) => any;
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

export function createToolCardsModule(ports: ToolCardsPorts) {
    const {uiPort, backend, mod, host} = ports;
    const {
        copyText, flash, renderMarkdown, renderMermaidBlocks, openExternal, openTargets,
        openWidgetFullscreen, openPlan, settings, getScopeRoot, currentSession, currentScopeOf,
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
        // submit_plan 工具卡「查看计划」：与接管区同一条落盘 + 打开路径
        openPlan: (...args: any[]) => openPlan(...args),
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
