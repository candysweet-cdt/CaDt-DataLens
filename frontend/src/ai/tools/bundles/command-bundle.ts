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

import {aiTextOf} from '../../core/ai-constants.ts';

export type CommandBundleDeps = {
    /** 后端绑定（AICommandStatus / AICommandStop 等）。 */
    backend: any;
    /** 作业登记项（归属校验用；没有该作业返回 undefined）。 */
    jobOwnerOf: (jobId: string) => any;
    /** 读该作业的增量游标（0 = 从头读）。 */
    readCursor: (jobId: string) => number;
    /** 写回增量游标（下一次 check_command 只读增量）。 */
    writeCursor: (jobId: string, cursor: number) => void;
    /** 会话 → 任务树根 id（归属校验用）。 */
    rootSessionIdOf: (session: any) => string;
    /** 后台作业卡片状态同步。 */
    syncBgCardState: (jobId: string, st: any) => void;

    // ---- 以下供 background_command 使用 ----
    /** 命令的工作目录（会话根优先，显式 cwd 覆盖）。 */
    commandCwdOf: (session: any, cwd: any) => string;
    /** 会话根（沙箱写根与 wipe-guard 基线都用它）。 */
    sessionScopeRoot: (session: any) => string;
    /** 子代理沙箱策略（null = 主会话，走审批链）。 */
    subSandboxPolicy: (session: any, root: string) => any;
    /** 项目权限规则（deny 短路）。 */
    ensureProjectRules: (force: boolean) => Promise<any>;
    evaluatePermissionRules: (rules: any, kind: string, command: string) => any;
    /** 命令审批（主会话）。 */
    approveCommandForRun: (...args: any[]) => Promise<any>;
    /** 审批/分类器 await 期间用户按了停止 → 不许再拉起进程。 */
    toolHalted: (toolMessage: any) => boolean;
    wipeguardRef: () => any;
    refreshToolWrap: (session: any, toolMessage: any) => void;
    annotateSandboxError: (e: any, sandbox: any) => void;
    persistApprovalMutation: (session: any, toolMessage: any) => void;
    /** 登记后台作业（作业索引由 subagents 自持，宿主只写不读）。 */
    registerJob: (jobId: string, entry: any) => void;
    notifyBackgroundActivity: () => void;
    /** 实时输出订阅（cmd-out 广播）。 */
    commandOutput: any;
    bgLiveAppend: (session: any, toolMessage: any, kind: string, data: any) => void;
    bgLiveFinish: (jobId: string, code: any, opts: any) => void;

    // ---- 以下供 run_command / terminal 使用 ----
    aiClampInt: (value: any, min: number, max: number, fallback: number) => number;
    shellTimeoutMaxMs: number;
    shellTimeoutDefaultMs: number;
    /** 命令 runId 序号（toolCallId 缺失时兜底）。 */
    nextShellRunSeq: () => number;
    /** 内置终端宿主（null = 当前版本不支持）。 */
    terminalHostOf: () => any;
    formatTerminalList: (local: any, infos: any) => string;
    formatTerminalRead: (id: string, res: any, maxChars: number, tailLines: number) => string;
    terminalSendLabel: (text: string) => string;
};

