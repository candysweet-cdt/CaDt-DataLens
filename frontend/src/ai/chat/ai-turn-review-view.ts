import {computeLineDiff} from './ai-diff-view.ts';
import type {ReviewRecord, TurnReviewResult} from './ai-turn-review.ts';

export type VisibleDiff = {
    key: string; path: string; observed: boolean; before: string; after: string; beforeExists: boolean; afterExists: boolean;
    /** 合并进这条差异的写操作数（同路径连续链首尾合并后 > 1）。 */
    ops: number;
    /** 链不连续被迫按操作拆开时：该操作在同路径记录中的序号（1 起）与总数。 */
    opIndex?: number; opTotal?: number;
};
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
        // 连续链判定：每条都能渲染，且后一条的前态与前一条的后态在版本和字节上严格衔接。
        // 观测写入不另设门槛——同一路径连续多次覆盖时，首尾仍是这条链在该轮的真实前后态；
        // 只要链里有一环是观测，合并结果仍标 observed（不算已确认净差异）。
        // 版本对不上（外部夹写/冲突重读）就断开，按操作分开显示，不合成净值。
        const chain = records.every((record, i) => renderable(record) && (i === 0 ||
            records[i-1].afterExists === record.beforeExists &&
            (!record.beforeExists || (record.beforeVersion &&
                records[i-1].afterVersion === record.beforeVersion && records[i-1].after === record.before))));
        const emit = (a: ReviewRecord, b: ReviewRecord, key: string, ops: number, observed: boolean, opIndex?: number, opTotal?: number) => {
            if (a.beforeExists === b.afterExists && (a.before ?? '') === (b.after ?? '')) return;
            diffs.push({key, path, observed, before: a.before ?? '', after:b.after ?? '', beforeExists:a.beforeExists, afterExists:b.afterExists, ops, opIndex, opTotal});
        };
        if (chain) {
            emit(records[0], records[records.length-1], records[0].opId, records.length,
                records.some(record => record.evidence === 'observed'));
            continue;
        }
        unmerged ||= records.length > 1;
        for (const [i, record] of records.entries()) {
            if (!renderable(record)) {unavailable++; continue;}
            emit(record, record, record.opId || path + ':' + i, 1, record.evidence === 'observed', i + 1, records.length);
        }
    }
    return {diffs, unavailable, unmerged};
}

// 只给 patchReview 纯解析视图使用。沿用有规模上限的行比较，保留每处改动前后各三行。
export function formatTurnReviewFile(diff: VisibleDiff, notes: string[]): string {
    const path = diff.path.replace(/[\r\n\t]/g, ' ');
    const ops = computeLineDiff(diff.before, diff.after);
    const ranges: {start: number; end: number}[] = [];
    for (const [i, op] of ops.entries()) {
        if (op.t === ' ') continue;
        const start = Math.max(0, i - 3), end = Math.min(ops.length, i + 4);
        const last = ranges.at(-1);
        if (last && start <= last.end) last.end = end;
        else ranges.push({start, end});
    }
    if (!ranges.length) {
        notes.push(path + (diff.beforeExists === diff.afterExists ? '：仅换行变化' :
            diff.afterExists ? '：新建空文件' : '：删除空文件'));
        return '';
    }
    const lines = ['--- ' + (diff.beforeExists ? 'a/' + path : '/dev/null'),
        '+++ ' + (diff.afterExists ? 'b/' + path : '/dev/null')];
    let cursor = 0, oldLine = 1, newLine = 1;
    for (const {start, end} of ranges) {
        oldLine += start - cursor;
        newLine += start - cursor;
        const chunk = ops.slice(start, end);
        const oldCount = chunk.filter(op => op.t !== '+').length;
        const newCount = chunk.filter(op => op.t !== '-').length;
        const oldStart = oldCount ? oldLine : oldLine - 1;
        const newStart = newCount ? newLine : newLine - 1;
        lines.push('@@ -' + oldStart + ',' + oldCount + ' +' + newStart + ',' + newCount + ' @@');
        for (const op of chunk) lines.push(op.t + op.text);
        oldLine += oldCount;
        newLine += newCount;
        cursor = end;
    }
    return lines.join('\n');
}
