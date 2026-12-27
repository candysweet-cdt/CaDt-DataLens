// capture-image-model.test.ts：图片标签页的纯逻辑（node:test）——缩放 / 平移几何、取色读数落点、滚轮倍率、
// 指针手势（点击还是拖、被打断就作废）、单击的延迟复制（给双击留判定时间）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CLICK_SLOP, COPY_DELAY_MS, SCALE_MAX, SCALE_MIN, WHEEL_STEP,
    clampScale, createDelayedCopy, createPointerGesture, fitTransform, infoText, isActualSize, pixelAt,
    placeReadout, wheelZoomFactor, zoomAt, type ViewState,
} from '../../src/bridge/views/capture-image-model.ts';

const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

test('fitTransform：整张图落进舞台并居中，不放大小图，量不到尺寸时返回 null', () => {
    // 横向受限：1600×900 进 800×600 → 0.5 倍，上下留白。
    assert.deepEqual(fitTransform(1600, 900, 800, 600), {scale: 0.5, tx: 0, ty: 75});
    // 纵向受限：400×2000 进 800×600 → 0.3 倍，左右留白。
    const tall = fitTransform(400, 2000, 800, 600);
    assert.ok(tall);
    assert.ok(near(tall.scale, 0.3), 'scale ' + tall.scale);
    assert.ok(near(tall.tx, 340) && near(tall.ty, 0), JSON.stringify(tall));
    // 小图保持 1:1 并居中（不被放大）。
    assert.deepEqual(fitTransform(100, 100, 800, 600), {scale: 1, tx: 350, ty: 250});
    assert.deepEqual(fitTransform(800, 600, 800, 600), {scale: 1, tx: 0, ty: 0});
    for (const bad of [[0, 100, 800, 600], [100, -1, 800, 600], [100, 100, 0, 600], [100, 100, 800, Number.NaN]]) {
        assert.equal(fitTransform(bad[0], bad[1], bad[2], bad[3]), null, JSON.stringify(bad));
    }
});

test('zoomAt：锚点底下的图像素缩放前后不动，倍率钳在范围内', () => {
    const starts = [
        {scale: 1, tx: 0, ty: 0},
        {scale: 0.5, tx: 12.5, ty: -40},
        {scale: 3.25, tx: -800.5, ty: 120.25},
    ];
    for (const t of starts) {
        for (const [mx, my] of [[0, 0], [400, 300], [123.456, 654.321]]) {
            for (const next of [0.1, 0.5, 1, 2, 7.5]) {
                const after = zoomAt(t, next, mx, my);
                assert.equal(after.scale, next);
                // 锚点在图上的位置（连续坐标）不变。
                assert.ok(near((mx - after.tx) / after.scale, (mx - t.tx) / t.scale, 1e-6),
                    JSON.stringify({t, mx, my, next, after}));
                assert.ok(near((my - after.ty) / after.scale, (my - t.ty) / t.scale, 1e-6));
            }
        }
    }
    assert.equal(zoomAt({scale: 1, tx: 0, ty: 0}, 1e6, 10, 10).scale, SCALE_MAX);
    assert.equal(zoomAt({scale: 1, tx: 0, ty: 0}, 1e-9, 10, 10).scale, SCALE_MIN);
    assert.equal(clampScale(3), 3);
    assert.equal(clampScale(-5), SCALE_MIN);
    assert.equal(clampScale(99), SCALE_MAX);
});

test('pixelAt：舞台坐标 → 图上像素下标；图外、留白、零尺寸都返回 null', () => {
    // 1000×800 进 800×600 → 0.75 倍，左边留白 25、上下顶满：图占舞台 x∈[25, 775)、y∈[0, 600)。
    const t = fitTransform(1000, 800, 800, 600)!;
    const at = (mx: number, my: number) => pixelAt(t, mx, my, 1000, 800);
    assert.deepEqual(at(25, 0), {x: 0, y: 0});
    assert.deepEqual(at(25.75, 0.75), {x: 1, y: 1});
    assert.deepEqual(at(774.9, 599), {x: 999, y: 798}, '右下角最后一个像素');
    assert.equal(at(24.9, 300), null, '左边留白');
    assert.equal(at(775.1, 300), null, '右边留白');
    assert.equal(at(300, -0.1), null);
    assert.equal(at(300, 600), null);
    // 放大平移后：2 倍、左移 300 → 图占 x∈[-300, 1700)。
    const zoomed = {scale: 2, tx: -300, ty: 50};
    assert.deepEqual(pixelAt(zoomed, 0, 50, 1000, 800), {x: 150, y: 0});
    assert.deepEqual(pixelAt(zoomed, 0, 49.9, 1000, 800), null);
    // 图还没量到尺寸（naturalWidth = 0）：一律 null。
    assert.equal(pixelAt({scale: 1, tx: 0, ty: 0}, 0, 0, 0, 0), null);
});

