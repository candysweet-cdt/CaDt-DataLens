// timer-bundle.ts：计时器与定时任务的工具执行体（AP-15d 自 ai-panel.js 的 executeToolInner
// switch 抽出）——timer_list / start_timer / stop_timer / schedule_list / schedule_create /
// schedule_delete / schedule_toggle 共 7 个工具。
//
// 为什么这一族能搬（2026-12 实测）：按「case 区间内引用的闭包顶层标识符」量依赖面，
// 依赖 1~5 个宿主符号（timerMod / scheduleMod 实例在，纯函数已 import），没有密集闭包共享。
//
// 一处**真共享状态**的处理：`suppressCountupStopIds`
// ------------------------------------------------------------------
// 正计时被 AI 用 stop_timer 停掉时，工具结果里已经带了时长文本；随后 Go 广播
// `ai-timer-stopped` 会让事件侧再投一次「已停止」通知 —— 那个 Set 就是用来抑制这次重复投递的。
// 它是工具侧写、事件侧读的**跨节状态**，直接留在宿主闭包里会违反 R7（模块写宿主状态）。
// 做法：状态连主人一起交出来 —— createCountupStopSuppressor() 返回一个带方法的小对象，
// 工具 bundle 与事件分发拿到的是**同一个实例**（ai-panel 构造一次、两处共享），
// 而不是把一个裸 Set 塞进 deps。这样「谁拥有它」在构造点一眼可见。
//
// 其余语义原样保留：
//   · 归属会话一律取**发起这次调用的会话**（ctx.session），不是当前查看的会话——
//     后台会话建的计时器/定时任务到点要唤醒它自己。
//   · stop_timer 只能停「本会话树」的计时器，别的会话 id 一律拒绝（会顺手掐掉别人的计时器，
//     还会抑制掉对方应得的通知）。
//   · schedule_* 的 edit / full 档提醒文案不能删——触发时无人处理会挂起，或直接以完全权限运行。

import {aiTextOf, aiClampInt, describeAISchedule} from '../../core/ai-constants.ts';
import {timerMarksText, timerTreeIdsOf} from '../../panel/pure-metrics.ts';

export type CountupStopSuppressor = {
    /** 登记一次「AI 已停止」的 id，让随后的事件不再重复投递通知。 */
    suppress: (id: string) => void;
    /** 没停成时回收标记（事件不会来了）。 */
    release: (id: string) => void;
    /** 事件侧消费：返回 true 表示这次停止要通知（false = AI 已经报过）。 */
    consume: (id: string) => boolean;
};

/**
 * 抑制「AI 已停止正计时」的重复通知。工具侧与事件侧共享同一个实例。
 */
export function createCountupStopSuppressor(): CountupStopSuppressor {
    const ids = new Set<string>();
    return {
        suppress: (id: string) => { if (id) ids.add(id); },
        release: (id: string) => { if (id) ids.delete(id); },
        // 事件侧的语义：delete 返回 true 表示「本来就没登记」→ 需要通知。
        consume: (id: string) => !(id && ids.delete(id)),
    };
}

export type TimerBundleDeps = {
    /** 后端绑定（定时任务的增删改查）。 */
    backend: any;
    /** 计时器模块实例（start / stop / snapshot / onStopped）。 */
    timer: any;
    /** 会话：当前查看的会话 + 按 id 取标题。 */
    session: {
        /** 当前查看的会话（只在 ctx.session 缺失时兜底）。 */
        current: () => any;
        /** 会话标题（定时任务唤醒目标展示用）。 */
        titleById: (id: string) => string;
    };
    /** 宿主界面出口。 */
    ui: {
        /** 停止通知文案（由宿主 flash 展示）。 */
        flash: (message: string, isError?: boolean) => void;
        /** 定时任务列表刷新（设置页与应用页面共用）。 */
        renderSchedules: () => void;
    };
    /** 抑制器实例（与事件分发共享）。 */
    stopSuppressor: CountupStopSuppressor;
};

/**
 * deps：计时器模块、后端定时任务绑定与三处宿主回调。模块内零写宿主闭包状态。
 */
