// ai-subagents.test.ts：子代理运行时的纯函数护栏（收件箱消费顺序 / 来源前缀 / 冷唤醒准入）。
// 闭包内的运行时（runSubRound、事件状态机）依赖 DOM 与网络，端到端行为靠手工回归清单；
// 这里锁住「改一处就会悄悄变味」的三条判定。
import test from 'node:test';
import {permitsDelegation} from '../../../src/core/conversation-policy.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createAISubagents, takeInboxBatch, inboxMessageText, canReviveRecord, isStaleRecord, subReadScopeOf, commandAuditSummary, subTreeOwned, subTreeIdsOf, resolveWaitTimeoutSec, resolveSubAgentRounds, pendingInboxCount, waitWakeText, waitTimeoutText, waitIdleBudgetText, waitIdleCharge, waitJobDoneText, waitJobTimeoutText, waitJobPreemptedText, markJobReported, jobReportedAlready, AI_INBOX_WAIT_IDLE_BUDGET_SEC, agentDescendsFrom, parentSessionIdOf, agentMessageBlocks, agentRecordBlocks, agentTranscriptBlocks, agentBlockSig, agvToolDefaultCollapsed, agentViewRuntimeText, agentToolArgBrief, parseTranscriptLines, shouldStopSubOnSessionStop, AI_INBOX_WAIT_MAX_SEC} from '../../../src/ai/agent/ai-subagents.ts';

// 源码静态守卫：const sub = { ... } 对象字面量求值期间，const sub 尚未初始化，
// 块内任何 `sub.` 自引用都会抛 TDZ（Cannot access 'sub' before initialization，
// 压缩后变量名形如 ur）。实测事故：agentCtx: createAgentScope({owner: sub.id})
// 让所有 spawn_agent 失败，纯函数测试与 tsc 都抓不到，只有打包运行才暴露。
// 修法：id 先落到局部常量（subId），字面量里引用它。本守卫锁住这个不变量。
test('startSubAgent：const sub 字面量块内不得自引用 sub.', () => {
    const srcPath = fileURLToPath(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    const start = src.indexOf('const sub:');
    assert.ok(start >= 0, '应能定位到 const sub 字面量');
    // 从 `{` 起做花括号配平，取出整个字面量块（忽略字符串/注释里的括号对本判定足够——
    // 该块内没有含裸花括号的字符串字面量；若将来加了，配平会提前结束，届时再收紧解析器）。
    const braceAt = src.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = braceAt; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) {end = i; break;}
        }
    }
    assert.ok(end > braceAt, '字面量块应闭合');
    const block = src.slice(braceAt, end + 1);
    assert.doesNotMatch(block, /\bsub\s*\./, 'sub 字面量块内出现 sub. 自引用会触发 TDZ，先用局部常量承载 id');
});

test('takeInboxBatch：插队（step）先于排队（turn），各自保持入队顺序', () => {
    const inbox = {
        step: [{text: '紧急 A'}, {text: '紧急 B'}],
        turn: [{text: '排队 1'}, {text: '排队 2'}],
        ask: null,
    };
    const batch = takeInboxBatch(inbox);
    assert.deepEqual(batch.map((item) => item.text), ['紧急 A', '紧急 B', '排队 1', '排队 2']);
    // 消费即清空：同一批不会被下一轮重复注入
    assert.equal(inbox.step.length, 0);
    assert.equal(inbox.turn.length, 0);
    assert.equal(takeInboxBatch(inbox).length, 0);
});

test('takeInboxBatch：空收件箱与缺字段都安全', () => {
    assert.deepEqual(takeInboxBatch(null), []);
    assert.deepEqual(takeInboxBatch({}), []);
    assert.deepEqual(takeInboxBatch({step: [{text: 'x'}]}).length, 1);
});

test('inboxMessageText：三方来源前缀可辨（用户 / 上级代理 / 下级回报）', () => {
    assert.equal(inboxMessageText({text: '补充线索'}), '［上级代理消息］ 补充线索');
    assert.equal(inboxMessageText({text: '插一句', from: 'user'}), '［用户插话］ 插一句');
    // 嵌套时父是子代理：不能用「主代理」字眼，否则第 3 层会认错来源
    assert.equal(inboxMessageText({text: '已完成', from: 'subagent'}), '［下级代理回报］ 已完成');
    assert.equal(inboxMessageText(null), '［上级代理消息］ ');
});

test('canReviveRecord：done 可续，失败/停止/已回收都拒绝', () => {
    assert.deepEqual(canReviveRecord(null), {ok: false, reason: 'missing'});
    assert.deepEqual(canReviveRecord({state: 'error', session: {}}), {ok: false, reason: 'terminated'});
    assert.deepEqual(canReviveRecord({state: 'stopped', session: {}}), {ok: false, reason: 'terminated'});
    assert.deepEqual(canReviveRecord({state: 'done', continuable: false, session: null}), {ok: false, reason: 'recycled'});
    assert.deepEqual(canReviveRecord({state: 'done', continuable: true, session: null}), {ok: false, reason: 'recycled'});
    assert.deepEqual(canReviveRecord({state: 'done', continuable: true, session: {id: 'sub-1'}}), {ok: true, reason: ''});
});

test('isStaleRecord：唤醒前的记录算陈旧，唤醒后落账的不算', () => {
    // wait_agent 用它挡住「冷唤醒后立刻拿到上一轮结论」的误报（实测缺陷）
    // cases 声明 any[]：每条用例是异构三元组，字面量推断会把 name / record / expected
    // 全并成联合类型，解构后无法当具体实参传。
    const cases: any[] = [
        ['无唤醒标记（普通终态记录）', {finishedAt: 1000}, false],
        ['空记录', null, false],
        ['唤醒晚于落账：陈旧', {revivedAt: 2000, finishedAt: 1000}, true],
        ['唤醒早于落账：新一轮已落账', {revivedAt: 1000, finishedAt: 2000}, false],
        // 同一毫秒按「已落账」处理：误判成陈旧会一直等到超时，代价更高
        ['同一毫秒：不算陈旧', {revivedAt: 1000, finishedAt: 1000}, false],
        ['缺 finishedAt 但有 revivedAt：陈旧', {revivedAt: 1000}, true],
        ['脏字符串按数字容错', {revivedAt: '2000', finishedAt: '1000'}, true],
    ];
    for (const [name, record, expected] of cases) {
        assert.equal(isStaleRecord(record), expected, name);
    }
});

// 子代理记录按任务树归属（wait_agent / agent_send / agent_stop / agent_compact 共用）：
// 别的会话的 agentId 不能被投递或停止。任一侧为空时放行（兼容旧记录）。
test('subTreeOwned：根会话不同拒绝，缺字段放行', () => {
    assert.equal(subTreeOwned('root-a', 'root-a'), true);
    assert.equal(subTreeOwned('root-a', 'root-b'), false, '别的会话的任务树一律拒绝');
    assert.equal(subTreeOwned('root-a', ''), true, '记录缺 rootSessionId（旧数据）放行');
    assert.equal(subTreeOwned('', 'root-b'), true, '调用方无会话（系统路径）放行');
    assert.equal(subTreeOwned(undefined, undefined), true);
});

