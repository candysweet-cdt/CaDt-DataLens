import assert from 'node:assert/strict';
import test from 'node:test';
import {createAICompactPolicy} from '../../../src/ai/session/ai-compact-policy.ts';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function make() {
    const makeSession = (id: string) => ({
        id, archivedAt: 0,
        messages: Array.from({length: 8}, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user', _mid: id + i, content: 'm' + i, turnStartedAt: 100 + i,
        })),
    });
    const a = makeSession('A'), b = makeSession('B');
    const state = {
        active: a, original: a, waiting: false, disposed: false, busy: false, running: false,
        window: 1000, used: 800, started: true, open: true,
        config: {autoCompact: true, autoCompactThreshold: 0.8},
    };
    const starts: any[] = [], notices: string[] = [], budgets: string[] = [];
    const lease = {
        busy: () => state.busy,
        status: async (): Promise<{busy?: boolean; acquired?: boolean}> => ({}),
    };
    const policy = createAICompactPolicy({
        getConfig: () => state.config,
        sessions: {
            current: () => state.active, byId: id => id === a.id ? state.original : b,
            awaitingUser: () => state.waiting, disposed: () => state.disposed,
        },
        notices: {note: (id, text) => notices.push(id + text)},
        budget: {window: () => state.window, used: s => { budgets.push(s.id); return state.used; }},
        lease, running: () => state.running,
        start: options => { starts.push(options); if(state.started) options.onAccepted?.(); return state.started; },
    });
    return {a, b, state, starts, notices, budgets, lease, policy};
}

test('门禁与轮末共用实时阈值、两次上限和按会话重置；只计目标会话的预算', () => {
    const {a, b, state, starts, budgets, policy, notices} = make();
    state.config = {autoCompact: true, autoCompactThreshold: 0.85};
    assert.equal(policy.maybeAutoCompact(), false);
    state.config.autoCompactThreshold = 0.8;
    state.active = b;
    assert.equal(policy.maybeAutoCompact(a), true);
    assert.equal(policy.maybeAutoCompact(a), true);
    assert.equal(policy.maybeAutoCompact(a), false);
    assert.equal(policy.maybeAutoCompact(), true);
    policy.clearLoopCounts(a.id);
    assert.equal(policy.maybeAutoCompact(a), true);
    assert.deepEqual(notices, [], '后台会话达到上限不向前台发提示');
    assert.deepEqual(budgets, ['A', 'A', 'A', 'A', 'B', 'A']);
    assert.deepEqual(starts.map(s => s.session.id), ['A', 'A', 'B', 'A']);
    assert.ok(starts.every(s => s.auto && !s.force && !s.retryAfter));
});

test('关闭、已有流、待用户、已归档、短会话、缺有效模型窗口都不组装', () => {
    const {a, state, starts, budgets, policy} = make();
    state.config.autoCompact = false;
    assert.equal(policy.maybeAutoCompact(), false);
    state.config.autoCompact = true;
    state.running = true;
    assert.equal(policy.maybeAutoCompact(), false);
    state.running = false;
    state.waiting = true;
    assert.equal(policy.maybeAutoCompact(), false);
    state.waiting = false;
    a.archivedAt = 12;
    assert.equal(policy.maybeAutoCompact(), false);
    a.archivedAt = 0;
    state.window = 0;
    assert.equal(policy.maybeAutoCompact(), false);
    state.window = 1000;
    a.messages.splice(1);
    assert.equal(policy.maybeAutoCompact(), false);
    assert.deepEqual(starts, []);
    assert.deepEqual(budgets, []);
});

test('写权忙不触发付费，95% 配置在硬线前检查', () => {
    const {state, starts, policy} = make();
    state.busy = true;
    assert.equal(policy.maybeAutoCompact(), false);
    state.busy = false;
    state.config.autoCompactThreshold = .95;
    state.used = 949;
    assert.equal(policy.maybeAutoCompact(), false);
    state.used = 950;
    assert.equal(policy.maybeAutoCompact(), true);
    assert.equal(starts.length, 1);
});
