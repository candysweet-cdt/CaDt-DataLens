// ai-stream-event-handlers.test.ts：流式事件 case 体的行为（B8 从 ai-panel.ts 的 handleEvent 迁出）。
//
// 这层是「一条流的事实落地」：谁先清提示条、谁记首 token、什么时候交给工具批次、什么时候收尾。
// 顺序错了不会报错，只会让下一轮请求读到上一条已完成的 assistant（正文追加进旧消息）——
// 所以测试钉的是**调用顺序与分支互斥**，不是内部实现细节。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createStreamEventHandlers} from '../../../src/ai/chat/ai-stream-event-handlers.ts';

/**
 * 流桩：字段与 ai-panel 里 newStream 产物同形（只列本模块会碰的）。
 * extra 是补丁袋；返回值是宿主真实流对象的最小桩（modelMs / planMode 等由模块运行时补写），
 * 形状对不上完整接口，故 extra 与返回值都按 any 放行。
 */
function makeStream(extra: any = {}): any {
    return {
        sessionId: 's1',
        roundId: 's1#1',
        roundNo: 2,
        roundStartedAt: 0,
        firstTokenAt: 0,
        thinkStartedAt: 0,
        stopped: false,
        assistant: {role: 'assistant', content: '', reasoning: '', status: 'streaming', usage: null, statusCode: 0},
        toolCalls: new Map(),
        renderTimer: 0,
        ...extra,
    };
}

/** 全部端口换成记录器：断言只看「按什么顺序动了谁」。 */
// over 是 duck-typed 开关袋（current / open / retry / steer / wrap / sessionFor 都可能缺）
function setup(over: any = {}) {
    const calls = [];
    // B45：提示端口改为显式收「命中的那条流」；单独记下来，断言不再依赖宿主隐式变量
    const noteStreams = [];
    const note = (name, ...args) => calls.push([name, ...args]);
    const deps = {
        sessions: {
            current: () => (over.current === undefined ? null : over.current),
            byId: (id) => (over.sessionFor ? over.sessionFor(id) : null),
            profileOf: () => ({name: 'acct'}),
            entryOf: () => ({model: 'm-1'}),
            visible: id => over.open === true && over.current?.id===id,
        },
        persistSessions: () => note('persist'),
        ui: {
            showNote: (id,text, isError) => note('showNote', text, isError),
            clearNoteKind: (kind) => note('clearNoteKind', kind),
            noteForSession: (id, text, isError) => note('noteForSession', id, text, isError),
            patchAssistantCard: (session, assistant, streaming) => { if(over.wrap) note('updateAssistant',over.wrap,streaming,{session}); },
            renderMessages: (keepScroll) => note('render', keepScroll),
            setStreaming: () => note('setStreaming'),
        },
        notes: {
            showRetry: (stream, p) => { noteStreams.push(stream); note('showRetry', p); },
            showQueue: (stream, p) => { noteStreams.push(stream); note('showQueue', p); },
            clearRetry: (stream) => { noteStreams.push(stream); note('clearRetry'); },
            clearQueue: (stream) => { noteStreams.push(stream); note('clearQueue'); },
        },
        turn: {
            finish: (s) => note('finish', s),
            finishError: (message, s, noReplay) => note('finishError', message, s, noReplay),
            startRound: (s) => note('startRound', s),
            // 记下 firstTokenAt：markFirstToken 必须先于排渲染（否则首 token 耗时统计漏记）
            scheduleRender: (s) => note('scheduleRender', s.firstTokenAt),
            reportUsage: (id, a) => note('reportUsage', id, a),
            newAssistantMessage: (profile, entry) => {
                const assistant = {role: 'assistant', content: '', reasoning: '', planMode: false, model: entry && entry.model};
                note('newAssistantMessage', assistant);
                return assistant;
            },
            handleToolRound: (s, toolCalls, argErrors) => {
                note('handleToolRound', toolCalls, argErrors);
                return Promise.resolve();
            },
            retryTruncated: (s, p) => {
                note('retryTruncated', p);
                return over.retry === true;
            },
            cancelLoopGuard: (s, reason) => note('cancelLoopGuard', reason),
            handleParamAdjust: (s, p, onScreen) => note('handleParamAdjust', p, onScreen),
            handleThinkLoopGuard: (s, delta, onScreen) => note('handleThinkLoopGuard', delta, onScreen),
        },
        queue: {
            hasSteer: (id) => {
                note('hasSteer', id);
                return over.steer === true;
            },
        },
    };
    // deps 是二十多个端口的完整宿主形状，这里只给本模块会碰的几条，故整体断为 any
    const handlers = createStreamEventHandlers(deps as any);
    const names = () => calls.map((c) => c[0]);
    return {handlers, calls, names, noteStreams};
}

