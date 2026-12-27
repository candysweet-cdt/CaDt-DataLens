// ai-external-tool-exec.ts：MCP / 插件工具 / 外部能力来源的**审批与执行链**
// （AP-16c 自 ai-panel.js 抽出，258 行）。
//
// 为什么整段搬：这八个函数互相咬合，完整描述同一件事——「外部工具怎么被审批、怎么被执行」。
// 它们原先藏在 `session_history` 这个分节名下（只有 8 行真是 session_history），
// 任何人想改 MCP 审批都找不到。搬完之后「改审批语义要动哪几处」打开一个文件就能看全。
//
// 三条**改动时必须逐字保留**的不变量（都有事故/审查背景）：
//   ① 桌面闸在审批链**之前**：未启用时连审批卡都不该弹（审查 P1-1——
//      能力路由曾绕过派发闸直达审批链）。收口放在 invokeMcpToolWithApproval 开头，
//      executeMcpTool 与 invokeExternalMcp 两个调用方共用这一处。
//   ② 插件工具「下发时过滤 + 执行前重判」双闸：档位可能回合中途变、插件可能被卸载、
//      授权也可能被用户改动，执行前重判是最后一道闸。
//   ③ longRunning 插件工具**不套超时**：超时只丢结果、不中断插件（插件可能在做
//      不可中断的外部调用），跑满上限时副作用已经发生而结果被静默扔掉，比超时本身更危险。
//
// 状态边界（arch-policy R7）：模块零写宿主闭包状态。唯一看起来像"写"的是
// ctx/session 上的字段（工具语义，参数对象），以及经 deps.mcpLogActivity / deps.logPermission
// 落留痕——那两条都在宿主侧实现，模块不碰留痕容器本身。

import {matchCommandRule} from '../security/ai-command-rules.ts';
import {workspaceDataContainer} from '../../core/workspace/workspace-profile-path.ts';
import {decidePermission} from '../security/ai-permissions.ts';
import {toolErrorText} from '../chat/ai-tool-failure-guard.ts';
import {externalAvailableBackends, externalBackendPublicName} from './ai-external-tools.ts';
import {isDesktopToolName} from './ai-desktop-control.ts';
import {desktopOutcomeOf, desktopRetryable} from './desktop-receipt.ts';
import {buildDesktopApproval, desktopApprovalNote, type DesktopDecision} from '../desktop/app-approval.ts';

class DesktopAppDenied extends Error {}

// A transport closure is not a not_sent receipt; deny capability fallback.
function desktopWriteMayBeInFlight(name: string, input: any) {
    const raw = name.replace(/^mcp__windows__/, '');
    if (raw === 'App') return String(input?.mode || '').toLowerCase() !== 'packages';
    if (raw === 'Find') return !!input?.action && String(input.action).toLowerCase() !== 'list';
    if (raw === 'Clipboard') return String(input?.mode || '').toLowerCase() !== 'get';
    return ['Click','Type','Scroll','Move','Shortcut','Act','Batch','MultiEdit','MultiSelect'].includes(raw);
}
import type {McpCallDetail} from './ai-desktop-screenshot.ts';
import {withCtx, pluginCtxBase, PLUGIN_CTX_ORIGINS} from '../../plugin/context/plugin-ctx.ts';

// decidePermission 的入参是本域权限链的真源（scope 的四档联合 / rules 的桶结构）——
// 注入的 scopeOf / projectRules 必须与其对齐，别处再手写一份就会漂移。
type DecideInput = NonNullable<Parameters<typeof decidePermission>[0]>;
type AIScope = NonNullable<DecideInput['scope']>;
type AIPermissionRules = NonNullable<DecideInput['rules']>;

/** 插件 AI 工具（plugin/registries/plugin-tools.ts 的注册项）最小消费面。 */
type PluginToolLike = {
    name: string;
    pluginId: string;
    pluginName: string;
    longRunning?: boolean;
    timeoutMs: number;
    execute: (input: unknown, ctx: unknown) => unknown | Promise<unknown>;
};

