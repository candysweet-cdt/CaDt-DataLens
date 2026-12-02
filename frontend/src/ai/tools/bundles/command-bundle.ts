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
