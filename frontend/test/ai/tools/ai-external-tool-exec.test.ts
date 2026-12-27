// ai-external-tool-exec.test.ts —— MCP / 插件 / 外部能力来源审批链的**行为**测试。
//
// 这个模块是 AP-16c 从 ai-panel.ts 搬出来的（342 行）。搬家前它的三条不变量只有
// 注释保证、测试只有源码切片——「代码还在」不等于「行为没变」。这里按行为重测。
//
// 三条不变量（都有事故 / 审查背景，见模块头）：
// ① 桌面闸在审批链**之前**：未授权时连审批卡都不该弹（审查 P1-1）。
// 测它的方式是断言 requestCommandApproval **一次都没被调用**——只看返回值不够，
// 因为「先弹卡再拒绝」也会给出同样的拒绝文案。
// ② 插件工具**执行前重判**：下发时已过滤，但档位会中途变、插件会被卸、授权会被改。
// ③ longRunning **不套超时**：超时只丢结果不中断插件，副作用已发生而结果被扔掉更危险。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalToolExec} from '../../../src/ai/tools/ai-external-tool-exec.ts';
import {normalizePermissionRules} from '../../../src/ai/security/ai-permissions.ts';

const DESKTOP_TOOL = 'mcp__windows__screenshot';

function makeDeps(overrides = {}) {
    const calls = {logPermission: [], approval: [], mcpCall: [], mcpLog: [], notices: []};
    // 依赖倒置后 deps 是嵌套端口（permissions / mcp / plugin / desktop）。测试的 overrides
    // 仍按搬家前的平铺键写（几十处调用点），这里做一次翻译，避免逐个改调用点。
    const FLAT_TO_NESTED = {
        currentScopeOf: ['permissions', 'scopeOf'],
        ensureProjectRules: ['permissions', 'projectRules'],
        commandRulesFor: ['permissions', 'commandRulesFor'],
        logPermission: ['permissions', 'log'],
        requestCommandApproval: ['permissions', 'requestCommandApproval'],
        desktopMod: ['desktop', 'mod'],
        mcpMod: ['mcp', 'mod'],
        mcpLogActivity: ['mcp', 'logActivity'],
        externalToolsConfig: ['mcp', 'config'],
        externalMcpToolNames: ['mcp', 'toolNames'],
        externalProviderHost: ['mcp', 'providerHost'],
        pluginToolsMod: ['plugin', 'toolsMod'],
        pluginToolAuth: ['plugin', 'auth'],
    };
    const deps = {
        permissions: {
            // 'full' 加 as const：默认档位要保持字面量类型（AIScope），否则收窄成 string 就进不了 deps 契约
            scopeOf: () => 'full' as const,
            projectRules: async () => normalizePermissionRules({}),
            commandRulesFor: () => [],
            log: (...args) => { calls.logPermission.push(args); },
            requestCommandApproval: async () => {
                calls.approval.push(true);
                return {approved: true};
            },
        },
        mcp: {
            mod: {
                routeInfo: () => ({server: 'srv'}),
                callTool: async (name, input) => {
                    calls.mcpCall.push({name, input});
                    return 'mcp-result';
                },
            },
            logActivity: (...args) => { calls.mcpLog.push(args); },
            config: () => ({mcpBindings: {}}),
            toolNames: () => [],
            providerHost: () => 'api.example.com',
        },
        plugin: {
            toolsMod: null,
            auth: () => ({}),
        },
        desktop: {
            mod: {enabledOn: () => true, activeOn: () => true},
        },
        deliverAgentNotice: (session, notice) => {
            calls.notices.push(notice);
            return {ok: true};
        },
        sessionScopeRoot: () => 'D:/ws',
        aiPathKey: (p) => p,
    };
    for (const [flat, [group, key]] of Object.entries(FLAT_TO_NESTED)) {
        if (flat in overrides) deps[group][key] = overrides[flat];
        delete overrides[flat];
    }
    Object.assign(deps, overrides);
    return {deps, calls};
}

/** 插件工具模块桩：默认「工具存在且已授权」。 */
function makePluginTools(tool, available = true) {
    return {
        getPluginTool: (name) => (tool && tool.name === name ? tool : null),
        toolIsAvailable: () => available,
    };
}

