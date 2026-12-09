// test/shell/activity-bar-order.test.ts —— 活动栏图标自定义顺序。
//
// 需求：左侧活动栏的图标可以拖动排序，顺序持久化并跨窗口同步；
// 分隔线规则（用户裁定）：「最底下永远有一条；把图标拖到这条线下面，就在它下面再生成一条」。
// 设计：顺序真源 = settings.activityBarTop / activityBarBottom（图标 id + SEP 哨兵）；
// 两个分区各挂一个纵向拖拽内核（core/ui/drag-reorder，插入位占位框），不跨区搬。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    ACTIVITY_BAR_DEFAULTS,
    ACTIVITY_BAR_SEP,
    activityBarIconCount,
    isDefaultActivityBarOrder,
    normalizeActivityBarOrder,
} from '../../src/core/ui/activity-bar-order.ts';

const read = (rel: string) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');
const barSrc = read('shell/titlebar/activity-bar.ts');
const mainSrc = read('main.ts');
const settingsUiSrc = read('settings/settings-ui.ts');
const defaultSrc = read('core/format-settings.ts');

function between(text: string, start: string, end: string): string {
    const a = text.indexOf(start);
    assert.ok(a >= 0, '找不到起点：' + start);
    const b = text.indexOf(end, a + start.length);
    assert.ok(b >= 0, '找不到终点：' + end);
    return text.slice(a, b);
}

test('内置顺序与 index.html 的两个分区一致', () => {
    assert.deepEqual([...ACTIVITY_BAR_DEFAULTS.top], [
        'ab-files', 'ab-git', 'ab-structure', 'ab-app-pages', 'ab-database',
        'ab-maven', 'ab-memo', 'ab-ai', 'ab-chats', 'ab-more',
    ]);
    assert.deepEqual([...ACTIVITY_BAR_DEFAULTS.bottom], [
        'ab-debug', 'ab-terminal', 'ab-git-graph', 'ab-settings', 'ab-about',
    ]);
});

test('归一化：丢弃未知 id、去重、缺失项补在最后一组末尾', () => {
    const top = normalizeActivityBarOrder('top', ['ab-git', 'ab-files']);
    assert.equal(top[0], 'ab-git');
    assert.equal(top[1], 'ab-files');
    assert.equal(top.includes('nope'), false, '未知 id 被丢弃');
    const dup = normalizeActivityBarOrder('bottom', ['ab-about', 'ab-about', 'ab-settings']);
    assert.deepEqual(dup, ['ab-about', 'ab-settings', 'ab-debug', 'ab-terminal', 'ab-git-graph']);
    // 空 / 非数组 → 内置顺序
    assert.deepEqual(normalizeActivityBarOrder('bottom', []), [...ACTIVITY_BAR_DEFAULTS.bottom]);
    assert.deepEqual(normalizeActivityBarOrder('bottom', null), [...ACTIVITY_BAR_DEFAULTS.bottom]);
    assert.deepEqual(normalizeActivityBarOrder('bottom', {a: 1}), [...ACTIVITY_BAR_DEFAULTS.bottom]);
});

test('补全语义：旧配置缺新按钮时补回（结果总是全集且不丢项）', () => {
    const partial = normalizeActivityBarOrder('top', ['ab-more', 'ab-files']);
    assert.equal(activityBarIconCount(partial), ACTIVITY_BAR_DEFAULTS.top.length);
    assert.deepEqual(new Set(partial.filter((t) => t !== ACTIVITY_BAR_SEP)), new Set(ACTIVITY_BAR_DEFAULTS.top));
    assert.equal(partial[0], 'ab-more');
    assert.equal(partial[1], 'ab-files');
});

