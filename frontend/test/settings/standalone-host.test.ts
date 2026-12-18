import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {serializeSettingsSnapshot, rowTarget, startStandaloneSettings} from '../../src/settings/runtime/standalone-host.ts';
test('settings writes global values, retaining even recently changed editor-only preferences', () => {
    const prev=JSON.stringify({writingMode:true, sidebarWidth:330});
    const out=serializeSettingsSnapshot({theme:'day', writingMode:false, sidebarWidth:140, showSidebar:false},prev,true);
    assert.deepEqual(JSON.parse(out),{theme:'day',writingMode:true,sidebarWidth:330});
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'dark',showSidebar:false},out,false)),{theme:'dark',showSidebar:false});
});
test('an empty profile does not acquire editor layout defaults from the settings window', () => {
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'a',alwaysOnTop:true},null,true)),{theme:'a'});
    assert.throws(() => serializeSettingsSnapshot({},'[]',true));
    assert.equal(rowTarget(null),'');
});

test('独立窗只揭开最新请求的设置页，行定位不重复打开页面', async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'document', original);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const calls: string[] = [];
    const pane = {dataset: {pane: 'editor-tabs'}};
    const row = {closest: () => pane};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add: value => calls.push(value)}},
        documentElement: {classList: {remove: value => calls.push('remove ' + value)}},
        querySelector: () => null,
        querySelectorAll: () => [pane],
        getElementById: id => id === 'target' ? row : null,
    }});
    type Route = {workspace: string; pane: string; row?: string};
    const pending: Array<(route: Route) => void> = [];
    let navigate: () => void;
    const ready = startStandaloneSettings({
        onNavigate: fn => { navigate = fn; },
        getRoute: () => new Promise<Route>(resolve => pending.push(resolve)),
        workspace: value => calls.push(value),
        apply: () => calls.push('apply'),
        open: value => calls.push('open ' + value),
        locate: (value, element) => {
            assert.equal(element, row);
            calls.push('locate ' + value);
        },
        minimize() {}, maximize() {},
    });
    navigate();
    pending[0]({workspace: 'old', pane: 'general'});
    await ready;
    assert.deepEqual(calls, ['settings-window']);
    pending[1]({workspace: 'current', pane: 'editor-tabs', row: 'target'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['settings-window', 'current', 'apply', 'locate editor-tabs', 'remove app-booting']);
    navigate();
    pending[2]({workspace: 'next', pane: 'missing', row: 'target'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(5), ['next', 'open general', 'remove app-booting']);
});

test('独立设置窗的接线：AI 面板只启动设置域、不装编辑器全局快捷键、状态栏提示有可见出口', () => {
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    const panel = readFileSync(new URL('../../src/ai/ai-panel.ts', import.meta.url), 'utf8');
    assert.match(main, /settingsOnly: \(\) => settingsEntry,/, '组合根必须把设置窗身份交给 AI 启动器');
    assert.match(main, /if \(!settingsEntry\) \{\s*window\.addEventListener\('keydown', handleGlobalKeydown/,
        '编辑器全局快捷键的面板都挂在被隐藏的 #app 下，不能装进设置窗');
    assert.match(main, /toast: \(text: string, isError: boolean\) => messageCenter\.add\(/,
        'flash 只写状态栏，设置窗里必须给它一个可见出口');
    // bootSettings 只做设置域的事：会话列表 / 采纳会话 / 队列恢复 / 子代理 HUD 一个都不能有
    // （采纳会话会改写 active 会话配置并挂会话目录监听，隐藏后不再摘除）。
    const body = panel.slice(panel.indexOf('function bootSettings()'), panel.indexOf('// 群聊成员模型解析'));
    assert.match(body, /bindSettingsPane\(\)/);
    for (const forbidden of ['initSessionList', 'adoptWorkspaceSession', 'whenSessionsReady', 'restorePersistedQueue', 'initHud']) {
        assert.ok(!body.includes(forbidden), 'bootSettings 不得调用 ' + forbidden);
    }
});

test('设置窗把状态栏提示镜像到可见出口：清空不提示，错误样式跟着走', async t => {
    const saved = {
        document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
        MutationObserver: Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver'),
    };
    t.after(() => {
        for (const [name, desc] of Object.entries(saved)) {
            if (desc) Object.defineProperty(globalThis, name, desc);
            else Reflect.deleteProperty(globalThis, name);
        }
    });
    let changed: (() => void) | undefined;
    class FakeObserver { constructor(fn: () => void) { changed = fn; } observe() {} }
    Object.defineProperty(globalThis, 'MutationObserver', {configurable: true, writable: true, value: FakeObserver});
    let isError = false;
    const status = {textContent: '', classList: {contains: () => isError}};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {remove() {}}},
        querySelector: () => null, querySelectorAll: () => [],
        getElementById: (id: string) => id === 'st-message' ? status : null,
    }});
    const toasts: Array<[string, boolean]> = [];
    await startStandaloneSettings({
        toast: (text, error) => toasts.push([text, error]),
        onNavigate: () => {}, getRoute: async () => ({workspace: '', pane: 'general'}),
        workspace: () => {}, apply: () => {}, open: () => {}, locate: () => {},
        minimize() {}, maximize() {},
    });
    isError = true; status.textContent = '保存失败：磁盘只读'; changed!();
    status.textContent = ''; changed!();
    isError = false; status.textContent = '已复制'; changed!();
    assert.deepEqual(toasts, [['保存失败：磁盘只读', true], ['已复制', false]]);
});
