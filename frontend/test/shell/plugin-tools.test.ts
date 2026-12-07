// 插件 AI 工具注册表护栏（cadt.registerTool）：声明归一化 → 上限 → 命名解析 →
// 三层授权与 readOnly 只读档放行 → 计划模式恒不给 → 重载清空。
// 安全口径见 docs/unfinished-plans/plugin-tool-security.md（M2 定稿）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MAX_TOOLS_PER_PLUGIN, MAX_TOOLS_TOTAL,
    authorizedPluginToolDefs, clearPluginTools, getPluginTool, getPluginTools,
    isPluginToolName, normalizePluginTool, parsePluginToolName, pluginToolFullName,
    pluginToolsByPlugin, registerPluginTool, setPluginToolsAuth, countAuthorizedPluginTools,
    setPluginToolsBulkOn, toolAuthState, toolIsAvailable,
} from '../../src/plugin/registries/plugin-tools.ts';

// 桩声明：多数用例只覆盖 name / description / execute 三项，其余字段按需补
const plain = (over: any = {}) => ({name: 'query_x', description: '查询 X', execute: async () => 'ok', ...over});

function reset() {
    clearPluginTools();
}

const authOf = (over = {}) => ({
    enabled: true,
    plugins: {p1: {allow: true, tools: {query_x: {on: true, readOnlyOk: false}}}},
    ...over,
});

test('命名与解析：plugin__<id>__<tool>', () => {
    assert.equal(pluginToolFullName('p1', 'query_x'), 'plugin__p1__query_x');
    assert.equal(isPluginToolName('plugin__p1__a'), true);
    assert.equal(isPluginToolName('mcp__x__y'), false);
    assert.deepEqual(parsePluginToolName('plugin__p1__query_x'), {pluginId: 'p1', toolName: 'query_x'});
    assert.equal(parsePluginToolName('mcp__a__b'), null);
    assert.equal(parsePluginToolName('plugin__'), null);
    assert.equal(parsePluginToolName('plugin____x'), null);
    // 插件 id 含连字符也能正确解析
    assert.deepEqual(parsePluginToolName('plugin__my-plugin__do_it'), {pluginId: 'my-plugin', toolName: 'do_it'});
});

test('归一化：默认值与字段透传', () => {
    const tool = normalizePluginTool('p1', 'P1', plain());
    assert.equal(tool.fullName, 'plugin__p1__query_x');
    assert.equal(tool.pluginId, 'p1');
    assert.equal(tool.pluginName, 'P1');
    assert.equal(tool.name, 'query_x');
    assert.equal(tool.readOnly, false);
    assert.equal(tool.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.deepEqual(tool.parameters, {type: 'object', properties: {}});
    assert.equal(typeof tool.execute, 'function');

    const ro = normalizePluginTool('p1', 'P1', plain({readOnly: true, timeoutMs: 999999}));
    assert.equal(ro.readOnly, true);
    assert.equal(ro.timeoutMs, MAX_TIMEOUT_MS, '超上限钳到 MAX');
});

test('归一化：非法声明抛错', () => {
    assert.throws(() => normalizePluginTool('BAD_ID', 'P', plain()), /插件 id 无效/);
    assert.throws(() => normalizePluginTool('p1', 'P', plain({name: 'Bad Name'})), /工具名无效/);
    assert.throws(() => normalizePluginTool('p1', 'P', plain({name: 'a__b'})), /连续双下划线/);
    assert.throws(() => normalizePluginTool('p1', 'P', {name: 'x', execute() {}}), /缺少 description/);
    assert.throws(() => normalizePluginTool('p1', 'P', plain({description: 'x'.repeat(2001)})), /description 超过/);
    assert.throws(() => normalizePluginTool('p1', 'P', {name: 'x', description: 'd', execute: 'no'}), /缺少 execute/);
    assert.throws(() => normalizePluginTool('p1', 'P', plain({parameters: []})), /parameters 必须是 JSON 对象/);
    assert.throws(
        () => normalizePluginTool('p1', 'P', plain({parameters: {type: 'object', big: 'x'.repeat(20000)}})),
        /parameters 超过/);
});

test('注册：重复与上限', () => {
    assert.equal(MAX_TOOLS_PER_PLUGIN, 50);
    assert.equal(MAX_TOOLS_TOTAL, 200);

    reset();
    registerPluginTool('p1', 'P1', plain());
    assert.throws(() => registerPluginTool('p1', 'P1', plain()), /已注册/);

    reset();
    for (let i = 0; i < MAX_TOOLS_PER_PLUGIN; i += 1) {
        registerPluginTool('p1', 'P1', plain({name: 'tool_' + i}));
    }
    assert.equal(getPluginTools().length, MAX_TOOLS_PER_PLUGIN);
    assert.throws(() => registerPluginTool('p1', 'P1', plain({name: 'overflow'})), /单插件工具数超过上限/);

    reset();
    for (let i = 0; i < MAX_TOOLS_TOTAL; i += 1) {
        registerPluginTool('p' + i, 'P', plain({name: 'tool'}));
    }
    assert.throws(() => registerPluginTool('pover', 'P', plain({name: 'tool'})), /总数超过上限/);
});

test('注册：按插件分组 + 清空', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    registerPluginTool('p1', 'P1', plain({name: 'b'}));
    registerPluginTool('p2', 'P2', plain({name: 'c'}));
    const groups = pluginToolsByPlugin();
    assert.equal(groups.length, 2);
    const g1 = groups.find((g) => g.pluginId === 'p1');
    assert.equal(g1.pluginName, 'P1');
    assert.deepEqual(g1.tools.map((t) => t.name), ['a', 'b']);
    assert.ok(getPluginTool('plugin__p2__c'));
    assert.equal(getPluginTool('plugin__p2__zzz'), null);
    clearPluginTools();
    assert.deepEqual(getPluginTools(), []);
});

