// isolation-decision.ts：隔离区动作是否需要人工审阅的纯策略。
//
// 授权原则（与权限档位一致）：
//   · 非 Full 档：所有隔离区创建 / 回灌 / 丢弃都走人工审批卡；
//   · Full 档：视为已授权工程操作，主会话与其派生子代理同一策略；
//   · 项目规则显式 ask / deny（丢弃同时检查 delete 规则）、调用方显式审阅要求，始终优先于 Full；
//   · 规则缺失 / 读取失败按需要审阅兜底（fail-closed）。
import {evaluatePermissionRules} from '../security/ai-permissions.ts';

export type IsolationAction = 'create' | 'export' | 'discard';

export type IsolationReviewInput = {
    scope: string;
    action: IsolationAction;
    /** 展示用相对路径（用于规则匹配）。 */
    relPath?: string;
    /** 其他候选路径（如外置数据根下的真实隔离区路径）；任一命中 ask/deny 都转人工。 */
    altPaths?: Array<string | undefined | null>;
    /** 调用方或宿主明确要求先审阅（如用户点选“先给我看”）。 */
    explicitReview?: boolean;
    /** 项目权限规则；缺失或无法读取按审阅兜底。 */
    rules?: any;
};

export function decideIsolationManualReview(input: IsolationReviewInput): boolean {
    if (input.scope !== 'full') return true;
    if (input.explicitReview) return true;
    if (!input.rules || typeof input.rules !== 'object') return true;
    try {
        const subjects = [input.relPath || ('.cadt/worktree/' + input.action)];
        for (const alt of input.altPaths || []) if (alt) subjects.push(String(alt));
        for (const subject of subjects) {
            const kinds = input.action === 'discard' ? ['write', 'delete'] : ['write'];
            for (const kind of kinds) {
                const hit = evaluatePermissionRules(input.rules, kind as any, subject);
                if (hit.decision === 'ask' || hit.decision === 'deny') return true;
            }
        }
    } catch (e) {
        return true;
    }
    return false;
}
