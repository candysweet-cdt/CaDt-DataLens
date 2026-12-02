// ai-session-turn-start.test.mjs —— 回合起点时刻（R1 从 ai-panel 闭包下沉到 ai-session-store）。
//
// 它算的是「这条 assistant 属于哪一轮」，turnMs 与列表排序都吃它。边界判定必须与
// groupTurns / 会话列表排序键同一套（isTurnBoundaryMessage）：steer、systemNote、
// 信箱 notice、轮中自动附图都不是回合起点——判错会让耗时从注入时刻起算（实测只剩十几秒）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {turnStartAt} from '../../../src/ai/session/ai-session-store.ts';

const user = (ts, over = {}) => ({role: 'user', content: 'q', ts, ...over});

test('turnStartAt：取最近一条用户消息的 turnStartedAt；没有则用 ts', () => {
    const s = {messages: [user(1000, {turnStartedAt: 1100}), {role: 'assistant', content: 'a'}]};
    assert.equal(turnStartAt(s, 1), 1100);
    const s2 = {messages: [user(1000), {role: 'assistant', content: 'a'}]};
    assert.equal(turnStartAt(s2, 1), 1000);
});

test('turnStartAt：跳过 steer / systemNote / 信箱 notice / 轮中自动附图', () => {
    const s = {
        messages: [
            user(1000, {turnStartedAt: 1000}),
            {role: 'assistant', content: 'a'},
            user(2000, {steer: true, turnStartedAt: 2000}),
            user(2100, {systemNote: true, turnStartedAt: 2100}),
            user(2200, {notice: true, turnStartedAt: 2200}),
            user(2300, {app: true, images: [{data: 'AA'}]}),
            {role: 'assistant', content: 'b'},
        ],
    };
    assert.equal(turnStartAt(s, 6), 1000, '这些注入都不是新回合，不能把起点推到注入时刻');
});

test('turnStartAt：找不到边界返回 0；下标越界按末尾算', () => {
    assert.equal(turnStartAt({messages: [{role: 'assistant', content: 'a'}]}, 0), 0);
    assert.equal(turnStartAt({messages: []}, 0), 0);
    assert.equal(turnStartAt(null, 0), 0);
    const s = {messages: [user(500), {role: 'assistant', content: 'a'}]};
    assert.equal(turnStartAt(s, 99), 500);
});

test('turnStartAt：轮中附图带 turnStartedAt 时按普通用户消息计（用户手动附的图）', () => {
    const s = {messages: [user(3000, {app: true, images: [{data: 'AA'}], turnStartedAt: 3000})]};
    assert.equal(turnStartAt(s, 0), 3000);
});
