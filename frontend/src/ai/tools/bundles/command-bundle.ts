// command-bundle.ts：命令执行族的工具执行体（T3 自 ai-panel.js 的 executeToolInner switch 抽出）。
//
// 分批落地：本文件先接 check_command / stop_command（只读状态与停止，无审批分支），
// 随后由 background_command、run_command、terminal 增补。这样每一步都能单独验证，
// 不至于把「审批链 / 沙箱 / 租约」三种风险一次压进来。
//
// 归属校验是这一族的安全边界（两个工具都有）：
//   bg-<序号> 的编号是可猜的，若只按 jobId 就允许读/停，一个会话能顺手掐掉另一个会话的
//   后台作业、或读到别人的输出。所以先按 rootSessionIdOf 比对**任务树**，不一致直接拒绝并
//   留痕 activityStatus='denied'（不是报错——模型该知道「这不是你的作业」，而不是「系统坏了」）。
//
// 游标语义：cursors 每次读/停后写回后端返回的 cursor，保证下一次 check_command 只读增量；
// 注意它同时是 check_command 的增量游标，别处读走会吞掉模型端未读输出。

import {compactTestReport,stageCompactObservation} from '../../chat/ai-compact-evidence.ts';
import {aiTextOf, aiClampInt} from '../../core/ai-constants.ts';
// C 类纯函数：原本经 deps 传入，现直接 import（依赖倒置 R1）。
// 判据：无副作用、不读宿主状态、不写 DOM —— 它们从来就不该是依赖。
import {formatTerminalList, formatTerminalRead, terminalSendLabel} from '../ai-terminal-tools.ts';
import {evaluatePermissionRules} from '../../security/ai-permissions.ts';
import {checkGitGuard} from '../../security/ai-git-guard.ts';
import type {AIUiPort} from '../../core/ai-ui-port.ts';

// backend.d.ts 里命令族返回仍是 unknown 档（Go 结构体未解析）；按本模块实际消费字段覆盖签名
// （口径同 ai-worktree.ts 的 WorktreeBackend）。字段名以绑定 JSON 为准。
type AICommandJobStatusLike = {
    cursor?: number;
    state?: string;
    command?: string;
    code?: number;
    durationMs?: number;
    truncated?: boolean;
    sandboxDenied?: boolean;
    output?: string;
};
type AICommandJobStartLike = {
    jobId: string;
    shell?: string;
    sandboxMode?: string;
    enforcement?: string;
};
type AIShellCommandResultLike = {
    sandboxMode?: string;
    sandboxDenied?: boolean;
    durationMs?: number;
    code?: number;
    shell?: string;
    timedOut?: boolean;
    stdout?: string;
    stderr?: string;
    enforcement?: string;
};
type CommandBackend = Omit<import('../../../types/backend').Backend,
    'AICommandStart' | 'AICommandStartConfined' | 'AICommandStatus' | 'AICommandStop' |
    'AIRunShellCommand' | 'AIRunShellCommandConfined' | 'TermRead'> & {
    // Go 绑定失败以 reject 表达，resolve 侧必是状态对象（不是 null）。
    AICommandStart: (command: string, cwd: string, shell: string) => Promise<AICommandJobStartLike>;
    AICommandStartConfined: (command: string, cwd: string, mode: string, workspaceRoot: string, shell: string) => Promise<AICommandJobStartLike>;
    AICommandStatus: (jobId: string, since: number) => Promise<AICommandJobStatusLike>;
    AICommandStop: (jobId: string) => Promise<AICommandJobStatusLike>;
    AIRunShellCommand: (command: string, cwd: string, timeoutMs: number, runId: string, shell: string) => Promise<AIShellCommandResultLike>;
    AIRunShellCommandConfined: (command: string, cwd: string, timeoutMs: number, runId: string, mode: string, workspaceRoot: string, shell: string) => Promise<AIShellCommandResultLike>;
    TermRead: (id: string, maxChars: number, since: number) => Promise<{
        exited?: unknown; exitCode?: unknown; text?: unknown; truncated?: unknown;
        bytes?: unknown; start?: unknown; end?: unknown; missed?: unknown; busy?: unknown;
    } | null>;
};

/** 命令审批决定（run_command / background_command / terminal 共用）。 */
type CommandApprovalDecision = {approved: boolean; denied?: boolean; cancelled?: boolean; rule?: string};

/** 子代理沙箱策略（subSandboxPolicy 的产物；null = 主会话）。 */
type SandboxPolicyLike = {mode: string; workspaceRoot: string};

/** wipe-guard 实例的最小消费面（preCommand 取基线 / postCommand 对比）。 */
type WipeGuardLike = {
    preCommand: (root: unknown) => Promise<unknown>;
    postCommand: (snapshot: unknown) => Promise<unknown>;
};

