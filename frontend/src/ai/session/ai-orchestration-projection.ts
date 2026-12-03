// ai-orchestration-projection.ts：编排快照 → 会话字段投影的**纯计算**。
//
// 2026-12-03 架构评估提交 3（原 ai-panel.js:15897-15984，88 行）。
//
// 这条链原来把「算什么」和「改什么」绞在一起：边遍历会话边就地写字段，边写边置 touched。
// 拆开之后这里只产出两份清单（字段更新 / 该归档谁），宿主负责应用——好处是
// **投影规则第一次可以脱离会话对象直接测**：给一份会话快照 + 一批 batch，断言
// 「哪些会话该变成什么状态、谁该被归档」。
//
// 四条语义（都是踩过的坑，改动按行为变化评审）：
//   ① 同一 snapshot 重放时字段没变 → `touched=false`，宿主据此不重复落盘 / 重画；
//   ② 完成事件的 summary 可能先/后于 changed 事件到达：**缺省时保留旧值**，
//      不能用 null 把已投影好的进度徽标清空；
//   ③ 旧 attempt 的快照不能覆盖新 attempt 的投影（attempt 相等才允许更新）；
//   ④ 只有「确实落后于当前 attempt」的旧会话才归档，且跳过**当前查看**与**正在运行**的
//      ——快照可能早于 StartBatch 到达，把刚建好的当前 attempt 归档会让用户看着它消失。

/** 一个编排 batch 在快照里的形状（只列本模块用到的字段）。 */
export type OrchestrationBatchLike = {
    id: string;
    kind?: string;
    status?: string;
    failureReason?: string;
    attempts?: number;
    title?: string;
    reviewOf?: string;
    finalReview?: boolean;
    sessionId?: string;
} | null | undefined;

/** 会话上与本投影相关的字段（其余字段本模块不读不写）。 */
export type OrchestrationSessionLike = {
    id: string;
    archivedAt?: number;
    orchestration?: {
        id?: string;
        role?: string;
        batchId?: string;
        order?: number;
        attempt?: number;
    } | null;
    _orchestrationSummary?: any;
    _orchestrationBatchStatus?: any;
    _orchestrationSuperseded?: boolean;
} | null | undefined;

/** 一个会话要写入的字段（`hasOwn` 判定：值为 null / undefined 也是有效写入）。 */
export type OrchestrationSessionUpdate = {
    sessionId: string;
    summary?: any;
    order?: number;
    batchStatus?: any;
};

export type OrchestrationProjectionInput = {
    orchestrationId: unknown;
    parentSessionId: unknown;
    summary: unknown;
    batches: unknown;
    sessions: OrchestrationSessionLike[];
    /** 面板当前查看的会话（**不归档**：用户正看着它）。 */
    activeSessionId: string;
    /** 该会话是否正在运行（流式 / 压缩 / 起轮中）——运行中的不归档。 */
    isBusy: (sessionId: string) => boolean;
};

export type OrchestrationProjectionResult = {
    /** 有字段变化（宿主据此重画列表）。 */
    touched: boolean;
    /** 有会话被归档（宿主据此落盘）。 */
    archivedAny: boolean;
    updates: OrchestrationSessionUpdate[];
    /** 需要归档的会话 id（宿主写 archivedAt + superseded 标记 + 清信箱）。 */
    archives: string[];
};

