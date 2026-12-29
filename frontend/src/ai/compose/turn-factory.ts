// turn-factory.ts：turn 域的组合工厂（组合工厂改造 B17）。
//
// 承接「流式对话 / 起轮门禁 / 回合善后 / 思考循环守卫」这批函数体（34 个）：
// 发送-停止按钮与发送门禁 UI、流式渲染调度、起轮租约登记（startingTurns）、
// 停止生成的全链副作用、工具卡善后、思考循环守卫四件套。
// handleEvent 的前置认领链与查表分发、executeToolInner 的五段插桩**都不在本文件**——
// 那是 AGENTS.md 钉死的安全语义，留在 ai-panel.js。
//
// 三条与宿主的约定（与 chat-factory 一致，写在这里免得下次当成 bug「修」掉）：
//   ① 宿主状态留在主文件：stream 镜像 / ctxGate /
//      pendingEdit / attachSeq / dismissedPlanApproval /
//      autoCompactCount / overflowRecoveryCount 全部仍由 ai-panel.js 持有，
//      本文件经端口读写，不自持副本。
//   ② 端口里的函数一律惰性箭头：updateAssistantElement / renderMessageQueue /
//      startSessionTurnInner / inboxWaiters 等是主文件靠后的 const，构造期取值会撞 TDZ。
//      容器与 const 对象（streams / gate / turnStart 生命周期接口 / takeover / backend）引用稳定，直传。
//   ③ 不 import 其他 compose 工厂（compose-boundary 守卫 ①）；noteForSession 这类
//      别域能力由主文件经端口传入。
import {createLoopGuard} from '../chat/ai-loop-guard.ts';
import {loopGuardStatsText, loopGuardRecord} from '../panel/pure-metrics.ts';
import {aiTextOf, isBridgeSendCommand} from '../core/ai-constants.ts';
import {normalizeAppMessage} from '../security/ai-app-message.ts';
import {createComposerSubmission} from '../chat/ai-composer.ts';
import {quoteMarkupFromAttachments, groupAttachmentsForTurn} from '../chat/ai-quote.ts';
import type {TakeoverSpec} from '../core/ai-system-takeover.ts';
import {compactRunOf} from '../session/ai-compact-run.ts';
import {sessionList} from '../session/ai-session-list-state.ts';
import {sessionsPending} from '../panel/pure-imports.ts';
import {stickBottomOn} from '../chat/ai-scroll-runtime.ts';
import {getComposerSwitchChecked, setComposerSwitchChecked, computeRawValuesForText} from '../chat/ai-privacy-queue.ts';
import {createAIPrivacyBanner} from '../chat/ai-privacy-banner.ts';
import {normalizeAccountPrivacy} from '../../core/ai-settings/privacy-policy.ts';
import {canSendMessage, isChatSession} from '../session/ai-session-scope.ts';
import {composerGenerationHint} from '../chat/ai-message-queue.ts';
import type {createAITurnRuntime} from '../turn/ai-turn-runtime.ts';
import {shouldAnimateLayout, heightKeyframes, LAYOUT_MOTION_OPTIONS} from '../chat/ai-layout-motion.ts';
import {shouldRebuildBeforeToolCard} from '../chat/ai-transcript-incremental.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {Backend} from '../../types/backend.d.ts';

/** 宿主流的形状：本文件读 sessionId / profileCfg / renderTimer / assistant / toolCalls，写 stopped。 */
type TurnStreamRef = {
    /** 这条流属于哪个会话（停止时按它清各域在飞的副作用）。 */
    sessionId: string;
    /** 已停止标记（stopGeneration 写，收尾读）。 */
    stopped?: boolean;
    /** 用户主动停止时置位：finishStream 收尾据此暂停队列（排队消息不再自动冲刷）。 */
    pauseOnce?: boolean;
    /** 流式渲染的帧句柄（0 = 没排队）。 */
    renderTimer?: number;
    /** 本轮正在写的 assistant 消息（渲染定位与就地更新用）。 */
    assistant?: unknown;
    /** 工具调用占位（key = toolCalls 序号，渲染占位行用）。 */
    toolCalls: Map<string, {name?: string; arguments?: unknown}>;
    /** 本轮 id（思考循环守卫的接管 key 用它）。 */
    roundId?: string;
    /** 本轮实际生效的模型（提示行显示「生成中 · 模型名」）。 */
    profileCfg?: {model?: string} | null;
};

/**
 * 会话在运行期被宿主挂上的下划线字段（**不进** `normalizeSession` 的读盘形状）。
 * 挂在这里而不是往 `SessionLike` 里塞：SessionLike 是 ai-config.json / 磁盘读回的持久形状，
 * 混进运行期标记会让「读盘能不能有这字段」失去判据。
 */
type TurnSessionRuntimeFields = {
    /**
     * 编排执行票据：`session/ai-orchestration-sessions.ts` 写入，ai-panel 的
     * `bridgeOrchestrationTokenOf` 读出。`sessionById` 的返回值会在面板里一路带下去，
     * 不在这里声明就会让那道「未定义标识符」门把 `session._orchestrationToken` 报成疑似拼错。
     */
    _orchestrationToken?: string;
    /** 会话日志已建（ai/session/ai-session-disk.ts 写入；审计事件据此判断能否 append）。 */
    _logCreated?: boolean;
    /** 会话被编排取代（归档路径写入，抑制后续落盘）。 */
    _orchestrationSuperseded?: boolean;
};

/**
 * 起轮结果。实现内部返回 `any`（`startSessionTurnInner` 是注入的，形状随起轮内核），
 * 但消费面只读这几个字段：`ok` / `reason` 决定是否闪失败提示、`message` 是给用户看的细节、
 * `edit` 表示这是编辑重发。声明成 `unknown` 会逼每个消费方各写一份断言，
 * 所以在这里收敛：**允许多带字段（结构化子类型），但保证这四个读得到**。
 */
export type TurnStartOutcome = {
    ok: boolean;
    reason?: string;
    message?: string;
    edit?: unknown;
};

/** 对外给出的会话形状：读盘形状 + 运行期挂上的下划线字段。 */
type TurnSessionRef = SessionLike & TurnSessionRuntimeFields;

/** 新建的 assistant 消息（渲染链按这些字段读；形状随起轮内核写入）。 */
type TurnAssistantMessage = {
    role: string;
    content: string;
    reasoning: string;
    thinkingSignature: string;
    model: string;
    modelAccount: string;
    ts: number;
    status: string;
    usage: unknown;
    statusCode: number;
    error: string;
    toolCalls: unknown[];
};

/** 系统接管宿主的一个引用（`core/ai-system-takeover.ts` 的返回值，只取本文件用到的三个口）。 */
type TurnSystemTakeoverHostRef = {
    /** 登记一次接管；返回 key 与结算 Promise（key 冲突会抛）。 */
    // spec 不能写 unknown：实参来自 createSystemTakeoverHost，它要求 TakeoverSpec | null。
    // 声明成 unknown 会让「实现只接受 TakeoverSpec」无法赋值（参数逆变），与实际契约相反。
    request: (spec: TakeoverSpec | null) => {key: string; done: Promise<unknown>};
    /** 结算单条；重复结算返回 false。 */
    cancel: (key: unknown, reason: unknown) => boolean;
    /** 撤销某会话的全部挂起接管，返回撤销条数。 */
    cancelBySession: (sessionId: unknown, reason: unknown) => number;
};

/** 上下文门禁的两档状态（ai-manage-dialogs 的 ctxGate，宿主 const 引用稳定）。 */
type TurnCtxGateRef = {
    /** 估算超窗（>100%）：发送按钮禁用、起轮预检拒绝。 */
    blocked?: unknown;
    /** 估算 >100%：压缩请求也发不出去。 */
    compactBlocked?: unknown;
    /** 当前上下文占比（0–100，展示用）。 */
    percent?: unknown;
};

/** 信箱等待者（wait_agent 的调用方）：停止时放行它们，别等 250ms 心跳兜底。 */
type TurnInboxWaitersRef = {cancel?: (sessionId: string) => void};

/**
 * turn 域组合工厂的端口。
 *
 * 值类型按**工厂体内实际的 `ports.xxx` 用法**写（deps 契约类型化 S5 收尾收窄）。
 * 三条口径与 chat 域一致：
 * - 横切概念取 S0/共享类型（`el` → `AIDomRefs`、`flash`/`showNote` → `AIFlash`、
 *   `backend` → `Backend`、会话 → `SessionLike`）；
 * - 宿主内建对象（流 / 接管宿主 / 门禁）写**最小结构接口**，只声明本文件真读写的字段；
 * - 参数确实是宿主的任意对象（消息、工具卡载荷、起轮选项）时写 `unknown`，由消费处收窄。
 *
 * 未收的：`TurnDomain`（工厂的返回面）仍是 any 一组——那不是 deps 契约，属另一轮。
 */
