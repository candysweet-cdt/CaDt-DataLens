// chat-factory.ts：chat 域的组合工厂（组合工厂改造 B2）。
//
// 承接「消息渲染与消息操作」这组的装配：转录视图、转录块、流式状态条、待办、
// 变更汇总、提醒、消息操作。它们各自的 deps 原本在 `ai-panel.js` 里逐键写死（合计约
// 144 行），现在由本文件集中装配，主文件只付一次端口成本。
//
// **本批只搬装配，不搬函数体**：函数体（renderTurn / 各种渲染外壳）留在主文件，
// B3 起再按域逐步下沉。判据是「一次只动一个变量」——先证明装配搬家不失真。
//
// 三条与宿主约定（写在这里免得下次当成 bug「修」掉）：
//   ① 端口里传的多数是**宿主函数引用**（`flash` / `renderTurn`…）与**宿主对象**（`el` / `settings` / 几个 Map）。它们都是
//      `const`，引用稳定；内容变化时读到的就是最新值。唯一例外是 `scrollLastTop`（`let`）——它走 getter/setter，不在工厂里存副本。
//   ② 所有依赖仍是**惰性箭头**：原实现里很多依赖指向「本模块之后才构造」的别名（`renderMessage` / `composerMod` 一族），
//      提前求值会撞 TDZ。
//   ③ 工厂内部不 import 其他 compose 工厂（`compose-boundary.test.ts` ①）；需要别的域能力时由主文件经第二实参 `cross` 传入。
import {createAITodos} from '../chat/ai-todos.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {createAIChangesUI} from '../chat/ai-changes-ui.ts';
import {createAIReminders} from '../chat/ai-reminders.ts';
import {createAITranscriptView} from '../chat/ai-transcript-view.ts';
import {createTranscriptIncremental} from '../chat/ai-transcript-incremental.ts';
import {createAIStreamTicker} from '../chat/ai-stream-ticker.ts';
import {createAITranscriptBlocks} from '../chat/ai-transcript-blocks.ts';
import {createAIMessageActions, isTurnEndAssistant} from '../chat/ai-message-actions.ts';
import {createAIWidgetMenu} from '../chat/ai-widget-menu.ts';
// B12 上下文/状态栏函数迁入：下面这些是纯函数，与 ai-panel.js 同源直接 import，不占端口键。
import {aiTextOf, aiIsCJK, aiEstimateTokens, aiEstimateImageTokens, aiEstimateVideoTokens, aiImageStats} from '../core/ai-constants.ts';
import {formatTokenAmount} from '../core/ai-config-model.ts';
import {archivedTotalOf} from '../panel/pure-metrics.ts';
import {isTurnBoundaryMessage} from '../session/ai-session-store.ts';
import {createAIScopeRow} from '../chat/ai-scope-row.ts';
import {aiFormatCompactTokens} from '../usage/ai-usage-ui.ts';
import {slimBreakdownParts} from '../chat/ai-context-slim.ts';
import {lastBuildSavedTokens} from '../chat/ai-build-metrics.ts';
import {estimateApiMessagesContext, estimateMessageTokens} from '../chat/ai-token-estimate.ts';
// B14 消息窗口 / 统计行 / 思考链迁入：下面这批同样是纯函数与常量，直连 import 不占端口键。
import {aiThinkLabel} from '../panel/pure-format.ts';
import {loopGuardLabel} from '../panel/pure-metrics.ts';
import {protectTranscriptWindow, transcriptRangeStep, type TranscriptRange} from '../chat/ai-transcript-window.ts';
import {scrollHeld} from '../chat/ai-scroll-runtime.ts';
import {windowStartFrom} from '../panel/pure-imports.ts';
import {processThinkingDefaultCollapsed} from '../chat/ai-always-collapse.ts';
import {aiThinkScrollState} from '../chat/ai-think-scroll.ts';
import {parkImagesForRerender, restoreParkedImages} from '../chat/ai-image-view.ts';
import {splitTurnReminderPrefix} from '../chat/ai-turn-reminder.ts';
import {nextCtxPopGeneration, isCurrentCtxPopGeneration} from '../core/ai-seq.ts';
import {iconSvg} from '../../core/icons.ts';
import {createButton} from '../../core/ui/public.ts';
import {classifyMarkdownLink, resolveMarkdownLocalPath} from '../../core/render/markdown.ts';

