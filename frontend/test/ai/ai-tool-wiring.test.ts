// ai-tool-wiring.test.ts —— 新增 AI 工具时的接线守卫。
//
// 背景：加工具漏接线**不会报错**，只会静默退化——目录里看不见它、永不下发、调用报「未知工具」、
// 卡头显示英文工具名和通用图标。人眼很难在 70 个工具里发现少了一个，所以由测试兜住。
//
// 覆盖五处（每处都对应一次真实踩坑）：
// 1. AI_TOOL_CATALOG + AI_TOOL_GROUPS：漏目录 → <tool_catalog> 里没有它，模型不知道有这个工具；
// group 写成未注册的 key 同样会静默丢（渲染按 AI_TOOL_GROUPS 遍历）。
// 2. toolsForScope：定义了却一次都没 push → 永不下发（四档 × 计划模式取并集判断）。
// 3. executeTool 分支（ai-panel.ts：存量工具 case 在包装层 executeToolInner，新工具走构造区
// toolRegistry 注册表，tool-action-registry P1）：两边都不在 → 模型调用时拿到「未知工具」。
// 4. 工具卡 toolMeta（ai-tool-cards.js）：漏了 → 卡头显示 `glob` 这种英文名 + 通用 doc 图标。
// 5. 图标名必须在 core/icons.js 注册：iconSvg 对未知名返回空串，图标位静默留白。
//
// 允许「执行不在 ai-panel.ts」的工具显式登记到 EXECUTED_ELSEWHERE（要写文件与原因）；
// 除此外任何缺口都直接红——守卫的意义就是逼人做一次明确决定，而不是靠记性。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AI_TOOL_CATALOG, AI_TOOL_DEFS, AI_TOOL_GROUPS, createAIToolDefs} from '../../src/ai/tools/ai-tool-defs.ts';
import {ICONS} from '../../src/core/icons.ts';
import {createReminderToolHandlers} from '../../src/ai/chat/ai-reminders.ts';
import {createReadToolHandlers} from '../../src/ai/tools/bundles/read-bundle.ts';
import {createReferenceToolHandlers} from '../../src/ai/tools/bundles/reference-bundle.ts';
import {createMemoryToolHandlers} from '../../src/ai/tools/bundles/memory-bundle.ts';
import {createBrowserToolHandlers} from '../../src/ai/tools/bundles/browser-bundle.ts';
import {createTimerToolHandlers} from '../../src/ai/tools/bundles/timer-bundle.ts';
import {createCognitionToolHandlers} from '../../src/ai/tools/bundles/cognition-bundle.ts';
import {createEnvToolHandlers} from '../../src/ai/tools/bundles/env-bundle.ts';
import {createTodoToolHandlers} from '../../src/ai/tools/bundles/todo-bundle.ts';
import {createFileWriteToolHandlers} from '../../src/ai/tools/bundles/file-write-bundle.ts';
import {createCommandToolHandlers} from '../../src/ai/tools/bundles/command-bundle.ts';
import {createPlanToolHandlers} from '../../src/ai/tools/bundles/plan-bundle.ts';
import {createGoalToolHandlers} from '../../src/ai/tools/bundles/goal-bundle.ts';
import {createAppControlToolHandlers} from '../../src/ai/tools/bundles/app-bundle.ts';
import {createExternalServiceToolHandlers} from '../../src/ai/tools/bundles/external-service-bundle.ts';
import {createGenToolHandlers} from '../../src/ai/tools/bundles/gen-bundle.ts';
import {createSpawnToolHandlers} from '../../src/ai/tools/bundles/spawn-bundle.ts';
import {createAdvisorToolHandlers} from '../../src/ai/tools/bundles/advisor-bundle.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const toolNames = Object.keys(AI_TOOL_DEFS);
const groupKeys = new Set(AI_TOOL_GROUPS.map((group) => group.key));

// 执行分支不在 ai-panel.ts 的工具：{工具名: '文件 · 原因'}。目前没有——新增时补理由，
// 不要为了让测试变绿而把分支写进别的 switch 里。
const EXECUTED_ELSEWHERE = {};

const read = (rel) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');

// 切出某个顶层函数体：从签名到下一个 4 空格缩进的函数声明（文件里的域函数都在这个缩进层）。
function sliceTopFunction(text, signature) {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到函数签名：' + signature);
    const rest = text.slice(start + signature.length);
    const next = /\n {4}(?:async )?function [A-Za-z_]/.exec(rest);
    return signature + (next ? rest.slice(0, next.index) : rest);
}

