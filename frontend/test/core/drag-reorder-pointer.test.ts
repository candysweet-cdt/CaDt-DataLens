// drag-reorder-pointer.test.ts —— 拖拽排序内核 Pointer Capture 输入层的源码守卫。
// 内核事件层靠源码断言钉住默认关闭、取消路径与清理；真实指针交互由手测 / smoke 覆盖。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ptrSrc = readFileSync(fileURLToPath(new URL('../../src/core/ui/drag-reorder-pointer.ts', import.meta.url)), 'utf8');
const coreSrc = readFileSync(fileURLToPath(new URL('../../src/core/ui/drag-reorder.ts', import.meta.url)), 'utf8');
const appCss = readFileSync(fileURLToPath(new URL('../../src/styles/app.css', import.meta.url)), 'utf8');

test('内核：pointer 选项默认关闭，开启时不设 draggable（避免与 HTML5 拖动双触发）', () => {
    assert.ok(coreSrc.includes('pointer?: boolean;'), '选项类型包含 pointer');
    assert.ok(coreSrc.includes('if (!options.pointer) {'), 'pointer 缺省时保持给元素设 draggable');
    assert.ok(coreSrc.includes('if (options.pointer) {'), '按选项决定是否绑定指针输入层');
    assert.ok(coreSrc.includes('pointer?.syncHandles()'), 'sync 只在外壳存在时补手柄标记');
    assert.ok(coreSrc.includes('pointer?.destroy()'), 'destroy 要销毁指针外壳');
});

test('内核：pointer 卸载 / 取消复用同一状态机，取消不触发 onDrop', () => {
    const cleanup = coreSrc.slice(coreSrc.indexOf('function cleanup()'), coreSrc.indexOf('// ---- 键盘排序'));
    assert.ok(cleanup.includes('pointerDragging = false'), 'cleanup 要清掉指针拖动标志');
    const end = coreSrc.slice(coreSrc.indexOf('function handlePointerEnd'), coreSrc.indexOf('function releaseExternalDrag'));
    assert.ok(end.includes('if (!commit) {'), '取消分支');
    assert.ok(end.includes('cleanup()'), '取消与提交都收尾');
    assert.ok(end.includes('onDrop(id, hit.targetId, hit.before)'), '提交复用 onDrop 契约');
    const cancelBranch = end.slice(end.indexOf('if (!commit) {'), end.indexOf('const id = draggingId;'));
    assert.equal(cancelBranch.includes('onDrop('), false, '取消分支不得调用 onDrop');
    assert.ok(coreSrc.includes('isBusy: () => !!draggingId || !!externalId'), '拖动中不接受新的 pointerdown');
});

