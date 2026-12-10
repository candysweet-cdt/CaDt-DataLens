// sticky-context.test.ts —— 粘性上下文取标签（调研 #26）：Markdown 标题 / 代码块层级。
import test from 'node:test';
import assert from 'node:assert/strict';
import {stickyContextFor} from '../../src/editor/engine/sticky-context.ts';

test('Markdown：取最近的上层标题，含级别与行号', () => {
    const lines = ['# 一级', '', '内容', '## 二级', '内容', '### 三级', '正文'];
    assert.deepEqual(stickyContextFor(lines, 3, true), {line: 3, label: '二级', depth: 1});
    assert.deepEqual(stickyContextFor(lines, 6, true), {line: 5, label: '三级', depth: 2});
});

test('Markdown：首行上方没有标题时不显示', () => {
    assert.equal(stickyContextFor(['# 标题', '正文'], 0, true), null);
    assert.equal(stickyContextFor(['正文', '更多'], 1, true), null);
});

test('代码：只认比当前行更浅的「开括号行」', () => {
    const lines = [
        'function outer() {',
        '    if (x) {',
        '        doWork();',
        '    }',
        '}',
    ];
    // 第 3 行（doWork）的上层应是第 2 行的 if
    assert.deepEqual(stickyContextFor(lines, 2, false), {line: 1, label: '    if (x) {', depth: 1});
});

test('代码：同级更深的行不算上层结构', () => {
    const lines = ['    a();', '    b();'];
    assert.equal(stickyContextFor(lines, 1, false), null);
});

test('代码：块关键字开头也视为结构起点', () => {
    const lines = ['class Foo', '    bar()', '        baz();'];
    assert.deepEqual(stickyContextFor(lines, 2, false), {line: 0, label: 'class Foo', depth: 0});
});

test('行号越界 / 空文本安全返回 null', () => {
    assert.equal(stickyContextFor([], 3, false), null);
    assert.equal(stickyContextFor(['a'], 5, false), null);
    assert.equal(stickyContextFor(['a'], -1, false), null);
});

test('过长的标签被截断，避免顶条撑满整行', () => {
    const longName = 'function ' + 'a'.repeat(300) + '() {';
    const context = stickyContextFor([longName, '    body();'], 1, false);
    assert.ok(context);
    assert.ok(context!.label.length <= 121);
    assert.ok(context!.label.endsWith('…'));
});
