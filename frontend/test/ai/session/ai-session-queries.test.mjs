// ai-session-queries.test.mjs —— 三个只读查询的行为测试（2026-12-03 从 ai-panel.ts 搬出时补）。
//
// 这三组断言直接对着拆分最容易改坏的语义（原实现埋在 90 行闭包里，无任何测试）：
//   ① caller / active 是两个不同概念——后台会话调用时 caller 才是自己；
//   ② 简表的容量与顺序：身份会话必含 → 运行中补齐 → 上限 22；全量列表不缩水；
//   ③ 工作区聚合：按路径规则去重 → 按最近更新排序 → 上限 8，current / active 各自标记。
// 另加一条状态判定：streaming / compacting / idle 的三段顺序与「不可起轮算忙」兜底。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    AI_BRIEF_RUNNING_LIMIT, AI_BRIEF_TOTAL_LIMIT, AI_WORKSPACES_LIMIT, createAISessionQueries,
} from '../../../src/ai/session/ai-session-queries.ts';

/** 造一个会话 + 一套 deps；over 覆盖任意字段。 */
function makeEnv({sessions = [], activeId = '', currentId = '', busy = {}, windowPath = 'D:/ws', config = {}, models = {}, mode = 'dock'} = {}) {
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const cfg = {
        activeProfileId: 'acc-1',
        activeModelId: 'm-1',
        profiles: [{id: 'acc-1', name: '账号一', provider: 'deepseek', apiKey: 'sk-secret', extraHeaders: {authorization: 'Bearer x'},
            models: [{id: 'm-1', model: 'deepseek-chat', apiKey: 'sk-model-secret'}]}],
        memoryMode: 'app',
        preferences: ['a', 'b'],
        ...config,
    };
    const deps = {
        sessionList: () => sessions,
        activeSessionId: () => activeId,
        currentSession: () => byId.get(currentId) || null,
        sessionById: (id) => byId.get(id) || null,
        streaming: (id) => !!busy[id]?.streaming,
        compacting: (id) => !!busy[id]?.compacting,
        canStartTurn: (id) => {
            if (busy[id]?.throws) throw new Error('probe failed');
            return !busy[id]?.cannotStart;
        },        messageCount: (s) => (s.messages || []).length,
        workspacePathOf: (s) => (s && s.workspace) || '',
        windowWorkspace: () => windowPath,
        view: {
            open: () => true,
            mode: () => mode,
            scopeOf: (s) => (s && s.scope) || 'read',
        },
        models: {
            profileOf: (s) => (s && s.account) || null,
            entryOf: (s) => (s && s.modelEntry) || null,
            label: (account, entry) => account.name + ' · ' + entry.model,
        },
        config: {
            activeProfileId: () => cfg.activeProfileId,
            activeModelId: () => cfg.activeModelId,
            profiles: () => cfg.profiles,
            memoryMode: () => cfg.memoryMode,
            preferenceCount: () => (cfg.preferences || []).length,
        },
        ...models,
    };
    return {mod: createAISessionQueries(deps), deps, sessions, cfg};
}

const session = (id, over = {}) => ({
    id, title: '会话 ' + id, messages: [{role: 'user', content: 'hi'}], ...over,
});

// ---------- ① caller vs active ----------

test('caller 与 active 是两个概念：后台会话 A 查询、用户正在看 B', () => {
    const {mod} = makeEnv({
        sessions: [session('A'), session('B')],
        activeId: 'B',
    });
    const list = mod.listSessions('A');
    const a = list.find((s) => s.id === 'A');
    const b = list.find((s) => s.id === 'B');
    assert.equal(a.caller, true, 'A 是调用者');
    assert.equal(a.active, false, '但用户在看 B，所以 A 不是 active');
    assert.equal(b.active, true, 'B 是面板当前查看的');
    assert.equal(b.caller, false, 'B 不是调用者');
});

test('caller 与 active 相同时只标记一条，且简表不重复出现', () => {
    const {mod} = makeEnv({sessions: [session('A'), session('B')], activeId: 'A'});
    const full = mod.listSessions('A');
    assert.equal(full.length, 2, '全量列表条数不变');
    const self = full.find((s) => s.id === 'A');
    assert.equal(self.active, true);
    assert.equal(self.caller, true);

    const brief = mod.listSessionsBrief('A');
    assert.equal(brief.filter((s) => s.id === 'A').length, 1, '同一条不许出现两次');
    assert.equal(brief.some((s) => s.id === 'B'), false, 'B 空闲且不是身份会话，不进简表');
});

