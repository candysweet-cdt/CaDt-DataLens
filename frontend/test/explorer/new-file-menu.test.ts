// new-file-menu.test.ts —— 右键「新建」菜单定制的纯函数 + 接线守卫。
// 背景：docs/finished-plans/feature-evaluations-2026-11-18.md §1
// 2026-12-09 改版：删自定义模板；「更多」二级顺序显式化（moreOrder）；
// 拖动排序区域感知（拖到哪个区域就加入哪个区域）。

import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {
    BUILTIN_FILE_TYPES, DEFAULT_MORE_ORDER, DEFAULT_ORDER, SPECIAL_IDS,
    defaultNewFileMenu, normalizeNewFileMenu, reorderMenuItem,
    resolveNewFileMenu, setMenuItemHidden,
} from '../../src/explorer/new-file-menu.ts';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', '..', 'src', rel), 'utf8');
const html = readFileSync(join(here, '..', '..', 'index.html'), 'utf8');

test('缺省配置 = 当前内置顺序与全集（零迁移）', () => {
    assert.deepEqual(normalizeNewFileMenu(undefined), defaultNewFileMenu());
    const {top, more} = resolveNewFileMenu(undefined);
    assert.deepEqual(top.map((item) => item.id), DEFAULT_ORDER);
    assert.deepEqual(more.map((item) => item.id), DEFAULT_MORE_ORDER);
    assert.deepEqual(top.slice(0, 3).map((item) => item.id), SPECIAL_IDS);
    assert.equal(BUILTIN_FILE_TYPES.length, 25);
    assert.equal(DEFAULT_MORE_ORDER.length, 15);
});

test('hidden 真正消失；order 之外的内置类型收进「更多」', () => {
    const config = {...defaultNewFileMenu(), hidden: ['type.py', 'nope']};
    const next = normalizeNewFileMenu(config);
    assert.ok(!next.hidden.includes('nope'), '未知 id 应被丢弃');
    const {top, more} = resolveNewFileMenu(config);
    assert.ok(!top.some((item) => item.id === 'type.py'));
    assert.ok(!more.some((item) => item.id === 'type.py'));
    assert.ok(more.some((item) => item.id === 'type.ts'));
});

test('moreOrder 显式化「更多」顺序；缺省按注册表 group 补全', () => {
    // 缺 moreOrder → 归一化时按 DEFAULT_MORE_ORDER 补全
    const legacy = {order: [...DEFAULT_ORDER], hidden: []};
    const normalized = normalizeNewFileMenu(legacy);
    assert.deepEqual(normalized.moreOrder, DEFAULT_MORE_ORDER);

    // 显式 moreOrder 调序 → resolveNewFileMenu 按它输出
    const reordered = normalizeNewFileMenu({
        order: [...DEFAULT_ORDER],
        moreOrder: ['type.ts', 'type.html', ...DEFAULT_MORE_ORDER.filter((id) => id !== 'type.ts' && id !== 'type.html')],
        hidden: [],
    });
    const {more} = resolveNewFileMenu(reordered);
    assert.deepEqual(more.slice(0, 2).map((item) => item.id), ['type.ts', 'type.html']);

    // moreOrder 里的未知 id / 与 order 重复的 id 被丢弃
    const dirty = normalizeNewFileMenu({
        order: [...DEFAULT_ORDER],
        moreOrder: ['ghost', 'type.ts', 'type.md'],
        hidden: [],
    });
    assert.ok(!dirty.moreOrder.includes('ghost'), '未知 id 丢弃');
    assert.ok(!dirty.moreOrder.includes('type.md'), '已在 order 的 id 不进 moreOrder');
    assert.ok(dirty.moreOrder.includes('type.ts'));
});

test('拖拽排序：区域感知 —— 目标在一级就加入 order，目标在「更多」就加入 moreOrder', () => {
    const base = defaultNewFileMenu();

    // 一级区域内排序
    const toBefore = reorderMenuItem(base, 'type.vue', 'type.md', false);
    assert.deepEqual(toBefore.order.slice(3, 5), ['type.vue', 'type.md']);
    assert.equal(base.order.indexOf('type.vue'), 12, '不能改入参');

    // 「更多」区域内排序：改 moreOrder，不动 order
    const moreReorder = reorderMenuItem(base, 'type.html', 'type.ts', false);
    assert.deepEqual(moreReorder.moreOrder.slice(0, 2), ['type.html', 'type.ts']);
    assert.deepEqual(moreReorder.order, base.order, '一级顺序不变');

    // 拖动项在「更多」→ 目标在一级：提升进 order，并从 moreOrder 移除
    const promoted = reorderMenuItem(base, 'type.ts', 'type.go', false);
    assert.ok(promoted.order.includes('type.ts'));
    assert.ok(!promoted.moreOrder.includes('type.ts'));
    assert.ok(resolveNewFileMenu(promoted).top.some((item) => item.id === 'type.ts'));

    // 拖动项在一级 → 目标在「更多」：降级进 moreOrder，并从 order 移除
    const demoted = reorderMenuItem(base, 'type.md', 'type.ts', false);
    assert.ok(!demoted.order.includes('type.md'));
    assert.ok(demoted.moreOrder.includes('type.md'));
    assert.ok(!resolveNewFileMenu(demoted).top.some((item) => item.id === 'type.md'));
    assert.ok(resolveNewFileMenu(demoted).more.some((item) => item.id === 'type.md'));

    // 结构项可被拖到「更多」降级（不禁止，用户自己负责）
    const scratchDown = reorderMenuItem(base, 'scratch', 'type.ts', true);
    assert.ok(!scratchDown.order.includes('scratch'));
    assert.ok(scratchDown.moreOrder.includes('scratch'));

    // 非法落点：同一条目 / 未知 id / 空目标 → 原样返回
    assert.equal(reorderMenuItem(base, 'type.md', 'type.md', false).order.length, base.order.length);
    assert.equal(reorderMenuItem(base, '', 'type.md', false).order.length, base.order.length);
    assert.equal(reorderMenuItem(base, 'type.md', 'ghost', false).order.length, base.order.length);
});

