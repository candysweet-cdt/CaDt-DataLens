// activity-bar.test.ts：活动栏普通按钮的行为契约——
// 侧栏 / 底部面板按钮的固定映射、可选按钮缺失时的容错、显式动作（便签 / 折叠 / 应用页面 /
// 设置 / 关于）是否调用原有入口，以及动作在点击时才取值（晚绑定）。
// 另含「更多」弹层的条目组装与 AI 会话状态点（从 main.ts 下沉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {applySessionBadge, buildMoreMenuItems, installActivityBarBindings} from '../../src/shell/titlebar/activity-bar.ts';
import {appPageGroups} from '../../src/core/app-pages.ts';

function button() {
    const listeners = new Map();
    return {
        addEventListener: (type, handler) => listeners.set(type, handler),
        click: () => listeners.get('click')(),
        bound: () => listeners.has('click'),
    };
}

function setup(overrides = {}) {
    const calls = [];
    const buttons = {
        abFiles: button(),
        abStructure: button(),
        abGit: button(),
        abChats: button(),
        abDatabase: button(),
        abMaven: button(),
        abTerminal: button(),
        abGitGraph: button(),
        abDebug: button(),
        abMemo: button(),
        editorCollapseStrip: button(),
        abAppPages: button(),
        abSettings: button(),
        abAbout: button(),
    };
    const elements: any = {...buttons, ...overrides};
    const actions = {
        toggleSidebarView: (view) => calls.push(['sidebar', view]),
        toggleDockView: (view) => calls.push(['dock', view]),
        openMemoTab: () => calls.push(['memo']),
        toggleEditorCollapsed: () => calls.push(['collapse']),
        toggleAppPagesPanel: () => calls.push(['app-pages']),
        openSettings: (pane) => calls.push(['settings', pane]),
    };
    installActivityBarBindings({elements, actions});
    return {elements, buttons, actions, calls};
}

test('侧栏按钮按固定映射切换到对应视图', () => {
    const {elements, calls} = setup();
    const expected = [
        ['abFiles', 'files'],
        ['abStructure', 'structure'],
        ['abGit', 'git'],
        ['abChats', 'chats'],
        ['abDatabase', 'database'],
        ['abMaven', 'maven'],
    ];
    for (const [id] of expected) elements[id].click();
    assert.deepEqual(calls, expected.map(([, view]) => ['sidebar', view]));
});

test('底部面板按钮按固定映射切换到对应面板', () => {
    const {elements, calls} = setup();
    for (const id of ['abTerminal', 'abGitGraph', 'abDebug']) elements[id].click();
    assert.deepEqual(calls, [['dock', 'terminal'], ['dock', 'graph'], ['dock', 'debug']]);
});

test('便签 / 折叠 / 应用页面走各自显式回调，设置与关于进设置页对应 pane', () => {
    const {elements, calls} = setup();
    elements.abMemo.click();
    elements.editorCollapseStrip.click();
    elements.abAppPages.click();
    elements.abSettings.click();
    elements.abAbout.click();
    assert.deepEqual(calls, [['memo'], ['collapse'], ['app-pages'], ['settings', 'general'], ['settings', 'about']]);
});

test('可选按钮缺失时其余按钮照常工作', () => {
    const {elements, buttons, calls} = setup({abMaven: null, abDebug: undefined, abAbout: null});
    assert.equal(buttons.abMaven.bound(), false);
    assert.equal(buttons.abDebug.bound(), false);
    assert.equal(buttons.abAbout.bound(), false);

    elements.abFiles.click();
    elements.abTerminal.click();
    elements.abSettings.click();
    assert.deepEqual(calls, [['sidebar', 'files'], ['dock', 'terminal'], ['settings', 'general']]);
});

test('动作在点击时才取值（晚绑定）', () => {
    const {elements, actions, calls} = setup();
    actions.openMemoTab = () => calls.push(['memo-new']);
    actions.openSettings = (pane) => calls.push(['settings-new', pane]);

    elements.abMemo.click();
    elements.abAbout.click();
    assert.deepEqual(calls, [['memo-new'], ['settings-new', 'about']]);
});

test('活动栏按钮只绑定一次点击（不重复触发）', () => {
    const {elements, calls} = setup();
    elements.abFiles.click();
    elements.abSettings.click();
    assert.equal(calls.length, 2);
});

test('「更多」弹层 = 视图菜单 + 应用页面子菜单：组间加分隔线，点行打开对应的应用页面标签', () => {
    const opened = [];
    const items = buildMoreMenuItems({
        viewMenuItems: () => [{label: '侧栏', action: () => {}}, {label: '终端', action: () => {}}],
        settings: {},
        openAppPageTab: (pageId) => opened.push(pageId),
    });
    assert.deepEqual(items.slice(0, 2).map((it) => it.label), ['侧栏', '终端'], '视图菜单原样在前');
    assert.equal(items[2].sep, true, '视图菜单与应用页面之间有一条分隔线');
    assert.equal(items[3].label, '应用页面');
    const groups = appPageGroups({});
    // 子菜单与 APP_PAGES 的分组一一对应：组内保持登记顺序，分隔线只出现在组与组之间
    assert.deepEqual(
        items[3].submenu.map((it) => (it.sep ? '|' : it.label)),
        groups.flatMap((group, index) => [...(index ? ['|'] : []), ...group.pages.map((page) => page.label)]),
    );
    const first = groups[0].pages[0];
    items[3].submenu.find((it) => it.label === first.label).action();
    assert.deepEqual(opened, [first.id]);
    // 条件可见页按传入的 settings 过滤：认知索引只在 aiCognition 开启时出现（漏传 settings 会永远隐藏）
    // 视图菜单为空时条目是 [分隔线, 应用页面]，按标签取而不是按下标
    const labelsOf = (settings) => buildMoreMenuItems({viewMenuItems: () => [], settings, openAppPageTab: () => {}})
        .find((it) => it.label === '应用页面').submenu.map((it) => it.label);
    assert.equal(labelsOf({}).includes('认知索引'), false);
    assert.equal(labelsOf({aiCognition: true}).includes('认知索引'), true);
});

test('AI 会话状态点：只保留最新一种，未知 kind 清空；按钮缺失时不炸', () => {
    const classes = new Set();
    // 按钮桩只实现 applySessionBadge 用到的 classList，鸭子类型上等价于 HTMLElement
    const btn: any = {classList: {add: (name) => classes.add(name), remove: (...names) => names.forEach((name) => classes.delete(name))}};
    applySessionBadge(btn, 'error');
    applySessionBadge(btn, 'pending');
    assert.deepEqual([...classes], ['dot-pending'], '换一种状态时先清掉旧的颜色 class');
    applySessionBadge(btn, 'idle');
    assert.deepEqual([...classes], [], '不在三种之内的 kind 表示「没有状态」，清空');
    assert.doesNotThrow(() => applySessionBadge(null, 'done'), '窗口形态不同时按钮可能缺失');
});
