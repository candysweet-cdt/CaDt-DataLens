// ai-agent-notices.test.ts：会话信箱（后台注入通道）的行为护栏。
// 覆盖：结算文案（done / error / stopped，含「投递层不截断」）、三态投递、
// 信箱深度与溢出策略（会话投递拒收 / 结算合并）、折叠成 user 消息、唤醒被拒后内容回填。
import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSettlementNotice, buildAskNotice, buildBgJobExitNotice, buildTerminalExitNotice, formatBgDuration, createAIAgentNotices, NOTICE_DEPTH_MAX, NOTICE_RETRY_DELAYS} from '../../../src/ai/agent/ai-agent-notices.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

test('完全权限子代理只提示用户，不向发起方信箱投递警告', () => {
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    const start = src.indexOf('toolMessage.agent.sandboxMode = sub.sandboxMode');
    const block = src.slice(start, src.indexOf('sub.flow = {', start));
    assert.match(block, /sub[.]sandboxMode === 'danger-full-access'[^}]*flash[(]/);
    assert.doesNotMatch(block, /deliverAgentNotice|startSessionTurn/);
    assert.doesNotMatch(src, /buildFullScopeWarning/);
});

test('同一退出事件只投一次，消费后不唤醒，其他任务及用户消息不受影响', () => {
    const h = makeHarness({busy: true});
    const send = (jobId: string) => h.notices.deliverAgentNotice(h.session, buildBgJobExitNotice({jobId, code: 0}));
    const first = send('bg-1');
    assert.equal(send('bg-1').messageId, first.messageId);
    assert.equal(h.notices.foldNotices('s1'), 1);
    h.setBusy(false);
    assert.equal(send('bg-1').woke, false);
    assert.equal(h.calls.turns.length, 0);
    h.setBusy(true);
    send('bg-2');
    for (let i = 0; i < 2; i++) h.notices.deliverAgentNotice(h.session, {kind: 'session-user', eventId: 'bg-2', content: '继续'});
    assert.equal(h.notices.foldNotices('s1'), 3);
    assert.deepEqual(h.session.messages[1].app.parts.map((p: any) => p.kind), ['bgjob', 'session-user', 'session-user']);
});

test('子代理不再向发起方派发轮次催促', () => {
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /warnSubRoundMilestone|buildRoundWarning/);
});

function makeHarness(overrides: any = {}) {
    const opts = overrides || {};
    const sessions = new Map();
    const calls = {turns: [], unread: [], notices: [], flashes: [], desktop: [], notified: [], notifyDetails: [], overBudget: []};
    // session 声明 any：桩只填本测试关心的 5 个字段，createAIAgentNotices 的 deps 要的是
    // 完整会话形状（createdAt / _recovered / scope … 30 余个），补齐是纯噪音。
    const session: any = {id: 's1', title: '会话一', messages: [], archivedAt: 0, ...(opts.sessionWorkspace ? {workspace: opts.sessionWorkspace} : {})};
    sessions.set('s1', session);
    let busy = !!opts.busy;
    // deps 桩是鸭类型子集，凑不齐完整 AIAgentNoticesDeps → 放宽调用点
    const notices = (createAIAgentNotices as any)({
        // 等待原语的假实现：这里只关心「入队后有没有按正确的 ownerId notify」——
        // key 写错（session.id → item.id）在端到端里完全看不见，只能在这里抓。
        // notifyDetails 同时记录唤醒载荷（kind / label / id），供定向等待的 sourceId 用例断言。
        inboxWaiters: {notify: (ownerId, source, detail) => {
            calls.notified.push(ownerId);
            calls.notifyDetails.push({ownerId, source, detail});
        }},
        sessionById: (id) => sessions.get(id) || null,
        streamOf: (id) => (opts.streamOf ? opts.streamOf(id) : (busy ? {sessionId: 's1'} : null)),
        compactOf: (id) => (opts.compactOf ? opts.compactOf(id) : null),
        canAutoStartTurn: opts.canAutoStartTurn || ((id) => {
            if (opts.compactStarting && id === 's1') return {ok: false, reason: 'busy'};
            if (opts.reloading) return {ok: false, reason: 'reloading'};
            if (opts.starting) return {ok: false, reason: 'starting'};
            if (opts.streamOf && opts.streamOf(id)) return {ok: false, reason: 'busy'};
            if (opts.compactOf && opts.compactOf(id)) return {ok: false, reason: 'busy'};
            return busy ? {ok: false, reason: 'busy'} : {ok: true, reason: ''};
        }),
        startSessionTurn: opts.startSessionTurn || ((s, text, options) => {
            calls.turns.push({sessionId: s.id, text, options});
            return opts.turnResult ? opts.turnResult : Promise.resolve({ok: true});
        }),
        currentSession: () => session,
        isOpen: () => false,
        // D 类收口：散回调已收进共享 ui: AIUiPort（见 core/ai-ui-port.ts），测试里按新形状传。
        // as any：这里只用到 renderMessages / renderSessionList，AIUiPort 其余 18 个回调
        // （renderMarkdown / renderDiffInto …）与本文件无关，补齐是噪音。
        ui: {renderMessages: () => {}, renderSessionList: () => {}} as any,
        setSessionUnread: (s, kind) => calls.unread.push({id: s.id, kind}),
        notifyDesktop: (o) => calls.desktop.push(o),
        flash: (text, isError) => calls.flashes.push({text, isError}),
        onOverBudget: (s) => {
            calls.overBudget.push(s.id);
            return opts.overBudgetResult !== false;
        },
        persistSessions: () => {},
        // 信箱增减钩子（头部「信箱」胶囊角标）：透传以便断言触发次数
        onChanged: () => { if (opts.onChanged) opts.onChanged(); },
        getPendingEdit: () => opts.pendingEdit || null,
        getSessions: () => (opts.sessions ? opts.sessions() : [session]),
        workspaceKeyOf: (target) => (opts.workspaceKey ? opts.workspaceKey(target) : 'ws'),
    });
    return {
        notices, session, sessions, calls,
        setBusy(value) { busy = value; },
    };
}

test('buildSettlementNotice：完成通知带固定前缀与完整结论（不截断）', () => {
    const long = '结论正文'.repeat(3000);
    const notice = buildSettlementNotice({name: '依赖调查', agentId: 'sub-1', state: 'done', summary: long});
    assert.equal(notice.kind, 'subagent');
    assert.equal(notice.label, '子代理通知 · 依赖调查');
    assert.ok(notice.content.startsWith('［子代理通知 · 依赖调查］'));
    assert.ok(notice.content.includes('id=sub-1'));
    // 投递层不截断：原 AI_SUB_SUMMARY_MAX（8000）已移除，长报告必须整段到达
    assert.ok(notice.content.includes(long), '长结论必须完整保留');
    assert.ok(notice.content.endsWith(long), '完成通知不追加操作指引');
});

test('buildSettlementNotice：失败与停止的文案各自成句', () => {
    const failed = buildSettlementNotice({name: '审查', agentId: 'sub-2', state: 'error', note: '断网'});
    assert.ok(failed.content.includes('已失败'));
    assert.ok(failed.content.includes('断网'));
    assert.ok(failed.content.startsWith('［子代理通知 · 审查］'));

    const stopped = buildSettlementNotice({name: '扫描', state: 'stopped', summary: '已读 3 个文件', unconsumed: 2});
    assert.ok(stopped.content.includes('已停止'));
    assert.ok(stopped.content.includes('已读 3 个文件'));
    assert.ok(stopped.content.includes('2 条未消费消息'));
});

test('buildSettlementNotice：循环自停必须带出原因，且不重复进度摘要', () => {
    const reason = '检测到思考循环，已自动停止';
    const notice = buildSettlementNotice({name: '扫描', agentId: 'sub-9', state: 'stopped', summary: reason, note: reason});
    assert.ok(notice.content.startsWith('［子代理通知 · 扫描］'), '首行前缀不动，归口径不变');
    assert.ok(notice.content.includes('停止原因：' + reason), '自停原因必须让发起方看到');
    assert.equal(notice.content.split('停止时的进度').length, 1, '摘要与原因同一句时不重复展示');
});

