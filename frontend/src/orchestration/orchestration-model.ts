// orchestration-model.ts：编排前端的纯数据归一与展示文案。
//
// 这里不碰 DOM、不调后端：把 AI 给的不可信草稿包成本窗口的 PlanRequest、
// 校验/格式化看板文本、解析审批卡里的 verify 编辑行。后端仍会整份重验。
import {pathKey} from '../core/event-scope.ts';

// 边界动态数据（AI 草稿 / 后端视图）按本模块读写字段收窄。
type Dict = Record<string, any>;

export const ORCH_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
    planning: '规划中',
    running: '运行中',
    paused: '已暂停',
    paused_no_window: '暂停（窗口已关）',
    stopped: '已停止',
    awaiting_user: '等用户',
    awaiting_arbitration: '等仲裁',
    blocked: '阻塞',
    done: '完成',
    failed: '失败',
    fault: '故障',
});

export const BATCH_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
    pending: '待派发',
    dispatched: '已广播',
    running: '执行中',
    verifying: '验收中',
    reviewing: '审查中',
    done: '完成',
    failed: '失败',
    blocked: '卡住',
    awaiting_user: '等用户',
    cancelled: '已取消',
    skipped: '已跳过',
});

export const FAILURE_LABELS: Readonly<Record<string, string>> = Object.freeze({
    no_report: '未回报（no_report）',
    stalled: '超时无进展（stalled）',
    session_gone: '执行会话消失',
    verify_failed: '验收失败',
    review_failed: '审查提出返工',
    review_unavailable: '审查不可用（未放行）',
    final_review_findings: '终审提出阻断/应修',
    over_budget: '超预算',
    blocked_by_dep: '上游失败',
    user_stopped: '用户停止',
    blocked: '执行者报告卡住',
    timeout_abort: '等待用户超时（abort）',
    attempts_exhausted: '尝试次数已用尽',
    dispatch_unavailable: '宿主连续起轮失败',
});

export function statusLabel(status: unknown): string {
    return ORCH_STATUS_LABELS[String(status || '')] || String(status || '未知');
}

export function batchStatusLabel(status: unknown): string {
    return BATCH_STATUS_LABELS[String(status || '')] || String(status || '未知');
}

export function failureLabel(reason: unknown): string {
    const key = String(reason || '');
    return FAILURE_LABELS[key] || (key ? key : '');
}

export function isTerminalStatus(status: unknown): boolean {
    return ['done', 'failed', 'stopped', 'fault'].includes(String(status || ''));
}

export function isAttentionStatus(status: unknown): boolean {
    return ['awaiting_user', 'awaiting_arbitration', 'blocked', 'paused_no_window', 'fault'].includes(String(status || ''));
}

// 权限档严格度：数值越大越严；编排执行会话只能继承或更严。
const SCOPE_RANK: Record<string, number> = {full: 0, auto: 1, edit: 2, read: 3};

export function stricterScope(base: unknown, wanted: unknown): string {
    const a = String(base || 'read');
    const b = String(wanted || '');
    if (!(b in SCOPE_RANK)) return a;
    return (SCOPE_RANK[b] || 0) >= (SCOPE_RANK[a] || 0) ? b : a;
}

