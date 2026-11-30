// @ts-check
// ai-plan-cleanup.js：计划文件被清除后的会话侧收尾（附录 B3 的跨窗口口径）。
//
// 两条路径，按「会话在不在本窗口内存里」分流：
//   · 本窗口持有的会话 → 清 `session.activePlan` 并 persistSessions（主路径：openPlan 开头
//     「没有可查看的计划」即返回，根本到不了补写分支）。**只动本窗口的会话对象**，别窗口的
//     会话对象在这里改不到，改了也会被它的旧快照写回（B3 的竞态）。
//   · 所有命中的会话（含别窗口 / 已不可见的临时会话）→ 写独立墓碑标记文件，别的窗口重读
//     会话后 openPlan 命中守卫即拒绝补写与预览，不试图展示内存里的旧计划。
// 墓碑与 `activePlan.ts` 比时间：用户之后重新提交的计划（ts 更新）删不掉。
import {shouldBlockPlanOpen} from '../core/plan-cleanup.ts';

type AIPlanCleanupSession = {
    id: string;
    activePlan?: { ts?: number; markdown?: string; } | null;
};
type AIPlanCleanupDeps = {
    sessions: () => AIPlanCleanupSession[];
    persistSessions: () => void;
    backend: () => any;
    flash?: (message: string, isError?: boolean) => void;
};

/**
 * @param {AIPlanCleanupDeps} deps
 */
export function createAIPlanCleanup(deps: AIPlanCleanupDeps) {
    /**
     * 读墓碑时间戳（毫秒；0 = 没有标记）。读失败按「没有标记」处理：
     * 守卫失效最多是多一次原本就有的补写，不能因为一次读失败让用户打不开计划。
     * @param {string} sessionId
     * @returns {Promise<number>}
     */
    async function planClearedAt(sessionId: string): Promise<number> {
        const id = String(sessionId == null ? '' : sessionId).trim();
        if (!id) return 0;
        const backend = deps.backend();
        if (!backend || typeof backend.AISessionPlanClearedAt !== 'function') return 0;
        try {
            return Number(await backend.AISessionPlanClearedAt(id)) || 0;
        } catch (e) {
            return 0;
        }
    }

    /**
     * 墓碑守卫：命中时 openPlan 直接拒绝（不补写、不预览，§3.4）。
     * @param {number} clearedAt
     * @param {AIPlanCleanupSession['activePlan'] | null | undefined} plan
     * @returns {boolean}
     */
    function blocksOpen(clearedAt: number, plan: AIPlanCleanupSession['activePlan'] | null | undefined): boolean {
        return shouldBlockPlanOpen(clearedAt, plan ? Number(plan.ts) || 0 : 0);
    }

    /**
     * 写墓碑（批量）。没有绑定（旧宿主 / dev 缺 mock）时静默跳过：主路径清 activePlan 仍然生效。
     * @param {string[]} sessionIds
     * @returns {Promise<number>}
     */
    async function markCleared(sessionIds: string[]): Promise<number> {
        const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : [])
            .map((id) => String(id == null ? '' : id).trim())
            .filter(Boolean)));
        if (!ids.length) return 0;
        const backend = deps.backend();
        if (!backend || typeof backend.AISessionMarkPlanCleared !== 'function') return 0;
        try {
            return Number(await backend.AISessionMarkPlanCleared(ids)) || 0;
        } catch (e) {
            const text = e instanceof Error ? e.message : String(e);
            if (deps.flash) deps.flash('计划清除标记写入失败：' + text, true);
            return 0;
        }
    }

    /**
     * 计划文件已删除后的收尾：本窗口会话清 activePlan（主路径）+ 全员写墓碑（跨窗口兜底）。
     * @param {string[]} sessionIds 被删计划文件命中的会话 id
     * @returns {Promise<{cleared: string[], marked: number}>} cleared = 实际清了 activePlan 的会话
     */
    async function applyDeleted(sessionIds: string[]): Promise<{ cleared: string[]; marked: number; }> {
        const ids = new Set((Array.isArray(sessionIds) ? sessionIds : [])
            .map((id) => String(id == null ? '' : id).trim())
            .filter(Boolean));
        
        const cleared: string[] = [];
        if (ids.size) {
            for (const session of deps.sessions() || []) {
                if (!session || !session.id || !ids.has(String(session.id))) continue;
                if (!session.activePlan) continue;
                // 清 activePlan 后：回注块不再带上计划，openPlan 开头即「没有可查看的计划」。
                session.activePlan = null;
                cleared.push(String(session.id));
            }
            if (cleared.length) deps.persistSessions();
        }
        const marked = await markCleared(Array.from(ids));
        return {cleared, marked};
    }

    return {planClearedAt, blocksOpen, markCleared, applyDeleted};
}
