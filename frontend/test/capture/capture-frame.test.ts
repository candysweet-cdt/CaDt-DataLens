// capture-frame.test.ts：帧元数据契约、文件名提示、标注图形的纯函数与绘制序列（node:test，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCaptureFrame} from '../../src/capture/capture-frame.ts';
import {captureFileHint} from '../../src/capture/capture-export.ts';
import {
    type ArrowGeometry, type Shape, arrowHead, beginPen, clampPointToRect, extendPen,
    isDegenerate, shapeBounds, shapeFromDrag, traceShape, drawShape,
    CAPTURE_COLORS, DEFAULT_COLOR, STROKE_WIDTHS_CSS,
} from '../../src/capture/capture-shapes.ts';
import {MAG_CELLS, MAG_SIZE_CSS, MAG_ZOOM, drawMagnifier, samplePixel} from '../../src/capture/capture-magnifier.ts';

// ── 帧元数据 ───────────────────────────────────────────────────────────────

test('parseCaptureFrame：合法载荷换算成帧元数据，副屏负原点原样保留', () => {
    assert.deepEqual(parseCaptureFrame({
        sessionId: 'abc', target: 'capture-2', url: '/__capture/0123abcd.bmp',
        x: -2560, y: -200, width: 2560.4, height: 1440.6, scale: 1.5,
    }), {sessionId: 'abc', target: 'capture-2', url: '/__capture/0123abcd.bmp', x: -2560, y: -200, width: 2560, height: 1441, scale: 1.5});
    // 缺省字段：会话 id 补空串，缩放比按 1
    assert.deepEqual(parseCaptureFrame({target: 'capture', url: '/__capture/ab12.bmp', x: 0, y: 0, width: 10, height: 10}),
        {sessionId: '', target: 'capture', url: '/__capture/ab12.bmp', x: 0, y: 0, width: 10, height: 10, scale: 1});
});

test('parseCaptureFrame：形状不对的载荷一律丢弃（事件载荷当不可信数据）', () => {
    const ok = {target: 'capture', url: '/__capture/ab12.bmp', x: 0, y: 0, width: 10, height: 10};
    for (const bad of [
        null, undefined, 'capture', 42,
        {...ok, target: ''},
        {...ok, url: 'http://evil.example/x.bmp'},
        {...ok, url: ''},
        // 帧路由只认 /__capture/<十六进制 token>.bmp 这一种形状
        {...ok, url: '//evil.example/__capture/ab12.bmp'},      // 协议相对地址
        {...ok, url: '/\\evil.example\\x.bmp'},                 // 反斜杠变体
        {...ok, url: '/__capture/../ab12.bmp'},                 // 上级目录
        {...ok, url: '/__capture/ab12.bmp?x=1'},                // 查询串
        {...ok, url: '/__capture/ab12.bmp/'},                   // 尾斜杠
        {...ok, url: '/__capture/ab12.png'},                    // 扩展名
        {...ok, url: '/__capture/zz.bmp'},                      // 不是十六进制 token
        {...ok, x: 'a'}, {...ok, y: Number.NaN}, {...ok, width: 0}, {...ok, height: -1},
        {...ok, width: undefined},
    ]) {
        assert.equal(parseCaptureFrame(bad), null, JSON.stringify(bad));
    }
    // 非法缩放比不丢弃载荷，按 1
    assert.equal(parseCaptureFrame({...ok, scale: 0}).scale, 1);
    assert.equal(parseCaptureFrame({...ok, scale: 'x'}).scale, 1);
});

test('captureFileHint：文件名提示带时间与尺寸', () => {
    assert.equal(captureFileHint(new Date(2026, 11, 20, 15, 30, 0), 800, 600), '截图 2026-12-20 153000 800×600');
    assert.equal(captureFileHint(new Date(2026, 0, 3, 9, 5, 7), 1, 1), '截图 2026-01-03 090507 1×1');
});

// ── 图形模型 ───────────────────────────────────────────────────────────────

type Arrow = Extract<Shape, {type: 'arrow'}>;

/** 画笔的节点序列（联合类型上收窄一下，测试里用）。 */
const pointsOf = (s: Shape): number[] => (s as {points: number[]}).points;

