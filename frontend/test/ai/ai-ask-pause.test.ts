// ai-ask-pause.test.ts：提问的暂停 / 超时 / 草稿 / 竞态**行为**测试。
//
// （B21）重写：原版靠源码切片在 ai-panel.ts 闭包里找 toggleAskPause / setupAskTimer /
// handleAskTimeout，这些函数已随状态一起搬进 state/ai-user-questions-service.ts
// （docs/finished-plans/ai-panel-after-b20.md 的 B21 验收要求「用可运行的服务断言替代失效切片」）。
// 现在能直接构造服务、喂假时钟，把「冻结剩余 / 重算 deadline / 超时合并草稿 / 只结算一次」
// 这些易断的契约钉在真正的实现上；只剩纯渲染与 CSS 仍用源码断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {askCountdownText} from '../../src/ai/panel/pure-imports.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';
import {
    AIUserQuestionsService,
    askTimeoutAction,
    normalizeAskAnswers,
} from '../../src/state/ai-user-questions-service.ts';

const root = new URL('../../', import.meta.url);
const panel = stripTypes(readFileSync(fileURLToPath(new URL('src/ai/ai-panel.ts', root)), 'utf8'));
const normSrc = readFileSync(fileURLToPath(new URL('src/ai/chat/ai-message-normalize.ts', root)), 'utf8');
const cards = readFileSync(fileURLToPath(new URL('src/ai/chat/ai-ask-cards.ts', root)), 'utf8');
const adapter = readFileSync(fileURLToPath(new URL('src/ai/approval/ai-user-questions.ts', root)), 'utf8');
const css = readAllStyles();

const fnBody = (src, startMark, endMark) => {
    const from = src.indexOf(startMark);
    assert.notEqual(from, -1, '缺少标记：' + startMark);
    const to = src.indexOf(endMark, from);
    assert.notEqual(to, -1, '缺少结束标记：' + endMark);
    return src.slice(from, to);
};

// ── 假时钟 ────────────────────────────────────────────────────────────────────
// 只实现服务用到的五个口。advance 按到期时间顺序触发 setTimeout（同一时刻按登记顺序），
// 与真实事件循环的「最早到期先跑」一致；interval 不随 advance 自动重排（本测试只关心 timer 结算，tick 只负责刷 DOM）。
function makeClock(start = 1_000_000) {
    let now = start;
    let seq = 0;
    const timeouts = new Map();
    const intervals = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms) {
            const id = ++seq;
            timeouts.set(id, {fn, at: now + Math.max(0, ms)});
            return id;
        },
        clearTimeout(id) { timeouts.delete(id); },
        setInterval(fn, ms) {
            const id = ++seq;
            intervals.set(id, {fn, ms});
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
        /** 推进时间并按到期顺序触发已排的 timeout。 */
        advance(ms) {
            const target = now + ms;
            let guard = 0;
            for (;;) {
                if (guard++ > 10000) throw new Error('advance 循环未收敛');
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
        pendingTimeouts: () => timeouts.size,
        pendingIntervals: () => intervals.size,
    };
}

const QUESTION = (id, options = [], extra = {}) => ({
    id,
    question: '问题 ' + id,
    options,
    multiSelect: false,
    allowCustom: true,
    ...extra,
});

function openRequest(service, clock, overrides: any = {}) {
    const questions = overrides.questions || [QUESTION('q1', [{label: 'A', recommended: true}, {label: 'B'}])];
    const outcomes = [];
    const promise = service.open({
        id: overrides.id || 'ask-1',
        sessionId: overrides.sessionId || 's1',
        questions,
        ask: {questions, state: 'pending', deadline: 0, paused: false, remainingMs: 0, answers: []},
        timeoutSec: overrides.timeoutSec === undefined ? 30 : overrides.timeoutSec,
        timeoutAction: overrides.timeoutAction || 'recommended',
        subject: {session: {id: overrides.sessionId || 's1'}, toolMessage: {}, key: overrides.id || 'ask-1'},
    }, {
        settle: (outcome, bulk) => {
            outcomes.push({outcome, bulk});
            return 'result:' + outcome.state;
        },
        flush: () => outcomes.push({flush: true}),
        tick: () => {},
        changed: () => {},
    });
    return {promise, outcomes, record: service.get(overrides.id || 'ask-1')};
}

// ── 暂停 / 继续（服务态） ─────────────────────────────────────────────────────

test('暂停：冻结剩余毫秒并清 timer/ticker；继续用剩余时间重算 deadline 并重启', async () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 30});
    assert.equal(clock.pendingTimeouts(), 1, '打开后应挂超时 timer');
    assert.equal(clock.pendingIntervals(), 1, '打开后应挂倒计时 ticker');

    clock.advance(10000); // 剩 20s
    service.togglePause(req.record);
    assert.equal(req.record.ask.paused, true, '暂停置位写进载荷');
    assert.equal(req.record.ask.remainingMs, 20000, '暂停冻结剩余时间');
    assert.equal(clock.pendingTimeouts(), 0, '暂停清 timer');
    assert.equal(clock.pendingIntervals(), 0, '暂停清 ticker');

    clock.advance(50000); // 暂停期间不结算
    assert.equal(req.outcomes.length, 0, '暂停中不应超时结算');

    service.togglePause(req.record);
    assert.equal(req.record.ask.paused, false, '继续清除暂停位');
    assert.equal(req.record.ask.deadline, clock.now() + 20000, '继续时按剩余时间重算 deadline');
    assert.equal(clock.pendingTimeouts(), 1, '继续重启 timer');
    assert.equal(clock.pendingIntervals(), 1, '继续重启 ticker');

    clock.advance(19999);
    assert.equal(req.outcomes.length, 0, '剩余时间没走完不应结算');
    clock.advance(1);
    assert.equal(req.outcomes.length, 1, '走完剩余时间后按时结算');
});