test('placeReadout：读数挂在指针右上方，放不下就翻到左边 / 挪到下方，永远不越出舞台', () => {
    const w = 120, h = 22;
    // 宽敞处：指针右侧 14、上方 8。
    assert.deepEqual(placeReadout(300, 200, 800, 600, w, h), {x: 314, y: 170});
    // 贴右边缘：右边放不下 → 翻到指针左边。
    assert.deepEqual(placeReadout(790, 200, 800, 600, w, h), {x: 656, y: 170});
    // 贴上边缘：上方放不下 → 挪到指针下方。
    assert.deepEqual(placeReadout(300, 5, 800, 600, w, h), {x: 314, y: 21});
    assert.deepEqual(placeReadout(300, 0, 800, 600, w, h), {x: 314, y: 16});
    // 贴下边缘：被钳回舞台内。
    const bottom = placeReadout(300, 599, 800, 600, w, h);
    assert.ok(bottom.y >= 0 && bottom.y + h <= 596, JSON.stringify(bottom));
    // 窄舞台（读数比舞台还宽）：以前按 stage.clientWidth - 150 定位会得到负数、整个被裁掉；现在贴左边露出前半截。
    const narrow = placeReadout(60, 300, 120, 600, 150, h);
    assert.deepEqual(narrow, {x: 0, y: 270});
    // 性质：读数比舞台窄时，四个边都不出界。
    for (let mx = 0; mx <= 200; mx += 7) {
        for (let my = 0; my <= 100; my += 5) {
            const p = placeReadout(mx, my, 200, 100, 60, 20);
            assert.ok(p.x >= 0 && p.x + 60 <= 196 && p.y >= 0 && p.y + 20 <= 96, JSON.stringify({mx, my, p}));
        }
    }
});

test('wheelZoomFactor：鼠标一格 1.1 倍；触控板的细碎滚动按量连续累加，同样是一格的量就是同样的倍率', () => {
    assert.ok(near(wheelZoomFactor(-100, 0), WHEEL_STEP), '鼠标向上滚一格 = 放大 1.1');
    assert.ok(near(wheelZoomFactor(100, 0), 1 / WHEEL_STEP), '向下滚一格 = 缩小');
    assert.ok(near(wheelZoomFactor(-3, 1), WHEEL_STEP), '行模式：3 行算一格');
    assert.ok(near(wheelZoomFactor(-1, 2), Math.pow(WHEEL_STEP, 3)), '页模式：一页算三格');
    // 触控板：25 次 × 4 像素 = 100 像素，累乘应与鼠标一格相同（以前每来一个事件就固定 ×1.1，25 次是 10.8 倍）。
    let product = 1;
    for (let i = 0; i < 25; i++) product *= wheelZoomFactor(-4, 0);
    assert.ok(near(product, WHEEL_STEP), 'product ' + product);
    assert.ok(wheelZoomFactor(-4, 0) < 1.004, '单个细碎事件不该跳 10%');
    assert.equal(wheelZoomFactor(0, 0), 1);
    assert.equal(wheelZoomFactor(Number.NaN, 0), 1);
    assert.equal(wheelZoomFactor(Number.POSITIVE_INFINITY, 0), 1);
});

test('isActualSize：「实际大小」只在明确处于 1:1 时成立，小图的「适应窗口」碰巧等于 1 时不算', () => {
    // 以前小图适应后两个按钮同时高亮。
    const state = (scale: number, fit: boolean): ViewState => ({scale, tx: 0, ty: 0, fit, failed: false});
    assert.equal(isActualSize(state(1, true)), false);
    assert.equal(isActualSize(state(1, false)), true);
    assert.equal(isActualSize(state(1.004, false)), true);
    assert.equal(isActualSize(state(1.006, false)), false);
    assert.equal(isActualSize(state(0.5, false)), false);
    assert.equal(infoText(state(0.5, true), 1600, 900), '1600 × 900   50%');
});

