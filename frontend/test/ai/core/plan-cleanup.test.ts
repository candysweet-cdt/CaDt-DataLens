// plan-cleanup 纯函数测试：文件名解析 / 分类（孤儿·活跃·temp·pending·残留）/ 阈值边界 /
// 特殊字符会话 id 的 slug 匹配 / 清单排序与汇总 / 墓碑守卫。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PLAN_TTL_DAYS_DEFAULT,
    buildPlanCleanupList,
    classifyPlanEntry,
    parsePlanFileName,
    planCleanupPath,
    planCleanupTotals,
    planSlugIndex,
    shouldBlockPlanOpen,
} from '../../../src/ai/core/plan-cleanup.ts';
import {planFileRelPath} from '../../../src/ai/core/ai-plan-file.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();

function file(name, ageDays, size = 1024) {
    return {name, mtimeMs: NOW - ageDays * DAY, size};
}

test('parsePlanFileName：只认 plan-<slug>.md', () => {
    assert.deepEqual(parsePlanFileName('plan-session-abc.md'), {name: 'plan-session-abc.md', slug: 'session-abc'});
    assert.deepEqual(parsePlanFileName('plan-a..b.md'), null, '含 .. 一律拒绝（与 Go 校验同口径）');
    for (const bad of [
        'plan-.md',            // 空 slug
        'plan.md',             // 没有 plan- 前缀 + slug
        'Plan-abc.md',         // 前缀大小写不符
        'plan-abc.MD',         // 后缀大小写不符
        'notes.md',
        '../plan-abc.md',
        'plan-../abc.md',
        'D:\\ws\\.cadt\\plan\\plan-abc.md',
        'plan-abc.md.bak',
        ' plan-abc.md',
        '',
        null,
        undefined,
    ]) {
        assert.equal(parsePlanFileName(bad), null, '应拒绝：' + String(bad));
    }
});

test('planCleanupPath：工作区根 + .cadt/plan 拼绝对路径，非法名返回空', () => {
    assert.equal(planCleanupPath('D:\\repo', 'plan-s1.md'), 'D:\\repo/.cadt/plan/plan-s1.md');
    assert.equal(planCleanupPath('D:/repo/', 'plan-s1.md'), 'D:/repo/.cadt/plan/plan-s1.md');
    assert.equal(planCleanupPath('', 'plan-s1.md'), '');
    assert.equal(planCleanupPath('D:/repo', '../evil.md'), '');
});

test('planSlugIndex：对每个会话 id 调 planSessionSlug（清洗不可逆，不能反查）', () => {
    const index = planSlugIndex([
        {id: 'session:with/slashes', title: '奇怪 id'},
        {id: 'plain-1', title: '普通'},
        {id: '', title: '没有 id'},
    ]);
    assert.deepEqual([...(index.get('session-with-slashes') || [])].map((s) => s.id), ['session:with/slashes']);
    assert.deepEqual([...(index.get('plain-1') || [])].map((s) => s.id), ['plain-1']);
    assert.equal(index.has(''), false, '空 id 不进索引（slug 会回落 session，不能把空 id 当会话）');
});

test('classifyPlanEntry：孤儿默认勾选（唯一默认项）', () => {
    const entry = classifyPlanEntry(file('plan-gone-session.md', 3), {slugIndex: planSlugIndex([{id: 'alive'}]), now: NOW});
    assert.equal(entry.kind, 'orphan');
    assert.equal(entry.defaultChecked, true);
    assert.deepEqual(entry.sessionIds, []);
});

test('classifyPlanEntry：原始 id 含特殊字符时 slug 匹配仍命中（不误判孤儿）', () => {
    const sessions = [{id: 'session:with/slashes', title: '特殊 id 会话', activePlan: {status: 'approved', title: '计划 A'}}];
    const name = planFileRelPath('session:with/slashes').split('/').pop();
    const entry = classifyPlanEntry(file(name, 90), {slugIndex: planSlugIndex(sessions), now: NOW});
    assert.equal(entry.kind, 'active');
    assert.equal(entry.defaultChecked, false);
    assert.equal(entry.title, '计划 A', '标题优先取 activePlan.title');
    assert.deepEqual(entry.sessionIds, ['session:with/slashes']);
});

