// capture-state.test.ts：截图遮罩状态机的转移与历史（node:test，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    type CaptureState, HISTORY_LIMIT, TOOLS, TOOL_KEYS,
    adoptRegion, beginDraw, beginMove, beginResize, beginSelection, beginText, canRedo, canUndo, cancelOperation,
    endDraw, endMove, endResize, endSelection, endText, exportSelection, gestureInProgress, initialCaptureState, redo,
    setColor, setSizePreset, setStrokeCss, setTool, sizePresetIndex, undo, updateDraw, updateMove, updateResize,
    updateSelection, updateText,
} from '../../src/capture/capture-state.ts';
import {CAPTURE_SIZE_PRESETS, DEFAULT_COLOR} from '../../src/capture/capture-shapes.ts';

const BOUNDS = {w: 800, h: 600};

/** 拖出一个选区：从 a 按下拖到 b 再松开（松手位置就是 b）。 */
function dragSelect(st: CaptureState, a: {x: number; y: number}, b: {x: number; y: number}): CaptureState {
	return endSelection(updateSelection(beginSelection(st, a), b), b);
}

/** 拖出 100,100 → 300,200 的选区（200×100）。 */
function selected(): CaptureState {
    return dragSelect(initialCaptureState(BOUNDS), {x: 100, y: 100}, {x: 300, y: 200});
}

test('初始：idle、默认移动工具、没有可导出的选区', () => {
    const st = initialCaptureState(BOUNDS);
    assert.equal(st.phase, 'idle');
    assert.equal(st.selection, null);
    assert.equal(st.tool, 'move');
    assert.equal(exportSelection(st), null);
    assert.equal(canUndo(st), false);
    assert.equal(canRedo(st), false);
});

test('拖选：成立进 selected 并把拖选前入历史；点击回到原样且不入历史', () => {
    const st = selected();
    assert.equal(st.phase, 'selected');
    assert.deepEqual(st.selection, {x: 100, y: 100, w: 200, h: 100});
    assert.equal(st.past.length, 1, '拖选前的快照入历史');
    assert.deepEqual(st.past[0], {selection: null, shapes: []});

    const idle = initialCaptureState(BOUNDS);
    const click = dragSelect(idle, {x: 50, y: 50}, {x: 51, y: 51});
    assert.equal(click.phase, 'idle');
    assert.equal(click.selection, null);
    assert.equal(click.past.length, 0, '太小的拖选不算一步');
    // 起点终点互换也是同一个选区
    assert.deepEqual(dragSelect(idle, {x: 300, y: 200}, {x: 100, y: 100}).selection, {x: 100, y: 100, w: 200, h: 100});
});

test('拖选出屏：选区被钳在本屏内', () => {
    const st = dragSelect(initialCaptureState(BOUNDS), {x: 700, y: 550}, {x: 5000, y: 5000});
    assert.deepEqual(st.selection, {x: 700, y: 550, w: 100, h: 50});
    const st2 = dragSelect(initialCaptureState(BOUNDS), {x: 5000, y: 5000}, {x: 100, y: 100});
    assert.deepEqual(st2.selection, {x: 100, y: 100, w: 700, h: 500});
});

