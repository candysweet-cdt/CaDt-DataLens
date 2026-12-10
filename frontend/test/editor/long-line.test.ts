// long-line.test.ts —— 单行超长截断（调研 #1）：截断判定、清单行号、横幅文案。
import test from 'node:test';
import assert from 'node:assert/strict';
import {truncateLongLines, longLineBanner, MAX_EDIT_LINE_CHARS} from '../../src/editor/engine/long-line.ts';

test('truncateLongLines：无超长行时原样返回，且不触发拷贝', () => {
    const text = 'a\nbb\nccc';
    const result = truncateLongLines(text, 8);
    assert.equal(result.truncated, false);
    assert.equal(result.text, text);
    assert.deepEqual(result.rows, []);
});

test('truncateLongLines：整体长度不超上限时走快速路径', () => {
    const text = 'short';
    const result = truncateLongLines(text, MAX_EDIT_LINE_CHARS);
    assert.equal(result.truncated, false);
    assert.equal(result.text, text);
});

test('truncateLongLines：只截超长行，短行保持原样，其余行号不变', () => {
    const text = 'one\n' + 'x'.repeat(20) + '\nthree';
    const result = truncateLongLines(text, 5);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.rows, [{row: 1, length: 20}]);
    assert.equal(result.text, 'one\nxxxxx\nthree');
});

test('truncateLongLines：多行同时超长时按行号升序列出', () => {
    const text = 'y'.repeat(10) + '\nmid\n' + 'z'.repeat(12);
    const result = truncateLongLines(text, 4);
    assert.deepEqual(result.rows, [{row: 0, length: 10}, {row: 2, length: 12}]);
    assert.equal(result.text, 'yyyy\nmid\nzzzz');
});

test('truncateLongLines：空文本安全返回', () => {
    assert.deepEqual(truncateLongLines('', 4), {text: '', rows: [], truncated: false});
});

test('longLineBanner：列出前两行，其余合并成「等 N 行」', () => {
    const banner = longLineBanner([{row: 0, length: 2048}, {row: 3, length: 4096}, {row: 9, length: 1024}], 1024);
    assert.match(banner, /第 1 行 2 KB/);
    assert.match(banner, /第 4 行 4 KB/);
    assert.match(banner, /等 3 行/);
    assert.match(banner, /只读/);
    // 没有超长行时不该产生文案
    assert.equal(longLineBanner([]), '');
});
