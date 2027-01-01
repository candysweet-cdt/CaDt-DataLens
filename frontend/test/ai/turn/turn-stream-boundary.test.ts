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
        continuationPrompt: undefined as string | undefined,
        toolCalls: new Map<number, {id: string; arguments: string}>(),
        renderTimer: 0 as ReturnType<typeof setTimeout> | 0,
    };
    const view = {current: s, open: true, max: 5};
    const seen: string[] = [];
    const notes: any[][] = [];
    const runtime = createAITurnRuntime({
        current: () => null, view: {visible: () => false, sync() {}}, clearUnread() {}, onTurnState() {}, flushNotices() {},
        inner: async () => undefined,
    });
    runtime.attachStream(stream);
    const recover = createStreamRecovery({
        visible:id=>view.open && view.current?.id===id, byId: id => id === s.id ? s : b,
        profileOf: x => x.id, entryOf: x => x.id,
    }, {
        showNote: (_id,...args: any[]) => { seen.push('note'); notes.push(args); },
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

test('明确禁止重放时不换助手、不起新请求，也不改正文或续写提示', () => {
    for (const pureText of [true, false]) {
        const {old, stream, seen, recover, failure} = fixture();
        if (pureText) old.toolCalls = [];
        assert.equal(recover(stream, {...failure, noReplay: true}), false);
        assert.equal(stream.assistant, old);
        assert.equal(old.content, '中断的旧内容');
        assert.equal(stream.continuationPrompt, undefined);
        assert.deepEqual(seen, []);
    }
});

test('断流且已有正文：保留半截回复原样，写入续写提示交给下一轮请求', () => {
    const {runtime, s, old, stream, seen, notes, recover, failure} = fixture();
    old.toolCalls = [];
    Object.assign(old, {thinkMs: 103057});
    stream.renderTimer = setTimeout(() => assert.fail('旧渲染定时器泄漏'), 20);
    assert.equal(recover(stream, failure), true);
    assert.equal(s.messages.length, 2);
    assert.equal(s.messages[1], old, '原 assistant 消息对象保留，已生成内容不能删');
    assert.equal(stream.assistant, old, '仍是同一条流式消息，续写增量追加到它上面');
    assert.equal(Reflect.get(old, 'thinkMs'), 0, '旧思考清空时计时也应重置');
    const prompt = String(stream.continuationPrompt || '');
    assert.ok(prompt.includes('<interrupted_output>') && prompt.includes('中断的旧内容'),
        '续写提示带隐藏上下文块 + 已输出正文尾部');
    assert.ok(prompt.includes('从上次中断处接着写'), '续写提示带「接着写」指令');
    assert.equal(stream.firstTokenAt + stream.thinkStartedAt, 0, '计时重置');
    assert.equal(stream.renderTimer, 0);
    assert.equal(stream.streamRetried, 1);
    assert.equal(runtime.byRound(failure.id), null);
    assert.equal(runtime.byRound('a#1-2'), stream);
    assert.match(String(notes[0][0]), /已保留已生成内容.*断点续写/);
    assert.equal(notes[0][3], 'stream-recovery', '重试胶囊要带 kind，由恢复出数据 / 收尾的事件权威摘掉');
    assert.deepEqual(seen, ['round-ended', 'save', 'render', 'note', 'sync', 'start']);
});

test('断流但没有可续正文（空回复 / 只有思考）：仍整轮重来并清掉续写提示', () => {
    const {s, old, stream, seen, notes, recover, failure} = fixture();
    old.toolCalls = [];
    old.content = '   ';
    assert.equal(recover(stream, failure), true);
    assert.notEqual(s.messages[1], old, '空正文没有可续内容，换新的 assistant 占位');
    assert.equal(stream.assistant, s.messages[1]);
    assert.equal(stream.continuationPrompt, undefined, '不能残留续写提示');
    assert.match(String(notes[0][0]), /正在自动重试/);
    assert.deepEqual(seen, ['round-ended', 'save', 'render', 'note', 'sync', 'start']);
});

test('Responses 等待终帧时断流：尚未投递工具增量也不能续写垫话', () => {
    const {old, stream, recover, failure} = fixture();
    old.toolCalls = [];
    assert.equal(recover(stream, {...failure, toolCallStarted: true}), true);
    assert.notEqual(stream.assistant, old);
    assert.equal(stream.continuationPrompt, undefined);
});

test('并行工具流中断：保留上一轮已配对的结果，不把本轮垫话当成续写正文', () => {
    const {s, old, stream, recover, failure} = fixture();
    const previous = {role: 'assistant', toolCalls: [{id: 'done'}]};
    const result = {role: 'tool', toolCallId: 'done', content: '上一轮结果'};
    s.messages.splice(1, 0, previous, result);
    old.toolCalls = [];
    stream.toolCalls.set(0, {id: 'a', arguments: '{}'});
    stream.toolCalls.set(1, {id: 'b', arguments: '{'});
    assert.equal(recover(stream, failure), true);
    assert.equal(stream.continuationPrompt, undefined);
    assert.notEqual(stream.assistant, old);
    assert.deepEqual(s.messages.slice(1), [previous, result, stream.assistant]);
});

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
        refreshSession:(id,paint)=>{if(id==='a') paint();},renderMessages: flag => log.push(flag), setStreamingUI() {}, patchAssistantCard() {}, appendToolCard() {},
        refreshToolWrap() {}, flushToolImages() {}, showNote: (_id,text) => log.push(text),
    }, {
        renderTodos() {}, setStickBottom() {}, positionOverlays() {}, updateContextCount() {}, updateCtxBanner() {},
        renderMessageQueue() {}, updateScrollButton() {}, updateComposerTakeover() {}, refreshSystemPromptEstimate() {},
        renderQuotaPill() {}, stopProcessTicker() {}, cancelLoopGuardPrompt() {},
    }, {
        renderSessionList() {}, setSessionUnread() {}, appendChangesSummary() {}, activeSessionId: () => 'a',
        syncSessionWatch: id => log.push(id), notifyTurnFinished: (_, __, stopped) => log.push(stopped),
        updateHeadHud: () => log.push('团队刷新'),
    });
    ui.start.notify({type: 'messages-dirty', sessionId:'a'});
    ui.tool.notify({type: 'messages-dirty', sessionId:'a', keepScroll: false});
    ui.round.notify({type: 'messages-dirty', sessionId:'a'});
    ui.round.notify({type: 'session-watch', sessionId: 'b'});
    ui.round.notify({type: 'session-watch', sessionId: 'a'});
    ui.tool.notify({type: 'messages-dirty', sessionId:'b'});
    ui.tool.notify({type: 'notify', sessionId:'a', text: '工具信息'});
    ui.round.notify({type: 'turn-finished', session: {}, assistant: {}, stopped: true});
    assert.deepEqual(log, [undefined, false, true, 'a', '工具信息', true]);
    ui.tool.notify({type: 'tool-wrap-refreshed', session: {}, toolMessage: {name: 'read_file'}});
    ui.tool.notify({type: 'tool-wrap-refreshed', session: {}, toolMessage: {name: 'consult_advisor', advisorName: 'Strong'}});
    assert.deepEqual(log.slice(6), ['团队刷新']);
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
