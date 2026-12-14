// 将 Markdown 表格的可见单元格映射到源码。分隔线、外侧竖线和对齐标记不参与单元格编辑。
// 列数以预览为准，补齐隐式单元格时只修改所在的物理行。
import type {SourceSpan} from './markdown-live-source.ts';

export type MarkdownTableCellSource = SourceSpan & {
    prefix?: string;
    suffix?: string;
    emptyPrefix?: string;
    emptySuffix?: string;
    firstWithoutPipe?: boolean;
};

function splitRow(line: string) {
    const first = line.length - line.trimStart().length;
    const end = line.trimEnd().length;
    const cells: SourceSpan[] = [];
    let start = first;
    for (let i = first; i < end; i++) {
        // 和 markdown-it 的表格规则一致，紧跟反斜杠的竖线属于格内文本。
        if (line[i] !== '|' || line[i - 1] === '\\') continue;
        cells.push({start, end: i});
        start = i + 1;
    }
    const hasSeparator = cells.length > 0;
    const trailingPipe = hasSeparator && start === end;
    const leadingPipe = hasSeparator && cells[0].start === cells[0].end;
    if (!trailingPipe) cells.push({start, end});
    if (leadingPipe) cells.shift();
    return {cells, end, hasSeparator, leadingPipe, trailingPipe};
}

export function markdownTableCellRows(source: string, columnCount: number) {
    const rows: MarkdownTableCellSource[][] = [];
    let offset = 0;
    for (const [row, line] of source.split('\n').entries()) {
        if (row !== 1 && line.trim()) {
            const {cells, end, hasSeparator, leadingPipe, trailingPipe} = splitRow(line);
            rows.push(Array.from({length: columnCount}, (_, column): MarkdownTableCellSource => {
                const cell = cells[column];
                if (!cell) {
                    return {start: offset + end, end: offset + end,
                        prefix: (trailingPipe ? ' ' : ' | ') + '| '.repeat(column - cells.length),
                        suffix: trailingPipe ? ' |' : ''};
                }
                const raw = line.slice(cell.start, cell.end);
                const trimmed = raw.trim();
                const start = offset + cell.start + (trimmed ? raw.length - raw.trimStart().length : Math.ceil(raw.length / 2));
                const needsSides = !hasSeparator || (row === 0 && columnCount === 1);
                return {start, end: start + trimmed.length,
                    emptyPrefix: needsSides && !leadingPipe ? '| ' : undefined,
                    emptySuffix: needsSides && !trailingPipe ? ' |' : undefined,
                    firstWithoutPipe: column === 0 && !leadingPipe};
            }));
        }
        offset += line.length + 1;
    }
    return rows;
}

// GFM 允许省略行首的竖线。若编辑后的首格像标题、列表等块起始符，
// 加上行首定界符，避免重新解析时整行跑出表格。
const blockStart = /^\s*(?:#{1,6}(?:\s|$)|>|<|(?:[-+*]|\d{1,9}[.)])(?:\s|$)|`{3,}|~{3,}|\$\$|(?:-{3,}|\*{3,}|_{3,})(?:\s|$)|\[[^\]]+\]:)/;

export function markdownTableCellChange(source: string, cell: MarkdownTableCellSource, selection: SourceSpan, text: string, caretInInsert = text.length) {
    const raw = source.slice(cell.start, cell.end);
    const left = source.slice(cell.start, selection.start);
    const afterCaret = source.slice(selection.end, cell.end);
    const encode = (part: string) => part.replace(/\r\n?|\n/g, '<br>').replace(/(?<!\\)\|/g, '\\|');
    const content = encode(left + text + afterCaret);
    // 标记对的插入点可能不在末尾；先切到命令指定的位置，再换算转义后的源码列。
    const caret = encode(left + text.slice(0, Math.max(0, caretInInsert))).length;
    if (content === raw) return {text: raw, caret: cell.start + caret, range: cell};
    // 删除无外侧竖线的整格时，保留一个可解析的空行。末尾反斜杠也不能吞掉下一个分隔符。
    const empty = !content.trim();
    const boundaryPrefix = cell.firstWithoutPipe && blockStart.test(content) ? '| ' : '';
    const prefix = (empty ? cell.emptyPrefix : undefined) ?? cell.prefix ?? boundaryPrefix;
    const suffix = (empty ? cell.emptySuffix : undefined) ?? cell.suffix ??
        (content.endsWith('\\') && source[cell.end] === '|' ? ' ' : '');
    const start = cell.start + prefix.length;
    return {text: prefix + content + suffix, caret: start + caret, range: {start, end: start + content.length}};
}
