// ai-turn-start.test.mjs：一次「起轮」的编排（TE4 迁出后新家）。
//
// 锁五条不变量：
//   ① 空输入 / 会话已删 / 被取消 / 懒加载失败 / 门禁不过 —— 五种早退都不写消息；
//   ② 取消令牌每个 await 之后复查：拿完租约才发现被取消，必须还租约；
//   ③ 租约的四条早退（拿不到 / 会话被删 / 重读失败 / 忙复查）都要还锁；
//   ④ 成功路径：先落用户消息 + 占位 assistant，再注册流，最后才发第一轮请求；
//   ⑤ onStarted 在发请求之前回调（UI 清输入框与「消息已发出」的先后）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAITurnStart} from '../../../src/ai/turn/ai-turn-start.ts';

function makeWorld(overrides = {}) {
    const calls = {released: [], persisted: 0, rounds: [], attached: [], notes: [], ui: []};
    const session = {id: 's1', messages: [], round: 0, planMode: false, workspace: 'D:/w', _stub: false, _logCreated: true, _logStat: null};
    const stream = {sessionId: 's1', assistant: null, stopped: false, leaseHeld: true, baseRound: 1, roundNo: 0};
    const deps = {
        // R5：模型解析改由模块内纯函数完成（resolveSessionModelRef / sessionContextWindow），
        // 所以配置里必须有可解析的账号与条目，否则会走 no_profile 早退。
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{id: 'pa', models: [{id: 'ma', model: 'm1', contextWindow: 100000}]}],
        }),
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => ({acquired: true, stat: {exists: true}}),
            AISessionLeaseRelease: async () => {},
        },
        sessionById: () => session,
        sessionsPending: () => false,
        // R5-3：同域读口收成端口（租约 / 磁盘存取 / 生命周期 / 标题 / 流表）。
        lease: {
            busy: () => false,
            ownerLabel: () => 'owner',
            releaseNow: async (id) => { calls.released.push(id); },
            releaseTurn: () => {},
        },
        store: {
            ready: () => true,
            whenIdle: async () => ({ok: true}),
            persist: async () => {},
            sameLogStat: () => true,
            reload: async () => true,
            reloading: () => false,
            ensureLoaded: async () => true,
        },
        lifecycle: {aiStart: null, markStarted: () => true, run: async () => {}},
        title: {fromText: () => {}, auto: () => {}},
        streams: {
            get: () => null,
            attach: (next) => {
                Object.assign(stream, next);
                calls.attached.push(stream);
                return stream;
            },
        },
        startingTurnTokenOf: () => 'tok-1',
        configForProfile: () => ({}),
        pinSessionModel: () => { calls.pinned = true; },
        imageLimits: () => ({maxImagesPerMessage: 5, maxImageBase64: 1e9, maxTotalBase64: 1e9}),
        checkRequestBudget: () => ({ok: true}),
        assembleSystemContext: async () => ({text: 'SYS', meta: null, turnBlock: ''}),
        toolsForScope: () => [],
        toolsTokenEstimate: () => 0,
        getBuildAnchor: () => null,
        newAssistantMessage: () => ({role: 'assistant', content: '', status: 'streaming'}),
        normalizeAppMessage: (x) => x,
        snapshotFromAttachments: () => [],
        foldNoticesBeforeTurn: () => {},
        clearSessionUnread: () => {},
        flushModelSwitchNote: () => {},
        changesSnapshot: () => null,
        persistSessions: () => { calls.persisted += 1; },
        queueLogSave: () => {},
        // R5-2：8 个渲染回调收成一个事件出口，测试只记事件序列。
        ui: {notify: (event) => calls.ui.push(event)},
        flash: (t) => calls.notes.push(t),
        noteForSession: () => {},
        isOpen: () => true,
        currentSession: () => session,
        windowWorkspacePath: () => 'D:/w',
        startRound: (s) => calls.rounds.push(s),
        promptSvc: {remember: () => {}},
        cognitionMod: {prefetchTurnCache: async () => {}},
        systemCtxMod: {turnContextBundle: () => ({text: ''})},
        orchestration: null,
        pendingEdit: () => null,
        clearPendingEdit: () => { calls.clearedPendingEdit = true; },
        isMultiWorkspace: () => false,
        buildApiMessages: () => [{role: 'system', content: 'SYS'}],
        ...overrides,
    };
    return {turnStart: createAITurnStart(deps), deps, calls, session, stream};
}

test('空输入 → empty，且不写任何消息', async () => {
    const w = makeWorld();
    const r = await w.turnStart.startSessionTurnInner(w.session, '   ', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'empty'});
    assert.equal(w.session.messages.length, 0);
});

test('会话已被删除 → session_deleted', async () => {
    const w = makeWorld({sessionById: () => null});
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'session_deleted'});
});

test('取消令牌不匹配 → cancelled，不发请求', async () => {
    const w = makeWorld({startingTurnTokenOf: () => 'tok-OTHER'});
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'cancelled'});
    assert.equal(w.calls.rounds.length, 0);
    assert.equal(w.session.messages.length, 0);
});

test('懒加载失败 → load_failed，不写消息', async () => {
    const w = makeWorld({ensureSessionLoaded: async () => false});
    w.session._stub = true;
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'load_failed'});
    assert.equal(w.session.messages.length, 0);
});

