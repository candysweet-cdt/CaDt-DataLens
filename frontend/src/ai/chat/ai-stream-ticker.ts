// ai-stream-ticker.ts：主面板与标签页共享时钟，每条状态栏只读所属会话。
// 每 100ms 刷新计时，文案按真实事件和等待窗口更新。无活动状态栏时停表。
import {createMascotVoice, type MascotTool, type MascotMemory} from '../core/ai-mascot-state.ts';
import {createMascotInteraction, paintMascotFace} from '../core/ai-mascot-interaction.ts';
import {createMascotSelector} from '../core/ai-mascot-selector.ts';
import {createMascotRhythm} from '../core/ai-mascot-rhythm.ts';
import {compactRunOf, compactProgressText} from '../session/ai-compact-run.ts';
import {aiFormatLiveDuration} from '../core/ai-constants.ts';

type NamedSession = {id: string; messages?: MascotTool[]} & Record<string, unknown>;
type LiveStream = {
    toolCalls?: {size: number} | null;
    assistant?: {content?: unknown} | null;
    thinkStartedAt?: unknown;
    retryNote?: {roundId?: unknown} | null;
    queueNote?: {roundId?: unknown} | null;
} & Record<string, unknown>;
type PendingEntry = {session?: {id?: string} | null};
type AIStreamTickerDeps = {
    pendingApprovals: () => Map<string, PendingEntry>;
    /** 该会话是否还在等用户回答（提问在途请求归窗口服务，只问存在性，不交整张表）。 */
    hasAsk: (sessionId: string) => boolean;
    pendingEnvCreations: () => Map<string, PendingEntry>;
    sessionById: (id: string) => NamedSession | null | undefined;
    streamOf: (id: string) => LiveStream | null | undefined;
    personaText: (text: string) => string;
    mascotMode?: () => string;
    mascotAgents?: (id: string) => number;
    tickRetryNote: (bar: HTMLElement) => void;
};

/**
 * deps
 */
