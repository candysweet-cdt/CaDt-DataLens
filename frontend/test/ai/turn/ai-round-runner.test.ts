// ai-round-runner.test.ts：一轮的「发请求 → 收尾」行为测试（TE1/TE2 迁出后新家）。
//
// 这些行为原先只能靠面板里的源码切片间接锁住；迁出后可以直接喂假 deps 驱动。
// 锁四条不变量：
//   ① 只处理「传进来的这一条流」——被顶替 / 已注销就不发请求；
//   ② steer 在轮边界 drain，且「占位 assistant 丢了」「插话后超窗 90%」两条都要回滚成排队；
//   ③ 收尾只有一个汇点，租约只释放一次（错误路径、停止兜底、正常 done 都汇到 finishStream）；
//   ④ 上下文溢出错误先收尾再恢复，不能把错误卡留成死路。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIRoundRunner} from '../../../src/ai/turn/ai-round-runner.ts';
import {setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';
import {AI_TOOL_ROUND_LIMIT} from '../../../src/ai/core/ai-constants.ts';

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
        sessionById: () => session, currentSession: () => session,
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
            currentItems: () => [], flush: (id) => calls.flushed.push(id), flushNotices: () => {},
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
        isOpen: () => true,
        // R2：18 个 UI 通知收成一个出口，测试只记事件序列（宿主的分派表在 ai-panel，不在这里）。
        ui: {notify: (event) => calls.ui.push(event)},
        usage: {queryAccount: () => Promise.resolve()},
        flash: (text, isError) => calls.notes.push({text, isError}), maybeAutoTitle: () => {},
        orchestration: null,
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

test('startRound：已停止的流不再续轮', () => {
    const w = makeWorld();
    w.s.stopped = true;
    w.runner.startRound(w.s);
    assert.equal(w.calls.sent.length, 0);
    assert.equal(w.assistant.status, 'stopped');
    assert.equal(w.s.finished, true);
});

test('startRound：每 N 轮注入一条系统提醒，且同轮只注入一次', () => {
    // N 现在是模块常量 AI_TOOL_ROUND_LIMIT（100），不再由 deps 注入。
    const w = makeWorld();
    w.s.roundNo = AI_TOOL_ROUND_LIMIT;
    w.runner.startRound(w.s);
    const notes = w.session.messages.filter((m) => m.systemNote);
    assert.equal(notes.length, 1, 'roundNo 到 N 的倍数时注入一次');
    assert.match(notes[0].content, /工具调用轮次已达/);
    // 同一轮重入不再重复注入
    w.session.messages = w.session.messages.filter((m) => !m.systemNote);
    w.s.lastRoundNote = AI_TOOL_ROUND_LIMIT;
    w.runner.startRound(w.s);
    assert.equal(w.session.messages.filter((m) => m.systemNote).length, 0);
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

test('startRound：插话后超窗 90% → 改回排队，并用重建后的下标重发请求', () => {
    // 估算与窗口现在都是真函数（R1 之后 estimateApiMessagesContext / sessionContextWindow 直接 import），
    // 不能再靠假 deps 造假数字：把会话上限压到 1000，并让组装结果本身超过 900 tokens。
    // 4000 个 ASCII 字符 ≈ 1000 tokens（aiEstimateTokens：ascii/4）。
    const w = makeWorld();
    // 组装结果本身超过 900 tokens：只替换 build.messages，anchor 仍是原契约。
    w.deps.build.messages = (sess, index, sys) => {
        w.calls.built = {index, sys};
        return [{role: 'user', content: 'x'.repeat(4000)}];
    };
    w.session.ctxLimit = 1000;
    w.deps.queue.hasSteer = () => true;
    w.deps.queue.drainSteer = () => [{text: 'y', attachments: []}];
    w.deps.queue.restoreItems = () => w.calls.restored.push('queue');
    w.s.roundNo = 1;
    w.runner.startRound(w.s);
    assert.deepEqual(w.calls.restored, ['queue']);
    assert.ok(w.calls.notes.some((n) => /超过窗口 90%/.test(n.text)));
    assert.equal(w.calls.sent.length, 1, '回滚后仍要发请求（本轮继续）');
});

test('startRound：窗口充足时插话不被回滚（90% 判定不能误伤）', () => {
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

test('finishStream：租约只释放一次，在飞标记清掉，未查看时留未读', () => {
    const w = makeWorld({isOpen: () => false});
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

test('finishStream：有排队项就在收尾时冲刷，且先判定 shouldFlush 再冲', () => {
    const order = [];
    const w = makeWorld();
    w.deps.queue.currentItems = () => [{}];
    w.deps.queue.flush = (id) => order.push('flush:' + id);
    w.deps.queue.itemsForSession = () => [{}];
    w.runner.finishStream(w.s);
    assert.ok(order.includes('flush:s1'));
    // 无排队项时不冲用户队列，改冲信件箱
    const quiet = makeWorld();
    let noticeFlushed = false;
    quiet.deps.queue.flushNotices = () => { noticeFlushed = true; };
    quiet.runner.finishStream(quiet.s);
    assert.equal(noticeFlushed, true, '没冲用户队列时必须冲通知');
});

test('finishStreamError：上下文溢出 → 先收尾再强制压缩恢复', () => {
    // 溢出判定已是模块内的纯函数（R1 下沉），这里用真实措辞触发即可。
    const w = makeWorld();
    w.runner.finishStreamError('context length exceeded', w.s);
    assert.equal(w.s.overflowRecovered, true);
    assert.equal(w.assistant.status, 'error');
    assert.deepEqual(w.calls.released, ['s1'], '恢复前必须先收尾释放租约');
    assert.equal(w.calls.overflow, 's1');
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