export function createTimerToolHandlers(deps: TimerBundleDeps) {
    const {backend, timer, session, ui, stopSuppressor} = deps;

    return {
        timer_list: async (input: any, ctx: any) => {
            const list = timer.snapshot(timerTreeIdsOf(ctx && ctx.session));
            if (!list.length) return '本会话树没有运行中的计时器（计时器不跨应用重启，重启后全部消失）。';
            const clock = (ms: any) => {
                const total = Math.max(0, Math.round(Number(ms) / 1000));
                const m = Math.floor(total / 60);
                return m ? m + ' 分 ' + (total % 60) + ' 秒' : total + ' 秒';
            };
            const lines = ['运行中的计时器（只读快照 · ' + new Date().toLocaleTimeString() + '）：'];
            for (const t of list) {
                const read = t.mode === 'countup'
                    ? '已计 ' + clock(t.elapsedMs) + (t.autoStopMs ? '，' + new Date(t.autoStopMs).toLocaleTimeString() + ' 自动停止' : '')
                    : '剩余 ' + clock(t.remainingMs);
                lines.push('- [' + t.id + '] ' + (t.mode === 'countup' ? '正计时' : '倒计时') + '「' + t.label + '」：' + read +
                    (t.marks ? '，' + t.marks + ' 条时刻标记' : ''));
            }
            lines.push('（这是调用瞬间的读数，不会阻塞等待；子代理仅可读取，启动 / 停止 / 打标记由主代理操作。）');
            return lines.join('\n');
        },

        start_timer: async (input: any, ctx: any) => {
            const mode = input.mode === 'countup' ? 'countup' : 'countdown';
            const seconds = Math.max(0, Math.round(Number(input.seconds) || 0));
            const label = aiTextOf(input.label).trim().slice(0, 60);
            if (!label) throw new Error('计时目的（label）不能为空');
            if (mode === 'countdown' && seconds < 1) throw new Error('倒计时必须提供大于 0 的秒数（seconds）');
            // 归属记「发起这次调用的会话」而不是当前查看的会话：后台会话建的计时器
            // 到点要唤醒自己（同 schedule_create 的口径）
            const timerCaller = (ctx && ctx.session) || session.current();
            const created = await timer.start(mode, seconds, label, timerCaller ? timerCaller.id : '');
            // 返回值必须带 id：stop_timer 在多计时器并存时按 id 停止（功能验证报告 §2.3.2）
            if (mode === 'countdown') {
                const total = Math.round((created.endMs - created.startMs) / 1000);
                const desc = total >= 60 && total % 60 === 0 ? (total / 60) + ' 分钟' : total + ' 秒';
                return '已启动倒计时「' + created.label + '」（' + desc + '）。到点会自动以系统消息唤醒你继续本会话，期间无需轮询等待，可以先做其他事或结束本轮。[id: ' + created.id + ']';
            }
            return '已启动正计时「' + created.label + '」' + (created.autoStopMs ? '（' + new Date(created.autoStopMs).toLocaleTimeString() + ' 自动停止）' : '') + '。需要结果时用 stop_timer 停止并读取已计时长与标记时间线；用户手动停止或到点自动停止时会以系统消息告知，无需轮询等待。[id: ' + created.id + ']';
        },

        stop_timer: async (input: any, ctx: any) => {
            // 只能停「本会话树」启动的计时器（与 timer_list 的可见口径一致）：别的会话的 id
            // 一律拒绝——否则一个会话能顺手掐掉另一个会话的计时器，还会把对方应得的
            // 正计时停止通知一起抑制掉。
            const running = timer.snapshot(timerTreeIdsOf(ctx && ctx.session));
            let stopId = aiTextOf(input.id).trim();
            if (!stopId) {
                if (!running.length) throw new Error('本会话没有运行中的计时器');
                if (running.length > 1) throw new Error('本会话有多个计时器在运行，请指定 id（start_timer 返回值里有）');
                stopId = running[0].id;
            } else if (!running.some((t: any) => t.id === stopId)) {
                return '计时器 ' + stopId + ' 不属于当前会话（或已停止），未停止。先用 timer_list 查看本会话运行中的 id。';
            }
            // 抑制广播回来的重复投递：工具结果已带时长文本（事件晚于 await 到达，成功才留在集合里由事件消费）
            stopSuppressor.suppress(stopId);
            let stopped;
            try {
                stopped = await timer.stop(stopId);
            } catch (e) {
                stopSuppressor.release(stopId); // 没停成：事件不会来，回收抑制标记
                throw e;
            }
            if (stopped.mode === 'countup') {
                const elapsed = Math.max(0, Math.round((Date.now() - stopped.startMs) / 1000));
                const marksText = timerMarksText(stopped);
                return '已停止正计时「' + stopped.label + '」，已计时长 ' + Math.floor(elapsed / 60) + ' 分 ' + (elapsed % 60) + ' 秒。' +
                    (marksText ? '\n期间标记时间线：' + marksText + '。' : '');
            }
            const firedMarks = timerMarksText(stopped);
            return '已停止倒计时「' + stopped.label + '」。' + (firedMarks ? '\n期间标记时间线：' + firedMarks + '。' : '');
        },

        schedule_create: async (input: any, ctx: any) => {
            if (!backend.AIScheduleCreate) throw new Error('当前版本不支持定时任务');
            // 目标会话：显式 sessionId 优先；否则默认绑定当前会话（到点唤醒本对话）；newSession=true 才每次新建
            const explicitTarget = aiTextOf(input.sessionId).trim();
            // 默认绑定「发起这次调用的会话」而不是当前查看的会话：后台会话建的定时任务
            // 不该被塞到用户正看着的另一个对话里。
            const callerSession = (ctx && ctx.session) || session.current();
            const resolvedTarget = input.newSession === true
                ? ''
                : (explicitTarget || (callerSession ? callerSession.id : ''));
            const created = await backend.AIScheduleCreate({
                name: aiTextOf(input.name).trim(),
                kind: aiTextOf(input.kind).trim() || 'once',
                at: aiTextOf(input.at).trim(),
                delayMinutes: aiClampInt(input.delayMinutes, 0, 525600, 0),
                intervalMinutes: aiClampInt(input.intervalMinutes, 0, 525600, 0),
                cron: aiTextOf(input.cron).trim(),
                prompt: aiTextOf(input.prompt),
                sessionId: resolvedTarget,
                scope: ['inherit', 'read', 'edit', 'auto', 'full'].includes(input.scope) ? input.scope : 'inherit',
                profileId: aiTextOf(input.profileId).trim(),
                modelId: aiTextOf(input.modelId).trim(),
                maxRuns: aiClampInt(input.maxRuns, 0, 1000000, 0),
            });
            // 工具卡在过程折叠体里，创建成功后再给一个过程外的可见提示，并刷新设置列表。
            ui.flash('已创建定时任务：' + created.name + '（' + describeAISchedule(created) + '）');
            ui.renderSchedules();
            return '已创建定时任务：' + created.name + '（id=' + created.id + '）\n' +
                describeAISchedule(created) + ' · 权限档：' + (created.scope || 'inherit') +
                (created.sessionId ? ' · 唤醒会话 ' + (session.titleById(created.sessionId) || created.sessionId) : ' · 每次新建会话') +
                (created.scope === 'edit' ? '\n注意：edit 档任务触发时若无人在场处理写审批会一直挂起。' : '') +
                (created.scope === 'full' ? '\n注意：full 档任务触发时 AI 以完全权限运行，无沙箱、命令不进审批。' : '');
        },

        schedule_list: async (input: any, ctx: any) => {
            if (!backend.AIScheduleList) throw new Error('当前版本不支持定时任务');
            const list = await backend.AIScheduleList();
            if (!list.length) return '当前没有定时任务。需要「每 N 分钟 / 每天某时刻 / 单次提醒」时可用 schedule_create 创建。';
            return list.map((s: any, i: number) =>
                (i + 1) + '. ' + s.name + '（id=' + s.id + '）\n' +
                '   ' + describeAISchedule(s) + ' · ' + (s.enabled ? '启用' : '停用') +
                ' · ' + (s.sessionId ? '唤醒会话「' + (session.titleById(s.sessionId) || s.sessionId) + '」' : '每次新建会话') +
                ' · 已触发 ' + (s.runCount || 0) + ' 次' +
                (s.lastResult ? '\n   最近：' + s.lastResult : '')
            ).join('\n');
        },

        schedule_delete: async (input: any, ctx: any) => {
            if (!backend.AIScheduleDelete) throw new Error('当前版本不支持定时任务');
            const id = aiTextOf(input.id).trim();
            if (!id) throw new Error('id 不能为空');
            await backend.AIScheduleDelete(id);
            ui.flash('已删除定时任务：' + id);
            ui.renderSchedules();
            return '已删除定时任务 ' + id;
        },

        schedule_toggle: async (input: any, ctx: any) => {
            if (!backend.AIScheduleToggle) throw new Error('当前版本不支持定时任务');
            const id = aiTextOf(input.id).trim();
            if (!id) throw new Error('id 不能为空');
            const enabled = input.enabled !== false;
            const s = await backend.AIScheduleToggle(id, enabled);
            ui.flash('已' + (enabled ? '启用' : '停用') + '定时任务：' + s.name);
            ui.renderSchedules();
            return '已' + (enabled ? '启用' : '停用') + '定时任务「' + s.name + '」（id=' + s.id + '）' +
                (enabled ? '\n' + describeAISchedule(s) : '');
        },
    };
}
