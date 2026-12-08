// 转录区增量计划器的行为契约（B1）。
//
// 覆盖方案 §8「计划器」：未变化 / 开新轮 / 同轮追加 / 中间插入 / 删除 / 末轮与流状态 /
// 无轮首残段 / 重排回退 / 同时间戳两轮 / 同对象原地变化失效 / 身份键重复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    describeTurn,
    messageRenderSig,
    planTranscriptTurns,
    turnFlagsSig,
} from '../../src/ai/chat/ai-transcript-reconcile.ts';

function user(ts: number, content = '问题') {
    return {role: 'user', ts, content, turnStartedAt: ts};
}

function assistant(ts: number, content = '', extra: any = {}) {
    return {role: 'assistant', ts, content, status: 'done', ...extra};
}

function tool(ts: number, content = 'result', extra: any = {}) {
    return {role: 'tool', ts, content, name: 'read_file', status: 'done', ...extra};
}

/** groupTurns 形状的最小替身：{user, startIndex, items:[{message, index}]}。 */
function group(userMsg: any, items: any[]) {
    return {user: userMsg, startIndex: 0, items: items.map((message, i) => ({message, index: i}))};
}

function descs(groups: any[], flags = '') {
    return groups.map((g) => describeTurn(g, flags));
}

const KEEP = {mode: 'keep'};
const REBUILD = {mode: 'rebuild'};
const APPEND = {mode: 'append'};

test('未变化：全部保留', () => {
    const u = user(1);
    const a = assistant(2, '答');
    const prev = descs([group(u, [a])]);
    const next = descs([group(u, [a])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [KEEP]);
});

test('用户消息开新轮：旧轮保留、新轮追加', () => {
    const u1 = user(1);
    const a1 = assistant(2, '答一');
    const u2 = user(3);
    const prev = descs([group(u1, [a1])]);
    const next = descs([group(u1, [a1]), group(u2, [])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [KEEP, APPEND]);
});

test('同轮追加工具与助手：只重建该轮', () => {
    const u1 = user(1);
    const a1 = assistant(2, '答一');
    const t1 = tool(3);
    const u2 = user(4);
    const prev = descs([group(u1, [a1]), group(u2, [])]);
    const next = descs([group(u1, [a1, t1]), group(u2, [])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [REBUILD, KEEP]);
});

test('同对象原地变化：签名不同即重建（不能拿两个引用比较当前值）', () => {
    const u = user(1);
    const a = assistant(2, '流式中');
    const prev = descs([group(u, [a])]);
    // 同一个对象被流式追加了正文：引用没变，字段变了。
    a.content = '流式中，而且更长了';
    const next = descs([group(u, [a])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [REBUILD]);
});

test('中间插入（steer）导致对象序列非前缀变化：全量兜底', () => {
    const u = user(1);
    const a1 = assistant(2, '答');
    const a2 = assistant(5, '答二');
    const prev = descs([group(u, [a1, a2])]);
    const steer = {...user(3, '补充'), steer: true};
    const next = descs([group(u, [a1, steer, a2])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, true);
});

test('删除轮内消息：全量兜底', () => {
    const u = user(1);
    const a1 = assistant(2, '答');
    const a2 = assistant(3, '答二');
    const prev = descs([group(u, [a1, a2])]);
    const next = descs([group(u, [a1])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, true);
});

test('整轮删除 / 重排 / 新列表变短：全量兜底', () => {
    const u1 = user(1);
    const u2 = user(3);
    const prev = descs([group(u1, [assistant(2, '一')]), group(u2, [assistant(4, '二')])]);
    assert.equal(planTranscriptTurns(prev, descs([group(u2, [])])).full, true);

    const swapped = descs([group(u2, []), group(u1, [])]);
    assert.equal(planTranscriptTurns(prev, swapped).full, true);
});

test('末轮流状态与偏好变化：只重建受影响轮', () => {
    const u = user(1);
    const a = assistant(2, '答');
    const prev = descs([group(u, [a])], turnFlagsSig({running: false}));
    const next = descs([group(u, [a])], turnFlagsSig({running: true, liveStartedAt: 9}));
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [REBUILD]);

    const collapsed = descs([group(u, [a])], turnFlagsSig({running: false, alwaysCollapse: true}));
    const plan2 = planTranscriptTurns(prev, collapsed);
    assert.deepEqual(plan2.ops, [REBUILD]);
});

test('无轮首残段按首条消息对象分配身份', () => {
    const g = {user: null, startIndex: 0, items: [{message: assistant(1, '残段'), index: 0}]};
    const d = describeTurn(g, '');
    assert.equal(d.key, g.items[0].message);
    assert.deepEqual(d.messages, [g.items[0].message]);
});

test('两条轮首消息同时间戳：分配两个独立区间', () => {
    const u1 = user(7);
    const u2 = user(7);
    assert.notEqual(u1, u2);
    const a1 = assistant(8, '一');
    const a2 = assistant(9, '二');
    const prev = descs([group(u1, [a1])]);
    const next = descs([group(u1, [a1]), group(u2, [a2])]);
    const plan = planTranscriptTurns(prev, next);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.ops, [KEEP, APPEND]);
});

test('身份键重复（同一用户对象出现两次）：全量兜底', () => {
    const u = user(1);
    const once = descs([group(u, [])]);
    const twice = descs([group(u, []), group(u, [])]);
    assert.equal(planTranscriptTurns(once, twice).full, true);
});

test('无上次基线：全量兜底', () => {
    const plan = planTranscriptTurns([], descs([group(user(1), [])]));
    assert.equal(plan.full, true);
});

test('消息签名覆盖状态 / 审批 / 工具结果字段', () => {
    const base = tool(1, '结果');
    const before = messageRenderSig(base);
    assert.notEqual(before, messageRenderSig({...base, status: 'running'}));
    assert.notEqual(before, messageRenderSig({...base, content: '结果（更新）'}));
    assert.notEqual(before, messageRenderSig({...base, approval: {state: 'pending'}}));
    assert.notEqual(before, messageRenderSig({...base, agent: {state: 'running'}}));
    assert.notEqual(before, messageRenderSig({...base, bg: {state: 'running'}}));
    assert.notEqual(before, messageRenderSig({...base, usage: {totalTokens: 42}}));
    // 相同字段、不同对象：签名一致（身份由对象引用比较负责，签名不掺引用）
    assert.equal(before, messageRenderSig({...base}));
});