test('色板与线宽档位：默认红、最细档', () => {
    assert.equal(CAPTURE_COLORS[0], DEFAULT_COLOR);
    assert.equal(new Set(CAPTURE_COLORS).size, CAPTURE_COLORS.length, '色板不重复');
    assert.equal(STROKE_WIDTHS_CSS[0], 2);
    const sorted = [...STROKE_WIDTHS_CSS].sort((a, b) => a - b);
    assert.deepEqual(sorted, [...STROKE_WIDTHS_CSS], '线宽档位递增');
});

test('shapeFromDrag / beginPen：拖拽成形与画笔起笔', () => {
    assert.deepEqual(shapeFromDrag('rect', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'rect', x: 10, y: 20, w: 20, h: 20, color: '#FFF', width: 3});
    assert.deepEqual(shapeFromDrag('arrow', {x: 30, y: 40}, {x: 10, y: 20}, '#FFF', 3), {type: 'arrow', x1: 30, y1: 40, x2: 10, y2: 20, color: '#FFF', width: 3});
    assert.deepEqual(beginPen({x: 5, y: 6}, '#000', 2), {type: 'pen', points: [5, 6], color: '#000', width: 2});
});

test('extendPen：与上一点不足 1 像素不记（返回同一个对象），否则追加', () => {
    const pen = beginPen({x: 5, y: 6}, '#000', 2);
    assert.equal(extendPen(pen, {x: 5.5, y: 6.5}), pen);
    const next = extendPen(pen, {x: 6.2, y: 6});
    assert.deepEqual(pointsOf(next), [5, 6, 6.2, 6]);
    assert.notEqual(next, pen, '原对象不被改写');
    assert.deepEqual(pointsOf(pen), [5, 6]);
    // 非画笔图形原样返回
    const rect = shapeFromDrag('rect', {x: 0, y: 0}, {x: 1, y: 1}, '#000', 2);
    assert.equal(extendPen(rect, {x: 9, y: 9}), rect);
});