export type ChatPorts = {
    /** 面板骨架（DOM 引用表与面板根节点）。 */
    el: any;
    panel: any;
    /** 设置对象（引用稳定，内容实时变化）。 */
    settings: any;
    currentSession: () => any;
    sessionById: (id: string) => any;
    streamOf: (id: string) => any;
    /** 会话列表是否尚未就绪（未就绪时渲染「载入中」而不是空对话）。 */
    sessionsPending: () => boolean;
    anyStreaming: () => boolean;
    isOpen: () => boolean;
    /** 浮层定位（面板内自管，不进 overlay-stack）。 */
    positionOverlays: (...args: any[]) => void;
    /** 审批/提问/环境变量的待处理状态（审批与环境变量给表，提问只问存在性）。 */
    pending: {
        approvals: () => Map<string, any>;
        hasAsk: (sessionId: string) => boolean;
        envCreations: () => Map<any, any>;
    };
    /** 文件与后端能力。 */
    files: {
        openPath: (...args: any[]) => void;
        openVirtualDoc: (...args: any[]) => void;
        getScopeRoot: () => string;
        scopeRootOf: (session: any) => string;
        backend: any;
        rollbackGitPaths: (...args: any[]) => void;
        openLink: (href: string) => void;
    };
    /** 面板刷新出口（渲染委派给主文件，工厂不指挥 DOM 结构）。 */
    ui: {
        syncStreamView: () => void;
        notifyStructure: () => void;
        scheduleOutlineSync: () => void;
        refreshSessionRail: () => void;
        updateContextCount: () => void;
        updateScrollButton: () => void;
        updateComposerTakeover: () => void;
        ensureProcessTicker: () => void;
        renderLoadFailureCard: (session: any) => void;
        emptyState: (kind: string) => any;
        profileOf: (session: any) => any;
        groupTurns: (session: any, start: number, end?: number) => any;
        appendInterruptedTurnNotice: (host: any, session: any) => void;
        paintRetryNote: (bar: any, note: any) => void;
        paintQueueNote: (bar: any, note: any) => void;
        /** 单条消息的渲染（消息内容增强链仍由宿主持有）。 */
        renderMessage: (message: any, index: number, session: any, parent: any, options: any) => any;
        personaText: (text: string) => string;
        /** 渲染外壳的出口（转录视图要把消息画进哪个容器）。 */
        msgHost: () => any;
        /**
         * 思考体渲染需要的三个内容增强出口（B14）：markdown 渲染器是宿主 opts 注入，
         * 代码高亮与图片解析是宿主后期构造的 const，一律惰性箭头。
         */
        renderMarkdown: (text: string, options?: any) => string;
        enhanceAICodeBlocks: (root: any, options?: any) => void;
        resolveAIImages: (root: any) => void;
        /** / 命令状态（反斜杠面板开关状态由宿主持有）。 */
        resetSlash: () => void;
        /**
         * B12 上下文摘要 / 状态栏：全是宿主已构造好的能力，按能力收成一组嵌套键。
         * 顶层键数不动（deps-shape 棘轮只收不放）；多数指向本模块之后才构造的别名，
         * 一律惰性箭头，`lastBuildAnchor` 是宿主 let、必须走 getter 不拍快照。
         */
        context: {
            buildApiMessages: (...args: any[]) => any[];
            assembleSystemContext: (...args: any[]) => Promise<any>;
            getAttachments: () => any[];
            toolsTokenEstimate: (session: any) => number;
            contextWindowOf: (session: any) => number;
            entryOf: (session: any) => any;
            estimateCurrentTokens: (...args: any[]) => any;
            getBuildAnchor: () => any;
            syncCtxCompactButton: () => void;
            showNote: (text: string, isError?: boolean, ttlMs?: number) => void;
            rememberPrompt: (id: any, bundle: any) => void;
        };
    };
    /** 滚动基线与手势（三个对象属滚动跟随域，不交给模块）。 */
    scroll: {
        stickBottomOn: () => boolean;
        setStickBottom: (value: boolean) => void;
        scrollToBottom: (smooth: boolean) => void;
        tickRetryNote: (bar: any) => void;
        setScrollLastTop: (top: number) => void;
        resetScrollGesture: () => void;
        resetShrinkBurst: () => void;
    };
    /** 消息原地编辑态。 */
    inlineEdit: {
        inlineEditOf: () => any;
        setInlineEdit: (edit: any) => void;
        snapshotInlineEdit: (edit: any) => any;
        restoreInlineEdit: (snap: any) => void;
        canInlineEdit: (...args: any[]) => boolean;
    };
    /** 会话生命周期与通知。 */
    session: {
        ensureSessionLoaded: (session: any) => any;
        renderPagedHistory?: Parameters<typeof createAITranscriptView>[0]['renderPagedHistory'];
        touchHydrated: (id: string) => void;
        isSessionBusy: (sessionId: string) => boolean;
        persistSessions: () => void;
        /** 归档侧车分页（惰性读）。 */
        sidecarStateOf: (sessionId: string) => any;
        ensureArchivedSidecar: (session: any) => void;
        /** 归档侧车整段读回（打开会话时重放压缩前原文；自带防抖）。 */
        fillArchivedSidecar: (session: any, retry?: boolean) => void;
        /** 打开当前会话的压缩摘要（只读标签页）。 */
        openCompactSummary: (session: any) => void;
        /**
         * 消息懒加载窗口表（sessionId → 当前渲染起点）。宿主状态：Map 引用传入，
         * 工厂只读写不另存副本（state-ownership 的语义基础不变）。
         */
        renderWindows: Map<any, any>;
        /** 「正在补更早消息」的重入闸（宿主 let，B14 前在主文件闭包里）。 */
        loadingEarlier: {
            get: () => boolean;
            set: (value: boolean) => void;
        };
    };
    /** 用量与耗时展示。 */
    usage: {
        turnUsageTotal: (message: any) => number;
        turnUsageChip: (message: any, icons: Record<string, string>) => any;
        turnClockLabel: (message: any, session: any, index: number) => string;
        matchesAnchor: (el: any) => boolean;
        /** 用量浮层锚点仍是连接节点（B4：增量重绘时据此保留浮层）。 */
        anchorConnected: () => boolean;
        closePop: () => void;
        showPop: (el: any, message: any) => void;
    };
    /** 消息索引（纯函数，宿主侧只是同名转发）。 */
    msg: {
        lastAssistantIndex: (session: any) => number;
        lastUserIndex: (session: any) => number;
    };
    /** 转录块模块的 UI 端口（宿主的 aiUiPort 对象，**不是**上面那组刷新出口）。 */
    blocksUi: any;
    /** 思考链折叠偏好表（宿主持有，引用稳定）。 */
    thinkingFold: Map<string, any>;
    /** 消息动作的出口（九个动作全在宿主侧实现）。 */
    actions: {
        beginInlineEdit: (wrap: any, session: any, index: number) => void;
        regenerateLast: (sessionOverride: any) => void;
        retryLast: (sessionOverride: any) => void;
        rewindToMessage: (session: any, index: number) => void;
        branchSessionAt: (session: any, index: number) => void;
        openSideChat: (opts: any) => void;
        bringBackToParent: (session: any, content: string) => void;
        deliverMessageToSession: (session: any, message: any, button: any) => void;
        openDeliver: (message: any, session: any) => void;
    };
    /** 审批与提问裁定（消息动作卡里的按钮）。 */
    approval: {
        decideApproval: (...args: any[]) => void;
        decideEnvCreation: (...args: any[]) => void;
    };
    /**
     * 宿主动作（B14 把 flash / askConfirm / 对话框三件与本批新增的剪贴板与右键菜单出口
     * 收成一组：顶层键数于是从 3 降回 1）。
     */
    host: {
        flash: (text: string, error?: boolean) => void;
        askConfirm: (...args: any[]) => void;
        showContextMenu: ((items: any[], x: number, y: number) => void) | null;
        copyText: (text: string, label?: string) => void;
        addMessageQuote: (opts: any) => void;
        /** 过程步骤样式（胶囊卡片 / 引用块）：落盘设置并立即把面板级 class 刷上（同更多菜单的入口）。 */
        setToolChainStyle: (style: string) => void;
        /** 空会话作用域行（本地 · 工作区 · 分支）的入口：工作区选择器 / 分支弹层。 */
        showWorkspacePicker?: (anchor: HTMLElement) => void;
        openBranchMenu: ((anchor: any, path: string) => void) | null;
        dialogs: {
            openDialog: (...args: any[]) => void;
            closeDialog: () => void;
            node: (...args: any[]) => any;
            button: (...args: any[]) => any;
        };
    };
    /**
     * 统计行 / 上下文弹层的宿主单例（B14）：用量 UI 与额度胶囊都在宿主后段构造，
     * 因此取引用必须惰性；`hasHost` 是「该会话有没有渲染宿主」的判定（支线标签页登记表
     * 仍由主文件持有，不随本批搬迁）。
     */
    stats: {
        usageModule: () => any;
        renderQuotaPill: (...args: any[]) => void;
        promptCache: () => any;
        hasHost: (sessionId: string) => boolean;
    };
};

export type ChatDomain = {
    todos: any;
    changes: any;
    reminders: any;
    transcriptView: any;
    streamTicker: any;
    transcriptBlocks: any;
    messageActions: any;
    /** B2 轮次增量执行器（开关在 ai-transcript-view.ts 内，默认关闭）。 */
    transcriptIncremental: any;
    /** B12 上下文 / 状态栏函数体，由宿主从 chatDomain 解构沿用原名。 */
    contextSummaryText: (sessionOverride?: any) => Promise<string>;
    paintCtxPop: (session: any, systemText: string) => void;
    injectionStatusText: (meta: any) => string;
    noteForSession: (sessionId: string, text: string, isError?: boolean, ttlMs?: number) => void;
    /** B14 消息窗口宿主：加载态 / 渲染窗口 / 上滑分页。 */
    renderSessionsLoading: () => void;
    renderWindowState: (session: any, follow?: boolean) => TranscriptRange;
    renderLoadEarlier: (start: number) => void;
    loadEarlierMessages: (newer?: boolean) => void;
    /** B14 常用消息操作与右键菜单。 */
    copyMessage: (message: any) => void;
    showAIMessageContextMenu: (event: any) => void;
    /** B14 统计行 / 上下文弹层。 */
    renderStats: (estimate?: {percent: number}) => void;
    renderCtxPopover: (refreshSystem?: boolean) => Promise<void>;
    /** B14 思考链（折叠态 / 思考体 / 过程区思考块）。 */
    aiThinkKey: (message: any, index: number, session?: any) => string;
    renderThinkBody: (body: any, message: any, streaming: boolean) => void;
    toggleThink: (think: any) => void;
    renderProcessThinking: (message: any, index: number) => any;
};