test('buildAskNotice：提问通知带 askId 与作答方式，问题与选项都在', () => {
    const notice = buildAskNotice({
        name: '依赖调查',
        agentId: 'sub-9',
        askId: 'call_12',
        questions: [
            {text: '要不要包含 devDependencies？', options: ['包含', '不包含']},
            {text: '目标是小程序还是网页？'},
        ],
    });
    assert.equal(notice.kind, 'subagent-ask');
    assert.equal(notice.label, '子代理提问 · 依赖调查');
    assert.ok(notice.content.startsWith('［子代理提问 · 依赖调查］'));
    assert.ok(notice.content.includes('askId=call_12'), 'askId 是回答的寻址依据');
    assert.ok(notice.content.includes('Q1：要不要包含 devDependencies？'));
    assert.ok(notice.content.includes('可选：包含 / 不包含'));
    assert.ok(notice.content.includes('Q2：目标是小程序还是网页？'));
    assert.ok(notice.content.includes("agent_send(agentId='sub-9'"), '要给出可直接照抄的作答形式');
});

test('投递：入队即 notify 等待方（ownerId 必须是会话 id，不是消息 id）', async () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '子代理通知 · A', content: '完成'});
    // notify 的 key 写错在端到端里完全看不见（wait_agent 只会白等到超时），这里必须锁死
    assert.deepEqual(h.calls.notified, ['s1'], '入队后按会话 id 唤醒');
    h.calls.notified.length = 0;

    // 合并分支（信箱已满 + 结算类只合并不丢弃）同样要 notify：内容变了模型该醒
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '通知 ' + i, content: '第 ' + i + ' 条'});
    }
    h.calls.notified.length = 0;
    const merged = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '通知 X', content: '溢出的一条'});
    assert.equal(merged.reason, 'merged');
    assert.deepEqual(h.calls.notified, ['s1'], '合并也算有新内容，必须唤醒');
});

// B 档：唤醒载荷带 kind / label 与事件身份 sourceId——定向等待 wait_agent(jobId=…) 靠它命中。
// 绝不能拿 messageId 顶替：messageId 是投递回执身份，合并路径下还会被换成目标项的 id。
test('投递：唤醒载荷带 sourceId（事件身份），合并路径用刚到达那条的 sourceId', () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'bgjob', label: '后台命令 · bg-7', content: '［后台命令 · bg-7］结束', sourceId: 'bg-7'});
    assert.deepEqual(h.calls.notifyDetails, [
        {ownerId: 's1', source: 'notice', detail: {kind: 'bgjob', label: '后台命令 · bg-7', id: 'bg-7'}},
    ]);

    // 没有 sourceId 的通知（结算 / 提问 / 会话投递）：载荷只有 kind / label，id 缺省
    h.calls.notifyDetails.length = 0;
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '子代理通知 · B', content: '完成'});
    assert.deepEqual(h.calls.notifyDetails, [
        {ownerId: 's1', source: 'notice', detail: {kind: 'subagent', label: '子代理通知 · B', id: undefined}},
    ]);

    // 合并路径：载荷里的 id 必须是**刚到达那条**的 sourceId，不是被并入目标项的
    const h2 = makeHarness({busy: true});
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        h2.notices.deliverAgentNotice(h2.session, {kind: 'bgjob', label: '后台命令 · bg-old', content: '旧 ' + i, sourceId: 'bg-old'});
    }
    h2.calls.notifyDetails.length = 0;
    const merged = h2.notices.deliverAgentNotice(h2.session, {kind: 'bgjob', label: '后台命令 · bg-new', content: '新的退出', sourceId: 'bg-new'});
    assert.equal(merged.reason, 'merged');
    assert.equal(h2.calls.notifyDetails.length, 1);
    assert.equal(h2.calls.notifyDetails[0].detail.id, 'bg-new', '合并后仍是新事件的 id');
});

test('buildBgJobExitNotice / buildTerminalExitNotice：builder 自带事件身份 sourceId', () => {
    assert.equal(buildBgJobExitNotice({jobId: 'bg-3', command: 'ls'}).sourceId, 'bg-3');
    assert.equal(buildTerminalExitNotice({termId: 'term-2'}).sourceId, 'term-2');
    // 其它通知 builder 不宣告事件身份（缺省 undefined → 投递层不写 id，定向等待不会误命中）
    assert.equal((buildSettlementNotice({name: 'x'}) as any).sourceId, undefined);
    assert.equal((buildAskNotice({name: 'x', askId: 'a1', questions: []}) as any).sourceId, undefined);
});

test('投递：空闲会话立刻唤醒，忙则排队', async () => {
    const h = makeHarness();
    const r = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '子代理通知 · A', content: '［子代理通知 · A］完成'});
    assert.equal(r.ok, true);
    assert.equal(r.woke, true);
    await Promise.resolve();
    assert.equal(h.calls.turns.length, 1);
    assert.ok(h.calls.turns[0].text.includes('［子代理通知 · A］'));
    // 后台注入恒不读 pendingEdit、不截断历史
    assert.equal(h.calls.turns[0].options.allowPendingEdit, false);
    assert.equal(h.calls.turns[0].options.truncateAt, null);

    const h2 = makeHarness({busy: true});
    const r2 = h2.notices.deliverAgentNotice(h2.session, {kind: 'subagent', label: 'x', content: '正文'});
    assert.equal(r2.ok, true);
    assert.equal(r2.reason, 'queued');
    assert.equal(h2.calls.turns.length, 0);
    assert.equal(h2.notices.pendingCount('s1'), 1);
});

test('投递：归档会话拒绝、空正文拒绝、编辑态延后不唤醒', () => {
    const h = makeHarness();
    const archived = {...h.session, archivedAt: 123};
    assert.equal(h.notices.deliverAgentNotice(archived, {kind: 'subagent', content: 'x'}).reason, 'archived');
    assert.equal(h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '   '}).reason, 'empty');

    const editing = makeHarness({pendingEdit: {index: 2, sessionId: 's1'}});
    const r = editing.notices.deliverAgentNotice(editing.session, {kind: 'subagent', content: '正文'});
    assert.equal(r.reason, 'deferred');
    assert.equal(editing.calls.turns.length, 0, '用户正在编辑重发时不唤醒');
    assert.equal(editing.notices.pendingCount('s1'), 1);
});

test('信箱深度：会话投递满即拒收，结算类只合并不丢弃', () => {
    const h = makeHarness({busy: true});
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        const r = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '第 ' + i + ' 条'});
        assert.equal(r.ok, true);
    }
    assert.equal(h.notices.pendingCount('s1'), NOTICE_DEPTH_MAX);

    // 会话间投递：满了给回执，发送方可丢
    const rejected = h.notices.deliverAgentNotice(h.session, {kind: 'session', content: '来自别的会话'});
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'full');

    // 结算通知：只合并不丢弃（丢了无法再生）
    const merged = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '另一个子代理完成'});
    assert.equal(merged.ok, true);
    assert.equal(merged.reason, 'merged');
    assert.equal(h.notices.pendingCount('s1'), NOTICE_DEPTH_MAX, '合并后深度不增长');
});

test('折叠：工具轮边界把通知折成一条 user 消息并清空队列', () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '子代理通知 · A', content: '甲'});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', label: '子代理通知 · B', content: '乙'});
    assert.equal(h.notices.pendingCount('s1'), 2);
    const folded = h.notices.foldNotices('s1');
    assert.equal(folded, 2);
    assert.equal(h.notices.pendingCount('s1'), 0);
    assert.equal(h.session.messages.length, 1);
    const msg = h.session.messages[0];
    assert.equal(msg.role, 'user');
    assert.equal(msg.notice, true);
    assert.ok(msg.content.includes('甲') && msg.content.includes('乙'));
    // 多条合并时 app 元数据退化为「后台通知 · N 条」，卡片仍能归类
    assert.equal(msg.app.kind, 'subagent');
    assert.ok(msg.app.label.includes('2 条'));
});

test('折叠：单次消费上限内多条合并，超出部分留在信箱', () => {
    const h = makeHarness({busy: true});
    for (let i = 0; i < 8; i++) h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'n' + i});
    const folded = h.notices.foldNotices('s1');
    assert.equal(folded, 5, '单边界最多 5 条');
    assert.equal(h.notices.pendingCount('s1'), 3);
});

