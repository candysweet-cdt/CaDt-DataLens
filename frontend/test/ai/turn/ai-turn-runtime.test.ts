import test from 'node:test';
import {replaceSessionList,sessionList} from '../../../src/ai/session/ai-session-list-state.ts';
import assert from 'node:assert/strict';
import {createAITurnRuntime} from '../../../src/ai/turn/ai-turn-runtime.ts';
import {createTurnDomain} from '../../../src/ai/compose/turn-factory.ts';
import {createStreamEventHandlers} from '../../../src/ai/chat/ai-stream-event-handlers.ts';

function gate() {
    let resolve!: (value: any) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<any>((ok, fail) => { resolve = ok; reject = fail; });
    return {promise, resolve, reject};
}

function setup(side:any={}) {
    const a = {id: 'A', messages: []};
    const b = {id: 'B', messages: []};
    let viewing = a;
    const events: unknown[][] = [];
    const starts: Array<{gate: ReturnType<typeof gate>; options: any}> = [];
    const runtime = createAITurnRuntime({
        current: () => viewing as any,
        clearUnread: (session) => { events.push(['read', session.id]); },
        view: {visible: id => viewing.id === id, sync: () => { events.push(['sync', viewing.id]); }},
        onTurnState: (...args) => { events.push(['turn', ...args]); },
        inner: async (_session, _text, options) => {
            const entry = {gate: gate(), options};
            starts.push(entry);
            return entry.gate.promise;
        },
        flushNotices: (id) => { events.push(['flush', id]); },
    });
    const input = {value: 'old', setSelectionRange() {}};
    const drafts = new Map<string, string>();
    const domain = createTurnDomain({
        turnStart: runtime, gate: {}, el: {input}, editState: {attachSeq: () => 0},
        session: {current: () => viewing, flashTurnStartFailure: () => {}, syncView: () => runtime.streams.get(viewing.id)},
        composer: {
            attachments: () => [], dropDraft: (id: string) => drafts.delete(id),
            resizeInput() {}, hideSlash() {}, renderAttachments() {},
        },
        stop: {inbox: () => null, flash: () => {}},
        ui: side.ui || {}, actions: {}, compact: {}, round: {}, cards: side.cards || {},
    } as any);
    return {runtime, a, b, view: (session: typeof a) => { viewing = session; }, events, starts, input, drafts, domain};
}

test('流路由：切会话后按轮次归属落增量；后台不可操作当前视图，续轮拒收旧回包', () => {
    const {runtime, events, view, b} = setup();
    const aStream = runtime.attachStream({sessionId: 'A', roundId: 'A#1', text: ''});
    const bStream = runtime.attachStream({sessionId: 'B', roundId: 'B#1', text: ''});
    const visible: string[] = [];
    const handlers = {'ai-chunk': (stream: any, payload: any, onScreen: boolean) => {
        stream.text += payload.delta;
        if (onScreen) visible.push(payload.delta);
    }};
    view(b);
    runtime.deliver('ai-chunk', {id: 'B#1', delta: 'b'}, handlers);
    runtime.deliver('ai-chunk', {id: 'A#1', delta: 'a'}, handlers);
    aStream.roundId = 'A#2';
    runtime.deliver('ai-chunk', {id: 'A#1', delta: 'late'}, handlers);
    runtime.deliver('ai-chunk', {id: 'A#2', delta: '2'}, handlers);
    assert.deepEqual([aStream.text, bStream.text, visible], ['a2', 'b', ['b']]);
    assert.deepEqual(events.filter(([kind]) => kind === 'read'), [['read', 'A']]);
});