// ---------- 不变量 ①：桌面闸在审批链之前 ----------

test('桌面闸：未启用时硬拒绝，且**不弹审批卡**', async () => {
    const {deps, calls} = makeDeps({
        desktopMod: {enabledOn: () => false, activeOn: () => false},
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session: {}});

    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(result.message, /桌面控制未开启/);
    assert.equal(calls.approval.length, 0, '未授权时连审批卡都不该弹（审查 P1-1 的修复点）');
    assert.deepEqual(calls.mcpCall, [], '也不能真的去调工具');
});

test('桌面闸：已启用但未进入控制模式时，提示先 enter 并说明记得 exit', async () => {
    const {deps, calls} = makeDeps({
        desktopMod: {enabledOn: () => true, activeOn: () => false},
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session: {}});

    assert.equal(result.denied, true);
    assert.match(result.message, /windows_control_mode/);
    assert.match(result.message, /action=exit/, '还要提醒交还控制权');
    assert.equal(calls.approval.length, 0, '没进控制模式等于没授权，不弹卡');
});

test('桌面闸只管桌面工具：普通 MCP 工具在同样状态下照常走审批链', async () => {
    const {deps, calls} = makeDeps({
        desktopMod: {enabledOn: () => false, activeOn: () => false},
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval('mcp__filesystem__read', {}, {session: {}});

    assert.equal(result.ok, true, '非桌面工具不受桌面闸影响');
    assert.equal(calls.mcpCall.length, 1);
});

// ---------- MCP 审批三态 ----------

test('MCP：项目规则 deny 时直接拒绝，不弹卡', async () => {
    const {deps, calls} = makeDeps({
        ensureProjectRules: async () => normalizePermissionRules({write: {deny: ['mcp__bad__*']}}),
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval('mcp__bad__rm', {}, {session: {}});

    assert.equal(result.denied, true);
    assert.match(result.message, /禁止调用/);
    assert.match(result.message, /mcp__bad__rm/);
    assert.equal(calls.approval.length, 0, 'deny 是硬拦，不该问人');
});

test('MCP：ask 档弹卡，用户拒绝 → denied 且不执行', async () => {
    const {deps, calls} = makeDeps({
        currentScopeOf: () => 'edit',
        requestCommandApproval: async () => {
            calls.approval.push(true);
            return {approved: false};
        },
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval('mcp__srv__do', {a: 1}, {session: {}, toolMessage: {}});

    assert.equal(calls.approval.length, 1, 'ask 档要问');
    assert.equal(result.denied, true);
    assert.match(result.message, /用户未允许调用/);
    assert.deepEqual(calls.mcpCall, [], '拒绝了就不能执行');
});

test('MCP：ask 档用户停止生成，文案与「拒绝」区分开', async () => {
    const {deps} = makeDeps({
        currentScopeOf: () => 'edit',
        requestCommandApproval: async () => ({approved: false, cancelled: true}),
    });
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval('mcp__srv__do', {}, {session: {}, toolMessage: {}});

    assert.match(result.message, /已停止生成/, '停止 ≠ 拒绝：模型据此决定要不要重试');
});

test('MCP：完全权限直通，留痕记 ok 与耗时', async () => {
    const {deps, calls} = makeDeps();
    const exec = createExternalToolExec(deps);

    const result = await exec.invokeMcpToolWithApproval('mcp__srv__do', {q: 1}, {session: {}});

    assert.equal(result.ok, true);
    assert.equal(result.text, 'mcp-result');
    assert.equal(calls.approval.length, 0, 'full 档不弹卡');
    assert.equal(calls.mcpLog.length, 1);
    assert.equal(calls.mcpLog[0][3], 'ok', '留痕状态');
});

test('MCP：执行抛错时先记 error 留痕再把错抛出去', async () => {
    const {deps, calls} = makeDeps({
        mcpMod: {
            routeInfo: () => ({server: 'srv'}),
            callTool: async () => { throw new Error('管道断了'); },
        },
    });
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.invokeMcpToolWithApproval('mcp__srv__do', {}, {session: {}}), /管道断了/);
    assert.equal(calls.mcpLog.length, 1);
    assert.equal(calls.mcpLog[0][3], 'error', '失败也要留痕，否则排障时看不见');
});

test('executeMcpTool：ok 取 text，denied 取 message（工具返回值统一成字符串）', async () => {
    const {deps} = makeDeps({
        desktopMod: {enabledOn: () => false, activeOn: () => false},
    });
    const exec = createExternalToolExec(deps);

    assert.equal(await exec.executeMcpTool('mcp__srv__do', {}, {session: {}}), 'mcp-result');
    assert.match(await exec.executeMcpTool(DESKTOP_TOOL, {}, {session: {}}), /桌面控制未开启/);
});

// ---------- 不变量 ②：插件工具执行前重判 ----------

test('插件工具：不存在时直接抛错（插件卸载后的迟到调用）', async () => {
    const {deps} = makeDeps({pluginToolsMod: makePluginTools(null)});
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.executePluginTool('gone_tool', {}, {session: {}}), /不存在或插件已卸载/);
});

test('插件工具：下发后授权被撤销 → 执行前重判拦下，且不弹卡', async () => {
    const tool = {name: 'p_tool', pluginId: 'p1', pluginName: 'P', timeoutMs: 1000, execute: async () => 'x'};
    const {deps, calls} = makeDeps({pluginToolsMod: makePluginTools(tool, false)});
    const exec = createExternalToolExec(deps);

    await assert.rejects(
        () => exec.executePluginTool('p_tool', {}, {session: {}}),
        /未授权或当前档位不可用/,
    );
    assert.equal(calls.approval.length, 0, '未授权就不该问人——问了等于允许用户放行一个已撤销的工具');
});

test('插件工具：deny 规则抛错，不执行', async () => {
    const tool = {name: 'p_tool', pluginId: 'p1', pluginName: 'P', timeoutMs: 1000, execute: async () => 'x'};
    let ran = false;
    tool.execute = async () => { ran = true; return 'x'; };
    const {deps} = makeDeps({
        pluginToolsMod: makePluginTools(tool),
        ensureProjectRules: async () => normalizePermissionRules({write: {deny: ['p_tool']}}),
    });
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.executePluginTool('p_tool', {}, {session: {}}), /禁止调用/);
    assert.equal(ran, false);
});

test('插件工具：ask 档拒绝时抛错，不执行', async () => {
    const tool = {name: 'p_tool', pluginId: 'p1', pluginName: 'P', timeoutMs: 1000, execute: async () => 'x'};
    let ran = false;
    tool.execute = async () => { ran = true; return 'x'; };
    const {deps, calls} = makeDeps({
        currentScopeOf: () => 'edit',
        pluginToolsMod: makePluginTools(tool),
        requestCommandApproval: async () => { calls.approval.push(true); return {approved: false}; },
    });
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.executePluginTool('p_tool', {}, {session: {}, toolMessage: {}}), /未允许调用插件工具/);
    assert.equal(calls.approval.length, 1);
    assert.equal(ran, false);
});

test('插件工具：正常执行时 ctx 带身份与「与会话同源」的工作区', async () => {
    let seen = null;
    const tool = {
        name: 'p_tool', pluginId: 'p1', pluginName: 'P', timeoutMs: 1000,
        execute: async (input, ctx) => { seen = ctx; return 'ok'; },
    };
    const {deps} = makeDeps({pluginToolsMod: makePluginTools(tool)});
    const exec = createExternalToolExec(deps);

    const out = await exec.executePluginTool('p_tool', {}, {session: {id: 's1'}});

    assert.equal(out, 'ok');
    // 身份集中在 ctx.plugin 下（plugin-ctx 的「只加键、不改键」纪律），不是拍平在顶层
    assert.equal(seen.plugin.id, 'p1');
    assert.equal(seen.plugin.name, 'P');
    assert.equal(seen.sessionId, 's1');
    assert.equal(seen.workspace, 'D:/ws', '插件读 workspace 必须是派活时那个仓库，不是窗口根');
    assert.equal(seen.origin, 'tool');
});

// ---------- 不变量 ③：longRunning 不套超时 ----------

test('插件工具：普通工具超时会抛错（超时保护仍在）', async () => {
    const tool = {
        name: 'slow_tool', pluginId: 'p1', pluginName: 'P', timeoutMs: 20,
        execute: () => new Promise(() => {}), // 永不 resolve
    };
    const {deps} = makeDeps({pluginToolsMod: makePluginTools(tool)});
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.executePluginTool('slow_tool', {}, {session: {}}), /插件工具超时/);
});

test('插件工具：longRunning 声明后**不套超时**（远超 timeoutMs 也照常完成）', async () => {
    const tool = {
        name: 'long_tool', pluginId: 'p1', pluginName: 'P',
        timeoutMs: 5,          // 故意给得极小
        longRunning: true,
        execute: () => new Promise((resolve) => setTimeout(() => resolve('晚到但成功'), 30)),
    };
    const {deps} = makeDeps({pluginToolsMod: makePluginTools(tool)});
    const exec = createExternalToolExec(deps);

    // 套了超时这里必然抛「插件工具超时」——副作用已经发生，结果却被扔掉，比超时更危险。
    assert.equal(await exec.executePluginTool('long_tool', {}, {session: {}}), '晚到但成功');
});

test('长任务重复完成回调只投递一次，独立调用各自投递', async () => {
    const tool = {name: 'long_tool', pluginId: 'p1', pluginName: 'P', longRunning: true,
        execute: (_input: unknown, ctx: any) => { ctx.taskDone('完成'); ctx.taskDone('完成'); return 'ok'; }};
    const {deps, calls} = makeDeps({pluginToolsMod: makePluginTools(tool)});
    const exec = createExternalToolExec(deps);
    for (let i = 0; i < 2; i++) await exec.executePluginTool('long_tool', {}, {session: {id: 's1'}});
    assert.equal(calls.notices.length, 2);
});

test('插件长任务：完成结果经会话信箱投递，返回回执 ok', () => {
    const {deps, calls} = makeDeps();
    const exec = createExternalToolExec(deps);

    const ok = exec.notifyPluginTaskDone({name: 'long_tool', pluginName: 'P'}, {id: 's1'}, '  结果文本  ');

    assert.equal(ok, true);
    assert.equal(calls.notices.length, 1);
    assert.equal(calls.notices[0].kind, 'plugin-task', '与计时器到点 / 生成任务同一份投递通道');
    assert.match(calls.notices[0].content, /结果文本/);
    assert.match(calls.notices[0].label, /long_tool/);
});

test('插件长任务：没有会话时不投递也不崩', () => {
    const {deps, calls} = makeDeps();
    const exec = createExternalToolExec(deps);

    assert.equal(exec.notifyPluginTaskDone({name: 'x', pluginName: 'P'}, null, 'y'), false);
    assert.deepEqual(calls.notices, []);
});

test('插件工具返回值归一：string 直通、{text} 取正文、其余序列化、空值给文案', () => {
    const {deps} = makeDeps();
    const exec = createExternalToolExec(deps);

    assert.equal(exec.formatPluginToolResult('纯文本'), '纯文本');
    assert.equal(exec.formatPluginToolResult({text: '带正文'}), '带正文');
    assert.equal(exec.formatPluginToolResult({a: 1}), '{"a":1}');
    assert.equal(exec.formatPluginToolResult(null), '（插件工具无输出）');
    // 图片不注入对话，但要在正文里如实说明，别让模型以为没有
    const withImages = exec.formatPluginToolResult({text: '正文', images: ['a', 'b']});
    assert.match(withImages, /正文/);
    assert.match(withImages, /2 张图片/);
});

// ---------- 能力来源绑定 ----------

test('外部能力来源：未绑定时报错并指向配置入口', async () => {
    const {deps} = makeDeps();
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.invokeExternalMcp('search', {}, {session: {}}), /未绑定 MCP 工具/);
});

