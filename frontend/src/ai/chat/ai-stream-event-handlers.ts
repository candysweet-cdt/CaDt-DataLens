// ai-stream-event-handlers.ts：流式事件的 case 处理体（ai-retry / ai-queue / ai-param-adjust /
// ai-chunk / ai-think / ai-toolcall / ai-done / ai-error）。ai-panel.js 的 handleEvent 只留
// 前置认领链（param-adjust 状态栏兜底 → 分类器 → 标题 → 压缩 → 子代理压缩 → 子代理 → 找 stream）
// 与查表分发，顺序一字不动——插桩顺序是安全语义，不是重构对象。
//
// 每个 handler 拿到的 current 就是 roundId 命中的那条流：只改它自己的字段，不碰别的会话，
// 也不持任何宿主状态（想要宿主能力一律经 deps 端口）。
// 纯函数（markFirstToken / commitThinkTime / commitRoundTiming / resolveTruncation /
// inspectToolArguments / toolArgsErrorText / aiTextOf）直接 import，不进 deps。
import {aiTextOf} from '../core/ai-constants.ts';
import {inspectToolArguments} from '../tools/ai-tool-args.ts';
import {toolArgsErrorText} from '../panel/pure-format.ts';
import {commitRoundTiming, commitThinkTime, markFirstToken} from '../panel/pure-metrics.ts';
import {resolveTruncation, truncatedNotice} from './ai-truncation.ts';
import {normalizeRequestMetrics} from '../usage/ai-usage-record.ts';
import {STREAM_RECOVERY_NOTE_KIND} from './ai-stream-retry.ts';

// 重试 / 排队提示条：**归属轮次由宿主在分发前写进 noteRouteTarget**（handleEvent 里那行
// `noteRouteTarget = current`），模块只下指令，所以 show / clear 一律针对那条流而不是当前会话。
export type StreamNotesPort = {
    /** 归属流由 handler 显式传入（按 roundId 命中的那条），不靠宿主隐式路由变量。 */
    showRetry: (stream: any, payload: any) => void;
    showQueue: (stream: any, payload: any) => void;
    clearRetry: (stream: any) => void;
    clearQueue: (stream: any) => void;
};

// 会话事实读口（无写口）：当前查看会话 / 按 id 查 / 模型与条目解析 / 面板是否可见。
export type StreamSessionsPort = {
    current: () => any;
    byId: (id: string) => any;
    profileOf: (session: any) => any;
    entryOf: (session: any) => any;
    isOpen: () => boolean;
};

// 宿主渲染点：模块只报「该刷什么」，画到哪个节点由宿主决定。
export type StreamUiPort = {
    showNote: (text: string, isError?: boolean, ttlMs?: number, kind?: string) => void;
    clearNoteKind: (kind: string) => void;
    noteForSession: (sessionId: string, text: string, isError?: boolean) => void;
    updateAssistant: (wrap: any, assistant: any, streaming: boolean, opts: any) => void;
    renderMessages: (keepScroll?: boolean) => void;
    setStreaming: () => void;
};

// 回合引擎（ai/turn/* 的入口）：流收尾 / 续轮 / 工具批次 / 循环守卫 / 服务端降档。
export type StreamTurnPort = {
    finish: (stream: any) => void;
    finishError: (message: string, stream: any, noReplay?: boolean) => void;
    startRound: (stream: any) => void;
    scheduleRender: (stream: any) => void;
    reportUsage: (sessionId: string, assistant: any, estimateHint?: {promptTokens?: number, toolCalls?: any, stopped?: boolean}) => void;
    newAssistantMessage: (profile: any, entry: any) => any;
    handleToolRound: (stream: any, calls: any[], argErrors: any) => any;
    retryTruncated: (stream: any, payload: any) => boolean;
    cancelLoopGuard: (stream: any, reason: string) => void;
    handleParamAdjust: (stream: any, payload: any, onScreen: boolean) => void;
    handleThinkLoopGuard: (stream: any, delta: string, onScreen: boolean) => void;
};

