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
//   ③ 面板外壳单例只在 `forPanel` 时刷新；外部宿主自己管滚动与状态条。
import {aiFormatLiveDuration} from '../core/ai-constants.ts';
import {phrasesForPhase, mascotPhraseIndex, randomMascotSalt} from '../core/ai-mascot-phrases.ts';
import {restoreThinkScrolls, snapshotThinkScrolls} from './ai-think-scroll.ts';

type SessionLike = any;
type HostLike = any;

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
    ensureProcessTicker: () => void;
    /** 消息内容渲染（这些是「画什么」，本模块只管「画到哪」）。 */
    renderLoadFailureCard: (session: SessionLike) => HostLike;
    emptyState: (kind: string) => HostLike;
    profileOf: (session: SessionLike) => unknown;
    renderWindowState: (session: SessionLike) => {start: number};
    renderArchivedSummaryCard: (session: SessionLike) => void;
    renderLoadEarlier: (start: number) => void;
    groupTurns: (session: SessionLike, start: number) => unknown[];
    renderTurn: (group: unknown, session: SessionLike, isLast: boolean) => void;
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
    touchHydrated: (id: string) => void;
    personaText: (text: string) => string;
    /** 斜杠命令面板：整面重绘时收起。 */
    resetSlash: () => void;
};

export type AITranscriptView = {
    msgHost: () => HostLike;
    renderSessionOf: () => SessionLike | null;
    renderMessages: (keepScroll?: boolean) => void;
    renderSideChatInto: (root: HostLike, sessionId: string, keepScroll?: boolean) => boolean;
    /** 面板「上次画的是谁」的游标（配置读盘后用它判断要不要把视图切到真正的当前会话）。 */
    lastRenderedId: () => string;
    /** 清空全部会话等场景：游标一并复位。 */
    resetRendered: () => void;
};