test('外部能力来源：绑定指向已失效的工具时报错（服务器被禁 / 工具未勾选）', async () => {
    const {deps} = makeDeps({
        externalToolsConfig: () => ({capabilities: {search: {backends: [{name: 'gone', source: 'gone', tool: 'search'}]}}}),
        externalMcpToolNames: () => ['mcp__other__x'],
    });
    const exec = createExternalToolExec(deps);

    await assert.rejects(() => exec.invokeExternalMcp('search', {}, {session: {}}), /绑定的 MCP 工具不可用/);
});

test('外部能力来源：绑定有效时用绑定名调用，审批文案标明能力 → 工具', async () => {
    const recorded = [];
    const {deps, calls} = makeDeps({
        externalToolsConfig: () => ({capabilities: {search: {backends: [{name: 'srv', source: 'srv', tool: 'search'}]}}}),
        externalMcpToolNames: () => ['mcp__srv__search'],
        // ask 档才会把 approvalText 带进审批卡
        currentScopeOf: () => 'edit',
        requestCommandApproval: async (session, toolMessage, info) => {
            recorded.push(info.command);
            calls.approval.push(true);
            return {approved: true};
        },
    });
    const exec = createExternalToolExec(deps);

    await exec.invokeExternalMcp('search', {query: 'x'}, {session: {}, toolMessage: {}});

    assert.deepEqual(calls.mcpCall.map((c) => c.name), ['mcp__srv__search'], '用绑定名调，不是能力名');
    assert.match(recorded[0], /search/, '审批卡要能看出是哪条能力在用');
    assert.match(recorded[0], /mcp__srv__search/);
});