// 依赖形状口径与 ai/turn/* 一致：A 真端口 / B 状态读口 / D UI 通知 / E 兄弟域小契约。
// 平铺是 28 项能力，按「同一件事」收成 7 个顶层键（deps-shape 的棘轮按顶层键记）。
export type StreamEventHandlersDeps = {
    sessions: StreamSessionsPort;
    persistSessions: () => void;
    ui: StreamUiPort;
    notes: StreamNotesPort;
    turn: StreamTurnPort;
    queue: {hasSteer: (sessionId: string) => boolean};
    // 消息区容器：ai-done 要按消息下标找回「正在屏上」的那张 assistant 卡片刷一次。
    el: {messages: HTMLElement};
};

export type StreamEventHandler = (current: any, payload: any, onScreen: boolean) => void;
export type StreamEventHandlers = Record<string, StreamEventHandler>;

export function createStreamEventHandlers(deps: StreamEventHandlersDeps): StreamEventHandlers {
    // 断流自动重试胶囊只画在当前查看会话的消息区（后台会话本就不画）；恢复出数据 / 本轮结束 /
    // 再次报错时按 kind 权威摘掉，避免「已经连回来了还挂着正在自动重试」。
    function clearRecoveryNote(onScreen: boolean) {
        if (onScreen) deps.ui.clearNoteKind(STREAM_RECOVERY_NOTE_KIND);
    }

    function onRetry(current: any, payload: any) {
        deps.notes.showRetry(current, payload);
    }

    function onQueue(current: any, payload: any) {
        deps.notes.showQueue(current, payload);
    }

    function onParamAdjust(current: any, payload: any, onScreen: boolean) {
        deps.turn.handleParamAdjust(current, payload, onScreen);
    }

    function onChunk(current: any, payload: any, onScreen: boolean) {
        if (!payload.delta) return;
        commitThinkTime(current);
        deps.notes.clearRetry(current); deps.notes.clearQueue(current);
        clearRecoveryNote(onScreen);
        markFirstToken(current);
        current.assistant.content += payload.delta;
        deps.turn.scheduleRender(current);
    }

    function onThink(current: any, payload: any, onScreen: boolean) {
        if (!payload.delta) return;
        deps.notes.clearRetry(current); deps.notes.clearQueue(current);
        clearRecoveryNote(onScreen);
        markFirstToken(current);
        if (!current.thinkStartedAt) current.thinkStartedAt = Date.now();
        current.assistant.reasoning += payload.delta;
        deps.turn.handleThinkLoopGuard(current, payload.delta, onScreen);
        deps.turn.scheduleRender(current);
    }

    function onToolCall(current: any, payload: any, onScreen: boolean) {
        commitThinkTime(current);
        clearRecoveryNote(onScreen);
        markFirstToken(current);
        const index = Number(payload.index) || 0;
        let call = current.toolCalls.get(index);
        if (!call) {
            call = {id: '', name: '', arguments: ''};
            current.toolCalls.set(index, call);
        }
        if (payload.callId) call.id = payload.callId;
        if (payload.name) call.name = payload.name;
        if (payload.contract) call.contract = payload.contract;
        if (payload.argsDelta) call.arguments += payload.argsDelta;
        // 流式期间就把工具调用亮出来（写大文件时不再像卡住，参数增量可见）
        if (call.name) deps.turn.scheduleRender(current);
    }

    function onDone(current: any, payload: any, onScreen: boolean) {
        commitThinkTime(current, payload.thinkMs);
        deps.notes.clearRetry(current); deps.notes.clearQueue(current);
        clearRecoveryNote(onScreen);
        // 本轮思考已结束：挂起的循环确认卡没有继续等待的意义。
        deps.turn.cancelLoopGuard(current, 'round-ended');
        if (current.renderTimer) {
            clearTimeout(current.renderTimer);
            current.renderTimer = 0;
        }
        commitRoundTiming(current);
        Object.assign(current.assistant, normalizeRequestMetrics(payload));
        // 结束原因随消息落盘：没有它，「被截断」与「模型写完了」事后完全无法区分
        // （排查 hy4-flash-free 停在 SVG 围栏前时的直接障碍）。
        current.assistant.finishReason = aiTextOf(payload.finishReason) || 'stop';
        // Go 给出的权威终态标记：predict 检查点只认自然完成 + 来源可复用，
        // 不拿归一化后的 finishReason 反推（缺省值就是 stop）。
        current.naturalEnd = payload.naturalEnd === true;
        current.sourceReusable = payload.sourceReusable === true;
        current.goalFailure = undefined;
        if (payload.thinkingSignature) current.assistant.thinkingSignature = payload.thinkingSignature;
        if (payload.usage) current.assistant.usage = payload.usage;
        if (current.stopped || payload.finishReason === 'stopped') {
            current.naturalEnd = false;
            current.assistant.status = 'stopped';
            deps.turn.finish(current);
            return;
        }
        const argErrors = new Map();
        current.toolContracts = new Map();
        const calls = [...current.toolCalls.values()]
            .filter((call: any) => call.name)
            .map((call: any, index: number) => {
                const check = inspectToolArguments(call.arguments);
                const id = call.id || ('call_' + current.roundNo + '_' + index);
                if (!check.valid && !check.repaired) {
                    argErrors.set(id, toolArgsErrorText(call.name, call.arguments));
                }
                if (call.contract) current.toolContracts.set(id, call.contract);
                return {id, name: call.name, arguments: check.text};
            });
        if (current.bridgeAnswer && (calls.length || payload.finishReason === 'tool')) {
            deps.turn.finishError('桥接自动回信仅接受文本回复', current);
            return;
        }
        // 持续目标提交只能单工具调用；宿主成功写入后才设置 goalStop。
        current.continuousGoalOnlyTool = calls.length === 1 && calls[0].name === 'submit_goal_completion';
        if (payload.finishReason === 'tool' && calls.length) {
            // 工具续轮跳过 finishStream，这条请求的用量在这里记（无 usage 时按 hint 当场估算直写库，不改消息字段）。
            deps.turn.reportUsage(current.sessionId, current.assistant, {promptTokens: current.estimatedPromptTokens, toolCalls: calls, stopped: !!current.stopped});
            current.assistant.status = 'done';
            current.assistant.toolCalls = calls;
            const session = deps.sessions.byId(current.sessionId);
            const idx = session ? session.messages.indexOf(current.assistant) : -1;
            const wrap = idx >= 0 && onScreen ? deps.el.messages.querySelector('.ai-msg.assistant[data-ai-idx="' + idx + '"]') : null;
            if (wrap) deps.ui.updateAssistant(wrap, current.assistant, false, {session});
            deps.turn.handleToolRound(current, calls, argErrors)
                .catch((e: any) => {
                    // 批次外的意外（组装/收尾阶段抛错）：必须走统一错误收尾，释放流与租约。
                    const message = '工具批次执行异常：' + String((e && e.message) || e);
                    deps.turn.finishError(message, current);
                    // noteForSession 而不是 showNote：批次可能属于后台会话，往当前消息区
                    // 塞提示会串台。同上，原 `notify` 是未声明引用（还被 try/catch 吞掉）。
                    try { deps.ui.noteForSession(current.sessionId, message, true); } catch (e2) {}
                });
            return;
        }
        // 空回复兜底：模型偶发返回 finishReason=stop 且无任何内容（ask_user 回答后
        // 的续轮尤其常见）。移除空 assistant 自动重试一轮，而不是静默「已完成」。
        if (payload.finishReason === 'stop' && !calls.length &&
            !String(current.assistant.content || '').trim() &&
            !String(current.assistant.reasoning || '').trim() &&
            !current.emptyRetried) {
            const session = deps.sessions.byId(current.sessionId);
            if (session) {
                // 这条 assistant 马上被替换掉，先把它这一轮的 usage 记下来
                deps.turn.reportUsage(current.sessionId, current.assistant, {promptTokens: current.estimatedPromptTokens, toolCalls: [], stopped: !!current.stopped});
                const idx = session.messages.indexOf(current.assistant);
                if (idx >= 0) session.messages.splice(idx, 1);
                const profile = deps.sessions.profileOf(session);
                const assistant = deps.turn.newAssistantMessage(profile, deps.sessions.entryOf(session));
                session.messages.push(assistant);
                current.assistant = assistant;
                current.emptyRetried = true;
                current.thinkStartedAt = 0;
                current.firstTokenAt = 0;
                current.roundStartedAt = Date.now();
                if (onScreen) deps.ui.showNote('模型返回了空回复，已自动重试…');
                deps.persistSessions();
                if (deps.sessions.isOpen() && deps.sessions.current() === session) deps.ui.renderMessages(true);
                deps.ui.setStreaming();
                deps.turn.startRound(current);
                return;
            }
        }
        // no-tool final response 但还有 pending steer：本轮不结束——新建 assistant 占位，
        // 下一次 startRound 在请求前 drain（方案 §5.4）。绝不能复用已完成的 assistant
        // 继续写，否则新一轮正文会追加进上一条消息。空回复先走上面的自动重试（它也会 drain）。
        if (!current.bridgeAnswer && !current.stopped && payload.finishReason === 'stop' && !calls.length && deps.queue.hasSteer(current.sessionId)) {
            const session = deps.sessions.byId(current.sessionId);
            if (session) {
                current.assistant.status = 'done';
                deps.turn.reportUsage(current.sessionId, current.assistant, {promptTokens: current.estimatedPromptTokens, toolCalls: calls, stopped: !!current.stopped});
                const assistant = deps.turn.newAssistantMessage(deps.sessions.profileOf(session), deps.sessions.entryOf(session));
                assistant.planMode = !!current.plan;
                session.messages.push(assistant);
                current.assistant = assistant;
                current.thinkStartedAt = 0;
                current.firstTokenAt = 0;
                current.roundStartedAt = Date.now();
                deps.persistSessions();
                if (deps.sessions.isOpen() && deps.sessions.current() === session) {
                    deps.ui.renderMessages(true);
                    deps.ui.setStreaming();
                }
                deps.turn.startRound(current);
                return;
            }
        }
        // 截断提示：length = 打满输出预算；unknown = 上游只发 [DONE] 没给原因且正文
        // 悬空收尾。标记落在消息上（随会话落盘），历史会话重开也看得到「继续」入口。
        const truncKind = resolveTruncation(current.assistant.finishReason, current.assistant.content);
        if (truncKind) {
            current.assistant.truncated = truncKind;
            if (onScreen) deps.ui.showNote(truncatedNotice(truncKind) + '——点回复末尾的「继续」可接着写。');
        }
        current.assistant.status = 'done';
        const bridgeAnswer = current.bridgeAnswer;
        current.bridgeAnswer = undefined;
        deps.turn.finish(current);
        const answer = String(current.assistant.content || '').trim();
        if (bridgeAnswer && current.naturalEnd && !current.stopped && payload.finishReason === 'stop' && !truncKind && answer) {
            void Promise.resolve().then(() => bridgeAnswer.send(answer)).catch(error => {
                deps.ui.noteForSession(current.sessionId, '桥接自动回信发送失败：' + String(error?.message || error), true);
            });
        }
    }

    function onError(current: any, payload: any, onScreen: boolean) {
        const noReplay = payload?.noReplay === true;
        current.goalFailure = {
            kind: noReplay || payload?.failureKind === 'fatal' ||
                /(?:does not support|do not support|not supported).{0,24}tool(?:s| calls?)?|tool(?:s| calls?) (?:is|are) not supported/i.test(String(payload?.message || '')) ? 'fatal' : 'transient',
            code: payload?.failureCode || '', retryAfterMs: Number(payload?.retryAfterMs) || 0,
        };
        commitThinkTime(current);
        deps.notes.clearRetry(current); deps.notes.clearQueue(current);
        clearRecoveryNote(onScreen);
        if (current.stopped) {
            current.assistant.status = 'stopped';
            deps.turn.finish(current);
            return;
        }
        if (!noReplay && deps.turn.retryTruncated(current, payload)) return;
        deps.turn.finishError(payload.message || '请求失败', current, noReplay);
    }

    return {
        'ai-retry': onRetry,
        'ai-queue': onQueue,
        'ai-param-adjust': onParamAdjust,
        'ai-chunk': onChunk,
        'ai-think': onThink,
        'ai-toolcall': onToolCall,
        'ai-done': onDone,
        'ai-error': onError,
    };
}