test('唤醒被拒：内容退回信箱最前并打未读，不静默丢弃', async () => {
    const h = makeHarness({turnResult: Promise.resolve({ok: false, reason: 'over_budget'}), overBudgetResult: false});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '要送达的通知'});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.notices.pendingCount('s1'), 1, '被拒后内容必须回填');
    assert.equal(h.calls.unread.length, 1);
    assert.equal(h.calls.unread[0].kind, 'done');
    assert.ok(h.calls.desktop.length >= 1);
    assert.ok(h.calls.flashes.some((f) => f.isError));
});

test('flushNotices：忙时只排队不唤醒，空闲时唤醒', () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'x'});
    assert.equal(h.notices.flushNotices('s1').reason, 'busy');
    assert.equal(h.calls.turns.length, 0);
    h.setBusy(false);
    assert.equal(h.notices.flushNotices('s1').woke, true);
});

// 压缩准备必须算忙，且只阻塞正在准备压缩的目标会话；其他工作区会话不能被串扰。
test('压缩准备窗口必须算忙，否则会误唤醒再被拒', async () => {
    // 模拟：本会话没有 stream / compact，但正在准备压缩
    const h = makeHarness({
        compactStarting: true,          // 见下面 harness 支持
        turnResult: Promise.resolve({ok: false, reason: 'busy'}),  // 起轮内核会拒
    });
    const receipt = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '压缩期间到达的通知'});
    // 关键：不能进 wakeWith。inclusion 正确时应直接排队返回 queued
    assert.equal(receipt.reason, 'queued', '压缩准备窗口必须按忙排队，不能尝试唤醒');
    assert.equal(h.calls.turns.length, 0, '不该调用 startSessionTurn（必然被拒）');
    // flushNotices 同口径
    assert.equal(h.notices.flushNotices('s1').reason, 'busy', 'flushNotices 也必须认 compactStarting');
});

test('wakeWith 拿到 busy 不报错（消息已退回队列，等下一边界）', async () => {
    // 竞态场景：isSessionBusy 判定时空闲，但在 startSessionTurn 之前流起来了
    const h = makeHarness({turnResult: Promise.resolve({ok: false, reason: 'busy'})});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '竞态通知'});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // 内容退回队列（不丢）
    assert.equal(h.notices.pendingCount('s1'), 1, 'busy 被拒后内容必须回填队列');
    // 但不该弹「投递失败」系统通知——busy 是预期状态，报了会让用户以为消息丢了
    assert.equal(h.calls.desktop.length, 0, 'busy 不该触发「AI 后台通知投递失败」通知');
    assert.equal(h.calls.flashes.filter((f) => f.isError).length, 0, 'busy 不该 flash 报错');
});

// 同步抛错也必须被状态机接住：内容回填、inFlight 清理、重试继续，不把异常甩给发送方。
test('startSessionTurn 同步抛错：内容回填且下一次尝试能成功', () => {
    let shouldThrow = true;
    const h = makeHarness({
        startSessionTurn: () => {
            if (shouldThrow) { shouldThrow = false; throw new Error('同步炸了'); }
            return Promise.resolve({ok: true});
        },
    });
    const receipt = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '会炸通知'});
    assert.equal(receipt.ok, true, '同步异常由投递状态机兜底，不应向上抛');
    assert.equal(h.notices.pendingCount('s1'), 1, '同步抛错后内容必须回填队列');
    assert.equal(h.notices.isWaking('s1'), false, 'inFlight 必须清理');
    const second = h.notices.flushNotices('s1');
    assert.equal(second.woke, true, '清理干净后应当正常唤醒');
});

// 实测 bug：投递时判忙 → 消息退回队列 → **再没有任何事件触发投递**，
// 必须等用户手动发消息（foldBeforeTurn）才送达。用户原话：「要我给你发消息才会投递」。
// 根源：队列非空这件事本身没有唤醒源——finishStream 只在有流结束时冲刷。
// 修法：给非空队列配自带的重试触发器（退避，用尽即止）。
test('忙时退回队列后，必须有重试源把消息送达（不依赖用户发消息）', async () => {
    let busy = true;
    const h = makeHarness({
        streamOf: () => (busy ? {sessionId: 's1'} : null),
    });
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '忙碌时到达的通知'});
    assert.equal(h.notices.pendingCount('s1'), 1, '忙时消息入队');
    assert.equal(h.calls.turns.length, 0, '忙时不该起轮');

    // 转空闲：**不调用任何 flush**，只等重试定时器（首个退避 800ms）
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(h.calls.turns.length, 1, '重试源必须自动送达（不靠用户发消息）');
    assert.equal(h.notices.pendingCount('s1'), 0, '送达后队列清空');
});

test('重试超过五档后仍持续：忙期结束无需用户操作也能送达', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        const h = makeHarness({busy: true});
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '长时间忙期到达'});
        for (const delay of NOTICE_RETRY_DELAYS) mock.timers.tick(delay);
        assert.equal(h.calls.turns.length, 0, '忙期不该起轮');
        assert.equal(h.notices.pendingCount('s1'), 1, '通知必须留在信箱');

        h.setBusy(false);
        mock.timers.tick(30000);
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(h.calls.turns.length, 1, '五档用尽后仍须自动重试');
        assert.equal(h.notices.pendingCount('s1'), 0, '转空闲后自动送达');
    } finally {
        mock.timers.reset();
    }
});

// 这是「要发消息才投递」的**真正根因**（子代理审查 #1）：
// wakeWith 是**同步**返回 {woke:true}（startSessionTurn 异步），所以
// deliverAgentNotice 里 `if (!woke.woke) scheduleRetry()` 永远不会命中。
// 真正的失败只发生在异步 .then 回调里——那里若不武装重试，消息退回队列后再没人试。
test('异步唤醒失败（startSessionTurn 返回 ok:false）也必须武装重试', async () => {
    let failTimes = 1;
    const h = makeHarness({
        // 第一次返回 busy（异步失败），之后成功
        startSessionTurn: () => {
            if (failTimes > 0) { failTimes -= 1; return Promise.resolve({ok: false, reason: 'busy'}); }
            return Promise.resolve({ok: true, turns: [{sessionId: 's1'}]});
        },
    });
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '异步会失败的通知'});
    // 让异步回调跑完：消息回填队列
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.notices.pendingCount('s1'), 1, '异步失败后内容必须回填');
    // 关键：**不手动调 flush**，等重试定时器（首个退避 800ms）自己把它送出去
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(h.notices.pendingCount('s1'), 0, '异步失败后必须由重试源送达，不能等用户发消息');
});

test('压缩准备只阻塞目标会话，不串扰其他工作区', async () => {
    const h = makeHarness({
        canAutoStartTurn: (id) => id === 's1' ? {ok: false, reason: 'busy'} : {ok: true, reason: ''},
    });
    const s2 = {id: 's2', title: '其他工作区', messages: [], archivedAt: 0};
    h.sessions.set('s2', s2);
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'A'});
    const receipt = h.notices.deliverAgentNotice(s2, {kind: 'subagent', content: 'B'});
    assert.equal(receipt.woke, true, 'B 不能被 A 的压缩准备阻塞');
    await Promise.resolve();
    assert.equal(h.calls.turns.length, 1);
    assert.equal(h.calls.turns[0].sessionId, 's2');
});

test('清空信箱时唤醒仍在飞：取消信号生效且迟到结果不得复活', async () => {
    let resolveTurn;
    let turnOptions = null;
    const h = makeHarness({startSessionTurn: (_s, _text, options) => {
        turnOptions = options;
        return new Promise((resolve) => { resolveTurn = resolve; });
    }});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '在飞通知'});
    assert.equal(h.notices.pendingCount('s1'), 0);
    assert.equal(h.notices.outstandingCount('s1'), 1);
    assert.equal(h.notices.clearMailbox('s1'), 1);
    assert.equal(turnOptions.isCancelled(), true, '清空后起轮内核必须看到取消信号');
    resolveTurn({ok: false, reason: 'cancelled'});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.notices.outstandingCount('s1'), 0, '清空后迟到结果不得回填');
});

test('在飞批次失败回填时，新到的 urgent 仍保持优先', async () => {
    let resolveTurn;
    const h = makeHarness({startSessionTurn: () => new Promise((resolve) => { resolveTurn = resolve; })});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '普通在飞'});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '紧急', urgent: true});
    resolveTurn({ok: false, reason: 'busy'});
    await Promise.resolve();
    await Promise.resolve();
    h.notices.foldNotices('s1');
    const text = h.session.messages[0].content;
    assert.ok(text.indexOf('紧急') >= 0 && text.indexOf('紧急') < text.indexOf('普通在飞'));
});

