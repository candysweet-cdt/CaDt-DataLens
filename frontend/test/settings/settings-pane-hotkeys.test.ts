// settings-pane-hotkeys：全局快捷键设置卡片（纯函数 + 接线护栏）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {formatGlobalAccel, validateGlobalCombo} from '../../src/settings/panes/settings-pane-hotkeys.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

test('formatGlobalAccel：Super 显示为 Win，分隔符带空格；mac 用符号', () => {
    assert.equal(formatGlobalAccel('Ctrl+Alt+Super+X', false), 'Ctrl + Alt + Win + X');
    assert.equal(formatGlobalAccel('Ctrl+Alt+A', false), 'Ctrl + Alt + A');
    assert.equal(formatGlobalAccel('Ctrl+Shift+F5', false), 'Ctrl + Shift + F5');
    assert.equal(formatGlobalAccel('', false), '');
    assert.equal(formatGlobalAccel('Ctrl+Alt+Shift+A', true), '⌘ + ⌥ + ⇧ + A');
    assert.equal(formatGlobalAccel('Alt+Super+Z', true), '⌥ + ⌘ + Z');
});

test('validateGlobalCombo：与 Go keyaccel 同口径（修饰键 + 字母/数字/F 键，或裸 F 键）', () => {
    for (const ok of ['Ctrl+Alt+Q', 'ctrl+shift+x', 'Alt+Shift+F5', 'F5', 'F24', 'Meta+Alt+Z', 'Ctrl+1']) {
        assert.equal(validateGlobalCombo(ok).ok, true, `应接受 ${ok}`);
    }
    for (const bad of ['', 'X', '9', 'Ctrl', 'Ctrl+Alt+Del', 'Ctrl+N+M', 'Ctrl+Alt++', 'Ctrl+F25', 'Ctrl+Space']) {
        assert.equal(validateGlobalCombo(bad).ok, false, `应拒绝 ${bad}`);
    }
});

