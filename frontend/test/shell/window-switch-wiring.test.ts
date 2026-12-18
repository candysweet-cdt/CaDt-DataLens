// 窗口切换器接线护栏（v3 一进程多窗口）：
// quick-switch「窗口」层 ↔ Go 窗口注册表（WindowList / WindowFocusByName）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createAppEventBridge} from '../../src/core/app-events.ts';
import {createWindowLifetime} from '../../src/shell/windows/window-lifetime.ts';
import {installWindowCommands, installWorkspaceEvents} from '../../src/shell/windows/window-events.ts';
import {installWindowShutdown} from '../../src/shell/windows/window-close.ts';
import {installWindowDrop} from '../../src/shell/drop/window-drop.ts';
import {subscribeCommandEvents} from '../../src/shell/terminal-events.ts';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const quickSrc = read('../../src/shell/palette/quick-switch.ts');
const quickEntriesSrc = read('../../src/shell/palette/quick-switch-entries.ts');
const mainSrc = read('../../src/main.ts');
const scopeSrc = read('../../src/core/event-scope.ts');

test('quick-switch 有「窗口」层：入口、子项来源与动态刷新', () => {
    assert.match(quickSrc, /\{label: '窗口', enter: 'windows'\}/);
    assert.match(quickSrc, /level === 'windows'/);
    assert.match(quickSrc, /deps\.windowSwitchEntries\(\)/);
    assert.match(quickSrc, /refreshWindowSwitchEntries/);
});

test('main.js 维护窗口列表缓存并按 target 跳转', () => {
    assert.match(quickEntriesSrc, /async function refreshWindowSwitchEntries/);
    assert.match(quickEntriesSrc, /deps\.backend\.WindowList/);
    assert.match(quickEntriesSrc, /deps\.backend\.WindowFocusByName/);
    // 用户裁定：当前窗口也列出（勾选标记 + 「（当前）」），点击自身 no-op
    assert.match(quickEntriesSrc, /checked: !!w\.self/);
});

