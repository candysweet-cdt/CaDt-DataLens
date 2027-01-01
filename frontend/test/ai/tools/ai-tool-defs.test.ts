// ai-tool-defs 工具表测试：按档位 / 计划模式决定哪些工具下发。
// 重点锁住「计划模式只给 propose_patch 的预检形态、不给任何写工具」这条约定，
// 以及「新增工具必须写进目录」的作者规则（.cadt/memory/ai-tool-catalog-rule.md）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {AI_TOOL_CATALOG, AI_TOOL_DEFS, AI_TOOL_GROUPS, CHAT_TOOL_SURFACE, buildSpawnAgentDef, createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {externalCapabilityUsable} from '../../../src/ai/tools/ai-external-tools.ts';
import {prepareToolCall} from '../../../src/ai/tools/ai-tool-contract.ts';
import {memberToolDefs} from '../../../src/ai/group/ai-group-tools.ts';
import {registerAgentRun, unregisterAgentRun} from '../../../src/ai/session/ai-agent-run-guard.ts';
import {isPlanModeDeniedTool} from '../../../src/ai/tools/ai-plan-mode-guard.ts';
import {capabilityOfTool, resolveScopePolicy} from '../../../src/ai/security/permission-policy.ts';

test('spawn_agent：默认目标与具名模型分别下发思考档位，无候选仍可指定', () => {
    const choices = Object.assign([{ref: 'p|m', model: 'm', label: 'M', reasoning: ['low', 'high']}], {defaultReasoning: ['none', 'on']});
    const def = buildSpawnAgentDef(choices, 10);
    assert.match(def.description, /none\/on/);
    assert.match(def.description, /low\/high/);
    assert.equal(buildSpawnAgentDef([], 10).parameters.properties.reasoning.type, 'string');
});

const {toolsForScope} = createAIToolDefs({appControlOn: () => false});
// src 把第三个形参 session 定成必填（无会话上下文的调用传 undefined，行为与原来一致）
const names = (scope, planMode) => toolsForScope(scope, planMode, undefined).map((t) => t.name);

test('内置工具的可选枚举不能只有一个强制选项，数组必须声明元素结构', () => {
    function visit(schema: any, key: string, required: boolean) {
        if (!required && schema.enum) assert.ok(schema.enum.length > 1, key);
        if (schema.type === 'array') {
            assert.ok(schema.items, key);
            visit(schema.items, key + '[]', true);
        }
        for (const [field, child] of Object.entries(schema.properties || {})) {
            visit(child, key + '.' + field, schema.required?.includes(field) || false);
        }
    }
    for (const def of Object.values(AI_TOOL_DEFS)) visit(def.parameters, def.name, true);
    assert.deepEqual(AI_TOOL_DEFS.worktree_manage.parameters.properties.provider.enum, ['auto', 'snapshot']);
    assert.ok(AI_TOOL_DEFS.session_list.parameters.properties.state.enum.includes('all'));
    assert.deepEqual(AI_TOOL_DEFS.session_list.parameters.properties.relation.enum, ['all', 'children', 'parent', 'siblings']);
});

test('spawn_agent 显式关闭隔离、自动选择后端，旧调用仍可省略', () => {
    const params = buildSpawnAgentDef([], 10).parameters;
    assert.deepEqual(params.properties.isolation.enum, ['none', 'worktree']);
    assert.deepEqual(params.properties.provider.enum, ['auto', 'snapshot']);
    assert.deepEqual(params.required, ['name', 'task']);
});

test('buildSpawnAgentDef：默认轮次取自设置，模型看到的是真实值而不是写死的 200', () => {
    // 收到的 def 是「参数表按会话动态拼过」的载荷，model 只在有候选时才有 → any
    const with120: any = buildSpawnAgentDef([], 120);
    assert.ok(with120.parameters.properties.maxRounds.description.includes('default 120'),
        '设置改了默认轮次，工具描述必须跟着变');
    assert.ok(!with120.parameters.properties.maxRounds.description.includes('default 200'),
        '不能同时留着旧默认值');
    // 无设置值（0 / 未传）时保留静态基线
    for (const value of [undefined, 0, null]) {
        const base = buildSpawnAgentDef([], value);
        assert.ok(base.parameters.properties.maxRounds.description.includes('default 200'), '缺省仍是 200');
    }
    // 不污染常量对象：def 是新建的，AI_TOOL_DEFS.spawn_agent 保持原样
    assert.ok(AI_TOOL_DEFS.spawn_agent.parameters.properties.maxRounds.description.includes('default 200'));
    // 没候选时不出现 model 参数；有候选才拼进去
    assert.equal(with120.parameters.properties.model, undefined);
    const withModel: any = buildSpawnAgentDef([{ref: 'a|b', label: '便宜模型', model: 'm1'}], 60);
    assert.ok(withModel.parameters.properties.model, '有候选要加 model 参数');
    assert.ok(withModel.description.includes('「m1」（便宜模型）'), '候选清单要写进描述');
    assert.ok(withModel.parameters.properties.maxRounds.description.includes('default 60'));
    // 默认档的语义必须写全：省略模型 = 设置里的默认子代理模型，而该设置未配置时跟随派出方会话
    // （代码三级优先 ai-subagents.ts 的 pickedModel || subAgentModelTarget() || profileOf(parentSession)）。
    assert.ok(withModel.description.includes("follows the dispatching session's model when unset"),
        '描述要写明未配置默认子代理模型时继承派出方会话的模型');
});

