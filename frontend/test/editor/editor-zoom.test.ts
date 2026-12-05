// editor-zoom.test.ts：编辑区 Ctrl+滚轮缩放（editor/tools/editor-zoom.ts）的契约。
// 从 main.ts 下沉。两件事要锁住：① preventDefault 永远先于命中判定（Ctrl+滚轮是
// 浏览器整页缩放，指针不在编辑区也要拦）；② 宿主设置只经写入口 setEditorFont。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {decideEditorZoom, installEditorZoom} from '../../src/editor/tools/editor-zoom.ts';

test.after(() => { delete globalThis.window; });

test('分派顺序：表格 → 图片 → SVG 渲染 → 字号', () => {
    const isSvg = () => true;
    assert.deepEqual(decideEditorZoom({mode: 'table', file: {format: {table: {}}}, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'table'});
    assert.deepEqual(decideEditorZoom({mode: 'image', file: {image: {}}, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'image'});
    assert.deepEqual(decideEditorZoom({mode: 'render', file: {}, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'svg'});
    assert.deepEqual(decideEditorZoom({mode: 'code', file: {}, isSvgDoc: isSvg, deltaY: -1, editorFont: 14}), {kind: 'font', next: 15},
        '代码视图落到字号');
});

test('视图对不上或没有内容时落到字号；isSvgDoc 只在渲染视图分支求值', () => {
    let svgCalls = 0;
    const isSvg = () => { svgCalls += 1; return false; };
    assert.deepEqual(decideEditorZoom({mode: 'table', file: {format: {}}, isSvgDoc: isSvg, deltaY: -1, editorFont: 14}), {kind: 'font', next: 15},
        '表格视图但文件没有表格数据 → 字号');
    assert.deepEqual(decideEditorZoom({mode: 'image', file: null, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'font', next: 13});
    assert.deepEqual(decideEditorZoom({mode: 'render', file: {}, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'font', next: 13},
        '渲染视图但不是 SVG → 字号');
    assert.equal(svgCalls, 1, '只有渲染视图分支才问 isSvgDoc');
    assert.deepEqual(decideEditorZoom({mode: 'render', file: null, isSvgDoc: isSvg, deltaY: 1, editorFont: 14}), {kind: 'font', next: 13});
    assert.equal(svgCalls, 1, '没有文件时不求值 isSvgDoc');
});

test('字号范围 9–24，到界不动；滚轮向上放大、向下缩小', () => {
    const z = (editorFont, deltaY) => decideEditorZoom({mode: 'code', file: null, isSvgDoc: () => false, deltaY, editorFont});
    assert.deepEqual(z(24, -1), {kind: 'none'}, '已是最大再放大不动');
    assert.deepEqual(z(9, 1), {kind: 'none'}, '已是最小再缩小不动');
    assert.deepEqual(z(23.6, -1), {kind: 'font', next: 24}, '上界被夹到 24');
    assert.deepEqual(z(9.4, 1), {kind: 'font', next: 9}, '下界被夹到 9');
    assert.deepEqual(z(14, 0), {kind: 'font', next: 13}, 'deltaY 为 0 按向下（缩小）处理');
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
    const deps = {
        editorEl: () => root,
        getMode: () => 'code',
        getFile: () => null,
        isSvgDoc: () => false,
        zoomCsvTable: (...args) => calls.push(['csv', ...args]),
        zoomImageBy: (...args) => calls.push(['image', ...args]),
        zoomSvgRenderBy: (...args) => calls.push(['svg', ...args]),
        getEditorFont: () => 14,
        setEditorFont: (size) => calls.push(['font', size]),
        ...overrides,
    };
    // deps 桩只覆盖被测回调，凑不齐完整 EditorZoomDeps → 放宽调用点
    const dispose = (installEditorZoom as any)(deps);
    const fire = (event) => listeners.get('wheel').handler({ctrlKey: true, preventDefault: () => calls.push(['prevent']), ...event});
    return {calls, fire, inside, dispose, listeners};
}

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
    fire({target: inside, deltaY: -3});
    assert.deepEqual(calls.at(-1), ['font', 15], '向上滚 → 字号 +1，经 setEditorFont');
    const tableCalls = [];
    const file = {format: {table: {}}};
    const env2 = makeEnv({getMode: () => 'table', getFile: () => file, zoomCsvTable: (...args) => tableCalls.push(args)});
    env2.fire({target: env2.inside, deltaY: 5});
    assert.deepEqual(tableCalls, [[file, 5]], '表格视图把原始 deltaY 交给表格缩放');
    assert.equal(env2.calls.filter((it) => it[0] === 'font').length, 0);
});

test('模块不直接写 settings：字号只经写入口，代码行里没有 settings 读写', () => {
    const src = readFileSync(new URL('../../src/editor/tools/editor-zoom.ts', import.meta.url), 'utf8');
    const code = src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\bsettings\b/, '改设置必须经宿主 setter（deps 面「零写宿主状态」）');
});
