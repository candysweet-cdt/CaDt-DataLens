// ai-session-compact-action.test.ts —— compact_session 的登记语义与轮末消费。
//
// 钉子（docs/unfinished-plans/ai-session-stats-compact-tool.md §3.2 / §4.3、
// docs/unfinished-plans/compact-queue.md）：
//   ① read 拒绝、子代理拒绝、归档拒绝、消息过少拒绝，各有可执行建议；
//   ② edit/auto 弹审批（勾过「本会话总是允许」免问），full 直通；
//   ③ 轮内**只登记** `session.pendingCompact`，不在轮内真压；生成中不再拒绝，改为排队登记；
//   ④ 轮末消费：会话忙则保留标记；空闲才执行并清标记；执行失败也要清标记并提示；
//   ⑤ 手动排队与 AI 登记共用单个槽位（重复请求覆盖合并），trigger 决定 byAI。

import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionInsight, queuedCompactOf} from '../../../src/ai/session/ai-session-insight.ts';
import {buildActionApprovalSpec} from '../../../src/core/action-approval-spec.ts';

function makeSession(over: any = {}): any {
    return {
        id: 's1',
        title: '会话',
        scope: 'auto',
        messages: Array.from({length: 8}, (_, i) => ({role: 'user', content: 'm' + i})),
        compactAllowAlways: false,
        pendingCompact: null,
        archivedAt: 0,
        parentSessionId: '',
        idle: true,
        ...over,
    };
}

function makeDeps(over: any = {}) {
    const calls = {approvals: [], compact: [], persisted: 0, flashes: []};
    // 桩只实现本模块用到的端口方法，不必是完整 AISessionInsightDeps
    const deps: any = {
        currentScopeOf: (session) => session.scope,
        streamOf: () => null,
        requestActionApproval: async (session, toolMessage, spec) => {
            calls.approvals.push(spec);
            return {approved: true};
        },
        buildActionApprovalSpec: (name, vars) => ({action: name, vars}),
        persistSessions: () => { calls.persisted += 1; },
        isSessionIdle: (session) => session.idle !== false,
        startCompact: (options) => {
            calls.compact.push(options);
            return options.session.ok !== false;
        },
        flash: (text, isError) => { calls.flashes.push({text, isError}); },
        ...over,
    };
    const ctx = {session: null, toolMessage: {}, agentDepth: 0};
    return {deps, calls, ctx};
}

async function run(session, params = {}, over = {}) {
    const world = makeDeps(over);
    world.ctx.session = session;
    const insight = createAISessionInsight(world.deps);
    const text = await insight.requestCompactAction(world.ctx, params);
    return {text, ...world, insight};
}

test('read 档拒绝，且不登记', async () => {
    const session = makeSession({scope: 'read'});
    const {text, calls} = await run(session);
    assert.ok(text.includes('read 档不能压缩'), text);
    assert.equal(session.pendingCompact, null);
    assert.equal(calls.approvals.length, 0);
});

test('子代理拒绝并指向 agent_compact', async () => {
    const byFlag = makeSession();
    const world = makeDeps();
    world.ctx.session = byFlag;
    world.ctx.agentDepth = 2;
    const text = await createAISessionInsight(world.deps).requestCompactAction(world.ctx, {});
    assert.ok(text.includes('agent_compact'), text);

    const byParent = makeSession({parentSessionId: 'p1'});
    const {text: text2} = await run(byParent);
    assert.ok(text2.includes('agent_compact'), text2);
    assert.equal(byParent.pendingCompact, null);
});

test('归档 / 消息过少：拒绝且不登记', async () => {
    const archived = makeSession({archivedAt: 1764400000000});
    assert.ok((await run(archived)).text.includes('已归档'));
    assert.equal(archived.pendingCompact, null);

    const few = makeSession({messages: [{role: 'user', content: 'a'}]});
    assert.ok((await run(few)).text.includes('消息太少'));
    assert.equal(few.pendingCompact, null);
});

test('正在生成：不再拒绝，改为登记排队（轮末执行，不抢 oneShot）', async () => {
    const session = makeSession();
    const busy = await run(session, {instruction: '压一下'}, {streamOf: () => ({id: 'stream'})});
    assert.ok(busy.text.includes('已登记压缩'), busy.text);
    assert.ok(busy.text.includes('点击取消'), '要告诉用户怎么撤销排队');
    assert.equal(session.pendingCompact.trigger, 'ai');
    assert.equal(session.pendingCompact.instruction, '压一下');
});

