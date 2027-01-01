// ai-session-create-command.test.ts —— 新建会话命令的行为测试。
//
// 架构评估提交 2 第二步：这是面板里最大的一条公开方法（109 行），
// 原来零测试。两支路的差别与三条安全语义都只写在注释里，搬出来才第一次可以真跑：
// ① focus 抢占面板，返回 `sent`；后台不动面板，返回 `turn`；
// ② 权限档只许更严（显式更宽必须抛错；复用空会话时无条件覆盖档位）；
// ③ 新会话落在**调用方的仓库**（baseSession 透传给建会话入口），不是视图根；
// ④ model 省略时继承调用方，且后台场景不许读 currentSession。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionCreateCommand} from '../../../src/ai/session/ai-session-create-command.ts';
import {createSessionAppActions} from '../../../src/ai/session/ai-session-app-actions.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {scopedReasoning} from '../../../src/ai/core/ai-session-reasoning.ts';

function makeEnv(over: any = {}) {
    const calls = [];
    const sessions = [];
    const state = {activeId: ''};
    const byId = new Map();
    // 桩只实现本模块用到的端口方法。
    const deps: any = {
        ui: {
            renderSessionList: () => calls.push('renderList'),
            renderModelChip: () => calls.push('renderModelChip'),
            updateContextCount: () => calls.push('updateContextCount'),
        },
        sessionList: () => sessions,
        currentSession: () => byId.get(state.activeId) || null,
        sessionById: (id) => byId.get(id) || null,
        scopeOf: (s) => (s && s.scope) || 'read',
        pickModel: (raw) => (raw === 'bad' ? (() => { throw new Error('model="bad" 不在候选清单里'); })() : {account: {id: 'picked'}, entry: {id: 'm-picked', model: 'picked-model'}}),
        modelRefOf: (s) => (s && s._ref) || null,
        workspaceKeyOf: (s) => String((s && s.workspace) || '').toLowerCase(),
        resolveGroupName: (value, existing) => {
            const raw = String(value == null ? '' : value).trim();
            if (!raw) return '';
            const hit = existing.find((name) => name.toLowerCase() === raw.toLowerCase());
            return hit || raw;
        },
        writeTitle: (s, title) => { calls.push('writeTitle:' + title); s.title = title; },
        persist: () => calls.push('persist'),
        // B37：权限档唯一写口的替身（写 + 落盘由模块负责，这里只记录调用）
        writeScope: (s, scope) => { calls.push('writeScope:' + scope); s.scope = scope; return true; },
        pinModel: (s, account, entry) => { calls.push('pinModel:' + entry.id); s._ref = {account, entry}; },
        modelLabel: (account, entry) => (entry && entry.model) || '',
        openPanel: () => calls.push('openPanel'),
        newSession: () => {
            calls.push('newSession');
            // 模仿宿主：新建或复用当前空会话
            const s = byId.get('new');
            if (s) { state.activeId = 'new'; return; }
            const created = {id: 'new', title: '新会话', scope: 'edit', messages: []};
            sessions.push(created);
            byId.set('new', created);
            state.activeId = 'new';
        },
        sendFromComposer: async (message) => { calls.push('send:' + message); return true; },
        createSession: (title, opts, base) => {
            calls.push('create:' + JSON.stringify({title: !!title, scope: opts.scope, group: opts.group, model: !!opts.model, base: base && base.id}));
            const s = {id: 'bg', title: title || '后台会话', scope: opts.scope, group: opts.group, workspace: base && base.workspace, _ref: opts.model};
            return s;
        },
        registerSession: (s) => { calls.push('register:' + s.id); sessions.push(s); byId.set(s.id, s); },
        startTurn: async (s, message) => { calls.push('startTurn:' + s.id + ':' + message); return {ok: true}; },
        focusReady: () => true,
        backgroundReady: () => true,
        ...over,
    };
    return {deps, calls, sessions, byId, state};
}

