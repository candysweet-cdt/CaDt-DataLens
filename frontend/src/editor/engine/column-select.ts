// editor/engine/column-select.ts：列（矩形）选区的几何计算纯函数（调研 #24）。
//
// 为什么自己算而不用 Ace 的 rectangularRangeBlock：后者遇到「矩形越过短行行尾」时
// 行为依赖 Ace 版本（有时把短行整行吞进去、有时产出跨行范围），在 CSV 这种列宽不齐
// 的文本上会选错内容。这里把口径定死：
//   - 每一行的选区都独立、都落在本行内（绝不跨行）；
//   - 短行退化：列起点已越过行尾时给一个零宽光标（代表「这一行没有可选的这段」），
//     而不是把范围夹到上一行末尾造成后面整段被误删。

export type ColumnPosition = { row: number; column: number };
export type LineRange = { start: ColumnPosition; end: ColumnPosition };

/** 取某一行长度（含换行的 session.getLine 语义：不含行尾换行符）。 */
export type LineLengthOf = (row: number) => number;

/**
 * 从锚点到光标拉出一个矩形选区，按行拆成若干行内范围。
 * @param anchor 矩形起点（鼠标按下的位置）
 * @param head 矩形对角（当前光标 / 拖拽位置）
 * @param lineLengthOf 行号 → 该行字符数
 */
export function columnBlockRanges(anchor: ColumnPosition, head: ColumnPosition, lineLengthOf: LineLengthOf): LineRange[] {
    if (!anchor || !head) return [];
    const topRow = Math.min(anchor.row, head.row);
    const bottomRow = Math.max(anchor.row, head.row);
    let leftCol = Math.min(anchor.column, head.column);
    let rightCol = Math.max(anchor.column, head.column);
    if (leftCol < 0) leftCol = 0;
    if (rightCol < 0) rightCol = 0;
    // 单行且零宽：只保留一个光标位置，不当成选区
    if (topRow === bottomRow && leftCol === rightCol) {
        const column = Math.min(leftCol, Math.max(0, lineLengthOf(topRow)));
        return [{start: {row: topRow, column}, end: {row: topRow, column}}];
    }
    const ranges: LineRange[] = [];
    for (let row = topRow; row <= bottomRow; row += 1) {
        const length = Math.max(0, Number(lineLengthOf(row)) || 0);
        // 短行退化：起点已过行尾 → 零宽光标停在行尾，不跨到下一行
        if (leftCol >= length) {
            ranges.push({start: {row, column: length}, end: {row, column: length}});
            continue;
        }
        const endCol = Math.min(rightCol, length);
        ranges.push({start: {row, column: leftCol}, end: {row, column: endCol}});
    }
    return ranges;
}

/** 从一组行内范围反推矩形边界（Shift+方向键扩展时用来继续累加）。 */
export function blockBoundsOf(ranges: readonly LineRange[]): {anchor: ColumnPosition; head: ColumnPosition} | null {
    if (!ranges.length) return null;
    let top = ranges[0].start;
    let bottom = ranges[0].end;
    for (const range of ranges) {
        if (range.start.row < top.row) top = range.start;
        if (range.end.row > bottom.row) bottom = range.end;
    }
    return {anchor: {row: top.row, column: top.column}, head: {row: bottom.row, column: bottom.column}};
}

/** Shift+方向键：把光标沿一个方向推一格，返回新的 head（行或列方向由 key 决定）。 */
export function stepColumnHead(head: ColumnPosition, key: string, lineLengthOf: LineLengthOf): ColumnPosition {
    if (key === 'ArrowUp') return {row: Math.max(0, head.row - 1), column: head.column};
    if (key === 'ArrowDown') return {row: head.row + 1, column: head.column};
    if (key === 'ArrowLeft') return {row: head.row, column: Math.max(0, head.column - 1)};
    if (key === 'ArrowRight') return {row: head.row, column: head.column + 1};
    return head;
}