test('buildSpawnAgentDef：def 仍是纯 name/description/parameters 载荷', () => {
    const def = buildSpawnAgentDef([{ref: 'a|b', label: 'L', model: 'm'}], 80);
    assert.deepEqual(Object.keys(def).sort(), ['description', 'name', 'parameters']);
    assert.deepEqual(Object.keys(def.parameters).sort(), ['properties', 'required', 'type']);
});

test('目录一致性：每个工具定义必须写进目录，目录条目必须指向存在的工具', () => {
    const defs = Object.keys(AI_TOOL_DEFS);
    const catalog = Object.keys(AI_TOOL_CATALOG);
    const missing = defs.filter((name) => !catalog.includes(name));
    assert.deepEqual(missing, [], 'AI_TOOL_DEFS 有工具漏写 <tool_catalog> 目录：' + missing.join(', '));
    const orphan = catalog.filter((name) => !defs.includes(name));
    assert.deepEqual(orphan, [], 'AI_TOOL_CATALOG 有条目指向不存在的工具：' + orphan.join(', '));
});

test('目录一致性：组键必须在注册表里且唯一，每个条目有文案', () => {
    const keys = AI_TOOL_GROUPS.map((group) => group.key);
    assert.equal(new Set(keys).size, keys.length, 'AI_TOOL_GROUPS 组键重复');
    for (const group of AI_TOOL_GROUPS) {
        assert.ok(group.title, '组 ' + group.key + ' 缺标题');
    }
    for (const [name, entry] of Object.entries(AI_TOOL_CATALOG)) {
        assert.ok(keys.includes(entry.group), name + ' 的组键 ' + entry.group + ' 不在注册表');
        assert.ok(entry.blurb && entry.blurb.trim(), name + ' 缺目录文案');
    }
});

test('载荷纯净：toolsForScope 下发的 def 只含 name/description/parameters', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            for (const def of toolsForScope(scope, planMode, undefined)) {
                assert.deepEqual(
                    Object.keys(def).sort(),
                    ['description', 'name', 'parameters'],
                    def.name + ' 的下发载荷混入额外字段（目录数据必须独立成表）',
                );
            }
        }
    }
});

test('generate_*：能力槽有可用后端才下发，计划模式不注入，check_gen 随同', () => {
    const make = (genOn) => createAIToolDefs({
        appControlOn: () => false,
        externalToolsOn: (cap, scope, plan) => genOn
            && (cap === 'image' || cap === 'video')
            && externalCapabilityUsable(cap, 'on', scope, plan),
    }).toolsForScope;
    const on = make(true);
    const off = make(false);
    for (const scope of ['edit', 'auto', 'full']) {
        const enabled = on(scope, false, undefined).map((t) => t.name);
        for (const name of ['generate_image', 'generate_video', 'check_gen']) {
            assert.ok(enabled.includes(name), scope + ' 档未下发 ' + name);
        }
        assert.deepEqual(off(scope, false, undefined).map((t) => t.name).filter((n) => n.startsWith('generate') || n === 'check_gen'),
            [], '能力槽关闭时不应下发生成工具：' + scope);
    }
    assert.ok(!on('read', false, undefined).some((t) => t.name === 'generate_image'), '只读档不下发 generate_image');
    const plan = on('read', true, undefined).map((t) => t.name);
    assert.ok(!plan.includes('generate_image'), '计划模式不下发 generate_image');
    assert.ok(!plan.includes('generate_video'), '计划模式不下发 generate_video');
    assert.ok(!plan.includes('check_gen'), '计划模式不下发 check_gen');
});