test('授权状态读取：缺省一律关', () => {
    assert.deepEqual(toolAuthState(null, 'p1', 'query_x'),
        {globalOn: false, pluginAllow: false, toolOn: false, readOnlyOk: false});
    assert.deepEqual(toolAuthState({}, 'p1', 'query_x'),
        {globalOn: false, pluginAllow: false, toolOn: false, readOnlyOk: false});
    assert.deepEqual(toolAuthState(authOf(), 'p1', 'query_x'),
        {globalOn: true, pluginAllow: true, toolOn: true, readOnlyOk: false});
    // 插件存在但工具条目缺失
    assert.equal(toolAuthState(authOf(), 'p1', 'other').toolOn, false);
    // 插件不存在
    assert.equal(toolAuthState(authOf(), 'p9', 'query_x').pluginAllow, false);
});

test('下发判定：三层缺一不可', () => {
    reset();
    const tool = registerPluginTool('p1', 'P1', plain());
    // 全开
    assert.equal(toolIsAvailable(tool, authOf(), 'edit', false), true);
    assert.equal(toolIsAvailable(tool, authOf(), 'auto', false), true);
    assert.equal(toolIsAvailable(tool, authOf(), 'full', false), true);
    // 全局总闸关
    assert.equal(toolIsAvailable(tool, {...authOf(), enabled: false}, 'edit', false), false);
    // 插件级关
    assert.equal(toolIsAvailable(tool, authOf({plugins: {p1: {allow: false, tools: {query_x: {on: true}}}}}), 'edit', false), false);
    // 工具级关
    assert.equal(toolIsAvailable(tool, authOf({plugins: {p1: {allow: true, tools: {query_x: {on: false}}}}}), 'edit', false), false);
    // 计划模式恒不给
    assert.equal(toolIsAvailable(tool, authOf(), 'full', true), false);
});

test('下发判定：只读档需 readOnly 且用户显式开启', () => {
    reset();
    const rw = registerPluginTool('p1', 'P1', plain({name: 'write_thing'}));
    const ro = registerPluginTool('p1', 'P1', plain({name: 'query_x', readOnly: true}));

    // 普通工具：即使勾了只读档也不给
    const authRw = {enabled: true, plugins: {p1: {allow: true, tools: {write_thing: {on: true, readOnlyOk: true}}}}};
    assert.equal(toolIsAvailable(rw, authRw, 'read', false), false);
    assert.equal(toolIsAvailable(rw, authRw, 'edit', false), true);

    // 只读工具：未勾只读档 → read 不给、edit 给
    const authRoOff = {enabled: true, plugins: {p1: {allow: true, tools: {query_x: {on: true, readOnlyOk: false}}}}};
    assert.equal(toolIsAvailable(ro, authRoOff, 'read', false), false);
    assert.equal(toolIsAvailable(ro, authRoOff, 'edit', false), true);

    // 只读工具 + 用户勾了只读档 → read 给
    const authRoOn = {enabled: true, plugins: {p1: {allow: true, tools: {query_x: {on: true, readOnlyOk: true}}}}};
    assert.equal(toolIsAvailable(ro, authRoOn, 'read', false), true);
});

