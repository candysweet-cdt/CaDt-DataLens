// 持续目标的会话元数据、工具契约和模型提示。恢复权由运行宿主单独持有。
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'completed' | 'cancelled';
export type GoalVerification = {criterion: string; evidence: string};
export type ContinuousGoal = {
    id: string; title: string; criteria: string[]; status: GoalStatus;
    reason?: string; summary?: string; verification?: GoalVerification[];
};
export const GOAL_TOOL = 'submit_goal_completion';
export const GOAL_MIN_DELAY = 30_000;
const statuses = new Set<GoalStatus>(['active', 'paused', 'blocked', 'completed', 'cancelled']);

export function goalCriteria(raw: unknown): string[] {
    const lines = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\r?\n/) : [];
    return [...new Set(lines.filter(x => typeof x === 'string').map(x => x.trim().slice(0, 300)).filter(Boolean))].slice(0, 12);
}

export function normalizeContinuousGoal(raw: unknown): ContinuousGoal | null {
    const x = raw as Partial<ContinuousGoal> | null;
    if (!x || typeof x.id !== 'string' || !/^[\w-]{1,100}$/.test(x.id) || typeof x.title !== 'string' || !x.title.trim() || !x.status || !statuses.has(x.status)) return null;
    const criteria = goalCriteria(x.criteria);
    if (!criteria.length) return null;
    const goal: ContinuousGoal = {id: x.id, title: x.title.trim().slice(0, 2000), criteria, status: x.status};
    if (typeof x.reason === 'string') goal.reason = x.reason.slice(0, 500);
    if (x.status === 'completed') {
        const result = validateGoalResult(goal, x.summary, x.verification);
        if (!result) return {...goal, status: 'blocked', reason: '完成记录不完整，请核对历史。'};
        Object.assign(goal, result);
    }
    return goal;
}

export function validateGoalResult(goal: ContinuousGoal, summary: unknown, verification: unknown) {
    if (typeof summary !== 'string' || !summary.trim() || summary.length > 2000 || !Array.isArray(verification) || verification.length !== goal.criteria.length) return null;
    const results = new Map<string, string>();
    for (const item of verification) {
        const key = item?.criterion;
        const text = item?.evidence;
        if (!goal.criteria.includes(key) || results.has(key) || typeof text !== 'string' || !text.trim() || text.length > 1200) return null;
        results.set(key, text.trim());
    }
    return {summary: summary.trim(), verification: goal.criteria.map(criterion => ({criterion, evidence: results.get(criterion)!}))};
}

export function continuousGoalPrompt(raw: unknown): string {
    const goal = normalizeContinuousGoal(raw);
    if (goal?.status !== 'active') return '';
    return '<continuous_goal>\n' + JSON.stringify({goalId: goal.id, goal: goal.title, criteria: goal.criteria}).replaceAll('<', '\\u003c') +
        '\nContinue from the conversation history. After verifying every criterion, call submit_goal_completion alone. A prose reply or a submitted plan does not complete the goal. Respect permission and approval boundaries.\n</continuous_goal>';
}

export function goalWakeDelay(attempt: number, retryAfterMs = 0): number {
    return Math.max(Math.min(300_000, GOAL_MIN_DELAY * 2 ** Math.max(0, attempt)), Number.isFinite(retryAfterMs) ? Math.min(retryAfterMs, 2_147_000_000) : 0);
}
