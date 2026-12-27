// session-actions-factory.ts：session 域「动作类」模块的组合工厂（组合工厂改造 B4）。
//
// 与 `session-factory.ts`（B3：会话列表 / 导航 / 回退 / 草稿 / 历史）**刻意分开**：两批并行开分支，
// 同文件必冲突；而这八组共享的面很窄（会话事实 + 权限档 + 模型档案 + 提示口），独立成文件不影响内聚。
//
// 承接八组装配（原在 `ai-panel.js` 里逐键写死，约 160 行、散落两处）：
//   导出 / 数据诊断 / 会话自省 / 环境自检 / 三个只读查询 / 会话命令 / 新建命令 / 编排执行会话
//
// 三条分工（改动前先读）：
//   ① 本文件只做**装配**：函数体仍在 `session/*.ts`（及主文件的 hoisted 声明），一行逻辑都没搬。
//   ② 端口按「借来做什么」分组，不按键平铺——平铺 70 个键与「继续在主文件里逐键写死」没有区别，只是换了个文件写。
//      每组都有名字，键数按顶层组算（deps-shape 的口径）。
//   ③ 宿主状态（`config` / `lastBuildAnchor` / 会话列表）一律 getter/setter：工厂里**不留副本**。`ai-session-insight` 的
//      跨会话统计要在「存锚点 → 无锚点组装 → finally 还原」之间来回读写，工厂若缓存了锚点，用户上下文环会永久掉到字符口径
//      （见该模块 estimateOtherSessionTokens）。
//
// 派生在工厂里的四个窄口（不是状态，是同一口径只写一次）：modelRefOf（三处装配同款）/ writeTitle（两处同款）/
// existingGroupsOf（同工作区既有分组）/ usageSnapshot 与 appVersion（原主文件里逐字复制了两份的 backend 能力探测）。
import {createAISessionExport} from '../session/ai-session-export.ts';
import {createAISessionDiagnostics} from '../session/ai-session-diagnostics.ts';
import {createAISessionInsight} from '../session/ai-session-insight.ts';
import {createAIHealthReport} from '../session/ai-health-report.ts';
import {createAISessionQueries} from '../session/ai-session-queries.ts';
import {createAISessionCommands} from '../session/ai-session-commands.ts';
import {createAISessionCreateCommand} from '../session/ai-session-create-command.ts';
import {createAIOrchestrationSessions} from '../session/ai-orchestration-sessions.ts';
import {createCLISessionTarget} from '../session/ai-cli-session-target.ts';