export type ExternalToolExecDeps = {
    /** 权限判定、项目规则与命令审批（同一域，读写同源）。 */
    permissions: {
        /** 当前会话权限档。 */
        scopeOf: (session: unknown) => AIScope;
        /** 项目权限规则（带缓存，false = 不强制重读）。 */
        projectRules: (force: boolean, session?: unknown) => Promise<AIPermissionRules>;
        /** 会话级命令规则表（命令族 / 精确匹配的来源）。 */
        commandRulesFor: (session: unknown) => unknown;
        /** 审批判定落留痕（allow/deny 才写活动日志，ask 只是弹窗）。 */
        log: (kind: string, subject: string, decision: string, source: string, rule: string | undefined, extra?: unknown) => void;
        /** 命令审批卡（MCP / 插件 / 外部上传共用）。 */
        requestCommandApproval: (session: unknown, toolMessage: unknown, info: {
            command: string; cwd: string; tool: string;
        }) => Promise<{approved: boolean; cancelled?: boolean}>;
    };
    /** MCP 域：模块句柄 + 留痕 + 外部工具配置/名称/来源。 */
    mcp: {
        /** MCP 模块（routeInfo / callTool）；未配置时为空。 */
        mod: {
            routeInfo: (publicName: string) => unknown;
            callTool: (name: string, args: unknown, sessionId?: string, timeoutMs?: number, scope?: string) => Promise<string>;
            /** 同一次调用连结构化结果一起返回（宿主放行的结果图）；旧后端 / 没接时为空，退回 callTool。 */
            callToolDetailed?: (name: string, args: unknown, sessionId?: string, timeoutMs?: number, scope?: string, review?: DesktopDecision) => Promise<McpCallDetail>;
        };
        /** MCP 调用留痕（只记结构不记值）。 */
        logActivity: (route: unknown, name: string, input: unknown, status: string, ms: number) => void;
        /** 外部工具配置活引用（v3：capabilities 是能力槽的有序后端列表）。 */
        config: () => {mcpBindings?: Record<string, string>; capabilities?: Record<string, any>};
        toolNames: () => string[];
        /** 反查 (来源, 原始工具) 的公开名（带 hash 的路径只能从快照查）。 */
        publicNameOf?: (source: string, tool: string) => string;
        /** 服务商主机名（按能力绑定的那一家取；不传能力时退回第一家已启用条目）。 */
        providerHost: (capability?: string) => string;
    };
    /** 插件域。 */
    plugin: {
        /** 插件工具模块；未装插件时为空。 */
        toolsMod: {
            getPluginTool: (fullName: string) => PluginToolLike | null;
            toolIsAvailable: (tool: PluginToolLike, auth: unknown, scope: string, planMode: boolean) => boolean;
        } | null;
        /** 插件工具授权表（按插件 id 读配置）。 */
        auth: () => unknown;
    };
    /** 桌面控制域。 */
    desktop: {
        hold?: (...args: any[]) => Promise<any>;
        flash?: (msg: string, error?: boolean) => void;
        /** 桌面控制模块（会话级启用 / 控制模式状态）。 */
        mod: {
            enabledOn: (session: unknown) => boolean;
            activeOn: (session: unknown) => boolean;
            ownerFor?: (session: unknown) => string | undefined;
            activeInfo?: (session: unknown) => {reason?: string} | null;
            coachFor?: (session: unknown) => ((name: string, input: unknown, result: McpCallDetail, image: string) => string) | undefined;
        };
        /**
         * 截图直达模型（ai-desktop-screenshot.ts）：结果带宿主放行的图时把它附进对话，
         * 返回最终给模型的文本。没接时结果里只有路径（模型自己调 read_image）。
         */
        attachScreenshot?: (result: McpCallDetail, toolName: string, route: unknown, input: unknown, ctx: any) => Promise<string>;
    };
    /** 子代理通知投递。 */
    deliverAgentNotice: (session: unknown, notice: unknown) => {ok?: boolean} | null | undefined;
    /** 会话作用域根。 */
    sessionScopeRoot: (session: unknown) => string;
    /** 路径归一（纯函数，依赖 session 域的 normalizePath，暂留注入）。 */
    aiPathKey: (path: string) => string;
};

/**
 * deps：权限判定、审批卡、MCP / 插件模块与留痕。模块内零写宿主状态。
 */