test('全局热键的目标事件已登记（app-open-terminal）', () => {
    assert.match(mainSrc, /installWindowCommands\(\{[\s\S]*?openTerminal: \(\) => toggleDockView\('terminal'\)/);
    assert.match(read('../../src/shell/windows/window-events.ts'), /onWindow\('app-open-terminal'/);
    assert.match(scopeSrc, /'app-open-terminal': 'window'/);
});

function windowHarness(windowName = 'A') {
    // Node EventTarget 对 removeEventListener(..., true) 不按 DOM 等价于 {capture: true}；
    // 桩在边界统一转为对象，保留对 capture 必须一致的检查。
    const win = new EventTarget() as Window;
    const remove = win.removeEventListener.bind(win);
    win.removeEventListener = (name, listener, options) =>
        remove(name, listener, typeof options === 'boolean' ? {capture: options} : options);
    const handlers = new Map<string, (value: any, options: {sender?: string}) => void>();
    const bridge = createAppEventBridge({
        windowName, rt: {EventsOn(name, callback) { handlers.set(name, callback); }},
    });
    const lifetime = createWindowLifetime(win, bridge);
    const emit = (event: string, value: any, sender?: string) => handlers.get(event)?.(value, {sender});
    return {bridge, lifetime, emit, win, appEvents: lifetime.appEvents};
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('定向事件只给目标窗口，复用请求同一 reqId 只执行和应答一次，无编号的启动请求不合并', async () => {
    const log: string[] = [];
    const views = ['A', 'B'].map(name => {
        const view = windowHarness(name);
        installWindowCommands({
            appEvents: view.appEvents,
            openSettingsOwnerPage: page => log.push(name + ':' + page), openTargets: paths => log.push(name + ':' + paths),
            handleNotifyActivation: id => log.push(name + ':' + id), openMemo: () => log.push(name + ':memo'),
            openTerminal: () => log.push(name + ':term'),
            handleReuseSessionRequest: async req => {
                log.push(name + ':switch:' + req.sessionId);
                await tick();
                return req.sessionId === 'x' ? 'ok' : 'mismatch';
            },
            reply: (id, result) => log.push(name + ':' + id + '=' + result),
        });
        return view;
    });
    const send = (type: string, value: any, sender?: string) => views.forEach(v => v.emit(type, value, sender));
    send('settings-owner-page', 'plugins');
    send('settings-owner-page', 'plugins', 'B');
    send('open-targets', ['file'], 'A');
    send('ai-notify-activate', 'notify', 'B');
    send('app-open-terminal', null, 'A');
    send('app-open-memo', {}, 'B');
    const req = {reqId: 'id-1', sessionId: 'x'};
    send('app-open-ai-session', req, 'A');
    send('app-open-ai-session', req, 'A');
    await tick();
    send('app-open-ai-session', req, 'A');
    send('app-open-ai-session', {reqId: 'id-2', sessionId: 'gone'}, 'B');
    send('app-open-ai-session', {sessionId: 'x'}, 'B');
    send('app-open-ai-session', {sessionId: 'x'}, 'B');
    await tick();
    assert.deepEqual(log, ['B:plugins', 'A:file', 'B:notify', 'A:term', 'B:memo', 'A:switch:x',
        'A:id-1=ok', 'B:switch:gone', 'B:switch:x', 'B:switch:x', 'B:id-2=mismatch']);
    views.forEach(v => v.lifetime.dispose());
    send('settings-owner-page', 'onboarding', 'B');
    assert.equal(log.length, 11);
});

test('树只看当前根；编辑器独立过滤路径；保护仍只消费自己的根', () => {
    const {appEvents, emit} = windowHarness();
    const log: string[] = [];
    const alerts: any[] = [];
    const editorRoots: string[] = [];
    let root = 'D:/old';
    let memo: ((value: unknown) => void) | null = null;
    installWorkspaceEvents({
        appEvents, currentRoot: () => root, currentWatchRoot: () => root,
        normalizeWsKey: key => key.toLowerCase(), hasRoot: key => key === 'd:/old',
        currentExplorer: () => ({handleExternalChanges: () => log.push('tree')}),
        handleExternalDocChanges: p => editorRoots.push(p.root), attributePluginServiceWrites: () => log.push('attribution'),
        onMemoChange: payload => memo?.(payload), emitPluginChange: key => log.push(key),
        onMemoResource: () => log.push('resource'),
        panel: () => ({handleResourceChange: () => log.push('ai'), handleBridgeResourceChange: () => log.push('mail')}),
        guard: () => ({handleWorkspaceEvent: payload => alerts.push(payload)}),
    });
    root = 'D:/current';
    memo = () => log.push('memo');
    emit('workspace-changed', {root: 'D:/OLD'});
    emit('workspace-changed', {root: 'D:/other'});
    emit('workspace-changed', {root});
    emit('resource-changed', {kind: 'wipeguard', key: root, paths: ['a'], removed: ['b'], present: ['c'], overflow: true});
    emit('resource-changed', {kind: 'editor-documents', key: 'D:/outside', paths: ['a.txt']});
    assert.deepEqual(log, ['tree', 'attribution', 'memo', root, 'resource', 'ai', 'mail']);
    assert.deepEqual(editorRoots, ['D:/OLD', 'D:/other', root, 'D:/outside']);
    assert.deepEqual(alerts, [{root: 'D:/OLD'}, {root}, {root, paths: ['a'], removed: ['b'], present: ['c'], overflow: true}]);
});

test('全局退出：保存、会话收尾独立等待，局部失败也应答，重复广播不多回；离页只清自己的监听', async () => {
    const {lifetime, win, emit, bridge} = windowHarness();
    const log: string[] = [];
    let release!: () => void;
    let save!: () => void;
    let running = true;
    let poll!: () => void;
    const clock = {
        setInterval(fn, ms) { assert.equal(ms, 800); poll = fn as () => void; return 9; },
        clearInterval(id) { log.push('clear:' + id); },
    } as Pick<Window, 'setInterval' | 'clearInterval'>;
    installWindowShutdown({
        lifetime, clock,
        backend: {AppGracefulQuitAck: () => log.push('ack'), SetAIRunning: v => log.push('active:' + v)},
        flushCsvCellEditor() { log.push('csv'); throw Error('模拟提交失败'); },
        flushMemo: () => new Promise<void>(resolve => { save = resolve; }),
        panel: () => ({hasActiveTurn: () => running,
            settleForShutdown: () => new Promise<void>(resolve => { release = resolve; })}),
    });
    bridge.onApp('app-graceful-quit', () => log.push('peer'));
    poll(); poll(); running = false; poll();
    win.dispatchEvent(Object.assign(new Event('pagehide'), {persisted: true}));
    emit('app-graceful-quit', null);
    emit('app-graceful-quit', null);
    await tick();
    assert.deepEqual(log, ['active:true', 'active:false', 'csv', 'peer', 'peer']);
    release();
    await tick();
    assert.equal(log.includes('ack'), false);
    save();
    await tick();
    assert.equal(log.at(-1), 'ack');
    win.dispatchEvent(new Event('pagehide'));
    lifetime.dispose();
    emit('app-graceful-quit', null);
    assert.deepEqual(log.slice(5), ['ack', 'clear:9', 'peer']);
});

test('命令输出只路由到本窗或早期广播，退出回调一次性；文件拖入受引导页与窗口归属控制', async () => {
    const {win, emit, appEvents, lifetime} = windowHarness();
    const log: string[] = [];
    let onboarding = true;
    subscribeCommandEvents(appEvents, {
        output: new Map([['cmd', (stream, data) => log.push(stream + data)]]),
        exit: new Map([['cmd', code => log.push('exit:' + code)]]),
    });
    const doc = {querySelectorAll: () => [{classList: {remove: () => log.push('clear'), contains: () => false}}]} as any;
    installWindowDrop({
        window: win, document: doc, lifetime, runtime: true, onboardingOpen: () => onboarding,
        currentRoot: () => 'D:/root', flash: () => {}, copyIntoDir: () => {}, dbDrop: () => {},
        aiAttach: () => {}, openPaths: paths => log.push('open:' + paths[0]),
    });
    const drag = Object.assign(new Event('dragover', {cancelable: true}), {dataTransfer: {types: ['Files']}});
    win.dispatchEvent(drag);
    assert.equal(drag.defaultPrevented, true);
    emit('cmd-out', {id: 'cmd', stream: 'other', data: 'ignored'}, 'B');
    emit('cmd-out', {id: 'cmd', stream: 'out:', data: 'value'});
    emit('cmd-exit', {id: 'cmd', code: '1'}, 'A');
    emit('cmd-exit', {id: 'cmd', code: '2'}, 'A');
    const file = {target: 'editor', filenames: ['sample.txt']};
    emit('app-file-drop', file, 'B');
    emit('app-file-drop', file, 'A');
    onboarding = false;
    emit('app-file-drop', file, 'A');
    lifetime.dispose();
    emit('app-file-drop', file, 'A');
    const after = Object.assign(new Event('dragover', {cancelable: true}), {dataTransfer: {types: ['Files']}});
    win.dispatchEvent(after);
    await tick();
    assert.equal(after.defaultPrevented, false);
    assert.deepEqual(log, ['out:value', 'exit:1', 'clear', 'open:sample.txt', 'clear']);
});