function seed(env, list, activeId) {
    for (const s of list) {
        env.sessions.push(s);
        env.byId.set(s.id, s);
    }
    env.state.activeId = activeId || '';
    return env;
}

test('reasoning：前后台首条消息前绑定调用方模型，不合法时无副作用', async () => {
    for (const focus of [true, false]) {
        const ref = {account: {id: 'a', provider: 'anthropic'}, entry: {id: 'm', model: 'test'}};
        const env = seed(makeEnv(), [{id: 'base', _ref: ref}, {id: 'new', reasoningOverride: {level: 'low'}}], 'new');
        const check = s => assert.deepEqual(s.reasoningOverride, {profileId: 'a', modelId: 'm', level: 'high'});
        env.deps.startTurn = async s => { check(s); return {ok: true}; };
        env.deps.sendFromComposer = async () => { check(env.deps.currentSession()); return true; };
        const mod = createAISessionCreateCommand(env.deps);
        const opts = {focus, callerSessionId: 'base', message: '开始'};
        await assert.rejects(mod.createSession({...opts, reasoning: 'on'}), /可选/);
        assert.deepEqual(env.calls, []);
        const result = await mod.createSession({...opts, reasoning: 'high'});
        assert.equal(result.reasoning, 'high');
        assert.equal(env.byId.get('base').reasoningOverride, undefined);
        if (focus) {
            await mod.createSession({focus});
            assert.equal(env.deps.currentSession().reasoningOverride, undefined);
        }
    }
});

test('ai_new_session：两条路径都在落盘和首轮前应用窗口与思考强度，只改目标会话', async () => {
    for (const focus of [false, true]) {
        const account = {id: 'a', provider: 'anthropic'};
        const entry = Object.freeze({id: 'm', model: 'test', contextWindow: 1048576, outputWindow: 32768});
        const caller = {id: 'caller', ctxLimit: 524288, _ref: {account, entry}};
        const env = seed(makeEnv(), [caller, {id: 'new', ctxLimit: 65536}], 'new');
        const events: string[] = [];
        const check = (session) => {
            assert.equal(session.ctxLimit, 262144);
            assert.equal(scopedReasoning(session, account, entry, null, true).thinkingBudget, 16000);
        };
        env.deps.persist = () => {
            const target = env.byId.get(focus ? 'new' : 'bg');
            check(normalizeSession(buildSessionMeta(target)));
            events.push('persist');
        };
        env.deps.sendFromComposer = async () => { check(env.deps.currentSession()); events.push('send'); return true; };
        env.deps.startTurn = async s => { check(s); events.push('start'); return {ok: true}; };
        const bridgeNewSession = createAISessionCreateCommand(env.deps).createSession;
        const actions = createSessionAppActions({aiPanel: () => ({bridgeNewSession})});
        const result: any = await actions.ai_new_session({
            contextWindow: '256K', reasoning: 'high', focus, message: '开始',
        }, {callerSessionId: 'caller'});
        assert.deepEqual(events, ['persist', focus ? 'send' : 'start']);
        assert.equal(result.created.contextWindow, 262144);
        assert.equal(result.created.reasoning, 'high');
        assert.match(result.note, /上下文窗口：262144 tokens/);
        assert.match(result.note, /思考：high/);
        assert.equal(caller.ctxLimit, 524288);
        assert.equal(env.calls.includes('renderModelChip'), focus);
        assert.equal(env.calls.includes('updateContextCount'), focus);
        if (!focus) assert.equal(env.deps.currentSession().ctxLimit, 65536);
    }
});

test('contextWindow：按显式目标模型限制生效值，回执不夸大窗口', async () => {
    const ref = {account: {id: 'a'}, entry: {id: 'm', model: 'small', contextWindow: 64000}};
    const env = makeEnv({pickModel: () => ref});
    const mod = createAISessionCreateCommand(env.deps);
    const result = await mod.createSession({model: 'small', contextWindow: '1M'});
    assert.equal(env.byId.get('bg').ctxLimit, 1048576);
    assert.equal(result.contextWindow, 64000);
    assert.equal(ref.entry.contextWindow, 64000);
});

