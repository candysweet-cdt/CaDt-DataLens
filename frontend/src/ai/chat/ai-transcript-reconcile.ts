// ai-transcript-reconcile.ts：转录区增量渲染的纯计划器（B1）。
//
// 输入「上次绘制」与「本轮计算」的轮次描述，输出整轮级的保留 / 重建 / 追加计划。
// 不做 DOM、不读宿主状态，所有判断只基于消息对象身份与绘制字段签名。
//
// 口径（见 docs/unfinished-plans/ai-transcript-incremental-render.md §3.1 / §3.6）：
//   ① 轮次身份挂轮首用户消息对象；无轮首残段挂首条消息对象（D1）。会话内没有「原地换
//      消息对象」的路径——splice / filter / slice 都保留对象身份，整体换对象只发生在磁盘
//      重读与补水，那里宿主会重置登记。
//   ② 最小操作单位是整轮，不做轮内单条替换（D2）：折叠头、续段、最终项都是轮级派生结构。
//   ③ 只有「同一前缀 + 尾部追加」可以增量；重排 / 中间插入 / 删除一律走全量兜底。
//   ④ 「已绘制」签名覆盖 renderTurn 读取的字段；口径是宁可多重建、不可漏重建（D3）。
import {aiTextOf} from '../core/ai-constants.ts';

/** 一轮的绘制描述：身份键 + 消息对象序列 + 每条消息的绘制签名 + 轮级渲染标记。 */
export type TranscriptTurnDesc = {
    key: unknown;
    messages: unknown[];
    sigs: string[];
    flags: string;
};

/** 计划器对某一轮（按新列表下标）给出的操作。 */
export type TranscriptTurnOp = {mode: 'keep' | 'rebuild' | 'append'};

/** `full=true` 表示放弃增量、由调用方走一次全量重建。 */
export type TranscriptPlan = {full: boolean; ops: TranscriptTurnOp[]};

const SIG_TAIL = 48;

function tailOf(text: string): string {
    return text.length > SIG_TAIL ? text.slice(-SIG_TAIL) : text;
}

function stateOf(value: any): string {
    return value && typeof value === 'object' && value.state ? String(value.state) : '';
}

function countOf(value: any): number {
    return Array.isArray(value) ? value.length : 0;
}

/**
 * 单条消息的绘制签名。
 *
 * 覆盖 renderTurn / 消息渲染 / 工具卡 / 操作栏读取的字段（正文、思考、状态、审批、代理、
 * 后台作业、问答、附件、用量）。不认识的字段变化不在此列——那些变更走全量兜底或它们
 * 各自的原位更新入口（D3：宁可多重建，不可漏重建）。
 */
export function messageRenderSig(message: any): string {
    if (!message || typeof message !== 'object') return '';
    const content = aiTextOf(message.content);
    const reasoning = typeof message.reasoning === 'string' ? message.reasoning : '';
    const usage = message.usage || null;
    return [
        message.kind || '',
        message.role || '',
        message.steer ? 1 : 0,
        message.notice ? 1 : 0,
        message.systemNote ? 1 : 0,
        message.status || '',
        message.interrupted ? 1 : 0,
        content.length,
        tailOf(content),
        reasoning.length,
        tailOf(reasoning),
        countOf(message.toolCalls),
        message.model || '',
        message.modelAccount || '',
        Number(message.ts) || 0,
        Number(message.turnStartedAt) || 0,
        Number(message.finishedAt) || 0,
        stateOf(message.approval),
        stateOf(message.agent),
        stateOf(message.bg),
        stateOf(message.guard),
        stateOf(message.ask),
        message.approval ? countOf(message.approval.added) + '/' + countOf(message.approval.removed) : '',
        countOf(message.images),
        countOf(message.videos),
        countOf(message.attachments),
        message.app ? (message.app.id || message.app.name || 'app') : '',
        usage ? [
            Number(usage.totalTokens) || 0,
            Number(usage.promptTokens) || 0,
            Number(usage.completionTokens) || 0,
            Number(usage.cachedTokens) || 0,
        ].join(',') : '',
    ].join('\u0001');
}

/**
 * 轮级渲染标记：是否流式、流起点、思考显示 / 始终折叠两个偏好。
 * 只影响「要不要重建」的比较，不参与渲染本身。
 */
export function turnFlagsSig(input: {
    running?: boolean;
    liveStartedAt?: number;
    showThinking?: boolean;
    alwaysCollapse?: boolean;
}): string {
    return [
        input.running ? 1 : 0,
        input.running ? Number(input.liveStartedAt) || 0 : 0,
        input.showThinking === false ? 0 : 1,
        input.alwaysCollapse === true ? 1 : 0,
    ].join(':');
}

/** 由 groupTurns 的一轮分组生成绘制描述。 */
export function describeTurn(group: any, flags: string): TranscriptTurnDesc {
    const messages: unknown[] = [];
    if (group && group.user) messages.push(group.user);
    const items = group && Array.isArray(group.items) ? group.items : [];
    for (const item of items) {
        if (item && item.message) messages.push(item.message);
    }
    const firstItem = items.length ? items[0] : null;
    return {
        key: (group && (group.user || (firstItem && firstItem.message))) || null,
        messages,
        sigs: messages.map(messageRenderSig),
        flags: flags || '',
    };
}

function sameRefs(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/** short 是否为 long 的对象级前缀（允许 long 尾部多出消息）。 */
function isPrefix(short: unknown[], long: unknown[]): boolean {
    if (short.length > long.length) return false;
    for (let i = 0; i < short.length; i++) {
        if (short[i] !== long[i]) return false;
    }
    return true;
}

/**
 * 生成增量计划。
 *
 * 返回的 ops 按新列表下标对齐；`full=true` 时 ops 无意义，调用方应丢弃登记并全量重建。
 * 触发全量的情形：无上次基线、新列表变短、轮次身份键不一致、轮内对象序列非前缀变化
 * （中间插入 / 删除 / 换对象）、身份键重复。首批遇到已有轮次重排也走全量。
 */
export function planTranscriptTurns(prev: TranscriptTurnDesc[], next: TranscriptTurnDesc[]): TranscriptPlan {
    if (!Array.isArray(next) || !next.length) return {full: true, ops: []};
    // 身份键重复说明分组或窗口异常：两个区间共用一个键，折叠记忆与区间归属都会串味。
    const seen = new Set<unknown>();
    for (const turn of next) {
        if (turn.key && seen.has(turn.key)) return {full: true, ops: []};
        if (turn.key) seen.add(turn.key);
    }
    if (!Array.isArray(prev) || !prev.length || next.length < prev.length) return {full: true, ops: []};
    const ops: TranscriptTurnOp[] = [];
    const common = Math.min(prev.length, next.length);
    for (let i = 0; i < common; i++) {
        const before = prev[i];
        const after = next[i];
        if (before.key !== after.key) return {full: true, ops: []};
        if (!sameRefs(before.messages, after.messages)) {
            if (!isPrefix(before.messages, after.messages)) return {full: true, ops: []};
            ops.push({mode: 'rebuild'});
            continue;
        }
        const changed = before.flags !== after.flags ||
            before.sigs.join('\u0002') !== after.sigs.join('\u0002');
        ops.push({mode: changed ? 'rebuild' : 'keep'});
    }
    for (let i = common; i < next.length; i++) ops.push({mode: 'append'});
    return {full: false, ops};
}