test('下发定义：形状对齐 AI_TOOL_DEFS，且按授权过滤', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    registerPluginTool('p1', 'P1', plain({name: 'b'}));
    // 只授权 a（b 关闭），验证过滤按名字精确匹配
    const auth = {enabled: true, plugins: {p1: {allow: true, tools: {a: {on: true}, b: {on: false}}}}};
    const defs = authorizedPluginToolDefs(auth, 'edit', false);
    assert.equal(defs.length, 1);
    assert.deepEqual(Object.keys(defs[0]).sort(), ['description', 'name', 'parameters']);
    assert.equal(defs[0].name, 'plugin__p1__a');

    assert.deepEqual(authorizedPluginToolDefs(auth, 'edit', true), [], '计划模式不下发');
    assert.deepEqual(authorizedPluginToolDefs({enabled: false}, 'edit', false), [], '总闸关不下发');
    assert.deepEqual(authorizedPluginToolDefs(auth, 'read', false), [], '只读档默认不下发');
});

// 批量授权（授权 UI 的「全选启用 / 全部取消 / 全选此插件」）：纯函数不改写入参，
// 全选只开工具级 on、不替用户放开只读档子开关；取消则 on 与 readOnlyOk 一并关。
test('setPluginToolsAuth：全选启用开所有插件 allow + 工具 on，不动只读档子开关', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    registerPluginTool('p1', 'P1', plain({name: 'b', readOnly: true}));
    registerPluginTool('p2', 'P2', plain({name: 'c'}));
    const groups = pluginToolsByPlugin();
    const before = {enabled: true, plugins: {p1: {allow: false, tools: {b: {on: false, readOnlyOk: false}}}}};
    const snapshot = JSON.stringify(before);

    const next = setPluginToolsAuth(before, groups, true);
    assert.equal(JSON.stringify(before), snapshot, '不改写入参');
    assert.equal(next.plugins.p1.allow, true);
    assert.equal(next.plugins.p1.tools.a.on, true);
    assert.equal(next.plugins.p1.tools.b.on, true);
    assert.equal(next.plugins.p1.tools.b.readOnlyOk, false, '全选启用不替用户放开只读档');
    assert.equal(next.plugins.p2.allow, true);
    assert.equal(next.plugins.p2.tools.c.on, true);
    assert.equal(next.enabled, true, '保留全局总闸字段');
});

test('setPluginToolsAuth：全部取消关 on + readOnlyOk；可只作用于单个插件', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a', readOnly: true}));
    registerPluginTool('p2', 'P2', plain({name: 'b'}));
    const groups = pluginToolsByPlugin();
    const allOn = setPluginToolsAuth({enabled: true, plugins: {}}, groups, true);
    allOn.plugins.p1.tools.a.readOnlyOk = true;
    allOn.plugins.p2.tools.b.readOnlyOk = true;

    const offAll = setPluginToolsAuth(allOn, groups, false);
    assert.equal(offAll.plugins.p1.allow, false);
    assert.equal(offAll.plugins.p1.tools.a.on, false);
    assert.equal(offAll.plugins.p1.tools.a.readOnlyOk, false, '取消时只读档子开关一并关');
    assert.equal(offAll.plugins.p2.tools.b.on, false);

    // 只作用于 p1：p2 原样保留（含 allow/on/readOnlyOk）
    const onlyP1 = setPluginToolsAuth(allOn, groups, false, 'p1');
    assert.equal(onlyP1.plugins.p1.allow, false);
    assert.equal(onlyP1.plugins.p1.tools.a.on, false);
    assert.equal(onlyP1.plugins.p2.allow, true);
    assert.equal(onlyP1.plugins.p2.tools.b.on, true);
    assert.equal(onlyP1.plugins.p2.tools.b.readOnlyOk, true);
});

test('setPluginToolsBulkOn：只切该插件工具 on，不碰 allow；关时连 readOnlyOk 一起清', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    registerPluginTool('p1', 'P1', plain({name: 'b', readOnly: true}));
    registerPluginTool('p2', 'P2', plain({name: 'c'}));
    const groups = pluginToolsByPlugin();
    const before = {
        enabled: true,
        plugins: {
            p1: {allow: true, tools: {a: {on: false, readOnlyOk: false}, b: {on: false, readOnlyOk: true}}},
            p2: {allow: false, tools: {c: {on: true, readOnlyOk: false}}},
        },
    };
    const snapshot = JSON.stringify(before);

    // 开启 p1：allow 不变，工具 on 全开，readOnlyOk 不动
    const onP1 = setPluginToolsBulkOn(before, groups, 'p1', true);
    assert.equal(JSON.stringify(before), snapshot, '不改写入参');
    assert.equal(onP1.plugins.p1.allow, true, 'allow 不变');
    assert.equal(onP1.plugins.p1.tools.a.on, true);
    assert.equal(onP1.plugins.p1.tools.b.on, true);
    assert.equal(onP1.plugins.p1.tools.b.readOnlyOk, true, '开启不动 readOnlyOk');
    // p2 原样
    assert.equal(onP1.plugins.p2.allow, false);
    assert.equal(onP1.plugins.p2.tools.c.on, true);

    // 关闭 p1：allow 不变，工具 on 全关，readOnlyOk 一并清
    const offP1 = setPluginToolsBulkOn(onP1, groups, 'p1', false);
    assert.equal(offP1.plugins.p1.allow, true, 'allow 不变');
    assert.equal(offP1.plugins.p1.tools.a.on, false);
    assert.equal(offP1.plugins.p1.tools.b.on, false);
    assert.equal(offP1.plugins.p1.tools.b.readOnlyOk, false, '关闭时 readOnlyOk 一并清');
    // p2 原样
    assert.equal(offP1.plugins.p2.allow, false);
    assert.equal(offP1.plugins.p2.tools.c.on, true);
});