test('不传 caller：caller 一律 false，active 照常标', () => {
    const {mod} = makeEnv({sessions: [session('A')], activeId: 'A'});
    const [a] = mod.listSessions('');
    assert.equal(a.caller, false, '空 caller 不能让所有会话都变成「我」');
    assert.equal(a.active, true);
    const [b] = mod.listSessionsBrief('');
    assert.equal(b.caller, false);
    assert.equal(b.active, true);
});

// ---------- ② 简表容量与顺序 ----------

test('大量会话同时运行：先身份会话，再补 20 个运行中，合计上限 22', () => {
    const sessions = [session('caller'), session('active')];
    const busy = {};
    for (let i = 0; i < 40; i++) {
        sessions.push(session('run' + i));
        busy['run' + i] = {streaming: true};
    }
    const {mod} = makeEnv({sessions, activeId: 'active', busy});
    const brief = mod.listSessionsBrief('caller');
    assert.ok(brief.length <= AI_BRIEF_TOTAL_LIMIT, '合计上限 ' + AI_BRIEF_TOTAL_LIMIT);
    assert.equal(brief.length, AI_BRIEF_TOTAL_LIMIT, '有足够运行中会话时填满上限');
    assert.deepEqual(brief.slice(0, 2).map((s) => s.id), ['caller', 'active'], '身份会话排在最前');
    const runningCount = brief.filter((s) => s.id.startsWith('run')).length;
    assert.equal(runningCount, AI_BRIEF_RUNNING_LIMIT, '运行中最多 ' + AI_BRIEF_RUNNING_LIMIT + ' 条');
    // 全量列表不受简表上限影响
    assert.equal(mod.listSessions('caller').length, sessions.length, '全量列表返回全部会话');
});

test('身份会话即便 idle 也必含（后台唤醒的消歧信息不能丢）', () => {
    const sessions = [session('caller'), session('active'), session('run0')];
    const {mod} = makeEnv({sessions, activeId: 'active', busy: {run0: {streaming: true}}});
    const brief = mod.listSessionsBrief('caller');
    assert.deepEqual(brief.map((s) => s.id), ['caller', 'active', 'run0']);
    assert.equal(brief[0].state, 'idle', 'caller 空闲也在列表里');
});

test('caller 指向不存在的会话时不报错，也不占位', () => {
    const {mod} = makeEnv({sessions: [session('A')], activeId: 'A'});
    const brief = mod.listSessionsBrief('ghost');
    assert.deepEqual(brief.map((s) => s.id), ['A']);
});

// ---------- ③ 工作区聚合 ----------

test('多会话指向同一工作区：按路径规则去重、按最近更新排序、上限 8', () => {
    const sessions = [];
    // 12 个不同根，更新时间为倒数（最旧的在最前，验证排序不是按插入顺序）
    for (let i = 0; i < 12; i++) {
        sessions.push(session('s' + i, {workspace: 'D:/ws' + i, updatedAt: 1000 - i}));
    }
    // 同一个根的三条会话（大小写 + 斜杠差异）应合并
    sessions.push(session('d1', {workspace: 'D:/WS0', updatedAt: 5}));
    sessions.push(session('d2', {workspace: 'D:\\ws0', updatedAt: 3000}));
    const {mod} = makeEnv({sessions, activeId: 's0', currentId: 's3', windowPath: 'd:/ws3/'});
    const ws = mod.listWorkspaces();
    assert.ok(ws.length <= AI_WORKSPACES_LIMIT, '上限 ' + AI_WORKSPACES_LIMIT);
    assert.equal(ws.length, AI_WORKSPACES_LIMIT);
    // 三条指向 ws0 的会话（D:/ws0 / D:/WS0 / D:\ws0）合并成一条，count = 3
    const ws0 = ws.filter((entry) => entry.path.toLowerCase().replace(/\\/g, '/').includes('ws0'));
    assert.equal(ws0.length, 1, '同一路径的不同写法算同一个根');
    assert.equal(ws0[0].sessions, 3, '合并后带 count');
    // 排序：按各自最近更新时间降序（ws0 被 updatedAt 3000 抬到第一）
    assert.equal(ws[0].path.toLowerCase().replace(/\\/g, '/').includes('ws0'), true, '最近更新的根排第一');
    // current / active 各标各的：s3 所在根进了前 8，所以两者都出现在 ws3 上
    const current = ws.find((entry) => entry.current);
    const active = ws.find((entry) => entry.active);
    assert.ok(current, 'current 标在本窗口工作区上');
    assert.equal(current.path.toLowerCase().includes('ws3'), true);
    assert.equal(active, current, '当前会话所在根就是本窗口根时两个标记落在同一条');
});