export type TurnPorts = {
    /** DOM 引用表（宿主单例，引用稳定）。 */
    el: AIDomRefs;
    /** 宿主镜像流 let：syncStreamView() 刷新后指向「当前查看会话」的流。 */
    mirror: {stream: () => TurnStreamRef | null};
    /** 会话级流注册表（宿主 Map，引用稳定）。 */
    streams: {get: (sessionId: string) => TurnStreamRef | null; syncContext: (showOthers: boolean) => void};
    session: {
        current: () => SessionLike | null;
        isOpen: () => boolean;
        /** 会话选中的账号/模型条目（只判存在性与取 model）。 */
        profileOf: (session: SessionLike | null) => unknown;
        /** 会话的模型条目（提示行要 model）。 */
        entryOf: (session: SessionLike | null) => {
            model?: string;
            /** 能力位（附件门禁按它判「未勾选图像/视频输入」）。 */
            modalities?: {image?: boolean; video?: boolean};
        } | null;
        /** 生成 / 压缩 / 起轮中（`includeCompactStarting` 把「准备压缩」也算忙）。 */
        busy: (sessionId?: string, options?: {includeCompactStarting?: boolean}) => boolean;
        /** 该会话正在资源重读（重读期间不许起轮）。 */
        reloading: (sessionId: string) => boolean;
        /** 把镜像流对齐到当前查看会话（宿主函数）。 */
        syncView: () => TurnStreamRef | null;
        /** 会话级提示条（chat 域能力，B12 起在 chat-factory，主文件解构沿用原名）。 */
        note: (sessionId: string, text: string, isError?: boolean) => void;
        /** 面板级提示条（ai-manage-dialogs 一族的能力）。 */
        showNote: AIFlash;
        persist: () => void;
        /** 起轮失败的统一文案（与手动发送 / 排队冲刷同一张表）。 */
        flashTurnStartFailure: (result: unknown) => void;
    };
    /** 宿主刷新出口（一律惰性箭头：多数是主文件靠后才构造的 const）。 */
    ui: {
        /** 重画 composer 接管区（force = 忽略 key 去重）。 */
        composerTakeover: (force?: boolean) => void;
        renderMessageQueue: () => void;
        renderMessages: (keepScroll?: boolean) => void;
        /** 就地更新一条 assistant 卡片（extra 目前只有 {session} 与 {liveTools, session}）。 */
        assistant: (wrap: Element, message: unknown, streaming: boolean, extra: {liveTools?: unknown[]; session: SessionLike}) => void;
        overlays: () => void;
        scrollBottom: (smooth: boolean) => void;
        scrollBtn: () => void;
        structure: () => void;
        outline: () => void;
        hostScroll: (host: Element) => void;
    };
    /** composer 能力（composerMod 一族，全是惰性箭头）。 */
    composer: {
        attachments: () => unknown[];
        setAttachments: (value: unknown[]) => void;
        renderAttachments: () => void;
        resizeInput: () => void;
        hideSlash: () => void;
        dropDraft: (sessionId: string) => void;
    };
    /** oneShot 压缩流（compactRun / compactRunOf 是纯函数，工厂直接 import，不占端口）。 */
    compact: {
        cancelOneShot: () => void;
        autoOnGateBlocked: () => void;
        /** 读会话上待执行的压缩意图（纯读，不清除；insight 域的 queuedCompactOf）。 */
        queuedOf: (session: SessionLike | null) => {needsConfirmation?: boolean} | null;
        /** 登记排队（insight 域 queueCompact）：{ok, merged, message}。 */
        queue: (session: SessionLike, options?: unknown) => {ok?: boolean; merged?: boolean; message?: string};
        /** 取消排队（insight 域 cancelQueuedCompact）。 */
        cancelQueue: (session: SessionLike) => {ok?: boolean; message?: string};
        /** 登记后尝试消费。正在生成或槽忙时保留意图。 */
        runPending: (session: SessionLike) => boolean;
    };
    /** 发送门禁（宿主 const 对象，引用稳定，内容实时变化）。 */
    gate: TurnCtxGateRef;
    /** 只暴露起轮 / 取消与所有权查询，不能改注册表。 */
    turnStart: Pick<ReturnType<typeof createAITurnRuntime>,
        'beginStartingTurn' | 'endStartingTurn' | 'cancelStartingTurn' | 'startSessionTurn' | 'startingTurns' | 'owns' |
        'beginStop' | 'scheduleStopFallback'>;
    /** 宿主 let 的读写口（pendingEdit / attachSeq / dismissedPlanApproval）。 */
    editState: {
        pending: () => unknown;
        clear: () => void;
        attachSeq: () => number;
        setAttachSeq: (value: number) => void;
        planApproval: () => string;
        setPlanApproval: (key: string) => void;
    };
    /** 停止链：一轮被打断时要撤掉的所有在飞副作用。 */
    stop: {
        /** 停子代理（`options.keepBackground` 时只停 blocking）。 */
        subAgents: (sessionId: string, options?: unknown) => void;
        /** 撤销在飞的自动审批分类请求（工具会转人工确认）。 */
        classifierJobs: (sessionId: string) => void;
        /** 取消在途顾问请求，释放工具等待与上游额度。 */
        advisorJobs: (sessionId: string) => void;
        approvals: (reason: string, sessionId?: string) => void;
        asks: (reason: string, sessionId?: string) => void;
        envCreations: (reason: string, sessionId?: string) => void;
        /** 系统接管宿主（引用稳定）。 */
        takeover: TurnSystemTakeoverHostRef;
        /** 信箱等待者（主文件后段构造，惰性 getter）。 */
        inbox: () => TurnInboxWaitersRef | null;
        /** 权限生命周期的统一出口（目前只发 'stop'）。 */
        lifecycle: (event: string, opts?: {session?: unknown}) => void;
        /**
         * 停止链对队列的三动作（ai-message-queue 的 steer 车道 + 暂停态）：
         * - queueFallbackSteerToQueue：停止不再丢弃 steer，降级为排队保留（bug 修复）。
         * - queuePause：用户主动停止后队列暂停自动冲刷，等用户点【继续】。
         * - queueResume：用户点【继续】解除暂停并立即冲刷队首。
         */
        queueFallbackSteerToQueue: (sessionId: string) => void;
        queuePause: (sessionId: string) => void;
        releaseDesktop: (sessionId: string) => void;
        queueResume: (sessionId: string) => void;
        haltGoal?: (sessionId: string) => void;
        flash: AIFlash;
    };
    /** 消息动作（retryLast 转调的重生成）。 */
    actions: {regenerateLast: (sessionOverride?: unknown) => void};
    /** Wails 绑定面（本文件只用 AIStop / AIStopShellRun 两个口）。 */
    backend: Backend;
    /** 回合收尾与桌面通知（finishStream 在 roundRunner 装配后才有，惰性）。 */
    round: {
        finishStream: (stream: unknown) => void;
        notifyDesktop: (options: {kind: string; title: string; body: string; sessionId?: string}) => void;
        /** 失败标记：写 session.unread='error'（force 绕过「正在看该会话就不标」的抑制），列表红点 */
        markSessionFailed: (session: SessionLike) => void;
    };
    /** 思考循环卡的超时来源（getter：实时读「提问超时」设置；0 = 不限时 → 工厂侧兜底 120 s）。 */
    guardCfg: {timeoutSec: () => number};
    /** 工具卡渲染与多宿主落点（宿主能力）。 */
    cards: {
        toolMessage: (host: Element, message: unknown, options: unknown, session: SessionLike) => void;
        sideChatInto: (root: Element, sessionId: string, keepScroll: boolean) => void;
        hostOf: (sessionId: string) => Element | null;
        hasHost: (sessionId: string) => boolean;
        /** 增量渲染的落点接管：挂进活跃轮区间内返回 true；关闭 / 无登记时返回 false。 */
        placeToolCard: (host: Element, session: SessionLike, wrap: Element, messageIndex: number) => boolean;
    };
};

/**
 * turn 域的返回面（who：ai-panel 经薄转发调用的 34 个入口）。
 *
 * 与 `TurnPorts` 同口径：会话/流用 `SessionLike` / `TurnStreamRef`，宿主任意对象用
 * `unknown`。这里**不是** deps 契约（守卫不管它），但返回面同样是「拼错了运行时才炸」的
 * 地方，所以一并收窄。`newAssistantMessage` 的产物给渲染链读，故用 `TurnAssistantMessage`。
 */
