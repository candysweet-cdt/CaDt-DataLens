// ai-session-wake.ts：三路「后台事件叫醒会话」的共享实现（B24）。
//
// 三路原本各写一遍同样的四步（找会话 → 归档则恢复 → 跨工作区拦截 → 投信箱 + 回执处理），
// 差别只在事件文案、提示语与 notifyFailure 的 key。逐字复制三次的后果不是行数，而是
// **修一处漏两处**：归档自动恢复、多工作区不判跨区的理由，之前在三处注释里各写了一遍。
//
// 本批只共享**可证明相同**的部分：
//   · `attach()`：按 id 找会话、归档则恢复并落盘 + 刷列表；找不到返回 null（静默丢弃）；
//   · `inOtherWorkspace()`：非多工作区窗口且会话归属别的根 → 拦截。
// 投递本身仍走 `ai-agent-notices.ts` 的 `deliverAgentNotice`（忙则排队、闲则起一轮），
// 各路的 kind / label / content、回执文案与失败提示**保持原样**——它们是产品语义不是样板。
//
// 三路的返回形态也保持原样：正计时与计时器是 async（历史原因：调用方 await），
// 生成完成是同步 void。这一批不改任何返回类型。
//
// 去重不在本模块：正计时「AI 自己停的」由 countupStopSuppressor 在 handleTimerEvent 里
// 消费（工具结果已带时长），本模块只负责「该投的时候怎么投」。

import {hasArchivedSideOwner, setSessionArchiveGroup} from './side-work.ts';

export type AISessionWakeDeps = {
    /** 全部会话（含未水合的桩）——每次现取。 */
    sessionList: () => any[];
    persistSessions: () => void;
    renderSessionList: () => void;
    /** 信箱投递（ai-agent-notices.ts）：忙则排队、闲则静默起一轮。 */
    deliverAgentNotice: (session: any, notice: any) => any;
    flash: (text: string, error?: boolean) => void;
    notifyFailure: (title: string, detail: string, options: {key: string; kind: string}) => void;
    /** 是否多工作区窗口（此时不判跨工作区：每个会话按自己的 workspace 解析上下文）。 */
    isMultiWorkspace: () => boolean;
    /** 本窗口工作区（多工作区下恒空——所以只在非多工作区模式里用）。 */
    windowWorkspace: () => string;
    /** 工作区归一 key（斜杠 / 盘符大小写差异算同一个根）。 */
    workspaceKey: (path?: any) => string;
    /** 标记时间线文案（正计时 / 计时器共用）。 */
    marksText: (info: any) => string;
};