test('subTreeIdsOf：按 parentSessionId 链展开整棵子树（含多级、不含根与兄弟）', () => {
    const subs = [
        {id: 'A', parentSessionId: 'main'},
        {id: 'A1', parentSessionId: 'A'},
        {id: 'A11', parentSessionId: 'A1'},
        {id: 'A111', parentSessionId: 'A11'},
        {id: 'A2', parentSessionId: 'A'},
        {id: 'B', parentSessionId: 'main'},
        {id: 'B1', parentSessionId: 'B'},
    ];
    assert.deepEqual(subTreeIdsOf(subs, 'A'), ['A1', 'A2', 'A11', 'A111']);
    assert.deepEqual(subTreeIdsOf(subs, 'A1'), ['A11', 'A111']);
    assert.deepEqual(subTreeIdsOf(subs, 'B'), ['B1']);
    assert.deepEqual(subTreeIdsOf(subs, 'main'), ['A', 'B', 'A1', 'A2', 'B1', 'A11', 'A111']);
    assert.deepEqual(subTreeIdsOf(subs, 'missing'), []);
    assert.deepEqual(subTreeIdsOf(null, 'A'), []);
    assert.deepEqual(subTreeIdsOf(subs, ''), []);
});

test('subTreeIdsOf：脏数据成环不死循环，非字符串 id 归一', () => {
    const cyclic = [
        {id: 'A', parentSessionId: 'B'},
        {id: 'B', parentSessionId: 'A'},
        {id: 'C', parentSessionId: 'A'},
    ];
    const ids = subTreeIdsOf(cyclic, 'A');
    assert.ok(ids.includes('C'));
    assert.ok(ids.length <= 2);
    assert.deepEqual(subTreeIdsOf([{id: 7, parentSessionId: 'A'}], 'A'), ['7']);
});

test('resolveWaitTimeoutSec：null / 空串 / false 不许变成「不限时」（会永久悬挂）', () => {
    // aiClampInt(null) 会给出 0，而 0 是不建 deadline 的「不限时」——工具调用会永不返回。
    assert.equal(resolveWaitTimeoutSec(null), 300, 'null 要回落默认，不能是 0');
    assert.equal(resolveWaitTimeoutSec(undefined), 300);
    assert.equal(resolveWaitTimeoutSec(''), 300, '空串同样不能当 0');
    assert.equal(resolveWaitTimeoutSec(false), 5, 'false=0 也要被抬到最短 5 秒，不能是不限时');
    assert.equal(resolveWaitTimeoutSec(0), 5, '显式 0 也抬到最短值：不再保留「不限时」');
    assert.equal(resolveWaitTimeoutSec(-30), 5);
    assert.equal(resolveWaitTimeoutSec('30'), 30, '数字字符串照常解析');
    assert.equal(AI_INBOX_WAIT_MAX_SEC, 1800, '上限常量应为 1800');
    assert.equal(resolveWaitTimeoutSec(9999), 1800, '上限钳到 AI_INBOX_WAIT_MAX_SEC（1800）');
    assert.equal(resolveWaitTimeoutSec('abc'), 300, '解析不了回落默认');
});

test('waitWakeText：按唤醒来源给不同的行动指令（排队不打扰等待，不会作为来源出现）', () => {
    // 插话：明确「无需结束本轮」——结束反而会把它降级成排队（fallbackSteerToQueue）
    const steer = waitWakeText('steer');
    assert.ok(steer.includes('插话'), '要点名来源是用户插话');
    assert.ok(steer.includes('无需结束本轮'), '插话不许指挥模型收轮');
    // 通知 / 子代理收件箱 / 无来源兜底：同一条通用文案（内容已随下一轮上下文注入）
    for (const source of ['notice', 'agent', '', undefined]) {
        const text = waitWakeText(source);
        assert.ok(text.includes('收件箱有新输入'), '通用文案要说明输入已在收件箱');
        assert.ok(text.includes('下一轮上下文注入'), '要说明注入时机');
        assert.ok(!text.includes('插话'), '通用文案不冒充插话');
    }
});

// B 档：唤醒带载荷后，bgjob 给定向文案（正文仍走轮边界折叠，这里只给摘要与动作）。
test('waitWakeText(source, detail)：bgjob 定向文案，其余事件带摘要后缀，绝不带正文', () => {
    const bg = waitWakeText('notice', {kind: 'bgjob', label: '后台命令 · bg-9', id: 'bg-9'});
    assert.ok(bg.includes('后台命令 · bg-9'), '要点名是哪个作业');
    assert.ok(bg.includes('check_command'), '给出读输出的入口');
    assert.ok(!bg.includes('收件箱有新输入'), 'bgjob 不再用通用文案');
    assert.ok(!bg.includes('ls -la'), '绝不带命令正文');

    const timer = waitWakeText('notice', {kind: 'timer', label: '计时器 · 5 分钟'});
    assert.ok(timer.includes('收件箱有新输入'), '其余事件仍是通用文案');
    assert.ok(timer.includes('（事件：计时器 · 5 分钟）'), '带事件摘要后缀');

    // detail 缺 label（结算 / 上级消息）：保持原样，不虚构后缀
    assert.equal(waitWakeText('notice', {kind: 'subagent'}), waitWakeText('notice'));
    assert.equal(waitWakeText('steer', {kind: 'steer'}), waitWakeText('steer'));
});

// 定向等待的三种文案（B 档）：已结束给退出码与下一步；超时交代「仍在跑、退出仍会通知」；
// 被第 0 档唤醒交代现场并给出「继续等」的写法（这类唤醒不写去重集合，见接线守卫）。
test('waitJobDoneText / waitJobTimeoutText / waitJobPreemptedText：定向等待文案合同', () => {
    const done = waitJobDoneText('bg-3', 0);
    assert.ok(done.includes('作业「bg-3」已结束'));
    assert.ok(done.includes('退出码 0'));
    assert.ok(done.includes('check_command'));
    assert.ok(waitJobDoneText('bg-3', undefined).includes('退出码 未知'), '拿不到退出码如实说未知');

    const timeout = waitJobTimeoutText('bg-3', 60);
    assert.ok(timeout.includes('等待作业「bg-3」超时（60s）'));
    assert.ok(timeout.includes('仍在运行'));
    assert.ok(timeout.includes("wait_agent(jobId='bg-3')"), '给出继续等的写法');
    assert.ok(timeout.includes('仍会收到完成通知'), '退出唤醒不受定向等待影响');

    assert.ok(waitJobPreemptedText('bg-3', 'steer').includes('用户插话'));
    assert.ok(waitJobPreemptedText('bg-3', 'agent').includes('上级代理消息'));
    assert.ok(waitJobPreemptedText('bg-3', 'notice', 'subagent-ask').includes('下级代理的提问'));
    const preempted = waitJobPreemptedText('bg-3', 'steer');
    assert.ok(preempted.includes('仍在运行'), '必须交代作业没结束');
    assert.ok(preempted.includes("wait_agent(jobId='bg-3')"), '给出继续等的写法');
});

// 定向等待的「本轮已报告」记账：与 reportedPending 同粒度（stream / owner），键是事件 id。
test('markJobReported / jobReportedAlready：同流多个作业各自记账，换流 / 换 owner 重置', () => {
    const store = new WeakMap();
    const key = {stream: 1};
    assert.equal(jobReportedAlready(store, key, 's1', 'bg-1'), false);
    markJobReported(store, key, 's1', 'bg-1');
    assert.equal(jobReportedAlready(store, key, 's1', 'bg-1'), true);
    assert.equal(jobReportedAlready(store, key, 's1', 'bg-2'), false, '同一流里可先后等多个作业');
    markJobReported(store, key, 's1', 'bg-2');
    assert.equal(jobReportedAlready(store, key, 's1', 'bg-2'), true);
    // 换 owner（防御性）与换流（新轮）都从头起账
    assert.equal(jobReportedAlready(store, key, 's2', 'bg-1'), false);
    assert.equal(jobReportedAlready(store, {stream: 2}, 's1', 'bg-1'), false);
    // 无流上下文：不记账、不报错
    markJobReported(store, null, 's1', 'bg-9');
    assert.equal(jobReportedAlready(store, null, 's1', 'bg-9'), false);
});

