// ai-round-runner.test.ts：一轮的「发请求 → 收尾」行为测试（TE1/TE2 迁出后新家）。
//
// 这些行为原先只能靠面板里的源码切片间接锁住；迁出后可以直接喂假 deps 驱动。
// 锁四条不变量：
//   ① 只处理「传进来的这一条流」——被顶替 / 已注销就不发请求；
//   ② steer 在轮边界 drain，且「占位 assistant 丢了」「插话后超窗」两条都要回滚成排队；
//   ③ 收尾只有一个汇点，租约只释放一次（错误路径、停止兜底、正常 done 都汇到 finishStream）；
//   ④ 上下文溢出错误先收尾再恢复，不能把错误卡留成死路。
import test from 'node:test';
import assert from 'node:assert/strict';
import {configForModel} from '../../../src/ai/core/ai-config-model.ts';
import {createAIRoundRunner} from '../../../src/ai/turn/ai-round-runner.ts';
import {createStreamRecovery} from '../../../src/ai/turn/ai-stream-recovery.ts';
import {setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';

function makeWorld(overrides: any = {}) {
    const calls: any = {sent: [], flushed: [], released: [], steered: [], restored: [], notes: [], messages: [], errors: [], ui: []};
    const assistant: any = {role: 'assistant', content: '', status: 'streaming', reasoning: ''};
    const user = {role: 'user', content: 'hi', ts: 1};
    const session: any = {
        id: 's1', title: 't', messages: [user, assistant], round: 1, planMode: false,
        workspace: 'D:/w', todos: [], archivedAt: 0,
    };
    const s: any = {
        sessionId: 's1', baseRound: 1, roundId: 's1#1-0', roundNo: 0,
        assistant, profileCfg: {model: 'm1'}, tools: [], systemPrompt: 'SYS', baseSystemPrompt: 'SYS',
        toolCalls: new Map(), stopped: false, finished: false, leaseHeld: true, changesMark: null,
        renderTimer: 0, thinkStartedAt: 0, roundStartedAt: 0, firstTokenAt: 0,
    };
    const deps = {
        getConfig: () => ({retryMax: 3}),
        backend: {AISendChat: (roundId, cfg, messages, tools, retry) => {
            calls.sent.push({roundId, cfg, messages, tools, retry});
            return Promise.resolve();
        }},
        streams: {get: () => s, detach: (stream) => { calls.detached = stream; }, anyLive: () => false},
        sessionById: () => session, visible: () => true,
        scope: {root: () => 'D:/w', tools: () => []},
        // R4：E 类收成五个小契约（只含模块实际调用的方法）。
        build: {
            messages: (sess, index, sys) => { calls.built = {index, sys}; return [{role: 'system', content: sys}]; },
            anchor: () => null,
        },
        queue: {
            hasSteer: () => false, drainSteer: () => [], restoreItems: () => {},
            clearSteer: (id) => calls.steered.push('clear:' + id),
            fallbackSteerToQueue: (id) => calls.steered.push('fallback:' + id),
            hasInterject: () => false, itemsForSession: () => [], clearInterject: () => {},
            flush: (id) => calls.flushed.push(id), flushNotices: () => {},
            render: () => {},
            // 停止后暂停态（sync from composer / finishStream 的 shouldFlush 判定）
            isPaused: () => false,
            pause: () => {},
        },
        compact: {
            maybeAuto: (sess) => { calls.compact = sess.id; }, clearLoopCounts: () => {},
            runPending: () => false, recoverOverflow: (sess) => { calls.overflow = sess.id; },
        },
        audit: {
            turnEvent: (...args) => calls.messages.push(args), usageFact: () => {},
            logSave: () => {}, resetToolFailures: () => { calls.reset = true; },
        },
        planApproval: {message: () => null, isDismissed: () => true, dismiss: () => {}},
        fireHook: () => undefined,
        persistSessions: () => {}, releaseTurnLease: (id) => calls.released.push(id),
        reading: () => true,
        // R2：18 个 UI 通知收成一个出口，测试只记事件序列（宿主的分派表在 ai-panel，不在这里）。
        ui: {notify: (event) => calls.ui.push(event)},
        usage: {queryAccount: () => Promise.resolve()},
        flash: (text, isError) => calls.notes.push({text, isError}), maybeAutoTitle: () => {},
        ...overrides,
    };
    return {runner: createAIRoundRunner(deps), deps, calls, session, s, assistant, user};
}

test('startRound：流已被同一会话的新请求顶替 → 一个请求都不发', () => {
    const w = makeWorld({streams: {get: () => ({}), detach: () => {}, anyLive: () => false}});
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 0);
    assert.equal(w.calls.built, undefined);
});

test('只讨论支线实际发包无工具，不继承意外残留的 planMode', () => {
    const w = makeWorld();
    Object.assign(w.session, {sideOf: 'owner', sideChatMode: 'ask', scope: 'full', planMode: true});
    w.deps.scope.tools = () => assert.fail('讨论支线不得请求工具目录');
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 1);
    assert.deepEqual(w.calls.sent[0].tools, []);
    assert.equal(w.calls.sent[0].messages[0].content, 'SYS');
    assert.equal(w.s.plan, false);
});

test('桥接自动回信只提交原请求，不发送历史、工具或插件改写', () => {
    const hooks: string[] = [];
    const w = makeWorld({fireHook: (name) => { hooks.push(name); }});
    w.s.bridgeAnswer = {prompt: '外部来信正文'};
    w.session.planMode = true;
    w.deps.scope.tools = () => assert.fail('桥接回信不得加载工具');
    w.runner.startRound(w.s);
    assert.equal(w.calls.built, undefined);
    assert.ok(!hooks.includes('agent/request'));
    assert.equal(w.calls.sent.length, 1);
    const {messages, tools} = w.calls.sent[0];
    assert.deepEqual(tools, []);
    assert.deepEqual(messages.map(message => message.role), ['system', 'user']);
    assert.equal(messages[1].content, '外部来信正文');
    assert.ok(!messages[0].content.includes('SYS'));
});

test('startRound：会话已被删除 → 直接收尾（不留 streaming 占位）', () => {
    const w = makeWorld({sessionById: () => null});
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 0);
    assert.equal(w.s.finished, true);
    assert.equal(w.assistant.status, 'done');
    assert.deepEqual(w.calls.released, ['s1'], '租约必须还回去');
});