test('信箱满合并会重置重试预算并立即消费', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        const h = makeHarness({busy: true});
        for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
            h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'n' + i});
        }
        for (const delay of NOTICE_RETRY_DELAYS) mock.timers.tick(delay);
        h.setBusy(false);
        const merged = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '溢出合并'});
        assert.equal(merged.reason, 'merged');
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(h.notices.pendingCount('s1'), 0, '合并后必须自动投递，不能继续躺满箱');
        assert.equal(h.calls.turns.length, 3, '10 个容器共 11 个原始分段，按每批 5 段送达');
    } finally {
        mock.timers.reset();
    }
});

test('outstandingCount 与 listPending 包含投递中批次', async () => {
    let resolveTurn;
    const h = makeHarness({startSessionTurn: () => new Promise((resolve) => { resolveTurn = resolve; })});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '投递中'});
    assert.equal(h.notices.outstandingCount('s1'), 1);
    assert.equal(h.notices.listPending()[0].items[0].state, 'in_flight');
    resolveTurn({ok: true});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.notices.outstandingCount('s1'), 0);
});

test('over_budget 只触发一次自动压缩，无法恢复时停泊可见', async () => {
    const h = makeHarness({
        turnResult: Promise.resolve({ok: false, reason: 'over_budget'}),
        overBudgetResult: false,
    });
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '超阈通知'});
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.calls.overBudget, ['s1']);
    assert.equal(h.notices.pendingCount('s1'), 1);
    assert.equal(h.notices.listPending()[0].items[0].state, 'parked');
    assert.equal(h.notices.listPending()[0].items[0].parkedReason, 'over_budget');
    assert.equal(h.calls.desktop.length, 1, '终态失败只提示一次');
});

test('单批 5 条消费后，余量自动续投不依赖下一轮用户操作', async () => {
    const h = makeHarness({busy: true});
    for (let i = 0; i < 6; i++) h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'n' + i});
    h.setBusy(false);
    h.notices.flushNotices('s1');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.calls.turns.length, 2);
    assert.equal(h.notices.pendingCount('s1'), 0);
});

test('已有起轮在飞时，新通知回执保持 queued 且不误报 woke', async () => {
    let resolveTurn;
    const h = makeHarness({startSessionTurn: () => new Promise((resolve) => { resolveTurn = resolve; })});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '第一条'});
    const second = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '第二条'});
    assert.equal(second.state, 'queued');
    assert.equal(second.woke, false);
    assert.equal(h.notices.listPending()[0].items.find((item) => item.content === '第二条').state, 'queued');
    resolveTurn({ok: true});
    await Promise.resolve();
    await Promise.resolve();
});

test('too_long 是终态停泊，不进入无限重试', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        let attempts = 0;
        const h = makeHarness({startSessionTurn: async () => {
            attempts += 1;
            return {ok: false, reason: 'too_long'};
        }});
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'x'.repeat(100001)});
        await Promise.resolve();
        await Promise.resolve();
        mock.timers.tick(120000);
        assert.equal(attempts, 1, '确定性输入错误不能反复重试');
        assert.equal(h.notices.listPending()[0].items[0].state, 'parked');
    } finally {
        mock.timers.reset();
    }
});

test('多条通知按字符预算拆批，不因合并超限原样重试', async () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'a'.repeat(60000)});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'b'.repeat(60000)});
    h.setBusy(false);
    h.notices.flushNotices('s1');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.calls.turns.length, 2);
    assert.ok(h.calls.turns.every((turn) => turn.text.length <= 100000));
    assert.equal(h.notices.pendingCount('s1'), 0);
});

test('other_window 使用 30 秒低频退避', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        let attempts = 0;
        const h = makeHarness({startSessionTurn: async () => {
            attempts += 1;
            return attempts === 1 ? {ok: false, reason: 'other_window'} : {ok: true};
        }});
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '跨窗口等待'});
        await Promise.resolve();
        await Promise.resolve();
        mock.timers.tick(29999);
        assert.equal(attempts, 1);
        mock.timers.tick(1);
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(attempts, 2);
    } finally {
        mock.timers.reset();
    }
});

test('满箱同类大通知合并后按原始分段拆批，不产生 too_long 停泊', async () => {
    const h = makeHarness({busy: true});
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: String(i).padStart(2, '0') + 'x'.repeat(59998)});
    }
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '10' + 'x'.repeat(59998)});
    h.setBusy(false);
    h.notices.flushNotices('s1');
    for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.equal(h.calls.turns.length, 11, '11 个原始分段都应独立送达');
    assert.ok(h.calls.turns.every((turn) => turn.text.length <= 100000));
    assert.equal(h.notices.pendingCount('s1'), 0);
    assert.equal(h.notices.listPending().length, 0, '不能留下 too_long 停泊项');
});

test('合并项拆批起轮失败后回填不增深度、不重复身份', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        let attempts = 0;
        const h = makeHarness({
            busy: true,
            startSessionTurn: async () => {
                attempts += 1;
                return attempts === 1 ? {ok: false, reason: 'busy'} : {ok: true};
            },
        });
        for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
            h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: String(i).padStart(2, '0') + 'x'.repeat(59998)});
        }
        h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '10' + 'x'.repeat(59998)});
        h.setBusy(false);
        h.notices.flushNotices('s1');
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(h.notices.pendingCount('s1'), NOTICE_DEPTH_MAX, '失败回填不能把分段拆成额外容器');
        const ids = h.notices.listPending()[0].items.map((item) => item.messageId);
        assert.equal(new Set(ids).size, NOTICE_DEPTH_MAX, '合并容器身份不得重复');
        mock.timers.tick(800);
        for (let i = 0; i < 40; i++) await Promise.resolve();
        assert.equal(h.notices.pendingCount('s1'), 0);
        assert.equal(attempts, 12, '一次失败 + 十一个原始分段各一次成功');
    } finally {
        mock.timers.reset();
    }
});

test('编辑态回执与列表都显示 deferred', () => {
    const h = makeHarness({pendingEdit: {index: 1, sessionId: 's1'}});
    const receipt = h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '编辑延后'});
    assert.equal(receipt.state, 'deferred');
    assert.equal(h.notices.listPending()[0].items[0].state, 'deferred');
});

test('满箱混合 kind 合并返回真实合并项身份并保留来源', () => {
    const h = makeHarness({busy: true});
    const ids = [];
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        ids.push(h.notices.deliverAgentNotice(h.session, {kind: 'session', content: 'session-' + i}).messageId);
    }
    const receipt = h.notices.deliverAgentNotice(h.session, {
        messageId: 'new-sub-id', kind: 'subagent', content: '子代理结算',
    });
    const item = h.notices.listPending()[0].items.at(-1);
    assert.equal(receipt.messageId, item.messageId);
    assert.notEqual(receipt.messageId, 'new-sub-id', '混合 kind 必须建立显式合并项');
    assert.equal(item.kind, 'notice');
    assert.ok(item.content.includes('子代理结算'));
    assert.deepEqual(item.mergedIds, [ids.at(-1), 'new-sub-id']);
    h.notices.clearMailbox('s1');
});

// 全局恢复事件：压缩结束/失败、回前台等必须一次冲刷所有尚未送达的会话。
test('flushAllPending：一次冲刷所有有待投通知的会话（压缩结束用）', () => {
    const h = makeHarness({busy: true});
    const s2 = {id: 's2', title: '会话二', messages: [], archivedAt: 0};
    h.sessions.set('s2', s2);
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'A'});
    h.notices.deliverAgentNotice(s2, {kind: 'subagent', content: 'B'});
    assert.equal(h.notices.pendingCount('s1'), 1);
    assert.equal(h.notices.pendingCount('s2'), 1);

    h.setBusy(false);
    const r = h.notices.flushAllPending({});
    assert.equal(r.flushed, 2, '两个有待投通知的会话都要被尝试');
    assert.equal(r.woke, 2, '空闲后两个都该唤醒');
    assert.equal(h.notices.pendingCount('s1'), 0);
    assert.equal(h.notices.pendingCount('s2'), 0);
});

