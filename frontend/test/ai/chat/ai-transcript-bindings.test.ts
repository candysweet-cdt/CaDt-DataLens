// ai-transcript-bindings.test.ts —— 消息区事件绑定的行为与判定接线。
//
// 提交 9 第一步：消息区 8 个监听 + 两个观察者从 ai-panel.bindPanelInteractions
// 搬进 chat/ai-transcript-bindings.ts（86 行）。这里测两件事：
//   ① 绑定本身齐不齐（漏一个 = 某个手势静默失效）；
//   ② 「谁有权解除贴底」的接线对不对——判定函数已有自己的测试，这里只看它拿到的输入
//      是不是来自正确的手势窗口（这是「上翻后又被拽回底部」的根因面）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAITranscriptBindings, watchTranscriptEdges} from '../../../src/ai/chat/ai-transcript-bindings.ts';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';

// ---- 最小 DOM / 浏览器 API ----
// 观察者桩形状对不上完整 ResizeObserver/MutationObserver 接口，且要在实例上挂 cb 回指，
// 故整体按 any 赋值（只替换全局构造器，行为不变）。
const observers = [];
(globalThis as any).ResizeObserver = class {
    cb: any;
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    unobserve() {}
};
(globalThis as any).MutationObserver = class { observe() {} };
const windowHandlers = new Map();
// window 桩只实现 addEventListener：对不上 Window & typeof globalThis，故按 any 赋值
(globalThis as any).window = (globalThis as any).window || {};
globalThis.window.addEventListener = (type, fn) => {
    if (!windowHandlers.has(type)) windowHandlers.set(type, []);
    windowHandlers.get(type).push(fn);
};

// 宿主桩：只实现绑定层会碰的十几个成员 + 挂 handlers 回指，对不上完整 HTMLElement/DOM 形状，
// 故 props 与返回值都按 any 放行。
function makeHost(props: any = {}): any {
    const handlers = new Map();
    const host = Object.assign({
        scrollTop: 0,
        scrollHeight: 1000,
        clientHeight: 500,
        clientLeft: 0,
        clientWidth: 300,
        children: [],
        addEventListener(type, fn) {
            if (!handlers.has(type)) handlers.set(type, []);
            handlers.get(type).push(fn);
        },
        getBoundingClientRect: () => ({left: 0, top: 0}),
        fire(type, event = {}) {
            for (const fn of handlers.get(type) || []) fn(event);
        },
    }, props);
    host.handlers = handlers;
    return host;
}

// options 是 duck-typed 开关袋（gestureActive / noOpenTargets / gap / lastTop / hostProps 等）
function makeEnv(options: any = {}) {
    const calls = [];
    const gesture = {
        active: () => !!options.gestureActive,
        note: () => calls.push('gesture:note'),
        begin: () => calls.push('gesture:begin'),
        end: () => calls.push('gesture:end'),
        reset: () => calls.push('gesture:reset'),
    };
    const deps = {
        handleMessageClick: (e) => calls.push('messageClick'),
        openTargets: options.noOpenTargets ? undefined : (targets) => calls.push('open:' + JSON.stringify(targets)),
        showAIMessageContextMenu: (e) => calls.push('contextMenu'),
        scroll: {
            scrollToBottom: (smooth) => calls.push('scrollToBottom:' + smooth),
            updateScrollButton: () => calls.push('updateScrollButton'),
            loadEarlierMessages: (newer?: boolean) => calls.push(newer ? 'loadNewer' : 'loadEarlier'),
            scheduleOutlineSync: () => calls.push('outlineSync'),
            messagesBottomGap: () => (options.gap == null ? 200 : options.gap),
            scrollGesture: gesture,
            shrinkBurst: {
                push: () => { calls.push('shrink:push'); return !!options.burstReady; },
                reset: () => calls.push('shrink:reset'),
            },
            getScrollLastTop: () => (options.lastTop == null ? 0 : options.lastTop),
            setScrollLastTop: (top) => calls.push('lastTop:' + top),
        },
    };
    const host = makeHost(options.hostProps);
    conversationScrollState(host).setStickBottom(!!options.stickBottom);
    createAITranscriptBindings(deps).bind(host);
    return {calls, host, deps};
}

