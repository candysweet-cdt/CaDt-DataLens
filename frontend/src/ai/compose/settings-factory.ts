// settings-factory.ts：settings 域的组合工厂（组合工厂改造 B5）。
//
// 承接「设置与自动化」这组的装配：设置对话框、提示词/记忆/技能管理对话框、
// 定时任务、计时器、双层级模型选择器。它们各自的 deps 原本在 ai-panel.js 里逐键写死
// （5 个调用点、约 180 行），现在由本文件集中装配，主文件只付一次端口成本。
// 主文件原有的转发别名（settingsMod.renderApprovedSettings 一族、scheduleMod.openScheduleEditor
// 一族、dialogsMod.showPromptDialog 一族）也随迁为本文件的返回成员，名字逐字保留。
//
// **本批只搬装配，不搬函数体**：函数体（B10 的用量浮层 / 模型列表 / 权限菜单 / 更多菜单）
// 留在主文件。
//
// 与宿主的约定（与 chat/panel 工厂一致，写在这里免得下次当成 bug「修」掉）：
//   ① 端口里传的多数是**宿主函数引用**（多数是函数声明提升，位置无关）与**宿主对象**
//      （const，引用稳定，内容实时变化）。可变的 let（config / chipsPopKind / lastBuildAnchor /
//      floatWindow+floatCollapsed / permissionAudit）一律走 getter/setter，不在工厂里存副本。
//   ② 同域模块互引不走端口：settingsDialog 需要的 openScheduleEditor / showMemoryDialog /
//      showSkillsDialog / updateCtxBanner，都在工厂内闭包惰性转发到本文件构造的兄弟模块
//      ——与主文件原先经别名转发同语义，早构造的引用晚构造的只能走惰性箭头（TDZ 与主文件同款）。
//   ③ 工厂不 import 其他 compose 工厂（compose-boundary ①）；纯函数直接 import
//      （modelRefLabel / currentScopeOf(aiScopeOf) /
//        isMultiWorkspace / aiNormalizePath / aiWorkspaceKey）。
//   ④ hostUi 是宿主的共享 UI 端口对象本体（aiUiPort），**不是**一组刷新回调——单独一个键，
//      settingsDialog / schedule / manageDialogs 都以 `ui: ports.hostUi` 收它。
//   ⑤ 五个模块的返回值断言为 any：端口成员与方法转发全部按 rest 参数透传，若保留模块的
//      固定签名返回类型，对模块方法做 ...args 展开会满屏 TS2556（chat/panel 工厂的
//      Domain 成员同为 any 口径）。deps 字面量仍在调用点按 XxxDeps 类型全量校验。
import {createAISettingsDialog} from '../settings/ai-settings-dialog.ts';
import {createAIManageDialogs} from '../settings/ai-manage-dialogs.ts';
import {createAISchedule} from '../settings/ai-schedule.ts';
import {createAITimer} from '../settings/ai-timer.ts';
import {createAIModelPicker} from '../settings/ai-model-picker.ts';
import {modelRefLabel} from '../core/ai-config-model.ts';
import {aiScopeOf as currentScopeOf} from '../core/ai-constants.ts';
import {isMultiWorkspace} from '../../core/root-scope.ts';
import {normalizePath as aiNormalizePath, workspaceKey as aiWorkspaceKey} from '../session/ai-session-scope.ts';
import type {AIAppConfig} from '../core/ai-contract-types.ts';

/** 记忆文件名规则（原 ai-panel.js 顶层常量，唯一消费者是 manageDialogs 的装配，随批迁入）。 */
const MEMORY_NAME_RULE = /^[A-Za-z0-9_\-\u4e00-\u9fff]{1,64}\.md$/i;

