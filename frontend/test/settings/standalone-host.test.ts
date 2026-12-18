import test from 'node:test';
import assert from 'node:assert/strict';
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
