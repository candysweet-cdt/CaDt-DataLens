// ai-tool-round.ts：一个工具批次的执行编排（TE3 自 ai-panel.js 闭包迁出）。
//
// 它不执行工具——执行体在 ai-panel.js 的 executeTool / executeToolInner（AGENTS.md 的硬规则：
// 插桩顺序计划模式闸 → mcp__/plugin__ 旁路 → deny 兜底 → 查表 → 预载 → switch 必须留在入口）。
// 本模块只负责「怎么分批、并发还是串行、跑完怎么落卡片与审计、再回到下一轮请求」。
//
// 三条约定：
//   ① 并发的只是「跑工具」这段等待：消息 push 在第一个 await 之前，所以无论并发与否，
//      messages 顺序都等于模型的调用顺序；
//   ② 被顶替 / 已停止的流不再继续批次（每批前后都查身份，停止时还要结算在跑的工具）；
//   ③ 心跳只为喂 Go 侧的空闲看门狗（用户可配 30–3600s、默认 300s，见 internal/aitransport/types.go），
//      工具结束必须停（saveToolTiming 里统一收）；周期必须比看门狗短，见 toolHeartbeatIntervalMs。
import {pendingCompactEffect} from '../chat/ai-compact-continuity.ts';
import {sealCompactObservation} from '../chat/ai-compact-evidence.ts';
import {planToolBatches, resolveToolParallelLimits} from '../tools/ai-tool-schedule.ts'
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';;
import {detectFenceToolMisuse, fenceToolMisuseMessage} from '../tools/ai-tool-args.ts';
import {persistBudgetText, spillWanted} from '../chat/ai-context-slim.ts';
import {assistantMessagesSinceTodoAnchor, todosReminderDue, todosReminderText} from '../chat/ai-todos.ts';
import {wrapTurnReminder} from '../chat/ai-turn-reminder.ts';
// C 类纯函数：工具参数摘要（依赖倒置 R1，原本经 deps 从宿主转发）。
import {toolArgsSummary} from '../tools/ai-tool-card-text.ts';
// 心跳周期按请求的空闲超时派生（写死 45s 会在 idle ≤ 45s 时跑输 Go 侧看门狗）。
import {toolHeartbeatIntervalMs} from '../core/ai-config-model.ts';
import {toolResultFailure} from '../chat/ai-tool-failure-guard.ts';

// UI 事件（R7）：工具批次对 UI 的全部影响——卡片增删 / 计数 / 通知，宿主分派表落 render 函数。
export type ToolRoundUiEvent =
    | {type: 'messages-dirty'; sessionId:string; keepScroll?: boolean}
    | {type: 'streaming-ui'; sessionId:string}
    | {type: 'tool-card-appended'; session: any; toolMessage: any}
    | {type: 'tool-wrap-refreshed'; session: any; toolMessage: any}
    | {type: 'tool-images-flushed'; session: any}
    | {type: 'think-time-commit'; stream: any}
    | {type: 'notify'; sessionId:string; text: string; isError?: boolean};

// —— 同域端口（R7）——
export type ToolRoundStreamsPort = {
    get: (sessionId: any) => any;
};
export type ToolRoundSessionsPort = {
    byId: (id: any) => any;
};
export type ToolRoundViewPort = {
    visible:(id:string)=>boolean;
};
// 作用域能力：可用工具集 / 路径解析 / 文本脱敏——都由「会话作用域」派生。
export type ToolRoundScopePort = {
    tools: (...args: any[]) => any;
    resolvePath: (value: any, session: any) => any;
    redact: (text: any, session: any) => any;
};
export type ToolRoundAuditPort = {
    toolEvent: (session: any, id: any, name: any, kind: string, ok?: boolean) => void;
    approvalEvent: (session: any, id: any, approval: any, name: any) => void;
    activity: (kind: string, text: string, meta: any) => void;
};
export type ToolRoundWipeguardPort = {
    begin: () => void;
    end: () => void;
};