test('认知索引三件：未启用时工具表与目录都不出现；启用后 read/status 全档、edit 写档非计划', () => {
    const cog = ['cognition_read', 'cognition_edit', 'cognition_status'];
    const off = createAIToolDefs({appControlOn: () => false, cognitionOn: () => false});
    const on = createAIToolDefs({appControlOn: () => false, cognitionOn: () => true});
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            const hit = off.toolsForScope(scope, planMode, undefined).map((t) => t.name).filter((n) => cog.includes(n));
            assert.deepEqual(hit, [], '未启用不得下发认知工具：' + scope + (planMode ? ' 计划模式' : ''));
        }
    }
    const offText = off.toolCatalogText('full', false, undefined);
    assert.ok(!/cognition/i.test(offText), '未启用时工具目录不应出现认知索引条目');
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        const list = on.toolsForScope(scope, false, undefined).map((t) => t.name);
        assert.ok(list.includes('cognition_read') && list.includes('cognition_status'), scope + ' 档缺认知只读工具');
        assert.equal(list.includes('cognition_edit'), scope !== 'read', scope + ' 档 cognition_edit 下发口径不符');
    }
    assert.ok(!on.toolsForScope('full', true, undefined).map((t) => t.name).includes('cognition_edit'),
        '计划模式不下发 cognition_edit');
});

test('toolCatalogText：按档位过滤、合并同文案相邻工具、含会话新组', () => {
    const catalogText = createAIToolDefs({appControlOn: () => false}).toolCatalogText;
    const read = catalogText('read', false, undefined);
    assert.ok(read.includes('- list_dir: List directory entries and file sizes; depth 2-8 recurses into a tree'));
    assert.ok(read.includes('- memory_list / memory_read / memory_write: Cross-session facts and conclusions'));
    assert.ok(read.includes('## Sessions, reminders, and notifications'));
    assert.ok(read.includes('- reminder_add / reminder_list / reminder_update / reminder_remove:'));
    assert.ok(!read.includes('## File writes'), '只读档非计划模式不应出现写组');
    assert.ok(!read.includes('- write_file'));

    const plan = catalogText('read', true, undefined);
    assert.ok(plan.includes('## Patch preview (dry run only)'), '计划模式只展示补丁预检');
    assert.ok(plan.includes('- propose_patch:'));
    assert.ok(!plan.includes('- reminder_add'), '计划模式不下发 reminder_add');
    assert.ok(plan.includes('- reminder_list:'), '计划模式保留 reminder_list（只读）单列一行');
});

test('toolCatalogText：app_control 与 MCP 工具按可用性出现，结构段完整', () => {
    const withoutApp = createAIToolDefs({appControlOn: () => false}).toolCatalogText('full', false, undefined);
    assert.ok(!withoutApp.includes('## App UI (current window)'));
    assert.ok(!withoutApp.includes('## External MCP servers (third-party tools)'));
    const withAll = createAIToolDefs({
        appControlOn: () => true,
        mcpToolDefs: () => [{name: 'mcp__demo_lookup', description: '演示', input_schema: {type: 'object'}}],
    }).toolCatalogText('full', false, undefined);
    assert.ok(withAll.includes('## App UI (current window)'));
    assert.ok(withAll.includes('## External MCP servers (third-party tools)'));
    assert.ok(withAll.includes('Dispatch rules:'));
    assert.ok(withAll.includes('Typical task → tool chain:'));
    assert.ok(withAll.endsWith('</tool_catalog>'));
});

test('计划模式：只读/写档都给 propose_patch（预检用），但不给任何写工具', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        const list = names(scope, true);
        assert.ok(list.includes('propose_patch'), scope + ' 计划模式应可用 propose_patch');
        for (const tool of ['write_file', 'edit_file', 'run_command', 'background_command', 'browser_click', 'todo_write']) {
            assert.ok(!list.includes(tool), scope + ' 计划模式不应下发 ' + tool);
        }
    }
});

test('非计划模式：写工具与 propose_patch 按档位下发', () => {
    for (const scope of ['edit', 'auto', 'full']) {
        const list = names(scope, false);
        for (const tool of ['write_file', 'edit_file', 'propose_patch', 'run_command']) {
            assert.ok(list.includes(tool), scope + ' 应下发 ' + tool);
        }
    }
    const readOnly = names('read', false);
    for (const tool of ['write_file', 'edit_file', 'propose_patch']) {
        assert.ok(!readOnly.includes(tool), '只读档不应下发 ' + tool);
    }
});

test('timer_list：所有权限档与计划模式都下发只读时钟，且不接受任何参数', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.ok(names(scope, planMode).includes('timer_list'), scope + ' / planMode=' + planMode + ' 应下发 timer_list');
        }
    }
    const def = toolsForScope('read', false, undefined).find((t) => t.name === 'timer_list');
    assert.deepEqual(Object.keys(def.parameters.properties), [], 'timer_list 是纯快照，不接受参数');
    assert.match(AI_TOOL_DEFS.timer_list.description, /Read-only/);
    assert.match(AI_TOOL_DEFS.timer_list.description, /do not call it repeatedly/);
    assert.ok(AI_TOOL_CATALOG.timer_list, '工具目录必须登记 timer_list');
});

