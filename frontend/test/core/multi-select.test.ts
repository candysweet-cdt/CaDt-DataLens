// multi-select.ts 的纯逻辑测试：分组保序、搜索过滤打分、勾选切换按 items 顺序输出。
// DOM 工厂部分（弹层开关 / 渲染）走真实浏览器冒烟，这里只钉不依赖 DOM 的三个纯函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    filterMultiSelectItems,
    groupMultiSelectItems,
    toggleMultiSelectValue,
} from '../../src/core/ui/controls/multi-select.ts';

const items = [
    {value: 'p1|m1', label: 'deepseek-chat · 主账号', group: '主账号'},
    {value: 'p1|m2', label: 'deepseek-reasoner · 主账号', group: '主账号'},
    {value: 'p2|m1', label: 'qwen-max · 备用', group: '备用'},
    {value: 'p3|m1', label: 'no-group-model'},
];

test('groupMultiSelectItems：按 group 分组保序，无组条目归无组头一组', () => {
    const groups = groupMultiSelectItems(items);
    assert.deepEqual(groups.map((g) => g.group), ['主账号', '备用', '']);
    assert.deepEqual(groups[0].items.map((i) => i.value), ['p1|m1', 'p1|m2']);
    assert.deepEqual(groups[2].items.map((i) => i.value), ['p3|m1']);
    assert.deepEqual(groupMultiSelectItems([]), []);
    assert.deepEqual(groupMultiSelectItems(null as any), []);
});

test('filterMultiSelectItems：空查询全量；label 命中优先于 group 命中；无命中剔除', () => {
    assert.deepEqual(
        filterMultiSelectItems(items, '').flatMap((g) => g.items.map((i) => i.value)),
        items.map((i) => i.value),
        '空查询按原顺序全量'
    );
    // 'deepseek' 只命中 label（主账号组两条）
    const byLabel = filterMultiSelectItems(items, 'deepseek');
    assert.deepEqual(byLabel.flatMap((g) => g.items.map((i) => i.value)), ['p1|m1', 'p1|m2']);
    // '备用' 命中 group（降权）与 label 里的账号名后缀——至少把 p2|m1 带进来，且不带无关条目
    const byGroup = filterMultiSelectItems(items, '备用');
    assert.deepEqual(byGroup.flatMap((g) => g.items.map((i) => i.value)), ['p2|m1']);
    // 无命中 → 空
    assert.deepEqual(filterMultiSelectItems(items, 'zzzz-not-exist'), []);
    // 过滤不改变原数组
    assert.equal(items.length, 4);
});

test('toggleMultiSelectValue：勾选/取消切换，结果按 items 顺序、去重、剔除未知值', () => {
    assert.deepEqual(toggleMultiSelectValue([], items, 'p2|m1'), ['p2|m1']);
    assert.deepEqual(
        toggleMultiSelectValue(['p2|m1'], items, 'p1|m1'),
        ['p1|m1', 'p2|m1'],
        '输出按 items 顺序而不是点击顺序'
    );
    assert.deepEqual(toggleMultiSelectValue(['p1|m1', 'p2|m1'], items, 'p1|m1'), ['p2|m1']);
    assert.deepEqual(
        toggleMultiSelectValue(['ghost|x', 'p1|m1', 'p1|m1'], items, 'p1|m2'),
        ['p1|m1', 'p1|m2'],
        '未知值剔除、重复去重'
    );
    assert.deepEqual(toggleMultiSelectValue([], items, 'ghost|x'), [], '勾一个不在候选里的值不产生悬空勾选');
});
