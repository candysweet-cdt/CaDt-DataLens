// ai-user-questions.test.ts —— 普通会话提问适配器的**真实入口**接线测试（B21 验收 2 的落地）。
//
// 走的是生产同一条链：plan-bundle 的 ask_user → deps.ask.user → 本适配器 → 窗口提问服务。
// 这里钉住适配器负责的那半：解析 / 本次超时设置 / 结果文案 / 消息写入 / 持久化与刷新 / 通知 /
// 按结算停流。状态机（暂停、超时合并草稿、唯一终态）由 ai-ask-pause.test.ts 直接测服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIUserQuestions} from '../../../src/ai/approval/ai-user-questions.ts';
import {createPlanToolHandlers} from '../../../src/ai/tools/bundles/plan-bundle.ts';
import {AIUserQuestionsService} from '../../../src/state/ai-user-questions-service.ts';

function makeClock(start = 2_000_000) {
    let now = start;
    let seq = 0;
    const timeouts = new Map();
    const intervals = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms) { const id = ++seq; timeouts.set(id, {fn, at: now + Math.max(0, ms)}); return id; },
        clearTimeout(id) { timeouts.delete(id); },
        setInterval(fn, ms) { const id = ++seq; intervals.set(id, {fn, ms}); return id; },
        clearInterval(id) { intervals.delete(id); },
        advance(ms) {
            const target = now + ms;
            for (let guard = 0; guard < 10000; guard += 1) {
                const due = [...timeouts.entries()]
                    .filter(([, item]) => item.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timeouts.delete(due[0]);
                now = due[1].at;
                due[1].fn();
            }
            now = target;
        },
    };
}

function harness(settings = {timeoutSec: 300, timeoutAction: 'recommended'}) {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const log = {
        persist: 0, refreshTool: 0, refreshOpen: 0, takeover: 0, list: 0,
        notify: 0, stop: 0, countdown: 0, flashed: [],
    };
    const facade = createAIUserQuestions({
        service,
        getAskSettings: () => settings,
        persistSessions: () => { log.persist += 1; },
        refreshTool: () => { log.refreshTool += 1; },
        refreshOpen: () => { log.refreshOpen += 1; },
        updateComposerTakeover: () => { log.takeover += 1; },
        renderSessionList: () => { log.list += 1; },
        notifyAsked: () => { log.notify += 1; },
        stopStream: () => { log.stop += 1; },
        updateCountdown: () => { log.countdown += 1; },
        // 非阻塞提问的两个口（ai-user-questions-async.test.ts 专测）：阻塞提问走不到，给空桩
        deliverAsyncAnswer: () => null,
        refreshSide: () => {},
        flash: (text) => { log.flashed.push(text); },
    });
    const session = {id: 's1', title: '会话'};
    const stream = {sessionId: 's1', stopped: false};
    // toolMessage 是适配器的可变载体（ask / status / content 都由它补写），桩只给最小形状，
    // 故整体断为 any。
    const ctx = () => ({session, toolMessage: {toolCallId: 'call-1', status: 'running', content: ''} as any, stream});
    return {clock, service, facade, log, session, ctx};
}

const oneQuestion = {questions: [{id: 'q1', question: '选哪个？', options: [{label: 'A'}, {label: 'B'}]}]};

test('ask：缺会话上下文 / 空问题都直接报错（不登记任何请求）', async () => {
    const {facade, service} = harness();
    await assert.rejects(() => facade.ask(oneQuestion, null), /缺少会话上下文/);
    await assert.rejects(() => facade.ask(oneQuestion, {session: {id: 's1'}}), /缺少会话上下文/);
    const ctx = {session: {id: 's1'}, toolMessage: {toolCallId: 'c1'}, stream: null};
    await assert.rejects(() => facade.ask({questions: []}, ctx), /至少需要一个有效问题/);
    await assert.rejects(() => facade.ask({questions: [{options: []}]}, ctx), /至少需要一个有效问题/);
    assert.equal(service.size, 0, '失败的调用不应留下在途请求');
});

