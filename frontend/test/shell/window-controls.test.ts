// window-controls.test.ts：标题栏按钮的运行时调用与窗口状态同步。
import test from 'node:test';
import assert from 'node:assert/strict';
import {iconSvg} from '../../src/core/icons.ts';
import {installTitlebarWindowControls} from '../../src/shell/titlebar/window-controls.ts';

// 手写事件目标桩：只实现 dataset/style/addEventListener/dispatch 这一小撮，
// 与完整 HTMLElement 形状刻意不同（还要当 window 用），故返回 any。
function eventTarget(): any {
    const listeners = new Map();
    return {
        dataset: {}, style: {},
        addEventListener: (type, listener) => listeners.set(type, listener),
        dispatch: (type, event) => listeners.get(type)(event),
    };
}

function installControls(mode = 'native') {
    const elements = new Map(['win-controls', 'wc-min', 'wc-max', 'wc-close', 'toolbar']
        .map((id) => [id, eventTarget()]));
    const calls = [];
    const timers = [];
    let maximised = false;
    const flags = {enableResize: true};
    const window = {
        ...eventTarget(),
        wails: {flags},
        setTimeout: (callback, delay) => timers.push({callback, delay}),
    };
    const rt = mode === 'browser' ? null : {
        WindowIsMaximised: () => maximised,
        WindowToggleMaximise: () => { maximised = !maximised; calls.push('toggle'); },
        WindowMinimise: () => calls.push('minimise'),
        WindowClose: mode === 'legacy' ? undefined : () => calls.push('close'),
        Quit: () => calls.push('quit'),
    };
    // document 桩只有 getElementById（真实 Document 还有 258 项），故断言到 any 上
    installTitlebarWindowControls({rt, window, document: {getElementById: (id) => elements.get(id)} as any});
    return {elements, calls, timers, flags, window};
}

test('浏览器直开时隐藏原生窗口按钮', () => {
    const {elements} = installControls('browser');
    assert.equal(elements.get('win-controls').style.display, 'none');
});

test('最小化和关闭调用窗口级方法，旧运行时缺少关窗方法时才退出', () => {
    const {elements, calls} = installControls();
    elements.get('wc-min').dispatch('click');
    elements.get('wc-close').dispatch('click');
    assert.deepEqual(calls, ['minimise', 'close']);

    const legacy = installControls('legacy');
    legacy.elements.get('wc-close').dispatch('click');
    assert.deepEqual(legacy.calls, ['quit']);
});

test('最大化和系统还原同步图标、提示及边缘缩放', async () => {
    const {elements, calls, timers, flags, window} = installControls();
    const maxButton = elements.get('wc-max');
    await Promise.resolve();
    assert.equal(maxButton.dataset.tip, '最大化');
    assert.equal(maxButton.innerHTML, iconSvg('maximize', 12));
    assert.equal(flags.enableResize, true);

    maxButton.dispatch('click');
    assert.deepEqual(calls, ['toggle']);
    const timer = timers.shift();
    assert.equal(timer.delay, 100);
    await timer.callback();
    assert.equal(maxButton.dataset.tip, '还原');
    assert.equal(maxButton.innerHTML, iconSvg('restore', 12));
    assert.equal(flags.enableResize, false);

    const toolbar = elements.get('toolbar');
    toolbar.dispatch('dblclick', {target: {closest: () => ({})}});
    assert.deepEqual(calls, ['toggle']);
    assert.equal(timers.length, 0);

    toolbar.dispatch('dblclick', {target: {closest: () => null}});
    assert.deepEqual(calls, ['toggle', 'toggle']);
    assert.equal(timers[0].delay, 120);
    await window.dispatch('resize');
    assert.equal(maxButton.dataset.tip, '最大化');
    assert.equal(flags.enableResize, true);
});