// ---------- 外部上传 / 写入审批 ----------

test('外部上传：deny 规则抛错；默认放行返回空串', async () => {
    const blocked = makeDeps({
        ensureProjectRules: async () => normalizePermissionRules({web: {deny: ['domain:api.example.com']}}),
    });
    await assert.rejects(
        () => createExternalToolExec(blocked.deps).approveExternalProviderUpload('ocr', {session: {}}, '上传图片'),
        /禁止上传到外部服务/,
    );

    const allowed = makeDeps({currentScopeOf: () => 'full'});
    assert.equal(
        await createExternalToolExec(allowed.deps).approveExternalProviderUpload('ocr', {session: {}}, '上传图片'),
        '',
        '默认放行：返回空串表示没有拒绝文案',
    );
});

test('外部上传：ask 档用户拒绝时返回文案（不是抛错——调用方按文案回话）', async () => {
    const {deps} = makeDeps({
        currentScopeOf: () => 'edit',
        // web 通道在 edit 档默认放行（与写不同），要 ask 必须有显式项目规则
        ensureProjectRules: async () => normalizePermissionRules({web: {ask: ['domain:api.example.com']}}),
        requestCommandApproval: async () => ({approved: false}),
    });
    const exec = createExternalToolExec(deps);

    const message = await exec.approveExternalProviderUpload('ocr', {session: {}, toolMessage: {}}, '上传图片');

    assert.match(message, /未允许上传/);
});

