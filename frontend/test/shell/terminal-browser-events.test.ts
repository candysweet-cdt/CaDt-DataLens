// terminal-browser-events.test.ts：从 main.ts 事件大块拆出的两组订阅。
//
// 盯两件在搬家时最容易丢的事：
//   1. 终端事件的「归属过滤」——term-popout-closed 只有目标窗口能接，
//      多主窗口下漏了这个判断会多个窗口同时抢一个会话；
//   2. 浏览器显隐兜底的定时器必须能被卸载——留在组合根里只能永远挂着。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppEventBridge} from '../../src/core/app-events.ts';
import {subscribeTerminalEvents} from '../../src/shell/terminal-events.ts';
import {subscribeBrowserEvents} from '../../src/shell/browser-events.ts';

function fakeAppEvents() {
    const h = {};
    return {
        h,
        onWindow: (name, fn) => { h[name] = fn; },
        onApp: (name, fn) => { h[name] = fn; },
        onWindowOrBroadcast: (name, fn) => { h[name] = fn; },
    };
}

// ── 终端 ─────────────────────────────────────────────────────────────

test('term-out 交给 terminal 域统一入口（缓冲/回放由它负责）', () => {
    const appEvents = fakeAppEvents();
    const writes = [];
    subscribeTerminalEvents({
        appEvents,
        getTerminalMod: () => ({writeTermOut: (d) => writes.push(d)}),
        getTerminalUI: () => ({sessions: new Map()}),
        getAiPanel: () => null,
        logFrontend: () => {},
        getWindowName: () => 'main',
        toggleTerminalPanel: () => {},
    });
    appEvents.h['term-out']({id: 't1', data: 'hi'});
    assert.deepEqual(writes, [{id: 't1', data: 'hi'}]);
});

test('term-exit 写入退出标记；AI 会话的终端再唤醒发起会话', () => {
    const appEvents = fakeAppEvents();
    const written = [];
    const notified = [];
    const session = {term: {write: (s) => written.push(s)}, aiSessionId: 'ai-1'};
    subscribeTerminalEvents({
        appEvents,
        getTerminalMod: () => ({noteTermExit: (_id, code) => written.push('进程已退出，代码 ' + code)}),
        getTerminalUI: () => ({sessions: new Map([['t1', session]])}),
        getAiPanel: () => ({notifyAITerminalExit: (...a) => notified.push(a)}),
        logFrontend: () => {},
        getWindowName: () => 'main',
        toggleTerminalPanel: () => {},
    });
    appEvents.h['term-exit']({id: 't1', code: 3});
    assert.match(written[0], /进程已退出，代码 3/);
    assert.deepEqual(notified, [['ai-1', 't1', 3]]);
});

test('term-popout-closed：只有目标窗口接，且会话已存在时不重复接回', async () => {
    const appEvents = fakeAppEvents();
    const attached = [];
    let panelOpened = 0;
    const deps = {
        appEvents,
        getTerminalMod: () => ({attachResumedTermSession: async (id) => { attached.push(id); }}),
        getTerminalUI: () => ({sessions: new Map()}),
        getAiPanel: () => null,
        logFrontend: () => {},
        getWindowName: () => 'win-a',
        toggleTerminalPanel: () => { panelOpened += 1; },
    };
    subscribeTerminalEvents(deps);

    // 别的窗口的事件：不接
    await appEvents.h['term-popout-closed']({id: 't1', target: 'win-b'});
    assert.deepEqual(attached, []);
    assert.equal(panelOpened, 0);

    // 本窗口：接回并打开面板
    await appEvents.h['term-popout-closed']({id: 't1', target: 'win-a'});
    assert.deepEqual(attached, ['t1']);
    assert.equal(panelOpened, 1);
});

// ── 浏览器 ───────────────────────────────────────────────────────────

