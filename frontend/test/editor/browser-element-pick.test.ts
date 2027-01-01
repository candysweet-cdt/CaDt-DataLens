// browser-element-pick.test.ts：拾取会话的通道优先级 / 轮询兜底 / 超时 / 收尾分支。
//
// 用假 backend 和模拟时钟推进宽限期与轮询，flush 等当前 Promise 链执行完。
// 不依赖 WebView2；Go 侧的 MessageCallback 见 internal/browser/browser_pick_test.go。

import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {
    decodePoll,
    normalizeShotDataUrl,
    startBrowserElementPick,
} from '../../src/editor/views/browser-element-pick.ts';

type FakeBackend = {
    calls: {start: number; stop: number; eval: number};
    BrowserStartPick: () => Promise<void>;
    BrowserStopPick: () => Promise<void>;
    BrowserEval: () => Promise<string>;
};

function fakeBackend(evalResult: (index: number) => string): FakeBackend {
    const calls = {start: 0, stop: 0, eval: 0};
    return {
        calls,
        async BrowserStartPick() {
            calls.start += 1;
        },
        async BrowserStopPick() {
            calls.stop += 1;
        },
        async BrowserEval() {
            calls.eval += 1;
            return evalResult(calls.eval);
        },
    };
}

const windowOpts = {liveGraceMs: 5, pollIntervalMs: 5, timeoutMs: 200};

test('实时消息优先：宽限期内交付且不再轮询', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const backend = fakeBackend(() => 'null');
    let picked: any = null;
    let cancelled = '';
    const session = startBrowserElementPick({
        docId: 'd1',
        backend,
        ...windowOpts,
        liveGraceMs: 30,
        onPicked: (payload) => {
            picked = payload;
        },
        onCancelled: (reason) => {
            cancelled = reason;
        },
    });
    await flush();
    t.mock.timers.tick(5);
    assert.equal(session.deliverLive({picks: [{selector: '#a'}]}), true);
    await flush();
    t.mock.timers.tick(windowOpts.timeoutMs);
    await flush();
    assert.equal(cancelled, '');
    assert.equal(picked && picked.picks.length, 1);
    assert.equal(backend.calls.stop, 1, '收尾必须调用 BrowserStopPick');
    assert.equal(backend.calls.eval, 0, '实时已到达，不应再轮询');
});

test('轮询兜底：宽限期内没有实时消息时读到结果', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const backend = fakeBackend(() => JSON.stringify({picks: [{selector: '#b'}], done: true}));
    const picked: unknown[] = [];
    const cancelled: string[] = [];
    startBrowserElementPick({
        docId: 'd2',
        backend,
        ...windowOpts,
        onPicked: (payload) => { picked.push(payload.picks); },
        onCancelled: (reason) => { cancelled.push(reason); },
    });
    await flush(); // arm 等待 BrowserStartPick 后才登记宽限定时器
    t.mock.timers.tick(windowOpts.liveGraceMs - 1);
    assert.equal(backend.calls.eval, 0, '宽限期内优先等实时消息');
    t.mock.timers.tick(1);
    t.mock.timers.tick(0); // 宽限回调再调度首次轮询
    await flush();
    assert.deepEqual(picked, [[{selector: '#b'}]], '首次轮询应交付选中的元素');
    assert.deepEqual(backend.calls, {start: 1, eval: 1, stop: 1});
    t.mock.timers.tick(windowOpts.timeoutMs);
    await flush();
    assert.equal(backend.calls.eval, 1, '交付后不再轮询');
    assert.deepEqual(cancelled, []);
});

