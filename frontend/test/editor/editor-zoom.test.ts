// editor-zoom.test.ts：编辑区 Ctrl+滚轮缩放（editor/tools/editor-zoom.ts）的契约。
// 从 main.ts 下沉。锁住四件事：① preventDefault 永远先于命中判定（Ctrl+滚轮是
// 浏览器整页缩放，指针不在编辑区也要拦）；② 宿主设置只经写入口 setEditorFont；
// ③ 字号分支累积节流（2026-12-10 修抖动：滚轮格数攒满整数才落步、60ms 窗口合并、
// 停手 300ms 全量同步一次）；④ 卸载时补落未落步的累积并结算。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    decideEditorZoom, wheelNotches, takeFontSteps, fontAfterSteps,
    EDITOR_FONT_FLUSH_MS, EDITOR_FONT_SETTLE_MS, installEditorZoom,
} from '../../src/editor/tools/editor-zoom.ts';

test.after(() => { delete globalThis.window; });

test('分派顺序：表格 → 图片 → SVG 渲染 → 字号', () => {
    const isSvg = () => true;
    assert.deepEqual(decideEditorZoom({mode: 'table', file: {format: {table: {}}}, isSvgDoc: isSvg, deltaY: 1}), {kind: 'table'});
    assert.deepEqual(decideEditorZoom({mode: 'image', file: {image: {}}, isSvgDoc: isSvg, deltaY: 1}), {kind: 'image'});
    assert.deepEqual(decideEditorZoom({mode: 'render', file: {}, isSvgDoc: isSvg, deltaY: 1}), {kind: 'svg'});
    assert.deepEqual(decideEditorZoom({mode: 'code', file: {}, isSvgDoc: isSvg, deltaY: -1}), {kind: 'font'},
        '代码视图落到字号');
});

test('视图对不上或没有内容时落到字号；isSvgDoc 只在渲染视图分支求值', () => {
    let svgCalls = 0;
    const isSvg = () => { svgCalls += 1; return false; };
    assert.deepEqual(decideEditorZoom({mode: 'table', file: {format: {}}, isSvgDoc: isSvg, deltaY: -1}), {kind: 'font'},
        '表格视图但文件没有表格数据 → 字号');
    assert.deepEqual(decideEditorZoom({mode: 'image', file: null, isSvgDoc: isSvg, deltaY: 1}), {kind: 'font'});
    assert.deepEqual(decideEditorZoom({mode: 'render', file: {}, isSvgDoc: isSvg, deltaY: 1}), {kind: 'font'},
        '渲染视图但不是 SVG → 字号');
    assert.equal(svgCalls, 1, '只有渲染视图分支才问 isSvgDoc');
    assert.deepEqual(decideEditorZoom({mode: 'render', file: null, isSvgDoc: isSvg, deltaY: 1}), {kind: 'font'});
    assert.equal(svgCalls, 1, '没有文件时不求值 isSvgDoc');
    assert.deepEqual(decideEditorZoom({mode: 'code', file: null, isSvgDoc: isSvg, deltaY: 0}), {kind: 'none'},
        'deltaY 为 0 不缩放任何东西');
});

test('滚轮归一化：像素 100px 一格、行模式 3 行一格、页模式整页一格', () => {
    assert.equal(wheelNotches(-100, 0), -1);
    assert.equal(wheelNotches(50, 0), 0.5);
    assert.equal(wheelNotches(-3, 1), -1);
    assert.equal(wheelNotches(1, 1), 1 / 3);
    assert.equal(wheelNotches(-1, 2), -1);
    assert.equal(wheelNotches(120, 0), 1.2);
});

test('累积取整：不足一格带走余量；步数落字号并夹紧 9–24', () => {
    assert.deepEqual(takeFontSteps(-0.4), {steps: 0, rest: -0.4});
    assert.deepEqual(takeFontSteps(-1.6), {steps: 1, rest: -0.6});
    assert.deepEqual(takeFontSteps(2.3), {steps: -2, rest: 0.3});
    assert.deepEqual(takeFontSteps(0), {steps: 0, rest: 0});
    assert.equal(fontAfterSteps(14, 1), 15);
    assert.equal(fontAfterSteps(14, -2), 12);
    assert.equal(fontAfterSteps(24, 3), 24, '上界夹紧');
    assert.equal(fontAfterSteps(9, -1), 9, '下界夹紧');
    assert.equal(fontAfterSteps(23.6, 1), 24);
    assert.equal(fontAfterSteps(9.4, -1), 9);
});

