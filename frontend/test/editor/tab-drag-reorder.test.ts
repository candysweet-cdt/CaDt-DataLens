// tab-drag-reorder.test.ts —— 标签拖动排序的接线守卫。
//
// 历史（用户实测「拖动能拖但换不了」）：让位动画在 dragover 时把目标标签从鼠标底下推开，
// 按实时 rect 判定的落点会抖动/错位。现在统一走 core/drag-reorder：
// 起拖快照几何 → dragover 只记录意图 → drop 消费意图；让位用 transform 平移，不参与判定。
//
// 这些是纯 DOM 事件接线，单测无 WebView2 实拖，走源码守卫；真实拖动在 dev mock 里验证。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {splitMaskBorderRadius} from '../../src/editor/engine/editor-util.ts';

// 独立工具函数已搬 editor/editor-util.ts（P）
const src = readFileSync(fileURLToPath(new URL('../../src/editor/editor-groups.ts', import.meta.url)), 'utf8')
    + readFileSync(fileURLToPath(new URL('../../src/editor/engine/editor-util.ts', import.meta.url)), 'utf8');
const menusSrc = readFileSync(fileURLToPath(new URL('../../src/editor/menus/editor-export-menus.ts', import.meta.url)), 'utf8');

test('拖拽预览只在贴到编辑区的外角使用面板圆角', () => {
    const area = {width: 800.5, height: 600.5};
    const inner = 'var(--r-xs)';
    const top = 'var(--editor-drop-top-radius, var(--r-xs))';
    const bottom = 'var(--workspace-panel-inner-radius, var(--r-xs))';
    const cases = [
        [{left: 0, top: 0, ...area}, [top, top, bottom, bottom]],
        [{left: 0, top: 0, width: 400.25, height: 600.5}, [top, inner, inner, bottom]],
        [{left: 400.25, top: 0, width: 400.25, height: 600.5}, [inner, top, bottom, inner]],
        [{left: 0, top: 0, width: 800.5, height: 300.25}, [top, top, inner, inner]],
        [{left: 0, top: 300.25, width: 800.5, height: 300.25}, [inner, inner, bottom, bottom]],
        [{left: 2, top: 2, width: 796.5, height: 596.5}, [inner, inner, inner, inner]],
    ] as const;
    for (const [mask, corners] of cases) {
        assert.equal(splitMaskBorderRadius(mask, area), corners.join(' '));
    }
});

function between(startMark, endMark) {
    const a = src.indexOf(startMark);
    assert.ok(a >= 0, '找不到起点：' + startMark);
    const b = src.indexOf(endMark, a + startMark.length);
    assert.ok(b >= 0, '找不到终点：' + endMark);
    return src.slice(a, b);
}

test('组内排序接 core/drag-reorder：容器是标签条，横向、起拖快照几何', () => {
    const mount = between('function mountTabReorder', 'const SPLIT_MAX_DEPTH');
    assert.ok(mount.includes('createDragReorder('), '标签条排序必须走通用内核，不再手写 dragover 判定');
    assert.ok(mount.includes('container: strip'), '内核容器是每组的标签条');
    assert.ok(mount.includes("itemSelector: '.tab[data-doc-id]'"), '落点项限定为标签页');
    assert.ok(mount.includes("axis: 'x'"), '标签条是横向排序');
    assert.ok(mount.includes("mode: 'shift'"), '标签页用让位（位移 = 拖动标签宽度 + 间距，宽度不一时也精确）');
    assert.ok(mount.includes('onDragStart'), '起拖时记录 dragTabId / dragTabGroupId，供分栏落区复用');
});

test('drop 消费内核记录的意图；旧的 pendingTabDrop / 让位类已移除', () => {
    const mount = between('function mountTabReorder', 'const SPLIT_MAX_DEPTH');
    assert.ok(mount.includes('moveTabInGroup(gid, docIdOf(draggedId), docIdOf(targetId), before)'),
        'drop 必须直接用内核给的 target/before 调 moveTabInGroup');
    assert.equal(src.includes('pendingTabDrop'), false, '不允许再引入第二套 pending 意图');
    assert.equal(src.includes('drop-gap'), false, '让位不再是 margin 插槽（改由内核 transform 平移）');
});