test('表里只有已声明的八条事件，未知名不命中（默认分支等价于 break）', () => {
    const {handlers} = setup();
    assert.deepEqual(Object.keys(handlers).sort(), [
        'ai-chunk', 'ai-done', 'ai-error', 'ai-param-adjust', 'ai-queue', 'ai-retry', 'ai-think', 'ai-toolcall',
    ]);
    for (const fn of Object.values(handlers)) assert.equal(typeof fn, 'function');
    assert.equal(handlers['ai-unknown'], undefined);
});

test('ai-chunk：清提示条 → 记首 token → 累加正文 → 排一次渲染', () => {
    const {handlers, calls, names} = setup();
    const current = makeStream();
    handlers['ai-chunk'](current, {delta: '你好'}, true);
    assert.deepEqual(names(), ['clearRetry', 'clearQueue', 'clearNoteKind', 'scheduleRender']);
    assert.equal(current.assistant.content, '你好');
    assert.ok(current.firstTokenAt > 0, '首 token 时刻必须落下（首 token 耗时统计靠它）');
    assert.ok(calls[3][1] > 0, '排渲染时首 token 必须已经记下（顺序：markFirstToken 在 scheduleRender 之前）');
});

test('ai-chunk / ai-think：没有 delta 时什么都不做', () => {
    const {handlers, calls} = setup();
    const current = makeStream();
    handlers['ai-chunk'](current, {delta: ''}, true);
    handlers['ai-think'](current, {}, true);
    assert.deepEqual(calls, []);
    assert.equal(current.assistant.content, '');
    assert.equal(current.assistant.reasoning, '');
});

test('ai-think：reasoning 累加，thinkStartedAt 只记第一次，循环守卫拿到 delta 与 onScreen', () => {
    const {handlers, names} = setup();
    const current = makeStream();
    handlers['ai-think'](current, {delta: '想'}, false);
    const firstAt = current.thinkStartedAt;
    assert.ok(firstAt > 0);
    handlers['ai-think'](current, {delta: '再想'}, true);
    assert.equal(current.thinkStartedAt, firstAt, '思考起点不能被第二段增量覆盖');
    assert.equal(current.assistant.reasoning, '想再想');
    assert.deepEqual(names(), [
        'clearRetry', 'clearQueue', 'handleThinkLoopGuard', 'scheduleRender',
        'clearRetry', 'clearQueue', 'clearNoteKind', 'handleThinkLoopGuard', 'scheduleRender',
    ]);
});

test('正文与工具参数不计入思考时间，交错思考分段累加，终帧实测值优先', t => {
    const {handlers} = setup();
    const current = makeStream();
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    handlers['ai-think'](current, {delta: '想'}, false);
    now += 1250;
    handlers['ai-chunk'](current, {delta: '第一段'}, false);
    now += 103000;
    handlers['ai-chunk'](current, {delta: '第二段'}, false);
    assert.equal(current.assistant.thinkMs, 1250);
    handlers['ai-think'](current, {delta: '再想'}, false);
    now += 500;
    handlers['ai-toolcall'](current, {index: 0, callId: 'a'}, false);
    now += 20000;
    handlers['ai-toolcall'](current, {index: 0, name: 'read', argsDelta: '{}'}, false);
    assert.equal(current.assistant.thinkMs, 1750);
    assert.equal(current.thinkStartedAt, 0);
    handlers['ai-done'](current, {finishReason: 'tool', thinkMs: 1600}, false);
    assert.equal(current.assistant.thinkMs, 1600);
});

