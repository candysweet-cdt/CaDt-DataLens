// capture-geometry.test.ts：截图遮罩的纯几何——坐标换算、钳制、手柄命中与缩放（node:test，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    rectFromPoints, toPhysical, toCss, clampPoint, clampRect, clampRectInside, pointInRect, handleAt, resizeRect,
    cursorForHandle, handleAnchor, toolbarPlacement, magnifierAnchor, scaleOf, HANDLES,
    sizeLabelAnchor, clampOrigin, isDoublePress, withinCss, DOUBLE_PRESS_MS, type PressMark,
} from '../../src/capture/capture-geometry.ts';

test('rectFromPoints：任意两个角都归一成非负宽高', () => {
    assert.deepEqual(rectFromPoints({x: 30, y: 50}, {x: 10, y: 20}), {x: 10, y: 20, w: 20, h: 30});
    assert.deepEqual(rectFromPoints({x: 10, y: 20}, {x: 30, y: 50}), {x: 10, y: 20, w: 20, h: 30});
    assert.deepEqual(rectFromPoints({x: 5, y: 5}, {x: 5, y: 5}), {x: 5, y: 5, w: 0, h: 0});
});

test('toPhysical / toCss：CSS 坐标乘缩放比、四舍五入到物理像素；往返不漂', () => {
    // 期望值逐个手算（CSS 坐标 × 缩放比，四舍五入），不复述实现公式
    assert.deepEqual(toPhysical(100, 40, 1), {x: 100, y: 40});
    assert.deepEqual(toPhysical(100, 40, 1.25), {x: 125, y: 50});
    assert.deepEqual(toPhysical(100, 40, 1.5), {x: 150, y: 60});
    assert.deepEqual(toPhysical(101, 41, 2), {x: 202, y: 82});
    assert.deepEqual(toPhysical(10.3, 0.4, 2), {x: 21, y: 1}, '亚像素坐标取整，不留亚像素选区');
    for (const dpr of [1, 1.25, 1.5, 2]) {
        const back = toCss(toPhysical(100, 40, dpr), dpr);
        assert.ok(Math.abs(back.x - 100) < 0.5 && Math.abs(back.y - 40) < 0.5, `dpr ${dpr} 往返偏差过大`);
    }
    // 缩放比缺失 / 非法：按 1 处理，不产出 NaN
    assert.equal(scaleOf(0), 1);
    assert.equal(scaleOf(Number.NaN), 1);
    assert.deepEqual(toPhysical(100, 40, 0), {x: 100, y: 40});
});

test('clampPoint / clampRect：一切以本屏为界，钳完没面积返回 null', () => {
    const bounds = {w: 800, h: 600};
    assert.deepEqual(clampPoint({x: -5, y: 700}, bounds), {x: 0, y: 600});
    assert.deepEqual(clampPoint({x: 12.5, y: 33.5}, bounds), {x: 12.5, y: 33.5});
    assert.deepEqual(clampRect({x: -10, y: -10, w: 100, h: 100}, bounds), {x: 0, y: 0, w: 90, h: 90});
    assert.deepEqual(clampRect({x: 750, y: 550, w: 500, h: 500}, bounds), {x: 750, y: 550, w: 50, h: 50});
    assert.equal(clampRect({x: -500, y: 0, w: 100, h: 100}, bounds), null, '完全在屏外');
    assert.equal(clampRect({x: 800, y: 0, w: 100, h: 100}, bounds), null, '只有一条边相接');
    // 非有限数进来不能放行一个 NaN 矩形（大小比较对 NaN 全是 false）
    assert.equal(clampRect({x: Number.NaN, y: 0, w: 100, h: 100}, bounds), null, 'NaN');
    assert.equal(clampRect({x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 100}, bounds), null, 'Infinity');
});