test('list_dir：depth 参数递归列子目录，缺省仍是单层', () => {
    const def = toolsForScope('read', false, undefined).find((t) => t.name === 'list_dir');
    assert.deepEqual(Object.keys(def.parameters.properties), ['path', 'depth']);
    // P2-1：depth 的缺省/depth 上限细节只在参数说明里写一次
    assert.match(AI_TOOL_DEFS.list_dir.parameters.properties.depth.description, /omitted\/1 lists one level/,
        '参数说明要写清缺省行为不变');
    assert.match(AI_TOOL_DEFS.list_dir.parameters.properties.depth.description, /400 entries/,
        '参数说明要交代条目预算，别让模型以为无限递归');
    assert.match(AI_TOOL_DEFS.list_dir.description, /one recursive call/,
        '描述要明确「一次递归代替逐层调用」的行为指引');
});

test('read_reference：仅绑定本地工作区的主会话四档逐次审批，计划模式仍可只读', () => {
    const api = createAIToolDefs({appControlOn: () => false});
    const owner = {id: 'ref-owner', workspace: 'D:/project', mode: 'work'};
    const has = (s: unknown, scope = 'full', plan = false) => api.toolsForScope(scope, plan, s).some(t => t.name === 'read_reference');
    const def = AI_TOOL_DEFS.read_reference;
    assert.deepEqual(def.parameters.required, ['ref']);
    assert.deepEqual(Object.keys(def.parameters.properties), ['ref', 'view', 'offset', 'limit']);
    assert.equal(def.parameters.additionalProperties, false);
    assert.deepEqual(def.parameters.properties.view.enum, ['summary', 'content']);
    assert.match(def.description, /session_read/);
    assert.equal(AI_TOOL_CATALOG.read_reference.group, 'read');
    assert.equal(isPlanModeDeniedTool('read_reference'), false);
    assert.ok(!memberToolDefs().some((t: any) => t.name === 'read_reference'));
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        assert.equal(resolveScopePolicy(capabilityOfTool('read_reference', 'read'), scope), 'ask');
        for (const plan of [false, true]) {
            assert.ok(has(owner, scope, plan));
            assert.match(api.toolCatalogText(scope, plan, owner), /- read_reference: .*approval/);
        }
    }
    assert.ok(has({...owner, workspace: '/fixture'}));
    assert.ok(!has(owner, 'unknown'));
    for (const extra of [{sideOf: 'main', sideChatMode: 'work'}, {parentSessionId: 'main'}, {agentParentId: 'main'},
        {groupId: 'group'}, {mode: 'group'}, {archivedAt: 1}, {readOnly: true}, {mode: 'chat', workTools: true}, {noWorkspace: true},
        {workspace: ''}, {workspace: '../local'}, {workspace: 'https://host/'}, {workspace: '//host/share'},
        {workspace: 'D:/project/../other'}, {workspace: 'mock://demo'}]) {
        const other = {...owner, ...extra};
        assert.equal(has(other), false, JSON.stringify(extra));
        assert.doesNotMatch(api.toolCatalogText('full', false, other), /read_reference/);
    }
    registerAgentRun({sessionId: owner.id, runId: 'cli', root: owner.workspace, allowlist: ['read_reference']});
    try { assert.equal(has(owner), false); } finally { unregisterAgentRun(owner.id); }
});

test('read_file：仅 path 必填，四个窗口字段可选，描述给出三种最短写法', () => {
    const def = AI_TOOL_DEFS.read_file;
    assert.deepEqual(def.parameters.required, ['path']);
    for (const key of ['offset', 'limit', 'startLine', 'endLine']) {
        assert.equal(def.parameters.properties[key].type, 'integer');
        assert.match(def.parameters.properties[key].description, /Optional/);
    }
    assert.match(def.description, /\{"path":"path\/to\/file"\}/);
    assert.match(def.description, /"startLine":1,"endLine":130/);
    assert.match(def.description, /"offset":0,"limit":8000/);
    assert.match(def.description, /Omit unused fields/);
});

test('计划模式仍保留只读探索与子代理', () => {
    const list = names('read', true);
    for (const tool of ['list_dir', 'read_file', 'search_text', 'spawn_agent']) {
        assert.ok(list.includes(tool), '计划模式应保留 ' + tool);
    }
});

