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

// 结构编辑沿用单元格映射的切分规则。保留渲染器隐藏的超宽行尾字段，
// 补齐短行后再移动列，避免隐藏内容意外进入可见列。
export function editLiveTable(raw: string, at: {row: number; column: number}, action: string,
    size?: {rows: number; columns: number}) {
    const lines = raw.trimEnd().split('\n');
    const rows = lines.map(line => splitRow(line).cells.map(c => line.slice(c.start, c.end).trim()));
    const [align] = rows.splice(1, 1);
    const width = align?.length;
    let {row, column} = at;
    if (!width || !rows[row] || column < 0 || column >= width) throw new Error('表格位置已变化');
    if (action === 'delete-table') return {text: '', row: 0, column: 0};
    for (const cells of rows) while (cells.length < width) cells.push('');
    const move = (items: unknown[], from: number, to: number) => {
        if (to < 0 || to >= items.length) throw new Error('已到表格边界');
        [items[from], items[to]] = [items[to], items[from]];
    };
    switch (action) {
        case 'above': case 'below':
            if (action === 'below') row++;
            rows.splice(row, 0, Array(width).fill(''));
            break;
        case 'before': case 'after':
            if (action === 'after') column++;
            align.splice(column, 0, '---');
            for (const cells of rows) cells.splice(column, 0, '');
            break;
        case 'up': case 'down': {
            const next = row + (action === 'up' ? -1 : 1);
            move(rows, row, next);
            row = next;
            break;
        }
        case 'left': case 'right': {
            const next = column + (action === 'left' ? -1 : 1);
            move(align, column, next);
            for (const cells of rows) move(cells, column, next);
            column = next;
            break;
        }
        case 'delete-row':
            if (rows.length === 1) throw new Error('至少保留一行');
            rows.splice(row, 1);
            break;
        case 'delete-column':
            if (width === 1) throw new Error('至少保留一列');
            align.splice(column, 1);
            for (const cells of rows) cells.splice(column, 1);
            break;
        case 'align-left': align[column] = ':---'; break;
        case 'align-center': align[column] = ':---:'; break;
        case 'align-right': align[column] = '---:'; break;
        case 'resize': {
            if (!size || ![size.rows, size.columns].every(n => Number.isSafeInteger(n) && n > 0) ||
                size.rows * size.columns > 10000) throw new Error('请输入正整数，表格最多 10000 格');
            if (rows.some((cells, i) => i >= size.rows ? cells.some(Boolean) : cells.slice(size.columns, width).some(Boolean))) {
                throw new Error('缩小会丢失内容，请先清空或手动删除相关行列');
            }
            rows.length = Math.min(size.rows, rows.length);
            for (const cells of rows) cells.splice(Math.min(width, size.columns), Math.max(0, width - size.columns),
                ...Array(Math.max(0, size.columns - width)).fill(''));
            while (rows.length < size.rows) rows.push(Array(size.columns).fill(''));
            align.length = Math.min(width, size.columns);
            while (align.length < size.columns) align.push('---');
            break;
        }
        case 'format': break;
        default: throw new Error('未知表格操作');
    }
    if (rows[0].length !== align.length) throw new Error('该行包含隐藏列，不能移到表头，请先整理表格源码');
    row = Math.min(row, rows.length - 1);
    column = Math.min(column, align.length - 1);
    rows.splice(1, 0, align);
    if (action === 'format') padTable(rows);
    const indent = lines[0].match(/^ */)![0];
    const text = rows.map(cells => indent + '| ' + cells.join(' | ') + ' |').join('\n');
    return {text, row, column};
}

// 源码视图中的中日韩宽字符通常占两个等宽字位。限制填充，避免长链接撑大每一行。
function padTable(rows: string[][]) {
    const width = (s: string) => Array.from(s).reduce((n, c) =>
        n + (/[\u3000-\u9fff\uac00-\ud7af\uff01-\uff60]|\p{Extended_Pictographic}/u.test(c) ? 2 : 1), 0);
    const widths: number[] = [];
    for (const cells of rows) cells.forEach((s, i) => {
        widths[i] = Math.max(widths[i] ?? 3, Math.min(80, width(s)));
    });
    for (const cells of rows) cells.forEach((s, i) => {
        cells[i] = s + ' '.repeat(Math.max(0, widths[i] - width(s)));
    });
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
