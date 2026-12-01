// ai-lifecycle-started：会话生命周期钩子的「已触发」登记（S0-2 从 ai-panel 闭包迁出）。
// 钉住「每会话只跑一次 ai-session-start」这条护栏——重复触发会让起轮前跑两遍工作区钩子。
import test from 'node:test';
import assert from 'node:assert/strict';
import {markLifecycleStarted} from '../../../src/ai/session/ai-lifecycle-started.ts';

test('同一会话只有首次返回 true：钩子不重复触发', () => {
    assert.equal(markLifecycleStarted('s0-dup'), true, '首次应当触发');
    assert.equal(markLifecycleStarted('s0-dup'), false, '同一窗口内第二次必须跳过');
    assert.equal(markLifecycleStarted('s0-dup'), false);
});

test('不同会话互不影响（各自首次都触发）', () => {
    assert.equal(markLifecycleStarted('s0-a'), true);
    assert.equal(markLifecycleStarted('s0-b'), true);
    // 穿插顺序不影响结论
    assert.equal(markLifecycleStarted('s0-a'), false);
    assert.equal(markLifecycleStarted('s0-b'), false);
});
