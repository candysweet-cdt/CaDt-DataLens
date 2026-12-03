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
//   ① 端口里传的多数是**宿主函数引用**（`flash` / `renderTurn`…）与**宿主对象**（`el` /
//      `settings` / 几个 Map）。它们都是 `const`，引用稳定；内容变化时读到的就是最新值。
//      唯一例外是 `scrollLastTop`（`let`）——它走 getter/setter，不在工厂里存副本。
//   ② 所有依赖仍是**惰性箭头**：原实现里很多依赖指向「本模块之后才构造」的别名
//      （`renderMessage` / `composerMod` 一族），提前求值会撞 TDZ。
//   ③ 工厂内部不 import 其他 compose 工厂（`compose-boundary.test.mjs` ①）；
//      需要别的域能力时由主文件经第二实参 `cross` 传入。
import {createAITodos} from '../chat/ai-todos.ts';
import {createAIChangesUI} from '../chat/ai-changes-ui.ts';
import {createAIReminders} from '../chat/ai-reminders.ts';
import {createAITranscriptView} from '../chat/ai-transcript-view.ts';
import {createAIStreamTicker} from '../chat/ai-stream-ticker.ts';
import {createAITranscriptBlocks} from '../chat/ai-transcript-blocks.ts';
import {createAIMessageActions} from '../chat/ai-message-actions.ts';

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
    /** 审批/提问/环境变量的待处理表（宿主持有，工厂只读或用端口写）。 */
    pending: {
        approvals: () => Map<string, any>;
        asks: () => Map<any, any>;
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
        renderSessionsLoading: () => void;
        syncStreamView: () => void;
        renderTodos: () => void;
        updateChangesUI: () => void;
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
        renderWindowState: (session: any) => any;
        renderArchivedSummaryCard: (session: any) => any;
        renderLoadEarlier: (start: number) => any;
        groupTurns: (session: any, start: number) => any;
        renderTurn: (group: any, session: any, isLast: boolean) => any;
        appendInterruptedTurnNotice: (host: any, session: any) => void;
        paintRetryNote: (bar: any, note: any) => void;
        paintQueueNote: (bar: any, note: any) => void;
        /** 单条消息与过程思考的渲染（思考链依赖消息内容增强链）。 */
        renderMessage: (message: any, index: number, session: any, parent: any, options: any) => any;
        renderProcessThinking: (message: any, index: number) => any;
        changesSummaryBlock: (message: any, session: any) => any;
        personaText: (text: string) => string;
        /** 渲染外壳的出口（转录视图要把消息画进哪个容器）。 */
        msgHost: () => any;
        /** / 命令状态（反斜杠面板开关状态由宿主持有）。 */
        resetSlash: () => void;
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
        touchHydrated: (id: string) => void;
        isSessionBusy: (sessionId: string) => boolean;
        persistSessions: () => void;
        /** 归档侧车分页（惰性读）。 */
        sidecarStateOf: (sessionId: string) => any;
        ensureArchivedSidecar: (session: any) => void;
    };
    /** 用量与耗时展示。 */
    usage: {
        turnUsageTotal: (message: any) => number;
        turnUsageChip: (message: any, icons: Record<string, string>) => any;
        turnClockLabel: (message: any, session: any, index: number) => string;
        matchesAnchor: (el: any) => boolean;
        closePop: () => void;
        showPop: (el: any, message: any) => void;
    };
    /** 消息索引与操作颗粒度（纯函数，宿主侧只是同名转发）。 */
    msg: {
        lastAssistantIndex: (session: any) => number;
        lastUserIndex: (session: any) => number;
        stepMode: (setting: any, isLast: boolean) => 'full' | 'basic' | 'none';
    };
    /** 转录块模块的 UI 端口（宿主的 aiUiPort 对象，**不是**上面那组刷新出口）。 */
    blocksUi: any;
    /** 思考链折叠偏好表（宿主持有，引用稳定）。 */
    thinkingFold: Map<string, any>;
    /** 消息动作的出口（九个动作全在宿主侧实现）。 */
    actions: {
        copyMessage: (message: any) => void;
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
    flash: (text: string, error?: boolean) => void;
    askConfirm: (...args: any[]) => void;
    dialogs: {
        openDialog: (...args: any[]) => void;
        closeDialog: () => void;
        node: (...args: any[]) => any;
        button: (...args: any[]) => any;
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
};

export function createChatDomain(ports: ChatPorts): ChatDomain {
    const el = ports.el;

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
        flash: ports.flash,
        askConfirm: ports.askConfirm,
        // 轮尾汇总卡的「撤销」：回滚本轮编辑的文件到 HEAD（main.js 的 gitRollbackPaths）
        rollbackGitPaths: ports.files.rollbackGitPaths,
    });

    const reminders = createAIReminders({
        panel: ports.panel,
        currentSession: ports.currentSession,
        persistSessions: ports.session.persistSessions,
        flash: ports.flash,
        // 创建对话框用居中弹窗（openAIDialog 三件套；函数声明提升，此处引用安全）
        openDialog: ports.dialogs.openDialog,
        closeDialog: ports.dialogs.closeDialog,
        dialogNode: ports.dialogs.node,
        dialogButton: ports.dialogs.button,
    });

    // 渲染目标（多宿主）：内容区「支线对话」标签页复用面板的渲染函数，
    // 但不能让它们写到面板的消息区里——renderTarget / lastRenderedId / 全量重绘
    // 与「面板外壳单例只在 forPanel 时刷新」的判定都收在 chat/ai-transcript-view.ts。
    const transcriptView = createAITranscriptView({
        panelHost: () => el.messages,
        currentSession: ports.currentSession,
        sessionById: ports.sessionById,
        sessionsPending: ports.sessionsPending,
        renderSessionsLoading: ports.ui.renderSessionsLoading,
        streamOf: ports.streamOf,
        closeTurnUsagePop: ports.usage.closePop,
        syncStreamView: ports.ui.syncStreamView,
        renderTodos: ports.ui.renderTodos,
        updateChangesUI: ports.ui.updateChangesUI,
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
        renderWindowState: ports.ui.renderWindowState,
        renderArchivedSummaryCard: ports.ui.renderArchivedSummaryCard,
        renderLoadEarlier: ports.ui.renderLoadEarlier,
        groupTurns: ports.ui.groupTurns,
        renderTurn: ports.ui.renderTurn,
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
        touchHydrated: ports.session.touchHydrated,
        personaText: ports.ui.personaText,
        resetSlash: ports.ui.resetSlash,
    });

    const streamTicker = createAIStreamTicker({
        pendingApprovals: ports.pending.approvals,
        pendingAsks: ports.pending.asks,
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
            message: (message: any, index: number, session: any, parent: any, options: any) =>
                ports.ui.renderMessage(message, index, session, parent, options),
            // 思考链依赖消息内容增强链（代码高亮 / 图片解析 / 文件引用），仍留在宿主
            thinking: (message: any, index: number) => ports.ui.renderProcessThinking(message, index),
            changesSummary: (message: any, session: any) => ports.ui.changesSummaryBlock(message, session),
        },
        msgHost: ports.ui.msgHost,
        streamOf: ports.streamOf,
        currentSession: ports.currentSession,
        settings: ports.settings,
        // 折叠偏好表由宿主持有（引用稳定，内容实时变化）
        thinkFoldState: ports.thinkingFold,
        // 程序化滚动后同步基准 + 清手势（三个容器属滚动跟随域，不交给模块）
        noteProgrammaticScroll: (host: any, top: number) => {
            ports.scroll.setScrollLastTop(top);
            ports.scroll.resetScrollGesture();
            ports.scroll.resetShrinkBurst();
        },
        sidecarStateOf: ports.session.sidecarStateOf,
        ensureArchivedSidecar: (session: any) => { ports.session.ensureArchivedSidecar(session); },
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
        turnClockLabel: ports.usage.turnClockLabel,
        stepMode: ports.msg.stepMode,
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
            copy: ports.actions.copyMessage,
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

    return {todos, changes, reminders, transcriptView, streamTicker, transcriptBlocks, messageActions};
}
