// capture-shapes.test.ts：标注图形的纯函数与绘制序列（node:test，鸭子类型的假上下文，无 DOM）。
// 方案见 docs/unfinished-plans/screen-capture.md。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    type ArrowGeometry, type MaskShape, type Shape,
    arrowHead, beginMarker, beginMaskStroke, beginPen, beginTextShape, captureTextFont, clampPointToRect, clampRange, colorLuma, drawShape,
    extendMaskStroke, extendPen, hitShape, hitShapeAt, isDegenerate, isStrokeShape, kindToDrag, lineStyleOf, maskRegion, maskRegionFromDrag,
    moveShape, resizeShapeBox, shapeBounds, shapeFromDrag, traceShape,
    withArrowHeads, withColor, withFontSize, withLineStyle, withMarkerSize, withMaskLevel, withTextBg, withWidth,
    BRUSH_RANGE, CAPTURE_COLORS, DEFAULT_COLOR, FONT_RANGE, HIGHLIGHT_RANGE, MASK_RANGE, MARKER_RANGE, SHAPE_KINDS, STROKE_RANGE,
} from '../../src/capture/capture-shapes.ts';
import {distanceToSegment} from '../../src/capture/capture-geometry.ts';

type Arrow = Extract<Shape, {type: 'arrow'}>;

type RectShape = Extract<Shape, {type: 'rect'}>;
const rect = (x = 10, y = 10, w = 100, h = 50): RectShape => ({type: 'rect', x, y, w, h, color: '#000', width: 4, fill: false});

test('色板与滑杆范围：默认红、各范围合法、收进范围并取整', () => {
    assert.equal(CAPTURE_COLORS[0], DEFAULT_COLOR);
    assert.equal(new Set(CAPTURE_COLORS).size, CAPTURE_COLORS.length, '色板不重复');
    for (const range of [STROKE_RANGE, FONT_RANGE, MASK_RANGE, BRUSH_RANGE, MARKER_RANGE, HIGHLIGHT_RANGE]) assert.ok(range.min < range.max);
    assert.equal(clampRange(STROKE_RANGE, 999), STROKE_RANGE.max);
    assert.equal(clampRange(STROKE_RANGE, 0.2), STROKE_RANGE.min);
    assert.equal(clampRange(FONT_RANGE, 30.6), 31);
    assert.equal(clampRange(MASK_RANGE, Number.NaN), MASK_RANGE.min, '非有限数回落到下限');
});

test('shapeFromDrag / kindToDrag：拖拽成形与形状档位的映射', () => {
    assert.deepEqual(shapeFromDrag('rect', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'rect', x: 10, y: 20, w: 20, h: 20, color: '#FFF', width: 3, fill: false});
    assert.deepEqual(shapeFromDrag('ellipse', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'ellipse', x: 10, y: 20, w: 20, h: 20, color: '#FFF', width: 3, fill: false});
    assert.deepEqual(shapeFromDrag('rect', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3, true), {type: 'rect', x: 10, y: 20, w: 20, h: 20, color: '#FFF', width: 3, fill: true});
    assert.deepEqual(shapeFromDrag('line', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'line', x1: 30, y1: 40, x2: 10, y2: 20, color: '#FFF', width: 3});
    assert.deepEqual(shapeFromDrag('arrow', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'arrow', x1: 30, y1: 40, x2: 10, y2: 20, color: '#FFF', width: 3});
    assert.deepEqual(kindToDrag('ellipse'), {tool: 'ellipse', fill: false});
    assert.deepEqual(kindToDrag('line'), {tool: 'line', fill: false});
    assert.deepEqual(kindToDrag('rect-fill'), {tool: 'rect', fill: true});
    assert.deepEqual(kindToDrag('ellipse-fill'), {tool: 'ellipse', fill: true});
    // 五个档位各能拖出一个对应的图形
    const kinds = SHAPE_KINDS.map((kind) => { const drag = kindToDrag(kind); return shapeFromDrag(drag.tool, {x: 0, y: 0}, {x: 9, y: 9}, '#FFF', 3, drag.fill); });
    assert.deepEqual(kinds.map((shape) => shape.type), ['rect', 'ellipse', 'line', 'rect', 'ellipse']);
    assert.deepEqual(kinds.map((shape) => (shape as {fill?: boolean}).fill), [false, false, undefined, true, true]);
    assert.deepEqual(beginPen({x: 5, y: 6}, '#000', 2), {type: 'pen', points: [5, 6], color: '#000', width: 2});
    assert.deepEqual(beginTextShape({x: 5, y: 6}, '#000', 24.6), {type: 'text', x: 5, y: 6, text: '', color: '#000', size: 25});
});

test('extendPen / extendMaskStroke：与上一点不足 1 像素不记（返回同一个对象），否则追加', () => {
    const pen = beginPen({x: 5, y: 6}, '#000', 2) as Extract<Shape, {type: 'pen'}>;
    assert.equal(extendPen(pen, {x: 5.5, y: 6.5}), pen);
    const next = extendPen(pen, {x: 6.2, y: 6});
    assert.deepEqual(next, {...pen, points: [5, 6, 6.2, 6]});
    const batch = extendPen(pen, {x: 30, y: 16}, [{x: 5, y: 6}, {x: 30, y: 6}, {x: 30, y: 16}]);
    assert.deepEqual(batch, {...pen, points: [5, 6, 30, 6, 30, 16]}, '一批内保留拐点，重复的首尾不画两次');
    assert.equal(extendPen(batch, {x: 30, y: 16}, [{x: 30, y: 16}]), batch);
    assert.deepEqual(pen.points, [5, 6], '原对象不被改写');
    assert.equal(extendPen(rect(), {x: 9, y: 9}).type, 'rect', '非画笔图形原样返回');

    const stroke = beginMaskStroke({x: 5, y: 6}, 12, 'pixel', 8);
    assert.deepEqual(stroke, {type: 'mask', style: 'pixel', kind: 'stroke', x: 5, y: 6, w: 0, h: 0, level: 8, size: 12, points: [5, 6]});
    assert.equal(extendMaskStroke(stroke, {x: 5.5, y: 6.5}), stroke);
    const extended = extendMaskStroke(extendMaskStroke(stroke, {x: 30, y: 2}), {x: 10, y: 40});
    assert.deepEqual(extended.points, [5, 6, 30, 2, 10, 40]);
    assert.deepEqual([extended.x, extended.y, extended.w, extended.h], [5, 2, 25, 38], '外接框跟着笔迹走');
    assert.equal(isDegenerate(extended), false);
});

