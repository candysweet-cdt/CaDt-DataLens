// ai-session-hydration-controller.test.ts：补水任务 / LRU 访问表 / 两处定时器（B28）。
//
// 这批的核心是「同一件事只有一个所有者」：hydrateJobs 去重、hydratedAccess 排序、
// evictTimer 与 listRefreshTimer 的合并都在模块里；宿主只给活的保护来源与视图出口。
// 因此每条用例都同时看两半——「补水做了什么」与「表 / 定时器归谁」。
//
// 计时器用 node:test 的 mock timers；Promise 链用 tick() 手工推进。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionHydration} from '../../../src/ai/session/ai-session-hydration-controller.ts';

async function tick(rounds = 16) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

// over 按 any：用例覆盖的键（hydrateSessionsThrows/holdHydrate/hydrateOk/canStub/useDisk/
// activeId/current/isOpen/protectCurrent/各 forEach 名单/bgJobIds…）是 20+ 个可选开关，
// 真实 deps 只声明必填面，桩必须能塞任意键。
function makeEnv(over: any = {}) {
    const calls = {
        hydrate: [], hydrateSessions: [], persist: [], stub: [],
        renderList: 0, renderMessages: [], updateComposer: 0, stickBottom: [], prompt: [],
        flash: [], failure: [], dedupe: 0, sideChats: [], restore: [], order: [],
    };
    const sessions = over.sessions || [];
    const deps = {
        store: {
            hydrateSessions: async (targets) => {
                calls.hydrateSessions.push(targets);
                calls.order.push('hydrateSessions');
                if (over.hydrateSessionsThrows) throw new Error('batch-boom');
            },
            hydrateSession: async (session) => {
                calls.hydrate.push(session);
                if (over.holdHydrate) await over.holdHydrate;
                return over.hydrateOk !== false;
            },
            canStub: (session) => (over.canStub ? over.canStub(session) : true),
            stubSession: (session) => {
                calls.stub.push(session.id);
                session._stub = true;
                return true;
            },
            persist: (session) => { calls.persist.push(session.id); },
        },
        useDisk: () => over.useDisk !== false,
        sessions: {
            list: () => sessions,
            activeId: () => (over.activeId === undefined ? ((sessions[0] && sessions[0].id) || '') : over.activeId),
            current: () => (over.current === undefined ? null : over.current),
            isOpen: () => over.isOpen !== false,
        },
        protect: {
            current: () => over.protectCurrent || '',
            switchingTo: () => over.switchingTo || '',
            forEachStream: (cb) => (over.streamIds || []).forEach(cb),
            forEachStartingTurn: (cb) => (over.startingIds || []).forEach(cb),
            forEachCompacting: (cb) => (over.compactingIds || []).forEach(cb),
            forEachReloading: (cb) => (over.reloadingIds || []).forEach(cb),
            forEachSideChat: (cb) => (over.sideChatIds || []).forEach(cb),
            forEachApproval: (cb) => (over.approvals || []).forEach(cb),
            forEachPendingRequest: (cb) => (over.pendingRequestIds || []).forEach(cb),
            forEachPendingAsk: (cb) => (over.pendingAskIds || []).forEach(cb),
            bgJobSessionIds: () => over.bgJobIds || [],
            runningSubAgentCount: (id) => {
                if (over.subAgentThrows) throw new Error('not-ready');
                return (over.subAgentIds || []).includes(id) ? 1 : 0;
            },
        },
        ui: {
            renderList: () => { calls.renderList += 1; calls.order.push('renderList'); },
            renderMessages: (keep) => { calls.renderMessages.push(keep); calls.order.push('renderMessages'); },
            updateComposer: () => { calls.updateComposer += 1; },
            stickBottom: (value) => { calls.stickBottom.push(value); },
            refreshPromptEstimate: (force) => { calls.prompt.push(force); },
        },
        notify: {
            flash: (message, isError) => { calls.flash.push({message, isError: !!isError}); },
            failure: (title, detail, opts) => { calls.failure.push({title, detail, opts}); },
        },
        dedupeVirgins: () => { calls.dedupe += 1; calls.order.push('dedupe'); },
        notifySideChats: (id) => { calls.sideChats.push(id); },
        restoreAgentRuns: (session) => { calls.restore.push(session.id); },
    };
    return {mod: createAISessionHydration(deps), deps, calls, sessions};
}