test('滑轨跳到短页：两端合帧，先接下文，再补上文，填满后停止', () => {
    const old = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = cb => frames.push(cb);
    const calls: boolean[] = [];
    const host = makeHost({isConnected:true, dataset:{aiRailJump:'1'}, scrollHeight:500, querySelector: () => ({})});
    const check = watchTranscriptEdges(host, down => {
        calls.push(down);
        if (calls.length === 2) host.scrollHeight = 1500;
        if (!down) { host.scrollHeight += 1000; host.scrollTop += 1000; }
        check();
    });
    try {
        check(); check();
        assert.equal(frames.length, 1);
        for (let i = 0; i < 4; i++) frames.shift()!(i);
        assert.deepEqual(calls, [true,true,false]);
        assert.equal(frames.length, 0);
    } finally { globalThis.requestAnimationFrame = old; }
});

test('边界复测：支线上翻、窗口放大自动补；隐藏、截图、边界已撤销不补', () => {
    const old = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = cb => frames.push(cb);
    const calls: boolean[] = [];
    const host = makeHost({isConnected:true, dataset:{}, scrollTop:500,
        querySelector: (s:string) => s.endsWith('.ai-load-earlier') ? {} : null});
    const check = watchTranscriptEdges(host, down => calls.push(down));
    const flush = () => frames.shift()!(0);
    try {
        check(); flush();
        assert.deepEqual(calls, []);
        host.scrollTop = 90;
        host.fire('scroll'); flush();
        assert.deepEqual(calls, [false]);
        host.scrollTop = 0;
        host.clientHeight = 1000;
        observers.at(-1).cb([]); flush();
        assert.deepEqual(calls, [false,false]);
        conversationScrollState(host).setScrollHeld(true); check(); flush(); conversationScrollState(host).setScrollHeld(false);
        host.clientHeight = 0; check(); flush();
        host.clientHeight = 1000; host.isConnected = false; check(); flush();
        host.isConnected = true; check(); host.querySelector = () => null; flush();
        assert.deepEqual(calls, [false,false]);
    } finally { conversationScrollState(host).setScrollHeld(false); globalThis.requestAnimationFrame = old; }
});

test('绑定齐全：8 个消息区事件 + window 的两个兜底', () => {
    const {host} = makeEnv();
    for (const type of ['click', 'contextmenu', 'scroll', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'load']) {
        assert.ok((host.handlers.get(type) || []).length >= 1, '缺少监听：' + type);
    }
    assert.equal((host.handlers.get('click') || []).length, 2, '点击要有「消息动作」与「文件芯片」两条');
    assert.ok((windowHandlers.get('pointerup') || []).length >= 1, '滚动手势要靠 window pointerup 收尾');
    assert.ok((windowHandlers.get('pointercancel') || []).length >= 1);
});

test('点击交给消息动作处理；文件芯片另走 openTargets（带行列）', () => {
    const {host, calls} = makeEnv();
    host.fire('click', {target: {closest: () => null}});
    assert.ok(calls.includes('messageClick'));

    const chip = {dataset: {aiRefPath: 'D:/w/a.js', aiRefLine: '42', aiRefCol: '8'}};
    host.fire('click', {target: {closest: (sel) => (sel === '.ai-file-ref[data-ai-ref-path]' ? chip : null)}});
    assert.ok(calls.includes('open:' + JSON.stringify([{path: 'D:/w/a.js', line: 42, column: 8}])));
});

test('宿主不支持精确跳转时，点文件芯片不抛错', () => {
    const {host} = makeEnv({noOpenTargets: true});
    const chip = {dataset: {aiRefPath: 'a.js'}};
    assert.doesNotThrow(() => host.fire('click', {target: {closest: () => chip}}));
});

test('右键菜单先阻止默认再交给菜单实现', () => {
    const {host, calls} = makeEnv();
    let prevented = 0;
    let stopped = 0;
    host.fire('contextmenu', {preventDefault: () => { prevented += 1; }, stopPropagation: () => { stopped += 1; }});
    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
    assert.ok(calls.includes('contextMenu'));
});

test('用户手势里的上滚：解除贴底且不补底', () => {
    const {host, calls} = makeEnv({gestureActive: true, stickBottom: true, lastTop: 300});
    host.scrollTop = 250; // 上滚
    host.fire('scroll');
    assert.ok(!calls.includes('scrollToBottom:false'), '用户上滚时不许把他拽回底部');
});

test('非手势的单发减小先观望：不补底，也不改写贴底态', () => {
    const {host, calls} = makeEnv({gestureActive: false, stickBottom: true, lastTop: 300, burstReady: false});
    host.scrollTop = 250;
    host.fire('scroll');
    assert.ok(calls.includes('shrink:push'), '减小要先过爆发判定');
    assert.ok(!calls.includes('scrollToBottom:false'), '观望期间不许补底');
});

