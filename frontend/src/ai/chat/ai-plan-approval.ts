// ai-plan-approval.ts：计划审批的纯判定（无 DOM / 无闭包状态）。
// 2026-12-02 依赖倒置 R1 从 chat/ai-takeover.ts 抽出：回合执行器收尾时要判断
// 「待批准的计划卡是否该让路」，它需要的只是这两个纯函数，不需要整块接管域。
//
// 唯一真源是 session.activePlan（见 ai-plan-file.ts）——不扫消息：模型提交后
// 补一句话、跑几个工具轮，都不影响审批卡的显示与指向。
export function pendingPlanOf(session: any) {
    if (!session || !session.planMode) return null;
    const plan = session.activePlan;
    if (!plan || plan.status !== 'pending' || !String(plan.markdown || '').trim()) return null;
    return plan;
}

// 审批卡的「同一条计划」标识：换计划（ts / 正文长度变化）即视为新卡，收起状态自动复位。
export function planApprovalKey(session: any, plan: any) {
    return session.id + ':' + (Number(plan.ts) || 0) + ':' + String(plan.markdown || '').length;
}
