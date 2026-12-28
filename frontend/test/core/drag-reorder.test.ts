// drag-reorder.test.ts —— 通用拖拽排序内核的纯逻辑守卫。
//
// 内核的 DOM 事件层靠源码守卫与 dev 手测；这里只钉住最容易回归的两件事：
// 落点判定（用起拖快照的区间中线）与让位计算（平移谁、移多少）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {computeDropTarget, computeShifts, computeInsertShifts} from '../../src/core/ui/drag-reorder.ts';

const src = readFileSync(fileURLToPath(new URL('../../src/core/ui/drag-reorder.ts', import.meta.url)), 'utf8');

const row = (id: string, start: number, size = 10) => ({id, start, size});

test('落点判定：按快照中线插到目标项之前 / 之后', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    assert.deepEqual(computeDropTarget(rects, 'b', 2), {targetId: 'a', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 12), {targetId: 'c', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 26), {targetId: 'c', before: false});
    assert.deepEqual(computeDropTarget(rects, 'b', -50), {targetId: 'a', before: true});
    assert.deepEqual(computeDropTarget(rects, 'b', 500), {targetId: 'c', before: false});
});

test('落点判定：拖动项被排除，单项列表不产生落点', () => {
    assert.deepEqual(computeDropTarget([row('a', 0), row('b', 10)], 'a', 50), {targetId: 'b', before: false});
    assert.equal(computeDropTarget([row('a', 0)], 'a', 5), null);
    assert.equal(computeDropTarget([], 'a', 5), null);
});

test('落点判定用缓存区间，不受目标项被平移影响', () => {
    // 让位时目标项视觉上会平移，但判定始终用起拖快照：同一指针重复算结果必须一致
    const rects = [row('a', 0, 24), row('b', 24, 24), row('c', 48, 24)];
    const first = computeDropTarget(rects, 'a', 30);
    const second = computeDropTarget(rects, 'a', 30);
    assert.deepEqual(first, second);
    assert.deepEqual(first, {targetId: 'b', before: true}); // 指针在 b 前半 = 留在原位
    assert.deepEqual(computeDropTarget(rects, 'a', 40), {targetId: 'c', before: true}); // 越过 b 中线才算换位
});

test('让位计算：向后拖时中间项上移一个槽位', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'c', before: false}), [
        {id: 'b', delta: -10},
        {id: 'c', delta: -10},
    ]);
});

test('让位计算：向前拖时中间项下移一个槽位', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    assert.deepEqual(computeShifts(rects, 'd', {targetId: 'a', before: true}), [
        {id: 'a', delta: 10},
        {id: 'b', delta: 10},
        {id: 'c', delta: 10},
    ]);
});

test('让位计算：插回原位不产生位移', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    assert.deepEqual(computeShifts(rects, 'b', {targetId: 'c', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'b', {targetId: 'a', before: false}), []);
});

test('让位计算：槽位含原有间距，不吞掉列表 gap', () => {
    const rects = [row('a', 0), row('b', 12), row('c', 24)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'c', before: false}), [
        {id: 'b', delta: -12},
        {id: 'c', delta: -12},
    ]);
    assert.deepEqual(computeShifts(rects, 'c', {targetId: 'a', before: true}), [
        {id: 'a', delta: 12},
        {id: 'b', delta: 12},
    ]);
});

test('让位计算：目标就是自己 / 未知目标时不动作', () => {
    const rects = [row('a', 0), row('b', 10)];
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'a', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'a', {targetId: 'ghost', before: true}), []);
    assert.deepEqual(computeShifts(rects, 'ghost', {targetId: 'a', before: true}), []);
});

test('让位计算：高度不一的列表按各自尺寸累积位置', () => {
    // 组节头 28 + gap 8 + 两张 90 的账号卡
    const rects = [row('head', 0, 28), row('cardA', 36, 90), row('cardB', 134, 90)];
    // 把 cardA 拖到 cardB 之后：新顺序 [head, cardB, cardA]
    assert.deepEqual(computeShifts(rects, 'cardA', {targetId: 'cardB', before: false}), [
        {id: 'cardB', delta: -98}, // cardB 从 134 → 36
    ]);
    // 把 cardB 拖到 head 之后（cardA 之前）：新顺序 [head, cardB, cardA]
    assert.deepEqual(computeShifts(rects, 'cardB', {targetId: 'head', before: false}), [
        {id: 'cardA', delta: 98},
    ]);
});