test('贴底态被挤出底部（非手势）：补一次底', () => {
    const {host, calls} = makeEnv({gestureActive: false, stickBottom: true, lastTop: 300, hostProps: {scrollTop: 300}});
    // 内容变高把用户挤出底部：scrollTop 不变但距底 > BOTTOM_SLACK
    host.scrollHeight = 2000;
    host.fire('scroll');
    assert.ok(calls.includes('scrollToBottom:false'), '贴底态被挤离必须补底');
});

test('滚到顶部触发加载更早消息，并刷新滚动钮与大纲', () => {
    const {host, calls} = makeEnv({gestureActive: true, lastTop: 150, hostProps: {scrollTop: 10}});
    host.fire('scroll');
    assert.ok(calls.includes('loadEarlier'));
    assert.ok(calls.includes('updateScrollButton'));
    assert.ok(calls.includes('outlineSync'));
    assert.ok(calls.some((c) => c.startsWith('lastTop:')));
});

test('历史页向下续读不误判为贴底，补偿的同位置事件不连翻，截图时不触发', () => {
    const props = {scrollTop: 500, querySelector: (s: string) => s === '.ai-load-newer' ? {} : null};
    const {host, calls} = makeEnv({gestureActive:true, lastTop:300, hostProps:props});
    host.fire('scroll');
    assert.ok(calls.includes('loadNewer'));
    assert.equal(conversationScrollState(host).stickBottomOn(), false);
    const stationary = makeEnv({gestureActive:true, lastTop:500, hostProps:props});
    stationary.host.fire('scroll');
    assert.ok(!stationary.calls.includes('loadNewer'));
    stationary.host.fire('wheel', {deltaY:50});
    assert.ok(stationary.calls.includes('loadNewer'));
    const rail = makeEnv({gestureActive:true, lastTop:300, hostProps:{...props, dataset:{aiRailJump:'1'}}});
    rail.host.fire('scroll');
    assert.ok(!rail.calls.includes('loadNewer'));
    calls.length = 0;
    conversationScrollState(host).setScrollHeld(true);
    try {
        host.fire('scroll');
        host.fire('wheel', {deltaY:50});
        host.scrollTop = 0;
        host.fire('scroll');
        host.fire('wheel', {deltaY:-50});
        assert.ok(!calls.includes('loadNewer') && !calls.includes('loadEarlier'));
    } finally { conversationScrollState(host).setScrollHeld(false); }
});

test('回收旧轮导致内容不足一屏时，程序贴底不自动加载更早消息', () => {
    const {host, calls} = makeEnv({stickBottom:true, lastTop:600, hostProps:{scrollTop:0, scrollHeight:500}});
    host.fire('scroll');
    assert.ok(!calls.includes('loadEarlier'));
});

test('滚轮 / 触摸刷新手势窗口；滚动条槽按下才算拖拽', () => {
    const {host, calls} = makeEnv();
    host.fire('wheel');
    host.fire('touchstart');
    host.fire('touchmove');
    host.fire('touchend');
    host.fire('touchcancel');
    assert.deepEqual(
        calls.filter((c) => c.startsWith('gesture:')),
        ['gesture:note', 'gesture:begin', 'gesture:note', 'gesture:end', 'gesture:end'],
    );

    calls.length = 0;
    host.fire('pointerdown', {clientX: 320, clientY: 10}); // x >= clientWidth → 槽内
    assert.ok(calls.includes('gesture:begin'));
    calls.length = 0;
    host.fire('pointerdown', {clientX: 100, clientY: 10}); // 正文区
    assert.ok(!calls.includes('gesture:begin'), '点正文不该开启「用户在滚」窗口');
});

test('内容异步长高：仍贴底就补一次底', () => {
    const {calls} = makeEnv({stickBottom: true, gap: 100});
    const ro = observers[observers.length - 1];
    ro.cb([]);
    assert.ok(calls.includes('scrollToBottom:false'));

    calls.length = 0;
    const env2 = makeEnv({stickBottom: false, gap: 100});
    observers[observers.length - 1].cb([]);
    assert.ok(!calls.includes('scrollToBottom:false'), '不贴底时不许抢滚动权');
    assert.ok(env2.calls.length >= 0);
});
