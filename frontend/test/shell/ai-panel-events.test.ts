// ai-panel-events.test.ts：AI 面板 / 群聊共享的 app 级事件订阅。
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
import {buildAIPanelDeps} from '../../src/shell/ai-panel-deps.ts';
import {createAIGroupBridge} from '../../src/ai/group/ai-group-bridge.ts';
import {createWindowAI} from '../../src/shell/windows/window-ai.ts';
import {createWindowLifetime} from '../../src/shell/windows/window-lifetime.ts';
import {createAppEventBridge} from '../../src/core/app-events.ts';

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

test('群聊挂载：晚到的视图服务接收实际 DOM 容器，停靠和浮窗都只挂一次、切回卸载', () => {
    const global = globalThis as any;
    const saved = {window: global.window, document: global.document};
    try {
        global.document = {getElementById: () => null};
        for (const floating of [false, true]) {
            global.window = {__aiFloatWindow: floating};
            const panel = {classList: {toggle() {}}} as unknown as HTMLElement;
            const host = {classList: {toggle() {}}} as unknown as HTMLElement;
            const shell: any = {
                els: {aiPanel: panel}, pluginHostWiring: {}, mockScenario: new URLSearchParams(),
                ensureOrchestrationHost: () => ({adapter: {}}), hasWails: true,
                get openBrowserTab() { throw Error('不该提前读取尚未创建的 bridgeUI'); },
            };
            const opts = buildAIPanelDeps(shell);
            assert.equal(opts.floatWindow, floating);
            const bridge = createAIGroupBridge({
                panel, el: {groupHost: host}, mountGroupChatView: opts.mountGroupChatView,
                flash: (message) => assert.fail(message), open: () => {},
            });
            const calls: string[] = [];
            shell.aiGroupView = {mountPanel(spec, element) {
                assert.equal(element, host);
                calls.push(spec.groupId);
                return {focus: () => calls.push('focus'), dispose: () => calls.push('dispose')};
            }};
            assert.ok(bridge.setPanelView('group', {groupId: 'g1'}));
            assert.ok(bridge.setPanelView('group', {groupId: 'g1'}));
            bridge.getGroupViewFocus()?.();
            bridge.setPanelView('session');
            assert.deepEqual(calls, ['g1', 'focus', 'dispose']);
        }
    } finally {
        for (const name of Object.keys(saved)) {
            if (saved[name] === undefined) delete global[name];
            else global[name] = saved[name];
        }
    }
});

test('编排先行不建面板；无挂载点可重试；boot 重入、设置、群聊共享面板与唯一订阅', () => {
    const log: string[] = [];
    const seen: string[] = [];
    const bus = new Map<string, (payload: unknown) => void>();
    const raw = createAppEventBridge({rt: {EventsOn: (n, cb) => bus.set(n, cb)}});
    const lifetime = createWindowLifetime(new EventTarget() as Window, raw);
    let available = false;
    let root = 'one';
    let mockEmit!: (name: string, payload: unknown) => void;
    const panel = {
        boot() { log.push('boot'); assert.equal(startup.ensureAiPanel(), panel); },
        bootSettings() { assert.fail('完整启动路径不该走 bootSettings'); },
        refreshSessionBadge() { log.push('badge'); },
        handleEvent(name: string) { seen.push('panel:' + name); },
    };
    const group = {runtime: {handleEvent(name: string) { seen.push('group:' + name); }}};
    const startup = createWindowAI({
        panel: null as typeof panel | null, createPanel: () => available ? panel : null,
        settingsOnly: () => false,
        createHost: (read, ensure) => {
            assert.equal(read(), null);
            log.push('host');
            return {
                subscribe(events, workspace) {
                    log.push('subscribe');
                    events.onApp('orchestration-dispatch', () => {
                        log.push(workspace());
                        ensure();
                    });
                },
                async bootstrapSessionProjections() { log.push('project'); },
            };
        },
        installSessionFollow() { log.push('follow'); },
        connectPanel() { log.push('voice'); },
        createGroup(bootstrap) { log.push('group'); bootstrap(); return group; },
        exposeGroup(result, emit) { assert.equal(result, group); mockEmit = emit; },
        events: {...makeHarness().deps, appEvents: lifetime.appEvents},
    });
    assert.deepEqual(log, []);
    startup.startOrchestration(() => root);
    startup.startOrchestration(() => 'wrong');
    assert.deepEqual(log, ['host', 'subscribe']);
    assert.equal(startup.ensureAiPanel(), null);
    assert.equal(bus.has('ai-done'), false);
    available = true;
    root = 'two';
    bus.get('orchestration-dispatch')!({});
    assert.equal(startup.ensureAiPanel(), panel);
    assert.equal(startup.ensureAiPanel(), panel);
    assert.equal(startup.group, group);
    assert.deepEqual(log, ['host', 'subscribe', 'two', 'boot', 'badge', 'follow', 'voice', 'group', 'project']);
    const names = ['ai-chunk', 'ai-think', 'ai-toolcall', 'ai-done', 'ai-error', 'ai-retry', 'ai-param-adjust', 'ai-queue'];
    for (const fire of [(name: string) => bus.get(name)!({}), (name: string) => mockEmit(name, {})]) {
        seen.length = 0;
        names.forEach(fire);
        assert.deepEqual(seen, names.flatMap(n => ['panel:' + n, 'group:' + n]));
    }
    lifetime.dispose();
    seen.length = 0;
    names.forEach(name => bus.get(name)!({}));
    assert.deepEqual(seen, []);
    bus.get('orchestration-dispatch')!({});
    assert.equal(log.at(-1), 'project');
});

