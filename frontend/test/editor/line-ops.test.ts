// line-ops.test.ts —— 编辑器行级操作纯函数（排序 / 去重 / 反序 / 拼接）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {sortLines, dedupeLines, reverseLines, joinLines, canOperateOnLines} from '../../src/editor/tools/line-ops.ts';

test('sortLines：升序 / 降序 / 忽略大小写', () => {
    assert.deepEqual(sortLines(['b', 'a', 'C']), ['C', 'a', 'b']);
    assert.deepEqual(sortLines(['b', 'a', 'C'], {desc: true}), ['b', 'a', 'C']);
    assert.deepEqual(sortLines(['b', 'a', 'C'], {ignoreCase: true}), ['a', 'b', 'C']);
});

test('sortLines：稳定排序，相等行保持原有先后', () => {
    // 两条只差大小写的行在忽略大小写排序后仍是原顺序
    assert.deepEqual(sortLines(['A', 'a', 'B'], {ignoreCase: true}), ['A', 'a', 'B']);
});

test('sortLines：按长度排序，长度相同回落到原文比较', () => {
    assert.deepEqual(sortLines(['ccc', 'a', 'bb'], {byLength: true}), ['a', 'bb', 'ccc']);
    assert.deepEqual(sortLines(['bb', 'ab'], {byLength: true}), ['ab', 'bb']);
});

test('dedupeLines：保留首次出现的顺序，忽略大小写时折叠判等但保留原样', () => {
    assert.deepEqual(dedupeLines(['a', 'b', 'a']), ['a', 'b']);
    assert.deepEqual(dedupeLines(['A', 'a', 'b'], {ignoreCase: true}), ['A', 'b']);
    // 空行也参与判等（多行空行折成一行）
    assert.deepEqual(dedupeLines(['a', '', '', 'b']), ['a', '', 'b']);
});

test('reverseLines：纯逆序', () => {
    assert.deepEqual(reverseLines(['1', '2', '3']), ['3', '2', '1']);
});

test('joinLines：空行不产生分隔符，后续行注释前缀去掉，首行缩进保留', () => {
    assert.equal(joinLines(['  a', '', 'b'], ' '), '  a b');
    // 后续行的 // # * -- 前缀去掉，首行保留
    assert.equal(joinLines(['// a', '// b', '# c'], ' '), '// a b c');
    assert.equal(joinLines(['a', '- b'], ', '), 'a, b');
    // 单独的 '-'（YAML 列表项）不是注释前缀，不该被剥掉
    assert.equal(joinLines(['a', '-b'], ' '), 'a -b');
});

test('joinLines：全空输入得到空串，不会留下悬空分隔符', () => {
    assert.equal(joinLines(['', '   '], ', '), '');
});

test('canOperateOnLines：至少两行才允许结构性行操作', () => {
    assert.equal(canOperateOnLines(['a']), false);
    assert.equal(canOperateOnLines(['a', 'b']), true);
    assert.equal(canOperateOnLines([]), false);
});