test('拖动中挡住 host 的分栏落区，结束统一清理分栏状态', () => {
    const mount = between('function mountTabReorder', 'const SPLIT_MAX_DEPTH');
    assert.ok(mount.includes('event.stopPropagation()'),
        '标签条上的 dragover 必须挡住 host，否则排序与分栏遮罩同时触发');
    assert.ok(mount.includes('dragTabId = null') && mount.includes('hideSplitMask()'),
        'dragend 要清掉拖动状态与分栏遮罩');
});

test('每个标签条挂内核，重建 DOM 前统一销毁旧实例', () => {
    const build = between('function buildGroup(', 'function refreshTabStripSpacers');
    assert.ok(build.includes('mountTabReorder(strip, gid, g)'), 'buildGroup 必须给标签条挂排序内核');
    const layout = between('function renderEditorLayout()', 'function buildSplitNode');
    assert.ok(layout.indexOf('disposeTabReorders()') >= 0 &&
        layout.indexOf('disposeTabReorders()') < layout.indexOf("deps.els.editor.textContent = ''"),
        '重建前必须先销毁内核（旧实例挂在脱离节点上会泄漏 document 监听）');
});

test('跨分页拖动：源条建立 session，其它标签条参与外部拖动判定', () => {
    const mount = between('function mountTabReorder', 'const SPLIT_MAX_DEPTH');
    assert.ok(mount.includes('tabDragSession = {docId: dragTabId, gid, span}'),
        'dragstart 要建立跨分页拖动会话（记录源 gid 与标签宽度）');
    assert.ok(mount.includes("entry.handle.acceptExternalDrag(String(rawId), span)"),
        'dragstart 要让其它标签条进入外部拖动模式');
    assert.ok(mount.includes('tabDragSession = null'), 'dragend 要清掉会话');
    assert.ok(mount.includes('entry.handle.releaseExternalDrag()'), 'dragend 要释放所有外部拖动状态');
    assert.ok(mount.includes('onExternalDrop'), '目标条要有外部 drop 回调');
    assert.ok(mount.includes('moveTabAcrossGroups(gid, docIdOf(externalId), docIdOf(targetId), before)'),
        '外部 drop 要走跨组移动');
    // tabReorders 现在存 {gid, handle}，buildGroup 挂内核时带 gid
    assert.ok(src.includes('tabReorders.push({gid, handle})'), 'tabReorders 要记录 gid（外部分支要跳过源条自己）');
    assert.ok(src.includes('for (const entry of tabReorders) entry.handle.destroy()'), 'disposeTabReorders 要遍历新结构');
});

test('跨组移动：先移除源组（唯一标签时关闭分页栏）再插入目标组，焦点跟随被拖标签', () => {
    const move = between('function moveTabAcrossGroups', 'function renderTabs()');
    assert.ok(move.includes('src.docIds = src.docIds.filter((id: any) => id !== srcId)'), '先从源组移除');
    assert.ok(move.includes('removeGroupIfEmpty(src.id)'), '源组空了要关闭分页栏（removeGroupIfEmpty 收拢 splitRoot）');
    assert.ok(move.includes('dest.docIds.splice(ti < 0 ? dest.docIds.length : (before ? ti : ti + 1), 0, srcId)'),
        '目标组按 targetId 前/后精确插入，找不到目标时追加末尾');
    assert.ok(move.includes('dest.activeId = srcId') && move.includes('focusedGroupId = dest.id'),
        '焦点与激活标签跟随被拖标签');
    assert.ok(move.indexOf('renderTabs()') >= 0 && move.indexOf('activateDoc(doc)') > move.indexOf('renderTabs()'),
        'activateDoc 在 renderTabs 之后（与 moveDocToGroup 一致）');
    assert.ok(move.includes('if (!src || !dest || src.id === dest.id) return'), '同组或找不到组时不动');
});