test('ask：默认超时来自设置；工具可逐次覆盖；wait 记下被忽略的秒数', async () => {
    // 默认：300 秒 + recommended
    const a = harness();
    const ctxA = a.ctx();
    a.facade.ask(oneQuestion, ctxA);
    const askA = ctxA.toolMessage.ask;
    assert.equal(askA.timeoutSec, 300);
    assert.equal(askA.timeoutAction, 'recommended');
    assert.equal(askA.ignoredSec, 0);
    assert.ok(askA.deadline > 0, '有倒计时才写 deadline');
    assert.equal(ctxA.toolMessage.status, 'pending');
    assert.equal(ctxA.toolMessage.content, '等待用户回答…');
    assert.equal(a.log.notify, 1, '新请求发一次桌面通知');
    assert.equal(a.log.refreshOpen, 1);

    const inherited = harness({timeoutSec: 84, timeoutAction: 'abort'});
    const ctxDefault = inherited.ctx();
    inherited.facade.ask({...oneQuestion, timeoutSec: -1, timeoutAction: 'default'}, ctxDefault);
    assert.equal(ctxDefault.toolMessage.ask.timeoutSec, 84);
    assert.equal(ctxDefault.toolMessage.ask.timeoutAction, 'abort');

    // 逐次覆盖：0 秒 = 不限时
    const b = harness();
    const ctxB = b.ctx();
    b.facade.ask({...oneQuestion, timeoutSec: 0}, ctxB);
    assert.equal(ctxB.toolMessage.ask.timeoutSec, 0);
    assert.equal(ctxB.toolMessage.ask.deadline, 0);
    assert.equal(ctxB.toolMessage.ask.ignoredSec, 0);

    // wait：不挂计时器，但记住秒数
    const c = harness();
    const ctxC = c.ctx();
    c.facade.ask({...oneQuestion, timeoutSec: 45, timeoutAction: 'wait'}, ctxC);
    assert.equal(ctxC.toolMessage.ask.timeoutAction, 'wait');
    assert.equal(ctxC.toolMessage.ask.deadline, 0);
    assert.equal(ctxC.toolMessage.ask.ignoredSec, 45);
});

test('提交答案：写消息 + 落盘刷新，promise 与消息正文是同一段字符串', async () => {
    const {facade, log, ctx} = harness();
    const context = ctx();
    const promise = facade.ask(oneQuestion, context);
    const entry = facade.records().map((record) => facade.viewOf(record))[0];
    assert.equal(facade.submit(entry, [{selected: ['B'], custom: ''}]), true);

    const result = await promise;
    assert.match(result, /^用户回答：/);
    assert.match(result, /选择：B/);
    assert.equal(context.toolMessage.status, 'done');
    assert.equal(context.toolMessage.content, result, '消息正文与交还工具的结果必须一致');
    assert.equal(context.toolMessage.ask.state, 'answered');
    assert.equal(context.toolMessage.ask.source, 'user');
    assert.ok(context.toolMessage.ask.answeredAt > 0);
    assert.equal(log.persist, 2, '开请求一次 + 结算一次');
    assert.ok(log.refreshTool >= 1 && log.takeover >= 2 && log.list >= 2);
});

test('空答案提交：返回 false 且不结算（提示文案由面板的 submitAskAnswers 转发口负责）', async () => {
    const {facade, ctx} = harness();
    const context = ctx();
    const promise = facade.ask(oneQuestion, context);
    const entry = facade.viewOf(facade.records()[0]);
    assert.equal(facade.submit(entry, [{selected: [], custom: '   '}]), false);
    assert.equal(context.toolMessage.status, 'pending', '仍在等用户回答');
    assert.equal(facade.hasPending('s1'), true);

    // 收尾，避免 Promise 悬空
    facade.cancelAll('测试收尾');
    await promise;
});

