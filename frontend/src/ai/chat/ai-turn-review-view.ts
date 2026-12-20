import {computeLineDiff} from './ai-diff-view.ts';
import type {ReviewRecord, TurnReviewResult} from './ai-turn-review.ts';

export type VisibleDiff = {key: string; path: string; observed: boolean; before: string; after: string; beforeExists: boolean; afterExists: boolean};
export function groupConfirmedReview(review: TurnReviewResult): {diffs: VisibleDiff[]; unavailable: number; unmerged: boolean} {
    const groups = new Map<string, ReviewRecord[]>();
    let unavailable = 0;
    for (const rec of review.records ?? []) {
        if (!rec || typeof rec !== 'object' || typeof rec.relPath !== 'string' || !rec.relPath ||
            typeof rec.beforeExists !== 'boolean' || typeof rec.afterExists !== 'boolean') continue;
        const group = groups.get(rec.relPath) ?? [];
        groups.set(rec.relPath, group);
        group.push(rec);
    }
    let unmerged = false;
    const diffs: VisibleDiff[] = [];
    for (const [path, records] of groups) {
        const renderable = (item: ReviewRecord) => !item.reason && (item.evidence === 'created' || item.evidence === 'observed') && (!item.beforeExists || typeof item.before === 'string') &&
            (!item.afterExists || typeof item.after === 'string');
        const chain = records.every((record, i) => renderable(record) && record.evidence === 'created' && (i === 0 ||
            records[i-1].afterExists === record.beforeExists &&
            (!record.beforeExists || (record.beforeVersion &&
                records[i-1].afterVersion === record.beforeVersion && records[i-1].after === record.before))));
        const emit = (a: ReviewRecord, b: ReviewRecord, key: string) => {
            if (a.beforeExists === b.afterExists && (a.before ?? '') === (b.after ?? '')) return;
            diffs.push({key, path, observed:a.evidence === 'observed' || b.evidence === 'observed', before: a.before ?? '', after:b.after ?? '', beforeExists:a.beforeExists, afterExists:b.afterExists});
        };
        if (chain) { emit(records[0], records[records.length-1], records[0].opId); continue; }
        unmerged ||= records.length > 1;
        for (const [i, record] of records.entries()) {
            if (!renderable(record)) {unavailable++; continue;}
            emit(record, record, record.opId || path + ':' + i);
        }
    }
    return {diffs, unavailable, unmerged};
}

// Read-only comparison. A separate file projection is deliberate: no string
// containing user content here can be passed to the apply-patch pipeline.
export function formatTurnReviewFile(diff: VisibleDiff, reverse: boolean): string {
    const from = reverse ? diff.after : diff.before, to = reverse ? diff.before : diff.after;
    const fromExists = reverse ? diff.afterExists : diff.beforeExists;
    const toExists = reverse ? diff.beforeExists : diff.afterExists;
    const lines = computeLineDiff(from, to).map(op => op.t + op.text);
    const header = [(diff.observed ? '受控写入观测 · 前态不保证排除外部夹写 · ' : reverse ? '反向对比（只读，不应用） · ' : '本轮已确认差异 · ') + diff.path,
        '--- ' + (fromExists ? '变更前' : '不存在'), '+++ ' + (toExists ? '变更后' : '不存在')];
    if (lines.every(row => row.startsWith(' ')) && from !== to) header.push('（文本行相同，字节差异可能是换行或编码等。）');
    const ends = (v: string) => /\r?\n$|\r$/.test(v);
    if (ends(from) !== ends(to)) header.push('（文件末尾换行有变化。）');
    return header.join('\n') + '\n\n' + lines.join('\n');
}