export type SessionActionsPorts = {
    /** 后端绑定（Wails 方法面）：导出 / 诊断 / 用量账本 / 版本号都从它现取。 */
    backend: any;
    /** 宿主界面重绘端口（D 类共享端口 core/ai-ui-port.ts；本域只用到 renderSessionList）。 */
    ui: any;
    /** 用户可见反馈：轻提示 / 顶部提示条 / 先展开面板（诊断要先把面板打开再填内容）。 */
    notices: {
        flash: (text: string, error?: boolean) => void;
        showNote: (text: string, isError?: boolean) => void;
        ensureOpen: () => void;
    };
    /** 对话框基建与剪贴板（会话诊断用；四个是宿主的提升函数，不是兄弟域对象）。 */
    dialogs: {
        node: (tag: string, className: string, text?: string) => any;
        button: (label: string, className: string, onClick: () => void) => any;
        open: (title: string, nodes: any[], buttons: any[]) => void;
        close: () => void;
        copyText: (text: string) => Promise<any>;
    };
    /** 会话事实：全部惰性现取（宿主背后是 let 与 let 上的访问器，快照会过时）。 */
    sessions: {
        list: () => any[];
        current: () => any;
        byId: (id: string) => any;
        activeId: () => string;
        /** 补懒加载会话的正文；成功返回 true。 */
        load: (session: any) => Promise<boolean>;
        messageCount: (session: any) => number;
    };
    /** 会话归属：权限档 / 作用域根 / 工作区路径，以及**归一化**后的比较口径。 */
    scope: {
        of: (session: any) => string;
        root: (session: any) => string;
        /** 归一化 key（不是原始路径）：分组归一按大小写 / 斜杠不敏感比对。 */
        workspaceKey: (session: any) => string;
        workspacePath: (session: any) => string;
        window: () => string;
        /** 权限档唯一写口（B37）：校验 + 落盘 + 通知面板。 */
        write: (session: any, scope: string) => boolean;
    };
    /** 上下文预算与请求体积（自省的「上下文」行 / 「体积」行）。 */
    context: {
        windowOf: (session: any) => any;
        /** 工具定义占用估算（纯函数）。 */
        tools: (session: any) => any;
        estimateCurrent: (...args: any[]) => any;
        /** 组装后的请求体估算（经 estimateApiMessagesContext 侧信道）。 */
        estimateMessages: (...args: any[]) => any;
    };
    /** 请求组装（自省跨会话统计要用「目标会话」的请求体，不能用面板锚点）。 */
    messages: {
        build: (session: any, endIndex: any, systemText: any) => any;
        promptTextOf: (sessionId: string) => string;
    };
    /** 模型档案：会话 → {account, entry} 的两半、显式 ref 校验、pin 与摘要文案。 */
    models: {
        profileOf: (session: any) => any;
        entryOf: (session: any) => any;
        /** 显式 model 的白名单校验（spawn / 新建 / 编排共用）；没点名返回 null。 */
        catalog?: import('../core/ai-config-model.ts').CatalogLookupSource;
        pick: (raw: unknown) => any;
        pin: (session: any, account: any, entry: any) => void;
        label: (account: any, entry: any) => string;
        /** 把 ref 串（`账号id|条目id`）解析成 {account, entry}；失效返回 null。 */
        resolveRef: (ref: string) => any;
    };
    /** 宿主状态读口（config 与存储模式是 let 背后的访问器；anchor 是可变 let，必须成对读写）。 */
    state: {
        config: () => any;
        /**
         * 界面 / 格式设置（`core/format-settings.ts` 那份活对象）。
         * 与 `config` 是**两份不同的东西**：`config` 是 ai-config.json（账号 / 模型 / 压缩阈值），
         * `formatSettings` 是 settings（`aiContextSlim` / 面板宽度 / 主题…）。会话自省的
         * 「实时瘦身」读后者——它曾经误读 `config.aiContextSlim`，那个键不存在，于是恒报「开」。
         */
        formatSettings: () => {aiContextSlim?: boolean};
        storageMode: () => string;
        anchor: {
            get: () => any;
            set: (value: any) => void;
        };
    };
    /** 宿主注入的操作留痕（可选）：返回带 log() 的对象，未注入返回 null。 */
    activity: () => any;
    /** 持久化出口：会话表落盘 + 排一次对话日志写入。 */
    persist: {
        sessions: () => void;
        logSave: (session: any) => void;
    };
    /** 分组面：名字归一（共用 resolveSessionGroupName 的口径）与「应用分组」（内含落盘 + 留痕）。 */
    groups: {
        resolveGroupName: (value: unknown, existing: string[]) => string;
        /** 宿主接的是 setSessionGroup(target, value, 'ai')：actor='ai' 不闪 user 提示。 */
        applyGroup: (target: any, value: string) => void;
    };
    /** 会话表登记（add / remove 按对象身份；背后的注册表是宿主的唯一写入口）。 */
    registry: {
        add: (session: any) => void;
        remove: (session: any) => void;
    };
    /** 起轮 / 停流 / 压缩：查询「忙不忙」与「能不能起」都走这里，口径必须与宿主一致。 */
    turn: {
        /** extra.crossSession：跨会话来源标记，透传到起轮 options（后台新建会话那条路径用）。 */
        start: (session: any, message: string, extra?: any) => Promise<any>;
        stop: (stream: any) => void;
        stream: (sessionId: string) => any;
        /** 该会话是否正在压缩上下文（不是全局压缩）。 */
        compactingOf: (sessionId: string) => any;
        /** 现在能不能自动起一轮（起轮中 / 资源重读中都不算 idle）。 */
        canStart: (sessionId: string) => boolean;
        isIdle: (session: any) => boolean;
        /** 全局是否在压缩（起压缩 + 压缩准备两段都要算）。 */
        isCompacting: () => boolean;
        startCompact: (options: any) => any;
        requestApproval: (...args: any[]) => any;
    };
    /** 建会话与占面板（新建命令的两条支路）。 */
    create: {
        session: (title: any, opts: any, baseSession: any) => any;
        openPanel: () => void;
        newSession: () => void;
        /** 走输入区发消息，返回是否真的发出（busy / no_profile 等返回 false）。
         *  extra.crossSession：跨会话来源标记，透传到起轮 options（渲染层据此画来源标签）。 */
        submit: (message: string, extra?: {crossSession?: any}) => Promise<boolean>;
    };
    /** 两条支路各自的「宿主函数是否就绪」（原实现的 typeof 探测，语义等同）。 */
    readiness: {
        focus: () => boolean;
        background: () => boolean;
    };
    /**
     * 切到某个会话（宿主 switchSession(id, 'bridge')，它管草稿 / 订阅 / 焦点）。
     * 可选：缺了就是「会话桥不可用」，与原来的 `typeof switchSession !== 'function'` 同义。
     */
    switchTo?: (id: string) => Promise<void>;
    /** MCP 现状与插件加载错误（环境自检只读聚合，不 refresh）。 */
    mcp: {
        state: () => any;
        pluginErrors: () => any[];
    };
    /** 桌面控制（Computer Use）三态：装没装 / 本会话开没开 / 此刻在不在控制。 */
    desktop: {
        installed: () => any;
        enabledOn: (session: any) => boolean;
        activeOn: (session: any) => boolean;
    };
    /** 运行态快照（环境自检的「运行环境」行与会话态）。 */
    runtime: {
        panelOpen: () => boolean;
        /** 面板形态（dock / float）：get_state 的 mode 字段，浮窗折叠会改它，必须活取。 */
        mode: () => string;
        appControlOn: () => boolean;
        queueItems: () => any[];
        pendingCount: () => number;
    };
    /** 编排信息归一（session.orchestration 的形状，纯函数）。 */
    normalizeOrchestration: (value: unknown) => any;
    /** 无头续跑（--resume / --fork-session）需要的宿主能力：忙判定、跨窗租约、新会话骨架。 */
    cliTarget: {
        /** 本窗口是否在生成 / 压缩（不抢在飞的写入）。 */
        isBusy: (id: string) => boolean;
        /** 跨窗口 / 跨进程租约是否被他人持有；探测失败由目标模块按「未占用」继续。 */
        leaseBusy: (id: string) => Promise<boolean>;
        /** 新会话骨架（标题 + 默认字段），分叉时由 forkSettings 覆盖继承项。 */
        createData: (title: string) => any;
    };
    /** 工具卡 ask 的 Markdown 渲染（与自动对话日志共用一份实现）。 */
    appendAskMarkdown: (lines: string[], ask: any) => void;
};

