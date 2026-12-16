// tab-menu-more.test.ts —— 标签页右键菜单瘦身：
// 低频项（只读锁定 / 与另一标签页比较 / 引用该文件 / 移动·合并分组 /
// 在新窗口打开 / 重新打开关闭的标签页）收进底部「更多…」二级菜单；
// 顶层留关闭组与「复制文件路径 / 复制文件名 / 用默认应用打开 / 打开文件位置」。
// 口径同文件树菜单（explorer-menu-more.test.ts）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createEditorExportMenus} from '../../src/editor/menus/editor-export-menus.ts';

function tabMenuFor(doc, extraDeps = {}) {
    let items = null;
    const deps = {
        ctxMenu: {open: (list) => { items = list; }},
        groupOfDoc: () => ({id: 'g1'}),
        groupDocs: () => [doc],
        docs: [doc],
        closedTabs: [],
        aiReferenceFileMenuItems: (d) => (d && d.path
            ? [{label: '引用该文件', icon: 'sparkles', action: () => {}}]
            : []),
        requestCloseDoc: () => {},
        closeDocsWithConfirm: () => {},
        copyText: () => {},
        showPathInFolder: () => {},
        openWithDefaultApp: () => {},
        openDiffDialog: () => {},
        openInNewWindows: () => {},
        reopenClosedTab: () => {},
        setDocReadOnly: () => {},
        ...extraDeps,
    };
    const mod = createEditorExportMenus(deps);
    mod.showTabMenu(doc, 10, 10);
    return items;
}

const labels = (items) => items.filter((i) => i && i.label).map((i) => i.label);

const MORE_LABELS = [
    '只读锁定本标签', '与另一个标签页比较…', '引用该文件',
    '移动到分组', '合并分组', '在新窗口中打开', '在轻量编辑窗口打开', '重新打开关闭的标签页',
];

test('标签菜单：八项收进底部「更多…」，顶层留关闭组与复制·默认应用·打开位置四项', () => {
    const doc = {id: 3, name: 'sample.json', path: 'D:/data/sample.json'};
    const items = tabMenuFor(doc);
    const top = labels(items);
    for (const label of MORE_LABELS) {
        assert.equal(top.includes(label), false, '顶层不应再平铺「' + label + '」');
    }
    assert.deepEqual(top, [
        '关闭', '关闭其他标签页', '关闭所有标签页', '关闭左侧标签页', '关闭未修改标签页',
        '复制文件路径', '复制文件名', '用默认应用打开', '打开文件位置', '更多…',
    ]);
    const more = items.find((i) => i.label === '更多…');
    assert.ok(more, '菜单最底部应有「更多…」');
    assert.equal(items[items.length - 1], more, '「更多…」应是菜单最后一项');
    assert.deepEqual(labels(more.submenu), MORE_LABELS);
});

test('标签菜单：无路径标签（虚拟/未落盘）「更多…」里没有「引用该文件」', () => {
    const doc = {id: 4, name: '未命名', path: null};
    const items = tabMenuFor(doc);
    const more = items.find((i) => i.label === '更多…');
    assert.ok(more, '无路径时「更多…」仍应存在（其余低频项不受路径影响）');
    assert.equal(labels(more.submenu).includes('引用该文件'), false);
    assert.equal(labels(items).includes('打开文件位置'), true, '「打开文件位置」留在顶层（无路径时禁用）');
});

test('标签菜单：固定只读说明也收在「更多…」里', () => {
    const doc = {id: 1, name: '本轮改动审阅.diff', path: null, readOnlyFixed: true, readOnlyLocked: true};
    const items = tabMenuFor(doc);
    const top = labels(items);
    assert.equal(top.some((label) => label.includes('只读')), false, '顶层不应再平铺只读项');
    const more = items.find((i) => i.label === '更多…');
    const locks = more.submenu.filter((i) => i.label && i.label.includes('只读'));
    assert.equal(locks.length, 1);
    assert.match(locks[0].label, /不可解锁/);
    assert.equal(locks[0].disabled, true);
    assert.equal(more.submenu.find(i=>i.label==='在轻量编辑窗口打开')?.disabled, true);
});