test('外部写入（TTS 产物）：deny 规则抛错，文案点明是语音合成', async () => {
    const {deps} = makeDeps({
        ensureProjectRules: async () => normalizePermissionRules({write: {deny: ['text_to_speech']}}),
    });
    const exec = createExternalToolExec(deps);

    await assert.rejects(
        () => exec.approveExternalWrite('text_to_speech', {session: {}}, '生成语音'),
        /禁止语音合成/,
    );
});

test('外部写入：ask 档用户取消生成时给的是「已停止」，不是「未允许」', async () => {
    const {deps} = makeDeps({
        currentScopeOf: () => 'edit',
        requestCommandApproval: async () => ({approved: false, cancelled: true}),
    });
    const exec = createExternalToolExec(deps);

    const message = await exec.approveExternalWrite('text_to_speech', {session: {}, toolMessage: {}}, '生成语音');

    assert.match(message, /已停止生成/);
});

// ---------- 截图直达模型（desktop-mcp-performance 三期） ----------

const SHOT_DETAIL = () => ({
    text: 'taken', isError: false,
    image: {path: 'C:\\Temp\\a.png', mime: 'image/png', bytes: 10, note: 'n'},
});

/** 给 deps 接上结构化调用与附图模块；detail 可以是返回值，也可以是按调用计算的函数。 */
function withAttach(deps: any, detail: any) {
    const log: any[] = [];
    deps.mcp.mod.callToolDetailed = async (name: string, args: unknown) => {
        const value = typeof detail === 'function' ? detail(name, args) : detail;
        return typeof value === 'string' ? {text: value, isError: false, image: null} : value;
    };
    deps.desktop.attachScreenshot = async (result: unknown, toolName: string, route: unknown, input: unknown, ctx: unknown) => {
        log.push({result, toolName, route, input, ctx});
        return '[画面已附上] ' + (result as any).text;
    };
    return log;
}