test('clampRectInside：平移钳制——尺寸不变，整体拖出屏幕时停在屏边', () => {
    const bounds = {w: 800, h: 600};
    assert.deepEqual(clampRectInside({x: 12, y: 34, w: 100, h: 50}, bounds), {x: 12, y: 34, w: 100, h: 50});
    assert.deepEqual(clampRectInside({x: -600, y: -550, w: 200, h: 100}, bounds), {x: 0, y: 0, w: 200, h: 100}, '交集式钳制在这里会返回 null');
    assert.deepEqual(clampRectInside({x: 5000, y: 5000, w: 200, h: 100}, bounds), {x: 600, y: 500, w: 200, h: 100});
    assert.deepEqual(clampRectInside({x: 300, y: 300, w: 1000, h: 700}, bounds), {x: 0, y: 0, w: 1000, h: 700}, '比屏还大时对齐到原点、不裁尺寸');
});

test('pointInRect：左闭右开，右 / 下边界算在外面', () => {
    const r = {x: 10, y: 10, w: 100, h: 50};
    assert.equal(pointInRect({x: 10, y: 10}, r), true);
    assert.equal(pointInRect({x: 109, y: 59}, r), true);
    assert.equal(pointInRect({x: 110, y: 30}, r), false);
    assert.equal(pointInRect({x: 50, y: 60}, r), false);
});

test('handleAt：先四角、再四边、再中间与远处', () => {
    const sel = {x: 100, y: 100, w: 200, h: 100};
    assert.equal(handleAt({x: 100, y: 100}, sel, 1), 'nw');
    assert.equal(handleAt({x: 300, y: 100}, sel, 1), 'ne');
    assert.equal(handleAt({x: 100, y: 200}, sel, 1), 'sw');
    assert.equal(handleAt({x: 300, y: 200}, sel, 1), 'se');
    assert.equal(handleAt({x: 200, y: 100}, sel, 1), 'n');
    assert.equal(handleAt({x: 200, y: 200}, sel, 1), 's');
    assert.equal(handleAt({x: 100, y: 150}, sel, 1), 'w');
    assert.equal(handleAt({x: 300, y: 150}, sel, 1), 'e');
    assert.equal(handleAt({x: 200, y: 150}, sel, 1), null, '选区正中不是手柄');
    assert.equal(handleAt({x: 100, y: 85}, sel, 1), null, '离边 15 物理像素（超出半径）');
    // 命中半径随 DPR 放大：dpr 2 时 12 物理像素以内都算命中
    assert.equal(handleAt({x: 100, y: 88}, sel, 2), 'nw');
    assert.equal(handleAt({x: 100, y: 80}, sel, 2), null);
});

test('resizeRect：对边固定、被拖的边随位移走，越过锚点自然翻转', () => {
    const start = {x: 100, y: 100, w: 200, h: 100};
    assert.deepEqual(resizeRect(start, 'se', 50, -20), {x: 100, y: 100, w: 250, h: 80});
    assert.deepEqual(resizeRect(start, 'nw', -50, 20), {x: 50, y: 120, w: 250, h: 80});
    assert.deepEqual(resizeRect(start, 'n', 999, 30), {x: 100, y: 130, w: 200, h: 70}, '边手柄只动一条边');
    assert.deepEqual(resizeRect(start, 's', 0, 40), {x: 100, y: 100, w: 200, h: 140});
    assert.deepEqual(resizeRect(start, 'e', 40, 0), {x: 100, y: 100, w: 240, h: 100});
    assert.deepEqual(resizeRect(start, 'w', -40, 0), {x: 60, y: 100, w: 240, h: 100});
    assert.deepEqual(resizeRect(start, 'ne', 40, -20), {x: 100, y: 80, w: 240, h: 120});
    assert.deepEqual(resizeRect(start, 'sw', -40, 20), {x: 60, y: 100, w: 240, h: 120});
    assert.deepEqual(resizeRect(start, 'e', -200, 0), {x: 100, y: 100, w: 0, h: 100}, '拖到与左边重合时宽度归零');
    assert.deepEqual(resizeRect(start, 'e', -250, 0), {x: 50, y: 100, w: 50, h: 100}, '拖过锚点后越过的那段算作新选区（状态机会再钳到屏内）');
    assert.deepEqual(resizeRect(start, 'nw', 500, 500), {x: 300, y: 200, w: 300, h: 400}, '拖过对角后翻转');
});