export function createAIStreamTicker(deps: AIStreamTickerDeps) {
    let processTicker = 0;
    const select = createMascotSelector();
    const rhythm = createMascotRhythm();
    const unlisten = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? rhythm.listen(window) : undefined;
    const voices = new WeakMap<LiveStream, {
        voice: ReturnType<typeof createMascotVoice>;
        interaction: ReturnType<typeof createMascotInteraction>;
        options: {lively: boolean; memory: MascotMemory};
    }>();
    const memories = new WeakMap<NamedSession, MascotMemory>();

    /**
     * 会话 id
     * 该会话的在飞流
     */
    function streamPhaseOf(sessionId: string, live: LiveStream) {
        const pendingHere = (map: Map<string, PendingEntry>) => {
            for (const entry of map.values()) {
                if (entry && entry.session && entry.session.id === sessionId) return true;
            }
            return false;
        };
        if (pendingHere(deps.pendingApprovals())) return 'approval';
        if (deps.hasAsk(sessionId)) return 'ask';
        if (pendingHere(deps.pendingEnvCreations())) return 'env';
        if (live.retryNote && (!live.retryNote.roundId || live.retryNote.roundId === live.roundId)) return 'retry';
        if (live.queueNote && (!live.queueNote.roundId || live.queueNote.roundId === live.roundId)) return 'queue';
        if (live.toolCalls && live.toolCalls.size > 0) return 'tool';
        const session = deps.sessionById(sessionId);
        const messages = (session && session.messages) || [];
        const last = session && messages.length ? messages[messages.length - 1] : null;
        if (last && last.role === 'tool') return 'tool';
        if (live.assistant && live.assistant.content) return 'talk';
        if (live.thinkStartedAt) return 'think';
        return (deps.mascotAgents?.(sessionId) ?? 0) > 1 ? 'parallel' : 'wait';
    }

    // 同一流在主面板、侧栏和重绘后的新节点共享一句话。
    function refreshStreamingPhrase(bar: HTMLElement, sessionId: string): void {
        const label = bar.querySelector('.ai-streaming-label');
        if (!label) return;
        const mode = deps.mascotMode?.() || 'natural';
        if (bar.dataset.mode !== mode) bar.dataset.mode = mode;
        const compact = compactRunOf(sessionId);
        if (compact) {
            bar.dataset.phase = 'compact';
            bar.dataset.mood = 'work';
            paintMascotFace(bar, 'work', false);
            const text = compactProgressText(compact);
            if (label.textContent !== text) label.textContent = text;
            return;
        }
        const live = deps.streamOf(sessionId);
        if (!live) return;
        const phase = streamPhaseOf(sessionId, live);
        const session = deps.sessionById(sessionId);
        const messages = session?.messages;
        const last = messages?.at(-1);
        // 快速工具可能在两个 tick 间结束，新一轮空回复前仍能读到它的结果。
        const prior = last === live.assistant ? messages?.at(-2) : undefined;
        const tool = last?.role === 'tool' ? last :
            phase === 'wait' && prior?.role === 'tool' ? prior : undefined;
        let state = voices.get(live);
        if (!state) {
            const memory = (session && memories.get(session)) || {at: 0};
            if (session) memories.set(session, memory);
            const options = {memory, lively: mode === 'lively'};
            const voice = createMascotVoice(select, Math.random, (kind, now) => {
                if (deps.mascotMode?.() === 'quiet') return;
                if (typeof document === 'undefined' || document.hidden || !document.hasFocus?.()) return;
                const age = now - Number(live.startedAt);
                if (kind === 'open' && (Number(live.roundNo) > 1 || !Number.isFinite(age) || age < 0 || age >= 10000)) return;
                return rhythm.hint(kind, now);
            }, options);
            state = {voice, options, interaction: createMascotInteraction(select)};
            voices.set(live, state);
        }
        state.options.lively = mode === 'lively';
        const now = Date.now();
        const line = state.interaction.display(now, phase, mode, state.voice(phase, now, tool));
        paintMascotFace(bar, line.mood, line.enabled);
        if (bar.dataset.phase !== phase) bar.dataset.phase = phase;
        if (bar.dataset.mood !== line.mood) bar.dataset.mood = line.mood;
        const text = deps.personaText(line.text);
        if (label.textContent !== text) {
            label.textContent = text;
            bar.dataset.line = bar.dataset.line === '1' ? '0' : '1';
        }
    }

    const bars = new Map<HTMLElement, string>();

    function active(id: string): boolean {
        return !!compactRunOf(id) || !!deps.streamOf(id);
    }

    function ensureProcessTicker(bar: HTMLElement, id: string): void {
        if (!active(id)) return;
        bars.set(bar, id);
        const button = bar.querySelector<HTMLButtonElement>('.ai-mascot-button');
        if (button) {
            button.setAttribute('aria-label', deps.personaText('和甜澄打个招呼'));
            button.onclick = event => {
                event.stopPropagation();
                const live = deps.streamOf(id);
                if (!live || compactRunOf(id) || button.disabled) return;
                const now = Date.now();
                const waiting = bar.dataset.phase === 'wait' && now - Number(live.startedAt) >= 20000;
                voices.get(live)?.interaction.click(now, waiting, deps.mascotMode?.() === 'lively');
                refreshStreamingPhrase(bar, id);
            };
        }
        refreshStreamingPhrase(bar, id);
        if (!processTicker) processTicker = setInterval(tick, 100);
    }

    function tick(): void {
        stopProcessTicker();
        for (const [bar, id] of bars) {
            const timer = bar.querySelector('.ai-process-timer');
            const start = Number(bar.dataset.processStart);
            if (timer && start) timer.textContent = aiFormatLiveDuration(Date.now() - start);
            deps.tickRetryNote(bar);
            refreshStreamingPhrase(bar, id);
        }
    }

    // 最后一条回复流结束时，其他会话可能仍在独立压缩。
    function stopProcessTicker(): void {
        for (const [bar, id] of bars) {
            if (!bar.isConnected || !active(id)) bars.delete(bar);
        }
        if (!bars.size) stopClock();
    }

    function stopClock(): void {
        if (processTicker) clearInterval(processTicker);
        processTicker = 0;
    }

    function dispose(): void {
        bars.clear();
        stopClock();
        unlisten?.();
    }

    return {streamPhaseOf, refreshStreamingPhrase, ensureProcessTicker, stopProcessTicker, dispose};
}
