// app-action-catalog.test.ts：动作单一来源的结构自检 + 模糊查询行为。
// app-operations 技能索引与 query_app_action 工具都从本模块派生，这里钉住它们的契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    APP_ACTION_SPECS, APP_ACTION_GROUPS, queryAppActions, appActionSkillText, appActionDomainText,
} from '../../../src/ai/core/app-action-catalog.ts';
import {SLIM_PRUNE_THRESHOLD} from '../../../src/ai/chat/ai-context-slim.ts';

test('APP_ACTION_SPECS：107 条、名字唯一、分组都在清单里、detail 非空', () => {
    assert.equal(APP_ACTION_SPECS.length, 107, '动作条数应为 107（增减动作要同步本断言）');
    const names = APP_ACTION_SPECS.map((s) => s.name);
    assert.equal(new Set(names).size, names.length, '动作名不能重复');
    const groups = new Set(APP_ACTION_GROUPS.map((g) => g.key));
    for (const spec of APP_ACTION_SPECS) {
        assert.ok(groups.has(spec.group), spec.name + ' 的分组 ' + spec.group + ' 不在 APP_ACTION_GROUPS');
        assert.ok(spec.detail.length > 0, spec.name + ' 的 detail 不能为空');
        assert.ok(spec.summary.length > 0, spec.name + ' 的 summary 不能为空');
        assert.ok(Array.isArray(spec.keywords), spec.name + ' 的 keywords 应是数组');
    }
});

test('queryAppActions：按动作名精确/包含命中', () => {
    assert.equal(queryAppActions('ai_new_session')[0].name, 'ai_new_session', '全等命中排第一');
    const byName = queryAppActions('session', undefined, 20).map((s) => s.name);
    assert.ok(byName.includes('ai_new_session'), '名字包含命中');
    assert.ok(byName.indexOf('ai_new_session') < byName.indexOf('compact_session') || !byName.includes('compact_session'),
        '名字命中优先级应高于描述命中');
});

test('轻量窗：模型可发现六个动作，未保存内容不在能力边界内', () => {
    const matches = queryAppActions('轻量窗').map(s => s.name);
    assert.deepEqual(matches.sort(), ['close_light_window', 'focus_light_window', 'get_light_window', 'list_light_windows',
        'open_light_window', 'switch_light_window_file']);
    assert.match(appActionSkillText(), /不能读取轻量窗的未保存正文/);
    assert.ok(!APP_ACTION_SPECS.some(s => s.name === 'read_light_window_buffer'));
});

test('queryAppActions：中文关键词命中', () => {
    assert.equal(queryAppActions('开新会话')[0].name, 'ai_new_session', '中文别名应命中 ai_new_session');
    const memo = queryAppActions('便签', undefined, 20).map((s) => s.name);
    assert.ok(memo.includes('get_memo') && memo.includes('add_memo'), '便签应命中多个 memo 动作');
});

test('queryAppActions：英文关键词与描述文本命中', () => {
    assert.ok(queryAppActions('screenshot').some((s) => s.name === 'screenshot'), '英文名命中');
    assert.ok(queryAppActions('多模态附件').some((s) => s.name === 'get_memo'), '描述文本命中');
});

test('queryAppActions：group 过滤与 limit', () => {
    const groupHits = queryAppActions('', 'group', 20);
    assert.ok(groupHits.length > 0 && groupHits.every((s) => s.group === 'group'), 'group 过滤只返回该域');
    assert.equal(queryAppActions('', undefined, 3).length, 3, 'limit 应生效');
    assert.deepEqual(queryAppActions('绝无此动作xyz'), [], '无命中返回空数组');
});

test('appActionSkillText：含全部动作名、动作表段、查询指引，且不超过截断阈值', () => {
    const text = appActionSkillText();
    assert.ok(/## 动作表/.test(text), '必须保留动作表段（守卫与模型依赖它）');
    assert.ok(/query_app_action/.test(text), '必须指引模型用查询工具查完整用法');
    for (const spec of APP_ACTION_SPECS) {
        assert.ok(text.includes('- ' + spec.name + '：'), '技能索引缺动作 ' + spec.name);
    }
    // 内置工具落盘阈值（ai-context-slim.ts SLIM_PRUNE_THRESHOLD）：索引必须低于它，否则 skill_use 又会截断。
    assert.ok(Buffer.byteLength(text) < SLIM_PRUNE_THRESHOLD,
        '技能索引应 < 落盘阈值 ' + SLIM_PRUNE_THRESHOLD + ' 字节，实际 ' + Buffer.byteLength(text));
});

test('appActionDomainText：整域返回含该域全部 detail', () => {
    for (const g of APP_ACTION_GROUPS) {
        const text = appActionDomainText(g.key);
        for (const spec of APP_ACTION_SPECS.filter((s) => s.group === g.key)) {
            assert.ok(text.includes(spec.detail), g.key + ' 域详情缺 ' + spec.name + ' 的 detail');
        }
    }
});