test('read_image：只读档与计划模式都下发，且必须登记目录', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.ok(names(scope, planMode).includes('read_image'),
                scope + ' / planMode=' + planMode + ' 应下发 read_image（只读能力，不该被档位挡住）');
        }
    }
    const def = toolsForScope('read', false, undefined).find((tool) => tool.name === 'read_image');
    assert.deepEqual(Object.keys(def.parameters.properties), ['path'], 'read_image 只接受 path');
    assert.match(AI_TOOL_DEFS.read_image.description, /read_file/, '描述里要点明与 read_file 的分工');
    assert.match(AI_TOOL_DEFS.read_image.description, /800–1600 token/, '描述里要写上下文成本');
    assert.equal(AI_TOOL_CATALOG.read_image.group, 'read', 'read_image 属于只读组');
    // 目录文案必须真的描述「看画面」，别退回成读文本
    assert.match(AI_TOOL_CATALOG.read_image.blurb, /picture/);
});

test('read_video：只读档与计划模式都下发，且必须登记目录', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.ok(names(scope, planMode).includes('read_video'),
                scope + ' / planMode=' + planMode + ' 应下发 read_video（只读能力，不该被档位挡住）');
        }
    }
    const def = toolsForScope('read', false, undefined).find((tool) => tool.name === 'read_video');
    assert.deepEqual(Object.keys(def.parameters.properties), ['path'], 'read_video 只接受 path');
    assert.match(AI_TOOL_DEFS.read_video.description, /read_file/, '描述里要点明与 read_file 的分工');
    assert.match(AI_TOOL_DEFS.read_video.description, /read_image/, '描述里要点明与 read_image 的分工');
    assert.match(AI_TOOL_DEFS.read_video.description, /4000 token/, '描述里要写上下文成本');
    assert.match(AI_TOOL_DEFS.read_video.description, /mp4/, '描述里要写格式限制');
    assert.match(AI_TOOL_DEFS.read_video.description, /no video input enabled/, '描述里要写模型未勾选视频输入时的行为');
    assert.equal(AI_TOOL_CATALOG.read_video.group, 'read', 'read_video 属于只读组');
    assert.match(AI_TOOL_CATALOG.read_video.blurb, /mp4/);
});

test('read_video 按会话视频能力裁剪：不支持时工具与目录链一起消失', () => {
    const session = {id: 's-video'};
    const capable = (enabled) => createAIToolDefs({
        appControlOn: () => false,
        videoCapableOf: (s) => s === session && enabled,
    });
    const has = (enabled, scope, planMode) =>
        capable(enabled).toolsForScope(scope, planMode, session).some((t) => t.name === 'read_video');
    // 支持视频：所有档位与计划模式都下发（与旧行为一致）
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.equal(has(true, scope, planMode), true, scope + ' / ' + planMode + ' 支持视频应下发 read_video');
        }
    }
    // 不支持视频：所有档位与计划模式都不下发
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.equal(has(false, scope, planMode), false, scope + ' / ' + planMode + ' 不支持视频不该下发 read_video');
        }
    }
    // 目录：能力判定必须透传到 toolCatalogText，否则"看视频"工具链仍会错误展示
    const catalogOn = capable(true).toolCatalogText('read', false, session);
    const catalogOff = capable(false).toolCatalogText('read', false, session);
    assert.match(catalogOn, /read_video/, '支持视频时目录含 read_video');
    assert.match(catalogOn, /Watch a video/, '支持视频时目录含"看视频"工具链');
    assert.doesNotMatch(catalogOff, /read_video/, '不支持视频时目录不该出现 read_video');
    assert.doesNotMatch(catalogOff, /Watch a video/, '不支持视频时目录不该出现"看视频"工具链');
    // 顺序稳定：下发列表里 read_video 仍紧跟 read_image
    const enabledNames = capable(true).toolsForScope('read', false, session).map((t) => t.name);
    assert.equal(enabledNames[enabledNames.indexOf('read_video') - 1], 'read_image', 'read_video 应紧跟 read_image');
});

test('网图走 read_image：描述里写明 URL 通道，web_fetch 把图片指向它', () => {
    // web_fetch 遇到 image/* 只会报错，模型必须知道改投 read_image（否则就像 那张
    // picsum 链接：报一次失败后只能猜「URL 有效但看不了」）。
    assert.match(AI_TOOL_DEFS.read_image.description, /URL/, 'read_image 描述要写明接受公网图片 URL');
    assert.match(AI_TOOL_DEFS.read_image.parameters.properties.path.description, /URL/,
        'path 参数描述要点明可传 URL（模型只看参数说明也会填）');
    assert.match(AI_TOOL_DEFS.web_fetch.description, /read_image/, 'web_fetch 描述要把图片链接指向 read_image');
    // 不新增 url 参数：少一个字段就少一次填错
    assert.deepEqual(Object.keys(AI_TOOL_DEFS.read_image.parameters.properties), ['path'],
        'read_image 仍只接受 path（URL 走同一个入参）');
});