export type TurnDomain = {
    streamOf: (sessionId?: string) => TurnStreamRef | null;
    compactOf: (sessionId?: string) => unknown;
    sessionById: (id?: string) => TurnSessionRef | null;
    syncSendStopButtons: (busy: boolean) => void;
    syncCtxCompactButton: () => void;
    /**
     * 手动压缩的统一入口（按钮 / 右键菜单 / /compact / 支线）。
     * 已排队再点 = 取消（toggle 默认 true）；生成中 = 登记排队；空闲 = 立即压缩。
     * `opts.session` 让支线标签页指定自己的会话，`opts.toggle:false` 让 /compact 只合并不取消。
     * 返回 true = 已受理（立即执行 / 排队 / 取消），false = 被 oneShot 或校验拒绝。
     */
    requestCompactSmart: (options?: unknown, opts?: {session?: SessionLike | null; toggle?: boolean}) => boolean;
    /** 登记一次手动压缩排队（重复请求覆盖合并）。 */
    queueManualCompact: (options?: unknown, sessionOverride?: SessionLike | null) => void;
    /** 取消已排队的手动压缩。 */
    cancelManualCompact: (sessionOverride?: SessionLike | null) => void;
    syncModeTogglesRunning: () => void;
    setStreamingUI: () => void;
    /** 回写上下文门禁两档（percent 供展示）。 */
    setCtxGate: (next: {blocked?: unknown; compactBlocked?: unknown; percent?: unknown} | null) => void;
    syncArchivedBanner: (archived: boolean) => void;
    updateSendState: () => void;
    scheduleStreamRender: (target?: TurnStreamRef) => void;
    newAssistantMessage: (profile: {name?: string} | null, entry?: {model?: string} | null) => TurnAssistantMessage;
    appendToolCard: (session: SessionLike, toolMessage: unknown) => void;
    refreshToolWrap: (session: SessionLike, toolMessage: unknown) => void;
    sendAppMessage: (options: unknown) => Promise<boolean>;
    beginStartingTurn: (sessionId: string) => number;
    endStartingTurn: (sessionId: string, token: number) => void;
    cancelStartingTurn: (sessionId: string) => number;
    canAutoStartTurn: (sessionId?: string) => {ok: boolean; reason: string};
    /**
     * 起轮结果。实现内部返回 `any`（`startSessionTurnInner` 是注入的，形状随起轮内核），
     * 但消费面只读这几个字段（`ok` / `reason` 决定是否闪失败提示，`message` 是给用户看的
     * 细节，`edit` 为 true 表示这是编辑重发）。声明成 unknown 会让每个消费方各写一份断言，
     * 所以在这里收敛：**允许实现多带字段（结构化子类型），但保证这四个读得到**。
     */
    startSessionTurn: (session: SessionLike, text: string, options?: unknown) => Promise<TurnStartOutcome>;
    clearPendingEdit: () => void;
    submitText: (text: string, truncateAt?: number | null, extra?: unknown) => Promise<boolean>;
    patchAssistantCard: (session: SessionLike, assistant: unknown, streaming: boolean) => void;
    isPlanApprovalDismissed: (key: string) => boolean;
    dismissPlanApproval: (key: string) => void;
    requestLoopGuardTakeover: (stream: TurnStreamRef, assistant: unknown, stats: unknown, onScreen: boolean) => void;
    applyLoopGuardOutcome: (stream: TurnStreamRef, assistant: unknown, outcome: unknown) => void;
    cancelLoopGuardPrompt: (stream: TurnStreamRef, reason: unknown) => void;
    handleThinkLoopGuard: (stream: TurnStreamRef, delta: string, onScreen: boolean) => void;
    settleInterruptedTool: (session: SessionLike, toolMessage: unknown) => void;
    stopRunningToolMessages: (sessionId: string, reason?: string) => void;
    stopGeneration: (target?: TurnStreamRef | null, byUser?: boolean, options?: unknown) => void;
    retryLast: (sessionOverride?: TurnSessionRef | null) => void;
};