export type SettingsPorts = {
    /** 宿主共享 UI 端口（aiUiPort）对象本体：单独一个键，见文件头④。 */
    hostUi: any;
    /** 面板骨架与 DOM 引用表。 */
    el: any;
    panel: any;
    /** 稳定引用对象（const，内容实时变化）。 */
    settings: any;
    opt: any;
    modelCatalog: any;
    backend: any;
    flash: (text: string, error?: boolean) => void;
    askConfirm: (...args: any[]) => any;
    openSettings: (...args: any[]) => void;
    /** 可变 let config 的只读访问（工厂不存副本）：全量形状，见 core/ai-contract-types.ts。 */
    getConfig: () => AIAppConfig;
    /** 对话框基建（宿主 hoisted 转发，引用稳定）。 */
    dialogs: {
        open: (...args: any[]) => any;
        close: () => any;
        node: (...args: any[]) => any;
        button: (...args: any[]) => any;
    };
    /** 会话状态读写与查询（宿主持有）。 */
    sessions: {
        isOpen: () => boolean;
        currentSession: () => any;
        getSessions: () => any[];
        setSessions: (value: any) => void;
        persistSessions: () => void;
        /** 权限档唯一写口（B37）。 */
        writeScope: (session: any, scope: string) => boolean;
        switchSession: (...args: any[]) => any;
        newSession: (...args: any[]) => any;
        createSessionData: (...args: any[]) => any;
        makeSessionWithRoot: (...args: any[]) => any;
        compactOf: (id: string) => any;
        streamOf: (id: string) => any;
        sendAppMessage: (...args: any[]) => any;
        /** 面板打开（独立悬浮窗 / 停靠共用入口）。 */
        open: (force?: boolean) => void;
        sessionActivity: any;
        sessionTitleById: (...args: any[]) => any;
        ensureArchivedSidecar: (...args: any[]) => any;
    };
    /** 面板 UI 刷新与设置页杂项出口。 */
    ui: {
        queueLogSave: (...args: any[]) => void;
        /** 空态占位块（kind 缺省 = 通用空态；返回已构造好的元素） */
        emptyState: (kind?: string) => unknown;
        /** 自绘下拉增强（宿主注入，可能为 null）。 */
        enhanceSelect: any;
        setMode: (...args: any[]) => any;
        showNameDialog: any;
        setAIChatFont: (...args: any[]) => void;
        applyPanelSettings: () => void;
        positionOverlays: () => void;
        showNote: (text: string, isError?: boolean) => void;
        setFloatCollapsed: (next: boolean) => void;
        /** 浮动窗折叠状态（两个 let，getter 只读）。 */
        getFloatCollapsed: () => boolean;
        /** 额度查询完成后刷新 composer 胶囊（自动 sweep 批次结束时回调）。 */
        onUsageQuotaUpdated: () => void;
    };
    /** 持久化出口。 */
    persist: {
        saveSettings: (...args: any[]) => void;
        saveAIConfig: () => void;
        sessionStore: any;
        sessionUseDisk: (...args: any[]) => boolean;
        readTextFile: (...args: any[]) => any;
    };
    /** 模型 / 权限档口径（全是宿主函数声明，引用稳定）。 */
    model: {
        activeProfile: () => any;
        appControlOn: () => boolean;
        defaultModelEntry: () => any;
        defaultProfile: () => any;
        configForProfile: (...args: any[]) => any;
        switchProfile: (id: string) => any;
        switchModel: (accountId: string, entryId: string) => any;
        /** 切到组内某成员（模型选择器里点子账户行）：会话 pin 过去 + 同步组默认成员，不关选择器。 */
        switchGroupMember: (groupId: string, memberId: string) => any;
        entryOf: (session: any) => any;
        sessionModelRef: (session: any) => any;
        setReasoningLevelFor: (profile: any, entry: any, level: string) => void;
        applyCtxLimit: (value: any) => void;
        showModelListPicker: (profile: any, list: any[], opts?: any) => void;
        usageQuota: () => any;
        queryUsageForAccount: (profile: any, anchor: any) => any;
        /** 内联 modelChoices 用（let config 的 getter，工厂不存副本）。 */
        config: () => any;
    };
    /** 路径与日志目录能力。 */
    paths: {
        openPath: (...args: any[]) => void;
        /** 路径去尾斜杠 + 转小写作 Map 键（参数一律 unknown：调用点可能传会话字段 / IPC 值） */
        aiPathKey: (path: unknown) => string;
        aiProjectRoot: (sessionOverride?: any) => string;
        resolveMemoryDir: (sessionOverride?: any) => any;
        /** 应用数据目录（异步：要等 app dir 解析） */
        getAIAppDir: () => Promise<string>;
        getAILogRoot: () => any;
        openAILogDir: () => any;
    };
    /** 技能与插件能力。 */
    skills: {
        invalidateSkillsCache: () => void;
        getSkillsCache: () => any;
        listSkillsRaw: (...args: any[]) => any;
        getPluginCommandClassifiers: () => any;
        getPluginLoadErrors: () => any;
    };
    /** 权限与安全裁定。 */
    security: {
        confirmFullPermission: (onConfirm: any, options?: any) => void;
        confirmDesktopControl: (onConfirm: any, options?: any) => void;
        desktopInstalled: () => boolean;
        getPermissionAudit: () => any[];
    };
    /** 上下文组装的宿主函数与锚点（buildApiMessages 一族留在主文件）。 */
    ctx: {
        /** 组装请求消息（endIndex 为 null = 到末尾） */
        buildApiMessages: (session: unknown, endIndex: number | null, systemText: string) => unknown;
        assembleSystemContext: (...args: any[]) => any;
        /** 工作区上下文注入预览（设置页预览框）：按会话产出将注入的两块原文。 */
        workspaceContextPreview: (session: any) => string;
        /** 三张注入卡预览（项目与记忆 / 个性化 / 环境变量）：真实组装后按组抽取的块。 */
        injectionPreview: (session: any) => Promise<any>;
        effectiveSystemPrompt: (session: any) => string;
        contextWindowOf: (session: any) => number;
        toolsTokenEstimate: (session: any) => number;
        promptById: (id: string) => any;
        promptTextOf: (sessionId: string) => string;
        injectionStatusText: (meta: any) => string;
        /** 实测 usage 锚点（可变 let，getter/setter）。 */
        getBuildAnchor: () => any;
        setCtxGate: (next: any) => void;
    };    /** 其他域的能力（经主文件转发，工厂不 import 兄弟工厂）。 */
    cross: {
        clearMessageQueue: () => void;
        applyTodosCollapseDefault: () => void;
        localClassifier: () => any;
        deliverAgentNotice: (...args: any[]) => any;
        wakeSessionByTimer: (payload: any) => any;
        notifyFailure: (title: string, detail: string, options?: any) => void;
        windowWorkspacePath: () => string;
        openSchedulesPage: () => void;
        getAttachments: (...args: any[]) => any;
        /** 头部胶囊弹层（chipsPopKind 是可变 let，走 getter）。 */
        chipsPopKind: () => string;
        renderChipsPop: (...args: any[]) => void;
        toggleChipsPop: (kind: string, chip: any) => void;
        hideChipsPop: () => void;
    };
};

