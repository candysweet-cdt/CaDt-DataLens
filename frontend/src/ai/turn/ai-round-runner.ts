// ai-round-runner.ts：一条流的一轮——发请求（startRound）、错误收尾（finishStreamError）、
// 正常收尾（finishStream）。TE1/TE2 自 ai-panel.js 闭包迁出。
//
// 为什么这两个函数放一起：startRound 的每条早退与每个回调都以 finishStream 为终点，
// 拆分会把「同一个生命周期」切成两个互相 import 的模块。事件分发（handleEvent）不在这里——
// 它是六域共用的总线，留在主文件（AGENTS.md「流式事件分发必须留在主文件」）。
//
// 三条约定：
//   ① 只操作「传进来的这一条流」：多会话并行时别碰其他会话的注册与 UI（原注释即如此，
//      搬移后更要在类型上守住——模块拿不到 streams 表，只有 deps.streamOf 这一个读口）。
//   ② 收尾必须幂等：finishStream 会被错误路径、停止兜底、正常 done 三处调用，
//      重复调用不能重复释放租约 / 重复落盘（keep leaseHeld 先置 false 再释放）。
//   ③ DOM 不进本模块：需要刷 UI 时发 deps.ui.notify(event)，按 index 找元素、改哪个节点的
//      细节全在宿主的分派表（roundUiDispatch）。
import {SHRINK_KEEP_TOOL_RESULTS, SHRINK_NOTE_COOLDOWN_MS} from '../chat/ai-context-slim.ts';
import {createLoopGuard} from '../chat/ai-loop-guard.ts';
import {lastBuildShrinkPressure, lastBuildShrinkRatio, shouldMarkShrinkNote} from '../chat/ai-build-metrics.ts';
import {AI_DEFAULT_SYSTEM_PROMPT, aiEstimateToolsTokens, aiIsContextOverflowError, aiNormalizeImage, aiNormalizeVideo, aiScopeOf} from '../core/ai-constants.ts';
import {planModeBlock} from '../core/ai-system-context.ts';
import {isDiscussionSideChat} from '../session/ai-session-scope.ts';
import {visualDisabled} from '../session/ai-session-visual-mode.ts';
import {inferenceRequestConfig, normalizeUsageConfig} from '../core/ai-config-model.ts';
import {hasCompleteToolPairs, prepareRoundCompact, projectCompactHistory, shrinkOverflowHistory} from './ai-round-compact.ts';
import {compactToolBoundary} from '../chat/ai-compact-plan.ts';
import {estimateApiMessagesContext, estimateApiMessagesTokens} from '../chat/ai-token-estimate.ts';
import {planApprovalKey} from '../chat/ai-plan-approval.ts';
import {groupAttachmentsForTurn, quoteMarkupFromAttachments} from '../chat/ai-quote.ts';
import {renderPromptAttachments} from '../core/ai-attachment-block.ts';
import {wrapTurnReminder} from '../chat/ai-turn-reminder.ts';
import {snapshotFromAttachments} from '../chat/ai-inline-edit.ts';
import {bindObjectTurn,captureObjectRequest,releaseObjectRequest} from '../chat/composer-object-access.ts';
import {captureRequestSources} from '../chat/ai-request-sources.ts';
import {storeCompactPause} from '../chat/ai-compact-pause.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';
import {resolveSessionModelRef, sessionContextWindow} from '../session/ai-session-model-ref.ts';
import {turnStartAt} from '../session/ai-session-store.ts';
import {readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';
import {applyOutboundPrivacy, computeUserPrivacyInfo, redactValuesOnRotate, setPrivacyRuntimeConfigGetter} from '../security/ai-privacy-gateway.ts';
import {sharedRawPassTable, recordPrivacyRoundProgress, resetPrivacyRoundProgress, markPrivacyRoundIdle} from '../chat/ai-privacy-queue.ts';

// 回合对 UI 的全部影响（R2）：模块只报「发生了什么」，宿主那张分派表决定「谁去改哪个 DOM」。
// 18 个通知点收成一个出口——以后想知道「回合结束会动哪些 UI」，看这个联合类型 + 那张表就够。
// 新增事件必须同时在 ai-panel 的 roundUiDispatch 里落一条，否则事件被静默丢弃
// （守卫：test/ai/turn/round-ui-events.test.ts 对账两边）。
export type RoundUiEvent =
    | {type: 'messages-dirty'; sessionId:string}
    | {type: 'message-queue-dirty'}
    | {type: 'assistant-patch'; session: any; assistant: any; streaming: boolean}
    | {type: 'streaming-ui'; sessionId:string}
    | {type: 'context-count-dirty'; sessionId:string}
    | {type: 'scroll-button-dirty'; sessionId:string}
    | {type: 'composer-takeover-dirty'; sessionId:string}
    | {type: 'system-prompt-estimate-dirty'; sessionId:string}
    | {type: 'session-list-dirty'}
    | {type: 'quota-pill-dirty'; sessionId:string}
    | {type: 'session-unread'; session: any; status: string}
    | {type: 'loop-guard-prompt-cancel'; stream: any; reason: string}
    | {type: 'think-time-commit'; stream: any}
    | {type: 'round-timing-commit'; stream: any}
    | {type: 'process-ticker-stop'}
    | {type: 'changes-summary'; session: any; mark: any}
    | {type: 'session-watch'; sessionId: string}
    | {type: 'turn-finished'; session: any; assistant: any; stopped: boolean};

// —— B 类：两个同域读口合成端口 ——
// 流表：每会话一条流，Map 本体留在宿主（方案 §5），模块只经这个口读/注销/问「还有没有在跑」。
export type RoundStreamsPort = {
    get: (sessionId: any) => any;
    detach: (stream: any) => void;
    anyLive: () => boolean;
    sealReview?: (stream: {sessionId: string; stopped?: boolean; assistant?: {status?: string}}) => string;
};

// 会话作用域：这一轮在哪个根下、能用哪些工具——同一件事（按会话派生能力），所以合成一个口。
export type RoundScopePort = {
    root: (session: any) => any;
    tools: (...args: any[]) => any;
};

// —— E 类：兄弟域的「小契约」——
// 每个端口只声明本模块**实际调用**的方法，不把整块域对象塞进来：契约越小，别处替换越容易，
// 也能一眼看出「这个模块到底借了队列哪些能力」。
export type RoundQueuePort = {
    hasSteer: (sessionId: string) => boolean;
    drainSteer: (sessionId: string) => any[];
    restoreItems: (items: any, kind?: string) => void;
    fallbackSteerToQueue: (sessionId: string) => void;
    hasInterject: (sessionId: string) => boolean;
    itemsForSession: (sessionId: string) => any[];
    clearInterject: (sessionId: string) => void;
    flush: (sessionId: string) => any;
    flushNotices: (sessionId: string) => any;
    render: () => void;
    /** 停止后暂停态：true 时不自动冲刷排队消息。 */
    isPaused: (sessionId: string) => boolean;
    /** 置暂停（用户主动停止时调用）。 */
    pause: (sessionId: string) => void;
};

// 压缩域：工具间压缩、溢出恢复、显式请求和连击计数清零。
export type RoundCompactPort = {
    afterStop?: (session: any) => unknown;
    startBoundary?: (options: any) => boolean;
    clearLoopCounts: (sessionId: string) => void;
    runPending: (session: any) => any;

};

// 回合账本：审计事件 / 用量事实 / 会话日志入队 / 工具失败账清零——都是「把这一轮发生过什么记下来」。
export type RoundAuditPort = {
    turnEvent: (sessionId: string, roundKey: string, kind: string, reason?: string) => void;
    usageFact: (sessionId: string, assistant: any, estimateHint?: {promptTokens?: number, stopped?: boolean}) => void;
    logSave: (session: any) => void;
    /** 清该会话的工具熔断 / 循环账（回合首轮调用；传会话 id 避免抹掉并行会话的账）。 */
    resetToolFailures: (sessionId?: string) => void;
};

export type RoundPlanApprovalPort = {
    message: (session: any) => any;
    isDismissed: (key: string) => boolean;
    dismiss: (key: string) => void;
};

// 账号用量：模块只做「轮末静默补查」，所以只露一个方法（不传整个用量域对象）。
export type RoundUsagePort = {
    queryAccount: (profile: any) => any;
};

// 预测下一句（主动推荐）：来源快照 / 轮末检查点 / 新轮作废。三者都是可选端口——
// 未注入时本模块行为与改动前完全一致（开发 mock 与测试可直接省略）。
export type RoundNextSuggestionPort = {
    remember: (snapshot: any) => void;
    complete: (meta: any) => void;
    /** 第二个参数给会话 id 时只作废该会话的候选（别的会话 / 子代理的新一轮不该清掉本会话的）。 */
    invalidate: (reason: string, sessionId?: string) => void;
};

// 请求组装：anchor 是 buildApiMessages 写下的实测 usage 侧信道，两者必须来自同一个实例。
export type RoundBuildPort = {
    messages: (session: any, endIndex: any, systemText: any) => any[];
    measure?: (session: any, end: number, system: string) => number;
    anchor: () => any;
};

// 依赖形状的归并口径见 docs/finished-plans/ai-module-dependency-inversion.md §2：
//   A 真端口（模块无法自己实现的能力）｜B 状态读口（读宿主闭包状态）｜
//   D UI 通知（宿主渲染点）｜E 兄弟域句柄（别的域的编排入口）。
// C 类纯函数不在此列——它们已下沉成 L0 模块，本文件直接 import（R1）。
export type AIRoundRunnerDeps = {
    // —— A 真端口（3）——
    backend: any;                             // A 后端 IPC
    flash: (...args: any[]) => any;           // A 用户提示
    persistSessions: (...args: any[]) => any; // A 落盘
    // —— B 状态读口（6）——
    getConfig: () => any;                     // B config 会被 reload 整体替换，必须活引用
    streams: RoundStreamsPort;                // B 流表端口（读 / 注销 / 是否仍有在跑）
    scope: RoundScopePort;                    // B 会话作用域端口（根 + 工具集）
    sessionById: (id: any) => any;            // B 会话查表
    visible:(id:string)=>boolean; // 已挂载的视图需要持续接收消息
    reading:(id:string)=>boolean; // 仅真正可见时免标未读
    // —— D UI 通知（18 个通知点 → 1 个出口）——
    ui: {notify: (event: RoundUiEvent) => void};
    // —— E 兄弟域（21 个键 → 5 个契约 + 6 个单点）——
    build: RoundBuildPort;                       // E 请求组装（含实测 usage 锚点）
    queue: RoundQueuePort;                       // E 消息队列 / 插话 / 队列与通知冲刷
    compact: RoundCompactPort;                   // E 压缩（自动压缩 / 溢出恢复）
    audit: RoundAuditPort;                       // E 回合账本（审计 / 用量 / 日志 / 工具失败）
    planApproval: RoundPlanApprovalPort;         // E 计划审批卡
    fireHook: (...args: any[]) => any;           // E 插件插桩
    releaseTurnLease: (...args: any[]) => any;   // E 回合租约
    maybeAutoTitle: (...args: any[]) => any;     // E 标题域
    usage: RoundUsagePort;                       // E 账号用量（仅轮末补查）
    nextSuggestion?: RoundNextSuggestionPort | null; // E 预测下一句（可选）
    // 账号分组轮换（可选端口，docs/unfinished-plans/ai-api-key-rotation.md）：发送失败的
    // 第一现场换成员重发；缺省时行为与改动前一致（测试 / mock 免注入）。
    accountRotation?: {
        /** 401/403 / 达阈值的 429：标记失效并返回新 profileCfg 重发；null = 照旧错误收尾。 */
        onRequestError: (stream: any, errorText: string) => any;
        /** 一轮自然完成：清当前成员的 429 连击。 */
        onSuccess?: (stream: any) => void;
    };
    /** 会话回合完全结算（写盘 / 队列 / 租约）后通知持续目标调度，不在这里重发请求。 */
    goal?: {afterTurn: (session: any, stream: any) => void};
};

// ===== 回合运行器（createAIRoundRunner：startRound 起轮 → finishStream 收尾 / finishStreamError 错误收尾） =====
export function createAIRoundRunner(deps: AIRoundRunnerDeps) {
    setPrivacyRuntimeConfigGetter(() => deps.getConfig());
    const retries = new WeakMap<object, number[]>();
    // 只保留同一流上次实际发送的前缀，避免用户切换模型、插件改包或历史修剪后误用旧计量。
    const previous = new WeakMap<object, {assistant: any; size: number; prefix: string}>();
    function packetPrefix(s: any, messages: any[]) {
        return JSON.stringify([s.profileCfg?.model, s.tools, messages]);
    }

    function measuredInput(s: any, messages: any[]) {
        const prior = previous.get(s);
        if (!prior && s.roundNo !== 1) return 0;
        const anchor = deps.build.anchor();
        if (!anchor?.usage || anchor.usage.preCompact) return 0;
        if (messages[anchor.index]?.role !== 'assistant') return 0;
        if (prior && (anchor.usage !== prior.assistant.usage || anchor.index !== prior.size ||
            prior.prefix !== packetPrefix(s, messages.slice(0, prior.size)))) return 0;
        // 实测已含工具定义，只追加新工具结果和插话。
        const view = estimateApiMessagesContext(messages, anchor);
        return view.measured ? view.tokens : 0;
    }
    function allowOverflowRetry(session: object) {
        const now = Date.now();
        const recent = (retries.get(session) || []).filter(t => now - t < 60000);
        if (recent.length >= 2) return false;
        retries.set(session, [...recent, now]);
        return true;
    }

    function ownsTurn(stream: any): boolean {
        return !!stream && !stream.finished && deps.streams.get(stream.sessionId) === stream;
    }
    // 断点续写提示（ai-stream-recovery 写入 s.continuationPrompt）：追加在 API 消息末尾，
    // 随本轮发出后由 sendRoundRequest 消费。它不进会话历史（气泡不显示），只在这一次请求里充当
    // 「已输出正文的尾部片段 + 接着写」指令——当前 assistant 占位从不进 build 结果，模型靠它看到断点。
    function withContinuationPrompt(s: any, messages: any[]) {
        const prompt = s && s.continuationPrompt;
        return prompt ? [...messages, {role: 'user', content: prompt}] : messages;
    }
    // 三个入口都必带「要处理的那条流」：模块没有「当前流」这个概念，也就不会拿错别人的流。
    function startRound(target: any) {
        const s = target;
        if (!s) return;
        // 已被同一会话的新请求顶替，或该会话的流已注销：不再续轮
        if (deps.streams.get(s.sessionId) !== s) return;
        const session = deps.sessionById(s.sessionId);
        if (!session) {
            finishStream(s);
            return;
        }
        if (s.goalStop) {
            if (s.assistant.status === 'streaming') s.assistant.status = 'done';
            finishStream(s);
            return;
        }
        if (s.stopped) {
            if (s.assistant.status === 'streaming') s.assistant.status = 'stopped';
            finishStream(s);
            return;
        }
        s.compactWindow ??= sessionContextWindow(session, deps.getConfig());
        s.compactLimits ??= compactLimitsFor(session, deps.getConfig(), s.compactWindow, s.profileCfg?.maxTokens);
        // 断流只换请求 ID，同一轮已用过的溢出恢复机会不能再发一次。
        const retrying = !!s.retryOfRoundId && s.retryOfRoundId === s.roundId;
        s.retryOfRoundId = undefined;
        if (!retrying) s.overflowRecovered = false;
        s.overflowInput = 0;
        s.roundNo += 1;
        releaseObjectRequest(session);
        s.roundId = session.id + '#' + s.baseRound + '-' + s.roundNo;
        // 新一轮开始：上一轮的来源快照与在途预测立即作废（工具续轮也算新请求）。
        // 只作废本会话的：同一窗口里并行会话 / 子代理的新一轮不该清掉别的会话刚提交的候选。
        if (deps.nextSuggestion) deps.nextSuggestion.invalidate('new-round', s.sessionId);
        // 本轮是否自然完成 / 来源是否可复用：由 Go 在 done 载荷上给出，下一轮开始时重置。
        s.naturalEnd = false;
        s.sourceReusable = false;
        // 新一轮开始：上一轮若异常收尾没走权威清除事件，重试/排队提示会挂在 stream 上残留。
        // roundId 已更新，重绘时按 roundId 校验即可丢弃旧提示；这里主动清掉更彻底。
        s.retryNote = null;
        s.queueNote = null;
        // 插桩点 agent/pre-step（Cordis waterfall）：回合起点，插件可改写 scopeRoot / 返回
        // 短路标记。只在首轮触发（续轮是同一回合内的工具循环），失败不影响回合。
        if (s.roundNo === 1) {
            deps.fireHook('agent/pre-step', undefined, {
                sessionId: s.sessionId,
                session,
                scopeRoot: deps.scope.root(session),
                // 钩子只能看到流与配置的快照，不能改写发送身份或把传输字段留给预测请求。
                stream: {...s, profileCfg: {...s.profileCfg}},
            });
            // 新回合开始：清空工具连续失败账。放在 pre-step 钩子之后——钩子可能同步调工具，
            // 它的失败不该被随后的 reset 抹掉。工具循环内的续轮（roundNo>1）不重置，
            // 否则死循环每轮清零永远熔不断；跨回合 / 换策略后的旧账则不该带进来误判。
            deps.audit.resetToolFailures(session.id);
        }
        // 只在回合的首个请求记 turn/start：roundNo>1 是同一回合内的工具续轮，
        // 重复记会让「未闭合回合」的判定把所有续轮都算成新回合。
        if (s.roundNo === 1) deps.audit.turnEvent(s.sessionId, s.sessionId + '#' + s.baseRound, 'start', '');
        s.thinkStartedAt = 0;
        s.roundStartedAt = Date.now();
        s.firstTokenAt = 0;
        s.toolCalls.clear();
        // 每轮单独判定：上一轮的重复不能把新 Assistant 消息直接拖进确认卡。
        s.loopGuard = createLoopGuard();
        if (s.roundNo === 1) resetPrivacyRoundProgress(s.sessionId);
        // 每轮刷新计划状态、工具集与系统提示：plan_mode 工具可在流中途切换会话状态。
        const discussionOnly = isDiscussionSideChat(session);
        s.plan = !discussionOnly && !!session.planMode;
        s.tools = s.bridgeAnswer || discussionOnly ? [] : deps.scope.tools(aiScopeOf(session), s.plan, session);
        const desktopTools = s.tools?.filter((tool: any) => tool.mcpServer === 'windows');
        if (desktopTools?.length && s.assistant) s.assistant.desktopToolTokens = aiEstimateToolsTokens(desktopTools);
        const currentPrompt = !s.bridgeAnswer && !discussionOnly && s.promptForTools?.(session, s.tools);
        s.systemPrompt = (currentPrompt || s.baseSystemPrompt || AI_DEFAULT_SYSTEM_PROMPT) +
            (s.plan ? '\n\n' + planModeBlock({visualOff: visualDisabled(session)}) : '');
        // 一轮对话固定使用启动时的模型配置：对话中切换模型从下一条消息开始生效，
        // 本轮剩余的工具轮仍走旧模型；消息头标签跟随本轮实际请求的模型。
        if (s.assistant && s.profileCfg && s.profileCfg.model) s.assistant.model = s.profileCfg.model;
        // 轮边界 drain（对齐 ZCode / pi / cline）：第一次请求前不注入；工具批次全部完成后
        // （新的 assistant 占位已就位）取出该会话全部 pending steer，落进 session.messages
        // 的 assistant 之前——落盘的是用户原文，请求里才包 user_steer 模板。
        // 契约：不跳过正在执行的 tool（工具批次 Promise.all 结束才回到 startRound）。
        let drainedSteer = null;
        let drainedSteerMessages = null;
        if (!retrying && !s.bridgeAnswer && s.roundNo > 1 && deps.queue.hasSteer(s.sessionId)) {
            drainedSteer = deps.queue.drainSteer(s.sessionId);
            if (drainedSteer.length) {
                drainedSteerMessages = drainedSteer.map((item: any) => {
                    const attachments = item.attachments || [];
                    const media = groupAttachmentsForTurn(attachments);
                    const images = media.images.map(aiNormalizeImage).filter(Boolean);
                    const videos = media.videos.map(aiNormalizeVideo).filter(Boolean);
                    const quoteMarkup = quoteMarkupFromAttachments(attachments);
                    let body = quoteMarkup
                        ? (item.text ? quoteMarkup + '\n\n' + item.text : quoteMarkup)
                        : (item.text || '');
                    // 纯附件插话也要有正文：否则 buildApiMessages 跳过模板，模型看不到「轮中补充」语义。
                    if (!String(body).trim() && (images.length || videos.length)) body = '（附图）';
                    const attachmentBlock=wrapTurnReminder(renderPromptAttachments(media.texts));
                    if(attachmentBlock) body=attachmentBlock+'\n\n'+body;
                    return {
                        role: 'user',
                        content: body,
                        ...(attachmentBlock?{attachments:snapshotFromAttachments(media.texts)}:{}),
                        steer: true,
                        ...(item.composerLayout ? {composerLayout: item.composerLayout} : {}),
                        images,
                        videos,
                        ts: Date.now(),
                    };
                });
                const insertAt = session.messages.indexOf(s.assistant);
                if (insertAt < 0) {
                    // 占位 assistant 丢了（异常状态）：这批 steer 退回队列，别留在历史里成为从未发出的消息。
                    deps.queue.restoreItems(drainedSteer, 'queue');
                    deps.queue.render();
                    finishStream(s);
                    return;
                }
                for(const message of drainedSteerMessages) bindObjectTurn(s,message);
                session.messages.splice(insertAt, 0, ...drainedSteerMessages);
                // 主请求交付前仍由队列拥有；停止、插件超限或权限变化时完整退回。
                const preparedItems = drainedSteer;
                const insertedMessages = new Set(drainedSteerMessages);
                s.undoPreparedSteer = () => {
                    if (deps.sessionById(s.sessionId) !== session) return;
                    session.messages = session.messages.filter((message: any) => !insertedMessages.has(message));
                    deps.queue.restoreItems(preparedItems, 'queue');
                    deps.persistSessions(session);
                    deps.queue.render();
                };
                deps.persistSessions(session);
                deps.queue.render();
                if (deps.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
            }
        }
        const index = session.messages.indexOf(s.assistant);
        if (index < 0) {
            finishStream(s);
            return;
        }
        deps.ui.notify({type: 'assistant-patch', session, assistant: s.assistant, streaming: true});
        dispatchPrepared(s, session, drainedSteer, drainedSteerMessages, 'initial');
    }

    function dispatchPrepared(s: any, session: any, drainedSteer: any, drainedSteerMessages: any, phase: 'initial' | 'resume' | 'overflow') {
        if (!ownsTurn(s)) return;
        if (s.stopped || deps.sessionById(s.sessionId) !== session || !session.messages.includes(s.assistant)) {
            finishStream(s);
            return;
        }
        const tools = aiEstimateToolsTokens(s.tools || []);
        const reserve = tools + (s.continuationPrompt
            ? estimateApiMessagesTokens([{role:'user',content:s.continuationPrompt}]) : 0);
        const withReserve = (view:any) => view.summary?.continuity
            ? {...view, _continuityReserve:reserve, _continuityWindow:s.compactWindow} : view;
        const projection = withReserve(projectCompactHistory(session, s));
        const index = projection.messages.indexOf(s.assistant);
        let apiMessages = s.bridgeAnswer ? [
            {role: 'system', content: '只根据本条请求生成简短的纯文本回复。'},
            {role: 'user', content: s.bridgeAnswer.prompt},
        ] : deps.build.messages(projection, index, s.systemPrompt);
        // 断点续写：上一轮流被掐断后保留的半截正文不进 build 结果（它正是当前 assistant 占位），
        // 模型只能从这条追加的续写提示看到断点（隐藏上下文块里带正文尾部片段）。
        apiMessages = withContinuationPrompt(s, apiMessages);
        const limits = s.compactLimits || compactLimitsFor(session, deps.getConfig(), s.compactWindow, s.profileCfg?.maxTokens);
        const force = phase === 'overflow';
        // steer 会增加请求体积：超过窗口时把这批插话改回排队（不中断本轮，也不强塞超限请求）。
        if (drainedSteerMessages && drainedSteerMessages.length) {
            const windowSize = s.compactWindow;
            const tokens = measuredInput(s, apiMessages) || estimateApiMessagesTokens(apiMessages) + tools;
            if (windowSize > 0 && tokens >= limits.hard) {
                const inserted = new Set(drainedSteerMessages);
                session.messages = session.messages.filter((message: any) => !inserted.has(message));
                deps.queue.restoreItems(drainedSteer, 'queue');
                s.undoPreparedSteer = null;
                drainedSteer = drainedSteerMessages = null;
                deps.persistSessions(session);
                deps.queue.render();
                if (deps.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
                deps.flash('插话后上下文将达到发送上限，已改回排队（本轮结束后发送）', true);
                const rebuilt = withReserve(projectCompactHistory(session, s));
                apiMessages = withContinuationPrompt(s, deps.build.messages(rebuilt, rebuilt.messages.indexOf(s.assistant), s.systemPrompt));
            }
        }
        const localInput = estimateApiMessagesTokens(apiMessages) + tools;
        const measured = s.bridgeAnswer || force ? 0 : measuredInput(s, apiMessages);
        const before = (force && s.overflowInput) || measured || localInput;
        let reduced = false;
        if (force && !session.pendingCompact) {
            const smaller = shrinkOverflowHistory(projection);
            if (smaller) {
                const preview = withContinuationPrompt(s, deps.build.messages(smaller, index, s.systemPrompt));
                const cost = estimateApiMessagesTokens(preview) + tools;
                if (cost < limits.hard && cost <= s.overflowInput * .9) {
                    apiMessages = preview;
                    reduced = true;
                }
            }
        }
        if (!reduced && !s.bridgeAnswer && deps.compact.startBoundary && phase !== 'resume') {
            const id = s.roundId;
            const authority = [session.scope, session.planMode, session.workspace];
            const owns = () => ownsTurn(s) && s.roundId === id && deps.sessionById(s.sessionId) === session;
            const waiting = prepareRoundCompact({
                session, stream: s, before: force ? before : localInput, measured,
                window: s.compactWindow, config: deps.getConfig(), force,
                start: deps.compact.startBoundary, owns,
                measure: candidate => {
                    const view = withReserve(candidate);
                    const idx = view.messages.indexOf(s.assistant);
                    const base = deps.build.measure?.(view, idx, s.systemPrompt) ??
                        estimateApiMessagesTokens(deps.build.messages(view, idx, s.systemPrompt));
                    return base + (s.continuationPrompt
                        ? estimateApiMessagesTokens([{role: 'user', content: s.continuationPrompt}]) : 0) + tools;
                },
                resume: success => {
                    if (!owns()) return;
                    if (s.stopped) return finishStream(s);
                    if (session.scope !== authority[0] || session.planMode !== authority[1] || session.workspace !== authority[2]) {
                        s.assistant.status = 'error';
                        s.assistant.error = '压缩期间权限、计划模式或工作区改变，已停止续发。';
                        return finishStream(s);
                    }
                    if (s.compactStorageFailure || (force && !success)) return failBudget(s);
                    dispatchPrepared(s, session, drainedSteer, drainedSteerMessages, 'resume');
                },
            });
            if (waiting) return;
            if (force) return failBudget(s);
        }
        // 插桩点 agent/request（Cordis waterfall）：请求发出前，插件可改写 apiMessages；
        // 返回非数组时忽略（防止插件把请求换成垃圾导致整轮崩）。
        // 插件可能原地改写消息或工具。只在请求不变时沿用组装时的实测值，避免重读共享锚点。
        const originalPacket = measured ? packetPrefix(s, apiMessages) : null;
        const requestSources = captureRequestSources(apiMessages);
        const bindObjects=captureObjectRequest(apiMessages);
        if (!s.bridgeAnswer) {
            const hooked = deps.fireHook('agent/request', apiMessages, {
                sessionId: s.sessionId, session, tools: s.tools, roundId: s.roundId,
            });
            if (Array.isArray(hooked)) apiMessages = hooked;
        }
        // 隐私脱敏唯一主插入点：agent/request 插件钩子之后、配对检查与 finalTokens/packetPrefix 之前。
        // 不可变更新不改本地 session.messages；tokenMap 按 session.id 跨轮稳定保证前缀锚点命中。
        const privacyCfg = deps.getConfig() || {};
        if (drainedSteer && drainedSteer.length && s.steerRawMergedFor !== drainedSteerMessages) {
            s.steerRawMergedFor = drainedSteerMessages;
            for (const item of drainedSteer) {
                const own = sharedRawPassTable.consume(item.id);
                if (own && own.size) {
                    s.privacySteerOwnRaws = s.privacySteerOwnRaws || new Map<string, Set<string>>();
                    s.privacySteerOwnRaws.set(String(item.id), own);
                    s.privacyExemptValues = new Set([
                        ...(s.privacyExemptValues ? Array.from(s.privacyExemptValues) : []), ...Array.from(own),
                    ]);
                }
            }
        }
        const protectedTexts = Array.isArray(session.messages)
            ? session.messages.filter((m: any) => m?.crossSession?.privacyOrigin === true && typeof m.content === 'string').slice(-50).map((m: any) => m.content)
            : [];
        let l1Target: {rawInput: string} | undefined;
        if (!s.bridgeAnswer) {
            const beforeAssistant = session.messages.indexOf(s.assistant);
            for (let i = (beforeAssistant < 0 ? session.messages.length : beforeAssistant) - 1; i >= 0; i--) {
                const m = session.messages[i];
                if (m && m.role === 'user' && !m.steer && !m.systemNote && typeof m.content === 'string') {
                    l1Target = {rawInput: m.content};
                    break;
                }
            }
        }
        const privResult = applyOutboundPrivacy(apiMessages, {
            session, accountPrivacy: readPrivacyOwner(s.profileCfg),
            customWords: privacyCfg.privacyCustomWords, style: privacyCfg.privacyStyle,
            privacyKinds: privacyCfg.privacyKinds, mediaMode: privacyCfg.privacyMediaMode,
            exemptValues: s.privacyExemptValues && s.privacyExemptValues.size ? s.privacyExemptValues : undefined,
            l1Target, protectedMessageTexts: protectedTexts, source: 'main', requestSources,
            imageInputDisabled: s.modelEntry?.modalities?.image === false,
        });
        apiMessages = privResult.messages;
        if (privResult.applied && (privResult.count > 0 || privResult.omittedMedia > 0)) {
            recordPrivacyRoundProgress(s.sessionId, privResult.byKind);
        }
        if (drainedSteerMessages && drainedSteerMessages.length && drainedSteer) {
            let steerInfoChanged = false;
            for (const m of drainedSteerMessages) {
                if (m.privacyInfo) continue;
                const info = computeUserPrivacyInfo({
                    content: String(m.content || ''), imageCount: m.images?.length || 0, videoCount: m.videos?.length || 0,
                    session, profileCfg: s.profileCfg,
                    exemptValues: s.privacyExemptValues && s.privacyExemptValues.size ? s.privacyExemptValues : null,
                    customWords: privacyCfg.privacyCustomWords, style: privacyCfg.privacyStyle,
                    privacyKinds: privacyCfg.privacyKinds, mediaMode: privacyCfg.privacyMediaMode,
                });
                if (info) { m.privacyInfo = info; steerInfoChanged = true; }
            }
            if (steerInfoChanged) deps.persistSessions(session);
        }
        if (!s.bridgeAnswer && !hasCompleteToolPairs(apiMessages)) {
            s.compactStorageFailure = '请求中的工具调用与结果未配对，已暂停。请检查会话记录或请求插件。';
            return failBudget(s);
        }
        const finalPacket = measured ? packetPrefix(s, apiMessages) : undefined;
        const finalTokens = originalPacket && originalPacket === finalPacket
            ? measured : estimateApiMessagesTokens(apiMessages) + aiEstimateToolsTokens(s.tools || []);
        if (!s.bridgeAnswer && s.compactWindow > 0 && (finalTokens >= limits.hard ||
            (s.overflowInput > 0 && finalTokens > s.overflowInput * .9))) {
            if (before < limits.hard && finalTokens >= limits.hard)
                s.compactStorageFailure = '请求插件处理后超过发送上限，已暂停。请检查插件附加的内容。';
            return failBudget(s);
        }
        if (s.overflowInput && !allowOverflowRetry(session)) return failBudget(s);
        s.undoPreparedSteer = null;
        s.sentInput = finalTokens;
        s.roundStartedAt = Date.now();
        // 应急收缩首次介入时落一条会话留痕：它只改「发出去的内容」、磁盘历史原样，
        // 面板占用会突然掉一大截（如 85%→64%），不留痕用户无从知晓发生了什么。
        // 触发/解除随估算在 90% 线两侧抖动，冷却由 ai-build-metrics 的 shouldMarkShrinkNote 去重。
        // 注记插在 assistant 占位之前（渲染上出现在本轮回复之前），且不进本轮请求
        // （组装对 kind=slim-note 直接跳过）。
        if (!s.bridgeAnswer && lastBuildShrinkPressure() && session && !session._loadError) {
            const now = Date.now();
            if (shouldMarkShrinkNote(session, now, SHRINK_NOTE_COOLDOWN_MS)) {
                const noteMsg = {
                    role: 'user',
                    kind: 'slim-note',
                    systemNote: true,
                    content: '上下文应急瘦身已介入：本轮请求已把历史工具结果修剪/指针化（会话历史不受影响）',
                    slimNote: {percent: lastBuildShrinkRatio(), keptToolResults: SHRINK_KEEP_TOOL_RESULTS},
                    ts: now,
                    turnStartedAt: 0,
                };
                const insertAt = session.messages.indexOf(s.assistant);
                if (insertAt >= 0) session.messages.splice(insertAt, 0, noteMsg);
                else session.messages.push(noteMsg);
                deps.persistSessions(session);
                deps.audit.logSave(session);
                if (deps.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
            }
        }
        // 来源快照必须在最后一次组装之后、真正发送之前提交：插件的 agent/request 改写与
        // 插话体积回退都已经落定，之后 apiMessages 不会再变。预测只对设置开启的普通单聊建立候选。
        if (!s.bridgeAnswer && deps.nextSuggestion) {
            // 忽略原因：快照只是可选增强，提交失败不影响这一轮请求。
            try {
                deps.nextSuggestion.remember({
                    sessionId: s.sessionId,
                    roundId: s.roundId,
                    messages: apiMessages,
                    tools: s.tools,
                    profileCfg: s.profileCfg,
                });
            } catch (e) { /* 忽略原因：快照只是可选增强，提交失败不影响这一轮请求。 */ }
        }
        // 本轮输入侧估算只存于内存流状态 s（不落 assistant / JSONL）：上游未回 usage 时流结束当场估算直写统计库。
        s.estimatedPromptTokens = finalTokens;
        const id=s.roundId,profile=s.profileCfg;
        if(!s.bridgeAnswer) bindObjects(session,apiMessages,s,()=>ownsTurn(s) && s.roundId===id && !s.stopped && s.profileCfg===profile && deps.sessionById(s.sessionId)===session);
        sendRoundRequest(s, apiMessages, finalPacket);
    }

    // 单次发送：Promise 拒绝与同步异常都汇入 handleRoundSendError（流开始前的失败才有重发机会——
    // 401/403 在状态行冒泡，此刻本轮尚未发出任何流事件，换成员重发不会截断半截流）。
    function sendRoundRequest(s: any, apiMessages: any[], finalPacket?: string) {
        const requestId = s.roundId;
        // 断点续写提示已并入本次 apiMessages：发出即消费，之后的工具续轮 / 下一轮不再重复携带。
        s.continuationPrompt = undefined;
        const failed = (error: unknown) => {
            // 工具续轮沿用同一个流对象，迟到的拒绝还需要按请求 ID 校验归属。
            if (!ownsTurn(s) || s.roundId !== requestId || s.closedRoundId === requestId) return;
            handleRoundSendError(error, s, apiMessages);
        };
        try {
            if (!s.bridgeAnswer) previous.set(s, {
                assistant: s.assistant, size: apiMessages.length, prefix: finalPacket ?? packetPrefix(s, apiMessages),
            });
            const config = deps.getConfig();
            const cfg = inferenceRequestConfig(s.profileCfg, config.profiles, s.sessionId, s.bridgeAnswer ? null : 'chat');
            const result = deps.backend.AISendChat(requestId, cfg, apiMessages, s.tools, config.retryMax);
            if (result && typeof result.then === 'function') result.catch(failed);
        } catch (error) {
            failed(error);
        }
    }

    // 发送失败处理：账号分组轮换端口有机会换成员原样重发（apiMessages / roundId 不变；
    // onRequestError 每次标记一个成员失效，成员有限 → 环必然终止）；无端口 / 无成员可切时
    // 照旧走错误收尾。
    function handleRoundSendError(error: any, s: any, apiMessages: any[]) {
        const message = error?.message || String(error || '请求失败');
        if (s.stopped) {
            s.assistant.status = 'stopped';
            return finishStream(s);
        }
        if (error?.noReplay === true) return finishStreamError(message, s, true);
        if (deps.accountRotation && !s.firstTokenAt && !s.toolCalls.size) {
            const retryCfg = deps.accountRotation.onRequestError(s, message);
            if (retryCfg) {
                const cfgNow = deps.getConfig() || {};
                const sessNow = deps.sessionById(s.sessionId);
                const retryPrivacy = readPrivacyOwner(retryCfg);
                const current = resolveSessionModelRef(sessNow, cfgNow).entry;
                if (current?.model === retryCfg.model) s.modelEntry = current;
                const retryContext = {
                    session: sessNow, customWords: cfgNow.privacyCustomWords, style: cfgNow.privacyStyle,
                    privacyKinds: cfgNow.privacyKinds, mediaMode: cfgNow.privacyMediaMode,
                    imageInputDisabled: s.modelEntry?.modalities?.image === false,
                };
                const previousMessages = apiMessages;
                // 单次放行只授权给「按下发送时的接收目标」：换号重发前把被豁免原值补脱敏并落盘更正气泡提示。
                if (s.privacyExemptValues && s.privacyExemptValues.size) {
                    const prevValues = new Set(Array.from(s.privacyExemptValues));
                    apiMessages = redactValuesOnRotate(apiMessages, s.privacyExemptValues, retryContext, retryPrivacy);
                    s.privacyExemptValues = null;
                    if (sessNow && Array.isArray(sessNow.messages)) {
                        for (let i = sessNow.messages.indexOf(s.assistant) - 1; i >= 0; i--) {
                            const m = sessNow.messages[i];
                            if (m && m.role === 'user' && !m.steer && !m.systemNote) {
                                const nextInfo = computeUserPrivacyInfo({
                                    content: String(m.content || ''), imageCount: m.images?.length || 0, videoCount: m.videos?.length || 0,
                                    session: sessNow, profileCfg: retryCfg, exemptValues: null, rotated: true,
                                    customWords: cfgNow.privacyCustomWords, style: cfgNow.privacyStyle,
                                    privacyKinds: cfgNow.privacyKinds, mediaMode: cfgNow.privacyMediaMode,
                                });
                                if (nextInfo) m.privacyInfo = {...nextInfo, rotated: true};
                                else m.privacyInfo = {mode: 'masked', by: 'account', level: 'l2', count: prevValues.size, byKind: {}, pairs: [], rotated: true};
                                break;
                            }
                        }
                        deps.persistSessions(sessNow);
                        deps.ui.notify({type: 'messages-dirty', sessionId:sessNow.id});
                    }
                } else if (retryPrivacy.enabled || retryContext.imageInputDisabled) {
                    apiMessages = applyOutboundPrivacy(apiMessages, retryContext, retryPrivacy).messages;
                }
                if (apiMessages !== previousMessages) {
                    s.sentInput = estimateApiMessagesTokens(apiMessages) + aiEstimateToolsTokens(s.tools || []);
                    s.estimatedPromptTokens = s.sentInput;
                }
                const nextWindow = Number(retryCfg.contextWindow) || s.compactWindow;
                const rotated = compactLimitsFor(deps.sessionById(s.sessionId), deps.getConfig(), nextWindow, retryCfg.maxTokens);
                if (!s.bridgeAnswer && nextWindow > 0 && s.sentInput >= rotated.hard) return failBudget(s);
                s.compactWindow = nextWindow;
                s.compactLimits = rotated;
                s.profileCfg = retryCfg;
                // 消息头标签跟随本轮实际请求的模型（与 startRound 开头的口径一致）
                if (s.assistant && retryCfg.model) s.assistant.model = retryCfg.model;
                // 换号重发后来源快照以最终发送的 profileCfg 为准：覆盖旧候选（同轮最后一次有效发送）。
                if (deps.nextSuggestion && !s.bridgeAnswer) {
                    try {
                        deps.nextSuggestion.remember({
                            sessionId: s.sessionId,
                            roundId: s.roundId,
                            messages: apiMessages,
                            tools: s.tools,
                            profileCfg: s.profileCfg,
                        });
                    } catch (e) { /* 忽略原因：快照只是可选增强，提交失败不影响本轮请求。 */ }
                }
                sendRoundRequest(s, apiMessages);
                return;
            }
        }
        finishStreamError(message, s);
    }

    function failBudget(s: any) {
        s.overflowRecovered = true;
        s.assistant.status = 'error';
        s.budgetPaused = true;
        deps.queue.pause(s.sessionId);
        s.assistant.error = s.compactStorageFailure || '上下文无法安全发送，已保留进度。请压缩历史或切换更大窗口。';
        finishStream(s);
    }

    function finishStreamError(message: any, target: any, noReplay = false) {
        const current = target;
        if (!ownsTurn(current)) return;
        // 插桩点 agent/request-error（Cordis waterfall）：请求失败时，插件可改写错误文案；
        // 返回非字符串时忽略原文继续。
        let text = String(message || '请求失败');
        const hooked = deps.fireHook('agent/request-error', text, {
            sessionId: current.sessionId, session: deps.sessionById(current.sessionId), roundId: current.roundId,
        });
        if (typeof hooked === 'string') text = hooked;
        const session = deps.sessionById(current.sessionId);
        // 上游可能已处理请求。即使没有首字也不能压缩后重发或让持续模式自动续跑。
        if (noReplay) {
            current.goalFailure = {...current.goalFailure, kind: 'fatal'};
            current.overflowRecovered = true;
        }
        if (!noReplay && session && aiIsContextOverflowError(String(message))) {
            const recover = !current.stopped && !current.overflowRecovered;
            current.overflowRecovered = true;
            if (recover && deps.compact.startBoundary && !current.bridgeAnswer && !current.assistant.content && !current.assistant.reasoning && !current.assistant.thinking &&
                !current.toolCalls.size && !current.firstTokenAt) {
                current.overflowInput = current.sentInput;
                current.roundId += '-overflow';
                dispatchPrepared(current, session, null, null, 'overflow');
                return;
            }
            if (!current.stopped && !current.assistant.content && !current.assistant.reasoning &&
                !current.assistant.thinking && !current.toolCalls.size && !current.firstTokenAt) return failBudget(current);
            current.assistant.status = 'error';
            current.assistant.error = text;
            finishStream(current);
            return;
        }
        current.assistant.status = 'error';
        current.assistant.error = text;
        finishStream(current);
    }

    function finishStream(target: any) {
        // 只收尾指定的那条流：别的会话可能还在生成，不能碰它们的注册与 UI。
        const current = target;
        if (!ownsTurn(current)) return;
        markPrivacyRoundIdle(current.sessionId);
        releaseObjectRequest(deps.sessionById(current.sessionId));
        current.finished = true;
        current.undoPreparedSteer?.();
        current.undoPreparedSteer = null;
        // 回合收尾：日志里落一条 turn/close。崩溃路径走不到这里（进程已死），
        // 由载入时的未闭合回合检测补 crash。
        deps.audit.turnEvent(current.sessionId, current.sessionId + '#' + current.baseRound, 'close',
            current.stopped ? 'stop'
                : (current.assistant && current.assistant.status === 'error' ? 'error' : 'done'));
        // 流已结束：挂起的循环确认卡直接收敛，避免用户对着已结束的轮次点停止。
        deps.ui.notify({type: 'loop-guard-prompt-cancel', stream: current, reason: 'stream-ended'});
        if (current.renderTimer) {
            clearTimeout(current.renderTimer);
            current.renderTimer = 0;
        }
        const wasViewed = deps.visible(current.sessionId);
        deps.ui.notify({type: 'think-time-commit', stream: current});
        deps.ui.notify({type: 'round-timing-commit', stream: current});
        if (current.assistant.status === 'streaming') current.assistant.status = 'done';
        const session = deps.sessionById(current.sessionId);
        if (session) {
            const idx = session.messages.indexOf(current.assistant);
            if (idx >= 0) {
                current.assistant.finishedAt = Date.now();
                const started = Number(current.startedAt) || turnStartAt(session, idx);
                if (started) current.assistant.turnMs = Math.max(0, current.assistant.finishedAt - started);
            }
        }
        deps.ui.notify({type: 'turn-finished', session, assistant: current.assistant, stopped: current.stopped});
        deps.audit.usageFact(current.sessionId, current.assistant, {promptTokens: current.estimatedPromptTokens, stopped: !!current.stopped});
        // 账号分组轮换：自然完成清当前成员的 429 连击（「连续」以成功为界，§3.2）
        if (deps.accountRotation && deps.accountRotation.onSuccess && current.assistant.status === 'done') {
            deps.accountRotation.onSuccess(current);
        }
        // 计划模式的最终计划不在这里落盘：未批准不落盘（对话区入口卡 + 虚拟只读预览），
        // 用户点「执行计划」时才写 <工作区>/.cadt/plan/plan-<会话id>.md（见 acceptPlan 包装）。
        // 轮已结束：steer 窗口关闭。停止 / 抢占 → steer 降级为排队保留（插话是用户说过的话，
        // 随停止消失是 bug——stopGeneration 已先行降级，这里是兜底，两条路径统一口径）；
        // 自然结束同样降级，由下面的 shouldFlush 冲刷（不丢消息，也不需要额外续轮路径）。
        deps.queue.fallbackSteerToQueue(current.sessionId);
        // 停止后暂停态（用户点停止时置 pauseOnce）：排队消息不再自动冲刷，等用户点【继续】。
        // pauseOnce 是「只暂停这一轮」的标记：resume 后起的新轮不该再暂停（否则剩余排队消息
        // 要逐条点【继续】），抢占停掉的轮也不该暂停（抢占语义 = 立即发出 + 后续自动冲刷）。
        if (current.stopped && current.pauseOnce) {
            current.pauseOnce = false;
            deps.queue.pause(current.sessionId);
        }
        const shouldFlush = !deps.queue.isPaused(current.sessionId) && !current.budgetPaused &&
            (deps.queue.hasInterject(current.sessionId) ||
                deps.queue.itemsForSession(current.sessionId).length > 0);
        deps.queue.clearInterject(current.sessionId);
        deps.streams.detach(current);
        if (!deps.streams.anyLive()) {
            deps.ui.notify({type: 'process-ticker-stop'});
        }
        // 本轮文件改动汇总卡（Qoder 风格）：在落盘前追加，保证重放后仍显示
        const reviewTurn = deps.streams.sealReview?.(current);
        deps.ui.notify({type: 'changes-summary', session, mark: reviewTurn ? {...current.changesMark, reviewTurn} : current.changesMark});
        // 回合已收尾：清掉在飞标记（所有结束路径——done/error/stopped——都汇到这里，
        // 包括用户停止的 1.2s 兜底）。残留 = 进程没走到这行就死了。
        if (session) session.turnInFlight = false;
        // 用户在别的会话或面板关着时结束：条目上留一个「已完成未查看」，切回来（或打开面板）才清掉。
        if (session && !current.stopped && !deps.reading(current.sessionId)) {
            if (current.assistant.status === 'done') deps.ui.notify({type: 'session-unread', session, status: 'done'});
            else if (current.assistant.status === 'error') deps.ui.notify({type: 'session-unread', session, status: 'error'});
        }
        deps.persistSessions(session);
        deps.ui.notify({type: 'session-list-dirty'});
        deps.audit.logSave(session);
        if (session) deps.maybeAutoTitle(session);
        // 终态写盘已入队：whenIdle 等队列排空后再释放回合租约；失败则保持锁。
        // 仅接受后端确认停止的纯文本步骤。工具仍在收尾或只收到界面兜底时不能裁剪。
        const stopCompact = current.stopped && current.compactAfterStop && session;
        const safeStop = stopCompact && current.assistant.finishReason === 'stopped' &&
            !current.toolCalls.size && !session.messages.some((m: any) => m.agent?.state === 'running') &&
            compactToolBoundary(session.messages) >= 0;
        if (stopCompact && !safeStop) deps.flash('尚未确认所有操作已结束，已停止且未压缩。');
        const pendingFirst = !!session?.pendingCompact && !session.pendingCompact.needsConfirmation && !current.stopped && !current.overflowRecovered;
        const afterRelease = () => {
            try { afterGoalPipeline(); }
            finally {
                if (session) {
                    try { deps.goal?.afterTurn(session, current); }
                    catch { deps.flash('持续模式状态更新失败', true); }
                }
            }
        };
        const afterGoalPipeline = () => {
            if (current.goalStop) return;
            if (current.budgetPaused) {
                if (!current.compactStorageFailure && session && deps.sessionById(current.sessionId) === session &&
                    !deps.streams.get(current.sessionId) && session.messages.includes(current.assistant)) {
                    storeCompactPause(session, current.compactPinned);
                    if (deps.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:current.sessionId});
                }
                return;
            }
            if (safeStop && deps.sessionById(current.sessionId) === session && !deps.streams.get(current.sessionId)) {
                deps.compact.afterStop?.(session);
                return;
            }
            if (!session || deps.sessionById(current.sessionId) !== session || deps.streams.get(current.sessionId)) return;
            if (deps.queue.isPaused(session.id) || stopCompact) return;
            if (pendingFirst && (deps.compact.runPending(session) || session.pendingCompact?.waitingForSlot)) return;
            if (shouldFlush || deps.queue.itemsForSession(session.id).length) {
                deps.queue.flush(session.id);
                return;
            }
            if (current.stopped) return;
            // 轮末没有待发的主请求，不因占用达到阈值而单独发起摘要。
            if (!current.overflowRecovered && current.assistant.status === 'done') deps.compact.clearLoopCounts(session.id);
            deps.queue.flushNotices(session.id);
        };
        if (current.leaseHeld) {
            current.leaseHeld = false;
            deps.releaseTurnLease(current.sessionId, afterRelease);
        } else afterRelease();
        // 「是不是活动会话」由宿主判断（两边都握着这个事实）：模块只报「这条流的监视可以同步了」。
        deps.ui.notify({type: 'session-watch', sessionId: current.sessionId});
        if (session && wasViewed) {
            // 正在看的这一轮结束了才重建消息区；后台会话只更新列表与未读标记。
            deps.ui.notify({type: 'messages-dirty', sessionId:current.sessionId});
        }
        if (wasViewed) {
            deps.ui.notify({type: 'streaming-ui', sessionId:current.sessionId});
            deps.ui.notify({type: 'context-count-dirty', sessionId:current.sessionId});
            // 本轮发送时的提示词含当次附件；结束后按下一轮重新估算（附件已清空）。
            deps.ui.notify({type: 'system-prompt-estimate-dirty', sessionId:current.sessionId});
            deps.ui.notify({type: 'scroll-button-dirty', sessionId:current.sessionId});
            deps.ui.notify({type: 'composer-takeover-dirty', sessionId:current.sessionId});
        }
        if (shouldFlush && current.stopped && session) {
            // 抢占 / 停止窗口的消息要立即发出：待批准的计划卡收起让路（只改显示、计划保持
            // pending，队列上方有「计划等待批准 · 查看」入口可回到批准卡）。同时兜住抢占
            // 瞬间计划尚未提交、收尾时才 pending 的工具竞态；普通停止（无待发消息）与
            // 自然结束不收卡（自然结束的排队消息按既定语义等用户处理计划）。
            const plan = deps.planApproval.message(session);
            const planKey = plan ? planApprovalKey(session, plan) : '';
            if (plan && !deps.planApproval.isDismissed(planKey)) {
                deps.planApproval.dismiss(planKey);
                deps.ui.notify({type: 'composer-takeover-dirty', sessionId:current.sessionId});
                deps.ui.notify({type: 'message-queue-dirty'});
            }
        }
        // 轮次完成后自动补查「当前会话绑定账号」的用量（cc-switch 式）：
        // fire-and-forget——不 await、不 flash、不弹用量层，失败只落 error 缓存，全程静默；
        // 走 queryAccountUsage 的 autoIntervalMin 节流，避免每轮真发请求（0 = 有缓存就不再查）。
        // 只认正在查看且自然完成的轮：后台会话 / 停止 / 报错都不打扰。
        if (session && !current.stopped && current.assistant.status === 'done' && deps.reading(session.id)) {
            const quotaProfile = resolveSessionModelRef(session, deps.getConfig()).profile;
            const quotaUsage = quotaProfile && normalizeUsageConfig(quotaProfile.usage);
            if (quotaProfile && quotaUsage && quotaUsage.enabled) {
                void deps.usage.queryAccount(quotaProfile).then(() => {
                    // 补查期间可能已切会话：只刷新仍属于该会话的胶囊
                    if (deps.reading(session.id)) deps.ui.notify({type: 'quota-pill-dirty', sessionId: current.sessionId});
                }).catch(() => {
                    // 尽力而为的后台补查：查询管线本身不抛，这里兜住意外并静默忽略
                });
            }
        }
        // 预测下一句的检查点放在最后：发送 / 通知冲刷 / 压缩调度都已获得启动机会，
        // 再用它们的「准备中 / 在途」状态判定（见 ai/chat/ai-next-suggestion.ts 的 canSuggest）。
        // 延后一个 tick，让同步调度里的压缩准备与排队起轮先落地；任何新轮都会让候选失效。
        // **不在这里判「正看着 / 面板开着」**：那时用户往往已经切到别的会话，协调器会把这次完成
        // 检查点挂起，切回该会话或压缩结束时再补发（resume）。
        if (deps.nextSuggestion && session) {
            const meta = {
                sessionId: current.sessionId,
                roundId: current.roundId,
                stopped: !!current.stopped,
                status: current.assistant && current.assistant.status,
                finishReason: current.assistant && current.assistant.finishReason,
                naturalEnd: !!current.naturalEnd,
                sourceReusable: !!current.sourceReusable,
                assistant: current.assistant,
            };
            setTimeout(() => {
                // 忽略原因：预测失败没有任何用户可见后果，协调器内部也会吞错。
                try { deps.nextSuggestion!.complete(meta); } catch (e) {}
            }, 0);
        }
    }

    return {startRound, finishStreamError, finishStream};
}
