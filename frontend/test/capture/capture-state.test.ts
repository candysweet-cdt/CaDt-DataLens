// capture-state.test.ts：截图遮罩状态机的转移与历史（node:test，纯函数，不碰 DOM）。
// 方案见 docs/unfinished-plans/screen-capture.md。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    HISTORY_LIMIT, MIN_SHAPE, TOOL_KEYS, TOOLS,
    adoptRegion, beginDraw, beginErase, beginMove, beginResize, beginSelection, beginShapeMove, beginShapeResize, beginText,
    canRedo, canUndo, cancelOperation, clearMasks, deleteSelectedShape, duplicateSelectedShape, endDraw, endErase, endMove, endResize, endSelection,
    endShapeMove, endShapeResize, endText, exportSelection, gestureInProgress, initialCaptureState, moveTextDraft, nextMarkerNumber, nudgeSelectedShape, nudgeSelection,
    redo, resizeSelectionBy, restoreSelection, selectedBox, selectedShape, selectShape, setArrowHeads, setBrushCss, setColor, setFontSizeCss, setHighlightCss,
    setLineStyle, setMarkerCss, setMaskCss, setMaskKind, setMaskStyle, setPenKind, setShapeKind, setStrokeCss, setTextBg, setTool, shapeAtPoint, undo,
    updateDraw, updateErase, updateMove, updateResize, updateSelection, updateShapeMove, updateShapeResize, updateText,
    type CaptureState,
} from '../../src/capture/capture-state.ts';
import {
    DEFAULT_BRUSH_CSS, DEFAULT_COLOR, DEFAULT_FONT_CSS, DEFAULT_HIGHLIGHT_CSS, DEFAULT_MARKER_CSS, DEFAULT_MOSAIC_CSS, DEFAULT_STROKE_CSS,
    FONT_RANGE, HIGHLIGHT_RANGE, MARKER_RANGE, MASK_RANGE, STROKE_RANGE,
} from '../../src/capture/capture-shapes.ts';

const BOUNDS = {w: 800, h: 600};
const ORIGIN = {x: 100, y: 100};
const FAR = {x: 400, y: 300};

type P = {x: number; y: number};

/** 拖出一个选区：从 a 按下拖到 b 再松开（松手位置就是 b）。 */
function dragSelect(st: CaptureState, a: P, b: P): CaptureState {
    return endSelection(updateSelection(beginSelection(st, a), b), b);
}

/** 选区 (100,100)–(400,300)。 */
function selected(): CaptureState {
    return dragSelect(initialCaptureState(BOUNDS), ORIGIN, FAR);
}

/** 画一笔：从 a 按下拖到 b 再松开（屏幕本地坐标）。 */
function draw(st: CaptureState, a: P, b: P): CaptureState {
    return endDraw(updateDraw(beginDraw(st, a), b));
}

type AnyShape = Record<string, unknown>;

function shapeAt(st: CaptureState, index = 0): AnyShape {
    return st.shapes[index] as unknown as AnyShape;
}

test('初始：idle、选择工具、各项默认值、没有可导出的选区', () => {
    const st = initialCaptureState(BOUNDS);
    assert.equal(st.phase, 'idle');
    assert.equal(st.tool, 'move');
    assert.equal(st.shapeKind, 'rect');
    assert.equal(st.color, DEFAULT_COLOR);
    assert.equal(st.strokeCss, DEFAULT_STROKE_CSS);
    assert.equal(st.fontSizeCss, DEFAULT_FONT_CSS);
    assert.equal(st.maskCss, DEFAULT_MOSAIC_CSS);
    assert.equal(st.brushCss, DEFAULT_BRUSH_CSS);
    assert.equal(st.maskKind, 'region');
    assert.equal(st.maskStyle, 'pixel');
    assert.equal(st.selected, null);
    assert.equal(exportSelection(st), null);
    assert.equal(canUndo(st), false);
});

test('拖选：成立进 selected 并把拖选前入历史；点击回到原样且不入历史', () => {
    const st = selected();
    assert.equal(st.phase, 'selected');
    assert.deepEqual(st.selection, {x: 100, y: 100, w: 300, h: 200});
    assert.equal(st.past.length, 1);
    assert.equal(canUndo(st), true);
    const clicked = dragSelect(initialCaptureState(BOUNDS), ORIGIN, {x: 102, y: 101});
    assert.equal(clicked.phase, 'idle');
    assert.equal(clicked.selection, null);
    assert.equal(clicked.past.length, 0);
});

test('拖选出屏：选区被钳在本屏内', () => {
    const st = dragSelect(initialCaptureState(BOUNDS), {x: 700, y: 550}, {x: 2000, y: -500});
    assert.deepEqual(st.selection, {x: 700, y: 0, w: 100, h: 550});
});

test('已有选区时在选区外重选：旧选区与标注先收起；拖出面积是新选区，只是点击则清掉，半途取消才还原', () => {
    const withShape = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(withShape.shapes.length, 1);
    const begun = beginSelection(withShape, {x: 600, y: 500});
    assert.equal(begun.phase, 'dragging');
    assert.equal(begun.shapes.length, 0);
    // 拖选半途被打断（丢了指针捕获等）：还原到拖选之前，不入历史。
    const restored = cancelOperation(updateSelection(begun, {x: 650, y: 520}));
    assert.equal(restored.phase, 'selected');
    assert.deepEqual(restored.selection, withShape.selection);
    assert.equal(restored.shapes.length, 1);
    assert.equal(restored.past.length, withShape.past.length);
    // 在选区外只是点击 = 清掉选区（2026-12-27 实机反馈）；清之前的样子入历史，撤销连标注一起回来。
    const cleared = endSelection(updateSelection(begun, {x: 602, y: 501}), {x: 602, y: 501});
    assert.equal(cleared.phase, 'idle');
    assert.equal(cleared.selection, null);
    assert.equal(cleared.shapes.length, 0);
    assert.equal(canUndo(cleared), true);
    const back = undo(cleared);
    assert.equal(back.phase, 'selected');
    assert.deepEqual(back.selection, withShape.selection);
    assert.equal(back.shapes.length, 1);
    const reselected = endSelection(updateSelection(begun, {x: 750, y: 580}), {x: 750, y: 580});
    assert.deepEqual(reselected.selection, {x: 600, y: 500, w: 150, h: 80});
    assert.equal(reselected.shapes.length, 0);
});