const session = (id, extra = {}) => ({id, title: id, updatedAt: Number(String(id).replace(/\D/g, '')) || 0, ...extra});

// ── 补水去重 ───────────────────────────────────────────────────────────────

test('同一个会话并发只读一次：两次 ensureLoaded 拿到同一个 Promise', async () => {
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const s = session('s1', {_stub: true});
    const {mod, calls} = makeEnv({sessions: [s], holdHydrate: hold});
    const first = mod.ensureLoaded(s);
    const second = mod.ensureLoaded(s);
    assert.equal(first, second, '去重键是会话 id，第二次必须复用同一个任务');
    release();
    assert.equal(await first, true);
    assert.equal(calls.hydrate.length, 1);
});

test('补完释放任务：失败后可以重试（不是永久卡在 inflight）', async () => {
    const s = session('s1', {_stub: true});
    const env = makeEnv({sessions: [s], hydrateOk: false});
    assert.equal(await env.mod.ensureLoaded(s), false);
    assert.equal(env.calls.hydrate.length, 1);
    // 第二次：任务表已清，允许再读
    env.deps.store.hydrateSession = async () => { env.calls.hydrate.push(s); return true; };
    assert.equal(await env.mod.ensureLoaded(s), true);
    assert.equal(env.calls.hydrate.length, 2);
});

test('不是 stub 的会话不触发读取（已水合直接返回 true）', async () => {
    const s = session('s1');
    const {mod, calls} = makeEnv({sessions: [s]});
    assert.equal(await mod.ensureLoaded(s), true);
    assert.equal(calls.hydrate.length, 0);
});

test('旧对象完成时不补写磁盘：对象已不在内存表（被整表替换过）', async () => {
    const stale = session('s1', {_stub: true, _needsRewrite: true});
    const env = makeEnv({sessions: []}); // 表里没有它
    assert.equal(await env.mod.ensureLoaded(stale), true);
    assert.deepEqual(env.calls.persist, [], '补写会把别人其后写入的内容回滚');
});

test('对象仍在内存表时才补写 _needsRewrite 正文', async () => {
    const live = session('s1', {_stub: true, _needsRewrite: true});
    const env = makeEnv({sessions: [live]});
    assert.equal(await env.mod.ensureLoaded(live), true);
    assert.deepEqual(env.calls.persist, ['s1']);
});

test('补水成功后：通知支线、重建可续记录、记 LRU、排淘汰', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const s = session('s1', {_stub: true});
    const {mod, calls} = makeEnv({sessions: [s]});
    assert.equal(await mod.ensureLoaded(s), true);
    assert.deepEqual(calls.sideChats, ['s1']);
    assert.deepEqual(calls.restore, ['s1']);
    assert.equal(mod.protectedIds().has('s1'), false, '没被任何来源保护');
    // touch 生效：立刻淘汰时它不该是「最冷」的（水位未超，这里只验证访问表被写过）
    assert.ok(mod.accessOf('s1') > 0);
});

// ── 保护来源 ───────────────────────────────────────────────────────────────

test('保护来源全量聚合：前台 / 流 / 起轮 / 压缩 / 重读 / 支线 / 审批 / 信箱 / 作业 / 子代理', () => {
    const {mod} = makeEnv({
        protectCurrent: 'viewing',
        streamIds: ['stream'],
        startingIds: ['starting'],
        compactingIds: ['compacting'],
        reloadingIds: ['reloading'],
        sideChatIds: ['side'],
        approvals: [{session: {id: 'approval'}}],
        pendingRequestIds: ['request'],
        pendingAskIds: ['ask'],
        bgJobIds: ['job'],
        subAgentIds: ['agent'],
        sessions: [session('agent')],
    });
    const ids = mod.protectedIds();
    for (const id of ['viewing', 'stream', 'starting', 'compacting', 'reloading', 'side', 'approval', 'request', 'ask', 'job', 'agent']) {
        assert.equal(ids.has(id), true, id + ' 必须受保护');
    }
    assert.equal(ids.has('cold'), false);
});