test('手动排队：trigger=manual、重复请求合并、可取消', () => {
    const world = makeDeps();
    const insight = createAISessionInsight(world.deps);
    const session = makeSession();

    assert.equal(queuedCompactOf(session), null);
    const first = insight.queueCompact(session, {instruction: 'a'});
    assert.equal(first.ok, true);
    assert.equal(first.merged, false);
    assert.equal(session.pendingCompact.trigger, 'manual');
    assert.equal(session.pendingCompact.instruction, 'a');
    assert.ok(world.calls.persisted >= 1);
    assert.equal(world.calls.compact.length, 0, '登记本身不执行压缩');

    const second = insight.queueCompact(session, {instruction: 'b'});
    assert.equal(second.merged, true, '单个待办：重复请求覆盖合并');
    assert.equal(session.pendingCompact.instruction, 'b');

    const cancelled = insight.cancelQueuedCompact(session);
    assert.equal(cancelled.ok, true);
    assert.equal(session.pendingCompact, null);
    assert.equal(insight.cancelQueuedCompact(session).ok, false, '没有排队项时取消不报成功');

    // 取消后再排队：槽位已清，merged 必须回到 false（否则 UI 会把一次新排队说成合并）
    const again = insight.queueCompact(session, {instruction: 'c'});
    assert.equal(again.ok, true);
    assert.equal(again.merged, false);
    assert.equal(session.pendingCompact.instruction, 'c');
});

test('手动排队：read 档 / 归档 / 消息过少拒绝，不写标记', () => {
    const insight = createAISessionInsight(makeDeps().deps);
    const read = makeSession({scope: 'read'});
    assert.equal(insight.queueCompact(read, {}).ok, false);
    assert.equal(read.pendingCompact, null);
    const archived = makeSession({archivedAt: 1});
    assert.equal(insight.queueCompact(archived, {}).ok, false);
    assert.equal(archived.pendingCompact, null);
    const few = makeSession({messages: []});
    assert.equal(insight.queueCompact(few, {}).ok, false);
    assert.equal(few.pendingCompact, null);
});

test('edit/auto 档：弹审批；批准后登记，拒绝则不登记', async () => {
    const ok = makeSession();
    const approved = await run(ok, {instruction: '保住补丁库', reason: '上下文要满了'});
    assert.equal(approved.calls.approvals.length, 1);
    // buildActionApprovalSpec 已改 import（真实现返回完整审批规格，不再经 deps 注入桩）
    assert.equal(approved.calls.approvals[0].action, 'compact_session');
    assert.match(JSON.stringify(approved.calls.approvals[0]), /保住补丁库/, 'instruction 要进审批规格');
    assert.match(JSON.stringify(approved.calls.approvals[0]), /上下文要满了/, 'reason 要进审批规格');
    assert.equal(ok.pendingCompact.trigger, 'ai');
    assert.equal(ok.pendingCompact.instruction, '保住补丁库');
    assert.ok(ok.pendingCompact.requestedAt > 0);
    assert.ok(approved.text.includes('已登记压缩'));
    assert.ok(approved.calls.persisted >= 1);

    const denied = makeSession();
    const refused = await run(denied, {}, {requestActionApproval: async () => ({approved: false})});
    assert.ok(refused.text.includes('拒绝了本次压缩'));
    assert.equal(denied.pendingCompact, null);

    const cancelled = makeSession();
    const stopped = await run(cancelled, {}, {requestActionApproval: async () => ({approved: false, cancelled: true})});
    assert.ok(stopped.text.includes('用户已停止生成'));
});

test('已勾「本会话总是允许」或 full 档：免审批直接登记', async () => {
    const granted = makeSession({compactAllowAlways: true});
    const world = await run(granted);
    assert.equal(world.calls.approvals.length, 0, '授权后不再弹卡');
    assert.ok(granted.pendingCompact);

    const full = makeSession({scope: 'full'});
    const fullWorld = await run(full);
    assert.equal(fullWorld.calls.approvals.length, 0, 'full 档直通');
    assert.ok(full.pendingCompact);
});

