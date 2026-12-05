// ai-panel-chrome-bindings.test.ts —— 面板头部与新建会话操作条的点击绑定。
//
// 从 ai-panel.ts 的 bindPanelInteractions 前两段搬出（69 行）。
// 断言重点是三条「看起来能简化、简化就出事故」的语义：
//   ① 悬浮窗关闭**不走** runtime.Quit（走 ForceClose 或面板内确认框），空闲与繁忙分岔；
//   ② ⌄ 嵌在新建按钮内部：命中它走「选工作区」并 stopPropagation，其余区域直接新建；
//   ③ ⌄ 是 span 不是 button：回车 / 空格也要能触发。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPanelChromeBindings} from '../../../src/ai/panel/ai-panel-chrome-bindings.ts';

function fakeEl(extra = {}) {
    const listeners = {};
    return Object.assign({
        listeners,
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        fire(type, event = {}) {
            for (const fn of listeners[type] || []) fn(event);
        },
    }, extra);
}

function makeEnv(over: any = {}) {
    const calls = [];
    const el = {close: fakeEl(), sideBtn: fakeEl(), floatFullscreen: fakeEl(), floatCollapse: fakeEl(), newBtn: fakeEl(), gitBtn: fakeEl(), dialog: {}};
    const nodes = {
        activityButton: fakeEl(),
        toolbarButton: fakeEl(),
        sessionActionNewBtn: fakeEl(),
        sessionActionNewChev: fakeEl(),
        sessionActionNewMoreBtn: fakeEl(),
        sessionActionAutoBtn: fakeEl(),
        sessionActionSendBtn: fakeEl(),
    };
    // 桩：deps 里 dialogs.open 会回写 lastDialog，且测试要往 deps 上追加覆盖键，
    // 推断出的字面量类型装不下，故用宽松对象。
    const deps: any = {
        el,
        nodes,
        toggle: () => calls.push('toggle'),
        open: (value) => calls.push('open:' + value),
        ensureOpen: () => calls.push('ensureOpen'),
        floatWindow: () => !!over.floatWindow,
        hasRunningTurn: () => !!over.running,
        forceQuitFloatWindow: () => calls.push('forceQuit'),
        dialogs: {
            node: (tag, cls, text) => ({tag, cls, text}),
            button: (label, cls, onClick) => ({label, cls, onClick}),
            open: (title, body, buttons) => {
                calls.push('dialog:' + title + ':' + buttons.map((b) => b.label).join(','));
                deps.lastDialog = {title, body, buttons};
            },
            close: () => calls.push('closeDialog'),
        },
        sideWindow: {
            toggleSide: () => calls.push('toggleSide'),
            toggleFullscreen: () => calls.push('toggleFullscreen'),
            setCollapsed: (v) => calls.push('setCollapsed:' + v),
            isCollapsed: () => !!over.collapsed,
        },
        sessionActions: {
            requestNew: () => calls.push('requestNew'),
            requestNewHere: (anchor) => calls.push('requestNewHere:' + (anchor === nodes.sessionActionNewChev ? 'chev' : 'other')),
            showMenu: () => calls.push('showMenu'),
            openSchedules: () => calls.push('openSchedules'),
            openDeliver: () => calls.push('openDeliver'),
        },
        showGitMenu: () => calls.push('showGitMenu'),
    };
    Object.assign(deps, over.deps);
    const api = createAIPanelChromeBindings(deps);
    api.bind();
    return {calls, el, nodes, deps, api};
}

// ---------- 窗口控制 ----------

test('活动栏 / 工具栏按钮都触发面板开关', () => {
    const {calls, nodes} = makeEnv();
    nodes.activityButton.fire('click');
    nodes.toolbarButton.fire('click');
    assert.deepEqual(calls, ['toggle', 'toggle']);
});

test('非悬浮窗：关闭按钮直接 open(false)', () => {
    const {calls, el} = makeEnv();
    el.close.fire('click');
    assert.deepEqual(calls, ['open:false']);
});

test('悬浮窗空闲：直接 ForceClose（不走 runtime.Quit 才会真的关上）', () => {
    const {calls, el} = makeEnv({floatWindow: true});
    el.close.fire('click');
    assert.deepEqual(calls, ['forceQuit']);
});