const panelSrc = stripTypes(read('ai/ai-panel.ts'));
// B7：执行体注册表的 bundles 数组搬进 tools-factory.ts；守卫改扫工厂源码，
// 但**接线仍在 ai-panel.ts**（下方单独断言 createToolsDomain 调用 + executeToolInner 查表），
// 所以删掉接线、或把 bundles 搬去别处而未登记，依然会红。
const registrySrc = read('ai/compose/tools-factory.ts');
// toolMeta / toolPrimary 已搬 ai-tool-card-parts.ts（P）
const cardSrc = read('ai/tools/ai-tool-cards.ts') + read('ai/tools/ai-tool-card-parts.ts');
const subSrc = read('ai/agent/ai-subagents.ts');

// executeTool 是生命周期钩子包装层（pre/post-tool-use 挂钩），真正的 case 分支在 executeToolInner
const executeBody = sliceTopFunction(panelSrc, 'async function executeTool(name, args, ctx) {') +
    sliceTopFunction(panelSrc, 'async function executeToolInner(name, args, ctx) {');
const metaBody = sliceTopFunction(cardSrc, 'function toolMeta(name: any, approval?: any) {');

const casesIn = (text) => new Set([...text.matchAll(/case '([a-z_][a-z0-9_]*)':/g)].map((m) => m[1]));
const executeCases = casesIn(executeBody);

// 注册表键提取（tool-action-registry P1）：B7 起构造区在 compose/tools-factory.ts，
// `const toolRegistry = createAIToolRegistry([...])` 的实参块用圆括号配对取整
// （不能用固定长度切片，会越界到下一个函数；手法同 main-file-size-guard 的
// factoryBlock）。块内提取单引号字符串前先剥掉 `===/!== 'function'` 比较字面量——迁移时随 case 带
// 进 run 闭包的守卫用了它，不剥会被误提成一个叫 function 的幽灵键。
function registryBlock(text) {
    const anchor = 'const toolRegistry = createAIToolRegistry([';
    const at = text.indexOf(anchor);
    assert.ok(at >= 0, '找不到 toolRegistry 构造区（构造块被改名或删除？）');
    let depth = 1; // anchor 尾部的 ( 已开启
    for (let i = at + anchor.length; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return text.slice(at, i + 1);
        }
    }
    assert.fail('toolRegistry 构造块没闭合');
    return '';
}
// 构造块文本：剥 typeof 比较字面量与注释行（注释里的引号串 / 工厂调用名不贡献，防假绿）
const toolRegistryBlock = registryBlock(registrySrc)
    .replace(/(?:===|!==)\s*'function'/g, '')
    .split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