test('让位计算：拖「整块」时按 span 占位（拖组节头 = 整组高度）', () => {
    const rects = [row('head', 0, 28), row('cardA', 36, 90), row('cardB', 134, 90)];
    // 拖组节头到 cardA 之后：整组占 126 → cardB 让出 98px
    assert.deepEqual(computeShifts(rects, 'head', {targetId: 'cardA', before: false}, 126), [
        {id: 'cardA', delta: -36},
        {id: 'cardB', delta: 98},
    ]);
    // 不传 span 时退回自身尺寸（节头 28）：cardB 恰好没动，不产生位移
    assert.deepEqual(computeShifts(rects, 'head', {targetId: 'cardA', before: false}), [
        {id: 'cardA', delta: -36},
    ]);
});

test('横向（标签页）：start/size 按左/宽解释，语义与纵向一致', () => {
    const tabs = [row('t1', 0, 100), row('t2', 100, 60), row('t3', 160, 80)];
    assert.deepEqual(computeDropTarget(tabs, 't1', 170), {targetId: 't3', before: true});
    assert.deepEqual(computeShifts(tabs, 't1', {targetId: 't3', before: true}), [
        {id: 't2', delta: -100},
    ]);
});

test('拖动期间光标稳定：容器空白 / 单项列表不设禁止，容器外也兜底保持 move', () => {
    const dragover = src.slice(src.indexOf('function handleDragOver'), src.indexOf('function handleDocumentDragOver'));
    assert.ok(dragover.includes("dropEffect = 'none'"), '只有明确拒绝的落点（canDrop=false）才显示禁止光标');
    assert.ok(dragover.includes('rejected') && dragover.includes("dropEffect = 'move'"),
        '其余情况（含无落点 / 单项列表）都保持 move，不闪禁止');
    assert.equal(/if \(accepted\)/.test(dragover), false, '不再以「有落点」为保持 move 的条件');
    assert.ok(src.includes('function handleDocumentDragOver'), '指针离开容器要有 document 兜底');
    assert.ok(src.includes("document.addEventListener('dragover', handleDocumentDragOver, true)"),
        '兜底监听要挂在 document capture 阶段');
    assert.ok(src.includes("document.removeEventListener('dragover', handleDocumentDragOver, true)"),
        'destroy 要摘掉兜底监听');
});

test('让位/插入线两种模式各自暴露给样式：data-drag-mode 只活到拖动结束', () => {
    assert.ok(src.includes("container.setAttribute('data-drag-mode', mode)"), '起拖时把模式挂到容器上供 CSS 区分');
    assert.ok(src.includes("container.removeAttribute('data-drag-mode')"), '收尾要清掉，避免下一次拖动沿用旧模式');
    assert.ok(src.includes('mode = \'shift\''), '默认让位模式：拖动项隐藏、后面的项平移补位');
});

test('外部拖动插入让位：插入点及其之后整体右移 span + gap', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    // 插到首项之前：全部右移
    assert.deepEqual(computeInsertShifts(rects, 0, 12), [
        {id: 'a', delta: 12}, {id: 'b', delta: 12}, {id: 'c', delta: 12},
    ]);
    // 插到中间：只有 b / c 右移
    assert.deepEqual(computeInsertShifts(rects, 1, 12), [
        {id: 'b', delta: 12}, {id: 'c', delta: 12},
    ]);
    // 插到末尾：无位移（没有项需要让位）
    assert.deepEqual(computeInsertShifts(rects, 3, 12), []);
    // 空列表：无位移
    assert.deepEqual(computeInsertShifts([], 0, 12), []);
});

test('外部拖动插入让位：不等高列表仍按 span + 中位 gap 整体右移', () => {
    const rects = [row('head', 0, 28), row('card', 36, 90)];
    // gap = 8，span = 100 → 让位量 108
    assert.deepEqual(computeInsertShifts(rects, 1, 100), [{id: 'card', delta: 108}]);
    // 插到最前：两项都右移
    assert.deepEqual(computeInsertShifts(rects, 0, 100), [
        {id: 'head', delta: 108}, {id: 'card', delta: 108},
    ]);
});

test('跨容器拖动：acceptExternalDrag / releaseExternalDrag / onExternalDrop 三件套', () => {
    assert.ok(src.includes('acceptExternalDrag'), '句柄要暴露 acceptExternalDrag（让目标容器参与外部拖动）');
    assert.ok(src.includes('releaseExternalDrag'), '句柄要暴露 releaseExternalDrag（dragend 时清理）');
    assert.ok(src.includes('onExternalDrop'), '选项要支持 onExternalDrop 回调');
    assert.ok(src.includes('externalId') && src.includes('externalSpan'), '外部拖动状态要有独立变量');
    assert.ok(src.includes('computeInsertShifts'), '外部拖动的让位走 computeInsertShifts');
    const cleanup = src.slice(src.indexOf('function cleanup()'), src.indexOf('function releaseExternalDrag'));
    assert.equal(/\bexternalId\s*=/.test(cleanup), false, 'cleanup 只清本容器发起的拖动，外部状态由 releaseExternalDrag 管');
    assert.ok(src.includes('releaseExternalDrag();'), 'handleDrop 的外部分支要调用 releaseExternalDrag');
});