test('只有思考时终态结算，无思考不计时，同批思考与正文不累计后续生成时间', t => {
    const {handlers} = setup();
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    for (const event of ['ai-done', 'ai-error'] as const) {
        const s = makeStream();
        handlers['ai-think'](s, {delta: '想'}, false);
        now += 750;
        handlers[event](s, {finishReason: 'stopped'}, false);
        assert.equal(s.assistant.thinkMs, 750);
        assert.equal(s.thinkStartedAt, 0);
    }
    const text = makeStream();
    handlers['ai-chunk'](text, {delta: '答'}, false);
    handlers['ai-done'](text, {finishReason: 'stop'}, false);
    assert.equal(text.assistant.thinkMs, undefined);
    const batch = makeStream();
    handlers['ai-think'](batch, {delta: '想'}, false);
    handlers['ai-chunk'](batch, {delta: '答'}, false);
    now += 103000;
    handlers['ai-done'](batch, {finishReason: 'stop'}, false);
    assert.equal(batch.assistant.thinkMs, 1);
});

test('ai-toolcall：按下标建槽并拼接增量，name 到齐才排渲染', () => {
    const {handlers, names} = setup();
    const current = makeStream();
    handlers['ai-toolcall'](current, {index: 0, callId: 'c0', argsDelta: '{"pa'}, true);
    assert.deepEqual(names(), ['clearNoteKind'], 'name 还没到：只摘重试胶囊，不排渲染');
    handlers['ai-toolcall'](current, {index: 0, name: 'read_file', argsDelta: 'th":"a"}'}, true);
    assert.deepEqual(names(), ['clearNoteKind', 'clearNoteKind', 'scheduleRender']);
    const call = current.toolCalls.get(0);
    assert.deepEqual(call, {id: 'c0', name: 'read_file', arguments: '{"path":"a"}'});
    // index 缺省按 0；同名再来的增量继续拼在同一个槽上
    handlers['ai-toolcall'](current, {argsDelta: ' '}, false);
    assert.equal(current.toolCalls.size, 1);
    assert.equal(current.toolCalls.get(0).arguments, '{"path":"a"} ');
});

test('ai-done（stopped）：清提示条 → 收循环确认卡 → 清渲染定时器 → 计时收尾 → finish', () => {
    const {handlers, calls, names} = setup();
    const startedAt = Date.now() - 30;
    const current = makeStream({roundStartedAt: startedAt, firstTokenAt: startedAt + 5, renderTimer: 1});
    handlers['ai-done'](current, {finishReason: 'stopped', statusCode: 200}, true);
    assert.deepEqual(names(), ['clearRetry', 'clearQueue', 'clearNoteKind', 'cancelLoopGuard', 'finish']);
    assert.deepEqual(calls[3].slice(1), ['round-ended']);
    assert.equal(current.renderTimer, 0, '挂起的流式渲染定时器必须清掉');
    assert.equal(current.roundStartedAt, 0, '计时收尾后轮次起点要清零（否则下一轮会重复累计）');
    assert.ok(current.assistant.modelMs >= 0 && current.assistant.firstTokenMs >= 0);
    assert.equal(current.assistant.status, 'stopped');
    assert.equal(current.assistant.statusCode, 200);
    assert.equal(current.assistant.finishReason, 'stopped');
});

test('停止后工具终帧或断流错误迟到：不执行、不重试、不伪造后端停止确认', () => {
    for (const event of ['ai-done', 'ai-error'] as const) {
        const {handlers, names} = setup();
        const current = makeStream();
        handlers['ai-toolcall'](current, {index: 0, name: 'write_file', argsDelta: '{}'}, false);
        current.stopped = true;
        handlers[event](current, {finishReason: 'tool', retryable: true}, false);
        assert.equal(current.assistant.status, 'stopped');
        assert.notEqual(current.assistant.finishReason, 'stopped');
        assert.ok(names().includes('finish'));
        assert.ok(!names().includes('handleToolRound') && !names().includes('retryTruncated'));
    }
});