test('指针输入层：按下不吞点按，超过移动阈值才捕获指针', () => {
    const down = ptrSrc.slice(ptrSrc.indexOf('function onPointerDown'), ptrSrc.indexOf('function onTouchMove'));
    assert.ok(down.includes('if (!event.isPrimary || event.button !== 0) return;'));
    assert.ok(!/(?:setPointerCapture|preventDefault|host\.start)\(/.test(down), '按下只登记候选');
    const start = ptrSrc.slice(ptrSrc.indexOf('function tryStart'), ptrSrc.indexOf('function onPointerMove'));
    assert.ok(start.includes('container.setPointerCapture(current.pointerId)'), '真正拖动时才捕获指针');
    assert.ok(start.indexOf('setPointerCapture') < start.indexOf('host.start'), '先捕获再通知宿主起拖');
    assert.ok(start.includes('guardReleaseClick'), '吞掉真正拖动后释放产生的 click');
    const move = ptrSrc.slice(ptrSrc.indexOf('function onPointerMove'), ptrSrc.indexOf('function onPointerUp'));
    assert.ok(move.indexOf('Math.hypot') >= 0);
    assert.ok(move.indexOf('tryStart(current)') < move.indexOf('event.preventDefault()'), '阈值通过后才起拖、才吞默认');
    assert.ok(ptrSrc.includes('event.detail === 0'), '保留键盘和程序化激活');
});

test('指针输入层：抬起 / 越界 / 取消 / Escape 与捕获丢失均收尾', () => {
    assert.ok(ptrSrc.includes("window.addEventListener('pointermove', onPointerMove"), '阈值前后都跟踪实际指针移动');
    assert.ok(ptrSrc.includes("window.addEventListener('pointerup', onPointerUp"), '抬起收尾');
    assert.ok(ptrSrc.includes("window.addEventListener('pointercancel', onPointerCancel"), 'pointercancel 取消');
    assert.ok(ptrSrc.includes("container.addEventListener('lostpointercapture', onLostCapture"), '捕获丢失取消');
    assert.ok(ptrSrc.includes("window.addEventListener('blur', cancelFromOutside)"), '窗口失焦取消');
    assert.ok(ptrSrc.includes("event.key !== 'Escape'"), 'Esc 取消');
    assert.ok(ptrSrc.includes('finish(inside)'), '容器外不提交');
    assert.ok(ptrSrc.includes('if (previous.dragging) host.end(commit)'), '候选未变成拖动时不调用提交');
    const finish = ptrSrc.slice(ptrSrc.indexOf('function finish('));
    assert.ok(finish.includes('releasePointerCapture'), '收尾释放指针捕获');
});

test('指针输入层：手柄标记（值 = 拖动主轴）与销毁还原', () => {
    assert.ok(ptrSrc.includes("const axisMark = host.axis === 'x' ? 'x' : 'y';"), '标记值取拖动主轴');
    assert.ok(ptrSrc.includes("node.setAttribute('data-drag-pointer', axisMark)"), '给手柄补手势标记');
    assert.ok(ptrSrc.includes("node.removeAttribute('data-drag-pointer')"), 'destroy 还原手柄标记');
    assert.ok(ptrSrc.includes('marked.clear()'), '还原后清空记录');
    const destroy = ptrSrc.slice(ptrSrc.indexOf('destroy(): void {'));
    assert.ok(destroy.includes("removeEventListener('pointerdown', onPointerDown)"), 'destroy 摘 container 监听');
    assert.ok(destroy.includes("removeEventListener('touchmove', onTouchMove)"), 'destroy 摘 container touchmove 监听');
    assert.ok(destroy.includes("removeEventListener('blur', cancelFromOutside)"), 'destroy 摘 window blur');
    // 外壳把主轴透传给指针输入层
    assert.ok(coreSrc.includes('axis,\n            isBusy: () => !!draggingId || !!externalId'), 'pointer 外壳透传 axis');
});

test('触屏：长按才起拖，按住期间滑动放弃候选（把手势留给原生滚动）', () => {
    assert.ok(ptrSrc.includes('const TOUCH_HOLD_MS = 450;'), '长按阈值常量');
    assert.ok(ptrSrc.includes('const TOUCH_SLOP_PX = 10;'), '长按等待期的滑动容差');
    const down = ptrSrc.slice(ptrSrc.indexOf('function onPointerDown'), ptrSrc.indexOf('function onTouchMove'));
    assert.ok(down.includes("if (pointerType === 'touch')"), '只有触屏走长按定时');
    const holdBlock = down.slice(down.indexOf("if (pointerType === 'touch')"), down.indexOf("window.addEventListener('pointermove'"));
    assert.ok(holdBlock.includes('window.setTimeout'), '长按由定时器触发');
    assert.ok(holdBlock.includes('TOUCH_HOLD_MS'), '定时用长按阈值');
    assert.ok(holdBlock.includes('tryStart(current)'), '到点才进入拖动');
    assert.ok(!holdBlock.includes('setPointerCapture'), '长按等待期间不捕获指针');
    assert.ok(ptrSrc.includes('if (previous) clearHold(previous);'), '收尾要清掉长按定时器');

    const move = ptrSrc.slice(ptrSrc.indexOf('function onPointerMove'), ptrSrc.indexOf('function onPointerUp'));
    const touchStart = move.indexOf("if (current.pointerType === 'touch')");
    assert.ok(touchStart >= 0, '移动处理里触屏分支与鼠标阈值分开');
    const touchBranch = move.slice(touchStart, move.indexOf('event.preventDefault();', touchStart));
    assert.ok(touchBranch.includes('TOUCH_SLOP_PX') && touchBranch.includes('finish(false)'),
        '按住期间滑动超过容差即放弃候选');
    assert.ok(!touchBranch.includes('event.preventDefault'), '放弃候选前不 preventDefault，原生滚动才起得来');
    assert.ok(!touchBranch.includes('host.move'), '长按到点之前不跟手移动');

    const touchMove = ptrSrc.slice(ptrSrc.indexOf('function onTouchMove'), ptrSrc.indexOf("container.addEventListener('pointerdown', onPointerDown)"));
    assert.ok(touchMove.includes('if (!press?.dragging) return;'), '只有真正拖动中才拦滚动');
    assert.ok(touchMove.includes('event.preventDefault()'), '起拖后 preventDefault 拦原生滚动');
    assert.ok(ptrSrc.includes("container.addEventListener('touchmove', onTouchMove, {passive: false})"),
        '非被动 touchmove 监听才能在 touchstart 前就位并拦住滚动');
});

test('触屏：手柄的 touch-action 沿主轴放开 pan（不能写死 none，否则滚动全被吞成拖动）', () => {
    assert.ok(appCss.includes('[data-drag-pointer] { touch-action: pan-y; user-select: none; }'),
        '竖列手柄放开 pan-y');
    assert.ok(appCss.includes('[data-drag-pointer="x"] { touch-action: pan-x; }'), '横列手柄放开 pan-x');
    assert.equal(appCss.includes('[data-drag-pointer="1"] { touch-action: none'), false,
        '不能回退成写成 none 的规则');
});