test('悬浮窗有回合：弹面板内确认框，确认才关', () => {
    const {calls, el, deps} = makeEnv({floatWindow: true, running: true});
    el.close.fire('click');
    assert.ok(calls.includes('dialog:关闭悬浮窗:取消,中断并关闭'), '两个按钮：取消在前、中断在后');
    assert.ok(!calls.includes('forceQuit'), '还没裁定不许关');
    deps.lastDialog.buttons[1].onClick();
    assert.ok(calls.includes('closeDialog'));
    assert.ok(calls.includes('forceQuit'));
});

test('悬浮窗有回合但面板里没有 dialog 容器：降级为直接关（否则点不动）', () => {
    const {calls, el} = makeEnv({floatWindow: true, running: true});
    el.dialog = null;
    makeEnv; // no-op，保持可读性
    el.close.fire('click');
    assert.deepEqual(calls, ['forceQuit']);
});

test('侧栏 / 全屏 / 收起按钮各自转调', () => {
    const {calls, el} = makeEnv({collapsed: true});
    el.sideBtn.fire('click');
    el.floatFullscreen.fire('click');
    el.floatCollapse.fire('click');
    assert.deepEqual(calls, ['toggleSide', 'toggleFullscreen', 'setCollapsed:false'], '收起时点它应展开');
});

test('新建 / Git 按钮转调', () => {
    const {calls, el} = makeEnv();
    el.newBtn.fire('click');
    el.gitBtn.fire('click');
    assert.deepEqual(calls, ['requestNew', 'showGitMenu']);
});

// ---------- 新建会话操作条 ----------

test('点新建按钮本体：在当前根新建（不弹选工作区）', () => {
    const {calls, nodes} = makeEnv();
    nodes.sessionActionNewBtn.fire('click', {target: {closest: () => null}});
    assert.deepEqual(calls, ['ensureOpen', 'requestNew']);
});

test('点按钮里的 ⌄：走「选工作区」并阻止冒泡', () => {
    const {calls, nodes} = makeEnv();
    let stopped = false;
    nodes.sessionActionNewBtn.fire('click', {
        target: {closest: (sel) => (sel === '#ai-session-action-chev' ? nodes.sessionActionNewChev : null)},
        stopPropagation: () => { stopped = true; },
    });
    assert.deepEqual(calls, ['ensureOpen', 'requestNewHere:chev']);
    assert.ok(stopped, '必须阻止冒泡，否则同一次点击会再走一遍「当前根新建」');
});

test('⌄ 是 span：回车与空格都要能触发选择器', () => {
    for (const key of ['Enter', ' ']) {
        const {calls, nodes} = makeEnv();
        let prevented = false;
        nodes.sessionActionNewChev.fire('keydown', {
            key, preventDefault: () => { prevented = true; }, stopPropagation: () => {},
        });
        assert.deepEqual(calls, ['ensureOpen', 'requestNewHere:chev'], key + ' 应触发选择器');
        assert.ok(prevented, '空格要阻止默认滚动');
    }
});

test('⌄ 上其它按键不触发', () => {
    const {calls, nodes} = makeEnv();
    nodes.sessionActionNewChev.fire('keydown', {key: 'a', preventDefault: () => {}, stopPropagation: () => {}});
    assert.deepEqual(calls, []);
});

test('⋯ / 自动化 / 投递：都先确保面板打开', () => {
    const {calls, nodes} = makeEnv();
    nodes.sessionActionNewMoreBtn.fire('click');
    nodes.sessionActionAutoBtn.fire('click');
    nodes.sessionActionSendBtn.fire('click');
    assert.deepEqual(calls, ['ensureOpen', 'showMenu', 'ensureOpen', 'openSchedules', 'ensureOpen', 'openDeliver']);
});

test('节点缺失时不报错（不同窗口形态下这些按钮可能不存在）', () => {
    const bare = {el: {close: fakeEl()}};
    const deps = {
        el: bare.el,
        nodes: {},
        toggle: () => {},
        open: () => {},
        ensureOpen: () => {},
        floatWindow: () => false,
        hasRunningTurn: () => false,
        forceQuitFloatWindow: () => {},
        dialogs: {node: () => ({}), button: () => ({}), open: () => {}, close: () => {}},
        sideWindow: {toggleSide: () => {}, toggleFullscreen: () => {}, setCollapsed: () => {}, isCollapsed: () => false},
        sessionActions: {requestNew: () => {}, requestNewHere: () => {}, showMenu: () => {}, openSchedules: () => {}, openDeliver: () => {}},
        showGitMenu: () => {},
    };
    assert.doesNotThrow(() => createAIPanelChromeBindings(deps).bind());
});