test('外部工具来源：off 不注册；全档类能力按槽下发；tts 写档 + 非计划', () => {
    const modesFor = (modes) => (cap, scope, planMode) =>
        externalCapabilityUsable(cap, modes[cap] || 'off', scope, planMode);
    const tools = (modes) => createAIToolDefs({appControlOn: () => false, externalToolsOn: modesFor(modes)}).toolsForScope;
    const namesOf = (modes, scope, planMode) => tools(modes)(scope, planMode, undefined).map((t) => t.name);

    const allOff = namesOf({}, 'full', false);
    for (const name of ['web_search', 'web_fetch', 'ocr', 'text_to_speech', 'transcribe_audio']) {
        assert.ok(!allOff.includes(name), '来源关闭时不应注册 ' + name);
    }
    const on = namesOf({search: 'on', fetch: 'on'}, 'read', true);
    assert.ok(on.includes('web_search') && on.includes('web_fetch'), '搜索/抓取全档可用（含只读档与计划模式）');
    assert.ok(!on.includes('ocr'), '未启用的 OCR 不应下发');

    const speech = namesOf({ocr: 'on', asr: 'on', tts: 'on'}, 'read', false);
    assert.ok(speech.includes('ocr') && speech.includes('transcribe_audio'), 'OCR / ASR 只读档可用');
    assert.ok(!speech.includes('text_to_speech'), 'TTS 写工作区产物，只读档不下发');
    assert.ok(!namesOf({tts: 'on'}, 'edit', true).includes('text_to_speech'), '计划模式不下发 TTS');
    assert.ok(namesOf({tts: 'on'}, 'edit', false).includes('text_to_speech'), '写档非计划模式下发 TTS');
});

test('write_worklog：标题只写索引里那一句，细节留给 summary', () => {
    const def = AI_TOOL_DEFS.write_worklog;
    // 标题会进 .cadt/logs/{YYYY}/{MM}/INDEX.md，索引一行一条，长了就退化成正文复制
    assert.match(def.description, /month index/, '描述要点明标题进索引、索引只显示标题');
    assert.match(def.parameters.properties.title.description, /≤40/,
        '标题要限长：索引行只放这一句');
    assert.match(def.parameters.properties.title.description, /summary/,
        '标题描述要把细节推向 summary');
    assert.match(def.parameters.properties.summary.description, /Detail summary/,
        'summary 是细节摘要，不是第二份标题');
    assert.ok(def.parameters.required.includes('title') && !def.parameters.required.includes('summary'),
        '标题必填、摘要可选');
});

test('任务提醒与任务清单：描述里互相写清分工，避免把拆步塞进提醒', () => {
    assert.match(AI_TOOL_DEFS.reminder_add.description, /todo_write/,
        'reminder_add 描述要把拆步场景指向 todo_write');
    assert.doesNotMatch(AI_TOOL_DEFS.reminder_add.description, /拆步后怕丢步骤/,
        '不能再把「长任务拆步」说成提醒的用途');
    assert.match(AI_TOOL_DEFS.todo_write.description, /reminder_add/,
        'todo_write 描述要把零散备忘指向 reminder_add');
});

// 英文化护栏：工具描述已全部改为英文，允许保留的中文只剩界面专有名词
// （「快捷便签」「任务提醒」「应用页面 → 外部工具」等用户要照着找的词），总量按字符锁定。
// 只许减不许增：新增工具写中文描述会让模型侧中英混排回归，这条会直接红。
// 现网实测 645 字（工具级 + 参数级合计），基线留 55 字余量。
const DESCRIPTION_CJK_BASELINE = 700;

test('工具描述的中文字符总量不回升（英文化护栏，基线只减不增）', () => {
    const CJK_RE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/g;
    let total = 0;
    const offenders = [];
    for (const [name, def] of Object.entries(AI_TOOL_DEFS)) {
        const texts = [def.description];
        // Object.values 的静态类型是 unknown[]：这里的 spec 是参数 schema，取值前断言成 any
        for (const spec of Object.values((def.parameters && def.parameters.properties) || {}) as any[]) {
            if (spec && typeof spec.description === 'string') texts.push(spec.description);
        }
        for (const text of texts) {
            const hits = String(text || '').match(CJK_RE) || [];
            total += hits.length;
            if (hits.length > 40) offenders.push(name + '（' + hits.length + ' 字）');
        }
    }
    assert.ok(total <= DESCRIPTION_CJK_BASELINE,
        '工具描述中文字符从 645 涨到 ' + total + '：新增描述请写英文（界面专有名词除外）');
    assert.deepEqual(offenders, [],
        '单个工具的中文描述超过 40 字，多半是整句中文漏翻：' + offenders.join(', '));
});


