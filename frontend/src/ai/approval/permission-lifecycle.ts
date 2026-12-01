// permission-lifecycle.ts：模块级审批生命周期钩子的回填点（S0-6 自 ai-panel.js 迁出）。
//
// 所有审批最终汇入 registerPendingApproval（在 createAIPanel 闭包内），面板创建时把
// runLifecycle 装进这里，PermissionRequest 事件在审批卡出现前**阻塞**执行。
// 未注入（mock / 旧宿主 / 单测）时是 no-op，零影响。
//
// 为什么放在审批域：它是「审批发生前要不要先跑工作区钩子」这一策略的宿主侧插座，
// 和 remember-plan 同属审批的决策链；留在 ai-panel 顶层会让这条链在文件头就断开。
//
// 状态边界（arch-policy R7）：模块只持有注入的函数引用，不碰 DOM、不碰会话。

/** 审批开始前的钩子；返回 Promise 以便调用方阻塞等待。 */
export type PermissionLifecycleHook = (tool: string, session: any) => Promise<any>;

let permissionLifecycleHook: PermissionLifecycleHook = () => Promise.resolve();

/** 回填钩子。传非函数（或旧宿主没给）时回落 no-op——绝不能因为宿主没接就抛。 */
export function setPermissionLifecycleHook(fn: any): void {
    permissionLifecycleHook = typeof fn === 'function' ? fn : () => Promise.resolve();
}

/**
 * 在审批卡出现前阻塞执行匹配的工具钩子。
 * `tool` 是审批的归属名（命令/读取/写/动作/worktree:xxx），空串表示无法归属——
 * 仍然调用：钩子侧按空串处理是按「无匹配」跳过的既有约定。
 */
export function notifyPermissionLifecycle(tool: string, session: any): Promise<any> {
    return permissionLifecycleHook(tool, session);
}