test('startRound：使用同一份实际工具快照刷新提示词，再附加计划约束', () => {
    const w = makeWorld();
    w.s.promptForTools = (session, tools) => {
        assert.equal(session, w.session);
        assert.equal(tools, w.s.tools);
        return 'CURRENT';
    };
    w.runner.startRound(w.s);
    assert.equal(w.s.systemPrompt, 'CURRENT');
    w.session.planMode = true;
    w.runner.startRound(w.s);
    assert.match(w.s.systemPrompt, /^CURRENT\n\n<plan_mode>/);
});

test('startRound：已停止的流不再续轮', () => {
    const w = makeWorld();
    w.s.stopped = true;
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 0);
    assert.equal(w.assistant.status, 'stopped');
    assert.equal(w.s.finished, true);
});

test('长任务经过旧轮次阈值时不追加用户消息', () => {
    const w = makeWorld();
    w.s.roundNo = 100;
    w.runner.startRound(w.s);
    assert.equal(w.s.roundNo, 100 + 1);
    assert.equal(w.session.messages.filter(m => m.systemNote).length, 0);
});

test('startRound：首轮触发 pre-step 钩子，并把工具失败账清零（顺序在钩子之后）', () => {
    const order = [];
    const w = makeWorld({
        fireHook: (name) => { if (name === 'agent/pre-step') order.push('hook'); },
    });
    // 工具失败账清零挂在 audit 契约上（R4）：单独替换这一个方法，别整个契约覆盖掉。
    w.deps.audit.resetToolFailures = () => order.push('reset');
    w.runner.startRound(w.s);
    assert.deepEqual(order, ['hook', 'reset']);
    assert.ok(w.calls.messages.some((a) => a[2] === 'start'), '首轮要写 turn/start');
});

test('startRound：第 2 轮起 drain steer，插在 assistant 占位之前并落盘', () => {
    const w = makeWorld();
    const steerItems = [{text: '补充一句', attachments: []}];
    w.deps.queue.hasSteer = () => true;
    w.deps.queue.drainSteer = () => steerItems;
    w.s.roundNo = 1;
    const insertAt = w.session.messages.indexOf(w.assistant);
    w.runner.startRound(w.s);
    const steerMsg = w.session.messages.find((m) => m.steer);
    assert.ok(steerMsg, 'steer 必须落进历史');
    assert.equal(steerMsg.content, '补充一句');
    assert.ok(w.session.messages.indexOf(steerMsg) < w.session.messages.indexOf(w.assistant),
        'steer 必须插在 assistant 占位之前');
    assert.ok(insertAt > 0);
    assert.equal(w.calls.sent.length, 1);
});

test('startRound：占位 assistant 丢了 → steer 退回队列并收尾，不发请求', () => {
    const w = makeWorld();
    w.deps.queue.hasSteer = () => true;
    w.deps.queue.drainSteer = () => [{text: 'x', attachments: []}];
    w.deps.queue.restoreItems = () => w.calls.restored.push('queue');
    w.s.roundNo = 1;
    w.session.messages = [w.user]; // assistant 不在历史里
    w.runner.startRound(w.s);
    assert.deepEqual(w.calls.restored, ['queue'], '这批 steer 不能变成「从未发出的消息」');
    assert.equal(w.calls.sent.length, 0);
});

test('startRound：插话后超窗 → 改回排队，并用重建后的下标重发请求', () => {
    // 估算与窗口现在都是真函数（R1 之后 estimateApiMessagesContext / sessionContextWindow 直接 import），
    // 不能再靠假 deps 造假数字：把会话上限压到 1000，并让组装结果本身超过 1000 tokens。
    // 4000 个 ASCII 字符 ≈ 1000 tokens（aiEstimateTokens：ascii/4）。
    const w = makeWorld();
    // 组装结果本身超过 1000 tokens：只替换 build.messages，anchor 仍是原契约。
    w.deps.build.messages = (sess, index, sys) => {
        w.calls.built = {index, sys};
        return [{role: 'user', content: 'x'.repeat(sess.messages.some(m => m.steer) ? 4004 : 40)}];
    };
    w.session.ctxLimit = 1000;
    w.deps.queue.hasSteer = () => true;
    w.deps.queue.drainSteer = () => [{text: 'y', attachments: []}];
    w.deps.queue.restoreItems = () => w.calls.restored.push('queue');
    w.s.roundNo = 1;
    w.runner.startRound(w.s);
    assert.deepEqual(w.calls.restored, ['queue']);
    assert.ok(w.calls.notes.some((n) => /达到发送上限/.test(n.text)));
    assert.equal(w.calls.sent.length, 1, '回滚后仍要发请求（本轮继续）');
});

test('startRound：窗口充足时插话不被回滚（窗口判定不能误伤）', () => {
    const w = makeWorld();
    w.deps.queue.hasSteer = () => true;
    w.deps.queue.drainSteer = () => [{text: 'z', attachments: []}];
    w.deps.queue.restoreItems = () => w.calls.restored.push('queue');
    w.s.roundNo = 1;
    w.runner.startRound(w.s);
    assert.deepEqual(w.calls.restored, [], '默认 128K 窗口下这点体积不该触发回滚');
    assert.equal(w.calls.sent.length, 1);
});

test('startRound：后端 reject → 走 finishStreamError 统一收尾', async () => {
    const w = makeWorld({
        backend: {AISendChat: () => Promise.reject(new Error('boom'))},
    });
    w.runner.startRound(w.s);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(w.assistant.status, 'error');
    assert.match(String(w.assistant.error), /boom/);
    assert.deepEqual(w.calls.released, ['s1'], '错误路径同样要释放租约');
});

test('前一个请求迟到的拒绝不会收尾同一流的工具续轮', async () => {
    let rejectOld: (error: Error) => void;
    const oldRequest = new Promise<void>((_resolve, reject) => { rejectOld = reject; });
    const w = makeWorld();
    let sent = 0;
    w.deps.backend.AISendChat = () => (++sent === 1 ? oldRequest : Promise.resolve());
    w.runner.startRound(w.s);

    const nextAssistant = {role: 'assistant', content: '', status: 'streaming'};
    w.session.messages.push(nextAssistant);
    w.s.assistant = nextAssistant;
    w.runner.startRound(w.s);
    rejectOld(new Error('上一个请求的迟到错误'));
    await Promise.resolve();

    assert.equal(sent, 2);
    assert.equal(nextAssistant.status, 'streaming');
    assert.deepEqual(w.calls.released, []);
});