test('单击选窗口：按下时光标停在识别到的窗口上，松手只是点击就选中它', () => {
    const window = {x: 40, y: 30, w: 500, h: 400};
    const begun = beginSelection(initialCaptureState(BOUNDS), {x: 200, y: 200}, window);
    const picked = endSelection(begun, {x: 201, y: 201});
    assert.equal(picked.phase, 'selected');
    assert.deepEqual(picked.selection, window);
    assert.equal(picked.past.length, 1);
    // 松手落在了那块窗口之外：不算点击选中，回到 idle。
    const missed = endSelection(begun, {x: 700, y: 550});
    assert.equal(missed.phase, 'idle');
    // 已有选区时在选区外点一下：清掉它，不管指针下认出了哪扇窗口（想换目标就重新选）；撤销回到原选区。
    const swap = beginSelection(selected(), {x: 450, y: 350}, window);
    const cleared = endSelection(swap, {x: 451, y: 351});
    assert.equal(cleared.phase, 'idle');
    assert.equal(cleared.selection, null);
    assert.deepEqual(undo(cleared).selection, selected().selection);
    assert.equal(endSelection(beginSelection(selected(), {x: 450, y: 350}, null), {x: 450, y: 350}).phase, 'idle');
});

test('restoreSelection：新一轮直接框出上次的选区——没有标注、不入历史，可以直接复制', () => {
    const st = restoreSelection(initialCaptureState(BOUNDS), {x: 100, y: 120, w: 300, h: 200});
    assert.equal(st.phase, 'selected');
    assert.deepEqual(st.selection, {x: 100, y: 120, w: 300, h: 200});
    assert.deepEqual(st.shapes, []);
    assert.equal(st.past.length, 0);
    assert.equal(canUndo(st), false);
    assert.deepEqual(exportSelection(st)?.selection, {x: 100, y: 120, w: 300, h: 200});
    // 越出本屏的部分裁掉；裁完不够一个选区、或本来就没有面积的，原样返回。
    assert.deepEqual(restoreSelection(initialCaptureState(BOUNDS), {x: 700, y: 550, w: 900, h: 400}).selection, {x: 700, y: 550, w: 100, h: 50});
    const idle = initialCaptureState(BOUNDS);
    for (const bad of [{x: 800, y: 700, w: 100, h: 100}, {x: 10, y: 10, w: 2, h: 50}, {x: 10, y: 10, w: 50, h: 2}]) {
        assert.equal(restoreSelection(idle, bad), idle, JSON.stringify(bad));
    }
    // 只在「还没有选区」时恢复：页面上已经有选区就不动它。
    assert.equal(restoreSelection(st, {x: 0, y: 0, w: 50, h: 50}), st);
    // 恢复的选区可以照常拖走、缩放、在选区外另起一个；在选区外只是点一下则清掉它（Ctrl+Z 能回来）。
    assert.deepEqual(nudgeSelection(st, 10, -5).selection, {x: 110, y: 115, w: 300, h: 200});
    const re = beginSelection(st, {x: 600, y: 500});
    assert.deepEqual(endSelection(updateSelection(re, {x: 750, y: 580}), {x: 750, y: 580}).selection, {x: 600, y: 500, w: 150, h: 80});
    assert.equal(endSelection(re, {x: 600, y: 500}).phase, 'idle');
});

test('adoptRegion：直接采用识别到的区域；越出本屏的部分裁掉，没有可用面积按取消拖选处理', () => {
    const begun = beginSelection(initialCaptureState(BOUNDS), ORIGIN);
    const adopted = adoptRegion(begun, {x: 600, y: 500, w: 900, h: 400});
    assert.deepEqual(adopted.selection, {x: 600, y: 500, w: 200, h: 100});
    assert.equal(adopted.phase, 'selected');
    const outside = adoptRegion(begun, {x: 900, y: 700, w: 100, h: 100});
    assert.equal(outside.phase, 'idle');
    assert.equal(outside.selection, null);
});