export function createExternalToolExec(deps: ExternalToolExecDeps) {
    const {permissions, mcp, plugin, desktop, deliverAgentNotice, sessionScopeRoot, aiPathKey} = deps;

    // 桌面工具派发闸：未启用 → 硬拒绝（提示可申请）；已启用但未进入控制模式 → 提示先进入。
    // 闸在审批链之前：未授权时连审批卡都不该弹。收口在 invokeMcpToolWithApproval 开头
    // （executeMcpTool 与能力来源绑定两个调用方共用），这里只是函数定义。
    function desktopDispatchGate(name: string, session: any) {
        if (!isDesktopToolName(name)) return null;
        if (!desktop.mod.enabledOn(session)) {
            return '桌面控制未开启：请用户在权限面板打开「桌面控制」，'
                + '或用 app_control 的 request_desktop_control 向用户申请（需要用户在审批卡上批准）。';
        }
        if (!desktop.mod.activeOn(session)) {
            return '桌面工具 ' + name + ' 需要先进入控制模式：调用 windows_control_mode（action=enter），'
                + '下一轮请求即可调用；任务结束记得 action=exit 交还控制权。';
        }
        return null;
    }

    // The worker can only issue a pre-action challenge. Retry exactly once,
    // after a real decision on this live tool call. Never parse tool text for
    // instructions, and never fall back to another provider on refusal.
    async function callDetailed(name: string, args: any, ctx: any, owner: string, timeout?: number, scope?: AIScope) {
        const session = ctx?.session, message = ctx?.toolMessage;
        const call = mcp.mod.callToolDetailed!;
        if (!isDesktopToolName(name) || !desktop.hold) return call(name, args, owner, timeout, scope);
        if (message?.interrupted || ctx?.signal?.aborted) throw new DesktopAppDenied('桌面操作已取消。');
        const action = String(message?.toolCallId || '');
        const sessionId = session?.id;
        const current = () => !!(action && sessionId && ctx.session === session && ctx.toolMessage === message
            && session.id === sessionId && !message.interrupted && !ctx.signal?.aborted
            && message.toolCallId === action && !desktopDispatchGate(name, session)
            && desktop.mod.ownerFor?.(session) === owner && permissions.scopeOf(session) === scope);
        const result = await call(name, args, owner, timeout, scope, {action});
        if (!result.desktopReview) {
            if (result.isError && desktopOutcomeOf('', result)?.code === 'app_blocked') throw new DesktopAppDenied(result.text);
            return result;
        }
        const review = result.desktopReview;
        if (!current() || scope === 'full' || !result.isError) throw new DesktopAppDenied('桌面审批已失效，未执行。');
        const approval = buildDesktopApproval(review, name, args, session, desktop.mod.activeInfo?.(session)?.reason, current);
        if (!approval) throw new DesktopAppDenied('桌面应用身份无效，未执行。');
        const answer = await desktop.hold(session, message, approval, '桌面应用操作需要你确认。');
        if (!answer?.approved || answer.cancelled || !current()) throw new DesktopAppDenied('桌面审批已拒绝或取消，未执行。');
        const rules = await permissions.projectRules(true, session);
        const next = decidePermission({scope, rules, kind: 'write', subject: name, sessionAllow: true});
        if (!current() || next.decision !== 'allow') throw new DesktopAppDenied('桌面控制或项目授权已变化，未执行。');
        const add = answer.remember === 'desktop-app' && review.canAdd === true;
        let done: McpCallDetail;
        try {
            done = await call(name, args, owner, timeout, scope, {action, token: review.token, add});
        } catch {
            Object.assign(approval, {desktopStatus:'unknown'});
            const note = desktopApprovalNote('unknown', add);
            desktop.flash?.(note, true);
            // A transport error does not prove that the request was not sent.
            throw new DesktopAppDenied(toolErrorText('DESKTOP_RESULT_UNKNOWN', note, false));
        }
        const receipt = desktopOutcomeOf(name.replace(/^mcp__windows__/, ''), done);
        if (receipt && (receipt.code === 'input_changed' || receipt.code === 'stopped' || receipt.sent)) {
            const status = receipt.sent ? 'uncertain' : receipt.code === 'stopped' ? 'stopped' : 'paused';
            Object.assign(approval, {desktopStatus:status});
            const note = desktopApprovalNote(status, add);
            desktop.flash?.(note, true);
            // Block capability fallback too. A paused action needs a new
            // explicit request, not replay of this approved invocation.
            throw new DesktopAppDenied(toolErrorText('DESKTOP_' + receipt.code.toUpperCase(), note + '\n' + done.text, false));
        }
        if (add) {
            const status = done.isError || done.desktopReview ? 'failed' : done.appSaved ? 'saved' : done.appStatus ? 'not-saved' : 'unknown';
            Object.assign(approval, {desktopStatus:status});
            desktop.flash?.(done.appStatus || desktopApprovalNote(status, true), status !== 'saved');
        }
        if (done.desktopReview || (done.isError && desktopOutcomeOf('', done)?.code === 'app_blocked')) {
            throw new DesktopAppDenied('应用身份或授权已变化，请重新观察。');
        }
        return done;
    }

    // 桌面工具的失败表达：执行器报错时带上类别的 tool:error 前缀，熔断、重复检测与放弃指引才看得见
    // （此前附图链路只取 text，isError 被丢掉，「没找到目标」会被当成成功清零）。
    // 仍然是正常返回：不抛错，更不设 denied——denied 表示用户拒绝，会让能力来源路由直接作答。
    function desktopFailure(name: string, route: unknown, detail: McpCallDetail): string {
        if (!isDesktopToolName(name)) return '';
        const raw = String((route && (route as {rawName?: unknown}).rawName) || '');
        const outcome = desktopOutcomeOf(raw, detail);
        if (!outcome) return '';
        if (outcome.state === 'result_unknown' || outcome.sent) {
            return toolErrorText('DESKTOP_RESULT_UNKNOWN', raw === 'Act' || raw === 'Batch'
                ? detail.text : detail.text + '\n动作可能已派发；只能只读核验，禁止重发。', false);
        }
        return toolErrorText('DESKTOP_' + outcome.code.toUpperCase(), detail.text, desktopRetryable(outcome));
    }

    // 调用 MCP 工具并返回最终给模型的文本。截图直达模型（desktop-mcp-performance 三期）：内置桌面的
    // Screenshot / Snapshot 结果带结构化图引用时，由附图模块走 read_image 同一条授权与归一化链把
    // 画面挂到工具批次之后，并把文本里的「用 read_image 查看」换成「画面已附上」。其余调用、旧后端、
    // 没接附图模块时与原先完全一样（结果里只有路径）。附图前再过一次桌面闸：授权在调用期间被
    // 撤销时不往会话里挂图。
    async function callMcpTool(name: string, input: any, ctx: any, route: unknown) {
        const attach = desktop.attachScreenshot;
        const desktopCall = isDesktopToolName(name);
        const owner = (desktopCall && desktop.mod.ownerFor?.(ctx?.session)) || ctx?.session?.id;
        const scope = desktopCall ? permissions.scopeOf(ctx?.session) : undefined;
        if ((!attach && !desktop.hold) || !desktopCall || typeof mcp.mod.callToolDetailed !== 'function') {
            const text = await mcp.mod.callTool(name, input, owner, undefined, scope);
            return (desktopCall && desktopFailure(name, route, {text, isError: false, image: null})) || text;
        }
        const advise = desktop.mod.coachFor?.(ctx?.session);
        const result = await callDetailed(name, input, ctx, owner, undefined, scope);
        if (desktopDispatchGate(name, ctx && ctx.session)) return result.text;
        const failed = desktopFailure(name, route, result);
        if (failed) {
            // 失败不附图；建议仍给一次（Coach 按回执类别做针对性提示）。
            const tip = advise?.(name, input, result, '');
            return tip ? failed + '\n[桌面操作建议] ' + tip : failed;
        }
        let image = '';
        const context = advise ? {...ctx, desktopImageDigest: (value: string) => { image = value; }} : ctx;
        const text = result.image && attach ? await attach(result, name, route, input, context) : result.text;
        const tip = advise?.(name, input, result, image);
        return tip ? text + '\n[桌面操作建议] ' + tip : text;
    }

    async function invokeMcpToolWithApproval(name: string, input: any, ctx: any, approvalText?: string) {
        const session = ctx && ctx.session;
        // 桌面闸先行（收口在此：executeMcpTool 主路径与 invokeExternalMcp 能力来源绑定两个
        // 调用方共用，审查 P1-1——能力路由曾绕过派发闸直达审批链）；denied 形状
        // 让能力来源路由「不回退、直接作答」，与用户拒绝同车道
        const gate = desktopDispatchGate(name, session);
        if (gate) return {ok: false, denied: true, message: gate};
        const scope = permissions.scopeOf(session);
        const rules = await permissions.projectRules(false, session);
        const decision = decidePermission({
            scope,
            kind: 'write',
            rules,
            subject: name,
            // 桌面控制：会话级启用 + 已进入控制模式时免逐次审批（授权那一步已经过危险审批卡 /
            // 二次确认），项目规则 deny 优先不变（decidePermission 里 deny 先于 sessionAllow 判定）
            sessionAllow: !!(session && (matchCommandRule(permissions.commandRulesFor(session), name, 'MCP 工具')
                || (isDesktopToolName(name) && desktop.mod.enabledOn(session) && desktop.mod.activeOn(session)))),
        });
        permissions.log('write', name, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            return {ok: false, denied: true, message: '项目权限规则禁止调用：' + name + '（规则 ' + decision.rule + '）'};
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx.toolMessage) throw new Error('MCP 工具缺少会话上下文，无法请求审批');
            const argsPreview = JSON.stringify(input || {}).slice(0, 2048);
            const answer = await permissions.requestCommandApproval(session, ctx.toolMessage, {
                command: approvalText || (name + (argsPreview === '{}' ? '' : ' ' + argsPreview)),
                cwd: 'MCP 工具',
                tool: 'run_command',
            });
            if (!answer.approved) {
                return {
                    ok: false,
                    denied: true,
                    message: answer.cancelled
                        ? '用户已停止生成，未调用 MCP 工具。'
                        : '用户未允许调用：' + name,
                };
            }
        }
        const startedAt = Date.now();
        const route = mcp.mod.routeInfo(name);
        try {
            const text = await callMcpTool(name, input, ctx, route);
            // 桌面工具的失败是带前缀的正常返回（见 desktopFailure），留痕要如实记 error。
            mcp.logActivity(route, name, input, text.startsWith('【tool:error】') ? 'error' : 'ok', Date.now() - startedAt);
            return {ok: true, text};
        } catch (e) {
            mcp.logActivity(route, name, input, 'error', Date.now() - startedAt);
            if (e instanceof DesktopAppDenied) return {ok: false, denied: true, message: e.message};
            if (isDesktopToolName(name) && desktopWriteMayBeInFlight(name, input)) {
                return {ok: false, denied: true, message: toolErrorText('DESKTOP_RESULT_UNKNOWN',
                    '桌面执行器未返回动作回执。无法确认是否已派发；不得重发。若已急停或用户接管，保持停止，等待用户确认。', false)};
            }
            throw e;
        }
    }

    async function executeMcpTool(name: string, input: any, ctx: any) {
        const result = await invokeMcpToolWithApproval(name, input, ctx);
        return result.ok ? result.text : result.message;
    }

    // 插件 AI 工具：审批口径与 MCP 完全对齐（kind:'write' + 同一张审批卡），
    // 区别只有「执行体在插件侧」与「超时保护」。安全模型见 plugin-tool-security.md。
    async function executePluginTool(name: string, input: any, ctx: any) {
        const tool = plugin.toolsMod ? plugin.toolsMod.getPluginTool(name) : null;
        if (!tool) throw new Error('插件工具不存在或插件已卸载：' + name);
        const session = ctx && ctx.session;
        const scope = permissions.scopeOf(session);
        // 下发时已按授权过滤，这里再判一次：档位可能在回合中途变化、插件可能被卸载、
        // 授权也可能被用户改动——执行前重判是最后一道闸。
        if (!plugin.toolsMod || !plugin.toolsMod.toolIsAvailable(tool, plugin.auth(), scope, !!(session && session.planMode))) {
            throw new Error('插件工具未授权或当前档位不可用：' + name + '（插件中心 → 插件配置 → 授权与下发）');
        }
        const rules = await permissions.projectRules(false, session);
        const decision = decidePermission({
            scope,
            kind: 'write',
            rules,
            subject: name,
            sessionAllow: !!(session && matchCommandRule(permissions.commandRulesFor(session), name, '插件工具')),
        });
        permissions.log('write', name, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            throw new Error('项目权限规则禁止调用：' + name + '（规则 ' + decision.rule + '）');
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx.toolMessage) throw new Error('插件工具缺少会话上下文，无法请求审批');
            const argsPreview = JSON.stringify(input || {}).slice(0, 2048);
            const answer = await permissions.requestCommandApproval(session, ctx.toolMessage, {
                command: '插件「' + tool.pluginName + '」· ' + tool.name
                    + (argsPreview === '{}' ? '' : ' ' + argsPreview),
                cwd: '插件工具 · ' + tool.pluginId,
                tool: 'plugin_tool',
            });
            if (!answer.approved) {
                throw new Error(answer.cancelled
                    ? '用户已停止生成，未调用插件工具。'
                    : '用户未允许调用插件工具：' + name);
            }
        }
        // 超时保护：插件可能卡在外部请求上。超时只丢弃结果、不强制中断插件侧逻辑
        //（插件可能在做不可中断的外部调用），与设计稿 D7 一致。
        //
        // 长任务：声明 longRunning 的工具**不套超时**——正因为「超时只丢结果、
        // 不中断插件」，跑满上限时副作用已经发生而结果被静默扔掉，比超时本身更危险。
        // 这类工具立刻返回任务句柄文本，完成后经 ctx.taskDone 投回会话（见 notifyPluginTaskDone）。
        let completionDelivered = false;
        const pluginCtx = withCtx(pluginCtxBase({
            pluginId: tool.pluginId,
            pluginName: tool.pluginName,
            // 与会话同源（同 AIContext 的 workspace）：插件工具读 workspace 拿到的
            // 必须是它被派活时所在的那个仓库，而不是窗口根。
            workspace: sessionScopeRoot(session) || '',
            sessionId: session && session.id ? session.id : '',
            origin: PLUGIN_CTX_ORIGINS.tool,
        }), {
            // 外置存储时把工作区数据容器一并交给执行侧：宿主解析后注入，模型给的值会被覆盖，
            // 且该字段不会发给远端工具（与 workspace 同待遇）。只在这里加——插件 ctx 基座的
            // 「恒有四键」契约（plugin / workspace / sessionId / origin）不动。
            dataContainer: workspaceDataContainer(sessionScopeRoot(session) || ''),
            scope,
            signal: ctx && ctx.signal,
            // 只有长任务工具拿得到：普通工具给 undefined，避免「以为提示发出去了」。
            taskDone: tool.longRunning ? (text: any) => {
                if (!completionDelivered) completionDelivered = notifyPluginTaskDone(tool, session, text);
                return completionDelivered;
            } : undefined,
        });
        if (tool.longRunning) {
            return formatPluginToolResult(await tool.execute(input, pluginCtx));
        }
        let timer: any = 0;
        try {
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(
                    '插件工具超时（' + Math.round(tool.timeoutMs / 1000) + ' 秒）：' + name)), tool.timeoutMs);
            });
            const result = await Promise.race([
                Promise.resolve(tool.execute(input, pluginCtx)),
                timeout,
            ]);
            return formatPluginToolResult(result);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // 插件长任务完成：走与计时器到点 / 生成任务完成同一份会话信箱投递（忙则排到下一轮
    // 边界、闲则唤醒一轮），这样模型能在后续回合看到结果而不是干等或轮询。
    function notifyPluginTaskDone(tool: any, session: any, text: any) {
        if (!session) return false;
        const body = String(text == null ? '' : text).trim() || '（无输出）';
        const receipt = deliverAgentNotice(session, {
            kind: 'plugin-task',
            label: '插件任务 · ' + tool.name,
            content: '[' + tool.pluginName + ' · ' + tool.name + ' 已完成]\n' + body,
        });
        return !!(receipt && receipt.ok);
    }

    // 插件工具返回值归一：string 直通；{text} 取正文；其余尽力序列化。
    // images 暂不注入对话（需走 read_image 的附件通道），仅在正文里如实说明。
    function formatPluginToolResult(result: any) {
        if (result == null) return '（插件工具无输出）';
        if (typeof result === 'string') return result;
        if (typeof result === 'object' && typeof result.text === 'string') {
            const hasImages = Array.isArray(result.images) && result.images.length > 0;
            return hasImages
                ? result.text + '\n\n（该工具还返回了 ' + result.images.length + ' 张图片，当前版本未注入对话）'
                : result.text;
        }
        try {
            return JSON.stringify(result);
        } catch (e) {
            return String(result);
        }
    }

    // ---- v3 能力槽：有序后端列表的执行链 ----
    // 一次审批覆盖整条候选链（卡上列出全部目标）；切换不重新审批。

    // 公开名反查：带 hash 的路径只能从 MCP 快照查，前端拼名会漏掉这类工具。
    function resolvePublicName(source: string, tool: string) {
        if (typeof mcp.publicNameOf === 'function') return mcp.publicNameOf(source, tool);
        return externalBackendPublicName({source, tool});
    }

    function publicNameOfBackend(backend: any) {
        if (!backend || backend.builtin) return '';
        return resolvePublicName(String(backend.source || ''), String(backend.tool || ''));
    }

    // 某槽当前可用的后端（内置恒可用；MCP 要求来源启用且工具在快照里）与回退开关。
    function capabilityChain(capability: string) {
        const cfg = mcp.config() || {};
        const slot = cfg.capabilities && cfg.capabilities[capability];
        const available = externalAvailableBackends(cfg, capability, mcp.toolNames(), resolvePublicName);
        return {
            backends: available.map((backend: any) => backend.builtin
                ? backend
                : {...backend, publicName: publicNameOfBackend(backend)}),
            autoFallback: !!(slot && slot.autoFallback),
        };
    }

    // 把规范入参映射成远端工具入参：rename（规范名 → 远端字段）+ extra（固定附加）。
    function composeBackendArgs(backend: any, input: any) {
        const out: Record<string, any> = {...(input || {})};
        delete out.model;
        // model / timeoutMs / workspace 都是执行侧调度参数，绝不发给远端 MCP 工具。
        delete out.timeoutMs;
        // dataContainer 是执行侧调度参数（宿主解析的数据容器），绝不由模型指定。
        delete out.dataContainer;
        for (const [from, to] of Object.entries(backend && backend.rename || {})) {
            if (Object.prototype.hasOwnProperty.call(out, from)) {
                out[String(to)] = out[from];
                delete out[from];
            }
        }
        for (const [key, value] of Object.entries(backend && backend.extra || {})) {
            out[key] = value;
        }
        return out;
    }

    // 链级审批：纯内置链不弹卡；含 MCP 后端时按写工具档决定一次，卡上列全部候选目标。
    async function approveCapabilityChain(capability: string, backends: any[], ctx: any) {
        const remote = (backends || []).filter((backend: any) => backend && backend.source && backend.tool);
        if (!remote.length) return '';
        const session = ctx && ctx.session;
        const targets = backends.map((backend: any) => backend.builtin
            ? '内置 ' + backend.builtin
            : backend.source + '/' + backend.tool).join(' → ');
        const subject = remote[0].publicName || publicNameOfBackend(remote[0]);
        const rules = await permissions.projectRules(false, session);
        const sessionRule = session
            ? (matchCommandRule(permissions.commandRulesFor(session), subject, 'MCP 工具')
                || matchCommandRule(permissions.commandRulesFor(session), targets, '外部能力'))
            : null;
        const decision = decidePermission({
            scope: permissions.scopeOf(session),
            kind: 'write',
            rules,
            subject,
            sessionAllow: !!sessionRule,
        });
        permissions.log('write', subject, decision.decision, decision.source, String(decision.rule || ''));
        if (decision.decision === 'deny') {
            return '项目权限规则禁止调用：' + subject + '（规则 ' + decision.rule + '）';
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx.toolMessage) throw new Error('外部能力缺少会话上下文，无法请求审批');
            const answer = await permissions.requestCommandApproval(session, ctx.toolMessage, {
                command: capability + ' · ' + targets + (backends.length > 1 ? '（失败可能切换到下一个后端）' : ''),
                cwd: '外部能力',
                tool: 'run_command',
            });
            if (!answer.approved) {
                return answer.cancelled
                    ? '用户已停止生成，未调用外部能力。'
                    : '用户未允许调用外部能力：' + subject;
            }
        }
        return '';
    }

    // 调一个后端：内置后端由 bundle 自己执行；这里只处理 MCP 后端（已做过链级审批）。
    async function invokeBackend(backend: any, input: any, ctx: any) {
        const publicName = backend && backend.publicName || publicNameOfBackend(backend);
        if (!publicName) throw new Error('内置后端应由执行侧直接处理');
        if (!mcp.toolNames().includes(publicName)) {
            return {ok: false, denied: true, message: '后端不可用：' + publicName + '（来源被禁用 / 删除，或工具未勾选）'};
        }
        const gate = desktopDispatchGate(publicName, ctx && ctx.session);
        if (gate) return {ok: false, denied: true, message: gate};
        const args = composeBackendArgs(backend, input);
        // 能力级超时（毫秒）：0 = 沿用来源自己的 callTimeoutMs。
        const timeoutMs = Math.max(0, Math.round(Number(input && input.timeoutMs) || 0));
        const startedAt = Date.now();
        const route = mcp.mod.routeInfo(publicName);
        const owner = (isDesktopToolName(publicName) && desktop.mod.ownerFor?.(ctx?.session)) || ctx?.session?.id;
        const scope = isDesktopToolName(publicName) ? permissions.scopeOf(ctx?.session) : undefined;
        try {
            // 能力链必须把 server 的 isError 当失败：否则 autoFallback 永远不触发。
            let text = '';
            if (typeof mcp.mod.callToolDetailed === 'function') {
                const detailed = await callDetailed(publicName, args, ctx, owner, timeoutMs, scope);
                if (detailed && detailed.isError) {
                    throw new Error(String(detailed.text || ('MCP 调用失败：' + publicName)));
                }
                text = String((detailed && detailed.text) || '');
            } else {
                text = await mcp.mod.callTool(publicName, args, owner, timeoutMs, scope);
            }
            mcp.logActivity(route, publicName, args, 'ok', Date.now() - startedAt);
            return {ok: true, text};
        } catch (e) {
            mcp.logActivity(route, publicName, args, 'error', Date.now() - startedAt);
            if (e instanceof DesktopAppDenied) return {ok: false, denied: true, message: e.message};
            throw e;
        }
    }

    // 能力来源=MCP（旧单选口径，保留给语音设置等存量调用方）。
    async function invokeExternalMcp(capability: string, input: any, ctx: any) {
        const cfg = mcp.config() || {};
        const chain = capabilityChain(capability);
        if (!chain.backends.length) {
            const slot = cfg.capabilities && cfg.capabilities[capability];
            const configured = (slot && Array.isArray(slot.backends) ? slot.backends : [])
                .filter((backend: any) => backend && backend.source && backend.tool);
            if (configured.length) {
                const names = configured.map((backend: any) => publicNameOfBackend(backend)).join('、');
                throw new Error('绑定的 MCP 工具不可用：' + names + '（服务器被禁用 / 删除，或工具未勾选）');
            }
            throw new Error('未绑定 MCP 工具（应用页面 → 外部工具）');
        }
        const target = chain.backends[0];
        const publicName = target.publicName || publicNameOfBackend(target);
        return await invokeMcpToolWithApproval(publicName, input, ctx,
            'MCP 能力来源 · ' + capability + ' → ' + publicName);
    }

    // 服务提供商上传审批（OCR / ASR）：kind:'web' 沿用域名规则；默认放行，项目规则可 ask / deny。
    // 域名按工具名映射到能力（ocr→ocr、transcribe_audio→asr）取绑定提供商——
    // 多家并存时审批卡与规则判定必须认这次真正发往的那一家。
    async function approveExternalProviderUpload(toolName: string, ctx: any, command: string) {
        const session = ctx && ctx.session;
        const capability = toolName === 'transcribe_audio' ? 'asr' : toolName;
        const host = mcp.providerHost(capability);
        const rules = await permissions.projectRules(false, session);
        const sessionRule = session
            ? matchCommandRule(permissions.commandRulesFor(session), host, aiPathKey('网络请求'))
            : null;
        const decision = decidePermission({
            scope: permissions.scopeOf(session),
            kind: 'web',
            rules,
            subject: host,
            sessionAllow: !!sessionRule,
        });
        permissions.log('web', host, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            throw new Error('项目权限规则禁止上传到外部服务：' + host + '（规则 ' + decision.rule + '）');
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx || !ctx.toolMessage) throw new Error('外部工具缺少会话上下文，无法请求审批');
            const answer = await permissions.requestCommandApproval(session, ctx.toolMessage, {
                command: command,
                cwd: '外部服务上传 · ' + host,
                tool: toolName,
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未上传。' : '用户未允许上传到外部服务：' + host;
            }
        }
        return '';
    }

    // TTS 产物写工作区：审批按写工具档（read/edit 弹卡、auto/full 直发），与生图同口径。
    async function approveExternalWrite(toolName: string, ctx: any, command: string) {
        const session = ctx && ctx.session;
        const rules = await permissions.projectRules(false, session);
        const sessionRule = session
            ? matchCommandRule(permissions.commandRulesFor(session), toolName, aiPathKey('生成请求'))
            : null;
        const decision = decidePermission({
            scope: permissions.scopeOf(session),
            kind: 'write',
            rules,
            subject: toolName,
            sessionAllow: !!sessionRule,
        });
        permissions.log('write', toolName, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            throw new Error('项目权限规则禁止语音合成（规则 ' + decision.rule + '）');
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx || !ctx.toolMessage) throw new Error('语音合成缺少会话上下文');
            const answer = await permissions.requestCommandApproval(session, ctx.toolMessage, {
                command: command,
                cwd: '生成请求',
                tool: toolName,
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未执行。' : '用户未允许语音合成。';
            }
        }
        return '';
    }

    return {
        desktopDispatchGate,
        invokeMcpToolWithApproval,
        executeMcpTool,
        executePluginTool,
        notifyPluginTaskDone,
        formatPluginToolResult,
        capabilityChain,
        approveCapabilityChain,
        invokeBackend,
        invokeExternalMcp,
        approveExternalProviderUpload,
        approveExternalWrite,
    };
}