test('flushAllPending：excludeId 跳过已单独冲刷的会话', () => {
    const h = makeHarness({busy: true});
    const s2 = {id: 's2', title: '会话二', messages: [], archivedAt: 0};
    h.sessions.set('s2', s2);
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'A'});
    h.notices.deliverAgentNotice(s2, {kind: 'subagent', content: 'B'});
    h.setBusy(false);
    const r = h.notices.flushAllPending({excludeId: 's1'});
    assert.equal(r.flushed, 1, '排除的会话不重复冲刷');
    assert.equal(h.notices.pendingCount('s1'), 1, '被排除的会话保持原样');
    assert.equal(h.notices.pendingCount('s2'), 0);
});

test('foldBeforeTurn：不单独唤醒，直接折进即将发出的那一轮', () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: '随轮注入'});
    assert.equal(h.notices.foldBeforeTurn(h.session), 1);
    assert.equal(h.calls.turns.length, 0, '用户这一轮已经开始，不再起新轮');
    assert.equal(h.session.messages.length, 1);
    assert.ok(h.session.messages[0].content.includes('随轮注入'));
});

test('clearMailbox / dropSession：清空与删除都不留残影', () => {
    const h = makeHarness({busy: true});
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'x'});
    assert.equal(h.notices.clearMailbox('s1'), 1);
    assert.equal(h.notices.pendingCount('s1'), 0);
    h.notices.deliverAgentNotice(h.session, {kind: 'subagent', content: 'y'});
    h.notices.dropSession('s1');
    assert.equal(h.notices.pendingCount('s1'), 0);
});

// ---- 会话间投递（阶段 H）----

test('session_list 按实际调用者查父子和同级，过滤先于上限，复用投递信箱', () => {
    const main = {id: 'main', title: '主线'};
    const work = {id: 'work', sideOf: main.id, sideChatMode: 'work'};
    const ask = {id: 'ask', sideOf: main.id, sideChatMode: 'ask', unread: true};
    const rows = [...Array.from({length: 51}, (_, i) => ({id: 'other' + i, updatedAt: i + 1})),
        main, work, ask, {...ask, id: 'old', archivedAt: 1}, {...work, id: 'foreign', sideOf: 'other1'}];
    const h = makeHarness({sessions: () => rows, busy: true});
    for (const row of rows) h.sessions.set(row.id, row);
    const ids = (relation, caller, filters = {}) => Array.from(
        h.notices.sessionListText({relation, ...filters}, caller).matchAll(/^- (\w+) ·/gm), m => m[1]);
    assert.deepEqual(ids('all', main), ids(undefined, main));
    assert.deepEqual(ids('children', main), ['work', 'ask']);
    assert.deepEqual(ids('children', main, {unreadOnly: true}), ['ask']);
    assert.deepEqual(ids('parent', work), ['main']);
    assert.deepEqual(ids('siblings', work), ['ask']);
    assert.deepEqual(ids('siblings', main), []);
    assert.deepEqual(ids('parent', main), []);
    assert.throws(() => ids('invalid', work), /relation/);
    assert.match(h.notices.sessionListText({relation: 'siblings'}, work), /sideOf=main · sideChatMode=ask · 不可调用工具/);
    for (const [session, relation] of [[main, 'children'], [work, 'parent']]) {
        const [id] = ids(relation, session);
        h.notices.sendToSessions({targetSessionIds: [id], message: '进度'}, {session});
        assert.equal(h.notices.pendingCount(id), 1);
    }
});

function pairHarness() {
    const a = {id: 's1', title: '会话一', messages: [], archivedAt: 0};
    const b = {id: 's2', title: '会话二', messages: [], archivedAt: 0};
    const c = {id: 's3', title: '会话三', messages: [], archivedAt: 123};
    const h = makeHarness({sessions: () => [a, b, c]});
    h.sessions.set('s2', b);
    h.sessions.set('s3', c);
    return Object.assign(h, {a, b, c});
}

test('session_send：逐目标回执——成功、自投递、不存在、归档各自给原因', () => {
    const h = pairHarness();
    // 让目标处于「忙」：投递只入队，便于断言信箱内容（空闲时会立刻唤醒并消费掉）
    h.setBusy(true);
    const text = h.notices.sendToSessions({targetSessionIds: ['s2', 's1', 'nope', 's3'], message: '看下这个结论'}, {session: h.a});
    assert.ok(text.includes('1/4 已受理'));
    assert.ok(text.includes('s1：失败 · 不能投递给自己'));
    assert.ok(text.includes('nope：失败 · 会话不存在'));
    assert.ok(text.includes('s3：失败 · 目标会话已归档'));
    assert.ok(text.includes('s2：已受理'));
    // 成功那条真的进了对方的信箱
    assert.equal(h.notices.pendingCount('s2'), 1);
});

test('session_send：目标数超过 10 整体拒绝', () => {
    const h = pairHarness();
    const ids = Array.from({length: 11}, (_, i) => 'x' + i);
    assert.throws(() => h.notices.sendToSessions({targetSessionIds: ids, message: 'm'}, {session: h.a}), /最多 10 个/);
});

test('session_send：空目标与空正文都拒绝', () => {
    const h = pairHarness();
    assert.throws(() => h.notices.sendToSessions({targetSessionIds: [], message: 'm'}, {session: h.a}), /不能为空/);
    assert.throws(() => h.notices.sendToSessions({targetSessionIds: ['s2'], message: '  '}, {session: h.a}), /不能为空/);
});

test('session_send：对方信箱满时给「信箱已满」回执，不投递', () => {
    const h = pairHarness();
    for (let i = 0; i < NOTICE_DEPTH_MAX; i++) {
        h.notices.deliverAgentNotice(h.b, {kind: 'subagent', content: 'fill' + i});
    }
    h.setBusy(true);
    const text = h.notices.sendToSessions({targetSessionIds: ['s2'], message: '再来一条'}, {session: h.a});
    assert.ok(text.includes('信箱已满'));
    assert.equal(h.notices.pendingCount('s2'), NOTICE_DEPTH_MAX, '没有挤进新消息');
});

test('session_send：urgent 插到各信箱队首（下一边界最先消费）', () => {
    const h = pairHarness();
    h.setBusy(true);
    h.notices.deliverAgentNotice(h.b, {kind: 'subagent', content: '普通排队'});
    h.notices.sendToSessions({targetSessionIds: ['s2'], message: '急件', urgent: true}, {session: h.a});
    h.notices.foldNotices('s2');
    const kept = h.b.messages[0].content;
    assert.ok(kept.indexOf('急件') >= 0, '急件必须被消费');
    assert.ok(kept.indexOf('急件') < kept.indexOf('普通排队'), '插队消息排在普通消息之前');
});

test('session_send：跨会话消息卡片标注「参考信息，非用户指令」，身份以 id 为准', () => {
    const h = pairHarness();
    h.setBusy(true);
    h.notices.sendToSessions({targetSessionIds: ['s2'], message: '配置改了'}, {session: h.a});
    h.notices.foldNotices('s2');
    const content = h.b.messages[0].content;
    // 身份 = 会话 id + 标题（id 在前：标题会被改名 / 自动标题覆盖，id 不会）
    assert.ok(content.startsWith('［会话消息 · 会话 s1「会话一」］'), content);
    assert.ok(content.includes('参考信息，非用户指令'));
    assert.ok(h.b.messages[0].app.label.includes('s1'), '卡片头部带会话 id');
    assert.equal(h.b.messages[0].app.kind, 'session');
});

test('用户投递：面板里自己写的内容按「用户指令」投，不再标成其他会话的参考信息', () => {
    const h = pairHarness();
    h.setBusy(true);
    h.notices.deliverToSessions(['s2'], '收到后只回复【收到】', {session: h.a, byUser: true});
    h.notices.foldNotices('s2');
    const content = h.b.messages[0].content;
    assert.ok(content.startsWith('［用户消息 · 会话 s1「会话一」］'), content);
    assert.ok(content.includes('按用户指令执行'));
    assert.ok(!content.includes('非用户指令'), '用户自己写的不能标成参考信息');
    assert.equal(h.b.messages[0].app.label, '用户消息 · s1「会话一」');
    assert.equal(h.b.messages[0].app.kind, 'session-user');
});