/** 内置终端宿主（ConPTY 持久会话；null = 当前版本不支持）。 */
type TerminalHostLike = {
    list: () => unknown;
    open: (shell: string, opts: {sessionId: string}) => {id: string; shell: string} | Promise<{id: string; shell: string}>;
    send: (id: string, text: string) => unknown;
    close: (id: string) => unknown;
};

export type CommandBundleDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 后端绑定（AICommandStatus / AICommandStop 等）。 */
    backend: CommandBackend;
    /** 后台作业登记与增量游标（作业索引由 subagents 自持，宿主只写不读）。 */
    jobs: {
        /** 作业登记项（归属校验用；没有该作业返回 undefined）。 */
        ownerOf: (jobId: string) => {rootSessionId?: string} | null | undefined;
        /** 会话 → 任务树根 id（归属校验用）。 */
        rootSessionIdOf: (session: unknown) => string;
        /** 读增量游标（0 = 从头读）。 */
        readCursor: (jobId: string) => number;
        /** 写回增量游标（下一次 check_command 只读增量）。 */
        writeCursor: (jobId: string, cursor: number) => void;
        /** 登记后台作业。 */
        register: (jobId: string, entry: Record<string, unknown>) => void;
    };
    /** 后台作业的界面与实时输出。 */
    bgLive: {
        /** 后台作业卡片状态同步。 */
        syncCard: (jobId: string, st: unknown) => void;
        /** 追加实时输出。 */
        append: (session: unknown, toolMessage: unknown, kind: string, data: unknown) => void;
        /** 结束时收口。 */
        finish: (jobId: string, code: unknown, opts: {wake?: boolean}) => void;
        /** 提示有后台活动（状态灯）。 */
        notifyActivity: () => void;
        /** 实时输出订阅（cmd-out 广播）；缺省 = 宿主未接线。 */
        output?: (jobId: string, handlers: {
            onOut: (data: unknown) => void;
            onErr: (data: unknown) => void;
            onExit: (code: unknown) => void;
        }) => void;
    };
    /** 沙箱：工作目录、作用域根、策略。 */
    sandbox: {
        /** 命令的工作目录（会话根优先，显式 cwd 覆盖）。 */
        cwdOf: (session: unknown, cwd: unknown) => string;
        /** 会话根（沙箱写根与 wipe-guard 基线都用它）。 */
        scopeRoot: (session: unknown) => string;
        /** 子代理沙箱策略（null = 主会话，走审批链）。 */
        policy: (session: unknown, root: string) => SandboxPolicyLike | null;
    };
    /** 审批链。 */
    approval: {
        /** 项目权限规则（deny 短路）。 */
        projectRules: (force: boolean, session?: unknown) => Promise<Parameters<typeof evaluatePermissionRules>[0]>;
        /** 命令审批（主会话）。 */
        approve: (session: unknown, toolMessage: unknown, command: string, cwd: string, tool: string, shell?: string) => Promise<CommandApprovalDecision>;
        /** await 期间用户按了停止 → 不许再拉起进程。 */
        halted: (toolMessage: unknown) => boolean;
        /** 审批结果落盘（长期放行规则）。 */
        persistMutation: (session: unknown, toolMessage: unknown) => void;
    };
    /** wipe-guard 实例（可能为空）。 */
    wipeguard: () => WipeGuardLike | null;
    /** shell 常量与终端宿主。 */
    shell: {
        timeoutMaxMs: number;
        timeoutDefaultMs: number;
        /** 命令 runId 序号（toolCallId 缺失时兜底）。 */
        nextRunSeq: () => number;
        /** 内置终端宿主（null = 当前版本不支持）。 */
        terminalHostOf: () => TerminalHostLike | null;
    };
};


// ===== 命令工具执行体（createCommandToolHandlers：run_command / background_command / check_command / stop_command / terminal） =====
/** 沙箱失败的错误文案（5.2 B）：排障信息在错误发生时返回，不预占子代理系统提示词。
 *  子代理与主会话共用这条命令路径，两处 catch 都走它。
 *  只有本模块用 → 随实现自持，不再经 deps 传递（依赖倒置 R1，语义逐字搬迁自
 *  ai-panel.js:6746）。 */
// 命令工具执行体（createCommandToolHandlers：run_command / background_command / check_command / stop_command / terminal）
// 沙箱错误标注（annotateSandboxError）：子代理与主会话共用这条命令路径，两处 catch 都走它。
function annotateSandboxError(error: any, sandbox: any): any {
    if (!sandbox) return error;
    const raw = String((error && error.message) || error || '');
    let extra = '';
    if (raw.includes('沙箱不可用')) {
        extra += '\n本次命令未执行：改用只读工具完成调查，并在结论中说明哪些结论未用命令验证。';
    }
    if (/Access is denied/i.test(raw)) {
        extra += '\n这是宿主机权限问题（工作区目录属于另一个账户，当前账户没有它的「更改权限」）：本次会话的命令通道不可用。';
    }
    if (extra) {
        try {
            error.message = raw + extra;
        } catch (err) {
            // 错误对象只读（极少见）：保留原文，错误类型本身已足以让模型停下。
        }
    }
    return error;
}