test('没有审批通道时拒绝登记（不能绕过用户）', async () => {
    const session = makeSession();
    const world = makeDeps({requestActionApproval: null});
    world.ctx.session = session;
    const text = await createAISessionInsight(world.deps).requestCompactAction(world.ctx, {});
    assert.ok(text.includes('没有审批通道'), text);
    assert.equal(session.pendingCompact, null);
});

test('instruction / reason 截断到 500 / 200', async () => {
    const session = makeSession();
    const {calls} = await run(session, {instruction: 'x'.repeat(900), reason: 'y'.repeat(400)});
    // 审批规格由真 buildActionApprovalSpec 构造（instruction → target、reason → source），
    // 断言改成「规格文本里带截断后的原文」，同时仍钉住登记值的长度上限。
    const specText = JSON.stringify(calls.approvals[0]);
    assert.ok(specText.includes('x'.repeat(500)), 'instruction 截断到 500 后要进审批规格');
    assert.equal(specText.includes('x'.repeat(501)), false, 'instruction 不得超过 500');
    assert.ok(specText.includes('y'.repeat(200)), 'reason 截断到 200 后要进审批规格');
    assert.equal(specText.includes('y'.repeat(201)), false, 'reason 不得超过 200');
    assert.equal(session.pendingCompact.instruction.length, 500);
    assert.equal(session.pendingCompact.reason.length, 200);
});

test('轮末消费：无标记不动作；忙则保留；空闲才执行并清标记', async () => {
    const world = makeDeps();
    const insight = createAISessionInsight(world.deps);

    const fresh = makeSession();
    assert.equal(insight.runPendingCompact(fresh), false);
    assert.equal(world.calls.compact.length, 0);

    const busy = makeSession({pendingCompact: {instruction: 'i', reason: '', requestedAt: 1, trigger: 'ai'}, idle: false});
    assert.equal(insight.runPendingCompact(busy), false);
    assert.ok(busy.pendingCompact, '忙时保留标记，等下一次轮末');
    assert.equal(world.calls.compact.length, 0);

    const idle = makeSession({pendingCompact: {instruction: 'i', reason: '', requestedAt: 1, trigger: 'ai'}});
    assert.equal(insight.runPendingCompact(idle), true);
    assert.equal(idle.pendingCompact, null, '执行后清标记');
    assert.equal(world.calls.compact.length, 1);
    assert.equal(world.calls.compact[0].byAI, true);
    assert.equal(world.calls.compact[0].instruction, 'i');
    assert.equal(world.calls.compact[0].session, idle);
});

test('轮末消费：byAI 按 trigger 决定（手动压缩不冒充 AI 发起）', () => {
    const world = makeDeps();
    const insight = createAISessionInsight(world.deps);

    const manual = makeSession({pendingCompact: {instruction: '', reason: '', requestedAt: 1, trigger: 'manual'}});
    assert.equal(insight.runPendingCompact(manual), true);
    assert.equal(world.calls.compact[0].byAI, false);

    const ai = makeSession({pendingCompact: {instruction: '', reason: '', requestedAt: 1, trigger: 'ai'}});
    assert.equal(insight.runPendingCompact(ai), true);
    assert.equal(world.calls.compact[1].byAI, true);
});

test('轮末消费：startCompact 失败要清标记并提示，不无限重试', async () => {
    const world = makeDeps();
    const insight = createAISessionInsight(world.deps);
    const session = makeSession({ok: false, pendingCompact: {instruction: '', reason: '', requestedAt: 1, trigger: 'ai'}});
    assert.equal(insight.runPendingCompact(session), false);
    assert.equal(session.pendingCompact, null);
    assert.equal(world.calls.flashes.length, 1);
    assert.ok(world.calls.flashes[0].text.includes('压缩未执行'));
    assert.equal(world.calls.flashes[0].isError, true);
});

test('轮末消费：消息在这期间变少到 仅一条则放弃（不压空会话）', async () => {
    const world = makeDeps();
    const insight = createAISessionInsight(world.deps);
    const session = makeSession({messages: [{role: 'user', content: 'a'}], pendingCompact: {instruction: '', reason: '', requestedAt: 1, trigger: 'ai'}});
    assert.equal(insight.runPendingCompact(session), false);
    assert.equal(session.pendingCompact, null);
    assert.equal(world.calls.compact.length, 0);
});