test('contextWindow：复用空会话时可单独指定或用 0 清除，省略沿用原行为', async () => {
    const session = {id: 'new', ctxLimit: 32768};
    const env = seed(makeEnv(), [session], 'new');
    const mod = createAISessionCreateCommand(env.deps);
    const empty = await mod.createSession({focus: true});
    assert.equal(Object.hasOwn(empty, 'contextWindow'), false);
    assert.equal(session.ctxLimit, 32768);
    assert.equal((await mod.createSession({focus: true, contextWindow: 65536})).contextWindow, 65536);
    assert.equal(session.ctxLimit, 65536);
    assert.equal((await mod.createSession({focus: true, contextWindow: 0})).contextWindow, 128000);
    assert.equal(session.ctxLimit, 0);
    assert.equal(env.calls.filter(c => c === 'persist').length, 2);
});

test('contextWindow：输入不合法时不切面板、不创建、不发消息', async () => {
    for (const focus of [false, true]) {
        const env = seed(makeEnv(), [{id: 'new', ctxLimit: 32768}], 'new');
        const mod = createAISessionCreateCommand(env.deps);
        for (const contextWindow of [null, true, ['64K'], '', 'bad', -1, 2047, 8388609, '9M', Infinity]) {
            await assert.rejects(mod.createSession({focus, contextWindow, message: '开始'}), /contextWindow/);
        }
        assert.deepEqual(env.calls, []);
        assert.equal(env.deps.currentSession().ctxLimit, 32768);
    }
});

// ---------- ① 两支路 ----------

test('focus：打开面板 → 新建 → 走输入区发送，返回 sent 而不是 turn', async () => {
    const env = seed(makeEnv(), [{id: 'old', title: '旧会话', scope: 'edit', workspace: 'D:/ws'}], 'old');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true, message: '开工'});
    assert.equal(out.id, 'new');
    assert.equal(out.sent, true);
    assert.equal('turn' in out, false, 'focus 路径不给 turn');
    assert.ok(env.calls.includes('openPanel'));
    assert.ok(env.calls.includes('send:开工'));
});

test('focus：没给 message 时 sent 为 null（不是 false）', async () => {
    const env = seed(makeEnv(), [{id: 'old', scope: 'edit'}], 'old');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true});
    assert.equal(out.sent, null);
});

test('focus：submitText 返回 false（busy / no_profile）如实带出 sent=false', async () => {
    const env = seed(makeEnv({sendFromComposer: async () => false}), [{id: 'old', scope: 'edit'}], 'old');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true, message: 'x'});
    assert.equal(out.sent, false, '不能因为没抛错就报「已发送」');
});

test('后台：不动面板，登记 + 落盘 + 起轮，返回 turn', async () => {
    const env = seed(makeEnv(), [{id: 'caller', scope: 'edit', workspace: 'D:/ws'}], 'other');
    const mod = createAISessionCreateCommand(env.deps);
    const out: any = await mod.createSession({message: '后台干活', callerSessionId: 'caller'});
    assert.equal(out.id, 'bg');
    assert.deepEqual(out.turn, {ok: true, reason: ''});
    assert.equal(env.calls.includes('openPanel'), false, '后台不许打开面板');
    assert.deepEqual(env.calls.filter((c) => c.startsWith('register:') || c === 'persist'), ['register:bg', 'persist']);
    assert.ok(env.calls.includes('startTurn:bg:后台干活'));
});

test('后台：没有 message 时不发起轮，返回体也没有 turn', async () => {
    const env = makeEnv();
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({title: '空壳'});
    assert.equal(out.id, 'bg');
    assert.equal('turn' in out, false);
    assert.equal(env.calls.some((c) => c.startsWith('startTurn:')), false);
});

