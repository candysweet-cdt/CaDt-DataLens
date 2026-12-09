// test/shell/activity-bar-order.test.ts —— 活动栏图标自定义顺序。
//
// 需求：左侧活动栏的图标可以拖动排序，顺序持久化并跨窗口同步。
// 设计：顺序真源 = settings.activityBarTop / activityBarBottom（只存 id）；
// 两个分区各挂一个纵向拖拽内核（core/ui/drag-reorder，插入位占位框），
// 不跨区搬（底部区贴底，ab-spacer 语义会含糊）；分隔线跟随它后面的按钮。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    ACTIVITY_BAR_DEFAULTS,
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

test('归一化：丢弃未知 id、去重、缺失项按内置顺序补在末尾', () => {
    assert.deepEqual(normalizeActivityBarOrder('top', ['ab-git', 'ab-files']).slice(0, 3),
        ['ab-git', 'ab-files', 'ab-structure']);
    // 未知 id 被丢弃
    assert.equal(normalizeActivityBarOrder('top', ['nope', 'ab-files']).includes('nope'), false);
    // 重复项只留一次
    const dup = normalizeActivityBarOrder('bottom', ['ab-about', 'ab-about', 'ab-settings']);
    assert.deepEqual(dup, ['ab-about', 'ab-settings', 'ab-debug', 'ab-terminal', 'ab-git-graph']);
    // 空 / 非数组 → 内置顺序
    assert.deepEqual(normalizeActivityBarOrder('bottom', []), [...ACTIVITY_BAR_DEFAULTS.bottom]);
    assert.deepEqual(normalizeActivityBarOrder('bottom', null), [...ACTIVITY_BAR_DEFAULTS.bottom]);
    assert.deepEqual(normalizeActivityBarOrder('bottom', {a: 1}), [...ACTIVITY_BAR_DEFAULTS.bottom]);
});

test('补全语义：旧配置缺新按钮时按内置位置补回（结果总是全集且不丢项）', () => {
    const partial = normalizeActivityBarOrder('top', ['ab-more', 'ab-files']);
    assert.equal(partial.length, ACTIVITY_BAR_DEFAULTS.top.length);
    assert.deepEqual(new Set(partial), new Set(ACTIVITY_BAR_DEFAULTS.top));
    assert.equal(partial[0], 'ab-more');
    assert.equal(partial[1], 'ab-files');
});

test('isDefaultActivityBarOrder：空 / 内置顺序为真，调换过为假', () => {
    assert.equal(isDefaultActivityBarOrder('top', []), true);
    assert.equal(isDefaultActivityBarOrder('top', [...ACTIVITY_BAR_DEFAULTS.top]), true);
    assert.equal(isDefaultActivityBarOrder('top', ['ab-git', 'ab-files']), false);
});

test('拖拽接线：两个分区各一个纵向内核，隐藏按钮不参与，drop 后真正搬节点', () => {
    const install = between(barSrc, 'export function installActivityBarReorder', '「更多」弹层的条目');
    assert.ok(install.includes('createDragReorder('), '必须走通用拖拽内核');
    assert.ok(install.includes("'.ab-group.ab-' + kind"), '按 top / bottom 两个分区各挂一个');
    assert.ok(install.includes("itemSelector: '.ab-btn:not(.hidden)'"),
        '隐藏按钮（ab-maven / ab-debug）不参与：display:none 的 rect 全 0 会把落点判定带偏');
    assert.ok(install.includes('idOf: (el: HTMLElement) => el.id'),
        '活动栏按钮用元素 id 属性（不是 data-*），内核缺省 idOf 只读 dataset，必须显式给');
    assert.ok(install.includes("axis: 'y'"), '活动栏是纵向列表');
    assert.ok(install.includes("mode: 'slot'"), '用插入位占位框（与标签页同一视觉语言）');
    assert.ok(install.includes('group.insertBefore(src, before ? dst : dst.nextSibling)'),
        '内核只移动占位框、按钮本身不动，drop 后必须真正搬一次节点');
    assert.ok(install.includes('queueMicrotask'), '搬节点放微任务：等内核 cleanup（移除占位框）先跑完');
    assert.ok(install.includes('onOrderChange(kind, ids)'), '顺序变化回报宿主落盘');
});

test('applyActivityBarOrder 必须先按 kind 选到分区，不能把 root 当 group 传', () => {
    const apply = between(barSrc, 'export function applyActivityBarOrder', 'export type ActivityBarReorderDeps');
    assert.ok(apply.includes("root.querySelector('.ab-group.ab-' + kind)"),
        'root 是 #activity-bar，按钮在 .ab-group 里；直接把 root 交给 applyGroupOrder 会一个都选不到（实测踩过）');
    assert.ok(apply.includes('applyGroupOrder(group, kind,'), '传给重排的是分区元素本身');
});

test('应用顺序：分隔线跟随它后面的按钮，末尾分隔线固定在末尾', () => {
    const apply = between(barSrc, 'function nextButtonOf', 'export type ActivityBarReorderDeps');
    assert.ok(apply.includes('sepBefore(btn)'), '分隔线语义 = 与它后面那个按钮一组，重排时随按钮走');
    assert.ok(apply.includes('const trailing = seps.filter((sep) => !nextButtonOf(sep))'),
        '末尾分隔线要单独识别（没有后续按钮）');
    assert.ok(apply.includes('if (sameIds && sepsOk) return;'), '顺序已正确时不动 DOM（applySettings 每次变更都会调）');
    assert.ok(apply.includes('export function applyActivityBarOrder'), '对外暴露应用入口（启动 + 设置变更）');
});

test('持久化与跨窗同步接线：settings 两个键 + applySettings 钩子 + 组合根落盘', () => {
    assert.ok(defaultSrc.includes('activityBarTop: []') && defaultSrc.includes('activityBarBottom: []'),
        'settings 默认值是空数组（= 内置顺序）');
    assert.ok(settingsUiSrc.includes('applyActivityBarOrder?: () => void'), 'host 契约要有应用入口');
    const applySeg = between(settingsUiSrc, 'function applySettings()', 'function persistSettingsLight');
    assert.ok(applySeg.includes('deps.host.applyActivityBarOrder()'),
        'applySettings 末尾要重排活动栏（applyRemoteSettings → applySettings 走同一条路，跨窗同步才生效）');
    const initBar = between(mainSrc, 'function initActivityBar()', '// 消息中心');
    assert.ok(initBar.includes('applyActivityBarOrder(els.activityBar, settings)'), '启动先按 settings 应用一次');
    assert.ok(initBar.includes('installActivityBarReorder('), '再挂拖动排序');
    assert.ok(initBar.includes('settings.activityBarTop = ids') && initBar.includes('settings.activityBarBottom = ids'),
        'drop 后按分区写回 settings');
    assert.ok(initBar.includes('persistSettingsLight()'), '走轻量落盘 + 广播（不重绘设置页）');
    assert.ok(mainSrc.includes('applyActivityBarOrder: () => applyActivityBarOrder(els.activityBar, settings)'),
        'settings host 注入应用入口');
});