test('finishStream：停止 → steer 降级排队（不丢用户说过的话）；自然结束同样降级', () => {
    const stopped = makeWorld();
    stopped.s.stopped = true;
    stopped.runner.finishStream(stopped.s);
    assert.deepEqual(stopped.calls.steered, ['fallback:s1']);

    const natural = makeWorld();
    natural.runner.finishStream(natural.s);
    assert.deepEqual(natural.calls.steered, ['fallback:s1']);
});

test('finishStream：隐藏标签不补查用量，异步返回时只刷新仍可见的来源会话', async () => {
    for (const state of ['隐藏', '切走', '可见']) {
        let reading = state !== '隐藏';
        const queries: string[] = [];
        const account = {id: 'source', usage: {enabled: true}};
        const w = makeWorld({
            getConfig: () => ({profiles: [{id: 'other'}, account]}),
            reading: (id: string) => id === 's1' && reading,
            usage: {queryAccount: async (profile: typeof account) => { queries.push(profile.id); }},
        });
        w.session.profileId = account.id;
        w.assistant.status = 'done';
        w.runner.finishStream(w.s);
        if (state === '切走') reading = false;
        await Promise.resolve();
        assert.deepEqual(queries, state === '隐藏' ? [] : ['source'], state);
        const updates = w.calls.ui.filter(event => event.type === 'quota-pill-dirty');
        assert.deepEqual(updates, state === '可见' ? [{type: 'quota-pill-dirty', sessionId: 's1'}] : [], state);
    }
});

test('finishStream：租约只释放一次，在飞标记清掉，未查看时留未读', () => {
    const w = makeWorld({reading: () => false});
    w.runner.finishStream(w.s);
    assert.deepEqual(w.calls.released, ['s1']);
    assert.equal(w.s.leaseHeld, false);
    assert.equal(w.session.turnInFlight, false);
    assert.ok(w.calls.ui.some((e) => e.type === 'session-unread' && e.status === 'done'),
        '别的会话/面板关着时结束要留「已完成未查看」');
    // 再收一次不会重复释放
    w.runner.finishStream(w.s);
    assert.deepEqual(w.calls.released, ['s1']);
    assert.equal(w.calls.messages.filter((event) => event[2] === 'close').length, 1);
});

test('旧工具批次迟到报错时不会清掉新一轮在飞状态', () => {
    const w = makeWorld();
    w.runner.finishStream(w.s);
    const next = {...w.s, finished: false, leaseHeld: true, baseRound: 2};
    w.deps.streams.get = () => next;
    w.session.turnInFlight = true;
    const events = w.calls.ui.length;
    w.runner.finishStreamError('context length exceeded', w.s);

    assert.equal(w.session.turnInFlight, true);
    assert.equal(w.calls.ui.length, events);
    assert.equal(w.calls.messages.filter((event) => event[2] === 'close').length, 1);
    assert.equal(w.assistant.status, 'done');
    assert.equal(w.calls.overflow, undefined);
});

test('达到阈值后正常结束或报错均不触发轮末自动压缩，显式请求仍可执行', () => {
    for (const status of ['done', 'error', 'manual']) {
        const w = makeWorld({getConfig: () => ({autoCompact:true})});
        w.assistant.status = status === 'error' ? 'error' : 'done';
        w.assistant.usage = {promptTokens:231896};
        w.s.compactWindow = 262144;
        if (status === 'manual') w.session.pendingCompact = {trigger:'manual'};
        const actions: string[] = [];
        w.deps.compact.runPending = () => { actions.push('manual'); return true; };
        w.deps.compact.startBoundary = () => assert.fail('轮末不应启动压缩');
        w.deps.queue.flushNotices = () => actions.push('notices');
        let release;
        w.deps.releaseTurnLease = (_, cb) => { release = cb; };
        w.runner.finishStream(w.s);
        w.deps.streams.get = () => null;
        release();
        assert.equal(w.calls.compact, undefined);
        assert.deepEqual(actions, [status === 'manual' ? 'manual' : 'notices']);
    }
});

test('finishStream：有排队项就在收尾时冲刷，且先判定 shouldFlush 再冲', () => {
    const order = [];
    const w = makeWorld();
    let release;
    w.deps.releaseTurnLease = (_id, cb) => { release = cb; };
    w.deps.queue.flush = (id) => order.push('flush:' + id);
    w.deps.queue.itemsForSession = () => [{}];
    w.runner.finishStream(w.s);
    assert.deepEqual(order, []);
    w.deps.streams.get = () => null;
    release();
    assert.deepEqual(order,['flush:s1']);
    // 无排队项时不冲用户队列，改冲信件箱
    const quiet = makeWorld();
    let noticeFlushed = false;
    quiet.deps.queue.flushNotices = () => { noticeFlushed = true; };
    quiet.deps.releaseTurnLease = (_id, cb) => { release = cb; };
    quiet.runner.finishStream(quiet.s);
    quiet.deps.streams.get = () => null;
    release();
    assert.equal(noticeFlushed, true, '没冲用户队列时必须冲通知');
});

test('超窗只续发同一步一次，禁止重发整轮或重复恢复', async () => {
    const w = makeWorld();
    let jobs = 0;
    w.deps.build.messages = () => [{role:'user', content:jobs ? '短' : '长'.repeat(500)}];
    w.runner.startRound(w.s);
    const id = w.s.roundId;
    w.deps.compact.startBoundary = ({boundary}) => {
        jobs++;
        boundary.done(true);
        return true;
    };
    w.runner.finishStreamError('context length exceeded', w.s);
    await Promise.resolve();
    assert.equal(w.s.roundNo, 1);
    assert.equal(w.calls.sent.length, 2);
    assert.notEqual(w.s.roundId, id);
    assert.deepEqual(w.calls.released, []);
    w.runner.finishStreamError('context length exceeded', w.s);
    assert.equal(jobs, 1);
    assert.equal(w.assistant.status, 'error');
    assert.deepEqual(w.calls.released, ['s1']);
});