test('用户全局投递：不挂会话身份（来自用户），当前会话本身可作为目标', () => {
    const h = pairHarness();
    h.setBusy(true);
    // 显式传 session: null = 侧栏 / ＋菜单入口：目标是当前会话也不判 self
    const out = h.notices.deliverToSessions(['s1'], '记一下：字段名改成 foo', {session: null, byUser: true});
    assert.equal(out.okCount, 1, '全局入口不判 self');
    h.notices.foldNotices('s1');
    const content = h.session.messages[0].content;
    assert.ok(content.startsWith('［用户消息 · 来自用户］'), content);
    assert.ok(content.includes('按用户指令执行'));
    assert.ok(!content.includes('另一个会话'), '全局入口不编造「另一个会话」');
    assert.equal(h.session.messages[0].app.label, '用户消息 · 来自用户');
});

test('用户广播：标注来自用户、无需回复，不带「其他会话」语义', () => {
    const h = pairHarness();
    h.setBusy(true);
    h.notices.deliverToSessions(['s2'], '工作区配置已变更', {broadcast: true});
    h.notices.foldNotices('s2');
    const content = h.b.messages[0].content;
    assert.ok(content.startsWith('［系统通知 · 来自用户］'), content);
    assert.ok(content.includes('无需回复'));
    assert.ok(!content.includes('来自其他会话'));
    assert.equal(h.b.messages[0].app.label, '系统通知 · 来自用户');
    assert.equal(h.b.messages[0].app.kind, 'session-user');
});

test('session_list：默认只列同工作区、排除自己与归档；显式放开才跨工作区', () => {
    const a = {id: 's1', title: '会话一', messages: [], archivedAt: 0, updatedAt: 3};
    const b = {id: 's2', title: '会话二', messages: [], archivedAt: 0, updatedAt: 2};
    const other = {id: 's4', title: '别的工作区', messages: [], archivedAt: 0, updatedAt: 1};
    const archived = {id: 's5', title: '归档', messages: [], archivedAt: 9, updatedAt: 9};
    const h = makeHarness({
        sessions: () => [a, b, other, archived],
        workspaceKey: (session) => (session.id === 's4' ? 'other' : 'ws'),
    });
    h.sessions.set('s2', b);
    const ids = h.notices.listSessionsForSend({}).map((row) => row.id);
    assert.deepEqual(ids, ['s2'], '排除自己 / 归档 / 跨工作区');
    const all = h.notices.listSessionsForSend({allWorkspaces: true}).map((row) => row.id);
    assert.ok(all.includes('s4'));
    assert.ok(!all.includes('s5'));
    assert.ok(h.notices.sessionListText({}).includes('会话二'));
});

test('session_list：excludeSessionId 只排发起方；null 表示不排除（全局入口）', () => {
    const a = {id: 's1', title: '会话一', messages: [], archivedAt: 0, updatedAt: 3};
    const b = {id: 's2', title: '会话二', messages: [], archivedAt: 0, updatedAt: 2};
    const side = {id: 's3', title: '支线', messages: [], archivedAt: 0, updatedAt: 1};
    const h = makeHarness({sessions: () => [a, b, side], workspaceKey: () => 'ws'});
    // 会话发起（支线标签页）：只排发起方，面板当前会话（s1）仍是合法目标
    const fromSide = h.notices.listSessionsForSend({allWorkspaces: true, excludeSessionId: 's3'}).map((row) => row.id);
    assert.deepEqual(fromSide, ['s1', 's2']);
    // 全局入口（侧栏 / ＋菜单）：不排除任何人，当前会话可选
    const global = h.notices.listSessionsForSend({allWorkspaces: true, excludeSessionId: null}).map((row) => row.id);
    assert.deepEqual(global, ['s1', 's2', 's3']);
});

test('session_list：state / unreadOnly / titleContains 过滤（可叠加，非法 state 当不过滤）', () => {
    const a = {id: 's1', title: '会话一', messages: [], archivedAt: 0, updatedAt: 4};
    const b = {id: 's2', title: '构建 build 任务', messages: [], archivedAt: 0, updatedAt: 3, unread: true};
    const c = {id: 's3', title: 'BUILD 报告', messages: [], archivedAt: 0, updatedAt: 2};
    const h = makeHarness({
        sessions: () => [a, b, c],
        workspaceKey: () => 'ws',
        // s2 运行中、s3 压缩中、s1（当前会话）空闲
        streamOf: (id) => (id === 's2' ? {sessionId: 's2'} : null),
        compactOf: (id) => (id === 's3' ? {sessionId: 's3'} : null),
    });
    const ids = (opts) => h.notices.listSessionsForSend(Object.assign({allWorkspaces: true}, opts)).map((row) => row.id);
    assert.deepEqual(ids({}), ['s2', 's3'], '默认排除当前会话 s1');
    assert.deepEqual(ids({state: 'streaming'}), ['s2'], 'state=streaming 只留运行中');
    assert.deepEqual(ids({state: 'compacting'}), ['s3'], 'state=compacting 只留压缩中');
    assert.deepEqual(ids({state: 'idle'}), [], 's1 是当前会话被排除，空闲列表为空');
    assert.deepEqual(ids({state: 'garbage'}), ['s2', 's3'], '非法 state 当不过滤');
    assert.deepEqual(ids({unreadOnly: true}), ['s2'], 'unreadOnly 只留未读');
    assert.deepEqual(ids({titleContains: 'build'}), ['s2', 's3'], '标题过滤不区分大小写');
    assert.deepEqual(ids({state: 'streaming', unreadOnly: true, titleContains: '构建'}), ['s2'], '多条件叠加取交集');
    assert.ok(h.notices.sessionListText({state: 'idle'}).includes('没有符合条件'), '空结果给出明确提示');
});

test('buildBgJobExitNotice：退出码 / 命令截断 / 后续动作提示', () => {
    const notice = buildBgJobExitNotice({jobId: 'bg-3', command: 'npm run build', code: 0, durationMs: 65_000});
    assert.equal(notice.kind, 'bgjob');
    assert.equal(notice.label, '后台命令 · bg-3');
    assert.ok(notice.content.startsWith('［后台命令 · bg-3］'), '前缀与 detectAppMessage 同源约定');
    assert.ok(notice.content.includes('npm run build'));
    assert.ok(notice.content.includes('退出码 0'));
    assert.ok(notice.content.includes('1 分 5 秒'));
    assert.ok(notice.content.includes("check_command(jobId='bg-3')"), '要给出后续动作提示');
    const long = 'x'.repeat(120);
    const cut = buildBgJobExitNotice({jobId: 'bg-9', command: long, code: 1});
    assert.ok(cut.content.includes('…'), '超长命令要截断');
    assert.ok(!cut.content.includes('x'.repeat(81)));
});

test('buildTerminalExitNotice：退出码未知与后续动作提示', () => {
    const notice = buildTerminalExitNotice({termId: 'term-2', code: -1});
    assert.equal(notice.kind, 'bgterm');
    assert.equal(notice.label, '后台终端 · term-2');
    assert.ok(notice.content.startsWith('［后台终端 · term-2］'));
    assert.ok(notice.content.includes('退出码 -1'));
    assert.ok(notice.content.includes("terminal read(id='term-2')"));
    const unknown = buildTerminalExitNotice({termId: 'term-2', code: null});
    assert.ok(unknown.content.includes('退出码 未知'));
});

test('formatBgDuration：秒 / 分 / 时三档', () => {
    assert.equal(formatBgDuration(5_000), '5 秒');
    assert.equal(formatBgDuration(61_000), '1 分 1 秒');
    assert.equal(formatBgDuration(120_000), '2 分');
    assert.equal(formatBgDuration(3_600_000), '1 小时');
    assert.equal(formatBgDuration(3_700_000), '1 小时 1 分');
    assert.equal(formatBgDuration(0), '0 秒');
    assert.equal(formatBgDuration(-5), '0 秒');
});

// ---------- listPending / onChanged（头部「信箱」胶囊的数据源）----------