export function createCommandToolHandlers(deps: CommandBundleDeps) {
    // 内置终端读取游标：会话 × 终端 → 已读到的流偏移（字节）。
    // 键含会话 id：同窗口内多个会话共用同一批终端，但各自读各自的增量（偏移是流上的绝对坐标）。
    // 只在内存里，终端关闭 / 应用退出即消失。
    const termCursors = new Map<string, number>();
    const termKeyOf = (ctx: any, id: string) => String((ctx && ctx.session && ctx.session.id) || '') + '\u0000' + id;
    const cursorOf = (key: string): number | null => {
        const v = termCursors.get(key);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    };
    const numOf = (v: any): number => (v == null || v === '' ? NaN : Number(v));
    const setCursor = (key: string, res: any, fallback: number | null) => {
        const end = numOf(res ? res.end : undefined);
        const bytes = numOf(res ? res.bytes : undefined);
        const next = Number.isFinite(end) ? end : (Number.isFinite(bytes) ? bytes : fallback);
        if (next != null && Number.isFinite(next)) termCursors.set(key, next);
    };
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    // 等输出安静（或到 waitMs 上限）后再做一次增量读：
    // 有新增输出且停了 quietMs，或已回到空闲提示符（无前台后代进程）时提前收工；
    // waitMs <= 0 不等待，直接返回当前增量。
    const readDeltaAfterWait = async (id: string, since: number, maxChars: number, waitMs: number): Promise<any> => {
        if (waitMs <= 0) return deps.backend.TermRead(id, maxChars, since);
        const quietMs = 300;
        const stepMs = 100;
        const started = Date.now();
        const deadline = started + waitMs;
        let prevTotal: number | null = null;
        let lastChangeAt = started;
        let idlePrompt = false;
        for (;;) {
            const probe: any = await deps.backend.TermRead(id, 64, since);
            const total = Number(probe && probe.bytes);
            const hasTotal = probe && probe.bytes != null && Number.isFinite(total);
            const now = Date.now();
            if (!hasTotal || total !== prevTotal) {
                if (hasTotal) prevTotal = total;
                lastChangeAt = now;
            }
            if (probe && probe.busy === false) idlePrompt = true;
            const grew = hasTotal && total > since;
            const stable = now - lastChangeAt >= quietMs;
            // 有新输出且安静下来、或已回到空闲提示符且安静下来 → 收工；否则等到 waitMs
            if (stable && (grew || idlePrompt)) break;
            if (now >= deadline) break;
            await sleep(Math.min(stepMs, Math.max(1, deadline - Date.now())));
        }
        return deps.backend.TermRead(id, maxChars, since);
    };

    return {
        check_command: async (input: any, ctx: any) => {
            const jobId = aiTextOf(input.jobId).trim();
            if (!jobId) throw new Error('jobId 不能为空');
            if (!deps.backend.AICommandStatus) throw new Error('当前版本不支持查询后台命令');
            // 归属校验同 stop_command：输出可能含敏感信息，别的任务树的作业不能按 id 读
            // （bg-<序号> 的编号可猜，不拦就等于没有会话隔离）。
            const bgOwner = deps.jobs.ownerOf(jobId);
            if (bgOwner && ctx && ctx.session && bgOwner.rootSessionId !== deps.jobs.rootSessionIdOf(ctx.session)) {
                if (ctx.toolMessage) ctx.toolMessage.activityStatus = 'denied';
                return '作业 ' + jobId + ' 不属于当前任务（它属于另一个会话），不可读取。';
            }
            const since = deps.jobs.readCursor(jobId) || 0;
            const st = await deps.backend.AICommandStatus(jobId, since);
            deps.jobs.writeCursor(jobId, Number(st.cursor) || since);
            deps.bgLive.syncCard(jobId, st);
            if (st.state === 'exited' && st.code != null)
                stageCompactObservation(ctx?.toolMessage,{kind:'exit',code:st.code,timedOut:false});
            const stateText = st.state === 'running' ? '运行中' : (st.state === 'exited' ? '已退出' : '不存在');
            const lines = [
                '作业：' + jobId + (st.command ? '（' + st.command + '）' : ''),
                '状态：' + stateText +
                    (st.state === 'exited' ? ' · 退出码：' + st.code : '') +
                    ' · ' + (Number(st.durationMs) || 0) + ' ms',
            ];
            if (st.truncated) lines.push('（最早的部分输出因超出缓冲已被丢弃）');
            // 后台作业的拒绝发生在输出缓冲里，只能在轮询时分类：Go 侧在作业退出时
            // 已按 stderr 特征串判定，这里如实转成留痕 status。
            if (st.sandboxDenied) {
                if (ctx && ctx.toolMessage) ctx.toolMessage.activityStatus = 'sandbox-denied';
                lines.push('（这条命令被沙箱拒绝：写入超出了允许范围）');
            }
            const clip = (text: any) => {
                const value = aiTextOf(text).replace(/\r\n/g, '\n').trimEnd();
                return value.length > 16000 ? value.slice(0, 16000) + '\n…（输出已截断）' : value;
            };
            const out = clip(st.output);
            if (st.state === 'notfound') {
                lines.push('（作业不存在：可能编号无效，或应用重启后作业已丢失）');
            } else if (out) {
                lines.push('新增输出：\n' + out);
            } else {
                lines.push('（无新增输出）');
            }
            return lines.join('\n');
        },
        background_command: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('后台命令缺少会话上下文');
            const command = aiTextOf(input.command).trim();
            if (!command) throw new Error('命令不能为空');
            if (!deps.backend.AICommandStart) throw new Error('当前版本不支持后台命令');
            const cwd = deps.sandbox.cwdOf(ctx.session, input.cwd);
            // 显式 shell 与 run_command 同参数、同语义（空串 = 自动档）
            const shell = input.shell === 'auto' ? '' : aiTextOf(input.shell).trim();
            // 与 run_command 同口径：子代理走沙箱、永不弹审批，只过项目 deny 规则；
            // 主会话审批链不变。
            const sandbox = deps.sandbox.policy(ctx.session, deps.sandbox.scopeRoot(ctx.session));
            if (sandbox) {
                if (!deps.backend.AICommandStartConfined) throw new Error('当前版本不支持沙箱后台命令');
                const denyHit = evaluatePermissionRules(await deps.approval.projectRules(false, ctx?.session), 'command', command);
                if (denyHit.decision === 'deny') {
                    return '命令被项目权限规则禁止，未启动（规则 ' + denyHit.rule + '）。';
                }
            } else {
                const decision = await deps.approval.approve(ctx.session, ctx.toolMessage, command, cwd, 'background_command', shell);
                if (!decision.approved) {
                    return decision.denied
                        ? '命令被项目权限规则禁止，未启动（规则 ' + decision.rule + '）。'
                        : (decision.cancelled
                            ? '用户已停止生成，命令未启动。'
                            : '用户取消了本次后台命令，未启动。');
                }
            }
            // 同 run_command：停止之后不再拉起后台作业
            if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，命令未启动。';
            // 起进程前的最后一道：随版本内嵌的 Git 守卫（规则真源 tools/hooks/git-guard.mjs）。
            // 刻意放在审批**之后**——整文件回退是 AGENTS.md 的硬规则，用户点了同意也不放开；
            // 守卫报「不可用」同样不启动（详见 security/ai-git-guard.ts 的三条口径）。
            const bgGuard = await checkGitGuard(deps.backend, {
                cwd, sessionRoot: deps.sandbox.scopeRoot(ctx.session), toolName: 'background_command', command,
            });
            if (!bgGuard.proceed) {
                ctx.toolMessage.activityStatus = bgGuard.status;
                return bgGuard.text;
            }
            // 守卫判定是异步的：等它期间用户按了停止，同样不许再拉起作业。
            if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，命令未启动。';
            // wipe-guard 指纹保底：后台命令只取「前」基线（进程存活期间 / 结束后的变化由 watcher 覆盖）。
            // 根同 run_command：会话根（harness 下窗口根为空，传窗口根会让基线根本取不到）。
            const wipeguardBg = deps.wipeguard();
            if (wipeguardBg) await wipeguardBg.preCommand(deps.sandbox.scopeRoot(ctx.session));
            ctx.toolMessage.status = 'running';
            ctx.toolMessage.content = '正在启动…';
            deps.ui.refreshToolWrap(ctx.session, ctx.toolMessage);
            let job;
            try {
                job = sandbox
                    ? await deps.backend.AICommandStartConfined(command, cwd, sandbox.mode, sandbox.workspaceRoot, shell)
                    : await deps.backend.AICommandStart(command, cwd, shell);
            } catch (e: any) {
                if (sandbox && String((e && e.message) || e).includes('沙箱不可用')) {
                    ctx.toolMessage.sandbox = sandbox.mode;
                    ctx.toolMessage.activityStatus = 'sandbox-unavailable';
                }
                annotateSandboxError(e, sandbox);
                const approval = ctx.toolMessage.approval;
                if (approval && approval.kind === 'command') {
                    approval.state = 'failed';
                    approval.error = String((e && e.message) || e);
                    deps.approval.persistMutation(ctx.session, ctx.toolMessage);
                }
                throw e;
            }
            if (job.sandboxMode) ctx.toolMessage.sandbox = job.sandboxMode;
            ctx.toolMessage.bg = {jobId: job.jobId, state: 'running', code: null};
            ctx.toolMessage.bgLog = '';
            deps.jobs.writeCursor(job.jobId, 0);
            // 头部「终端」chip 与内容区标签页的数据源（运行期）
            deps.jobs.register(job.jobId, {
                session: ctx.session, rootSessionId: deps.jobs.rootSessionIdOf(ctx.session),
                message: ctx.toolMessage, command, cwd, startedAt: Date.now(),
            });
            deps.bgLive.notifyActivity();
            // 实时输出：cmd-out 广播 → 卡片；面板关闭时只更新 bgLog，切回可见即恢复
            if (deps.bgLive.output) {
                deps.bgLive.output(job.jobId, {
                    onOut: (data: any) => deps.bgLive.append(ctx.session, ctx.toolMessage, 'out', data),
                    onErr: (data: any) => deps.bgLive.append(ctx.session, ctx.toolMessage, 'err', data),
                    onExit: (code: any) => deps.bgLive.finish(job.jobId, code, {wake: true}),
                });
            }
            deps.ui.refreshToolWrap(ctx.session, ctx.toolMessage);
            return '已在后台启动：jobId=' + job.jobId + '（Shell：' + (job.shell || '未知') + '）\n' +
                (job.sandboxMode
                    ? '沙箱：' + job.sandboxMode + '（' + (job.enforcement || 'partial') + '）· 写根：' + ((sandbox && sandbox.workspaceRoot) || '无') + '\n'
                    : '') +
                '不要用 run_command 重复执行它。用 check_command 轮询进度，作业结束后向用户汇报结果；需提前终止用 stop_command（jobId 传 ' + job.jobId + '）。';
        },
        terminal: async (input: any, ctx: any) => {
            // 内置终端（ConPTY 持久会话）：与用户看到的底部终端共用同一份 UI 状态与输出流。
            // 写操作复用命令审批链（approveCommandForRun），read / list 只读免审批。
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('终端操作缺少会话上下文');
            const host = deps.shell.terminalHostOf();
            if (!host) throw new Error('当前版本不支持终端操作（请重新构建或更新应用）');
            const action = aiTextOf(input.action).trim().toLowerCase();
            if (!action) throw new Error('action 不能为空（list / open / send / read / signal / close）');
            const approve = async (what: string, subject: string) => {
                const decision = await deps.approval.approve(ctx.session, ctx.toolMessage, what, subject, 'terminal');
                if (decision.approved) return null;
                return decision.denied
                    ? '被项目权限规则禁止，未执行（规则 ' + decision.rule + '）。'
                    : (decision.cancelled ? '用户已停止生成，未执行。' : '用户取消了本次终端操作。');
            };

            if (action === 'list') {
                const local = host.list();
                const infos = deps.backend.TermList ? await deps.backend.TermList() : [];
                return formatTerminalList(local, infos);
            }

            if (action === 'open') {
                const shell = aiTextOf(input.shell).trim();
                const denied = await approve('创建终端' + (shell ? '（' + shell + '）' : ''), '内置终端');
                if (denied) return denied;
                if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，终端未创建。';
                // 记录发起会话 id：终端 shell 退出时经信箱唤醒该会话（term-exit → notifyAITerminalExit）
                const created = await host.open(shell, {sessionId: ctx.session.id});
                return '已创建终端：' + created.id + '（' + created.shell + '），底部终端面板已打开。' +
                    '写入命令用 terminal send（自动回车，默认等输出安静并带回新输出）；读输出用 terminal read（默认只读上次之后的新增，tail 看最后 N 行）。';
            }

            const id = aiTextOf(input.id).trim();
            if (!id) throw new Error('id 不能为空（先用 terminal list 取 id）');
            const key = termKeyOf(ctx, id);

            if (action === 'send') {
                const rawText = aiTextOf(input.text);
                if (!rawText) throw new Error('text 不能为空');
                const noEnter = input.noEnter === true;
                // 自动回车：末尾没有换行就补 \r；多行文本逐行回车（\r\n）。
                // 模型不需要也不该自己写 \r 转义（写错会变成字面两字符发进 shell）。
                let payload = rawText;
                if (!noEnter) {
                    // 换行统一成回车（\r，等同按 Enter，不用 \r\n 免得某些 shell 多出一行空行）；
                    // 末尾没有回车就补一个。
                    const normalized = rawText.replace(/\r\n/g, '\r').replace(/\n/g, '\r');
                    payload = normalized.endsWith('\r') ? normalized : normalized + '\r';
                }
                const denied = await approve(terminalSendLabel(payload), '终端 ' + id);
                if (denied) return denied;
                if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，未写入终端。';
                // 游标：没有就从当前流末尾起算「本次命令的新增输出」（之前的历史输出不在 send 的返回里）
                let since = cursorOf(key);
                if (since == null) {
                    const probe: any = deps.backend.TermRead ? await deps.backend.TermRead(id, 1, -1) : null;
                    const bytes = numOf(probe ? probe.bytes : undefined);
                    since = Number.isFinite(bytes) ? bytes : 0;
                    termCursors.set(key, since);
                }
                await host.send(id, payload);
                const headNote = '已向终端 ' + id + ' 写入 ' + payload.length + ' 个字符' +
                    (noEnter ? '（未回车，原样写入）。' : '（已回车执行）。');
                // 回车型发送默认等输出安静（最多 ~1.2s）并把新增输出直接带回，省掉一次 read 往返
                const defaultWait = noEnter ? 0 : 1200;
                const waitMs = aiClampInt(
                    input.waitMs == null || input.waitMs === '' ? defaultWait : input.waitMs, 0, 10000, defaultWait);
                if (!waitMs || !deps.backend.TermRead) {
                    return headNote + (noEnter ? '需要看输出时用 terminal read。' : '用 terminal read 看输出。');
                }
                const maxChars = aiClampInt(input.maxChars, 200, 20000, 4000);
                const res = await readDeltaAfterWait(id, since, maxChars, waitMs);
                setCursor(key, res, since);
                return headNote + '\n' + formatTerminalRead(id, res, maxChars, 0, true);
            }

            if (action === 'signal') {
                const denied = await approve('Ctrl+C（中断前台程序）', '终端 ' + id);
                if (denied) return denied;
                await host.send(id, '\u0003');
                return '已向终端 ' + id + ' 发送 Ctrl+C。';
            }

            if (action === 'read') {
                if (!deps.backend.TermRead) throw new Error('当前版本不支持读取终端输出（请重新构建或更新应用）');
                const tailLines = input.tail == null || input.tail === '' ? 0 : aiClampInt(input.tail, 1, 200, 0);
                if (tailLines) {
                    // 显式 tail：看整屏最后 N 行（不依赖游标），读完把游标推进到流末尾。
                    // Go 侧只按字节取尾部，这里把读取量拉到上限再在前端按行切。
                    const res = await deps.backend.TermRead(id, 20000, -1);
                    setCursor(key, res, cursorOf(key));
                    return formatTerminalRead(id, res, 20000, tailLines, false);
                }
                const maxChars = aiClampInt(input.maxChars, 200, 20000, 4000);
                const cursor = cursorOf(key);
                if (cursor == null) {
                    // 第一次读（该会话还没读过这个终端）：给尾部一屏作上下文，并记下游标
                    const res = await deps.backend.TermRead(id, maxChars, -1);
                    setCursor(key, res, null);
                    return formatTerminalRead(id, res, maxChars, 0, false);
                }
                const waitMs = aiClampInt(
                    input.waitMs == null || input.waitMs === '' ? 0 : input.waitMs, 0, 10000, 0);
                const res = await readDeltaAfterWait(id, cursor, maxChars, waitMs);
                setCursor(key, res, cursor);
                return formatTerminalRead(id, res, maxChars, 0, true);
            }

            if (action === 'close') {
                const denied = await approve('关闭终端 ' + id, '终端 ' + id);
                if (denied) return denied;
                await host.close(id);
                for (const k of [...termCursors.keys()]) {
                    if (k.endsWith('\u0000' + id)) termCursors.delete(k);
                }
                return '已关闭终端 ' + id + '。';
            }
            throw new Error('未知的 action：' + action + '（可用 list / open / send / read / signal / close）');
        },
        run_command: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('命令执行缺少会话上下文');
            const command = aiTextOf(input.command).trim();
            if (!command) throw new Error('命令不能为空');
            if (!deps.backend.AIRunShellCommand) throw new Error('当前版本不支持执行命令');
            const cwd = deps.sandbox.cwdOf(ctx.session, input.cwd);
            const timeoutMs = aiClampInt(input.timeoutMs, 1000, deps.shell.timeoutMaxMs, deps.shell.timeoutDefaultMs);
            // 显式 shell（gitbash / pwsh / cmd）：空串 = 按旧优先级自动选择。
            // 合法性由 Go 侧统一判定（不可用直接报错，绝不静默换一个 shell）。
            const shell = input.shell === 'auto' ? '' : aiTextOf(input.shell).trim();
            // 子代理：一律走 OS 沙箱，且永不弹审批（没人可答；沙箱即边界，对齐 dsh 的
            // approval pin never）。主会话：审批链照旧，行为零变化。
            const sandbox = deps.sandbox.policy(ctx.session, deps.sandbox.scopeRoot(ctx.session));
            if (sandbox) {
                if (!deps.backend.AIRunShellCommandConfined) throw new Error('当前版本不支持沙箱执行命令');
                // 子代理不弹审批（没人可答），但项目里写死的 deny 规则必须照旧生效——
                // 那是用户的明确禁令，不是「需要人判断」的事。只取 deny：不问、不跑分类器。
                const denyHit = evaluatePermissionRules(await deps.approval.projectRules(false, ctx?.session), 'command', command);
                if (denyHit.decision === 'deny') {
                    return '命令被项目权限规则禁止，未执行（规则 ' + denyHit.rule + '）。';
                }
            } else {
                const decision = await deps.approval.approve(ctx.session, ctx.toolMessage, command, cwd, 'run_command', shell);
                if (!decision.approved) {
                    return decision.denied
                        ? '命令被项目权限规则禁止，未执行（规则 ' + decision.rule + '）。'
                        : (decision.cancelled
                            ? '用户已停止生成，命令未执行。'
                            : '用户取消了本次命令，未执行。');
                }
            }
            // 审批 / 分类器 await 期间用户可能已按停止：命令绝不能在停止之后才拉起进程。
            // 旧实现漏了这道闸，进程照跑而结算分支被 s.stopped 拦住 → 卡片永久「执行中」+ spinner。
            if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，命令未执行。';
            // 起进程前的最后一道：随版本内嵌的 Git 守卫（规则真源 tools/hooks/git-guard.mjs）。
            // 位置在审批之后：整文件回退是 AGENTS.md 的硬规则，用户点了同意也不放开；
            // 守卫自身跑不起来同样不启动（三条口径见 security/ai-git-guard.ts）。
            const guard = await checkGitGuard(deps.backend, {
                cwd, sessionRoot: deps.sandbox.scopeRoot(ctx.session), toolName: 'run_command', command,
            });
            if (!guard.proceed) {
                ctx.toolMessage.activityStatus = guard.status;
                return guard.text;
            }
            // 守卫判定是异步的：等它期间用户按了停止，一样不能再拉起进程。
            if (deps.approval.halted(ctx.toolMessage)) return '用户已停止生成，命令未执行。';
            // wipe-guard 指纹保底（方案 §5.3）：命令前后各取一次，大范围消失立刻判 critical。
            // 判定单一来源在 Go（WipeGuardCompare）；主信号仍是 watcher（存活的子进程只有它看得见）。
            // 根取会话根（不是窗口根）：harness 下窗口根为空，传窗口根等于整条兜底静默关闭。
            const wipeguardRun = deps.wipeguard();
            const wgFpBefore = wipeguardRun ? await wipeguardRun.preCommand(deps.sandbox.scopeRoot(ctx.session)) : null;
            ctx.toolMessage.status = 'running';
            ctx.toolMessage.content = '执行中…';
            // runId 注册到 Go 取消注册表：用户停止会话时按 id 杀进程树（AIStopShellRun）
            ctx.toolMessage.runId = (ctx.session.id || 'session') + '#shell-' + (ctx.toolMessage.toolCallId || deps.shell.nextRunSeq());
            deps.ui.refreshToolWrap(ctx.session, ctx.toolMessage);
            let result;
            try {
                result = sandbox
                    ? await deps.backend.AIRunShellCommandConfined(command, cwd, timeoutMs, ctx.toolMessage.runId, sandbox.mode, sandbox.workspaceRoot, shell)
                    : await deps.backend.AIRunShellCommand(command, cwd, timeoutMs, ctx.toolMessage.runId, shell);
            } catch (e: any) {
                if (ctx.toolMessage.interrupted) {
                    // 用户已停止：进程已被 AIStopShellRun 杀掉，卡片保持终止态，不再标注失败细节
                    return '用户已停止生成，命令已终止。';
                }
                // 沙箱建不起来（fail-closed）单独留痕：这与「命令失败」是两类事。
                if (sandbox && String((e && e.message) || e).includes('沙箱不可用')) {
                    ctx.toolMessage.sandbox = sandbox.mode;
                    ctx.toolMessage.activityStatus = 'sandbox-unavailable';
                }
                annotateSandboxError(e, sandbox);
                const approval = ctx.toolMessage.approval;
                if (approval && approval.kind === 'command') {
                    approval.state = 'failed';
                    approval.error = String((e && e.message) || e);
                    deps.approval.persistMutation(ctx.session, ctx.toolMessage);
                }
                throw e;
            }
            if (ctx.toolMessage.interrupted) {
                // 进程在停止后才自然结束：输出丢弃，卡片保持终止态
                return '用户已停止生成，命令输出已丢弃。';
            }
            // 操作留痕用：activityStatus 覆盖留痕 status（拒绝 / 不可用各自成一种），
            // 沙箱档位另记在 sandbox 字段（供设置页筛）。
            if (result && result.sandboxMode) ctx.toolMessage.sandbox = result.sandboxMode;
            if (result && result.sandboxDenied) ctx.toolMessage.activityStatus = 'sandbox-denied';
            // 卡片头部耗时徽标：Go 回传的 durationMs 暂存在消息上（随 JSONL 落盘，重启重放后
            // 徽标仍在）；模型可见文本里的「用时 X ms」保持精确毫秒，不改口径。
            if (result && result.durationMs != null && Number.isFinite(result.durationMs)) ctx.toolMessage.durationMs = Math.max(0, Math.round(result.durationMs));
            const clip = (text: any) => {
                const value = aiTextOf(text).replace(/\r\n/g, '\n').trimEnd();
                return value.length > 16000 ? value.slice(0, 16000) + '\n…（输出已截断）' : value;
            };
            const lines = [
                '命令：' + command,
                'Shell：' + ((result && result.shell) || '未知') +
                    ' · 退出码：' + (result && result.code != null ? result.code : -1) +
                    ' · 用时：' + ((result && result.durationMs) || 0) + ' ms',
            ];
            if (result && result.sandboxMode) {
                // 如实上报（ZCode 契约纪律）：模型与用户都能看出这条命令在沙箱里、
                // 写根是哪个、完整度只是 partial。
                lines.push('沙箱：' + result.sandboxMode + '（' + (result.enforcement || 'partial') + '）· 写根：' + ((sandbox && sandbox.workspaceRoot) || '无'));
            }
            if (result && result.sandboxDenied) {
                lines.push('（沙箱拒绝了写效应：写入超出允许范围；请调整命令或改用授权工具。）');
            }
            if (result && result.timedOut) lines.push('（命令超时，已终止；以下为已捕获输出）');
            const stdout = clip(result && result.stdout);
            if (result?.code != null) stageCompactObservation(ctx.toolMessage,
                {kind:'exit',code:result.code,timedOut:!!result.timedOut,...compactTestReport(stdout)});
            const stderr = clip(result && result.stderr);
            if (stdout) lines.push('stdout：\n' + stdout);
            if (stderr) lines.push('stderr：\n' + stderr);
            if (!stdout && !stderr) lines.push('（无输出）');
            // wipe-guard：命令结束做前后指纹对比（早退路径交给 watcher 覆盖）。
            // 用 postCommand 的新形式（只传快照）：根取自快照本身，换手期间调用方现取的根
            // 已经变了也不会跨仓库比较（方案 §4.9.7 F3）。
            if (wipeguardRun) await wipeguardRun.postCommand(wgFpBefore);
            return lines.join('\n');
        },
        stop_command: async (input: any, ctx: any) => {
            const jobId = aiTextOf(input.jobId).trim();
            if (!jobId) throw new Error('jobId 不能为空');
            if (!deps.backend.AICommandStop) throw new Error('当前版本不支持停止后台命令');
            // 归属校验：只能停「本任务树」起的作业。子代理跑命令后没人看着，
            // 若允许按 jobId 乱停，一个会话能顺手掐掉另一个会话的后台作业。
            const owner = deps.jobs.ownerOf(jobId);
            if (owner && ctx && ctx.session && owner.rootSessionId !== deps.jobs.rootSessionIdOf(ctx.session)) {
                if (ctx.toolMessage) ctx.toolMessage.activityStatus = 'denied';
                return '作业 ' + jobId + ' 不属于当前任务（它属于另一个会话），未停止。只停自己起的作业。';
            }
            const st = await deps.backend.AICommandStop(jobId);
            deps.jobs.writeCursor(jobId, Number(st.cursor) || 0);
            deps.bgLive.syncCard(jobId, st);
            const lines = ['作业：' + jobId + (st.command ? '（' + st.command + '）' : '')];
            if (st.state === 'notfound') {
                lines.push('状态：不存在（可能已经结束并被清理，或编号无效）');
                return lines.join('\n');
            }
            lines.push('状态：' + (st.code === -1 ? '已终止' : '已退出') + ' · 退出码：' + st.code + ' · ' + (Number(st.durationMs) || 0) + ' ms');
            const clip = (text: any) => {
                const value = aiTextOf(text).replace(/\r\n/g, '\n').trimEnd();
                return value.length > 16000 ? value.slice(0, 16000) + '\n…（输出已截断）' : value;
            };
            const out = clip(st.output);
            if (out) lines.push('已捕获输出：\n' + out);
            else lines.push('（无已捕获输出）');
            return lines.join('\n');
        },
    };
}