export function createTurnDomain(ports: TurnPorts): TurnDomain {
    const el = ports.el;

    // 宿主函数的本地别名：让搬进来的函数体与 ai-panel.js 原文逐字对齐，diff 只剩端口。
    const currentSession = ports.session.current;
    const isOpen = ports.session.isOpen;
    const profileOf = ports.session.profileOf;
    const entryOf = ports.session.entryOf;
    const isSessionBusy = ports.session.busy;
    const syncStreamView = ports.session.syncView;
    const noteForSession = ports.session.note;
    const showNote = ports.session.showNote;
    const persistSessions = ports.session.persist;
    const flashTurnStartFailure = ports.session.flashTurnStartFailure;
    const updateComposerTakeover = ports.ui.composerTakeover;
    const renderMessageQueue = ports.ui.renderMessageQueue;
    const renderMessages = ports.ui.renderMessages;
    const updateAssistantElement = ports.ui.assistant;
    const positionOverlays = ports.ui.overlays;
    const scrollToBottom = ports.ui.scrollBottom;
    const updateScrollButton = ports.ui.scrollBtn;
    const notifyStructure = ports.ui.structure;
    const scheduleOutlineSync = ports.ui.outline;
    const stickHostScroll = ports.ui.hostScroll;
    const getAttachments = ports.composer.attachments;
    const setAttachments = ports.composer.setAttachments;
    const renderAttachments = ports.composer.renderAttachments;
    const resizeInput = ports.composer.resizeInput;
    const hideSlash = ports.composer.hideSlash;
    const dropComposerDraft = ports.composer.dropDraft;
    const cancelOneShot = ports.compact.cancelOneShot;
    const autoCompactOnGateBlocked = ports.compact.autoOnGateBlocked;
    const queuedCompactOf = ports.compact.queuedOf;
    const queueCompact = ports.compact.queue;
    const cancelQueuedCompact = ports.compact.cancelQueue;
    const runPendingCompact = ports.compact.runPending;
    const ctxGate = ports.gate;
    const {startingTurns, beginStartingTurn, endStartingTurn, cancelStartingTurn, startSessionTurn} = ports.turnStart;
    const systemTakeoverHost = ports.stop.takeover;
    const stopSubAgentsOf = ports.stop.subAgents;
    const cancelClassifierJobs = ports.stop.classifierJobs;
    const cancelPendingApprovals = ports.stop.approvals;
    const cancelPendingAsks = ports.stop.asks;
    const cancelPendingEnvCreations = ports.stop.envCreations;
    const inboxWaitersOf = ports.stop.inbox;
    const runLifecycle = ports.stop.lifecycle;
    const flash = ports.stop.flash;
    const regenerateLast = ports.actions.regenerateLast;
    const notifyDesktop = ports.round.notifyDesktop;
    const markSessionFailed = ports.round.markSessionFailed;
    const finishStream = ports.round.finishStream;
    const hostContainer = ports.cards.hostOf;
    const hasHost = ports.cards.hasHost;
    const renderSideChatInto = ports.cards.sideChatInto;
    const renderToolMessage = ports.cards.toolMessage;
    const LOOP_GUARD_FALLBACK_SEC = 120;
    // 思考循环卡的超时跟设置里的「提问超时」走（构造期只存 getter，改设置立即生效）。
    // 思考是流式、没有工具轮那样的天然阻塞点，所以 0（不限时）不能真的无限挂——
    // 落一个明确兜底并写进卡面底注（同一个数，别在两处各写一份）。
    function loopGuardTimeoutSec(): number {
        const asked = Math.max(0, Number(ports.guardCfg.timeoutSec()) || 0);
        return asked > 0 ? asked : LOOP_GUARD_FALLBACK_SEC;
    }

    // ---------- 会话级查询（工单点名：搬走后主文件留同名薄转发） ----------

    function streamOf(sessionId: any) {
        return sessionId ? (ports.streams.get(sessionId) || null) : null;
    }

    function compactOf(sessionId: any) {
        return compactRunOf(sessionId);
    }

    function sessionById(id: any) {
        return sessionList().find((session: any) => session.id === id) || null;
    }

    // ---------- 流式对话（发送 / 停止 UI 与门禁） ----------

    // 「发送 / 停止」按钮显隐：空闲显示发送；生成中若输入区已有内容（文字 / 图片），保持「发送」；输入区为空才切回「停止」。
    function syncSendStopButtons(busy: boolean): void {
        // 生成中有内容时按钮仍叫「发送」，三手势保持可用：点击 = 排队、Ctrl+点击 = 插话、Ctrl+Shift+点击 = 抢占（tooltip 同步展示）。
        const hasContent = !!(el.input && el.input.value.trim())
            || getAttachments().some((item: any) => item.kind === 'image');
        const showStop = busy && !hasContent;
        if (el.stop) el.stop.classList.toggle('hidden', !showStop);
        if (el.send) el.send.classList.toggle('hidden', showStop);
        if (el.send) el.send.dataset.tip = (busy && hasContent)
            ? '发送消息 Enter\n插话 Ctrl + Enter\n抢占 Ctrl + Shift + Enter'
            : '发送';
    }

    // 只显示当前会话的执行态，其他会话占用摘要槽时允许排队。
    function syncCtxCompactButton(): void {
        if (!el.ctxPopCompact) return;
        const viewing = currentSession();
        const oneShot = compactOf(viewing?.id);
        const queued = !oneShot && queuedCompactOf(viewing);
        el.ctxPopCompact.disabled = !!oneShot?.committing;
        el.ctxPopCompact.classList.toggle('is-queued', !!queued);
        if (oneShot) {
            el.ctxPopCompact.textContent = oneShot.committing ? '正在保存压缩结果' : '取消本次压缩';
            el.ctxPopCompact.dataset.tip = '只取消摘要，不停止主任务';
        } else if (queued) {
            el.ctxPopCompact.textContent = queued.needsConfirmation ? '待确认 · 点击取消' : '已排队 · 点击取消';
            el.ctxPopCompact.dataset.tip = queued.needsConfirmation
                ? '上次请求未执行。输入 /compact 重新确认，或点击取消'
                : '当前回复或工具组结束后尝试压缩，点击取消';
        } else {
            el.ctxPopCompact.textContent = '压缩上下文';
            delete el.ctxPopCompact.dataset.tip;
        }
    }

    // ---------- 手动压缩：生成中排队、安全点执行 ----------
    // 单个待办、重复请求覆盖合并；按钮 / 附件菜单 → 指令 / /compact / 支线走同一套入口。
    // 提示走面板底部提示条；支线标签页（面板当前会话不是它）走全局 toast。

    // noteForSession 对「没在看的会话」直接 return（chat-factory 的防串台守卫），
    // 用它会让支线的排队提示凭空消失，所以跨会话一律降级 flash。
    function compactNotice(session: SessionLike | null, text: string, isError?: boolean): void {
        const viewing = currentSession();
        if (session && (!viewing || viewing.id !== session.id)) flash(text, !!isError);
        else showNote(text, !!isError);
    }

    function queueManualCompact(options: unknown = {}, sessionOverride?: SessionLike | null): boolean {
        const session = sessionOverride || currentSession();
        if (!session) return false;
        const result = queueCompact(session, {...((options as any) || {}), trigger: 'manual'}) || {};
        const started = result.ok && runPendingCompact(session);
        syncCtxCompactButton();
        if (!started) compactNotice(session, result.message || '已登记压缩。', result.ok === false);
        return !!started || (!!result.ok && !!queuedCompactOf(session));
    }

    function cancelManualCompact(sessionOverride?: SessionLike | null): void {
        const session = sessionOverride || currentSession();
        if (!session) return;
        const result = cancelQueuedCompact(session) || {};
        syncCtxCompactButton();
        compactNotice(session, result.message || '已取消排队的压缩。', result.ok === false);
    }

    /**
     * 手动压缩的统一入口：本会话摘要执行时按钮可取消；已排队按 toggle 取消或覆盖合并；
     * 生成中登记排队；空闲立即执行。返回是否已受理。
     */
    function requestCompactSmart(options: unknown = {}, opts?: {session?: SessionLike | null; toggle?: boolean}): boolean {
        const session = (opts && opts.session) || currentSession();
        if (!session) return false;
        const job = compactOf(session.id);
        if (job) {
            if (job.committing) {
                compactNotice(session, '正在保存压缩结果，请完成后再操作。', false);
                return false;
            }
            if (opts?.toggle !== false) {
                cancelOneShot();
                return true;
            }
            const focus = String((options as any)?.instruction || '').slice(0, 500);
            if (job.trigger?.kind === 'manual' && (!focus || job.trigger.instruction === focus)) return true;
            if (!queueManualCompact(options, session)) return false;
            cancelOneShot();
            compactNotice(session, '重点已更新，旧摘要已取消，已发生的模型用量仍计费。', false);
            return true;
        }
        if (queuedCompactOf(session) && opts?.toggle !== false) {
            cancelManualCompact(session);
            return true;
        }
        return queueManualCompact(options, session);
    }

    // 会话运行中禁用「计划」「隔离」两个用户入口（纯 UI 防误触）：
    // 底层 setPlanMode 的 force / worktree.blockFor 的 allowRunning 守卫仍留给 AI 工具路径，
    // 这里只在用户点击层拦一道——AI 自己调用工具进入两种模式不受影响。
    // 判断口径与底层守卫一致：当前查看会话的流或压缩在跑就算运行中。
    function syncModeTogglesRunning(): void {
        const session = currentSession();
        const running = !!(session && isSessionBusy(session.id));
        // 用 disabled 完整禁用（鼠标 / 键盘 Tab+Enter / 读屏都拦），外观由 CSS 覆盖成不灰显——
        // 用户反馈的是「灰显难看」，不是要放开键盘。只用 pointer-events:none 的
        // mode-locked 会让键盘绕过，且丢失 disabled 语义，故不采用。
        if (el.plan) el.plan.disabled = running;
        if (el.worktreeToggle) el.worktreeToggle.disabled = running;
    }

    // composer 的「发送 / 停止」始终只看当前查看会话自己的流：
    // 别的会话在生成不影响这里（每个会话一条独立流），因此无需外部传入 active。
    function setStreamingUI(): void {
        syncStreamView();
        syncCtxCompactButton();
        syncModeTogglesRunning();
        const viewing = currentSession();
        const compact = compactOf(viewing && viewing.id);
        const mirrorStream = ports.mirror.stream();
        const busy = !!mirrorStream || !!compact;
        syncSendStopButtons(busy);
        if (el.input) {
            el.input.placeholder = compact
                ? '正在压缩上下文：消息将排队'
                : busy
                    ? '输入消息：Enter 排队 · Ctrl+Enter 插话 · Ctrl+Shift+Enter 抢占'
                    : idlePlaceholder(viewing);
        }
        updateSendState();
        updateComposerTakeover();
        if (mirrorStream) {
            // 提示本轮实际使用的模型；对话中切换模型要到下一条消息才生效
            const running = (mirrorStream.profileCfg && mirrorStream.profileCfg.model) || (entryOf(currentSession()) || {}).model || '';
            if (el.hint) el.hint.textContent = composerGenerationHint(viewing, running);
        } else if (compact) {
            if (el.hint) el.hint.textContent = '正在压缩上下文…';
        }
        renderMessageQueue();
    }

    // 发送门禁（上下文超过窗口 100% 即禁止发送）：updateCtxBanner 按当前会话估算回写
    // （ai-manage-dialogs → setCtxGate），本处只消费；percent 一并留存供后续展示。
    // compactBlocked（估算 >100%）：压缩请求也发不出去，UI 各处按档区分出口文案。
    // 每次渲染/切会话都会走 updateContextCount → updateCtxBanner 刷新，无会话切换残留。
    function setCtxGate(next: any): void {
        const blocked = !!(next && next.blocked);
        const compactBlocked = !!(next && next.compactBlocked);
        const percent = Number(next && next.percent) || 0;
        const changed = ctxGate.blocked !== blocked || ctxGate.compactBlocked !== compactBlocked;
        ctxGate.blocked = blocked;
        ctxGate.compactBlocked = compactBlocked;
        ctxGate.percent = percent;
        if (changed) updateSendState();
    }

    // 归档会话只读态：横幅 + composer 置灰 + 输入框只读，由 updateSendState 统一驱动
    // （切会话 / 归档 / 取消归档都会走它）。横幅自带「取消归档」出口，不必去会话菜单翻。
    function idlePlaceholder(session: unknown) {
        return isChatSession(session) ? '随便问点什么' : '发消息或粘贴图片；/ 调用指令，@ 提及文件';
    }

    function syncArchivedBanner(archived: any): void {
        const on = !!archived;
        if (el.archivedBanner) el.archivedBanner.classList.toggle('hidden', !on);
        if (el.composer) el.composer.classList.toggle('is-archived', on);
        if (el.input) {
            el.input.readOnly = on;
            el.input.placeholder = on
                ? '此会话已归档，不能发送消息'
                : idlePlaceholder(currentSession());
        }
    }

    const privacyBanner = createAIPrivacyBanner({
        getInputEl: () => el.input,
        getAttachments: () => getAttachments(),
        getCurrentSession: () => currentSession(),
        getAccountPrivacy: (session) => normalizeAccountPrivacy((profileOf(session) as any)?.privacy),
        persistSession: () => persistSessions(),
        renderMessages: () => ports.ui.renderMessages(),
        openPrivacySettings: () => {
            const b = ports.backend as any;
            if (typeof b?.OpenSettingsWindow === 'function') void Promise.resolve(b.OpenSettingsWindow('privacy', '')).catch((err: unknown) => { console.warn('打开隐私设置失败', err); });
        },
    });

    function updateSendState(): void {
        privacyBanner.scheduleRefresh();
        if (!el.send) return;
        if (sessionsPending()) {
            // 会话列表还没读回来：此时发送会落到占位会话上，读盘一完成就被替换掉（消息丢失）。
            // 只读盘最初几百毫秒，直接禁用并说明原因。
            syncArchivedBanner(false);
            el.send.disabled = true;
            syncSendStopButtons(false);
            el.send.dataset.tip = '正在读取会话…';
            ports.streams.syncContext(false);
            if (el.hint) el.hint.textContent = '正在读取会话…';
            return;
        }
        syncStreamView();
        const session = currentSession();
        const hasProfile = !!profileOf(session);
        const viewingId = (session || {}).id;
        const busy = isSessionBusy(viewingId);
        // 会话维度的门禁与起轮内核同源（ai-session-scope.js 的 canSendMessage）：
        // 忙**不禁用**——生成中点发送是排队 / 插话 / 抢占三手势（见 syncSendStopButtons）；
        // 归档 / 正文读取失败两处必须与内核一致，否则用户会先被问「将丢弃之后的 N 条对话」再失败。
        const gate = canSendMessage(session, {busy});
        const archived = gate.reason === 'archived';
        const loadFailed = gate.reason === 'load_failed';
        const hasText = !!(el.input && el.input.value.trim());
        const attachedItems = getAttachments();
        const hasImages = attachedItems.some((item: any) => item.kind === 'image');
        const hasVideos = attachedItems.some((item: any) => item.kind === 'video');
        const hasTextAttachments = attachedItems.some((item: any) => item.kind !== 'image' && item.kind !== 'video');
        const imageEntry = (hasImages || hasVideos) ? entryOf(currentSession()) : null;
        const imageBlocked = !!imageEntry && imageEntry.modalities && imageEntry.modalities.image === false;
        // 视频与图像共用发送门禁：附加后模型条目被改掉能力位时在这里兜底拦下
        const videoBlocked = hasVideos && !!imageEntry && imageEntry.modalities && imageEntry.modalities.video === false;
        // 上下文门禁与发送共用一个口径（AI_CTX_SEND_BLOCK_RATIO，判定回写在 setCtxGate）：
        // 超限时任何发送（含排队/插话/抢占手势）都会被预检拒绝，按钮直接禁用并说明原因
        // /compact is dispatched as a local command, not a new conversation turn.
        const localCompact = /^\/compact(?:\s|$)/i.test((el.input?.value || '').trim());
        const ctxOverLimit = ctxGate.blocked && !localCompact;
        syncArchivedBanner(archived);
        const bridgeCommand = isBridgeSendCommand(el.input?.value || '');
        el.send.disabled = Boolean(!gate.ok || (!bridgeCommand && (!hasProfile || imageBlocked || videoBlocked || ctxOverLimit ||
            (!hasText && !hasImages && !hasVideos && !hasTextAttachments))));
        syncSendStopButtons(busy);
        if (!busy && el.hint) {
            // 归档态由上面的横幅统一说明（含取消归档出口），这里不再重复那行小灰字
            el.hint.textContent = archived
                ? ''
                : (loadFailed
                    ? '会话正文读取失败，已禁止追加；可清空该会话或检查 ai-sessions 目录'
                    : (imageBlocked ? '当前模型未勾选图像输入：请移除图片或在模型设置中开启'
                        : (videoBlocked ? '当前模型未勾选视频输入：请移除视频或在模型设置中开启'
                            : (ctxOverLimit ? (ctxGate.compactBlocked
                                    ? '上下文超过模型上限：可压缩（/compact，摘要略粗）或切换更大上下文的模型'
                                    : '上下文超过发送上限：请先压缩上下文（/compact）')
                                : (hasProfile ? '' : '未配置 AI')))));
        }
        ports.streams.syncContext(!busy && !archived && !el.hint?.textContent);
    }

    function scheduleStreamRender(target?: any): void {
        const s = target || syncStreamView();
        if (!s || s.renderTimer) return;
        s.renderTimer = setTimeout(() => {
            s.renderTimer = 0;
            if (!ports.turnStart.owns(s)) return;
            // 在帧执行时再查宿主，切页或卸载后不能写入另一页的同下标消息。
            const host = hostContainer(s.sessionId);
            if (!host) return;
            const forPanel = host === el.messages;
            const session = forPanel ? currentSession() : sessionById(s.sessionId);
            if (!session || session.id !== s.sessionId) return;
            const index = session.messages.indexOf(s.assistant);
            if (index < 0) return;
            const wrap = host.querySelector('.ai-msg.assistant[data-ai-idx="' + index + '"]');
            if (!wrap) {
                if (!forPanel) renderSideChatInto(host,session.id,true);
                return;
            }
            // 流式中的工具调用占位（name 已到、参数还在增量接收）随帧一起更新；
            // key = toolCalls 的序号，供占位行缓存 ± 统计与旧文件基线
            const liveTools: any[] = [];
            for (const [key, call] of s.toolCalls.entries()) {
                if (call.name) liveTools.push({key, name: call.name, arguments: call.arguments});
            }
            updateAssistantElement(wrap, s.assistant, true, liveTools.length ? {liveTools, session} : {session});
            if (!forPanel) {
                stickHostScroll(host);
                return;
            }
            positionOverlays();
            if (stickBottomOn()) scrollToBottom(false);
            else updateScrollButton();
        }, 80);
    }

    function newAssistantMessage(profile: any, entry?: any): any {
        // 不传 entry 时按当前会话解析（后台会话调用点都显式传）
        const resolved = entry === undefined ? entryOf(currentSession()) : entry;
        const entryRef = resolved;
        return {
            role: 'assistant',
            content: '',
            reasoning: '',
            thinkingSignature: '',
            model: entryRef && entryRef.model ? entryRef.model : (profile && profile.name ? profile.name : ''),
            // 记录当轮账号名：每轮用量浮层要显示「提供方 / 模型」，切模型后老消息仍要显示对的账号
            modelAccount: profile && profile.name ? profile.name : '',
            // 账号唯一 id 与供应商：使用统计按 id 归并（同名账号不合并、改名不分裂），
            // 分组不参与统计——存的是当轮实际账号，不是组。
            modelAccountId: profile && profile.id ? profile.id : '',
            modelProvider: profile && profile.provider ? profile.provider : '',
            ts: Date.now(),
            status: 'streaming',
            usage: null,
            statusCode: 0,
            error: '',
            toolCalls: [],
        };
    }

    // 工具循环增量挂卡：新工具消息只 append 自己的卡，不全量重建消息区——
    // renderMessages 的全量重建会把前面所有工具卡的 spinner 动画重启
    // （AI 连续跑工具时当前执行中的卡疯狂闪烁）。
    // 多宿主：落点由 hostContainer 决定——面板正在看落面板，否则落支线标签页容器
    // （流式中的标签页轮询全量重绘仍会跑，增量挂卡只是把两次轮询之间的空窗补上）。
    function appendToolCard(session: any, toolMessage: any): void {
        const host = hostContainer(session && session.id);
        if (!host) return;
        const forPanel = host === el.messages;
        const index = session.messages.indexOf(toolMessage);
        if (index < 0) return;
        // 上一句 assistant 还停在「最终回答」形态（流式期间画在折叠体外）：工具续轮不走
        // finishStream 重绘，直接挂卡会让它排到该回复的思考条前面（顺序倒挂）。整轮重绘
        // 让 renderTurn 把这条 assistant 归回过程项，思考回到链内、工具卡排在其后。
        if (shouldRebuildBeforeToolCard(host, index - 1, session.messages[index - 1])) {
            if (forPanel) renderMessages(true);
            else renderSideChatInto(host, session.id, true);
            return;
        }
        const wrap = document.createElement('div');
        wrap.className = 'ai-msg tool';
        wrap.dataset.aiIdx = String(index);
        renderToolMessage(wrap, toolMessage, undefined, session);
        // 增量渲染开启时由执行器把卡挂进所属活跃轮的折叠体（S1：与整轮渲染的归属一致，
        // 下一次重绘不会出现「卡从顶层跳进折叠体」的重复或跳变）；关闭时走原来的落点。
        const placed = ports.cards.placeToolCard(host, session, wrap, index);
        if (!placed) {
            // 流式状态条（看板娘条）钉在消息区最底：新工具卡插到它之前，别把它顶上去
            const bar = host.querySelector('.ai-streaming-bar');
            if (bar) host.insertBefore(wrap, bar);
            else host.appendChild(wrap);
        }
        if (forPanel) {
            notifyStructure();
            scheduleOutlineSync();
            if (stickBottomOn()) scrollToBottom(false);
            else updateScrollButton();
        } else {
            stickHostScroll(host);
        }
    }

    function refreshToolWrap(session: any, toolMessage: any): void {
        const sessionId = session && session.id;
        if (!hasHost(sessionId)) return;
        const host = hostContainer(sessionId);
        if (!host) return;
        const forPanel = host === el.messages;
        const index = session.messages.indexOf(toolMessage);
        const wrap = host.querySelector('.ai-msg.tool[data-ai-idx="' + index + '"]');
        if (!wrap) {
            if (forPanel) renderMessages(true);
            else renderSideChatInto(host, sessionId, true);
            return;
        }
        // 展开→折叠的状态翻转：整卡重建后新节点一出生就折叠，纯 CSS transition 不会触发。
        // 用 Web Animations 从旧高度补一段收缩（工具卡跑完自动折起时消息区不再瞬间跳一截）。
        const oldCard = wrap.querySelector('.ai-tool-card');
        const wasExpanded = !!(oldCard && !oldCard.classList.contains('collapsed') && oldCard.querySelector('.ai-tool-body'));
        const oldHeight = wasExpanded ? oldCard.getBoundingClientRect().height : 0;
        wrap.innerHTML = '';
        renderToolMessage(wrap, toolMessage, undefined, session);
        const newCard = wrap.querySelector('.ai-tool-card');
        let foldAnim: any = null;
        if (wasExpanded && newCard && newCard.classList.contains('collapsed') && oldHeight > 0) {
            const newHeight = newCard.getBoundingClientRect().height;
            const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            // height 动画参与布局、逐帧改变 scrollHeight：下方要逐帧补底（见 follow）。
            if (shouldAnimateLayout(oldHeight, newHeight, reduce, typeof newCard.animate === 'function')) {
                foldAnim = newCard.animate(heightKeyframes(oldHeight, newHeight), LAYOUT_MOTION_OPTIONS);
            }
        }
        // 卡片原位更新后高度可能变化（如 diff 展开）：跟随底部，避免把文档末尾的流式状态条顶出视口
        if (forPanel) {
            if (stickBottomOn()) scrollToBottom(false);
            else updateScrollButton();
            // 折叠动画期间卡片布局高度持续变小：贴底态逐帧跟，否则动画结束停在离底部一截的位置。
            // 用户上滚会解除 stickBottom，跟随自然停止，不夺滚动权。
            if (foldAnim) {
                const follow = () => {
                    if (foldAnim.playState === 'finished') return;
                    if (stickBottomOn()) scrollToBottom(false);
                    requestAnimationFrame(follow);
                };
                requestAnimationFrame(follow);
            }
        } else {
            stickHostScroll(host);
        }
    }

    // 通用应用消息：任意功能向当前会话注入一条带来源标识的「应用消息」卡片，交给 AI 执行。
    // 调用：aiPanel.sendAppMessage({kind: 'git', label: 'Git 快捷操作 · 提交代码', content: prompt})
    // kind 决定默认图标（见 ai-app-message.js），也可用 icon 指定 icons.js 里登记的图标。
    function sendAppMessage(options: any): Promise<boolean> {
        const source = options || {};
        const content = aiTextOf(source.content).trim();
        if (!content) return Promise.resolve(false);
        return submitText(content, null, {app: normalizeAppMessage(source)});
    }

    // ---------- 起轮门禁（会话级启动内核的登记与判定） ----------

    // 后台通知 / 定时任务等“外部自动起轮”的统一门禁。比普通 isSessionBusy 多两层：
    // 资源重读中不能写；已有起轮流程在飞时不能并行再起一个。startSessionTurn 自己不能使用
    // 本函数，因为它在入口就会把当前 id 加进 startingTurns，否则会把自己判成忙。
    function canAutoStartTurn(sessionId: any): {ok: boolean; reason: string} {
        const id = String(sessionId || '');
        if (!id || !sessionById(id)) return {ok: false, reason: 'no_session'};
        if (isSessionBusy(id, {includeCompactStarting: true})) return {ok: false, reason: 'busy'};
        if (ports.session.reloading(id)) return {ok: false, reason: 'reloading'};
        if (startingTurns.has(id)) return {ok: false, reason: 'starting'};
        return {ok: true, reason: ''};
    }

    // 原地编辑态（宿主 let）：模块只清空，不持有（TE4）。
    function clearPendingEdit(): void {
        ports.editState.clear();
    }

    // ---------- 起轮编排的 UI 路径（TE4） ----------

    const {clearComposerOnSubmit,restoreComposerAfterFailure}=createComposerSubmission({
        el,currentSession,getAttachments,setAttachments,renderAttachments,resizeInput,hideSlash,dropComposerDraft,
    });

    // UI 路径：读输入区（正文 + 附件）→ 交内核起轮 → 清空输入区并刷新当前视图。
    // 会话 / 预算 / 后端校验全在内核里，这里只把失败原因翻成用户提示。
    // extra.composerSubmit = 本次提交来自输入区（Enter / 发送按钮）：正文与附件**当场**清空，
    // 起轮失败再按快照回填（见上面两个函数）；其他来源（计划卡 / 编辑重发 / 排队冲刷 / 后台唤醒）
    // 不动输入区，只有非输入区来源沿用「落盘后清输入区」的旧口径。
    const pendingSubmits = new Map<string | null, symbol>();
    async function submitText(text: any, truncateAt?: any, extra?: any): Promise<boolean> {
        let value = String(text == null ? '' : text).trim();
        // 虚拟宿主已通过同一个 composer 消费快照。禁止读取面板的草稿、编辑态和额度提示。
        const target=extra?.sessionHost;
        if (target && (sessionById(target.id)!==target || !Array.isArray(extra.attachments))) return false;
        // extra.attachments（重试重发）：附件由调用方直传，不经输入区附件条——不读 composer 就
        // 不能在收尾时清它，否则会把用户输入区里现有的附件一起吞掉（见下面的清理分支）。
        const directAttachments = extra && Array.isArray(extra.attachments) ? extra.attachments.slice() : null;
        // 数组本身先复制：早清会整体替换 composer 的附件容器，后续分组必须用提交时的快照。
        const attached = directAttachments || (getAttachments() || []).slice();
        // 对话引用拼进 user content 前缀：随消息落盘、压缩不丢，且不重复注入 <attachments>。
        const quoteMarkup = quoteMarkupFromAttachments(attached);
        if (quoteMarkup) value = value ? quoteMarkup + '\n\n' + value : quoteMarkup;
        // 上下文门禁（斜杠命令不经过这里，/compact 出路不受影响）：提醒条同一口径的快速拒绝，
        // 权威预检仍在 startSessionTurn（按新消息重新估算）
        if (!target && ctxGate.blocked) {
            flash(ctxGate.compactBlocked
                ? '上下文已超过模型上限：可压缩上下文（/compact，摘要略粗），或切换更大上下文的模型'
                : '上下文已超过发送上限，请先压缩上下文（/compact）或减少附件', true);
            autoCompactOnGateBlocked();
            return false;
        }
        const session = target || currentSession();
        const sessionId = session && session.id;
        const fromComposer = !target && !!(extra && extra.composerSubmit);
        const attachedSnapshot = fromComposer ? attached.slice() : [];
        const switchSessionId = sessionId ? String(sessionId) : ''; // 单次放行：提交受理即复位 Switch 开；预检失败恢复关
        const rawPassRequested = !target && !!switchSessionId && !getComposerSwitchChecked(switchSessionId), rawValuesList = rawPassRequested ? Array.from(computeRawValuesForText(value, attached)) : undefined;
        const inputSnapshot = el.input && !target ? String(el.input.value || '') : '';
        const attachmentSeq = target ? 0 : ports.editState.attachSeq();
        // 「输入区还停在提交那一刻」的判定：会话没切、正文没被改、附件序号没动。
        const canClearComposer = () => !!sessionId && String((currentSession() || {}).id || '') === String(sessionId) &&
            (!el.input || String(el.input.value || '') === inputSnapshot) && ports.editState.attachSeq() === attachmentSeq;
        // 输入区提交：正文与附件在这里同步清空，不再等 onStarted。onStarted 排在整段起轮前置
        // （上下文组装 / 写盘排空 / 租约 / 钩子）与一次全量消息区重绘之后，用户看到的是
        // 「按了回车没反应」；附件原先还要再等第二次上下文组装，于是两者消失时间还对不上。
        if (fromComposer) clearComposerOnSubmit(sessionId, attachedSnapshot);
        const submission = Symbol();
        pendingSubmits.set(sessionId, submission);
        const ownsSubmission = () => pendingSubmits.get(sessionId) === submission;
        if (rawPassRequested) setComposerSwitchChecked(switchSessionId, true);
        let result: any;
        try {
            result = await startSessionTurn(session, value, {
                truncateAt,
                allowPendingEdit: !target,
                privacyRawValues: (extra as any)?.privacyRawValues ?? rawValuesList,
                app: extra && extra.app,
                // 跨会话来源（ai_new_session 从别的会话发来的消息）：只做标记，不改发送语义
                crossSession: extra && extra.crossSession,
                // 排队消息轮末冲刷等代发路径：用户可能正上翻阅读，不抢滚动位置（贴底态照常跟随）
                preserveScroll: !!(extra && extra.preserveScroll),
                // 附件分组与排队冲刷 / 原地编辑共用 ai-quote.js 的 groupAttachmentsForTurn
                attachments: groupAttachmentsForTurn(attached),
                // 落盘之后：输入区提交只作废草稿（正文已在提交时清空，防切会话时草稿复活）；
                // 非输入区来源沿用旧口径，在这里清输入区。
                onStarted: () => {
                    // 输入区来源已在提交瞬间消费草稿。此时可能已经切到了别处，旧 id 下是用户的新草稿。
                    if (target || fromComposer || !ownsSubmission()) return;
                    // 只清理提交时的会话与输入快照；异步起轮期间用户切会话或继续输入时不能误清。
                    if (!canClearComposer()) return;
                    if (el.input) {
                        el.input.value = '';
                        resizeInput();
                    }
                    hideSlash();
                    if (sessionId) dropComposerDraft(sessionId);
                },
            });
            if (target) extra.onHostResult?.(result);
            if (!ownsSubmission()) return !!result.ok;
        } catch (e) {
            if (rawPassRequested && rawValuesList?.length) setComposerSwitchChecked(switchSessionId, false);
            if (fromComposer && ownsSubmission()) restoreComposerAfterFailure(sessionId, inputSnapshot, attachedSnapshot);
            throw e;
        } finally {
            if (ownsSubmission()) pendingSubmits.delete(sessionId);
        }
        if (!result.ok) {
            if (rawPassRequested && rawValuesList?.length) setComposerSwitchChecked(switchSessionId, false);
            // 早清发生在任何落盘之前，所以失败路径把内容原样还回去。
            if (fromComposer) restoreComposerAfterFailure(sessionId, inputSnapshot, attachedSnapshot);
            // 文案与副作用分开：文案统一走 turnStartFailureText（与排队冲刷同一份表），
            // 这里只保留必须就地发生的一次性动作（补丁重绘 / 触发兜底压缩）。
            if (target) { flashTurnStartFailure(result); return false; }
            if (result.reason === 'no_backend') {
                showNote('当前版本不支持 AI 对话（后端方法缺失）。', true);
            } else if (result.reason === 'no_profile') {
                renderMessages();
                updateSendState();
            } else {
                flashTurnStartFailure(result);
                // 权威预检拦下的也是「轮永远完不成」的场景，同样触发一次兜底压缩
                if (result.reason === 'over_budget') autoCompactOnGateBlocked();
            }
            return false;
        }
        // 输入区提交的附件已经在 clearComposerOnSubmit 里摘走，这里只剩非输入区来源的旧口径。
        // 直传附件（directAttachments）一律跳过：那批附件从来没进过 composer，清空只会误伤用户。
        if (!fromComposer && !directAttachments && String((currentSession() || {}).id || '') === String(sessionId || '') && ports.editState.attachSeq() === attachmentSeq) {
            setAttachments([]);
            ports.editState.setAttachSeq(0);
            renderAttachments();
        }
        return true;
    }

    // 按 assistant 消息在当前会话里的下标找卡片并刷新：DOM 细节不进回合模块（TE1）。
    function patchAssistantCard(session: any, assistant: any, streaming: any): void {
        const host = hostContainer(session.id);
        if (!host || sessionById(session.id) !== session) return;
        const index = session.messages.indexOf(assistant);
        if (index < 0) return;
        const wrap = host.querySelector('.ai-msg.assistant[data-ai-idx="' + index + '"]');
        if (wrap) updateAssistantElement(wrap, assistant, streaming, {session});
    }

    // 计划卡的「已收起」显示态（宿主 let）：回合模块只判断/设置，不持有。
    function isPlanApprovalDismissed(key: string): boolean {
        return ports.editState.planApproval() === key;
    }
    function dismissPlanApproval(key: string): void {
        ports.editState.setPlanApproval(key);
    }

    // ---------- 思考循环守卫 ----------

    function requestLoopGuardTakeover(s: any, assistant: any, stats: any, onScreen: any): void {
        const timeoutSec = loopGuardTimeoutSec();
        let request: any = null;
        try {
            request = systemTakeoverHost.request({
                key: 'loop:' + s.roundId,
                kind: 'loop-guard',
                sessionId: s.sessionId,
                priority: 100,
                title: '检测到思考循环',
                detail: loopGuardStatsText(stats),
                meta: timeoutSec + ' s后自动停止本轮',
                actions: [
                    {value: 'stop', label: '停止本轮', default: true, tone: 'danger'},
                    {value: 'continue', label: '继续观察', tone: 'primary'},
                ],
                timeoutSec,
                timeoutValue: 'stop',
            });
        } catch (e: any) {
            // key 冲突等异常不能打断流：退化为静默提示，交给超时 / 用户手动停止。
            noteForSession(s.sessionId, '思考循环守卫启动失败：' + ((e && e.message) || e), true);
            return;
        }
        assistant.guard = Object.assign(loopGuardRecord(stats, 'pending'), {key: request.key});
        persistSessions();
        if (onScreen) {
            updateComposerTakeover(true);
            scheduleStreamRender(s);
        } else {
            const session = sessionById(s.sessionId);
            notifyDesktop({
                kind: 'error',
                title: '检测到思考循环',
                body: (session && session.title || '会话') + ' · ' + loopGuardStatsText(stats) +
                    timeoutSec + ' s后自动停止本轮',
                sessionId: s.sessionId,
            });
        }
        request.done.then((outcome: any) => applyLoopGuardOutcome(s, assistant, outcome));
    }

    function applyLoopGuardOutcome(s: any, assistant: any, outcome: any): void {
        const guard = assistant && assistant.guard;
        if (!guard || guard.state !== 'pending') return;
        const answeredAt = Date.now();
        if (outcome.source === 'cancelled') {
            assistant.guard = Object.assign({}, guard, {
                state: outcome.reason === 'stream-ended' ? 'ended' : 'cancelled',
                action: '',
                source: outcome.reason || 'cancelled',
                answeredAt,
            });
            persistSessions();
            const curCancelled = currentSession();
            if (isOpen() && curCancelled && curCancelled.id === s.sessionId) scheduleStreamRender(s);
            return;
        }
        if (outcome.value === 'continue') {
            // 「继续观察」= 关掉这张卡，没有定时器：同一条消息不再重挂卡（guard.state 挡住），
            // 下一轮由新一轮的守卫重新判定。
            assistant.guard = Object.assign({}, guard, {
                state: 'continued',
                action: 'continue',
                source: outcome.source,
                answeredAt,
            });
            persistSessions();
            noteForSession(s.sessionId, '已继续观察；若仍陷入重复思考，可随时手动停止本轮');
            const curContinued = currentSession();
            if (isOpen() && curContinued && curContinued.id === s.sessionId) scheduleStreamRender(s);
            return;
        }
        assistant.guard = Object.assign({}, guard, {
            state: 'stopped',
            action: 'stop',
            source: outcome.source,
            answeredAt,
        });
        persistSessions();
        if (outcome.source === 'timeout') {
            // 超时 = 没人处理，算失败：会话列表红点 + 桌面通知（用户主动点停的不标失败）
            const session = sessionById(s.sessionId);
            try {
                if (session) markSessionFailed(session);
            } catch {
                // 失败标记写不进去也不能拦住停轮
            }
            try {
                notifyDesktop({
                    kind: 'error',
                    title: '思考循环：超时已停止本轮',
                    body: (session && session.title || '会话') + ' · 长时间未确认，已自动停止本轮',
                    sessionId: s.sessionId,
                });
            } catch {
                // 超时通知是尽力而为：发不出去仍要停轮
            }
            noteForSession(s.sessionId, '思考循环：等待超时，已停止本轮', true);
        } else {
            noteForSession(s.sessionId, '思考循环：已停止本轮', true);
        }
        if (!s.finished) stopGeneration(s);
    }

    // 流 / 轮结束时收掉待确认卡：结果只落 guard.state，不影响已完成的这一轮。
    function cancelLoopGuardPrompt(s: any, reason: any): void {
        const guard = s && s.assistant && s.assistant.guard;
        if (!guard || guard.state !== 'pending' || !guard.key) return;
        systemTakeoverHost.cancel(guard.key, reason);
    }

    function handleThinkLoopGuard(s: any, delta: string, onScreen: any): void {
        if (!s.loopGuard) s.loopGuard = createLoopGuard();
        s.loopGuard.push(delta);
        const assistant = s.assistant;
        // 迟到增量 / 已停止 / 已收尾：不再对旧消息挂新卡。
        if (!assistant || s.stopped || assistant.status !== 'streaming') return;
        const level = s.loopGuard.verdict();
        if (!level) return;
        const stats = s.loopGuard.stats();
        const guard = assistant.guard;
        if (level === 'warn') {
            if (!guard) {
                assistant.guard = loopGuardRecord(stats, 'warned');
                persistSessions();
                if (onScreen) scheduleStreamRender(s);
            }
            return;
        }
        if (guard && (guard.state === 'pending' || guard.state === 'stopped' || guard.state === 'continued')) return;
        requestLoopGuardTakeover(s, assistant, stats, onScreen);
    }

    // ---------- 流式事件善后（B8 区间的 handleEvent 之外部分） ----------

    // 停止后仍然落地的工具消息收口：stopRunningToolMessages 只扫「停止那一刻在跑」的消息，
    // 若 status 被迟到回调改回 running，结算分支又因 s.stopped 直接 return，卡片就永久停在
    // 「执行中」+ spinner（用户看到的就是「已停止但还在转」）。这里补最后一道收口。
    function settleInterruptedTool(session: any, toolMessage: any): void {
        if (!toolMessage || toolMessage.status !== 'running') return;
        toolMessage.status = 'error';
        toolMessage.interrupted = true;
        toolMessage.content = '用户已停止生成';
        try { refreshToolWrap(session, toolMessage); } catch (e) {}
        persistSessions();
    }

    // 终止一个会话里所有运行中的工具卡：run_command 按 runId 杀进程（AIStopShellRun），
    // 其余标 error + interrupted（spawn_agent 由 stopSubAgentsOf 管理、后台命令有意跨会话存活，均跳过）。
    // wait_agent 的中断文案单独给：这张卡的结果模型下回合会读到，「等待被停止」比通用的
    // 「用户已停止生成」更能让它理解自己停在等待上是被中断，不是等待出了问题。
    function stopRunningToolMessages(sessionId: string, reason?: string): void {
        const session = sessionById(sessionId);
        if (!session) return;
        for (const message of session.messages) {
            if (message.role !== 'tool' || message.status !== 'running') continue;
            if (message.name === 'spawn_agent' || message.name === 'background_command') continue;
            if (message.runId && ports.backend.AIStopShellRun) {
                try { ports.backend.AIStopShellRun(message.runId); } catch (e) {}
            }
            // 在跑的 search_text：按 requestId 取消 Go 侧扫描（幂等；旧后端无该绑定则跳过）。
            if (message.searchRequestId && ports.backend.CancelSearch) {
                // CancelSearch 返回 Promise：同步 try/catch 接不住 rejection，必须显式挂 catch。
                // 取消是尽力而为：失败不阻塞停止流程，仅记一条诊断（忽略原因见下行注释）。
                try {
                    const pending = ports.backend.CancelSearch(message.searchRequestId);
                    if (pending && typeof pending.catch === 'function') {
                        // 忽略原因：取消失败不影响停止流程（旧后端 / 任务已结束 / IPC 异常）
                        pending.catch((e: any) => { console.warn('CancelSearch 失败', e); });
                    }
                } catch (e) {
                    console.warn('CancelSearch 调用失败', e);
                }
            }
            message.status = 'error';
            message.error = message.name === 'wait_agent'
                ? '等待被停止：用户中断了本轮'
                : (reason || '用户已停止');
            message.content = message.error;
            message.interrupted = true;
            refreshToolWrap(session, message);
        }
        persistSessions();
    }

    function stopGeneration(target?: any, byUser?: boolean, options?: any): void {
        const current = target || syncStreamView();
        if (!current) {
            const viewing = currentSession();
            if (viewing && cancelStartingTurn(viewing.id)) {
                const waiters = inboxWaitersOf();
                if (waiters && typeof waiters.cancel === 'function') waiters.cancel(viewing.id);
                flash('已取消准备中的发送');
                return;
            }
            if (compactOf(viewing && viewing.id)) cancelOneShot();
            return;
        }
        if (!ports.turnStart.beginStop(current)) return;
        const sessionId = current.sessionId;
        // 用户随时可以停住持续模式；普通内容停止同样让调度器暂停，绝不绕开停止继续起轮。
        if (typeof ports.stop.haltGoal === 'function') ports.stop.haltGoal(sessionId);
        if (byUser && options?.compactAfterStop && !compactOf(sessionId)) current.compactAfterStop = true;
        if (compactOf(sessionId)?.boundary) cancelOneShot();
        // 用户主动停止：标记 pauseOnce，finishStream 收尾时据此暂停队列（排队消息不再自动
        // 冲刷，等用户点【继续】）。内部停止（守卫 / 计划 / 后台）不算用户停止，不暂停。
        // 立即置暂停（横幅即时出现，不等 1.2s 收尾）；finishStream 据 pauseOnce 幂等重置。
        if (byUser === true) {
            current.pauseOnce = true;
            ports.stop.releaseDesktop(sessionId);
            ports.stop.queuePause(sessionId);
            const targetSession = sessionById(sessionId);
            if (queuedCompactOf(targetSession)) cancelQueuedCompact(targetSession);
        }
        // Stop：仅 byUser=true（用户主动点停止）才触发；内部守卫/计划/后台停止不算
        if (byUser === true) runLifecycle('stop', {session: sessionById(sessionId)});
        // 放行这个会话上挂着的 wait_agent：停止必须立刻生效，不能等 250ms 心跳兜底。
        const waiters = inboxWaitersOf();
        if (waiters && typeof waiters.cancel === 'function') waiters.cancel(sessionId);
        // 停止不再丢弃 steer：插话是用户说过的话，随停止一起消失是 bug（实测）。
        // 与 finishStream 的停止路径统一走降级为排队——排队语义（轮结束后发送）不变。
        ports.stop.queueFallbackSteerToQueue(sessionId);
        renderMessageQueue();
        // keepBackground=true（停止按钮 popover「仅停止主会话」）时保留后台子代理，只停 blocking。
        // 缺省 undefined 时行为完全不变——所有存量调用点都不传第三参。
        stopSubAgentsOf(sessionId, options);
        // 排队的 / 在飞的自动审批分类请求也一并撤销：工具会转人工确认，不会白等 12 秒
        cancelClassifierJobs(sessionId);
        ports.stop.advisorJobs(sessionId);
        cancelPendingApprovals('用户已停止生成，写操作已取消', sessionId);
        cancelPendingAsks('用户已停止生成，问题未回答', sessionId);
        cancelPendingEnvCreations('用户已停止生成，变量创建已取消', sessionId);
        // 用户主动停止（或守卫自身结算后的收尾）：挂起的系统接管一并取消。
        systemTakeoverHost.cancelBySession(sessionId, '已停止生成');
        try {
            if (ports.backend.AIStop) ports.backend.AIStop(sessionId);
        } catch (e) {}
        // 运行中的工具卡立即终止（不等命令自然跑完）：run_command 按 runId 杀进程树，
        // 其余标「中断」——此前只在兜底循环里处理且被流守卫挡住，命令卡会一直转圈显示运行中
        stopRunningToolMessages(sessionId, '用户已停止生成');
        // 后端若没有及时回 ai-done，兜底结束，避免界面一直卡在“生成中”。
        ports.turnStart.scheduleStopFallback(current, () => {
            const session = sessionById(sessionId);
            if (session) {
                for (const message of session.messages) {
                    if (message.role === 'tool' && message.status === 'running') {
                        // interrupted 一并落：只改 status 的话头部徽标会按 status==='error' 显示
                        // 「已执行/已应用」，与前一步刚打上的终止语义不一致。
                        message.status = 'error';
                        message.interrupted = true;
                        message.content = '用户已停止';
                    }
                }
            }
            if (current.assistant.status === 'streaming') current.assistant.status = 'stopped';
            if (session && currentSession() === session) renderMessages(true);
            finishStream(current);
        });
    }

    function retryLast(sessionOverride?: any): void {
        regenerateLast(sessionOverride);
    }

    return {
        streamOf, compactOf, sessionById,
        syncSendStopButtons, syncCtxCompactButton, syncModeTogglesRunning,
        requestCompactSmart, queueManualCompact, cancelManualCompact,
        setStreamingUI, setCtxGate, syncArchivedBanner, updateSendState,
        scheduleStreamRender, newAssistantMessage, appendToolCard, refreshToolWrap,
        sendAppMessage,
        beginStartingTurn, endStartingTurn, cancelStartingTurn,
        canAutoStartTurn, startSessionTurn, clearPendingEdit,
        submitText, patchAssistantCard,
        isPlanApprovalDismissed, dismissPlanApproval,
        requestLoopGuardTakeover, applyLoopGuardOutcome, cancelLoopGuardPrompt, handleThinkLoopGuard,
        settleInterruptedTool, stopRunningToolMessages, stopGeneration, retryLast,
    };
}