test('ai-done（正常结束）：只把用量交给回合收尾写一次', () => {
    const {handlers, calls, names} = setup();
    const current = makeStream();
    const usage = {promptTokens: 12, completionTokens: 3};
    handlers['ai-done'](current, {finishReason: 'stop', usage, statusCode: 200,
        transport: 'ws-delta', connectionReuse: 'reused', sentBytes: 736}, false);
    assert.equal(current.assistant.transport, 'ws-delta');
    assert.equal(current.assistant.connectionReuse, 'reused');
    assert.equal(current.assistant.sentBytes, 736);
    assert.equal(current.assistant.usage, usage);
    assert.deepEqual(calls.filter((call) => call[0] === 'finish'), [['finish', current]]);
    assert.ok(!names().includes('reportUsage'));
});

test('ai-done（tool）：装配 calls 与参数错误表，交给工具批次且不收尾', async () => {
    const session = {id: 's1', messages: []};
    const current = makeStream();
    session.messages.push(current.assistant);
    const {handlers, calls, names} = setup({
        wrap: 'WRAP', sessionFor: (id) => (id === 's1' ? session : null),
    });
    const contract = {protocol: 'openai', fields: ['path'], required: ['path']};
    handlers['ai-toolcall'](current, {index: 0, name: 'read_file', contract, argsDelta: '{"path":"a"}'}, false);
    current.toolCalls.set(1, {id: '', name: 'write_file', arguments: 'not json at all'});
    handlers['ai-done'](current, {finishReason: 'tool', usage: {completionTokens: 3}}, true);
    await Promise.resolve();

    assert.deepEqual((current as any).toolContracts.get('call_2_0'), contract);
    assert.equal((current as any).toolContracts.has('call_2_1'), false);
    const fired = calls.filter((c) => c[0] === 'handleToolRound');
    assert.equal(fired.length, 1, '有 name 的工具调用必须走工具批次');
    assert.deepEqual(fired[0][1], [
        {id: 'call_2_0', name: 'read_file', arguments: '{"path":"a"}'},
        {id: 'call_2_1', name: 'write_file', arguments: '{}'},
    ], '缺 callId 时按 轮次号+下标 兜底；坏参数被 inspect 修成 {}');
    assert.equal(fired[0][2].size, 1, '修不回来的参数要进 argErrors（模型下轮会读到这条错误）');
    assert.equal(typeof fired[0][2].get('call_2_1'), 'string');
    assert.equal(names().filter((n) => n === 'updateAssistant').length, 1,
        'onScreen 且有卡片时才原地刷一次（wrap 由宿主的 querySelector 找到）');
    assert.equal(calls.find((c) => c[0] === 'updateAssistant')[1], 'WRAP');
    assert.equal(names().includes('finish'), false, '工具轮不能收尾（下一轮请求还没发）');
    assert.equal(names().filter((name) => name === 'reportUsage').length, 1);
    assert.equal(current.assistant.status, 'done');
});

test('ai-done（stop 空回复）：替换掉空 assistant 并自动续一轮', () => {
    const assistant = {role: 'assistant', content: '', reasoning: '', status: 'streaming'};
    const session = {id: 's1', messages: [assistant]};
    const current = makeStream({assistant});
    const {handlers, calls, names} = setup({
        current: session, open: true, sessionFor: (id) => (id === 's1' ? session : null),
    });
    handlers['ai-done'](current, {finishReason: 'stop', usage: {promptTokens: 12}}, true);
    assert.equal(names().filter((name) => name === 'reportUsage').length, 1,
        '被替换掉的那条 assistant 的用量只记一次');
    assert.notEqual(current.assistant, assistant, '必须换成新的 assistant 占位');
    assert.equal(current.emptyRetried, true);
    assert.equal(session.messages[session.messages.length - 1], current.assistant);
    assert.equal(session.messages.includes(assistant), false);
    assert.ok(names().includes('showNote'), '在屏上要提示「已自动重试」');
    assert.deepEqual(names().slice(-4), ['persist', 'render', 'setStreaming', 'startRound']);
    assert.ok(!names().includes('finish'), '自动重试分支不能收尾');
    assert.equal(calls.find((c) => c[0] === 'startRound')[1], current);
});