test('画矩形：坐标换到选区坐标系、出界被钳在选区内、零尺寸的一笔丢弃、画完成为选中标注', () => {
    const base = setTool(selected(), 'shape');
    const inside = draw(base, {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(inside.phase, 'selected');
    assert.equal(inside.shapes.length, 1);
    assert.deepEqual(shapeAt(inside), {type: 'rect', x: 50, y: 50, w: 100, h: 100, color: DEFAULT_COLOR, width: 4, fill: false});
    assert.equal(inside.selected, 0);
    assert.equal(inside.past.length, 2);
    const clamped = draw(base, {x: 50, y: 50}, {x: 900, y: 900});
    assert.deepEqual(shapeAt(clamped), {type: 'rect', x: 0, y: 0, w: 300, h: 200, color: DEFAULT_COLOR, width: 4, fill: false});
    const empty = draw(base, {x: 150, y: 150}, {x: 150, y: 150});
    assert.equal(empty.shapes.length, 0);
    assert.equal(empty.selected, null);
    assert.equal(empty.past.length, 1);
});

test('形状档位：直线与实心矩形 / 椭圆；切换档位同时切到形状工具', () => {
    const line = draw(setShapeKind(selected(), 'line'), {x: 150, y: 150}, {x: 260, y: 220});
    assert.equal(line.tool, 'shape');
    assert.deepEqual(shapeAt(line), {type: 'line', x1: 50, y1: 50, x2: 160, y2: 120, color: DEFAULT_COLOR, width: 4});
    const filled = draw(setShapeKind(selected(), 'rect-fill'), {x: 150, y: 150}, {x: 260, y: 220});
    assert.equal(shapeAt(filled).type, 'rect');
    assert.equal(shapeAt(filled).fill, true);
    const disc = draw(setShapeKind(selected(), 'ellipse-fill'), {x: 150, y: 150}, {x: 260, y: 220});
    assert.equal(shapeAt(disc).type, 'ellipse');
    assert.equal(shapeAt(disc).fill, true);
});

test('画箭头与画笔：画笔离得太近的点不记，单击画成一个点', () => {
    const arrow = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.deepEqual(shapeAt(arrow), {type: 'arrow', x1: 50, y1: 50, x2: 150, y2: 150, color: DEFAULT_COLOR, width: 4});
    const penBase = setTool(selected(), 'pen');
    const begun = beginDraw(penBase, {x: 150, y: 150});
    const close = updateDraw(begun, {x: 150.5, y: 150.5});
    assert.equal(close.draft, begun.draft, '不足 1 像素不记点（草稿还是同一个对象）');
    const pen = endDraw(updateDraw(begun, {x: 190, y: 210}));
    assert.deepEqual(shapeAt(pen), {type: 'pen', points: [50, 50, 90, 110], color: DEFAULT_COLOR, width: 4});
    const dot = draw(penBase, {x: 150, y: 150}, {x: 150, y: 150});
    assert.deepEqual(shapeAt(dot), {type: 'pen', points: [50, 50], color: DEFAULT_COLOR, width: 4});
});

test('移动工具下在选区内按下是移动选区，不是画', () => {
    const st = beginMove(selected(), {x: 200, y: 200});
    assert.equal(st.phase, 'moving');
    assert.equal(st.draft, null);
    const moved = endMove(updateMove(st, {x: 260, y: 240}));
    assert.deepEqual(moved.selection, {x: 160, y: 140, w: 300, h: 200});
    assert.equal(moved.past.length, 2);
    // 没挪动：不入历史。
    const still = endMove(updateMove(st, {x: 200, y: 200}));
    assert.equal(still.past.length, 1);
});

test('调整选区尺寸：尺寸变了才提交，保留标注并取消选中，可撤销', () => {
    const base = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(base.selected, 0);
    const begun = beginResize(base, 'se', {x: 400, y: 300});
    assert.equal(begun.phase, 'resizing');
    const same = endResize(begun);
    assert.equal(same.past.length, 2);
    assert.equal(same.shapes.length, 1);
    const grown = endResize(updateResize(begun, {x: 500, y: 400}));
    assert.deepEqual(grown.selection, {x: 100, y: 100, w: 400, h: 300});
    assert.deepEqual(grown.shapes, base.shapes);
    assert.equal(grown.selected, null);
    assert.equal(grown.past.length, 3);
    const back = undo(grown);
    assert.deepEqual(back.selection, base.selection);
    assert.equal(back.shapes.length, 1);
    // 缩得看不见：还原。
    const tiny = endResize(updateResize(beginResize(base, 'se', {x: 400, y: 300}), {x: 101, y: 101}));
    assert.deepEqual(tiny.selection, base.selection);
});

test('拖左上角时文字、箭头、笔迹和马赛克锚在原图上，反复裁切再拉开不漂移', () => {
    let st = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    st = draw(setTool(st, 'pen'), {x: 130, y: 160}, {x: 150, y: 180});
    st = endText(updateText(beginText(setTool(st, 'text'), {x: 160, y: 170}), 'ABC'));
    st = draw(setTool(st, 'mosaic'), {x: 120, y: 110}, {x: 220, y: 210});
    const start = beginResize(st, 'nw', ORIGIN);
    const cropped = updateResize(updateResize(start, {x: 90, y: 80}), {x: 140, y: 130});
    assert.equal(shapeAt(cropped).x1, 10);
    assert.deepEqual(shapeAt(cropped, 1).points, [-10, 30, 10, 50]);
    assert.equal(shapeAt(cropped, 2).y, 40);
    assert.equal(shapeAt(cropped, 3).x, -20);
    assert.deepEqual(cancelOperation(cropped), st);
    const committed = endResize(cropped);
    assert.deepEqual(undo(committed).shapes, st.shapes);
    assert.deepEqual(redo(undo(committed)).shapes, cropped.shapes);
    const expanded = endResize(updateResize(beginResize(committed, 'nw', {x: 140, y: 130}), ORIGIN));
    assert.deepEqual(exportSelection(expanded), exportSelection(st));
});

test('半途取消：拖选 / 画 / 缩放 / 移动 / 拖动标注 / 缩放标注都还原到这次操作之前，不入历史', () => {
    const base = draw(setTool(selected(), 'shape'), {x: 150, y: 150}, {x: 250, y: 250});
    // 每个手势与它「开始之前」的状态配对：换工具会收起上一个标注的选框，所以画箭头那一条的起点不是 base。
    const arrow = setTool(base, 'arrow');
    const pairs: Array<[CaptureState, CaptureState]> = [
        [beginSelection(base, {x: 600, y: 500}), base],
        [beginDraw(arrow, {x: 160, y: 160}), arrow],
        [beginResize(base, 'se', {x: 400, y: 300}), base],
        [beginMove(base, {x: 200, y: 200}), base],
        [updateShapeMove(beginShapeMove(base, {x: 200, y: 200}), {x: 90, y: 90}), base],
        [updateShapeResize(beginShapeResize(base, 'se', {x: 156, y: 256}, 1), {x: 600, y: 500}), base],
    ];
    for (const [mid, before] of pairs) {
        assert.equal(gestureInProgress(mid), true, mid.phase);
        const undone = cancelOperation(mid);
        assert.equal(undone.phase, 'selected', mid.phase);
        assert.deepEqual(undone.selection, base.selection, mid.phase);
        assert.deepEqual(undone.shapes, before.shapes, mid.phase);
        assert.equal(undone.past.length, before.past.length, mid.phase);
        assert.equal(undone.future.length, 0, mid.phase);
        assert.deepEqual(selectedBox(undone), selectedBox(before), mid.phase);
    }
    const idle = selected();
    assert.equal(gestureInProgress(idle), false);
    assert.equal(cancelOperation(idle), idle);
});

test('移动选区：位置变了才提交；标注跟着走（坐标系不变，所以原样保留）', () => {
    const base = draw(setTool(selected(), 'pen'), {x: 150, y: 150}, {x: 160, y: 160});
    const moved = endMove(updateMove(beginMove(base, {x: 200, y: 200}), {x: 120, y: 120}));
    assert.deepEqual(moved.selection, {x: 20, y: 20, w: 300, h: 200});
    assert.deepEqual(moved.shapes, base.shapes);
    assert.deepEqual(undo(moved).selection, base.selection);
});

test('撤销 / 重做：只操作已提交的步骤；新提交清空重做栈；一路撤到底回到没选区', () => {
    let st = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    st = draw(st, {x: 160, y: 160}, {x: 260, y: 260});
    assert.equal(st.shapes.length, 2);
    assert.equal(st.selected, 1);
    const one = undo(st);
    assert.equal(one.shapes.length, 1);
    assert.equal(one.selected, null, '撤销之后选中态清空');
    assert.equal(canRedo(one), true);
    const two = redo(one);
    assert.equal(two.shapes.length, 2);
    const none = undo(undo(undo(two)));
    assert.equal(none.phase, 'idle');
    assert.equal(none.selection, null);
    assert.equal(canUndo(none), false);
    assert.equal(undo(none), none);
    const fresh = dragSelect(one, {x: 600, y: 500}, {x: 700, y: 580});
    assert.equal(fresh.future.length, 0);
    assert.equal(canRedo(fresh), false);
    assert.equal(redo(fresh), fresh);
});

test('历史长度封顶：超出的旧步骤被丢掉，标注本身都在', () => {
    let st = selected();
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) st = draw(setTool(st, 'pen'), {x: 120 + i, y: 120}, {x: 121 + i, y: 121});
    assert.equal(st.past.length, HISTORY_LIMIT);
    assert.equal(st.shapes.length, HISTORY_LIMIT + 5);
});

test('工具与单键映射：映射齐全，操作进行中不能换工具', () => {
    assert.deepEqual([...TOOLS].sort(), Object.values(TOOL_KEYS).sort());
    assert.equal(setTool(selected(), 'text').tool, 'text');
    assert.equal(TOOL_KEYS.s, 'shape');
    assert.equal(TOOL_KEYS.v, 'move');
    const busy = beginMove(selected(), {x: 200, y: 200});
    assert.equal(setTool(busy, 'pen'), busy);
});

test('粗细 / 字号 / 遮罩强度走滑杆：收进范围并取整，手势进行中不改', () => {
    const base = selected();
    assert.equal(setStrokeCss(base, 999).strokeCss, STROKE_RANGE.max);
    assert.equal(setStrokeCss(base, 0.4).strokeCss, STROKE_RANGE.min);
    assert.equal(setFontSizeCss(base, 30.6).fontSizeCss, 31);
    assert.equal(setFontSizeCss(base, 5).fontSizeCss, FONT_RANGE.min);
    assert.equal(setMaskCss(base, -3).maskCss, MASK_RANGE.min);
    assert.equal(setBrushCss(base, 1000).brushCss, 80);
    const busy = beginMove(base, {x: 200, y: 200});
    assert.equal(setStrokeCss(busy, 8), busy);
    assert.equal(setMaskKind(busy, 'stroke'), busy);
    assert.equal(setMaskStyle(busy, 'blur'), busy);
});

test('改样式直接改在选中的同类标注上，并作为一步历史提交', () => {
    const arrow = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    const styled = setColor(setStrokeCss(arrow, 9, 2), '#34C759');
    assert.equal(styled.strokeCss, 9);
    assert.equal(styled.color, '#34C759');
    assert.equal(shapeAt(styled).width, 18, '线宽按 DPR 换算成物理像素');
    assert.equal(shapeAt(styled).color, '#34C759');
    assert.equal((styled.styleFrom as {type: string} | null)?.type, 'arrow');
    assert.equal(styled.past.length, 2, '拖动滑杆的过程中不逐步入历史');
    // 下一次操作之前把它落成一步历史：撤销回到改样式之前，标注还在。
    const committed = selectShape(styled, null);
    assert.equal(committed.styleFrom, null);
    assert.equal(committed.past.length, 3);
    const back = undo(committed);
    assert.equal(back.past.length, 2);
    assert.equal(shapeAt(back).width, 4);
    assert.equal(shapeAt(back).color, DEFAULT_COLOR);
    // 不同类：箭头的二级菜单改不到文字上。
    const text = endText(updateText(beginText(setTool(selected(), 'text'), {x: 150, y: 150}), '你好'));
    // 不同类改不到，但工具自己的档位照常更新。
    const widened = setStrokeCss(text, 12);
    assert.equal(widened.strokeCss, 12);
    assert.equal(widened.shapes, text.shapes);
    assert.equal(widened.styleFrom, null);
    const recolored = setColor(setFontSizeCss(text, 48, 2), '#0A84FF');
    assert.equal(shapeAt(recolored).size, 96);
    assert.equal(shapeAt(recolored).color, '#0A84FF');
    // 直接 Ctrl+Z 也能先把样式改动落成一步再撤掉它。
    assert.equal(shapeAt(undo(recolored)).color, DEFAULT_COLOR);
});

test('椭圆与遮罩：按外接框成形，强度按 DPR 换算；涂抹沿笔迹走', () => {
    const ellipse = draw(setShapeKind(selected(), 'ellipse'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.deepEqual(shapeAt(ellipse), {type: 'ellipse', x: 50, y: 50, w: 100, h: 100, color: DEFAULT_COLOR, width: 4, fill: false});
    const mosaicBase = setTool(selected(), 'mosaic');
    const region = draw(mosaicBase, {x: 150, y: 150}, {x: 250, y: 250});
    assert.deepEqual(shapeAt(region), {type: 'mask', style: 'pixel', kind: 'region', x: 50, y: 50, w: 100, h: 100, level: 10, size: 0, points: []});
    const scaled = draw(setMaskCss(mosaicBase, 12), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(shapeAt(scaled).level, 12);
    const blurred = draw(setMaskStyle(mosaicBase, 'blur'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(shapeAt(blurred).style, 'blur');
    const smearBase = setBrushCss(setMaskKind(setMaskStyle(mosaicBase, 'blur'), 'stroke'), 20);
    const smear = draw(smearBase, {x: 150, y: 150}, {x: 190, y: 160});
    assert.deepEqual(shapeAt(smear), {type: 'mask', style: 'blur', kind: 'stroke', x: 50, y: 50, w: 40, h: 10, level: 10, size: 20, points: [50, 50, 90, 60]});
    // 点一下也是一个点按。
    assert.equal(draw(smearBase, {x: 150, y: 150}, {x: 150, y: 150}).shapes.length, 1);
    // 改强度 / 效果直接改在选中的遮罩上。
    assert.equal(shapeAt(setMaskCss(setMaskStyle(smear, 'pixel'), 30)).style, 'pixel');
    assert.equal(shapeAt(setMaskCss(smear, 30)).level, 30);
});

test('清除遮罩：只去掉遮罩，算一步历史', () => {
    const mosaic = draw(setTool(selected(), 'mosaic'), {x: 150, y: 150}, {x: 250, y: 250});
    const both = draw(setTool(mosaic, 'arrow'), {x: 160, y: 160}, {x: 260, y: 260});
    assert.equal(both.shapes.length, 2);
    const cleared = clearMasks(both);
    assert.equal(cleared.shapes.length, 1);
    assert.equal(shapeAt(cleared).type, 'arrow');
    assert.equal(cleared.selected, 0);
    assert.equal(cleared.past.length, 4);
    assert.equal(clearMasks(cleared), cleared, '没有遮罩时原样返回');
});

test('文字标注：点击进入 typing，输入同步草稿；提交入历史并成为选中标注，空白丢弃，可取消', () => {
    const base = setTool(selected(), 'text');
    const begun = beginText(base, {x: 150, y: 150}, 2);
    assert.equal(begun.phase, 'typing');
    assert.equal(begun.editText, null);
    assert.equal((begun.draft as {size: number}).size, 48, '字号按 DPR 换算');
    const typed = updateText(begun, '你好');
    assert.equal((typed.draft as {text: string}).text, '你好');
    const committed = endText(typed);
    assert.equal(committed.phase, 'selected');
    assert.deepEqual(shapeAt(committed), {type: 'text', x: 50, y: 50, text: '你好', color: DEFAULT_COLOR, size: 48});
    assert.equal(committed.selected, 0);
    assert.equal(committed.past.length, 2);
    assert.equal(endText(updateText(begun, '   ')).shapes.length, 0);
    const cancelled = cancelOperation(begun);
    assert.equal(cancelled.phase, 'selected');
    assert.equal(cancelled.draft, null);
    // 别的工具下不能落新文字。
    const plain = selected();
    assert.equal(beginText(plain, {x: 150, y: 150}), plain);
});

test('改已有的文字：双击进入 typing，提交原地替换（算一步历史），空白则保留原文', () => {
    const text = endText(updateText(beginText(setTool(selected(), 'text'), {x: 150, y: 150}), '旧'));
    const edit = beginText(text, {x: 200, y: 200}, 2, 0);
    assert.equal(edit.phase, 'typing');
    assert.equal(edit.editText, 0);
    assert.equal((edit.draft as {text: string}).text, '旧');
    const replaced = endText(updateText(edit, '新'));
    assert.equal(replaced.shapes.length, 1);
    assert.equal(shapeAt(replaced).text, '新');
    assert.equal(shapeAt(replaced).size, shapeAt(text).size, '改文字不改字号');
    assert.equal(replaced.past.length, 3);
    assert.equal(shapeAt(undo(replaced)).text, '旧');
    const blanked = endText(updateText(edit, ' '));
    assert.equal(shapeAt(blanked).text, '旧');
    assert.equal(blanked.past.length, 2);
    // 不是文字的下标：不进 typing。
    assert.equal(beginText(text, {x: 200, y: 200}, 2, 5), text);
});

test('点选标注：自上而下先认描边、再认空心框内部', () => {
    let st = draw(setTool(selected(), 'shape'), {x: 120, y: 120}, {x: 380, y: 280});
    st = draw(setTool(st, 'arrow'), {x: 200, y: 200}, {x: 300, y: 260});
    assert.equal(shapeAtPoint(st, {x: 250, y: 230}), 1, '箭杆');
    assert.equal(shapeAtPoint(st, {x: 122, y: 200}), 0, '大矩形的框线');
    assert.equal(shapeAtPoint(st, {x: 350, y: 250}), 0, '大矩形内部（没有别的图形压着）');
    assert.equal(shapeAtPoint(st, {x: 50, y: 50}), -1, '选区外没有标注');
    assert.equal(shapeAtPoint(initialCaptureState(BOUNDS), {x: 250, y: 230}), -1);
});

test('选中并拖动标注：整体跟着指针走但不许拖出选区；真的动了才提交', () => {
    const base = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(selectShape(selected(), 0).selected, null, '没有那个下标就不选');
    assert.equal(selectedShape(selected()), null);
    // 箭头的框外扩 = max(线宽, max(4 × 缩放比, 线宽 × 1.75)) = 7。
    assert.deepEqual(selectedBox(base), {x: 43, y: 43, w: 114, h: 114});
    assert.equal(selectedShape(base).type, 'arrow');
    const begun = beginShapeMove(base, {x: 200, y: 200});
    assert.equal(begun.phase, 'shapemove');
    const still = endShapeMove(begun);
    assert.equal(still.past.length, 2);
    assert.equal(still.selected, 0);
    const moved = endShapeMove(updateShapeMove(begun, {x: 60, y: 110}));
    assert.equal(moved.phase, 'selected');
    assert.equal(shapeAt(moved).x1, 7);
    assert.equal(shapeAt(moved).y1, 7, '框贴到选区上边就停');
    assert.equal(moved.past.length, 3);
    assert.equal(moved.selected, 0, '拖完还选着它');
    // 往外拖：钳在选区边上（箭头框比选区还高时纵向不动）。
    const far = selectedBox(updateShapeMove(begun, {x: 500, y: 900}));
    assert.equal(far && far.x + far.w, 300);
    assert.ok(far !== null && far.y >= 0 && far.y + far.h <= 200);
    // 没有选中的标注时不进 shapemove。
    assert.equal(beginShapeMove(selected(), {x: 200, y: 200}).phase, 'selected');
});

test('缩放选中的标注：拖选框手柄，图形等比摆进新选框；缩太小不生效；不出选区', () => {
    const base = draw(setTool(selected(), 'shape'), {x: 150, y: 150}, {x: 250, y: 250});
    const begun = beginShapeResize(base, 'se', {x: 256, y: 256}, 1);
    assert.equal(begun.phase, 'shaperesize');
    assert.equal(updateShapeResize(begun, {x: 146, y: 146}), begun, '缩到最小尺寸以内不生效');
    // 选框（矩形向外各扩 6：选区坐标 (44,44) 112×112）长到 212：矩形跟着选框等比放大。
    const grown = endShapeResize(updateShapeResize(begun, {x: 356, y: 356}));
    assert.equal(grown.phase, 'selected');
    // 选区只有 200 高：选框的底边裁在选区底边（高度 156），宽度照常。
    assert.deepEqual([shapeAt(grown).x, shapeAt(grown).y, shapeAt(grown).w, shapeAt(grown).h], [44, 44, 212, 156]);
    assert.equal(grown.past.length, 3);
    assert.equal(endShapeResize(begun).past.length, 2);
    // 往外拖：被拖的右下角停在选区的右下角（左上角不动）。
    const full = shapeAt(updateShapeResize(beginShapeResize(base, 'se', {x: 256, y: 256}, 1), {x: 900, y: 900}));
    assert.deepEqual([full.x, full.y, full.w, full.h], [44, 44, 256, 156]);
    assert.equal(MIN_SHAPE, 4);
});

test('删除与微移选中标注：Delete 去掉它；方向键一步 1 像素（到边上被钳住）', () => {
    const base = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    const nudged = nudgeSelectedShape(base, 5, -3);
    assert.equal(nudged.past.length, 3);
    assert.equal(shapeAt(nudged).x1, 55);
    assert.equal(shapeAt(nudged).y1, 47);
    const edge = selectedBox(nudgeSelectedShape(base, -999, 0));
    assert.ok(edge !== null && edge.x >= 0);
    assert.equal(nudgeSelectedShape(selected(), 3, 3).past.length, 1, '没有选中的标注时什么都不发生');
    const removed = deleteSelectedShape(base);
    assert.equal(removed.shapes.length, 0);
    assert.equal(removed.selected, null);
    assert.equal(removed.past.length, 3);
    assert.equal(undo(removed).shapes.length, 1);
    const plainDelete = selected();
    assert.equal(deleteSelectedShape(plainDelete), plainDelete);
});

test('起一笔新的会取消上一个选中标注（它的样式改动先落成一步历史）', () => {
    const arrow = setColor(draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250}), '#0A84FF');
    assert.equal((arrow.styleFrom as unknown as AnyShape).type, 'arrow');
    // 画的过程中选中态先留着（半途取消要原样回来）：这一笔成形才换成它，被丢弃则清空。
    const begun = beginDraw(setTool(arrow, 'pen'), {x: 160, y: 160});
    assert.equal(begun.styleFrom, null);
    assert.equal(begun.past.length, 3);
    const next = endDraw(updateDraw(begun, {x: 200, y: 200}));
    assert.equal(next.selected, 1);
    const discarded = draw(setTool(arrow, 'shape'), {x: 160, y: 160}, {x: 160, y: 160});
    assert.equal(discarded.selected, null);
});

test('导出计划：只有选区落定时给出选区拷贝与标注；操作进行中不给', () => {
    const st = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    const plan = exportSelection(st);
    assert.ok(plan);
    assert.deepEqual(plan.selection, {x: 100, y: 100, w: 300, h: 200});
    assert.equal(plan.shapes, st.shapes);
    assert.notEqual(plan.selection, st.selection, '选区给拷贝：历史快照与它共用同一个对象');
    assert.equal(exportSelection(beginMove(st, {x: 200, y: 200})), null);
    assert.equal(exportSelection(initialCaptureState(BOUNDS)), null);
});

test('转移不改入参，且每一步都返回新对象', () => {
    const a = selected();
    const snapshot = JSON.stringify(a);
    const b = setTool(a, 'shape');
    const c = beginDraw(b, {x: 150, y: 150});
    const d = updateDraw(c, {x: 250, y: 250});
    const e = endDraw(d);
    const f = setColor(e, '#FFFFFF');
    const g = updateShapeMove(beginShapeMove(selectShape(f, 0), {x: 200, y: 200}), {x: 210, y: 205});
    const h = endShapeMove(g);
    const i = undo(undo(undo(h)));
    for (const st of [a, b, c, d, e, f, g, h, i]) assert.equal(JSON.stringify(a), snapshot);
    assert.equal(new Set([a, b, c, d, e, f, g, h, i]).size, 9);
});

// ── 序号标 / 橡皮擦 / 线型 / 双头箭头 / 荧光笔 / 文字底色 / 键盘微调（2026-12 扩展） ──

test('序号标：点一下落一个，编号是现有最大编号加一；删掉中间一个不重排；复制出的副本用下一个编号', () => {
    assert.equal(TOOL_KEYS.n, 'marker');
    assert.equal(TOOL_KEYS.e, 'eraser');
    const base = setTool(selected(), 'marker');
    const first = endDraw(beginDraw(base, {x: 150, y: 150}));
    assert.equal(first.phase, 'selected');
    assert.equal(first.selected, 0, '落下的序号标成为选中标注');
    assert.deepEqual(shapeAt(first), {type: 'marker', x: 50, y: 50, n: 1, color: DEFAULT_COLOR, size: DEFAULT_MARKER_CSS});
    const second = endDraw(beginDraw(first, {x: 250, y: 150}));
    const third = endDraw(beginDraw(second, {x: 250, y: 250}));
    assert.deepEqual(third.shapes.map((s) => (s as unknown as AnyShape).n), [1, 2, 3]);
    assert.equal(third.past.length, 4);
    const removed = deleteSelectedShape(selectShape(third, 1));
    assert.deepEqual(removed.shapes.map((s) => (s as unknown as AnyShape).n), [1, 3]);
    assert.equal(nextMarkerNumber(removed.shapes), 4, '最大编号是 3：下一个是 4');
    const again = endDraw(beginDraw(removed, {x: 150, y: 250}));
    assert.equal((shapeAt(again, 2) as AnyShape).n, 4);
    const copy = duplicateSelectedShape(selectShape(again, 0));
    assert.deepEqual(shapeAt(copy, 3), {type: 'marker', x: 60, y: 60, n: 5, color: DEFAULT_COLOR, size: DEFAULT_MARKER_CSS});
    assert.equal(copy.selected, 3, '副本成为选中标注');
    assert.equal(copy.past.length, 7);
    assert.equal(undo(copy).shapes.length, 3, '撤销一步去掉副本');
    const begunMarker = beginDraw(base, {x: 150, y: 150});
    assert.equal(updateDraw(begunMarker, {x: 260, y: 160}).draft, begunMarker.draft, '拖动不改变落下的序号标');
});

test('橡皮擦：按下处压着的标注立刻删掉，拖过去接着删，整次拖动只算一步历史；没删到不入历史', () => {
    const arrow = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 150});
    const box = draw(setTool(arrow, 'shape'), {x: 150, y: 200}, {x: 350, y: 280});
    assert.equal(box.shapes.length, 2);
    const eraser = setTool(box, 'eraser');
    const begun = beginErase(eraser, {x: 200, y: 150});
    assert.equal(begun.phase, 'erasing');
    assert.equal(begun.shapes.length, 1, '箭杆压着的那一下就删');
    assert.equal(begun.shapes[0].type, 'rect');
    assert.equal(begun.selected, null, '换成橡皮擦时上一个标注的选框已收起（换工具就收）');
    assert.equal(gestureInProgress(begun), true);
    assert.equal(exportSelection(begun), null, '擦除进行中不导出');
    const moved = updateErase(begun, {x: 200, y: 202});
    assert.equal(moved.shapes.length, 0, '拖到矩形框线上：也删');
    assert.equal(updateErase(moved, {x: 260, y: 240}), moved, '没有标注可删：原对象');
    const done = endErase(moved);
    assert.equal(done.phase, 'selected');
    assert.equal(done.eraseFrom, null);
    assert.equal(done.past.length, eraser.past.length + 1, '两次删除合成一步历史');
    assert.deepEqual(undo(done).shapes, box.shapes, '撤销一步就全回来');
    const miss = endErase(updateErase(beginErase(eraser, {x: 320, y: 130}), {x: 330, y: 130}));
    assert.equal(miss.phase, 'selected');
    assert.equal(miss.past.length, eraser.past.length, '空划不入历史');
    assert.equal(miss.shapes, eraser.shapes);
    const cancelled = cancelOperation(begun);
    assert.equal(cancelled.phase, 'selected');
    assert.equal(cancelled.shapes, eraser.shapes, '半途取消：还原');
    assert.equal(cancelled.past.length, eraser.past.length);
    assert.equal(beginErase(setTool(box, 'move'), {x: 200, y: 150}).phase, 'selected', '别的工具不起擦除');
    // 删掉排在选中标注前面的那个：选中的下标前移
    const sel = selectShape(eraser, 1);
    const erased = beginErase(sel, {x: 200, y: 150});
    assert.equal(erased.selected, 0);
    assert.equal(erased.shapes[0].type, 'rect');
});

test('线型 / 双头箭头 / 画笔档位 / 荧光笔笔宽 / 文字底色 / 序号大小：既更新工具档位，也改在选中的同类标注上', () => {
    const dashed = setLineStyle(selected(), 'dash');
    assert.equal(dashed.lineStyle, 'dash');
    const rect = endDraw(updateDraw(beginDraw(setTool(dashed, 'shape'), {x: 150, y: 150}), {x: 250, y: 250}));
    assert.equal(shapeAt(rect).dash, true, '新的一笔带上线型');
    const solid = setLineStyle(rect, 'solid');
    assert.equal('dash' in shapeAt(solid), false, '选中的那一笔跟着改回实线');
    assert.equal(solid.lineStyle, 'solid');
    assert.ok(solid.styleFrom, '改在选中标注上的样式先记着，下一次操作时落成一步历史');
    assert.equal(setLineStyle(solid, 'solid'), solid, '没变：原对象');

    const both = setArrowHeads(setTool(solid, 'arrow'), 'double');
    assert.equal(both.arrowHeads, 'double');
    const arrow = endDraw(updateDraw(beginDraw(both, {x: 150, y: 150}), {x: 250, y: 150}));
    assert.equal((shapeAt(arrow, 1) as AnyShape).heads, 'double');
    assert.equal((shapeAt(setArrowHeads(arrow, 'single'), 1) as AnyShape).heads, undefined);

    const hl = setPenKind(setTool(arrow, 'pen'), 'highlighter');
    assert.equal(hl.penKind, 'highlighter');
    const stroke = endDraw(updateDraw(beginDraw(hl, {x: 150, y: 150}), {x: 250, y: 150}));
    assert.deepEqual(shapeAt(stroke, 2), {type: 'pen', points: [50, 50, 150, 50], color: DEFAULT_COLOR, width: DEFAULT_HIGHLIGHT_CSS, highlight: true});
    assert.equal(shapeAt(setHighlightCss(stroke, 30), 2).width, 30, '笔宽改在选中的荧光笔笔迹上');
    assert.equal(setHighlightCss(stroke, 999).highlightCss, HIGHLIGHT_RANGE.max);
    const plain = endDraw(updateDraw(beginDraw(setPenKind(stroke, 'pen'), {x: 150, y: 160}), {x: 250, y: 160}));
    assert.equal('highlight' in shapeAt(plain, 3), false, '切回画笔：下一笔是普通笔迹');
    assert.equal(shapeAt(plain, 3).width, DEFAULT_STROKE_CSS);

    const typing = beginText(setTool(plain, 'text'), {x: 150, y: 150});
    const text = endText(updateText(typing, '第一行\n第二行\n'));
    assert.equal('bg' in shapeAt(text, 4), false);
    assert.equal((shapeAt(text, 4) as AnyShape).text, '第一行\n第二行\n', '换行原样保留，绘制时按行画');
    assert.equal(shapeAt(setTextBg(text, true), 4).bg, true);
    assert.equal('bg' in shapeAt(setTextBg(text, true), 0), false, '只改文字，不动别的标注');
    assert.equal('bg' in shapeAt(setTextBg(setTextBg(text, true), false), 4), false);
    assert.equal(endText(updateText(typing, '\n  \n')).shapes.length, 4, '只有空白与换行：丢弃');

    const marker = endDraw(beginDraw(setTool(text, 'marker'), {x: 150, y: 150}));
    assert.equal(shapeAt(marker, 5).size, DEFAULT_MARKER_CSS);
    assert.equal(shapeAt(setMarkerCss(marker, 40), 5).size, 40);
    assert.equal(setMarkerCss(marker, 1).markerCss, MARKER_RANGE.min);

    assert.equal(setLineStyle(beginMove(selected(), {x: 0, y: 0}), 'dash').lineStyle, 'solid', '手势进行中不改档位');
    assert.equal(setPenKind(beginMove(selected(), {x: 0, y: 0}), 'highlighter').penKind, 'pen');
});

test('复制标注：副本错开 10 像素落在旁边；右侧出界就往左错开', () => {
    const st = draw(setTool(selected(), 'arrow'), {x: 350, y: 150}, {x: 390, y: 150});
    const copy = duplicateSelectedShape(st);
    assert.equal(copy.shapes.length, 2);
    assert.deepEqual(shapeAt(copy, 1), {...shapeAt(st), x1: 240, y1: 60, x2: 280, y2: 60}, '右边放不下：往左错开；下边放得下：往下错开');
    assert.equal(copy.selected, 1);
    assert.equal(copy.past.length, st.past.length + 1);
    const none = selectShape(st, null);
    assert.equal(duplicateSelectedShape(none), none, '没有选中的标注：原对象');
});

test('键盘微调选区：方向键整体挪动（标注跟着走），Alt + 方向键改尺寸保留标注', () => {
    const st = draw(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    const moved = nudgeSelection(st, 10, -5);
    assert.deepEqual(moved.selection, {x: 110, y: 95, w: 300, h: 200});
    assert.deepEqual(shapeAt(moved), shapeAt(st), '标注在选区坐标系里：原样不动');
    assert.equal(moved.past.length, st.past.length + 1);
    assert.equal(nudgeSelection(st, 0, 0).past.length, st.past.length, '没动不入历史');
    assert.deepEqual(nudgeSelection(st, -9999, 0).selection, {x: 0, y: 100, w: 300, h: 200}, '钳在屏内');
    const grown = resizeSelectionBy(st, 20, -10);
    assert.deepEqual(grown.selection, {x: 100, y: 100, w: 320, h: 190}, '左上角不动');
    assert.deepEqual(grown.shapes, st.shapes, '尺寸变化不会丢失标注');
    assert.deepEqual(undo(grown).shapes, st.shapes, '可撤销');
    assert.equal(resizeSelectionBy(st, 0, 0).past.length, st.past.length);
});

test('文字底色：开着时新落的文字带底色块；关着时不写 bg（默认形状与升级前逐字段一致）', () => {
    const on = setTextBg(setTool(selected(), 'text'), true);
    assert.equal(on.textBg, true);
    const draft = beginText(on, {x: 150, y: 150}).draft;
    assert.deepEqual(draft, {type: 'text', x: 50, y: 50, text: '', color: on.color, size: DEFAULT_FONT_CSS, bg: true});
    const off = beginText(setTool(selected(), 'text'), {x: 150, y: 150}).draft;
    assert.equal(off && 'bg' in off, false, '底色关着：草稿上没有 bg 字段');
    // 改已有的一段文字：沿用它自己的底色，不看工具档位。
    const committed = endText(updateText(beginText(on, {x: 150, y: 150}), '带底色'));
    const editing = beginText(setTool(selectShape(committed, null), 'move'), {x: 52, y: 52}, 1, 0);
    assert.equal(editing.draft && editing.draft.type === 'text' && editing.draft.bg, true);
});

test('输入中挪动文字草稿：选区坐标、取整、钳在选区里；没动返回原对象，不在 typing 时原样返回', () => {
    const typing = beginText(setTool(selected(), 'text'), {x: 150, y: 150});
    const at = (st: CaptureState) => (st.draft && st.draft.type === 'text' ? {x: st.draft.x, y: st.draft.y} : null);
    assert.deepEqual(at(typing), {x: 50, y: 50});
    assert.deepEqual(at(moveTextDraft(typing, 10.4, 20.6)), {x: 10, y: 21});
    assert.deepEqual(at(moveTextDraft(typing, -50, 9999)), {x: 0, y: 200}, '钳在选区（300×200）里');
    assert.deepEqual(at(moveTextDraft(typing, 9999, -1)), {x: 300, y: 0});
    assert.equal(moveTextDraft(typing, 50, 50), typing, '没动：原对象');
    assert.equal(moveTextDraft(typing, 50.4, 49.6), typing, '取整后没变：原对象');
    const same = selected();
    assert.equal(moveTextDraft(same, 1, 1), same, '不在 typing：原样返回');
    // 不入历史。
    assert.deepEqual(moveTextDraft(typing, 10, 10).past, typing.past);
});
