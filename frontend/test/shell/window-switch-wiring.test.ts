// 窗口切换器接线护栏（v3 一进程多窗口）：
// quick-switch「窗口」层 ↔ Go 窗口注册表（WindowList / WindowFocusByName）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createAppEventBridge} from '../../src/core/app-events.ts';
import {createWindowLifetime} from '../../src/shell/windows/window-lifetime.ts';
import {installWindowCommands, installWorkspaceEvents} from '../../src/shell/windows/window-events.ts';
import {installMemoCloseReview} from '../../src/shell/windows/memo-close-review.ts';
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
    const directory: [string, unknown][] = [];
    const views = ['A', 'B'].map(name => {
        const view = windowHarness(name);
        installWindowCommands({
            appEvents: view.appEvents,
            openSettingsDirectoryPage: payload => directory.push([name, payload]),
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
    const ticket = {id: '1', page: 'external-tools', workspace: 'D:/B'};
    send('settings-directory-open', {...ticket, id: 'unscoped'});
    send('settings-directory-open', ticket, 'B');
    send('settings-directory-open', {...ticket, id: 'unknown-window'}, 'C');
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
    assert.deepEqual(directory, [['B', ticket]]);
    views.forEach(v => v.lifetime.dispose());
    send('settings-owner-page', 'onboarding', 'B');
    send('settings-directory-open', ticket, 'B'); // an old delivery cannot reach a disposed window
    assert.equal(log.length, 11);
    assert.deepEqual(directory, [['B', ticket]]);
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
        currentExplorer: () => ({handleExternalChanges: () => log.push('tree'), handleMemberChange: () => log.push('member')}),
        memberOwner: () => 'workspace-one',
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
    emit('resource-changed', {kind: 'workspace-member-directory', owner: 'workspace-other', epoch: 1, token: 'b', live: true});
    emit('resource-changed', {kind: 'workspace-member-directory', owner: 'workspace-one', epoch: 1, token: 'a', live: true});
    assert.deepEqual(log, ['tree', 'attribution', 'memo', root, 'resource', 'ai', 'mail', 'member']);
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
        backend: {AppGracefulQuitAck: (round: string) => log.push('ack:' + round), SetAIRunning: v => log.push('active:' + v)},
        flushCsvCellEditor() { log.push('csv'); throw Error('模拟提交失败'); },
        flushMemo: () => new Promise<void>(resolve => { save = resolve; }),
        panel: () => ({hasActiveTurn: () => running,
            settleForShutdown: () => new Promise<void>(resolve => { release = resolve; })}),
    });
    bridge.onApp('app-graceful-quit', () => log.push('peer'));
    poll(); poll(); running = false; poll();
    win.dispatchEvent(Object.assign(new Event('pagehide'), {persisted: true}));
    emit('app-graceful-quit', {round: 'r1'});
    emit('app-graceful-quit', {round: 'r1'});
    await tick();
    assert.deepEqual(log, ['active:true', 'active:false', 'csv', 'peer', 'peer']);
    release();
    await tick();
    assert.equal(log.some(item => item.startsWith('ack')), false);
    save();
    await tick();
    assert.equal(log.at(-1), 'ack:r1');
    win.dispatchEvent(new Event('pagehide'));
    lifetime.dispose();
    emit('app-graceful-quit', {round: 'r2'});
    assert.deepEqual(log.slice(5), ['ack:r1', 'clear:9', 'peer']);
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

test('便签真实 store 未落盘时其它服务仍收尾，但不发送成功回执', async () => {
    const {lifetime, emit} = windowHarness();
    const log: string[] = [];
    installWindowShutdown({
        lifetime,
        clock: {setInterval: () => 1, clearInterval: () => {}} as Pick<Window, 'setInterval' | 'clearInterval'>,
        backend: {AppGracefulQuitAck: (round: string) => log.push('wrong-ack:' + round)},
        flushCsvCellEditor: () => log.push('csv'),
        flushMemo: async () => { throw new Error('synthetic disk full'); },
        panel: () => ({settleForShutdown: () => log.push('ai')}),
    });
    emit('app-graceful-quit', {round: 'r1'});
    await tick();
    assert.deepEqual(log, ['csv', 'ai']);
    lifetime.dispose();
});

test('便签关闭预检失败保留原窗，迟到结果不算新轮成功，二次舍弃只针对本次单窗', async () => {
    const {appEvents, lifetime, emit} = windowHarness();
    const votes: string[] = [];
    let release!: () => void, prepared = 0, thawed = 0;
    let afterNotice: (() => void) | undefined;
    installMemoCloseReview({
        events: appEvents,
        port: async () => ({
            async prepareClose() {
                prepared++;
                if (prepared === 1) await new Promise<void>(r => {release = r;});
                if (prepared === 2) throw new Error('合成磁盘拒写，恢复副本也失败');
            },
            resumeClose: () => {thawed++;},
        }),
        vote: async (id, status) => {votes.push(id+':'+status);return true;},
        notify: (_msg, discard) => {afterNotice=discard;},
    });
    emit('memo-close-review', {id:'1',canDiscard:false}, 'B');
    await tick();
    assert.equal(prepared,0,'跨窗不投递给本持仓窗');
    emit('memo-close-review', {id:'1',canDiscard:false}, 'A');
    await tick();
    emit('memo-close-abort','1','A');
    assert.equal(thawed,1);
    emit('memo-close-review', {id:'2',canDiscard:true}, 'A');
    emit('memo-close-review', {id:'2',canDiscard:true}, 'A');
    await tick();
    release();
    await tick();
    assert.deepEqual(votes,['2:failed']);
    emit('memo-close-abort','2','A');
    assert.equal(thawed,2);
    assert.deepEqual(votes,['2:failed'], '通知本身不可导致舍弃');
    assert.ok(afterNotice);
    afterNotice();
    await tick();
    assert.deepEqual(votes,['2:failed','2:discard']);
    emit('memo-close-abort','3','A');
    emit('memo-close-review', {id:'3',canDiscard:false}, 'A');
    await tick();
    assert.equal(prepared,2,'乱序送达的已取消轮不得再次冻结输入');
    emit('memo-close-review', {id:'4',canDiscard:false}, 'A');
    await tick();
    assert.deepEqual(votes,['2:failed','2:discard','4:saved']);
    lifetime.dispose();
});
