// 即时编辑只对 Markdown 原文做范围替换。偏移使用 LF 文本中的 UTF-16 位置，
// 到 Ace 会话时再转换成行列，磁盘换行仍由文档保存链路处理。
export type SourceSpan = {start: number; end: number};

export function markdownSourceSpans(text: string, blocks: readonly (SourceSpan & {list?: boolean})[]) {
    const lines = [0];
    for (const match of text.matchAll(/\n/g)) lines.push(match.index + 1);
    const spans: (SourceSpan & {block: number | null})[] = [];
    let cursor = 0;
    for (const [block, {start, end: stop, list}] of blocks.entries()) {
        let end = stop;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > lines.length) continue;
        // markdown-it 可能把列表后的所有空行算入列表。它们是下一段的输入位置，
        // 交还给独立的间隙块，避免第二次 Enter 后光标又被吸回上一条列表项。
        if (list) while (end > start + 1 && !text.slice(lines[end - 1], lines[end]).trim()) end--;
        const from = lines[start];
        const to = end < lines.length ? lines[end] - 1 : text.length;
        if (from < cursor || from === to) continue;
        if (from > cursor) spans.push({start: cursor, end: from, block: null});
        spans.push({start: from, end: to, block});
        cursor = to;
    }
    if (cursor < text.length || !spans.length) spans.push({start: cursor, end: text.length, block: null});
    return spans;
}

export function markdownSourcePosition(text: string, index: number) {
    const lines = text.slice(0, index).split('\n');
    return {row: lines.length - 1, column: lines[lines.length - 1].length};
}

export function markdownSourceOffset(text: string, row: number, column: number) {
    let start = 0;
    for (let i = 0; i < row; i++) {
        const next = text.indexOf('\n', start);
        if (next < 0) return text.length;
        start = next + 1;
    }
    const end = text.indexOf('\n', start);
    return Math.min(start + column, end < 0 ? text.length : end);
}

export function markdownSourceChange(before: string, after: string) {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let end = before.length;
    let afterEnd = after.length;
    while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
        end--;
        afterEnd--;
    }
    return {start, end, insert: after.slice(start, afterEnd)};
}
