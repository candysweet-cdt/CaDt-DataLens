// ai-transcript-view.ts：消息区的「绘制目标 + 全量重绘」。
//
// 架构评估提交 7（原 ai-panel.js:3613-3859，207 行）。
//
// 为什么把这几个函数放在一起：它们是**同一个状态的读写面**——`renderTarget`（这次画到哪）决定 `msgHost()` 落点、
// `renderSessionOf()` 取哪个会话、`forPanel` 要不要顺手刷面板外壳（todos / 改动汇总 / 用量计数 / 滚动钮 / 接管区 /
// 结构面板 / 滑轨），以及 `lastRenderedId` 这个「面板上次画的是谁」的游标。支线对话标签页借用同一套渲染把内容画进自己的容器，
// 于是这个游标**只能由面板推进**——支线不能改它，否则切回主面板时会话变更判定会失真。
//
// 三条硬约束（都来自真实故障）：
//   ① 全量渲染是**同步**的：`withRenderTarget` 用 try/finally 复位，作用域内不许出现 await（哪怕一次微任务，别的会话的
//      流式事件也可能挤进来画到错误宿主）；
//   ② 会话变了就贴底：`keepScroll` 只对「同一会话的重绘」有意义，程序化改指路径传 true 时若会话已变，旧 scrollTop 会写到
//      新会话 DOM 上（跳会话 bug 的第二个症状）；
//   ③ 面板外壳单例只在 `forPanel` 时刷新；所有宿主共用状态条时钟。
import {sideHistoryLength} from '../session/side-work.ts';
import {conversationFollowing,settleConversationScroll} from '../../core/conversation/conversation-scroll.ts';
import {observeCodeHighlights} from '../../core/render/markdown.ts';
import {leaveChatGreeting, mountChatGreeting} from './ai-chat-placeholders.ts';
import {compactRunOf, compactProgressText} from '../session/ai-compact-run.ts';
import {createMarkerButton} from '../../core/ui/public.ts';
import {aiFormatLiveDuration} from '../core/ai-constants.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {restoreThinkScrolls, snapshotThinkScrolls} from './ai-think-scroll.ts';
import {transcriptPageEdge, protectTranscriptWindow} from './ai-transcript-window.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';

type SessionLike = any;
type HostLike = any;
type WindowBounds = {start: number; end?: number; floor?: number};

/** 增量执行器的最小接口（实现见 ai-transcript-incremental.ts）。 */
export type TranscriptIncrementalPort = {
    archiveSignature?: (session: SessionLike) => string;
    shellSignature: (session: SessionLike, start: number) => string;
    tryApply: (
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        ctx: WindowBounds,
    ) => boolean;
    register: (
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        ctx: WindowBounds,
        nodesByIndex: unknown[][],
    ) => void;
    forget: (host: HostLike | null | undefined) => void;
    firstNode: (host: HostLike) => HostLike | null;
    lastNode: (host: HostLike) => HostLike | null;
};

