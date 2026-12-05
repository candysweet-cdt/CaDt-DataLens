// ai-plan-cleanup 模块测试：计划文件清除后的会话侧收尾。
// 锁三件事：① 只清本窗口内存里的会话（附录 B3：别窗口会话改内存会被旧快照写回）；
// ② 所有命中会话都写墓碑（跨窗口兜底）；③ 守卫按「墓碑 ≥ 计划 ts」拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIPlanCleanup} from '../../../src/ai/session/ai-plan-cleanup.ts';

function makeDeps(overrides: any = {}) {
    const sessions = overrides.sessions || [
        {id: 'local-1', activePlan: {ts: 1000, markdown: '# 旧计划'}},
        {id: 'local-2', activePlan: null},
    ];
    const calls = {persisted: 0, marked: [], clearedAt: {}};
    const deps = {
        sessions: () => sessions,
        persistSessions: () => { calls.persisted += 1; },
        backend: () => ({
            async AISessionPlanClearedAt(id) { return calls.clearedAt[id] || 0; },
            async AISessionMarkPlanCleared(ids) { calls.marked.push(...ids); return 1764000000000; },
        }),
        ...overrides,
    };
    return {deps, sessions, calls};
}

test('applyDeleted：本窗口会话清 activePlan 并持久化', async () => {
    const {deps, sessions, calls} = makeDeps();
    const mod = createAIPlanCleanup(deps);
    const result = await mod.applyDeleted(['local-1']);
    assert.deepEqual(result.cleared, ['local-1']);
    assert.equal(sessions[0].activePlan, null, 'activePlan 必须清成 null（回注与 openPlan 都读它）');
    assert.equal(calls.persisted, 1, '清过 activePlan 必须持久化');
    assert.deepEqual(calls.marked, ['local-1'], '墓碑对所有命中会话都写');
});

test('applyDeleted：别窗口 / 已删会话只写墓碑，不动本窗口会话对象', async () => {
    const {deps, sessions, calls} = makeDeps();
    const mod = createAIPlanCleanup(deps);
    const result = await mod.applyDeleted(['foreign-9', 'local-2']);
    assert.deepEqual(result.cleared, [], '没有本地会话带计划 → 不清任何东西');
    assert.deepEqual(calls.marked.sort(), ['foreign-9', 'local-2']);
    assert.equal(calls.persisted, 0, '没改内存就不该 persistSessions（避免把旧态写回）');
    assert.equal(sessions[0].activePlan !== null, true, '未命中的会话不受影响');
});

test('applyDeleted：去重 + 空值过滤，没有 id 时不写任何东西', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIPlanCleanup(deps);
    const empty = await mod.applyDeleted([]);
    assert.deepEqual(empty, {cleared: [], marked: 0});
    assert.deepEqual(calls.marked, []);
    const dup = await mod.applyDeleted(['local-2', 'local-2', '  ', null]);
    assert.deepEqual(dup.cleared, []);
    assert.deepEqual(calls.marked, ['local-2']);
});

test('planClearedAt / blocksOpen：墓碑时间与计划 ts 的比较', async () => {
    const {deps, calls} = makeDeps();
    calls.clearedAt['local-1'] = 2000;
    const mod = createAIPlanCleanup(deps);
    const clearedAt = await mod.planClearedAt('local-1');
    assert.equal(clearedAt, 2000);
    assert.equal(mod.blocksOpen(clearedAt, {ts: 1000}), true, '标记晚于计划 → 拒绝');
    assert.equal(mod.blocksOpen(clearedAt, {ts: 3000}), false, '计划比标记新（重新规划）→ 放行');
    assert.equal(mod.blocksOpen(await mod.planClearedAt('local-2'), {ts: 100}), false, '没有标记不拦');
    assert.equal(mod.blocksOpen(0, null), false);
});

test('planClearedAt：绑定缺失或报错时按「没有标记」处理（不阻断打开计划）', async () => {
    const noBinding = createAIPlanCleanup({
        sessions: () => [],
        persistSessions: () => {},
        backend: () => ({}),
    });
    assert.equal(await noBinding.planClearedAt('x'), 0);
    const failing = createAIPlanCleanup({
        sessions: () => [],
        persistSessions: () => {},
        backend: () => ({
            async AISessionPlanClearedAt() { throw new Error('boom'); },
            async AISessionMarkPlanCleared() { throw new Error('boom'); },
        }),
    });
    assert.equal(await failing.planClearedAt('x'), 0);
    // 墓碑写失败只 flash，不让清理流程失败（主路径已清 activePlan）
    let flashed = '';
    const flashDeps = {
        sessions: () => [],
        persistSessions: () => {},
        backend: () => ({
            async AISessionMarkPlanCleared() { throw new Error('boom'); },
        }),
        flash: (msg) => { flashed = msg; },
    };
    const mod = createAIPlanCleanup(flashDeps);
    assert.equal(await mod.markCleared(['a']), 0);
    assert.match(flashed, /计划清除标记写入失败/);
});
