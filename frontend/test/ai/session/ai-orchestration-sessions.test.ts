// ai-orchestration-sessions.test.ts —— 编排执行会话生命周期（建 / 挂 / 弃 / 起轮 / 批量停）。
//
// 架构评估提交 4：五个桥共 88 行，原零测试。
// 四条语义各一组：
// ① 权限只许更严（编排执行会话不能比发起会话宽）；
// ② 归属工作区是硬约束（opts.workspace 优先，不回落面板当前仓库）；
// ③ 只有 _orchestrationDiscardable 的会话能摘；
// ④ 批量停止逐条返回结果，一条失败不影响其它条。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIOrchestrationSessions} from '../../../src/ai/session/ai-orchestration-sessions.ts';

function makeEnv(over: any = {}) {
    const calls = [];
    const sessions = [];
    const byId = new Map();
    const state = {activeId: ''};
    // 桩只实现本模块用到的端口方法（ui 只用 renderSessionList），不必是完整 AIUiPort
    const deps: any = {
        ui: {renderSessionList: () => calls.push('renderList')},
        sessionList: () => sessions,
        sessionById: (id) => byId.get(id) || null,
        currentSession: () => byId.get(state.activeId) || null,
        scopeOf: (s) => (s && s.scope) || 'read',
        pickModel: (raw) => { calls.push('pickModel:' + raw); return {account: {id: 'pa'}, entry: {id: 'ea', model: 'm-a'}}; },
        resolveModelRef: (ref) => {
            calls.push('resolveModelRef:' + ref);
            return ref === 'bad' ? null : {account: {id: 'pr'}, entry: {id: 'er', model: 'm-r'}};
        },
        modelRefOf: (s) => (s && s._ref) || null,
        workspaceKeyOf: (s) => String((s && s.workspace) || '').toLowerCase(),
        resolveGroupName: (value, existing) => {
            const raw = String(value == null ? '' : value).trim();
            if (!raw) return '';
            const hit = existing.find((n) => n.toLowerCase() === raw.toLowerCase());
            return hit || raw;
        },
        createSession: (title, opts, base) => {
            calls.push('create:' + JSON.stringify({title, scope: opts.scope, group: opts.group, base: base && base.id}));
            return {id: 'orch-1', title, scope: opts.scope, group: opts.group, workspace: base && base.workspace};
        },
        addSession: (s) => { calls.push('add:' + s.id); sessions.push(s); byId.set(s.id, s); },
        removeSession: (s) => {
            calls.push('remove:' + s.id);
            const at = sessions.indexOf(s);
            if (at >= 0) sessions.splice(at, 1);
            byId.delete(s.id);
        },
        persist: () => calls.push('persist'),
        normalizeOrchestration: (v) => (v && v.id ? {id: v.id, role: v.role || 'work', batchId: v.batchId || ''} : null),
        loadSession: async (s) => { calls.push('load:' + s.id); return s._loadOk !== false; },
        startTurn: async (s, prompt) => { calls.push('startTurn:' + s.id + ':' + prompt); return {ok: true}; },
        streamOf: (id) => (over.streams && over.streams[id]) || null,
        stopGeneration: (stream) => {
            if (stream === 'boom') throw new Error('停止失败');
            calls.push('stop:' + stream);
        },
        ...over,
    };
    return {deps, calls, sessions, byId, state};
}

function seed(env, list, activeId) {
    for (const s of list) { env.sessions.push(s); env.byId.set(s.id, s); }
    env.state.activeId = activeId || '';
    return env;
}

// ---------- ① 建：权限只许更严 ----------

test('建：显式 scope 比发起会话宽 → 抛错，且不建任何东西', async () => {
    const env = seed(makeEnv(), [{id: 'caller', scope: 'read'}], 'caller');
    const mod = createAIOrchestrationSessions(env.deps);
    await assert.rejects(() => mod.create({callerSessionId: 'caller', scope: 'auto'}),
        /编排执行会话不能比发起会话更宽/);
    assert.deepEqual(env.calls, []);
});

test('建：非法档位 → 报「非法权限档」；省略 scope 继承发起会话', async () => {
    const env = seed(makeEnv(), [{id: 'caller', scope: 'edit'}], 'caller');
    const mod = createAIOrchestrationSessions(env.deps);
    await assert.rejects(() => mod.create({callerSessionId: 'caller', scope: 'root'}), /非法权限档：root/);
    const out = await mod.create({callerSessionId: 'caller'});
    assert.equal(out.scope, 'edit');
    assert.match(env.calls.find((c) => c.startsWith('create:')), /"scope":"edit"/);
});

