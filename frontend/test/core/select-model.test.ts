// select-model.ts 的纯逻辑测试：归一 / 分组 / 三档搜索 / 对齐判定 / 几何 / 值运算。
// 几何部分额外与旧 select-dropdown 的 computePopWidth / computePopGeometry 做逐值对比——
// 这是 P0 的硬验收：默认 align='start' 时新实现必须与旧实现完全等价。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildChange, computePanelGeometry, computePanelWidth, countSelectable, defaultSearchScore,
    edgeEnabledIndex, filterItems, groupItems, nextEnabledIndex, normalizeItems, optionLabelParts,
    orderedValues, resolveAlign, resolveSearchable, resolveTriggerText, toggleValue,
} from '../../src/core/ui/select/select-model.ts';
import type {SelectRect} from '../../src/core/ui/select/select-types.ts';

const items = [
    {value: 'p1|m1', label: 'deepseek-chat · 主账号', group: '主账号'},
    {value: 'p1|m2', label: 'deepseek-reasoner · 主账号', group: '主账号'},
    {value: 'p2|m1', label: 'qwen-max · 备用', group: '备用'},
    {value: 'p3|m1', label: 'no-group-model'},
];

test('normalizeItems：字符串简写、label 缺省补 value、重复值只留首次、缺 value 丢弃、空值保留', () => {
    const out = normalizeItems(['a', {value: 'b'}, {value: 'a', label: '重复'}, {value: ''} as any, {label: '无键'} as any]);
    // 空字符串是合法键（「自动 / 默认」这类占位选项），保留；真正缺 value 的丢弃
    assert.deepEqual(out.map((o) => o.value), ['a', 'b', '']);
    assert.equal(out[0].label, 'a');
    assert.equal(out[1].label, 'b');
    assert.deepEqual(normalizeItems(null), []);
    assert.deepEqual(normalizeItems(undefined), []);
});

test('normalizeItems：空值占位选项（如「自动」）带 label 保留，不丢成空下拉', () => {
    const out = normalizeItems([{value: '', label: '自动（跟随模型默认）'}, {value: 'low', label: '低'}]);
    assert.deepEqual(out.map((o) => o.value), ['', 'low']);
    assert.equal(out[0].label, '自动（跟随模型默认）');
});

test('normalizeItems：desc / group / icon / badge / keywords / data 原样保留', () => {
    const data = {ref: 'x'};
    const [opt] = normalizeItems([{
        value: 'v', label: 'L', desc: 'D', group: 'G', icon: 'globe', badge: '默认',
        disabled: true, keywords: ['k1'], data,
    }]);
    assert.deepEqual(opt, {
        value: 'v', label: 'L', desc: 'D', group: 'G', icon: 'globe', badge: '默认',
        disabled: true, keywords: ['k1'], data,
    });
});

test('groupItems：按 group 保序，无组条目归空串桶；groupBy 覆盖 item.group', () => {
    const groups = groupItems(normalizeItems(items));
    assert.deepEqual(groups.map((g) => g.group), ['主账号', '备用', '']);
    assert.deepEqual(groups[0].items.map((i) => i.value), ['p1|m1', 'p1|m2']);
    assert.deepEqual(groups[2].items.map((i) => i.value), ['p3|m1']);
    const byFn = groupItems(normalizeItems(items), (o) => (o.value.startsWith('p1') ? 'A' : 'B'));
    assert.deepEqual(byFn.map((g) => g.group), ['A', 'B']);
});

test('defaultSearchScore：visible 只搜 label/desc/group，不搜 keywords 与 value', () => {
    const opt = {value: 'internal|key', label: 'GPT-4o', desc: '多模态旗舰', group: 'OpenAI', keywords: ['alias-only', 'oai']};
    assert.equal(defaultSearchScore('', opt), 0, '空查询返回 0');
    assert.ok(defaultSearchScore('GPT', opt) !== false, 'label 命中');
    assert.ok(defaultSearchScore('多模态', opt) !== false, 'desc 命中（可见）');
    assert.ok(defaultSearchScore('OpenAI', opt) !== false, 'group 命中（可见）');
    assert.equal(defaultSearchScore('alias', opt), false, 'keywords 默认不参与');
    assert.equal(defaultSearchScore('internal', opt), false, 'value 默认不参与');
});

test('defaultSearchScore：extended 加 keywords，all 再加 value；权重递减', () => {
    const opt = {value: 'internal|key', label: 'GPT-4o', desc: '多模态旗舰', group: 'OpenAI', keywords: ['alias-only']};
    assert.ok(defaultSearchScore('alias', opt, 'extended') !== false);
    assert.equal(defaultSearchScore('internal', opt, 'extended'), false, 'extended 仍不搜 value');
    assert.ok(defaultSearchScore('internal', opt, 'all') !== false);
    const labelScore = defaultSearchScore('GPT', opt) as number;
    const kwScore = defaultSearchScore('alias', opt, 'extended') as number;
    assert.ok(labelScore > kwScore, 'label 命中必须压过 keywords 命中');
});