test('重试和排队只驱动精确命中的旧/当前轮处理器一次，作废轮和未知事件不投递', () => {
    const {runtime, view, b} = setup();
    const running = runtime.attachStream({sessionId: 'A', roundId: 'A#1'});
    const current = runtime.attachStream({sessionId: 'B', roundId: 'B#1'});
    const effects: unknown[][] = [];
    const dispatched: unknown[][] = [];
    const handlers = createStreamEventHandlers({notes: {
        showRetry: (stream: unknown, payload: unknown) => { effects.push(['retry', stream, payload]); },
        showQueue: (stream: unknown, payload: unknown) => { effects.push(['queue', stream, payload]); },
    }} as Parameters<typeof createStreamEventHandlers>[0]);
    type Event = 'ai-retry' | 'ai-queue';
    for (const name of ['ai-retry', 'ai-queue'] satisfies Event[]) {
        const original = handlers[name];
        handlers[name] = (stream, payload, onScreen) => {
            dispatched.push([name, stream, payload, onScreen]);
            original(stream, payload, onScreen);
        };
    }

    const aRetry = {id: 'A#1'}, bQueue = {id: 'B#1'}, aQueue = {id: 'A#2'};
    view(b);
    runtime.deliver('ai-retry', aRetry, handlers);
    runtime.deliver('ai-queue', bQueue, handlers);
    running.roundId = 'A#2';
    runtime.deliver('ai-retry', aRetry, handlers);
    runtime.deliver('ai-retry', {id: 'A'}, handlers);
    runtime.deliver('ai-unknown', aQueue, handlers);
    runtime.deliver('ai-queue', aQueue, handlers);

    assert.deepEqual(dispatched, [
        ['ai-retry', running, aRetry, false],
        ['ai-queue', current, bQueue, true],
        ['ai-queue', running, aQueue, false],
    ]);
    assert.deepEqual(effects, [
        ['retry', running, aRetry], ['queue', current, bQueue], ['queue', running, aQueue],
    ]);
});


test('停止后的旧定时器、旧停止按钮和迟到增量都不触及替代流或发送虚假停止通知', () => {
    const {runtime, events, domain} = setup();
    const old = runtime.attachStream({sessionId: 'A', roundId: 'old'});
    runtime.detachStream(old);
    const fresh = runtime.attachStream({sessionId: 'A', roundId: 'new'});
    const before = events.slice();
    domain.stopGeneration(old, true);
    runtime.detachStream(old);
    runtime.deliver('ai-error', {id: 'old'}, {'ai-error': () => assert.fail('迟到错误')});
    assert.equal(runtime.streams.get('A'), fresh);
    assert.equal(fresh.stopped, undefined);
    assert.deepEqual(events, before);
    fresh.finished = true;
    assert.equal(runtime.byRound('new'), null);
});

test('起轮取消后立即重发：旧 finally 不解新锁、不投递，也不恢复过期输入', async () => {
    const {runtime, starts, domain, events, input} = setup();
    const first = domain.submitText('old', null, {composerSubmit: true});
    const firstToken = runtime.token('A');
    assert.ok(firstToken);
    domain.stopGeneration();
    input.value = 'new';
    const second = domain.submitText('new', null, {composerSubmit: true});
    const secondToken = runtime.token('A');
    assert.ok(secondToken && secondToken !== firstToken);
    starts[0].gate.resolve({ok: false, reason: 'cancelled'});
    assert.equal(await first, false);
    assert.equal(input.value, '');
    assert.equal(runtime.token('A'), secondToken);
    assert.deepEqual(events, []);
    starts[1].gate.resolve({ok: true});
    assert.equal(await second, true);
    assert.equal(runtime.startingTurns.has('A'), false);
    assert.deepEqual(events, [['flush', 'A']]);
});

test('起轮期间写下一条草稿并切走：迟到 onStarted 不删除已保存的草稿', async () => {
    const {domain, starts, view, b, drafts, input} = setup();
    drafts.set('A', 'old');
    const sending = domain.submitText('old', null, {composerSubmit: true});
    assert.equal(drafts.has('A'), false);
    drafts.set('A', 'new');
    view(b);
    input.value = 'B input';
    starts[0].options.onStarted();
    starts[0].gate.resolve({ok: true});
    await sending;
    assert.equal(drafts.get('A'), 'new');
    assert.equal(input.value, 'B input');
});

test('当前准备失败：恢复未动过的输入，保留新文字，释放单飞令牌并允许下一次', async () => {
    const {domain, starts, runtime, input, a} = setup();
    const first = domain.submitText('old', null, {composerSubmit: true});
    assert.deepEqual(await runtime.startSessionTurn(a as any, 'duplicate'), {ok: false, reason: 'starting'});
    starts[0].gate.reject(new Error('send failed'));
    await assert.rejects(first, /send failed/);
    assert.equal(input.value, 'old');
    assert.equal(runtime.startingTurns.has('A'), false);
    const second = domain.submitText('old', null, {composerSubmit: true});
    input.value = 'new';
    starts[1].gate.resolve({ok: false, reason: 'cancelled'});
    assert.equal(await second, false);
    assert.equal(input.value, 'new');
});