// ---------- ② 归属工作区 ----------

test('建：opts.workspace 优先生效（父会话被删也不回落面板当前仓库）', async () => {
    const env = seed(makeEnv(), [{id: 'view', scope: 'edit', workspace: 'D:/view-repo'}], 'view');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.create({workspace: 'D:/orch-repo'});
    assert.equal(env.byId.get('orch-1').workspace, 'D:/orch-repo');
});

test('建：caller 命中时用它补根与继承模型（后台场景不读 currentSession）', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/caller-repo', _ref: {account: {id: 'pc'}, entry: {id: 'ec', model: 'caller-model'}}},
        {id: 'view', scope: 'edit', workspace: 'D:/view-repo', _ref: {account: {id: 'pv'}, entry: {id: 'ev'}}},
    ], 'view');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.create({callerSessionId: 'caller'});
    assert.match(env.calls.find((c) => c.startsWith('create:')), /"base":"caller"/);
    assert.equal(env.byId.get('orch-1').workspace, 'D:/caller-repo');
});

test('建：modelRef 优先于 model，失效 ref 直接抛错', async () => {
    const env = seed(makeEnv(), [{id: 'view', scope: 'edit'}], 'view');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.create({modelRef: 'pa|ea'});
    assert.ok(env.calls.includes('resolveModelRef:pa|ea'));
    assert.equal(env.calls.some((c) => c.startsWith('pickModel:')), false, '有 modelRef 就不走白名单关键字');

    await assert.rejects(() => mod.create({modelRef: 'bad'}), /编排指定的模型 ref 已失效：bad/);
});

test('建：model 走白名单校验', async () => {
    const env = seed(makeEnv(), [{id: 'view', scope: 'edit'}], 'view');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.create({model: 'hy4-flash'});
    assert.ok(env.calls.includes('pickModel:hy4-flash'));
});

test('建：标记可丢弃 + 编排信息 + 令牌；返回 id/title/scope/group', async () => {
    const env = seed(makeEnv(), [{id: 'view', scope: 'edit'}], 'view');
    const mod = createAIOrchestrationSessions(env.deps);
    const out = await mod.create({
        title: '批 A', group: '前端', executionToken: 'tk-1',
        orchestration: {id: 'o1', role: 'work', batchId: 'b1'},
    });
    const session = env.byId.get('orch-1');
    assert.equal(session._orchestrationDiscardable, true, '只有它建的会话才可被摘');
    assert.equal(session._orchestrationToken, 'tk-1');
    assert.deepEqual(session.orchestration, {id: 'o1', role: 'work', batchId: 'b1'});
    assert.deepEqual(out, {id: 'orch-1', title: '批 A', scope: 'edit', group: '前端'});
    assert.deepEqual(env.calls.filter((c) => c === 'add:orch-1' || c === 'persist' || c === 'renderList'),
        ['add:orch-1', 'persist', 'renderList']);
});

test('建：分组归一到发起会话工作区已有组名（baseSession 自己的组也算候选）', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/ws', group: '前端'},
        {id: 'far', scope: 'edit', workspace: 'D:/other', group: '别的组'},
    ], 'caller');
    const mod = createAIOrchestrationSessions(env.deps);
    const out = await mod.create({callerSessionId: 'caller', group: '前端'});
    assert.equal(out.group, '前端');
});

// ---------- 挂 ----------