test('maskRegionFromDrag / maskRegion：区域按外接框成形；涂抹的范围外扩半个笔刷', () => {
    const region = maskRegionFromDrag({x: 30, y: 40}, {x: 10, y: 20}, 'blur', 6);
    assert.deepEqual(region, {type: 'mask', style: 'blur', kind: 'region', x: 10, y: 20, w: 20, h: 20, level: 6, size: 0, points: []});
    assert.deepEqual(maskRegion(region), {x: 10, y: 20, w: 20, h: 20});
    const stroke = extendMaskStroke(beginMaskStroke({x: 10, y: 10}, 8, 'pixel', 4), {x: 30, y: 20});
    assert.deepEqual(maskRegion(stroke), {x: 6, y: 6, w: 28, h: 18});
});

test('clampPointToRect / shapeBounds / isDegenerate', () => {
    const r = {x: 10, y: 10, w: 100, h: 50};
    assert.deepEqual(clampPointToRect({x: 0, y: 500}, r), {x: 10, y: 60});
    assert.deepEqual(clampPointToRect({x: 50, y: 30}, r), {x: 50, y: 30});
    // 描边类图形：外接框向外扩半个线宽，但至少 6 CSS px（选框贴着线的话，边手柄会盖住图形自己的线）
    assert.deepEqual(shapeBounds(rect(10, 10, 100, 50) as Extract<Shape, {type: 'rect'}>, 1), {x: 4, y: 4, w: 112, h: 62});
    assert.deepEqual(shapeBounds({...rect(10, 10, 100, 50), width: 20}, 1), {x: 0, y: 0, w: 120, h: 70}, '粗线按半个线宽扩');
    assert.deepEqual(shapeBounds({type: 'pen', points: [5, 8, 15, 3, 9, 9], color: '#000', width: 2}, 1), {x: -1, y: -3, w: 22, h: 18});
    assert.deepEqual(shapeBounds({type: 'line', x1: 0, y1: 0, x2: 20, y2: 10, color: '#000', width: 4}, 1), {x: -6, y: -6, w: 32, h: 22});
    assert.deepEqual(shapeBounds({type: 'line', x1: 0, y1: 0, x2: 20, y2: 10, color: '#000', width: 4}, 2), {x: -12, y: -12, w: 44, h: 34}, '下限按 CSS 口径随缩放比放大：200% 下是 12 物理像素');
    const stroke = extendMaskStroke(beginMaskStroke({x: 10, y: 10}, 8, 'pixel', 4), {x: 30, y: 20});
    assert.deepEqual(shapeBounds(stroke, 1), {x: 6, y: 6, w: 28, h: 18});
    assert.equal(isDegenerate({type: 'rect', x: 0, y: 0, w: 0.9, h: 50, color: '#000', width: 2, fill: false}), true);
    assert.equal(isDegenerate({type: 'line', x1: 0, y1: 0, x2: 0.5, y2: 0.5, color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'arrow', x1: 0, y1: 0, x2: 0.5, y2: 0.5, color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'arrow', x1: 0, y1: 0, x2: 30, y2: 0, color: '#000', width: 2}), false);
    assert.equal(isDegenerate({type: 'pen', points: [], color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'pen', points: [3, 3], color: '#000', width: 2}), false, '单击画出的一个点算一笔');
    assert.equal(isDegenerate({type: 'ellipse', x: 0, y: 0, w: 0, h: 20, color: '#000', width: 2, fill: false}), true);
    assert.equal(isDegenerate(maskRegionFromDrag({x: 0, y: 0}, {x: 20, y: 20}, 'pixel', 8)), false);
    assert.equal(isDegenerate(maskRegionFromDrag({x: 0, y: 0}, {x: 0.5, y: 20}, 'pixel', 8)), true);
    assert.equal(isDegenerate(beginMaskStroke({x: 3, y: 3}, 8, 'blur', 4)), false, '单点的涂抹是一个点按');
    assert.equal(isDegenerate({type: 'mask', style: 'pixel', kind: 'stroke', x: 0, y: 0, w: 0, h: 0, level: 4, size: 8, points: []}), true);
    assert.equal(isDegenerate({type: 'text', x: 0, y: 0, text: '   ', color: '#000', size: 20}), true);
    assert.equal(isDegenerate({type: 'text', x: 0, y: 0, text: '你好', color: '#000', size: 20}), false);
});

test('shapeBounds（箭头）：包得住头部三角与起点圆点', () => {
    for (const [arrow, scale] of [
        [{type: 'arrow', x1: 20, y1: 20, x2: 10, y2: 30, color: '#000', width: 2}, 1],
        [{type: 'arrow', x1: 0, y1: 0, x2: 200, y2: 0, color: '#000', width: 2}, 1],
        [{type: 'arrow', x1: 300, y1: 400, x2: 20, y2: 30, color: '#000', width: 10}, 1.5],
    ] as Array<[Arrow, number]>) {
        const b = shapeBounds(arrow, scale);
        const head = arrowHead(arrow, scale);
        assert.ok(head, '有长度的箭头有头部');
        // 所画的内容：起点圆心、头部三角的三个顶点，都要落在外接框里（选框才框得住它）
        const hx = arrow.x2 - head.ux * head.length, hy = arrow.y2 - head.uy * head.length;
        for (const [x, y] of [
            [arrow.x1, arrow.y1], [arrow.x2, arrow.y2],
            [hx - head.uy * head.half, hy + head.ux * head.half],
            [hx + head.uy * head.half, hy - head.ux * head.half],
        ]) {
            assert.ok(x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h, `(${x}, ${y}) 应在外接框 ${JSON.stringify(b)} 内`);
        }
    }
});

