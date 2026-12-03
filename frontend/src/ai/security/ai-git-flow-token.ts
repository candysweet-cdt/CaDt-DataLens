// ai-git-flow-token.ts：Git 快捷操作的一次性窄豁免令牌表。
//
// 2026-12-03 依赖倒置「按分节搬」第 2 例（原 ai-panel.js:6573-6592）。搬的是**状态簇**：
// `gitFlowTokens` 这张表连同读写它的两个方法进模块，状态归模块自持，宿主只在两处用它
// （审批链取令牌、Git 菜单动作打令牌）。
//
// 语义（改动按「安全行为变化」评审）：
//   · 点 Git 快捷操作 → 给**当前会话**打一个 {git 根, 过期时间} 令牌；
//   · auto 档下，命令经危险检测与项目规则判定后，若 cwd 落在该 git 根内且命令静态安全，
//     可免逐条审批（`gitFlowSafeCommand` 的判定不在本模块，那是 ai-command-rules 的纯函数）；
//   · TTL 15 分钟、按会话归属、**不持久化**（重启即失效，令牌不该跟着文件活）。

/** 令牌有效期：15 分钟。改它等于改「一次 Git 操作能免审批多久」。 */
export const GIT_FLOW_TOKEN_TTL_MS = 15 * 60 * 1000;

export type GitFlowToken = {root: string; expiresAt: number};

export function createGitFlowTokens(options?: {now?: () => number}) {
    const now = (options && options.now) || (() => Date.now());
    // sessionId -> {root, expiresAt}
    const tokens = new Map<string, GitFlowToken>();

    function set(sessionId: string, root: string) {
        if (!sessionId || !root) return;
        tokens.set(sessionId, {root, expiresAt: now() + GIT_FLOW_TOKEN_TTL_MS});
    }

    /** 取有效令牌；过期即删并返回 null（惰性清理，不另起定时器）。 */
    function get(sessionId: string): GitFlowToken | null {
        const token = tokens.get(sessionId);
        if (!token) return null;
        if (now() > token.expiresAt) {
            tokens.delete(sessionId);
            return null;
        }
        return token;
    }

    /** 只读快照（测试与诊断用）：外部拿不到表本身。 */
    function size() {
        return tokens.size;
    }

    function clear() {
        tokens.clear();
    }

    return {set, get, size, clear};
}