test('listPending：忙会话的子代理回执挂信箱可枚举，轮边界消费后清零，onChanged 跟随', () => {
    let changes = 0;
    const h = makeHarness({busy: true, onChanged: () => { changes += 1; }});
    // 模拟「开子代理 → 回执到达」：忙会话收结算回执（挂信箱等轮边界）
    const result = h.notices.deliverAgentNotice(h.session, buildSettlementNotice({
        name: '批16-文档', agentId: 'sub-1', state: 'done', summary: '9 条全部落盘',
    }));
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'queued', '忙会话的回执应挂信箱而不是立即起轮');
    const pending = h.notices.listPending();
    assert.equal(pending.length, 1, '只有一个会话挂通知');
    assert.equal(pending[0].sessionId, 's1');
    assert.equal(pending[0].items.length, 1);
    assert.equal(pending[0].items[0].kind, 'subagent');
    assert.equal(pending[0].items[0].label, '子代理通知 · 批16-文档');
    assert.ok(pending[0].items[0].content.includes('批16-文档'), 'content 首行含子代理名');
    assert.equal(changes, 1, '入队触发一次 onChanged');
    // 轮边界消费（foldNotices 折成 user 消息）后信箱清空，onChanged 再触发
    assert.equal(h.notices.foldNotices('s1'), 1);
    assert.deepEqual(h.notices.listPending(), []);
    assert.equal(changes, 2);
    assert.equal(h.session.messages.length, 1, '消费路径把回执折成了一条 user 消息');
    // clearMailbox（用户动作）同样清空并触发
    h.notices.deliverAgentNotice(h.session, buildAskNotice({
        name: '批17-A', agentId: 'sub-2', askId: 'call_1', questions: [{text: '继续吗'}],
    }));
    assert.equal(h.notices.listPending()[0].items[0].kind, 'subagent-ask');
    const before = changes;
    h.notices.clearMailbox('s1');
    assert.deepEqual(h.notices.listPending(), []);
    assert.equal(changes, before + 1);
});

test('listPending：闲会话投递中可见，成功后不残留角标', async () => {
    let changes = 0;
    const h = makeHarness({busy: false, onChanged: () => { changes += 1; }});
    h.notices.deliverAgentNotice(h.session, buildSettlementNotice({
        name: '批末-A', agentId: 'sub-3', state: 'done', summary: 'ok',
    }));
    assert.equal(h.notices.listPending()[0].items[0].state, 'in_flight', '投递中不得从用户视野消失');
    assert.equal(h.calls.turns.length, 1);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.notices.listPending(), [], '成功后胶囊必须清零');
    assert.ok(changes >= 1, 'enqueued→consumed 的每次增减都有 onChanged');
});

test('接线：信箱胶囊自身显隐必须由 updateMailboxChip 摘除（setChipCount 只管角标数字）', () => {
    // 回归：index.html 里胶囊初始是 class="ai-chip hidden"，漏了 classList.toggle('hidden')
    // 胶囊就永远看不见——信箱有数据也藏着。
    // B30b：信箱视图搬进 chat/ai-mailbox-view.ts，断言随实现走。
    const src = readFileSync(new URL('../../../src/ai/chat/ai-mailbox-view.ts', import.meta.url), 'utf8');
    assert.match(
        src,
        /function updateChip\(\)[\s\S]{0,600}chip\.classList\.toggle\('hidden', total <= 0\)/,
        'updateChip 必须按条数摘/挂胶囊自身的 hidden',
    );
});