export type AITranscriptViewDeps = {
    /** 面板消息区容器（`el.messages`）；没有渲染目标时的落点。 */
    panelHost: () => HostLike;
    /** 面板当前查看的会话。 */
    currentSession: () => SessionLike | null;
    sessionById: (id: string) => SessionLike | null;
    /** 首次读盘未完成：任何来源的重绘都压成加载态。 */
    sessionsPending: () => boolean;
    renderSessionsLoading: () => void;
    streamOf: (id: string) => {
        startedAt?: number;
        roundId?: string;
        /** 限流提示（属当前轮时才会重画）。 */
        retryNote?: {roundId?: string} | null;
        /** 排队提示（同上）。 */
        queueNote?: {roundId?: string} | null;
    } | null;
    /** 面板外壳单例刷新（外部宿主渲染时一律跳过）。 */
    closeTurnUsagePop: () => void;
    syncStreamView: () => void;
    renderTodos: () => void;
    updateChangesUI: () => void;
    notifyStructure: () => void;
    scheduleOutlineSync: () => void;
    refreshSessionRail: () => void;
    updateContextCount: () => void;
    updateScrollButton: () => void;
    updateComposerTakeover: () => void;
    ensureProcessTicker: (bar: HTMLElement, sessionId: string) => void;
    /** 消息内容渲染（这些是「画什么」，本模块只管「画到哪」）。 */
    renderLoadFailureCard: (session: SessionLike) => HostLike;
    emptyState: (kind: string) => HostLike;
    profileOf: (session: SessionLike) => unknown;
    renderWindowState: (session: SessionLike, follow?: boolean, host?: HTMLElement) => WindowBounds;
    renderArchivedSummaryCard: (session: SessionLike) => void;
    renderLoadEarlier: (start: number, newer?: boolean) => void;
    groupTurns: (session: SessionLike, start: number, end?: number) => unknown[];
    renderTurn: (group: unknown, session: SessionLike, isLast: boolean, parent?: HostLike, options?: unknown) => void;
    /** 轮次增量执行器（宿主注入；无法增量时一律回落全量）。 */
    transcriptIncremental: TranscriptIncrementalPort;
    /** 用量浮层锚点仍是连接节点（B4：增量重绘时据此保留浮层）。 */
    turnUsageAnchorConnected: () => boolean;
    appendInterruptedTurnNotice: (host: HostLike, session: SessionLike) => void;
    paintRetryNote: (bar: HostLike, note: {roundId?: string} | null) => void;
    paintQueueNote: (bar: HostLike, note: {roundId?: string} | null) => void;
    /** 滚动与编辑态（外壳才有意义）。 */
    stickBottomOn: () => boolean;
    setStickBottom: (value: boolean) => void;
    scrollToBottom: (smooth: boolean) => void;
    inlineEditOf: () => unknown;
    setInlineEdit: (edit: unknown) => void;
    snapshotInlineEdit: (edit: unknown) => unknown;
    restoreInlineEdit: (snap: unknown) => void;
    /** 懒加载会话的补水（渲染期顺手触发，完成回调自己重绘）。 */
    ensureSessionLoaded: (session: SessionLike) => Promise<boolean>;
    renderPagedHistory?: (host: HTMLElement, session: SessionLike, full: () => Promise<boolean>) => boolean;
    touchHydrated: (id: string) => void;
    /** 斜杠命令面板：整面重绘时收起。 */
    resetSlash: () => void;
};

export type AITranscriptView = {
    msgHost: () => HostLike;
    renderSessionOf: () => SessionLike | null;
    renderMessages: (keepScroll?: boolean, forceFull?: boolean) => void;
    renderPage: () => void;
    renderProjection: (root: HostLike, session: SessionLike, keepScroll:boolean)=>boolean;
    projectionOf: (host: HostLike)=>SessionLike | undefined;
    renderSideChatInto: (root: HostLike, sessionId: string, keepScroll?: boolean, forceFull?: boolean) => boolean;
    /** 面板「上次画的是谁」的游标（配置读盘后用它判断要不要把视图切到真正的当前会话）。 */
    lastRenderedId: () => string;
    /** 清空全部会话等场景：游标一并复位。 */
    resetRendered: () => void;
};