test('挂：写编排信息与令牌，落盘并重画；会话不存在 → 抛错', () => {
    const env = seed(makeEnv(), [{id: 's1'}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    assert.equal(mod.attach('s1', {id: 'o1', role: 'review', batchId: 'b1'}, 'tk-2'), true);
    assert.deepEqual(env.byId.get('s1').orchestration, {id: 'o1', role: 'review', batchId: 'b1'});
    assert.equal(env.byId.get('s1')._orchestrationToken, 'tk-2');
    assert.throws(() => mod.attach('ghost', {}, ''), /编排执行会话不存在：ghost/);
});

// ---------- ③ 只有可丢弃的会话能摘 ----------

test('弃：可丢弃的占位会话被摘掉（落盘 + 重画）', () => {
    const env = seed(makeEnv(), [{id: 's1', _orchestrationDiscardable: true}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    assert.equal(mod.discard('s1'), true);
    assert.equal(env.byId.has('s1'), false);
    assert.deepEqual(env.calls, ['remove:s1', 'persist', 'renderList']);
});

test('弃：未标记可丢弃 / 不存在 → 返回 false 且什么都不做', () => {
    const env = seed(makeEnv(), [{id: 'normal'}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    assert.equal(mod.discard('normal'), false, '普通会话不许被这条善后通道删掉');
    assert.equal(mod.discard('ghost'), false);
    assert.deepEqual(env.calls, []);
    assert.equal(env.byId.has('normal'), true);
});

// ---------- 起轮 ----------

test('起轮：懒加载会话先补正文再起；正文读不出 → 抛错且不起轮', async () => {
    const env = seed(makeEnv(), [{id: 's1', _stub: true}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.startTurnOn('s1', '开工');
    assert.deepEqual(env.calls, ['load:s1', 'startTurn:s1:开工']);

    const bad = seed(makeEnv(), [{id: 's2', _stub: true, _loadOk: false, _loadError: '磁盘坏了'}], '');
    const mod2 = createAIOrchestrationSessions(bad.deps);
    await assert.rejects(() => mod2.startTurnOn('s2', 'x'), /执行会话正文读取失败：磁盘坏了/);
    assert.equal(bad.calls.some((c) => c.startsWith('startTurn:')), false, '没补成正文就不许起轮');
});

test('起轮：会话不存在 → 抛错；prompt 归一成字符串', async () => {
    const env = seed(makeEnv(), [{id: 's1'}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    await assert.rejects(() => mod.startTurnOn('ghost', 'x'), /编排执行会话不存在：ghost/);
    await mod.startTurnOn('s1', undefined);
    assert.ok(env.calls.includes('startTurn:s1:'), 'prompt 缺省为空串');
});

test('起轮：带 crossSession 来源标记（发起会话 id + 标题）；自指 / 缺失不标', async () => {
    const captured = [];
    const startTurn = async (s, prompt, options) => { captured.push([s.id, options.crossSession]); return {ok: true}; };
    const env = seed(makeEnv({startTurn}), [
        {id: 'parent', title: '母会话', scope: 'edit'},
        {id: 'child', orchestration: {id: 'o1', role: 'work', parentSessionId: 'parent'}},
    ], '');
    const mod = createAIOrchestrationSessions(env.deps);
    await mod.startTurnOn('child', '开工');
    assert.deepEqual(captured[0], ['child', {fromSessionId: 'parent', fromSessionTitle: '母会话'}]);

    const env2 = seed(makeEnv({startTurn}), [
        {id: 'self', orchestration: {id: 'o2', role: 'arbiter', parentSessionId: 'self'}},
        {id: 'plain'},
    ], '');
    const mod2 = createAIOrchestrationSessions(env2.deps);
    await mod2.startTurnOn('self', 'x');
    await mod2.startTurnOn('plain', 'y');
    assert.equal(captured[1][1], undefined, '自指不算「另一个会话」');
    assert.equal(captured[2][1], undefined, '没有编排归属的会话不标来源');
});

// ---------- ④ 批量停 ----------

test('批量停：逐条返回结果，一条失败不影响其它条', () => {
    const env = makeEnv({streams: {a: 'sa', b: 'boom', c: 'sc'}});
    const mod = createAIOrchestrationSessions(env.deps);
    const out = mod.stopSessions(['a', 'b', 'missing', 'c']);
    assert.deepEqual(out, [
        {id: 'a', stopped: true},
        {id: 'b', stopped: false},
        {id: 'missing', stopped: false},
        {id: 'c', stopped: true},
    ]);
    assert.deepEqual(env.calls, ['stop:sa', 'stop:sc'], 'b 抛错后 c 仍然被停');
});

test('批量停：非数组入参返回空（不抛错）', () => {
    const env = makeEnv();
    const mod = createAIOrchestrationSessions(env.deps);
    assert.deepEqual(mod.stopSessions(null), []);
    assert.deepEqual(mod.stopSessions('a'), []);
});

test('弃：起轮成功后不许再按占位会话清理，起轮前明确拒绝仍可清理', async () => {
    for (const ok of [true, false]) {
        const env = makeEnv({startTurn: async () => ({ok})});
        const mod = createAIOrchestrationSessions(env.deps);
        const {id} = await mod.create();
        await mod.startTurnOn(id, '任务');
        assert.equal(mod.discard(id), !ok);
        assert.equal(env.byId.has(id), ok);
    }
});

test('停止：懒加载期间尚无流也能取消，不能在读取完成后补发', async () => {
    const env = seed(makeEnv(), [{id: 's', _stub: true}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    const pending = mod.startTurnOn('s', 'test');
    assert.deepEqual(mod.stopSessions(['s']), [{id: 's', stopped: true}]);
    assert.deepEqual(await pending, {ok: false, reason: 'cancelled'});
    assert.deepEqual(env.calls, ['load:s']);
});

test('停止：会话内核的最后一次起轮检查能看到取消', async () => {
    const env = seed(makeEnv({startTurn: async (_s, _prompt, {isCancelled}) => {
        await Promise.resolve();
        return {ok: !isCancelled()};
    }}), [{id: 's'}], '');
    const mod = createAIOrchestrationSessions(env.deps);
    const pending = mod.startTurnOn('s', 'test');
    mod.stopSessions(['s']);
    assert.deepEqual(await pending, {ok: false});
});

// ---------- ⑥ 编排快照写回：看板只投影，归档才写盘 ----------
function projectionFixture() {
    const child = (id: string, attempt: number) => ({id, orchestration: {id: 'plan', batchId: 'b', attempt}});
    const env = seed(makeEnv(), [{id: 'parent'}, child('old', 1), child('busy', 1), child('shown', 1), child('new', 2)], 'shown');
    const sessions = createAIOrchestrationSessions(env.deps);
    const snapshot = {orchestrationId: 'plan', parentSessionId: 'parent', summary: {doneWork: 1},
        batches: [{id: 'b', sessionId: 'new', attempts: 2, status: 'done'}]};
    const runtime = {
        activeId: () => env.state.activeId,
        isBusy: (id: string) => id === 'busy',
        clearMailbox: (id: string) => {
            env.calls.push('clear:' + id);
            if (id === 'old') throw new Error('模拟信箱清理失败');
        },
    };
    return {...env, apply: sessions.applySnapshot, snapshot, runtime};
}

test('投影：忙/可见会话不归档，信箱失败不丢归档；相同快照重放无额外写入和刷新', () => {
    const {apply, snapshot, runtime, calls, byId, sessions, state} = projectionFixture();
    assert.equal(apply(snapshot, runtime), true);
    assert.deepEqual(calls, ['clear:old', 'persist', 'renderList']);
    assert.equal(byId.get('old')._orchestrationSuperseded, true);
    assert.ok(byId.get('old').archivedAt);
    for (const id of ['busy', 'shown', 'new']) assert.equal(byId.get(id).archivedAt, undefined);
    assert.equal(sessions.length, 5);
    assert.equal(byId.get('parent')._orchestrationSummary, snapshot.summary);
    assert.equal(byId.get('new')._orchestrationBatchStatus.status, 'done');
    assert.equal(byId.get('new').orchestration.order, 0);
    calls.length = 0;
    assert.equal(apply(snapshot, runtime), false);
    assert.deepEqual(calls, []);
    state.activeId = 'parent';
    assert.equal(apply(snapshot, runtime), true);
    assert.deepEqual(calls, ['clear:shown', 'persist', 'renderList']);
});

test('投影：缺省摘要保留旧值；批次消失时清空状态，无归档不写盘', () => {
    const {apply, snapshot, runtime, calls, byId} = projectionFixture();
    apply(snapshot, runtime);
    calls.length = 0;
    const next = {...snapshot, batches: [], summary: null};
    assert.equal(apply(next, runtime), true);
    assert.deepEqual(calls, ['renderList']);
    assert.equal(byId.get('parent')._orchestrationSummary, snapshot.summary);
    assert.equal(byId.get('new')._orchestrationBatchStatus, null);
    assert.equal(apply(next, runtime), false);
    assert.deepEqual(calls, ['renderList']);
});

test('投影：同一轮多条旧会话共用时间戳，首条清理失败不打断后续归档', () => {
    const {apply, snapshot, runtime, calls, byId} = projectionFixture();
    apply(snapshot, {...runtime, activeId: () => '', isBusy: () => false});
    assert.deepEqual(calls, ['clear:old', 'clear:busy', 'clear:shown', 'persist', 'renderList']);
    assert.equal(byId.get('busy').archivedAt, byId.get('old').archivedAt);
    assert.equal(byId.get('shown').archivedAt, byId.get('old').archivedAt);
});
