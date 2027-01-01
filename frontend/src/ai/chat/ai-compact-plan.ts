// Pure compaction planning. Cuts are exclusive offsets in this live message array.
import { isRealUserTurn } from './ai-context-slim.ts';
import {projectModelHistory} from './ai-notice-history.ts';
export type CompactCall = {
    id?: string;
    name?: string;
    arguments?: unknown;
    function?: {
        name?: string;
        arguments?: unknown;
    };
};
export type CompactMessage = {
    role?: string;
    status?: string;
    interrupted?: boolean;
    agent?: {state?: string};
    content?: unknown;
    name?: string;
    toolCalls?: CompactCall[];
    toolCallId?: string;
    tool_call_id?: string;
    tool_calls?: CompactCall[];
    images?: unknown[];
    videos?: unknown[];
    _mid?: string;
    ts?: number;
    turnStartedAt?: number;
    steer?: unknown;
    notice?: unknown;
    systemNote?: unknown;
    sideInherited?: boolean;
    app?: unknown;
    from?: string;
    artifactPath?: string;
    activityStatus?: string;
    compactEvidence?: unknown;
    persistBudgeted?: boolean;
    approval?: {state?: string} | null;
    bg?: {state?:string; jobId?:string; code?:number|null};
};
export type CompactSource = {
    sideSource?: unknown;
    id?: string;
    worktree?: {branch?:string; path?:string} | null;
    readRoots?: string[];
    workspace?: string;
    scope?: string;
    privacyMode?: string;
    privacyLevel?: string;
    rootSessionId?: string;
    parentSessionId?: string;
    messages?: CompactMessage[];
    summary?: CompactRecord | null;
    todos?: unknown;
};
export type CompactRecord = {
    sideSourceCovered?: boolean;
    text?: string;
    upTo?: number;
    createdAt?: number;
    cutKind?: string;
    coverage?: {
        from: number;
        to: number;
        chars: number;
        truncated: boolean;
        degraded?: boolean;
        replanned?: boolean;
    };
    archiveKey?: string;
    archiveTruncated?: boolean;
    archiveBytes?: number;
    recentFiles?: string[];
    checkpointId?: string;
    continuity?: unknown;
    receipts?: string[];
    turnOrigin?: {mid: string; startedAt: number};
    prev?: {
        text: string;
        upTo?: number;
        createdAt?: number;
        archiveKey?: string;
    };
};
export function hasCompactHistory(session:CompactSource) {
    const n = Array.isArray(session.messages) ? session.messages.length : 0;
    return n >= 2 || (n === 1 && !!session.sideSource && !session.summary?.sideSourceCovered);
}
export type CutPlan = {
    cutoff: number;
    kind: 'none' | 'user-turn' | 'tool-group';
    budgetCut: number;
    rollbackTokens: number;
    retainedTokens: number;
    archivedTokens: number;
    reason: 'under-budget' | 'indivisible' | 'ready';
};
const tokensOf = (n: number) => Number.isFinite(n) ? Math.max(0, n) : 0;

// 只给已结束的历史读取留出通道。不能从工具结果推断写入、命令或第三方工具已经停止。
const interruptedReads = new Set(['read_file', 'read_image', 'read_video', 'list_dir', 'search_text',
    'glob', 'code_outline', 'memory_read', 'memory_list', 'cognition_read', 'cognition_status']);

// 返回必须保留的最近工具组起点，负数表示整段不可用。发送前的 wire 检查只核对配对。
export function compactToolBoundary(list: any[], wire = false) {
    let last = list.length, interrupted = -1;
    const open = new Map<string, string>();
    for (const [index, message] of list.entries()) {
        if (!message || (open.size && message.role !== 'tool')) return -1;
        if (!wire && (message.status === 'streaming' || message.status === 'running' ||
            message.status === 'pending' || message.approval?.state === 'pending' ||
            (message.agent?.state === 'running' && message.role !== 'tool'))) return -1;
        const calls = message.toolCalls || message.tool_calls || [];
        if (!Array.isArray(calls)) return -1;
        if (calls.length) {
            if (message.role !== 'assistant' || open.size) return -1;
            last = index;
            for (const call of calls) {
                if (!call?.id || open.has(call.id)) return -1;
                open.set(call.id, call.name || call.function?.name || '');
            }
        }
        const id = message.toolCallId || message.tool_call_id;
        if (!wire && message.interrupted) {
            const name = open.get(id) || message.name;
            if (message.role !== 'tool' || message.status !== 'error' || !name || !interruptedReads.has(name) ||
                (message.name && message.name !== name) || message.bg?.state === 'running') return -1;
            interrupted = index;
        }
        if (message.role === 'tool' && !open.delete(id)) return -1;
    }
    if (open.size) return -1;
    if (list.slice(last + 1).some(isRealUserTurn)) last = list.length;
    return interrupted >= last ? -1 : last;
}

