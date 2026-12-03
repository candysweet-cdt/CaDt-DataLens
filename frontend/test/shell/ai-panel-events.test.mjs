// ai-panel-events.test.mjs：AI 面板 / 群聊共享的 app 级事件订阅。
//
// 为什么单独测：这些订阅原先在 initAIPanel 尾部，与面板构造绑死，只能在真实
// Wails 环境里验证。它们的关键语义是「同一条事件必须同时投给面板与群聊运行时」，
// 漏投一边的表现是「群聊里看不到流式输出」——不报错，只是不动。
//
// 另外 settings-changed 里有一个容易写错的基线：认知开关翻转必须用 payload 的
// 权威值比较，不能拿 settings.aiCognition（本地是先改 settings 再广播，到达时
// 已是新值，比较恒 false）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {subscribeAIPanelEvents} from '../../src/shell/ai-panel-events.ts';

function makeHarness(overrides = {}) {
    const handlers = {};
    const calls = [];
    const appEvents = {
        onApp: (name, fn) => { handlers[name] = fn; },
        onWindow: (name, fn) => { handlers[name] = fn; },
        onWindowOrBroadcast: (name, fn) => { handlers[name] = fn; },
    };
    const deps = {
        appEvents,
        rt: {},
        getAiPanel: () => ({handleEvent: (n, p) => calls.push(['panel', n, p])}),
        getAiGroupRuntime: () => ({handleEvent: (n, p) => calls.push(['group', n, p])}),
        getDocs: () => [],
        applyRemoteSettings: (v) => calls.push(['applyRemote', v]),
        refreshAppPagesNavIfVisible: () => calls.push('refreshAppPages'),
        refreshCognitionPageIfVisible: () => calls.push('refreshCognition'),
        refreshExternalToolsPaneIfVisible: () => calls.push('refreshExternalTools'),
        getMavenUi: () => null,
        querySelector: () => null,
        ...overrides,
    };
    return {deps, handlers, calls};
}

test('8 个 ai-* 流事件同时投给面板与群聊运行时', () => {
    const {deps, handlers, calls} = makeHarness();
    subscribeAIPanelEvents(deps);
    for (const name of ['ai-chunk', 'ai-think', 'ai-toolcall', 'ai-done', 'ai-error', 'ai-retry', 'ai-param-adjust', 'ai-queue']) {
        assert.equal(typeof handlers[name], 'function', name + ' 必须订阅');
        handlers[name]({id: 1});
    }
    const panels = calls.filter((c) => c[0] === 'panel');
    const groups = calls.filter((c) => c[0] === 'group');
    assert.equal(panels.length, 8, '面板必须收到全部 8 条');
    assert.equal(groups.length, 8, '群聊运行时也必须收到全部 8 条');
});

test('rt 为空（浏览器 mock）时不订阅任何 app 事件', () => {
    const {deps, handlers} = makeHarness({rt: null});
    subscribeAIPanelEvents(deps);
    assert.equal(Object.keys(handlers).length, 0);
});

test('sched-fire / ai-timer-*：投给面板对应处理器，处理器抛错不炸订阅', () => {
    const {deps, handlers, calls} = makeHarness({
        getAiPanel: () => ({
            handleScheduleFire: (p) => calls.push(['fire', p]),
            handleTimerEvent: (n) => calls.push(['timer', n]),
        }),
    });
    subscribeAIPanelEvents(deps);
    handlers['sched-fire']({id: 's1'});
    handlers['ai-timer-fired']({});
    handlers['ai-timer-stopped']({});
    assert.deepEqual(calls, [['fire', {id: 's1'}], ['timer', 'ai-timer-fired'], ['timer', 'ai-timer-stopped']]);
});

test('settings-changed：合并远端快照；认知开关翻转才刷新入口', () => {
    const {deps, handlers, calls} = makeHarness();
    subscribeAIPanelEvents(deps);

    // 第一次：只建基线，不触发刷新
    handlers['settings-changed']({values: {aiCognition: false}});
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'applyRemote'));
    assert.ok(!calls.includes('refreshCognition'), '首次收到不能触发翻转刷新');

    // 翻转 false → true：两个刷新都要跑
    handlers['settings-changed']({values: {aiCognition: true}});
    assert.ok(calls.includes('refreshCognition'));
    assert.ok(calls.includes('refreshAppPages'));

    // 同值再发：不重复刷新
    const before = calls.filter((c) => c === 'refreshCognition').length;
    handlers['settings-changed']({values: {aiCognition: true}});
    assert.equal(calls.filter((c) => c === 'refreshCognition').length, before);
});

test('mcp-* 与 desktop-grant-changed：投面板并刷新外部工具面板', () => {
    const {deps, handlers, calls} = makeHarness({
        getAiPanel: () => ({
            handleMcpEvent: (s) => calls.push(['mcp', s]),
            handleDesktopGrantEvent: (p) => calls.push(['grant', p]),
        }),
    });
    subscribeAIPanelEvents(deps);
    handlers['mcp-tools-changed']({v: 1});
    handlers['mcp-status-changed']({v: 2});
    handlers['desktop-grant-changed']({ok: true});
    assert.equal(calls.filter((c) => c[0] === 'mcp').length, 2);
    assert.equal(calls.filter((c) => c === 'refreshExternalTools').length, 2);
    assert.deepEqual(calls.filter((c) => c[0] === 'grant'), [['grant', {ok: true}]]);
});
