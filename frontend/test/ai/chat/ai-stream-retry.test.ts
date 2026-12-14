// ai-stream-retry 测试：断流重试预算与判定（纯函数）+ 限流重试提示的重绘恢复。
//
// 背景：重试 / 排队提示原本只存在 DOM 里，切会话 / 换模型触发 renderMessagesInner
// 的 host.innerHTML='' 后就被抹掉。现在元数据挂在所属 stream 上，建 bar 时按状态重绘，
// 只有权威事件才清状态。本文件用「源码接线守卫 + 直接挂载消息提示工厂跑最小 DOM」两层锁定。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AI_STREAM_RETRY_LIMIT, aiStreamRetryBudget, shouldAutoRetryStream} from '../../../src/ai/chat/ai-stream-retry.ts';
import {createAIMessageNotes} from '../../../src/ai/chat/ai-message-notes.ts';
import {paintRetryNote, tickRetryNote} from '../../../src/ai/panel/pure-metrics.ts';
import {paintQueueNote} from '../../../src/ai/panel/pure-imports.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
    + readFileSync(new URL('../../../src/ai/chat/ai-transcript-view.ts', import.meta.url), 'utf8');

// ---------- 纯函数：断流重试预算 ----------

test('aiStreamRetryBudget：retryMax=0 关闭，默认 5 收敛到上限', () => {
    assert.equal(aiStreamRetryBudget(0), 0);
    assert.equal(aiStreamRetryBudget(5), AI_STREAM_RETRY_LIMIT);
    assert.equal(aiStreamRetryBudget(10), AI_STREAM_RETRY_LIMIT);
    assert.equal(aiStreamRetryBudget(1), 1);
});

test('aiStreamRetryBudget：非法值按默认 5 处理，负数归零', () => {
    assert.equal(aiStreamRetryBudget(undefined), AI_STREAM_RETRY_LIMIT);
    assert.equal(aiStreamRetryBudget(NaN), AI_STREAM_RETRY_LIMIT);
    assert.equal(aiStreamRetryBudget(-3), 0);
    assert.equal(aiStreamRetryBudget('2'), 2);
});

test('shouldAutoRetryStream：只认 retryable，停止与预算用尽都不重试', () => {
    assert.equal(shouldAutoRetryStream({retryable: true, stopped: false, retried: 0, budget: 2}), true);
    assert.equal(shouldAutoRetryStream({retryable: false, stopped: false, retried: 0, budget: 2}), false);
    assert.equal(shouldAutoRetryStream({retryable: true, stopped: true, retried: 0, budget: 2}), false);
    assert.equal(shouldAutoRetryStream({retryable: true, stopped: false, retried: 2, budget: 2}), false);
    assert.equal(shouldAutoRetryStream({retryable: true, stopped: false, retried: 0, budget: 0}), false);
    assert.equal(shouldAutoRetryStream(), false);
});

// ---------- 源码接线守卫 ----------

function slice(startMarker, endMarker) {
    const start = panel.indexOf(startMarker);
    assert.ok(start >= 0, 'ai-panel.ts 缺少 ' + startMarker);
    const end = endMarker ? panel.indexOf(endMarker, start) : -1;
    assert.ok(end > start, 'ai-panel.ts 缺少结束标记 ' + endMarker);
    return panel.slice(start, end);
}

