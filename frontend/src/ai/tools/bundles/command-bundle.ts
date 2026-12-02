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