test('拖影用克隆节点：原位可以隐藏，手上那份保持可见（半透明）', () => {
    const start = src.slice(src.indexOf('function handleDragStart'), src.indexOf('function handleDragOver'));
    assert.ok(start.includes('cloneNode(true)'), '拖影必须是克隆，不能用被拖元素本身');
    assert.ok(start.includes("'drag-reorder-ghost'"), '拖影带独立类名（CSS 给它半透明与脱离视口定位）');
    assert.ok(start.includes('setDragImage('), '仍要显式设拖影，否则浏览器默认截图会把隐藏的原位一起拍进去');
    assert.equal(/setDragImage\(\s*item,/.test(start), false, '不能再拿 item 本身当拖影');
    assert.ok(src.includes('ghostEl.remove()'), 'dragend 要清理拖影克隆（留在文档里直到快照取完）');
});

test('拖影定位必须内联写死：克隆带着原项类，类样式会压掉 .drag-reorder-ghost 的 fixed', () => {
    // 事故：.ab-btn { position: relative } 写在 .drag-reorder-ghost { position: fixed } 之后、同优先级 →
    // 活动栏拖影掉回文档流底部（视口外），拖的时候手上什么都没有。内联样式压过一切类规则。
    const pin = src.slice(src.indexOf('function pinGhost'), src.indexOf('function showPointerPreview'));
    assert.ok(pin.includes("ghost.style.position = 'fixed'"), '内联 position: fixed');
    assert.ok(pin.includes("ghost.style.left = left"), '内联 left（指针拖影 0、HTML5 拖影 -10000px）');
    assert.ok(pin.includes("ghost.style.top = '0'"), '内联 top: 0');
    assert.ok(pin.includes("ghost.style.margin = '0'"), '内联 margin: 0（克隆项自己的 margin 不再带入）');
    assert.ok(pin.includes("ghost.style.transition = 'none'"), '内联 transition: none（不让克隆项的过渡拖慢跟手）');
    const preview = src.slice(src.indexOf('function showPointerPreview'), src.indexOf('function beginPointerDrag'));
    assert.ok(preview.includes("pinGhost(ghost, '0')"), '指针预览拖影内联定位到 (0,0) 再靠 transform 跟手');
    const dragStart = src.slice(src.indexOf('function handleDragStart'), src.indexOf('function handleDragOver'));
    assert.ok(dragStart.includes("pinGhost(ghost, '-10000px')"), 'HTML5 拖影内联挪出视口');
});

test('slot 模式：落点插空内容占位框，源位置收起（不复制拖动项内容）', () => {
    assert.ok(src.includes("mode?: 'shift' | 'line' | 'slot'"), 'mode 类型包含 slot');
    const slot = src.slice(src.indexOf('function ensureSlot'), src.indexOf('function removeSlot'));
    assert.ok(slot.includes("document.createElement('div')"), '占位框是空 div，不克隆拖动项内容');
    assert.equal(slot.includes('cloneNode'), false, '不允许克隆自身（用户要求空内容占位框）');
    assert.ok(slot.includes("'drag-reorder-slot'"), '占位框带固定类名（样式在 app.css）');
    assert.ok(slot.includes("axis === 'x'"), '按轴给尺寸：横向设宽、纵向设高');
    assert.ok(src.includes('function placeSlot'), '落点要把占位框插到目标项前/后');
    assert.ok(src.includes('items[items.length - 1][0].nextSibling'),
        '落在最后一项之后要插在最后一个 item 后面（appendChild 会越过工具区 spacer，被压住 / 挤出可视区）');
    assert.ok(src.includes('function revealSlot') && src.includes('revealSlot();'), '占位框要滚进可视区');
    assert.equal(/\.scrollIntoView\(/.test(src), false, '不能用 scrollIntoView（会连带滚动祖先容器）');
    assert.ok(src.includes('if (!slotEl) placeSlotAtSource()'), '起拖时占位框要先顶到源原位，再隐藏源（同帧，否则闪一下）');
    assert.ok(src.includes('else if (draggingId && draggedEl) placeSlotAtSource()'),
        '没有落点时占位框留在源原位，不能直接 removeSlot（会让后面的项往前补一格）');
    assert.ok(src.includes('else removeSlot()'), '外部拖动没有落点时才移除占位框');
    assert.ok(src.includes("sourceEl.style.display = 'none'"), '源元素在拖动期间收起（占位框负责显示落点）');
    assert.ok(src.includes('requestAnimationFrame'), '收起放在 rAF，避免 dragstart 当场取消拖动');
    assert.ok(src.includes('draggedEl.style.display = sourcePrevDisplay'), 'dragend 要恢复源元素 display');
    assert.ok(src.includes('removeSlot();'), 'cleanup / releaseExternalDrag 都要移除占位框');
});

test('slot 模式：拖动中 DOM 重建后自愈（占位框与拖动源重新绑回当前节点）', () => {
    // 背景：列表拖动中被整体重绘（innerHTML='' / 换父节点）时，slotEl 变量还指着已摘掉的节点，
    // 而 setTarget 对「落点没变」短路、不会重画 —— 占位框就永久消失（实测于 composer 排队消息拖动）。
    assert.ok(src.includes('function resyncAfterRebuild'), '内核要有 DOM 重建自愈函数');
    const resync = src.slice(src.indexOf('function resyncAfterRebuild'), src.indexOf('function clearShifts'));
    assert.ok(resync.includes('container.contains(draggedEl)') && resync.includes('draggedEl.isConnected'),
        '要检测拖动源是否被重建摘出文档');
    assert.ok(resync.includes('container.contains(slotEl)') && resync.includes('slotEl.isConnected'),
        '要检测占位框是否被重建摘出文档');
    assert.ok(resync.includes('slotEl = null') && resync.includes('renderShifts()'),
        '占位框失效后要丢引用并强制重画（不能等 setTarget 的差值短路）');
    assert.ok(resync.includes('draggedEl = next') && resync.includes("next.style.display = 'none'"),
        '拖动源被换新节点时要重新按住收起，否则源行复位');
    const dragOver = src.slice(src.indexOf('function handleDragOver'), src.indexOf('function handleDocumentDragOver'));
    assert.ok(dragOver.includes('resyncAfterRebuild();'), 'dragover 要兜一次自愈（MutationObserver 之外的情况）');
    assert.ok(src.includes('observer = new MutationObserver(() => {') && src.includes('resyncAfterRebuild();'),
        'MutationObserver 要在重建当帧自愈，不等指针移动');
    // 拖动源脱离文档时 placeSlotAtSource 不能再拿它当 insertBefore 参照（会抛 NotFoundError）
    const atSource = src.slice(src.indexOf('function placeSlotAtSource'), src.indexOf('function resyncAfterRebuild'));
    assert.ok(atSource.includes('draggedEl.parentElement !== parent'),
        '源节点不在父节点里时要放弃 insertBefore 参照');
});

test('可选体验层默认关闭：keyboard / pointer / settle 不传就不启用', () => {
    assert.ok(src.includes("import {bindKeyboardReorder, nextKeyboardTarget, type KeyboardMove} from './drag-reorder-keyboard.ts';"));
    assert.ok(src.includes("import {bindPointerReorder} from './drag-reorder-pointer.ts';"));
    assert.ok(src.includes("import {captureSettleSnapshot, playSettle, type SettleRect} from './drag-reorder-settle.ts';"));
    assert.ok(src.includes('if (keyboardOption) {'), 'keyboard 缺省不绑定键盘外壳');
    assert.ok(src.includes('if (options.pointer) {'), 'pointer 缺省不绑定指针外壳');
    assert.ok(src.includes('if (!options.pointer) {'), '默认（pointer 未开）仍给元素设 draggable');
    assert.ok(src.includes('options.settle && id'), 'settle 缺省不捕获 / 不播放');
    assert.ok(src.includes('if (before) playSettle(container, itemSelector, idOf, before);'), '只在 settle 开启且有记录时播放');
});

test('ignoreSelector：HTML5 与指针两条输入路径都按原始事件目标判（归一成手柄之前）', () => {
    // HTML5 路径一直在 dragstart 里按 event.target 判；指针路径曾经先 closest 成手柄再判——
    // 没有手柄（整项可拖）时目标已被换成项本身，项内部的按钮永远拦不住。
    const html5 = src.slice(src.indexOf('function handleDragStart'), src.indexOf('function handleDragOver'));
    assert.ok(html5.includes('event.target instanceof Element && event.target.closest(ignoreSelector)'),
        'HTML5 路径按原始 event.target 判');
    const pointerLocate = src.slice(src.indexOf('pointer = bindPointerReorder({'), src.indexOf('acceptsHandle:'));
    const ignoreAt = pointerLocate.indexOf('target.closest(ignoreSelector)');
    const normalizeAt = pointerLocate.indexOf('target.closest(handleSelector || itemSelector)');
    assert.ok(ignoreAt >= 0, '指针路径要判 ignoreSelector');
    assert.ok(ignoreAt < normalizeAt, '指针路径必须在归一成手柄**之前**按原始 target 判 ignoreSelector');
});