test('toolCatalogText：仅向有会话投递能力的模型提示关系查询和追问限制', () => {
    const api = createAIToolDefs({appControlOn: () => false});
    const text = api.toolCatalogText('full', false, undefined);
    for (const relation of ['children', 'parent', 'siblings']) assert.ok(text.includes('"' + relation + '"'));
    assert.ok(text.includes('Ask-mode side chats cannot call tools to reply'));
    assert.ok(!api.toolCatalogText('read', false, undefined).includes('session_list(relation='));
});

test('toolCatalogText：工具纠错规则已写入 Dispatch rules，旧的单句规则已替换', () => {
    const text = createAIToolDefs({appControlOn: () => false}).toolCatalogText('full', false, undefined);
    for (const rule of [
        'Read the complete tool error before retrying.',
        'an omitted field is not the same as 0, false, "" or null unless the tool says so.',
        'Mutually exclusive argument groups: remove the unused fields entirely, do not zero them.',
        'Same validation error twice: change approach or use another tool instead of tweaking values.',
        'Never turn a failed read-only call into a write unless the user asked for modification.',
    ]) {
        assert.ok(text.includes(rule), '缺少纠错规则：' + rule);
    }
    assert.ok(!text.includes('After a failure, fix the arguments or use another path first'),
        '旧的单句规则应已替换，避免同一规则出现两套措辞');
});

test('read_file 定义：仅 path 必填，描述的三种写法都能通过契约校验', () => {
    assert.deepEqual(AI_TOOL_DEFS.read_file.parameters.required, ['path']);
    const cases = [
        {path: 'README.md'},
        {path: 'README.md', startLine: 1, endLine: 130},
        {path: 'README.md', offset: 0, limit: 8000},
        {path: 'README.md', startLine: 1, endLine: 130, offset: 0, limit: 65536},
    ];
    for (const args of cases) {
        assert.equal(prepareToolCall('read_file', args, AI_TOOL_DEFS.read_file).ok, true,
            'docs 示例应通过契约：' + JSON.stringify(args));
    }
});

test('聊天工具面：聊天会话默认只下发聊天面 + work_tools 入口，工作会话不受影响', () => {
    const api = createAIToolDefs({appControlOn: () => true, externalToolsOn: () => true});
    const chat = {id: 'c1', mode: 'chat', noWorkspace: true, scope: 'edit'};
    const list = api.toolsForScope('edit', false, chat).map((t) => t.name);
    // 工作态工具在聊天面里一个都不出现
    for (const tool of ['edit_file', 'delete_path', 'run_command', 'background_command', 'terminal', 'todo_write',
        'propose_patch', 'worktree_manage', 'spawn_agent', 'agent_tree', 'wait_agent', 'session_list', 'session_send',
        'code_outline', 'write_worklog', 'env_list', 'env_create', 'windows_control_mode']) {
        assert.ok(!list.includes(tool), '聊天面不应下发 ' + tool);
    }
    // 聊天里会用到的照常给
    for (const tool of ['read_file', 'read_image', 'web_search', 'web_fetch', 'generate_image', 'memory_write',
        'reminder_add', 'app_control', 'browser_click', 'browser_evaluate', 'skill_use', 'write_file', 'plan_mode']) {
        assert.ok(list.includes(tool), '聊天面应下发 ' + tool);
    }
    assert.ok(list.includes('work_tools'), '聊天会话必须有 work_tools 入口');
    // 聊天面是白名单：除入口外每个下发的名字都在表里；表里每个名字都有对应定义（防手滑写错名字永远不下发）
    assert.deepEqual(list.filter((name) => name !== 'work_tools' && !CHAT_TOOL_SURFACE.has(name)), []);
    for (const name of CHAT_TOOL_SURFACE) assert.ok(AI_TOOL_DEFS[name], 'CHAT_TOOL_SURFACE 里的 ' + name + ' 没有对应工具定义');
    // 档位裁剪照旧：只读档的聊天面没有写文件 / 页面操作工具（记忆、偏好这类会话内写入全档都有）
    const readOnly = api.toolsForScope('read', false, {...chat, scope: 'read'}).map((t) => t.name);
    for (const tool of ['write_file', 'browser_click', 'browser_evaluate', 'edit_file']) {
        assert.ok(!readOnly.includes(tool), '只读档的聊天面不应下发 ' + tool);
    }
    // 生图 / 生视频只要能力槽有后端就全档下发（审批按写工具档），聊天面照旧保留
    assert.ok(readOnly.includes('memory_write') && readOnly.includes('web_search') && readOnly.includes('generate_image'),
        '只读档的聊天面保留记忆写入、联网与生图');
    assert.ok(readOnly.includes('work_tools'), '入口全档下发（只读档进入后也拿不到写工具，但拿得到读类工作工具）');
});