export function createChatDomain(ports: ChatPorts): ChatDomain {
    const el = ports.el;

    // 空会话的作用域行（本地 · 工作区 · 分支）：统计行隐藏（还没有消息）时占同一块位置。
    // 工作区点按交宿主注入的工作区选择器（ai/session/ai-workspace-picker.ts）；分支点按走宿主注入的
    // 标题栏分支弹层；分支按**会话根**查（多工作区下 ≠ 窗口根），缓存与竞态见 ai-scope-row.ts。
    // 桩测试可能不给这些端口（真实现由 ai-panel 注入，类型上是必填），一律按「没有」降级。
    const scopeRow = createAIScopeRow({
        root: el.scope,
        currentSession: () => ports.currentSession(),
        scopeRootOf: (session: any) => ports.files.scopeRootOf(session),
        gitStatusFor: (dir: string) => (ports.files.backend && ports.files.backend.GitStatusFor
            ? ports.files.backend.GitStatusFor(dir)
            : null),
        onWorkspaceClick: (anchor) => {
            // 作用域行点工作区胶囊：宿主弹工作区选择器（搜索 + 最近工作区 + 打开文件夹… + 不设工作区）。
            // 不再复用会话列表分组头「⋯」的管理菜单（分组显示等与这里无关）。
            if (typeof ports.host.showWorkspacePicker === 'function') ports.host.showWorkspacePicker(anchor);
        },
        onBranchClick: (anchor, path: string) => {
            if (ports.host.openBranchMenu && path) ports.host.openBranchMenu(anchor, path);
        },
    });

    const todos = createAITodos({
        el,
        currentSession: ports.currentSession,
        positionOverlays: ports.positionOverlays,
        settings: ports.settings,
    });

    const changes = createAIChangesUI({
        el,
        panel: ports.panel,
        currentSession: ports.currentSession,
        openPath: ports.files.openPath,
        openVirtualDoc: ports.files.openVirtualDoc,
        getScopeRoot: ports.files.getScopeRoot,
        // 会话根（批次 B）：汇总卡「撤销」的 Git 状态查询与回滚都按会话根算
        scopeRootOf: ports.files.scopeRootOf,
        backend: ports.files.backend,
        flash: ports.host.flash,
    });

    // 消息区右键菜单里的可视化卡片两项（复制代码 / 复制为图像）。区域截图的绑定有就用、没有就降级——桩测试的
    // backend 可能整个不给；拿得到 SVG 的卡片不依赖它，照常能复制。
    const captureRegion = typeof ports.files.backend?.CaptureAppScreenshotRegion === 'function'
        ? (rect: {x: number; y: number; w: number; h: number}) => ports.files.backend.CaptureAppScreenshotRegion(rect.x, rect.y, rect.w, rect.h)
        : null;
    const widgetMenu = createAIWidgetMenu({
        messages: () => el.messages as HTMLElement | null,
        bottomStack: () => (el.bottomStack as HTMLElement | null) || null,
        panel: () => ports.panel as HTMLElement | null,
        captureRegion,
        copyText: ports.host.copyText,
        flash: ports.host.flash,
    });

    const reminders = createAIReminders({
        panel: ports.panel,
        currentSession: ports.currentSession,
        persistSessions: ports.session.persistSessions,
        flash: ports.host.flash,
        // 创建对话框用居中弹窗（openAIDialog 三件套；函数声明提升，此处引用安全）
        openDialog: ports.host.dialogs.openDialog,
        closeDialog: ports.host.dialogs.closeDialog,
        dialogNode: ports.host.dialogs.node,
        dialogButton: ports.host.dialogs.button,
    });

    // 轮次增量执行器（B2）：登记「宿主 → 已绘制轮次」，开关在 ai-transcript-view.ts 内。
    // 这里用惰性闭包引后置的 transcriptBlocks / messageActions——工厂返回后才可能被调用。
    const transcriptIncremental = createTranscriptIncremental({
        renderTurn: (group: any, session: any, isLast: boolean, parent: any, options?: any) =>
            transcriptBlocks.renderTurn(group, session, isLast, parent, options),
        streamOf: ports.streamOf,
        settings: () => ports.settings,
        sidecarStateOf: ports.session.sidecarStateOf,
        lastAssistantIndex: ports.msg.lastAssistantIndex,
        refreshActions: (host: HTMLElement, session, liveNodes) => refreshMessageActions(host, session, liveNodes),
    });

    // 渲染目标（多宿主）：内容区「支线对话」标签页复用面板的渲染函数，
    // 但不能让它们写到面板的消息区里——renderTarget / lastRenderedId / 全量重绘
    // 与「面板外壳单例只在 forPanel 时刷新」的判定都收在 chat/ai-transcript-view.ts。
    const transcriptView = createAITranscriptView({
        panelHost: () => el.messages,
        currentSession: ports.currentSession,
        sessionById: ports.sessionById,
        sessionsPending: ports.sessionsPending,
        // B14：加载态 / 窗口状态 / 分页入口 / 轮次块都成了本工厂内部实现，
        // 端口那一层（原 ports.ui.render*）随之去掉——不再多绕一圈。
        renderSessionsLoading,
        streamOf: ports.streamOf,
        closeTurnUsagePop: ports.usage.closePop,
        syncStreamView: ports.ui.syncStreamView,
        // B22：待办与改动列表都是本工厂内更早创建的实例，直连即可——绕回宿主再调回来
        // 只是多两次函数跳转，且让「谁决定重绘」看起来像宿主的职责。
        renderTodos: todos.renderTodos,
        updateChangesUI: changes.updateChangesUI,
        notifyStructure: ports.ui.notifyStructure,
        scheduleOutlineSync: ports.ui.scheduleOutlineSync,
        refreshSessionRail: ports.ui.refreshSessionRail,
        updateContextCount: ports.ui.updateContextCount,
        updateScrollButton: ports.ui.updateScrollButton,
        updateComposerTakeover: ports.ui.updateComposerTakeover,
        ensureProcessTicker: ports.ui.ensureProcessTicker,
        renderLoadFailureCard: ports.ui.renderLoadFailureCard,
        emptyState: ports.ui.emptyState,
        profileOf: ports.ui.profileOf,
        renderWindowState,
        // 轮次块模块在本工厂内构造（见下方 transcriptBlocks），直接引用即可
        renderArchivedSummaryCard: (session: any) => transcriptBlocks.renderArchivedSummaryCard(session),
        renderLoadEarlier,
        groupTurns: ports.ui.groupTurns,
        renderTurn: (group: any, session: any, isLast: boolean, parent?: any, options?: any) =>
            transcriptBlocks.renderTurn(group, session, isLast, parent, options),
        transcriptIncremental,
        turnUsageAnchorConnected: ports.usage.anchorConnected,
        appendInterruptedTurnNotice: ports.ui.appendInterruptedTurnNotice,
        paintRetryNote: ports.ui.paintRetryNote,
        paintQueueNote: ports.ui.paintQueueNote,
        stickBottomOn: ports.scroll.stickBottomOn,
        setStickBottom: ports.scroll.setStickBottom,
        scrollToBottom: ports.scroll.scrollToBottom,
        inlineEditOf: ports.inlineEdit.inlineEditOf,
        setInlineEdit: ports.inlineEdit.setInlineEdit,
        snapshotInlineEdit: ports.inlineEdit.snapshotInlineEdit,
        restoreInlineEdit: ports.inlineEdit.restoreInlineEdit,
        ensureSessionLoaded: ports.session.ensureSessionLoaded,
        renderPagedHistory: ports.session.renderPagedHistory,
        touchHydrated: ports.session.touchHydrated,
        personaText: ports.ui.personaText,
        resetSlash: ports.ui.resetSlash,
    });

    const streamTicker = createAIStreamTicker({
        pendingApprovals: ports.pending.approvals,
        hasAsk: ports.pending.hasAsk,
        pendingEnvCreations: ports.pending.envCreations,
        sessionById: ports.sessionById,
        currentSession: ports.currentSession,
        streamOf: ports.streamOf,
        anyStreaming: ports.anyStreaming,
        isOpen: ports.isOpen,
        el: () => el,
        personaText: ports.ui.personaText,
        tickRetryNote: ports.scroll.tickRetryNote,
    });

    const transcriptBlocks = createAITranscriptBlocks({
        ui: ports.blocksUi,
        blocks: {
            message: (message: any, index: number, session: any, parent, options: any) =>
                ports.ui.renderMessage(message, index, session, parent, options),
            // B14：思考链与改动汇总都是本域的块成品，直接内部调用（原端口回调去掉）
            thinking: (message: any, index: number, session?: any) => renderProcessThinking(message, index, session),
            changesSummary: (message: any, session: any) => changes.changesSummaryBlock(message, session),
        },
        msgHost: ports.ui.msgHost,
        streamOf: ports.streamOf,
        currentSession: ports.currentSession,
        settings: ports.settings,
        // 折叠偏好表由宿主持有（引用稳定，内容实时变化）
        thinkFoldState: ports.thinkingFold,
        // 程序化滚动后同步基准 + 清手势（三个容器属滚动跟随域，不交给模块）
        noteProgrammaticScroll: (host, top: number) => {
            ports.scroll.setScrollLastTop(top);
            ports.scroll.resetScrollGesture();
            ports.scroll.resetShrinkBurst();
        },
        sidecarStateOf: ports.session.sidecarStateOf,
        fillArchivedSidecar: ports.session.fillArchivedSidecar,
        openCompactSummary: (session: any) => { ports.session.openCompactSummary(session); },
    });

    const messageActions = createAIMessageActions({
        currentSession: ports.currentSession,
        settings: () => ports.settings,
        streamOf: ports.streamOf,
        lastAssistantIndex: ports.msg.lastAssistantIndex,
        lastUserIndex: ports.msg.lastUserIndex,
        canInlineEdit: (...args: any[]) => ports.inlineEdit.canInlineEdit(...args),
        isSessionBusy: ports.session.isSessionBusy,
        turnUsageTotal: ports.usage.turnUsageTotal,
        turnUsageChip: ports.usage.turnUsageChip,
        sessionSend: {openDeliver: ports.actions.openDeliver},
        usage: {
            matchesAnchor: ports.usage.matchesAnchor,
            closePop: ports.usage.closePop,
            showPop: ports.usage.showPop,
        },
        openLink: ports.files.openLink,
        decideApproval: (...args: any[]) => ports.approval.decideApproval(...args),
        decideEnvCreation: (...args: any[]) => ports.approval.decideEnvCreation(...args),
        actions: {
            copy: copyMessage,
            edit: ports.actions.beginInlineEdit,
            regenerate: ports.actions.regenerateLast,
            retry: ports.actions.retryLast,
            rewind: ports.actions.rewindToMessage,
            branch: ports.actions.branchSessionAt,
            openSideChat: ports.actions.openSideChat,
            bringBack: ports.actions.bringBackToParent,
            deliver: ports.actions.deliverMessageToSession,
        },
    });

    // ---------- 上下文摘要 / 状态栏（B12 从 ai-panel.js 迁入） ----------

    // sessionOverride：支线标签页的 /context 按指定会话统计（附件只属于面板输入框，不计入）
    async function contextSummaryText(sessionOverride?: any): Promise<string> {
        const session = sessionOverride || ports.currentSession();
        const profile = ports.ui.profileOf(session);
        const bundle = await ports.ui.context.assembleSystemContext(session, sessionOverride ? [] : ports.ui.context.getAttachments());
        ports.ui.context.rememberPrompt(session && session.id, bundle);
        const apiMessages = ports.ui.context.buildApiMessages(session, null, bundle.text);
        let chars = 0;
        let cjk = 0;
        for (const message of apiMessages) {
            const text = aiTextOf(message.content);
            chars += text.length;
            for (const ch of text) if (aiIsCJK(ch.codePointAt(0))) cjk++;
        }
        const tokenView = estimateApiMessagesContext(apiMessages, ports.ui.context.getBuildAnchor());
        const tokens = tokenView.tokens;
        const imageStats = aiImageStats(apiMessages);
        const totalTokens = tokens;
        const windowSize = ports.ui.context.contextWindowOf(session);
        const percent = windowSize > 0 ? (totalTokens / windowSize * 100) : 0;
        const userCount = session ? session.messages.filter((m: any) => isTurnBoundaryMessage(m)).length : 0;
        const assistantCount = session ? session.messages.filter((m: any) => m.role === 'assistant').length : 0;
        const toolCount = session ? session.messages.filter((m: any) => m.role === 'tool').length : 0;
        let lastUsage = null;
        if (session) {
            for (let i = session.messages.length - 1; i >= 0; i--) {
                const message = session.messages[i];
                if (message.role === 'assistant' && message.usage) {
                    lastUsage = message.usage;
                    break;
                }
            }
        }
        const lines = [
            '上下文估算（字符近似，非精确 tokenizer）',
            '消息：' + userCount + ' 条用户 / ' + assistantCount + ' 条助手 / ' + toolCount + ' 条工具结果（共 ' + apiMessages.length + ' 条发送项，含 system）',
            '字符：' + chars + '（其中 CJK ' + cjk + '）',
            '图片：' + imageStats.count + ' 张（估算 ' + imageStats.tokens + ' tokens）',
            '估算 tokens：' + totalTokens + ' / 窗口 ' + windowSize + '（' + percent.toFixed(1) + '%）' +
                (tokenView.measured > 0
                    ? '＝ 实测锚点 ' + tokenView.measured + ' + 增量 ' + tokenView.estimated
                    : '（纯估算，尚无 usage 锚点）'),
            '系统注入：AGENTS.md ' + (bundle.meta.agents.loaded ? '✓ ' + bundle.meta.agents.chars + ' 字符' : '—') +
                ' · 记忆 ' + (bundle.meta.memory.loaded
                    ? '✓ ' + bundle.meta.memory.mode + ' ' + bundle.meta.memory.chars + ' 字符' + (bundle.meta.memory.placeholder ? '（空索引占位）' : '')
                    : '—') +
                ' · 技能 ' + bundle.meta.skills.count + ' 个' +
                ((bundle.meta.skills && bundle.meta.skills.overflow) ? '（另有 ' + bundle.meta.skills.overflow + ' 个未列出）' : '') +
                ' · 环境变量 ' + (bundle.meta.env.count || 0) + ' 个' +
                ' · 附加 ' + bundle.meta.attachments.count + ' 项',
        ];
        if (bundle.meta.memory.error && bundle.meta.memory.error !== '' && !bundle.meta.memory.placeholder) {
            lines.push('记忆未注入：' + bundle.meta.memory.error);
        }
        if (lastUsage) {
            lines.push('最近一次 API 实际用量：输入 ' + (lastUsage.promptTokens || 0) +
                ' · 输出 ' + (lastUsage.completionTokens || 0) +
                ' · 合计 ' + (lastUsage.totalTokens || 0));
        } else {
            lines.push('尚无 API 用量数据（接口返回 usage 后显示）。');
        }
        if (session && session.summary && session.summary.text) {
            lines.push('已压缩：摘要 ' + session.summary.text.length + ' 字符，归档 ' +
                archivedTotalOf(session) + ' 条（归档不发送；命令面板「AI： 查看已归档消息」或导出 Markdown 可查看）。');
        }
        if (percent >= 80) lines.push('上下文接近窗口上限。');
        return lines.join('\n');
    }

    // 同步绘制 ctx 弹层正文（纯计算，无异步）。抽出来让「打开瞬间画当前会话缓存版」
    // 与「异步精修后画精确版」共用同一段，避免两处逻辑漂移。DOM 引用走宿主 el 端口。
    function paintCtxPop(session: any, systemText: string): void {
        const windowSize = ports.ui.context.contextWindowOf(session);
        const messages = ports.ui.context.buildApiMessages(session, null, systemText);
        let systemTokens = 0;
        let messageTokens = 0;
        // 与 estimateCurrentTokens（状态栏角标 / auto-compact）同口径：
        // content + 思考链 + 工具调用参数 + 图片。此前这里只累加 content，
        // 重工具会话漏掉约 1/3，弹层百分比会明显低于角标（如 5% vs 9%）。
        messages.forEach((message: any, index: number) => {
            const tokens = estimateMessageTokens(message);
            if (index === 0 && message.role === 'system') systemTokens += tokens;
            else messageTokens += tokens;
        });
        for (const item of ports.ui.context.getAttachments()) {
            if (item.kind === 'image') messageTokens += aiEstimateImageTokens(item);
            else if (item.kind === 'video') messageTokens += aiEstimateVideoTokens();
            else messageTokens += aiEstimateTokens(aiTextOf(item.content));
        }
        const toolTokens = ports.ui.context.toolsTokenEstimate(session);
        const estTotal = systemTokens + messageTokens + toolTokens;
        // 头部总量与状态栏角标 / auto-compact 同源（实测锚点 + 增量估算）：纯字符估算
        // 在 CJK / 工具 schema 场景系统性偏低，会出现「弹层 30%、角标 39%」两张皮。
        // 三段图例按估算占比等比缩放到锚点总量，保证「分段之和 = 头部总量」。
        const anchored = ports.ui.context.estimateCurrentTokens();
        const total = anchored.tokens;
        const factor = estTotal > 0 ? total / estTotal : 1;
        const systemShown = systemTokens * factor;
        const toolsShown = toolTokens * factor;
        const messagesShown = messageTokens * factor;
        const pct = windowSize > 0 ? Math.round(total / windowSize * 100) : 0;
        if (el.ctxPopPct) el.ctxPopPct.textContent = pct + '%';
        // 分母是生效窗口（可能被「本次会话上下文上限」收窄），收窄时标注来源
        const baseWindow = (ports.ui.context.entryOf(session) && ports.ui.context.entryOf(session).contextWindow) || 128000;
        if (el.ctxPopSize) {
            el.ctxPopSize.textContent = '~' + aiFormatCompactTokens(total) + ' / ' + aiFormatCompactTokens(windowSize) +
                (windowSize < baseWindow ? '（会话上限 ' + formatTokenAmount(windowSize) + '）' : '');
        }
        const raw = [systemShown, toolsShown, messagesShown].map((tokens) => windowSize > 0 ? tokens / windowSize * 100 : 0);
        const sum = raw.reduce((a, b) => a + b, 0);
        const scale = sum > 100 ? 100 / sum : 1;
        const nodes = [el.ctxSegSystem, el.ctxSegTools, el.ctxSegMessages];
        nodes.forEach((node: any, index: number) => {
            if (node) node.style.width = (raw[index] * scale).toFixed(2) + '%';
        });
        if (el.ctxTokSystem) el.ctxTokSystem.textContent = '~' + aiFormatCompactTokens(systemShown);
        if (el.ctxTokTools) el.ctxTokTools.textContent = '~' + aiFormatCompactTokens(toolsShown);
        if (el.ctxTokMessages) el.ctxTokMessages.textContent = '~' + aiFormatCompactTokens(messagesShown);
        if (el.ctxTokSaved) {
            const parts = slimBreakdownParts(lastBuildSavedTokens());
            el.ctxTokSaved.textContent = '~' + aiFormatCompactTokens(parts.reduce((sum: number, part) => sum + part.tokens, 0));
            if (el.ctxSavedTip) {
                // 明细收进 ⓘ tooltip（第一行分类数字，第二行语义说明）：
                // 行位留给布局本身，构成按需展开
                el.ctxSavedTip.dataset.tip = (parts.length
                    ? '本次剔除：' + parts.map((part) => part.label + ' ' + aiFormatCompactTokens(part.tokens)).join(' · ') + '\n'
                    : '') + '旧轮思考、过时的大文件/命令输出、过期注入块在组装请求时被剔除的量（会话里仍保留）';
            }
        }
        // 弹层打开 / 重绘时同步压缩按钮禁用态：流可能在弹层开着时由别的会话起轮
        ports.ui.context.syncCtxCompactButton();
    }

    function injectionStatusText(meta: any): string {
        if (!meta) return '注入状态：—';
        const agents = meta.agents && meta.agents.loaded ? '✓ ' + meta.agents.chars + ' 字符' : '—';
        const memory = meta.memory && meta.memory.loaded
            ? '✓ ' + meta.memory.mode + ' ' + meta.memory.chars + ' 字符' + (meta.memory.placeholder ? '（占位）' : '')
            : '—';
        const workspace = meta.workspace && meta.workspace.loaded
            ? '✓ ' + meta.workspace.files + ' 个文件' + (meta.workspace.views ? ' · ' + meta.workspace.views + ' 个标签页' : '')
            : '—';
        const skills = meta.skills ? meta.skills.count + ' 个' : '0 个';
        return '注入状态：AGENTS.md ' + agents + ' · 记忆 ' + memory + ' · 技能 ' + skills + ' · 上下文 ' + workspace;
    }

    // 后台会话（没被查看）的流事件不要往当前消息区塞提示，否则会串台。
    function noteForSession(sessionId: string, text: string, isError?: boolean, ttlMs?: number): void {
        const viewing = ports.currentSession();
        if (viewing && sessionId && viewing.id !== sessionId) return;
        ports.ui.context.showNote(text, isError, ttlMs);
    }

    // ---------- 消息窗口宿主（B14 从 ai-panel.js 迁入） ----------

    /** 面板消息区容器（转录视图自己的「画到哪」判定，别在工厂里另存一份）。 */
    const msgHost = () => transcriptView.msgHost();

    // 首次读盘期间的占位：消息区不要空着（空面板像「会话丢了」），也不要用占位会话渲染。
    function renderSessionsLoading(): void {
        const host = msgHost();
        if (!host) return;
        host.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'ai-empty';
        const title = document.createElement('strong');
        title.textContent = '正在读取会话…';
        const text = document.createElement('span');
        text.textContent = '历史对话较多时会稍等一下';
        box.append(title, text);
        host.appendChild(box);
        ports.scroll.setStickBottom(true);
        transcriptView.resetRendered();
    }

    function renderWindowState(session: any, follow = false): TranscriptRange {
        const len = session.messages.length;
        const tail = session.messages[len - 1];
        const tailChars = aiTextOf(tail?.content).length + aiTextOf(tail?.reasoning).length;
        let state = ports.session.renderWindows.get(session.id);
        // 消息变少（/compact、编辑重发、清空）时旧窗口索引失效，重新计算。
        if (state && len < state.len) state = null;
        if (!state) {
            state = {start: windowStartFrom(session, len), len, tailChars};
            ports.session.renderWindows.set(session.id, state);
        } else if (len > state.len || tailChars > state.tailChars) {
            // 已经离开底部但还没触发前插时，后续新轮也不能无限追加到阅读窗口。
            // 当前轮继续补全，只有下一轮的完整边界才能成为窗口终点。
            if (!follow && state.end == null && state.len > state.start && len > state.len &&
                session === ports.currentSession() && !ports.scroll.stickBottomOn() && !scrollHeld() &&
                windowStartFrom(session, len) > state.start) {
                let boundary = state.len;
                while (boundary < len && !isTurnBoundaryMessage(session.messages[boundary])) boundary++;
                if (boundary < len) state.end = boundary;
            }
            // 若大纲跳转或手动翻页改了起点，不能用旧请求收掉新展开的历史。
            state.trimFrom = state.start;
        }
        if (follow && state.end == null && state.trimFrom === state.start) {
            state.start = Math.max(state.start, windowStartFrom(session, len));
            delete state.trimFrom;
        }
        state.len = len;
        state.tailChars = tailChars;
        if (state.start > len) state.start = 0;
        return state;
    }

    function renderLoadEarlier(start: number, newer = false): void {
        const row = document.createElement('div');
        row.className = newer ? 'ai-load-newer' : 'ai-load-earlier';
        if (!newer) row.dataset.earlierStart = String(start);
        const btn = createButton({
            appearance: 'plain', className: 'ai-load-earlier-btn',
            label: newer ? '↓ 下方还有 ' + start + ' 条较新消息' : '↑ 上方还有 ' + start + ' 条更早消息',
        });
        const host = msgHost();
        const session = transcriptView.renderSessionOf();
        btn.addEventListener('click', () => {
            if (host === el.messages) {
                // 辅助技术也可能直接激活屏幕外的按钮。先定位到翻页边界，避免把远端视口整段保留。
                if (!row.isConnected || ports.currentSession() !== session || scrollHeld()) return;
                const box = host.getBoundingClientRect(), rect = row.getBoundingClientRect();
                if (rect.bottom < box.top || rect.top > box.bottom) row.scrollIntoView({block: 'nearest', behavior: 'instant'});
                return loadEarlierMessages(newer);
            }
            if (!session || !host.isConnected) return;
            const state = renderWindowState(session);
            const height = host.scrollHeight, top = host.scrollTop;
            state.start = windowStartFrom(session, start);
            transcriptView.renderSideChatInto(host, session.id, true, true);
            host.scrollTop = top + host.scrollHeight - height;
        });
        row.appendChild(btn);
        msgHost().appendChild(row);
    }

    function loadEarlierMessages(newer = false): void {
        if (ports.session.loadingEarlier.get() || scrollHeld()) return;
        const session = ports.currentSession();
        if (!session) return;
        const state: TranscriptRange | undefined = ports.session.renderWindows.get(session.id);
        if (!state || (newer ? state.end == null : state.start <= 0)) return;
        const host = el.messages;
        if (session.id !== transcriptView.lastRenderedId() || state.len > session.messages.length) return;
        ports.session.loadingEarlier.set(true);
        try {
            const hit = transcriptIncremental.visibleTurns(host);
            // 选区、编辑器和失去登记的宿主仍能续读，但本次不移除任何已显示的轮次。
            const keep = !hit || ports.inlineEdit.inlineEditOf() || protectTranscriptWindow(host);
            const next = transcriptRangeStep(session, state, newer,
                keep ? {start: state.start, end: state.end ?? session.messages.length} : hit);
            const height = host.scrollHeight, top = host.scrollTop;
            ports.scroll.setStickBottom(false);
            state.start = next.start;
            if (next.end == null) delete state.end;
            else state.end = next.end;
            delete state.trimFrom;
            transcriptView.renderPage();
            // 上下两端可能同时变化，用保留节点的屏幕位置补偿，不能用总高度差。
            if (hit && hit.anchor.parentNode === host) {
                host.scrollTop += hit.anchor.getBoundingClientRect().top - hit.top;
            } else if (!newer && keep) host.scrollTop = top + host.scrollHeight - height;
            ports.scroll.setScrollLastTop(host.scrollTop);
        } finally {
            ports.session.loadingEarlier.set(false);
        }
        ports.ui.updateScrollButton();
    }

    /**
     * 操作栏全量重刷（增量渲染的外壳接口）：忙闲 / 末条助手 / 归档只读态变化时，
     * 历史轮正文可以复用，但操作入口必须与当前状态一致（P1-1）。
     * 用户消息的操作行挂在 .ai-user-foot 里，重刷时要原样传给 appendActions。
     */
    /**
     * 与消息渲染同口径：只有「用户气泡」与「助手正文」才有操作行。
     * 工具卡 / 改动汇总 / 模型切换与收缩留痕 / app 注入卡在正规渲染里从不挂操作栏，
     * 重刷若照单全收会凭空多出复制、更多甚至「回退」——工具消息的 index 上回退等于截断对话。
     */
    function hasActionRow(message: any): boolean {
        if (!message || message.systemNote) return false;
        if (message.role === 'user') {
            return !message.app && message.kind !== 'model-switch' && message.kind !== 'slim-note';
        }
        if (message.role === 'assistant') return message.kind !== 'changes-summary' && message.kind !== 'turn-review-summary';
        return false;
    }

    function refreshMessageActions(host: any, session: any, liveNodes?: Element[]): void {
        if (!host || !session || typeof host.querySelectorAll !== 'function') return;
        const messages = Array.isArray(session.messages) ? session.messages : [];
        const selector = '.ai-msg[data-ai-idx]';
        const visible = liveNodes
            ? liveNodes.flatMap(node => node.matches?.(selector) ? [node] : Array.from(node.querySelectorAll?.(selector) || []))
            : Array.from(host.querySelectorAll(selector));
        visible.forEach((wrap: any) => {
            if (wrap.dataset.aiArchived === '1') return;
            const index = Number(wrap.dataset.aiIdx);
            const message = messages[index];
            if (!hasActionRow(message)) return;
            // appendActions 对「轮次中间的过渡回复」是早退不建行；重刷时旧行必须显式删掉，
            // 否则末条助手换人后，上一条会留着已经不该出现的重试 / 重新生成入口。
            if (message.role !== 'user' && !isTurnEndAssistant(session, index)) {
                const stale = wrap.querySelector(':scope > .ai-msg-actions');
                if (stale) stale.remove();
                return;
            }
            const foot = wrap.querySelector(':scope > .ai-user-foot');
            messageActions.appendActions(wrap, message, index, session, foot || wrap);
        });
    }

    // ---------- 常用消息操作 / 右键菜单（B14 迁入） ----------

    function copyMessage(message: any): void {
        if (!message) return;
        // 用户消息只复制正文：开头的 <system-reminder> 环境块是宿主注入的每轮状态
        const content = message.role === 'user'
            ? splitTurnReminderPrefix(message.content || '').body
            : (message.content || '');
        ports.host.copyText(content, 'AI 消息');
    }

    function selectAllAIText(): void {
        if (!el.messages || !window.getSelection) return;
        const selection = window.getSelection();
        if (!selection) return;
        const range = document.createRange();
        range.selectNodeContents(el.messages);
        selection.removeAllRanges();
        selection.addRange(range);
    }

    // 菜单本体（撤销/重做/剪切/复制/粘贴/全选 + 剪贴板图片回读）在 chat/ai-composer.ts；
    // 这里只管消息区的「复制 / 引用 / 复制代码 / 全选 / 过程步骤样式」五项。
    function showAIMessageContextMenu(event: any): void {
        const showContextMenu = ports.host.showContextMenu;
        if (!showContextMenu) return;
        const selection = window.getSelection ? window.getSelection() : null;
        const selectedText = selection ? String(selection.toString() || '') : '';
        const anchor = selection && selection.anchorNode;
        const selectionInside = !!(anchor && el.messages && (el.messages === anchor || el.messages.contains(anchor)));
        const wrap = event.target && event.target.closest ? event.target.closest('.ai-msg') : null;
        const index = wrap ? Number(wrap.dataset.aiIdx) : -1;
        const session = ports.currentSession();
        const message = session && Number.isInteger(index) && index >= 0 ? session.messages[index] : null;
        const codeEl = event.target && event.target.closest ? event.target.closest('.ai-md pre, .ai-md code') : null;
        const codeText = codeEl ? String(codeEl.textContent || '') : '';
        const items: any[] = [];
        if (selectedText.trim() && selectionInside) {
            items.push({label: '复制所选', shortcut: 'Ctrl+C', icon: 'copy', action: () => ports.host.copyText(selectedText, '所选文本')});
        }
        // 对话引用：与编辑器右键的「引用该文件 / 引用选取」（只给路径、让模型自己读）区分，
        // 这里把消息正文/选区带进输入区附件条，发送时拼成 user content 前缀的 <quote>。
        if (message && (message.role === 'assistant' || message.role === 'user')) {
            const quoteOf = (text: string, scope: string) => ports.host.addMessageQuote({
                source: message.role, index, scope, content: text,
            });
            if (selectedText.trim() && selectionInside) {
                items.push({label: '引用所选到输入框', icon: 'quote', action: () => quoteOf(selectedText, 'selection')});
            }
        }
        if (codeText.trim()) {
            items.push({label: '复制代码', icon: 'copy', action: () => ports.host.copyText(codeText, '代码')});
        }
        // 右键落在可视化卡片上：复制代码取围栏源码（源码面板开着时上一条已经是同一份，不重复摆），
        // 复制为图像按卡片的来路取图（见 ai-widget-menu.ts）。活卡的右键经 iframe 上的合成事件走到这里。
        const widget = widgetMenu.forTarget(event.target);
        if (widget) {
            if (!codeText.trim()) items.push(widget.copyCode);
            if (widget.copyImage) items.push(widget.copyImage);
        }
        // 文件定位：右键落在文件引用芯片（绝对路径已由 enhanceAIFileRefs 校验并存进
        // dataset.aiRefPath）或本地文件链接（按会话工作区根解析相对引用）时，
        // 给「用默认应用打开」与「在文件资源管理器中打开」两条——后端缺对应方法时不显示该项。
        const refPath = codeEl && codeEl.dataset ? String(codeEl.dataset.aiRefPath || '') : '';
        const linkEl = event.target && event.target.closest ? event.target.closest('.ai-md a[href]') : null;
        const linkHref = linkEl && linkEl.getAttribute ? String(linkEl.getAttribute('href') || '') : '';
        const linkTarget = linkHref ? classifyMarkdownLink(linkHref) : null;
        // resolveMarkdownLocalPath 按「文档文件」取目录：传工作区根本身会被剥掉最后一段，
        // 故拼一个根下虚拟基点文件，让相对引用按工作区根解析（绝对引用不受影响）。
        const scopeRoot = ports.files.scopeRootOf(session) || '';
        const scopeBase = scopeRoot ? scopeRoot.replace(/[\\/]+$/, '') + '/__ai_link_base__' : '';
        const revealPath = refPath
            || (linkTarget && linkTarget.kind === 'local' && scopeBase
                ? resolveMarkdownLocalPath(scopeBase, linkTarget.value)
                : '');
        const backend = ports.files.backend;
        if (revealPath && backend && typeof backend.OpenWithDefaultApp === 'function') {
            items.push({label: '用默认应用打开', icon: 'open-folder', action: () => {
                Promise.resolve(backend.OpenWithDefaultApp(revealPath))
                    .catch((e: any) => ports.host.flash('用默认应用打开失败：' + e, true));
            }});
        }
        if (revealPath && backend && typeof backend.ShowInFolder === 'function') {
            items.push({label: '在文件资源管理器中打开', icon: 'folder', action: () => {
                Promise.resolve(backend.ShowInFolder(revealPath))
                    .catch((e: any) => ports.host.flash('打开文件位置失败：' + e, true));
            }});
        }
        if (message) {
            const label = message.role === 'assistant' ? '复制整条回复' : (message.role === 'user' ? '复制这条消息' : '复制工具输出');
            items.push({label, icon: 'copy', action: () => copyMessage(message)});
        }
        if (items.length) items.push({sep: true});
        items.push({label: '全选对话', icon: 'select-all', action: selectAllAIText});
        // 过程步骤样式（与「更多 → 显示方式 → 过程步骤样式」同一设置、同一落地口径）：右键随手切换
        items.push({label: '过程步骤样式', icon: 'list', submenu: [
            {label: '胶囊卡片', checked: ports.settings.aiToolChainStyle !== 'quote', action: () => ports.host.setToolChainStyle('card')},
            {label: '引用块', checked: ports.settings.aiToolChainStyle === 'quote', action: () => ports.host.setToolChainStyle('quote')},
        ]});
        showContextMenu(items, event.clientX, event.clientY);
    }

    // ---------- 统计行 / 上下文弹层（B14 迁入） ----------

    function setStatItem(node: any, text: string): void {
        if (!node) return;
        node.textContent = text;
        node.classList.toggle('hidden', !text);
    }

    function renderStats(estimate?: {percent: number}): void {
        const session = ports.currentSession();
        // 复用原按钮和菜单锚点。空聊天的统计行会隐藏，权限放在它的外层。
        const {permission, statsWrap, attachBtn} = el;
        if (permission && statsWrap && attachBtn) {
            if (isChatSession(session)) {
                if (permission.parentElement !== statsWrap) statsWrap.prepend(permission);
            } else if (permission.parentElement === statsWrap) {
                attachBtn.after(permission);
            }
        }
        const show = !!(session && ((session.messages && session.messages.length) || (session.archived && session.archived.length)));
        // 空会话时统计行为空（下面整行隐藏）：同一块位置改画作用域行（本地 · 工作区 · 分支）。
        // 两者互斥、共用 .ai-stats-wrap 的高度，所以「没有用量」不再是纯空白。
        scopeRow.render(!show);
        if (!el.stats) return;
        el.stats.classList.toggle('hidden', !show);
        ports.stats.renderQuotaPill();
        const usageMod = ports.stats.usageModule();
        if (!show) {
            usageMod.hideStatsPops();
            return;
        }
        const totals = usageMod.sessionUsageTotals(session);
        setStatItem(el.statsTurns, totals.rounds + ' 轮 ' + totals.steps + ' 步');
        setStatItem(el.statsSpeed, totals.speed > 0 ? totals.speed + ' tok/s' : '');
        setStatItem(el.statsTotal, totals.total > 0 ? aiFormatCompactTokens(totals.total) + ' tok' : '');
        const cacheRate = totals.prompt > 0 && totals.cached > 0 ? Math.round(totals.cached / totals.prompt * 100) : 0;
        setStatItem(el.statsCache, cacheRate > 0 ? '缓存命中 ' + cacheRate + '%' : '');
        const tokenVisible = totals.total > 0 || totals.prompt > 0 || totals.completion > 0;
        if (el.statsTokenBtn) el.statsTokenBtn.classList.toggle('hidden', !tokenVisible);
        if (el.statsSep) el.statsSep.classList.toggle('hidden', !tokenVisible);
        const {percent} = estimate ?? ports.ui.context.estimateCurrentTokens();
        const pct = Math.max(0, Math.round(percent * 100));
        if (el.statsCtxPct) el.statsCtxPct.textContent = pct + '%';
        if (el.ctxRing) el.ctxRing.style.setProperty('--ctx-pct', String(Math.min(100, pct)));
        const popKind = usageMod.openStatsPopKind();
        if (popKind === 'ctx') void renderCtxPopover(false);
        else if (popKind === 'session') usageMod.renderSessionPopover();
        else if (popKind === 'token') usageMod.renderTokenPopover();
        ports.stats.renderQuotaPill();
    }

    // 上下文弹层渲染：打开瞬间先用「当前会话」的缓存同步画一帧（paintCtxPop），消除异步 assemble 期间复用同一个弹层 DOM
    // 而残留的上一个会话数据——这正是切会话后点开「先闪几帧旧信息、再一闪刷成当前会话」的根因。随后异步精修系统提示词，
    // 再画一帧精确值；两帧之间用 seq + 会话 id 双重校验，防止异步返回时弹层已关 / 已切到别的会话导致串台。
    async function renderCtxPopover(refreshSystem?: boolean): Promise<void> {
        const seq = nextCtxPopGeneration();
        const session = ports.currentSession();
        if (!session || !el.ctxPop || el.ctxPop.classList.contains('hidden')) return;
        const sessionId = session.id;
        // 第一帧：同步、当前会话、缓存提示词——弹层一可见就是对的会话，无空窗
        paintCtxPop(session, ports.stats.promptCache().textOf(sessionId));
        if (!refreshSystem) return;
        try {
            const bundle = await ports.ui.context.assembleSystemContext(session, ports.ui.context.getAttachments());
            ports.stats.promptCache().remember(sessionId, bundle);
            if (!isCurrentCtxPopGeneration(seq) || !ports.stats.hasHost(sessionId) || el.ctxPop.classList.contains('hidden')) return;
            const viewing = ports.currentSession();
            if (!viewing || viewing.id !== sessionId) return;
            // 第二帧：异步精修后的精确值
            paintCtxPop(viewing, bundle.text);
        } catch (e) {}
    }

    // ---------- 思考链（B14 迁入） ----------

    function aiThinkKey(message: any, index: number, session?: any): string {
        // M3：键按「渲染会话」取，缺省才回落到面板当前会话——支线标签页与归档伪会话
        // 渲染时若用面板会话取键，两个宿主的思考折叠记忆会串到同一个命名空间。
        const target = session || ports.currentSession();
        const ts = Number(message && message.ts) || 0;
        return (target ? target.id : '') + ':' + (ts || (index != null ? 'i' + index : '0'));
    }

    // 思考体比 .ai-think-body 的 max-height 高时出现内滚动条。默认跟随底部，
    // 这样流式输出时新内容始终在视野里，不用手动往下翻。
    const AI_THINK_BOTTOM_SLACK = 24;

    function aiThinkAtBottom(body: any): boolean {
        return body.scrollHeight - body.scrollTop - body.clientHeight <= AI_THINK_BOTTOM_SLACK;
    }

    // 只在滚动位置偏离我们上次写入的值时才改变跟随状态：
    // 否则每次流式重渲染（innerHTML 重建会把 scrollTop 钳回 0）都会被误判成「用户上滑」。
    function bindThinkScroll(body: any): void {
        const st = aiThinkScrollState(body);
        if (st.bound) return;
        st.bound = true;
        body.addEventListener('scroll', () => {
            if (Math.abs(body.scrollTop - st.expectedTop) <= 2) return;
            st.pinned = aiThinkAtBottom(body);
        }, {passive: true});
    }

    function renderThinkBody(body: any, message: any, streaming: boolean): void {
        if (!body) return;
        bindThinkScroll(body);
        const st = aiThinkScrollState(body);
        const text = (message && message.reasoning) || '';
        // 同类防抖：工具参数接收帧里 reasoning 没变，别每 80ms 重写整块思考体
        // （里面的代码块 / 图片 / 打字动画会被反复重建）。签名带 streaming，
        // 轮结束时仍会重渲染一次以补上代码高亮等收尾增强。
        const sig = (streaming ? 's' : 'd') + text.length + ':' + text.slice(-64);
        if (body.dataset.renderSig === sig) return;
        const prevTop = body.scrollTop;
        body.classList.add('ai-md');
        // 思考链里的 svg/html 围栏是 AI 推理时写的代码示例，不是要渲染的图；可视化占位只在
        // 最终回答挂载，思考里的占位永远挂不上，会一直显示「正在生成可视化…」。这里关掉 widget，
        // 按普通代码块（仍带高亮）显示。
        // 思考链里的图片同样跨帧保活：流式整段重写前摘出 <img>、写回后按源键移植回原槽位，
        // 避免每帧重建后重新异步读图（读回前高度为 0 → 图片闪烁、整块上下跳）。
        const parkedImages = parkImagesForRerender(body);
        body.innerHTML = ports.ui.renderMarkdown(text, {widgets: false});
        restoreParkedImages(parkedImages, body);
        // 思考链是弱化的灰色区域：代码块只留代码区，不挂「js + 复制」工具栏（那行比代码本身还跳）
        if (!streaming) ports.ui.enhanceAICodeBlocks(body, {noBar: true});
        ports.ui.resolveAIImages(body);
        // 流式中且仍处于跟随状态 → 贴底；用户上滑过就保留他看的位置。
        if (streaming && st.pinned) body.scrollTop = body.scrollHeight;
        else body.scrollTop = prevTop;
        st.expectedTop = body.scrollTop;
        body.dataset.renderSig = sig;
    }

    function toggleThink(think: any): void {
        if (!think) return;
        const collapsed = !think.classList.contains('collapsed');
        think.classList.toggle('collapsed', collapsed);
        const key = think.dataset.thinkKey;
        if (key) ports.thinkingFold.set(key, collapsed);
        delete think.dataset.stepDefault; // 显式偏好优先于后续的样式切换
        // 可访问性：卡头是原生 button，展开态同步给 aria-expanded（主消息区与过程思考块共用本函数）。
        const head = think.querySelector('.ai-think-head');
        if (head) head.setAttribute('aria-expanded', String(!collapsed));
        // 流式展开：回到最新内容并恢复跟随；已结束的展开保持从头看。
        if (!collapsed && think.classList.contains('thinking')) {
            const body = think.querySelector('.ai-think-body');
            if (body) {
                const st = aiThinkScrollState(body);
                st.pinned = true;
                body.scrollTop = body.scrollHeight;
                st.expectedTop = body.scrollTop;
            }
        }
    }

    function renderProcessThinking(message: any, index: number, session?: any): any {
        const think = document.createElement('div');
        think.className = 'ai-think';
        const key = aiThinkKey(message, index, session);
        think.dataset.thinkKey = key;
        // 手动记忆优先（含 false=用户手动展开），与回答气泡内思考块同构；
        // 只有没手动碰过时才用始终折叠的默认值。
        const storedThink = ports.thinkingFold.get(key);
        const collapsed = storedThink !== undefined
            ? storedThink
            : processThinkingDefaultCollapsed(ports.settings.aiAlwaysCollapse === true,
                ports.settings.aiToolChainStyle === 'quote');
        if (collapsed) think.classList.add('collapsed');
        // 默认口径已改为「思考完即收起」：stepDefault 恒 closed（切换样式时「未手动点过」的思考项也随之收起）。
        if (storedThink === undefined) think.dataset.stepDefault = 'closed';
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'ai-think-head';
        const chev = document.createElement('span');
        chev.className = 'ai-think-chev';
        chev.innerHTML = iconSvg('chevron-down');
        const label = document.createElement('span');
        label.className = 'ai-think-label';
        label.textContent = aiThinkLabel(message, false);
        label.classList.toggle('ai-think-guard', !!loopGuardLabel(message));
        head.append(chev, label);
        // 可访问性：卡头是原生 button（Enter/Space 自带），初始 aria-expanded 与折叠态一致；
        // 点击后由 toggleThink 同步。
        head.setAttribute('aria-expanded', String(!collapsed));
        const body = document.createElement('div');
        body.className = 'ai-think-body';
        // 折叠态懒渲染（2026-12-19）：默认收起的思考块不先建正文 DOM，展开这一下再按需渲染
        //（renderThinkBody 自带签名判等，重复调用不重建）。
        head.addEventListener('click', () => {
            toggleThink(think);
            if (!think.classList.contains('collapsed')) renderThinkBody(body, message, false);
        });
        think.append(head, body);
        if (!collapsed) renderThinkBody(body, message, false);
        return think;
    }

    return {todos, changes, reminders, transcriptView, streamTicker, transcriptBlocks, messageActions,
        transcriptIncremental,
        contextSummaryText, paintCtxPop, injectionStatusText, noteForSession,
        renderSessionsLoading, renderWindowState, renderLoadEarlier, loadEarlierMessages,
        copyMessage, showAIMessageContextMenu,
        renderStats, renderCtxPopover,
        aiThinkKey, renderThinkBody, toggleThink, renderProcessThinking};
}