test('面板处理异常也不会吞掉群聊的结束事件', () => {
    const {deps, handlers, calls} = makeHarness({
        getAiPanel: () => ({handleEvent() { throw Error('模拟视图错误'); }}),
    });
    subscribeAIPanelEvents(deps);
    assert.throws(() => handlers['ai-done']({id: 1}), /模拟视图错误/);
    assert.deepEqual(calls, [['group', 'ai-done', {id: 1}]]);
});

test('ai-config-changed：别窗写盘后强制重读；自己发出的（origin 同本窗名）跳过', () => {
    const reloads: unknown[] = [];
    const {deps, handlers} = makeHarness({
        windowName: 'main-1',
        getAiPanel: () => ({
            reloadConfigFromDisk: (force: boolean) => { reloads.push(force); return Promise.resolve(); },
        }),
    });
    subscribeAIPanelEvents(deps);
    assert.equal(typeof handlers['ai-config-changed'], 'function', '跨窗口 AI 配置同步必须订阅');
    handlers['ai-config-changed']({origin: 'settings'});
    assert.deepEqual(reloads, [true], '别窗写盘 → 强制重读（绕过 2s 新鲜节流）');
    handlers['ai-config-changed']({origin: 'main-1'});
    assert.deepEqual(reloads, [true], '自己写盘的回声不触发重读');
});

test('runtime=false：只订设置相关事件，流 / 定时任务 / 计时 / 桌面授权一概不订', () => {
    const {deps, handlers, calls} = makeHarness();
    subscribeAIPanelEvents(deps, {runtime: false});
    for (const name of ['ai-chunk', 'ai-think', 'ai-done', 'ai-retry', 'sched-fire', 'ai-timer-fired', 'ai-timer-stopped', 'desktop-grant-changed']) {
        assert.equal(handlers[name], undefined, name + ' 是运行时事件，设置窗不该订阅');
    }
    for (const name of ['schedules-changed', 'settings-changed', 'ai-config-changed', 'mcp-tools-changed', 'mcp-status-changed']) {
        assert.equal(typeof handlers[name], 'function', name + ' 设置窗仍要订阅');
    }
    // 面板存在后 settings-changed 的跨窗合并改由这里承担：漏订会让设置窗停在旧值
    handlers['settings-changed']({values: {aiCognition: true}});
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'applyRemote'));
});

test('设置窗：面板只走 bootSettings，不建群聊 / 会话跟随，也不订运行时事件', () => {
    const log: string[] = [];
    const bus = new Map<string, (payload: unknown) => void>();
    const raw = createAppEventBridge({rt: {EventsOn: (n, cb) => bus.set(n, cb)}});
    const lifetime = createWindowLifetime(new EventTarget() as Window, raw);
    const panel = {
        boot() { assert.fail('设置窗不能走完整 boot（会启动会话运行时）'); },
        bootSettings() { log.push('settings'); },
        refreshSessionBadge() { assert.fail('设置窗没有活动栏徽标'); },
        handleEvent() { assert.fail('设置窗不该收到流事件'); },
    };
    const startup = createWindowAI({
        panel: null as typeof panel | null, createPanel: () => panel,
        createHost: () => assert.fail('设置窗不该建编排宿主'),
        installSessionFollow: () => assert.fail('设置窗不该跟随会话'),
        connectPanel: () => log.push('voice'),
        createGroup: () => assert.fail('设置窗不该建群聊运行时'),
        exposeGroup: () => assert.fail('设置窗不该暴露群聊'),
        settingsOnly: () => true,
        events: {...makeHarness().deps, appEvents: lifetime.appEvents},
    });
    assert.equal(startup.ensureAiPanel(), panel);
    assert.equal(startup.ensureAiPanel(), panel, '重入返回同一面板');
    assert.deepEqual(log, ['settings', 'voice'], '先启动设置域，再接入宿主能力');
    assert.equal(startup.group, null);
    for (const name of ['ai-chunk', 'ai-done', 'sched-fire', 'ai-timer-fired', 'desktop-grant-changed']) {
        assert.equal(bus.has(name), false, name + ' 是运行时事件，设置窗不该订阅');
    }
    for (const name of ['settings-changed', 'schedules-changed', 'mcp-tools-changed', 'mcp-status-changed']) {
        assert.equal(typeof bus.get(name), 'function', name + ' 设置窗仍要订阅');
    }
});
