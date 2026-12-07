// tab-drag-reorder.test.ts —— 标签拖动排序的接线守卫。
//
// 背景（用户实测「拖动能拖但换不了」）：让位动画 .drop-gap { margin-left:88px } 在 dragover
// 时把目标标签从鼠标底下推开，drop 落在让位出来的 .etabs 空白区而非标签上；旧实现只在
// 标签自身监听 drop，落点不是标签就没人 preventDefault / 提交排序 → 松手毫无反应。
// 修复：dragover 记录「插到谁前/后」的意图，drop 在标签或标签条兜底处消费同一份意图。
//
// 这些是纯 DOM 事件接线，单测无 WebView2 实拖，走源码守卫；真实拖动已在 dev mock 里
// 用合成 DragEvent 验证（让位动画后落点变 .etabs 仍能正确换序）。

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

test('dragover 记录独立意图 pendingTabDrop，不依赖 drop 落点元素', () => {
    const block = between('tab.addEventListener(\'dragover\'', 'tab.addEventListener(\'drop\'');
    assert.ok(block.includes('pendingTabDrop = {'),
        'dragover 必须把「插到哪个标签前/后」记入 pendingTabDrop，让位动画后落点变化时仍能排序');
    assert.ok(block.includes('targetId: doc.id') && block.includes('before'),
        '意图要含目标标签 id 与 before 方向');
    assert.ok(block.includes('e.preventDefault()') && block.includes('e.dataTransfer.dropEffect = \'move\''),
        'dragover 仍需 preventDefault 并把 dropEffect 设为 move');
});

test('drop 提交意图，标签与标签条兜底都调用 commitTabDrop', () => {
    const commit = between('function commitTabDrop(gid: any)', '// ---- app_control 分组动作');
    assert.ok(commit.includes('moveTabInGroup(gid, srcId, pending.targetId, pending.before)'),
        'commitTabDrop 必须用记录的意图调用 moveTabInGroup');
    assert.ok(commit.includes('pendingTabDrop = null') && commit.includes('dragTabId = null'),
        '提交后要清空意图与拖动状态，避免下一次拖放复用旧值');
    // 标签自身 drop + 标签条兜底 drop 两处都要提交
    const tabDrop = between('tab.addEventListener(\'drop\'', 'return tab;');
    assert.ok(tabDrop.includes('commitTabDrop(g.id)'), '标签自身 drop 要提交意图');
    const stripBlock = between('strip.className = \'etabs\'', 'const single =');
    assert.ok(stripBlock.includes("strip.addEventListener('drop'") && stripBlock.includes('commitTabDrop(gid)'),
        '标签条要有 drop 兜底，接住让位动画后落在空白区的 drop');
    assert.ok(stripBlock.includes("strip.addEventListener('dragover'") && stripBlock.includes('e.preventDefault()'),
        '标签条 dragover 兜底要 preventDefault，否则落在空白区的 drop 根本不触发');
});

test('标签条兜底只在内部标签拖动时生效，不干扰外部文件拖放', () => {
    const stripBlock = between('strip.className = \'etabs\'', 'const single =');
    // 两处兜底监听都要先判 dragTabId / dragTabGroupId
    const guards = stripBlock.match(/if \(dragTabId === null \|\| dragTabGroupId !== gid\) return;/g) || [];
    assert.ok(guards.length >= 2,
        '标签条 dragover/drop 兜底都必须先判「本组标签在拖」，否则会误拦外部文件拖放');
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
        'center 落点同组仍只 activate + renderTabs，组内排序交给 commitTabDrop');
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
