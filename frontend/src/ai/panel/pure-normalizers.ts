// ai/panel/pure-normalizers.ts：会话落盘 / 审批 / 清单数据的**显式归一化**。
//
// 从 ai-panel.js 搬出（P2）。这批函数原本散在面板闭包里，是「隐式 schema」：
// 改字段时没有任何东西会红。集中到一处后，它们至少有了统一的位置与命名，
// 后续要给哪一项补显式 schema，从这里加即可。
//
// 为什么这批能整体搬走：全部是纯函数——入参是任意 JSON，出参是收敛后的形状，
// 不读面板状态、不碰 DOM。判据见 arch-policy.mjs「分节拆分判据」。
//
// 每条都带**容错**而非硬校验：旧数据、缺字段、类型漂移一律收敛到安全默认值，
// 而不是抛错——会话文件是长期资产，读到一条坏数据不该让整个列表打不开。
// 这正是它们不适合直接换成「纯 schema 声明」的原因：schema 表达不了
// 「pending 一律收敛成 ended」这类迁移语义（见 docs/reports/architecture-benchmark-2026-12.md §5）。
import {AI_TODO_LIMIT, aiTextOf} from '../core/ai-constants.ts';

/** 思考循环守卫记录：pending 只在流存活时有意义，页面重开后一律收敛为 ended，
 *  避免历史消息上出现一个永远等不到回答的「待确认」。 */
export function normalizeGuard(raw: any) {
    if (!raw || typeof raw !== 'object') return null;
    const states = ['warned', 'pending', 'continued', 'stopped', 'ended', 'cancelled'];
    if (!states.includes(raw.state)) return null;
    return {
        state: raw.state === 'pending' ? 'ended' : raw.state,
        key: aiTextOf(raw.key).slice(0, 160),
        action: aiTextOf(raw.action).slice(0, 32),
        source: aiTextOf(raw.source).slice(0, 32),
        repeats: Math.max(0, Number(raw.repeats) || 0),
        ratio: Math.max(0, Math.min(1, Number(raw.ratio) || 0)),
        chars: Math.max(0, Number(raw.chars) || 0),
        lines: Math.max(0, Number(raw.lines) || 0),
        detectedAt: Number(raw.detectedAt) || 0,
        answeredAt: Number(raw.answeredAt) || 0,
    };
}

/** 环境变量询问卡：没有名字就整条丢弃（无从展示）。 */
export function normalizeEnvAsk(raw: any) {
    if (!raw || typeof raw !== 'object') return null;
    const name = aiTextOf(raw.name).trim().slice(0, 128);
    if (!name) return null;
    const state = ['pending', 'approved', 'cancelled', 'failed'].includes(raw.state) ? raw.state : 'cancelled';
    return {
        state,
        name,
        description: aiTextOf(raw.description).slice(0, 500),
    };
}

/** 待办清单：条目数受 AI_TODO_LIMIT 约束，正文压平成单行。 */
export function normalizeTodos(raw: any) {
    if (!Array.isArray(raw)) return [];
    const list = [];
    for (const item of raw.slice(0, AI_TODO_LIMIT)) {
        if (!item || typeof item !== 'object') continue;
        const content = aiTextOf(item.content).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!content) continue;
        const status = ['pending', 'in_progress', 'completed'].includes(item.status) ? item.status : 'pending';
        list.push({content, status});
    }
    return list;
}

/** 单条文件变更：没有 path 就整条丢弃。tool 只有 edit_file / write_file 两种。 */
export function normalizeChange(raw: any) {
    if (!raw || typeof raw !== 'object' || !raw.path) return null;
    return {
        path: aiTextOf(raw.path),
        relPath: aiTextOf(raw.relPath) || aiTextOf(raw.path),
        tool: raw.tool === 'edit_file' ? 'edit_file' : 'write_file',
        added: Math.max(0, Number(raw.added) || 0),
        removed: Math.max(0, Number(raw.removed) || 0),
        time: Number(raw.time) || Date.now(),
    };
}

/** 每轮结束的「已编辑文件」汇总卡数据（Qoder 风格）。 */
import {normalizeTurnReviewRef} from '../chat/ai-turn-review.ts';

export function normalizeChangesSummary(raw: any) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const files = (Array.isArray(source.files) ? source.files : [])
        .map((file: any) => ({
            relPath: aiTextOf(file && file.relPath),
            path: aiTextOf(file && file.path),
            added: Math.max(0, Math.round(Number(file && file.added) || 0)),
            removed: Math.max(0, Math.round(Number(file && file.removed) || 0)),
        }))
        .filter((file: any) => file.relPath)
        .slice(0, 50);
    const reviewTurn = normalizeTurnReviewRef(source.reviewTurn);
    return reviewTurn ? {files, reviewTurn} : {files};
}