test('停止兜底定时器每流一份：正常收尾即清除，晚清理不影响重发，新流未回包时仍兜底', async () => {
    const {runtime} = setup();
    const old = runtime.attachStream({sessionId: 'A', roundId: 'A#1'});
    const settled: string[] = [];
    assert.ok(runtime.beginStop(old));
    runtime.scheduleStopFallback(old, () => { settled.push('old'); });
    runtime.detachStream(old);
    const next = runtime.attachStream({sessionId: 'A', roundId: 'A#2'});
    assert.equal(runtime.beginStop(old), false);
    assert.equal(next.stopped, undefined);
    assert.ok(runtime.beginStop(next));
    runtime.scheduleStopFallback(next, () => { settled.push('A#2'); });
    runtime.scheduleStopFallback(next, () => { settled.push('duplicate'); });
    await new Promise((ok) => setTimeout(ok, 1220));
    assert.deepEqual(settled, ['A#2']);
});

test('工具和压缩等待期间先封闭终态 ID，拒绝重入及迟到事件', () => {
    const {runtime} = setup();
    const stream = runtime.attachStream({sessionId:'A', roundId:'A#1'});
    const events: string[] = [];
    const handlers = {
        'ai-done': () => {
            assert.equal(runtime.byRound('A#1'), null);
            events.push('done');
        },
        'ai-error': () => events.push('error'),
        'ai-chunk': () => events.push('chunk'),
    };
    for (const name of ['ai-done','ai-done','ai-error','ai-chunk']) runtime.deliver(name,{id:'A#1'},handlers);
    stream.roundId = 'A#2';
    runtime.deliver('ai-chunk',{id:'A#2'},handlers);
    assert.deepEqual(events,['done','chunk']);
});

test('流式更新只写当前挂载的侧聊卡片，主会话同下标与卸载后的卡片均不受影响', async t=>{
    const original=sessionList();
    t.after(()=>replaceSessionList(original));
    const writes:string[]=[];
    let mounted=true;
    const host={querySelector:()=>({id:'child'})};
    const {runtime,domain,a,b}=setup({
        cards:{eachBody:(id:string,visit:any)=>{if(mounted && id==='B'){visit(host);visit({querySelector:()=>({id:'mirror'})});}}},
        ui:{assistant:(wrap:any,_msg:any,_live:boolean,opts:any)=>writes.push(wrap.id+opts.session.id),hostScroll(){}},
    });
    const assistant={role:'assistant',content:'stream'};
    (a.messages as any[]).push({...assistant});
    (b.messages as any[]).push(assistant);
    replaceSessionList([a,b]);
    const stream=runtime.attachStream({sessionId:'B',roundId:'B#1',assistant,toolCalls:new Map()});
    domain.scheduleStreamRender(stream);
    await new Promise(r=>setTimeout(r,100));
    assert.deepEqual(writes,['childB','mirrorB']);
    domain.scheduleStreamRender(stream);
    mounted=false;
    await new Promise(r=>setTimeout(r,100));
    assert.deepEqual(writes,['childB','mirrorB']);
});

test('侧聊与主面板共享提交，侧聊起轮不能消费主输入或主编辑态',async()=>{
    const {domain,a,b,input,starts,runtime}=setup();
    const prev=sessionList();
    replaceSessionList([a,b]);
    try {
        assert.equal(await domain.submitText('过期',null,{sessionHost:{...b},attachments:[]}),false);
        const send=domain.submitText('问题',null,{sessionHost:b,attachments:[{kind:'image',data:'ok'}]});
        assert.ok(runtime.token('B'));
        assert.equal(starts[0].options.allowPendingEdit,false);
        assert.equal(starts[0].options.attachments.images.length,1);
        starts[0].options.onStarted();
        starts[0].gate.resolve({ok:true});
        assert.ok(await send);
        assert.equal(input.value,'old');
    } finally {replaceSessionList(prev);}
});
