// @ts-check
// ai-session-focus.js：AI 会话聚焦与系统通知激活（从 main.js 拆出的域模块，factory + 显式依赖注入）。
//
// focusAISession：跳到指定会话并前置窗口。跳转逻辑被它收口——消息中心的消息行/toast 点击
// 与系统通知点击（ai-notify-activate 事件）走同一条路。面板收着时先强制展开：只切会话不
// 开面板的话，用户只看到窗口前置、画面无任何变化（open(true) = 强制打开；无参 open() 是
// toggle 语义会关面板）。
// handleNotifyActivation：系统通知点击（Go 侧 COM 激活回调 → WindowShow + ai-notify-activate
// 事件）的 payload 形如 "ai-session=<id>"，解析出自带会话就跳；其余只享受「窗口已拉回前台」。
// 面板未初始化时由宿主 hook 创建（deps.aiPanel 惰性求值）。

/**
 * createAiSessionFocus 依赖（main.js 组合根传 getter）。
 * @typedef {Object} AiSessionFocusDeps
 * @property {() => {open: (force?: boolean) => void, switchSession?: (sessionId: string, source?: string) => void} | null} aiPanel AI 面板（宿主 hook 惰性创建；open 是聚焦语义的硬要求）
 */

/** @param {AiSessionFocusDeps} deps */
export function createAiSessionFocus(deps) {
    /** @param {string} sessionId */
    function focusAISession(sessionId) {
        if (!sessionId) return;
        const panel = deps.aiPanel();
        if (!panel || !panel.switchSession) return;
        panel.open(true); // 强制打开：面板已开时无参 open() 是 toggle 关闭语义，会把面板关掉
        try { panel.switchSession(sessionId, 'notify-activate'); } catch (e) {}
    }

    /** @param {unknown} payload */
    function handleNotifyActivation(payload) {
        const hit = /(?:^|&)ai-session=([^&]+)/.exec(String(payload || ''));
        if (!hit) return;
        try { focusAISession(decodeURIComponent(hit[1])); } catch (e) {}
    }

    return {focusAISession, handleNotifyActivation};
}