test('ai-done（stop 且有待发 steer）：新建占位再起下一轮，不复用已完成的 assistant', () => {
    // assistant 是真身消息对象：thinkMs 等耗时字段由 ai-done 收尾时补写，桩只给初始形状，故按 any
    const assistant: any = {role: 'assistant', content: '写完了', reasoning: '', status: 'streaming'};
    const session = {id: 's1', messages: [assistant]};
    const current = makeStream({assistant, thinkStartedAt: Date.now() - 10, plan: true});
    const {handlers, names} = setup({
        current: session, open: false, steer: true,
        sessionFor: (id) => (id === 's1' ? session : null),
    });
    handlers['ai-done'](current, {finishReason: 'stop', usage: {completionTokens: 3}}, false);
    assert.equal(assistant.status, 'done');
    assert.ok(assistant.thinkMs >= 0, 'think 时间要落在旧消息上');
    assert.notEqual(current.assistant, assistant);
    assert.equal(current.assistant.planMode, true, '新占位继承本轮的计划模式标记');
    assert.deepEqual(names(), ['clearRetry', 'clearQueue', 'cancelLoopGuard', 'hasSteer', 'reportUsage', 'newAssistantMessage',
        'persist', 'startRound']);
    assert.equal(current.firstTokenAt, 0, '新一轮的首 token 时刻要归零');
});

test('ai-done（length 截断）：标记 truncated，在屏上提示「继续」', () => {
    const {handlers, calls, names} = setup();
    const current = makeStream();
    current.assistant.content = '半句话';
    handlers['ai-done'](current, {finishReason: 'length'}, true);
    assert.equal(current.assistant.truncated, 'length');
    assert.equal(current.assistant.status, 'done');
    const shown = calls.find((c) => c[0] === 'showNote');
    assert.ok(shown && shown[1].includes('继续'), '截断提示必须告诉用户「继续」入口');
    assert.deepEqual(names().slice(-2), ['showNote', 'finish']);
});

test('桥接回信只发送自然完成的最终正文一次，插话留给下一轮', async () => {
    const {handlers, names} = setup({steer: true});
    const replies: string[] = [];
    const current = makeStream({bridgeAnswer: {send: async (body: string) => { replies.push(body); }}});
    current.assistant.content = ' 最终正文 ';
    current.assistant.reasoning = '思考过程';
    const done = {finishReason: 'stop', naturalEnd: true};
    handlers['ai-done'](current, done, false);
    assert.equal(current.bridgeAnswer, undefined);
    assert.equal(names().at(-1), 'finish');
    assert.ok(!names().includes('startRound'));
    await Promise.resolve();
    assert.deepEqual(replies, ['最终正文']);
});

test('桥接回信跳过停止、截断和非自然结束，并拒绝工具轮', async () => {
    for (const finishReason of ['stopped', 'length', 'tool', 'stop']) {
        const {handlers, names} = setup();
        const current = makeStream({bridgeAnswer: {send: async () => assert.fail('未完成不得回信')}});
        current.assistant.content = '半句话';
        if (finishReason === 'tool') current.toolCalls.set('0', {name: 'run_command', arguments: '{}'});
        handlers['ai-done'](current, {finishReason, naturalEnd: finishReason !== 'stop'}, false);
        assert.ok(!names().includes('handleToolRound'));
        if (finishReason === 'tool') assert.ok(names().includes('finishError'));
        await Promise.resolve();
        assert.ok(!names().includes('noteForSession'));
    }
});