// ===== 工厂与视图状态 =====
export function createAITranscriptView(deps: AITranscriptViewDeps): AITranscriptView {
    // 非空 = 正在为某个外部宿主绘制（支线对话标签页）；null = 画给面板自己。
    let renderTarget: {container: HostLike; session: SessionLike} | null = null;
    // 面板上次画进消息区的是哪个会话。只由 forPanel 的绘制推进。
    let lastRenderedId = '';
    let highlights: ReturnType<typeof observeCodeHighlights> | null = null;
    function clearHighlights() {
        highlights?.disconnect();
        highlights = null;
    }
    // 每个宿主的「外壳清单」（B5）：归档卡 / 加载更早入口 / 中断横幅 / 流式状态条。
    // 轮次由执行器登记，外壳由视图自己增删；签名不变就不动它们。
    const shellLedgers = new WeakMap<object, {sig: string; nodes: HostLike[]; earlier: HostLike | null}>();
    const archiveLedgers = new WeakMap<object, {sig: string; nodes: HostLike[]}>();
    // 全量重绘前保存的原地编辑态，重绘完成后由 renderMessages 统一恢复（B4）。
    // 增量路径不写它——复用区间保留编辑 DOM，不需要快照。
    let pendingInlineRestore: unknown = null;

    function msgHost(): HostLike {
        return (renderTarget && renderTarget.container) || deps.panelHost();
    }

    function renderSessionOf(): SessionLike | null {
        return (renderTarget && renderTarget.session) || deps.currentSession();
    }

    /** 面板外壳的收尾刷新：外部宿主渲染时跳过（宿主自己管滚动与状态条）。 */
    function finishPanelRender(forPanel: boolean): void {
        if (!forPanel) return;
        deps.updateContextCount();
        deps.updateScrollButton();
        deps.updateComposerTakeover();
    }

// ===== 消息列表渲染入口 =====
    function renderMessages(keepScroll?: boolean, forceFull?: boolean, paging = false): void {
        // 首次读盘未完成：此时 sessions 只是占位（老快照 / 一个空会话），任何来源的重绘
        // 都只会画出一个错误会话再被替换。统一压成加载态，读盘结束后 refreshSessionUI 画真内容。
        if (deps.sessionsPending()) {
            clearHighlights();
            deps.transcriptIncremental.forget(deps.panelHost());
            shellLedgers.delete(deps.panelHost());
            archiveLedgers.delete(deps.panelHost());
            deps.renderSessionsLoading();
            return;
        }
        renderMessagesInner(keepScroll, forceFull, paging);
        // 全量重绘已完成（或提前进入空态）：恢复原地编辑态。增量路径不会设置它。
        if (pendingInlineRestore) {
            const snap = pendingInlineRestore;
            pendingInlineRestore = null;
            deps.restoreInlineEdit(snap);
        }
        if (paging) {
            deps.scheduleOutlineSync();
            return;
        }
        // 消息流变了：结构面板的会话大纲要跟着更新（新增轮次 / 切换会话 / 压缩 / 编辑重发）
        deps.notifyStructure();
        deps.scheduleOutlineSync();
        deps.refreshSessionRail(); // 导航滑轨刻度随消息变化重绘（含显隐，面板可能刚切到够宽）
    }

// ===== 支线对话渲染 =====
    // 内容区「支线对话」标签页的渲染入口：宿主给容器，面板用自己的渲染函数画进去。
    // 不调 renderMessages 外壳——那会顺手刷新面板的结构面板与大纲，跟这个会话无关。
    // keepScroll：增量原位刷新（refreshToolWrap 兜底）传 true 保持滚动位置；
    // 未指定时保留宿主当前的跟随意图。
    function renderSideChatInto(root: HostLike, sessionId: string, keepScroll?: boolean, forceFull?: boolean): boolean {
        if (!root) return false;
        const session = deps.sessionById(sessionId);
        if (!session) {
            root.textContent = '这个对话已不存在（可能已被删除）';
            root.classList.add('empty');
            return false;
        }
        // 支线标签页正在渲染的会话记为「最近使用」（它同时在 evictProtectedIds 的保护名单里）
        deps.touchHydrated(session.id);
        return renderProjection(root,session,keepScroll ?? true,forceFull);
    }

    const projections = new WeakMap<HTMLElement,SessionLike>();
    function renderProjection(root:HostLike,session:SessionLike,keepScroll:boolean,forceFull=false) {
        if (session.parentSessionId) projections.set(root,session);
        const prev = renderTarget;
        renderTarget = {container: root, session};
        try {
            renderMessagesInner(!!keepScroll, forceFull);
        } finally {
            renderTarget = prev;
        }
        return true;
    }

// ===== 逐条渲染与增量复用 =====
    function canAdvanceWindow(host:HostLike,follow:boolean,editing:boolean):boolean {
        const state=conversationScrollState(host);
        if (!follow || editing || state.scrollHeld() || state.smoothScrollActive(performance.now())) return false;
        const selection = host.ownerDocument?.getSelection();
        return !selection || selection.isCollapsed || !selection.containsNode(host, true);
    }

    function visibleWindow(host: HostLike, session: SessionLike, panel: boolean, follow: boolean, tail: boolean): WindowBounds {
        const state = deps.renderWindowState(session, follow, host);
        if (state.end != null && tail) {
            if (follow || (!(panel && deps.inlineEditOf()) && !protectTranscriptWindow(host))) {
                state.start = transcriptPageEdge(session, session.messages.length, -1);
            }
            delete state.end;
        }
        if (panel || host.closest?.('.sidechat-source-open')) return state;
        const first = sideHistoryLength(session.messages);
        return first ? {...state,start:Math.max(first,state.start),floor:first} : state;
    }
    function renderMessagesInner(keepScroll?: boolean, forceFull?: boolean, paging = false): void {
        const host = msgHost();
        if (!host) return;
        const forPanel = !renderTarget;
        if (forPanel) deps.syncStreamView();
        const session = renderSessionOf();
        // 样式跟随实际渲染的会话，不依赖侧栏当前显示的列表。
        if (isChatSession(session)) host.classList.add('ai-chat-mode');
        else host.classList.remove('ai-chat-mode');
        if (forPanel && host.parentElement) host.parentElement.dataset.conversation=isChatSession(session)?'chat':'main';
        // 会话是否真的换了（相对上次画进面板的）。keepScroll 只对「同一会话的重绘」有意义：程序化改指路径（工作区对齐 /
        // 磁盘重读兜底 / 后台会话事件的兜底重绘）传 keepScroll=true 时若会话已变，旧会话的 scrollTop 会被原样写到新会话的 DOM 上
        // ——视口停在工具卡 / 助手消息中部，「滑轨没变、看不到用户消息」（跳会话 bug 的第二个症状）。会话变了就与 switchSession
        // 同口径：贴底 + 复位贴底跟随。
        const restoring=conversationScrollState(host).restoring;
        const sessionChanged = forPanel && lastRenderedId !== (session ? session.id : '');
        if (sessionChanged) clearHighlights();
        // 面板视图落点：配置从磁盘读回后据此判断要不要把视图切到真正的当前会话
        //（支线标签页借用同一套渲染，不能覆盖这个标记）
        if (forPanel) lastRenderedId = session ? session.id : '';
        // 全量重建会把 scrollTop 钳到 0；keepScroll=true 时记录并在重建后恢复，
        // 否则像切换计划模式这类重渲染会把当前对话弹到顶部。
        const prevTop = host.scrollTop;
        const following=forPanel?deps.stickBottomOn():conversationFollowing(host);
        const follow=!restoring && (sessionChanged || following || !keepScroll);
        const editing=!!host.querySelector?.('.ai-edit') || (forPanel && !!deps.inlineEditOf());
        if (forPanel && session?._stub && deps.renderPagedHistory?.(host,session, async () => {
            const ok = await deps.ensureSessionLoaded(session);
            if (!ok && deps.currentSession() === session && !session._stub) renderMessages(true);
            return ok;
        })) {
            deps.transcriptIncremental.forget(host);
            shellLedgers.delete(host);
            archiveLedgers.delete(host);
            finishPanelRender(true);
            return;
        }
        // 清空退场动画未结束就被别的操作（切会话 / 新消息）触发重绘时撤掉淡出态，
        // 否则新消息会带着 opacity:0 画出来（190ms 后 doClear 才移除，中间会闪一下）
        host.classList.remove('ai-clearing');
        // forceFull：调用方明确要求这一轮重绘不许走增量（目前只有「原地编辑收口」用它——
        // 编辑结束时那一轮的 DOM 里还挂着编辑器，增量 keep 会把节点原样留下，编辑器就不退）。
        // 不用「宿主里有没有 .ai-edit」去猜：编辑中的正常 DOM 也在那里，按 DOM 猜必然要
        // 在「编辑中」和「已收口」之间二分，而真正可靠的信息只有编辑态生命周期本身。
        if (forceFull) deps.transcriptIncremental.forget(host);
        // 在清 DOM 前判定跟随，避免全量回退时把原有选区、编辑态或上翻位置误判为贴底。
        const state = session && !session._stub && session.messages?.length &&
            !(session._loadError && (session._tidyFailed || session._liveDominant))
            ? visibleWindow(host, session, forPanel, canAdvanceWindow(host,follow,editing),follow)
            : null;
        // 折起的继承历史不算侧聊正文。空态不登记增量区间，第一条新消息应完整替换占位。
        const emptySide = !forPanel && session?.sideOf && !session.parentSessionId && !session._stub && !session._loadError &&
            (state?.floor ?? 0) === session.messages.length;
        const groups = state && !emptySide ? deps.groupTurns(session, state.start, state.end) : [];
        const bounds = state?.end == null ? {start: state?.start ?? 0} : {start: state.start, end: state.end};
        // 轮次增量（B2–B5）：窗口前移时整轮退场，重叠区间仍可复用；外壳单独增删。
        // 失败 / 不适用时执行器自己清登记，这里继续走下面的全量路径。
        if (!sessionChanged && !deps.sessionsPending() && state && !emptySide) {
            if (deps.transcriptIncremental.tryApply(host, session, groups, bounds)) {
                const shellSig = shellSignature(session, state.start, state.end);
                syncArchive(host, session, shellLedgers.get(host)?.earlier || deps.transcriptIncremental.firstNode(host));
                const ledger = shellLedgers.get(host);
                // 边界标记的位置和起点必须与当前窗口一致。
                const earlier = ledger?.earlier;
                const staleEarlier = earlier && (earlier.parentNode !== host || earlier.dataset.earlierStart !== String(state.start));
                if (!ledger || ledger.sig !== shellSig || staleEarlier) {
                    rebuildShell(host, session, state, shellSig);
                }
                // 浮层锚点仍连接就保留；被替换或删除的锚点必须收掉（B4）
                if (forPanel && !deps.turnUsageAnchorConnected()) deps.closeTurnUsagePop();
                // 翻页只改变可见范围，调用方负责锚点补偿。不要重算上下文或关闭正在使用的输入菜单。
                if (paging) return;
                // 结构写入跳过了，但面板外壳仍按现有契约刷新（D8）
                if (forPanel) {
                    deps.renderTodos();
                    deps.updateChangesUI();
                }
                if (forPanel) deps.resetSlash();
                finishViewport(host, prevTop, follow, sessionChanged, forPanel);
                return;
            }
        }
        // 全量重建会换掉消息节点，用量浮层的锚点随即失效
        if (forPanel) deps.closeTurnUsagePop();
        // 整面重绘会让原地编辑区的 DOM 悬空。旧实现直接 inlineEdit=null 丢弃编辑态：
        // 异步的会话重读 / 资源变更（handleResourceChange，重试最多 ~6s）会在用户打字时
        // 触发重绘，导致「第一次编辑几秒后莫名退出，第二次又不会（没有新的写盘事件了）」。
        // 现在保存编辑数据，重绘后在新消息节点上原样恢复；增量路径复用原节点，不需要快照。
        if (forPanel && deps.inlineEditOf()) {
            pendingInlineRestore = deps.snapshotInlineEdit(deps.inlineEditOf());
            deps.setInlineEdit(null);
        }
        if (forPanel) clearHighlights();
        // 卡片内部的滚动条也会被 innerHTML='' 一起清掉：按 thinkKey 快照位置与跟随态，
        // 重建后写回新节点（消息区自身的 scrollTop 由下面的 prevTop 负责）。
        const thinkScrollSnap = snapshotThinkScrolls(host);
        if (state && !sessionChanged && host.firstElementChild?.classList.contains('ai-chat-empty')) {
            leaveChatGreeting(host);
        }
        host.innerHTML = '';
        // 宿主内容已被接管：旧区间与节点登记一并作废（E6/E9）。
        deps.transcriptIncremental.forget(host);
        shellLedgers.delete(host);
        archiveLedgers.delete(host);
        if (forPanel) deps.resetSlash();
        if (forPanel) {
            deps.renderTodos();
            deps.updateChangesUI();
        }
        if (!session) return;
        // 懒加载会话：正文还没从磁盘读上来。宁可先显示「正在载入」，也不能把「空 messages」当成「这个会话没有消息」画出来
        // ——同时这里必须**顺手补水**：把「当前会话」换成另一个会话的路径不止 switchSession 一种（工作区变更的
        // adoptWorkspaceSession 的 switch 分支、配置读盘后的工作区对齐、删除会话兜底），那些路径不经过 switchSession，
        // 漏一处面板就永久停在「正在载入对话…」（实测：打开/切到某个仓库后当前会话是未水合的 stub，点「新建会话」还被当成
        // 空会话复用，只能去列表里硬点一下才恢复）。并发由 ensureSessionLoaded 的 hydrateJobs 去重；补水完成时它的回调自己重绘面板。
        if (session._stub) {
            const box = document.createElement('div');
            box.className = 'ai-empty';
            const title = document.createElement('strong');
            title.textContent = '正在载入对话…';
            box.appendChild(title);
            host.appendChild(box);
            finishPanelRender(forPanel);
            deps.ensureSessionLoaded(session).then((ok) => {
                // 补失败时 _stub 已被清掉并打了 _loadError：重绘一次让面板退出载入态
                // （失败说明交给 composer 提示 / 拒载卡片，这里不叠 flash）。只在面板仍
                // 停在这个会话时重绘，期间切走/支线宿主的重绘不归这里管；_stub 还在说明
                // 这次补水压根没进到 hydrate（后端缺失等），重绘只会再画一遍载入态，跳过。
                if (ok || session._stub || !forPanel || deps.currentSession() !== session) return;
                renderMessages(true);
            });
            return;
        }
        // 拒载卡片（方案 §5.4）：只保留给两类真失败——自动整理执行失败（给「重试整理」）
        // 与整理后仍超限的 live 主导会话（给「临时加载」）。其余加载错误维持原状
        // （composer 提示 + 写保护），不在此冒充可自救。
        if (session._loadError && (session._tidyFailed || session._liveDominant)) {
            host.appendChild(deps.renderLoadFailureCard(session));
            finishPanelRender(forPanel);
            return;
        }
        if (emptySide) {
            host.appendChild(deps.emptyState('side'));
            return;
        }
        if (!deps.profileOf(session) && !session.messages.length) {
            host.appendChild(deps.emptyState('no-profile'));
            finishPanelRender(forPanel);
            return;
        }
        if (!state) {
            if (isChatSession(session)) mountChatGreeting(host, deps.emptyState('chat'));
            else host.appendChild(deps.emptyState('empty'));
            finishPanelRender(forPanel);
            return;
        }
        const shellSig = shellSignature(session, state.start, state.end);
        const shellNodes: HostLike[] = [];
        let earlier: HostLike | null = null;
        syncArchive(host, session, null);
        if (state.start > (state.floor ?? 0)) {
            const newEarlier = captureAppended(host, () => deps.renderLoadEarlier(state.start));
            earlier = newEarlier[0] || null; shellNodes.push(...newEarlier);
        }
        const nodesByIndex = renderTurnsTracked(host, session, groups, state.end == null);
        deps.transcriptIncremental.register(host, session, groups, bounds, nodesByIndex);
        if (state.end != null) shellNodes.push(...captureAppended(host, () =>
            deps.renderLoadEarlier(session.messages.length - state.end!, true)));
        // 新卡片已建好：把历史思考卡的视口位置写回，别让正在读的那段被弹回顶部。
        restoreThinkScrolls(host, thinkScrollSnap);
        const live = deps.streamOf(session.id) || compactRunOf(session.id);
        // 回合中断横幅（进程强杀残留的 turnInFlight）：只在无流时挂——流式中的会话
        // 是活回合，挂中断条反而自相矛盾
        if (!live) {
            shellNodes.push(...captureAppended(host, () => deps.appendInterruptedTurnNotice(host, session)));
        }
        if (live) shellNodes.push(...renderStreamingBar(host, session, live));
        shellLedgers.set(host, {sig: shellSig, nodes: shellNodes, earlier});
        finishViewport(host, prevTop, follow, sessionChanged, forPanel);
    }

    /** 记录一次「只会往宿主尾部追加」的渲染新增了哪些节点（外壳清单用）。 */
    function captureAppended(host: HostLike, render: () => void): HostLike[] {
        const before = host.childNodes.length;
        render();
        const added: HostLike[] = [];
        for (let i = before; i < host.childNodes.length; i++) added.push(host.childNodes[i] as HostLike);
        return added;
    }

// ===== 归档标记同步 =====
    function syncArchive(host: HostLike, session: SessionLike, firstLive: HostLike | null) {
        const readSig = deps.transcriptIncremental.archiveSignature;
        const sig = readSig ? readSig(session) : '';
        const previous = archiveLedgers.get(host);
        if (previous?.sig === sig) return;
        // 归档区后面可能是正文窗口的起点标记，保留原边界。
        const priorTail = previous?.nodes[previous.nodes.length - 1];
        const anchor = (priorTail?.parentNode === host ? priorTail.nextSibling : null) || firstLive;
        if (previous) for (const node of previous.nodes) {
            if (node.parentNode === host) host.removeChild(node);
        }
        const nodes = captureAppended(host, () => deps.renderArchivedSummaryCard(session));
        if (anchor?.parentNode === host) for (const node of nodes) host.insertBefore(node, anchor);
        archiveLedgers.set(host, {sig, nodes});
    }

// ===== 流式状态条 =====
    /** 流式状态条：看板娘 + 随机开场文案 + 实时计时 + 限流 / 排队提示。 */
    function shellSignature(session: SessionLike, start: number, end?: number): string {
        const sig = deps.transcriptIncremental.shellSignature(session, start) +
            (end == null ? '' : '|later:' + end + ':' + session.messages.length);
        return compactRunOf(session.id) ? sig + '|compact' : sig;
    }

    function renderStreamingBar(host: HostLike, session: SessionLike, live: any): HostLike[] {
        // 流式状态条钉在消息区最底部（任务清单卡片上方）：看板娘 + 随机开场文案 + 实时计时
        const bar = document.createElement('div');
        bar.className = 'ai-streaming-bar';
        bar.dataset.processStart = String(Number(live.startedAt) || 0);
        const button = createMarkerButton({className: 'ai-mascot-button', accessibleName: '打个招呼'});
        button.title = '打个招呼';
        const mascot = document.createElement('img');
        mascot.className = 'ai-process-mascot';
        mascot.src = '/brand/mascot.png';
        mascot.alt = '';
        mascot.draggable = false;
        button.append(mascot);
        const label = document.createElement('span');
        label.className = 'ai-streaming-label';
        const compact = compactRunOf(session.id);
        // 普通文案由 ensureProcessTicker 同步填入，重绘时不重新抽开场白。
        if (compact) label.textContent = compactProgressText(compact);
        const dots = document.createElement('span');
        dots.className = 'ai-process-dots';
        dots.innerHTML = '<i></i><i></i><i></i>';
        const timer = document.createElement('span');
        timer.className = 'ai-process-timer';
        timer.textContent = aiFormatLiveDuration(Math.max(0, Date.now() - (Number(live.startedAt) || 0)));
        bar.append(button, label, dots, timer);
        host.appendChild(bar);
        // 限流 / 排队提示是流状态的一部分：重绘换掉 bar 节点后只按状态重画，不清除。
        // 切会话 / 换模型 / 资源变更触发的重绘因此能恢复提示，retryAt 是绝对时刻，
        // 倒计时从剩余时间接着走（按当前渲染的会话取流，支线标签页同样成立）。
        const noteStream = deps.streamOf(session.id);
        if (noteStream) {
            // 跨轮残留防护：note 属于旧 roundId 时不重画（异常收尾没走权威清除事件时，
            // 状态可能仍挂在 stream 上）。新一轮 roundId 已更新，旧提示自然失效。
            const curRound = noteStream.roundId;
            const retry = noteStream.retryNote;
            const queue = noteStream.queueNote;
            deps.paintRetryNote(bar, retry && (!retry.roundId || retry.roundId === curRound) ? retry : null);
            deps.paintQueueNote(bar, queue && (!queue.roundId || queue.roundId === curRound) ? queue : null);
        }
        deps.ensureProcessTicker(bar, session.id);
        return [bar];
    }

// ===== 外壳重建与视口收尾 =====
    /**
     * 外壳增量（B5）：只增删 / 重画轮次之外的卡片与状态条，不动已登记的轮次。
     * 渲染器只会往宿主尾部追加，所以归档卡与加载更早入口要再搬到首轮之前。
     */
    function rebuildShell(host: HostLike, session: SessionLike, {start, end, floor = 0}: WindowBounds,
            sig: string): void {
        const previous = shellLedgers.get(host);
        if (previous) {
            for (const node of previous.nodes) {
                if (node && node.parentNode) node.parentNode.removeChild(node);
            }
        }
        const shellNodes: HostLike[] = [];
        let earlier: HostLike | null = null;
        if (start > floor) {
            const newEarlier = captureAppended(host, () => deps.renderLoadEarlier(start));
            earlier = newEarlier[0] || null; shellNodes.push(...newEarlier);
        }
        // 前缀壳（归档卡 / 加载更早入口）搬到首轮之前，视觉顺序与全量渲染一致。
        const firstTurn = deps.transcriptIncremental.firstNode(host);
        for (const node of shellNodes.slice()) {
            if (firstTurn && firstTurn.parentNode === host) host.insertBefore(node, firstTurn);
        }
        if (end != null) shellNodes.push(...captureAppended(host, () => deps.renderLoadEarlier(session.messages.length - end, true)));
        const live = deps.streamOf(session.id) || compactRunOf(session.id);
        if (!live) {
            shellNodes.push(...captureAppended(host, () => deps.appendInterruptedTurnNotice(host, session)));
        }
        if (live) shellNodes.push(...renderStreamingBar(host, session, live));
        shellLedgers.set(host, {sig, nodes: shellNodes, earlier});
    }

    /** 全量 / 增量共用的视口收尾：外部宿主自己管滚动，面板维持贴底与跟随语义。 */
    function finishViewport(host: HostLike, prevTop: number, follow:boolean,
            sessionChanged: boolean, forPanel: boolean): void {
        const state=conversationScrollState(host);
        if(sessionChanged) deps.setStickBottom(true);
        if(!follow || state.restoring) host.scrollTop=prevTop;
        else if(state.settle) settleConversationScroll(host);
        else if(forPanel) deps.scrollToBottom(false);
        else settleConversationScroll(host);
        state.lastTop=host.scrollTop;
        if(!forPanel) return;
        highlights?.highlightVisible();
        deps.updateContextCount();
        deps.updateScrollButton();
        deps.updateComposerTakeover();
    }

// ===== 轮次跟踪渲染 =====
    /**
     * 全量路径的逐轮绘制：每轮先画进 fragment 再整体挂载，
     * 以便把每轮占用的顶层节点登记给增量执行器。foldScope 指向真实宿主（M1）。
     */
    function renderTurnsTracked(host: HostLike, session: SessionLike, groups: unknown[], atTail: boolean): unknown[][] {
        const nodesByIndex: unknown[][] = [];
        // 短会话、支线及当前轮照常即时着色。旧轮的成千上万高亮节点只在接近视口时生成。
        if (!renderTarget && groups.length >= 24 && typeof IntersectionObserver === 'function') {
            highlights = observeCodeHighlights(host);
        }
        const observer = renderTarget ? null : highlights;
        groups.forEach((group: any, groupIndex: number) => {
            const fragment = document.createDocumentFragment();
            const last = atTail && groupIndex === groups.length - 1;
            const options = {foldScope: host, scrollHost: host, ...(observer && !last ? {deferCodeHighlight: true} : {})};
            deps.renderTurn(group, session, last, fragment, options);
            if (observer && !last) fragment.querySelectorAll('pre > code[data-ai-highlight]').forEach(el => observer.observe(el));
            const nodes = Array.from(fragment.childNodes);
            host.appendChild(fragment);
            nodesByIndex.push(nodes);
        });
        return nodesByIndex;
    }

    return {
        msgHost,
        renderSessionOf,
        renderMessages,
        renderPage: () => renderMessages(true, false, true),
        renderProjection, projectionOf:host=>projections.get(host), renderSideChatInto,
        lastRenderedId: () => lastRenderedId,
        resetRendered: () => { clearHighlights(); lastRenderedId = ''; },
    };
}