test('setPluginToolsAuth：保留范围外插件条目与未知字段', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    const groups = pluginToolsByPlugin();
    const src = {
        enabled: true,
        extra: 'keep',
        plugins: {
            p1: {allow: false, tools: {}, note: 'x'},
            p9: {allow: true, tools: {z: {on: true}}}, // 已卸载插件的遗留授权
        },
    };
    const next = setPluginToolsAuth(src, groups, true);
    assert.equal(next.extra, 'keep');
    assert.equal(next.plugins.p1.note, 'x');
    assert.equal(next.plugins.p9.allow, true, '范围外插件原样保留');
    assert.equal(next.plugins.p9.tools.z.on, true);
});

test('countAuthorizedPluginTools：只数 allow + on 都开的', () => {
    reset();
    registerPluginTool('p1', 'P1', plain({name: 'a'}));
    registerPluginTool('p1', 'P1', plain({name: 'b'}));
    registerPluginTool('p2', 'P2', plain({name: 'c'}));
    const groups = pluginToolsByPlugin();
    assert.deepEqual(countAuthorizedPluginTools({}, groups), {enabled: 0, total: 3});
    const auth = {enabled: true, plugins: {p1: {allow: true, tools: {a: {on: true}, b: {on: false}}}}};
    assert.deepEqual(countAuthorizedPluginTools(auth, groups), {enabled: 1, total: 3});
    const all = setPluginToolsAuth(auth, groups, true);
    assert.deepEqual(countAuthorizedPluginTools(all, groups), {enabled: 3, total: 3});
});

// 长任务通道：longRunning 工具不套超时（超时只丢结果、不中断插件侧逻辑，
// 副作用已经发生时静默丢结果比超时更危险）。
test('longRunning：默认 false 且走默认超时；声明后 timeoutMs 归零（不参与超时保护）', () => {
    reset();
    const normal = normalizePluginTool('p1', 'P1', plain({name: 'a'}));
    assert.equal(normal.longRunning, false);
    assert.equal(normal.timeoutMs, DEFAULT_TIMEOUT_MS);

    const long = normalizePluginTool('p1', 'P1', plain({name: 'b', longRunning: true}));
    assert.equal(long.longRunning, true);
    assert.equal(long.timeoutMs, 0);

    // 声明 longRunning 时 timeoutMs 一律归零（即使显式传了上限值）
    const both = normalizePluginTool('p1', 'P1', plain({name: 'c', longRunning: true, timeoutMs: MAX_TIMEOUT_MS}));
    assert.equal(both.timeoutMs, 0);

    // 非 true 的脏值不生效
    assert.equal(normalizePluginTool('p1', 'P1', plain({name: 'd', longRunning: 'yes'})).longRunning, false);

    // 下发定义里不暴露这个内部字段（模型只看 name/description/parameters）
    registerPluginTool('p1', 'P1', plain({name: 'b', longRunning: true}));
    const auth = {enabled: true, plugins: {p1: {allow: true, tools: {b: {on: true}}}}};
    const defs = authorizedPluginToolDefs(auth, 'edit', false);
    assert.deepEqual(Object.keys(defs[0]).sort(), ['description', 'name', 'parameters']);
});

test('长任务接线（源码守卫）：执行端不套超时 + 注入 taskDone 投递通道', () => {
    // 执行端已随 AP-16c 迁到 tools/ai-external-tool-exec.ts：断言关心「长任务不套超时、
    // taskDone 只给长任务、完成通知走信箱」这三点在不在，不关心写在哪个文件。
    const exec = readFileSync(new URL('../../src/ai/tools/ai-external-tool-exec.ts', import.meta.url), 'utf8');
    assert.match(exec, /if \(tool\.longRunning\) \{/, '长任务走单独分支，不套 Promise.race');
    assert.match(exec, /taskDone: tool\.longRunning \?/, 'taskDone 只给长任务工具');
    assert.match(exec, /function notifyPluginTaskDone/, '完成通知应走会话信箱投递');
    assert.match(exec, /deliverAgentNotice\(session, \{[\s\S]{0,200}kind: 'plugin-task'/,
        '长任务完成复用计时器/生成任务同一份投递');
});
