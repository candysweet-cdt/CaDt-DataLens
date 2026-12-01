// ai-lifecycle-started.ts：会话生命周期钩子的「已触发」登记。S0-2 自 ai-panel.js 闭包迁出。
//
// 语义（方案 docs/finished-plans/workspace-lifecycle-hooks.md）：窗口生命周期内每个会话
// 只跑一次 ai-session-start；内存态不持久化——重启后历史会话因 messages 非空本来就不会再触发。
// 子代理回合不走 startSessionTurn，不受影响。
//
// 为什么能整块搬（2026-12 实测）：宿主只有一个读者（startSessionTurnInner 的条件判断）
// 和一个写点（紧跟着的 add），没有第二处碰它。
//
// 单例假设：一个 JS 上下文只有一个面板（main.ts 只 createAIPanel 一次；Wails 多窗口各自
// 独立上下文）。若将来同一上下文出现第二个面板，本模块要改成 createLifecycleStarted()
// 工厂按实例持有，否则两个面板会共享登记、第二个面板不再触发钩子。

const lifecycleStartedSessions = new Set<any>();

/**
 * 登记「本会话已触发 session-start」。
 * 返回 true 表示首次（调用方据此决定是否真的跑钩子）——把原来的「has 判断 + add」
 * 两步收成一个原子动作，避免条件与写入之间出现第二个读者。
 */
export function markLifecycleStarted(sessionId: any): boolean {
    if (lifecycleStartedSessions.has(sessionId)) return false;
    lifecycleStartedSessions.add(sessionId);
    return true;
}