test('建 streaming bar 时按流状态重绘重试 / 排队提示', () => {
    const body = slice('    function renderMessagesInner(', '    return {');
    assert.match(body, /host\.innerHTML = ''/, '前置条件：重绘确实清空了消息区');
    assert.match(body, /const noteStream = deps\.streamOf\(session\.id\)/, '重绘必须按当前渲染会话取流');
    assert.match(body, /deps\.paintRetryNote\(bar,[\s\S]{0,160}retry[\s\S]{0,80}retry/, '重绘未从流状态恢复重试提示');
    assert.match(body, /deps\.paintQueueNote\(bar,[\s\S]{0,160}queue[\s\S]{0,80}queue/, '重绘未从流状态恢复排队提示');
    // 跨轮残留防护：旧 roundId 的提示不得重画
    assert.match(body, /retry\.roundId === curRound/, '重绘应按 roundId 校验重试提示，丢弃跨轮残留');
    assert.match(body, /queue\.roundId === curRound/, '重绘应按 roundId 校验排队提示，丢弃跨轮残留');
    // 重绘只画不删：状态清除只能由权威事件做
    assert.ok(!/retryNote\s*=\s*null/.test(body), 'renderMessagesInner 不得清除重试提示状态');
    assert.ok(!/queueNote\s*=\s*null/.test(body), 'renderMessagesInner 不得清除排队提示状态');
});

test('事件按 roundId 路由后，提示的显示 / 清除针对命中的流', () => {
    const body = slice('    function handleEvent(name, payload) {', 'function settleInterruptedTool');
    const runtime = readFileSync(new URL('../../../src/ai/turn/ai-turn-runtime.ts', import.meta.url), 'utf8');
    assert.match(body, /turnRuntime\.deliver\(name, payload, streamHandlers\)/);
    assert.match(runtime, /const current = byRound\(payload\?\.id\)/);
    assert.match(runtime, /candidate\.roundId === roundId/, '事件必须按 roundId 精确路由');
    // B45：归属靠「把 current 一起传下去」，不再有面板级的隐式路由变量
    assert.doesNotMatch(body, /noteRouteTarget/, '不许再引入隐式路由变量（会与 handler 收到的流脱节）');
    assert.doesNotMatch(panel, /noteRouteTarget/, '宿主也不许留着它');
    assert.match(runtime, /streamHandlers\[name\][\s\S]{0,160}handler\(current, payload, onScreen\)/,
        'handleEvent 必须按 name 查表，并把命中的流与 onScreen 一起传下去');
    const handlers = readFileSync(new URL('../../../src/ai/chat/ai-stream-event-handlers.ts', import.meta.url), 'utf8');
    assert.match(handlers, /'ai-retry': onRetry,/, 'ai-retry 必须登记在 handler 表里');
    assert.match(handlers, /function onRetry\(current[\s\S]{0,160}notes\.showRetry\(current, payload\)/, 'ai-retry 必须把命中的流显式传给提示');
    assert.match(handlers, /'ai-queue': onQueue,/, 'ai-queue 必须登记在 handler 表里');
    assert.match(handlers, /function onQueue\(current[\s\S]{0,160}notes\.showQueue\(current, payload\)/, 'ai-queue 必须把命中的流显式传给提示');
    // 宿主侧接线：端口把 handler 传来的流原样转给实现（少传一个参数就会写错流的提示）
    assert.match(panel, /showRetry: \(stream, payload\) => showRetryNote\(stream, payload\)/, '宿主的 showRetry 端口接错了');
    assert.match(panel, /showQueue: \(stream, payload\) => showQueueNote\(stream, payload\)/, '宿主的 showQueue 端口接错了');
    assert.match(panel, /clearRetry: \(stream\) => clearRetryNote\(stream\)/, 'clearRetry 端口接错了');
});

// ---------- 直接挂载消息提示工厂跑最小 DOM ----------

function makeNode(className) {
    const node = {
        className: className || '',
        dataset: {},
        children: [],
        parentNode: null,
        _text: '',
        _html: '',
        get textContent() { return this._text; },
        set textContent(v) { this._text = String(v); this.children.length = 0; },
        get innerHTML() { return this._html; },
        set innerHTML(v) { this._html = String(v); this.children.length = 0; },
        append(...nodes) {
            for (const n of nodes) { n.parentNode = this; this.children.push(n); }
        },
        appendChild(n) { this.append(n); return n; },
        insertBefore(n, ref) {
            n.parentNode = this;
            const idx = ref ? this.children.indexOf(ref) : -1;
            if (idx < 0) this.children.push(n); else this.children.splice(idx, 0, n);
            return n;
        },
        remove() {
            if (!this.parentNode) return;
            const i = this.parentNode.children.indexOf(this);
            if (i >= 0) this.parentNode.children.splice(i, 1);
            this.parentNode = null;
        },
        matches(sel) {
            return sel.startsWith('.') && this.className.split(/\s+/).includes(sel.slice(1));
        },
        querySelector(sel) {
            for (const child of this.children) {
                if (child.matches && child.matches(sel)) return child;
                const found = child.querySelector && child.querySelector(sel);
                if (found) return found;
            }
            return null;
        },
    };
    return node;
}

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
test.before(() => {
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {createElement: () => makeNode('')}});
});
test.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
});

function createHarness(viewed) {
    const el = {messages: makeNode('ai-messages')};
    const notes = createAIMessageNotes({
        current: () => viewed.id === null ? null : {id: viewed.id},
        messages: () => el.messages as unknown as HTMLElement,
        stickBottomOn: () => false, scrollToBottom() {},
    });
    const api = {...notes, paintRetryNote, paintQueueNote, tickRetryNote};
    const makeBar = () => {
        const bar = makeNode('ai-streaming-bar');
        bar.append(makeNode('ai-process-timer'));
        el.messages.children.length = 0;
        el.messages.append(bar);
        return bar;
    };
    return {api, el, makeBar};
}

