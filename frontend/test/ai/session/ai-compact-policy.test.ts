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
        notices: {isOpen: () => state.open, note: text => notices.push(text), flash: text => notices.push(text)},
        budget: {window: () => state.window, used: s => { budgets.push(s.id); return state.used; }},
        lease, running: () => state.running,
        start: options => { starts.push(options); if(state.started) options.onAccepted?.(); return state.started; },
    });
    return {a, b, state, starts, notices, budgets, lease, policy};
}

test('门禁与轮末共用实时阈值、两次上限和按会话重置；只计目标会话的预算', () => {
    const {a, b, state, starts, budgets, policy} = make();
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
    a.messages.splice(6);
    assert.equal(policy.maybeAutoCompact(), false);
    assert.deepEqual(starts, []);
    assert.deepEqual(budgets, []);
});

test('实际超窗不依赖自动阈值开关；不多加用户轮、切走仍对原会话重试，60 秒内至多两次', async t => {
    t.mock.timers.enable({apis: ['Date'], now: 100000});
    const {a, b, state, starts, notices, policy} = make();
    state.config.autoCompact = false;
    const before = JSON.stringify(a);
    policy.recoverContextOverflow(a);
    state.active = b;
    await flush();
    assert.deepEqual(starts, [{auto: true, force: true, session: a, retryAfter: {
        mid: 'A6', turnStartedAt: 106, role: 'user', content: 'm6',
    }}]);
    policy.recoverContextOverflow(a);
    await flush();
    t.mock.timers.tick(59999);
    policy.recoverContextOverflow(a);
    await flush();
    assert.equal(starts.length, 2);
    assert.match(notices.at(-1)!, /停止自动恢复/);
    t.mock.timers.tick(1);
    policy.recoverContextOverflow(a);
    await flush();
    assert.equal(starts.length, 3);
    assert.equal(JSON.stringify(a), before);
});

test('租约未释放时用户新发/编辑、重载同 id、待审批、归档、销毁、回合成功都会作废恢复', async () => {
    for (const what of ['new', 'edit', 'replace', 'approval', 'archive', 'dispose', 'done']) {
        const {a, state, lease, starts, policy} = make();
        let release!: () => void;
        lease.status = () => new Promise(resolve => { release = () => resolve({}); });
        policy.recoverContextOverflow(a);
        await flush();
        if (what === 'new') a.messages.push({...a.messages[6], _mid: 'next'});
        if (what === 'edit') a.messages[6].content = 'edited';
        if (what === 'replace') state.original = {...a};
        if (what === 'approval') state.waiting = true;
        if (what === 'archive') a.archivedAt = 1;
        if (what === 'dispose') state.disposed = true;
        if (what === 'done') policy.clearLoopCounts(a.id);
        release();
        await flush();
        assert.equal(starts.length, 0, what);
    }
});

test('租约忙、跨窗口占用和本地重新占用都要等；租约轮询与启动重试有界', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {a, state, lease, starts, policy} = make();
    let polls = 0;
    lease.status = async () => { polls++; return {acquired: true}; };
    policy.recoverContextOverflow(a);
    await flush();
    for (let i = 0; i < 12; i++) { t.mock.timers.tick(200); await flush(); }
    assert.equal(polls, 9, '首次探测加 8 次等待');
    assert.equal(starts.length, 0);
    lease.status = async () => { state.busy = true; return {}; };
    state.started = false;
    policy.recoverContextOverflow(a);
    await flush();
    assert.equal(starts.length, 0);
    state.busy = false;
    lease.status = async () => ({});
    for (let i = 0; i < 7; i++) { t.mock.timers.tick(400); await flush(); }
    assert.equal(starts.length, 4, '首次启动加 3 次重试');
    assert.ok(starts.every(entry => entry.retryAfter.mid === 'A6'));
});

test('没有用户轮、租约报错或两次恢复重叠时，不能重复压缩', async () => {
    const {a, lease, starts, policy} = make();
    const original = a.messages;
    a.messages = [original[1]];
    policy.recoverContextOverflow(a);
    a.messages = original;
    lease.status = async () => { throw new Error('暂不可用'); };
    policy.recoverContextOverflow(a);
    await flush();
    assert.equal(starts.length, 0);
    lease.status = async () => ({});
    policy.clearLoopCounts(a.id);
    policy.recoverContextOverflow(a);
    policy.recoverContextOverflow(a);
    await flush();
    assert.equal(starts.length, 1);
});