// 域 bundle 行为化取键（tool-action-registry P3 首批启用）：域工厂 bundle 的键是裸标识符
// 对象键、不在构造块文本里，静态提取天然看不到——工厂被接进 bundles 数组才取键（接线事实
// 绑定），mock deps 真构造。删接线行 → 键消失 → 分支覆盖测试点名工具，不会假绿。
// 注：下面每处 `createXToolHandlers({} as any)` 的空 deps 都只用来取 handler 键名、不执行
// handler 体；真实 deps 是完整宿主端口形状，桩不完整是设计如此，故统一断为 any。
const registryKeys = new Set(
    [...toolRegistryBlock.matchAll(/'([a-z_][a-z0-9_]*)'/g)].map((m) => m[1])
        .concat(toolRegistryBlock.includes('createCognitionToolHandlers(')
            ? Object.keys(createCognitionToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createEnvToolHandlers(')
            ? Object.keys(createEnvToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createAppControlToolHandlers(')
            ? Object.keys(createAppControlToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createPlanToolHandlers(')
            ? Object.keys(createPlanToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createCommandToolHandlers(')
            ? Object.keys(createCommandToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createFileWriteToolHandlers(')
            ? Object.keys(createFileWriteToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createTodoToolHandlers(')
            ? Object.keys(createTodoToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createReminderToolHandlers(')
            ? Object.keys(createReminderToolHandlers({
                aiNowId: () => '',
                persistSessions: () => {},
                syncRemindersUI: () => {},
            }))
            : [])
        // 只读工具七件（AP-15a）：bundle 工厂的键同样是裸标识符对象键，靠接线事实取键
        .concat(toolRegistryBlock.includes('createReadToolHandlers(')
            ? Object.keys(createReadToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createReferenceToolHandlers(')
            ? Object.keys(createReferenceToolHandlers({} as any))
            : [])
        // 记忆 / 偏好 / 技能 / 通知 / 工作日志 / 会话检索六族（AP-15b）：同上，接线事实取键
        .concat(toolRegistryBlock.includes('createMemoryToolHandlers(')
            ? Object.keys(createMemoryToolHandlers({} as any))
            : [])
        // 内置浏览器族（AP-15c）：同上
        .concat(toolRegistryBlock.includes('createBrowserToolHandlers(')
            ? Object.keys(createBrowserToolHandlers({} as any))
            : [])
        // 计时器与定时任务（AP-15d）：同上
        .concat(toolRegistryBlock.includes('createTimerToolHandlers(')
            ? Object.keys(createTimerToolHandlers({} as any))
            : [])
        // B9：外部能力来源五工具（web_search / web_fetch / ocr / text_to_speech / transcribe_audio）
        // 与 spawn_agent。这一族原先都是 executeToolInner 的存量 switch case，收编进注册表后
        // 必须能被静态取到键，否则「执行分支覆盖」「switch 与注册表互斥」两条会同时误判。
        .concat(toolRegistryBlock.includes('createExternalServiceToolHandlers(')
            ? Object.keys(createExternalServiceToolHandlers({} as any))
            : [])
        .concat(toolRegistryBlock.includes('createGoalToolHandlers(')
            ? Object.keys(createGoalToolHandlers({complete: () => ''}))
            : [])
        .concat(toolRegistryBlock.includes('createSpawnToolHandlers(')
            ? Object.keys(createSpawnToolHandlers({} as any))
            : [])
        // 会话顾问：宿主按会话选型提供独立纯文本请求，咨询工具仍走注册表执行链。
        .concat(toolRegistryBlock.includes('createAdvisorToolHandlers(')
            ? Object.keys(createAdvisorToolHandlers({} as any))
            : [])
        // B9：生图 / 视频 / 查作业（工具名 → kind 的映射字面量在家里，不污染本静态提取）
        .concat(toolRegistryBlock.includes('createGenToolHandlers(')
            ? Object.keys(createGenToolHandlers({} as any))
            : []),
);

// toolMeta 的每个 case 是一条「verb + icon」的 return（write_file 的 verb 是三元表达式，
// 个别条目换行写），按 12 空格缩进切段再取这两个字段。
function parseToolMeta(body) {
    const out = new Map();
    for (const chunk of body.split(/\n {12}case '/).slice(1)) {
        const name = chunk.slice(0, chunk.indexOf("'"));
        const hit = /verb: ([\s\S]*?), icon: '([a-z-]+)'/.exec(chunk);
        out.set(name, {
            // 只要写了字面量（含三元里的两个分支）就算有动词；退回 name 的 default 不算
            verb: hit && /'/.test(hit[1]) ? hit[1] : '',
            icon: hit ? hit[2] : '',
        });
    }
    return out;
}

const meta = parseToolMeta(metaBody);

test('工具定义与目录一一对应（新增/删除都要两边同步）', () => {
    assert.deepEqual(
        [...toolNames].sort(),
        Object.keys(AI_TOOL_CATALOG).sort(),
        'AI_TOOL_DEFS 与 AI_TOOL_CATALOG 的键必须完全一致',
    );
    for (const name of toolNames) {
        const def = AI_TOOL_DEFS[name];
        assert.equal(def.name, name, name + '：def.name 必须与键一致（发请求时用的是 def.name）');
        const desc = String(def.description || '').trim();
        // 长度不设硬门槛（browser_back 这类就是「后退一页。」），但占位描述要拦住
        assert.ok(desc.length >= 4 && desc !== name, name + '：描述缺失或只是占位，模型没有行为依据');
        assert.ok(!/TODO|待补|占位/.test(desc), name + '：描述还是占位文本');
        const params = def.parameters;
        assert.equal(typeof params, 'object', name + '：缺少 parameters');
        assert.equal(typeof params.properties, 'object', name + '：parameters.properties 必须是对象');
        const required = Array.isArray(params.required) ? params.required : [];
        for (const key of required) {
            assert.ok(Object.prototype.hasOwnProperty.call(params.properties, key),
                name + '：required 里的 ' + key + ' 不在 properties 里');
        }
        // parameters.properties 的条目形状在类型上是 unknown（Object.entries 对 any 取成
        // [string, unknown][]），这里只读它的 description 文案，故把条目表收成 [string, any][]。
        for (const [key, spec] of Object.entries(params.properties) as Array<[string, any]>) {
            assert.ok(String(spec && spec.description || '').trim(),
                name + '.' + key + '：参数缺 description（模型只能靠它判断怎么填）');
        }
        const entry = AI_TOOL_CATALOG[name];
        assert.ok(groupKeys.has(entry.group),
            name + '：目录 group「' + entry.group + '」不在 AI_TOOL_GROUPS 里（会静默不进 <tool_catalog>）');
        assert.ok(String(entry.blurb || '').trim(), name + '：目录缺一句话说明（blurb）');
    }
});

test('桌面控制：装了就给入口，未启用不给桌面工具；启用 + 控制模式才全量下发', () => {
    const base = {appControlOn: () => true};
    // 未安装：连入口都不下发（避免模型对不存在的能力反复尝试）
    const notInstalled = createAIToolDefs(Object.assign({}, base, {
        desktopInstalledOn: () => false,
        desktopEnabledOn: () => true,
        desktopDefsForSession: () => [{name: 'mcp__windows__Snapshot', description: 'x', parameters: {}}],
    }));
    const noneNames = notInstalled.toolsForScope('full', false, {id: 's'}).map((t) => t.name);
    assert.ok(!noneNames.includes('windows_control_mode'), '未安装时不应下发入口');

    // 已安装 + 会话未启用：**入口下发**（实测：不下发时模型改用 PowerShell SendKeys 绕过），
    // 但一个桌面工具都不给
    const disabled = createAIToolDefs(Object.assign({}, base, {
        desktopInstalledOn: () => true,
        desktopEnabledOn: () => false,
        desktopDefsForSession: () => [{name: 'mcp__windows__Snapshot', description: 'x', parameters: {}}],
    }));
    const disabledNames = disabled.toolsForScope('full', false, {id: 's'}).map((t) => t.name);
    assert.ok(disabledNames.includes('windows_control_mode'), '已安装时入口应在（会话未启用也要有，供模型申请）');
    assert.ok(!disabledNames.includes('mcp__windows__Snapshot'), '会话未启用时不得下发桌面工具');

    // 已启用但未进入控制模式：入口在，桌面工具仍不在（控制模式是动手前的显式闸）
    const enabled = createAIToolDefs(Object.assign({}, base, {
        desktopInstalledOn: () => true,
        desktopEnabledOn: () => true,
        desktopDefsForSession: () => [],
    }));
    const enabledNames = enabled.toolsForScope('full', false, {id: 's'}).map((t) => t.name);
    assert.ok(enabledNames.includes('windows_control_mode'));
    assert.ok(!enabledNames.includes('mcp__windows__Snapshot'));

    // 进入控制模式：白名单工具全量下发
    const active = createAIToolDefs(Object.assign({}, base, {
        desktopInstalledOn: () => true,
        desktopEnabledOn: () => true,
        desktopDefsForSession: () => [
            {name: 'mcp__windows__Snapshot', description: 'x', parameters: {}},
            {name: 'mcp__windows__Click', description: 'y', parameters: {}},
        ],
    }));
    const activeNames = active.toolsForScope('full', false, {id: 's'}).map((t) => t.name);
    assert.ok(activeNames.includes('mcp__windows__Snapshot') && activeNames.includes('mcp__windows__Click'));

    // 计划模式一律不给（桌面是执行阶段的能力）
    assert.ok(!active.toolsForScope('full', true, {id: 's'}).some((t) => t.name === 'windows_control_mode'));
});

test('browser_evaluate：写权限档下发、read 档不下发、计划模式不下发', () => {
    const api = createAIToolDefs({
        appControlOn: () => true,
        externalToolsOn: () => true,
        desktopInstalledOn: () => false,
    });
    // toolsForScope 的第三参是会话（下发桌面工具时用），本档位判定与会话无关，显式补 undefined
    const has = (scope, planMode) => api.toolsForScope(scope, planMode, undefined).some((t) => t.name === 'browser_evaluate');
    // 写权限档可见（执行分支弹审批卡，完全权限直通）
    assert.equal(has('edit', false), true, 'edit 档应下发 browser_evaluate');
    assert.equal(has('auto', false), true, 'auto 档应下发 browser_evaluate');
    assert.equal(has('full', false), true, 'full 档应下发 browser_evaluate（直通）');
    // read 档不下发（工具本身不在模型可见清单里）
    assert.equal(has('read', false), false, 'read 档不应下发 browser_evaluate');
    // 计划模式一律不下发（执行阶段能力）
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        assert.equal(has(scope, true), false, scope + ' 档计划模式不应下发 browser_evaluate');
    }
});

test('hidden_browser_read：跟随网页抓取来源开关；计划模式可用；子代理不可见', () => {
    const make = (externalOn) => createAIToolDefs({
        appControlOn: () => true,
        externalToolsOn: externalOn,
        desktopInstalledOn: () => false,
    });
    const on = make(() => true);
    const off = make(() => false);
    const names = (api, scope, plan, session) => api.toolsForScope(scope, plan, session).map((t) => t.name);
    // 来源开关为 on：与 web_fetch 同一句下发（read 档起就有），计划模式也有（只读、无工作区写效应）
    assert.ok(names(on, 'read', false, undefined).includes('hidden_browser_read'));
    assert.ok(names(on, 'read', false, undefined).includes('web_fetch'));
    assert.ok(names(on, 'read', true, undefined).includes('hidden_browser_read'), '计划模式应可用');
    // 来源开关为 off：两者一起消失
    assert.ok(!names(off, 'read', false, undefined).includes('hidden_browser_read'));
    assert.ok(!names(off, 'read', false, undefined).includes('web_fetch'));
    // 子代理：allow 名单制，未登记即不可见。只看代码不看注释（注释里提到工具名不该误红）
    const subs = readFileSync(new URL('../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n');
    assert.ok(!subs.includes('hidden_browser_read'), '子代理批量、无人值守，不该拿到后台浏览器');
});

test('read_reference：真实会话、流和访问层经宿主接入，子代理不下发', () => {
    assert.match(panelSrc, /import \{readComposerObject\} from '.\/chat\/composer-object-access.ts'/);
    assert.match(panelSrc, /createToolsDomain\(\{[\s\S]*?host: \{[\s\S]*?readComposerObject, streamOf,/);
    assert.match(toolRegistryBlock, /createReferenceToolHandlers\(\{[\s\S]*?readComposerObject: host.readComposerObject,[\s\S]*?streamOf: host.streamOf,[\s\S]*?sessionById, currentScopeOf, requestActionApproval, redactToolText,/);
    assert.doesNotMatch(subSrc, /AI_TOOL_DEFS\.read_reference\b/);
});

test('每个工具至少在一个权限档下发（四档 × 计划模式取并集）', () => {
    const api = createAIToolDefs({
        appControlOn: () => true,
        advisorAvailable: () => true,
        externalToolsOn: () => true,
        // 桌面控制（Computer Use）：入口 windows_control_mode 只要桌面 server 已安装就下发
        // （与会话启用无关——不下发时模型会改用 PowerShell SendKeys 绕过）；
        // 白名单桌面工具仍只在「已启用 + 控制模式」时注入
        desktopInstalledOn: () => true,
        desktopEnabledOn: () => true,
    });
    const sessions = [
        {id: 'plain'},
        {id: 'workspace', mode: 'work', workspace: 'D:/fixture'},
        // 聊天会话：work_tools 入口只对 mode=chat 下发，并集要路过这一种会话形态
        {id: 'chat', mode: 'chat', noWorkspace: true},
        // 持续目标只在当前运行宿主激活时给完成工具（重启不自动生效）
        {id: 'goal', continuousGoal: {id: 'g1', title: '目标', status: 'active', criteria: ['完成']}, _continuousGoalRun: 'g1'},
    ];
    const delivered = new Set();
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            for (const session of sessions) {
                for (const tool of api.toolsForScope(scope, planMode, session)) delivered.add(tool.name);
            }
        }
    }
    const missing = toolNames.filter((name) => !delivered.has(name));
    assert.deepEqual(missing, [], '这些工具定义了但任何档位都不下发；在 toolsForScope 里登记');
});

test('每个工具有 executeTool 分支或在 toolRegistry 注册（或在 EXECUTED_ELSEWHERE 登记）', () => {
    const missing = toolNames.filter((name) => !executeCases.has(name) && !registryKeys.has(name) && !EXECUTED_ELSEWHERE[name]);
    assert.deepEqual(missing, [],
        '这些工具没有执行分支：在 ai-panel.ts 的 executeToolInner 加 case（异步要 await；executeTool 只是钩子包装层），' +
        '或在构造区注册进 toolRegistry（域模块 bundle 并入 bundles 数组；switch case 仅用于存量工具），' +
        '或登记到本文件的 EXECUTED_ELSEWHERE 并写明文件与原因');
});

// 双注册死代码：switch 在 executeToolInner 里排在注册表查表之后，优先级高——
// 同名工具两边都注册时，注册表条目永远轮不到，只会误导后来人以为改它有效。
test('switch 与注册表互斥（双注册会让注册表条目变死代码）', () => {
    const dup = [...executeCases].filter((name) => registryKeys.has(name));
    assert.deepEqual(dup, [], '这些工具同时在 switch case 与 toolRegistry 注册：' + dup.join(' '));
});

// 无幽灵键：注册表里出现的每个键都必须是 AI_TOOL_DEFS 里已定义的工具——
// 拼错名字时 switch 不在、注册表查得到但下游全断，只能靠这里拦。
test('注册表无幽灵键（registryKeys ⊆ toolNames）', () => {
    const ghost = [...registryKeys].filter((name) => !toolNames.includes(name));
    assert.deepEqual(ghost, [], 'toolRegistry 注册了未定义的工具：' + ghost.join(' '));
});

test('B7 接线：主文件构造注册表并交给 executeToolInner 查表', () => {
    // B11：解构里多了 resolveReadPathWithApproval（读授权链函数体迁进工厂后，主文件
    // 存量调用点经解构引用同名符号），只钉「构造 createToolsDomain 且解构出 toolRegistry」。
    assert.match(panelSrc, /const \{toolRegistry[^}]*\} = createToolsDomain\(\{/,
        'ai-panel.ts 未构造 createToolsDomain：工厂里的 bundles 没接进宿主');
    assert.match(executeBody, /toolRegistry\.get\(name\)/,
        'executeToolInner 不再查表：注册表接线断了');
});

// 插桩位置钉死（tool-action-registry P1）：查表必须落在计划模式闸与 mcp__/plugin__ 旁路
// 之后（注册表工具天然继承计划模式闸）、外部工具预载与 switch 之前（查不到走原 default）。
// 任何一环挪动都会静默改变语义，所以逐对断言顺序 + 查表两行的精确形态。
test('插桩位置钉死：计划模式闸 → mcp__ → plugin__ → 注册表查表 → 外部预载 → switch', () => {
    const at = (needle) => {
        const i = executeBody.indexOf(needle);
        assert.ok(i >= 0, 'executeToolInner 里找不到锚「' + needle + '」（插桩被挪走或删除？）');
        return i;
    };
    const planGate = at('ctx.session.planMode === true');
    const mcpBypass = at("name.startsWith('mcp__')");
    const pluginBypass = at("name.startsWith('plugin__')");
    const regLookup = at('toolRegistry.get(name)');
    const preload = at('loadExternalToolsConfig()');
    const switchAt = at('switch (name)');
    assert.ok(planGate < mcpBypass, '计划模式闸必须在 mcp__ 旁路之前');
    assert.ok(mcpBypass < pluginBypass, 'mcp__ 旁路必须在 plugin__ 旁路之前');
    assert.ok(pluginBypass < regLookup, '注册表查表必须在 mcp__/plugin__ 旁路之后（注册表工具继承计划模式闸）');
    assert.ok(regLookup < preload, '注册表查表必须在外部工具预载之前');
    assert.ok(preload < switchAt, '外部工具预载必须在 switch 之前');
    assert.match(executeBody, /const regHandler = toolRegistry\.get\(name\);/, '查表行形态被改动');
    assert.match(executeBody, /if \(regHandler\) return regHandler\(input, ctx\);/, '查表放行行形态被改动');
});

test('每个工具有工具卡元数据，图标必须已注册', () => {
    const missing = toolNames.filter((name) => !meta.has(name));
    assert.deepEqual(missing, [],
        '这些工具没有 toolMeta（卡头会显示英文工具名 + 通用 doc 图标）：在 ai-tool-cards.js 补 verb + icon');
    const bad = [];
    for (const name of toolNames) {
        const info = meta.get(name);
        if (!info) continue;
        if (!info.verb) bad.push(name + '：缺 verb');
        if (!info.icon) bad.push(name + '：缺 icon');
        else if (!ICONS[info.icon]) bad.push(name + '：图标「' + info.icon + '」未在 core/icons.js 注册（渲染为空）');
    }
    assert.deepEqual(bad, []);
    const extra = [...meta.keys()].filter((name) => !toolNames.includes(name));
    assert.deepEqual(extra, [], '这些 toolMeta 条目没有对应工具（删工具时没清）');
});

test('子代理白名单只引用已定义的工具', () => {
    const refs = new Set([...subSrc.matchAll(/AI_TOOL_DEFS\.([a-z_]+)/g)].map((m) => m[1]));
    const unknown = [...refs].filter((name) => !toolNames.includes(name));
    assert.deepEqual(unknown, [], 'ai-subagents.js 引用了不存在的工具定义');
});

// 描述里「参数样」的 token 识别方式（调整）：描述语言改为英文后，
// 「中文描述里出现英文裸标识符 = 提到参数」这一假设失效——name / text / path / context
// 这类普通英文名词在每个句子里都会出现，裸词检测会误报上百条。
// 改为只校验**反引号标注**的标识符：写 `depth` 就是在声明「这是本工具入参」，
// 没在 properties 里声明就红；普通叙述词不标反引号，不参与判定。
// PROSE_TOKENS 仍然是「反引号标注了但不是本工具入参」的放行名单。
const BACKTICK_TOKEN = /`([A-Za-z_][A-Za-z0-9_]*)`/g;
const PROSE_TOKENS = {
    full: '权限档取值（auto / full）',
    id: '返回值里的会话 / 任务标识',
    jobId: '返回值里的作业标识',
    status: '命令名（git status）与退出状态',
    shell: 'run_command / background_command 已声明该入参；其余工具描述里只是解释 shell 优先级',
    cwd: '多数工具是 run_command 的参数，此处只是引用 / 归其他工具声明',
    depth: 'list_dir 的参数，glob 描述里指引去用它',
    oldString: 'edit_file 的参数，read_file 描述里提醒不要带行号',
    file: 'worktree_manage 的参数（conflict_detail 指定主根文件），其他工具描述里只是普通名词',
    ignore: 'cognition_edit 的参数；cognition_status 描述与 hint 指引去用它（Missing 噪音大的收窄出口）',
};

test('描述里反引号标注的参数名必须已声明', () => {
    const problems = [];
    for (const name of toolNames) {
        const def = AI_TOOL_DEFS[name];
        const props = new Set(Object.keys(def.parameters.properties));
        const desc = String(def.description);
        for (const m of desc.matchAll(BACKTICK_TOKEN)) {
            const token = m[1];
            if (props.has(token) || PROSE_TOKENS[token]) continue;
            problems.push(name + '：描述里反引号标注了「' + token + '」，但 parameters.properties 没有它' +
                '（要么补参数，要么去掉反引号；确有正当理由就登记 PROSE_TOKENS）');
        }
    }
    assert.deepEqual(problems, []);
});

// get_memo 的图片自动注入是「app_control 动作 → 宿主 → AI 面板」三段接线，
// 漏一段模型就看不到便签贴图：这里静态钉住三段（任何一段改名/删除都会红）。
test('get_memo：便签贴图从 memoApi.list 透传到 app_control 图片入队', () => {
    const memoModel = read('bridge/memo/memo-model.ts');
    const memoView = read('bridge/memo/bridge-memo-view.ts');
    const main = read('main.ts');
    const ctxSrc = read('shell/actions/app-action-context.ts');
    // get_memo 执行体已迁 shell/app-action-browser-memo.ts（MB7d）
    const appBrowserMemo = read('shell/actions/app-action-browser-memo.ts');
    assert.ok(/export function formatMemoForAIStructured/.test(memoModel),
        'memo-model 应导出结构化 {text, images} 格式化函数');
    // 收紧：images 与 missingImages 两者都必须在回传里，删任一字段都会红（降级提示不静默丢）。
    assert.ok(/return \{text: out\.text, images, missingImages\}/.test(memoView),
        'memoApi.list 应把 {text, images, missingImages} 原样回传');
    // 透传结构下沉到域模块 memoListResultOf（组合根超线治理），images/missingImages 在此钉死。
    assert.ok(/function memoListResultOf\(scope: any, listed: any\)[\s\S]{0,240}images:[\s\S]{0,120}missingImages:/.test(ctxSrc),
        '域模块 memoListResultOf 应透传 images 与 missingImages 给 AI 面板');
    assert.ok(/memoListResultOf\(/.test(appBrowserMemo), 'app-action-browser-memo 的 get_memo 分支应经域模块整形回传');
    // T5 起 app_control 分支在 tools/bundles/app-bundle.ts；依赖倒置后端口是 deps.images.queueToSession
    const appBundleSrc = readFileSync(new URL('../../src/ai/tools/bundles/app-bundle.ts', import.meta.url), 'utf8');
    assert.ok(/action === 'get_memo'[\s\S]{0,6000}deps\.images\.queueToSession\(ctx\.session/.test(appBundleSrc),
        'app_control 的 get_memo 分支应把图片走 queueSessionImage 入队（轮末 flush）');
    assert.ok(/贴图 .* 图片过大或无法读取，请 read_image 指定某张/.test(appBundleSrc),
        '超限图片要有文本提示，不得静默丢弃');
});

test('执行分支不得读取未声明的参数', () => {
    const problems = [];
    for (const part of executeBody.split(/\n {12}case '/).slice(1)) {
        // split 吃掉的是「case '」本身，所以这一段以 `名字':` 开头
        const name = part.slice(0, part.indexOf("'"));
        const def = AI_TOOL_DEFS[name];
        if (!def) continue;
        const props = new Set(Object.keys(def.parameters.properties));
        for (const key of new Set([...part.matchAll(/\binput\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))) {
            if (!props.has(key)) {
                problems.push(name + '：读了 input.' + key + '，但没在 parameters.properties 声明（模型不会知道要填）');
            }
        }
    }
    // registry 部分：P1 的 forwardEntries bundle 是纯转发（run 闭包只做守卫 + 委托，无 input.* 读取），
    // 对构造块整体做同款扫描当前为空。未来域 bundle 落盘为独立文件后，把文件登记进 BUNDLE_SOURCES
    // 清单（同 module-scope HOSTS 惯例），按键切 handler 体做同款对账。
    // 独立 bundle 文件的 handler 不在构造块文本里：按 handler 体逐个对账它读的 input 字段
    // （AGENTS.md 的 AP-15 前置③：BUNDLE_SOURCES 补齐，否则独立 bundle 不参与参数校验）
    const BUNDLE_SOURCES = [
        {file: 'ai/tools/bundles/reference-bundle.ts', keys: ['read_reference']},
        {file: 'ai/tools/bundles/read-bundle.ts', keys: ['list_dir', 'read_file', 'code_outline', 'read_image', 'read_video', 'search_text', 'glob']},
        // T1：认知索引 / 环境变量 / 待办。handler 签名同 read-bundle，input 字段对账直接复用。
        {file: 'ai/tools/bundles/cognition-bundle.ts', keys: ['cognition_read', 'cognition_edit', 'cognition_status']},
        {file: 'ai/tools/bundles/env-bundle.ts', keys: ['env_list', 'env_create']},
        {file: 'ai/tools/bundles/todo-bundle.ts', keys: ['todo_write']},
        {file: 'ai/tools/bundles/file-write-bundle.ts', keys: ['write_file', 'edit_file', 'delete_path']},
        {file: 'ai/tools/bundles/command-bundle.ts', keys: ['check_command', 'stop_command', 'background_command', 'run_command', 'terminal']},
        {file: 'ai/tools/bundles/plan-bundle.ts', keys: ['ask_user', 'ask_user_async', 'plan_mode', 'submit_plan', 'windows_control_mode', 'work_tools']},
        {file: 'ai/tools/bundles/app-bundle.ts', keys: ['app_control']},
        // AP-15b：记忆 / 偏好 / 技能 / 通知 / 工作日志 / 会话检索六族。handler 签名同 read-bundle
        // （`name: async (input: any, ctx: any) => {`），故同一套 input 字段对账可直接复用。
        {
            file: 'ai/tools/bundles/memory-bundle.ts',
            keys: ['memory_list', 'memory_read', 'memory_write', 'write_worklog', 'notify_send',
                'preference_list', 'preference_write', 'preference_remove', 'skill_use', 'skill_list',
                'query_app_action', 'session_history', 'session_search', 'session_read'],
        },
        // AP-15c：内置浏览器族 16 个工具 + 后台隐藏式只读浏览器（hidden_browser_read）。
        {
            file: 'ai/tools/bundles/browser-bundle.ts',
            keys: ['browser_navigate', 'browser_back', 'browser_forward', 'browser_reload',
                'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_type',
                'browser_press_key', 'browser_wait', 'browser_scroll', 'browser_hover',
                'browser_select', 'browser_evaluate', 'browser_resize', 'browser_close',
                'hidden_browser_read'],
        },
        // AP-15d：计时器与定时任务 7 个工具。
        {
            file: 'ai/tools/bundles/timer-bundle.ts',
            keys: ['timer_list', 'start_timer', 'stop_timer', 'schedule_create',
                'schedule_list', 'schedule_delete', 'schedule_toggle'],
        },
        // B9：外部能力来源五工具（原 executeToolInner 的存量 switch case）。handler 签名同
        // read-bundle，input 字段对账直接复用——这五个都真的读参数，漏登记就是参数校验静默失效。
        {
            file: 'ai/tools/bundles/external-service-bundle.ts',
            keys: ['web_search', 'web_fetch', 'ocr', 'text_to_speech', 'transcribe_audio'],
        },
        // B9：spawn_agent（读 `input.mode`，必须参与参数对账）。
        {
            file: 'ai/tools/bundles/spawn-bundle.ts',
            keys: ['spawn_agent'],
        },
        // 会话顾问：独立 bundle 的参数对账（问题 / 可选背景）。
        {
            file: 'ai/tools/bundles/advisor-bundle.ts',
            keys: ['consult_advisor'],
        },
        // B9：生图 / 视频 / 查作业（工具名 → kind 映射在 bundle 内，handler 不直接读 input 字段，
        // 但仍登记以保证签名形态统一、后续加参数时自动进入对账）。
        {
            file: 'ai/tools/bundles/gen-bundle.ts',
            keys: ['generate_image', 'generate_video', 'check_gen'],
        },
    ];
    for (const bundle of BUNDLE_SOURCES) {
        const text = read(bundle.file);
        for (const key of bundle.keys) {
            const start = text.indexOf(key + ': async (input: any, ctx: any) => {');
            assert.ok(start >= 0, bundle.file + ' 找不到 handler：' + key);
            const rest = text.slice(start);
            const nextIdx = rest.slice(1).search(/\n {8}[a-z_][a-z0-9_]*: async \(input: any, ctx: any\) => \{/);
            const body = nextIdx < 0 ? rest : rest.slice(0, nextIdx + 1);
            const used = new Set([...body.matchAll(/\binput\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
            const def = AI_TOOL_DEFS[key];
            for (const name of used) {
                if (def && !def.parameters.properties[name]) {
                    problems.push(key + '（' + bundle.file + '）：读了 input.' + name + '，但没在 parameters.properties 声明');
                }
            }
        }
    }

    const regInput = new Set([...registryBlock(registrySrc).matchAll(/\binput\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
    for (const key of regInput) {
        for (const name of registryKeys) {
            const def = AI_TOOL_DEFS[name];
            if (def && !def.parameters.properties[key]) {
                problems.push(name + '：注册表闭包读了 input.' + key + '，但没在 parameters.properties 声明');
            }
        }
    }
    assert.deepEqual(problems, []);
});