test('arrowHead：头部随线宽放大、下限按 CSS 口径随缩放比走，且不超过箭杆', () => {
    const shaft: ArrowGeometry = {x1: 0, y1: 0, x2: 100, y2: 0, width: 2};
    assert.deepEqual(arrowHead(shaft, 1), {length: 10, half: 4, ux: 1, uy: 0});
    assert.deepEqual(arrowHead({x1: 0, y1: 0, x2: 0, y2: 50, width: 6}, 1), {length: 21, half: 10.5, ux: 0, uy: 1});
    // 同一个线宽档（CSS 2px）在不同缩放比的屏上：头部的 CSS 尺寸一致（长 10、宽 8）。
    // 下限写成固定物理像素的话，高 DPI 屏上头部反而更小。
    for (const scale of [1, 1.25, 1.5, 2]) {
        const head = arrowHead({x1: 0, y1: 0, x2: 1000, y2: 0, width: 2 * scale}, scale);
        assert.ok(head);
        assert.deepEqual({len: head.length / scale, width: (2 * head.half) / scale}, {len: 10, width: 8}, '缩放比 ' + scale);
    }
    // 箭杆只有 5 像素：头长被压到 5，半宽同比例收窄（否则出现头比线还宽的矮三角）
    assert.deepEqual(arrowHead({x1: 0, y1: 0, x2: 5, y2: 0, width: 6}, 1), {length: 5, half: 2.5, ux: 1, uy: 0});
    assert.equal(arrowHead({x1: 3, y1: 3, x2: 3, y2: 3, width: 2}, 1), null);
    // 非法的缩放比按 1
    assert.deepEqual(arrowHead(shaft, 0), arrowHead(shaft, 1));
});

// ── 命中（点选标注） ───────────────────────────────────────────────────────

test('hitShape：矩形 / 椭圆的框线是描边、内部是 inside（实心的一律 inside）；线段 / 画笔 / 文字只有描边', () => {
    const frame = rect(0, 0, 100, 100) as Extract<Shape, {type: 'rect'}>;
    assert.equal(hitShape({x: 2, y: 50}, frame, 1), 'stroke', '框线上（容差 4）');
    assert.equal(hitShape({x: -2, y: 50}, frame, 1), 'stroke', '框线外沿也算');
    assert.equal(hitShape({x: 50, y: 50}, frame, 1), 'inside');
    assert.equal(hitShape({x: 150, y: 50}, frame, 1), null);
    assert.equal(hitShape({x: 50, y: 50}, {...frame, fill: true}, 1), 'inside');
    const ellipse: Shape = {type: 'ellipse', x: 0, y: 0, w: 100, h: 100, color: '#000', width: 4, fill: false};
    assert.equal(hitShape({x: 1, y: 50}, ellipse, 1), 'stroke');
    assert.equal(hitShape({x: 50, y: 50}, ellipse, 1), 'inside');
    assert.equal(hitShape({x: 5, y: 5}, ellipse, 1), null, '外接框的四个角不在椭圆上');
    assert.equal(hitShape({x: 105, y: 50}, ellipse, 1), null, '离框线 5 像素：100% 下超出容差');
    assert.equal(hitShape({x: 105, y: 50}, ellipse, 3), 'stroke', '容差随缩放比放大（300% 下是 12）');
    const line: Shape = {type: 'line', x1: 0, y1: 0, x2: 100, y2: 0, color: '#000', width: 2};
    assert.equal(hitShape({x: 50, y: 2}, line, 1), 'stroke');
    assert.equal(hitShape({x: 50, y: 9}, line, 1), null);
    assert.equal(hitShape({x: 50, y: 2}, {...line, width: 20}, 1), 'stroke');
    assert.equal(hitShape({x: 50, y: 15}, {...line, width: 40}, 1), 'stroke', '粗线的命中带宽随线宽走（半个线宽）');
    assert.equal(hitShape({x: 50, y: 25}, {...line, width: 40}, 1), null);
    const pen: Shape = {type: 'pen', points: [0, 0, 40, 40], color: '#000', width: 2};
    assert.equal(hitShape({x: 20, y: 21}, pen, 1), 'stroke');
    assert.equal(hitShape({x: 20, y: 30}, pen, 1), null);
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'ab', color: '#000', size: 20};
    assert.equal(hitShape({x: 5, y: 5}, text, 1), 'stroke');
    assert.equal(hitShape({x: 200, y: 5}, text, 1), null);
});

test('hitShape：箭头的箭杆与头部三角都算；遮罩区域内部是 inside、涂抹是描边', () => {
    const arrow: Shape = {type: 'arrow', x1: 0, y1: 0, x2: 100, y2: 0, color: '#000', width: 2};
    assert.equal(hitShape({x: 50, y: 1}, arrow, 1), 'stroke', '箭杆');
    assert.equal(hitShape({x: 98, y: 3}, arrow, 1), 'stroke', '头部三角的边附近');
    assert.equal(hitShape({x: 50, y: 12}, arrow, 1), null);
    const region = maskRegionFromDrag({x: 0, y: 0}, {x: 50, y: 50}, 'pixel', 6);
    assert.equal(hitShape({x: 25, y: 25}, region, 1), 'inside');
    assert.equal(hitShape({x: 80, y: 25}, region, 1), null);
    const stroke = extendMaskStroke(beginMaskStroke({x: 0, y: 0}, 20, 'blur', 4), {x: 100, y: 0});
    assert.equal(hitShape({x: 50, y: 8}, stroke, 1), 'stroke', '笔刷直径 20：离笔迹中线 8 像素还在带上');
    assert.equal(hitShape({x: 50, y: 20}, stroke, 1), null);
});

test('hitShapeAt：自上而下（后画的在上）先认描边，没有再认空心框内部', () => {
    const shapes: Shape[] = [rect(0, 0, 200, 200), {type: 'arrow', x1: 20, y1: 20, x2: 180, y2: 180, color: '#000', width: 2}];
    assert.equal(hitShapeAt({x: 100, y: 100}, shapes, 1), 1, '箭杆压在大矩形内部：描边优先');
    assert.equal(hitShapeAt({x: 150, y: 50}, shapes, 1), 0, '大矩形内部');
    assert.equal(hitShapeAt({x: 1, y: 100}, shapes, 1), 0, '大矩形框线');
    assert.equal(hitShapeAt({x: 300, y: 300}, shapes, 1), -1);
    assert.equal(hitShapeAt({x: 100, y: 100}, [], 1), -1);
    // 同为内部：后画的在上。
    assert.equal(hitShapeAt({x: 100, y: 100}, [rect(0, 0, 300, 300), rect(50, 50, 100, 100)], 1), 1);
});

// ── 移动 / 缩放 / 改样式 ────────────────────────────────────────────────────