test('classifyPlanEntry：pending / stale 两种都不默认勾选', () => {
    // 表驱动用例的 session 是两种不同形状的鸭子对象 → 数组放宽
    const cases: any[] = [
        [{id: 'p1', activePlan: {status: 'pending', title: '待批'}}, 'pending'],
        [{id: 's1', title: '没有计划'}, 'stale'],
    ];
    for (const [session, kind] of cases) {
        const name = planFileRelPath(session.id).split('/').pop();
        const entry = classifyPlanEntry(file(name, 1), {slugIndex: planSlugIndex([session]), now: NOW});
        assert.equal(entry.kind, kind, session.id + ' 应判为 ' + kind);
        assert.equal(entry.defaultChecked, false, kind + ' 不该默认勾选');
    }
});

test('classifyPlanEntry：历史 temp 档案不参与索引，同 slug 的普通会话仍按在用处理', () => {
    // 清洗不可逆：两个不同 id 可能撞成同一 slug。历史 temp 档案被跳过，普通会话照常命中。
    const sessions = [
        {id: 'a:1', temp: true, title: '临时'},
        {id: 'a-1', activePlan: {status: 'approved', title: '在用'}},
    ];
    const name = planFileRelPath('a-1').split('/').pop();
    const entry = classifyPlanEntry(file(name, 2), {slugIndex: planSlugIndex(sessions), now: NOW});
    assert.equal(entry.slug, 'a-1');
    assert.equal(entry.kind, 'active');
    assert.equal(planSlugIndex([sessions[0]]).size, 0, '历史 temp 档案不参与索引');
});

test('classifyPlanEntry：仅历史 temp 档案在用的计划文件按孤儿处理（默认勾选）', () => {
    const sessions = [{id: 't1', temp: true, title: '临时'}];
    const name = planFileRelPath('t1').split('/').pop();
    const entry = classifyPlanEntry(file(name, 1), {slugIndex: planSlugIndex(sessions), now: NOW});
    assert.equal(entry.kind, 'orphan');
    assert.equal(entry.defaultChecked, true);
    assert.deepEqual(entry.sessionIds, []);
});

test('classifyPlanEntry：mtime 阈值边界（默认 30 天，恰好到期算过期）', () => {
    const justOver = classifyPlanEntry(file('plan-x.md', PLAN_TTL_DAYS_DEFAULT + 0.001), {slugIndex: planSlugIndex([]), now: NOW});
    const exactly = classifyPlanEntry(file('plan-x.md', PLAN_TTL_DAYS_DEFAULT), {slugIndex: planSlugIndex([]), now: NOW});
    const under = classifyPlanEntry({name: 'plan-x.md', mtimeMs: NOW - PLAN_TTL_DAYS_DEFAULT * DAY + 1, size: 1}, {slugIndex: planSlugIndex([]), now: NOW});
    assert.equal(justOver.expired, true);
    assert.equal(exactly.expired, true, '恰好满 30 天算过期');
    assert.equal(under.expired, false);
    assert.equal(justOver.kind, 'orphan', '阈值不改变分类，只是标记');
    // mtime 未知（0）按「不过期」处理：不能凭缺失数据暗示可删
    assert.equal(classifyPlanEntry({name: 'plan-x.md', mtimeMs: 0, size: 0}, {slugIndex: planSlugIndex([]), now: NOW}).expired, false);
});