test('无 deadline（wait / 0 秒）不可暂停：不挂 timer，togglePause 是空操作', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 0});
    assert.equal(clock.pendingTimeouts(), 0, '0 秒不挂 timer');
    service.togglePause(req.record);
    assert.ok(!req.record.ask.paused, '无 deadline 不能进入暂停态');

    const waitReq = openRequest(service, clock, {id: 'ask-2', timeoutSec: 30, timeoutAction: 'wait'});
    assert.equal(clock.pendingTimeouts(), 0, 'wait 不挂 timer');
    service.togglePause(waitReq.record);
    assert.ok(!waitReq.record.ask.paused);
});

// ── 超时决策（服务态） ───────────────────────────────────────────────────────

test('推荐模式超时：已答的题保留用户答案，未答的才套推荐项', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {
        timeoutSec: 5,
        questions: [
            QUESTION('q1', [{label: 'A', recommended: true}, {label: 'B'}]),
            QUESTION('q2', [{label: 'X', recommended: true}, {label: 'Y'}]),
        ],
    });
    // 用户只答了第一题的自填项
    req.record.draft[0].custom = '自己写的答案';

    clock.advance(5000);
    assert.equal(req.outcomes.length, 1);
    const {outcome} = req.outcomes[0];
    assert.equal(outcome.state, 'timeout');
    assert.equal(outcome.source, 'timeout_recommended');
    assert.equal(outcome.answers[0].custom, '自己写的答案', '已答保留');
    assert.deepEqual(outcome.answers[1].selected, ['X'], '未答套推荐项');
});

test('推荐项为空时 recommended 退化为 ai_decide（只带已答部分）', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {
        timeoutSec: 5,
        questions: [QUESTION('q1', [{label: 'A'}, {label: 'B'}]), QUESTION('q2', [{label: 'C'}])],
    });
    req.record.draft[1].custom = '只答第二题';
    clock.advance(5000);
    const {outcome} = req.outcomes[0];
    assert.equal(outcome.source, 'timeout_ai', '无推荐项时退化为 ai_decide');
    assert.equal(outcome.answers.length, 1, '只交已答题');
    assert.equal(outcome.answers[0].id, 'q2');
    assert.equal(outcome.answers[0].custom, '只答第二题');

    assert.equal(askTimeoutAction({questions: req.record.questions, timeoutAction: 'recommended'}), 'ai_decide');
});

test('abort 模式超时：结算带 stop=true（由适配器停本轮）', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 3, timeoutAction: 'abort'});
    clock.advance(3000);
    const {outcome} = req.outcomes[0];
    assert.equal(outcome.state, 'timeout_abort');
    assert.equal(outcome.stop, true);
});

// ── 唯一终态 / 竞态 ─────────────────────────────────────────────────────────

test('提交与超时撞车只结算一次：resolve 只拿到第一次的结果', async () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 5});
    const ok = service.submit(req.record, [{selected: ['A'], custom: ''}]);
    assert.equal(ok, true);
    clock.advance(5000); // 迟到的超时 timer
    assert.equal(req.outcomes.length, 1, '第二次结算必须被终态闸拦住');
    assert.equal(req.outcomes[0].outcome.state, 'answered');
    assert.equal(await req.promise, 'result:answered');
});

test('空答案提交返回 false 且不结算（调用方负责提示）', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock);
    assert.equal(service.submit(req.record, [{selected: [], custom: '  '}]), false);
    assert.equal(req.outcomes.length, 0);
    assert.equal(service.hasPending('s1'), true, '未结算就还在途');
});