test('注册表：compact_session 是会话级记住的中危动作', () => {
    const spec: any = buildActionApprovalSpec('compact_session', {instruction: '保住补丁库', reason: ''});
    assert.equal(spec.risk, 'medium');
    assert.equal(spec.remember, 'session');
    assert.equal(spec.rememberLabel, '本会话总是允许 AI 压缩');
    assert.equal(spec.title, 'AI 请求压缩本会话上下文');
    assert.ok(spec.target.includes('保住补丁库'));
    assert.equal(spec.warnings.length, 3);
    assert.equal(buildActionApprovalSpec('compact_session', {}).source, 'AI 主动申请（未说明理由）');
});

test('留痕：登记与执行各记一行（只记是否指定焦点和原因，不含正文）', async () => {
    const logs = [];
    const session = makeSession();
    const world = makeDeps({logActivity: (action, target, detail) => logs.push({action, target, detail})});
    world.ctx.session = session;
    const insight = createAISessionInsight(world.deps);

    await insight.requestCompactAction(world.ctx, {instruction: '保住补丁库', reason: '上下文要满了'});
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0], {
        action: 'ai.compact-request',
        target: 's1',
        detail: {trigger: 'ai', messages: 8, hasFocus: true, hasReason: true},
    });

    insight.runPendingCompact(session);
    assert.equal(logs.length, 2);
    assert.equal(logs[1].action, 'ai.compact-run');
    assert.equal(logs[1].detail.ok, true);
    assert.ok(!JSON.stringify(logs).includes('m0'), '不得把消息正文写进留痕');
});

test('留痕：被拒绝时不记 request（没有发生的事实不写）', async () => {
    const logs = [];
    const session = makeSession();
    const world = makeDeps({
        logActivity: (action) => logs.push(action),
        requestActionApproval: async () => ({approved: false}),
    });
    world.ctx.session = session;
    await createAISessionInsight(world.deps).requestCompactAction(world.ctx, {});
    assert.deepEqual(logs, []);
});

test('相同重点保留意图实例，改重点递增版本', () => {
    const session = makeSession();
    const insight = createAISessionInsight(makeDeps().deps);
    insight.queueCompact(session,{instruction:'A'});
    const first = session.pendingCompact;
    insight.queueCompact(session,{instruction:'A'});
    assert.equal(session.pendingCompact,first);
    insight.queueCompact(session,{instruction:'B'});
    assert.equal(session.pendingCompact.intentId,first.intentId);
    assert.equal(session.pendingCompact.version,first.version + 1);
});

test('登记、同重点合并、AI 不覆盖手动、变更、取消和拒绝回执可关联', () => {
    const s = makeSession({scope:'edit'});
    const api = createAISessionInsight(makeDeps().deps);
    const a = api.queueCompact(s,{instruction:'用户重点'});
    const same = api.queueCompact(s,{instruction:''});
    const ai = api.queueCompact(s,{trigger:'ai',instruction:'其他'});
    assert.equal(a.status,'registered');
    assert.equal(ai.status,'merged');
    assert.equal(same.version,a.version);
    assert.equal(s.pendingCompact.instruction,'用户重点');
    assert.deepEqual(s.pendingCompact.causes,['manual','ai']);
    const updated = api.queueCompact(s,{instruction:'新重点'});
    assert.equal(updated.version,a.version+1);
    const cancel = api.cancelQueuedCompact(s);
    assert.equal(cancel.status,'cancelled');
    for (const receipt of [same,ai,updated,cancel]) {
        assert.equal(receipt.sessionId,s.id);
        assert.equal(receipt.intentId,a.intentId);
        assert.ok(receipt.reason);
    }
    s.scope = 'read';
    assert.equal(api.queueCompact(s,{}).status,'rejected');
});

test('审批等待期间降权禁止登记和执行',async()=>{
    const s = makeSession({scope:'edit'});
    const {text,calls} = await run(s,{}, {requestActionApproval:async()=>{s.scope='read';return {approved:true};}});
    assert.match(text,/权限/);
    assert.equal(s.pendingCompact,null);
    assert.equal(calls.compact.length,0);
});
