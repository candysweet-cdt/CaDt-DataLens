// ai-stream-ticker.ts：流式状态条的 8 秒 ticker 与阶段文案（AP-17f 自 ai-panel.js 拆出）——
// ① streamPhaseOf 判定当前轮处于哪个阶段（审批 / 提问 / 环境变量 / 工具 / 回复 / 思考 / 等待），
//    阶段只决定用哪组开场文案池；② refreshStreamingPhrase 按池选一条并保持「基准时刻 + 随机偏移」
//    不随阶段清零，索引随 tick 连续漂移、每次开场第一条都不同；③ ensureProcessTicker 每 100ms 刷
//    计时与提示（没有流或面板关了自动停），stopProcessTicker 收尾。
// ticker 句柄 processTicker 只服务这三个函数，随模块走（宿主不再持有它）。
// deps 全是读：三张待办表（审批/提问/env）+ 会话与流的查询 + 文案与人设 + 面板节点。
import {
    phrasesForPhase, mascotPhraseIndex, randomMascotSalt,
} from '../core/ai-mascot-phrases.ts';
import {compactRunOf, compactProgressText} from '../session/ai-compact-run.ts';
import {aiFormatLiveDuration} from '../core/ai-constants.ts';

type NamedSession = {id: string; messages?: Array<{role?: string}>} & Record<string, unknown>;
type LiveStream = {
    toolCalls?: {size: number} | null;
    assistant?: {content?: unknown} | null;
    thinkStartedAt?: unknown;
} & Record<string, unknown>;
type PendingEntry = {session?: {id?: string} | null};
type TickerElements = {messages?: HTMLElement | null} & Record<string, unknown>;
type AIStreamTickerDeps = {
    pendingApprovals: () => Map<string, PendingEntry>;
    /** 该会话是否还在等用户回答（提问在途请求归窗口服务，只问存在性，不交整张表）。 */
    hasAsk: (sessionId: string) => boolean;
    pendingEnvCreations: () => Map<string, PendingEntry>;
    sessionById: (id: string) => NamedSession | null | undefined;
    currentSession: () => NamedSession | null;
    streamOf: (id: string) => LiveStream | null | undefined;
    anyStreaming: () => boolean;
    isOpen: () => boolean;
    el: () => TickerElements;
    personaText: (text: string) => string;
    tickRetryNote: (bar: HTMLElement) => void;
};

/**
 * deps
 */
export function createAIStreamTicker(deps: AIStreamTickerDeps) {
    let processTicker = 0;

    /**
     * 会话 id
     * 该会话的在飞流
     */
    function streamPhaseOf(sessionId: string, live: LiveStream): string {
        const pendingHere = (map: Map<string, PendingEntry>) => {
            for (const entry of map.values()) {
                if (entry && entry.session && entry.session.id === sessionId) return true;
            }
            return false;
        };
        if (pendingHere(deps.pendingApprovals())) return 'approval';
        if (deps.hasAsk(sessionId)) return 'ask';
        if (pendingHere(deps.pendingEnvCreations())) return 'env';
        if (live.toolCalls && live.toolCalls.size > 0) return 'tool';
        const session = deps.sessionById(sessionId);
        const messages = (session && session.messages) || [];
        const last = session && messages.length ? messages[messages.length - 1] : null;
        if (last && last.role === 'tool') return 'tool';
        if (live.assistant && live.assistant.content) return 'talk';
        return live.thinkStartedAt ? 'think' : 'wait';
    }

    // 按 phase 选池刷新状态条文案：phase 只决定用哪组，时间与偏移基准在整条流式内不动，
    // 换阶段不清零 → 索引随 8 秒 tick 连续漂移；开场随机偏移 → 每次开场第一条都不同。
    /**
     * 状态条节点
     */
    function refreshStreamingPhrase(bar: HTMLElement): void {
        const label = bar.querySelector('.ai-streaming-label');
        if (!label) return;
        const session = deps.currentSession();
        if (!session) return;
        const compact = compactRunOf(session.id);
        if (compact) {
            bar.dataset.phase = 'compact';
            const text = compactProgressText(compact);
            if (label.textContent !== text) label.textContent = text;
            return;
        }
        const live = deps.streamOf(session.id);
        if (!live) return;
        const phase = streamPhaseOf(session.id, live);
        const now = Date.now();
        // 兜底：基准/偏移缺失时补一次（正常路径在状态条创建时已定）。
        if (bar.dataset.phraseBaseAt === undefined) {
            bar.dataset.phraseBaseAt = String(now);
            bar.dataset.phraseSalt = String(randomMascotSalt(phrasesForPhase(phase).length));
        }
        bar.dataset.phase = phase;
        const baseAt = Number(bar.dataset.phraseBaseAt) || now;
        const salt = Number(bar.dataset.phraseSalt) || 0;
        const phrases = phrasesForPhase(phase);
        const text = deps.personaText(phrases[mascotPhraseIndex(now - baseAt, salt, phrases.length)]);
        if (label.textContent !== text) label.textContent = text;
    }

    function hasActivity(): boolean {
        return deps.anyStreaming() || !!compactRunOf(deps.currentSession()?.id);
    }

    function ensureProcessTicker(): void {
        if (processTicker || !hasActivity()) return;
        processTicker = setInterval(() => {
            if (!hasActivity() || !deps.isOpen()) {
                stopProcessTicker();
                return;
            }
            const host = deps.el().messages;
            if (!host) return;
            for (const bar of host.querySelectorAll('.ai-streaming-bar')) {
                const timer = bar.querySelector('.ai-process-timer');
                const start = Number((bar as HTMLElement).dataset.processStart) || 0;
                if (timer && start) timer.textContent = aiFormatLiveDuration(Date.now() - start);
                deps.tickRetryNote(bar as HTMLElement);
                refreshStreamingPhrase(bar as HTMLElement);
            }
        }, 100);
    }

    function stopProcessTicker(): void {
        if (!processTicker) return;
        clearInterval(processTicker);
        processTicker = 0;
    }

    return {streamPhaseOf, refreshStreamingPhrase, ensureProcessTicker, stopProcessTicker};
}
