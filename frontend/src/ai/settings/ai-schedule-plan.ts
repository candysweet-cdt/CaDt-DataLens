// ai-schedule-plan.ts：定时任务编辑器的候选构造、触发预览与执行摘要纯函数。
// 只做纯计算（不碰 DOM、不调后端），供编辑器弹窗复用并由 test/ai/ai-schedule-plan.test.ts 覆盖。
import {aiFormatLocalMs} from '../core/ai-constants.ts';
import {cronNextTimes, parseCronSpec} from '../../core/cron-next.ts';
import {resolveOnceAt, scheduleScopeOptions} from './ai-schedule-scope.ts';

export type ScheduleScopeId = 'inherit' | 'read' | 'edit' | 'auto' | 'full';

export const SCHEDULE_SCOPE_ORDER: readonly ScheduleScopeId[] = ['inherit', 'read', 'edit', 'auto', 'full'];

export const SCHEDULE_SCOPE_LABELS: Record<string, string> = {
    inherit: '继承（默认）',
    read: 'read（只读）',
    edit: 'edit（每次询问）',
    auto: 'auto（自动审批）',
    full: 'full（完全权限）',
};

const SCHEDULE_SCOPE_SHORT: Record<string, string> = {
    read: '只读', edit: '每次询问', auto: '自动审批', full: '完全权限',
};

export type TargetChoiceOption = {
    value: string;
    label: string;
    keywords: string[];
};

export type ScopeChoiceResult = {
    options: Array<{value: string; label: string; disabled?: boolean}>;
    value: string;
};

type SessionEntry = {
    id?: string;
    title?: string;
    archivedAt?: number;
    [key: string]: unknown;
};

/**
 * 目标会话候选：首项「每次新建会话」（value=''），其后是按最近活跃排序的会话纯标题。
 * 不再拼「唤醒会话：」前缀和「 · ses…」尾巴——触发器只显示标题，会话 ID 放 keywords 供浮层搜索。
 */
export function buildTargetChoices(opts: {
    preselectId?: string;
    sessions: readonly SessionEntry[];
    activityOf?: (session: unknown) => number;
    titleOf?: (session: unknown) => string;
    archivedNote?: string;
}): TargetChoiceOption[] {
    const pre = String(opts.preselectId || '');
    const seen = new Set<string>();
    const rows: Array<{entry: SessionEntry; at: number; index: number}> = [];
    opts.sessions.forEach((s, index) => {
        const id = String(s && s.id || '');
        if (!id || seen.has(id)) return;
        seen.add(id);
        const at = typeof opts.activityOf === 'function' ? Number(opts.activityOf(s)) || 0 : 0;
        rows.push({entry: s, at, index});
    });
    if (typeof opts.activityOf === 'function') {
        rows.sort((a, b) => (b.at - a.at) || (a.index - b.index));
    }
    const out: TargetChoiceOption[] = [{value: '', label: '每次新建会话', keywords: ['新建会话', '新会话']}];
    if (pre && !seen.has(pre)) {
        const fallbackTitle = typeof opts.titleOf === 'function' ? String(opts.titleOf(pre) || '') : '';
        out.push({
            value: pre,
            label: fallbackTitle || pre.slice(0, 8),
            keywords: [pre, pre.slice(0, 8)],
        });
        seen.add(pre);
    }
    for (const {entry} of rows) {
        const id = String(entry.id);
        const title = String(entry.title || '新会话') + (entry.archivedAt ? (opts.archivedNote || '（已归档）') : '');
        out.push({value: id, label: title, keywords: [id, id.slice(0, 8)]});
    }
    return out;
}

/**
 * 权限档候选：保留全部五档，超上限档禁用并在文案标注「超出上限」（优于静默隐藏，用户知道为什么不给选）。
 * 返回值 value 保证落在可选档内（当前档不可选时回落 inherit）。
 */
export function buildScopeChoices(opts: {
    targetScope: string;
    creatorScope: string;
    bound: boolean;
    current: string;
}): ScopeChoiceResult {
    const allowed = scheduleScopeOptions(opts.targetScope, opts.creatorScope, opts.bound);
    const options = SCHEDULE_SCOPE_ORDER.map((s) => {
        const label = SCHEDULE_SCOPE_LABELS[s];
        return allowed.includes(s) ? {value: s, label} : {value: s, label: label + '（超出上限）', disabled: true};
    });
    const value = allowed.includes(opts.current) ? opts.current : 'inherit';
    return {options, value};
}