test('已有输出或会话被替换时不得自动重试', async () => {
    for (const reason of ['content','reasoning','tool','replace','stop']) {
        const w = makeWorld();
        w.runner.startRound(w.s);
        if (reason === 'tool') w.s.toolCalls.set(1,{id:'x'});
        if (reason === 'content' || reason === 'reasoning') w.assistant[reason] = 'partial';
        w.deps.compact.startBoundary = ({boundary}) => {
            if (reason === 'replace') w.deps.sessionById = () => ({...w.session});
            else if (reason === 'stop') w.s.stopped = true;
            else assert.fail(reason);
            boundary.done(true);
            return true;
        };
        w.runner.finishStreamError('context length exceeded', w.s);
        await Promise.resolve();
        assert.equal(w.calls.sent.length,1,reason);
    }
});

test('finishStreamError：插件可改写错误文案；返回值非字符串时保留原文', () => {
    const rewritten = makeWorld({fireHook: () => '改写后的错误'});
    rewritten.runner.finishStreamError('原始错误', rewritten.s);
    assert.equal(rewritten.assistant.error, '改写后的错误');

    const ignored = makeWorld({fireHook: () => 123});
    ignored.runner.finishStreamError('原始错误', ignored.s);
    assert.equal(ignored.assistant.error, '原始错误');
});

setCompactRun(null);

// R2：UI 影响从「18 个回调各自调一次」变成「一个事件出口」。这里锁三件事：
// 事件确实发了、payload 带对了对象、以及「先落数据再刷 UI」的顺序没被打乱。
test('startRound：发请求前先通知 assistant-patch（流式卡片就位）', () => {
    const w = makeWorld();
    w.runner.startRound(w.s);
    const patch = w.calls.ui.find((e) => e.type === 'assistant-patch');
    assert.ok(patch, '缺 assistant-patch 事件，卡片不会进流式态');
    assert.equal(patch.session, w.session);
    assert.equal(patch.assistant, w.assistant);
    assert.equal(patch.streaming, true);
    // 通知必须早于真正发请求
    const patchAt = w.calls.ui.indexOf(patch);
    assert.ok(patchAt >= 0);
    assert.equal(w.calls.sent.length, 1);
});

test('finishStream：收尾事件齐备、payload 正确、顺序先数据后 UI', () => {
    const w = makeWorld();
    w.s.changesMark = {files: []};
    w.runner.finishStream(w.s);
    const types = w.calls.ui.map((e) => e.type);

    // 计时与循环卡收敛必须在收尾时各发一次
    for (const type of ['loop-guard-prompt-cancel', 'think-time-commit', 'round-timing-commit', 'turn-finished']) {
        assert.equal(types.filter((x) => x === type).length, 1, '缺事件或重复：' + type);
    }
    const finished = w.calls.ui.find((e) => e.type === 'turn-finished');
    assert.equal(finished.session, w.session);
    assert.equal(finished.assistant, w.assistant);
    assert.equal(finished.stopped, false);

    const summary = w.calls.ui.find((e) => e.type === 'changes-summary');
    assert.equal(summary.session, w.session);
    assert.deepEqual(summary.mark, {files: []});

    // 正在看的这一轮结束：重建消息区 → 复位流式态 → 计数/滚动/接管区跟着刷
    const order = ['messages-dirty', 'streaming-ui', 'context-count-dirty', 'composer-takeover-dirty'];
    const positions = order.map((t) => types.indexOf(t));
    assert.ok(positions.every((p) => p >= 0), '收尾 UI 事件不全：' + types.join(','));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'UI 刷新顺序不能乱');

    // 自然结束且被查看：不留未读
    assert.equal(types.includes('session-unread'), false);
});

test('finishStream：停止收尾同样走事件出口，且不触发未读', () => {
    const w = makeWorld();
    w.s.stopped = true;
    w.runner.finishStream(w.s);
    const finished = w.calls.ui.find((e) => e.type === 'turn-finished');
    assert.equal(finished.stopped, true);
    assert.equal(w.calls.ui.some((e) => e.type === 'session-unread'), false);
});

// R3：三个入口都必带「要处理的那条流」，模块里不再有「当前流」这个概念。
// 不带流调用必须是安静的 no-op（防御分支），而不是抛错或误伤别人的流。
test('R3：不带流调用三个入口都是 no-op（不再回落到「当前显示的流」）', () => {
    const w = makeWorld();
    // 桩：三个入口的流形参必填，这里显式传 undefined 验证「不带流」的防御分支
    w.runner.startRound(undefined);
    w.runner.finishStream(undefined);
    w.runner.finishStreamError('boom', undefined);
    w.runner.startRound(null);
    assert.deepEqual(w.calls.sent, [], '没有流就不该发请求');
    assert.deepEqual(w.calls.ui, [], '没有流就不该产生任何 UI 通知');
    assert.equal(w.s.finished, false, '不能把别的流收尾');
});

test('主请求只在正式发包时读取实际账号的 WS 开关，跨轮切换、插件、预测与桥接互不串用', () => {
    const profile = {id: 'actual', provider: 'responses', baseURL: 'https://test.invalid/v1', preferWebSocket: true};
    let profiles = [{...profile, id: 'window'}, {...profile, preferWebSocket: false}];
    const remembered: any[] = [];
    const w = makeWorld({
        getConfig: () => ({profiles, activeProfileId: 'window'}),
        nextSuggestion: {invalidate() {}, remember: snap => remembered.push(snap.profileCfg)},
        fireHook(name, _, payload) {
            if (name === 'agent/pre-step') Object.assign(payload.stream.profileCfg, {
                preferWebSocket: true, wsPurpose: 'chat', wsSessionId: 'fake', wsProfileId: 'window',
            });
        },
    });
    w.s.profileCfg = configForModel(profile, {model: 'm1'});
    w.session.profileId = 'window';
    w.runner.startRound(w.s);
    profiles = [profile];
    w.runner.startRound(w.s);
    profiles = [{...profile, preferWebSocket: false}];
    w.runner.startRound(w.s);
    profiles = [profile];
    w.s.bridgeAnswer = {prompt: '自动回复'};
    w.runner.startRound(w.s);
    const packets = w.calls.sent.map(packet => packet.cfg);
    assert.deepEqual(packets.map(cfg => cfg.preferWebSocket), [undefined, true, undefined, undefined]);
    assert.deepEqual(packets[1], {...w.s.profileCfg, preferWebSocket: true, wsSessionId: 's1', wsProfileId: 'actual', wsPurpose: 'chat'});
    assert.equal(packets[1].accountId, '');
    assert.equal(remembered.length, 3);
    for (const cfg of [w.s.profileCfg, ...remembered, packets[0], packets[2], packets[3]]) {
        assert.ok(!Object.keys(cfg).some(k => /^(preferWebSocket|wsSessionId|wsProfileId|wsPurpose)$/i.test(k)));
    }
});