test('桌面工具的纯文本和附图调用均带本轮控制标识', async () => {
    const {deps} = makeDeps({desktopMod: {enabledOn: () => true, activeOn: () => true, ownerFor: () => 'go:abc'}});
    const owners: string[] = [];
    const record = async (_name: string, _args: unknown, owner = '') => { owners.push(owner); return 'raw'; };
    deps.mcp.mod.callTool = record;
    const call = () => createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session:{id:'s'}});
    await call();
    withAttach(deps, 'raw');
    Object.assign(deps.mcp.mod, {callToolDetailed: async (...args: Parameters<typeof record>) =>
        ({text: await record(...args), isError:false})});
    await call();
    assert.deepEqual(owners, ['go:abc', 'go:abc']);
});

test('模型收到原始桌面结果和本地建议，不重复调用 MCP', async () => {
    const {deps} = makeDeps({desktopMod: {enabledOn: () => true, activeOn: () => true, coachFor: () => () => '只读复核'}});
    let count = 0;
    withAttach(deps, () => { count++; return 'raw'; });
    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session:{id:'s'}});
    assert.equal(result.text, 'raw\n[桌面操作建议] 只读复核');
    assert.equal(count, 1);
});

test('截图直达：桌面截图结果带图 → 经附图模块拿到最终文本，不再走只拿文本的 callTool', async () => {
    const {deps, calls} = makeDeps();
    const detail = SHOT_DETAIL();
    const log = withAttach(deps, detail);
    const ctx = {session: {id: 's'}, toolMessage: {id: 't'}};

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {region: [0, 0, 1, 1]}, ctx);

    assert.equal(result.ok, true);
    assert.equal(result.text, '[画面已附上] taken');
    assert.deepEqual(calls.mcpCall, [], '带图的结果不再调只拿文本的 callTool');
    assert.equal(calls.mcpLog[0][3], 'ok', '活动留血栓常记成功');
    assert.equal(log.length, 1);
    assert.equal(log[0].result, detail, '附图模块拿到的是这次调用的结构化结果');
    assert.equal(log[0].toolName, DESKTOP_TOOL);
    assert.deepEqual(log[0].route, {server: 'srv'}, '路由信息原样交给附图模块（它按原始名复核）');
    assert.deepEqual(log[0].input, {region: [0, 0, 1, 1]});
    assert.equal(log[0].ctx, ctx, '会话与工具消息取自这次调用的上下文');
});

test('截图直达：结果没有图（Go 侧没放行 / 带 save_path）→ 只拿文本，不进附图模块', async () => {
    const {deps} = makeDeps();
    const log = withAttach(deps, {text: 'only path', isError: false, image: null});

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {save_path: 'D:\\a.png'}, {session: {}});

    assert.equal(result.text, 'only path');
    assert.deepEqual(log, []);
});

test('截图直达：没接附图模块 / 没有 callToolDetailed / 不是桌面工具 → 与原先完全一样', async () => {
    const run = async (deps: any, name: string) => {
        const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(name, {}, {session: {}});
        return result.ok ? result.text : result.message;
    };
    // 没接附图模块：不该去走结构化调用
    const noAttach: any = makeDeps();
    noAttach.deps.mcp.mod.callToolDetailed = async () => {
        throw new Error('没接附图模块时不该走结构化调用');
    };
    assert.equal(await run(noAttach.deps, DESKTOP_TOOL), 'mcp-result');
    assert.equal(noAttach.calls.mcpCall.length, 1);

    // 旧后端没有 callToolDetailed：不该附图
    const legacy: any = makeDeps();
    legacy.deps.desktop.attachScreenshot = async () => {
        throw new Error('没有结构化调用时不该附图');
    };
    assert.equal(await run(legacy.deps, DESKTOP_TOOL), 'mcp-result');

    // 不是桌面工具（别的 MCP server 的同名工具）：即使结果带图也不附
    const other = makeDeps();
    const log = withAttach(other.deps, SHOT_DETAIL());
    assert.equal(await run(other.deps, 'mcp__srv__Screenshot'), 'mcp-result');
    assert.deepEqual(log, []);
    assert.equal(other.calls.mcpCall.length, 1);
});