test('moveShape：每种图形整体平移', () => {
    const dx = 5, dy = -3;
    assert.deepEqual(moveShape(rect(10, 10, 100, 50), dx, dy), rect(15, 7, 100, 50));
    const arrow: Shape = {type: 'arrow', x1: 0, y1: 0, x2: 10, y2: 10, color: '#000', width: 2};
    assert.deepEqual(moveShape(arrow, dx, dy), {...arrow, x1: 5, y1: -3, x2: 15, y2: 7});
    const line: Shape = {type: 'line', x1: 0, y1: 0, x2: 10, y2: 10, color: '#000', width: 2};
    assert.deepEqual(moveShape(line, dx, dy), {...line, x1: 5, y1: -3, x2: 15, y2: 7});
    const pen: Shape = {type: 'pen', points: [0, 0, 10, 10], color: '#000', width: 2};
    assert.deepEqual(moveShape(pen, dx, dy), {...pen, points: [5, -3, 15, 7]});
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20};
    assert.deepEqual(moveShape(text, dx, dy), {...text, x: 5, y: -3});
    const stroke = extendMaskStroke(beginMaskStroke({x: 0, y: 0}, 8, 'pixel', 4), {x: 10, y: 10});
    const moved = moveShape(stroke, dx, dy) as MaskShape;
    assert.deepEqual(moved.points, [5, -3, 15, 7]);
    assert.deepEqual([moved.x, moved.y], [5, -3]);
    assert.deepEqual(moveShape(maskRegionFromDrag({x: 0, y: 0}, {x: 10, y: 10}, 'pixel', 4), dx, dy), maskRegionFromDrag({x: 5, y: -3}, {x: 15, y: 7}, 'pixel', 4));
});

test('resizeShapeBox：从 from 框等比摆进 to 框；文字按高度改字号；涂抹只缩放笔迹、笔刷不变', () => {
    const from = {x: 0, y: 0, w: 100, h: 50}, to = {x: 10, y: 20, w: 200, h: 50};
    assert.deepEqual(resizeShapeBox(rect(0, 0, 100, 50), from, to), rect(10, 20, 200, 50));
    const arrow: Shape = {type: 'arrow', x1: 10, y1: 10, x2: 60, y2: 25, color: '#000', width: 2};
    assert.deepEqual(resizeShapeBox(arrow, from, to), {...arrow, x1: 30, y1: 30, x2: 130, y2: 45});
    const pen: Shape = {type: 'pen', points: [0, 0, 50, 50, 100, 0], color: '#000', width: 2};
    assert.deepEqual(resizeShapeBox(pen, from, to), {...pen, points: [10, 20, 110, 70, 210, 20]});
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20};
    assert.deepEqual(resizeShapeBox(text, from, to), {...text, x: 10, y: 20, size: 20});
    assert.deepEqual(resizeShapeBox(text, from, {x: 0, y: 0, w: 100, h: 100}), {...text, size: 40});
    assert.deepEqual(resizeShapeBox(text, from, {x: 0, y: 0, w: 100, h: 0.5}), {...text, size: 8}, '字号有下限');
    assert.deepEqual(resizeShapeBox(maskRegionFromDrag({x: 0, y: 0}, {x: 100, y: 50}, 'pixel', 4), from, to), maskRegionFromDrag({x: 10, y: 20}, {x: 210, y: 70}, 'pixel', 4));
    // 涂抹：外接框含笔刷外扩（直径 10），笔迹各点按中心框换算，笔刷直径不变。
    const stroke = extendMaskStroke(beginMaskStroke({x: 5, y: 5}, 10, 'pixel', 4), {x: 95, y: 45});
    const strokeBox = {x: 0, y: 0, w: 100, h: 50};
    const scaled = resizeShapeBox(stroke, strokeBox, {x: 0, y: 0, w: 200, h: 100}) as MaskShape;
    assert.deepEqual(scaled.points, [5, 5, 195, 95]);
    assert.equal(scaled.size, 10);
    // 笔迹框 (5,5) 90×40 → (5,5) 190×90；加上笔刷外扩正好是 to 框 (0,0) 200×100。
    assert.deepEqual([scaled.x, scaled.y, scaled.w, scaled.h], [5, 5, 190, 90]);
    // from 没有面积：按 1 倍换算（不出 NaN）。
    assert.deepEqual(resizeShapeBox(rect(0, 0, 10, 10), {x: 0, y: 0, w: 0, h: 0}, {x: 3, y: 4, w: 20, h: 20}), rect(3, 4, 20, 20));
});

test('改样式：颜色对所有带描边 / 文字的图形生效，线宽只对描边类，字号只对文字，强度只对遮罩', () => {
    const mask = maskRegionFromDrag({x: 0, y: 0}, {x: 10, y: 10}, 'pixel', 6);
    assert.equal(isStrokeShape(rect()), true);
    assert.equal(isStrokeShape({type: 'arrow', x1: 0, y1: 0, x2: 1, y2: 1, color: '#000', width: 2}), true);
    assert.equal(isStrokeShape({type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20}), false);
    assert.equal(isStrokeShape(mask), false);
    assert.deepEqual(withColor(rect(), '#123456'), {...rect(), color: '#123456'});
    assert.equal(withColor(mask, '#123456'), mask);
    assert.deepEqual(withWidth(rect(), 6.4), {...rect(), width: 6});
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20};
    assert.equal(withWidth(text, 6), text, '不是描边类：原对象返回');
    assert.deepEqual(withFontSize({type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20}, 30.6), {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 31});
    assert.deepEqual(withMaskLevel(mask, 1), {...mask, level: 2}, '强度有下限');
    assert.deepEqual(withMaskLevel(mask, 9.6), {...mask, level: 10});
});

// ── 绘制序列（鸭子类型的假上下文） ─────────────────────────────────────────