test('已有选区时在选区外重选：旧选区与标注先收起，新选区不成立则还原', () => {
    const withRect = endDraw(updateDraw(beginDraw(setTool(selected(), 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    assert.equal(withRect.shapes.length, 1);
    // 新拖选太小：回到拖选前的选区与标注，历史不多不少
    const aborted = dragSelect(withRect, {x: 600, y: 400}, {x: 601, y: 401});
    assert.equal(aborted.phase, 'selected');
    assert.deepEqual(aborted.selection, withRect.selection);
    assert.equal(aborted.shapes.length, 1);
    assert.equal(aborted.past.length, withRect.past.length);
    // 新拖选成立：旧的那一份入历史，可撤销回去
    const replaced = dragSelect(withRect, {x: 400, y: 300}, {x: 600, y: 500});
    assert.deepEqual(replaced.selection, {x: 400, y: 300, w: 200, h: 200});
    assert.equal(replaced.shapes.length, 0);
    const back = undo(replaced);
    assert.deepEqual(back.selection, withRect.selection);
    assert.equal(back.shapes.length, 1);
});

test('单击选窗口：按下时光标停在识别到的窗口上，松手只是点击就选中它', () => {
	const idle = initialCaptureState(BOUNDS);
	const window = {x: 0, y: 0, w: 800, h: 40};
	// 松手时还在那个窗口上 → 选中（此前入口先清了识别区域再起拖选，这条分支永远走不到）
	const picked = endSelection(updateSelection(beginSelection(idle, {x: 12, y: 12}, window), {x: 13, y: 12}), {x: 13, y: 12});
	assert.equal(picked.phase, 'selected');
	assert.deepEqual(picked.selection, window);
	assert.equal(picked.past.length, 1, '选中窗口也是一步历史');
	assert.equal(picked.pressHover, null);
	// 落点不在那个窗口上 → 回到拖选前，不入历史
	const outside = endSelection(beginSelection(idle, {x: 12, y: 12}, window), {x: 600, y: 500});
	assert.equal(outside.phase, 'idle');
	assert.equal(outside.selection, null);
	assert.equal(outside.past.length, 0);
	// 已有选区时在选区外按下：不记识别区域，小拖选只还原、不会跳去别的窗口
	const base = selected();
	const redrag = endSelection(beginSelection(base, {x: 600, y: 400}, window), {x: 601, y: 401});
	assert.equal(redrag.phase, 'selected');
	assert.deepEqual(redrag.selection, base.selection);
	// 拖得够大就是普通拖选，识别区域不参与
	const dragged = endSelection(updateSelection(beginSelection(idle, {x: 12, y: 12}, window), {x: 300, y: 300}), {x: 300, y: 300});
	assert.deepEqual(dragged.selection, {x: 12, y: 12, w: 288, h: 288});
});

test('adoptRegion：直接采用识别到的区域；越出本屏的部分裁掉，没有可用面积按取消拖选处理', () => {
	const dragging = beginSelection(initialCaptureState(BOUNDS), {x: 12, y: 12});
	const st = adoptRegion(dragging, {x: -8, y: 0, w: 808, h: 40});
	assert.equal(st.phase, 'selected');
	assert.deepEqual(st.selection, {x: 0, y: 0, w: 800, h: 40}, '越出屏幕的部分被裁掉');
	assert.equal(st.past.length, 1);
	// 不在拖选阶段调用：原样返回
	assert.equal(adoptRegion(st, {x: 0, y: 0, w: 10, h: 10}), st);
	// 区域太小：回到拖选前
	const tiny = adoptRegion(beginSelection(initialCaptureState(BOUNDS), {x: 12, y: 12}), {x: 12, y: 12, w: 1, h: 1});
	assert.equal(tiny.phase, 'idle');
});

test('画矩形：坐标换到选区坐标系、出界被钳在选区内、零尺寸的一笔丢弃', () => {
    const base = setTool(selected(), 'rect');
    const drawing = beginDraw(base, {x: 150, y: 120}, 2);
    assert.equal(drawing.phase, 'drawing');
    assert.deepEqual(drawing.draft, {type: 'rect', x: 50, y: 20, w: 0, h: 0, color: DEFAULT_COLOR, width: 2});
    const moved = updateDraw(drawing, {x: 260, y: 180});
    assert.deepEqual(moved.draft, {type: 'rect', x: 50, y: 20, w: 110, h: 60, color: DEFAULT_COLOR, width: 2});
    const done = endDraw(moved);
    assert.equal(done.phase, 'selected');
    assert.equal(done.draft, null);
    assert.deepEqual(done.shapes, [{type: 'rect', x: 50, y: 20, w: 110, h: 60, color: DEFAULT_COLOR, width: 2}]);
    assert.equal(done.past.length, base.past.length + 1, '画完一笔入历史');

    // 拖到选区外：钳在选区边界
    const outside = updateDraw(beginDraw(base, {x: 150, y: 120}, 2), {x: 900, y: 900});
    assert.deepEqual(outside.draft, {type: 'rect', x: 50, y: 20, w: 150, h: 80, color: DEFAULT_COLOR, width: 2});
    // 没动：零尺寸的矩形不提交、不入历史
    const still = endDraw(beginDraw(base, {x: 150, y: 120}, 2));
    assert.equal(still.shapes.length, 0);
    assert.equal(still.past.length, base.past.length);
});

test('画箭头与画笔：画笔离得太近的点不记，单击画成一个点', () => {
    const arrow = endDraw(updateDraw(beginDraw(setTool(selected(), 'arrow'), {x: 120, y: 120}, 3), {x: 220, y: 170}));
    assert.deepEqual(arrow.shapes, [{type: 'arrow', x1: 20, y1: 20, x2: 120, y2: 70, color: DEFAULT_COLOR, width: 3}]);
    // 太短的箭头（不足 1 像素）不提交
    const short = endDraw(updateDraw(beginDraw(setTool(selected(), 'arrow'), {x: 120, y: 120}, 3), {x: 120, y: 120}));
    assert.equal(short.shapes.length, 0);

    const penTool = setTool(selected(), 'pen');
    let pen = beginDraw(penTool, {x: 110, y: 110}, 2);
    pen = updateDraw(pen, {x: 110.2, y: 110.2});
    assert.equal((pen.draft as {points: number[]}).points.length, 2, '与上一点重合不记');
    pen = updateDraw(pen, {x: 130, y: 140});
    pen = updateDraw(pen, {x: 170, y: 160});
    const drawn = endDraw(pen);
    assert.deepEqual(drawn.shapes, [{type: 'pen', points: [10, 10, 30, 40, 70, 60], color: DEFAULT_COLOR, width: 2}]);
    // 单点画笔：点算一笔
    const dot = endDraw(beginDraw(penTool, {x: 110, y: 110}, 2));
    assert.deepEqual(dot.shapes, [{type: 'pen', points: [10, 10], color: DEFAULT_COLOR, width: 2}]);
});

test('移动工具下在选区内按下是移动选区，不是画', () => {
    assert.equal(beginDraw(selected(), {x: 150, y: 120}, 2).phase, 'selected');
    // 选区没落定时不能落笔
    assert.equal(beginDraw(beginSelection(initialCaptureState(BOUNDS), {x: 10, y: 10}), {x: 150, y: 120}, 2).phase, 'dragging');
});

test('调整尺寸：尺寸变了才提交并清空标注，可撤销；没变则什么都不发生', () => {
    const base = endDraw(updateDraw(beginDraw(setTool(selected(), 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    const resized = endResize(updateResize(beginResize(base, 'se', {x: 300, y: 200}), {x: 400, y: 260}));
    assert.equal(resized.phase, 'selected');
    assert.deepEqual(resized.selection, {x: 100, y: 100, w: 300, h: 160});
    assert.equal(resized.shapes.length, 0, '标注锚在选区坐标系上，尺寸一变就清空');
    assert.equal(resized.past.length, base.past.length + 1);
    const restored = undo(resized);
    assert.deepEqual(restored.selection, base.selection);
    assert.equal(restored.shapes.length, 1);

    const noop = endResize(beginResize(base, 'nw', {x: 100, y: 100}));
    assert.equal(noop.shapes.length, 1);
    assert.equal(noop.past.length, base.past.length);
    // 拖出屏：钳在本屏内
    const clamped = updateResize(beginResize(base, 'se', {x: 300, y: 200}), {x: 5000, y: 5000});
    assert.deepEqual(clamped.selection, {x: 100, y: 100, w: 700, h: 500});
    // 拖过对边：翻转成新的选区
    const flipped = updateResize(beginResize(base, 'w', {x: 100, y: 150}), {x: 400, y: 150});
    assert.deepEqual(flipped.selection, {x: 300, y: 100, w: 100, h: 100});
    // 缩得比 MIN_SELECTION 还小：还原到调整前、不入历史，标注也还在（肉眼看不见的选区没有意义）
    const tiny = endResize(updateResize(beginResize(base, 'se', {x: 300, y: 200}), {x: 102, y: 101}));
    assert.equal(tiny.phase, 'selected');
    assert.deepEqual(tiny.selection, base.selection);
    assert.equal(tiny.past.length, base.past.length);
    assert.equal(tiny.shapes.length, 1);
    // 缩到刚好是最小尺寸：成立
    const minimal = endResize(updateResize(beginResize(base, 'se', {x: 300, y: 200}), {x: 103, y: 103}));
    assert.deepEqual(minimal.selection, {x: 100, y: 100, w: 3, h: 3});
});

test('半途取消：拖选 / 画 / 缩放 / 移动都还原到这次操作之前，不入历史', () => {
    const idle = initialCaptureState(BOUNDS);
    assert.equal(cancelOperation(idle), idle, '没有进行中的操作原样返回');
    assert.equal(gestureInProgress(idle), false);
    // 拖选中途（指针捕获丢失 / pointercancel）：回到拖选前
    const dragging = updateSelection(beginSelection(idle, {x: 10, y: 10}), {x: 200, y: 200});
    assert.equal(gestureInProgress(dragging), true);
    const cancelledDrag = cancelOperation(dragging);
    assert.equal(cancelledDrag.phase, 'idle');
    assert.equal(cancelledDrag.selection, null);
    assert.equal(cancelledDrag.past.length, 0);
    // 有选区时重选的拖选中途：旧选区与标注回来
    const base = endDraw(updateDraw(beginDraw(setTool(selected(), 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    const redrag = updateSelection(beginSelection(base, {x: 500, y: 400}), {x: 600, y: 500});
    assert.deepEqual(cancelOperation(redrag).shapes, base.shapes);
    // 画笔中途：丢掉这一笔
    const drawing = updateDraw(beginDraw(setTool(base, 'rect'), {x: 150, y: 120}, 2), {x: 200, y: 160});
    const cancelledDraw = cancelOperation(drawing);
    assert.equal(cancelledDraw.phase, 'selected');
    assert.equal(cancelledDraw.draft, null);
    assert.deepEqual(cancelledDraw.shapes, base.shapes);
    assert.equal(cancelledDraw.past.length, base.past.length);
    // 缩放 / 移动中途：选区回到原位
    const resizing = updateResize(beginResize(base, 'se', {x: 300, y: 200}), {x: 400, y: 260});
    const moving = updateMove(beginMove(base, {x: 200, y: 150}), {x: 100, y: 100});
    assert.deepEqual(cancelOperation(resizing).selection, base.selection);
    assert.deepEqual(cancelOperation(moving).selection, base.selection);
    assert.equal(cancelOperation(moving).phase, 'selected');
    for (const st of [drawing, resizing, moving]) assert.equal(gestureInProgress(st), true);
});

test('移动选区：位置变了才提交；标注跟着走（坐标系不变，所以原样保留）', () => {
    const base = endDraw(updateDraw(beginDraw(setTool(selected(), 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    const moving = beginMove(base, {x: 200, y: 150});
    assert.equal(moving.phase, 'moving');
    const moved = endMove(updateMove(moving, {x: 180, y: 130}));
    assert.equal(moved.phase, 'selected');
    assert.deepEqual(moved.selection, {x: 80, y: 80, w: 200, h: 100});
    assert.equal(moved.shapes, base.shapes, '标注对象原样保留');
    assert.equal(moved.past.length, base.past.length + 1);
    assert.deepEqual(undo(moved).selection, base.selection);

    const noop = endMove(updateMove(beginMove(base, {x: 200, y: 150}), {x: 200, y: 150}));
    assert.equal(noop.past.length, base.past.length);
    // 拖出屏：钳在本屏内，尺寸不变
    const clamped = endMove(updateMove(beginMove(base, {x: 200, y: 150}), {x: -500, y: -500}));
    assert.deepEqual(clamped.selection, {x: 0, y: 0, w: 200, h: 100});
});

test('撤销 / 重做：只操作已提交的步骤；新提交清空重做栈；一路撤到底回到没选区', () => {
    const base = selected();
    const drawn = endDraw(updateDraw(beginDraw(setTool(base, 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    assert.equal(canUndo(drawn), true);
    const undone = undo(drawn);
    assert.equal(undone.shapes.length, 0);
    assert.deepEqual(undone.selection, drawn.selection, '撤销一笔不清选区');
    assert.equal(canRedo(undone), true);
    assert.equal(redo(undone).shapes.length, 1);

    const afterNew = endDraw(updateDraw(beginDraw(undo(drawn), {x: 150, y: 120}, 2), {x: 200, y: 200}));
    assert.equal(canRedo(afterNew), false, '新的一笔让重做栈失效');
    assert.equal(afterNew.shapes.length, 1);

    const noSelection = undo(undo(afterNew));
    assert.equal(noSelection.phase, 'idle');
    assert.equal(noSelection.selection, null);
    assert.equal(canUndo(noSelection), false);
    assert.equal(undo(noSelection), noSelection, '没步可撤时原样返回');
    assert.equal(redo(noSelection).phase, 'selected');
    // 操作进行中不动历史
    assert.equal(canUndo(beginDraw(setTool(base, 'rect'), {x: 150, y: 120}, 2)), false);
});

test('历史长度封顶：超出的旧步骤被丢掉，标注本身都在', () => {
    let st = selected();
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) {
        st = endDraw(updateDraw(beginDraw(setTool(st, 'rect'), {x: 150, y: 120}, 2), {x: 160 + (i % 50), y: 180}));
    }
    assert.equal(st.shapes.length, HISTORY_LIMIT + 5);
    assert.equal(st.past.length, HISTORY_LIMIT);
});

test('工具与外观：单键映射齐全，操作进行中不能换工具', () => {
    assert.deepEqual(TOOLS, ['move', 'rect', 'ellipse', 'arrow', 'pen', 'text', 'mosaic']);
    assert.deepEqual(TOOL_KEYS, {v: 'move', r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen', t: 'text', m: 'mosaic'});
    for (const tool of TOOLS) assert.equal(setTool(initialCaptureState(BOUNDS), tool).tool, tool);
    assert.equal(setTool(selected(), 'pen').tool, 'pen');
    assert.equal(setTool(selected(), 'text').tool, 'text');
    assert.equal(setTool(selected(), 'mosaic').tool, 'mosaic');
    const moving = beginMove(selected(), {x: 150, y: 150});
    assert.equal(setTool(moving, 'pen').tool, 'move');
    const painted = setColor(setStrokeCss(selected(), 4), '#00FF00');
    assert.equal(painted.color, '#00FF00');
    assert.equal(painted.strokeCss, 4);
    const drawn = endDraw(beginDraw(setTool(painted, 'pen'), {x: 150, y: 120}, painted.strokeCss * 2));
    assert.deepEqual(drawn.shapes[0], {type: 'pen', points: [50, 20], color: '#00FF00', width: 8});
});

test('粗细 / 字号 / 马赛克档位一起切换，默认档与旧默认一致', () => {
    const st = initialCaptureState(BOUNDS);
    assert.equal(st.strokeCss, 2);
    assert.equal(st.fontSizeCss, CAPTURE_SIZE_PRESETS[0].fontCss);
    assert.equal(st.mosaicCss, CAPTURE_SIZE_PRESETS[0].mosaicCss);
    assert.equal(sizePresetIndex(st), 0);
    const big = setSizePreset(st, 2);
    assert.equal(big.strokeCss, CAPTURE_SIZE_PRESETS[2].strokeCss);
    assert.equal(big.fontSizeCss, CAPTURE_SIZE_PRESETS[2].fontCss);
    assert.equal(big.mosaicCss, CAPTURE_SIZE_PRESETS[2].mosaicCss);
    assert.equal(sizePresetIndex(big), 2);
    // 越界档位回落第一档
    assert.deepEqual(
        {strokeCss: setSizePreset(st, 99).strokeCss, font: setSizePreset(st, 99).fontSizeCss},
        {strokeCss: CAPTURE_SIZE_PRESETS[0].strokeCss, font: CAPTURE_SIZE_PRESETS[0].fontCss},
    );
});

test('椭圆与马赛克：按外接框成形，马赛克块大小按 DPR 换算', () => {
    const ellipse = endDraw(updateDraw(beginDraw(setTool(selected(), 'ellipse'), {x: 150, y: 120}, 4), {x: 250, y: 180}));
    assert.deepEqual(ellipse.shapes, [{type: 'ellipse', x: 50, y: 20, w: 100, h: 60, color: DEFAULT_COLOR, width: 4}]);

    const mosaic = setTool(setSizePreset(selected(), 1), 'mosaic');
    const drawing = beginDraw(mosaic, {x: 150, y: 120}, 2, 2);
    assert.equal(drawing.phase, 'drawing');
    assert.deepEqual(drawing.draft, {type: 'mosaic', x: 50, y: 20, w: 0, h: 0, block: CAPTURE_SIZE_PRESETS[1].mosaicCss * 2});
    const moved = updateDraw(drawing, {x: 260, y: 180});
    assert.deepEqual(moved.draft, {type: 'mosaic', x: 50, y: 20, w: 110, h: 60, block: CAPTURE_SIZE_PRESETS[1].mosaicCss * 2});
    const done = endDraw(moved);
    assert.equal(done.shapes.length, 1);
    // 没拖开的马赛克不提交
    assert.equal(endDraw(beginDraw(mosaic, {x: 150, y: 120}, 2, 2)).shapes.length, 0);
});

test('文字标注：点击进入 typing，输入同步草稿；Enter 提交入历史，空白丢弃，可取消', () => {
    const base = setTool(setSizePreset(selected(), 1), 'text');
    const typing = beginText(base, {x: 160, y: 140}, 2);
    assert.equal(typing.phase, 'typing');
    assert.deepEqual(typing.draft, {
        type: 'text', x: 60, y: 40, text: '', color: DEFAULT_COLOR, size: CAPTURE_SIZE_PRESETS[1].fontCss * 2,
    });
    // 出界被钳在选区内
    assert.deepEqual(beginText(base, {x: 9999, y: 9999}, 2).draft, {
        type: 'text', x: 200, y: 100, text: '', color: DEFAULT_COLOR, size: CAPTURE_SIZE_PRESETS[1].fontCss * 2,
    });
    const typed = updateText(updateText(typing, '你'), '你好');
    assert.equal((typed.draft as {text: string}).text, '你好');
    const done = endText(typed);
    assert.equal(done.phase, 'selected');
    assert.equal(done.draft, null);
    assert.deepEqual(done.shapes, [{type: 'text', x: 60, y: 40, text: '你好', color: DEFAULT_COLOR, size: CAPTURE_SIZE_PRESETS[1].fontCss * 2}]);
    assert.equal(done.past.length, base.past.length + 1, '提交文字入历史');
    // 空白文字丢弃，不入历史
    const blank = endText(updateText(beginText(base, {x: 160, y: 140}, 2), '   '));
    assert.equal(blank.phase, 'selected');
    assert.equal(blank.shapes.length, 0);
    assert.equal(blank.past.length, base.past.length);
    // 取消（cancelOperation / 右键语义）回到选区态
    const cancelled = cancelOperation(typed);
    assert.equal(cancelled.phase, 'selected');
    assert.equal(cancelled.draft, null);
    assert.equal(cancelled.shapes.length, 0);
    // 非文字工具不能起文字草稿；文字工具不能走拖拽绘制
    assert.equal(beginText(setTool(selected(), 'pen'), {x: 160, y: 140}, 2).phase, 'selected');
    assert.equal(beginDraw(base, {x: 160, y: 140}, 2).phase, 'selected');
});

test('导出计划：只有选区落定时给出选区与标注；选区给拷贝', () => {
    const st = endDraw(updateDraw(beginDraw(setTool(selected(), 'rect'), {x: 150, y: 120}, 2), {x: 260, y: 180}));
    const plan = exportSelection(st);
    assert.deepEqual(plan, {selection: {x: 100, y: 100, w: 200, h: 100}, shapes: st.shapes});
    // 历史快照与当前选区共用同一个对象：导出计划给拷贝，调用方改了不会污染状态与历史
    assert.notEqual(plan.selection, st.selection);
    plan.selection.x = 999;
    assert.equal(st.selection.x, 100);
    assert.equal(exportSelection(beginSelection(st, {x: 400, y: 300})), null);
    assert.equal(exportSelection(beginDraw(st, {x: 150, y: 120}, 2)), null);
});

test('转移不改入参，且每一步都返回新对象', () => {
    const base = selected();
    const snapshot = JSON.stringify(base);
    const next = {
        draw: beginDraw(setTool(base, 'rect'), {x: 150, y: 120}, 2),
        undo: undo(base),
        redo: redo(undo(base)),
        move: beginMove(base, {x: 150, y: 150}),
        color: setColor(base, '#123456'),
    };
    for (const [name, st] of Object.entries(next)) {
        assert.notEqual(st, base, name + ' 应返回新对象');
    }
    assert.equal(JSON.stringify(base), snapshot);
});
