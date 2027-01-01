// 面板侧唯一的回合 UI 翻译层。三张表刻意独立：起轮 / 工具沿用
// keepScroll，普通回合收尾始终保留滚动位置。不持有会话、流表或后端。
import type {TurnStartUiEvent} from '../turn/ai-turn-start.ts';
import type {RoundUiEvent} from '../turn/ai-round-runner.ts';
import type {ToolRoundUiEvent} from '../turn/ai-tool-round.ts';
import {commitThinkTime, commitRoundTiming} from './pure-metrics.ts';

type Dispatch<E extends {type: string}> = {
    [K in E['type']]: (event: Extract<E, {type: K}>) => void;
};

function notifier<E extends {type: string}>(table: Dispatch<E>, route:Messages["refreshSession"]) {
    return {notify(event: E) {
        // TS 的动态索引会丢失判别字段和参数之间的对应关系；只在此处按同一个事件还原。
        const handler = table[event.type as E['type']] as (event: E) => void;
        if ('sessionId' in event && event.type!=='session-watch' && event.type!=='notify' && event.type!=='system-prompt-estimate-dirty') {
            route(String(event.sessionId),()=>handler(event));
        } else handler?.(event);
    }};
}

type Messages = {
    refreshSession:(id:string,paint:()=>void)=>void;
    renderMessages: (keepScroll?: boolean) => void;
    setStreamingUI: () => void;
    patchAssistantCard: (session: unknown, assistant: unknown, streaming: boolean) => void;
    appendToolCard: (session: unknown, message: unknown) => void;
    refreshToolWrap: (session: unknown, message: unknown) => void;
    flushToolImages: (session: any) => void;
    showNote: (id:string,text: string, error?: boolean) => void;
};
type Controls = {
    renderTodos: () => void;
    setStickBottom: (value: boolean) => void;
    positionOverlays: () => void;
    updateContextCount: () => void;
    updateCtxBanner: () => void;
    renderMessageQueue: () => void;
    updateScrollButton: () => void;
    updateComposerTakeover: (force: boolean) => void;
    refreshSystemPromptEstimate: (force: boolean,id:string) => void;
    renderQuotaPill: () => void;
    stopProcessTicker: () => void;
    cancelLoopGuardPrompt: (stream: unknown, reason: string) => void;
};
type SessionView = {
    updateHeadHud?: () => void;
    renderSessionList: () => void;
    setSessionUnread: (session: any, status: string) => void;
    appendChangesSummary: (session: unknown, mark: unknown) => void;
    activeSessionId: () => string;
    syncSessionWatch: (id: string) => void;
    notifyTurnFinished: (session: unknown, assistant: unknown, stopped: boolean) => void;
};

export function createTurnUi(messages: Messages, controls: Controls, sessions: SessionView) {
    const turnStartUiDispatch = {
        'messages-dirty': (e) => messages.renderMessages(e.keepScroll),
        'todos-dirty': () => controls.renderTodos(),
        'session-list-dirty': () => sessions.renderSessionList(),
        'streaming-ui': () => messages.setStreamingUI(),
        'stick-bottom': () => controls.setStickBottom(true),
        'overlays-position': () => controls.positionOverlays(),
        'context-count-dirty': () => controls.updateContextCount(),
        'context-banner-dirty': () => controls.updateCtxBanner(),
    } satisfies Dispatch<TurnStartUiEvent>;
    const roundUiDispatch = {
        'messages-dirty': () => messages.renderMessages(true),
        'message-queue-dirty': () => controls.renderMessageQueue(),
        'assistant-patch': (e) => messages.patchAssistantCard(e.session, e.assistant, e.streaming),
        'streaming-ui': () => messages.setStreamingUI(),
        'context-count-dirty': () => controls.updateContextCount(),
        'scroll-button-dirty': () => controls.updateScrollButton(),
        'composer-takeover-dirty': () => controls.updateComposerTakeover(true),
        'system-prompt-estimate-dirty': e => controls.refreshSystemPromptEstimate(true,e.sessionId),
        'session-list-dirty': () => sessions.renderSessionList(),
        'quota-pill-dirty': () => controls.renderQuotaPill(),
        'session-unread': (e) => sessions.setSessionUnread(e.session, e.status),
        'loop-guard-prompt-cancel': (e) => controls.cancelLoopGuardPrompt(e.stream, e.reason),
        'think-time-commit': (e) => commitThinkTime(e.stream),
        'round-timing-commit': (e) => commitRoundTiming(e.stream),
        'process-ticker-stop': () => controls.stopProcessTicker(),
        'changes-summary': (e) => sessions.appendChangesSummary(e.session, e.mark),
        'session-watch': (e) => { if (sessions.activeSessionId() === e.sessionId) sessions.syncSessionWatch(e.sessionId); },
        'turn-finished': (e) => sessions.notifyTurnFinished(e.session, e.assistant, e.stopped),
    } satisfies Dispatch<RoundUiEvent>;
    const toolRoundUiDispatch = {
        'messages-dirty': (e) => messages.renderMessages(e.keepScroll),
        'streaming-ui': () => messages.setStreamingUI(),
        'tool-card-appended': (e) => messages.appendToolCard(e.session, e.toolMessage),
        'tool-wrap-refreshed': (e) => {
            messages.refreshToolWrap(e.session, e.toolMessage);
            if (e.toolMessage?.advisorName) sessions.updateHeadHud?.();
        },
        'tool-images-flushed': (e) => messages.flushToolImages(e.session),
        'think-time-commit': (e) => commitThinkTime(e.stream),
        'notify': (e) => messages.showNote(e.sessionId,e.text, e.isError),
    } satisfies Dispatch<ToolRoundUiEvent>;
    return {
        start: notifier<TurnStartUiEvent>(turnStartUiDispatch,messages.refreshSession),
        round: notifier<RoundUiEvent>(roundUiDispatch,messages.refreshSession),
        tool: notifier<ToolRoundUiEvent>(toolRoundUiDispatch,messages.refreshSession),
    };
}
