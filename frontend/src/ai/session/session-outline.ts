// 会话大纲数据层：把当前 AI 会话的用户消息压成定位项（buildSessionOutlineItems），
// 供 AI 面板的会话滑轨（session-rail.js）渲染刻度与气泡。渲染/跳转已随「会话结构」来源
// 下线，本模块只保留纯数据函数与定位条控制器（snapshot / 视口判定 / jumpTo）。
import {MEMORY_ARCHIVE_BASE, SIDECAR_ARCHIVE_BASE, lookupTranscriptIndex, transcriptIndex} from './ai-history-locator.ts';
import {splitTurnReminderPrefix} from '../chat/ai-turn-reminder.ts';
import {splitQuotePrefix} from '../chat/ai-quote.ts';
import {protectTranscriptWindow, transcriptRangeAt, type TranscriptRange} from '../chat/ai-transcript-window.ts';

const MAX_TEXT = 160;
const MAX_ITEMS = 400;

// 会话消息的最小面（ai-panel 的 session.messages 条目；边界动态数据按 unknown 收窄）。
type SessionOutlineMsg = {
    role: string;
    content?: unknown;
    app?: { kind?: unknown; label?: unknown; } | null;
    systemNote?: unknown;
    silent?: unknown;
    kind?: string;
    steer?: boolean;
    images?: unknown[];
    videos?: unknown[];
    ts?: unknown;
    turnStartedAt?: unknown;
};
// 滑轨定位项。
type SessionOutlineItem = {
    index: number;
    round: number;
    ts: number;
    text: string;
    summary: string;
    steer: boolean;
};

// 单行预览：把换行、连续空白压成空格，避免行高被撑开
function oneLine(text: unknown): string {
    // 预览只要前 160 字；长粘贴、长回复不要为了一行气泡每次都压平整篇正文。
    // 前缀全是空格时扩大窗口，直到能准确判定省略号；不能先硬截断再去空白。
    const raw = String(text ?? '');
    let end = Math.min(raw.length, MAX_TEXT * 2);
    for (;;) {
        const s = raw.slice(0, end).replace(/\s+/g, ' ').trim();
        if (s.length > MAX_TEXT) return s.slice(0, MAX_TEXT) + '…';
        if (end === raw.length) return s;
        end = Math.min(raw.length, end * 2);
    }
}

// 快捷操作（Git 快捷操作 + 其他快捷操作：维护认知索引 / 生成更新日志 / 维护文件大纲）
// 是用户主动发起的一轮，与亲手键入的消息一样计入滑轨。所有快捷操作发送时 app.kind='git'
// （见 ai-git-ui.js），旧会话的「维护文件大纲」是 kind='outline'；label 前缀作兜底兼容。
// 定时任务（schedule）、截图（browser/read-image）、信箱通知等其余应用消息不算一轮。
export function isShortcutMessage(message: SessionOutlineMsg | null | undefined): boolean {
    if (!message || message.role !== 'user') return false;
    const app = message.app;
    if (!app) return false;
    const kind = String(app.kind || '');
    if (kind === 'git' || kind === 'outline') return true;
    return /^(Git 快捷操作 · |快捷操作 · )/.test(String(app.label || ''));
}

// 会话消息导航滑轨的气泡描述：取某轮用户消息之后最近一条助手回复的正文预览。
// 从 userIndex + 1 向后扫：跳过 tool 结果与注入类消息（systemNote/silent/app/model-switch），
// 遇到下一条真正的用户轮次（含插话 steer）即停——避免把下一轮的回复错配到本轮；
// 找到第一条有效 assistant 就取 content 正文，压成一行并截断（与用户预览同款口径）。
// 末尾待回复（无后续助手）返回空串。纯函数，配 session-outline.test.ts 表驱动测试。
export function assistantPreviewAfter(messages: ReadonlyArray<SessionOutlineMsg | null | undefined>, userIndex: unknown): string {
    const list = Array.isArray(messages) ? messages : [];
    const from = Number(userIndex);
    if (!Number.isFinite(from) || from < 0) return '';
    const isInjected = (m: SessionOutlineMsg | null | undefined) => !!(m && (m.systemNote || m.silent || m.app || m.kind === 'model-switch'));
    for (let i = Math.floor(from) + 1; i < list.length; i += 1) {
        const m = list[i];
        if (!m || isInjected(m)) continue;
        if (m.role === 'user') break; // 下一轮（含插话）开始，本轮没有可归属的助手回复
        if (m.role === 'assistant') return oneLine(m.content);
    }
    return '';
}