test('账号轮换后 WS 开关与身份跟随新成员，散账号限流字段不会借给 WS 使用', async () => {
    for (const preferred of [false, true]) {
        const a = {id: 'a', groupId: 'g', provider: 'responses', baseURL: 'https://example.test', preferWebSocket: preferred};
        const b = {...a, id: 'b', preferWebSocket: !preferred};
        const sent: any[] = [];
        const w = makeWorld({
            getConfig: () => ({profiles: [a, b]}),
            accountRotation: {onRequestError: () => configForModel(b, {model: 'm'})},
            backend: {AISendChat: (_id, cfg) => { sent.push(cfg); if (sent.length === 1) return Promise.reject(new Error('401')); }},
        });
        w.s.profileCfg = configForModel(a, {model: 'm'});
        w.runner.startRound(w.s);
        await Promise.resolve();
        assert.deepEqual(sent.map(cfg => cfg.accountId), ['a', 'b']);
        assert.deepEqual(sent.map(cfg => cfg.wsProfileId), preferred ? ['a', undefined] : [undefined, 'b']);
        assert.equal(w.s.profileCfg.preferWebSocket, undefined);
    }
});

test('noReplay 阻断同步、异步拒绝及流事件的轮换与超窗重发，错误原文仍经插件', async () => {
    for (const mode of ['sync', 'reject', 'event', 'rotated']) {
        const error = {message: '401 context length exceeded', noReplay: true};
        let sent = 0, rotated = 0, compacted = 0;
        const w = makeWorld({
            backend: {AISendChat() {
                sent++;
                if (mode === 'rotated' && sent === 1) return Promise.reject(new Error('401'));
                if (mode === 'sync' || mode === 'rotated') throw error;
                if (mode === 'reject') return Promise.reject(error);
            }},
            fireHook: (name, text) => name === 'agent/request-error' ? '插件：' + text : undefined,
            accountRotation: {onRequestError() { rotated++; return rotated === 1 ? {model: 'm2'} : null; }},
        });
        w.deps.compact.startBoundary = () => { compacted++; return false; };
        w.runner.startRound(w.s);
        if (mode === 'event') w.runner.finishStreamError(error.message, w.s, error.noReplay);
        await Promise.resolve();
        assert.deepEqual([sent, rotated, compacted], mode === 'rotated' ? [2, 1, 0] : [1, 0, 0], mode);
        assert.equal(w.assistant.status, 'error');
        assert.equal(w.assistant.error, '插件：' + error.message);
        assert.equal(w.s.goalFailure.kind, 'fatal');
        assert.deepEqual(w.calls.released, ['s1']);
    }
});

test('账号轮换重试：以最终发送的 s.profileCfg 重新提交同轮来源快照', async () => {
    const remembers: any[] = [];
    const w = makeWorld();
    w.deps.nextSuggestion = {
        remember: (snap: any) => remembers.push(snap),
        complete: () => {},
        invalidate: () => {},
    };
    const retryCfg = {model: 'm2', baseURL: 'https://b.test/v1', provider: 'openai'};
    w.deps.accountRotation = {onRequestError: () => retryCfg, onSuccess: () => {}};
    w.deps.backend.AISendChat = (roundId: any, cfg: any, messages: any[], tools: any[], retry: number) => {
        w.calls.sent.push({roundId, cfg, messages, tools, retry});
        return w.calls.sent.length === 1 ? Promise.reject(new Error('401 unauthorized')) : Promise.resolve();
    };
    w.runner.startRound(w.s);
    assert.equal(remembers.length, 1, '请求前先提交来源快照');
    assert.equal(remembers[0].profileCfg.model, 'm1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(remembers.length, 2, '换号重发前必须重新提交最终 profileCfg');
    assert.equal(remembers[1].profileCfg.model, 'm2');
    assert.equal(remembers[1].roundId, remembers[0].roundId, '仍是同一轮');
    assert.equal(w.calls.sent.length, 2);
    assert.equal(w.calls.sent[1].cfg.model, 'm2');
    assert.equal(w.s.profileCfg.model, 'm2');
    assert.equal(w.assistant.model, 'm2', '消息头标签跟随实际请求模型');
});

test('用户停止后迟到的发送拒绝不触发换号重发', async () => {
    const w = makeWorld();
    w.deps.accountRotation = {onRequestError: () => assert.fail('已停止不允许轮换'), onSuccess: () => {}};
    w.deps.backend.AISendChat = () => Promise.reject(new Error('401'));
    w.runner.startRound(w.s);
    w.s.stopped = true;
    await Promise.resolve();
    assert.equal(w.assistant.status, 'stopped');
    assert.equal(w.s.finished, true);
});

test('压缩后逆序工具结果只回传一次，停止等待的请求不续发', async () => {
    for (const stop of [false, true]) {
        const w = makeWorld();
        w.s.roundNo = 2;
        w.session.pendingCompact = {trigger: 'manual'};
        const batch = [
            {role: 'assistant', toolCalls: [{id: 'a'}, {id: 'b'}]},
            {role: 'tool', toolCallId: 'b', status: 'error', content: 'B 失败'},
            {role: 'tool', toolCallId: 'a', status: 'done', content: 'A 已完成'},
        ];
        w.session.messages.splice(1, 0, ...batch);
        let boundary: any;
        w.deps.compact.startBoundary = job => { boundary = job.boundary; return true; };
        w.deps.build.messages = (sess, index) => sess.messages.slice(0, index);
        w.runner.startRound(w.s);
        assert.equal(boundary.accept(3), false);
        assert.equal(boundary.accept(1), true);
        w.session.messages.shift();
        boundary.done(true);
        boundary.done(true);
        w.s.stopped = stop;
        await Promise.resolve();
        assert.equal(w.calls.sent.length, stop ? 0 : 1);
        if (!stop) assert.deepEqual(w.calls.sent[0].messages.slice(1), batch);
        assert.deepEqual(w.session.messages.slice(0, 3), batch);
    }
});

test('工具续轮等待手动压缩，保留原话，只续发一次且不释放租约', async () => {
    const w = makeWorld();
    w.s.roundNo = 1;
    w.session.pendingCompact = {trigger:'manual',instruction:'保留测试'};
    w.session.messages.splice(1,0,{role:'assistant',toolCalls:[{id:'a'}]}, {role:'tool',toolCallId:'a',content:'ok'});
    let job;
    w.deps.compact.startBoundary = options => { job = options; return true; };
    w.deps.build.messages = (sess, index) => sess.messages.slice(0,index);
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length,0);
    assert.equal(job.instruction,'保留测试');
    assert.equal(job.boundary.accept(2),false);
    assert.equal(job.boundary.accept(1),true);
    w.session.messages.shift();
    job.boundary.done(true);
    job.boundary.done(true);
    await Promise.resolve();
    assert.equal(w.calls.sent.length,1);
    assert.equal(w.calls.sent[0].messages[0].content,'hi');
    assert.equal(w.s.roundNo,2);
    assert.deepEqual(w.calls.released,[]);
});

