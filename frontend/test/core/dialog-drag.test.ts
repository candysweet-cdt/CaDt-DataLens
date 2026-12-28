// dialog-drag.test.ts：对话框头部拖动的纯逻辑测试（node:test，手写 DOM 桩，无浏览器依赖）。
// 覆盖：只在句柄上按下才拖、exclude 元素不触发、首次按下归一到 fixed+像素定位并清 transform、
// 增量位移、左键限定、松开后停止、多规则（.dialog-head / .ai-dialog-head）、targetOf 自定义。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDialogDrag} from '../../src/core/ui/dialog-drag.ts';

// 手写 DOM 桩：只补被测逻辑真正读到的字段（style / 几何 / closest / parentElement），
// 刻意偏离完整 HTMLElement 形状，故返回 any。
function fakeEl(classes = []): any {
    const set = new Set(classes);
    return {
        style: {},
        getBoundingClientRect() { return {left: 100, top: 200, width: 400, height: 300}; },
        closest(sel) {
            // 选择器形如 '.dialog-head' / 'button'：按 class 或 tag 匹配
            if (sel.startsWith('.')) return set.has(sel.slice(1)) ? this : null;
            if (sel === 'button') return set.has('button') ? this : null;
            return null;
        },
    };
}

// 手写鼠标事件桩：只有拖动逻辑读的 button / clientX / clientY 与 preventDefault
function event(target, opts: any = {}) {
    return {
        target,
        button: opts.button === undefined ? 0 : opts.button,
        clientX: opts.clientX || 0,
        clientY: opts.clientY || 0,
        prevented: 0,
        preventDefault() { this.prevented++; },
    };
}

const DEFAULT_RULES = [
    {handle: '.dialog-head', exclude: '.dialog-close', clearTransform: true},
    {handle: '.ai-dialog-head', exclude: 'button'},
];

test('只在句柄上按下才拖动，首次归一到 fixed+像素定位并清 transform', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl();
    head.parentElement = dlg;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    assert.equal(dlg.style.position, 'fixed');
    assert.equal(dlg.style.transform, 'none');
    assert.equal(dlg.style.left, '100px');
    assert.equal(dlg.style.top, '200px');

    // 增量位移：按下点 (150,250) → 移动到 (180,290)，位移 (+30,+40)
    drag.onMouseMove(event(null, {clientX: 180, clientY: 290}));
    assert.equal(dlg.style.left, '130px');
    assert.equal(dlg.style.top, '240px');

    drag.onMouseUp();
    drag.onMouseMove(event(null, {clientX: 300, clientY: 400}));
    assert.equal(dlg.style.left, '130px', '松开后不再跟随');
});

test('非句柄元素按下不触发；右键不触发', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    const other = fakeEl(['some-other']);
    drag.onMouseDown(event(other));
    assert.deepEqual(other.style, {});

    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl();
    head.parentElement = dlg;
    drag.onMouseDown(event(head, {button: 2}));
    assert.deepEqual(dlg.style, {}, '右键不拖动');
});

test('exclude 元素（关闭按钮）不触发拖动', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    // target 同时命中 .dialog-head 与 .dialog-close：exclude 优先，放弃拖动
    const closeBtn = fakeEl(['dialog-head', 'dialog-close']);
    const dlg = fakeEl();
    closeBtn.parentElement = dlg;
    drag.onMouseDown(event(closeBtn));
    assert.deepEqual(dlg.style, {});
});

test('AI 弹窗句柄：flex 居中，不设 transform', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    const head = fakeEl(['ai-dialog-head']);
    const card = fakeEl();
    head.parentElement = card;
    drag.onMouseDown(event(head, {clientX: 10, clientY: 20}));
    assert.equal(card.style.position, 'fixed');
    assert.equal(card.style.transform, undefined, 'AI 弹窗不清 transform');
    assert.equal(card.style.left, '100px');
    assert.equal(card.style.top, '200px');
});

test('targetOf 自定义目标', () => {
    const custom = fakeEl();
    const drag = createDialogDrag([
        {handle: '.dialog-head', targetOf: () => custom, clearTransform: true},
    ]);
    const head = fakeEl(['dialog-head']);
    drag.onMouseDown(event(head, {clientX: 0, clientY: 0}));
    assert.equal(custom.style.left, '100px');
    assert.equal(custom.style.top, '200px');
});

test('install 把三个监听挂到目标上', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    const registered = [];
    drag.install({
        addEventListener(name) { registered.push(name); },
    });
    assert.deepEqual(registered, ['mousedown', 'mousemove', 'mouseup']);
});

// 视口桩：install 传入的窗口对象带 innerWidth/innerHeight，拖动按它夹紧。
function viewportWindow(width, height): any {
    return {innerWidth: width, innerHeight: height, addEventListener() {}};
}

test('拖动时夹紧在窗口内：左/上不越过 0，右/下不越过可视区边缘', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    drag.install(viewportWindow(800, 600));
    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl(); // 卡片 400x300
    head.parentElement = dlg;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    // 向左上拖出窗口：位移 (-500,-600)
    drag.onMouseMove(event(null, {clientX: -350, clientY: -350}));
    assert.equal(dlg.style.left, '0px');
    assert.equal(dlg.style.top, '0px');

    // 向右下拖出窗口：位移 (+1000,+1000) → 右下极限 = 800-400 / 600-300
    drag.onMouseMove(event(null, {clientX: 1150, clientY: 1250}));
    assert.equal(dlg.style.left, '400px');
    assert.equal(dlg.style.top, '300px');
});

test('卡片比窗口大时贴左上角（0,0），不出现负定位', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    drag.install(viewportWindow(800, 600));
    const head = fakeEl(['dialog-head']);
    const big = fakeEl();
    big.getBoundingClientRect = () => ({left: 100, top: 200, width: 1000, height: 800});
    head.parentElement = big;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    drag.onMouseMove(event(null, {clientX: 180, clientY: 290}));
    assert.equal(big.style.left, '0px');
    assert.equal(big.style.top, '0px');
});

test('独立窗口按自身视口夹紧，不复用主窗口尺寸', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    drag.install(viewportWindow(500, 400));
    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl(); // 卡片 400x300 → 右下极限 100x100
    head.parentElement = dlg;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    drag.onMouseMove(event(null, {clientX: 180, clientY: 290}));
    assert.equal(dlg.style.left, '100px');
    assert.equal(dlg.style.top, '100px');
});

test('按下时清掉内联 right/bottom，避免与 left/top 冲突导致右/下边夹紧失效', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    drag.install(viewportWindow(800, 600));
    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl();
    dlg.style.right = '12px';
    dlg.style.bottom = '24px';
    head.parentElement = dlg;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    assert.equal(dlg.style.right, 'auto');
    assert.equal(dlg.style.bottom, 'auto');
});

test('优先用 clientWidth/clientHeight 作为可视区（扣掉滚动条），right/bottom 边不压到滚动条下', () => {
    const drag = createDialogDrag(DEFAULT_RULES);
    drag.install({
        innerWidth: 800, innerHeight: 600,
        document: {documentElement: {clientWidth: 785, clientHeight: 585}},
        addEventListener() {},
    } as any);
    const head = fakeEl(['dialog-head']);
    const dlg = fakeEl(); // 卡片 400x300 → 右下极限 385x285
    head.parentElement = dlg;

    drag.onMouseDown(event(head, {clientX: 150, clientY: 250}));
    drag.onMouseMove(event(null, {clientX: 1150, clientY: 1250}));
    assert.equal(dlg.style.left, '385px');
    assert.equal(dlg.style.top, '285px');
});