test('跳过：交还「用户选择不回答」的文案，且不中断本轮', async () => {
    const {facade, ctx} = harness();
    const context = ctx();
    const promise = facade.ask(oneQuestion, context);
    facade.skip(facade.viewOf(facade.records()[0]));
    const result = await promise;
    assert.match(result, /用户跳过了提问/);
    assert.equal(context.toolMessage.ask.state, 'skipped');
    assert.equal(context.toolMessage.ask.answer, '', '跳过不产生答案摘要');
    assert.equal(context.stream.stopped, false, '跳过不停本轮');
});

test('取消：原因原样成为工具结果；abort 超时会停本轮', async () => {
    const a = harness();
    const ctxA = a.ctx();
    const promiseA = a.facade.ask(oneQuestion, ctxA);
    a.facade.cancelSession('用户停止了本轮', 's1');
    assert.equal(await promiseA, '用户停止了本轮');
    assert.equal(ctxA.toolMessage.content, '用户停止了本轮');
    assert.equal(ctxA.toolMessage.ask.state, 'cancelled');
    assert.equal(ctxA.toolMessage.ask.source, 'cancelled');

    const b = harness({timeoutSec: 5, timeoutAction: 'abort'});
    const ctxB = b.ctx();
    const promiseB = b.facade.ask(oneQuestion, ctxB);
    b.clock.advance(5000);
    const result = await promiseB;
    assert.match(result, /已停止本轮/);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ctxB.stream.stopped, true, '超时 abort 必须停本轮');
    assert.equal(b.log.stop, 1);
});

test('超时 ai_decide：没有答案时交还「请根据上下文自行决定」', async () => {
    const {facade, clock, ctx} = harness({timeoutSec: 3, timeoutAction: 'ai_decide'});
    const context = ctx();
    const promise = facade.ask(oneQuestion, context);
    clock.advance(3000);
    const result = await promise;
    assert.match(result, /请根据上下文自行决定每个问题的答案/);
    assert.equal(context.toolMessage.ask.source, 'timeout_ai');
});

test('真实入口：plan-bundle 的 ask_user 普通会话走本适配器，子代理走 sub 分支', async () => {
    const {facade, ctx, session} = harness({timeoutSec: 0, timeoutAction: 'wait'});
    const calls = {sub: 0, user: 0};
    const bundle = createPlanToolHandlers({
        session: {
            byId: () => null,
            current: () => session,
            persist: () => {},
            scopeOf: () => 'edit',
        },
        ask: {
            sub: async () => { calls.sub += 1; return '子代理结果'; },
            // ask(input, ctx) 是定参函数，展开 any[] 需先收成二元组（运行时仍是原样透传）
            user: async (...args) => { calls.user += 1; return facade.ask(...(args as [any, any])); },
            // ask_user_async 的两个口：本用例只走 ask_user，不该被调到
            userAsync: async () => { throw new Error('ask_user 不该走到 userAsync'); },
            cancelAsync: async () => { throw new Error('ask_user 不该走到 cancelAsync'); },
        },
        planMode: {set: () => true},
        view: {isOpen: () => true, renderMessages: () => {}},
        desktop: {
            mod: {}, release: () => ({}), inputGuard: async () => ({ok: true}),
            refreshAvailability: async () => ({}), availability: {},
        },
    });

    // 普通会话：ctx.agentDepth 缺省 → user 分支
    const userCtx = {...ctx(), agentDepth: undefined};
    const userPromise = bundle.ask_user(oneQuestion, userCtx);
    assert.equal(calls.user, 1);
    assert.equal(calls.sub, 0);
    facade.skip(facade.viewOf(facade.records()[0]));
    await userPromise;

    // 子代理：agentDepth > 0 且会话不在 sessions 表 → sub 分支（不弹用户卡片）
    const subResult = await bundle.ask_user(oneQuestion, {session: {id: 'sub-1'}, toolMessage: {toolCallId: 'x'}, agentDepth: 2});
    assert.equal(subResult, '子代理结果');
    assert.equal(calls.sub, 1);
    assert.equal(calls.user, 1, '子代理提问不落到用户适配器');
});