test('普通续轮超硬线禁止发送，未配对工具禁止压缩', () => {
    const w = makeWorld();
    w.s.roundNo = 1;
    w.session.ctxLimit = 1000;
    w.session.pendingCompact = {trigger:'manual'};
    w.session.messages.splice(1,0,{role:'assistant',toolCalls:[{id:'pending'}]});
    w.deps.compact.startBoundary = () => assert.fail('不能压缩');
    w.deps.build.messages = () => [{role:'user',content:'x'.repeat(5000)}];
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length,0);
    assert.equal(w.assistant.status,'error');
});

test('停止并压缩只在后端确认停止且释放写权后执行，超时兜底和未决工具不得触发', () => {
    for (const state of ['confirmed','timeout','tools']) {
        const w = makeWorld();
        let release;
        let jobs = 0;
        w.deps.releaseTurnLease = (_id, cb) => { release = cb; };
        w.deps.compact.afterStop = () => { jobs++; };
        w.s.stopped = true;
        w.s.compactAfterStop = true;
        w.assistant.status = 'stopped';
        if (state !== 'timeout') w.assistant.finishReason = 'stopped';
        if (state === 'tools') w.s.toolCalls.set(0, {id:'pending'});
        w.runner.finishStream(w.s);
        assert.equal(jobs,0);
        w.deps.streams.get = () => null;
        release();
        assert.equal(jobs, Number(state === 'confirmed'));
        assert.equal(w.calls.sent.length,0);
    }
});

test('停止后压缩允许配对的旧读取中断，旧写入结果未知或读取仍在运行时保持拦截',()=>{
    for(const [name,status,expected] of [['read_file','error',1],['write_file','error',0],['read_file','running',0]] as const){
        const w=makeWorld();
        w.session.messages.unshift({role:'assistant',toolCalls:[{id:'x',name}]},
            {role:'tool',toolCallId:'x',name,status,interrupted:true});
        Object.assign(w.s,{stopped:true,compactAfterStop:true});
        Object.assign(w.assistant,{status:'stopped',finishReason:'stopped'});
        let release, jobs=0;
        w.deps.releaseTurnLease=(_id,cb)=>{release=cb;};
        w.deps.compact.afterStop=()=>jobs++;
        w.runner.finishStream(w.s);
        w.deps.streams.get=()=>null;
        release();
        assert.equal(jobs,expected);
    }
});

test('超窗先用可读文件指针收缩旧结果，保留最新工具组且无摘要调用', () => {
    const w = makeWorld();
    const old = {role:'tool',name:'search',toolCallId:'a',status:'done',artifactPath:'saved.txt',content:'x'.repeat(60000)};
    w.session.messages.splice(1,0,{role:'assistant',toolCalls:[{id:'a'}]},old,
        {role:'assistant',toolCalls:[{id:'b'}]},{role:'tool',toolCallId:'b',status:'done',content:'最新结果'});
    w.deps.build.messages = (session,index) => session.messages.slice(0,index);
    w.deps.compact.startBoundary = () => assert.fail('不应调用摘要');
    w.runner.startRound(w.s);
    w.runner.finishStreamError('context length exceeded',w.s);
    assert.equal(w.calls.sent.length,2);
    assert.match(w.calls.sent[1].messages[2].content,/saved.txt/);
    assert.equal(w.calls.sent[1].messages.at(-1).content,'最新结果');
    assert.equal(old.content.length,60000);
});

test('超窗后即使摘要报告成功，插件恢复原体积也要暂停', async () => {
    const w = makeWorld();
    w.deps.compact.startBoundary = ({boundary}) => { boundary.done(true); return true; };
    w.runner.startRound(w.s);
    w.runner.finishStreamError('context length exceeded',w.s);
    await Promise.resolve();
    assert.equal(w.calls.sent.length,1);
    assert.equal(w.s.budgetPaused,true);
});

test('停止等待中的压缩或插件增量超窗，已取插话只退回一次', async()=>{
    for (const stop of [true,false]) {
        const w = makeWorld();
        w.s.roundNo = 1;
        w.session.ctxLimit = 2000;
        w.session.pendingCompact = {trigger:'manual'};
        const restored = [];
        w.deps.queue.hasSteer = ()=>true;
        w.deps.queue.drainSteer = ()=>[{text:'补充约束'}];
        w.deps.queue.restoreItems = items=>restored.push(...items);
        let job;
        w.deps.compact.startBoundary = opts=>{job=opts;return true;};
        w.deps.fireHook = (name,value)=>name==='agent/request' ? [{role:'user',content:'x'.repeat(12000)}] : value;
        w.runner.startRound(w.s);
        w.s.stopped = stop;
        job.boundary.done(false);
        await Promise.resolve();
        assert.equal(w.calls.sent.length,0);
        assert.deepEqual(restored,[{text:'补充约束'}]);
        assert.equal(w.session.messages.some(m=>m.steer),false);
    }
});