export type SettingsDomain = {
    settingsDialog: any;
    schedule: any;
    timer: any;
    modelPicker: any;
    manageDialogs: any;
    /** 以下成员是主文件原转发别名的逐字迁移（名字不变，下游几十处裸名调用）。 */
    renderApprovedSettings: any;
    renderPermissionSettings: any;
    renderPreferenceSettings: any;
    aiAddUnique: any;
    commandRulesFor: any;
    addProjectRule: any;
    setSettingsStatus: any;
    clampThinkingBudget: any;
    refreshSettingsPane: any;
    renderPresetSelect: any;
    refreshPromptSettings: any;
    renderModelList: any;
    refreshUsageLine: any;
    closeModelEditor: any;
    bindSettingsPane: any;
    isPathApproved: any;
    addCommandApprovalRule: any;
    matchCommandApproval: any;
    projectRulesPath: any;
    ensureProjectRules: any;
    refreshChatSettings: any;
    refreshMemoryPath: any;
    providerLabelFor: any;
    commandApprovalRules: any;
    renderScheduleSettings: any;
    openScheduleEditor: any;
    aiDelay: any;
    handleScheduleFire: any;
    showPromptDialog: any;
    showMemoryDialog: any;
    showSkillsDialog: any;
    updateCtxBanner: any;
    showArchivedDialog: any;
    estimateCurrentTokens: any;
};