export function createAISessionWake(deps: AISessionWakeDeps) {
    /**
     * 找到目标会话并按需恢复归档。
     * 找不到 = 会话已删除或属于别的窗口：静默丢弃（不是错误，别打扰用户）。
     */
    function attach(sessionId: string) {
        const sessions = deps.sessionList() || [];
        const session = sessions.find((s: any) => s.id === sessionId);
        if (!session || hasArchivedSideOwner(session, sessions)) return null;
        if (session.archivedAt) {
            // 绑定会话被归档：自动取消归档再唤醒（与定时任务一致）
            setSessionArchiveGroup(session, sessions, false);
            deps.persistSessions();
            deps.renderSessionList();
        }
        return session;
    }

    /**
     * 目标会话是否属于「其他工作区」，需要用户到对应窗口处理。
     *
     * 多工作区窗口**不做这个判定**：它本来的职责就是管多个仓库的会话，每个会话按自己的
     * workspace 解析上下文；而 windowWorkspace 在这里恒为空，照判会让所有绑定工作区的
     * 会话都被打成「属于其他工作区」——计时器到点永远送达不了。
     */
    function inOtherWorkspace(session: any) {
        if (deps.isMultiWorkspace()) return false;
        if (!session.workspace) return false;
        return deps.workspaceKey(session.workspace) !== deps.workspaceKey(deps.windowWorkspace());
    }

    /**
     * 正计时被停止（用户手动 / 到点自动）时给绑定会话投系统消息：AI 启动「盯耗时」的正计时后，
     * 停止发生时 AI 就能拿到实际时长（与标记时间线）并接话分析——countup 与 countdown 一样
     * 有感知闭环。
     */
    async function countupStop(sessionId: any, info: any) {
        const label = String((info && info.label) || '正计时');
        const session = attach(String(sessionId || ''));
        if (!session) return;
        try {
            const seconds = Math.max(0, Math.round(Number(info && info.startMs) ? (Date.now() - info.startMs) / 1000 : 0));
            const desc = seconds >= 60 && seconds % 60 === 0 ? (seconds / 60) + ' 分钟' : seconds + ' 秒';
            const marksText = deps.marksText(info);
            const stopKind = info && info.auto ? '（到点自动停止）' : '';
            // 必须投给绑定会话而不是面板当前会话：用户在别的对话里时，旧的 sendAppMessage
            // 会落到可见会话上（同一会话归属漏洞）。走信箱：忙则排队，闲则静默起一轮。
            const receipt = deps.deliverAgentNotice(session, {
                kind: 'timer',
                eventId: info?.id && 'stop:' + info.id,
                label: '正计时 · ' + label,
                content: '[正计时已停止' + stopKind + ' · ' + label + ']\n已计时长 ' + desc + '。' +
                    (marksText ? '期间标记时间线：' + marksText + '。\n' : '') +
                    '若此前在等待该事项的耗时结果，请基于时长与标记继续分析或简短向用户确认；无需展开无关内容。',
            });
            if (!receipt || !receipt.ok) {
                const detail = String((receipt && receipt.reason) || '未知');
                deps.flash('正计时「' + label + '」停止但未能通知会话：' + detail, true);
                deps.notifyFailure('正计时停止通知失败', '「' + label + '」：' + detail, {key: 'timer-notify', kind: 'error'});
                return;
            }
            deps.flash('正计时「' + label + '」已停止' + stopKind + '，已计 ' + desc +
                (receipt.woke ? '（已通知会话）' : '（已排入会话信箱）'));
        } catch (e) {
            const detail = String((e && (e as any).message) || e);
            deps.flash('正计时「' + label + '」停止通知失败：' + detail, true);
            deps.notifyFailure('正计时停止通知失败', '「' + label + '」：' + detail, {key: 'timer-notify', kind: 'error'});
        }
    }

    /**
     * 计时器到点（§4.13.3 #6）：与定时任务走**同一份**静默注入——不 open、不 switchSession、
     * 不忙等；目标空闲就起一轮，忙就排到它下一轮边界。
     */
    async function timerFired(payload: any) {
        const label = String((payload && payload.label) || '计时器');
        const sessionId = String((payload && payload.sessionId) || '');
        // 用 deps.sessionList() 而不是某个 getSessions() 访问器：早期写成 getSessions() 会抛
        // ReferenceError，被 onFire 的 catch 吞掉 → 到点静默无反应。
        const session = attach(sessionId);
        if (!session) return;
        try {
            if (inOtherWorkspace(session)) {
                const detail = '计时器「' + label + '」到点，但目标会话属于其他工作区，请到对应窗口处理';
                deps.flash(detail, true);
                deps.notifyFailure('计时器到点 · 需到其他窗口处理', detail, {key: 'timer-cross-ws', kind: 'info'});
                return;
            }
            const seconds = Math.max(1, Math.round(Number(payload && payload.endMs && payload.startMs ? (payload.endMs - payload.startMs) / 1000 : 0)));
            const desc = seconds >= 60 && seconds % 60 === 0 ? (seconds / 60) + ' 分钟' : seconds + ' 秒';
            const marksText = deps.marksText(payload);
            const receipt = deps.deliverAgentNotice(session, {
                kind: 'timer',
                eventId: payload?.id && 'fire:' + payload.id,
                label: '计时器 · ' + label,
                content: '[计时器到点 · ' + label + ']\n设定为 ' + desc + ' 的倒计时已结束。' +
                    (marksText ? '期间标记时间线：' + marksText + '。\n' : '') +
                    '请继续处理之前等待的事项；若已无可继续的步骤，简短告知用户计时结束即可。',
            });
            if (!receipt || !receipt.ok) {
                const detail = String((receipt && receipt.reason) || '未知');
                deps.flash('计时器「' + label + '」到点但未能注入：' + detail, true);
                deps.notifyFailure('计时器到点注入失败', '「' + label + '」：' + detail, {key: 'timer-inject', kind: 'error'});
                return;
            }
            deps.flash('计时器「' + label + '」已到点' + (receipt.woke ? '并唤醒' : '，已排入会话信箱'));
        } catch (e) {
            const detail = String((e && (e as any).message) || e);
            deps.flash('计时器「' + label + '」唤醒失败：' + detail, true);
            deps.notifyFailure('计时器唤醒失败', '「' + label + '」：' + detail, {key: 'timer-wake', kind: 'error'});
        }
    }

    /**
     * 生成任务完成 / 失败唤醒（异步 generate_image / generate_video）：对齐计时器到点的
     * 信箱投递。同步返回（调用方不 await）。
     */
    function genDone(job: any) {
        const sessionId = String((job && job.sessionId) || '');
        const session = attach(sessionId);
        if (!session) return;
        try {
            if (inOtherWorkspace(session)) {
                const detail = '生成任务「' + (job && job.entryName || '任务') + '」已结束，但目标会话属于其他工作区，请到对应窗口处理';
                deps.flash(detail, true);
                deps.notifyFailure('生成任务结束 · 需到其他窗口处理', detail, {key: 'gen-cross-ws', kind: 'info'});
                return;
            }
            const kindLabel = job.kind === 'video' ? '视频' : '图片';
            let content;
            if (job.status === 'done') {
                const lines = (job.files || []).map((file: any) => '- ' + file.path + '（' + file.mime + '，' + file.bytes + ' 字节）').join('\n');
                content = '[生成完成 · ' + kindLabel + ']\n「' + job.entryName + '」的任务已完成，产物：\n' + lines +
                    '\n请把上述路径告知用户（可在回复中用 Markdown 图片语法引用），或继续后续步骤。';
            } else {
                content = '[生成失败 · ' + kindLabel + ']\n「' + job.entryName + '」的任务失败：' + (job.error || '未知原因') +
                    '\n请向用户说明失败原因；如需重试请调整参数或检查生成条目配置。';
            }
            const receipt = deps.deliverAgentNotice(session, {
                kind: 'gen',
                eventId: job.id,
                label: '生成任务 · ' + job.entryName,
                content,
            });
            if (!receipt || !receipt.ok) {
                const detail = String((receipt && receipt.reason) || '未知');
                deps.flash('生成任务已结束但未能注入：' + detail, true);
                deps.notifyFailure('生成任务注入失败', detail, {key: 'gen-inject', kind: 'error'});
                return;
            }
            deps.flash('生成任务已结束' + (receipt.woke ? '并唤醒会话' : '，已排入会话信箱'));
        } catch (e) {
            const detail = String((e && (e as any).message) || e);
            deps.flash('生成任务唤醒失败：' + detail, true);
            deps.notifyFailure('生成任务唤醒失败', detail, {key: 'gen-notify', kind: 'error'});
        }
    }

    return {countupStop, timerFired, genDone};
}
