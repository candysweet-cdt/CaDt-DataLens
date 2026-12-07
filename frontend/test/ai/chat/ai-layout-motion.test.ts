// ai-layout-motion 护栏：AI 面板布局高度补间的判定口径。
// 三处（工具卡折叠 / 队列增减 / padding 让位）共用这套判定，避免各处魔法数字漂移。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    DUR2_FALLBACK_MS, EASE_OUT_FALLBACK, MIN_MOTION_DELTA_PX,
    shouldAnimateLayout, heightKeyframes, parseMotionMs, readMotionToken, LAYOUT_MOTION_OPTIONS,
} from '../../../src/ai/chat/ai-layout-motion.ts';

test('shouldAnimateLayout：高度明显变化才播', () => {
    assert.equal(shouldAnimateLayout(120, 40, false, true), true, '收缩 80px 该播');
    assert.equal(shouldAnimateLayout(40, 120, false, true), true, '展开 80px 也该播');
    assert.equal(shouldAnimateLayout(120, 120, false, true), false, '高度不变不播');
    assert.equal(shouldAnimateLayout(120, 120.5, false, true), false, '半像素差是噪声，不播');
});

test('shouldAnimateLayout：减少动画 / 无 animate 能力时不播', () => {
    assert.equal(shouldAnimateLayout(120, 40, true, true), false, '系统减少动画时不播');
    assert.equal(shouldAnimateLayout(120, 40, false, false), false, '运行时不支持 Element.animate 时不播');
    assert.equal(shouldAnimateLayout(120, 40, true, false), false);
});

test('shouldAnimateLayout：非法高度安全回落，不抛错', () => {
    assert.equal(shouldAnimateLayout(NaN, 40, false, true), false);
    assert.equal(shouldAnimateLayout(120, undefined, false, true), false);
    assert.equal(shouldAnimateLayout('120', 40, false, true), true, '数字字符串可强制转换');
    assert.equal(shouldAnimateLayout(null, 40, false, true), true, 'null 转 0，等价于「从零展开」');
});

test('parseMotionMs：只认合法时长，其余回落', () => {
    assert.equal(parseMotionMs('180ms', 999), 180);
    assert.equal(parseMotionMs(' 0.18s ', 999), 180, '秒要换算成毫秒，并容忍首尾空白');
    assert.equal(parseMotionMs('1s', 999), 1000);
    assert.equal(parseMotionMs('', 999), 999, '空串（令牌未生效）回落');
    assert.equal(parseMotionMs('abc', 999), 999);
    assert.equal(parseMotionMs('-40ms', 999), 999, '负时长非法');
    assert.equal(parseMotionMs(null, 999), 999);
    assert.equal(parseMotionMs(180, 999), 999, '数字不是 CSS 值，不猜');
});

test('readMotionToken：无 document 的测试环境回落到入参 fallback', () => {
    assert.equal(readMotionToken('--dur-9', '42ms'), '42ms');
    assert.equal(readMotionToken('--dur-9', '42ms'), '42ms', '同一属性名走缓存，结果稳定');
});

test('heightKeyframes / options：关键帧与时长口径', () => {
    assert.deepEqual(heightKeyframes(120.4, 39.6), [
        {height: '120px', overflow: 'hidden'},
        {height: '40px', overflow: 'hidden'},
    ], '四舍五入到整数 px，且带 overflow:hidden');
    assert.equal(MIN_MOTION_DELTA_PX, 1);
    // 浏览器里 --dur-2 / --ease-out 是真源；Node 无 document，走回退值，量级仍与令牌一致。
    assert.deepEqual({...LAYOUT_MOTION_OPTIONS}, {duration: DUR2_FALLBACK_MS, easing: EASE_OUT_FALLBACK});
    assert.equal(Object.isFrozen(LAYOUT_MOTION_OPTIONS), true, '选项对象冻结，避免调用方误改');
    assert.equal(LAYOUT_MOTION_OPTIONS.duration, LAYOUT_MOTION_OPTIONS.duration, 'getter 可重复取值');
});

test('回退值与 tokens.css 的动效令牌同值（漂移即红）', () => {
    const tokens = readFileSync(fileURLToPath(new URL('../../../src/styles/tokens.css', import.meta.url)), 'utf8');
    const dur2 = tokens.match(/--dur-2\s*:\s*([^;]+);/);
    const easeOut = tokens.match(/--ease-out\s*:\s*([^;]+);/);
    assert.ok(dur2 && easeOut, 'tokens.css 必须定义 --dur-2 / --ease-out');
    assert.equal(parseMotionMs(dur2![1], -1), DUR2_FALLBACK_MS, '--dur-2 改了就要同步 DUR2_FALLBACK_MS');
    assert.equal(easeOut![1].replace(/\s+/g, ''), EASE_OUT_FALLBACK.replace(/\s+/g, ''), '--ease-out 改了就要同步 EASE_OUT_FALLBACK');
});
