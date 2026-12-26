// ai-schedule-plan.test.ts：定时任务编辑器候选/预览/摘要纯函数表驱动测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildTargetChoices, buildScopeChoices, previewOnce, previewInterval, previewCron, buildScheduleSummary,
} from '../../src/ai/settings/ai-schedule-plan.ts';

test('buildTargetChoices：首项固定每次新建会话，其余只留干净标题、ID 进 keywords', () => {
    const list = buildTargetChoices({
        preselectId: 'session-bbb22222',
        sessions: [
            {id: 'session-aaa11111', title: '较早会话'},
            {id: 'session-bbb22222', title: 'Git 提交与推送配置流程'},
            {id: 'session-ccc33333', title: '归档会话', archivedAt: 123},
        ],
        activityOf: () => 0, // 全 0 保序：按原顺序
    });
    assert.equal(list[0].value, '');
    assert.equal(list[0].label, '每次新建会话');
    const ids = list.slice(1).map((o) => o.value);
    assert.deepEqual(ids, ['session-aaa11111', 'session-bbb22222', 'session-ccc33333']);
    for (const o of list.slice(1)) {
        assert.ok(!o.label.includes('唤醒会话'), '不得再带唤醒会话前缀');
        assert.ok(!o.label.includes('session-'), '不得把 session id 拼进标题');
        assert.ok(o.keywords.some((k) => k.startsWith('session-')), 'keywords 必须包含会话 ID 供搜索');
    }
    assert.equal(list[3].label, '归档会话（已归档）');
});

test('buildTargetChoices：预选会话不在列表时补兜底，activityOf 决定活跃排序', () => {
    const list = buildTargetChoices({
        preselectId: 'session-missing99',
        sessions: [{id: 's-low', title: '低频'}, {id: 's-high', title: '高频'}],
        activityOf: (s: any) => (s.id === 's-high' ? 20 : 10),
        titleOf: () => '兜底标题',
    });
    assert.equal(list[1].value, 'session-missing99');
    assert.equal(list[1].label, '兜底标题');
    assert.deepEqual(list.slice(2).map((o) => o.value), ['s-high', 's-low']);
});

test('buildScopeChoices：保留五档但超上限禁用并标注，当前档不可选回落 inherit', () => {
    const r = buildScopeChoices({targetScope: 'read', creatorScope: 'edit', bound: true, current: 'full'});
    assert.equal(r.options.length, 5);
    assert.equal(r.value, 'inherit');
    assert.deepEqual(r.options.map((o) => !!o.disabled), [false, false, false, true, true]);
    assert.ok(r.options[4].label.includes('超出上限'));
    const ok = buildScopeChoices({targetScope: '', creatorScope: 'full', bound: false, current: 'auto'});
    assert.equal(ok.value, 'auto');
    assert.ok(ok.options.every((o) => !o.disabled));
});

test('预览函数：倒计时/日期时间/间隔/Cron 正常与异常分支', () => {
    const now = new Date(2026, 11, 26, 6, 0, 0);
    const cd = previewOnce({mode: 'countdown', minutes: '20', now});
    assert.equal(cd.ok, true);
    assert.match(cd.text, /06:20/);
    assert.equal(previewOnce({mode: 'countdown', minutes: '0', now}).ok, false);
    assert.equal(previewOnce({mode: 'datetime', datetime: '2026-12-25 09:00', now}).ok, false, '过去时刻拒绝');

    assert.equal(previewInterval('30', now).ok, true);
    assert.equal(previewInterval('0', now).ok, false);
    assert.equal(previewInterval('99999999', now).ok, false);

    const cr = previewCron('0 9 * * 1-5', now);
    assert.equal(cr.ok, true);
    assert.match(cr.text, /2026-12-28 09:00/); // 周五 06:00 之后下一个工作日 09:00 是周一
    assert.equal(previewCron('bad cron', now).ok, false);
});

test('buildScheduleSummary：时间 · 目标 · 权限 · 次数组合与 0 不限次数', () => {
    const now = new Date(2026, 11, 26, 6, 0, 0);
    const s1 = buildScheduleSummary({
        kind: 'once', onceMode: 'countdown', minutes: 20, datetime: '',
        intervalMinutes: '', cron: '', targetTitle: '门禁会话', scope: 'inherit', maxRuns: 1, now,
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.text, '20 分钟后（06:20）触发 · 唤醒「门禁会话」 · 权限继承 · 执行 1 次');

    const s2 = buildScheduleSummary({
        kind: 'interval', onceMode: 'countdown', minutes: '', datetime: '',
        intervalMinutes: 30, cron: '', targetTitle: '', scope: 'auto', maxRuns: 0, now,
    });
    assert.equal(s2.text, '每 30 分钟触发 · 新建会话 · 权限：自动审批 · 不限次数');

    const bad = buildScheduleSummary({
        kind: 'once', onceMode: 'countdown', minutes: 0, datetime: '',
        intervalMinutes: '', cron: '', targetTitle: '', scope: 'inherit', maxRuns: 2, now,
    });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /正数/);
});