test('子代理模块未就绪时按「不能淘汰」处理（判不出就多留内存）', () => {
    const {mod} = makeEnv({subAgentThrows: true, sessions: [session('s1')]});
    assert.equal(mod.protectedIds().has('s1'), true);
});

test('stub 会话不参与子代理保护判定（它没有正文可保）', () => {
    const {mod} = makeEnv({subAgentThrows: true, sessions: [session('s1', {_stub: true})]});
    assert.equal(mod.protectedIds().has('s1'), false);
});

// ── LRU 淘汰 ───────────────────────────────────────────────────────────────

test('LRU：超过 32 个水合会话时淘汰最久未访问的几个，并清访问表', () => {
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list});
    mod.evictNow();
    assert.deepEqual(calls.stub.sort(), ['s1', 's2'], '最旧的两个回退成占位');
    assert.equal(mod.accessOf('s1'), 0, '淘汰后访问记录一起删');
});

test('LRU：受保护会话永不淘汰，名额顺延给后面的冷会话', () => {
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list, protectCurrent: 's1', streamIds: ['s2'], reloadingIds: ['s3']});
    mod.evictNow();
    assert.deepEqual(calls.stub, ['s4', 's5'], '超额 2 条从最旧的未保护会话开始');
});

test('LRU：候选不足时宁可不凑数（保护占掉的名额不转嫁）', () => {
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({
        sessions: list,
        protectCurrent: 's1',
        streamIds: list.slice(1, -1).map(item => item.id),
    });
    mod.evictNow();
    assert.deepEqual(calls.stub, ['s34'], '只剩一个候选，超额 2 条也只淘汰 1 个');
});

test('LRU：canStub 为 false 的不动（写盘在途 / 读取失败）', () => {
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list, canStub: (s) => s.id !== 's1'});
    mod.evictNow();
    assert.deepEqual(calls.stub, ['s2', 's3'], '最旧的 s1 不可回退，超额 2 条顺延到 s2 / s3');
});

test('LRU：legacy 模式（不走磁盘）完全不淘汰', () => {
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list, useDisk: false});
    mod.evictNow();
    assert.deepEqual(calls.stub, []);
});

test('scheduleEvict：同一拍多次调用只跑一轮', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list});
    mod.scheduleEvict();
    mod.scheduleEvict();
    mod.scheduleEvict();
    assert.deepEqual(calls.stub, [], '还没到点');
    t.mock.timers.tick(0);
    await tick();
    assert.equal(calls.stub.length, 2, '只淘汰一轮，不是三轮');
});

// ── 列表刷新节流 ───────────────────────────────────────────────────────────

test('listRefresh：150ms 内多次补水只重绘一次', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const a = session('a', {_stub: true});
    const b = session('b', {_stub: true});
    const {mod, calls} = makeEnv({sessions: [a, b]});
    await mod.ensureLoaded(a);
    await mod.ensureLoaded(b);
    assert.equal(calls.renderList, 0, '攒着没画');
    t.mock.timers.tick(150);
    await tick();
    assert.equal(calls.renderList, 1, '两条补水合并成一次重绘');
});

// ── 启动补水 ───────────────────────────────────────────────────────────────

