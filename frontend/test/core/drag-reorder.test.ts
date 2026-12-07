// drag-reorder.test.ts —— 通用拖拽排序内核的纯逻辑守卫。
//
// 内核的 DOM 事件层靠源码守卫与 dev 手测；这里只钉住最容易回归的两件事：
// 落点判定（用起拖快照的区间中线）与让位计算（平移谁、移多少）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {computeDropTarget, computeShifts} from '../../src/core/ui/drag-reorder.ts';

const row = (id: string, start: number, size = 10) => ({id, start, size});

test('落点判定：按快照中线插到目标项之前 / 之后', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    assert.deepEqual(computeDropTarget(rects, 'b', 2), {targetId: 'a', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 12), {targetId: 'c', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 26), {targetId: 'c', before: false});
    assert.deepEqual(computeDropTarget(rects, 'b', -50), {targetId: 'a', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 500), {targetId: 'c', before: false});
});

test('落点判定：拖动项被排除，单项列表不产生落点', () => {
    assert.deepEqual(computeDropTarget([row('a', 0), row('b', 10)], 'a', 50), {targetId: 'b', before: false});
    assert.equal(computeDropTarget([row('a', 0)], 'a', 5), null);
    assert.equal(computeDropTarget([], 'a', 5), null);
});

test('落点判定用缓存区间，不受目标项被平移影响', () => {
    // 让位时目标项视觉上会平移，但判定始终用起拖快照：同一指针重复算结果必须一致
    const rects = [row('a', 0, 24), row('b', 24, 24), row('c', 48, 24)];
    const first = computeDropTarget(rects, 'a', 30);
    const second = computeDropTarget(rects, 'a', 30);
    assert.deepEqual(first, second);
    assert.deepEqual(first, {targetId: 'b', before: true}); // 指针在 b 前半 = 留在原位
    assert.deepEqual(computeDropTarget(rects, 'a', 40), {targetId: 'c', before: true}); // 越过 b 中线才算换位
});

test('让位计算：向后拖时中间项上移一个槽位', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'c', before: false}), [
        {id: 'b', delta: -10},
        {id: 'c', delta: -10},
    ]);
});

test('让位计算：向前拖时中间项下移一个槽位', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    assert.deepEqual(computeShifts(rects, 'd', {targetId: 'a', before: true}), [
        {id: 'a', delta: 10},
        {id: 'b', delta: 10},
        {id: 'c', delta: 10},
    ]);
});

test('让位计算：插回原位不产生位移', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    assert.deepEqual(computeShifts(rects, 'b', {targetId: 'c', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'b', {targetId: 'a', before: false}), []);
});

test('让位计算：槽位含原有间距，不吞掉列表 gap', () => {
    const rects = [row('a', 0), row('b', 12), row('c', 24)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'c', before: false}), [
        {id: 'b', delta: -12},
        {id: 'c', delta: -12},
    ]);
    assert.deepEqual(computeShifts(rects, 'c', {targetId: 'a', before: true}), [
        {id: 'a', delta: 12},
        {id: 'b', delta: 12},
    ]);
});

test('让位计算：目标就是自己 / 未知目标时不动作', () => {
    const rects = [row('a', 0), row('b', 10)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'a', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'ghost', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'ghost', {targetId: 'a', before: true}), []);
});

test('横向（标签页）：start/size 按左/宽解释，语义与纵向一致', () => {
    const tabs = [row('t1', 0, 100), row('t2', 100, 60), row('t3', 160, 80)];
    assert.deepEqual(computeDropTarget(tabs, 't1', 170), {targetId: 't3', before: true});
    assert.deepEqual(computeShifts(tabs, 't1', {targetId: 't3', before: true}), [
        {id: 't2', delta: -100},
    ]);
});
