// ai-sidechat-bridge.ts：支线对话标签页 ↔ 面板闭包的桥（AP-4b 自 ai-panel.js 拆出）——
// 标签页是「另一个视图」，但会话状态、流、审批登记表都在面板闭包里，这里只做薄转发、
// 不复制任何状态：状态查询 / 发送 / 停止 / 胶囊 / 统计 / slash 子集 / 消息点击代理 /
// 接管区渲染 / 失联横幅动作。失联态靠宿主的 sessionSwitchListeners 通知各标签页重新判定。
// 唯一的内存态 sideChatEditMedia（编辑重发时的媒体附件暂存）只服务本桥，随迁。
// deps 26 键全是函数/对象直传（getter 活引用），模块内不写宿主状态（AP-4b 按
// 修订的 deps 判据放行：形状合规 + 调用点受 test/core/ai-panel-deps-contract 对账）。
import {workSideAllowed} from '../session/side-work.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {groupAttachmentsForTurn,quoteMarkupFromAttachments} from './ai-quote.ts';
import {splitQuotePrefix} from './ai-quote.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';

type SideChatSession = {
    id: string;
    title?: string;
    sideOf?: unknown;
    scope?: string;
    messages?: Array<Record<string, unknown>>;
    images?: unknown;
    videos?: unknown;
} & Record<string, unknown>;
type TurnAttachment = {
    kind: string;
    label: string;
    mime?: string;
    data?: unknown;
    width?: number;
    height?: number;
    bytes?: number;
};
type SideChatResult = {ok: boolean; reason?: string; message?: string; edit?: unknown};
type ChipsPopKind = 'agents' | 'terms' | 'timers' | 'schedules';
type TimerModule = {snapshot: (ids: string[]) => unknown};
type ChipsElements = {
    chipAgents?: HTMLElement | null;
    chipTerms?: HTMLElement | null;
    chipTimers?: HTMLElement | null;
    chipSchedules?: HTMLElement | null;
};
type TakeoverModule = {updateComposerTakeover: (open: boolean, session: SideChatSession, root: HTMLElement) => void};
type UsageTotals = {rounds: number; steps: number; speed: number; total: number; prompt: number; cached: number};
type TokenEstimate = {tokens: number; windowSize: number; percent: number};
type AISideChatBridgeDeps = {
    sessionById: (id: string) => SideChatSession | null | undefined;
    currentSession: () => SideChatSession | null;
    streamOf: (id: string) => unknown;
    compactOf: (id: string) => unknown;
    startSessionTurn: (session: SideChatSession, text: string, options?: Record<string, unknown>) => Promise<SideChatResult>;
    stopGeneration: (live: unknown) => void;
    /** 后台作业条目（查询方法；B25 起不再交出作业表 Map）。 */
    bgJobEntries: () => Array<{session: SideChatSession}>;
    activeSubCount: () => number;
    timerMod: () => TimerModule;
    ensureOpen: () => void;
    el: () => ChipsElements;
    toggleChipsPop: (kind: ChipsPopKind, chip: HTMLElement) => void;
    switchSession: (id: string, reason: string) => void;
    promoteSideChat: (session: SideChatSession) => boolean;
    takeoverMod: () => TakeoverModule;
    handleMessageClick: (event: Event, session: SideChatSession) => void;
    isSessionBusy: (id: string) => boolean;
    lastUserIndex: (session: SideChatSession) => number;
    attachmentsFromImages: (images: unknown) => TurnAttachment[];
    attachmentsFromVideos: (videos: unknown) => TurnAttachment[];
    sessionUsageTotals: (session: SideChatSession) => UsageTotals;
    estimateCurrentTokens: (session: SideChatSession) => TokenEstimate;
    startCompact: (options: {session: SideChatSession; flashNotify: boolean}) => boolean;
    clearCurrentSession: (session: SideChatSession) => void;
    contextSummaryText: (session: SideChatSession) => Promise<string>;
    flash: (message: string, isError?: boolean) => void;
};

/**
 * deps
 */