test('filterItems：空查询全量保序；命中按分数降序；无命中为空；不改变原数组', () => {
    const list = normalizeItems(items);
    assert.deepEqual(
        filterItems(list, '').flatMap((g) => g.items.map((i) => i.value)),
        list.map((i) => i.value),
    );
    assert.deepEqual(
        filterItems(list, 'deepseek').flatMap((g) => g.items.map((i) => i.value)),
        ['p1|m1', 'p1|m2'],
    );
    assert.deepEqual(filterItems(list, '备用').flatMap((g) => g.items.map((i) => i.value)), ['p2|m1']);
    assert.deepEqual(filterItems(list, 'zzzz-not-exist'), []);
    assert.equal(items.length, 4);
});

test('filterItems：自定义 search 覆盖默认打分，返回 false 即剔除', () => {
    const list = normalizeItems(items);
    const onlyP2 = filterItems(list, 'x', {search: (_q, o) => (o.value === 'p2|m1' ? 1 : false)});
    assert.deepEqual(onlyP2.flatMap((g) => g.items.map((i) => i.value)), ['p2|m1']);
});

test('resolveAlign：不宽→start；单边放不下换边；都放不下取空间大侧；都放得下看视口中线', () => {
    const vp = {width: 1000, height: 700};
    const rect = (left: number, width: number): SelectRect => ({left, width, top: 100, bottom: 130, height: 30, right: left + width});

    assert.equal(resolveAlign(rect(100, 200), 200, vp), 'start', '等宽两边等价');
    assert.equal(resolveAlign(rect(700, 200), 400, vp), 'end', '右放不下、左放得下 → end');
    assert.equal(resolveAlign(rect(8, 200), 400, vp), 'start', '左放不下、右放得下 → start');
    assert.equal(resolveAlign(rect(100, 200), 600, {width: 500, height: 700}), 'start', '都放不下且右侧更大 → start');
    assert.equal(resolveAlign(rect(700, 200), 250, vp), 'end', '都放得下、控件在右半 → end');
    assert.equal(resolveAlign(rect(100, 200), 250, vp), 'start', '都放得下、控件在左半 → start');
    assert.equal(resolveAlign(rect(700, 200), 400, vp, 8, 'start'), 'start', '显式 start 不做智能判断');
    assert.equal(resolveAlign(rect(100, 200), 250, vp, 8, 'end'), 'end', '显式 end 不做智能判断');
});

test('computePanelWidth / computePanelGeometry：与旧 select-dropdown 的几何基准逐值一致', () => {
    // 期望值取自旧实现 computePopWidth / computePopGeometry（2026-12-07 实测快照）。
    // 旧函数在 P2 后已并入本模块，这里保留硬编码基准，防止「改实现顺手改期望」。
    const cases: Array<{ rect: SelectRect; vp: { width: number; height: number; }; natural: number; opts: any; width: number; geo: any; }> = [
        {
            rect: {left: 100, width: 200, top: 100, bottom: 130, height: 30, right: 300},
            vp: {width: 1280, height: 800}, natural: 200, opts: {},
            width: 200, geo: {width: 200, height: 200, left: 100, top: 136, up: false},
        },
        {
            rect: {left: 900, width: 240, top: 700, bottom: 730, height: 30, right: 1140},
            vp: {width: 1280, height: 800}, natural: 600, opts: {},
            width: 240, geo: {width: 240, height: 320, left: 900, top: 374, up: true},
        },
        {
            rect: {left: 100, width: 200, top: 100, bottom: 130, height: 30, right: 300},
            vp: {width: 800, height: 600}, natural: 40, opts: {widenRatio: 1.5, contentWidth: 520},
            width: 300, geo: {width: 300, height: 40, left: 100, top: 136, up: false},
        },
        {
            rect: {left: 420, width: 300, top: 20, bottom: 50, height: 30, right: 720},
            vp: {width: 500, height: 420}, natural: 200, opts: {widenRatio: 2.5, contentWidth: 520},
            width: 484, geo: {width: 484, height: 200, left: 8, top: 56, up: false},
        },
    ];
    for (const c of cases) {
        assert.equal(computePanelWidth(c.rect, c.vp, undefined, c.opts), c.width, `width ${JSON.stringify(c.rect)}`);
        assert.deepEqual(computePanelGeometry(c.rect, c.vp, c.natural, undefined, c.opts), {...c.geo, align: 'start'});
    }
});

test('computePanelGeometry：align=end 时右缘与触发器右缘齐平（未撞边界）', () => {
    const vp = {width: 1000, height: 700};
    const rect: SelectRect = {left: 700, width: 200, top: 100, bottom: 130, height: 30, right: 900};
    const geo = computePanelGeometry(rect, vp, 200, undefined, {align: 'end'});
    assert.equal(geo.align, 'end');
    assert.equal(geo.left + geo.width, 900, '右缘对齐触发器右缘');
});