test('聊天工具面：进入工作面后 = 当前档位的完整工具表；目录跟随；工作会话看不到入口', () => {
    const api = createAIToolDefs({appControlOn: () => true, externalToolsOn: () => true});
    const chat = {id: 'c1', mode: 'chat', noWorkspace: true, scope: 'edit'};
    const workNames = api.toolsForScope('edit', false, {id: 'w1', mode: 'work'}).map((t) => t.name);
    const entered = api.toolsForScope('edit', false, {...chat, workTools: true}).map((t) => t.name);
    assert.deepEqual(entered.filter((name) => name !== 'work_tools').sort(), workNames.slice().sort(),
        '聊天会话开启工作工具后应与同档位的工作会话拿到同一张表（只多出入口自身）');
    assert.ok(!workNames.includes('work_tools'), '工作会话不下发 work_tools 入口');
    // 旧会话没有 mode 字段：按工作会话处理，不受聊天面影响
    assert.deepEqual(api.toolsForScope('edit', false, {id: 'legacy'}).map((t) => t.name).sort(), workNames.slice().sort());
    // 目录从 toolsForScope 反推：工作态的组与工具链整段消失
    const catalog = api.toolCatalogText('edit', false, chat);
    for (const gone of ['- edit_file:', '- run_command:', '- worktree_manage:', 'Terminal and processes']) {
        assert.ok(!catalog.includes(gone), '聊天面的目录不应出现：' + gone);
    }
    assert.ok(catalog.includes('work_tools'), '目录要列出 work_tools 入口');
    assert.ok(api.toolCatalogText('edit', false, {...chat, workTools: true}).includes('- edit_file:'), '开启后目录跟随出现 edit_file');
});

test('顾问仅限工作会话：聊天即使有旧配置并展开工作工具也不下发、不列入目录', () => {
    const api = createAIToolDefs({appControlOn: () => true, externalToolsOn: () => true, advisorAvailable: () => true});
    const session = {id: 'c1', mode: 'chat', advisorModelRef: 'a2|strong'};
    for (const workTools of [false, true]) {
        const chat = {...session, workTools};
        assert.ok(!api.toolsForScope('edit', false, chat).some(t => t.name === 'consult_advisor'));
        assert.ok(!api.toolCatalogText('edit', false, chat).includes('consult_advisor'));
    }
    assert.ok(api.toolsForScope('edit', false, {...session, mode: 'work'}).some(t => t.name === 'consult_advisor'));
});

test('每个工具都要归类：聊天面（CHAT_TOOL_SURFACE）或工作面（这里显式登记）', () => {
    // 新增工具时二选一：进 CHAT_TOOL_SURFACE（聊天会话默认可见），或登记进下面的工作面清单
    // （进入工作面后仍受会话类型限制，例如顾问仅限工作会话）。两边都不在 → 本测试红，逼一次明确决定，
    // 而不是悄悄漏进或漏出聊天面。运行时工具（MCP / 插件 / 桌面）不在 AI_TOOL_DEFS 里，一律按工作面处理。
    const workSurface = [
        'agent_compact', 'agent_send', 'agent_stop', 'agent_tree', 'background_command', 'check_command',
        'code_outline', 'cognition_edit', 'cognition_read', 'cognition_status', 'consult_advisor', 'delete_path', 'edit_file',
        'env_create', 'env_list',
        'propose_patch', 'read_reference', 'run_command', 'session_list', 'session_send', 'spawn_agent',
        'stop_command', 'terminal', 'todo_write', 'wait_agent', 'windows_control_mode', 'worktree_manage', 'write_worklog',
    ].sort();
    // work_tools 是入口本身：不属于聊天面白名单，对聊天会话始终下发
    const entry = 'work_tools';
    assert.ok(!CHAT_TOOL_SURFACE.has(entry));
    assert.deepEqual(
        Object.keys(AI_TOOL_DEFS).filter((name) => name !== entry && !CHAT_TOOL_SURFACE.has(name)).sort(),
        workSurface,
        '有工具既不在 CHAT_TOOL_SURFACE 也不在工作面清单里：新增工具请归类（进聊天面，或登记到这里）',
    );
    for (const name of workSurface) assert.ok(AI_TOOL_DEFS[name], '工作面清单里的 ' + name + ' 不存在（拼写漂移？）');
});