test('单选自填覆盖选项：custom 非空时清空 selected', () => {
    const normalized = normalizeAskAnswers(
        [QUESTION('q1', [{label: 'A'}, {label: 'B'}])],
        [{selected: ['A'], custom: '自定义'}],
    );
    assert.deepEqual(normalized[0].selected, []);
    assert.equal(normalized[0].custom, '自定义');
});

test('多选去重且只认已知选项标签', () => {
    const normalized = normalizeAskAnswers(
        [QUESTION('q1', [{label: 'A'}, {label: 'B'}], {multiSelect: true})],
        [{selected: ['A', 'A', '野生标签'], custom: ''}],
    );
    assert.deepEqual(normalized[0].selected, ['A']);
});

// ── 取消 / 会话隔离 ─────────────────────────────────────────────────────────

test('停止 A 不影响 B；cancelAll 逐条结算且只 flush 一次', async () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const a = openRequest(service, clock, {id: 'ask-a', sessionId: 'sA', timeoutSec: 0});
    const b = openRequest(service, clock, {id: 'ask-b', sessionId: 'sB', timeoutSec: 0});

    service.cancelSession('用户停止', 'sA');
    const settlesA = a.outcomes.filter((item) => item.outcome);
    assert.equal(settlesA.length, 1);
    assert.equal(settlesA[0].outcome.state, 'cancelled');
    assert.equal(settlesA[0].outcome.reason, '用户停止');
    assert.ok(a.outcomes.some((item) => item.flush), '取消后集中收尾一次');
    assert.equal(b.outcomes.length, 0, 'B 不受影响');
    assert.equal(service.hasPending('sB'), true);

    service.cancelAll('窗口关闭');
    const settlesB = b.outcomes.filter((item) => item.outcome);
    assert.equal(settlesB.length, 1, 'B 收到自己的取消');
    assert.ok(b.outcomes.some((item) => item.flush), '批末集中收尾');
    assert.equal(await b.promise, 'result:cancelled');
    await a.promise; // 已归还，不应挂住
});

test('forEachPendingSession 交出在途会话（LRU 保护名单）', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    openRequest(service, clock, {id: 'ask-a', sessionId: 'sA', timeoutSec: 0});
    openRequest(service, clock, {id: 'ask-b', sessionId: 'sB', timeoutSec: 0});
    const seen = [];
    service.forEachPendingSession((id) => seen.push(id));
    assert.deepEqual(seen.sort(), ['sA', 'sB']);
});

test('草稿是同一份活引用：两个视图读到一致内容；结算后释放', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 0});
    const viewA = service.draftOf(req.record);
    const viewB = service.draftOf(req.record);
    assert.equal(viewA, viewB, '两个视图拿到的必须是同一数组');
    viewA[0].custom = '共享草稿';
    assert.equal(viewB[0].custom, '共享草稿');

    service.skip(req.record);
    assert.equal(req.record.draft.length, 0, '结算后草稿释放');
    assert.equal(req.outcomes[0].outcome.state, 'skipped');
});

test('dispose 幂等：未结算请求按窗口关闭归还，重复调用不抛', async () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    const req = openRequest(service, clock, {timeoutSec: 30});
    service.dispose();
    assert.equal(req.outcomes.filter((item) => item.outcome).length, 1);
    assert.equal(await req.promise, 'result:cancelled');
    service.dispose();
    assert.equal(clock.pendingTimeouts(), 0, '释放后不残留 timer');
});

test('重复登记同一 id 直接报错（两次调用撞了同一个 toolCallId）', () => {
    const clock = makeClock();
    const service = new AIUserQuestionsService(clock);
    openRequest(service, clock, {id: 'dup', timeoutSec: 0});
    assert.throws(() => openRequest(service, clock, {id: 'dup', timeoutSec: 0}), /重复登记/);
});

// ── 载荷与渲染（源码断言，纯视图部分） ──────────────────────────────────────

test('倒计时文案：暂停时冻结在 remainingMs，显示「已暂停」', () => {
    const paused = askCountdownText({state: 'pending', paused: true, remainingMs: 65000, deadline: Date.now() + 999999});
    assert.match(paused, /已暂停 · 剩余 1:05/, '暂停时用 remainingMs 而非 wall clock');
});

test('不限时不显示倒计时文案：无 deadline 直接返回空，不再有「已忽略 N 秒」', () => {
    assert.equal(askCountdownText({state: 'pending'}), '', '无 deadline 返回空串');
    assert.equal(askCountdownText({state: 'done', deadline: Date.now() + 1000}), '', '非 pending 返回空串');
    assert.doesNotMatch(askCountdownText({state: 'pending', deadline: Date.now() + 5000}), /本次不限时|已忽略/, '不再渲染「已忽略 N 秒」提示');
    // 渲染层两处都按文案为空就不建节点
    const head = fnBody(cards, 'const countdownText = askCountdownText(ask);', '// 临时收起');
    assert.match(head, /if \(countdownText\)/, '展开态按文案判空');
});

