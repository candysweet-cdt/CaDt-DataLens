// 保留共享预览生成的 table、行和单元格。进入编辑时只替换目标格的内容，
// 同一份源码坐标表用于点击、选区、切换单元格及撤销后的定位。
import {markdownTableCellRows, type MarkdownTableCellSource} from './markdown-live-table-source.ts';

export type MarkdownLiveCell = {
    element: HTMLTableCellElement;
    source: MarkdownTableCellSource;
    row: number;
    column: number;
};

type TableRowSource = ReturnType<typeof markdownTableCellRows>[number];

export function mapMarkdownLiveTable(table: HTMLTableElement, text: string, offset: number) {
    const rows = [...table.rows];
    const columns = rows[0]?.cells.length ?? 0;
    if (!columns) return;
    const spans = markdownTableCellRows(text, columns);
    if (spans.length !== rows.length || rows.some(row => row.cells.length !== columns)) return;
    return rows.map((row, index) => [...row.cells].map((element, column): MarkdownLiveCell => ({
        element, row: index, column, source: absoluteCell(spans[index], column, offset),
    })));
}

function absoluteCell(row: TableRowSource, column: number, offset: number) {
    const {start, end, ...rest} = row[column];
    return {...rest, start: start + offset, end: end + offset};
}

export function updateMarkdownLiveTable(rows: MarkdownLiveCell[][], text: string, offset: number) {
    const spans = markdownTableCellRows(text, rows[0].length);
    if (spans.length !== rows.length) return false;
    for (const [index, row] of rows.entries()) {
        for (const cell of row) cell.source = absoluteCell(spans[index], cell.column, offset);
    }
    return true;
}
