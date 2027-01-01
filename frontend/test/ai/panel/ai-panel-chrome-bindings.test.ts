// ai-panel-chrome-bindings.test.ts —— 面板头部与新建会话操作条的点击绑定。
//
// 从 ai-panel.ts 的 bindPanelInteractions 前两段搬出（69 行）。
// 断言重点是三条「看起来能简化、简化就出事故」的语义：
//   ① 悬浮窗关闭**不走** runtime.Quit（走 ForceClose 或面板内确认框），空闲与繁忙分岔；
//   ② 新建和工作区选择器互不触发；③ 选择器为独立可聚焦按钮。
import {inBrowser} from '../../_helpers/ui-browser.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPanelChromeBindings} from '../../../src/ai/panel/ai-panel-chrome-bindings.ts';
import {createPanelDomain} from '../../../src/ai/compose/panel-factory.ts';
import {iconSvg} from '../../../src/core/icons.ts';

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

// 走真实窗口控制逻辑，模拟的是 Wails 读写与最小 DOM。
function floatPanel(runtime: any) {
    let collapsed = false;
    const action = () => fakeEl({
        dataset: {}, innerHTML: '',
        setAttribute(name: string, value: string) { this[name] = value; },
    });
    const el = {floatFullscreen: action(), floatCollapse: action()};
    let sync: () => Promise<void>;
    const win = fakeEl({runtime, clearTimeout() {}, setTimeout(fn) { sync = fn; }});
    const domain = createPanelDomain({
        el, window: win, panel: fakeEl({querySelectorAll: () => []}),
        document: fakeEl({body: {classList: {add() {}, remove() {}}}}),
        nodes: {}, popovers: {}, menus: {desktopEntry: {}},
        windowCtl: {floatWindow: () => true},
        geom: {
            drag: {get: () => null}, isOpen: () => false, backend: {},
            floatCollapsed: () => collapsed, setFloatCollapsed: (v) => { collapsed = v; },
            sizeBeforeCollapse: {get: () => null, set() {}},
        },
    } as any);
    domain.bind();
    return {el, toggle: domain.window.toggleFloatFullscreen, resize() { win.fire('resize'); return sync(); }};
}

function expectAction(button: any, key: string, label: string) {
    assert.equal(button.innerHTML, iconSvg(key, 14));
    assert.equal(button.dataset.tip, label);
    assert.equal(button['aria-label'], label);
}

test('双击 AI 标题区只在分屏空白处开合编辑区，不切换面板形态', t => {
    inBrowser(t, ['./src/ai/compose/panel-factory.ts'], async (api, check) => {
        const panel = document.querySelector('aside')!;
        const dockParent = panel.parentElement!;
        let mode = 'dock', floating = false, collapsed = false;
        const calls: boolean[] = [];
        api.createPanelDomain({
            el: {head: panel.querySelector('#ai-head')}, panel, document, window, nodes: {}, menus: {},
            windowCtl: {floatWindow: () => floating}, geom: {mode: () => mode, dockParent},
            editorCollapse: {isCollapsed: () => collapsed, collapse: next => calls.push(collapsed = next)},
        }).bind();
        const dbl = (selector: string) => panel.querySelector(selector)!.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
        for (const selector of ['.ai-title', 'button', 'button span', '.ai-marquee']) dbl(selector);
        check(!calls.length, '标题、按钮、图标和桌面提示不应改变布局');
        dbl('.ai-head-actions');
        dbl('#ai-head');
        check(calls.join() === 'true,false', '空白处双击收起，再双击展开');
        mode = 'fullscreen';
        dbl('#ai-head');
        mode = 'dock';
        floating = true;
        dbl('#ai-head');
        floating = false;
        dockParent.classList.add('ai-dock-fill');
        dbl('#ai-head');
        check(calls.length === 2, '全屏、浮窗和无活动文档时不改变编辑区');
    }, '', `<aside><div id="ai-head"><div class="ai-head-title-row">
        <div class="ai-title-wrap"><span class="ai-title">会话</span></div>
        <div class="ai-head-actions"><button><span></span></button></div>
    </div><div class="ai-marquee"></div></div></aside>`);
});

test('浮窗收起和恢复时，箭头与提示始终表示下一步操作', () => {
    const {el} = floatPanel({});
    el.floatCollapse.fire('click');
    expectAction(el.floatCollapse, 'chevron-down', '展开（恢复面板）');
    el.floatCollapse.fire('click');
    expectAction(el.floatCollapse, 'chevron-up', '收起（只保留标题栏）');
});

