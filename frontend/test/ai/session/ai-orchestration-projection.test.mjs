// ai-orchestration-projection.test.mjs —— 编排快照投影的纯计算测试。
//
// 2026-12-03 架构评估提交 3：这 88 行原先是「边遍历边就地写」，零测试。拆成纯计算后
// 第一次能直接断言「给这份快照 + 这批会话，谁该变成什么状态、谁该被归档」。
//
// 四条语义各自对应一条测试（都是踩过的坑）：
//   ① 重放相同快照不产生变更（宿主据此不重复落盘）；
//   ② 缺 summary 时保留旧值，不用 null 清空进度徽标；
//   ③ 旧 attempt 的快照不覆盖新 attempt 的投影；
//   ④ 当前查看 / 运行中 / 未落后的会话都不归档。
import test from 'node:test';
import assert from 'node:assert/strict';

import {projectOrchestrationSnapshot} from '../../../src/ai/session/ai-orchestration-projection.ts';

const ORC = 'o1';

function batch(id, over = {}) {
    return {id, kind: 'work', status: 'pending', attempts: 1, title: '批次 ' + id, ...over};
}

function orcSession(id, orc, over = {}) {
    return {id, orchestration: {id: ORC, ...orc}, ...over};
}

function project(sessions, {batches = [], summary = null, parentSessionId = '', activeSessionId = '', busy = {}} = {}) {
    return projectOrchestrationSnapshot({
        orchestrationId: ORC,
        parentSessionId,
        summary,
        batches,
        sessions,
        activeSessionId,
        isBusy: (sessionId) => !!busy[sessionId],
    });
}

// ---------- 排序规则 ----------

test('order：普通批按快照下标、最终审排最后、普通审排在它的 work 之后', () => {
    const batches = [
        batch('w1'),
        batch('w2'),
        batch('r1', {kind: 'review', reviewOf: 'w1'}),
        batch('fr', {kind: 'review', finalReview: true}),
    ];
    const sessions = [
        orcSession('s1', {batchId: 'w1'}),
        orcSession('s2', {batchId: 'w2'}),
        orcSession('s3', {batchId: 'r1'}),
        orcSession('s4', {batchId: 'fr'}),
    ];
    const out = project(sessions, {batches});
    const orderOf = (id) => out.updates.find((u) => u.sessionId === id).order;
    assert.equal(orderOf('s1'), 0);
    assert.equal(orderOf('s2'), 1);
    assert.equal(orderOf('s3'), 0.5, '审 r1 排在工作批 w1（下标 0）之后');
    assert.equal(orderOf('s4'), 1003, '最终审排在所有批次之后（1000 + 它在快照里的下标 3）');
});

test('order：reviewOf 指向不存在的批次时排 0.5（不抛错）', () => {
    const batches = [batch('r1', {kind: 'review', reviewOf: '不存在'})];
    const out = project([orcSession('s1', {batchId: 'r1'})], {batches});
    assert.equal(out.updates[0].order, 0.5);
});

// ---------- ① 重放不产生变更 ----------

test('重放相同快照：order 与状态都没变 → touched=false、updates 为空', () => {
    const batches = [batch('w1', {status: 'running'})];
    const session = orcSession('s1', {batchId: 'w1', order: 0});
    session._orchestrationBatchStatus = {status: 'running', failureReason: '', attempts: 1, title: '批次 w1'};
    const out = project([session], {batches});
    assert.equal(out.touched, false, '宿主据此不重复落盘 / 重画');
    assert.deepEqual(out.updates, []);
    assert.equal(out.archivedAny, false);
});

test('状态字段任一变化都算 touched（status / failureReason / attempts / title）', () => {
    for (const [field, value] of [['status', 'done'], ['failureReason', '炸了'], ['attempts', 2], ['title', '换名']]) {
        const batches = [batch('w1', {status: 'running', [field]: value})];
        const session = orcSession('s1', {batchId: 'w1', order: 0});
        session._orchestrationBatchStatus = {status: 'running', failureReason: '', attempts: 1, title: '批次 w1'};
        const out = project([session], {batches});
        assert.equal(out.touched, true, field + ' 变化要算 touched');
        assert.ok(out.updates[0].batchStatus, field + ' 要进更新清单');
    }
});