function makeEnv(overrides = {}) {
    const calls = [];
    const listeners = new Map();
    // 窗口桩只给 add/removeEventListener → 放宽
    globalThis.window = {
        addEventListener: (type, handler, options) => { listeners.set(type, {handler, options}); calls.push(['on', type, options]); },
        removeEventListener: (type, handler, capture) => { calls.push(['off', type, capture]); listeners.delete(type); },
    } as any;
    const inside = {};
    const root = {contains: (target) => target === inside};
    let font = 14;
    const deps = {
        editorEl: () => root,
        getMode: () => 'code',
        getFile: () => null,
        isSvgDoc: () => false,
        zoomCsvTable: (...args) => calls.push(['csv', ...args]),
        zoomImageBy: (...args) => calls.push(['image', ...args]),
        zoomSvgRenderBy: (...args) => calls.push(['svg', ...args]),
        getEditorFont: () => font,
        setEditorFont: (size) => { font = size; calls.push(['font', size]); },
        onZoomSettled: () => calls.push(['settled']),
        ...overrides,
    };
    // deps 桩只覆盖被测回调，凑不齐完整 EditorZoomDeps → 放宽调用点
    const dispose = (installEditorZoom as any)(deps);
    const fire = (event) => listeners.get('wheel').handler({ctrlKey: true, preventDefault: () => calls.push(['prevent']), ...event});
    return {calls, fire, inside, dispose, listeners, getFont: () => font};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('监听装在 window 的捕获阶段且非 passive；卸载函数能摘掉它', () => {
    const {calls, listeners, dispose} = makeEnv();
    assert.equal(listeners.size, 1);
    assert.deepEqual(calls[0], ['on', 'wheel', {passive: false, capture: true}],
        '捕获 + 非 passive：不然 preventDefault 不生效，浏览器整页缩放拦不住');
    dispose();
    assert.deepEqual(calls[1], ['off', 'wheel', true], '卸载要用同样的捕获标记才摘得掉');
    assert.equal(listeners.size, 0);
});

test('没按 Ctrl 的滚轮完全不处理；按了就先 preventDefault，再看指针在不在这个编辑区', () => {
    const {calls, listeners, fire} = makeEnv();
    listeners.get('wheel').handler({ctrlKey: false, preventDefault: () => calls.push(['prevent'])});
    assert.deepEqual(calls.filter((it) => it[0] === 'prevent'), [], '普通滚轮是页面 / 编辑器自己的滚动，不能拦');
    fire({target: {}});
    assert.deepEqual(calls.filter((it) => it[0] === 'prevent').length, 1, '指针在编辑区外也要拦掉浏览器整页缩放');
    assert.equal(calls.filter((it) => it[0] === 'font').length, 0, '但在编辑区外不改字号');
});

test('指针在编辑区内：按判定结果分派到对应缩放，字号只经写入口', () => {
    const {calls, fire, inside} = makeEnv();
    fire({target: inside, deltaY: -100});
    assert.deepEqual(calls.at(-1), ['font', 15], '向上滚一格 → 字号 +1，经 setEditorFont');
    const tableCalls = [];
    const file = {format: {table: {}}};
    const env2 = makeEnv({getMode: () => 'table', getFile: () => file, zoomCsvTable: (...args) => tableCalls.push(args)});
    env2.fire({target: env2.inside, deltaY: 5});
    assert.deepEqual(tableCalls, [[file, 5]], '表格视图把原始 deltaY 交给表格缩放');
    assert.equal(env2.calls.filter((it) => it[0] === 'font').length, 0);
});

test('字号累积节流：不足一格不落步，攒满一格落一步；60ms 窗口合并高频事件', async () => {
    const {calls, fire, inside, getFont, dispose} = makeEnv();
    fire({target: inside, deltaY: -40});
    fire({target: inside, deltaY: -40});
    assert.equal(calls.filter((it) => it[0] === 'font').length, 0, '两格 0.8 格不落步');
    fire({target: inside, deltaY: -40});
    assert.equal(calls.filter((it) => it[0] === 'font').length, 0, '窗口内攒满格先不落步，等窗口结束合并');
    await sleep(EDITOR_FONT_FLUSH_MS + 40);
    assert.equal(calls.filter((it) => it[0] === 'font').length, 1, '窗口结束落一步');
    assert.equal(getFont(), 15);
    // 节流窗口内连滚：首格立即落步，其余事件只累积，不逐个落步
    fire({target: inside, deltaY: -100});
    fire({target: inside, deltaY: -100});
    fire({target: inside, deltaY: -100});
    assert.equal(calls.filter((it) => it[0] === 'font').length, 2, '首格落步、窗口内其余事件只累积');
    await sleep(EDITOR_FONT_FLUSH_MS + 40);
    assert.equal(getFont(), 18, '窗口结束合并落步（3 格）');
    dispose();
});

test('停手结算：300ms 无事件后全量同步一次；卸载补落累积并结算', async () => {
    const {calls, fire, inside, getFont, dispose} = makeEnv();
    fire({target: inside, deltaY: -100});
    assert.equal(getFont(), 15, '首格立即落步');
    assert.equal(calls.filter((it) => it[0] === 'settled').length, 0, '滚动中不结算');
    await sleep(EDITOR_FONT_SETTLE_MS + 60);
    assert.equal(calls.filter((it) => it[0] === 'settled').length, 1, '停手后结算一次');
    // 卸载时还有未落步的累积：补落并结算（-100 首格已落步 15→16，-30 只攒 0.3 格不足一步）
    fire({target: inside, deltaY: -100});
    fire({target: inside, deltaY: -30});
    dispose();
    assert.equal(getFont(), 16, '卸载时不足一格的余量不落步');
    assert.equal(calls.filter((it) => it[0] === 'settled').length, 2, '卸载结算一次');
});

test('到界清零累积：已是最大再放大不写字号，反向滚动立即可响应', () => {
    const {calls, fire, inside, getFont} = makeEnv({getEditorFont: () => 24});
    fire({target: inside, deltaY: -100});
    assert.equal(calls.filter((it) => it[0] === 'font').length, 0, '到界不动，不调写入口');
    // getEditorFont 桩回 24：反向一格应立即落到 23（累积已被清零，不带旧账）
    const env2 = makeEnv();
    env2.fire({target: env2.inside, deltaY: -1000});
    assert.equal(env2.getFont(), 24, '大步进夹到上界');
    env2.fire({target: env2.inside, deltaY: 100});
    assert.equal(env2.getFont(), 24, '窗口内反向事件先累积，等窗口结束才落步');
});

test('模块不直接写 settings：字号只经写入口，代码行里没有 settings 读写', () => {
    const src = readFileSync(new URL('../../src/editor/tools/editor-zoom.ts', import.meta.url), 'utf8');
    const code = src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\bsettings\b/, '改设置必须经宿主 setter（deps 面「零写宿主状态」）');
});