test('拿完租约才发现被取消 → 还租约并返回 cancelled（不能把锁带走）', async () => {
    let token = 'tok-1';
    const w = makeWorld({
        startingTurnTokenOf: () => token,
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => {
                token = 'tok-NEW'; // 拿锁期间被新一轮顶替
                return {acquired: true, stat: {exists: true}};
            },
            AISessionLeaseRelease: async () => {},
        },
    });
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'cancelled'});
    assert.deepEqual(w.calls.released, ['s1'], '被取消必须把刚拿到的租约还回去');
    assert.equal(w.session.messages.length, 0);
});

test('租约被别的窗口占用 → other_window，且不落消息', async () => {
    const w = makeWorld({
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => ({acquired: false, busy: true, owner: 'w2'}),
            AISessionLeaseRelease: async () => {},
        },
    });
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'other_window');
    assert.equal(r.owner, 'w2');
    assert.equal(w.session.messages.length, 0);
});

test('成功路径：先落用户消息 + 占位，再注册流，最后发首轮请求', async () => {
    const order = [];
    const w = makeWorld();
    w.deps.persistSessions = () => { order.push('persist'); w.calls.persisted += 1; };
    w.deps.streams.attach = (next) => {
        order.push('attach');
        Object.assign(w.stream, next);
        w.calls.attached.push(w.stream);
        return w.stream;
    };
    w.deps.startRound = (s) => order.push('startRound');
    w.deps.streams.get = () => w.stream;

    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {}, 'tok-1');
    assert.equal(r.ok, true);
    // 顺序：注册流 → 落盘（用户消息 + 占位）→ 发首轮
    assert.deepEqual(order, ['attach', 'persist', 'startRound']);
    const roles = w.session.messages.map((m) => m.role);
    assert.deepEqual(roles, ['user', 'assistant'], '用户消息 + 占位 assistant');
    assert.equal(w.session.messages[0].content, '你好');
    assert.equal(w.session.round, 1, '回合号自增');
    assert.equal(w.calls.pinned, true, '非回落值要把模型 pin 到会话');
});

test('onStarted 在发请求之前回调（清输入框早于「已发出」）', async () => {
    const order = [];
    const w = makeWorld();
    w.deps.startRound = () => order.push('startRound');
    // 流已注册（否则会走「被顶替」早退，不发首轮）
    w.deps.streams.get = () => w.stream;
    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {onStarted: () => order.push('onStarted')}, 'tok-1');
    assert.equal(r.ok, true);
    assert.deepEqual(order, ['onStarted', 'startRound']);
});

// R5：视频能力判定与模型解析改成模块内纯函数（modelVideoInputEnabled /
// resolveSessionModelRef）。这条锁住「协议 + 模态位」的单一判定仍生效——
// 放错一处就会出现「用户附件放行、read_video 拦截」的双口径。
test('R5：条目声明不支持视频 → video_protocol，且不写消息', async () => {
    const w = makeWorld({
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{
                id: 'pa', provider: 'openai',
                models: [{id: 'ma', model: 'm1', contextWindow: 100000, modalities: {video: false}}],
            }],
        }),
    });
    const r = await w.turnStart.startSessionTurnInner(
        w.session, '看看这个', {attachments: {videos: [{data: 'AAAA', mime: 'video/mp4'}]}}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'video_protocol'});
    assert.equal(w.session.messages.length, 0);
});

test('R5：非 openai 账号即使条目允许也不发视频（传输层会拒）', async () => {
    const w = makeWorld({
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{id: 'pa', provider: 'anthropic', models: [{id: 'ma', model: 'm1', contextWindow: 100000}]}],
        }),
    });
    const r = await w.turnStart.startSessionTurnInner(
        w.session, '看看这个', {attachments: {videos: [{data: 'AAAA', mime: 'video/mp4'}]}}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'video_protocol'});
});


// R5-2：UI 影响收成事件出口。起轮有两条渲染分支（preserveScroll 与否），
// 这两条以前各调一次不同的渲染函数，现在体现为两个事件——语义必须保持原样：
// 后台唤醒不抢滚动位置（keepScroll=true），用户自己发消息则先贴底再重建。
test('R5-2：preserveScroll 走 keepScroll 渲染；默认路径先贴底再重建', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    w.deps.startRound = () => {};
    await w.turnStart.startSessionTurnInner(w.session, '后台唤醒', {preserveScroll: true}, 'tok-1');
    const keep = w.calls.ui.filter((e) => e.type === 'messages-dirty');
    assert.ok(keep.length > 0 && keep.every((e) => e.keepScroll === true), '后台唤醒不得抢滚动位置');
    assert.equal(w.calls.ui.some((e) => e.type === 'stick-bottom'), false, '后台唤醒不贴底');

    const w2 = makeWorld();
    w2.deps.streams.get = () => w2.stream;
    w2.deps.startRound = () => {};
    await w2.turnStart.startSessionTurnInner(w2.session, '手动发送', {}, 'tok-1');
    assert.ok(w2.calls.ui.some((e) => e.type === 'stick-bottom'), '手动发送要先贴底');
    assert.ok(w2.calls.ui.some((e) => e.type === 'messages-dirty' && !e.keepScroll), '随后重建消息区');
    assert.ok(w2.calls.ui.some((e) => e.type === 'session-list-dirty'), '会话列表立刻出现生成中标记');
});

// R5-3：租约忙判定必须真的拦住（含「压缩准备中」这种伪忙），且不写任何消息。
test('R5-3：会话忙 → busy，且不写消息', async () => {
    const w = makeWorld();
    w.deps.lease.busy = () => true;
    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {}, 'tok-1');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'busy');
    assert.equal(w.session.messages.length, 0, '被门禁拦下时不能落消息');
});