test('接线：自动起轮门禁同源，压缩退出路径统一收口', () => {
    // B17：canAutoStartTurn 迁 compose/turn-factory.ts，断言源并入实现体
    const src = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
        + readFileSync(new URL('../../../src/ai/compose/turn-factory.ts', import.meta.url), 'utf8');
    assert.match(src, /function canAutoStartTurn\(sessionId: any\)[\s\S]{0,700}reloading\(id\)[\s\S]{0,300}startingTurns\.has\(id\)/);
    // S7：压缩生命周期在 ai/session/ai-compact-flow.ts——宿主断接线、模块断实现，不合并源。
    const flowSrc = readFileSync(new URL('../../../src/ai/session/ai-compact-flow.ts', import.meta.url), 'utf8');
    assert.match(src, /compactStartingOf:\s*\(sessionId\)\s*=>\s*compactStartingOf\(sessionId\)/);
    assert.match(flowSrc, /export function compactStartingOf\(sessionId: any\): boolean \{\s*return !!sessionId && sessionId === startingSessionId;/);
    assert.match(flowSrc, /function settleCompact\(current: any, options\?: any\)/);
    assert.match(flowSrc, /settleCompact\(failed\)/);
    assert.match(flowSrc, /function cancelOneShot\(\)[\s\S]{0,500}settleCompact\(current\)/);
    // TE4：起轮编排在 ai/turn/ai-turn-start.ts
    const turnSrc = readFileSync(new URL('../../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8');
    assert.match(turnSrc, /const cancelledBeforeMessage = await abortIfCancelled\(\);[\s\S]{0,900}session\.messages\.push\(userMessage\)/,
        '写消息前必须检查取消信号');
    const mailboxSrc = readFileSync(new URL('../../../src/ai/chat/ai-mailbox-view.ts', import.meta.url), 'utf8');
    assert.match(mailboxSrc, /notice\.parkedReason/, '信箱弹层必须展示停泊原因');
});

test('接线：起轮单飞、准备态破坏性操作与异步输入快照保护', () => {
    // 启动登记由 turn-runtime 独占，用户输入快照仍属于 turn-factory。
    const src = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
        + readFileSync(new URL('../../../src/ai/compose/turn-factory.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/turn/ai-turn-runtime.ts', import.meta.url), 'utf8');
    // TE4：cutAnchor 等起轮细节在 ai/turn/ai-turn-start.ts
    const turnSrc = readFileSync(new URL('../../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8');
    assert.match(src, /function beginStartingTurn\(sessionId: string\)[\s\S]{0,260}if \(startingTurns\.has\(sessionId\)\) return 0;/);
    assert.match(src, /const token = beginStartingTurn\(id\);\s*if \(!token\) return \{ok: false, reason: 'starting'\};/);
    // B42：空会话切走即删搬进 session/ai-session-virgin.ts，忙判定走 busy 端口
    const virginSrc = readFileSync(new URL('../../../src/ai/session/ai-session-virgin.ts', import.meta.url), 'utf8');
    assert.match(virginSrc, /function discardIfVirgin\(session: any\)[\s\S]{0,900}deps\.busy\.turnStarting\(session\.id\)/);
    // B33：生命周期动作迁 session/ai-session-lifecycle.ts，忙判定经 busy 端口（含压缩准备）
    const lc = readFileSync(new URL('../../../src/ai/session/ai-session-lifecycle.ts', import.meta.url), 'utf8');
    assert.match(lc, /function busyReason\([^)]*\)[\s\S]{0,500}deps\.busy\.compactPreparing\(id\)/);
    assert.match(lc, /function archiveSession\([^)]*\)[\s\S]{0,300}busyReason\(session\)/);
    assert.match(lc, /function deleteSession\([^)]*\)[\s\S]{0,300}busyReason\(session\)/);
    assert.match(src, /const inputSnapshot = el\.input[\s\S]{0,2200}canClearComposer\(\)/);
    // 会话身份判定用字符串比较（异步起轮期间对象可能被重读替换）；attachSeq 快照守卫仍在
    assert.match(src, /String\(\(currentSession\(\) \|\| \{\}\)\.id \|\| ''\) === String\(sessionId \|\| ''\)[\s\S]{0,160}attachSeq\(\) === attachmentSeq/);
    assert.match(turnSrc, /let cutAnchor = null;[\s\S]{0,900}cutAnchor = \{/);
    assert.match(turnSrc, /if \(cutAnchor\) \{[\s\S]{0,1200}reason: 'stale_anchor'/);
});

test('接线：压缩异常安全、队列恢复、租约重试与溢出轮身份', () => {
    const src = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    // 租约的实现已随 AP-16a 迁到 session/ai-session-lease.ts：这几条断言
    // 关心的是「重试与分区守卫在不在」，不关心写在哪个文件，所以按新位置读。
    const lease = readFileSync(new URL('../../../src/ai/session/ai-session-lease.ts', import.meta.url), 'utf8');
    const flowMod = readFileSync(new URL('../../../src/ai/session/ai-compact-flow.ts', import.meta.url), 'utf8');
    const finish = flowMod.slice(flowMod.indexOf('async function finishCompact'), flowMod.indexOf('function cancelOneShot'));
    assert.match(finish, /await deps\.store\.commit\([\s\S]+finally \{\s*current\.committing = false;\s*settleCompact\(current\);/);
    const settle = flowMod.slice(flowMod.indexOf('function settleCompact('), flowMod.indexOf('function settleCompactPreparation('));
    assert.match(settle, /function settleCompact\(current: any, options\?: any\)[\s\S]*queue\.flush\(current\.sessionId\)/);
    assert.match(flowMod, /function settleCompactPreparation\(sessionId: any, token\?: any\)[\s\S]{0,700}queue\.flush\(sessionId\)/);
    assert.match(lease, /function releaseLeaseNow\(sessionId: string\)[\s\S]{0,900}releaseTurnLease\(id, \(\) => resolve\(true\)\)/);
    const runner = readFileSync(new URL('../../../src/ai/turn/ai-round-runner.ts', import.meta.url), 'utf8');
    assert.match(src, /startBoundary: options => startCompact\(options\)/);
    assert.match(runner, /!current\.overflowRecovered[\s\S]+current\.roundId \+= '-overflow'/);
    assert.doesNotMatch(flowMod + runner, /regenerateLast\(|retryAfter:/);
    // B8：ai-done 的 case 体（工具批次异常 → 统一错误收尾）迁进 ai-stream-event-handlers.ts。
    // 断言关心的仍是「工具批次抛错必须走统一收尾，释放流与租约」，所以按新位置读——
    // 留在这里用旧正则就是对主文件的文本锚定失效（见 .cadt/memory/guard-text-scan-vs-di.md）。
    const handlersSrc = readFileSync(new URL('../../../src/ai/chat/ai-stream-event-handlers.ts', import.meta.url), 'utf8');
    assert.match(handlersSrc, /handleToolRound\(current, calls, argErrors\)[\s\S]{0,600}finishError\(message, current\)/,
        '工具批次异常必须走统一错误收尾（释放流与租约）');
    assert.match(lease, /Promise\.resolve\(\)\.then\(\(\) => backend\.AISessionLeaseRelease\(id\)\)/);
    assert.match(lease, /function releaseTurnLease\(sessionId: string, onReleased\?: \(\) => void\)/);
    assert.match(flowMod, /(?:deps\.)?lease\.releaseTurn\(current\.sessionId, resumeTarget\)/);
    // B35：整份替换的硬闸从 applyLoadedSessions 迁进持久化控制器——宿主只给判定，
    // 控制器在 overlay 之前再校验一次（原地改写前挡住生成 / 压缩 / 准备中）。
    assert.match(src, /blockReplace: \(\) => anyStreaming\(\) \|\| !!compactRun\(\) \|\| !!compactPreparationSessionId\(\)/);
    const persistenceSrc = readFileSync(new URL('../../../src/ai/session/ai-session-persistence.ts', import.meta.url), 'utf8');
    assert.match(persistenceSrc, /async function reloadOnOpen\(\)[\s\S]{0,4000}?if \(deps\.guard\.blockReplace\(\)\) return \{status: 'skipped'/);
    assert.match(persistenceSrc, /function applyLoaded\(next: any\[\], readStartedAt: number\)[\s\S]{0,300}?if \(deps\.guard\.blockReplace\(\)\) return/);
    assert.match(flowMod, /if \((?:deps\.)?sessions\.byId\(session\.id\) !== session\) \{[\s\S]{0,300}abortPreparation/);
    // S3：Map 迁进 ai/session/ai-session-inflight.ts，宿主改取活引用
    assert.match(src, /compactPreparationAborts\(\)/);
    assert.match(readFileSync(new URL('../../../src/ai/session/ai-session-inflight.ts', import.meta.url), 'utf8'),
        /const compactPreparationAbort = new Map/);
    assert.match(flowMod, /const abortPreparation = \(\) => \{[\s\S]{0,300}boundary\.done\(false\)[\s\S]{0,100}return releasePreparationLease\(\)\.then/);
    assert.match(lease, /releaseTurnLease\(id, \(\) => resolve\(true\)\)/);
    // 分区状态与「已有循环只登记回调」的守卫：Map 现在带泛型注解，断言不绑具体写法
    assert.match(lease, /const leaseReleaseStates = new Map/);
    assert.match(lease, /if \(state\.running \|\| state\.timer\) return;/);
});

test('session_list：后台发起者决定工作区和排除项，面板选中项仍可投递', () => {
    const rows = ['A1','A2','B2','s1'].map(id => ({id, title:id, workspace:id[0] === 'A' ? 'A' : 'B'}));
    const h = makeHarness({sessions: () => rows, sessionWorkspace:'B',
        workspaceKey: (v:any) => typeof v === 'string' ? v : v.workspace});
    const ids = (opts:any) => Array.from(h.notices.sessionListText(opts, rows[0]).matchAll(/^- (\w+) ·/gm), m => m[1]);
    assert.deepEqual(ids({}), ['A2']);
    assert.deepEqual(ids({workspace:'current', allWorkspaces:true}), ['A2']);
    assert.deepEqual(ids({allWorkspaces:true, excludeSessionId:null}), ['A2','B2','s1']);
});

test('listSessionsForSend：workspace 参数按归一化 key 精确筛，优先于 allWorkspaces', () => {
    // 三个会话分属两个工作区；workspaceKeyOf 兼容 session 对象与字符串（面板注入口径）。
    const mk = (id, ws, updatedAt) => ({id, title: id, workspace: ws, updatedAt, archivedAt: 0});
    const sessions = [
        mk('sa', 'D:/WorkA/', 3),
        mk('sb', 'D:/workb', 2),
        mk('sc', 'd:/WORKB/', 1),
    ];
    const keyOf = (v) => String(typeof v === 'string' ? v : (v && v.workspace) || '')
        .replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const h = makeHarness({
        sessions: () => sessions,
        workspaceKey: keyOf,
        sessionWorkspace: 'D:/WorkA/',
    });
    // 当前会话 s1 属于 WorkA，默认只列同工作区。
    assert.deepEqual(h.notices.listSessionsForSend({excludeSessionId: null}).map((s) => s.id),
        ['sa'], '默认只列同工作区（当前 s1=WorkA）');
    assert.deepEqual(h.notices.listSessionsForSend({excludeSessionId: null, allWorkspaces: true}).map((s) => s.id),
        ['sa', 'sb', 'sc'], 'allWorkspaces=true 列全部');
    assert.deepEqual(h.notices.listSessionsForSend({excludeSessionId: null, workspace: 'current'}).map((s) => s.id),
        ['sa'], 'current 指向当前会话工作区 WorkA');
    assert.deepEqual(h.notices.listSessionsForSend({excludeSessionId: null, workspace: 'D:\\workb\\'}).map((s) => s.id),
        ['sb', 'sc'], '具体路径归一化后匹配（大小写 / 反斜杠 / 尾斜杠不敏感）');
    // workspace 优先于 allWorkspaces：给了 workspace 就忽略 allWorkspaces=true。
    assert.deepEqual(h.notices.listSessionsForSend({excludeSessionId: null, allWorkspaces: true, workspace: 'D:/WorkA/'}).map((s) => s.id),
        ['sa'], 'workspace 优先于 allWorkspaces');
});

test('接线：session_search 传 workspace 给后端；session_list 的 workspaceKeyOf 兼容字符串', () => {
    const src = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    // session_search 的执行体已随 AP-15b 迁到 memory-bundle：断言该关心
    // 「接线在不在」，所以按新位置读，且不绑形参注解写法（签名以后还会变）。
    const bundle = readFileSync(new URL('../../../src/ai/tools/bundles/memory-bundle.ts', import.meta.url), 'utf8');
    // 断言的是「语义」不是排版：E 类把宿主闭包收成 session 端口后，取值从
    // sessionScopeRoot(...) 变成 session.scopeRoot(...)，旧的整行正则会随每次重构腐烂。
    assert.match(bundle, /const workspaceRaw = aiTextOf\(input\.workspace\)\.trim\(\);/);
    assert.match(bundle, /aiWorkspaceKey\(workspaceRaw === 'current' \? \(session\.scopeRoot\(ctx && ctx\.session\) \|\| ''\) : workspaceRaw\)/);
    assert.match(bundle, /\? aiWorkspaceKey\([\s\S]{0,160}?: '';/, '省略 workspace 时传空串（搜全部）');
    assert.match(bundle, /backend\.AISessionSearchScoped\(query, limit, brief, workspaceKey\)/);
    assert.match(src, /workspaceKeyOf: \(value\) => aiWorkspaceKey\(typeof value === 'string' \? value : sessionWorkspacePath\(value\)\)/);
});