/** 记录调用的假 2D 上下文：只认截图绘制用到的那几个方法。 */
function fakeCtx(): {ctx: CanvasRenderingContext2D; calls: string[]} {
    const calls: string[] = [];
    const saved: Array<Record<string, unknown>> = [];
    const ctx = {
        strokeStyle: '', fillStyle: '', lineWidth: 0, lineCap: '', lineJoin: '', font: '', textBaseline: '',
        textAlign: 'left', globalAlpha: 1, globalCompositeOperation: 'source-over',
        save: () => { calls.push('save'); saved.push({...ctx}); },
        restore: () => { calls.push('restore'); const top = saved.pop(); if (top) Object.assign(ctx, top); },
        setLineDash: (segments: number[]) => { calls.push('setLineDash ' + segments.join(',')); },
        quadraticCurveTo: (cx: number, cy: number, x: number, y: number) => { calls.push(`quadraticCurveTo ${cx} ${cy} ${x} ${y}`); },
        roundRect: (x: number, y: number, w: number, h: number, r: number) => { calls.push(`roundRect ${x} ${y} ${w} ${h} ${r}`); },
        measureText: (text: string) => ({width: [...text].length * 10}) as TextMetrics,
        beginPath: () => { calls.push('beginPath'); },
        closePath: () => { calls.push('closePath'); },
        rect: (x: number, y: number, w: number, h: number) => { calls.push(`rect ${x} ${y} ${w} ${h}`); },
        ellipse: (x: number, y: number, rx: number, ry: number) => { calls.push(`ellipse ${x} ${y} ${rx} ${ry}`); },
        moveTo: (x: number, y: number) => { calls.push(`moveTo ${x} ${y}`); },
        lineTo: (x: number, y: number) => { calls.push(`lineTo ${x} ${y}`); },
        arc: (x: number, y: number, r: number) => { calls.push(`arc ${x} ${y} ${r}`); },
        fillText: (text: string, x: number, y: number) => { calls.push(`fillText ${text} ${x} ${y}`); },
        stroke: () => { calls.push('stroke'); },
        fill: () => { calls.push('fill'); },
    };
    return {ctx: ctx as unknown as CanvasRenderingContext2D, calls};
}

test('drawShape：矩形 / 画笔 / 直线走路径描边，颜色与线宽来自图形自己；实心的框另填一次', () => {
    const box = fakeCtx();
    drawShape(box.ctx, rect(1, 2, 30, 40) as Extract<Shape, {type: 'rect'}>, 1);
    assert.deepEqual(box.calls, ['beginPath', 'rect 1 2 30 40', 'stroke']);
    assert.equal(box.ctx.strokeStyle, '#000');
    assert.equal(box.ctx.lineWidth, 4);

    const filled = fakeCtx();
    drawShape(filled.ctx, {...rect(1, 2, 30, 40), fill: true}, 1);
    assert.deepEqual(filled.calls, ['beginPath', 'rect 1 2 30 40', 'stroke', 'fill']);
    assert.equal(filled.ctx.fillStyle, '#000');

    const pen = fakeCtx();
    drawShape(pen.ctx, {type: 'pen', points: [1, 1, 5, 6, 9, 2], color: '#000', width: 2}, 1);
    // 经过实际采样点，移动或松手后都不再把已画的拐点拉回到中点。
    assert.deepEqual(pen.calls, ['beginPath', 'moveTo 1 1', 'lineTo 5 6', 'lineTo 9 2', 'stroke']);

    // 只有一个点的画笔画成圆点
    const dot = fakeCtx();
    drawShape(dot.ctx, {type: 'pen', points: [4, 4], color: '#000', width: 3}, 1);
    assert.deepEqual(dot.calls, ['beginPath', 'arc 4 4 1.5', 'fill']);

    const line = fakeCtx();
    drawShape(line.ctx, {type: 'line', x1: 1, y1: 2, x2: 7, y2: 9, color: '#ABC', width: 3}, 1);
    assert.deepEqual(line.calls, ['beginPath', 'moveTo 1 2', 'lineTo 7 9', 'stroke']);
    assert.equal(line.ctx.strokeStyle, '#ABC');
});

test('drawShape：箭头的箭杆止于头部根部，另画实心三角与起点圆点；零长度不画', () => {
    const head = fakeCtx();
    drawShape(head.ctx, {type: 'arrow', x1: 0, y1: 0, x2: 100, y2: 0, color: '#000', width: 2}, 1);
    assert.deepEqual(head.calls, [
        'beginPath', 'moveTo 0 0', 'lineTo 90 0', 'stroke', // 箭杆：100 - 头长 10
        'beginPath', 'moveTo 100 0', 'lineTo 90 4', 'lineTo 90 -4', 'closePath', 'fill', // 头部三角
        'beginPath', 'arc 0 0 2', 'fill', // 起点圆点 = 线宽
    ]);
    // 缩放比 1.5、线宽 3 物理像素：头长下限是 15 物理像素（10 CSS px），不是固定的 10
    const hidpi = fakeCtx();
    drawShape(hidpi.ctx, {type: 'arrow', x1: 0, y1: 0, x2: 100, y2: 0, color: '#000', width: 3}, 1.5);
    assert.deepEqual(hidpi.calls.slice(0, 3), ['beginPath', 'moveTo 0 0', 'lineTo 85 0']);
    // 短箭头：头长压到杆长，半宽同比例收窄
    const short = fakeCtx();
    drawShape(short.ctx, {type: 'arrow', x1: 0, y1: 0, x2: 5, y2: 0, color: '#000', width: 6}, 1);
    assert.deepEqual(short.calls.slice(0, 6), ['beginPath', 'moveTo 0 0', 'lineTo 0 0', 'stroke', 'beginPath', 'moveTo 5 0']);
    assert.deepEqual(short.calls.slice(6, 8), ['lineTo 0 2.5', 'lineTo 0 -2.5']);
    const none = fakeCtx();
    drawShape(none.ctx, {type: 'arrow', x1: 2, y1: 2, x2: 2, y2: 2, color: '#000', width: 2}, 1);
    assert.deepEqual(none.calls, []);
});

test('traceShape：只建路径，不描边；没有点的画笔什么都不做', () => {
    const sink = fakeCtx();
    traceShape(sink.ctx, {type: 'pen', points: [], color: '#000', width: 2});
    assert.deepEqual(sink.calls, ['beginPath']);
});

test('drawShape：椭圆走 ellipse 路径，文字按字号与颜色填字', () => {
    const ellipse = fakeCtx();
    drawShape(ellipse.ctx, {type: 'ellipse', x: 10, y: 20, w: 100, h: 50, color: '#00AA00', width: 4, fill: false}, 1);
    assert.deepEqual(ellipse.calls, ['beginPath', 'ellipse 60 45 50 25', 'stroke']);
    assert.equal(ellipse.ctx.strokeStyle, '#00AA00');
    assert.equal(ellipse.ctx.lineWidth, 4);

    const text = fakeCtx();
    drawShape(text.ctx, {type: 'text', x: 12, y: 34, text: '你好', color: '#FF3B30', size: 24}, 1);
    assert.equal(text.ctx.fillStyle, '#FF3B30');
    assert.equal(text.ctx.font, captureTextFont(24));
    assert.equal(text.ctx.textBaseline, 'top');
    assert.deepEqual(text.calls, ['fillText 你好 12 34']);
});