test('clampPointToRect / shapeBounds / isDegenerate', () => {
    const r = {x: 10, y: 10, w: 100, h: 50};
    assert.deepEqual(clampPointToRect({x: 0, y: 500}, r), {x: 10, y: 60});
    assert.deepEqual(clampPointToRect({x: 50, y: 30}, r), {x: 50, y: 30});
    // 矩形 / 画笔：外接框向外扩半个线宽
    assert.deepEqual(shapeBounds({type: 'rect', x: 10, y: 10, w: 100, h: 50, color: '#000', width: 4}, 1), {x: 8, y: 8, w: 104, h: 54});
    assert.deepEqual(shapeBounds({type: 'pen', points: [5, 8, 15, 3, 9, 9], color: '#000', width: 2}, 1), {x: 4, y: 2, w: 12, h: 8});
    assert.equal(isDegenerate({type: 'rect', x: 0, y: 0, w: 0.9, h: 50, color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'arrow', x1: 0, y1: 0, x2: 0.5, y2: 0.5, color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'arrow', x1: 0, y1: 0, x2: 30, y2: 0, color: '#000', width: 2}), false);
    assert.equal(isDegenerate({type: 'pen', points: [], color: '#000', width: 2}), true);
    assert.equal(isDegenerate({type: 'pen', points: [3, 3], color: '#000', width: 2}), false, '单击画出的一个点算一笔');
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
        // 所画的内容：起点圆心、头部三角的三个顶点，都要落在外接框里（局部重绘 / 擦除才不会削掉头部）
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

// ── 绘制序列（鸭子类型的假上下文） ─────────────────────────────────────────

/** 记录调用的假 2D 上下文：只认截图绘制用到的那几个方法。 */
function fakeCtx(): {ctx: CanvasRenderingContext2D; calls: string[]} {
    const calls: string[] = [];
    const ctx = {
        strokeStyle: '', fillStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
        beginPath: () => { calls.push('beginPath'); },
        closePath: () => { calls.push('closePath'); },
        rect: (x: number, y: number, w: number, h: number) => { calls.push(`rect ${x} ${y} ${w} ${h}`); },
        moveTo: (x: number, y: number) => { calls.push(`moveTo ${x} ${y}`); },
        lineTo: (x: number, y: number) => { calls.push(`lineTo ${x} ${y}`); },
        arc: (x: number, y: number, r: number) => { calls.push(`arc ${x} ${y} ${r}`); },
        stroke: () => { calls.push('stroke'); },
        fill: () => { calls.push('fill'); },
    };
    return {ctx: ctx as unknown as CanvasRenderingContext2D, calls};
}

test('drawShape：矩形 / 画笔走路径描边，颜色与线宽来自图形自己', () => {
    const rect = fakeCtx();
    drawShape(rect.ctx, {type: 'rect', x: 1, y: 2, w: 30, h: 40, color: '#112233', width: 5}, 1);
    assert.deepEqual(rect.calls, ['beginPath', 'rect 1 2 30 40', 'stroke']);
    assert.equal(rect.ctx.strokeStyle, '#112233');
    assert.equal(rect.ctx.lineWidth, 5);

    const pen = fakeCtx();
    drawShape(pen.ctx, {type: 'pen', points: [1, 1, 5, 6, 9, 2], color: '#000', width: 2}, 1);
    assert.deepEqual(pen.calls, ['beginPath', 'moveTo 1 1', 'lineTo 5 6', 'lineTo 9 2', 'stroke']);

    // 只有一个点的画笔画成圆点
    const dot = fakeCtx();
    drawShape(dot.ctx, {type: 'pen', points: [4, 4], color: '#000', width: 3}, 1);
    assert.deepEqual(dot.calls, ['beginPath', 'arc 4 4 1.5', 'fill']);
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
    traceShape(sink.ctx, {type: 'pen', points: [], color: '#000', width: 2} as Shape);
    assert.deepEqual(sink.calls, ['beginPath']);
});

// ── 放大镜 ─────────────────────────────────────────────────────────────────

test('放大镜：奇数格；网格以光标像素为中心；中心格描红框', () => {
    assert.equal(MAG_CELLS % 2, 1);
    assert.equal(MAG_SIZE_CSS, MAG_ZOOM * MAG_CELLS);
    assert.equal(MAG_SIZE_CSS, 88, '与 capture.css 里 .capture-magnifier-canvas 的边长一致');
    const calls: string[] = [];
    const image = {} as CanvasImageSource;
    const mag = {
        imageSmoothingEnabled: true, lineWidth: 0, strokeStyle: '',
        clearRect: (...n: number[]) => { calls.push('clearRect ' + n.join(' ')); },
        drawImage: (...n: unknown[]) => { calls.push('drawImage ' + n.slice(1).join(' ')); },
        beginPath: () => { calls.push('beginPath'); },
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => { calls.push('stroke'); },
        strokeRect: (...n: number[]) => { calls.push('strokeRect ' + n.join(' ')); },
    } as unknown as CanvasRenderingContext2D;
    drawMagnifier(mag, image, {x: 100.7, y: 40.2});
    assert.deepEqual(calls.slice(0, 3), ['clearRect 0 0 88 88', 'drawImage 95 35 11 11 0 0 88 88', 'beginPath'],
        '取光标所在像素（向下取整）四周各 5 个像素');
    assert.equal(mag.imageSmoothingEnabled, false, '像素格要锐利');
    assert.equal(calls[calls.length - 1], 'strokeRect 40.5 40.5 7 7', '最后描中心格');
});

test('samplePixel：色值直接取自冻结帧的光标像素，不读画了网格线与红框的放大镜画布', () => {
    const image = {} as CanvasImageSource;
    const calls: unknown[][] = [];
    const scratch = {
        clearRect: () => undefined,
        drawImage: (...n: unknown[]) => { calls.push(n); },
        getImageData: (...n: number[]) => { calls.push(n); return {data: [10, 20, 30, 0]}; },
    } as unknown as CanvasRenderingContext2D;
    assert.deepEqual(samplePixel(scratch, image, {x: 100.7, y: 40.2}), {r: 10, g: 20, b: 30});
    assert.deepEqual(calls, [[image, 100, 40, 1, 1, 0, 0, 1, 1], [0, 0, 1, 1]],
        '从帧的 (100, 40) 取 1×1 画进暂存画布，再读回那一个像素');
    // 取不了色（暂存画布被判跨源污染）只是不报色值，不抛错
    const broken = {
        clearRect: () => undefined,
        drawImage: () => { throw new Error('SecurityError'); },
        getImageData: () => ({data: []}),
    } as unknown as CanvasRenderingContext2D;
    assert.equal(samplePixel(broken, image, {x: 1, y: 1}), null);
    const empty = {...scratch, getImageData: () => ({data: []})} as unknown as CanvasRenderingContext2D;
    assert.equal(samplePixel(empty, image, {x: 1, y: 1}), null, '读不到 4 个字节时不报色值');
});