test('waitTimeoutText：有排队消息时在超时检查点提示，没有就保持原口径', () => {
    const base = waitTimeoutText(60, false);
    assert.ok(base.includes('等待超时（60s）'), '基础文案不变');
    assert.ok(!base.includes('排队'), '无排队消息不提示');

    const queued = waitTimeoutText(60, true);
    assert.ok(queued.startsWith(base), '提示追加在基础文案之后');
    assert.ok(queued.includes('排队的消息'), '要提示输入框有排队消息');
    assert.ok(queued.includes('结束本轮'), '给出出口：可结束本轮去接收');
    // 排队语义的核心约束：提示只能「建议」，不能像插话唤醒那样指挥（排队 = 不打扰）
    assert.ok(!queued.includes('立即结束'), '不许指挥模型立即收轮');
});

// A 档第三道防自旋（docs/unfinished-plans/ai-wait-event.md §3.1 第 3 条）：
// 本轮累计纯超时预算。预算只增不减——「wait → 任意工具 → wait」交替不得重置，
// 否则排队消息仍可被压满整个超时窗口。
test('waitIdleCharge：同键只增不减（交替工具不重置），换 owner 才重新起账', () => {
    const budget = new WeakMap();
    const key = {stream: 1};
    // 第一次纯超时 300s
    assert.equal(waitIdleCharge(budget, key, 's1', 300 * 1000), 300000);
    // 中间「执行了别的工具」不碰账本；第二次纯超时继续累加
    assert.equal(waitIdleCharge(budget, key, 's1', 300 * 1000), 600000);
    // 同键换 owner（理论上不该发生，防御性重置）：从头起账
    assert.equal(waitIdleCharge(budget, key, 's2', 1000), 1000);
    // 无 roundKey（无流上下文）：不计账、不报错
    assert.equal(waitIdleCharge(budget, null, 's1', 5000), 0);
    assert.equal(budget.get(null), undefined);
    // 脏耗时（负 / NaN / 字符串数字）不污染账本
    assert.equal(waitIdleCharge(budget, key, 's2', -50), 1000);
    assert.equal(waitIdleCharge(budget, key, 's2', 'abc'), 1000);
    assert.equal(waitIdleCharge(budget, key, 's2', '500'), 1500);
});

test('waitIdleBudgetText：强制收轮文案（收尾或结束本轮，不是「放弃」）', () => {
    const text = waitIdleBudgetText(900, AI_INBOX_WAIT_IDLE_BUDGET_SEC);
    assert.ok(text.includes('累计空等 900 秒'), '要点名已空等的时长');
    assert.ok(text.includes('上限 900 秒'), '要点名上限');
    assert.ok(text.includes('不要再等待'), '必须明确禁止继续等待');
    assert.ok(text.includes('结束本轮'), '出口是收轮，排队消息轮后送达');
    assert.ok(text.includes('排队消息'), '说明排队消息的送达时机');
    // 常量关系：预算必须允许一次最长等待、但不许叠加；且小于单次上限的一半以上
    assert.equal(AI_INBOX_WAIT_IDLE_BUDGET_SEC, 900);
    assert.ok(AI_INBOX_WAIT_IDLE_BUDGET_SEC < AI_INBOX_WAIT_MAX_SEC, '预算必须严于单次上限（否则永不触发）');
});