test('真实 DOM：录制 / 提交 / 清除 / 总开关 / Esc 取消录制且不关设置对话框', (t) => {
    inBrowser(t, ['./src/core/ui/overlay-stack.ts', './src/settings/panes/settings-pane-hotkeys.ts'],
        async (api: any, check: any) => {
            const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
            const dlg = document.querySelector('.settings-pane') as HTMLElement;
            api.overlayStack.install(window);
            let closed = 0;
            api.overlayStack.open({id: 'settings-dialog', kind: 'dialog', el: dlg, onClose: () => { closed++; return true; }});
            const defaults = [
                {id: 'capture', label: '屏幕截图', defaultAccel: 'Ctrl+Alt+X', accel: 'Ctrl+Alt+X', registered: true, error: ''},
                {id: 'aiFloat', label: 'AI 浮窗', defaultAccel: 'Ctrl+Alt+A', accel: 'Ctrl+Alt+A', registered: true, error: ''},
            ];
            let state: any = {enabled: true, supported: true, items: defaults};
            const calls: any[] = [];
            const flashes: string[] = [];
            const backend = {
                GetGlobalHotkeys: async () => state,
                SetGlobalHotkey: async (action: string, accel: string) => {
                    calls.push([action, accel]);
                    state = {...state, items: state.items.map((item: any) => item.id === action
                        ? {...item, accel, registered: !!accel, error: ''} : item)};
                    return state;
                },
                SetGlobalHotkeysEnabled: async (enabled: boolean) => {
                    calls.push(['enabled', enabled]);
                    state = {...state, enabled};
                    return state;
                },
                ResetGlobalHotkeys: async () => {
                    calls.push(['reset']);
                    state = {...state, enabled: true, items: defaults};
                    return state;
                },
            };
            const pane = api.createSettingsPaneHotkeys({backend, flash: (message: string) => flashes.push(message)});
            pane.mount();
            await tick();
            await tick();
            const byId = (id: string) => document.getElementById(id) as HTMLElement | null;
            const record = () => byId('ghk-record-capture') as HTMLButtonElement;

            check(document.querySelectorAll('.ghk-row').length === 2, '两行动作');
            check(record().textContent === 'Ctrl + Alt + X', '显示当前快捷键');
            check(!!byId('ghk-clear-capture'), '有清除按钮');

            // 进入录制：聚焦录制按钮并让弹层栈对 Esc 让路
            record().click();
            await tick();
            check(record().textContent === '请按下快捷键…', '进入录制提示');
            check(document.activeElement === record(), '焦点落在录制按钮');
            check(record().dataset.escLocal === '1', '录制态标记 esc-local');
            (document.activeElement as HTMLElement).dispatchEvent(
                new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
            await tick();
            check(closed === 0, 'Esc 取消录制时不关闭设置对话框');
            check(record().textContent === 'Ctrl + Alt + X', 'Esc 后恢复原快捷键');

            // 重新录制 Ctrl+Alt+Q
            record().click();
            await tick();
            (document.activeElement as HTMLElement).dispatchEvent(
                new KeyboardEvent('keydown', {key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true, bubbles: true, cancelable: true}));
            await tick();
            await tick();
            await tick();
            check(calls.some((c) => c[0] === 'capture' && c[1] === 'Ctrl+Alt+Q'), '提交录制组合键');
            check(record().textContent === 'Ctrl + Alt + Q', '显示新快捷键');

            // 清除
            (byId('ghk-clear-capture') as HTMLButtonElement).click();
            await tick();
            await tick();
            check(calls.some((c) => c[0] === 'capture' && c[1] === ''), '清除提交空串');
            check(record().textContent === '点击设置快捷键' && !byId('ghk-clear-capture'), '清除后显示占位');

            // 总开关
            const toggle = byId('opt-global-hotkeys-enabled') as HTMLInputElement;
            check(toggle.checked === true, '总开关默认开');
            toggle.click();
            await tick();
            await tick();
            check(toggle.checked === false && calls.some((c) => c[0] === 'enabled' && c[1] === false), '关闭总开关');
            check(record().disabled === true, '关闭后录制框禁用');
            toggle.click();
            await tick();
            await tick();
            check(toggle.checked === true && record().disabled === false, '重新启用');

            // 非录制态 Esc 仍由弹层栈关掉设置对话框
            document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
            check(closed === 1, '非录制态 Esc 保持原有关闭语义');
        }, '', '<div class="settings-pane" data-pane="shortcuts"><div class="set-card" id="global-hotkeys-card"></div></div>');
});

test('接线：设置页挂载卡片、录制监听早于全局 keydown、事件已登记', () => {
    const html = read('index.html');
    assert.match(html, /id="global-hotkeys-card"/, 'index.html 应有全局快捷键卡片容器');
    const pane = read('src/settings/panes/settings-pane-hotkeys.ts');
    assert.match(pane, /window\.addEventListener\('keydown', onKeyDown, true\)/, '录制需用捕获阶段监听');
    assert.match(pane, /stopImmediatePropagation\(\)/, '录制态必须挡住设置页自己的快捷键分发');
    assert.match(pane, /onAppEvent\('global-hotkeys-changed'/, '需订阅跨窗变更事件');
    const ui = read('src/settings/settings-ui.ts');
    assert.match(ui, /createSettingsPaneHotkeys\(/, 'settings-ui 需创建并挂载全局快捷键卡片');
    assert.match(ui, /hotkeysPane\.mount\(\)/, '卡片必须在 createSettingsUI 阶段挂载（早于全局 keydown 注册）');
    const scope = read('src/core/event-scope.ts');
    assert.match(scope, /'global-hotkeys-changed': 'app'/, '事件必须在 event-scope 登记为 app 级');
    const css = read('src/styles/settings.css');
    assert.match(css, /\.ghk-field\s*\{/, '录制框样式需在 settings.css 中');
    const mock = read('src/dev/mock-backend.ts');
    for (const method of ['GetGlobalHotkeys', 'SetGlobalHotkeysEnabled', 'SetGlobalHotkey', 'ResetGlobalHotkeys']) {
        assert.match(mock, new RegExp(`async ${method}\\(`), `mock 后端缺 ${method}`);
    }
});