// ===== 设置域组合根（createSettingsDomain：装配 AI 设置各子模块） =====
export function createSettingsDomain(ports: SettingsPorts): SettingsDomain {
    const el = ports.el;

    // AI 设置页（阶段 3 拆出：ai-settings-dialog.ts；config 经 getConfig 读，sessions 写经 setSessions）
    const settingsDialog = createAISettingsDialog({
        ui: ports.hostUi,
        el,
        panel: ports.panel,
        opt: ports.opt,
        settings: ports.settings,
        saveSettings: ports.persist.saveSettings,
        flash: ports.flash,
        askConfirm: ports.askConfirm,
        backend: ports.backend,
        readTextFile: ports.persist.readTextFile,
        modelCatalog: ports.modelCatalog,
        isOpen: ports.sessions.isOpen,
        currentSession: ports.sessions.currentSession,
        workspaceContextPreview: (session: any) => ports.ctx.workspaceContextPreview(session),
        injectionPreview: (session: any) => ports.ctx.injectionPreview(session),
        openPath: ports.paths.openPath,
        persistSessions: ports.sessions.persistSessions,
        saveAIConfig: ports.persist.saveAIConfig,
        queueLogSave: ports.ui.queueLogSave,
        sessionActivity: ports.sessions.sessionActivity,
        sessionTitleById: (...args: any[]) => ports.sessions.sessionTitleById(...args),
        newSession: ports.sessions.newSession,
        open: ports.sessions.open,
        switchSession: ports.sessions.switchSession,
        compactOf: ports.sessions.compactOf,
        streamOf: ports.sessions.streamOf,
        sendAppMessage: ports.sessions.sendAppMessage,
        activeProfile: ports.model.activeProfile,
        appControlOn: ports.model.appControlOn,
        defaultModelEntry: ports.model.defaultModelEntry,
        defaultProfile: ports.model.defaultProfile,
        configForProfile: ports.model.configForProfile,
        promptById: ports.ctx.promptById,
        emptyState: ports.ui.emptyState,
        dialogButton: ports.dialogs.button,
        openAIDialog: ports.dialogs.open,
        closeAIDialog: ports.dialogs.close,
        confirmFullPermission: ports.security.confirmFullPermission,
        // 桌面控制：确认框与「是否已安装」判定（设置 → AI → 权限 → 新会话 的默认桌面控制项）
        confirmDesktopControl: ports.security.confirmDesktopControl,
        // 「装了没」按配置行 + 快照 state 判（desktopInstalledForUI）：只按工具数会把
        // 「已安装但 server 启动失败」误判成未安装，把这一项置灰。
        desktopInstalled: () => ports.security.desktopInstalled(),
        invalidateSkillsCache: ports.skills.invalidateSkillsCache,
        resolveMemoryDir: ports.paths.resolveMemoryDir,
        getAILogRoot: ports.paths.getAILogRoot,
        openAILogDir: ports.paths.openAILogDir,
        aiNormalizePath,
        aiPathKey: ports.paths.aiPathKey,
        aiProjectRoot: ports.paths.aiProjectRoot,
        aiWorkspaceKey,
        queryUsageForAccount: ports.model.queryUsageForAccount,
        showModelListPicker: ports.model.showModelListPicker,
        switchProfile: ports.model.switchProfile,
        // 额度查询完成后刷新 composer 胶囊（自动 sweep 批次结束时回调）
        onUsageQuotaUpdated: () => ports.ui.onUsageQuotaUpdated(),
        // 额度查询管线（hoisted 函数声明，弹窗/卡片惰性调用）
        usageQuota: ports.model.usageQuota,
        // makeSessionWithRoot 与 createSessionData 一起给：新建会话的地方要用前者补根
        // （多工作区下 createSessionData 刻意不猜根，裸用会落到「未关联工作区」分组）。
        showNameDialog: ports.ui.showNameDialog,
        setAIChatFont: ports.ui.setAIChatFont,
        applyPanelSettings: ports.ui.applyPanelSettings,
        createSessionData: ports.sessions.createSessionData,
        makeSessionWithRoot: ports.sessions.makeSessionWithRoot,
        sessionStore: ports.persist.sessionStore,
        sessionUseDisk: ports.persist.sessionUseDisk,
        // 队列所有权在 ai-message-queue.js：这里只给「清空」这一个动作（惰性转发，
        // 队列模块构造于本模块之后，取数组本体会在构造期触发 TDZ）
        clearMessageQueue: () => ports.cross.clearMessageQueue(),
        getSessions: () => ports.sessions.getSessions(),
        // 惰性转发：updateCtxBanner 原在主文件 dialogs 模块装配点才定义，直传会在构造期
        // 求值触发 TDZ（启动阻断的根因之一）；现在工厂内直转兄弟模块。
        // 设置页切「任务清单默认展开」后，让既有会话的收起态立即跟随
        applyTodosCollapseDefault: () => ports.cross.applyTodosCollapseDefault(),
        getConfig: ports.getConfig,
        // 端侧分类器（本模块构造于设置对话框之后，经 getter 惰性触达）
        localClassifier: () => ports.cross.localClassifier(),
        openSettings: ports.openSettings,
        enhanceSelect: ports.ui.enhanceSelect,
        getPluginCommandClassifiers: ports.skills.getPluginCommandClassifiers,
        getPluginLoadErrors: ports.skills.getPluginLoadErrors,
        // 原调用点从未传过这个键：宿主侧的通知闩随 E2「移除内存回落通知」已不存在，
        // 设置页切记忆模式时这一行原本是 undefined(false) 直接 TypeError（潜在崩溃点，
        // deps-contract 没抓到是因为本模块签名用 ctx: 不匹配 (deps|ports) 正则）。
        // TS 契约不放行 undefined，按「闩已移除」的现状给 no-op——切换动作本身
        // （saveAIConfig / refreshMemoryPath）不受影响；恢复通知语义属功能改动，不归本批。
        setMemoryFallbackNotified: () => {},
        setSessions: (value: any) => { ports.sessions.setSessions(value); },
        getSkillsCache: () => ports.skills.getSkillsCache(),
        getPermissionAudit: () => ports.security.getPermissionAudit(),
        // 惰性转发：三别名构造于本模块之后（对话框 / 定时任务互引）→ 工厂内直转兄弟模块
        showMemoryDialog: (...args: any[]) => manageDialogs.showMemoryDialog(...args),
        // 操作留痕：个性化改动只记字段名，不记正文（activity 为空时各子域自行降级）
        // 个性化页用：展示当前生效的助手名（与气泡 / 状态条同一解析）
        showSkillsDialog: (...args: any[]) => manageDialogs.showSkillsDialog(...args),
        openScheduleEditor: (...args: any[]) => schedule.openScheduleEditor(...args),
        // 显示方式设置行：setMode 兼管 'float'（打开独立悬浮窗）
        setMode: (...args: any[]) => ports.ui.setMode(...args),
    }) as any;

    // 定时任务域（阶段 3 拆出：ai-schedule.ts；sessions 模块内只读，经 getSessions 访问）
    const schedule = createAISchedule({
        ui: ports.hostUi,
        opt: ports.opt,
        el,
        backend: ports.backend,
        flash: ports.flash,
        notifyFailure: ports.cross.notifyFailure,
        askConfirm: ports.askConfirm,
        openAIDialog: ports.dialogs.open,
        closeAIDialog: ports.dialogs.close,
        dialogButton: ports.dialogs.button,
        sessionTitleById: ports.sessions.sessionTitleById,
        sessionActivity: ports.sessions.sessionActivity,
        currentSession: ports.sessions.currentSession,
        getSessions: () => ports.sessions.getSessions(),
        open: ports.sessions.open,
        newSession: ports.sessions.newSession,
        persistSessions: ports.sessions.persistSessions,
        writeScope: (session: any, scope: string) => ports.sessions.writeScope(session, scope),
        switchSession: ports.sessions.switchSession,
        streamOf: ports.sessions.streamOf,
        compactOf: ports.sessions.compactOf,
        sendAppMessage: ports.sessions.sendAppMessage,
        // 静默注入（阶段 I）：定时任务改走会话信箱，不切视图、不强开面板
        deliverAgentNotice: (...args: any[]) => ports.cross.deliverAgentNotice(...args),
        // 权限档 / 模型：设置默认档、会话权限、full 确认框、触发时落模型
        getConfig: ports.getConfig,
        currentScopeOf,
        confirmFullPermission: (onConfirm, options) => ports.security.confirmFullPermission(onConfirm, options),
        // 定时任务的模型字段是 id 字符串（非 profile/entry 对象），直接写会话字段即可。
        pinSessionModel: (session: any, profileId: string, modelId: string) => {
            if (!session) return;
            if (profileId) session.profileId = profileId;
            if (modelId) session.modelId = modelId;
        },
        // 模型下拉选项：value = 'profileId|modelId'，空值 = 跟随会话默认
        modelChoices: () => {
            const out: any[] = [{value: '', label: '跟随会话默认'}];
            for (const p of ports.model.config().profiles || []) {
                for (const e of p.models || []) {
                    out.push({value: p.id + '|' + e.id, label: modelRefLabel(p, e)});
                }
            }
            return out;
        },
        // 头部定时任务胶囊与弹层（kind=schedules，与计时器胶囊同机制）
        chipSchedules: el.chipSchedules,
        togglePop: (chip: any) => ports.cross.toggleChipsPop('schedules', chip),
        hideChipsPop: () => ports.cross.hideChipsPop(),
        openSettings: ports.openSettings,
        // 「全部管理」统一走定时任务应用页面标签页（悬浮窗降级回对话框）
        openSchedulesPage: ports.cross.openSchedulesPage,
        // 会话归属判定：自动化弹层只展示本工作区会话的任务（跨工作区的折叠成提示行）。
        // 多工作区窗口里所有会话都算「本地」：窗口本就不绑定目录，各会话按自己的 workspace
        // 解析上下文；若按 windowWorkspacePath（恒空）照判，会把除沙盒外的会话全判成外区，
        // 弹层里几乎什么都不剩。
        isSessionLocal: (session: any) => !session || !session.workspace || isMultiWorkspace()
            || aiWorkspaceKey(session.workspace) === aiWorkspaceKey(ports.cross.windowWorkspacePath()),
        // 胶囊 = 当前会话口径（与计时胶囊一致）
        getSessionId: () => {
            const session = ports.sessions.currentSession();
            return session ? session.id : '';
        },
        onSchedulesChanged: () => {
            if (ports.cross.chipsPopKind() === 'schedules') ports.cross.renderChipsPop('schedules');
        },
    }) as any;

    // 计时器（类一-11）：Go 侧计时 + 头部单胶囊（点开弹层列表）；到点经系统消息唤醒启动它的会话
    const timer = createAITimer({
        getBackend: () => ports.backend,
        getSessionId: () => {
            const session = ports.sessions.currentSession();
            return session ? session.id : '';
        },
        getChip: () => el.chipTimers,
        flash: ports.flash,
        // 创建对话框用居中弹窗（openAIDialog 三件套；函数声明提升，此处引用安全）
        openDialog: ports.dialogs.open,
        closeDialog: ports.dialogs.close,
        dialogNode: ports.dialogs.node,
        dialogButton: ports.dialogs.button,
        // 弹层复用 chips-pop 机制（kind=timers），内容经 renderChipsPopExtra 钩子由本域提供
        togglePop: (chip) => ports.cross.toggleChipsPop('timers', chip),
        onTimersChanged: () => {
            if (ports.cross.chipsPopKind() === 'timers') ports.cross.renderChipsPop('timers');
        },
        onFire: (payload: any) => {
            // 不能空 catch：唤醒链路的异常必须可见，否则用户只看到胶囊消失、没有任何提示
            // （track 过一次真实事故：getSessions 未定义被这里吞掉，到点永远静默无反应）。
            Promise.resolve(ports.cross.wakeSessionByTimer(payload)).catch((e: any) => {
                const label = String((payload && payload.label) || '计时器');
                const detail = String((e && e.message) || e);
                ports.flash('计时器「' + label + '」唤醒失败：' + detail, true);
                // A 级：到点唤醒失败意味着定时任务没落地，用户可能一直在等。
                ports.cross.notifyFailure('计时器唤醒失败', '「' + label + '」：' + detail, {key: 'timer-wake', kind: 'error'});
            });
        },
    }) as any;

    // 选择器本体（搜索 / 账号分组 / 行内思考等级 / 会话上下文上限）搬进 ai-model-picker.ts（方案 M1）。
    const modelPicker = createAIModelPicker({
        el,
        getConfig: ports.getConfig,
        currentSession: ports.sessions.currentSession,
        entryOf: ports.model.entryOf,
        sessionModelRef: ports.model.sessionModelRef,
        switchModel: ports.model.switchModel,
        switchGroupMember: ports.model.switchGroupMember,
        openSettings: ports.openSettings,
        setReasoningLevelFor: ports.model.setReasoningLevelFor,
        applyCtxLimit: ports.model.applyCtxLimit,
        flash: ports.flash,
        usageQuota: ports.model.usageQuota,
        modelCatalog: ports.modelCatalog,
    }) as any;

    // 提示词 / 记忆 / 技能管理对话框（阶段 3 拆出：ai-manage-dialogs.ts；config 经 getConfig() 读）
    const manageDialogs = createAIManageDialogs({
        ui: ports.hostUi,
        el,
        // 浮动窗折叠状态：openAIDialog 打开对话框前先展开浮窗（访问器延迟读）
        getFloatCollapsed: () => ports.ui.getFloatCollapsed(),
        setFloatCollapsed: (next: boolean) => ports.ui.setFloatCollapsed(next),
        flash: ports.flash,
        askConfirm: ports.askConfirm,
        backend: ports.backend,
        openPath: ports.paths.openPath,
        openSettings: ports.openSettings,
        showNote: ports.ui.showNote,
        currentSession: ports.sessions.currentSession,
        // 已归档消息对话框的侧车分页（vacuum 后归档正文只在 sidecar）
        loadArchivedSidecarPage: (...args: any[]) => ports.sessions.ensureArchivedSidecar(...args),
        persistSessions: ports.sessions.persistSessions,
        saveAIConfig: ports.persist.saveAIConfig,
        positionOverlays: ports.ui.positionOverlays,
        // 请求体积估算与上下文组装的宿主函数（纯函数，直接传引用）
        buildApiMessages: ports.ctx.buildApiMessages,
        assembleSystemContext: (...args: any[]) => ports.ctx.assembleSystemContext(...args),
        effectiveSystemPrompt: ports.ctx.effectiveSystemPrompt,
        contextWindowOf: ports.ctx.contextWindowOf,
        toolsTokenEstimate: ports.ctx.toolsTokenEstimate,
        promptById: ports.ctx.promptById,
        promptTextOf: ports.ctx.promptTextOf,
        injectionStatusText: ports.ctx.injectionStatusText,
        resolveMemoryDir: ports.paths.resolveMemoryDir,
        getAIAppDir: ports.paths.getAIAppDir,
        listSkillsRaw: (...args: any[]) => ports.skills.listSkillsRaw(...args),
        invalidateSkillsCache: ports.skills.invalidateSkillsCache,
        aiNormalizePath,
        // aiJoinPath / aiPathDir 模块自己 import（core/ai-path.ts），不再走 dep
        MEMORY_NAME_RULE,
        getConfig: ports.getConfig,
        getAttachments: (...args: any[]) => ports.cross.getAttachments(...args),
        // 实测 usage 锚点（buildApiMessages 侧信道）：上下文估算与发送门禁同口径
        getBuildAnchor: () => ports.ctx.getBuildAnchor(),
        // 上下文提醒条 → 发送门禁回写（updateSendState 读 ctxGate 决定按钮禁用与提示行）
        setCtxGate: (next: any) => ports.ctx.setCtxGate(next),
    }) as any;

    return {
        settingsDialog,
        schedule,
        timer,
        modelPicker,
        manageDialogs,
        // —— 主文件原转发别名的逐字迁移（名字与转发语义都不变）——
        // 设置页别名（原 ai-panel.js 3090-3113 行；commandApprovalRules 是属性快照，取值时机同原）
        renderApprovedSettings: (...args: any[]) => settingsDialog.renderApprovedSettings(...args),
        renderPermissionSettings: (...args: any[]) => settingsDialog.renderPermissionSettings(...args),
        renderPreferenceSettings: (...args: any[]) => settingsDialog.renderPreferenceSettings(...args),
        aiAddUnique: (...args: any[]) => settingsDialog.aiAddUnique(...args),
        commandRulesFor: (...args: any[]) => settingsDialog.commandRulesFor(...args),
        addProjectRule: (...args: any[]) => settingsDialog.addProjectRule(...args),
        setSettingsStatus: (...args: any[]) => settingsDialog.setSettingsStatus(...args),
        clampThinkingBudget: (...args: any[]) => settingsDialog.clampThinkingBudget(...args),
        refreshSettingsPane: (...args: any[]) => settingsDialog.refreshSettingsPane(...args),
        renderPresetSelect: (...args: any[]) => settingsDialog.renderPresetSelect(...args),
        refreshPromptSettings: (...args: any[]) => settingsDialog.refreshPromptSettings(...args),
        renderModelList: (...args: any[]) => settingsDialog.renderModelList(...args),
        refreshUsageLine: (...args: any[]) => settingsDialog.refreshUsageLine(...args),
        closeModelEditor: (...args: any[]) => settingsDialog.closeModelEditor(...args),
        bindSettingsPane: (...args: any[]) => settingsDialog.bindSettingsPane(...args),
        // 以下函数随 O 区段被卷入设置模块（阶段 2 遗留的权限规则/偏好基建），别名回接
        isPathApproved: (...args: any[]) => settingsDialog.isPathApproved(...args),
        addCommandApprovalRule: (...args: any[]) => settingsDialog.addCommandApprovalRule(...args),
        matchCommandApproval: (...args: any[]) => settingsDialog.matchCommandApproval(...args),
        projectRulesPath: (...args: any[]) => settingsDialog.projectRulesPath(...args),
        ensureProjectRules: (...args: any[]) => settingsDialog.ensureProjectRules(...args),
        refreshChatSettings: (...args: any[]) => settingsDialog.refreshChatSettings(...args),
        refreshMemoryPath: (...args: any[]) => settingsDialog.refreshMemoryPath(...args),
        providerLabelFor: (...args: any[]) => settingsDialog.providerLabelFor(...args),
        commandApprovalRules: settingsDialog.commandApprovalRules,
        // 定时任务别名（原 3237-3240 行）
        renderScheduleSettings: (host: any) => schedule.renderScheduleSettings(host),
        openScheduleEditor: (...args: any[]) => schedule.openScheduleEditor(...args),
        aiDelay: (...args: any[]) => schedule.aiDelay(...args),
        handleScheduleFire: (...args: any[]) => schedule.handleScheduleFire(...args),
        // 管理对话框别名（原 10504-10510 行；请求体积估算三件是 chat/ai-token-estimate.ts 的纯函数）
        showPromptDialog: (...args: any[]) => manageDialogs.showPromptDialog(...args),
        showMemoryDialog: (...args: any[]) => manageDialogs.showMemoryDialog(...args),
        showSkillsDialog: (...args: any[]) => manageDialogs.showSkillsDialog(...args),
        updateCtxBanner: (...args: any[]) => manageDialogs.updateCtxBanner(...args),
        showArchivedDialog: (...args: any[]) => manageDialogs.showArchivedDialog(...args),
        estimateCurrentTokens: (...args: any[]) => manageDialogs.estimateCurrentTokens(...args),
    };
}