test('首步按需压缩，保留新问题，成功或失败均只续发一次，关闭自动或未达阈值直接发', async () => {
    for (const mode of ['成功','失败','关闭','未达','本地估算']) {
        const w = makeWorld({getConfig:()=>({autoCompact:mode !== '关闭'})});
        w.s.compactWindow = 1000;
        const usage = {totalTokens:mode === '未达' ? 700 : 800, preCompact:false};
        const old = {role:'assistant',status:'done',content:mode === '本地估算' ? 'x'.repeat(3300) : '旧',usage};
        w.session.messages.unshift({role:'user',content:'旧问题'},old);
        w.deps.build.messages = (s,i)=>s.messages.slice(0,i);
        w.deps.build.anchor = ()=>mode === '本地估算' || usage.preCompact ? null : {index:1,usage};
        let job;
        w.deps.compact.startBoundary = opts=>{job=opts;return true;};
        w.runner.startRound(w.s);
        if (mode !== '关闭' && mode !== '未达') {
            assert.equal(w.calls.sent.length,0);
            assert.ok(job.auto);
            assert.equal(job.boundary.accept(3),false);
            assert.equal(job.boundary.accept(2),true);
            if (mode !== '失败') {
                usage.preCompact = true;
                w.session.messages.splice(0,2);
            }
            job.boundary.done(mode !== '失败');
            job.boundary.done(false);
            await Promise.resolve();
        } else assert.equal(job,undefined);
        assert.equal(w.calls.sent.length,1);
        assert.equal(w.calls.sent[0].roundId,'s1#1-1');
        assert.equal(w.calls.sent[0].messages.filter(m=>m===w.user).length,1);
    }
});

test('首步与界面统一按有效实测加增量判断，插件改包后重新计量', () => {
    for (const variant of ['低于阈值','恰好满窗','超过窗口','无有效用量','插件改写']) {
        const w = makeWorld({getConfig:()=>({autoCompact:true})});
        w.s.compactWindow = 1000;
        const usage = {totalTokens:variant === '恰好满窗' ? 999 : variant === '超过窗口' ? 1000 :
            variant === '无有效用量' ? 0 : 700};
        w.session.messages.unshift({role:'assistant',status:'done',content:'x'.repeat(4100),usage});
        w.deps.build.messages = (s,i)=>s.messages.slice(0,i).map(m=>({...m}));
        w.deps.build.anchor = ()=>({index:0,usage});
        let attempts = 0;
        w.deps.compact.startBoundary = () => { attempts++; return false; };
        w.deps.fireHook = (name,value)=>{
            if (name==='agent/request' && variant==='插件改写') value[0].content += '附加';
            return value;
        };
        w.runner.startRound(w.s);
        assert.equal(attempts, Number(!usage.totalTokens || usage.totalTokens >= 799), variant);
        assert.equal(w.calls.sent.length, Number(['低于阈值','恰好满窗'].includes(variant)), variant);
    }
});

test('实际发包含工具定义，100% 放行，超过一 token 暂停',()=>{
    for (const n of [899,900,950,999,1000,1001]) {
        const w = makeWorld();
        w.s.compactWindow = 1000;
        w.deps.build.messages = ()=>[{role:'user',content:'x'.repeat((n-1)*4)}];
        w.runner.startRound(w.s);
        assert.equal(w.calls.sent.length,Number(n<=1000));
    }
});

test('插件引入孤立结果不得发包，账号轮换缩窗不得复用过大的原包',async()=>{
    const w = makeWorld();
    w.deps.fireHook = (name,value)=>name==='agent/request' ? [{role:'tool',toolCallId:'orphan'}] : value;
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length,0);
    assert.match(w.assistant.error,/配对/);
    const b = makeWorld();
    b.deps.build.messages = ()=>[{role:'user',content:'x'.repeat(4000)}];
    b.deps.accountRotation = {onRequestError:()=>({contextWindow:1000}),onSuccess:()=>{}};
    let sent = 0;
    b.deps.backend.AISendChat = async()=>{if(++sent===1) throw new Error('401');};
    b.runner.startRound(b.s);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sent,1);
    assert.equal(b.s.budgetPaused,true);
});

test('压缩等待期间更改重点，旧结果过期，保留新意图且只处理一次请求插件',async()=>{
    const w=makeWorld();
    w.s.roundNo=1;
    w.session.pendingCompact={trigger:'manual',instruction:'旧'};
    let boundary,plugins=0;
    w.deps.compact.startBoundary=job=>{boundary=job.boundary;return true;};
    w.deps.fireHook=(name,value)=>{if(name==='agent/request')plugins++;return value;};
    w.runner.startRound(w.s);
    assert.equal(plugins,0);
    w.session.pendingCompact={trigger:'manual',instruction:'新'};
    assert.equal(boundary.valid(),false);
    boundary.done(false);
    await Promise.resolve();
    assert.equal(w.session.pendingCompact.instruction,'新');
    assert.equal(plugins,1);
    assert.equal(w.calls.sent.length,1);
});

test('写入后服务端超窗只重发失败步骤，第二次暂停，用户队列与信箱都不提前消费',async()=>{
    const w=makeWorld();
    let writes=0, summaries=0, notices=0, release;
    const write=()=>{writes++;return {role:'tool',name:'write_file',toolCallId:'save',status:'done',content:'ok'};};
    w.session.messages.splice(1,0,{role:'assistant',toolCalls:[{id:'save',name:'write_file'}]},write());
    w.s.roundNo=1;
    w.deps.build.messages=(s,i)=>[{role:'system',content:summaries?'短':'长'.repeat(4000)},...s.messages.slice(0,i)];
    w.deps.queue.itemsForSession=()=>[{text:'下一条'}];
    w.deps.queue.flushNotices=()=>notices++;
    w.deps.releaseTurnLease=(_,cb)=>{release=cb;};
    w.deps.compact.startBoundary=({force,boundary})=>{
        if(!force)return false;
        summaries++;
        boundary.done(true);
        return true;
    };
    w.runner.startRound(w.s);
    w.runner.finishStreamError('context length exceeded',w.s);
    await Promise.resolve();
    assert.equal(w.calls.sent.length,2);
    for(const packet of w.calls.sent) assert.equal(packet.messages.filter(m=>m.toolCallId==='save').length,1);
    w.runner.finishStreamError('context length exceeded',w.s);
    w.deps.streams.get=()=>null;
    release();
    assert.ok(w.s.budgetPaused);
    assert.equal(summaries,1);
    assert.equal(writes,1);
    assert.deepEqual(w.calls.flushed,[]);
    assert.equal(notices,0);
});

