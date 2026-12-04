// ai-session-focus.js：AI 会话聚焦与系统通知激活（从 main.js 拆出的域模块，factory + 显式依赖注入）。
//
// focusAISession：跳到指定会话并前置窗口。跳转逻辑被它收口——消息中心的消息行/toast 点击
// 与系统通知点击（ai-notify-activate 事件）走同一条路。面板收着时先强制展开：只切会话不
// 开面板的话，用户只看到窗口前置、画面无任何变化（open(true) = 强制打开；无参 open() 是
// toggle 语义会关面板）。
// handleNotifyActivation：系统通知点击（Go 侧 COM 激活回调 → WindowShow + ai-notify-activate
// 事件）的 payload 形如 "ai-session=<id>"，解析出自带会话就跳；其余只享受「窗口已拉回前台」。
// 面板未初始化时由宿主 hook 创建（deps.aiPanel 惰性求值）。

// createAiSessionFocus 依赖（main.js 组合根传 getter）。
type AiSessionFocusDeps = {
    /** switchSession 自本批起返回切换完成 Promise；通知聚焦发起后不等待，但要接住意外 rejection。 */
    aiPanel: () => {
        open: (force?: boolean) => void;
        switchSession?: (sessionId: string, source?: string) => void | Promise<unknown>;
    } | null;
};

/** @param {AiSessionFocusDeps} deps */
export function createAiSessionFocus(deps: AiSessionFocusDeps) {
    /** @param {string} sessionId */
    function focusAISession(sessionId: string) {
        if (!sessionId) return;
        const panel = deps.aiPanel();
        if (!panel || !panel.switchSession) return;
        panel.open(true); // 强制打开：面板已开时无参 open() 是 toggle 关闭语义，会把面板关掉
        try {
            const pending = panel.switchSession(sessionId, 'notify-activate');
            // 可判定失败在导航内已 flash；这里兜住意外 rejection，避免 fire-and-forget 变成
            // unhandled rejection（诊断走 stderr，不弹窗打断用户）。
            if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
                (pending as Promise<unknown>).catch((e: unknown) => {
                    console.warn('通知聚焦切会话失败：' + ((e && (e as Error).message) || e));
                });
            }
        } catch (e) {}
    }

    /** @param {unknown} payload */
    function handleNotifyActivation(payload: unknown) {
        const hit = /(?:^|&)ai-session=([^&]+)/.exec(String(payload || ''));
        if (!hit) return;
        try { focusAISession(decodeURIComponent(hit[1])); } catch (e) {}
    }

    return {focusAISession, handleNotifyActivation};
}
