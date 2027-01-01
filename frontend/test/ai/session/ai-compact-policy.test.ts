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
        pendingAsk: '',
        window: 1000, used: 800, started: true, open: true,
        config: {autoCompact: true},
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
            pendingAsk: id => (id || state.active.id) === state.pendingAsk,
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
    state.window = 128000;
    state.used = 102400;
    assert.equal(policy.maybeAutoCompact(), false);
    state.used = 108800;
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

test('写权忙不触发付费，大窗口 95%在硬线前检查', () => {
    const {state, starts, policy} = make();
    state.busy = true;
    assert.equal(policy.maybeAutoCompact(), false);
    state.busy = false;
    state.window = 1000000;
    state.used = 949999;
    assert.equal(policy.maybeAutoCompact(), false);
    state.used = 950000;
    assert.equal(policy.maybeAutoCompact(), true);
    assert.equal(starts.length, 1);
});

test('待答问题只阻止所属会话的自动压缩，后台目标仍核对本会话的等待状态',()=>{
    const {policy,a,b,state,starts,budgets}=make();
    state.pendingAsk=a.id;
    assert.equal(policy.maybeAutoCompact(a),false);
    assert.equal(policy.maybeAutoCompact(b),true);
    state.pendingAsk=b.id;
    assert.equal(policy.onOverBudget(b,1100),false);
    assert.equal(policy.maybeAutoCompact(a),true);
    assert.deepEqual(starts.map(o=>o.session.id),['B','A']);
    assert.deepEqual(budgets,['B','A']);
});

test('只有待发输入使整包超窗时也可压缩，不把草稿算入换模型或其他会话',()=>{
    const {policy,state,a,b,starts}=make();
    state.used=750;
    assert.equal(policy.maybeAutoCompact(a),false);
    assert.equal(policy.onOverBudget(a,1000),false);
    assert.equal(policy.onOverBudget(a,1050),true);
    assert.equal(starts[0].pendingTokens,300);
    assert.equal(starts[0].overBudget,true);
    assert.equal(policy.maybeAutoCompact(b),false);
    assert.equal(policy.onOverBudget(b,undefined,1.1),true);
    assert.equal(starts[1].pendingTokens,350);
    assert.equal(starts[1].session,b);
    assert.equal(policy.onOverBudget(a,1800),false,'附件自身超窗时不能浪费调用');
    state.config.autoCompact=false;
    assert.equal(policy.onOverBudget(a,1050),false);
    assert.equal(starts.length,2);
});