function textOf(value: unknown): string {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

function intOf(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function stringList(value: unknown): string[] {
    return Array.isArray(value) ? value.map((v) => textOf(v).trim()).filter(Boolean) : [];
}

interface VerifyItem {file: string; args: string[]; cwd?: string; timeoutMs?: number}

function normalizeVerify(value: unknown): VerifyItem[] {
    return (Array.isArray(value) ? value : []).map((item) => {
        const raw = item && typeof item === 'object' ? item as Dict : {};
        return {
            file: textOf(raw.file).trim(),
            args: Array.isArray(raw.args) ? raw.args.map(textOf) : [],
            ...(textOf(raw.cwd).trim() ? {cwd: textOf(raw.cwd).trim()} : {}),
            ...(Number(raw.timeoutMs) > 0 ? {timeoutMs: Math.round(Number(raw.timeoutMs))} : {}),
        };
    }).filter((item) => item.file);
}

export function normalizeBatch(b: unknown, index: number): Dict {
    const raw = b && typeof b === 'object' ? b as Dict : {};
    return {
        id: textOf(raw.id).trim() || ('B' + (index + 1)),
        title: textOf(raw.title).trim() || ('批次 ' + (index + 1)),
        spec: textOf(raw.spec).trim(),
        owns: stringList(raw.owns),
        dependsOn: stringList(raw.dependsOn),
        verify: normalizeVerify(raw.verify),
        ...(Number(raw.timeoutMs) > 0 ? {timeoutMs: Math.round(Number(raw.timeoutMs))} : {}),
        model: {
            ...(textOf(raw.model && raw.model.first).trim() ? {first: textOf(raw.model.first).trim()} : {}),
            ...(textOf(raw.model && raw.model.retry).trim() ? {retry: textOf(raw.model.retry).trim()} : {}),
        },
    };
}

// AI 工具载荷 + 当前会话上下文 → 提交后端的 PlanRequest（workspace / parent / arbiter 不受模型控制）。
export function buildPlanRequest(input: unknown, context: unknown): Dict {
    const ctx = (context || {}) as Dict;
    const raw = input && typeof input === 'object' ? input as Dict : {};
    const rawPolicy = raw.policy && typeof raw.policy === 'object' ? raw.policy as Dict : {};
    const baseScope = textOf(ctx.scope) || 'read';
    // 执行会话继承母会话权限档（只能更严）；full 母会话派出的 Worker 仍是 full，不降成 edit。
    const scope = stricterScope(baseScope, rawPolicy.scope || baseScope);
    const policy: Dict = {
        scope,
        maxParallel: intOf(rawPolicy.maxParallel, 1, 8, 2),
        maxAttemptsPerBatch: intOf(rawPolicy.maxAttemptsPerBatch, 1, 2, 2),
        ...(Number(rawPolicy.budgetTokens) > 0 ? {budgetTokens: Math.round(Number(rawPolicy.budgetTokens))} : {}),
        ...(Number(rawPolicy.maxTotalRounds) > 0 ? {maxTotalRounds: Math.round(Number(rawPolicy.maxTotalRounds))} : {}),
        ...(Number(rawPolicy.maxWallMs) > 0 ? {maxWallMs: Math.round(Number(rawPolicy.maxWallMs))} : {}),
        batchTimeoutMs: intOf(rawPolicy.batchTimeoutMs, 60_000, 2 * 60 * 60 * 1000, 20 * 60 * 1000),
        auditIdleMs: intOf(rawPolicy.auditIdleMs, 2 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, 2 * 60 * 60 * 1000),
        arbiterTimeoutMs: 10 * 60 * 1000,
        arbiterMissLimit: 2,
        arbiterRotateAt: 0.7,
        // 逐批自动审查已取消（质量门只由终审统一做）：不再下传 review / reviewExplicit。
        // 后端 ValidatePlan 也会强制关掉，防止旧客户端重新打开已删除的执行路径。
        reviewModel: '',
        finalReview: rawPolicy.finalReview === true,
        finalReviewCount: rawPolicy.finalReview === true
            ? intOf(rawPolicy.finalReviewCount, 1, 3, 1) : 0,
        finalReviewModel: rawPolicy.finalReview === true ? textOf(rawPolicy.finalReviewModel).trim() : '',
        escalateOnRetry: false,
        allowWorkerModels: rawPolicy.allowWorkerModels === true,
        allowedWorkerModels: stringList(rawPolicy.allowedWorkerModels).slice(0, 5),
        autoRun: rawPolicy.autoRun === true,
        snapshotBeforeStart: rawPolicy.snapshotBeforeStart === true,
    };
    // 审计阈值必须 ≥ 2 × 最长批次超时（后端也会校验）。
    let maxBatch = policy.batchTimeoutMs as number;
    const batches = (Array.isArray(raw.batches) ? raw.batches : []).map((b: unknown, i: number) => normalizeBatch(b, i));
    for (const b of batches) {
        if (b.timeoutMs && b.timeoutMs > maxBatch) maxBatch = b.timeoutMs;
    }
    policy.auditIdleMs = Math.max(policy.auditIdleMs, 2 * maxBatch);
    return {
        title: textOf(raw.title).trim() || '未命名编排',
        goal: textOf(raw.goal).trim(),
        workspace: textOf(ctx.workspace),
        parentSessionId: textOf(ctx.sessionId),
        arbiterSessionId: textOf(ctx.sessionId),
        groupSnapshot: textOf(ctx.group),
        arbiterModelRef: textOf(ctx.modelRef),
        policy,
        batches,
    };
}

export function acceptsWorkspace(payloadRoot: unknown, workspace: unknown): boolean {
    return !!payloadRoot && !!workspace && pathKey(payloadRoot as string) === pathKey(workspace as string);
}

export function batchDoneRatio(view: unknown): {work: string, review: string, done: number, total: number} {
    const v = view as Dict | null | undefined;
    const batches = Array.isArray(v && v.batches) ? v!.batches as Dict[] : [];
    const work = batches.filter((b) => b.kind !== 'review');
    const review = batches.filter((b) => b.kind === 'review');
    const done = work.filter((b) => b.status === 'done' || b.status === 'skipped').length;
    const reviewDone = review.filter((b) => b.status === 'done').length;
    return {work: `${done}/${work.length}`, review: `${reviewDone}/${review.length}`, done, total: work.length};
}

export function formatElapsed(ms: unknown): string {
    const n = Math.max(0, Number(ms) || 0);
    if (n < 1000) return '0s';
    const sec = Math.floor(n / 1000);
    if (sec < 60) return sec + 's';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm' + (sec % 60 ? (sec % 60) + 's' : '');
    const hour = Math.floor(min / 60);
    return hour + 'h' + (min % 60 ? (min % 60) + 'm' : '');
}

// 看板/工具用的一句话摘要；不代替完整详情。
export function summarizeView(view: unknown): string {
    const v = view as Dict | null | undefined;
    const o = v && v.orchestration ? v.orchestration as Dict : v;
    if (!o) return '编排不存在';
    const ratio = batchDoneRatio(view || o);
    const lines = [
        `「${o.title || o.id}」${statusLabel(o.status)} · ${ratio.work} 批（审查 ${ratio.review}）` +
            (o.stats && o.stats.tokensUsed ? ` · ${o.stats.tokensUsed} tokens` : ''),
    ];
    if (o.goal) lines.push('目标：' + o.goal);
    const attention = (Array.isArray(v && v.batches) ? v!.batches as Dict[] : (o.batches as Dict[]) || [])
        .filter((b) => b.status === 'failed' || b.status === 'blocked' || b.status === 'awaiting_user');
    for (const b of attention.slice(0, 8)) {
        lines.push(`- ${b.id}「${b.title}」${batchStatusLabel(b.status)}` +
            (b.failureReason ? `：${failureLabel(b.failureReason)}` : '') +
            (b.attempts ? `（attempts ${b.attempts}）` : ''));
    }
    return lines.join('\n');
}

// 审批卡里的 verify 文本：每行一条 JSON（也接受整段 JSON 数组）。
// 编辑体验优先简单；真正的结构校验仍在 Go。
export function parseVerifyEditor(text: unknown): {ok: boolean, value: VerifyItem[], error?: string} {
    const raw = textOf(text).trim();
    if (!raw) return {ok: true, value: []};
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return {ok: false, value: [], error: 'verify 必须是 JSON 数组'};
        return {ok: true, value: normalizeVerify(parsed)};
    } catch {
        const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const out: unknown[] = [];
        for (const line of lines) {
            try {
                const item = JSON.parse(line);
                if (!item || typeof item !== 'object') throw new Error('not object');
                out.push(item);
            } catch {
                return {ok: false, value: [], error: 'verify 行无法解析：' + line};
            }
        }
        return {ok: true, value: normalizeVerify(out)};
    }
}

export function formatVerifyEditor(verify: unknown): string {
    const list = normalizeVerify(verify);
    if (!list.length) return '';
    return JSON.stringify(list, null, 2);
}

export function ownsToInput(owns: unknown): string {
    return stringList(owns).join(', ');
}

export function ownsFromInput(text: unknown): string[] {
    return textOf(text).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
}

// computeAuditIdleMs：审计阈值必须 ≥ 2 × 最长批次超时（含逐批 timeoutMs），
// 同时不把设置页给的更大默认值静默改小。审批卡编辑后按当前卡片重算。
export function computeAuditIdleMs(defaultMs: unknown, policy: unknown, batches: unknown): number {
    const p = policy as Dict | null | undefined;
    let maxBatch = Number(p && p.batchTimeoutMs) || 0;
    for (const b of (Array.isArray(batches) ? batches : []) as Dict[]) {
        const timeout = Number(b && b.timeoutMs) || 0;
        if (timeout > maxBatch) maxBatch = timeout;
    }
    return Math.max(Number(defaultMs) || 0, 2 * maxBatch);
}