export function createAISideChatBridge(deps: AISideChatBridgeDeps) {
    /**
     * 支线会话 id
     */
    function sideChatState(sessionId: string): Record<string, unknown> & {ok: boolean} {
        const session = deps.sessionById(sessionId);
        if (!session) return {ok: false, reason: 'gone'};
        const ownerId = aiTextOf(session.sideOf).trim();
        const owner = ownerId ? deps.sessionById(ownerId) : null;
        const viewing = deps.currentSession();
        const history = session.messages || [];
        const source = (session as any).sideSource;
        let sourceCount = 0;
        while (sourceCount < history.length && history[sourceCount]?.kind === 'sidechat-context') sourceCount++;
        return {
            ok: true,
            sessionId: session.id,
            title: session.title || '支线对话',
            ownerId,
            viewingId:viewing?.id || '',
            work: session.sideChatMode === 'work',
            blocked: !workSideAllowed(session,deps.sessionById),
            plan: !!session.planMode,
            sourceCount:source?.parts?.length || sourceCount, source,
            askOnly: !!ownerId && session.sideChatMode === 'ask',
            ownerTitle: owner ? (owner.title || '主对话') : '',
            ownerGone: !!ownerId && !owner,
            // 无 sideOf（转正后的独立会话）不受「与母会话同场」约束，视为在位
            inPlace: ownerId ? (!!owner && !!viewing && viewing.id === owner.id) : true,
            streaming: !!deps.streamOf(session.id),
            // 压缩也靠轮询推进（标签页轮询条件见 bridge-sidechat-view 的 refresh）
            compacting: !!deps.compactOf(session.id),
            scope: session.scope || 'read',
            count: (session.messages || []).length,
        };
    }

    // 编辑重发时的媒体附件暂存（sessionId → {images, videos}）：标签页输入行没有附件区，
    // 编辑时记下的图/视频在这里等发送时带回。
    const sideChatEditMedia = new WeakMap<SideChatSession, {images: TurnAttachment[]; videos: TurnAttachment[]}>();

    /**
     * 支线会话 id
     * 用户输入
     * {editIndex} 编辑重发的消息下标（截断在发送时进行，与面板 pendingEdit 同语义）
     */
    async function sendSideChatMessage(sessionId: string, text: string, options?: {editIndex?: number | null; items?:any[]}): Promise<SideChatResult> {
        const session = deps.sessionById(sessionId);
        if (!session) return {ok: false, reason: 'gone'};
        if (!workSideAllowed(session, deps.sessionById) ||
            (session.sideChatMode === 'work' && deps.currentSession()?.id !== session.sideOf)) return {ok:false,reason:'parent'};
        const opts = options || {};
        // 「编辑重发」：截断在发送时进行（与面板 pendingEdit 同语义）。编辑时记下的
        // 图片 / 视频附件这里自动带回——标签页输入行没有附件区，丢了就只能重贴。
        const attachments: Record<string, any[]> = opts.items?.length ? groupAttachmentsForTurn(opts.items) : {};
        if (opts.editIndex != null) {
            const media = sideChatEditMedia.get(session);
            if (media) {
                if (media.images.length) attachments.images = media.images.concat(attachments.images || []);
                if (media.videos.length) attachments.videos = media.videos.concat(attachments.videos || []);
            }
        }
        const markup=quoteMarkupFromAttachments(opts.items || []);
        const value=markup ? (text ? markup+'\n\n'+text : markup) : text;
        const result = await deps.startSessionTurn(session, value, {
            truncateAt: opts.editIndex != null ? opts.editIndex : null,
            attachments: Object.keys(attachments).length ? attachments : undefined,
        });
        if (result?.ok) sideChatEditMedia.delete(session);
        return result;
    }

    /**
     * 支线会话 id
     */
    function stopSideChatMessage(sessionId: string): SideChatResult {
        const live = deps.streamOf(sessionId);
        if (!live) return {ok: false, reason: 'idle'};
        deps.stopGeneration(live);
        return {ok: true};
    }

    /**
     * 支线会话 id
     */
    function sideChatChipsOf(sessionId: string): {agents: number; terms: number; timers: number} {
        const session = deps.sessionById(sessionId);
        let terms = 0;
        if (session) {
            for (const entry of deps.bgJobEntries()) if (entry.session === session) terms += 1;
        }
        let timers = 0;
        try {
            const snap = deps.timerMod().snapshot([sessionId]);
            timers = Array.isArray(snap) ? snap.length : 0;
        } catch (e) { /* 计时器快照失败按 0 计（标签页胶囊只是提示，不该因此报错） */ }
        return {agents: deps.activeSubCount(), terms, timers};
    }

    // 胶囊点击：回到面板并展开对应的头部弹层（列表与定位都由面板那套负责）
    /**
     * 胶囊类型
     */
    function openSideChatChip(kind: ChipsPopKind): boolean {
        deps.ensureOpen();
        const chips = deps.el();
        const chip = kind === 'agents' ? chips.chipAgents
            : kind === 'terms' ? chips.chipTerms
                : kind === 'timers' ? chips.chipTimers
                    : chips.chipSchedules;
        if (!chip) return false;
        deps.toggleChipsPop(kind, chip);
        return true;
    }

    // 失联横幅的两个动作：回到母会话 / 把支线转正（母会话已删除时的唯一出路）
    /**
     * 支线会话 id
     */
    function returnToSideChatOwner(sessionId: string): boolean {
        const session = deps.sessionById(sessionId);
        const ownerId = session ? aiTextOf(session.sideOf).trim() : '';
        if (!ownerId) return false;
        deps.ensureOpen();
        deps.switchSession(ownerId, 'sidechat-return');
        return true;
    }

    /**
     * 支线会话 id
     */
    function promoteSideChatFromTab(sessionId: string): boolean {
        const session = deps.sessionById(sessionId);
        if (!session) return false;
        return deps.promoteSideChat(session);
    }

    // 标签页里的接管区（写审批 / ask / env / 计划批准）：把面板那套渲染按会话画进宿主容器。
    // 支线要「工具完整」，写文件审批就必须能在标签页里点，否则支线一遇到写操作就卡死。
    /**
     * 宿主容器
     * 支线会话 id
     */
    function renderSideChatTakeover(root: HTMLElement | null, sessionId: string): boolean {
        const session = deps.sessionById(sessionId);
        if (!root || !session || !workSideAllowed(session,deps.sessionById)) return false;
        deps.takeoverMod().updateComposerTakeover(false, session, root);
        return true;
    }

    // 标签页里的消息点击代理：审批 / 环境变量 / 用量徽标 / 消息动作（复制、分支、重试、
    // 回退、新建支线、带回、投递——都会话域动作，不会误伤面板当前会话）。
    // 返回 {handled, edit?}：edit 由标签页用来预填输入框（截断在发送时进行）。
    /**
     * 点击事件
     * 支线会话 id
     */
    function sideChatClick(e: Event, sessionId: string): {handled: boolean; edit?: unknown} {
        const session = deps.sessionById(sessionId);
        if (!session) return {handled: false};
        // 只用 closest + dataset：交叉 HTMLElement 会让 Element.closest 的重载先命中，拿不到 dataset
        const target = e.target as unknown as {
            closest?: (sel: string) => {dataset: DOMStringMap} | null;
        } | null;
        if (!target || !target.closest) return {handled: false};
        const actionBtn = target.closest('.ai-msg-action');
        if (!workSideAllowed(session,deps.sessionById) && actionBtn?.dataset.aiAct !== 'copy') return {handled:true};
        if (actionBtn) {
            deps.handleMessageClick(e, session);
            if (actionBtn.dataset.aiAct === 'edit') {
                // 编辑交给标签页自己的输入框：这里只算出要回填的文本与消息位置
                const edit = beginSideChatEdit(session);
                return {handled: true, edit: edit.ok ? edit : null};
            }
            return {handled: true};
        }
        if (!target.closest('[data-ai-approve],[data-ai-env],[data-ai-act="usage"]')) return {handled: false};
        deps.handleMessageClick(e, session);
        return {handled: true};
    }

    // 标签页的「编辑重发」：与面板 editLast 同语义（截断延后到发送、引用块还原成正文），
    // 但不碰面板 composer——附件条 / pendingEdit 都属于面板当前会话。编辑的媒体附件暂存
    // sideChatEditMedia，发送时由 sendSideChatMessage 自动带回。
    /**
     * 支线会话
     */
    function beginSideChatEdit(session: SideChatSession | null): {ok: boolean; index?: number; text?: string; hasMedia?: boolean} {
        if (!session) return {ok: false};
        if (deps.isSessionBusy(session.id)) return {ok: false};
        const userIndex = deps.lastUserIndex(session);
        if (userIndex < 0) return {ok: false};
        const messages = session.messages || [];
        const message = messages[userIndex] as {content?: unknown; images?: unknown; videos?: unknown};
        const parsedReminder = splitTurnReminderPrefix(message.content);
        const parsedQuote = splitQuotePrefix(parsedReminder.body);
        sideChatEditMedia.set(session, {
            images: deps.attachmentsFromImages(message.images),
            videos: deps.attachmentsFromVideos(message.videos),
        });
        const hasImages = !!(message.images as unknown[] || []).length;
        const hasVideos = !!(message.videos as unknown[] || []).length;
        return {
            ok: true,
            index: userIndex,
            text: parsedQuote.quotes.length ? parsedQuote.body : parsedReminder.body,
            hasMedia: hasImages || hasVideos,
        };
    }

    // 标签页统计行：与面板底部统计行同口径（sessionUsageTotals / estimateCurrentTokens）
    /**
     * 支线会话 id
     */
    function sideChatStatsOf(sessionId: string): Record<string, number> | null {
        const session = deps.sessionById(sessionId);
        if (!session) return null;
        const totals = deps.sessionUsageTotals(session);
        const est = deps.estimateCurrentTokens(session);
        return {
            rounds: totals.rounds,
            steps: totals.steps,
            speed: totals.speed,
            total: totals.total,
            cacheRate: totals.prompt > 0 && totals.cached > 0 ? Math.round(totals.cached / totals.prompt * 100) : 0,
            ctxTokens: est.tokens,
            windowSize: est.windowSize,
            ctxPct: est.windowSize > 0 ? Math.max(0, Math.round(est.percent * 100)) : 0,
        };
    }

    // 标签页的 slash 子集：只放行「会话域」命令。模型 / 技能 / 计划等面板外壳命令不进
    // 支线——那些动作读写面板输入区与外壳状态，语义上属于主对话。
    /**
     * 支线会话 id
     * 命令名（含前导斜杠）
     */
    function sideChatSlash(sessionId: string, name: string): SideChatResult {
        const session = deps.sessionById(sessionId);
        if (!session) return {ok: false, message: '会话不存在'};
        const cmd = String(name || '').trim().toLowerCase();
        if (!workSideAllowed(session,deps.sessionById)) return {ok:false,message:'当前侧聊只读'};
        if (session.sideOf && session.sideChatMode === 'ask') {
            if (cmd === '/help') return {ok:true, message:'追问支持 /context、/help。需要执行任务时，选择「转为独立会话」。'};
            if (cmd !== '/context') return {ok:false, message:'此追问不执行这条命令，原记录未改动。'};
        }
        if (cmd === '/help') {
            return {ok: true, message: '支线可用命令：/compact 压缩上下文 · /clear 清空会话 · /context 查看占用 · /help'};
        }
        if (cmd === '/compact') {
            const ok = deps.startCompact({session, flashNotify: true});
            return {ok, message: ok ? '已开始压缩这个支线的上下文' : '压缩未开始'};
        }
        if (cmd === '/clear') {
            deps.clearCurrentSession(session);
            return {ok: true, message: ''};
        }
        if (cmd === '/context') {
            deps.contextSummaryText(session).then((text) => {
                if (text) deps.flash(text);
            }).catch(() => {}); // 统计文本失败属尽力而为路径
            return {ok: true, message: ''};
        }
        return {ok: false, message: '支线标签页只支持 /compact /clear /context /help，其余命令请回主对话面板使用'};
    }

    return {
        sideChatState, sendSideChatMessage, stopSideChatMessage, sideChatChipsOf, openSideChatChip,
        returnToSideChatOwner, promoteSideChatFromTab, renderSideChatTakeover, sideChatClick,
        beginSideChatEdit, sideChatStatsOf, sideChatSlash,
    };
}
