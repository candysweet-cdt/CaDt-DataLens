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
// B12 上下文/状态栏函数迁入：下面这些是纯函数，与 ai-panel.js 同源直接 import，不占端口键。
import {aiTextOf, aiIsCJK, aiEstimateTokens, aiEstimateImageTokens, aiEstimateVideoTokens, aiImageStats} from '../core/ai-constants.ts';
import {formatTokenAmount} from '../core/ai-config-model.ts';
import {archivedTotalOf} from '../panel/pure-metrics.ts';
import {isTurnBoundaryMessage} from '../session/ai-session-store.ts';
import {aiFormatCompactTokens} from '../usage/ai-usage-ui.ts';
import {slimBreakdownParts} from '../chat/ai-context-slim.ts';
import {lastBuildSavedTokens} from '../chat/ai-build-metrics.ts';
import {estimateApiMessagesContext, estimateMessageTokens} from '../chat/ai-token-estimate.ts';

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
            showNote: (text: string, isError?: boolean) => void;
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
    /** B12 上下文 / 状态栏函数体，由宿主从 chatDomain 解构沿用原名。 */
    contextSummaryText: (sessionOverride?: any) => Promise<string>;
    paintCtxPop: (session: any, systemText: string) => void;
    injectionStatusText: (meta: any) => string;
    noteForSession: (sessionId: string, text: string, isError?: boolean) => void;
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
            el.ctxTokSaved.textContent = '~' + aiFormatCompactTokens(parts.reduce((sum: number, part: any) => sum + part.tokens, 0));
            if (el.ctxSavedTip) {
                // 明细收进 ⓘ tooltip（第一行分类数字，第二行语义说明）：
                // 行位留给布局本身，构成按需展开
                el.ctxSavedTip.dataset.tip = (parts.length
                    ? '本次剔除：' + parts.map((part: any) => part.label + ' ' + aiFormatCompactTokens(part.tokens)).join(' · ') + '\n'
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
    function noteForSession(sessionId: string, text: string, isError?: boolean): void {
        const viewing = ports.currentSession();
        if (viewing && sessionId && viewing.id !== sessionId) return;
        ports.ui.context.showNote(text, isError);
    }

    return {todos, changes, reminders, transcriptView, streamTicker, transcriptBlocks, messageActions,
        contextSummaryText, paintCtxPop, injectionStatusText, noteForSession};
}