test('桥缺失时各自报错，且不产生副作用', async () => {
    const f = makeEnv({focusReady: () => false});
    await assert.rejects(() => createAISessionCreateCommand(f.deps).createSession({focus: true}), /会话桥不可用/);
    assert.deepEqual(f.calls, []);

    const b = makeEnv({backgroundReady: () => false});
    await assert.rejects(() => createAISessionCreateCommand(b.deps).createSession({}), /会话桥不可用/);
    assert.deepEqual(b.calls, []);
});

// ---------- ② 权限只许更严 ----------

test('显式 scope 更宽 → 抛错（read 调用方不能开 full 会话）', async () => {
    const env = seed(makeEnv(), [{id: 'caller', scope: 'read'}], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    await assert.rejects(() => mod.createSession({callerSessionId: 'caller', scope: 'full'}),
        /当前会话是「read」档，新会话不能更宽/);
    assert.deepEqual(env.calls, [], '拒绝时不许建会话');
});

test('显式 scope 更严 → 放行；非法档位 → 报可选清单', async () => {
    const env = seed(makeEnv(), [{id: 'caller', scope: 'auto'}], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({callerSessionId: 'caller', scope: 'read'});
    assert.equal(out.scope, 'read');
    await assert.rejects(() => mod.createSession({callerSessionId: 'caller', scope: 'root'}),
        /不是合法权限档。可选：read \/ edit \/ auto \/ full/);
});

test('复用空会话：省略 scope 也把档位对齐调用方（不能留更宽）', async () => {
    // newSession 复用一个 full 档的空会话，而调用方是 read —— 必须覆盖成 read
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'read'},
        {id: 'new', title: '新会话', scope: 'full', messages: []},
    ], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true, callerSessionId: 'caller'});
    assert.equal(out.scope, 'read');
    assert.equal(env.byId.get('new').scope, 'read', '复用空会话的档位被覆盖');
    assert.ok(env.calls.includes('persist'));
});

// ---------- ③ 新会话落在调用方的仓库 ----------

test('后台：baseSession 透传给建会话入口（不是视图根）', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/caller-repo'},
        {id: 'view', scope: 'edit', workspace: 'D:/view-repo'},
    ], 'view');
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({callerSessionId: 'caller'});
    const create = env.calls.find((c) => c.startsWith('create:'));
    assert.match(create, /"base":"caller"/, '用调用方会话补根');
    assert.equal(env.byId.get('bg').workspace, 'D:/caller-repo', '新会话落在 caller 仓库');
});

test('后台：caller 失效时回退当前查看的会话', async () => {
    const env = seed(makeEnv(), [{id: 'view', scope: 'edit', workspace: 'D:/view-repo'}], 'view');
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({callerSessionId: '已删'});
    assert.match(env.calls.find((c) => c.startsWith('create:')), /"base":"view"/);
});

// ---------- ④ 模型继承 ----------

test('model 省略且调用方在后台 → 无条件 pin 调用方的模型', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', _ref: {account: {id: 'p1'}, entry: {id: 'm-caller', model: 'caller-model'}}},
        {id: 'view', scope: 'edit', _ref: {account: {id: 'p2'}, entry: {id: 'm-view', model: 'view-model'}}},
    ], 'view');
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({focus: true, callerSessionId: 'caller'});
    assert.ok(env.calls.includes('pinModel:m-caller'), 'pin 的是调用方的模型，不是视图的');
});

test('model 显式 → 走白名单校验，非法值直接抛错', async () => {
    const env = seed(makeEnv(), [{id: 'old', scope: 'edit'}], 'old');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true, model: 'ok'});
    assert.deepEqual(out.model, {model: 'picked-model', label: 'picked-model'});
    await assert.rejects(() => mod.createSession({focus: true, model: 'bad'}), /不在候选清单里/);
});