function browserHarness(overrides = {}) {
    const appEvents = fakeAppEvents();
    const calls = [];
    // 监听表按事件名动态加键 → 放宽
    const listeners: any = {};
    const cleared = [];
    const docs = [{id: 'd1', browserUrl: '', loading: false, browserPersist: true}];
    const deps = {
        appEvents,
        getDocs: () => docs,
        getBrowserTabRestore: () => ({notePersonalNav: (u) => calls.push(['nav', u])}),
        updateBrowserTitle: (doc, title) => calls.push(['title', doc.id, title]),
        flash: (m, e) => calls.push(['flash', m, e]),
        syncAllBrowserTabs: () => calls.push('sync'),
        getActiveElement: () => null,
        window: {
            addEventListener: (t, fn) => { listeners[t] = fn; },
            removeEventListener: (t) => { delete listeners[t]; },
        },
        setInterval: (fn, ms) => { calls.push(['interval', ms]); return 7; },
        clearInterval: (id) => cleared.push(id),
        ...overrides,
    };
    return {deps, appEvents, docs, calls, listeners, cleared};
}

test('browser-nav：本窗口的 doc 更新地址/标题，找不到 doc 直接忽略', () => {
    const {deps, appEvents, docs, calls} = browserHarness();
    subscribeBrowserEvents(deps);
    calls.length = 0; // 忽略注册期产生的 interval 记录

    appEvents.h['browser-nav']({id: 'd1', url: 'https://a.test', title: 'A'});
    assert.equal(docs[0].browserUrl, 'https://a.test');
    assert.deepEqual(calls, [['nav', 'https://a.test'], ['title', 'd1', 'A']]);

    const before = calls.length;
    appEvents.h['browser-nav']({id: 'nope', url: 'https://b.test'});
    assert.equal(calls.length, before, '别的窗口的 doc 不能影响本窗口');
});

test('browser-error：本窗口的 doc 才提示', () => {
    const {deps, appEvents, calls} = browserHarness();
    subscribeBrowserEvents(deps);
    appEvents.h['browser-error']({id: 'd1'});
    assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'flash'), true);
});

test('显隐兜底：注册 resize + 250ms 定时器，卸载时两者都清', () => {
    const {deps, listeners, calls, cleared} = browserHarness();
    const dispose = subscribeBrowserEvents(deps);
    assert.ok(listeners.resize, 'resize 监听必须注册');
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'interval' && c[1] === 250), '必须挂 250ms 兜底');

    dispose();
    assert.equal(listeners.resize, undefined, '卸载后 resize 监听必须移除');
    assert.deepEqual(cleared, [7], '卸载后必须清掉定时器');
});

test('浏览器卸载只解绑自己的四个事件；重挂后接收本窗和广播各一次', () => {
    const callbacks = new Map();
    const appEvents = createAppEventBridge({
        windowName: 'main',
        rt: {EventsOn(name, cb) {
            assert.ok(!callbacks.has(name), '重挂不应重复注册原生订阅：' + name);
            callbacks.set(name, cb);
        }},
    });
    let peerTitles = 0;
    const offPeer = appEvents.onWindowOrBroadcast('browser-title', () => { peerTitles++; });
    function emit(sender: string) {
        for (const name of ['browser-nav', 'browser-title', 'browser-error', 'browser-pick']) {
            const data = name === 'browser-nav' ? {id: 'd1', url: 'https://a.test'} : {id: 'd1', title: 'A'};
            callbacks.get(name)(data, {sender});
        }
    }
    function mount() {
        const {deps, calls, cleared} = browserHarness({appEvents});
        const dispose = subscribeBrowserEvents({...deps, onBrowserPick: () => calls.push(['pick'])});
        calls.length = 0;
        return {dispose, cleared, take: () => calls.splice(0).map(([kind]) => kind)};
    }

    const first = mount();
    const expected = ['nav', 'title', 'flash', 'pick'];
    emit('main');
    assert.deepEqual(first.take(), expected);
    first.dispose();
    emit('main');
    assert.deepEqual(first.take(), [], '已卸载的实例不应再收到事件');
    assert.equal(peerTitles, 2, '同一事件的其他消费者仍在');

    const second = mount();
    first.dispose();
    assert.deepEqual(first.cleared, [7], '重复卸载不能再次清定时器');
    emit('other');
    assert.deepEqual(second.take(), [], '别的窗口即使有同 ID 标签也不接收');
    emit('main');
    assert.deepEqual(second.take(), expected);
    emit('');
    assert.deepEqual(second.take(), expected, '无 sender 的广播仍应被接收');
    assert.deepEqual(first.take(), []);
    second.dispose();
    emit('main');
    assert.deepEqual(second.take(), []);
    assert.equal(peerTitles, 5);
    offPeer();
});