test('启动补水：当前会话优先，其余按活动时间取最近的，上限 8', async () => {
    const list = [];
    for (let i = 1; i <= 20; i += 1) list.push(session('s' + i, {_stub: true, updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list, activeId: 's3'});
    await mod.hydrateStartup();
    const targets = calls.hydrateSessions[0];
    assert.equal(targets[0].id, 's3', '当前会话排第一');
    assert.equal(targets.length, 8);
    assert.deepEqual(targets.map((s) => s.id).slice(0, 4), ['s3', 's20', 's19', 's18'], '其余按活动时间从新到旧');
});

test('启动完整加载当前大会话，其他大会话仍按需加载', async () => {
    const active = session('visible-big', {_stub: true, _historyBytes: 5 * 1024 * 1024});
    const background = session('background-big', {_stub: true, _msgCount: 161});
    const small = session('small', {_stub: true});
    const {mod, calls} = makeEnv({sessions: [background, small, active], activeId: active.id});
    await mod.hydrateStartup();
    assert.deepEqual(calls.hydrateSessions[0].map((item) => item.id), [active.id, small.id]);
});

test('启动补水：没有 stub 时不发 IPC', async () => {
    const {mod, calls} = makeEnv({sessions: [session('s1')]});
    await mod.hydrateStartup();
    assert.equal(calls.hydrateSessions.length, 0);
});

test('启动补水：读取失败点名单个会话并通知，顺序在重绘之后', async () => {
    const ok = session('s1', {_stub: true});
    const bad = session('s2', {_stub: true, _loadError: 'session-too-large: 270 MB'});
    const {mod, calls} = makeEnv({sessions: [ok, bad], activeId: 's1'});
    await mod.hydrateStartup();
    assert.equal(calls.flash.length, 1);
    assert.match(calls.flash[0].message, /部分会话读取失败/);
    assert.match(calls.flash[0].message, /s2/);
    assert.equal(calls.failure[0].opts.key, 'session-load');
    assert.ok(calls.order.indexOf('renderList') < calls.order.indexOf('dedupe'), '先画列表再去重');
});

test('启动补水：批量读取抛错时静默返回，不通知失败', async () => {
    const {mod, calls} = makeEnv({sessions: [session('s1', {_stub: true})], hydrateSessionsThrows: true});
    await mod.hydrateStartup();
    assert.equal(calls.flash.length, 0);
    assert.equal(calls.dedupe, 0, '没补成功就不做「空会话」判定');
});

test('启动补水：补完才重写 _needsRewrite，且只写仍在表里的对象', async () => {
    const live = session('s1', {_stub: true, _needsRewrite: true});
    // s2 只在 target 里、不在内存表：模拟 dedupeVirgins 已把它剔除
    const dead = session('s2', {_stub: true, _needsRewrite: true});
    const env = makeEnv({sessions: [live, dead]});
    env.mod.startupTargets(); // 保证两个都进 targets 的判定路径
    env.sessions.length = 1; // 剔除 s2 后再跑补水
    env.deps.sessions.list = () => [live];
    await env.mod.hydrateStartup();
    assert.deepEqual(env.calls.persist, ['s1'], '已剔除的对象不许整份重写（会让它下次读盘又复活）');
});

test('启动补水：子代理可续记录只重建不自动起轮', async () => {
    const a = session('a', {_stub: true});
    const b = session('b', {_stub: true});
    const {mod, calls} = makeEnv({sessions: [a, b]});
    await mod.hydrateStartup();
    assert.deepEqual(calls.restore.sort(), ['a', 'b']);
    assert.equal(await mod.ensureLoaded(a), true, 'ensureLoaded 之后不会自动起轮（没有 startTurn 端口）');
});

// ── 定时器归属 ─────────────────────────────────────────────────────────────

test('dispose：清掉两处定时器，之后不再重绘 / 淘汰', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const list = [];
    for (let i = 1; i <= 34; i += 1) list.push(session('s' + i, {updatedAt: i}));
    const {mod, calls} = makeEnv({sessions: list});
    mod.scheduleEvict();
    mod.scheduleListRefresh();
    mod.dispose();
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(calls.stub.length, 0, '淘汰定时器已清');
    assert.equal(calls.renderList, 0, '刷新定时器已清');
    mod.scheduleEvict();
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(calls.stub.length, 0, 'dispose 后不再排新任务');
});

// ── 接线守卫（B28）─────────────────────────────────────────────────────────

