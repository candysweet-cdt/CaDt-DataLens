// ai-app-actions.test.ts —— app_control 动作表的三方一致守卫。
//
// app_control 的动作清单有三份，改一处忘另一处都不会报错：
//   1. `APP_ACTION_SPECS`（`ai/core/app-action-catalog.ts`）：**动作单一来源**——app-operations
//      技能索引、query_app_action 查询工具都由它派生；表里写了但代码没有 → 模型调用即「未知动作」；
//      代码有但表里没写 → 模型永远不知道能用；
//   2. `APP_ACTIONS`（`shell/app-action-context.ts`，tool-action-registry P2 迁家）：
//      错误提示与可用性提示列的是它；
//   3. `runAppAction` 的 switch（`main.js`）+ 构造区 `appActionRegistry` 注册表（同一文件）+
//      MCP 代配的 `MCP_CONFIG_ACTIONS`（`ai-panel.ts`）：真正执行的分发。
//
// 本守卫三者对账。动作描述逐字保存在 APP_ACTION_SPECS 的 detail 字段里（模型行为依据），
// 本文件另有若干断言钉住关键动作的文案细节。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {APP_ACTION_SPECS} from '../../src/ai/core/app-action-catalog.ts';
import {LIGHT_WINDOW_ACTIONS} from '../../src/ai/tools/ai-light-windows.ts';
import {createAccountGroupAppActions} from '../../src/ai/config/ai-account-group-bridge.ts';
import {createSessionAppActions} from '../../src/ai/session/ai-session-app-actions.ts';
import {createAppStateActions} from '../../src/shell/actions/app-action-context.ts';
import {createAppReadActions} from '../../src/shell/actions/app-action-read.ts';
import {createAppTabActions} from '../../src/shell/actions/app-action-tabs.ts';
import {createAppViewActions} from '../../src/shell/actions/app-action-view.ts';
import {createAppBrowserMemoActions} from '../../src/shell/actions/app-action-browser-memo.ts';
import {createAppSettingsActions} from '../../src/shell/actions/app-action-settings.ts';
import {createAppSessionActivityActions} from '../../src/shell/actions/app-action-session-activity.ts';
import {createAppPluginAgentActions} from '../../src/shell/actions/app-action-plugin-agent.ts';
import {createAppMiscActions} from '../../src/shell/actions/app-action-misc.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const srcRoot = new URL('../../src/', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, srcRoot), 'utf8');

const panelSrc = stripTypes(read('ai/ai-panel.ts'));
const mainSrc = read('main.ts');
// activate_tab 的参数整形已下沉到域模块（组合根超线治理），断言改在域模块里核对。
const appActionCtxSrc = read('shell/actions/app-action-context.ts');
// 文件/标签动作执行体已迁 shell/app-action-tabs.ts（MB7b）
const appTabsSrc = read('shell/actions/app-action-tabs.ts');
const appMemoSrc = read('shell/actions/app-action-browser-memo.ts');
const appSettingsSrc = read('shell/actions/app-action-settings.ts');

// 1) 动作单一来源：APP_ACTION_SPECS 的 name（技能索引 / 查询工具都由它派生）
function skillActions() {
    return APP_ACTION_SPECS.map((s) => s.name);
}
// 按动作名取完整描述（模型行为依据），供下方按行文案断言使用。
function detailOf(name) {
    const spec = APP_ACTION_SPECS.find((s) => s.name === name);
    assert.ok(spec, '动作目录缺 ' + name);
    return spec.detail;
}

// 2) app-action-context.ts 的 APP_ACTIONS 数组（tool-action-registry P2 迁家）
function listedActions(text) {
    const start = text.indexOf('export const APP_ACTIONS = [');
    assert.ok(start >= 0, '找不到 APP_ACTIONS（已迁 shell/app-action-context.ts）');
    const end = text.indexOf('];', start);
    return [...text.slice(start, end).matchAll(/'([a-z][a-z0-9_]+)'/g)].map((m) => m[1]);
}