test('显示 / 隐藏可逆', () => {
    const hidden = setMenuItemHidden(defaultNewFileMenu(), 'type.md', true);
    assert.ok(!resolveNewFileMenu(hidden).top.some((item) => item.id === 'type.md'));
    const shown = setMenuItemHidden(hidden, 'type.md', false);
    assert.ok(resolveNewFileMenu(shown).top.some((item) => item.id === 'type.md'));
});

test('损坏配置不 throw，回退到可用菜单', () => {
    for (const bad of [null, 42, 'oops', [], {order: 'not-array', hidden: {}, moreOrder: 'x'},
        {order: ['type.md', 'type.md', 'ghost'], hidden: ['ghost'], moreOrder: ['type.md', 'ghost']}]) {
        const config = normalizeNewFileMenu(bad);
        assert.ok(Array.isArray(config.order) && Array.isArray(config.hidden) && Array.isArray(config.moreOrder));
        assert.ok(SPECIAL_IDS.every((id) => config.order.includes(id)), '结构项不能丢');
        assert.ok(resolveNewFileMenu(bad).top.length > 0, '菜单不能变空');
    }
});

test('接线：main.ts 从注册表派生旧表并归一化 settings', () => {
    // 归一化自 2026-12 起在 settings/settings-normalize.ts（main.ts 只注入 normalizeNewFileMenu）
    const main = readImpls(['main', 'settings-normalize']) + src('core/format-settings.ts') + src('explorer/new-file-menu.ts');
    assert.match(main, /from '\.\/explorer\/new-file-menu\.ts'/);
    assert.match(main, /BUILTIN_FILE_TYPES\.filter\(\(t\) => t\.group === 'top'\)/);
    assert.match(main, /s\.newFileMenu = deps\.normalizeNewFileMenu\(s\.newFileMenu\)/);
    assert.match(main, /newFileMenu: deps\.defaultNewFileMenu\(\)/);
});

test('接线：explorer-ops 按配置合成菜单，保留只读判定', () => {
    const ops = src('explorer/explorer-ops.ts');
    assert.match(ops, /resolveNewFileMenu\(deps\.settings && deps\.settings\.newFileMenu\)/);
    assert.match(ops, /fileTypeMenuItem\(entry, createType\)/);
    assert.match(ops, /disabled: readOnly/);
    assert.match(ops, /label: '配置菜单…'/);
    assert.match(ops, /openSettings\('new-file-menu'\)/);
});

test('接线：设置页有独立「菜单管理」页、容器与渲染入口，控件走 form-controls', () => {
    assert.match(html, /id="new-file-menu-settings"/);
    // 独立导航项 + 独立 pane；容器不再嵌在通用 pane 内
    assert.match(html, /class="snav-item" data-pane="new-file-menu"/);
    assert.match(html, /class="settings-pane hidden" data-pane="new-file-menu"/);
    const ui = src('settings/settings-ui.ts');
    assert.match(ui, /pane === 'new-file-menu' && deps\.host\.newFileMenuPane/);
    const pane = src('settings/panes/settings-pane-new-file-menu.ts');
    assert.match(pane, /from '(?:\.\.\/)+core\/ui\/form-controls\.ts'/);
    assert.match(pane, /createSwitch\(/);
    assert.match(pane, /createSelect\(/);
    // 自定义模板已删：面板不再出现模板编辑 / 添加模板入口
    assert.doesNotMatch(pane, /createTextarea\(/);
    assert.doesNotMatch(pane, /添加模板/);
    assert.doesNotMatch(pane, /document\.createElement\('input'\)/);
});

test('接线：拖拽排序走通用内核（手柄 + 意图消费），区域感知', () => {
    const pane = src('settings/panes/settings-pane-new-file-menu.ts');
    assert.match(pane, /iconSvg\('grip', 12\)/);
    assert.doesNotMatch(pane, /handle\.draggable = true/, 'draggable 由 core/drag-reorder 统一设置');
    assert.match(pane, /createDragReorder\(/);
    assert.match(pane, /itemSelector: '\.nfm-row\[data-nfm-id\]'/);
    assert.match(pane, /handleSelector: '\.nfm-drag'/);
    assert.match(pane, /reorderMenuItem\(currentConfig\(\), draggedId, targetId, !before\)/);
    assert.match(pane, /mountReorder\(card\)/);
    // 「更多」子菜单折叠 + 层级缩进（不画竖线）
    assert.match(pane, /moreCollapsed/);
    assert.match(pane, /iconSvg\('chevron-down', 12\)/);
    const css = readAllStyles();
    assert.match(css, /\.set-row\.nfm-row \{ transition: transform/);
    assert.match(css, /\.nfm-more-row \{ padding-left: 24px; \}/);
    assert.match(css, /\.nfm-chev\.collapsed svg \{ transform: rotate\(-90deg\); \}/);
    assert.equal(/drop-gap/.test(css), false);
});