// ── 线型 / 双头箭头 / 荧光笔 / 序号标 / 多行文字（2026-12 扩展） ─────────────

test('虚线：框线类按线型设虚线节、画完复位；默认形状不带 dash 键，开关不改别的字段', () => {
    const dashed = fakeCtx();
    drawShape(dashed.ctx, {...rect(1, 2, 30, 40), dash: true}, 1);
    assert.deepEqual(dashed.calls, ['setLineDash 12,8', 'beginPath', 'rect 1 2 30 40', 'stroke', 'setLineDash ']);
    const solid = fakeCtx();
    drawShape(solid.ctx, rect(1, 2, 30, 40), 1);
    assert.ok(!solid.calls.some((call) => call.startsWith('setLineDash')), '实线不碰虚线设置');
    const thin = fakeCtx();
    drawShape(thin.ctx, {type: 'line', x1: 0, y1: 0, x2: 9, y2: 0, color: '#000', width: 1, dash: true}, 1);
    assert.equal(thin.calls[0], 'setLineDash 3,3', '细线的虚线节有 3 像素下限');
    const on = withLineStyle(rect(), 'dash');
    assert.deepEqual(on, {...rect(), dash: true});
    assert.equal(lineStyleOf(on), 'dash');
    assert.equal(withLineStyle(on, 'dash'), on, '已是虚线：原对象');
    assert.deepEqual(withLineStyle(on, 'solid'), rect(), '关掉后 dash 键去掉');
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20};
    assert.equal(withLineStyle(text, 'dash'), text, '没有框线的图形原样返回');
    assert.equal(lineStyleOf(text), 'solid');
});

test('双头箭头：两端都是实心三角、没有起点圆点；单头保持原样；外接框包得住起点那个头', () => {
    const both = fakeCtx();
    drawShape(both.ctx, {type: 'arrow', x1: 0, y1: 0, x2: 100, y2: 0, color: '#000', width: 2, heads: 'double'}, 1);
    assert.deepEqual(both.calls, [
        'beginPath', 'moveTo 10 0', 'lineTo 90 0', 'stroke', // 箭杆两端都止于头部根部
        'beginPath', 'moveTo 100 0', 'lineTo 90 4', 'lineTo 90 -4', 'closePath', 'fill',
        'beginPath', 'moveTo 0 0', 'lineTo 10 -4', 'lineTo 10 4', 'closePath', 'fill',
    ]);
    const single = shapeFromDrag('arrow', {x: 0, y: 0}, {x: 1, y: 1}, '#000', 2);
    assert.equal(withArrowHeads(single, 'single'), single);
    assert.deepEqual(withArrowHeads(single, 'double'), {...single, heads: 'double'});
    const doubled: Arrow = {type: 'arrow', x1: 0, y1: 0, x2: 1, y2: 1, color: '#000', width: 2, heads: 'double'};
    assert.deepEqual(withArrowHeads(doubled, 'single'), single, '改回单头后 heads 键去掉');
    const box: Shape = rect();
    assert.equal(withArrowHeads(box, 'double'), box, '非箭头原样返回');
    const longArrow: Shape = {type: 'arrow', x1: 100, y1: 50, x2: 0, y2: 50, color: '#000', width: 2, heads: 'double'};
    const b = shapeBounds(longArrow, 1);
    assert.deepEqual(b, {x: -6, y: 44, w: 112, h: 12});
    assert.equal(hitShape({x: 95, y: 52}, longArrow, 1), 'stroke', '起点那个头也点得到');
});

test('荧光笔：半透明正片叠底，画完复位；普通画笔不进这个状态', () => {
    const hl = fakeCtx();
    drawShape(hl.ctx, {type: 'pen', points: [0, 0, 20, 20], color: '#FF0', width: 16, highlight: true}, 1);
    assert.deepEqual(hl.calls, ['save', 'beginPath', 'moveTo 0 0', 'lineTo 20 20', 'stroke', 'restore']);
    assert.equal(hl.ctx.globalCompositeOperation, 'source-over', '画完复位');
    assert.equal(hl.ctx.globalAlpha, 1);
    const dot = fakeCtx();
    drawShape(dot.ctx, {type: 'pen', points: [4, 4], color: '#FF0', width: 16, highlight: true}, 1);
    assert.deepEqual(dot.calls, ['save', 'beginPath', 'arc 4 4 8', 'fill', 'restore']);
    const plain = fakeCtx();
    drawShape(plain.ctx, {type: 'pen', points: [0, 0, 20, 20], color: '#FF0', width: 4}, 1);
    assert.ok(!plain.calls.includes('save'));
    assert.deepEqual(beginPen({x: 1, y: 2}, '#F00', 8, true), {type: 'pen', points: [1, 2], color: '#F00', width: 8, highlight: true});
    assert.deepEqual(beginPen({x: 1, y: 2}, '#F00', 8), {type: 'pen', points: [1, 2], color: '#F00', width: 8}, '普通画笔不带 highlight 键');
});

test('序号标：实心圆 + 居中数字；命中、移动、缩放、改颜色与大小', () => {
    const marker = beginMarker({x: 30, y: 40}, 2, '#FF3B30', 28);
    assert.deepEqual(marker, {type: 'marker', x: 30, y: 40, n: 2, color: '#FF3B30', size: 28});
    assert.equal(beginMarker({x: 0, y: 0}, 0.4, '#000', 4).n, 1, '编号至少是 1');
    assert.ok(beginMarker({x: 0, y: 0}, 1, '#000', 4).size >= 8, '直径有下限');
    const drawn = fakeCtx();
    drawShape(drawn.ctx, marker, 1);
    assert.deepEqual(drawn.calls, ['beginPath', 'arc 30 40 14', 'fill', 'fillText 2 30 40']);
    assert.equal(drawn.ctx.textAlign, 'left', '画完复位');
    assert.equal(drawn.ctx.textBaseline, 'top');
    assert.ok(colorLuma('#FFFFFF') > 0.9 && colorLuma('#000000') < 0.01 && colorLuma('#FFCC00') > 0.6 && colorLuma('#FF3B30') < 0.6);
    assert.equal(colorLuma('red'), 0, '解析不出来的颜色按深色算');
    assert.deepEqual(shapeBounds(marker, 1), {x: 16, y: 26, w: 28, h: 28});
    assert.equal(hitShape({x: 30, y: 40}, marker, 1), 'stroke');
    assert.equal(hitShape({x: 43, y: 40}, marker, 1), 'stroke', '圆外沿的容差内');
    assert.equal(hitShape({x: 60, y: 40}, marker, 1), null);
    assert.equal(isDegenerate(marker), false);
    assert.deepEqual(moveShape(marker, 5, -3), {...marker, x: 35, y: 37});
    assert.deepEqual(resizeShapeBox(marker, {x: 16, y: 26, w: 28, h: 28}, {x: 0, y: 0, w: 56, h: 56}), {...marker, x: 28, y: 28, size: 56});
    assert.deepEqual(resizeShapeBox(marker, {x: 16, y: 26, w: 28, h: 28}, {x: 0, y: 0, w: 56, h: 28}), {...marker, x: 28, y: 14}, '选框被拉成长方形：圆按缩得少的那个轴走');
    assert.deepEqual(withColor(marker, '#00F'), {...marker, color: '#00F'});
    assert.equal(withWidth(marker, 6), marker, '序号标没有线宽');
    assert.equal(isStrokeShape(marker), false);
    assert.deepEqual(withMarkerSize(marker, 30.6), {...marker, size: 31});
});

