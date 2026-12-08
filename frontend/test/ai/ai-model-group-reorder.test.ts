// test/ai/ai-model-group-reorder.test.ts —— 账号分组的拖动排序接线守卫。
//
// 背景（用户实测「分组内部排序有问题」）：外层排序内核把「整组块」当项，而组内成员卡
// 的矩形被块矩形包含 —— 落点判定永远先命中外层块，组内拖动等于没反应。
// 修复：两层内核 —— 外层只排「散账号 + 整组块」，每个组块另有自己的内核排组内成员；
// 外层用 ignoreSelector 让开成员卡上的拖动。
//
// 这些是纯接线，单测无 WebView2 实拖，走源码守卫；真实拖动在 dev mock 里用合成 DragEvent 验证。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const src = readFileSync(
    fileURLToPath(new URL('../../src/ai/settings/ai-model-settings.ts', import.meta.url)), 'utf8');
const core = readFileSync(
    fileURLToPath(new URL('../../src/core/ui/drag-reorder.ts', import.meta.url)), 'utf8');

function between(startMark, endMark) {
    const a = src.indexOf(startMark);
    assert.ok(a >= 0, '找不到起点：' + startMark);
    const b = src.indexOf(endMark, a + startMark.length);
    assert.ok(b >= 0, '找不到终点：' + endMark);
    return src.slice(a, b);
}

test('外层内核只排「散账号 + 整组块」，成员卡上的拖动交给内层', () => {
    const mount = between('function mountCardReorder()', '// 账号卡右侧图标按钮');
    assert.ok(mount.includes("itemSelector: '.ai-model-card[data-profile-id]:not(.ai-model-card-member), .ai-model-group[data-group-id]'"),
        '外层项必须是散账号卡（排除成员卡）与整组块');
    assert.ok(mount.includes("ignoreSelector: '.ai-model-card-member'"),
        '外层要忽略成员卡上的 dragstart，否则组内拖动会被当成「拖整组」');
    assert.ok(core.includes('ignoreSelector'), '内核支持 ignoreSelector（嵌套列表的拖动源隔离）');
});

test('每个组块挂自己的内层内核，只排组内成员卡', () => {
    const inner = between('function mountGroupReorder', 'function mountCardReorder');
    assert.ok(inner.includes('createDragReorder('), '组内排序要走同一套内核');
    assert.ok(inner.includes('container: block'), '容器是组块本身');
    assert.ok(inner.includes("itemSelector: '.ai-model-card-member[data-profile-id]'"),
        '内层项只有成员卡（组头不参与组内排序）');
    assert.ok(inner.includes('reorderProfiles(draggedId, targetId, before)'),
        '落点直接换算成 profiles 数组的重排');
    const build = between('function buildGroupBlock', 'function groupActiveMember');
    assert.ok(build.includes('mountGroupReorder(block)'), 'buildGroupBlock 必须给组块挂内层内核');
});

test('重建列表前销毁组内内核；拖动中（任一层）推迟重绘', () => {
    const render = between('function renderModelList()', 'const profiles = getConfig().profiles;');
    assert.ok(render.includes('isAnyCardDragging()'), '拖动判定要覆盖内外两层');
    assert.ok(render.includes('cardRenderPending = true'), '拖动中把重绘推迟到 dragend');
    assert.ok(render.indexOf('disposeGroupReorders()') >= 0 &&
        render.indexOf('disposeGroupReorders()') < render.indexOf("opt.modelList.innerHTML = ''"),
        '旧组块的核内要在 innerHTML 清空前销毁（否则留下 document 监听）');
});

test('分组块结构：data-group-id 在整块上，成员卡带 member 类', () => {
    const build = between('function buildGroupBlock', 'function groupActiveMember');
    assert.ok(build.includes('block.dataset.groupId = groupMeta.id'), '整块带 data-group-id（外层拖动项的 id 来源）');
    const card = between('function renderProfileCard', 'const head = document.createElement');
    assert.ok(card.includes("' ai-model-card-member'"), '组内成员卡必须带 member 类（内层项选择器依赖它）');
});