export type PreviewResult = {ok: boolean; text: string; at?: string};

/** 单次触发预览：与保存时的 resolveOnceAt 同一判定口径，避免「预览能显示、保存却报错」。 */
export function previewOnce(opts: {mode: string; minutes?: unknown; datetime?: string; now?: Date}): PreviewResult {
    const mode = opts.mode === 'datetime' ? 'datetime' : 'countdown';
    const r = resolveOnceAt({mode, minutes: Number(opts.minutes), datetime: opts.datetime, now: opts.now});
    if (!r.ok) return {ok: false, text: r.error};
    return {ok: true, text: '预计触发：' + aiFormatLocalMs(Date.parse(r.at)), at: r.at};
}

export function previewInterval(minutesRaw: unknown, now?: Date): PreviewResult {
    if (String(minutesRaw == null ? '' : minutesRaw).trim() === '') return {ok: false, text: ''}; // 空输入不亮报错，留布局解释
    const m = Number(minutesRaw);
    if (!Number.isFinite(m) || m < 1 || m > 525600) return {ok: false, text: '循环间隔需为 1–525600 分钟'};
    const base = now instanceof Date ? now : new Date();
    return {ok: true, text: '每 ' + m + ' 分钟循环一次 · 首次预计 ' + aiFormatLocalMs(base.getTime() + m * 60000)};
}

export function previewCron(exprRaw: unknown, now?: Date): PreviewResult {
    const expr = String(exprRaw == null ? '' : exprRaw).trim();
    if (!expr) return {ok: false, text: ''};
    const parsed = parseCronSpec(expr);
    if (!parsed.ok) return {ok: false, text: parsed.error};
    const next = cronNextTimes(expr, 1, now || new Date())[0];
    if (!next) return {ok: false, text: '未来一年内无匹配时间'};
    return {ok: true, text: '下次触发：' + aiFormatLocalMs(next.getTime()), at: next.toISOString()};
}

function formatTimePart(input: {
    kind: string; onceMode: string; minutes: unknown; datetime: string;
    intervalMinutes: unknown; cron: string; now?: Date;
}): {ok: boolean; text: string} {
    const now = input.now instanceof Date ? input.now : new Date();
    if (input.kind === 'once') {
        const r = previewOnce({mode: input.onceMode, minutes: input.minutes, datetime: input.datetime, now});
        if (!r.ok || !r.at) return {ok: false, text: r.text};
        if (input.onceMode === 'countdown') {
            return {ok: true, text: Number(input.minutes) + ' 分钟后（' + aiFormatLocalMs(Date.parse(r.at)).slice(11) + '）触发'};
        }
        return {ok: true, text: aiFormatLocalMs(Date.parse(r.at)) + ' 触发'};
    }
    if (input.kind === 'interval') {
        const r = previewInterval(input.intervalMinutes, now);
        return r.ok ? {ok: true, text: '每 ' + Number(input.intervalMinutes) + ' 分钟触发'} : {ok: false, text: r.text || '间隔待设置'};
    }
    const r = previewCron(input.cron, now);
    return r.ok && r.at ? {ok: true, text: '下次 ' + aiFormatLocalMs(Date.parse(r.at)) + ' 触发'} : {ok: false, text: r.text || 'Cron 待设置'};
}

/** 底部一句话执行摘要：时间 · 目标 · 权限 · 次数；时间未填好时给出原因（ok=false 供标色）。 */
export function buildScheduleSummary(opts: {
    kind: string; onceMode: string; minutes: unknown; datetime: string;
    intervalMinutes: unknown; cron: string; targetTitle: string;
    scope: string; maxRuns: unknown; now?: Date;
}): PreviewResult {
    const tp = formatTimePart(opts);
    const target = opts.targetTitle ? '唤醒「' + opts.targetTitle + '」' : '新建会话';
    const scope = opts.scope === 'inherit'
        ? '权限继承'
        : '权限：' + (SCHEDULE_SCOPE_SHORT[opts.scope] || opts.scope || '继承');
    const maxN = Number(opts.maxRuns);
    const runs = Number.isFinite(maxN) && maxN > 0 ? '执行 ' + Math.floor(maxN) + ' 次' : '不限次数';
    return {ok: tp.ok, text: tp.text + ' · ' + target + ' · ' + scope + ' · ' + runs};
}