// 3a) runAppAction 的 switch 分发
// 只按前缀定位（签名后续可能追加参数，如 callerSessionId）；switch 体仍取到下一个函数定义为止。
function dispatchedActions(text) {
    const signature = 'async function runAppAction(action: any, params: any, scope';
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到 runAppAction');
    const rest = text.slice(start + signature.length);
    const next = /\n(?:async )?function [A-Za-z_]/.exec(rest);
    const body = next ? rest.slice(0, next.index) : rest;
    return [...body.matchAll(/case '([a-z][a-z0-9_]+)':/g)].map((m) => m[1]);
}

// 3a') 构造区 appActionRegistry 的注册表键（tool-action-registry P2）：实参块用圆括号配对
// 取整（手法同 ai-tool-wiring 的 registryBlock），剥 `===/!== 'function'` 比较字面量后提引号串
// （构造块内字符串只有标签名与守卫字面量，中文文案不匹配键正则）。
function actionRegistryBlock(text) {
    const anchor = 'const appActionRegistry = createAIToolRegistry([';
    const at = text.indexOf(anchor);
    assert.ok(at >= 0, '找不到 appActionRegistry 构造区（构造块被改名或删除？）');
    let depth = 1; // anchor 尾部的 ( 已开启
    for (let i = at + anchor.length; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return text.slice(at, i + 1);
        }
    }
    assert.fail('appActionRegistry 构造块没闭合');
    return '';
}
// 构造块文本：剥 typeof 比较字面量与注释行（注释里的引号串 / 工厂调用名不贡献，防假绿）
const appActionRegistryBlock = actionRegistryBlock(mainSrc)
    .replace(/(?:===|!==)\s*'function'/g, '')
    .split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