test('文字：多行按行高逐行画，外接框按行数与字宽估；底色块垫在后面（宽度按实测、半透明、画完复位）', () => {
    const lines = fakeCtx();
    drawShape(lines.ctx, {type: 'text', x: 10, y: 20, text: 'ab\ncd', color: '#000', size: 20}, 1);
    assert.deepEqual(lines.calls, ['fillText ab 10 20', 'fillText cd 10 46'], '行高 = 字号 × 1.3');
    const b = shapeBounds({type: 'text', x: 10, y: 20, text: 'ab\ncd', color: '#000', size: 20}, 1);
    assert.deepEqual([b.x, b.y], [10, 20]);
    assert.ok(Math.abs(b.w - 24.8) < 1e-9 && Math.abs(b.h - 52) < 1e-9, JSON.stringify(b));
    assert.equal(shapeBounds({type: 'text', x: 0, y: 0, text: '你好', color: '#000', size: 20}, 1).w, 40, 'CJK 按一个字宽估');
    const withBg = fakeCtx();
    drawShape(withBg.ctx, {type: 'text', x: 10, y: 20, text: '你好', color: '#FF3B30', size: 20, bg: true}, 1);
    // 假上下文的字宽是每字 10：底色块宽 = 20 + 两边各 3.6 的内边距，高 = 一行的行高，圆角不超过内边距。
    assert.deepEqual(withBg.calls, ['beginPath', 'roundRect 6.4 20 27.2 26 3.6', 'fill', 'fillText 你好 10 20']);
    assert.equal(withBg.ctx.globalAlpha, 1, '画完复位');
    assert.equal(withBg.ctx.fillStyle, '#FF3B30');
    const text: Shape = {type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 20};
    assert.deepEqual(withTextBg(text, true), {...text, bg: true});
    assert.equal((withTextBg({...text, bg: true}, true) as Record<string, unknown>).bg, true);
    assert.deepEqual(withTextBg({...text, bg: true}, false), text, '关掉后 bg 键去掉');
    const box: Shape = rect();
    assert.equal(withTextBg(box, true), box, '非文字原样返回');
});

// ── 遮罩（马赛克 / 模糊） ──────────────────────────────────────────────────

/** 一块合成底图：按「每像素一个线性渐变的值」给 RGBA，马赛克的平均色可以手算。 */
function fakeMaskCanvas(width: number, height: number): {
    ctx: CanvasRenderingContext2D;
    scratch: HTMLCanvasElement;
    calls: string[];
    written: () => Uint8ClampedArray | null;
} {
    const calls: string[] = [];
    const pixels = (count: number): Uint8ClampedArray => {
        const data = new Uint8ClampedArray(count * 4);
        for (let i = 0; i < count; i += 1) {
            data[i * 4] = (i * 7) % 256;
            data[i * 4 + 1] = (i * 13) % 256;
            data[i * 4 + 2] = (i * 29) % 256;
            data[i * 4 + 3] = 255;
        }
        return data;
    };
    let written: Uint8ClampedArray | null = null;
    const scratchCtx = {
        filter: 'none', globalCompositeOperation: 'source-over', lineCap: '', lineJoin: '', lineWidth: 0, strokeStyle: '', fillStyle: '',
        setTransform: (...n: number[]) => { calls.push('setTransform ' + n.join(' ')); },
        clearRect: (...n: number[]) => { calls.push(`clearRect ${n.join(' ')}`); },
        drawImage: (source: unknown, ...n: number[]) => { calls.push(`scratch.drawImage ${source === mainCanvas ? 'main' : 'self'} ${n.join(' ')}`); },
        getImageData: (x: number, y: number, w: number, h: number) => { calls.push(`getImageData ${x} ${y} ${w} ${h}`); return {data: pixels(w * h), width: w, height: h}; },
        putImageData: (image: {data: Uint8ClampedArray}) => { written = image.data; calls.push('putImageData'); },
        beginPath: () => { calls.push('beginPath'); },
        moveTo: (x: number, y: number) => { calls.push(`moveTo ${x} ${y}`); },
        lineTo: (x: number, y: number) => { calls.push(`lineTo ${x} ${y}`); },
        arc: (x: number, y: number, r: number) => { calls.push(`arc ${x} ${y} ${r}`); },
        stroke: () => { calls.push('scratch.stroke'); },
        fill: () => { calls.push('scratch.fill'); },
        fillRect: (x: number, y: number, w: number, h: number) => { calls.push(`fillRect ${x} ${y} ${w} ${h}`); },
    };
    const scratch = {
        width: 0, height: 0,
        getContext: () => scratchCtx,
    } as unknown as HTMLCanvasElement;
    const mainCanvas = {width, height};
    const ctx = {
        canvas: mainCanvas,
        drawImage: (source: unknown, x: number, y: number) => { calls.push(`main.drawImage ${source === scratch ? 'scratch' : '?'} ${x} ${y}`); },
    } as unknown as CanvasRenderingContext2D;
    return {ctx, scratch, calls, written: () => written};
}