test('截图直达：调用期间桌面授权被撤销 → 不附图（桌面闸在附图之前）', async () => {
    let enabled = true;
    const {deps} = makeDeps({desktopMod: {enabledOn: () => enabled, activeOn: () => true}});
    const log = withAttach(deps, () => {
        enabled = false; // 工具执行期间用户把桌面控制关了
        return SHOT_DETAIL();
    });

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session: {}});

    assert.equal(result.text, 'taken', '结果文本照给（里面只有路径），但不往会话里挂图');
    assert.deepEqual(log, []);
});

// ---------- 桌面回执的失败表达（P25） ----------

const FIND = 'mcp__windows__Find';
const ACTIVE = {enabledOn: () => true, activeOn: () => true};

test('桌面工具报错：带类别的 tool:error 前缀，留痕记 error，仍是正常返回而不是 denied', async () => {
    const text = 'No interactive element matches "保存".\n[state=not_sent code=no_match sent=false]';
    const {deps, calls} = makeDeps({desktopMod: ACTIVE});
    withAttach(deps, {text, isError: true, image: null});

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(FIND, {query: '保存'}, {session: {id: 's'}});

    // denied 表示用户拒绝，会让能力来源路由「不回退、直接作答」；执行器失败不能走那条车道。
    assert.equal(result.ok, true);
    assert.equal(result.denied, undefined);
    assert.equal(result.text, '【tool:error】code=DESKTOP_NO_MATCH retryable=yes\n' + text);
    assert.equal(calls.mcpLog[0][3], 'error', '留痕如实记失败');
});

test('桌面回执：结果不明不可重试；只拿得到文本的旧链路也认回执行', async () => {
    const {deps} = makeDeps({desktopMod: ACTIVE});
    withAttach(deps, () => ({text: '点击后回读失败\n[state=result_unknown code=target_changed sent=true]', isError: true, image: null}));
    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval('mcp__windows__Click', {}, {session: {id: 's'}});
    assert.match(result.text, /^【tool:error】code=DESKTOP_RESULT_UNKNOWN retryable=no\n点击后回读失败/);

    // 旧后端没有 callToolDetailed：只有文本，isError 丢了，靠末尾的回执行认出失败
    const legacy = makeDeps({desktopMod: ACTIVE});
    legacy.deps.mcp.mod.callTool = async () => 'Ambiguous match: 3 interactive elements match "删除".\n[state=not_sent code=ambiguous sent=false]';
    const old = await createExternalToolExec(legacy.deps).invokeMcpToolWithApproval(FIND, {query: '删除'}, {session: {id: 's'}});
    assert.match(old.text, /^【tool:error】code=DESKTOP_AMBIGUOUS retryable=yes\nAmbiguous match/);
    assert.equal(legacy.calls.mcpLog[0][3], 'error');
});

test('Act / Batch 失败：从逐步 JSON 读结局，JSON 原样留给模型', async () => {
    const steps = '[{"step":1,"state":"accepted"},{"step":2,"state":"unconfirmed","error":"invoke_failed"}]';
    const {deps, calls} = makeDeps({desktopMod: ACTIVE});
    withAttach(deps, () => ({text: steps, isError: true, image: null}));
    deps.mcp.mod.routeInfo = () => ({server: 'windows', rawName: 'Batch'});

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval('mcp__windows__Batch', {}, {session: {id: 's'}});

    assert.equal(result.text, '【tool:error】code=DESKTOP_RESULT_UNKNOWN retryable=no\n' + steps);
    assert.equal(calls.mcpLog[0][3], 'error');

    // 没跑起来的纯文本错误：回执行在末尾，同样带类别
    deps.mcp.mod.routeInfo = () => ({server: 'windows', rawName: 'Act'});
    withAttach(deps, {text: '步骤 1: 未知字段 x\n[state=not_sent code=invalid_param sent=false]', isError: true, image: null});
    const plain = await createExternalToolExec(deps).invokeMcpToolWithApproval('mcp__windows__Act', {}, {session: {id: 's'}});
    assert.match(plain.text, /^【tool:error】code=DESKTOP_INVALID_PARAM retryable=yes\n步骤 1: 未知字段 x/);
});