export function createCommandToolHandlers(deps: CommandBundleDeps) {
    return {
        check_command: async (input: any, ctx: any) => {
            const jobId = aiTextOf(input.jobId).trim();
            if (!jobId) throw new Error('jobId 不能为空');
            if (!deps.backend.AICommandStatus) throw new Error('当前版本不支持查询后台命令');
            // 归属校验同 stop_command：输出可能含敏感信息，别的任务树的作业不能按 id 读
            // （bg-<序号> 的编号可猜，不拦就等于没有会话隔离）。
            const bgOwner = deps.jobOwnerOf(jobId);
            if (bgOwner && ctx && ctx.session && bgOwner.rootSessionId !== deps.rootSessionIdOf(ctx.session)) {
                if (ctx.toolMessage) ctx.toolMessage.activityStatus = 'denied';
                return '作业 ' + jobId + ' 不属于当前任务（它属于另一个会话），不可读取。';
            }
            const since = deps.readCursor(jobId) || 0;
            const st = await deps.backend.AICommandStatus(jobId, since);
            deps.writeCursor(jobId, Number(st.cursor) || since);
            deps.syncBgCardState(jobId, st);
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
            const cwd = deps.commandCwdOf(ctx.session, input.cwd);
            // 显式 shell 与 run_command 同参数、同语义（空串 = 自动档）
            const shell = aiTextOf(input.shell).trim();
            // 与 run_command 同口径：子代理走沙箱、永不弹审批，只过项目 deny 规则；
            // 主会话审批链不变。
            const sandbox = deps.subSandboxPolicy(ctx.session, deps.sessionScopeRoot(ctx.session));
            if (sandbox) {
                if (!deps.backend.AICommandStartConfined) throw new Error('当前版本不支持沙箱后台命令');
                const denyHit = deps.evaluatePermissionRules(await deps.ensureProjectRules(false), 'command', command);
                if (denyHit.decision === 'deny') {
                    return '命令被项目权限规则禁止，未启动（规则 ' + denyHit.rule + '）。';
                }
            } else {
                const decision = await deps.approveCommandForRun(ctx.session, ctx.toolMessage, command, cwd, 'background_command', shell);
                if (!decision.approved) {
                    return decision.denied
                        ? '命令被项目权限规则禁止，未启动（规则 ' + decision.rule + '）。'
                        : (decision.cancelled
                            ? '用户已停止生成，命令未启动。'
                            : '用户取消了本次后台命令，未启动。');
                }
            }
            // 同 run_command：停止之后不再拉起后台作业
            if (deps.toolHalted(ctx.toolMessage)) return '用户已停止生成，命令未启动。';
            // wipe-guard 指纹保底：后台命令只取「前」基线（进程存活期间 / 结束后的变化由 watcher 覆盖）。
            // 根同 run_command：会话根（harness 下窗口根为空，传窗口根会让基线根本取不到）。
            if (deps.wipeguardRef()) await deps.wipeguardRef().preCommand(deps.sessionScopeRoot(ctx.session));
            ctx.toolMessage.status = 'running';
            ctx.toolMessage.content = '正在启动…';
            deps.refreshToolWrap(ctx.session, ctx.toolMessage);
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
                deps.annotateSandboxError(e, sandbox);
                const approval = ctx.toolMessage.approval;
                if (approval && approval.kind === 'command') {
                    approval.state = 'failed';
                    approval.error = String((e && e.message) || e);
                    deps.persistApprovalMutation(ctx.session, ctx.toolMessage);
                }
                throw e;
            }
            if (job.sandboxMode) ctx.toolMessage.sandbox = job.sandboxMode;
            ctx.toolMessage.bg = {jobId: job.jobId, state: 'running', code: null};
            ctx.toolMessage.bgLog = '';
            deps.writeCursor(job.jobId, 0);
            // 头部「终端」chip 与内容区标签页的数据源（运行期）
            deps.registerJob(job.jobId, {
                session: ctx.session, rootSessionId: deps.rootSessionIdOf(ctx.session),
                message: ctx.toolMessage, command, cwd, startedAt: Date.now(),
            });
            deps.notifyBackgroundActivity();
            // 实时输出：cmd-out 广播 → 卡片；面板关闭时只更新 bgLog，切回可见即恢复
            if (deps.commandOutput) {
                deps.commandOutput(job.jobId, {
                    onOut: (data: any) => deps.bgLiveAppend(ctx.session, ctx.toolMessage, 'out', data),
                    onErr: (data: any) => deps.bgLiveAppend(ctx.session, ctx.toolMessage, 'err', data),
                    onExit: (code: any) => deps.bgLiveFinish(job.jobId, code, {wake: true}),
                });
            }
            deps.refreshToolWrap(ctx.session, ctx.toolMessage);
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
            const host = deps.terminalHostOf();
            if (!host) throw new Error('当前版本不支持终端操作（请重新构建或更新应用）');
            const action = aiTextOf(input.action).trim().toLowerCase();
            if (!action) throw new Error('action 不能为空（list / open / send / read / signal / close）');
            const approve = async (what: string, subject: string) => {
                const decision = await deps.approveCommandForRun(ctx.session, ctx.toolMessage, what, subject, 'terminal');
                if (decision.approved) return null;
                return decision.denied
                    ? '被项目权限规则禁止，未执行（规则 ' + decision.rule + '）。'
                    : (decision.cancelled ? '用户已停止生成，未执行。' : '用户取消了本次终端操作。');
            };

            if (action === 'list') {
                const local = host.list();
                const infos = deps.backend.TermList ? await deps.backend.TermList() : [];
                return deps.formatTerminalList(local, infos);
            }

            if (action === 'open') {
                const shell = aiTextOf(input.shell).trim();
                const denied = await approve('创建终端' + (shell ? '（' + shell + '）' : ''), '内置终端');
                if (denied) return denied;
                if (deps.toolHalted(ctx.toolMessage)) return '用户已停止生成，终端未创建。';
                // 记录发起会话 id：终端 shell 退出时经信箱唤醒该会话（term-exit → notifyAITerminalExit）
                const created = await host.open(shell, {sessionId: ctx.session.id});
                return '已创建终端：' + created.id + '（' + created.shell + '），底部终端面板已打开。' +
                    '写入命令用 terminal send（文本自带 \\r 才回车），读输出用 terminal read。';
            }

            const id = aiTextOf(input.id).trim();
            if (!id) throw new Error('id 不能为空（先用 terminal list 取 id）');

            if (action === 'send') {
                const text = aiTextOf(input.text);
                if (!text) throw new Error('text 不能为空（需要回车请自带 \\r）');
                const denied = await approve(deps.terminalSendLabel(text), '终端 ' + id);
                if (denied) return denied;
                if (deps.toolHalted(ctx.toolMessage)) return '用户已停止生成，未写入终端。';
                await host.send(id, text);
                return '已向终端 ' + id + ' 写入 ' + text.length + ' 个字符。交互式程序可能需要等一会，用 terminal read 看输出。';
            }

            if (action === 'signal') {
                const denied = await approve('Ctrl+C（中断前台程序）', '终端 ' + id);
                if (denied) return denied;
                await host.send(id, '\u0003');
                return '已向终端 ' + id + ' 发送 Ctrl+C。';
            }

            if (action === 'read') {
                if (!deps.backend.TermRead) throw new Error('当前版本不支持读取终端输出（请重新构建或更新应用）');
                // tail（最后 N 行）与 maxChars 二选一：tail 优先。Go 侧只按字节取尾部，
                // 这里把读取量拉到上限再在前端按行切——不改 Go 绑定 / 前端绑定层 / exe。
                const tailLines = input.tail == null || input.tail === '' ? 0 : deps.aiClampInt(input.tail, 1, 200, 0);
                const maxChars = tailLines ? 20000 : deps.aiClampInt(input.maxChars, 200, 20000, 4000);
                const res = await deps.backend.TermRead(id, maxChars);
                return deps.formatTerminalRead(id, res, maxChars, tailLines);
            }

            if (action === 'close') {
                const denied = await approve('关闭终端 ' + id, '终端 ' + id);
                if (denied) return denied;
                await host.close(id);
                return '已关闭终端 ' + id + '。';
            }
            throw new Error('未知的 action：' + action + '（可用 list / open / send / read / signal / close）');
        },
        run_command: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('命令执行缺少会话上下文');
            const command = aiTextOf(input.command).trim();
            if (!command) throw new Error('命令不能为空');
            if (!deps.backend.AIRunShellCommand) throw new Error('当前版本不支持执行命令');
            const cwd = deps.commandCwdOf(ctx.session, input.cwd);
            const timeoutMs = deps.aiClampInt(input.timeoutMs, 1000, deps.shellTimeoutMaxMs, deps.shellTimeoutDefaultMs);
            // 显式 shell（gitbash / pwsh / cmd）：空串 = 按旧优先级自动选择。
            // 合法性由 Go 侧统一判定（不可用直接报错，绝不静默换一个 shell）。
            const shell = aiTextOf(input.shell).trim();
            // 子代理：一律走 OS 沙箱，且永不弹审批（没人可答；沙箱即边界，对齐 dsh 的
            // approval pin never）。主会话：审批链照旧，行为零变化。
            const sandbox = deps.subSandboxPolicy(ctx.session, deps.sessionScopeRoot(ctx.session));
            if (sandbox) {
                if (!deps.backend.AIRunShellCommandConfined) throw new Error('当前版本不支持沙箱执行命令');
                // 子代理不弹审批（没人可答），但项目里写死的 deny 规则必须照旧生效——
                // 那是用户的明确禁令，不是「需要人判断」的事。只取 deny：不问、不跑分类器。
                const denyHit = deps.evaluatePermissionRules(await deps.ensureProjectRules(false), 'command', command);
                if (denyHit.decision === 'deny') {
                    return '命令被项目权限规则禁止，未执行（规则 ' + denyHit.rule + '）。';
                }
            } else {
                const decision = await deps.approveCommandForRun(ctx.session, ctx.toolMessage, command, cwd, 'run_command', shell);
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
            if (deps.toolHalted(ctx.toolMessage)) return '用户已停止生成，命令未执行。';
            // wipe-guard 指纹保底（方案 §5.3）：命令前后各取一次，大范围消失立刻判 critical。
            // 判定单一来源在 Go（WipeGuardCompare）；主信号仍是 watcher（存活的子进程只有它看得见）。
            // 根取会话根（不是窗口根）：harness 下窗口根为空，传窗口根等于整条兜底静默关闭。
            const wgFpBefore = deps.wipeguardRef() ? await deps.wipeguardRef().preCommand(deps.sessionScopeRoot(ctx.session)) : null;
            ctx.toolMessage.status = 'running';
            ctx.toolMessage.content = '执行中…';
            // runId 注册到 Go 取消注册表：用户停止会话时按 id 杀进程树（AIStopShellRun）
            ctx.toolMessage.runId = (ctx.session.id || 'session') + '#shell-' + (ctx.toolMessage.toolCallId || deps.nextShellRunSeq());
            deps.refreshToolWrap(ctx.session, ctx.toolMessage);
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
                deps.annotateSandboxError(e, sandbox);
                const approval = ctx.toolMessage.approval;
                if (approval && approval.kind === 'command') {
                    approval.state = 'failed';
                    approval.error = String((e && e.message) || e);
                    deps.persistApprovalMutation(ctx.session, ctx.toolMessage);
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
            if (result && Number.isFinite(result.durationMs)) ctx.toolMessage.durationMs = Math.max(0, Math.round(result.durationMs));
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
            const stderr = clip(result && result.stderr);
            if (stdout) lines.push('stdout：\n' + stdout);
            if (stderr) lines.push('stderr：\n' + stderr);
            if (!stdout && !stderr) lines.push('（无输出）');
            // wipe-guard：命令结束做前后指纹对比（早退路径交给 watcher 覆盖）。
            // 用 postCommand 的新形式（只传快照）：根取自快照本身，换手期间调用方现取的根
            // 已经变了也不会跨仓库比较（方案 §4.9.7 F3）。
            if (deps.wipeguardRef()) await deps.wipeguardRef().postCommand(wgFpBefore);
            return lines.join('\n');
        },
        stop_command: async (input: any, ctx: any) => {
            const jobId = aiTextOf(input.jobId).trim();
            if (!jobId) throw new Error('jobId 不能为空');
            if (!deps.backend.AICommandStop) throw new Error('当前版本不支持停止后台命令');
            // 归属校验：只能停「本任务树」起的作业。子代理跑命令后没人看着，
            // 若允许按 jobId 乱停，一个会话能顺手掐掉另一个会话的后台作业。
            const owner = deps.jobOwnerOf(jobId);
            if (owner && ctx && ctx.session && owner.rootSessionId !== deps.rootSessionIdOf(ctx.session)) {
                if (ctx.toolMessage) ctx.toolMessage.activityStatus = 'denied';
                return '作业 ' + jobId + ' 不属于当前任务（它属于另一个会话），未停止。只停自己起的作业。';
            }
            const st = await deps.backend.AICommandStop(jobId);
            deps.writeCursor(jobId, Number(st.cursor) || 0);
            deps.syncBgCardState(jobId, st);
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