test('ask 数据：初始化（适配器）与历史恢复（normalizeAsk）都带 paused / remainingMs', () => {
    const normalize = fnBody(normSrc, 'function normalizeAsk', 'function normalizeMessage');
    assert.match(normalize, /paused: !!raw\.paused/, '历史恢复 paused');
    assert.match(normalize, /remainingMs: Math\.max\(0, Number\(raw\.remainingMs\)/, '历史恢复 remainingMs');
    // 初始化载荷已随 runAskQuestion 搬进适配器
    const create = fnBody(adapter, 'const askPayload = {', 'const toolMessage = ctx.toolMessage;');
    assert.match(create, /paused: false/, '初始化 paused');
    assert.match(create, /remainingMs: 0/, '初始化 remainingMs');
});

test('提问卡渲染：展开态头部与收起态细条都挂暂停按钮，点击调 toggleAskPause', () => {
    assert.match(cards, /const toggleAskPause = ctx\.toggleAskPause;/, '解包 ctx');
    const btn = fnBody(cards, 'function askPauseButton(entry: any)', 'function askDraftFor(entry: any)');
    assert.match(btn, /ASK_PAUSE_SVG : ASK_PLAY_SVG|paused \? ASK_PLAY_SVG : ASK_PAUSE_SVG/, '按暂停态切图标');
    assert.match(btn, /toggleAskPause\(entry\)/, '点击调暂停切换');
    assert.match(btn, /e\.stopPropagation\(\)/, '阻止冒泡（收起态细条整块可点）');
    const calls = cards.match(/askPauseButton\(entry(?:: any)?\)/g) || [];
    assert.ok(calls.length >= 3, '至少定义 + 展开态 + 收起态三处出现');
});

test('收起态细条改 div + role=button，避免内嵌暂停按钮形成嵌套 button', () => {
    const bar = fnBody(cards, 'function renderAskCollapsedBar', 'return {askTakeoverKey');
    assert.match(bar, /createElement\('div'\)/, '细条用 div');
    assert.match(bar, /setAttribute\('role', 'button'\)/, '保留 button 语义');
    assert.match(bar, /tabIndex = 0/, '保留可聚焦');
});

test('CSS：暂停按钮样式存在且收起态不伸缩', () => {
    assert.match(css, /\.ai-ask-pause \{/, '暂停按钮基础样式');
    // P3c：收起态尺寸从字面 18px 上调到 --ctl-h-xs（20px，方案 §3.0 的 20×20 最小值）；
    // 契约仍在，只是换成令牌断言。
    assert.match(css, /\.ai-takeover-bar \.ai-ask-pause \{[^}]*width: var\(--ctl-h-xs\)/, '收起态尺寸');
});

test('快超时高亮：≤10 秒且未暂停时挂 urgent，暂停时移除', () => {
    assert.match(panel, /const ASK_URGENT_MS = 10000/, '高亮阈值常量');
    const update = fnBody(panel, 'function updateAskCountdown(entry)', 'function notifyAskRequested');
    assert.match(update, /leftMs <= ASK_URGENT_MS/, '按阈值判定');
    assert.match(update, /!ask\.paused/, '暂停不高亮');
    assert.match(update, /classList\.toggle\('urgent', urgent\)/, '切换 urgent 类');
    const urgent = fnBody(css, '.ai-ask-countdown.urgent {', '.ai-ask-result');
    assert.match(urgent, /color: var\(--red\)/, '变红');
    assert.match(urgent, /font-weight: 600/, '加粗');
    assert.doesNotMatch(urgent, /animation|@keyframes/, '不做闪烁动画（用户要求）');
});

test('收起态留白：composer 在收起态降 min-height', () => {
    assert.match(css, /\.ai-composer:has\(> \.ai-takeover > \.ai-takeover-bar\) \{[^}]*min-height: 0/,
        '收起态细条时输入框容器不再被 96px 撑高');
});

test('ask_user 问题数上限为 8：主面板与子代理提问解析两处同步', () => {
    const parse = fnBody(normSrc, 'function parseAskQuestions(input: any)', 'function normalizeAsk');
    assert.match(parse, /source\.slice\(0, 8\)/, '主面板解析上限 8');
    const subagents = readFileSync(fileURLToPath(new URL('src/ai/agent/ai-subagents.ts', root)), 'utf8');
    const subAsk = fnBody(subagents, 'function subAskQuestions(input: any)', 'function askAnswerText');
    assert.match(subAsk, /list\.slice\(0, 8\)/, '子代理提问解析上限同为 8');
});