test('重绘恢复：retryAt 是绝对时刻，重绘后倒计时接着走', () => {
    const viewed = {id: 'A'};
    const {api, makeBar} = createHarness(viewed);
    const streamA = {sessionId: 'A', roundId: 'A#1-0', retryNote: null, queueNote: null};
    const originalNow = Date.now;
    const T0 = 1700000000000;
    Date.now = () => T0;
    try {
        const bar = makeBar();
                api.showRetryNote(streamA, {id: 'A#1-0', attempt: 1, max: 5, delayMs: 60000, reason: 'HTTP 429'});

        assert.equal(streamA.retryNote.reason, '服务商限流');
        assert.equal(streamA.retryNote.retryAt, T0 + 60000, '状态里必须存绝对到点时刻');
        assert.equal(streamA.retryNote.roundId, 'A#1-0');
        const note = bar.querySelector('.ai-retry-note');
        assert.ok(note, '当前会话要画出提示');
        assert.equal(note.dataset.retryAt, String(T0 + 60000));
        assert.match(note.querySelector('.ai-retry-text').textContent, /服务商限流.*1\/5/);

        // 模拟 renderMessagesInner：innerHTML='' 后建新 bar，按状态重画
        const rebuilt = makeBar();
        Date.now = () => T0 + 10000;
        api.paintRetryNote(rebuilt, streamA.retryNote);
        const note2 = rebuilt.querySelector('.ai-retry-note');
        assert.ok(note2, '重绘后提示必须恢复');
        assert.equal(note2.dataset.retryAt, String(T0 + 60000), '重绘不得重置 retryAt');
        assert.match(note2.querySelector('.ai-retry-text').textContent, /50 秒/, '首帧按剩余时间画');

        Date.now = () => T0 + 20000;
        api.tickRetryNote(rebuilt);
        assert.match(note2.querySelector('.ai-retry-text').textContent, /40 秒/, '倒计时继续走');
    } finally {
        Date.now = originalNow;
    }
});

test('多会话隔离：后台会话只写状态，不把提示画到当前会话的 bar', () => {
    const viewed = {id: 'A'};
    const {api, makeBar} = createHarness(viewed);
    const streamA = {sessionId: 'A', roundId: 'A#1-0', retryNote: null, queueNote: null};
    const streamB = {sessionId: 'B', roundId: 'B#2-0', retryNote: null, queueNote: null};
    const bar = makeBar();

        api.showRetryNote(streamB, {id: 'B#2-0', attempt: 2, max: 5, delayMs: 30000, reason: 'HTTP 429'});
    assert.ok(streamB.retryNote, '后台会话的状态要记下来');
    assert.equal(streamA.retryNote, null, '不能污染 A 会话的流');
    assert.equal(bar.querySelector('.ai-retry-note'), null, 'B 的提示不能画到 A 的 bar 上');

    // 权威事件清 B：A 的 DOM / 状态都不受影响
        api.clearRetryNote(streamB);
    assert.equal(streamB.retryNote, null);
    assert.equal(bar.querySelector('.ai-retry-note'), null);

    // 切回 B：重绘从状态恢复（这里 B 已被清，换成排队提示验证恢复路径）
        api.showQueueNote(streamB, {id: 'B#2-0', waitMs: 45000, kind: 'frozen'});
    assert.ok(streamB.queueNote);
    viewed.id = 'B';
    const rebuilt = makeBar();
    api.paintQueueNote(rebuilt, streamB.queueNote);
    const note = rebuilt.querySelector('.ai-queue-note');
    assert.ok(note, '切回 B 后排队提示恢复');
    assert.equal(note.dataset.kind, 'frozen');
    assert.match(note.querySelector('.ai-queue-text').textContent, /服务商配额已用尽/);
});

test('权威清除：只有目标流的事件清它的状态，不误伤当前显示的其他流', () => {
    const viewed = {id: 'A'};
    const {api, makeBar} = createHarness(viewed);
    const streamA = {sessionId: 'A', roundId: 'A#1-0', retryNote: null, queueNote: null};
    const streamB = {sessionId: 'B', roundId: 'B#2-0', retryNote: null, queueNote: null};
    const bar = makeBar();

        api.showRetryNote(streamA, {id: 'A#1-0', attempt: 1, max: 5, delayMs: 60000, reason: 'HTTP 429'});
    assert.ok(bar.querySelector('.ai-retry-note'));

    // B 的权威事件到达：只清 B 的状态，A 的提示留在屏幕上
        api.clearRetryNote(streamB);
    api.clearQueueNote(streamB);
    assert.ok(streamA.retryNote, 'A 的提示不能被 B 的事件清掉');
    assert.ok(bar.querySelector('.ai-retry-note'), 'A 的 DOM 提示不能被摘掉');

    // A 自己的权威事件才清
        api.clearRetryNote(streamA);
    assert.equal(streamA.retryNote, null);
    assert.equal(bar.querySelector('.ai-retry-note'), null);
});

test('ai-queue waitMs=0 是清除信号：清状态而不只是摘 DOM', () => {
    const viewed = {id: 'A'};
    const {api, makeBar} = createHarness(viewed);
    const streamA = {sessionId: 'A', roundId: 'A#1-0', retryNote: null, queueNote: null};
    const bar = makeBar();

        api.showQueueNote(streamA, {id: 'A#1-0', waitMs: 30000, kind: 'rpm'});
    assert.ok(streamA.queueNote);
    assert.ok(bar.querySelector('.ai-queue-note'));

        api.showQueueNote(streamA, {id: 'A#1-0', waitMs: 0});
    assert.equal(streamA.queueNote, null, '放行信号必须清流状态');
    assert.equal(bar.querySelector('.ai-queue-note'), null);
});