export type AIToolRoundDeps = {
    backend: any;
    getConfig: () => any;                     // B 模型解析需要活引用
    ui: {notify: (event: ToolRoundUiEvent) => void};  // D UI 出口
    streams: ToolRoundStreamsPort;
    sessions: ToolRoundSessionsPort;
    view: ToolRoundViewPort;
    scope: ToolRoundScopePort;
    audit: ToolRoundAuditPort;
    wipeguard: ToolRoundWipeguardPort;
    // —— 工具执行入口（插桩在宿主，本模块只调这一个口） ——
    executeTool: (name: string, args: any, ctx: any) => Promise<any>;
    settleInterruptedTool: (...args: any[]) => any;
    // —— 审计 / 留痕 ——
    // —— 回合推进（由 round-runner 提供） ——
    startRound: (stream: any) => any;
    finishStream: (stream: any) => any;
    // —— 落盘 / 渲染 ——
    persistSessions: (...args: any[]) => any;
    // —— 信箱 / 会话 ——
    foldAgentNotices: (...args: any[]) => any;
    newAssistantMessage: (...args: any[]) => any;
    // —— wipe-guard 活跃度（两个宿主 let，收成一对动作） ——
};

export function createAIToolRound(deps: AIToolRoundDeps) {
    async function handleToolRound(s: any, calls: any, argErrors: any) {
        if (deps.streams.get(s.sessionId) !== s) return;
        const session = deps.sessions.byId(s.sessionId);
        if (!session) {
            deps.finishStream(s);
            return;
        }
        deps.ui.notify({type: 'think-time-commit', stream: s});
        deps.persistSessions();
        const requestingAssistant = s.assistant;
        const blocked = calls.some((call:any)=>pendingCompactEffect(session,call));
        const toolStartedAt = Date.now();
        let toolTimingSaved = false;
        const saveToolTiming = () => {
            if (toolTimingSaved) return;
            toolTimingSaved = true;
            stopToolHeartbeat();
            if (!requestingAssistant) return;
            requestingAssistant.toolMs = (Number(requestingAssistant.toolMs) || 0) + Math.max(0, Date.now() - toolStartedAt);
            deps.persistSessions();
        };
        // 工具执行/等待用户输入期间没有网络数据，Go 侧的空闲看门狗会误杀挂起的流
        // （ask_user 回答慢、wait_agent 长等必触发）。心跳定期重置看门狗，直到工具循环结束。
        // 周期按本次请求的空闲超时派生——写死 45s 会在 idle ≤ 45s 时跑输看门狗。
        const heartbeatMs = toolHeartbeatIntervalMs((deps.getConfig() || {}).idleTimeoutSec);
        let toolHeartbeat = 0;
        const startToolHeartbeat = () => {
            if (toolHeartbeat || !deps.backend.AITouchStream) return;
            toolHeartbeat = setInterval(() => {
                if (deps.streams.get(s.sessionId) !== s) {
                    stopToolHeartbeat();
                    return;
                }
                try {
                    if (deps.backend.AITouchStream) deps.backend.AITouchStream(s.sessionId);
                } catch (e) {}
            }, heartbeatMs);
        };
        const stopToolHeartbeat = () => {
            if (toolHeartbeat) {
                clearInterval(toolHeartbeat);
                toolHeartbeat = 0;
            }
        };
        startToolHeartbeat();
        const allowedTools = new Set((s.tools || deps.scope.tools(s.scope, s.plan, deps.sessions.byId(s.sessionId))).map((tool: any) => tool.name));
        // 单个调用的完整执行（建 tool 消息 → 跑工具 → 落盘 → 留痕 → 刷新卡片）。
        // 并发的只是「跑工具」这段等待；消息 push 在第一个 await 之前发生，所以
        // 无论并发与否，messages 顺序都等于模型的调用顺序。
        const runToolCall = async (call: any) => {
            if (s.stopped || deps.streams.get(s.sessionId) !== s) return;
            const toolMessage: any = {
                role: 'tool',
                toolCallId: call.id,
                name: call.name,
                arguments: call.arguments,
                content: '',
                status: 'running',
                ts: Date.now(),
            };
            session.messages.push(toolMessage);
            if (deps.view.visible(session.id)) deps.ui.notify({type: 'tool-card-appended', session, toolMessage});
            // 工具调用审计（S5）：start / end 各一条，与 turn 事件共用追加通道。
            deps.audit.toolEvent(session, call.id, call.name, 'start');
            const privateError = call.name === 'read_reference' ? '引用读取未完成' : call.name === 'consult_advisor' ? '顾问咨询未完成' : '';
            const auditName = call.name + ' ' + (privateError || call.name.startsWith('browser_') || call.name === 'hidden_browser_read'
                ? '' : toolArgsSummary(call.arguments));
            // 参数彻底无法修复：不执行工具，把错误作为工具结果回给模型，让它重新发起调用。
            const invalidArgs = blocked ? '本批未执行。先前同一操作的结果未知，请核对后再继续。' : argErrors && argErrors.get(call.id);
            if (invalidArgs) {
                toolMessage.status = 'error';
                toolMessage.content = invalidArgs;
                // 引用凭据与顾问问题不进入操作记录，连无效参数的原始报错也不保留。
                deps.audit.activity('ai.tool', auditName, {status: 'error', ms: 0,
                    error: call.name === 'consult_advisor' ? '顾问咨询参数无效' : privateError || invalidArgs.slice(0, 120)});
                deps.audit.toolEvent(session, call.id, call.name, 'end', false);
                deps.persistSessions();
                deps.ui.notify({type: 'tool-wrap-refreshed', session, toolMessage});
                return;
            }
            const toolExecStart = Date.now();
            let result = null;
            try {
                // 白名单拒绝：先识别「可视化围栏语言被误当工具名」这一特定误用，给模型可纠正的
                // 文案；其余真正的越权调用保持原提示不变。
                if (!allowedTools.has(call.name)) {
                    const fenceLang = detectFenceToolMisuse(call.name);
                    throw new Error(fenceLang
                        ? fenceToolMisuseMessage(fenceLang)
                        : '当前范围不允许工具：' + call.name);
                }
                const parsed = call.arguments ? JSON.parse(call.arguments) : {};
                // wipe-guard AI 活跃度：在途工具计数（critical 判停用）
                deps.wipeguard.begin();
                try {
                    try {
                        result = await deps.executeTool(call.name, parsed, {session, toolMessage, stream: s});
                    } catch (error) {
                        if (!toolMessage.activityStatus && ['write_file','edit_file','delete_path','apply_patch'].includes(call.name))
                            toolMessage.activityStatus = 'outcome-unknown';
                        throw error;
                    }
                } finally {
                    deps.wipeguard.end();
                }
            } catch (e) {
                if (deps.streams.get(s.sessionId) === s && !s.stopped) {
                    toolMessage.status = 'error';
                    toolMessage.content = '工具执行失败：' + deps.scope.redact(((e as any) && (e as any).message) || e, session);
                    if (call.name === 'spawn_agent' && toolMessage.agent && toolMessage.agent.state === 'running') {
                        toolMessage.agent.state = 'error';
                        toolMessage.agent.summary = '子代理启动失败：' + deps.scope.redact(((e as any) && (e as any).message) || e, session);
                    }
                }
            }
            if (deps.streams.get(s.sessionId) !== s || s.stopped) {
                saveToolTiming();
                deps.settleInterruptedTool(session, toolMessage);
                return;
            }
            // 无返回值的工具也已结束。留在 running 会让请求组装丢掉这对调用与结果。
            if (result != null || toolMessage.status === 'running') {
                const resultText = String(result ?? '');
                // 参数/权限等拒绝以 tool:error 正常返回而不是抛错；卡片与审计仍须标成错误。
                toolMessage.status = (call.name === 'browser_batch' && toolMessage.activityStatus === 'error')
                    || !!toolResultFailure(call.name, resultText) ? 'error' : 'done';
                toolMessage.content = resultText;
            }
            // 超阈值的工具结果先落盘：全文进 ai-artifacts/，落盘历史与请求两侧都只发
            // 头尾预算 + 指针（S3 落盘预算化，ai-context-slim.js 的 persistBudgetText；
            // 请求组装对已预算消息透传，不再二次修剪）。跳过条件：计划模式（零副作用
            // 契约）、结果未成功、后端缺绑定。写失败什么都不做，组装时退回「修剪中段」。
            if (toolMessage.status === 'done' && !session.planMode && deps.backend.AIArtifactWrite &&
                spillWanted(call.name, toolMessage.content)) {
                try {
                    toolMessage.artifactPath = await deps.backend.AIArtifactWrite(
                        session.id, call.id, toolMessage.content);
                } catch (e) {
                    toolMessage.artifactPath = '';
                }
                if (toolMessage.artifactPath) {
                    // S3：历史（JSONL 与内存）只留预算后内容，全文留在 artifact 文件——
                    // 单条消息体积从此有界，长文本调研类会话的磁盘增速降一个数量级。
                    toolMessage.content = persistBudgetText(call.name, toolMessage.content, toolMessage.artifactPath);
                    toolMessage.persistBudgeted = true;
                }
            }
            sealCompactObservation(toolMessage);
            // 操作留痕：工具执行摘要（不记返回正文；命令沿用审批展示口径截 120 字）。
            // activityStatus 是工具自己给出的「留痕状态覆盖」：沙箱拒绝 / 沙箱不可用 /
            // 作业归属拒绝各自成一种 status，优先于 done / error（否则拒绝会被记成普通成功）。
            const logStatus = toolMessage.activityStatus
                || (toolMessage.status === 'error' ? 'error' : 'done');
            deps.audit.activity('ai.tool', auditName, {
                status: logStatus,
                ms: Math.max(0, Date.now() - toolExecStart),
                error: toolMessage.status === 'error' ? privateError || String(toolMessage.content || '').slice(0, 120) : undefined,
                ...(toolMessage.sandbox ? {sandbox: toolMessage.sandbox} : {}),
            });
            // 工具 end 事件 + 审批裁定事件：ok 以工具消息终态为准（sandbox 拒绝等覆盖态算失败）。
            deps.audit.toolEvent(session, call.id, call.name, 'end', toolMessage.status !== 'error');
            if (toolMessage.approval) deps.audit.approvalEvent(session, call.id, toolMessage.approval, call.name);
            deps.persistSessions();
            deps.ui.notify({type: 'tool-wrap-refreshed', session, toolMessage});
        };
        // 执行批次：资源不冲突的相邻/连续调用并发跑，其余串行（规则见 ai-tool-schedule.ts）。
        // 审批不再强制串行：pendingRegistry 按插入序排队，composer 接管区一次显示一条、
        // 裁定后自动显示下一条（pending-registry.ts / ai-takeover.ts 的 updateComposerTakeover）。
        // 写路径按真实文件资源判冲突（不同路径可并发、同路径/父子路径串行）；工作区外路径
        // 经越界错误携带的 absPath 仍能解析出资源键；解析不出的调用按 barrier 退回串行。
        const resolveCallPath = (raw: any) => {
            const text = String(raw == null ? '' : raw).trim();
            if (!text) return null;
            try {
                const resolved = deps.scope.resolvePath(text, session);
                return resolved ? String(resolved) : null;
            } catch (e: any) {
                if (e && e.outOfWorkspace && typeof e.absPath === 'string' && e.absPath) return e.absPath;
                return null;
            }
        };
        // 各并发等级的单批上限来自 AI 配置（设置 → AI → 工具并行），缺省/非法值由解析函数回落默认。
        // 总开关关闭（toolExecEnabled=false）时不分批：每个调用自成一批，逐条串行。
        const roundConfig = deps.getConfig();
        const parallelLimits = resolveToolParallelLimits(roundConfig);
        const parallelEnabled = !roundConfig || roundConfig.toolExecEnabled !== false;
        const groups = parallelEnabled
            ? planToolBatches(calls, resolveCallPath, parallelLimits, !!session.browserTabId && !session.browserTabAdopted)
            : (Array.isArray(calls) ? calls.filter(Boolean).map((call: any) => [call]) : []);
        for (const group of groups) {
            if (deps.streams.get(s.sessionId) !== s || s.stopped) {
                saveToolTiming();
                return;
            }
            if (group.length === 1) {
                await runToolCall(group[0]);
                continue;
            }
            // allSettled 语义：一个调用的收尾代码抛异常（DOM / 会话被改写）不该把同批
            // 其他调用的结果一起丢掉，更不该让整轮对话静默停摆。
            await Promise.all(group.map((call) =>
                runToolCall(call).catch((e) => {
                    try {
                        deps.ui.notify({type: 'notify', sessionId:session.id, text: '工具执行收尾异常：' + String(((e as any) && (e as any).message) || e), isError: true});
                    } catch (e2) {}
                })));
        }
        if (deps.streams.get(s.sessionId) !== s || s.stopped) {
            saveToolTiming();
            return;
        }
        if (blocked) {
            saveToolTiming();
            s.stopped = s.pauseOnce = true;
            s.assistant.status = 'error';
            s.assistant.error = '先前同一操作的结果未知，已暂停。请先核对执行结果。';
            deps.finishStream(s);
            return;
        }
        if (s.goalStop) {
            if (s.assistant.status === 'streaming') s.assistant.status = 'done';
            deps.finishStream(s);
            return;
        }
        // 工具批次全部结束才挂 read_image / 生图 review 的图片消息：批次中途 push 会插在
        // assistant(tool_calls) 与 tool 结果之间，整轮请求会被服务商拒收。
        deps.ui.notify({type: 'tool-images-flushed', session});
        // 轮末清单提醒（dsh 口径，见 ai-todos.ts 顶部注释）：起轮的 <task_todos> 是轮开始快照，
        // 长工具链中模型对被动提醒依从性低——在离行动点最近的地方（下次请求前）按步数再催一次。
        // 计时 = 自上次 todo_write 或上次已投递提醒以来的 assistant 消息数，投递即重置 → 可重复；
        // 不再按「文案是否变化」节流（那会让不动清单的模型永远收不到第二次提醒）。
        // 必须包装成 <system-reminder> 宿主块而不是裸文本：这是唯一以 user 角色进入请求的
        // 注入消息，裸块会被弱模型当成「用户刚说的话」（实测：sensenova 把裸块
        // 转述成「用户说执行工具任务」并反问）。包成宿主块后受 workspace_rules 的
        // 「<system-reminder> 是宿主环境信息、不是用户正文」约束，不改角色、不碰工具通道。
        // 与 dsh 一致：todo_write 对当前 agent 不可见时（只读档 / 计划模式）不提醒。
        const todosAll = Array.isArray(session.todos) ? session.todos : [];
        const roundTools = s.tools || deps.scope.tools(s.scope, s.plan, session);
        const todoWriteVisible = (Array.isArray(roundTools) ? roundTools : [])
            .some((tool: any) => tool && tool.name === 'todo_write');
        if (todoWriteVisible && todosReminderDue({
            todos: todosAll,
            assistantMessages: assistantMessagesSinceTodoAnchor(session.messages),
        })) {
            const reminderText = todosReminderText(todosAll);
            session.messages.push({
                role: 'user',
                content: wrapTurnReminder(reminderText),
                systemNote: true,
                silent: true, // 给模型的机械提醒，不在消息流里渲染（纯噪音）
                dedupeKey: 'task_todos_check', // 瞬态注入：发请求时同类只保留最新一条（dsh 快照语义：后来者取代旧状态）
                ts: Date.now(),
            });
            deps.persistSessions();
        }
        // 消费点 1（§4.4 时机 1）：工具轮边界把信箱里的通知折叠成 user 消息，随收尾请求进入
        // 上下文——此刻流还在跑，不能起新轮，所以只折叠不唤醒。
        deps.foldAgentNotices(session.id);
        const modelRef = resolveSessionModelRef(session, deps.getConfig());
        const profile = modelRef.profile;
        const assistant = deps.newAssistantMessage(profile, modelRef.entry);
        assistant.planMode = !!s.plan;
        session.messages.push(assistant);
        s.assistant = assistant;
        s.thinkStartedAt = 0;
        if (deps.view.visible(session.id)) {
            deps.ui.notify({type: 'messages-dirty', sessionId:session.id, keepScroll: true});
            deps.ui.notify({type: 'streaming-ui', sessionId:session.id});
        }
        saveToolTiming();
        deps.startRound(s);
    }

    return {handleToolRound};
}