test('focus：model 省略且调用方就是当前会话 → 不 pin（newSession 已按当前模型 pin）', async () => {
    const env = seed(makeEnv(), [{id: 'old', scope: 'edit', _ref: {account: {id: 'p'}, entry: {id: 'm'}}}], 'old');
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({focus: true});
    assert.equal(env.calls.some((c) => c.startsWith('pinModel:')), false);
});

// ---------- 分组归一 ----------

test('分组：显式值归一到调用方工作区已有组名（baseSession 自己的组也算候选）', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/ws', group: '前端'},
        {id: 'other', scope: 'edit', workspace: 'D:/ws', group: '后端'},
        {id: 'far', scope: 'edit', workspace: 'D:/other-repo', group: '别的组'},
    ], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({callerSessionId: 'caller', group: '前端'});
    assert.equal(out.group, '前端');
    // 原实现不排除 baseSession 自己：调用方的分组也在候选里
    const out2 = await mod.createSession({callerSessionId: 'caller', group: '后端'});
    assert.equal(out2.group, '后端', '同工作区其它组名归一');
});

test('分组：省略时不覆盖（复用的空会话可能已归类）', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/ws'},
        {id: 'new', scope: 'edit', messages: [], group: '用户归的类'},
    ], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    const out = await mod.createSession({focus: true, callerSessionId: 'caller'});
    assert.equal(out.group, '用户归的类', '没传 group 就不动');
});

test('focus：什么都没变时不白落盘', async () => {
    const env = seed(makeEnv(), [
        {id: 'caller', scope: 'edit', workspace: 'D:/ws'},
        {id: 'new', title: '新会话', scope: 'edit', messages: []},
    ], 'caller');
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({focus: true, callerSessionId: 'caller'});
    assert.equal(env.calls.includes('persist'), false, 'title/scope/model/group 都没变，不落盘');
});

// ---------- 跨会话来源标记（渲染层据此在气泡上方画标签） ----------

test('focus：消息来自另一个会话 → 传 crossSession（发送方 id + 标题）', async () => {
    const env = seed(makeEnv(), [{id: 'caller', title: '调用方', scope: 'edit', workspace: 'D:/ws'}], 'caller');
    const extra: any[] = [];
    env.deps.sendFromComposer = async (message, opts) => { extra.push(opts); return true; };
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({focus: true, callerSessionId: 'caller', message: '继续'});
    assert.deepEqual(extra, [{crossSession: {fromSessionId: 'caller', fromSessionTitle: '调用方'}}]);
});

test('focus：复用调用方自己的空会话 → 不带 crossSession（不是「另一个会话」）', async () => {
    // newSession 复用 caller 这条空会话，消息其实落在原会话里，标成「从别处发来」是错的
    const env = seed(makeEnv(), [{id: 'caller', title: '空会话', scope: 'edit', messages: []}], 'caller');
    const extra: any[] = [];
    env.deps.sendFromComposer = async (message, opts) => { extra.push(opts); return true; };
    env.deps.newSession = () => { env.calls.push('newSession'); }; // 什么都不建，currentSession 仍是 caller
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({focus: true, callerSessionId: 'caller', message: '你好'});
    assert.deepEqual(extra, [undefined]);
});

test('后台：起轮时带 crossSession（新会话 ← 调用方会话）', async () => {
    const env = seed(makeEnv(), [{id: 'caller', title: '调用方', scope: 'edit', workspace: 'D:/ws'}], 'other');
    const extra: any[] = [];
    env.deps.startTurn = async (s, message, opts) => { extra.push(opts); return {ok: true}; };
    const mod = createAISessionCreateCommand(env.deps);
    await mod.createSession({callerSessionId: 'caller', message: '后台干活'});
    assert.deepEqual(extra, [{crossSession: {fromSessionId: 'caller', fromSessionTitle: '调用方'}}]);
});