test('指针手势：没拖过是点击，越过阈值才是拖；没越过阈值的移动不平移', () => {
    const g = createPointerGesture();
    g.down(1, 100, 100, 10, 20);
    assert.equal(g.dragging(), false);
    // 恰好等于阈值不算拖。
    assert.equal(g.move(1, 100 + CLICK_SLOP, 100, 1), null);
    assert.equal(g.dragging(), false);
    assert.deepEqual(g.move(1, 100 + CLICK_SLOP + 1, 103, 1), {tx: 10 + CLICK_SLOP + 1, ty: 23});
    assert.equal(g.dragging(), true);
    assert.equal(g.up(1), 'drag');

    const click = createPointerGesture();
    click.down(1, 100, 100, 10, 20);
    click.move(1, 102, 101, 1);
    assert.equal(click.up(1), 'click');

    // 没有进行中的手势。
    assert.equal(createPointerGesture().up(1), 'none');
    assert.equal(createPointerGesture().move(1, 0, 0, 1), null);
});

test('指针手势：被打断就作废，之后不按键的移动不再跟着平移', () => {
    // pointercancel / 丢失指针捕获 → cancel。
    const cancelled = createPointerGesture();
    cancelled.down(1, 100, 100, 10, 20);
    cancelled.move(1, 160, 100, 1);
    cancelled.cancel();
    assert.equal(cancelled.dragging(), false);
    assert.equal(cancelled.move(1, 200, 100, 1), null, '作废后不再平移');
    assert.equal(cancelled.up(1), 'none');

    // 没按键却在动（松开事件丢了、或被系统吞掉）：手势同样作废。
    const lost = createPointerGesture();
    lost.down(1, 100, 100, 10, 20);
    lost.move(1, 160, 100, 1);
    assert.equal(lost.move(1, 200, 100, 0), null);
    assert.equal(lost.move(1, 260, 100, 0), null);
    assert.equal(lost.move(1, 300, 100, 1), null, '之后又按着移动也不接着上一回拖');
    assert.equal(lost.up(1), 'none');
});

test('指针手势：别的指针不掺和进行中的手势，后来的指针不抢', () => {
    const g = createPointerGesture();
    g.down(1, 100, 100, 10, 20);
    assert.equal(g.move(2, 500, 500, 1), null, '第二根指针的移动不作用在第一根的手势上');
    assert.equal(g.up(2), 'none', '第二根指针松开不结束第一根的手势');
    g.down(2, 300, 300, 999, 999);
    assert.deepEqual(g.move(1, 150, 100, 1), {tx: 60, ty: 20}, '原手势按原起点继续算');
    assert.equal(g.up(1), 'drag');
});

test('延迟复制：单击的复制等过双击判定窗再做；双击把它撤掉；连点只做最后一次；卸载时撤掉', () => {
    const done: string[] = [];
    const timers: {alive: boolean; fn: () => void; delay: number}[] = [];
    const copy = createDelayedCopy((hex) => { done.push(hex); }, COPY_DELAY_MS, {
        set: (fn, ms) => { timers.push({alive: true, fn, delay: ms}); return timers.length - 1; },
        clear: (handle) => { timers[handle as number].alive = false; },
    });
    const fireAll = () => { timers.forEach((t) => { if (t.alive) { t.alive = false; t.fn(); } }); };

    copy.request('#aabbcc');
    assert.deepEqual(done, [], '不是立刻复制：要等双击的判定时间窗');
    assert.equal(copy.pending(), true);
    assert.equal(timers[0].delay, COPY_DELAY_MS);
    // 双击的第二下也是一次点击：它替换掉第一下排的复制，随后 dblclick 把它撤掉——一次都不复制。
    copy.request('#112233');
    assert.equal(timers[0].alive, false, '前一次排队被撤掉');
    copy.cancel();
    assert.equal(copy.pending(), false);
    assert.equal(timers[1].alive, false);
    fireAll();
    assert.deepEqual(done, [], '双击（切换缩放）不复制');

    // 单击：到点复制一次。
    copy.request('#0f0f0f');
    fireAll();
    assert.deepEqual(done, ['#0f0f0f']);
    assert.equal(copy.pending(), false, '做过之后不再挂着');

    // 卸载（关标签页）时还没到点的那一次不做了。
    copy.request('#ffffff');
    assert.equal(copy.pending(), true);
    copy.dispose();
    assert.equal(copy.pending(), false);
    fireAll();
    assert.deepEqual(done, ['#0f0f0f']);
});
