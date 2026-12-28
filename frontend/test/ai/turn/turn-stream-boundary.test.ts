import test from 'node:test';
import assert from 'node:assert/strict';
import {createStreamRecovery} from '../../../src/ai/turn/ai-stream-recovery.ts';
import {createAITurnRuntime} from '../../../src/ai/turn/ai-turn-runtime.ts';
import {createTurnUi} from '../../../src/ai/panel/turn-ui.ts';
import {createOutputLimitFeedback} from '../../../src/ai/config/ai-output-limit-feedback.ts';
import {createRoundQueue} from '../../../src/ai/turn/ai-round-queue.ts';

function fixture() {
    const old = {role: 'assistant', content: '中断的旧内容', toolCalls: [{id: 'partial'}]};
    const user = {role: 'user', content: '原问题'};
    const s = {id: 'a', messages: [user, old] as unknown[]};
    const b = {id: 'b', messages: [] as unknown[]};
    const stream = {
        sessionId: s.id, roundId: 'a#1-1', assistant: old as unknown, stopped: false, finished: false,
        thinkStartedAt: 5, firstTokenAt: 3, roundStartedAt: 7, streamRetried: 0,
        renderTimer: 0 as ReturnType<typeof setTimeout> | 0,
    };
    const view = {current: s, open: true, max: 5};
    const seen: string[] = [];
    const notes: any[][] = [];
    const runtime = createAITurnRuntime({
        current: () => null, syncView() {}, clearUnread() {}, onTurnState() {}, flushNotices() {},
        inner: async () => undefined,
    });
    runtime.attachStream(stream);
    const recover = createStreamRecovery({
        current: () => view.current, byId: id => id === s.id ? s : b, isOpen: () => view.open,
        profileOf: x => x.id, entryOf: x => x.id,
    }, {
        showNote: (...args: any[]) => { seen.push('note'); notes.push(args); },
        renderMessages: () => seen.push('render'), setStreaming: () => seen.push('sync'),
    }, {
        owns: runtime.owns, retryMax: () => view.max, persistSessions: () => seen.push('save'),
        cancelLoopGuard: (_, reason) => seen.push(reason),
        newAssistantMessage: (p, entry) => ({role: 'assistant', p, entry}),
        startRound: current => { seen.push('start'); current.roundId = 'a#1-' + (current.streamRetried + 1); },
    });
    const failure = {id: stream.roundId, retryable: true, message: 'unexpected EOF'};
    return {runtime, s, b, old, user, view, stream, seen, notes, recover, failure};
}

test('断流仅重发本轮：清半截工具参数、计时和旧 ID，不再插入用户消息', () => {
    const {runtime, s, user, stream, seen, notes, recover, failure} = fixture();
    stream.renderTimer = setTimeout(() => assert.fail('旧渲染定时器泄漏'), 20);
    assert.equal(recover(stream, failure), true);
    assert.deepEqual(s.messages, [user, {role: 'assistant', p: 'a', entry: 'a'}]);
    assert.equal(stream.assistant, s.messages[1]);
    assert.equal(stream.firstTokenAt + stream.thinkStartedAt, 0);
    assert.equal(stream.renderTimer, 0);
    assert.equal(runtime.byRound(failure.id), null);
    assert.equal(runtime.byRound('a#1-2'), stream);
    assert.equal(recover(stream, failure), false);
    assert.deepEqual(seen, ['round-ended', 'save', 'render', 'note', 'sync', 'start']);
    assert.equal(notes[0][3], 'stream-recovery', '重试胶囊要带 kind，由恢复出数据 / 收尾的事件权威摘掉');
});

test('流已结束、用户停止、同会话已有新主人、丢失占位或预算关闭均不重试', () => {
    for (const mode of ['finished', 'stopped', 'replaced', 'missing', 'off', 'budget']) {
        const {runtime, s, stream, view, seen, recover, failure} = fixture();
        if (mode === 'finished') stream.finished = true;
        if (mode === 'stopped') runtime.beginStop(stream);
        if (mode === 'replaced') runtime.attachStream({...stream, roundId: 'a#2-1'});
        if (mode === 'missing') s.messages.pop();
        if (mode === 'off') view.max = 0;
        if (mode === 'budget') stream.streamRetried = 2;
        const before = s.messages.slice();
        assert.equal(recover(stream, failure), false, mode);
        assert.deepEqual(s.messages, before);
        assert.deepEqual(seen, []);
    }
});