// 滑轨的一段：显示顺序由调用方给，indexOf 把段内局部下标映射成全流索引（data-ai-idx）。
type SessionOutlinePart = {
    messages: ReadonlyArray<SessionOutlineMsg | null | undefined>;
    indexOf?: (localIndex: number) => number;
};

// 把若干段消息压成定位项（段序即显示顺序）：只留用户真正说过的话 + 用户主动发起的快捷操作。
// 系统注记（systemNote）、静默注入（silent）、非快捷操作的应用注入指令（app）、模型切换
// 记录都不算一轮；快捷操作（app.kind=git/outline）例外，按用户轮次计入并用卡片 label 作标题。
// 预览只取正文：开头的 <system-reminder> 宿主环境块随用户消息一起落盘，直接预览会
// 把整行显示成注记（workspace_context 等）；环境块之后可能还有 <quote> 引用标记，
// 同样要剥掉只留用户真正说的话（与气泡渲染/编辑重发口径一致），否则整行变成标记原文。
// 只有环境块和引用、没有正文也没有图片/视频的纯注入消息没有可定位的内容，不占行。
// 段边界也是轮次边界：assistantPreviewAfter 只在段内向后扫（压缩前后不互相错配）。
// options.max 限制最多返回多少条（保留最近的），返回里带 total / truncated。
function countOutlineParts(parts: ReadonlyArray<SessionOutlinePart | null | undefined> | null | undefined,
        options?: { max?: unknown; } | null | undefined, initialRound = 0) {
    const opts = options || {};
    const max = Number(opts.max) > 0 ? Math.round(Number(opts.max)) : MAX_ITEMS;
    const all: SessionOutlineItem[] = [];
    let round = initialRound;
    for (const part of Array.isArray(parts) ? parts : []) {
        const list = part && Array.isArray(part.messages) ? part.messages : [];
        const indexOf = part && typeof part.indexOf === 'function' ? part.indexOf : (localIndex: number) => localIndex;
        for (let i = 0; i < list.length; i += 1) {
            const message = list[i];
            if (!message || message.role !== 'user') continue;
            const shortcut = isShortcutMessage(message);
            if (!shortcut && (message.systemNote || message.silent || message.app || message.kind === 'model-switch')) continue;
            const steer = message.steer === true;
            const withoutReminder = splitTurnReminderPrefix(String(message.content ?? '')).body;
            // 快捷操作正文是整段提示词，气泡标题用卡片上的 label（如「Git 快捷操作 · 提交并推送」）。
            const text = oneLine(shortcut
                ? String((message.app && message.app.label) || '快捷操作')
                : splitQuotePrefix(withoutReminder).body);
            const images = Array.isArray(message.images) ? message.images.length : 0;
            const videos = Array.isArray(message.videos) ? message.videos.length : 0;
            const media = images ? '（' + images + ' 张图片）' : (videos ? '（' + videos + ' 个视频）' : '');
            if (!text && !media) continue;
            // 插话（steer）不是新回合、不占新轮号，但它是用户说过的话：必须可定位，标「插话」。
            if (!steer) round += 1;
            all.push({
                index: Number(indexOf(i)),
                round: round || 1,
                ts: Number(message.ts) || Number(message.turnStartedAt) || 0,
                // 气泡标题走同一套单行截断：超长提示词/粘贴的长文不能整段撑满 tooltip。
                text: text || media,
                // 导航滑轨气泡的描述行：该轮助手回复正文预览（无回复则空串）。
                // 与 text 不同，summary 依赖段内全量消息，截断后仍按原始 index 取值。
                summary: assistantPreviewAfter(list, i),
                steer,
            });
        }
    }
    const items = all.length > max ? all.slice(all.length - max) : all;
    return {total: all.length, truncated: all.length > items.length, items, round};
}

export function buildSessionOutlineParts(parts: ReadonlyArray<SessionOutlinePart | null | undefined> | null | undefined,
        options?: { max?: unknown; } | null | undefined) {
    const {total, truncated, items} = countOutlineParts(parts, options);
    return {total, truncated, items};
}

