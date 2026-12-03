// activity-bar.test.mjs：活动栏普通按钮的行为契约——
// 侧栏 / 底部面板按钮的固定映射、可选按钮缺失时的容错、显式动作（便签 / 折叠 / 应用页面 /
// 设置 / 关于）是否调用原有入口，以及动作在点击时才取值（晚绑定）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {installActivityBarBindings} from '../../src/shell/titlebar/activity-bar.ts';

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
    const elements = {...buttons, ...overrides};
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