test('取消：页面里按 Esc 后轮询读到 cancelled', async (t) => {
    const backend = fakeBackend(() => JSON.stringify({cancelled: true, picks: []}));
    t.mock.timers.enable({apis: ['setTimeout']});
    let cancelled = '';
    const session = startBrowserElementPick({
        docId: 'd3',
        backend,
        ...windowOpts,
        onPicked: () => { assert.fail('不应交付'); },
        onCancelled: reason => { cancelled = reason; },
    });
    await flush();
    t.mock.timers.tick(windowOpts.liveGraceMs);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(cancelled, 'cancelled');
    assert.equal(backend.calls.stop, 1);
    session.stop();
});
test('页面刷新：连续 null 超过窗口判定为 lost', async (t) => {
    // 用假时钟钉住轮询节奏：真 sleep(120) 在高并发跑 1700+ 测试时可能连两轮 null 都没跑完就到期。
    t.mock.timers.enable({apis: ['setTimeout', 'Date']});
    const backend = fakeBackend(() => 'null');
    let cancelled = '';
    const session = startBrowserElementPick({
        docId: 'd4',
        backend,
        liveGraceMs: 1,
        pollIntervalMs: 5,
        nullGiveupMs: 20,
        timeoutMs: 500,
        onPicked: () => {
            throw new Error('不应交付');
        },
        onCancelled: (reason) => {
            cancelled = reason;
        },
    });
    await flush(); // arm 内 BrowserStartPick 完成，登记宽限定时器
    t.mock.timers.tick(1); // 宽限期结束，schedulePoll(0)
    t.mock.timers.tick(0); // 触发第一次 runPoll
    await flush(); // 第一次 BrowserEval 返回 null，记录 nullSince 并排下一轮 5ms 轮询
    assert.equal(backend.calls.eval, 1);
    assert.equal(cancelled, '', '尚未超过 nullGiveupMs 窗口不应判 lost');

    t.mock.timers.tick(25); // 推进超过 nullGiveupMs(20) 并触发下一轮轮询定时器
    await flush(); // 第二次 BrowserEval 仍为 null，判定 lost
    assert.equal(cancelled, 'lost');
    assert.equal(backend.calls.stop, 1);
    session.stop();
});

test('超时：一直没选中也不取消', async (t) => {
    // 假时钟钉住 timeoutMs 与轮询节奏：高负载下真实定时器的微任务续体可能晚于 wait() 才注册，
    // 导致 40ms 超时定时器晚于 120ms 的断言定时器到期（2026-12-28 并发跑全量时偶发）。
    t.mock.timers.enable({apis: ['setTimeout', 'Date']});
    const backend = fakeBackend(() => JSON.stringify({picks: [], cancelled: false}));
    let cancelled = '';
    startBrowserElementPick({
        docId: 'd5',
        backend,
        liveGraceMs: 5,
        pollIntervalMs: 10,
        timeoutMs: 40,
        onPicked: () => {
            throw new Error('不应交付');
        },
        onCancelled: (reason) => {
            cancelled = reason;
        },
    });
    await flush(); // arm 内 BrowserStartPick 完成，登记宽限与超时定时器
    t.mock.timers.tick(39);
    await flush();
    assert.equal(cancelled, '', '未到 timeoutMs 不应取消');
    t.mock.timers.tick(1);
    assert.equal(cancelled, 'timeout');
    assert.equal(backend.calls.stop, 1);
});

test('注入失败：BrowserStartPick 抛错时走 error 并清理', async () => {
    let cancelled = '';
    const backend: any = {
        async BrowserStartPick() {
            throw new Error('nope');
        },
        async BrowserStopPick() {},
        async BrowserEval() {
            return 'null';
        },
    };
    startBrowserElementPick({
        docId: 'd6',
        backend,
        onPicked: () => {},
        onCancelled: (reason) => {
            cancelled = reason;
        },
    });
    await flush();
    assert.equal(cancelled, 'error');
});

test('stop 幂等：重复调用只发一次 BrowserStopPick', async () => {
    const backend = fakeBackend(() => 'null');
    const session = startBrowserElementPick({
        docId: 'd7',
        backend,
        ...windowOpts,
        onPicked: () => {},
        onCancelled: () => {},
    });
    await Promise.resolve(); // 等注入完成，保持在宽限期内
    session.stop();
    session.stop();
    assert.equal(backend.calls.stop, 1);
});

test('decodePoll：双层编码 / 空值 / 非法输入', () => {
    assert.equal(decodePoll(null), null);
    assert.equal(decodePoll(''), null);
    assert.equal(decodePoll('null'), null, '脚本不存在时返回 JSON null');
    const once = decodePoll(JSON.stringify({picks: [{selector: '#a'}]}));
    assert.equal(once && once.picks.length, 1);
    const twice = decodePoll(JSON.stringify(JSON.stringify({picks: [{selector: '#b'}], cancelled: true})));
    assert.equal(twice && twice.cancelled, true);
    assert.equal(twice && twice.picks.length, 1);
    assert.equal(decodePoll('{oops}'), null);
    const bad = decodePoll(JSON.stringify({picks: 'x'}));
    assert.equal(bad && bad.picks.length, 0, 'picks 不是数组时归一为空数组，不抛错');
    const obj = decodePoll({picks: [{selector: '#c'}]});
    assert.equal(obj && obj.picks.length, 1);
});

test('normalizeShotDataUrl：纯 base64 补前缀，dataURL 原样', () => {
    assert.equal(normalizeShotDataUrl('AAA'), 'data:image/png;base64,AAA');
    assert.equal(normalizeShotDataUrl('data:image/png;base64,BBB'), 'data:image/png;base64,BBB');
    assert.equal(normalizeShotDataUrl(null), '');
});