export function planCompactCutoff(list: CompactMessage[] = [], budget = 0, estimate?: (m: CompactMessage) => number, keepTail = 6): CutPlan {
    // 占位只属于渲染层，不能成为唯一保留的尾部。
    if ((list.at(-1) as any)?.status === 'streaming') list = list.slice(0, -1);
    const n = list.length, prefix = [0], changes = new Int32Array(n + 1), owner = new Map<string, number>();
    // 子代理仍会原地更新派发结果。保留最早的派发组和之后的全部消息。
    let liveStart = n;
    for (let i = 0; i < n; i++) {
        const m = list[i];
        if (m?.agent?.state === 'running') {
            const parent = owner.get(String(m.toolCallId || m.tool_call_id || ''));
            liveStart = Math.min(liveStart, m.role === 'tool' ? parent ?? 0 : i);
        }
        prefix.push(prefix[i] + tokensOf(estimate ? estimate(m) : 1));
        for (const call of (m?.toolCalls || m?.tool_calls || []))
            if (call?.id)
                owner.set(call.id, i);
        if (m?.role === 'tool') {
            // Resolve the latest *preceding* call instance, never a later reused provider id.
            const parent = owner.get(String(m.toolCallId || m.tool_call_id || ''));
            if (parent !== undefined && parent < i) {
                changes[parent + 1]++;
                changes[i + 1]--;
            }
        }
    }
    const total = prefix[n];
    const result = (i: number, kind: CutPlan['kind'], bc: number, r: number, reason: CutPlan['reason']): CutPlan => ({ cutoff: i, kind, budgetCut: bc, rollbackTokens: r, retainedTokens: total - prefix[i], archivedTokens: prefix[i], reason });
    const counted = estimate && budget > 0;
    let bc = counted ? n : Math.max(0, n - Math.max(1, Math.floor(keepTail) || 6));
    if (counted) {
        while (bc > 0 && total - prefix[bc] < budget)
            bc--;
    }
    if (!bc || (counted && total < budget))
        return result(0, 'none', bc, 0, 'under-budget');
    let uc = Math.min(bc, liveStart);
    while (uc > 0 && !isRealUserTurn(list[uc]))
        uc--;
    const rollback = prefix[bc] - prefix[uc];
    let crossing = 0, safeUser = false, fallback = 0, liveFallback = 0;
    const cap = Math.min(budget * 1.25, total * 0.5);
    // 最新组再大也完整保留。前面另有完整工具组或已结束的用户轮时，交给整包预演判断净收益。
    let group = n - 1;
    while (group >= 0 && !(list[group]?.toolCalls || list[group]?.tool_calls)?.length) group--;
    const protectGroup = group > 0 && list.slice(group + 1).some(m => m.role === 'tool') &&
        !list.slice(group + 1).some(isRealUserTurn);
    const hasEarlierWork = protectGroup && list.slice(0, group).some(m => m.role === 'assistant');
    for (let i = 1; i < n && i <= liveStart; i++) {
        crossing += changes[i];
        if (crossing || list[i]?.role === 'tool')
            continue;
        if (i === uc)
            safeUser = true;
        if (protectGroup && i > group) continue;
        // 活动组可能比保留预算更大，净收益仍由提交前的完整请求估算把关。
        if (liveStart < n && i <= bc && (list[i]?.toolCalls || list[i]?.tool_calls)?.length) liveFallback = i;
        if (!fallback && (total - prefix[i] <= cap || (i === group && hasEarlierWork)) &&
            (list[i]?.role !== 'user' || isRealUserTurn(list[i])))
            fallback = i;
    }
    if (!fallback && counted) fallback = liveFallback;
    // 没有合适的组间切点时，仍可留住完整的最近用户轮，交给压缩前后的实际请求估算裁决。
    if (!fallback && counted && safeUser && uc)
        return result(uc, 'user-turn', bc, rollback, 'ready');
    if ((!counted || rollback <= budget) && (safeUser || !uc)) {
        if (uc)
            return result(uc, 'user-turn', bc, rollback, 'ready');
        // uc === 0 表示预算线落在首条真实用户轮之前：没有整轮能归档到预算之上。
        // 这不等于拆不动——仍可退到完整工具组 / 半量兜底；只有 fallback 也不存在才是真的不可拆。
        if (!counted || !fallback)
            return result(0, 'none', bc, rollback, 'indivisible');
        return result(fallback, 'tool-group', bc, rollback, 'ready');
    }
    if (!counted || !fallback)
        return result(0, 'none', bc, rollback, 'indivisible');
    return result(fallback, 'tool-group', bc, rollback, 'ready');
}
const str = (v: unknown): string => typeof v === 'string' ? v : '';
export function compactLine(m: CompactMessage): string {
    if (!m)
        return '';
    const body = str(m.content);
    const calls = m.toolCalls || m.tool_calls || [];
    const records = calls.map(c => c && JSON.stringify([c.id, c.name || c.function?.name, c.arguments ?? c.function?.arguments])).filter(Boolean);
    const data = [body, ...records].filter(Boolean).join('\n');
    const images = m.images?.length || 0;
    if (!data.trim() && !images)
        return '';
    const who = m.role === 'tool' ? '[工具 ' + (m.name || '') + ' 结果]' : m.role === 'user' ? (m.app || m.notice ? '应用消息：' : '用户：') : 'AI：';
    const origin = m.sideInherited ? '[来源历史，仅作背景，不续做] ' : '';
    return origin + who + '\n' + (data || '（仅图片）') + (images ? '\n（附图 ' + images + ' 张）' : '');
}
const cutMark = '…（较早内容已截断）\n\n';
export const compactTranscriptCap = (w: number) => w > 0 ? Math.max(8000, Math.min(400000, Math.floor(w * .4 * 3.2))) : 120000;
export function planCompactTranscript(source: CompactSource, cap = 120000, endIndex?: number) {
    cap = Math.max(1, Math.floor(cap) || 120000);
    const all = source.messages || [], end = Math.min(all.length, Math.max(0, endIndex ?? all.length));
    const prior = str(source.summary?.text).trim(), old = prior ? '此前摘要：\n' + prior : '';
    const oldLimit = Math.max(0, Math.min(Math.floor(cap * .4), cap - 1));
    const head = old.length <= oldLimit ? old : old.slice(0, Math.max(0, oldLimit - 1)) + '…';
    const available = Math.max(0, cap - (head ? head.length + 2 : 0));
    const parts: {
        s: string;
        p: boolean;
    }[] = [];
    let len = 0, pinnedChars = 0;
    const project = projectModelHistory(source, end, true);
    for (let i = 0; i < end; i++) {
        const m = project(all[i], i);
        if (!m) continue;
        const s = compactLine(m);
        if (!s)
            continue;
        const p = m.role === 'user' && !m.sideInherited && !m.systemNote && !m.notice && !m.app && m.from !== 'agent';
        parts.push({ s, p });
        len += s.length + 2;
        if (p)
            pinnedChars += s.length + 2;
    }
    const join = (v: string[]) => [head, ...v].filter(Boolean).join('\n\n');
    if (Math.max(0, len - 2) <= available) {
        const text = join(parts.map(x => x.s));
        return { text, chars: text.length, pinnedChars, truncated: head !== old, droppedParts: 0, pinnedOverflow: false };
    }
    const limit = Math.max(0, available - cutMark.length), kept: string[] = Array(parts.length).fill('');
    let rest = limit, dropped = 0;
    // Budget pins first; anything that cannot preserve all pins must not be used for an actual request.
    for (const pin of [true, false])
        for (let i = parts.length - 1; i >= 0; i--) {
            const p = parts[i];
            if (p.p !== pin)
                continue;
            const sep = rest === limit ? 0 : 2, space = Math.max(0, rest - sep);
            if (space <= 0) {
                dropped++;
                continue;
            }
            kept[i] = p.s.slice(-space).replace(/^[\uDC00-\uDFFF]/, '');
            rest = Math.max(0, rest - kept[i].length - sep);
            if (kept[i].length !== p.s.length)
                dropped++;
        }
    const body = kept.filter(Boolean).join('\n\n');
    const text = (head ? head + '\n\n' : '') + cutMark.slice(0, available) + body;
    return { text: text.slice(0, cap), chars: Math.min(cap, text.length), pinnedChars, truncated: true, droppedParts: dropped, pinnedOverflow: pinnedChars > limit + 2 };
}
// 摘要输出上限对齐 deepseek-harness（compaction-basic）：默认封顶 64K；按摘要模型窗口给输入估算留
// 1/4 的余量（最多 32K），因为输入只是估算值。截断重试想再放大也超不过这个封顶。
export const COMPACT_SUMMARY_MAX_TOKENS = 65_536;
export const COMPACT_SUMMARY_MARGIN_TOKENS = 32_768;
// maxTokens 是配置/模型输出窗口给的硬上限；window / inputTokens 是摘要模型的上下文窗口与请求输入估算。
// 窗口未知（0）时不做推导，直接用硬上限；窗口放不下时返回 0，由调用方收缩转录或放弃。
export function compactSummaryBudgetTokens(maxTokens: number, contextWindow: number, inputTokens: number): number {
    const cap = maxTokens > 0 ? maxTokens : COMPACT_SUMMARY_MAX_TOKENS;
    if (!(contextWindow > 0)) return Math.max(0, Math.floor(cap));
    const room = contextWindow - Math.max(0, Number(inputTokens) || 0);
    const fitted = room - Math.min(COMPACT_SUMMARY_MARGIN_TOKENS, room / 4);
    return Math.max(0, Math.floor(Math.min(cap, fitted)));
}
// Exact snapshot of only compact-relevant fields. The preview can truncate; validation must not.
function fingerprint(m: CompactMessage): string { return JSON.stringify([m.role, m.status, m.interrupted, m.agent?.state, typeof m.content === 'string' ? undefined : m.content, m.name, m.toolCallId, m.tool_call_id, m.toolCalls, m.tool_calls, m.steer, m.notice, m.app, m.systemNote, m.from, m.images, m.videos, m.artifactPath, m.activityStatus, m.compactEvidence, m.persistBudgeted, m.bg, m.approval?.state, m.turnStartedAt, m.ts]); }
export function compactSnapshot(session: CompactSource, cut: number) {
    const prefix = (session.messages || []).slice(0, cut);
    const bodies = prefix.map(m => m.content), signature = prefix.map(fingerprint), summary = JSON.stringify([session.summary, session.todos, session.sideSource, session.workspace, session.readRoots, session.worktree, session.scope, session.privacyMode, session.privacyLevel]);
    return (now: CompactSource) => now === session && JSON.stringify([now.summary, now.todos, now.sideSource, now.workspace, now.readRoots, now.worktree, now.scope, now.privacyMode, now.privacyLevel]) === summary && (now.messages || []).length >= cut &&
        prefix.every((m, i) => now.messages?.[i] === m && m.content === bodies[i] && fingerprint(m) === signature[i]) && safeCutOnLiveTail(now.messages || [], cut);
}
function safeCutOnLiveTail(list: CompactMessage[], cut: number) {
    const archived = new Set<string>();
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        for (const c of m?.toolCalls || m?.tool_calls || [])
            if (c?.id) {
                if (i < cut)
                    archived.add(c.id);
                else
                    archived.delete(c.id);
            }
        if (i >= cut && m?.role === 'tool' && archived.has(String(m.toolCallId || m.tool_call_id || '')))
            return false;
    }
    return true;
}
export function compactScope(session: Pick<CompactSource, 'id' | 'parentSessionId' | 'rootSessionId'>) {
    const me = session.id || '', root = session.rootSessionId || session.parentSessionId;
    return root && root !== me ? root + '::' + me : me;
}