test('跨区拖出分栏仍由 wireHostDnd 接管，不依赖标签自身的 drop', () => {
    const host = between('function wireHostDnd', 'function showSplitMask');
    assert.ok(host.includes("host.addEventListener('dragover'") && host.includes('dragTabId === null'),
        '内容区分栏必须在 dragTabId 非空时判定落区');
    const tab = between('function buildGroupTab', '// 标签条横滚定位');
    assert.equal(/addEventListener\('dragover'/.test(tab), false, '标签自身不再手写 dragover（排序归内核）');
    assert.equal(/addEventListener\('drop'/.test(tab), false, '标签自身不再手写 drop（排序归内核）');
});

test('performDrop center 落点：跨组移动合回、同组只激活，不与组内排序冲突', () => {
    const drop = between('function performDrop(dz: any, srcId: any)', 'function renderBreadcrumb');
    // 源组只剩一个标签时任何落点都只激活，避免拆出空组
    assert.ok(drop.includes("srcG.id === dz.gid && srcG.docIds.length <= 1"),
        '源组单标签必须提前返回，避免拆出空组');
    // center 分支：跨组走 moveDocToGroup（内部会 removeGroupIfEmpty + 收缩 splitRoot）
    const center = between("if (dz.zone === 'center') {", 'const dir =');
    assert.ok(center.includes("dz.gid !== srcG.id") && center.includes('moveDocToGroup(doc.id, dz.gid)'),
        'center 落点跨组必须调用 moveDocToGroup 把标签移入目标组');
    assert.ok(center.includes('activateDoc(doc)') && center.includes('renderTabs()'),
        'center 落点同组仍只 activate + renderTabs，组内排序交给标签条内核');
    assert.ok(!center.includes('splitReplaceLeaf') && !center.includes('createGroup'),
        'center 合回不能新建分组或替换分割树叶，splitRoot 收缩由 moveDocToGroup 统一处理');
});

test('标签右键菜单与标签条工具菜单提供「移动到分组」「合并分组」入口', () => {
    // 右键菜单（editor-export-menus.ts）：复用注入的 moveDocToGroup / mergeEditorGroup
    assert.ok(menusSrc.includes("label: '移动到分组'") && menusSrc.includes("label: '合并分组'"),
        '标签右键菜单要有移动到分组 / 合并分组两项');
    assert.ok(menusSrc.includes('deps.moveDocToGroup(doc.id, g.id)') &&
        menusSrc.includes('deps.mergeEditorGroup(g0 && g0.id, g.id)'),
        '右键菜单动作必须复用现有函数，不新增 app_control 动作');
    // editor-groups.js 接线：转发函数 + 工具菜单入口
    const depsBlock = between('menusDeps.groupDocs =', 'const exportMenus =');
    assert.ok(depsBlock.includes('menusDeps.moveDocToGroup') && depsBlock.includes('menusDeps.mergeEditorGroup'),
        '必须把移动/合并函数注入菜单域');
    const tools = between('function showTabbarToolsMenu', 'function focusGroupById');
    assert.ok(tools.includes("label: '移动到分组'") && tools.includes("label: '合并分组'"),
        '标签条工具菜单要有移动到分组 / 合并分组两项');
    assert.ok(tools.includes('moveDocToGroup(activeDoc.id, g.id)') &&
        tools.includes('mergeEditorGroup(src.id, g.id)'),
        '工具菜单动作必须复用现有函数');
    // 单组时置灰（disabled 由 targets.length 决定）
    assert.ok(tools.includes('disabled: !activeDoc || !targets.length') &&
        tools.includes('disabled: !src || targets.length < 1'),
        '只有一个分组时两个入口都应置灰');
});