export function createAITranscriptView(deps: AITranscriptViewDeps): AITranscriptView {
    // 非空 = 正在为某个外部宿主绘制（支线对话标签页）；null = 画给面板自己。
    let renderTarget: {container: HostLike; session: SessionLike} | null = null;
    // 面板上次画进消息区的是哪个会话。只由 forPanel 的绘制推进。
    let lastRenderedId = '';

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

    function renderMessages(keepScroll?: boolean): void {
        // 整面重绘会让原地编辑区的 DOM 悬空。旧实现直接 inlineEdit=null 丢弃编辑态：
        // 异步的会话重读 / 资源变更（handleResourceChange，重试最多 ~6s）会在用户打字时
        // 触发重绘，导致「第一次编辑几秒后莫名退出，第二次又不会（没有新的写盘事件了）」。
        // 现在保存编辑数据，重绘后在新的消息节点上原样恢复，不丢未保存内容。
        const editSnapshot = deps.inlineEditOf() && !renderTarget ? deps.snapshotInlineEdit(deps.inlineEditOf()) : null;
        if (deps.inlineEditOf()) deps.setInlineEdit(null);
        // 首次读盘未完成：此时 sessions 只是占位（老快照 / 一个空会话），任何来源的重绘
        // 都只会画出一个错误会话再被替换。统一压成加载态，读盘结束后 refreshSessionUI 画真内容。
        if (deps.sessionsPending()) {
            deps.renderSessionsLoading();
            return;
        }
        renderMessagesInner(keepScroll);
        // 重绘完成后恢复编辑态（消息节点已换成新的）
        if (editSnapshot) deps.restoreInlineEdit(editSnapshot);
        // 消息流变了：结构面板的会话大纲要跟着更新（新增轮次 / 切换会话 / 压缩 / 编辑重发）
        deps.notifyStructure();
        deps.scheduleOutlineSync();
        deps.refreshSessionRail(); // 导航滑轨刻度随消息变化重绘（含显隐，面板可能刚切到够宽）
    }

    // 内容区「支线对话」标签页的渲染入口：宿主给容器，面板用自己的渲染函数画进去。
    // 不调 renderMessages 外壳——那会顺手刷新面板的结构面板与大纲，跟这个会话无关。
    // keepScroll：增量原位刷新（refreshToolWrap 兜底）传 true 保持滚动位置；
    // 标签页轮询的全量重绘传 false（贴底），滚动细节由宿主自己修。
    function renderSideChatInto(root: HostLike, sessionId: string, keepScroll?: boolean): boolean {
        if (!root) return false;
        const session = deps.sessionById(sessionId);
        if (!session) {
            root.textContent = '这个对话已不存在（可能已被删除）';
            root.classList.add('empty');
            return false;
        }
        // 支线标签页正在渲染的会话记为「最近使用」（它同时在 evictProtectedIds 的保护名单里）
        deps.touchHydrated(session.id);
        const prev = renderTarget;
        renderTarget = {container: root, session};
        try {
            renderMessagesInner(!!keepScroll);
        } finally {
            renderTarget = prev;
        }
        return true;
    }

    function renderMessagesInner(keepScroll?: boolean): void {
        const host = msgHost();
        if (!host) return;
        const forPanel = !renderTarget;
        // 重绘会换掉消息节点，用量浮层的锚点随即失效
        if (forPanel) {
            deps.closeTurnUsagePop();
            deps.syncStreamView();
        }
        const session = renderSessionOf();
        // 会话是否真的换了（相对上次画进面板的）。keepScroll 只对「同一会话的重绘」有意义：程序化改指路径（工作区对齐 /
        // 磁盘重读兜底 / 后台会话事件的兜底重绘）传 keepScroll=true 时若会话已变，旧会话的 scrollTop 会被原样写到新会话的 DOM 上
        // ——视口停在工具卡 / 助手消息中部，「滑轨没变、看不到用户消息」（跳会话 bug 的第二个症状）。会话变了就与 switchSession
        // 同口径：贴底 + 复位贴底跟随。
        const sessionChanged = forPanel && lastRenderedId !== (session ? session.id : '');
        // 面板视图落点：配置从磁盘读回后据此判断要不要把视图切到真正的当前会话
        //（支线标签页借用同一套渲染，不能覆盖这个标记）
        if (forPanel) lastRenderedId = session ? session.id : '';
        // 全量重建会把 scrollTop 钳到 0；keepScroll=true 时记录并在重建后恢复，
        // 否则像切换计划模式这类重渲染会把当前对话弹到顶部。
        const prevTop = host.scrollTop;
        // 卡片内部的滚动条也会被 innerHTML='' 一起清掉：按 thinkKey 快照位置与跟随态，
        // 重建后写回新节点（消息区自身的 scrollTop 由下面的 prevTop 负责）。
        const thinkScrollSnap = snapshotThinkScrolls(host);
        // 清空退场动画未结束就被别的操作（切会话 / 新消息）触发重绘时撤掉淡出态，
        // 否则新消息会带着 opacity:0 画出来（190ms 后 doClear 才移除，中间会闪一下）
        host.classList.remove('ai-clearing');
        host.innerHTML = '';
        deps.resetSlash();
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
        if (!deps.profileOf(session) && !session.messages.length) {
            host.appendChild(deps.emptyState('no-profile'));
            finishPanelRender(forPanel);
            return;
        }
        if (!session.messages.length) {
            host.appendChild(deps.emptyState('empty'));
            finishPanelRender(forPanel);
            return;
        }
        const state = deps.renderWindowState(session);
        deps.renderArchivedSummaryCard(session);
        if (state.start > 0) deps.renderLoadEarlier(state.start);
        const groups = deps.groupTurns(session, state.start);
        groups.forEach((group, groupIndex) => {
            deps.renderTurn(group, session, groupIndex === groups.length - 1);
        });
        // 新卡片已建好：把历史思考卡的视口位置写回，别让正在读的那段被弹回顶部。
        restoreThinkScrolls(host, thinkScrollSnap);
        const live = deps.streamOf(session.id);
        // 回合中断横幅（进程强杀残留的 turnInFlight）：只在无流时挂——流式中的会话
        // 是活回合，挂中断条反而自相矛盾
        if (!live) deps.appendInterruptedTurnNotice(host, session);
        if (live) {
            // 流式状态条钉在消息区最底部（任务清单卡片上方）：看板娘 + 随机开场文案 + 实时计时
            const bar = document.createElement('div');
            bar.className = 'ai-streaming-bar';
            bar.dataset.processStart = String(Number(live.startedAt) || 0);
            // 开场即定随机偏移与全局基准；阶段切换不清零，索引随 8 秒 tick 连续漂移。
            const waitPhrases = phrasesForPhase('wait');
            const phraseSalt = randomMascotSalt(waitPhrases.length);
            bar.dataset.phraseBaseAt = String(Date.now());
            bar.dataset.phraseSalt = String(phraseSalt);
            const mascot = document.createElement('img');
            mascot.className = 'ai-process-mascot';
            mascot.src = '/brand/mascot.png';
            mascot.alt = '';
            mascot.draggable = false;
            const label = document.createElement('span');
            label.className = 'ai-streaming-label';
            label.textContent = deps.personaText(waitPhrases[mascotPhraseIndex(0, phraseSalt, waitPhrases.length)]);
            const dots = document.createElement('span');
            dots.className = 'ai-process-dots';
            dots.innerHTML = '<i></i><i></i><i></i>';
            const timer = document.createElement('span');
            timer.className = 'ai-process-timer';
            timer.textContent = aiFormatLiveDuration(Math.max(0, Date.now() - (Number(live.startedAt) || 0)));
            bar.append(mascot, label, dots, timer);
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
            // 走表针（进程中计时）只服务面板：外部宿主的流式条自己刷新，否则面板的
            // ticker 会来清一条它这边根本不存在的 bar
            if (forPanel) deps.ensureProcessTicker();
        }
        if (!forPanel) {
            // 外部宿主自己管滚动：保持原位 or 贴底，不碰面板的 stickBottom / 滚动钮
            host.scrollTop = keepScroll ? prevTop : host.scrollHeight;
            return;
        }
        if (!keepScroll || deps.stickBottomOn() || sessionChanged) {
            if (sessionChanged) deps.setStickBottom(true);
            deps.scrollToBottom(false);
        } else {
            host.scrollTop = prevTop;
        }
        deps.updateContextCount();
        deps.updateScrollButton();
        deps.updateComposerTakeover();
    }

    return {
        msgHost,
        renderSessionOf,
        renderMessages,
        renderSideChatInto,
        lastRenderedId: () => lastRenderedId,
        resetRendered: () => { lastRenderedId = ''; },
    };
}