test('分隔线：末尾永远有一条；空配置也补；相邻合并；开头不画', () => {
    // 空配置 → 内置顺序 + 末尾一条线
    const def = normalizeActivityBarOrder('top', []);
    assert.equal(def[def.length - 1], ACTIVITY_BAR_SEP, '最底下永远有一条');
    assert.equal(def.filter((t) => t === ACTIVITY_BAR_SEP).length, 1, '默认只有一条');
    // 相邻两条合并成一条
    const two = normalizeActivityBarOrder('top', ['ab-files', ACTIVITY_BAR_SEP, ACTIVITY_BAR_SEP, 'ab-git']);
    assert.equal(two.filter((t) => t === ACTIVITY_BAR_SEP).length, 2, '中间一条 + 末尾补一条');
    // 开头分隔线去掉（第一组之前没有分界意义）
    const head = normalizeActivityBarOrder('top', [ACTIVITY_BAR_SEP, 'ab-files']);
    assert.equal(head[0], 'ab-files');
    // 底部区不接受分隔线
    const bottom = normalizeActivityBarOrder('bottom', ['ab-about', ACTIVITY_BAR_SEP, 'ab-settings']);
    assert.equal(bottom.includes(ACTIVITY_BAR_SEP), false);
});

test('拖到分隔线下面 → 那一段末尾自动再生成一条线（用户规则）', () => {
    // DOM 里用户把 ab-chats 拖到末尾分隔线之后，读出的顺序是 [...icons, SEP, ab-chats]
    const dragged = normalizeActivityBarOrder('top', ['ab-files', 'ab-git', ACTIVITY_BAR_SEP, 'ab-chats']);
    const seps = dragged.filter((t) => t === ACTIVITY_BAR_SEP).length;
    assert.equal(seps, 2, '原分隔线留在中间 + 新段末尾再补一条');
    assert.equal(dragged[dragged.length - 1], ACTIVITY_BAR_SEP);
    assert.ok(dragged.indexOf('ab-chats') > dragged.indexOf(ACTIVITY_BAR_SEP), '被拖的图标在分隔线下面');
    assert.ok(dragged.indexOf(ACTIVITY_BAR_SEP) > dragged.lastIndexOf('ab-git'), '原分隔线仍在上一组末尾');
});

test('isDefaultActivityBarOrder：分隔线位置不计入比较', () => {
    assert.equal(isDefaultActivityBarOrder('top', []), true);
    assert.equal(isDefaultActivityBarOrder('top', [...ACTIVITY_BAR_DEFAULTS.top, ACTIVITY_BAR_SEP]), true);
    assert.equal(isDefaultActivityBarOrder('top', ['ab-git', 'ab-files']), false);
});

test('拖拽接线：两个分区各一个纵向内核，隐藏按钮不参与，drop 后真正搬节点', () => {
    const install = between(barSrc, 'export function installActivityBarReorder', '「更多」弹层的条目');
    assert.ok(install.includes('createDragReorder('), '必须走通用拖拽内核');
    assert.ok(install.includes("'.ab-group.ab-' + kind"), '按 top / bottom 两个分区各挂一个');
    assert.ok(install.includes("'.ab-group.ab-' + kind + ' > .ab-btn:not(.hidden)'"),
        '隐藏按钮（ab-maven / ab-debug）不参与：display:none 的 rect 全 0 会把落点判定带偏');
    assert.ok(install.includes("el.classList.contains('ab-sep')") && install.includes('data-sep-index'),
        '分隔线也是落点项（没有 id，用 data-sep-index 序号区分），按钮才用元素 id 属性');
    assert.ok(install.includes('canDrag: (el: HTMLElement) => !el.classList.contains(\'ab-sep\')'),
        '分隔线只接落点、不能被拖走');
    assert.ok(install.includes("axis: 'y'"), '活动栏是纵向列表');
    assert.ok(install.includes("mode: 'slot'"), '用插入位占位框（与标签页同一视觉语言）');
    assert.ok(install.includes('group.insertBefore(src, before ? dst : dst.nextSibling)'),
        '内核只移动占位框、按钮本身不动，drop 后必须真正搬一次节点');
    assert.ok(install.includes('queueMicrotask'), '搬节点放微任务：等内核 cleanup（移除占位框）先跑完');
    assert.ok(install.includes('onOrderChange(kind, readGroupOrder(group))'),
        '回报的顺序要含分隔线哨兵（readGroupOrder），否则落盘后分隔线位置丢失');
});