test('classifyPlanEntry：ttlDays 可配，非法值回落默认', () => {
    const entry = classifyPlanEntry(file('plan-x.md', 2), {slugIndex: planSlugIndex([]), now: NOW, ttlDays: 1});
    assert.equal(entry.expired, true);
    const fallback = classifyPlanEntry(file('plan-x.md', 2), {slugIndex: planSlugIndex([]), now: NOW, ttlDays: 0});
    assert.equal(fallback.expired, false, '0 / 负值回落默认 30 天');
});

test('classifyPlanEntry：非法文件名标「未识别」且不纳入', () => {
    const entry = classifyPlanEntry({name: 'notes.md', mtimeMs: NOW, size: 10}, {slugIndex: planSlugIndex([]), now: NOW});
    assert.equal(entry.kind, 'invalid');
    assert.equal(entry.defaultChecked, false);
    assert.equal(entry.sessionIds.length, 0);
});

test('buildPlanCleanupList：默认勾选在前，同类按 mtime 从旧到新', () => {
    const sessions = [
        {id: 'live-1', title: '在用', activePlan: {status: 'approved', title: '在用计划'}},
        {id: 'temp-1', temp: true, title: '临时'},
    ];
    const files = [
        {name: planFileRelPath('live-1').split('/').pop(), mtimeMs: NOW - 5 * DAY, size: 500},
        {name: planFileRelPath('temp-1').split('/').pop(), mtimeMs: NOW - 2 * DAY, size: 300},
        {name: 'plan-orphan-new.md', mtimeMs: NOW - 1 * DAY, size: 200},
        {name: 'plan-orphan-old.md', mtimeMs: NOW - 40 * DAY, size: 700},
        {name: 'stray.txt', mtimeMs: NOW - 60 * DAY, size: 1},
    ];
    const list = buildPlanCleanupList({files, sessions, now: NOW});
    // temp-1 是历史 temp 档案 → 计划文件归孤儿（默认勾选），与其它孤儿按 mtime 从旧到新排
    assert.deepEqual(list.map((e) => e.name), [
        'plan-orphan-old.md',
        planFileRelPath('temp-1').split('/').pop(),
        'plan-orphan-new.md',
        planFileRelPath('live-1').split('/').pop(),
        'stray.txt',
    ]);
    assert.equal(list[0].expired, true, '40 天前的孤儿标过期');
    assert.equal(list[1].kind, 'orphan', '历史 temp 档案的计划文件按孤儿处理');
    assert.equal(list[1].defaultChecked, true);
    assert.equal(list[2].expired, false);
});

test('planCleanupTotals：清单与勾选汇总', () => {
    const list = buildPlanCleanupList({
        files: [
            {name: 'plan-a.md', mtimeMs: NOW, size: 100},
            {name: 'plan-b.md', mtimeMs: NOW, size: 250},
        ],
        sessions: [],
        now: NOW,
    });
    const totals = planCleanupTotals(list, new Set(['plan-b.md']));
    assert.equal(totals.count, 2);
    assert.equal(totals.bytes, 350);
    assert.equal(totals.orphanCount, 2);
    assert.equal(totals.selectedCount, 1);
    assert.equal(totals.selectedBytes, 250);
    assert.deepEqual(planCleanupTotals([], null), {count: 0, bytes: 0, orphanCount: 0, selectedCount: 0, selectedBytes: 0});
});

test('shouldBlockPlanOpen：墓碑不早于计划 ts 才拦（新计划可重新打开）', () => {
    assert.equal(shouldBlockPlanOpen(0, 1000), false, '没有标记不拦');
    assert.equal(shouldBlockPlanOpen(2000, 1000), true, '标记晚于计划 → 拦');
    assert.equal(shouldBlockPlanOpen(1000, 1000), true, '同一时刻按拦处理（宁可拒绝，不复活）');
    assert.equal(shouldBlockPlanOpen(1000, 2000), false, '计划比标记新（重新规划过）→ 放行');
    assert.equal(shouldBlockPlanOpen(1000, 0), true, '计划时间未知 → 拦');
    assert.equal(shouldBlockPlanOpen(null, 5), false);
});
