// column-select.test.ts —— 列选择矩形几何（调研 #24）：逐行范围、短行退化、Shift 扩展步进。
import test from 'node:test';
import assert from 'node:assert/strict';
import {columnBlockRanges, blockBoundsOf, stepColumnHead} from '../../src/editor/engine/column-select.ts';

// 三行文本：宽 / 窄 / 空（模拟 CSV 列宽不齐）
const lengths = [10, 3, 0];
const lengthOf = (row: number) => lengths[row] ?? 0;

test('columnBlockRanges：正常矩形逐行拆开，每行范围都落在本行内', () => {
    const ranges = columnBlockRanges({row: 0, column: 2}, {row: 1, column: 5}, lengthOf);
    assert.deepEqual(ranges, [
        {start: {row: 0, column: 2}, end: {row: 0, column: 5}},
        // 第二行只有 3 个字符，右边界夹到行尾
        {start: {row: 1, column: 2}, end: {row: 1, column: 3}},
    ]);
    // 关键约束：绝不产生跨行范围（跨行范围会导致一次性删除多行内容）
    for (const range of ranges) assert.equal(range.start.row, range.end.row);
});

test('columnBlockRanges：短行退化——列起点越过行尾时给零宽光标而不是吞整行', () => {
    const ranges = columnBlockRanges({row: 0, column: 8}, {row: 2, column: 9}, lengthOf);
    assert.deepEqual(ranges, [
        {start: {row: 0, column: 8}, end: {row: 0, column: 9}},
        // 3 字符的行：8 已过行尾 → 零宽
        {start: {row: 1, column: 3}, end: {row: 1, column: 3}},
        // 空行同样零宽
        {start: {row: 2, column: 0}, end: {row: 2, column: 0}},
    ]);
});

test('columnBlockRanges：反向拖拽（从下往上）也能得到同一矩形', () => {
    const forward = columnBlockRanges({row: 0, column: 1}, {row: 1, column: 2}, lengthOf);
    const backward = columnBlockRanges({row: 1, column: 2}, {row: 0, column: 1}, lengthOf);
    assert.deepEqual(backward, forward);
});

test('columnBlockRanges：单行零宽只给一个光标位置', () => {
    const ranges = columnBlockRanges({row: 0, column: 4}, {row: 0, column: 4}, lengthOf);
    assert.deepEqual(ranges, [{start: {row: 0, column: 4}, end: {row: 0, column: 4}}]);
});

test('columnBlockRanges：单行零宽落在短行上时夹到行尾', () => {
    const ranges = columnBlockRanges({row: 1, column: 9}, {row: 1, column: 9}, lengthOf);
    assert.deepEqual(ranges, [{start: {row: 1, column: 3}, end: {row: 1, column: 3}}]);
});

test('blockBoundsOf：从行内范围反推矩形边界', () => {
    const bounds = blockBoundsOf([
        {start: {row: 2, column: 1}, end: {row: 2, column: 4}},
        {start: {row: 4, column: 1}, end: {row: 4, column: 3}},
    ]);
    assert.deepEqual(bounds, {anchor: {row: 2, column: 1}, head: {row: 4, column: 3}});
    assert.equal(blockBoundsOf([]), null);
});

test('stepColumnHead：Shift+方向键每次推一格，左/上不越界', () => {
    assert.deepEqual(stepColumnHead({row: 2, column: 3}, 'ArrowUp', lengthOf), {row: 1, column: 3});
    assert.deepEqual(stepColumnHead({row: 0, column: 3}, 'ArrowUp', lengthOf), {row: 0, column: 3});
    assert.deepEqual(stepColumnHead({row: 2, column: 3}, 'ArrowDown', lengthOf), {row: 3, column: 3});
    assert.deepEqual(stepColumnHead({row: 2, column: 0}, 'ArrowLeft', lengthOf), {row: 2, column: 0});
    assert.deepEqual(stepColumnHead({row: 2, column: 3}, 'ArrowRight', lengthOf), {row: 2, column: 4});
});