test('落在分隔线之后 = 进入下一组：分隔线本身是落点项，由归一化在新段末尾再补一条', () => {
    const install = between(barSrc, 'export function installActivityBarReorder', '「更多」弹层的条目');
    assert.ok(install.includes('activityBarAcceptsSep(kind)') && install.includes('> .ab-sep'),
        '顶部区分隔线要进选择器当落点项（底部区没有线，不必带）');
    assert.ok(install.includes('container: deps.root') && install.includes('itemParent: group'),
        '容器用整条活动栏（拖到线以下空白区时分区收不到事件），占位框仍插回分区');
    assert.ok(install.includes("targetId.startsWith(AB_SEP + ':')"),
        '落点是分隔线时按 data-sep-index 找回那条线，而不是按按钮 id 查');
    const helper = between(barSrc, 'function indexSeps', 'function applyGroupOrder');
    assert.ok(helper.includes('data-sep-index') || helper.includes('sepIndex'),
        '重排后刷新分隔线编号，否则多条线的落点会串组');
});

test('applyActivityBarOrder 必须先按 kind 选到分区，不能把 root 当 group 传', () => {
    const apply = between(barSrc, 'export function applyActivityBarOrder', 'export type ActivityBarReorderDeps');
    assert.ok(apply.includes("root.querySelector('.ab-group.ab-' + kind)"),
        'root 是 #activity-bar，按钮在 .ab-group 里；直接把 root 交给 applyGroupOrder 会一个都选不到（实测踩过）');
    assert.ok(apply.includes('applyGroupOrder(group, kind,'), '传给重排的是分区元素本身');
});

test('重排按顺序重建分隔线元素池：多余的线移除（归并）、缺的补齐', () => {
    const apply = between(barSrc, 'function applyGroupOrder', 'export function applyActivityBarOrder');
    assert.ok(apply.includes('const takeSep = () => pool.shift() || makeSepEl()'),
        '每个 SEP 位置一个元素：复用已有的，不够就新建');
    assert.ok(apply.includes('for (const leftover of pool) leftover.remove()'), '多余的分隔线移除（两条相邻时归并成一条）');
    assert.ok(apply.includes('readGroupOrder(group)'), '短路判断按含哨兵的完整序列比较');
});

test('持久化与跨窗同步接线：settings 两个键 + applySettings 钩子 + 组合根归一化落盘', () => {
    assert.ok(defaultSrc.includes('activityBarTop: []') && defaultSrc.includes('activityBarBottom: []'),
        'settings 默认值是空数组（= 内置顺序 + 末尾一条分隔线）');
    assert.ok(settingsUiSrc.includes('applyActivityBarOrder?: () => void'), 'host 契约要有应用入口');
    const applySeg = between(settingsUiSrc, 'function applySettings()', 'function persistSettingsLight');
    assert.ok(applySeg.includes('deps.host.applyActivityBarOrder()'),
        'applySettings 末尾要重排活动栏（applyRemoteSettings → applySettings 走同一条路，跨窗同步才生效）');
    const initBar = between(mainSrc, 'function initActivityBar()', '// 消息中心');
    assert.ok(initBar.includes('applyActivityBarOrder(els.activityBar, settings)'), '启动先按 settings 应用一次');
    assert.ok(initBar.includes('installActivityBarReorder('), '再挂拖动排序');
    assert.ok(initBar.includes('normalizeActivityBarOrder(kind, order)'),
        '落盘前归一化（相邻分隔线合并、末尾补一条）');
    assert.ok(initBar.includes('persistSettingsLight()'), '走轻量落盘 + 广播（不重绘设置页）');
    assert.ok(mainSrc.includes('applyActivityBarOrder: () => applyActivityBarOrder(els.activityBar, settings)'),
        'settings host 注入应用入口');
});