test('ai-error：noReplay 优先于 retryable，向超窗恢复和持续目标传递禁止重发', () => {
    const h = setup({retry: true});
    const stream = makeStream();
    const message = 'context length exceeded';
    h.handlers['ai-error'](stream, {message, retryable: true, noReplay: true, failureKind: 'transient'}, true);
    assert.deepEqual(h.names(), ['clearRetry', 'clearQueue', 'clearNoteKind', 'finishError']);
    assert.deepEqual(h.calls.at(-1), ['finishError', message, stream, true]);
    assert.equal(stream.goalFailure.kind, 'fatal');
});

test('ai-error：retryTruncated 命中就不走错误收尾，否则 finishError 带原文', () => {
    const retried = setup({retry: true});
    const s1 = makeStream();
    retried.handlers['ai-error'](s1, {message: 'boom'}, true);
    assert.deepEqual(retried.names(), ['clearRetry', 'clearQueue', 'clearNoteKind', 'retryTruncated']);
    assert.deepEqual(retried.calls[2][1], 'stream-recovery', '重试胶囊按 kind 摘除');
    assert.ok(!retried.names().includes('finishError'));

    const failed = setup({retry: false});
    const s2 = makeStream();
    failed.handlers['ai-error'](s2, {message: 'boom'}, true);
    const err = failed.calls.find((c) => c[0] === 'finishError');
    assert.deepEqual(err.slice(1), ['boom', s2, false]);

    const noMessage = setup({retry: false});
    const s3 = makeStream();
    noMessage.handlers['ai-error'](s3, {}, true);
    const fallback = noMessage.calls.find((c) => c[0] === 'finishError');
    assert.equal(fallback[1], '请求失败', 'payload 没带 message 时用统一兜底文案');
    assert.equal(fallback[2], s3);
});

test('持续目标只读结构化终态分类，成功完成清除错误；未知错误按可恢复处理', () => {
    const fatal = setup({retry: false});
    const s1 = makeStream();
    fatal.handlers['ai-error'](s1, {message: '鉴权失败', failureKind: 'fatal', failureCode: 'auth'}, true);
    assert.deepEqual(s1.goalFailure, {kind: 'fatal', code: 'auth', retryAfterMs: 0});
    const unknown = setup({retry: false});
    const s2 = makeStream();
    unknown.handlers['ai-error'](s2, {message: '连接中断'}, true);
    assert.equal(s2.goalFailure.kind, 'transient');
    const wait = setup({retry: false});
    const s3 = makeStream();
    wait.handlers['ai-error'](s3, {message: '限流', failureCode: 'rate_limit', retryAfterMs: 90000}, true);
    assert.equal(s3.goalFailure.retryAfterMs, 90000);
    const noTools = setup({retry: false});
    const s4 = makeStream();
    noTools.handlers['ai-error'](s4, {message: 'This model does not support tools'}, true);
    assert.equal(s4.goalFailure.kind, 'fatal', '不支持工具无法通过重试恢复');
    const done = makeStream({goalFailure: {kind: 'fatal'}});
    wait.handlers['ai-done'](done, {finishReason: 'stopped'}, true);
    assert.equal(done.goalFailure, undefined);
});

test('ai-retry / ai-queue / ai-param-adjust：只转调对应端口，按 roundId 命中的那条流给参', () => {
    const {handlers, calls, noteStreams} = setup();
    const current = makeStream();
    handlers['ai-retry'](current, {attempt: 2}, true);
    handlers['ai-queue'](current, {waitMs: 800}, false);
    handlers['ai-param-adjust'](current, {message: '降档'}, true);
    assert.deepEqual(calls, [
        ['showRetry', {attempt: 2}],
        ['showQueue', {waitMs: 800}],
        ['handleParamAdjust', {message: '降档'}, true],
    ]);
    // 提示必须带着「命中的那条流」传下去：少传一个参数，宿主就会把提示写到别的会话上
    assert.deepEqual(noteStreams, [current, current], 'ai-retry / ai-queue 都要把 current 传给提示端口');
});