// 单段版本（既有调用点）：索引就是数组下标。
export function buildSessionOutlineItems(messages: ReadonlyArray<SessionOutlineMsg | null | undefined>, options?: { max?: unknown; } | null | undefined, initialRound = 0) {
    return buildSessionOutlineParts([{messages}], options);
}

// ---------- 定位条控制器（方案 M5 从 ai-panel.js 搬入） ----------
// 数据快照 / 视口吸附 / 跳到某一轮；消息窗口（renderWindows）与重绘由宿主注入，
// 结构面板的刷新通知（onPanelStateChange）也走宿主。面板侧保留同名函数声明做转发，
// 既有调用点（renderMessages / appendToolCard 等）零改动。
// 控制器依赖（ai-panel 注入；面板侧保留同名转发）。
type SessionOutlineCtx = {
    el: { messages: HTMLElement | null; };
    currentSession: () => {
        id: string;
        messages: ReadonlyArray<SessionOutlineMsg | null | undefined>;
        /** 压缩前的内存归档（渲染时排在当前消息之前的正文）。 */
        archived?: ReadonlyArray<SessionOutlineMsg | null | undefined>;
    } | null;
    /** 侧车归档（vacuum 移入的更早历史）：滑轨要能把它们一并定位。 */
    sidecarStateOf?: (sessionId: string) =>
        { messages?: ReadonlyArray<SessionOutlineMsg | null | undefined>; } | null | undefined;
    onPanelStateChange?: () => void;
    renderWindowState: (session: { id: string; }) => TranscriptRange;
    renderWindows: { set: (id: string, state: TranscriptRange) => unknown; };
    renderMessages: (full?: boolean) => void;
    onActiveChange?: (index: number) => void;
};

