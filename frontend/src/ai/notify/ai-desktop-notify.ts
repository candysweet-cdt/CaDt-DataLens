// ai-desktop-notify.ts：桌面通知出口（B31a 自 ai-panel.js 迁出）。
//
// 两层：`foreground()` 回答「本进程有没有窗口在前台」，`notifyDesktop()` 把一条通知交给
// 消息中心 / 系统卡片 / 任务栏闪烁。**投递目标的判定不在本模块**——它是
// core/ai-notify-policy.ts 的纯函数 desktopNotifyTargets（前/后台 × 两个弹层开关 × 完成态），
// 本模块只负责按判定执行，并把「开关全关也照样记消息中心」这条兜底写清楚。
//
// `notifyTurnFinished()` 是回合收尾的三条分支（失败 / 计划待批准 / 普通完成），
// 各自由 config 的开关独立控制；计划待批准的判定与审批卡同源（activePlan.status==='pending'），
// 且必须前置——submit_plan 形态的正文可为空。

import {buildNotifyActivationPayload, desktopNotifyTargets} from '../core/ai-notify-policy.ts';

export type AIDesktopNotifyDeps = {
    backend: any;
    /** 只读：两个弹层开关、四个事件开关、提示音。 */
    config: () => any;
    session: {current: () => any; isOpen: () => boolean};
    /** 页面级「应用在前台」判定（后端系统判定拿不到时的回退）。 */
    appInForeground: () => boolean;
    /** 消息中心（宿主可选：没有就只走系统卡片）。 */
    addMessage?: (entry: any, opts: any) => void;
    /** 计划是否真的在等用户回话（继续规划讨论轮不算待批准）。 */
    planAwaitingUserReply: (session: any) => boolean;
    /** 完成通知的正文摘要。 */
    preview: (text: any, max: number) => string;
};

export function createAIDesktopNotify(deps: AIDesktopNotifyDeps) {
    /**
     * 本进程有没有窗口在前台：后端系统级判定优先，拿不到（旧构建 / 非 Windows）
     * 再退回页面判断。
     */
    function foreground(): Promise<boolean> {
        const ask = deps.backend && deps.backend.AppWindowActive;
        if (typeof ask !== 'function') return Promise.resolve(deps.appInForeground());
        try {
            return Promise.resolve(ask()).then((value) => value === true).catch(() => deps.appInForeground());
        } catch (e) {
            return Promise.resolve(deps.appInForeground());
        }
    }

    function notifyDesktop(options: any): void {
        const config = deps.config() || {};
        const inApp = config.notifyInApp === true;
        const system = config.notifySystem === true;
        const sessionId = String(options.sessionId || '');
        const kind = options.kind === 'error' ? 'error' : (options.kind === 'success' ? 'success' : 'info');
        const title = options.title || 'CaDt-DataLens';
        const body = options.body || '';
        // 「你看得见这条会话吗」：面板开着且就停在这个会话才算看得见（没有 sessionId 的一律算看不见）。
        const current = deps.session.current();
        const viewingOther = !(sessionId && deps.session.isOpen() && current && current.id === sessionId);
        const completion = options.completion === true;
        const deliver = (targets: any) => {
            // 消息中心只记「需要你回来处理」的（可事后查、可点开跳转）；例行任务完成不记——
            // 一轮一条会把【消息】列表刷成流水账，会话列表已有「已完成未查看」角标。
            // 只有「人在软件里但看的是别的会话」才额外右下角弹。
            if (targets.centerRecord !== false && typeof deps.addMessage === 'function') {
                deps.addMessage({kind, title, body, sessionId}, {toast: !!targets.inAppToast});
            }
            if (targets.systemToast && deps.backend.NotifySystemToast) {
                // 未在系统登记过应用标识时，Windows 会「返回成功但不显示」——后端会主动登记，
                // 并把登记失败 / 用户关掉本应用通知这类错误返回来；以前静默吞掉，
                // 只能看到「开关开着但从来不弹」，现在至少留一条可查的日志。
                // payload（ai-session=<id>）在点击通知时由 Go 侧原样回传，前端据此跳会话。
                try {
                    const sent = deps.backend.NotifySystemToast(title, body, buildNotifyActivationPayload(sessionId), config.notifySound === false);
                    if (sent && typeof sent.then === 'function') {
                        sent.catch((e: any) => console.warn('[系统通知] 发送失败：', (e && e.message) || e));
                    }
                } catch (e: any) {
                    console.warn('[系统通知] 发送失败：', (e && e.message) || e);
                }
            }
            // 任务栏闪烁只在人离开了软件时才有意义。
            if (targets.taskbarFlash && deps.backend.NotifyAttention) {
                try {
                    deps.backend.NotifyAttention(!!config.notifySound);
                } catch (e) {}
            }
        };
        if (!inApp && !system) {
            // 两个弹层开关都关着也照样走一遍：消息中心仍要记「需要处理」的那几条。
            deliver({centerRecord: !completion, systemToast: false, inAppToast: false, taskbarFlash: false});
            return;
        }
        foreground().then((fg) => {
            deliver(desktopNotifyTargets({
                inApp, system, foreground: fg, viewingOther,
                completion,
            }));
        });
    }

    function notifyTurnFinished(session: any, assistant: any, stopped: boolean): void {
        if (!session || !assistant || stopped || assistant.status === 'stopped') return;
        const config = deps.config() || {};
        if (assistant.status === 'error') {
            if (config.notifyError === false) return;
            notifyDesktop({
                kind: 'error',
                title: 'AI 任务失败',
                body: (session.title || '会话') + ' · ' + (assistant.error || '请求失败'),
                sessionId: session.id,
            });
            return;
        }
        if (assistant.status !== 'done') return;
        // 计划待批准判定与审批卡同源（session.activePlan.status==='pending'），且必须前置：
        // submit_plan 形态的正文可为空，不能被下面的 content 检查挡掉；模型以正文给计划的旧场景
        // （activePlan 不存在）不再误报「待批准」，落回普通完成通知。继续规划讨论轮
        // （用户已对计划发言、审批卡已收起）不算待批准，不再弹「等你批准」。
        if (session && session.planMode && session.activePlan && session.activePlan.status === 'pending'
            && deps.planAwaitingUserReply(session)) {
            if (config.notifyApprove === false) return;
            notifyDesktop({
                kind: 'info',
                title: 'AI 计划待批准',
                body: (session.title || '会话') + ' · 计划已生成，等你批准后开始执行',
                sessionId: session.id,
            });
            return;
        }
        if (!String(assistant.content || '').trim()) return;
        if (config.notifyFinish === false) return;
        // completion: true —— 这条只可能落到「软件在后台时的系统卡片 / 任务栏闪烁」，
        // 不进消息中心（一轮一条会把【消息】列表刷成流水账，见 ai-notify-policy.ts）。
        notifyDesktop({
            kind: 'success',
            title: 'AI 任务完成',
            completion: true,
            body: (session.title || '会话') + ' · ' + deps.preview(assistant.content, 90),
            sessionId: session.id,
        });
    }

    return {foreground, notifyDesktop, notifyTurnFinished};
}