// ---------- ② summary 语义 ----------

test('summary：缺省时保留旧值（不能用 null 清空进度徽标）', () => {
    const parent = {id: 'p1', _orchestrationSummary: {done: 3, total: 5}};
    const out = project([parent], {parentSessionId: 'p1', summary: null});
    assert.equal(out.touched, false);
    assert.deepEqual(out.updates, [], '有旧值就不写，更不许清成 null');
});

test('summary：旧值不存在时补 null，但**不**置 touched', () => {
    const parent = {id: 'p1'};
    const out = project([parent], {parentSessionId: 'p1', summary: null});
    assert.equal(out.touched, false, '归 null 不是可见变化');
    assert.equal(out.updates.length, 1);
    assert.equal('summary' in out.updates[0], true);
    assert.equal(out.updates[0].summary, null);
});

test('summary：内容变了才写（同内容重放不算变化）', () => {
    const same = {id: 'p1', _orchestrationSummary: {done: 1, total: 2}};
    assert.equal(project([same], {parentSessionId: 'p1', summary: {done: 1, total: 2}}).touched, false,
        '内容相同 —— 即使不是同一对象引用也不算变化');

    const diff = {id: 'p1', _orchestrationSummary: {done: 1, total: 2}};
    const out = project([diff], {parentSessionId: 'p1', summary: {done: 2, total: 2}});
    assert.equal(out.touched, true);
    assert.deepEqual(out.updates[0].summary, {done: 2, total: 2});
});

test('summary：仲裁者会话（role=arbiter）同样挂 summary', () => {
    const arbiter = orcSession('a1', {role: 'arbiter'});
    const out = project([arbiter], {summary: {done: 1}});
    assert.deepEqual(out.updates[0].summary, {done: 1});
});

test('summary：只给发起会话与仲裁者，普通批次会话不挂', () => {
    const sessions = [
        {id: 'other'},
        orcSession('s1', {batchId: 'w1'}),
    ];
    const out = project(sessions, {batches: [batch('w1')], parentSessionId: 'p1', summary: {done: 1}});
    for (const update of out.updates) {
        assert.equal('summary' in update, false, update.sessionId + ' 不该拿到 summary');
    }
});

// ---------- ③ attempt 保护 ----------

test('旧 attempt 的快照不覆盖新 attempt 的投影（但 order 照常更新）', () => {
    const batches = [batch('w1', {status: 'done', attempts: 1})];
    const session = orcSession('s1', {batchId: 'w1', attempt: 2, order: 99});
    session._orchestrationBatchStatus = {status: 'running', failureReason: '', attempts: 2, title: '第 2 次'};
    const out = project([session], {batches});
    const update = out.updates[0];
    assert.equal(update.order, 0, 'order 仍然更新');
    assert.equal('batchStatus' in update, false, '旧 attempt（1 < 2）的状态不许覆盖');
});

test('attempt 相等时允许更新（同一 attempt 的进度推进）', () => {
    const batches = [batch('w1', {status: 'done', attempts: 2})];
    const session = orcSession('s1', {batchId: 'w1', attempt: 2, order: 1});
    session._orchestrationBatchStatus = {status: 'running', failureReason: '', attempts: 2, title: '批次 w1'};
    const out = project([session], {batches});
    assert.equal(out.updates[0].batchStatus.status, 'done');
    assert.equal(out.touched, true);
});

test('快照里没有这个批次：batchStatus 清成 null（会话被移出编排）', () => {
    const session = orcSession('s1', {batchId: '已删除的批次', order: 3});
    session._orchestrationBatchStatus = {status: 'done', failureReason: '', attempts: 1, title: 'x'};
    const out = project([session], {batches: []});
    assert.equal(out.updates[0].batchStatus, null);
    assert.equal(out.touched, true);
});

// ---------- ④ 归档判定 ----------

test('归档：只归档落后于当前 attempt 的旧会话', () => {
    // 同一 batch 重派：后端当前绑定 s-new，s-old 是 attempt 1，快照 attempts=2
    const batches = [batch('w1', {attempts: 2, sessionId: 's-new'})];
    const sessions = [
        orcSession('s-old', {batchId: 'w1', attempt: 1}),
        orcSession('s-new', {batchId: 'w1', attempt: 2}),
    ];
    const out = project(sessions, {batches});
    assert.deepEqual(out.archives, ['s-old']);
    assert.equal(out.archivedAny, true);
});

