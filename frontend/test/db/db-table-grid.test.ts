// db-table-grid.test.ts —— 数据表状态条两个档位下拉的接线守卫。
// 行高与分页由自绘下拉工厂创建，更新状态时保留已挂载的控件。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createDbTablePane} from '../../src/db/grid/db-table-grid.ts';
import {byClass, mountDbPaneDom} from '../_helpers/db-pane-dom.ts';

const src = readFileSync(fileURLToPath(new URL('../../src/db/grid/db-table-grid.ts', import.meta.url)), 'utf8');

test('数据表状态条：行高 / 分页下拉必须使用自绘下拉工厂', () => {
    assert.ok(/const rowHeightSel = createSelect\(/.test(src), '行高档位下拉必须由 createSelect 建（form-controls 工厂）');
    assert.ok(/const pageSizeSel = createSelect\(/.test(src), '分页档位下拉必须由 createSelect 建');
});

test('数据表状态条：renderStatus 只更新文本 span，不清空整个 statusBar', () => {
    // 重新挂载会丢失触发器焦点与当前展开状态。
    assert.ok(!/statusBar\.textContent = ''/.test(src), 'renderStatus 不得再清空整个 statusBar');
    assert.ok(/const statusText = document\.createElement\('span'\)/.test(src), '必须有独立持久的状态文本节点');
    assert.ok(/statusText\.textContent = parts\.join/.test(src), '状态文本必须只更新 statusText');
    assert.ok(/if \(!statusBar\.firstChild\)[\s\S]*statusBar\.append\(statusText, rowHeightSel\.element, pageSizeSel\.element\)/.test(src),
        '两个下拉与文本节点只在首次挂载一次，后续重绘不重建（保住增强包装层）');
});

test('表浏览：每次请求带取消句柄，新请求先取消旧请求', () => {
    assert.ok(/queryId: queryID/.test(src), 'DBBrowse 必须带 queryId，后端才能登记到 DBCancel');
    assert.ok(/deps\.backend\.DBCancel\(session\.id, queryID\)/.test(src), '旧浏览请求必须走统一取消入口');
    assert.ok(/let browseRequestSeq = 0/.test(src), '取消句柄必须跨表标签页唯一');
});

test('数据表：提交、移除筛选与移除排序三个图标按钮在挂载时即有独立名称', (t) => {
    mountDbPaneDom(t);
    const pane = createDbTablePane({
        backend: {DBDescribe: () => new Promise(() => {})},
        flash() {}, logActivity() {}, copyText() {}, settings: {}, ctxMenu: {open() {}},
    }, {id: 'sid', editable: true}, 'main', 'sample');
    const toolbar = byClass(pane.el, 'db-table-toolbar');
    const actions = Array.from(byClass(toolbar, 'db-table-actions').children) as HTMLButtonElement[];
    const submit = actions.find(b => b.dataset.tip?.startsWith('提交'));
    assert.ok(submit);
    assert.equal(submit.getAttribute('aria-label'), submit.dataset.tip);
    const filters = byClass(pane.el, 'db-table-filters');
    const controls = Array.from(filters.children) as HTMLElement[];
    for (const [label, name] of [['加条件', '移除筛选条件'], ['加排序列', '移除排序列']]) {
        const add = controls.find(b => b.innerHTML.includes(label));
        assert.ok(add);
        add.click();
        const list = controls[controls.indexOf(add) - 1];
        const row = byClass(list, 'db-filter-cond');
        assert.equal(byClass(row, 'dlg-btn').getAttribute('aria-label'), name);
    }
});