test('computePanelGeometry：下方放不下且上方更宽裕时向上翻', () => {
    const vp = {width: 1000, height: 700};
    const rect: SelectRect = {left: 100, width: 200, top: 600, bottom: 640, height: 40, right: 300};
    const geo = computePanelGeometry(rect, vp, 200);
    assert.equal(geo.up, true);
    assert.equal(geo.height, 200);
    assert.equal(geo.top, 600 - 6 - 200);
});

test('resolveTriggerText：多选计数/空选文案，单选 label/placeholder', () => {
    const picked = normalizeItems(items).slice(0, 2);
    assert.equal(resolveTriggerText(picked, {multiple: true}), '已勾选 2 个');
    assert.equal(resolveTriggerText([], {multiple: true}), '未启用');
    assert.equal(resolveTriggerText([], {multiple: true, emptyLabel: '未启用子代理'}), '未启用子代理');
    assert.equal(resolveTriggerText(picked, {multiple: true, countLabel: (n) => `选中 ${n} 项`}), '选中 2 项');
    assert.equal(resolveTriggerText(picked, {}), 'deepseek-chat · 主账号');
    assert.equal(resolveTriggerText([], {}), '');
    assert.equal(resolveTriggerText([], {placeholder: '请选择'}), '请选择');
});

test('resolveSearchable：布尔直取；auto 按候选数阈值', () => {
    assert.equal(resolveSearchable({}, 100), false);
    assert.equal(resolveSearchable({searchable: true}, 0), true);
    assert.equal(resolveSearchable({searchable: 'auto'}, 8), false, '8 项未超过默认阈值 8');
    assert.equal(resolveSearchable({searchable: 'auto'}, 9), true);
    assert.equal(resolveSearchable({searchable: 'auto', searchThreshold: 2}, 3), true);
});

test('toggleValue / orderedValues：按 items 顺序输出、去重、剔除未知值', () => {
    const list = normalizeItems(items);
    assert.deepEqual(toggleValue([], list, 'p2|m1'), ['p2|m1']);
    assert.deepEqual(toggleValue(['p2|m1'], list, 'p1|m1'), ['p1|m1', 'p2|m1'], '按 items 顺序而非点击顺序');
    assert.deepEqual(toggleValue(['p1|m1', 'p2|m1'], list, 'p1|m1'), ['p2|m1']);
    assert.deepEqual(toggleValue([], list, 'ghost|x'), [], '不在候选里的值不产生悬空勾选');
    assert.deepEqual(orderedValues(list, new Set(['p3|m1', 'p1|m2'])), ['p1|m2', 'p3|m1']);
});

test('nextEnabledIndex / edgeEnabledIndex：循环、跳过 disabled', () => {
    const list = normalizeItems([
        {value: 'a'},
        {value: 'b', disabled: true},
        {value: 'c'},
    ]);
    assert.equal(nextEnabledIndex(list, -1, 1), 0, '从头部向下找首个可选项');
    assert.equal(nextEnabledIndex(list, 0, 1), 2, '跳过 disabled');
    assert.equal(nextEnabledIndex(list, 2, 1), 0, '到尾部循环回头部');
    assert.equal(nextEnabledIndex(list, 0, -1), 2, '向上循环');
    assert.equal(edgeEnabledIndex(list, true), 0);
    assert.equal(edgeEnabledIndex(list, false), 2);
    assert.equal(nextEnabledIndex([], 0, 1), -1);
});

test('countSelectable / buildChange：只数可选项；快照按 items 顺序并带增量', () => {
    const list = normalizeItems([
        {value: 'a'},
        {value: 'b', disabled: true},
        {value: 'c'},
    ]);
    assert.equal(countSelectable(groupItems(list)), 2);
    const change = buildChange(list, new Set(['c', 'a']), 'user', {added: 'c'});
    assert.deepEqual(change.values, ['a', 'c']);
    assert.deepEqual(change.items.map((i) => i.value), ['a', 'c']);
    assert.equal(change.added, 'c');
    assert.equal(change.source, 'user');
});

test('optionLabelParts：主副标题拆分', () => {
    assert.deepEqual(optionLabelParts({text: '主标题', dataset: {subtitle: '副标题'}}), {title: '主标题', subtitle: '副标题'});
    assert.deepEqual(optionLabelParts(null), {title: '', subtitle: ''});
});

test('normalizeItems：brandIcon 原样保留，配合 extended 搜索别名命中', () => {
    const out = normalizeItems([{value: 'kimi', label: 'Kimi Code（国内）', brandIcon: 'kimi', keywords: ['moonshot', 'coding plan']}]);
    assert.equal(out[0].brandIcon, 'kimi');
    assert.equal(defaultSearchScore('moonshot', out[0], 'visible'), false, 'visible 档不搜别名');
    assert.notEqual(defaultSearchScore('moonshot', out[0], 'extended'), false, 'extended 档命中别名');
    assert.deepEqual(filterItems(out, 'MOONSHOT', {scope: 'extended'}).flatMap((g) => g.items).map((i) => i.value), ['kimi']);
});