export type SessionActionsDomain = {
    /** 手动导出会话（保存对话框 → 侧车全量归档 → Markdown）。 */
    sessionExport: any;
    /** 会话数据诊断对话框。 */
    diagnostics: any;
    /** app_control 的 get_session_stats 与 compact_session 入口。 */
    insight: any;
    /** app_control 的 get_health。 */
    health: any;
    /** bridgeListSessions / bridgeListSessionsBrief / bridgeListWorkspaces。 */
    queries: any;
    /** bridgeRenameSession / bridgeSetSessionGroup / bridgeSwitchSession。 */
    commands: any;
    /** bridgeNewSession。 */
    createCommand: any;
    /** 编排执行会话的建 / 挂 / 弃 / 起轮 / 批量停。 */
    orchestration: ReturnType<typeof createAIOrchestrationSessions>;
    /** 无头运行的会话落点解析（--resume <id|latest> / --fork-session）。 */
    cliSessionTarget: any;
};

// ===== 会话动作域组合根（createSessionActionsDomain：版本 / 用量 / 活动日志 / 模型引用等依赖装配） =====
export function createSessionActionsDomain(ports: SessionActionsPorts): SessionActionsDomain {
    // 后端能力探测（原主文件里逐字复制了两份）：缺绑定就交回空值，由模块给「不可用」文案。
    const appVersion = () => (ports.backend && typeof ports.backend.GetAppVersion === 'function'
        ? ports.backend.GetAppVersion() : '');
    const usageSnapshot = (range: string) => (ports.backend && typeof ports.backend.AIUsageStatsSnapshot === 'function'
        ? ports.backend.AIUsageStatsSnapshot(range) : null);

    // 操作留痕：宿主未注入 activityLog 时静默（留痕是可选增强，失败绝不影响主流程）
    const logActivity = (action: string, target: string, detail: any) => {
        const log = typeof ports.activity === 'function' ? ports.activity() : null;
        if (log && typeof log.log === 'function') log.log(action, target, detail, {actor: 'ai', source: 'ai'});
    };

    // 模型引用 {account, entry}：新建命令 / 编排会话 / 返回体摘要三处同一口径，缺任一项即没有。
    const modelRefOf = (session: any) => {
        const profile = ports.models.profileOf(session);
        const entry = ports.models.entryOf(session);
        return profile && entry ? {account: profile, entry} : null;
    };

    // 标题窄写口：只写会话对象，落盘由 persist 负责（命令面与新建命令共用同一条窄口）。
    const writeTitle = (session: any, title: string) => { session.title = title; };

    // 同工作区的既有分组名（排除目标自身）：归一口径与「新建会话」共用。
    const existingGroupsOf = (target: any) => {
        const baseKey = ports.scope.workspaceKey(target);
        const existingGroups: string[] = [];
        for (const s of ports.sessions.list()) {
            if (s !== target && s.group && ports.scope.workspaceKey(s) === baseKey && !existingGroups.includes(s.group)) {
                existingGroups.push(s.group);
            }
        }
        return existingGroups;
    };

    // 手动导出：放在自动对话日志之后（appendAskMarkdown 是宿主实现，随日志工厂可见）。
    const sessionExport = createAISessionExport({
        backend: ports.backend,
        currentSession: () => ports.sessions.current(),
        ensureSessionLoaded: (session: any) => ports.sessions.load(session),
        flash: (text: string, isError?: boolean) => ports.notices.flash(text, isError),
        appendAskMarkdown: (lines: string[], ask: any) => ports.appendAskMarkdown(lines, ask),
    });

    // 会话数据诊断：每一项如实报告，宁写「不可用（缺绑定）」也不省略。
    const diagnostics = createAISessionDiagnostics({
        currentSession: () => ports.sessions.current(),
        ensureOpen: () => ports.notices.ensureOpen(),
        storageMode: () => ports.state.storageMode(),
        backend: ports.backend,
        showNote: (text: string, isError?: boolean) => ports.notices.showNote(text, isError),
        flash: (text: string, isError?: boolean) => ports.notices.flash(text, isError),
        dialogNode: (tag: string, className: string, text?: string) => ports.dialogs.node(tag, className, text),
        dialogButton: (label: string, className: string, onClick: () => void) => ports.dialogs.button(label, className, onClick),
        openAIDialog: (title: string, nodes: any[], buttons: any[]) => ports.dialogs.open(title, nodes, buttons),
        closeAIDialog: () => ports.dialogs.close(),
        copyText: (text: string) => ports.dialogs.copyText(text),
    });

    // 会话自省：锚点走 state.anchor 的 get/set 成对读写（跨会话统计必须能「存 → 还原」）。
    const insight = createAISessionInsight({
        logActivity,
        sessionById: (id: string) => ports.sessions.byId(id),
        currentScopeOf: (session: any) => ports.scope.of(session),
        ensureSessionLoaded: (session: any) => ports.sessions.load(session),
        buildApiMessages: (session: any, endIndex, systemText) => ports.messages.build(session, endIndex, systemText),
        promptTextOf: (sessionId: string) => ports.messages.promptTextOf(sessionId),
        toolsTokenEstimate: (session: any) => ports.context.tools(session),
        estimateApiMessagesContext: (...args: any[]) => ports.context.estimateMessages(...args),
        estimateCurrentTokens: (...args: any[]) => ports.context.estimateCurrent(...args),
        contextWindowOf: (session: any) => ports.context.windowOf(session),
        profileOf: (session: any) => ports.models.profileOf(session),
        entryOf: (session: any) => ports.models.entryOf(session),
        sessionScopeRoot: (session: any) => ports.scope.root(session),
        getBuildAnchor: () => ports.state.anchor.get(),
        setBuildAnchor: (value: any) => { ports.state.anchor.set(value); },
        getConfig: () => ports.state.config(),
        getFormatSettings: () => ports.state.formatSettings(),
        getUsageSnapshot: (range: string) => usageSnapshot(range),
        requestActionApproval: (...args: any[]) => ports.turn.requestApproval(...args),
        persistSessions: () => ports.persist.sessions(),
        isCompacting: ports.turn.isCompacting,
        isSessionIdle: (target: any) => ports.turn.isIdle(target),
        startCompact: (options: any) => ports.turn.startCompact(options),
        flash: (text: string, isError?: boolean) => ports.notices.flash(text, isError),
    });

    // 环境自检：只读聚合，不初始化任何子系统（不 refresh MCP、不触发生效、不写盘）。
    const health = createAIHealthReport({
        getVersion: () => appVersion(),
        getConfig: () => ports.state.config(),
        profileOf: (target: any) => ports.models.profileOf(target),
        currentScopeOf: (target: any) => ports.scope.of(target),
        sessionRoot: (target: any) => ports.scope.root(target),
        panelOpen: () => ports.runtime.panelOpen(),
        appControlOn: () => ports.runtime.appControlOn(),
        getMcpState: () => ports.mcp.state(),
        getPluginLoadErrors: () => ports.mcp.pluginErrors(),
        desktopState: (target: any) => ({
            installed: ports.desktop.installed(),
            enabled: !!(target && ports.desktop.enabledOn(target)),
            active: !!(target && ports.desktop.activeOn(target)),
        }),
        sessionState: (target: any) => ({
            busy: !!(target && ports.turn.stream(target.id)),
            queued: ports.runtime.queueItems().length,
            compacting: ports.turn.isCompacting(),
            approvals: ports.runtime.pendingCount(),
        }),
        getUsageSnapshot: (range: string) => usageSnapshot(range),
    });

    // 只读查询（bridge*）：不改状态、不碰 DOM，事实全部调用时现取。
    const queries = createAISessionQueries({
        sessionList: () => ports.sessions.list(),
        activeSessionId: () => ports.sessions.activeId(),
        currentSession: () => ports.sessions.current(),
        sessionById: (sessionId: string) => ports.sessions.byId(sessionId),
        streaming: (sessionId: string) => !!ports.turn.stream(sessionId),
        compacting: (sessionId: string) => !!ports.turn.compactingOf(sessionId),
        canStartTurn: (sessionId: string) => ports.turn.canStart(sessionId),
        messageCount: (session: any) => ports.sessions.messageCount(session),
        workspacePathOf: (session: any) => ports.scope.workspacePath(session),
        windowWorkspace: () => ports.scope.window(),
        // 视图态 / 模型取值 / 配置投影：get_state 与 get_session_model 的成组依赖（B23）。
        view: {open: () => ports.runtime.panelOpen(), mode: () => ports.runtime.mode(), scopeOf: (session: any) => ports.scope.of(session)},
        models: {profileOf: (session: any) => ports.models.profileOf(session), entryOf: (session: any) => ports.models.entryOf(session),
            label: (account: any, entry: any) => ports.models.label(account, entry)},
        config: {
            activeProfileId: () => ports.state.config().activeProfileId,
            activeModelId: () => ports.state.config().activeModelId,
            profiles: () => ports.state.config().profiles,
            memoryMode: () => ports.state.config().memoryMode,
            preferenceCount: () => (ports.state.config().preferences || []).length,
        },
    });

    // 会话命令面（改名 / 改分组 / 切会话）：目标选择规则在模块里，宿主只给能力。
    const commands = createAISessionCommands({
        ui: ports.ui,
        sessionList: () => ports.sessions.list(),
        currentSession: () => ports.sessions.current(),
        existingGroupsOf,
        loadSession: (target: any) => ports.sessions.load(target),
        writeTitle,
        persist: () => ports.persist.sessions(),
        logSave: (target: any) => ports.persist.logSave(target),
        resolveGroupName: (value: unknown, existing: string[]) => ports.groups.resolveGroupName(value, existing),
        applyGroup: (target: any, value: string) => ports.groups.applyGroup(target, value),
        switchTo: ports.switchTo,
    });

    // 新建会话（focus 抢占面板 / 后台两支路）。
    const createCommand = createAISessionCreateCommand({
        catalog: ports.models.catalog,
        ui: ports.ui,
        sessionList: () => ports.sessions.list(),
        currentSession: () => ports.sessions.current(),
        sessionById: (id: string) => ports.sessions.byId(id),
        scopeOf: (session: any) => ports.scope.of(session),
        writeScope: (session: any, scope: string) => ports.scope.write(session, scope),
        pickModel: (raw: unknown) => ports.models.pick(raw),
        modelRefOf,
        workspaceKeyOf: (session: any) => ports.scope.workspaceKey(session),
        resolveGroupName: (value: unknown, existing: string[]) => ports.groups.resolveGroupName(value, existing),
        writeTitle,
        persist: () => ports.persist.sessions(),
        pinModel: (session: any, account: any, entry: any) => ports.models.pin(session, account, entry),
        modelLabel: (account: any, entry: any) => ports.models.label(account, entry),
        openPanel: () => ports.create.openPanel(),
        newSession: () => ports.create.newSession(),
        sendFromComposer: (message: string, extra) => ports.create.submit(message, extra),
        createSession: (title, opts: any, baseSession: any) => ports.create.session(title, opts, baseSession),
        registerSession: (session: any) => ports.registry.add(session),
        startTurn: (session: any, message: string, extra) => ports.turn.start(session, message, extra),
        focusReady: () => ports.readiness.focus(),
        backgroundReady: () => ports.readiness.background(),
    });

    // 编排执行会话的生命周期（建 / 挂 / 弃 / 起轮 / 批量停）。
    const orchestration = createAIOrchestrationSessions({
        ui: ports.ui,
        sessionList: () => ports.sessions.list(),
        sessionById: (id: string) => ports.sessions.byId(id),
        currentSession: () => ports.sessions.current(),
        scopeOf: (session: any) => ports.scope.of(session),
        pickModel: (raw: unknown) => ports.models.pick(raw),
        resolveModelRef: (ref: string) => ports.models.resolveRef(ref),
        modelRefOf,
        workspaceKeyOf: (session: any) => ports.scope.workspaceKey(session),
        resolveGroupName: (value: unknown, existing: string[]) => ports.groups.resolveGroupName(value, existing),
        createSession: (title, opts: any, baseSession: any) => ports.create.session(title, opts, baseSession),
        addSession: (session: any) => ports.registry.add(session),
        removeSession: (session: any) => ports.registry.remove(session),
        persist: () => ports.persist.sessions(),
        normalizeOrchestration: (value: unknown) => ports.normalizeOrchestration(value),
        loadSession: (session: any) => ports.sessions.load(session),
        startTurn: (session: any, prompt: string, options) => ports.turn.start(session, prompt, options),
        streamOf: (sessionId: string) => ports.turn.stream(sessionId),
        stopGeneration: (stream: any) => ports.turn.stop(stream),
    });

    // 无头续跑的落点解析（P3）：归属、档位宽窄、占用、读盘、分叉五道判定都在模块里，
    // 这里只注入宿主能力；判定表由 test/ai/session/ai-cli-session-target.test.ts 钉住。
    const cliSessionTarget = createCLISessionTarget({
        sessionList: () => ports.sessions.list(),
        sessionById: (id: string) => ports.sessions.byId(id),
        loadSession: (session: any) => ports.sessions.load(session),
        createSessionData: (title: string) => ports.cliTarget.createData(title),
        addSession: (session: any) => ports.registry.add(session),
        persistSessions: () => ports.persist.sessions(),
        isBusy: (id: string) => ports.cliTarget.isBusy(id),
        leaseBusy: (id: string) => ports.cliTarget.leaseBusy(id),
        workspaceKeyOf: (session: any) => ports.scope.workspaceKey(session),
        scopeOf: (session: any) => ports.scope.of(session),
        now: () => Date.now(),
    });

    return {sessionExport, diagnostics, insight, health, queries, commands, createCommand, orchestration, cliSessionTarget};
}