test('工作区：current 与 active 可以是同一个根，无工作区的会话不进列表', () => {
    const sessions = [
        session('a', {workspace: 'D:/ws', updatedAt: 10}),
        session('b', {workspace: '', updatedAt: 99}),
        session('c', {workspace: 'D:/other', updatedAt: 5}),
    ];
    const {mod} = makeEnv({sessions, activeId: 'a', currentId: 'a', windowPath: 'D:/ws'});
    const ws = mod.listWorkspaces();
    assert.equal(ws.length, 2, '无归属工作区的会话不聚合');
    assert.deepEqual(ws.map((entry) => entry.path), ['D:/ws', 'D:/other']);
    assert.equal(ws[0].current, true);
    assert.equal(ws[0].active, true, '当前会话所在根就是本窗口根');
    assert.equal(ws[1].current, false);
    assert.equal(ws[1].active, false);
    assert.equal(ws[0].sessions, 1);
});

// ---------- 状态判定（原实现被复制了两份） ----------

test('stateOf：streaming 优先于 compacting，不可起轮兜底成 streaming', () => {
    const {mod} = makeEnv({
        sessions: [session('a'), session('b'), session('c'), session('d')],
        activeId: 'a',
        busy: {
            a: {streaming: true, compacting: true},
            b: {compacting: true},
            c: {cannotStart: true},
            d: {},
        },
    });
    const list = mod.listSessions();
    const stateOf = (id) => list.find((s) => s.id === id).state;
    assert.equal(stateOf('a'), 'streaming', '流式生成优先于压缩');
    assert.equal(stateOf('b'), 'compacting');
    assert.equal(stateOf('c'), 'streaming', '起轮中 / 资源重读中不能误报 idle');
    assert.equal(stateOf('d'), 'idle');
    // 同一个实例的 stateOf 与列表口径一致（唯一实现，不再有两份复制）
    assert.equal(mod.stateOf({id: 'c'}), 'streaming');
    assert.equal(mod.stateOf({id: 'd'}), 'idle');
});

test('探测抛错照样往外抛（零行为变化：查询侧不吞错）', () => {
    // ai-agent-notices 的投递侧把探测失败按忙态吞掉，查询侧原本不吞——这里保持原样，
    // 免得把「探测坏了」伪装成「会话在忙」而掩盖真实故障。
    const {mod} = makeEnv({
        sessions: [session('a')],
        activeId: 'a',
        busy: {a: {throws: true}},
    });
    assert.throws(() => mod.listSessions(), /probe failed/);
});

test('全量字段形状：跨域契约（编排页 / 窗口列表 / 工作区导航都读它）', () => {
    const {mod} = makeEnv({
        sessions: [session('A', {
            scope: 'edit', group: 'g1', workspace: 'D:/ws', planMode: true, unread: true,
            orchestration: {id: 'o1', state: 'running'},
            messages: [{role: 'user', content: 'x'}, {role: 'assistant', content: 'y'}],
        })],
        activeId: 'A',
    });
    const [s] = mod.listSessions('A');
    assert.deepEqual(s, {
        id: 'A', title: '会话 A', scope: 'edit', group: 'g1', workspace: 'D:/ws',
        planMode: true, orchestration: {id: 'o1', state: 'running'}, messages: 2,
        state: 'idle', unread: true, active: true, caller: true,
    });
    // orchestration 是浅拷贝：调用方改了不影响会话本身
    assert.notEqual(s.orchestration, undefined);
});

test('简表字段瘦身：只给最小集（不含 scope / group / messages / unread）', () => {
    const {mod} = makeEnv({sessions: [session('A', {scope: 'full', group: 'g', unread: true})], activeId: 'A'});
    const [s] = mod.listSessionsBrief('A');
    assert.deepEqual(Object.keys(s).sort(), ['active', 'caller', 'id', 'state', 'title', 'workspace']);
});

// ---------- B23：三个 bridge 投影（2026-12-04 从 ai-panel.ts 内联实现迁入） ----------
//
// 这三个是 app_control 的模型可见返回值，语义比行数重要：
//   · sessionModelRef / sessionUsage 的「无会话 / 未选模型」必须是 null / 零值，不能抛；
//   · getState 的 caller 与 viewing 是两个会话，配置只出白名单字段（密钥永不出现）。

const account = {id: 'acc-1', name: '账号一', provider: 'deepseek', contextWindow: 0};
const modelEntry = {id: 'm-1', model: 'deepseek-chat', contextWindow: 128000};

test('sessionModelRef：无会话 / 未选模型都返回 null（编排页按 null 判未配置）', () => {
    const {mod} = makeEnv({sessions: [session('A'), session('B', {account, modelEntry})], currentId: 'A'});
    assert.equal(mod.sessionModelRef('missing'), null, '查不到会话');
    assert.equal(mod.sessionModelRef('A'), null, '有会话但没配模型');
    assert.deepEqual(mod.sessionModelRef('B'), {
        ref: 'acc-1|m-1',
        label: '账号一 · deepseek-chat',
        model: 'deepseek-chat',
        contextWindow: 128000,
    });
});