test('桌面失败不附图，建议照给且只看一次；成功路径与原先一致', async () => {
    let seen = 0;
    const {deps} = makeDeps({desktopMod: {...ACTIVE, coachFor: () => (name: string, input: any, result: any) => {
        seen++;
        return result.isError ? '重新观察' : '';
    }}});
    const log = withAttach(deps, () => ({text: '截图中\n[state=not_sent code=window_missing sent=false]', isError: true, image: SHOT_DETAIL().image}));

    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(DESKTOP_TOOL, {}, {session: {id: 's'}});

    assert.deepEqual(log, [], '失败不往会话里挂图');
    assert.equal(result.text, '【tool:error】code=DESKTOP_WINDOW_MISSING retryable=yes\n截图中\n[state=not_sent code=window_missing sent=false]\n[桌面操作建议] 重新观察');
    assert.equal(seen, 1, 'Coach 只看一次，否则它的滑窗会重复记账');
});

test('桌面工具成功时文本原样返回，不添前缀', async () => {
    const {deps, calls} = makeDeps({desktopMod: ACTIVE});
    withAttach(deps, () => ({text: 'Clicked at (3,4)\n[state=accepted code=ok sent=true]', isError: false, image: null}));
    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval('mcp__windows__Click', {}, {session: {id: 's'}});
    assert.equal(result.text, 'Clicked at (3,4)\n[state=accepted code=ok sent=true]');
    assert.equal(calls.mcpLog[0][3], 'ok');
});

test('能力级超时：预算传给 MCP 调用，且不把 timeoutMs 当业务参数发给远端工具', async () => {
    const seen: any[] = [];
    const {deps} = makeDeps({
        mcpMod: {
            routeInfo: () => ({server: 'srv', rawName: 'search'}),
            callTool: async () => 'text',
            callToolDetailed: async (name: any, args: any, _sessionId: any, timeoutMs: any) => {
                seen.push({name, args, timeoutMs});
                return {text: 'ok', isError: false, image: null};
            },
        },
        externalMcpToolNames: () => ['mcp__srv__search'],
    });
    const exec = createExternalToolExec(deps);
    const out = await exec.invokeBackend(
        {source: 'srv', tool: 'search', publicName: 'mcp__srv__search'},
        {query: 'q', model: 'x', timeoutMs: 45000, workspace: 'D:/ws'},
        {session: {id: 's'}},
    );
    assert.equal(out.ok, true);
    assert.equal(seen.length, 1, '一次调用只发一次 MCP 请求');
    assert.equal(seen[0].timeoutMs, 45000, '超时必须作为独立预算传给调用层');
    assert.equal('timeoutMs' in seen[0].args, false, 'timeoutMs 是调度参数，绝不发给远端工具');
    assert.equal('model' in seen[0].args, false, 'model 同样只在本地用于点名');
    assert.equal(seen[0].args.query, 'q');
});

test('desktop transport disconnect after write dispatch does not fall back or invite replay', async () => {
    const {deps,calls} = makeDeps({desktopMod:ACTIVE});
    let rpc=0;
    withAttach(deps, () => { rpc++; throw new Error('MCP connection closed'); });
    const result = await createExternalToolExec(deps).invokeMcpToolWithApproval(
        'mcp__windows__Click', {label:3}, {session:{id:'private-synthetic'}});
    assert.equal(rpc,1);
    assert.equal(result.ok,false);
    assert.equal(result.denied,true);
    assert.match(result.message,/DESKTOP_RESULT_UNKNOWN retryable=no.*\n.*不得重发/);
    assert.equal(calls.mcpLog[0][3], 'error');
});
