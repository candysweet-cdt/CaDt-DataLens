// capture-pin.test.ts：贴图页纯逻辑的行为测试（node:test，不碰 DOM）——不透明度的档位与微调、
// 还原实际大小要乘的倍率。页面本体（capture-pin.ts）的接线由 capture-wiring.test.ts 对账。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    actualSizeFactor, clampOpacity, nextOpacityPreset, opacityPercent,
    OPACITY_MAX, OPACITY_MIN, OPACITY_PRESETS, OPACITY_STEP, PIN_ZOOM_MAX, PIN_ZOOM_MIN,
} from '../../src/capture/pin/capture-pin-model.ts';

test('clampOpacity：收在两成到全不透明之间，按 5% 取整；不是数就回到全不透明', () => {
    assert.equal(clampOpacity(0.73), 0.75);
    assert.equal(clampOpacity(0.7000000001), 0.7);
    assert.equal(clampOpacity(0), OPACITY_MIN);
    assert.equal(clampOpacity(-3), OPACITY_MIN);
    assert.equal(clampOpacity(1.4), OPACITY_MAX);
    assert.equal(clampOpacity(Number.NaN), OPACITY_MAX);
    assert.equal(clampOpacity(OPACITY_MAX), OPACITY_MAX);
});

test('不透明度按钮：在档位上就走到下一档，到头回到全不透明——连按一圈回到原处', () => {
    assert.equal(OPACITY_PRESETS[0], OPACITY_MAX, '第一档是全不透明（新贴图的默认值）');
    let current = OPACITY_MAX;
    const seen = [current];
    for (let i = 0; i < OPACITY_PRESETS.length; i++) {
        current = nextOpacityPreset(current);
        seen.push(current);
    }
    assert.deepEqual(seen.slice(0, -1), [...OPACITY_PRESETS]);
    assert.equal(current, OPACITY_MAX, '按满一圈回到全不透明');
    // 逐档是越来越透明的：没有哪一档比它前一档更不透明。
    for (let i = 1; i < OPACITY_PRESETS.length; i++) assert.ok(OPACITY_PRESETS[i] < OPACITY_PRESETS[i - 1]);
});

test('不透明度按钮：落在两档之间（Ctrl + 滚轮调过）先跳到更透明的最近一档；已最透明就回到最上面', () => {
    assert.equal(nextOpacityPreset(0.7), 0.6, '70% → 60%');
    assert.equal(nextOpacityPreset(0.5), 0.4, '50% → 40%');
    assert.equal(nextOpacityPreset(0.3), OPACITY_MAX, '30% 比最透明的一档还透明 → 回到 100%');
    // Ctrl + 滚轮从 100% 调一格是 90%：再按按钮跳到 80%。
    assert.equal(nextOpacityPreset(clampOpacity(OPACITY_MAX - OPACITY_STEP)), 0.8);
});

test('Ctrl + 滚轮：每格一成，到头停住', () => {
    let value = OPACITY_MAX;
    for (let i = 0; i < 12; i++) value = clampOpacity(value - OPACITY_STEP);
    assert.equal(value, OPACITY_MIN, '往下调到两成就停');
    for (let i = 0; i < 12; i++) value = clampOpacity(value + OPACITY_STEP);
    assert.equal(value, OPACITY_MAX, '往上调到全不透明就停');
    assert.equal(OPACITY_STEP, 0.1);
});

test('opacityPercent：百分比取整', () => {
    assert.equal(opacityPercent(1), '100%');
    assert.equal(opacityPercent(0.8), '80%');
    assert.equal(opacityPercent(0.45), '45%');
});

test('actualSizeFactor：图像原宽 ÷ 窗口物理宽度；已经是 1:1 就返回 1', () => {
    // 100% 屏上原样大小：窗口 800 CSS px × 1 = 800 物理 px。
    assert.equal(actualSizeFactor(800, 800, 1), 1);
    // 150% 屏：窗口 800 CSS px = 1200 物理 px，而图只有 800 → 要缩到 2/3。
    assert.ok(Math.abs(actualSizeFactor(800, 800, 1.5) - 2 / 3) < 1e-9);
    // 放大过（滚轮放大了两档）：窗口物理宽是原图的 1.21 倍 → 缩回去。
    assert.ok(Math.abs(actualSizeFactor(400, 400 * 1.21, 1) - 1 / 1.21) < 1e-9);
    // 差不到半个百分点就不折腾宿主。
    assert.equal(actualSizeFactor(1000, 1004, 1), 1);
});

test('actualSizeFactor：越出缩放范围的按范围收；量不到尺寸就当不用动', () => {
    assert.equal(PIN_ZOOM_MIN, 0.2, '与 Go 侧 screencap.PinZoomMin 一致');
    assert.equal(PIN_ZOOM_MAX, 5, '与 Go 侧 screencap.PinZoomMax 一致');
    assert.equal(actualSizeFactor(4000, 100, 1), PIN_ZOOM_MAX, '图比窗口大五十倍：最多放大到 5 倍');
    assert.equal(actualSizeFactor(10, 1000, 1), PIN_ZOOM_MIN, '图比窗口小一百倍：最多缩到 0.2');
    assert.equal(actualSizeFactor(0, 800, 1), 1);
    assert.equal(actualSizeFactor(800, 0, 1), 1);
    assert.equal(actualSizeFactor(800, 800, Number.NaN), 1);
});