test('sessionUsage：取最后一条带 usage 的实际用量，不累加整会话；窗口回退到账号配置', () => {
    const withUsage = session('A', {
        usage: null,
        messages: [
            {role: 'user', usage: {promptTokens: 1000, completionTokens: 500}},
            {role: 'assistant', usage: {promptTokens: 3000, completionTokens: 700}},
            {role: 'user'},
        ],
        modelEntry: {id: 'm-1', model: 'x', contextWindow: 0},
        account: {id: 'acc-1', name: 'n', contextWindow: 64000},
    });
    const env = makeEnv({sessions: [withUsage], currentId: 'A'});
    assert.deepEqual(env.mod.sessionUsage('A'), {used: 3700, window: 64000},
        '最后一条 3000+700；累加会得到 5200（错误口径）');
    assert.deepEqual(env.mod.sessionUsage('missing'), {used: 0, window: 0});

    // totalTokens 兜底：prompt+completion 都为 0 时用 totalTokens
    const fallback = session('B', {messages: [{usage: {totalTokens: 999}}]});
    const env2 = makeEnv({sessions: [fallback], currentId: 'B'});
    assert.equal(env2.mod.sessionUsage('B').used, 999);
});

test('getState：调用者 A 正在看 B——caller 与 viewing 分开，A 不是后台', () => {
    const env = makeEnv({
        sessions: [session('A', {workspace: 'D:/ws', group: 'alpha'}), session('B', {workspace: 'D:/ws', group: 'beta'})],
        activeId: 'B',
        currentId: 'B',
    });
    const state = env.mod.getState('A');
    assert.equal(state.callerSessionId, 'A');
    assert.equal(state.viewingSessionId, 'B');
    assert.equal(state.callerIsBackground, true, 'A 在后台看 B 的面板');
    assert.equal(state.callerSession.id, 'A', 'callerSession 是调用者自己');
    assert.equal(state.session.id, 'B', 'session 块是面板在看的那个');
    assert.deepEqual(state.sessionGroups, ['alpha', 'beta'], '同一工作区的分组去重排序');
});

test('getState：不传 caller 时 caller 就是当前会话（前台调用）', () => {
    const env = makeEnv({sessions: [session('A', {workspace: 'D:/ws'})], currentId: 'A'});
    const state = env.mod.getState();
    assert.equal(state.callerSessionId, 'A');
    assert.equal(state.callerIsBackground, false);
    assert.equal(state.callerSession.id, 'A');
});

test('getState：调用者已删除——callerSession 为 null，但 callerSessionId 仍回报 caller', () => {
    const env = makeEnv({sessions: [session('B', {workspace: 'D:/ws'})], currentId: 'B'});
    const state = env.mod.getState('deleted-A');
    assert.equal(state.callerSession, null, '已删除的调用者查不到对象');
    assert.equal(state.callerSessionId, 'deleted-A', '仍把 caller 原样回报，模型才能认出自己已失效');
    assert.equal(state.callerIsBackground, true);
    assert.equal(state.viewingSessionId, 'B');
});

test('getState：未选模型时 profile 为 null，字段仍是空值而不是省略', () => {
    const env = makeEnv({sessions: [session('A')], currentId: 'A'});
    const state = env.mod.getState();
    assert.equal(state.profile, null);
    assert.equal(state.scope, 'read');
    assert.equal(state.planMode, false);
    assert.equal(state.mode, 'dock');
    assert.equal(state.open, true);
});

test('getState：配置只出白名单字段——apiKey / extraHeaders / 模型密钥一律不出现', () => {
    const env = makeEnv({sessions: [session('A', {account, modelEntry})], currentId: 'A'});
    const state = env.mod.getState();
    assert.equal(state.activeProfileId, 'acc-1');
    assert.equal(state.activeModelId, 'm-1');
    assert.deepEqual(state.profiles, [
        {id: 'acc-1', name: '账号一', provider: 'deepseek', models: [{id: 'm-1', model: 'deepseek-chat'}]},
    ], '每个账号只投影 id / name / provider / models(id, model)');
    assert.equal(state.memoryMode, 'app');
    assert.equal(state.preferences, 2);
    const json = JSON.stringify(state);
    assert.ok(!json.includes('sk-secret'), 'apiKey 泄漏到 get_state 返回值');
    assert.ok(!json.includes('sk-model-secret'), '模型级密钥泄漏');
    assert.ok(!json.includes('extraHeaders'), '额外请求头泄漏');
    assert.ok(!json.includes('apiKey'));
});