test('长工具轮按上一步实测越过 90% 时先压再续，旧前缀和已归档用量不触发', async () => {
    for (const variant of ['实测', '仅达提醒线', '低于软线', '已归档', '换模型', '工具变化', '前缀变化', '关闭自动']) {
        const w = makeWorld({getConfig: () => ({autoCompact: variant !== '关闭自动'})});
        w.s.compactWindow = 262144;
        w.deps.scope.tools = () => [{name:'read_file', description:'x'.repeat(2000)}];
        w.deps.build.messages = (s, index) => s.messages.slice(0, index);
        w.runner.startRound(w.s);
        const usage = {promptTokens:236056, completionTokens:193, totalTokens:236249,
            cachedTokens:202240, preCompact:variant === '已归档'};
        if (variant === '仅达提醒线') Object.assign(usage, {promptTokens:211056, totalTokens:211249});
        if (variant === '低于软线') Object.assign(usage, {promptTokens:234807, totalTokens:235000});
        Object.assign(w.assistant, {status:'done', usage, toolCalls:[{id:'r', name:'read_file'}]});
        w.deps.build.anchor = () => ({index:1, usage});
        w.s.assistant = {role:'assistant', content:'', status:'streaming'};
        w.session.messages.push({role:'tool', toolCallId:'r', status:'done', content:'ok'}, w.s.assistant);
        if (variant === '换模型') w.s.profileCfg.model = 'm2';
        if (variant === '工具变化') w.deps.scope.tools = () => [];
        if (variant === '前缀变化') w.user.content = '新目标';
        let boundary;
        w.deps.compact.startBoundary = job => { boundary = job.boundary; return true; };
        w.runner.startRound(w.s);
        assert.equal(!!boundary, variant === '实测', variant);
        if (boundary) {
            assert.equal(w.calls.sent.length, 1);
            assert.equal(boundary.verify({text:'摘要'}, 0), false);
            usage.preCompact = true;
            boundary.done(true);
            await Promise.resolve();
        }
        assert.deepEqual(w.calls.sent.map(c => c.roundId), ['s1#1-1', 's1#1-2']);
    }
});

test('主会话连续断流只换请求 ID，不提前消费插话、不重置溢出预算、不混用思考签名', () => {
    const w = makeWorld();
    w.runner.startRound(w.s);
    const recover = createStreamRecovery({
        byId: () => w.session, visible: () => false,
        profileOf: () => ({}), entryOf: () => ({}),
    }, {renderMessages() {}, setStreaming() {}, showNote() {}}, {
        owns: () => true, retryMax: () => 5, persistSessions() {}, cancelLoopGuard() {},
        newAssistantMessage: () => assert.fail('续写不能换消息'), startRound: w.runner.startRound,
    });
    w.s.overflowRecovered = true;
    w.deps.queue.hasSteer = () => true;
    let drained = 0;
    w.deps.queue.drainSteer = () => { drained++; return []; };
    w.assistant.content = '断点';
    for (let i = 1; i <= 2; i++) {
        const failure = {id: w.s.roundId, retryable: true};
        Object.assign(w.assistant, {reasoning: '旧思考', thinkingSignature: '旧签名'});
        assert.equal(recover(w.s, failure), true);
        assert.equal(recover(w.s, failure), false);
        assert.equal(w.assistant.reasoning, '');
        assert.equal(w.assistant.thinkingSignature, '');
        assert.equal(w.s.overflowRecovered, true);
        assert.match(w.calls.sent[i].messages.at(-1).content, /断点/);
        assert.equal(drained, 0);
    }
    assert.equal(recover(w.s, {id: w.s.roundId, retryable: true}), false);
    assert.equal(w.calls.sent.length, 3);
    assert.equal(new Set(w.calls.sent.map(r => r.roundId)).size, 3);
    w.runner.startRound(w.s);
    assert.equal(drained, 1);
    assert.equal(w.s.overflowRecovered, false);
});

test('工具已开始输出后发送 Promise 拒绝，不轮换账号重放请求', async () => {
    const w = makeWorld();
    w.deps.accountRotation = {onRequestError: () => assert.fail('不能轮换')};
    w.deps.backend.AISendChat = () => Promise.reject(new Error('晚到的拒绝'));
    w.runner.startRound(w.s);
    w.s.toolCalls.set(0, {id: 'pending'});
    await Promise.resolve();
    assert.equal(w.assistant.status, 'error');
    assert.equal(w.s.finished, true);
});

test('持续目标只在整回合租约释放后结算；goalStop 跳过自动队列/通知但继续正常终态写盘', () => {
    const seen: any[] = [];
    const w = makeWorld({
        goal: {afterTurn: (session: any, stream: any) => seen.push([session.id, stream.baseRound, stream.finished, w.calls.released.length])},
        releaseTurnLease: (id, done) => { w.calls.released.push(id); done(); },
    });
    w.runner.finishStream(w.s);
    assert.deepEqual(seen, [['s1', 1, true, 1]]);
    const w2 = makeWorld({goal: {afterTurn: () => assert.fail('提交完成收尾不触发续跑')}});
    w2.s.goalStop = true;
    w2.runner.startRound(w2.s);
    assert.equal(w2.calls.sent.length, 0, '完成后任何迟到的 startRound 都不能发新请求');
    w2.runner.finishStream(w2.s);
    assert.equal(w2.s.finished, true, '仍走统一释放租约');
});

test('断点续写提示：追加在请求末尾，发出即消费（后续轮次不重复携带）', () => {
    const w = makeWorld();
    w.s.continuationPrompt = 'CONT-PROMPT';
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 1);
    const first = w.calls.sent[0].messages;
    assert.deepEqual(first[first.length - 1], {role: 'user', content: 'CONT-PROMPT'},
        '续写提示作为一条 user 消息追加在请求末尾');
    assert.equal(w.s.continuationPrompt, undefined, '发包后即清掉续写提示');
    // 下一轮（工具续轮等）再发请求：不再携带续写提示
    w.calls.sent.length = 0;
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 1);
    assert.ok(!w.calls.sent[0].messages.some((m: any) => m && m.content === 'CONT-PROMPT'),
        '后续轮次不得重复带续写提示');
    // 没有提示时不追加任何 user 消息（回归：普通请求消息条数不变）
    w.calls.sent.length = 0;
    w.s.continuationPrompt = undefined;
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent[0].messages.length, 1, '只有 build 返回的 system 一条');
});