test('超窗即便被上游标为 retryable 也交还给压缩流程；普通接口错误不误重试', () => {
    const {stream, seen, recover, failure} = fixture();
    assert.equal(recover(stream, {...failure, message: 'context_length_exceeded'}), false);
    assert.equal(recover(stream, {...failure, retryable: false}), false);
    assert.deepEqual(seen, []);
});

test('A 在后台恢复不改 B 的消息或视图；不重复显示自动重试通知', () => {
    const {stream, b, view, seen, recover, failure} = fixture();
    view.current = b;
    assert.equal(recover(stream, failure), true);
    assert.deepEqual(b.messages, []);
    assert.deepEqual(seen, ['round-ended', 'save', 'sync', 'start']);
});

test('只有当前流仍绑定的模型且编辑器未打开时，参数降档才回写一次', () => {
    const modelEntry = {model: 'mono', outputWindow: 128000};
    let editor = true;
    const seen: string[] = [];
    const feedback = createOutputLimitFeedback({
        profiles: () => [{models: [modelEntry]}], editorOpen: () => editor,
        saveAndRefresh: () => seen.push('save'), flash: () => seen.push('flash'), showNote: () => seen.push('note'),
    });
    const payload = {model: 'mono', value: 64000};
    feedback({modelEntry}, payload, true);
    editor = false;
    feedback({modelEntry: {...modelEntry}}, payload, false);
    assert.equal(modelEntry.outputWindow, 128000);
    feedback({modelEntry}, payload, true);
    feedback({modelEntry}, payload, false);
    assert.equal(modelEntry.outputWindow, 64000);
    assert.deepEqual(seen, ['flash', 'note', 'flash', 'save', 'flash', 'note', 'flash']);
});

test('起轮、工具和收尾的滚动语义不同；后台事件不替换前台监听', () => {
    const log: unknown[] = [];
    const ui = createTurnUi({
        renderMessages: flag => log.push(flag), setStreamingUI() {}, patchAssistantCard() {}, appendToolCard() {},
        refreshToolWrap() {}, flushToolImages() {}, showNote: text => log.push(text),
    }, {
        renderTodos() {}, setStickBottom() {}, positionOverlays() {}, updateContextCount() {}, updateCtxBanner() {},
        renderMessageQueue() {}, updateScrollButton() {}, updateComposerTakeover() {}, refreshSystemPromptEstimate() {},
        renderQuotaPill() {}, stopProcessTicker() {}, cancelLoopGuardPrompt() {},
    }, {
        renderSessionList() {}, setSessionUnread() {}, appendChangesSummary() {}, activeSessionId: () => 'a',
        syncSessionWatch: id => log.push(id), notifyTurnFinished: (_, __, stopped) => log.push(stopped),
    });
    ui.start.notify({type: 'messages-dirty'});
    ui.tool.notify({type: 'messages-dirty', keepScroll: false});
    ui.round.notify({type: 'messages-dirty'});
    ui.round.notify({type: 'session-watch', sessionId: 'b'});
    ui.round.notify({type: 'session-watch', sessionId: 'a'});
    ui.tool.notify({type: 'notify', text: '工具信息'});
    ui.round.notify({type: 'turn-finished', session: {}, assistant: {}, stopped: true});
    assert.deepEqual(log, [undefined, false, true, 'a', '工具信息', true]);
});

test('队列端口构造时不读输入栈；停止暂停与队列冲刷使用事件指定的会话', () => {
    const seen: string[] = [];
    let ready = false;
    const port = createRoundQueue(() => {
        assert.ok(ready);
        return {
            hasSteer: () => false, drainSteer: () => [], restoreItems() {}, fallbackSteerToQueue: () => true,
            hasInterject: () => false, itemsForSession: () => [], clearInterject() {},
            flushMessageQueue: async id => { seen.push('flush:' + id); },
            renderMessageQueue() {}, isQueuePaused: () => false, pauseQueue: id => { seen.push('pause:' + id); },
        };
    }, id => seen.push('notices:' + id));
    ready = true;
    port.pause('a');
    port.flush('b');
    port.flushNotices('b');
    assert.deepEqual(seen, ['pause:a', 'flush:b', 'notices:b']);
});