// 域 bundle 行为化取键（tool-action-registry P3 首批启用）：域工厂 bundle 的键是裸
// 标识符对象键、不在构造块文本里——工厂被接进 bundles 数组才取键（接线事实绑定），mock
// deps 真构造。删接线行 → 键消失 → 分发覆盖测试点名动作，不会假绿。
const registryKeys = new Set(
    [...appActionRegistryBlock.matchAll(/'([a-z][a-z0-9_]+)'/g)].map((m) => m[1])
        .concat(appActionRegistryBlock.includes('createAccountGroupAppActions(')
            ? Object.keys(createAccountGroupAppActions({aiPanel: () => null}))
            : [])
        .concat(appActionRegistryBlock.includes('createSessionAppActions(')
            ? Object.keys(createSessionAppActions({aiPanel: () => null}))
            : [])
        .concat(appActionRegistryBlock.includes('createAppMiscActions(')
            ? Object.keys(createAppMiscActions({
                flash: () => {}, currentRoot: () => '', appActionWorkspacePath: () => '',
                toggleSidebar: () => {}, switchSidebarView: () => {}, appActionEditableTarget: () => null,
                comboSpecFromText: () => ({ok: false}), appActionDispatchKey: () => {},
                appActionDispatchClick: () => {}, appActionDescribeNode: () => ({}),
                explorer: () => null, file: () => null, settings: () => ({}), backend: () => null,
                APP_SCREENSHOT_AREAS: {},
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppPluginAgentActions(')
            ? Object.keys(createAppPluginAgentActions({
                appActionInstallUrlFromName: () => ({}), isOfficialPluginSource: () => false,
                pluginInstallRoute: () => 'deny', pluginUninstallRoute: () => 'deny', loadPlugins: () => {},
                activityLog: {log: () => {}}, buildActionApprovalSpec: () => ({}), appActionAgentSnapshot: () => ({}),
                appActionAIConfig: () => ({agents: [], profiles: []}), resolveModelByKeyword: () => ({ok: false}),
                listModelOptions: () => [], agentsUpsert: () => ({ok: false}), aiNowId: () => '',
                buildGroupDraft: () => ({ok: false}), appActionGroupBrief: () => ({}), appActionResolveGroup: () => ({}),
                backend: () => null, aiPanel: () => null, aiGroupRuntime: () => null, docs: () => [],
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppSessionActivityActions(')
            ? Object.keys(createAppSessionActivityActions({
                appActionResolveDoc: () => null, refreshPatchView: () => {}, patchViewContext: () => ({}),
                patchViewSnapshot: () => null, setPatchTargetRoot: () => ({}), repreviewPatchView: () => ({}),
                backend: () => null,
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppSettingsActions(')
            ? Object.keys(createAppSettingsActions({
                buildSettingsTree: () => ({panes: []}), settingsRowSnapshot: () => ({}), coerceSettingsValue: () => ({ok: true}),
                describeSettingsValue: () => '', describeSettingsInput: () => '', applySettingsValue: () => {},
                findSettingsRow: () => null, openSettingsAtRow: () => {}, openSettings: () => {}, setIconTheme: () => {},
                setTheme: () => {}, toggleFullscreen: () => {}, toggleAlwaysOnTop: () => {}, openAppPageTab: () => null,
                assertAppPageId: (x) => x, applySettings: () => {},
                setSetting: () => {},
                settingRowRoute: () => null, lazySettingRows: {load: async () => {}, settled: async () => {}},
                aiPanel: () => null, settings: () => ({}), rtFullscreen: () => false,
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppBrowserMemoActions(')
            ? Object.keys(createAppBrowserMemoActions({
                openBrowserTab: () => ({}), appActionFindBrowserDoc: () => ({}), buildActionApprovalSpec: () => ({}),
                memoListResultOf: () => ({}), memoListFilterOf: () => ({}), closeDocNow: () => {},
                memoApi: () => ({}), docs: () => [],
                // 接管标签时写【AI】胶囊的会话标题快照（查不到就空串）
                sessionTitleOf: () => '',
                // AI 首次创建标签是否切前台（main.ts 的 browserShouldAutoShow）
                shouldAutoShowBrowser: () => false,
                openBackgroundBrowser: () => ({}),
                releaseBackgroundBrowser: () => Promise.resolve(),
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppViewActions(')
            // deps 桩只覆盖被测动作，凑不齐 AppViewDeps → 放宽调用点
            ? Object.keys((createAppViewActions as any)({
                switchMode: () => {}, appActionDocInfo: () => ({}), selectLineInDoc: () => null,
                toggleSidebarView: () => {}, currentSidebarView: () => '', switchSidebarView: () => {},
                applySettings: () => {}, toggleDockView: () => {}, getDockView: () => '', setDockView: () => {},
                applyDockView: () => {}, toggleTerminalPanel: () => {},
                file: () => null, editor: () => null, settings: () => ({}),
                terminalUI: () => ({open: false}), currentMode: () => '', bookmarkActions: () => ({}),
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppTabActions(')
            ? Object.keys(createAppTabActions({
                openPathsHere: () => {}, findDocByPath: () => null, appActionDocInfo: () => ({}),
                openFolderWorkspace: () => {}, appActionResolveDoc: () => null, activateTabRefOf: () => null,
                activateTabMissingText: () => '', activateDoc: () => {}, closeDocsWithConfirm: () => {},
                requestCloseDoc: () => {}, reopenClosedTab: () => {}, groupOfDoc: () => null,
                moveTabInGroup: () => {}, groupDocs: () => [], appActionWorkspacePath: () => '',
                workspaceFolder: () => '', docs: () => [], file: () => null,
                currentRoot: () => '', editorGroupsMod: () => ({}),
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppReadActions(')
            ? Object.keys(createAppReadActions({
                aiPanel: () => null, backend: () => null, docs: () => [], file: () => null,
                settings: () => ({}), workspaceFolder: () => '', closedTabs: () => [],
                editorGroupsMod: () => ({groupSnapshot: () => ({})}), terminalUI: () => ({open: false}),
                currentSidebarView: () => '', getDockView: () => 'terminal', rtFullscreen: () => false,
                CODE_STYLE_AUTO: 'auto', APP_SETTING_RULES: {},
                appActionDocInfo: () => ({}), appActionDocCaret: () => ({cursor: null, selection: null}),
                appActionResolveDoc: () => null, appActionDocText: () => '',
                isDocReadOnly: () => false, isTabReadOnlyLocked: () => false, isTabReadOnlyFixed: () => false,
            }))
            : [])
        .concat(appActionRegistryBlock.includes('createAppStateActions(')
            ? Object.keys(createAppStateActions({
                aiPanel: () => null,
                backend: () => null,
                explorer: () => null,
                settings: () => ({}),
                gitStateCache: () => ({map: new Map()}),
                file: () => null,
                terminalUI: () => ({sessions: new Map()}),
                currentSidebarView: () => '',
            }))
            : []),
);

// 3b) MCP 代配动作（不进 switch，走 runMcpConfigAction）
function mcpActions(text) {
    const hit = /const MCP_CONFIG_ACTIONS = \[([^\]]*)\]/.exec(text);
    assert.ok(hit, '找不到 MCP_CONFIG_ACTIONS');
    return [...hit[1].matchAll(/'([a-z][a-z0-9_]+)'/g)].map((m) => m[1]);
}

// 允许「已实现但刻意不给模型」的动作：{动作: 原因}。
// 生命周期钩子改名（pre_command → lifecycle_hook）：旧名保留为静默别名，
// 历史会话 / 记忆里的调用仍能命中同一分支，但技能表只下发新名——别再教模型旧词。
const UNDOCUMENTED = {
    get_pre_commands: '生命周期钩子旧动作名（现 get_lifecycle_hooks），仅兼容历史调用',
    add_pre_command: '生命周期钩子旧动作名（现 add_lifecycle_hook），仅兼容历史调用',
    update_pre_command: '生命周期钩子旧动作名（现 update_lifecycle_hook），仅兼容历史调用',
    remove_pre_command: '生命周期钩子旧动作名（现 remove_lifecycle_hook），仅兼容历史调用',
    get_mcp_servers: '外部工具旧动作名（现 get_external_tools），仅兼容历史调用',
    set_mcp_server: '外部工具旧动作名（现 set_external_source），仅兼容历史调用',
    delete_mcp_server: '外部工具旧动作名（现 delete_external_source），仅兼容历史调用',
};

const skill = skillActions();
const registered = listedActions(appActionCtxSrc);
// 轻量窗在 app_control 中按调用会话分发，只有运行入口及权限域均已接线才算注册。
const lightKeys = read('ai/tools/bundles/app-bundle.ts').includes('deps.host.lightWindows.run(action, input.params, ctx)')
    && read('ai/compose/tools-factory.ts').includes('lightWindows: functions.lightWindows')
    && read('ai/compose/tools-functions-factory.ts').includes('lightWindows: createLightWindowDomain(')
    ? Object.keys(LIGHT_WINDOW_ACTIONS) : [];
const dispatched = [...dispatchedActions(mainSrc), ...registryKeys, ...mcpActions(panelSrc), ...lightKeys];

test('技能动作表 ↔ APP_ACTIONS 双向一致', () => {
    const notInApp = skill.filter((action) => !registered.includes(action));
    assert.deepEqual(notInApp, [], '技能里写了这些动作，但 APP_ACTIONS 没登记（模型调用会失败）');
    const notInSkill = registered.filter((action) => !skill.includes(action) && !UNDOCUMENTED[action]);
    assert.deepEqual(notInSkill, [],
        '这些动作实现了但技能表没写：模型永远不知道能调；确属内部动作就登记本文件的 UNDOCUMENTED 并写原因');
});

test('每个登记的动作都有分发（switch 或 MCP 代配）', () => {
    const missing = registered.filter((action) => !dispatched.includes(action));
    assert.deepEqual(missing, [], '这些动作在 APP_ACTIONS 里但没有执行分支：调用即「未知动作」');
});

test('分发里没有未登记的动作（删动作时清干净）', () => {
    const phantom = dispatched.filter((action) => !registered.includes(action));
    assert.deepEqual(phantom, [], '这些动作有执行分支但不在 APP_ACTIONS 里（删动作时没清分发 / 错误提示不会列出）');
});

// 双注册死代码：switch 在 runAppAction 里排在注册表查表之后，优先级高——
// 同名动作两边都注册时，注册表条目永远轮不到（tool-action-registry §2.3 不变量 1）。
test('switch 与注册表互斥（双注册会让注册表条目变死代码）', () => {
    const dup = dispatchedActions(mainSrc).filter((action) => registryKeys.has(action));
    assert.deepEqual(dup, [], '这些动作同时在 switch case 与 appActionRegistry 注册：' + dup.join(' '));
});

// 插桩位置钉死：查表必须落在参数归一（const p / actionScope）之后、switch 之前——
// 挪到 switch 后变死代码；归一前查表会拿到未 trim 的原始键。逐对断言顺序。
test('插桩位置钉死：参数归一 → 注册表查表 → switch', () => {
    const signature = 'async function runAppAction(action: any, params: any, scope';
    const start = mainSrc.indexOf(signature);
    assert.ok(start >= 0, '找不到 runAppAction');
    const rest = mainSrc.slice(start + signature.length);
    const next = /\n(?:async )?function [A-Za-z_]/.exec(rest);
    const body = next ? rest.slice(0, next.index) : rest;
    const at = (needle) => {
        const i = body.indexOf(needle);
        assert.ok(i >= 0, 'runAppAction 里找不到锚「' + needle + '」（插桩被挪走或删除？）');
        return i;
    };
    const pDecl = at('const p = params || {};');
    const regLookup = at('appActionRegistry.get(String(action || \'\').trim())');
    const switchAt = at('switch (String(action || \'\').trim())');
    assert.ok(pDecl < regLookup, '注册表查表必须在参数归一之后');
    assert.ok(regLookup < switchAt, '注册表查表必须在 switch 之前（查不到走 default）');
    assert.match(body, /if \(regAction\) return regAction\(p, \{scope: actionScope, callerSessionId, requestActionApproval\}\);/,
        '查表放行行形态被改动');
});

test('动作清单无重复', () => {
    // 两行异构：skill 是动作名表、registered 也是，但外层二维字面量会推断成松散数组，
    // 解构出的 list 变成 string | any[] → 明确标 any[]。
    const tables: any[] = [['技能表', skill], ['APP_ACTIONS', registered]];
    for (const [label, list] of tables) {
        const dup = [...new Set(list.filter((item, index) => list.indexOf(item) !== index))];
        assert.deepEqual(dup, [], label + ' 里有重复动作');
    }
});

// 内置技能在 listSkillsRaw 里的接线（ai-panel.ts）：正文直取内置 content、app-operations 按 appControlOn() 隐藏。
// 这两处只有运行时路径，删掉 / 改回替换函数都不会让其他守卫变红——用静态断言钉住。
test('listSkillsRaw 接线：content 直取内置正文，app-operations 按开关隐藏', () => {
    // TE-SKILLS：扫描在 ai/skills/ai-skill-scan.ts
    const skillSrc = readFileSync(new URL('../../src/ai/skills/ai-skill-scan.ts', import.meta.url), 'utf8');
    assert.ok(/content: builtin\.content,/.test(skillSrc), '内置技能正文必须直取 builtin.content');
    assert.ok(/builtin\.name === 'app-operations' && !deps\.config\.appControlOn\(\)/.test(skillSrc),
        'app-operations 必须在应用操作关闭时隐藏（技能表跟着消失）');
    assert.ok(/content: builtin\.content,/.test(panelSrc) === false, '面板里不该再有内置技能扫描的残留拷贝');
    assert.ok(!/builtinSkillText/.test(panelSrc), 'builtinSkillText 已随技能文件化删除，不应再出现');
});

// get_memo 的图片自动注入是「技能表文案 ↔ 宿主透传 ↔ 面板入队」三方契约：
// 技能表是模型唯一能看到的动作说明，写了自动附加但宿主没回传 images 就是骗模型；
// 宿主回了 images 但面板没入队则模型永远看不到图。这里钉住三处。
test('get_memo：技能表声明贴图自动附加，宿主与面板透传实现一致', () => {
    const line = detailOf('get_memo');
    assert.ok(/多模态附件自动附加/.test(line), '技能表应告诉模型命中条目的贴图会自动附加到对话');
    assert.ok(/read_image/.test(line), '技能表应说明超限贴图改用 read_image 定点查看');
    const getMemoCase = appMemoSrc.slice(appMemoSrc.indexOf('get_memo: async (p, ctx) => {'), appMemoSrc.indexOf('add_memo: async (p, ctx) => {'));
    assert.ok(/memoListResultOf\(/.test(getMemoCase), 'app-action-browser-memo 的 get_memo 应经域模块整形回传');
    // 回传结构下沉到 memoListResultOf：images/missingImages 在这里钉死，删任一字段即红。
    assert.ok(/function memoListResultOf\(scope: any, listed: any\)[\s\S]{0,240}images:[\s\S]{0,120}missingImages:/.test(appActionCtxSrc),
        '域模块 memoListResultOf 应回传 images 与 missingImages 给 AI 面板');
    // T5 起 app_control 执行体在 tools/bundles/app-bundle.ts（依赖倒置后端口是 deps.images.queueToSession）
    const appBundle = readFileSync(new URL('../../src/ai/tools/bundles/app-bundle.ts', import.meta.url), 'utf8');
    assert.ok(/action === 'get_memo'[\s\S]{0,6000}deps\.images\.queueToSession\(/.test(appBundle),
        'app_control 的 get_memo 分支应把图片入队（轮末 flush）');
});

// open_app_page 是「直接开应用页面标签页」的只读导航动作：技能表用纯 id、宿主不传 root
// （perWorkspace 页由 openAppPageTab 按当前工作区解析）、计划模式放行（不在拦截名单里）。
// 三方对账之外再钉住这三条契约，避免有人改回中文 label / 传 root / 加进计划模式拦截。
test('open_app_page：纯 id 导航、宿主按当前工作区解析、计划模式放行', () => {
    const line = detailOf('open_app_page');
    assert.ok(/page_id 用应用页面的纯 id/.test(line), '技能表应说明 page_id 用纯 id（不是中文名称）');
    assert.ok(/计划模式可用/.test(line), '技能表应说明这是只读导航、计划模式可用');
    const caseSrc = appSettingsSrc.slice(appSettingsSrc.indexOf('open_app_page: (p, ctx) => {'), appSettingsSrc.indexOf('set_setting: (p, ctx) => {'));
    assert.ok(/openAppPageTab\(pageId\)/.test(caseSrc), '宿主应调 openAppPageTab(pageId) 且只传纯 id（不传 root）');
    assert.ok(/APP_PAGES\.map/.test(caseSrc), '未知 id 的错误提示应列 APP_PAGES 可用 id');
    // 计划模式拦截名单（ai-panel.ts app_control 分支）不得含 open_app_page——只读导航应放行
    const appControlCase = panelSrc.slice(panelSrc.indexOf("case 'app_control':"), panelSrc.indexOf("const params = (input.params"));
    assert.ok(!/open_app_page/.test(appControlCase), 'open_app_page 是只读导航，不应进计划模式拦截名单');
});

// activate_tab 扩展 id 定位：技能表参数说明 ↔ 宿主 resolve 契约必须对齐。
// id 是 get_state.tabs 暴露的稳定唯一 id，多分屏 / 同名文件 / 无 path 虚拟标签靠
// index/path 会选错；宿主把 id 包成对象传 appActionResolveDoc，避免数字 id 与 index 撞车。
test('activate_tab：技能表声明 id 优先，宿主按 {id} 精确定位', () => {
    const line = detailOf('activate_tab');
    assert.ok(/\{id\|index\|path\}/.test(line), '技能表应声明 id / index / path 三种定位方式');
    assert.ok(/get_state/.test(line) && /优先用 id/.test(line),
        '技能表应说明 id 来自 get_state.tabs 且优先使用（否则模型不知道去哪拿 id）');
    const start = appTabsSrc.indexOf('activate_tab: async (p) => {');
    const end = appTabsSrc.indexOf('close_tab: (p) => {', start);
    assert.ok(start >= 0 && end > start, '找不到 activate_tab 分支');
    const act = appTabsSrc.slice(start, end);
    // ref 整形下沉到 app-action-context.ts 的 activateTabRefOf：id 包成对象避免与 index 撞车。
    assert.ok(/function activateTabRefOf\(p: any\)[\s\S]{0,160}p\.id != null \? \{id: p\.id\}/.test(appActionCtxSrc),
        '域模块 activateTabRefOf 应把 id 包成对象传 appActionResolveDoc（裸数字会与 index 撞车）');
    assert.ok(/activateTabRefOf\(p\)/.test(act), '宿主 activate_tab 应调用域模块的 activateTabRefOf');
    assert.ok(/revealTabById\(doc\.id\)/.test(act),
        '按 id 激活后应调 revealTabById 把目标标签滚进可视区');
});

// 改名后的别名方向守卫：旧名只能做静默别名，不能回潮进技能表；新名必须两处齐全。
test('生命周期钩子：技能表只发新名，旧名仅兼容', () => {
    const legacy = ['get_pre_commands', 'add_pre_command', 'update_pre_command', 'remove_pre_command'];
    const next = ['get_lifecycle_hooks', 'add_lifecycle_hook', 'update_lifecycle_hook', 'remove_lifecycle_hook'];
    for (const action of legacy) {
        assert.ok(!skill.includes(action), '技能表不应再下发旧名：' + action);
        assert.ok(UNDOCUMENTED[action], '旧名要在 UNDOCUMENTED 登记兼容原因：' + action);
    }
    for (const action of next) {
        assert.ok(skill.includes(action), '新名必须进技能表：' + action);
        assert.ok(registered.includes(action), '新名必须进 APP_ACTIONS：' + action);
        assert.ok(dispatched.includes(action), '新名必须有分发：' + action);
    }
});

// deps 注入形态守卫（ai_new_session 崩溃）：bundle 内部统一写 `deps.aiPanel()`，
// 接线就必须传**函数**（`aiPanel: () => aiPanel`），不能传 getter 属性（`get aiPanel() {...}`）。
// 传 getter 时 deps.aiPanel 直接是面板对象，「对象当函数调」→ TypeError；而三方对账 /
// typecheck / node --check 全绿（它们都不真正执行这些函数），只有运行时调动作才崩。
// 本文件上面的 mock 恰好传的是函数，所以过去一直没抓到——这里直接静态钉死接线形态。
test('appActionRegistry 的 bundle deps 必须传函数，不是 getter 属性', () => {
    const block = actionRegistryBlock(mainSrc);
    const getters = [...block.matchAll(/\bget\s+([a-z]\w*)\s*\(\s*\)\s*\{/gi)].map((m) => m[1]);
    assert.deepEqual(getters, [],
        'appActionRegistry 里传了 getter 属性：' + getters.join(', ') +
        '；bundle 内部写 deps.xxx() 会「对象当函数调」崩溃，应改成 xxx: () => xxx');
});

// deps 形态回归钉（2026-12-05 实机走查命中）：main.ts 曾把对象直传给 getter 形参
// （bookmarkActions / memoApi），10 个 app_control 动作全在调用那一刻抛 TypeError
// 「e.bookmarkActions is not a function」，而三方对账 / typecheck / 上面的 getter 静态检查全绿。
// bundle 侧已加构造期 fail-fast；这里再钉死接线形态，防止改回对象直传。
test('书签 / 便签动作的 deps 必须传 getter，不能直传对象', () => {
    const block = appActionRegistryBlock;
    assert.match(block, /bookmarkActions:\s*\(\)\s*=>\s*bookmarkActions\b/,
        'bookmarkActions 必须以 `() => bookmarkActions` 传入：直传对象时 deps.bookmarkActions() 会 TypeError');
    assert.match(block, /memoApi:\s*\(\)\s*=>\s*memoApi\b/,
        'memoApi 必须以 `() => memoApi` 传入：直传对象时 deps.memoApi() 会 TypeError');
});

// AI 建浏览器标签页的前台策略：AI 调用（有 callerSessionId）走与 browser_* 相同的
// 「内容区空 + 面板在本会话」判定；显式 activate 优先；非 AI 调用默认前台。
// 背景：旧 openBrowserTab 无条件 activateDoc，AI 每次用浏览器都把用户正在看的标签页顶掉。
test('open_browser_tab：AI 调用走首次创建判定，显式 activate 优先，非 AI 默认前台', async () => {
    const calls: any[] = [];
    const decisions: string[] = [];
    const oldDoc: any = {browser: true, aiSessionId: 's1', aiSessionTitle: '旧标签'};
    const deps = {
        openBrowserTab: (url, profile, opts) => {
            calls.push({url, profile, opts});
            return {id: 'b' + calls.length, name: 'x', browserUrl: url, browserOpenPromise: Promise.resolve()};
        },
        appActionFindBrowserDoc: () => ({}),
        buildActionApprovalSpec: () => ({}),
        memoListResultOf: () => ({}), memoListFilterOf: () => ({}), closeDocNow: () => {},
        sessionTitleOf: () => '',
        memoApi: () => ({}), docs: () => [oldDoc],
        shouldAutoShowBrowser: (sessionId) => { decisions.push(String(sessionId)); return false; },
        openBackgroundBrowser: () => ({}),
        releaseBackgroundBrowser: () => Promise.resolve(),
    } as any;
    const actions = createAppBrowserMemoActions(deps);

    await actions.open_browser_tab({url: 'https://example.com'}, {callerSessionId: 's1'});
    assert.deepEqual(decisions, ['s1'], 'AI 调用要经过首次创建判定');
    assert.equal(calls[0].opts.activate, false, '判定不通过 → 后台');
    assert.equal(calls[0].opts.aiSessionId, 's1', '写入会话归属（地址栏【AI】胶囊）');
    assert.equal(oldDoc.aiSessionId, '', '会话改绑新标签后旧标签的 AI 归属要撤掉');

    await actions.open_browser_tab({url: 'https://example.com', activate: true}, {callerSessionId: 's1'});
    assert.equal(calls[1].opts.activate, true, '显式 activate=true 优先');
    assert.deepEqual(decisions, ['s1'], '显式指定时不再做判定');

    // 判定通过（内容区空 + 面板在本会话）→ 首次创建切前台
    deps.shouldAutoShowBrowser = () => true;
    await actions.open_browser_tab({url: 'https://example.com'}, {callerSessionId: 's1'});
    assert.equal(calls[2].opts.activate, true);

    const plain = createAppBrowserMemoActions({
        openBrowserTab: (url, profile, opts) => {
            calls.push({url, profile, opts});
            return {id: 'b4', name: 'y', browserUrl: url, browserOpenPromise: Promise.resolve()};
        },
        appActionFindBrowserDoc: () => ({}),
        buildActionApprovalSpec: () => ({}),
        memoListResultOf: () => ({}), memoListFilterOf: () => ({}), closeDocNow: () => {},
        sessionTitleOf: () => '',
        memoApi: () => ({}), docs: () => [],
        shouldAutoShowBrowser: () => false,
    } as any);
    await plain.open_browser_tab({url: 'https://example.com'}, {});
    assert.equal(calls[3].opts.activate, true, '非 AI 调用（无 callerSessionId）默认前台');
});

// mode=background：不建 doc / 不进标签栏，只开 Go 侧无标签后台实例；会话改绑前回收旧实例。
test('open_browser_tab mode=background：走无标签后台实例，不创建标签页', async () => {
    const calls = {tab: 0, bg: [] as any[], released: [] as string[]};
    const actions = createAppBrowserMemoActions({
        openBrowserTab: () => { calls.tab += 1; return {id: 'doc1', name: 'tab', browserUrl: 'about:blank', browserOpenPromise: Promise.resolve()}; },
        appActionFindBrowserDoc: () => ({}),
        buildActionApprovalSpec: () => ({}),
        memoListResultOf: () => ({}), memoListFilterOf: () => ({}), closeDocNow: () => {},
        sessionTitleOf: () => '',
        memoApi: () => ({}), docs: () => [],
        shouldAutoShowBrowser: () => true,
        openBackgroundBrowser: (url, profileKey) => {
            calls.bg.push({url, profileKey});
            return {id: 'bg1', name: '后台', browserUrl: url, browserOpenPromise: Promise.resolve()};
        },
        releaseBackgroundBrowser: (sessionId) => { calls.released.push(String(sessionId)); return Promise.resolve(); },
    } as any);
    const result = await actions.open_browser_tab({mode: 'background', profileKey: 'sess-s1'}, {callerSessionId: 's1'});
    assert.equal(result.browserTab.id, 'bg1');
    assert.deepEqual(calls.bg, [{url: 'about:blank', profileKey: 'sess-s1'}]);
    assert.equal(calls.tab, 0, 'background 模式不得创建标签页 doc');
    assert.deepEqual(calls.released, ['s1'], '开新实例前回收同会话旧的无标签实例');
});