test('浮窗全屏同步首帧、外部变化及连续点击，过期查询不回写', async () => {
    let full = true;
    let changes = 0;
    const runtime = {
        WindowIsFullscreen: () => Promise.resolve(full),
        WindowFullscreen() { full = true; changes++; },
        WindowUnfullscreen() { full = false; changes++; },
    };
    const {el, toggle, resize} = floatPanel(runtime);
    await Promise.resolve();
    expectAction(el.floatFullscreen, 'fullscreen-exit', '退出全屏');
    await Promise.all([toggle(), toggle()]);
    assert.equal(changes, 1);
    expectAction(el.floatFullscreen, 'fullscreen-enter', '全屏（当前窗口）');
    let release: (value: boolean) => void;
    runtime.WindowIsFullscreen = () => new Promise<boolean>(resolve => { release = resolve; });
    const old = resize();
    runtime.WindowIsFullscreen = () => Promise.resolve(full);
    await toggle();
    release(false);
    await old;
    expectAction(el.floatFullscreen, 'fullscreen-exit', '退出全屏');
    full = false;
    await resize();
    expectAction(el.floatFullscreen, 'fullscreen-enter', '全屏（当前窗口）');
});

function makeEnv(over: any = {}) {
    const calls = [];
    const el = {close: fakeEl(), floatFullscreen: fakeEl(), floatCollapse: fakeEl(), newBtn: fakeEl(), gitBtn: fakeEl(), dialog: {}};
    const nodes = {
        activityButton: fakeEl(),
        toolbarButton: fakeEl(),
        sessionActionNewBtn: fakeEl(),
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
        floatControl: {
            floatWindow: () => !!over.floatWindow,
            hasRunningTurn: () => !!over.running,
            forceQuitFloatWindow: () => calls.push('forceQuit'),
        },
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
            toggleFullscreen: () => calls.push('toggleFullscreen'),
            setCollapsed: (v) => calls.push('setCollapsed:' + v),
            isCollapsed: () => !!over.collapsed,
        },
        sessionActions: {
            requestNew: () => calls.push('requestNew'),
            requestNewHere: () => calls.push('requestNewHere'),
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

test('浮窗全屏 / 收起按钮各自转调', () => {
    const {calls, el} = makeEnv({collapsed: true});
    el.floatFullscreen.fire('click');
    el.floatCollapse.fire('click');
    assert.deepEqual(calls, ['toggleFullscreen', 'setCollapsed:false'], '收起时点它应展开');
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

test('下拉与主按钮各自可聚焦，打开沙盒不重复新建普通会话', t => {
    inBrowser(t, ['./src/ai/panel/ai-panel-chrome-bindings.ts', './src/ai/session/ai-new-session-picker.ts'], async (api, check) => {
        const main = document.querySelector('button')!;
        const calls: string[] = [];
        api.createAIPanelChromeBindings({el: {}, nodes: {sessionActionNewBtn: main}, ensureOpen: () => calls.push('open'),
            sessionActions: {requestNew: () => calls.push('new'), requestNewHere: anchor => api.showNewSessionPicker({
                anchor, recents: ['D:/demo'], onSandbox: () => calls.push('sandbox'),
            })},
        }).bind();
        const chev = document.querySelector<HTMLButtonElement>('button#ai-session-action-chev')!;
        check(chev.parentNode === main.parentNode && chev.tabIndex === 0 && chev.querySelector('svg'), '独立焦点与图标');
        main.click();
        chev.click();
        const rows = [...document.querySelectorAll<HTMLButtonElement>('.ai-new-session-pop-item')];
        check(rows.length === 3 && rows[2].textContent.includes('会话沙盒'), '最近工作区、打开文件夹、沙盒');
        rows[2].click();
        check(calls.join() === 'open,new,open,sandbox' && !document.querySelector('.ai-new-session-pop'), '只触发一次');
    }, '', '<div class="ai-session-action-split"><button>新建会话</button></div>');
});

test('自动化 / 投递：都先确保面板打开', () => {
    const {calls, nodes} = makeEnv();
    nodes.sessionActionAutoBtn.fire('click');
    nodes.sessionActionSendBtn.fire('click');
    assert.deepEqual(calls, ['ensureOpen', 'openSchedules', 'ensureOpen', 'openDeliver']);
});

test('节点缺失时不报错（不同窗口形态下这些按钮可能不存在）', () => {
    const bare = {el: {close: fakeEl()}};
    const deps = {
        el: bare.el,
        nodes: {},
        toggle: () => {},
        toggleDockEditor: () => {},
        open: () => {},
        ensureOpen: () => {},
        floatControl: {
            floatWindow: () => false,
            hasRunningTurn: () => false,
            forceQuitFloatWindow: () => {},
        },
        dialogs: {node: () => ({}), button: () => ({}), open: () => {}, close: () => {}},
        sideWindow: {toggleFullscreen: () => {}, setCollapsed: () => {}, isCollapsed: () => false},
        sessionActions: {requestNew: () => {}, requestNewHere: () => {}, openSchedules: () => {}, openDeliver: () => {}},
        showGitMenu: () => {},
    };
    assert.doesNotThrow(() => createAIPanelChromeBindings(deps).bind());
});
