// 持续目标完成工具：写权限、会话与单调用约束由宿主回调和连续目标控制器裁定。
export function createGoalToolHandlers(deps: {complete: (input: {goalId?: string; summary?: string; verification?: unknown}, ctx: unknown) => unknown}) {
    return {
        submit_goal_completion: (input: {goalId?: string; summary?: string; verification?: unknown}, ctx: any) => {
            if (!ctx?.stream?.continuousGoalOnlyTool) throw new Error('请单独调用完成工具，不要同时调用其他工具。');
            const goalId = String(input?.goalId || '');
            const summary = String(input?.summary || '');
            const verification = Array.isArray(input?.verification) ? input.verification.map((item: any) => ({
                criterion: String(item?.criterion || ''), evidence: String(item?.evidence || ''),
            })) : [];
            return deps.complete({goalId, summary, verification}, ctx);
        },
    };
}