test('cursorForHandle / handleAnchor：八向手柄各有指针与锚点', () => {
    assert.deepEqual(HANDLES.map(cursorForHandle), [
        'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize',
    ]);
    assert.equal(cursorForHandle(null), 'crosshair');
    assert.deepEqual(handleAnchor('nw'), {x: 0, y: 0});
    assert.deepEqual(handleAnchor('e'), {x: 1, y: 0.5});
    assert.deepEqual(handleAnchor('s'), {x: 0.5, y: 1});
});

test('toolbarPlacement：下方放得下放下方；贴屏底且上方放得下翻上去；两边都放不下贴选区内侧', () => {
    // 选区底边 500 物理像素 = 500 CSS px；工具条 36 + 间距 8 → 下方需要到 544 < 600
    assert.equal(toolbarPlacement({x: 0, y: 400, w: 100, h: 100}, 1, 600, 36), 'below');
    // 底边 580：下方要到 624 > 600，上方 580 ≥ 44 → 翻上去
    assert.equal(toolbarPlacement({x: 0, y: 480, w: 100, h: 100}, 1, 600, 36), 'above');
    // dpr 2：物理 1160 = 580 CSS px，同上
    assert.equal(toolbarPlacement({x: 0, y: 960, w: 200, h: 200}, 2, 600, 36), 'above');
    // 整屏选区（单击桌面 / 单击最大化窗口就会选中整屏）：两边都放不下 → 选区内侧，不能落到屏幕外
    assert.equal(toolbarPlacement({x: 0, y: 0, w: 800, h: 600}, 1, 600, 36), 'inside');
    assert.equal(toolbarPlacement({x: 0, y: 0, w: 100, h: 580}, 1, 600, 36), 'inside', '贴顶且下方放不下');
    assert.equal(toolbarPlacement({x: 0, y: 20, w: 100, h: 560}, 1, 600, 36), 'inside', '上方只剩 20，放不下');
    assert.equal(toolbarPlacement({x: 0, y: 60, w: 100, h: 520}, 1, 600, 36), 'above', '不贴顶就还能翻上去');
});

test('magnifierAnchor：默认右下，贴右 / 贴下翻到左 / 上，按放大镜整体的尺寸算，不出屏', () => {
    const square = {w: 88, h: 88};
    assert.deepEqual(magnifierAnchor({x: 100, y: 100}, square, 1000, 1000), {x: 118, y: 118});
    assert.deepEqual(magnifierAnchor({x: 950, y: 100}, square, 1000, 1000), {x: 950 - 18 - 88, y: 118});
    assert.deepEqual(magnifierAnchor({x: 100, y: 950}, square, 1000, 1000), {x: 118, y: 950 - 18 - 88});
    assert.deepEqual(magnifierAnchor({x: 995, y: 995}, square, 1000, 1000), {x: 995 - 18 - 88, y: 995 - 18 - 88});
    assert.deepEqual(magnifierAnchor({x: 0, y: 0}, square, 60, 60), {x: 0, y: 0}, '屏太小放不下时钳在原点');
    // 整体比画布高（下面还挂着色值条）、比画布宽：只按画布算的话贴底 / 贴右时色值条被裁掉
    const whole = {w: 150, h: 110};
    assert.deepEqual(magnifierAnchor({x: 100, y: 950}, whole, 1000, 1000), {x: 118, y: 950 - 18 - 110});
    assert.deepEqual(magnifierAnchor({x: 950, y: 100}, whole, 1000, 1000), {x: 950 - 18 - 150, y: 118});
});