test('归档：当前查看的会话不归档（用户正看着它）', () => {
    const batches = [batch('w1', {attempts: 2, sessionId: 's-new'})];
    const sessions = [orcSession('s-old', {batchId: 'w1', attempt: 1})];
    const out = project(sessions, {batches, activeSessionId: 's-old'});
    assert.deepEqual(out.archives, []);
});

test('归档：正在运行的会话不归档', () => {
    const batches = [batch('w1', {attempts: 2, sessionId: 's-new'})];
    const sessions = [orcSession('s-old', {batchId: 'w1', attempt: 1})];
    const out = project(sessions, {batches, busy: {'s-old': true}});
    assert.deepEqual(out.archives, []);
});

test('归档：快照早于 StartBatch 到达时不误归档当前 attempt', () => {
    // batch.sessionId 还指向上一个会话，而 s-cur 的 attempt 已经 >= 快照的 attempts
    const batches = [batch('w1', {attempts: 1, sessionId: 's-prev'})];
    const sessions = [
        orcSession('s-prev', {batchId: 'w1', attempt: 1}),
        orcSession('s-cur', {batchId: 'w1', attempt: 2}),
    ];
    const out = project(sessions, {batches});
    assert.deepEqual(out.archives, [], '两个都不该被归档：一个相等、一个更新');
});

test('归档：已归档的会话不重复归档；没有当前绑定时一个都不归档', () => {
    const archived = orcSession('s-old', {batchId: 'w1', attempt: 1}, {archivedAt: 123});
    const out1 = project([archived], {batches: [batch('w1', {attempts: 2, sessionId: 's-new'})]});
    assert.deepEqual(out1.archives, []);

    const out2 = project([orcSession('s-old', {batchId: 'w1', attempt: 1})], {batches: [batch('w1', {attempts: 2})]});
    assert.deepEqual(out2.archives, [], '没有 sessionId 绑定就没有「当前 attempt」可争');
});

test('归档：别的编排 / 别的 batch 的会话不受影响', () => {
    const batches = [batch('w1', {attempts: 2, sessionId: 's-new'})];
    const sessions = [
        {id: 'x1', orchestration: {id: '别的编排', batchId: 'w1', attempt: 1}},
        {id: 'x2', orchestration: {id: ORC, batchId: '别的批次', attempt: 1}},
        {id: 'x3', orchestration: null},
        null,
    ];
    const out = project(sessions, {batches});
    assert.deepEqual(out.archives, []);
});

test('归档与字段更新可以同时发生（touched 只报一次，但两类结果都在）', () => {
    const batches = [batch('w1', {attempts: 2, sessionId: 's-new', status: 'running'})];
    const sessions = [
        orcSession('s-old', {batchId: 'w1', attempt: 1, order: 0}),
        orcSession('s-new', {batchId: 'w1', attempt: 2, order: 0}),
    ];
    const out = project(sessions, {batches});
    assert.equal(out.archivedAny, true);
    assert.equal(out.touched, true);
    assert.deepEqual(out.archives, ['s-old']);
});

// ---------- 边界 ----------

test('空输入安全：没有会话 / batches 不是数组 / 缺编排 id', () => {
    assert.deepEqual(project([], {}), {touched: false, archivedAny: false, updates: [], archives: []});
    const out = projectOrchestrationSnapshot({
        orchestrationId: null,
        parentSessionId: null,
        summary: null,
        batches: '不是数组',
        sessions: [null, undefined, {id: 'a'}],
        activeSessionId: '',
        isBusy: () => false,
    });
    assert.deepEqual(out, {touched: false, archivedAny: false, updates: [], archives: []});
});

test('会话没有 id 时也不崩（磁盘脏数据兜底）', () => {
    const out = project([{orchestration: {id: ORC, batchId: 'w1'}}], {batches: [batch('w1')]});
    assert.equal(out.updates.length, 1);
    assert.equal(out.updates[0].sessionId, undefined);
});