export function createSessionOutlineController(ctx: SessionOutlineCtx) {
    const el = ctx.el;
    const currentSession = ctx.currentSession;
    const onPanelStateChange = ctx.onPanelStateChange;
    const renderWindowState = ctx.renderWindowState;
    const renderWindows = ctx.renderWindows;
    const renderMessages = ctx.renderMessages;
    const onActiveChange = typeof ctx.onActiveChange === 'function' ? ctx.onActiveChange : null;

    const OUTLINE_MAX_ITEMS = 400;
    let activeIndex = -1;
    // activeIndex 归属的会话：它是「某一份快照里第 N 轮」的游标，换会话后对新会话毫无
    // 意义——不复位的话，切换瞬间滑轨高亮与轨道滚动位置还停在旧会话的刻度上（
    // 「跳会话后滑轨没变」的观感来源之一），下一帧视口判定才会重新定位。
    let activeIndexSessionId = '';
    // 轮次索引只在正文重绘、切会话时更新，滚动帧不再重新拆提示词 / 摘要。
    let validIndices: Set<number> | null = null;
    type ArchiveOutline = {
        id: string; memory: ReadonlyArray<SessionOutlineMsg | null | undefined>;
        side: ReadonlyArray<SessionOutlineMsg | null | undefined>; memoryLength: number; sideLength: number;
        data: ReturnType<typeof countOutlineParts>;
    };
    let archiveOutline: ArchiveOutline | null = null;
    const noMessages: readonly SessionOutlineMsg[] = [];
    let archiveNodes: {outline: ArchiveOutline; anchor?: HTMLElement; byIndex: Map<number, HTMLElement>} | null = null;
    let jumpTarget: HTMLElement | null = null;
    let jumpUntil = 0;
    function releaseJump() {
        jumpTarget = null;
        if (el.messages?.dataset) delete el.messages.dataset.aiRailJump;
    }
    const interrupts = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
    for (const event of interrupts) el.messages?.addEventListener?.(event, releaseJump, {passive: true});
    let disposed = false;
    const flashes = new Map<ReturnType<typeof setTimeout>, HTMLElement>();
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | 0 = 0;

    function snapshot() {
        const session = currentSession();
        if (!session) {
            activeIndexSessionId = '';
            activeIndex = -1;
            validIndices = null;
            archiveOutline = null;
            archiveNodes = null;
            releaseJump();
            return {sessionId: '', items: [], activeIndex: -1};
        }
        if (session.id !== activeIndexSessionId) {
            releaseJump();
            activeIndexSessionId = session.id;
            activeIndex = -1;
        }
        const live = Array.isArray(session.messages) ? session.messages : [];
        const archived = Array.isArray(session.archived) ? session.archived : noMessages;
        const sidecar = typeof ctx.sidecarStateOf === 'function' ? ctx.sidecarStateOf(session.id) : null;
        const sidecarMessages = sidecar && Array.isArray(sidecar.messages) ? sidecar.messages : noMessages;
        // 归档内容不变时，不再拆历史预览、枚举消息或重复扫描旧正文。
        if (!archiveOutline || archiveOutline.id !== session.id || archiveOutline.memory !== archived ||
            archiveOutline.side !== sidecarMessages || archiveOutline.memoryLength !== archived.length ||
            archiveOutline.sideLength !== sidecarMessages.length) {
            archiveNodes = null;
            archiveOutline = {id: session.id, memory: archived, side: sidecarMessages,
                memoryLength: archived.length, sideLength: sidecarMessages.length,
                data: countOutlineParts([
                    {messages: sidecarMessages, indexOf: i => SIDECAR_ARCHIVE_BASE + i},
                    {messages: archived, indexOf: i => MEMORY_ARCHIVE_BASE + i},
                ], {max: OUTLINE_MAX_ITEMS})};
        }
        const history = archiveOutline.data;
        const current = countOutlineParts([{messages: live}], {max: OUTLINE_MAX_ITEMS}, history.round);
        const items = history.items.concat(current.items).slice(-OUTLINE_MAX_ITEMS);
        const total = history.total + current.total;
        const built = {items, total, truncated: total > items.length};
        validIndices = new Set(built.items.map(item => item.index));
        return {
            sessionId: session.id,
            total: built.total,
            truncated: built.truncated,
            items: built.items,
            activeIndex,
        };
    }

    // 视口顶部所在的那一轮：scrollTop 落在某条用户消息之内时就认为定位到它。
    // 只有滑轨里的消息参与高亮：普通用户消息 + 快捷操作卡片（index 在 items 里）；
    // 定时任务 / 截图 / 通知等应用消息不在 items 里，滚到它们时不高亮任何刻度。
    // 归档原文与当前消息同属正文（DSH 口径），不排除 .archived——否则压缩前的历史滚过去不亮。
    function activeFromView() {
        if (!el.messages) return -1;
        const id = currentSession()?.id;
        if (!id) return -1;
        if (id !== activeIndexSessionId || !validIndices) snapshot();
        const valid = validIndices;
        if (!valid?.size) return -1;
        // 懒加载 / 增量更新会替换消息节点。现查已挂载的节点，不缓存可能脱离页面的 DOM；
        // 按视觉顺序二分，不能按索引排（侧车与归档索引比当前消息大）。
        const archiveInRail = Array.from(valid).filter(index => index >= MEMORY_ARCHIVE_BASE);
        if (archiveInRail.length && archiveOutline && (!archiveNodes ||
            archiveNodes.outline !== archiveOutline || (archiveNodes.anchor && !archiveNodes.anchor.isConnected))) {
            // DOM reattached while the model revision stayed the same (e.g. force repaint).
            const all = el.messages.querySelectorAll<HTMLElement>('.ai-msg.user[data-ai-archive-idx]');
            const candidateIndices = new Set(archiveOutline.data.items.map(item => item.index));
            archiveNodes = {outline: archiveOutline, anchor: all[0],
                byIndex: new Map(Array.from(all, node => [transcriptIndex(node), node] as const).filter(([i]) => candidateIndices.has(i)))};
        }
        const nodes: HTMLElement[] = [];
        for (const index of archiveInRail) {
            const node = archiveNodes?.byIndex.get(index);
            if (node && node.isConnected) nodes.push(node);
        }
        // Live nodes are separate, use visual order rather than the numeric location.
        const visible = el.messages.querySelectorAll<HTMLElement>('.ai-msg.user:not(.model-switch)[data-ai-idx]');
        for (const node of Array.from(visible)) {
            const index = transcriptIndex(node);
            if (index < MEMORY_ARCHIVE_BASE && valid.has(index)) nodes.push(node);
        }
        if (!nodes.length) return -1;
        const top = el.messages.getBoundingClientRect().top + 4;
        let lo = 0;
        let hi = nodes.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const rect = nodes[mid].getBoundingClientRect();
            // 隐藏行的零矩形会破坏有序性，只有遇到这种退化情况才走线性兜底。
            if (!rect.height && !rect.width) {
                const hit = nodes.find(node => node.getBoundingClientRect().bottom > top);
                return transcriptIndex(hit ?? nodes[nodes.length - 1]);
            }
            if (rect.bottom > top) hi = mid;
            else lo = mid + 1;
        }
        return transcriptIndex(nodes[lo]);
    }

    // 点击定位按视口居中；平滑滑过的中间轮次不应反过来拉动滑轨。
    // 用户主动滚动立即解除，程序滚离目标或目标被重绘后也要恢复跟随。
    function holdingJump() {
        const host = el.messages;
        if (!host || !jumpTarget?.isConnected || activeIndexSessionId !== currentSession()?.id) return false;
        const rect = jumpTarget.getBoundingClientRect();
        const middle = host.getBoundingClientRect().top + host.clientHeight / 2;
        const offset = rect.top + rect.height / 2 - middle;
        if (Math.abs(offset) <= 1 || (offset < 0 && host.scrollTop <= 1)
            || (offset > 0 && host.scrollTop + host.clientHeight >= host.scrollHeight - 1)) {
            jumpUntil = 0;
            return true;
        }
        return performance.now() < jumpUntil;
    }

    function scheduleSync() {
        if (disposed || frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            if (disposed) return;
            if (holdingJump()) return;
            releaseJump();
            const next = activeFromView();
            if (next === activeIndex) return;
            activeIndex = next;
            if (onActiveChange) onActiveChange(activeIndex);
            notify();
        });
    }

    // 结构面板要跟着变的时机（开合 / 显示方式 / 消息变化）统一从这里通知
    function notify() {
        if (disposed || !onPanelStateChange) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
            timer = 0;
            if (disposed) return;
            try {
                onPanelStateChange();
            } catch (e) {}
        }, 140);
    }

    // 跳到某一轮用户消息：目标在窗口之外时先把更早的消息放进来。
    // 归档原文已整段渲染，索引 >= live 条数，不参与消息窗口（也不必调整窗口起点）。
    function jumpTo(index: unknown): boolean {
        if (disposed) return false;
        const session = currentSession();
        const idx = Math.round(Number(index));
        // 归档项的索引在 live 之后（>= live 条数），不能套用「messages 下标」的边界；
        // 越界与否交给下面的 DOM 查询判定。
        if (!session || !Number.isFinite(idx) || idx < 0) return false;
        const liveCount = session.messages.length;
        const state = renderWindowState(session);
        if (idx < liveCount && (idx < state.start || idx >= (state.end ?? liveCount))) {
            const range = transcriptRangeAt(session, idx, protectTranscriptWindow(el.messages) ? state : undefined);
            delete state.end;
            delete state.trimFrom;
            Object.assign(state, range);
            renderWindows.set(session.id, state);
            renderMessages(true);
        }
        const node = el.messages && lookupTranscriptIndex(el.messages, idx);
        if (!node) return false;
        const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        jumpTarget = node;
        jumpUntil = reduce ? 0 : performance.now() + 1400;
        // 平滑定位的连续减小也会命中滚动监听的手势兜底。用户接管前不能再自动翻页。
        if (el.messages?.dataset) el.messages.dataset.aiRailJump = '1';
        if (node.scrollIntoView) node.scrollIntoView({block: 'center', behavior: reduce ? 'instant' : 'smooth'});
        node.classList.remove('ai-msg-flash');
        void node.offsetWidth;
        node.classList.add('ai-msg-flash');
        const flash = setTimeout(() => {
            flashes.delete(flash);
            if (!disposed) node.classList.remove('ai-msg-flash');
        }, 1600);
        flashes.set(flash, node);
        activeIndex = idx;
        if (onActiveChange) onActiveChange(activeIndex);
        notify();
        return true;
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const event of interrupts) el.messages?.removeEventListener?.(event, releaseJump);
        releaseJump();
        validIndices = null;
        archiveOutline = null;
        archiveNodes = null;
        if (frame) cancelAnimationFrame(frame);
        clearTimeout(timer);
        for (const [id, node] of flashes) {
            clearTimeout(id);
            node.classList.remove('ai-msg-flash');
        }
        flashes.clear();
    }

    return {snapshot, scheduleSync, notify, jumpTo, dispose};
}