test('sizeLabelAnchor：宽高标签贴在选区右上角的外侧；选区顶到屏幕时翻到选区内侧右上；不出屏', () => {
    // 选区 (100,50)–(400,250)（缩放比 1），标签 70×18：右缘对齐选区右缘、压在上边缘之上。
    const label = {w: 70, h: 18};
    assert.deepEqual(sizeLabelAnchor({x: 100, y: 50, w: 300, h: 200}, 1, label, 1280, 720), {x: 330, y: 28});
    assert.deepEqual(sizeLabelAnchor({x: 100, y: 500, w: 300, h: 200}, 1, {...label, toolbarAbove: true}, 1280, 720),
        {x: 326, y: 504}, '工具条翻到上方时尺寸标签避开工具按钮');
    // 缩放比 2：物理坐标换算成 CSS 再算。
    assert.deepEqual(sizeLabelAnchor({x: 200, y: 100, w: 600, h: 400}, 2, label, 1280, 720), {x: 330, y: 28});
    // 选区顶到屏幕：标签落到选区内部右上（离右边与上边各留 4）。
    assert.deepEqual(sizeLabelAnchor({x: 100, y: 0, w: 300, h: 200}, 1, label, 1280, 720), {x: 326, y: 4});
    assert.deepEqual(sizeLabelAnchor({x: 100, y: 10, w: 300, h: 200}, 1, label, 1280, 720), {x: 326, y: 14}, '上方放不下（要 22）也算贴顶');
    // 选区贴右缘 / 左缘：不出屏。
    assert.deepEqual(sizeLabelAnchor({x: 1210, y: 50, w: 70, h: 100}, 1, label, 1280, 720), {x: 1210, y: 28});
    assert.deepEqual(sizeLabelAnchor({x: 0, y: 50, w: 40, h: 100}, 1, label, 1280, 720), {x: 0, y: 28});
    // 非法的缩放比按 1。
    assert.deepEqual(sizeLabelAnchor({x: 100, y: 50, w: 300, h: 200}, 0, label, 1280, 720), {x: 330, y: 28});
});

test('clampOrigin：左上角钳在视口内；尺寸比视口还大时对齐到原点', () => {
    assert.deepEqual(clampOrigin({x: -20, y: 900}, {w: 300, h: 40}, 1280, 720), {x: 0, y: 680});
    assert.deepEqual(clampOrigin({x: 5000, y: -5}, {w: 300, h: 40}, 1280, 720), {x: 980, y: 0});
    assert.deepEqual(clampOrigin({x: 300, y: 300}, {w: 2000, h: 900}, 1280, 720), {x: 0, y: 0});
    assert.deepEqual(clampOrigin({x: 10, y: 10}, {w: 100, h: 50}, 1280, 720), {x: 10, y: 10}, '本来就在视口里的不动');
});

test('isDoublePress：选区里双击靠「自己量」——pointerdown 不带连击计数', () => {
    // 上一下是点击（松开时没拖远）、间隔 500ms 内、落点 6 CSS px 内，三样都中才算双击。
    const mark = (at: number, released = true): PressMark => ({at, p: {x: 100, y: 100}, past: 2, released});
    assert.equal(isDoublePress(mark(1000), {x: 103, y: 104}, 1400, 1), true);
    assert.equal(isDoublePress(mark(1000), {x: 100, y: 100}, 1500, 1), true, '正好 500ms 算');
    assert.equal(isDoublePress(mark(1000), {x: 100, y: 100}, 1501, 1), false, '超时不算');
    assert.equal(isDoublePress(mark(1000), {x: 107, y: 100}, 1200, 1), false, '落点离了 7px');
    assert.equal(isDoublePress(mark(1000, false), {x: 100, y: 100}, 1200, 1), false, '上一下拖出去了，不是点击');
    assert.equal(isDoublePress(null, {x: 100, y: 100}, 1200, 1), false, '没有上一下');
    // 距离按 CSS px 给：150% 屏上 9 物理像素仍在 6 CSS px 内。
    assert.equal(isDoublePress(mark(1000), {x: 109, y: 100}, 1200, 1.5), true);
    assert.equal(isDoublePress(mark(1000), {x: 110, y: 100}, 1200, 1.5), false);
    assert.equal(withinCss({x: 0, y: 0}, {x: 3, y: 4}, 5, 1), true);
    assert.equal(withinCss({x: 0, y: 0}, {x: 3, y: 4}, 4.9, 1), false);
    assert.equal(DOUBLE_PRESS_MS, 500);
});