const PANEL = new URL('../../../src/ai/ai-panel.ts', import.meta.url);
const FACTORY = new URL('../../../src/ai/compose/session-factory.ts', import.meta.url);

test('B28 接线：面板不再持有补水 / 淘汰的任何一块状态', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = readFileSync(PANEL, 'utf8');
    for (const symbol of ['hydratedAccess', 'hydrateJobs', 'evictTimer', 'listRefreshTimer', 'evictProtectedIds']) {
        assert.ok(!new RegExp('\\b' + symbol + '\\b').test(panel),
            symbol + ' 仍在面板里：补水/淘汰状态必须只由 controller 持有');
    }
    assert.match(panel, /createAISessionHydration\(\{/, '面板必须装配补水控制器');
    assert.match(panel, /return hydration\.hydrateStartup\(\);/, '启动补水只许转发');
    assert.match(panel, /return hydration\.ensureLoaded\(session\);/, '按需补水只许转发');
    assert.match(panel, /hydration\.touch\(id\);/, 'LRU 访问记录走控制器');
    assert.match(panel, /hydration\.scheduleEvict\(\);/, '淘汰调度走控制器');
    assert.match(panel, /hydration\.dispose\(\)/, '退出时必须清两处定时器');
});

test('B28 接线：session-factory 交还淘汰 / 刷新 / 启动目标三处实现', async () => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync(FACTORY, 'utf8');
    for (const fn of ['evictColdSessions', 'scheduleSessionListRefresh', 'startupHydrateTargets']) {
        assert.ok(!new RegExp(fn).test(src), fn + ' 应已随所有权迁进 hydration controller');
    }
    // persist 端口只剩落盘出口：三个读写器 + 两个已失去读者的容器引用都消失
    assert.ok(!/hydratedAccess:/.test(src), 'ports.persist.hydratedAccess 必须删掉');
    assert.ok(!/refreshTimer:/.test(src), 'ports.persist.refreshTimer 必须删掉');
    assert.ok(!/evictProtectedIds:/.test(src), 'ports.persist.evictProtectedIds 必须删掉');
});

test('含媒体的后台会话保持占位，当前会话照常恢复', () => {
    const a = session('active', {_stub:true, _hasMedia:true});
    const b = session('other', {_stub:true, _hasMedia:true});
    const {mod} = makeEnv({sessions:[a,b],activeId:a.id});
    assert.deepEqual(mod.startupTargets(),[a]);
});

test('当前和正切入的会话即使超出字节预算也不能被回退', () => {
    const sessions = ['a','b'].map(id => session(id,{messages:[{videos:[{data:{length:60<<20}}]}]}));
    const {mod, calls} = makeEnv({sessions,protectCurrent:'a',switchingTo:'b'});
    mod.evictNow();
    assert.deepEqual(calls.stub, []);
});

test('轻量会话超过启动预读数仍保留，工具参数和归档占用增长时才淘汰冷会话', () => {
    const list = Array.from({length: 20}, (_, i) => session('s' + i, {updatedAt:i+1, messages:[]}));
    const {mod, calls} = makeEnv({sessions:list, streamIds:['s0'], protectCurrent:'s19'});
    mod.evictNow();
    assert.deepEqual(calls.stub, []);
    Object.assign(list[0], {messages:[{toolCalls:[{arguments:{length:30 << 20}}]}]});
    Object.assign(list[1], {archived:[{attachments:[{content:{length:20 << 20}}]}]});
    mod.evictNow();
    assert.deepEqual(calls.stub, ['s1']);
});

test('启动批量补水尚未结束时已读完的会话不会被提前回收', async () => {
    const a = session('a', {_stub:true});
    const {mod, deps, calls} = makeEnv({sessions:[a]});
    deps.store.hydrateSessions = async () => {
        Object.assign(a, {_stub:false, messages:[{images:[{data:{length:100 << 20}}]}]});
        mod.evictNow();
    };
    await mod.hydrateStartup();
    assert.deepEqual(calls.stub, []);
    mod.evictNow();
    assert.deepEqual(calls.stub, ['a']);
    mod.dispose();
});