export function projectOrchestrationSnapshot(input: OrchestrationProjectionInput): OrchestrationProjectionResult {
    const id = String(input.orchestrationId || '');
    const parentId = String(input.parentSessionId || '');
    const batchList: OrchestrationBatchLike[] = Array.isArray(input.batches) ? input.batches as OrchestrationBatchLike[] : [];
    const byBatch = new Map(batchList.map((b) => [b && b.id, b]));
    const batchIndex = new Map(batchList.map((b, i) => [b && b.id, i]));
    // 非 review 批次的原始下标：review 批次据此排到它的 work 后面
    const workIndex = new Map(
        batchList
            .map((b, i) => [b, i] as [OrchestrationBatchLike, number])
            .filter(([b]) => b && b.kind !== 'review')
            .map(([b, i]) => [b && b.id, i] as [string, number]),
    );

    /**
     * 会话在列表里的排序序号。
     *
     *   普通批：快照里的下标（后端顺序即执行顺序）
     *   最终审：排在所有批次之后（1000 + 下标）
     *   普通审：排在它对应的 work 之后（work 下标 + 0.5）
     */
    function orderOfBatch(b: OrchestrationBatchLike) {
        if (!b) return 0;
        if (b.kind !== 'review') return Math.max(0, Number(batchIndex.get(b.id)) || 0);
        if (b.finalReview) return 1000 + Math.max(0, Number(batchIndex.get(b.id)) || 0);
        return Math.max(0, Number(workIndex.get(b.reviewOf as string)) || 0) + 0.5;
    }

    let touched = false;
    const updates: OrchestrationSessionUpdate[] = [];

    for (const s of input.sessions) {
        if (!s) continue;
        const update: OrchestrationSessionUpdate = {sessionId: s.id};

        // ---- 发起会话 / 仲裁者：挂 summaries ----
        if (s.id === parentId || (s.orchestration && s.orchestration.id === id && s.orchestration.role === 'arbiter')) {
            // 完成事件的 summary 可能先/后于 changed 事件到达：缺省时保留旧值，
            // 不能用 null 把已经投影好的进度徽标清空。
            if (input.summary) {
                const before = s._orchestrationSummary;
                if (!before || JSON.stringify(before) !== JSON.stringify(input.summary)) {
                    update.summary = input.summary;
                    touched = true;
                }
            } else if (!s._orchestrationSummary) {
                // 注意：这条**不置 touched**（原实现如此）——它只是把 undefined 归成 null，
                // 不构成需要重画的可见变化。
                update.summary = null;
            }
        }

        // ---- 批次会话：排序 + 状态投影 ----
        if (s.orchestration && s.orchestration.id === id && s.orchestration.batchId) {
            const batch = byBatch.get(s.orchestration.batchId);
            const order = orderOfBatch(batch);
            if (s.orchestration.order !== order) {
                update.order = order;
                touched = true;
            }
            // 旧 attempt 的快照不能覆盖新 attempt 的投影；attempt 相等才允许更新。
            const sessionAttempt = Number(s.orchestration.attempt) || 0;
            const snapshotAttempt = batch ? (Number(batch.attempts) || 0) : 0;
            const staleSnapshot = sessionAttempt > 0 && snapshotAttempt > 0 && snapshotAttempt < sessionAttempt;
            if (!staleSnapshot) {
                const next = batch ? {
                    status: batch.status || '',
                    failureReason: batch.failureReason || '',
                    attempts: Number(batch.attempts) || 0,
                    title: batch.title || '',
                } : null;
                const before = s._orchestrationBatchStatus || null;
                const changed = (!before && !!next) || (!!before && !next)
                    || (before && next && (
                        before.status !== next.status
                        || before.failureReason !== next.failureReason
                        || before.attempts !== next.attempts
                        || before.title !== next.title));
                if (changed) {
                    update.batchStatus = next;
                    touched = true;
                }
            }
        }

        if (Object.keys(update).length > 1) updates.push(update);
    }

    // ---- 该归档谁 ----
    // 同一 batch 重派/重审会产生新会话，旧会话仍带着同一个 batchId。
    // 列表只保留后端当前绑定的 b.sessionId，其余旧 attempt 归档（不删除，历史可查）。
    const archives: string[] = [];
    const currentByBatch = new Map(
        batchList
            .filter((b) => b && b.sessionId)
            .map((b) => [b && b.id, b && b.sessionId] as [string, string]),
    );
    for (const s of input.sessions) {
        const orc = s && s.orchestration;
        if (!s || !orc || orc.id !== id || !orc.batchId) continue;
        const keep = currentByBatch.get(orc.batchId);
        // 没有当前绑定 / 就是当前绑定 / 已归档 / 正在看 → 都不动
        if (!keep || s.id === keep || s.archivedAt || s.id === input.activeSessionId) continue;
        if (input.isBusy(s.id)) continue;
        // 只归档「确实落后于当前 attempt」的会话。快照可能早于 StartBatch 到达，
        // 此时 batch.sessionId 还指向上一个会话；不能把刚建好的当前 attempt 归档。
        const sessionAttempt = Number(orc.attempt) || 0;
        const batch = byBatch.get(orc.batchId);
        const batchAttempt = batch ? (Number(batch.attempts) || 0) : 0;
        if (sessionAttempt > 0 && batchAttempt > 0 && sessionAttempt >= batchAttempt) continue;
        archives.push(s.id);
        touched = true;
    }

    return {touched, archivedAny: archives.length > 0, updates, archives};
}
