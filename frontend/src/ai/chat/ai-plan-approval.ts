// ai-plan-approval.ts：计划审批的纯判定（无 DOM / 无闭包状态）。
// 依赖倒置 R1 从 chat/ai-takeover.ts 抽出：回合执行器收尾时要判断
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

// 视图共享同一会话的收起状态，不影响其他会话。
export function createPlanDismissals(){
    // key 尾部固定为时间和长度，前面的会话 ID 本身可以带冒号。
    const owner=(key:string)=>key.replace(/:[^:]*:[^:]*$/,'');
    const dismissed=new Map<string,string>();
    return {
        getDismissedPlanApproval:(key:string)=>dismissed.get(owner(key)) || '',
        setDismissedPlanApproval:(key:string,id=owner(key))=>{
            if(key) dismissed.set(id,key);
            else dismissed.delete(id);
        },
    };
}

export function planApprovalKey(session: any, plan: any) {
    return session.id + ':' + (Number(plan.ts) || 0) + ':' + String(plan.markdown || '').length;
}