test('遮罩（像素化）：区域先整块取到暂存画布、按格子取平均色填回，再合成回主画布', () => {
    const fake = fakeMaskCanvas(64, 64);
    drawShape(fake.ctx, maskRegionFromDrag({x: 10, y: 10}, {x: 18, y: 18}, 'pixel', 4), 1, fake.scratch);
    assert.deepEqual(fake.calls, [
        'setTransform 1 0 0 1 0 0', 'clearRect 0 0 8 8',
        'scratch.drawImage main 10 10 8 8 0 0 8 8',
        'getImageData 0 0 8 8', 'putImageData',
        'main.drawImage scratch 10 10',
    ], '取样区就是区域本身（像素化不留余量），裁完直接合成回去');
    assert.equal(fake.scratch.width, 8);
    assert.equal(fake.scratch.height, 8);
    const out = fake.written();
    assert.ok(out);
    // 格线对齐主画布原点：区域原点 (10,10)、格子 4 → 第一格只有 2×2（10–12），其后是 4×4 的整格。
    const at = (x: number, y: number): string => { const i = (y * 8 + x) * 4; return `${out[i]},${out[i + 1]},${out[i + 2]}`; };
    assert.equal(at(0, 0), at(1, 1), '第一格 2×2 内颜色一致');
    assert.notEqual(at(1, 1), at(2, 2), '跨过格线（主画布 12,12）换了一格');
    assert.equal(at(2, 2), at(5, 5), '其后 4×4 的整格颜色一致');
    assert.notEqual(at(5, 5), at(6, 5), '跨过下一条格线（x = 16）又换了一格');
});

test('遮罩（像素化，涂抹）：取样区是笔迹的外接框，像素化后只留笔迹盖住的部分', () => {
    const fake = fakeMaskCanvas(64, 64);
    drawShape(fake.ctx, extendMaskStroke(beginMaskStroke({x: 10, y: 10}, 8, 'pixel', 4), {x: 30, y: 20}), 1, fake.scratch);
    // 笔迹 (10,10)–(30,20) 的框是 20×10，外扩半个笔刷（4）→ 取样区 (6,6) 28×18。
    assert.ok(fake.calls.includes('scratch.drawImage main 6 6 28 18 0 0 28 18'));
    assert.ok(fake.calls.includes('getImageData 0 0 28 18'));
    assert.deepEqual(fake.calls.slice(-5), ['beginPath', 'moveTo 4 4', 'lineTo 24 14', 'scratch.stroke', 'main.drawImage scratch 6 6'],
        '路径按取样区原点平移，描边宽度 = 笔刷直径');
    assert.equal(fake.scratch.getContext('2d')?.globalCompositeOperation, 'destination-in');
    assert.equal(fake.scratch.getContext('2d')?.lineWidth, 8);
    // 单点：画成圆点
    const dab = fakeMaskCanvas(64, 64);
    drawShape(dab.ctx, beginMaskStroke({x: 10, y: 10}, 8, 'pixel', 4), 1, dab.scratch);
    assert.deepEqual(dab.calls.slice(-3), ['arc 4 4 4', 'scratch.fill', 'main.drawImage scratch 6 6']);
    // 没成形的什么都不画。
    const none = fakeMaskCanvas(64, 64);
    drawShape(none.ctx, maskRegionFromDrag({x: 10, y: 10}, {x: 10.5, y: 20}, 'pixel', 4), 1, none.scratch);
    assert.deepEqual(none.calls, []);
});

test('遮罩（模糊）：取样区外扩三倍半径的余量，带滤镜从主画布取；不贴边只取一次，贴边环绕平铺补足', () => {
    const fake = fakeMaskCanvas(64, 64);
    drawShape(fake.ctx, maskRegionFromDrag({x: 10, y: 10}, {x: 18, y: 18}, 'blur', 2), 1, fake.scratch);
    // 半径 2 → 余量 6：取样区 (4,4) 20×20，四边都不贴画布边。
    assert.deepEqual(fake.calls, [
        'setTransform 1 0 0 1 0 0', 'clearRect 0 0 20 20',
        'scratch.drawImage main 4 4 20 20 0 0 20 20',
        'fillRect 6 6 8 8', // 只留区域本身（按取样区原点平移）
        'main.drawImage scratch 4 4',
    ]);
    const sc = fake.scratch.getContext('2d') as unknown as {filter: string; globalCompositeOperation: string};
    assert.equal(sc.filter, 'none', '用完把滤镜摘掉');
    assert.equal(sc.globalCompositeOperation, 'destination-in');
    assert.ok(!fake.calls.includes('getImageData 0 0 20 20'), '模糊不读像素');

    // 贴着画布左上角的区域：横竖各要环绕 → 3×3 = 9 次取样。
    const edge = fakeMaskCanvas(64, 64);
    drawShape(edge.ctx, maskRegionFromDrag({x: 0, y: 0}, {x: 8, y: 8}, 'blur', 2), 1, edge.scratch);
    // 取样区被钳成 (0,0) 14×14。
    assert.equal(edge.calls.filter((c) => c.startsWith('scratch.drawImage main 0 0 14 14')).length, 9);
    assert.deepEqual(edge.calls.filter((c) => c.startsWith('scratch.drawImage main 0 0 14 14')).slice(0, 3), [
        'scratch.drawImage main 0 0 14 14 -14 -14 14 14', 'scratch.drawImage main 0 0 14 14 0 -14 14 14', 'scratch.drawImage main 0 0 14 14 14 -14 14 14',
    ]);
    assert.deepEqual(edge.calls.slice(-2), ['fillRect 0 0 8 8', 'main.drawImage scratch 0 0']);
});

test('遮罩：读不到像素（画布被污染）时只告警不抛错', () => {
    const fake = fakeMaskCanvas(64, 64);
    const original = fake.scratch.getContext('2d') as unknown as {getImageData: () => unknown};
    original.getImageData = () => { throw new Error('SecurityError'); };
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(String(args[0])); };
    try {
        assert.doesNotThrow(() => drawShape(fake.ctx, maskRegionFromDrag({x: 10, y: 10}, {x: 18, y: 18}, 'pixel', 4), 1, fake.scratch));
    } finally {
        console.warn = warn;
    }
    assert.deepEqual(warned, ['马赛克绘制失败']);
});

test('distanceToSegment：点到线段的距离（含端点外侧与零长度）', () => {
    const a = {x: 0, y: 0}, b = {x: 10, y: 0};
    assert.equal(distanceToSegment({x: 5, y: 3}, a, b), 3);
    assert.equal(distanceToSegment({x: -4, y: 0}, a, b), 4, '端点外侧按到端点算');
    assert.equal(distanceToSegment({x: 3, y: 4}, a, a), 5, '零长度线段');
});