test('waitForInbox 接线：预算闸在 wait 之前、只在纯超时分支记账、账本无删除路径', () => {
    const srcPath = fileURLToPath(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    const start = src.indexOf('async function waitForInbox(');
    assert.ok(start >= 0, '应能定位 waitForInbox');
    const end = src.indexOf('\n    function agentTreeOf', start);
    assert.ok(end > start, '应能定位 waitForInbox 的结束边界');
    const body = src.slice(start, end);
    const gateAt = body.indexOf('waitIdleBudgetText(');
    const waitAt = body.indexOf('inboxWaiters.wait(');
    assert.ok(gateAt >= 0 && waitAt >= 0, '预算闸与原语调用都应存在');
    assert.ok(gateAt < waitAt, '预算耗尽必须在进入原语之前返回，不许白挂一次 300s');
    assert.match(body, /countNow === 0/, '有待消费输入时不拦（wait 会立即结算，不吞唤醒）');
    const chargeAt = body.indexOf('waitIdleCharge(');
    const timedOutAt = body.indexOf('result.timedOut');
    assert.ok(chargeAt > timedOutAt && timedOutAt >= 0, '只有纯超时返回才记账（提前唤醒那段不算空等）');
    // 账本只增不减：任何 delete / clear 都是「交替工具绕过预算」的后门
    assert.equal(/idleBudget\.(delete|clear)/.test(src), false, '预算账本不得有删除路径');
});

test('waitForInbox 定向等待接线：归属校验 / 定向 hasPending / accept 只认事件 id / 在跑分支不写去重', () => {
    const srcPath = fileURLToPath(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    const start = src.indexOf('async function waitForInbox(');
    assert.ok(start >= 0, '应能定位 waitForInbox');
    const end = src.indexOf('\n    function agentTreeOf', start);
    assert.ok(end > start, '应能定位 waitForInbox 的结束边界');
    const body = src.slice(start, end);
    // 归属校验与 check_command 同口径（bgEntry.rootSessionId vs rootSessionIdOf）
    assert.match(body, /bgJobs\.entryOf\(jobId\)/, '定向等待读内存作业表（不是 IPC 轮询）');
    assert.match(body, /entryRoot !== owner/, '别的任务树的作业不可等');
    // 定向 hasPending 与 accept
    assert.match(body, /hasPending: jobId \? jobEnded :/, '定向等待的 hasPending 换成「作业是否已结束」');
    assert.match(body, /accept: jobId \? /, 'accept 只给定向等待');
    assert.match(body, /r\.detail\.id === jobId/, '命中依据是事件 id（sourceId），不是 messageId');
    // 已结束分支在进入原语之前（落地即结算没有 source，通用文案会说假话）
    const endedAt = body.indexOf('if (jobId && jobEnded())');
    const waitAt = body.indexOf('inboxWaiters.wait(');
    assert.ok(endedAt >= 0 && endedAt < waitAt, '已结束的作业必须先走定向确认文案');
    // 被第 0 档唤醒且作业仍在跑：返回 preempted 文案，且此后不再写任何去重集合
    const preemptAt = body.indexOf('waitJobPreemptedText(');
    assert.ok(preemptAt > 0, '缺少「仍在跑」的唤醒分支');
    assert.equal(body.indexOf('markJobReported', preemptAt), -1,
        '在跑分支不写去重集合（否则下一次 wait_agent(jobId=…) 会被报「本轮已报告」，模型再也等不到它）');
});

test('pendingInboxCount：只数会被轮边界注入的 step+turn，ask 不算', () => {
    assert.equal(pendingInboxCount(null), 0);
    assert.equal(pendingInboxCount({}), 0);
    assert.equal(pendingInboxCount({inbox: {step: [], turn: []}}), 0);
    assert.equal(pendingInboxCount({inbox: {step: [{text: 'a'}], turn: [{text: 'b'}, {text: 'c'}]}}), 3);
    // ask 由 answerSubAsk 就地落定，不进队列；算进来会让 wait_agent 误报「有新输入」
    assert.equal(pendingInboxCount({inbox: {step: [], turn: [], ask: {askId: 'x'}}}), 0);
});

test('agentDescendsFrom：只能发给自己的下级（排除自身 / 兄弟 / 祖先）', () => {
    // 任务树：main → A1 → A1-1 → A1-1-1；A1 → A1-2；main → B1
    const parents = {'A1': 'main', 'A1-1': 'A1', 'A1-1-1': 'A1-1', 'A1-2': 'A1', 'B1': 'main'};
    const lookup = (id) => parents[id] || '';
    assert.equal(agentDescendsFrom('A1-1', 'A1', lookup), true, '直接下级');
    assert.equal(agentDescendsFrom('A1-1-1', 'A1', lookup), true, '隔代下级');
    assert.equal(agentDescendsFrom('A1', 'A1', lookup), false, '自身必须排除（旧实现的坑）');
    assert.equal(agentDescendsFrom('A1-2', 'A1-1', lookup), false, '兄弟不行');
    assert.equal(agentDescendsFrom('A1', 'A1-1', lookup), false, '祖先不行（防互等 / 乱喊话）');
    assert.equal(agentDescendsFrom('B1', 'A1', lookup), false, '别的根分支不行');
    assert.equal(agentDescendsFrom('gone', 'A1', lookup), false, '记录被回收一律当不是我的');
    assert.equal(agentDescendsFrom('A1-1', '', lookup), false, '没有祖先会话时不放行');
    assert.equal(agentDescendsFrom('A1-1', 'A1', null), false, '缺 lookup 保守返回 false');
    // 脏数据成环不能死循环
    const cyclic = (id) => (id === 'X' ? 'Y' : (id === 'Y' ? 'X' : ''));
    assert.equal(agentDescendsFrom('X', 'Z', cyclic), false);
});

test('parentSessionIdOf：运行态优先，终态记录兜底', () => {
    const live = new Map([['a', {parentSessionId: 'main'}]]);
    const records = new Map([['b', {parentSessionId: 'a'}]]);
    assert.equal(parentSessionIdOf('a', live, records), 'main');
    assert.equal(parentSessionIdOf('b', live, records), 'a', '运行态查不到时退回记录');
    assert.equal(parentSessionIdOf('c', live, records), '', '都没有时返回空串');
    assert.equal(parentSessionIdOf('a', null, null), '');
});

test('resolveSubAgentRounds：配置缺省 → 内置 200；单次缺省 → 配置值；不许把「没给」当 3 轮', () => {
    // 与 resolveWaitTimeoutSec 同一个坑：aiClampInt(null) 会算成 0 再钳到下限
    // 默认 50 → 200：多层审计里中间层 50 轮先饿死，孤儿结论没处投
    assert.equal(resolveSubAgentRounds(undefined, undefined), 200, '两者都缺省 = 内置默认');
    assert.equal(resolveSubAgentRounds(null, null), 200, 'null 要回落，不能变成 3');
    assert.equal(resolveSubAgentRounds('', ''), 200);
    assert.equal(resolveSubAgentRounds(undefined, 120), 120, '设置里的值生效');
    assert.equal(resolveSubAgentRounds(null, 120), 120, '单次没给就吃配置');
    assert.equal(resolveSubAgentRounds(30, 120), 30, '单次点名优先');
    assert.equal(resolveSubAgentRounds(1, 120), 3, '低于下限钳到 3');
    assert.equal(resolveSubAgentRounds(9999, 120), 200, '高于上限钳到 200');
    assert.equal(resolveSubAgentRounds(undefined, 9999), 200, '配置越界也钳');
    assert.equal(resolveSubAgentRounds(undefined, 1), 3, '配置低于下限钳到 3');
    assert.equal(resolveSubAgentRounds('80', 120), 80, '数字字符串照常解析');
    assert.equal(resolveSubAgentRounds('abc', 120), 120, '解析不了回落配置值');
    // 0 = 不限轮次：只有显式点名才生效（设置项仍收 3–200，默认派单不许变成无界）。
    assert.equal(resolveSubAgentRounds(0, 120), 0, '显式 0 = 不限轮次');
    assert.equal(resolveSubAgentRounds('0', 120), 0, '字符串 0 同样是不限');
    assert.equal(resolveSubAgentRounds(-5, 120), 3, '负数不是不限哨兵，按下限钳');
    assert.equal(resolveSubAgentRounds(undefined, 0), 3, '设置里的 0 不算不限（会被钳到下限）');
});

test('subReadScopeOf：读边界退化为纯字段——full 封顶 auto，其余继承，脏数据回 read', () => {
    // 完全权限下子代理也必须能读工作区外文件（auto 档 read 分支直接放行）——
    // 否则 spawn 出去做跨目录调研会被路径校验拦死（§0.3 第 3 条：读沿用 scope 链）
    assert.equal(subReadScopeOf('full'), 'auto');
    assert.equal(subReadScopeOf('auto'), 'auto');
    assert.equal(subReadScopeOf('edit'), 'edit');
    assert.equal(subReadScopeOf('read'), 'read');
    // 历史会话 / 缺字段 / 脏数据：退回只读，不意外放大读取范围
    assert.equal(subReadScopeOf(undefined), 'read');
    assert.equal(subReadScopeOf(''), 'read');
    assert.equal(subReadScopeOf('admin'), 'read');
});

// 子代理详情视图改成内容区标签页后，正文按「块 + 签名」增量渲染：块 key 决定复用，
// 签名决定重写。这两条错了就是「点开全空」或「图表每 300ms 重建」，所以单列护栏。

test('agentMessageBlocks：消息收敛成块，空白正文与未知角色不产生块', () => {
    const blocks = agentMessageBlocks([
        {role: 'user', content: '查出所有 TODO'},
        {role: 'assistant', content: '   '},   // 流式中间态：没有正文就不渲染
        {role: 'assistant', content: '  开始找  '},
        {role: 'tool', name: 'search_text', content: 'a.js:1', status: 'done'},
        {role: 'tool', name: 'read_file', content: '越界', status: 'error'},
        null,
    ]);
    assert.deepEqual(blocks.map((b) => b.kind), ['user', 'assistant', 'tool', 'tool']);
    assert.deepEqual(blocks.map((b) => b.key), ['m0', 'm2', 'm3', 'm4']);
    assert.equal(blocks[1].text, '开始找');   // 两端空白裁掉，避免纯空白抖动触发重渲染
    assert.equal(blocks[3].error, true);
    assert.deepEqual(agentMessageBlocks(null), []);
});

test('agentMessageBlocks：assistant 的 reasoning 单独成 think 块，排在正文前且 key 独立', () => {
    const blocks = agentMessageBlocks([
        {role: 'assistant', reasoning: '先查范围，再逐个读', content: '查完了，结构完好'},
        {role: 'assistant', reasoning: '   ', content: '   '}, // 空思考 + 空正文都不成块
    ]);
    assert.deepEqual(blocks.map((b) => b.kind), ['think', 'assistant']);
    assert.deepEqual(blocks.map((b) => b.key), ['r0', 'm0']);
    assert.equal(blocks[0].text, '先查范围，再逐个读');
    assert.equal(blocks[1].text, '查完了，结构完好');
    // 思考流式增长只改 r0 自己的签名，正文块 m0 不受影响（正文图表不重建）
    assert.notEqual(agentBlockSig(blocks[0], false), agentBlockSig({...blocks[0], text: blocks[0].text + ' 再核对'}, false));
});

test('agentTranscriptBlocks：转录只收 assistant / tool，下标即 key', () => {
    const blocks = agentTranscriptBlocks([
        {role: 'assistant', text: '过程 1', live: true},
        {role: 'tool', name: 'list_dir', text: 'a\nb'},
        null,
    ]);
    assert.deepEqual(blocks.map((b) => b.key), ['t0', 't1']);
    assert.equal(blocks[1].name, 'list_dir');
    assert.deepEqual(agentTranscriptBlocks(null), []);
});

// 收尾/唤醒必须共用同一套块（key 同为 m<i>）：换成「摘要 + 转录」会整段换模型，
// 节点全删重建 → 滚动位置被钳走、图表卡片销毁（实测缺陷）。
test('agentRecordBlocks：终态沿用消息块，摘要只在「不是最后一条正文」时补一张卡', () => {
    const messages = [
        {role: 'user', content: '查看 sample.json'},
        {role: 'assistant', content: '结论：结构完好'},
    ];
    const same = agentRecordBlocks(messages, ' 结论：结构完好 ');
    // 摘要就是最后一条 assistant 正文：不重复挂块（多一块会让收尾瞬间高度再抖一次）
    assert.deepEqual(same.map((b) => b.kind), ['user', 'assistant']);
    assert.deepEqual(same.map((b) => b.key), ['m0', 'm1']);
    // 摘要来自 note / 摘录：补一张 summary 卡，块仍在同一套 key 空间里追加
    const extra = agentRecordBlocks(messages, '（用户停止）仅完成一半');
    assert.deepEqual(extra.map((b) => b.kind), ['user', 'assistant', 'summary']);
    assert.deepEqual(extra.map((b) => b.key), ['m0', 'm1', 'summary']);
    assert.equal(extra[2].text, '（用户停止）仅完成一半');
    // 空摘要不挂卡；没有会话消息时也只有摘要卡
    assert.deepEqual(agentRecordBlocks(messages, '   ').map((b) => b.kind), ['user', 'assistant']);
    assert.deepEqual(agentRecordBlocks([], '只有摘要').map((b) => b.key), ['summary']);
    assert.deepEqual(agentRecordBlocks(null, ''), []);
});

test('agentBlockSig：正文追加即变，生成中与落定不同签名（占位→真实卡片）', () => {
    const base = {key: 'm1', kind: 'assistant', text: '```mermaid\ngraph TD;A-->B'};
    const grown = {...base, text: base.text + '\n```'};
    assert.notEqual(agentBlockSig(base, true), agentBlockSig(grown, true));
    // 同一份文本：流式（只占位）与落定（挂载卡片）必须不同，否则图永远停在占位
    assert.notEqual(agentBlockSig(base, true), agentBlockSig(base, false));
    // 类型与失败标记参与签名：同一文本切成工具行不能被复用
    assert.notEqual(agentBlockSig(base, false), agentBlockSig({...base, kind: 'tool'}, false));
    assert.notEqual(agentBlockSig({...base, kind: 'tool'}, false), agentBlockSig({...base, kind: 'tool', error: true}, false));
    // 只看尾部：长正文不会把签名字符串撑大
    const long = {kind: 'assistant', text: 'x'.repeat(5000) + 'TAIL'};
    assert.ok(agentBlockSig(long, false).length < 160);
});

test('agvToolDefaultCollapsed：长输出与噪声工具默认收起，短输出展开', () => {
    // 短输出的普通工具直接铺开
    assert.equal(agvToolDefaultCollapsed('read_file', 'a.js:1'), false);
    assert.equal(agvToolDefaultCollapsed('write_file', 'ok'), false);
    // 长输出默认收起（阈值 400）
    assert.equal(agvToolDefaultCollapsed('read_file', 'x'.repeat(400)), false, '正好 400 仍展开');
    assert.equal(agvToolDefaultCollapsed('read_file', 'x'.repeat(401)), true, '超过 400 收起');
    // 命令/搜索/列目录这类即使输出短也默认收起（多行噪声）
    for (const name of ['run_command', 'background_command', 'search_text', 'list_dir', 'glob', 'check_command']) {
        assert.equal(agvToolDefaultCollapsed(name, 'ok'), true, name + ' 应默认收起');
    }
    // 缺字段容错
    assert.equal(agvToolDefaultCollapsed(null, null), false);
    assert.equal(agvToolDefaultCollapsed(undefined, undefined), false);
});

test('agentViewRuntimeText：轮次 · 耗时 · token · 状态，缺字段跳过', () => {
    assert.equal(agentViewRuntimeText(null), '');
    assert.equal(agentViewRuntimeText({state: 'interrupted'}), '已中断');
    assert.equal(agentViewRuntimeText({state: 'running', rounds: 3, ms: 12500, tokens: 55800}),
        '轮次 3 · 13s · 55.8k tok · 运行中');
    assert.equal(agentViewRuntimeText({state: 'done', rounds: 0, ms: 0, tokens: 0}), '已完成', '零值跳过只留状态');
    assert.equal(agentViewRuntimeText({state: 'error'}), '失败');
    assert.equal(agentViewRuntimeText({rounds: 2}), '轮次 2', '无状态只留轮次');
    // ms 至少显示 1s（运行中不足 1 秒时不显示 0s）
    assert.equal(agentViewRuntimeText({state: 'running', ms: 100}), '1s · 运行中');
});

test('agentToolArgBrief：取点名到对象的字段，畸形 JSON 与空值返回空串', () => {
    // path 优先于更靠后的 name：工具行标题要能一眼看出「读了哪个文件」
    assert.equal(agentToolArgBrief('{"name":"x","path":"src/main.js"}'), 'src/main.js');
    assert.equal(agentToolArgBrief('{"query":"spawn_agent"}'), 'spawn_agent');
    // 多行参数压成一行（标题是单行文本）
    assert.equal(agentToolArgBrief('{"pattern":"a\\n  b"}'), 'a b');
    // 超长截断，避免把整段任务描述塞进标题
    assert.equal(agentToolArgBrief(JSON.stringify({task: 'x'.repeat(200)})).length, 61);
    assert.equal(agentToolArgBrief('not json'), '');
    assert.equal(agentToolArgBrief('{}'), '');
    assert.equal(agentToolArgBrief(''), '');
    assert.equal(agentToolArgBrief('{"path":"   "}'), '');
});

test('subScopeDowngrade 已随能力快照重构删除：防提权改由快照合成规则承担', () => {
    // 旧「sandbox 参数单向降档」机制删除（方案 §10.1）：沙箱 / 工具面 / 写边界改由
    // composeAgentCapabilities 在派单时合成（父档上限取交，见 agent-capabilities.test.ts）。
    // 这里钉住删除事实，防止旧降档函数回潮。
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    for (const gone of ['subScopeDowngrade', 'SUB_SCOPES', 'SCOPE_STRICTNESS', 'SUB_SANDBOX_MODE_BY_SCOPE']) {
        assert.ok(!src.includes(gone), '旧降档机制 ' + gone + ' 不应回归');
    }
});

test('commandAuditSummary：只记命令族与 cwd，不记正文/参数', () => {
    assert.equal(commandAuditSummary('read_file', {path: 'x'}), null);
    assert.deepEqual(commandAuditSummary('run_command', {command: 'go test ./...', cwd: 'D:/proj'}),
        {cmdFamily: 'go', cwd: 'D:/proj'});
    // 路径形式的命令族取末段、去扩展名
    assert.deepEqual(commandAuditSummary('run_command', {command: 'C:\\tools\\node.exe build.mjs'}),
        {cmdFamily: 'node'});
    // 管道/重定向只取第一段命令族，不记后面参数（防密钥泄露）
    assert.deepEqual(commandAuditSummary('background_command', {command: 'echo secret | curl -d $TOKEN'}),
        {cmdFamily: 'echo'});
    // 空命令返回 null
    assert.equal(commandAuditSummary('run_command', {command: '   '}), null);
});

// 磁盘转录的格式契约（写盘在 finalizeSubAgent，读回在 loadAgentTranscriptFromDisk）：
// 坏行跳过、空行忽略、缺字段归一成空串，绝不因为一行坏了整段记录消失。
test('精简转录保留定位字段且不复制工具正文和命令',()=>{
    const rows=['read_file','search_text','run_command'].map(name=>JSON.stringify({
        role:'tool',name,status:'error',arguments:JSON.stringify({path:'src/a.ts',startLine:3,endLine:8,query:'find',command:'private',content:'private'}),
    }));
    const [read,search,command]=parseTranscriptLines(rows.join('\n'));
    assert.deepEqual(JSON.parse(read.arguments),{path:'src/a.ts',startLine:3,endLine:8});
    assert.equal(read.status,'error');
    assert.deepEqual(JSON.parse(search.arguments),{path:'src/a.ts',query:'find'});
    assert.equal(command.arguments,undefined);
});

test('parseTranscriptLines：JSONL 解析，坏行跳过', () => {
    const text = [
        JSON.stringify({role: 'assistant', name: '', text: '开始'}),
        '',
        JSON.stringify({role: 'tool', name: 'read_file', text: '结果'}),
        'not-json',
        JSON.stringify({role: 'assistant'}),
    ].join('\n');
    const entries = parseTranscriptLines(text);
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[0], {role: 'assistant', name: '', text: '开始'});
    assert.deepEqual(entries[1], {role: 'tool', name: 'read_file', text: '结果'});
    assert.deepEqual(entries[2], {role: 'assistant', name: '', text: ''}, '缺字段归一成空串');
    assert.deepEqual(parseTranscriptLines(''), []);
    assert.deepEqual(parseTranscriptLines(null), []);
});

// 会话停止时对子代理的处置判定（停止按钮「仅停止主会话」的核心）：
// 归属口径 rootSessionId || parentSessionId，只停 running；keepBackground=true 保留 background。
test('shouldStopSubOnSessionStop：归属 / 运行态 / keepBackground 过滤', () => {
    const base = {rootSessionId: 'main', parentSessionId: 'main', state: 'running', mode: 'blocking'};
    // 默认（keepBackground 关）：归属且 running 一律停，不分模式
    assert.equal(shouldStopSubOnSessionStop(base, 'main', false), true);
    assert.equal(shouldStopSubOnSessionStop({...base, mode: 'background'}, 'main', false), true);
    // options 缺省：显式传 undefined（实现里 keepBackground === true 才生效，两者等价）
    assert.equal(shouldStopSubOnSessionStop({...base, mode: 'background'}, 'main', undefined), true, 'options 缺省时行为不变');
    // keepBackground=true：保留 background，停 blocking
    assert.equal(shouldStopSubOnSessionStop({...base, mode: 'background'}, 'main', true), false);
    assert.equal(shouldStopSubOnSessionStop({...base, mode: 'blocking'}, 'main', true), true);
    assert.equal(shouldStopSubOnSessionStop({...base, mode: undefined}, 'main', true), true, '模式缺失按 blocking 处理');
    // 归属不匹配：rootSessionId 优先，root 命中时即使 parent 不符也算本会话
    assert.equal(shouldStopSubOnSessionStop({...base, rootSessionId: 'main', parentSessionId: 'other'}, 'main', true), true);
    assert.equal(shouldStopSubOnSessionStop({rootSessionId: null, parentSessionId: 'other', state: 'running'}, 'main', false), false);
    // 非 running 一律不停（done / stopped / error 都不重复结算）
    for (const state of ['done', 'stopped', 'error', undefined]) {
        assert.equal(shouldStopSubOnSessionStop({...base, state}, 'main', false), false);
    }
    // 空值安全
    assert.equal(shouldStopSubOnSessionStop(null, 'main', false), false);
});

// S5a：后台作业四张表归 createAISubagents 自持（原由宿主闭包声明、经 ctx 传入）。
test('后台作业表交给同域兄弟模块：本文件不再持表，也不泄露 Map 活引用', () => {
    const raw = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    // 只判代码：模块里留了注释解释迁移沿革，按原文匹配会假红
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
        .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
    for (const key of ['bgJobIndex', 'bgJobLive', 'bgJobCursors', 'bgUpdateListeners']) {
        assert.equal(new RegExp('ctx\\.' + key + '\\b').test(src), false, key + ' 不应再从 ctx 注入');
    }
    // B25：四张表与写口整体迁进 agent/ai-bg-jobs.ts，本文件只构造并转发窄方法
    assert.doesNotMatch(src, /const bgJobIndex = new Map/, '作业表不许再在本文件声明（会变成第二张表）');
    assert.match(src, /import \{createAIBgJobs\} from '\.\/ai-bg-jobs\.ts';/);
    assert.match(src, /const bgJobs = createAIBgJobs\(\{/);
    // 宿主与工具工厂只经窄方法读写：四种 *Ref() 泄露口必须全部消失
    assert.doesNotMatch(src, /bgJobIndexRef|bgJobLiveRef|bgJobCursorsRef|bgUpdateListenersRef/,
        '还留着作业表活引用：宿主又能绕过写口直接改表');
    assert.match(src, /registerBgJob: bgJobs\.register,/);
    assert.match(src, /bgJobSessionIds: bgJobs\.sessionIds,/);
});

// 源码静态守卫：startSubAgent(ctx, input) 的形参 ctx 是**工具 ctx**（只有 session/toolMessage/stream），
// 会遮蔽工厂 deps 的 ctx。函数体内写 ctx.ui.xxx 就是「undefined 上读属性」，运行期直接崩——
// 2026-12-05 实机走查命中：spawn_agent 一律抛
// 「Cannot read properties of undefined (reading 'refreshToolWrap')」，纯函数测试与 tsc 全绿。
// 守法：ui 必须先 const ui = ctx.ui 落到工厂作用域，函数体只调 ui.xxx。
test('startSubAgent：工厂 ctx.ui 必须先解构，函数体内不得写 ctx.ui.', () => {
    const srcPath = fileURLToPath(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    assert.match(src, /const ui = ctx\.ui;/, '缺少 const ui = ctx.ui（工厂作用域解构）');
    // 注释里会提到这个陷阱本身（"ctx.ui.xxx"），比对前先剥掉行注释，否则守卫会被注释误伤。
    const codeOnly = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(codeOnly, /ctx\.ui\./,
        '发现 ctx.ui.xxx：startSubAgent(ctx, input) 的形参 ctx 会遮蔽工厂 ctx，运行期会崩，应改用 ui.xxx');
});

// 源码静态守卫：冷唤醒的代理一律按 background 结算。
// 2026-12-05 实机复现：blocking 派单 → 完成后 agent_send 唤醒 → 子代理跑完却零通知，
// 父代理的 wait_agent 一直等到超时，只能 agent_stop 收回结论。
// 成因两条互为前提：① 复活沿用 record.mode（blocking），② finalizeSubAgent 只给
// mode === 'background' 发结算通知——而那次 spawn_agent 的 await 早就返回了，
// 结论根本不可能再塞回工具结果。修法是复活即后台语义（mode + 系统提示词一起改）。
test('reviveSubAgent：冷唤醒一律按 background 结算，否则父代理收不到完成通知', () => {
    const srcPath = fileURLToPath(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    const start = src.indexOf('function reviveSubAgent(');
    const end = src.indexOf('// agent_send 执行体', start);
    assert.ok(start >= 0 && end > start, '应能截出 reviveSubAgent 的函数体');
    const revive = src.slice(start, end);
    assert.match(revive, /mode: 'background',/, '复活必须把 mode 置为 background（沿用 record.mode 会吞掉结算通知）');
    assert.doesNotMatch(revive, /mode: record\.mode/, '不许再沿用 record.mode');
    assert.match(revive, /subSystemPromptFor\(record\.depth, 'background'/,
        '系统提示词也要按 background 生成，否则措辞仍按「有人在阻塞等你」写');
    // 结算闸门仍在 background 内（阻塞模式的结论确实已作为工具结果交出）；
    // stopped 的 autoStop 例外是思考循环自停专用，不改变「复活必须后台」的前提。
    assert.match(src, /if \(sub\.mode === 'background' && \(state === 'done' \|\| state === 'error' \|\| \(state === 'stopped' && autoStop\)\)\) \{/,
        '结算通知仍只发给后台模式——所以复活必须是后台模式');
});

test('子代理工具续轮：进入工具执行前将本轮思考签名写入请求助手消息', () => {
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    const start = src.indexOf("case 'ai-done':", src.indexOf('function handleSubEvent('));
    const end = src.indexOf('runSubToolRound(sub, calls, argErrors)', start);
    assert.ok(start >= 0 && end > start);
    assert.match(src.slice(start, end), /s\.assistant\.thinkingSignature = payload\.thinkingSignature/);
});


import {configForModel, withOpencodeSessionHeader} from '../../../src/ai/core/ai-config-model.ts';
import {encodeAgentRun} from '../../../src/ai/agent/ai-agent-resume.ts';

function subCompactFixture() {
    const noop=()=>undefined;
    const sent:any[]=[];
    const deps:any={
        panel:{addEventListener:noop,querySelector:()=>null},ui:{refreshToolWrap:noop,renderSessionList:noop},
        getConfig:()=>({autoCompact:true}),getSessions:()=>[],agentViews:[],contextWindowOf:()=>32000,
        buildApiMessages:s=>s.messages,subAgentConfigFor:()=>({maxTokens:4096}),
        backend:{AISendChat:(id,cfg,messages)=>sent.push({id,cfg,messages})},
    };
    const api=createAISubagents(new Proxy(deps,{get:(obj,key)=>obj[key]??noop}));
    const group=(id:string,n:number)=>[{role:'assistant',toolCalls:[{id,name:'read_file',arguments:'{}'}]},
        {role:'tool',name:'read_file',status:'done',toolCallId:id,content:'a'.repeat(n*4)}];
    const messages:any[]=[{role:'user',content:'任务',from:'agent'},...group('old',18000),...group('new',9000)];
    const sub:any={id:'sub',key:'k',rootSessionId:'p',profile:{id:'local'},entry:{outputWindow:4096},name:'测试',
        session:{id:'sub',parentSessionId:'p',messages},flow:{profileCfg:{},systemPrompt:''}};
    return {sub,messages,api,sent};
}

test('六条消息的子代理可按 token 自动压缩，轮边界手动请求也会执行',()=>{
    for(const manual of [false,true]){
        const {sub,api,messages,sent}=subCompactFixture();
        sub.state='running';
        sub.flow.assistant={role:'assistant',status:'streaming',content:''};
        messages.push(sub.flow.assistant);
        api.subAgents.set(sub.id,sub);
        if(manual) assert.match(api.compactSubAgentByInput({agentId:sub.id},()=>true),/已请求/);
        assert.equal(api.maybeStartSubCompact(sub),true);
        assert.equal(sent.length,1);
        const job=api.subCompacts.get(sent[0].id);
        assert.equal(job.auto,!manual);
        assert.equal(job.planned.plan.cutoff,3);
        assert.equal(api.maybeStartSubCompact(sub),false);
    }
});

test('已完成的子代理可滚动压缩，保留旧摘要和最新工具组，重复请求只发一次',()=>{
    const {api,sub,messages,sent}=subCompactFixture();
    sub.state='done';
    sub.continuable=true;
    sub.session.summary={text:'上一次归档的必要约束'};
    api.subAgentRecords.set(sub.id,sub);
    const compact=()=>api.compactSubAgentByInput({agentId:sub.id},()=>true);
    assert.match(compact(),/已发起压缩/);
    assert.match(compact(),/合并/);
    assert.equal(sent.length,1);
    assert.match(sent[0].messages[1].content,/上一次归档的必要约束/);
    const job=api.subCompacts.get(sent[0].id);
    job.buffer='目标与硬约束\n确认前不执行\n已决与否决\n无\n已完成事实与证据\n已读\n未完成与下一步\n核实\n工作流状态\n待办';
    api.handleSubCompactEvent('ai-done',{id:job.id,naturalEnd:true,finishReason:'stop'},job);
    assert.deepEqual(sub.session.messages,messages.slice(3));
    assert.equal(sub.session.summary.prev.text,'上一次归档的必要约束');
    assert.match(compact(),/未发起/);
    assert.equal(sent.length,1);
});

test('子代理只有一个完整工具组、工具未配对或历史过小时不调用摘要模型',()=>{
    for(const kind of ['one','pending','small']){
        const {api,sub,messages,sent}=subCompactFixture();
        if(kind==='one') messages.splice(1,2);
        if(kind==='pending') messages.pop();
        if(kind==='small') messages.forEach(m=>{m.content='x';});
        assert.equal(api.startSubCompact(sub,{auto:false}),false,kind);
        assert.equal(sent.length,0);
    }
});

test('派单思考强度：同账号同条目继承独立快照，显式优先，切账号或模型回到默认', async () => {
    const noop = () => undefined;
    const profile = {id: 'a', provider: 'anthropic'};
    const entry = {id: 'm', model: 'claude'};
    for (const [accountId, modelId, reasoning, expected] of [
        ['a', 'm', undefined, 'high'],
        ['a', 'm', 'none', 'none'],
        ['b', 'm', undefined, undefined],
        ['a', 'other', undefined, undefined],
        ['b', 'other', 'low', 'low'],
    ] as const) {
        const parent = {id: 'parent', scope: 'read', workspace: 'D:/book', messages: [],
            reasoningOverride: {profileId: 'a', modelId: 'm', level: 'high'}};
        const deps: any = {
            panel: {addEventListener: noop, querySelector: () => null}, ui: {refreshToolWrap: noop, renderSessionList: noop},
            getConfig: () => ({}), getSessions: () => [], agentViews: [],
            profileOf: () => profile, entryOf: () => entry,
            subAgentModelTarget: () => accountId === 'a' && modelId === 'm' ? null
                : {account: {...profile, id: accountId}, entry: {...entry, id: modelId}},
            subAgentConfigFor: () => ({}), backend: {AISendChat: noop},
            newAssistantMessage: () => ({role: 'assistant', status: 'streaming', content: ''}),
            buildApiMessages: () => [{role: 'user', content: '验证'}],
        };
        const api = createAISubagents(new Proxy(deps, {get: (obj, key) => obj[key] ?? noop}));
        const {sub} = await api.startSubAgent({session: parent, toolMessage: {}, stream: {}}, {task: '验证', reasoning});
        assert.deepEqual(sub.session.reasoningOverride, expected ? {profileId: accountId, modelId, level: expected} : undefined);
        assert.notEqual(sub.session.reasoningOverride, parent.reasoningOverride);
        assert.equal(parent.reasoningOverride.level, 'high');
    }
});

test('普通子代理与冷恢复：固定模型与子会话头，逐次读取实际账号 WS 开关，禁止重放终帧', async () => {
    const noop = () => undefined;
    const entry = {id: 'picked', model: 'm'};
    const profile = {id: 'worker', provider: 'openai', baseURL: 'https://opencode.ai/zen/go/v1',
        preferWebSocket: true, models: [entry], privacy: {enabled: true, level: 'l2' as const}};
    const parent = {id: 'parent', scope: 'read', workspace: 'D:/book', messages: [], opencodeSessionId: 'parent-header'};
    const other = {...profile, id: 'other', preferWebSocket: false};
    const config = {retryMax: 2, profiles: [other, profile]};
    const sent: any[] = [];
    const deps: any = {
        panel: {addEventListener: noop, querySelector: () => null}, ui: {refreshToolWrap: noop, renderSessionList: noop},
        getConfig: () => config, getSessions: () => [], agentViews: [],
        profileOf: () => other, entryOf: () => entry,
        subAgentModelTarget: () => ({account: profile, entry}),
        subAgentConfigFor: (account, model, _target, session) => withOpencodeSessionHeader(configForModel(account, model), session || parent),
        backend: {AISendChat: (id, cfg, messages) => { sent.push({id, cfg, messages}); }},
        newAssistantMessage: () => ({role: 'assistant', status: 'streaming', content: ''}),
        buildApiMessages: () => [{role: 'user', content: '电话 13838385438'}],
    };
    const make = () => createAISubagents(new Proxy(deps, {get: (obj, key) => obj[key] ?? noop}));
    const api = make();
    const {sub} = await api.startSubAgent({session: parent, toolMessage: {}, stream: {}}, {task: '验证'});
    const header = sub.session.opencodeSessionId;
    assert.ok(header && header !== parent.opencodeSessionId);
    const verify = ({cfg, messages}) => {
        assert.equal(cfg.extraHeaders['x-opencode-session'], header);
        assert.equal(cfg.wsSessionId, sub.id);
        assert.equal(cfg.wsProfileId, 'worker');
        assert.equal(cfg.wsPurpose, 'subagent');
        assert.equal(cfg.preferWebSocket, true);
        assert.equal(cfg.accountId, '');
        assert.ok(!JSON.stringify(messages).includes('13838385438'));
    };
    verify(sent[0]);
    assert.equal(sub.flow.profileCfg.preferWebSocket, undefined, '压缩借用的配置必须无 WS 身份');
    const saved = encodeAgentRun(sub, 'running');
    config.profiles = [other, {...profile, preferWebSocket: false}];
    api.handleSubEvent('ai-error', {id: sent[0].id, retryable: true}, sub);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].cfg.preferWebSocket, undefined);
    assert.equal(sent[1].cfg.wsSessionId, undefined);
    sub.flow.assistant.content = '半截正文';
    api.handleSubEvent('ai-error', {id: sent[1].id, message: '禁止重放', retryable: true, noReplay: true}, sub);
    assert.equal(sub.state, 'error');
    assert.equal(sub.flow.assistant.content, '半截正文');
    assert.equal(sent.length, 2);
    config.profiles = [other, {...profile}];
    const restored = make();
    assert.equal(restored.restoreAgentRuns({...parent, agentRuns: [saved]}), 1);
    assert.equal(restored.resumeAgentRun(sub.id).ok, true);
    assert.equal(sent.length, 3);
    verify(sent[2]);
});

test('子代理工具轮：执行中迟到的终帧和断流错误都不重放工具，续发携带原结果', async () => {
    const noop = () => undefined;
    let count = 0, release!: (value: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const sent: any[] = [], facts: any[] = [];
    const deps: any = {
        panel: {addEventListener: noop, querySelector: () => null},
        getConfig: () => ({retryMax: 2}), getSessions: () => [], agentViews: [],
        backend: {
            AISendChat: (id, cfg, messages) => { sent.push({id, messages}); },
            AIUsageStatsRecord: payload => { facts.push(JSON.parse(payload)); },
        },
        executeTool: async () => { count++; return pending; },
        newAssistantMessage: () => ({role:'assistant',status:'streaming', content:''}),
        buildApiMessages: (session, index) => session.messages.slice(0, index),
    };
    const api = createAISubagents(new Proxy(deps, {get: (obj, key) => obj[key] ?? noop}));
    const id = 'agent#1-1', assistant = deps.newAssistantMessage();
    const sub: any = {
        id:'agent', key:'k', depth:1, state:'running', inbox:{step:[], turn:[]},
        session:{id:'agent', messages:[assistant]}, capabilities:{tools:{allow:['read_file']}},
        flow:{assistant, roundId:id, roundNo:1, baseRound:1, profileCfg:{}, toolCalls:new Map()},
    };
    const deliver = () => {
        api.handleSubEvent('ai-toolcall', {id,index:0,callId:'c',name:'read_file',argsDelta:'{}'},sub);
        api.handleSubEvent('ai-done', {id, finishReason: 'tool', thinkingSignature: 'sig', usage: {promptTokens: 42},
            statusCode: 200, transport: 'ws-full', connectionReuse: 'reused', sentBytes: 2048}, sub);
        api.handleSubEvent('ai-error', {id,retryable:true},sub);
    };
    deliver();
    deliver();
    assert.equal(count, 1);
    assert.equal(sent.length, 0);
    release('完成');
    await new Promise(resolve => setImmediate(resolve));
    deliver();
    assert.equal(count, 1);
    assert.equal(sent.length, 1);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].sessionId, sub.id);
    for (const item of [assistant, facts[0]]) {
        assert.equal(item.transport, 'ws-full');
        assert.equal(item.connectionReuse, 'reused');
        assert.equal(item.sentBytes, 2048);
    }
    assert.equal(sent[0].messages[0].thinkingSignature, 'sig');
    assert.equal(sent[0].messages[1].toolCallId, 'c');
    assert.equal(sent[0].messages[1].content, '完成');
});

test('派单按会话类型、派单快照与下一层深度共同决定', () => {
    assert.ok(permitsDelegation({}));
    assert.equal(permitsDelegation({mode:'chat'}),false);
    assert.equal(permitsDelegation({mode:'chat',workTools:true}),true);
    assert.equal(permitsDelegation({mode:'chat',workTools:true,parentSessionId:'root'}),false);
    assert.ok(permitsDelegation({sideOf:'main',sideChatMode:'work'}));
    assert.ok(!permitsDelegation({sideOf:'main',sideChatMode:'ask'}));
    const child = {parentSessionId:'side'};
    assert.ok(!permitsDelegation(child));
    assert.ok(!permitsDelegation(child,{canSpawn:false}));
    assert.ok(permitsDelegation(child,{canSpawn:true,maxDepth:3},1));
    assert.ok(!permitsDelegation(child,{canSpawn:true,maxDepth:3},2));
});
