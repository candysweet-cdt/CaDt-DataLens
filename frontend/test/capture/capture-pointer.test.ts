// capture-pointer.test.ts：遮罩页指针手势的行为测试——喂坐标把「按下 → 拖动 → 松手」整条链走一遍
// （node:test，纯函数，不碰 DOM）。遮罩页只做坐标换算，行为都在这里钉住：
// 源码对账（capture-wiring.test.ts）钉不住「这段代码到底跑不跑得通」——选区里双击复制那条 bug
// （pointerdown.detail 恒为 0）就是对账全绿、行为从没成立过。
import test from 'node:test';
import assert from 'node:assert/strict';
import {dragTo, nudgeSelectionBy, pressAt, releaseAt, undoFirstPress} from '../../src/capture/gesture/capture-pointer.ts';
import {
    canUndo, cancelOperation, gestureInProgress, initialCaptureState, selectedShape, setPenKind, setTool, undo,
    type CaptureState,
} from '../../src/capture/capture-state.ts';

type P = {x: number; y: number};
const BOUNDS = {w: 800, h: 600};
const CTX = {scale: 1, hovered: null as P & {w: number; h: number} | null};

/** 拖出一个选区：从 a 按下拖到 b 再松开。 */
function dragSelect(st: CaptureState, a: P, b: P): CaptureState {
    return releaseAt(dragTo(pressAt(st, a, CTX).state, b), b);
}

/** 选区 (100,100)–(400,300)，已落定。 */
function selected(): CaptureState {
    return dragSelect(initialCaptureState(BOUNDS), {x: 100, y: 100}, {x: 400, y: 300});
}

/** 在选区里画一笔（从 a 拖到 b 再松开）。 */
function stroke(st: CaptureState, a: P, b: P): CaptureState {
    return releaseAt(dragTo(pressAt(st, a, CTX).state, b), b);
}

test('拖选：按下起拖、拖动改选区、松手成立并入历史；只是点击则回到没有选区', () => {
    const idle = initialCaptureState(BOUNDS);
    const down = pressAt(idle, {x: 100, y: 100}, CTX);
    assert.deepEqual([down.state.phase, down.claims, down.startTextEdit], ['dragging', true, false], '没有选区时起手要认领');
    const moved = dragTo(down.state, {x: 350, y: 280});
    assert.deepEqual(moved.selection, {x: 100, y: 100, w: 250, h: 180});
    const up = releaseAt(moved, {x: 350, y: 280});
    assert.equal(up.phase, 'selected');
    assert.equal(up.past.length, 1);
    // 几乎没拖：视为点击，回到 idle，不入历史。
    const clicked = releaseAt(dragTo(pressAt(idle, {x: 100, y: 100}, CTX).state, {x: 101, y: 100}), {x: 101, y: 100});
    assert.equal(clicked.phase, 'idle');
    assert.equal(clicked.past.length, 0);
    // 拖出屏幕：钳在屏内。
    const clamped = releaseAt(dragTo(pressAt(idle, {x: 100, y: 100}, CTX).state, {x: 5000, y: -50}), {x: 5000, y: -50});
    assert.deepEqual(clamped.selection, {x: 100, y: 0, w: 700, h: 100});
});

test('单击选窗口：按下时光标停在识别到的窗口上，松手只是点击就选中那块区域', () => {
    const window = {x: 40, y: 60, w: 300, h: 200};
    const down = pressAt(initialCaptureState(BOUNDS), {x: 150, y: 150}, {scale: 1, hovered: window});
    assert.equal(down.state.pressHover, window, '识别区域要交给状态机（清掉之前）');
    const up = releaseAt(down.state, {x: 151, y: 150});
    assert.equal(up.phase, 'selected');
    assert.deepEqual(up.selection, window);
    // 纯水平拖出一条线：没有面积，不算拖选；松手时又不在那块区域里，回到没有选区。
    const outside = releaseAt(dragTo(down.state, {x: 390, y: 150}), {x: 390, y: 150});
    assert.equal(outside.phase, 'idle');
});

test('已有选区时在选区外单击：清掉选区（连同标注），不用再认领，Ctrl+Z 能回来；恢复的上次选区同样适用', () => {
    const window = {x: 440, y: 340, w: 300, h: 220};
    const annotated = stroke(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    assert.equal(annotated.shapes.length, 1);
    const down = pressAt(annotated, {x: 500, y: 400}, {scale: 1, hovered: window});
    assert.equal(down.claims, false, '本页已经持有选区');
    const up = releaseAt(down.state, {x: 501, y: 400});
    // 2026-12-27 实机反馈：以前点一下是「换成识别到的那个窗口」，识别不到就像被忽略；现在一律清掉，回到可以重新选区。
    assert.equal(up.phase, 'idle');
    assert.equal(up.selection, null);
    assert.equal(up.shapes.length, 0);
    assert.equal(canUndo(up), true, '清之前的选区与标注入历史');
    const back = undo(up);
    assert.equal(back.phase, 'selected');
    assert.deepEqual(back.selection, selected().selection);
    assert.equal(back.shapes.length, 1, '撤销把标注也带回来');
    // 认不出窗口（指针下方没有别的程序的窗口）：同样是清掉，不留着旧选区装作没发生。
    const none = releaseAt(pressAt(annotated, {x: 500, y: 400}, CTX).state, {x: 500, y: 400});
    assert.equal(none.phase, 'idle');
    assert.equal(none.selection, null);
    // 拖出面积来就是普通的新选区（旧选区照样在历史里）。
    const dragged = releaseAt(dragTo(down.state, {x: 780, y: 580}), {x: 780, y: 580});
    assert.deepEqual(dragged.selection, {x: 500, y: 400, w: 280, h: 180});
    assert.deepEqual(undo(dragged).selection, selected().selection);
});

test('画矩形：按下起一笔、拖动成形、松手提交并选中；选择工具下同样的操作是移动选区', () => {
    const shape = setTool(selected(), 'shape');
    const down = pressAt(shape, {x: 150, y: 150}, CTX);
    assert.equal(down.state.phase, 'drawing');
    assert.equal(gestureInProgress(down.state), true);
    const up = releaseAt(dragTo(down.state, {x: 250, y: 220}), {x: 250, y: 220});
    assert.equal(up.phase, 'selected');
    const box = up.shapes[0] as Record<string, unknown>;
    assert.deepEqual(box, {type: 'rect', x: 50, y: 50, w: 100, h: 70, color: box.color, width: box.width, fill: false});
    assert.equal(up.selected, 0);
    assert.equal(up.past.length, 2);
    // 选择工具下在选区里拖：移动选区，标注跟着走。
    const moved = releaseAt(dragTo(pressAt(setTool(up, 'move'), {x: 120, y: 280}, CTX).state, {x: -50, y: 220}), {x: -50, y: 220});
    assert.equal(moved.phase, 'selected');
    assert.deepEqual(moved.selection, {x: 0, y: 40, w: 300, h: 200}, '整体挪了 (-170, -60)，左边钳在屏边');
    assert.equal(moved.shapes[0], up.shapes[0], '标注在选区坐标系里，不用改');
    // 选择工具下在没压着标注的地方只是点一下（没拖）：选区不动，取消选中。
    const tapped = releaseAt(pressAt(setTool(up, 'move'), {x: 120, y: 280}, CTX).state, {x: 120, y: 280});
    assert.equal(tapped.selection, up.selection);
    assert.equal(tapped.selected, null);
});

test('序号标：点一下落一个，自动递增；画笔点一下是一个点；荧光笔档位下落的是荧光笔迹', () => {
    const base = selected();
    const one = releaseAt(pressAt(setTool(base, 'marker'), {x: 150, y: 150}, CTX).state, {x: 150, y: 150});
    assert.deepEqual([one.shapes[0].type, (one.shapes[0] as {n: number}).n], ['marker', 1]);
    const two = releaseAt(pressAt(setTool(one, 'marker'), {x: 250, y: 150}, CTX).state, {x: 250, y: 150});
    assert.equal((two.shapes[1] as {n: number}).n, 2);
    const dot = releaseAt(pressAt(setTool(two, 'pen'), {x: 150, y: 250}, CTX).state, {x: 150, y: 250});
    const penDot = dot.shapes[2] as Record<string, unknown>;
    assert.deepEqual(penDot, {type: 'pen', points: [50, 150], color: penDot.color, width: penDot.width});
    const hl = releaseAt(pressAt(setPenKind(setTool(two, 'pen'), 'highlighter'), {x: 150, y: 250}, CTX).state, {x: 150, y: 250});
    assert.equal((hl.shapes[2] as {highlight?: boolean}).highlight, true);
});

test('橡皮擦：按在标注上就删、拖过去接着删，松手合成一步历史；空划不入历史；半途取消还原', () => {
    const arrow = stroke(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 150});
    const both = stroke(setTool(arrow, 'shape'), {x: 150, y: 200}, {x: 350, y: 280});
    const eraser = setTool(both, 'eraser');
    const down = pressAt(eraser, {x: 200, y: 150}, CTX);
    assert.equal(down.state.phase, 'erasing');
    assert.equal(down.state.shapes.length, 1, '箭杆上按下：箭头立刻没了');
    const swept = dragTo(down.state, {x: 200, y: 202});
    assert.equal(swept.shapes.length, 0, '拖到矩形框线上：矩形也没了');
    const up = releaseAt(swept, {x: 200, y: 202});
    assert.equal(up.phase, 'selected');
    assert.equal(up.past.length, eraser.past.length + 1, '两处删除合成一步历史');
    assert.deepEqual(undo(up).shapes, both.shapes);
    // 空划：不入历史。
    const miss = releaseAt(dragTo(pressAt(eraser, {x: 320, y: 130}, CTX).state, {x: 330, y: 130}), {x: 330, y: 130});
    assert.equal(miss.past.length, eraser.past.length);
    // 半途取消：还原到按下之前。
    assert.equal(cancelOperation(down.state).shapes, both.shapes);
    // 选区外面按下：不是擦除，是另起拖选。
    const outside = pressAt(eraser, {x: 50, y: 50}, CTX);
    assert.equal(outside.state.phase, 'dragging');
});

test('画笔和荧光笔在上一笔的端点、线身和选框处均能接笔，换到选择工具仍可拖动', () => {
    for (const kind of ['pen', 'highlighter'] as const) {
        const base = setPenKind(setTool(selected(), 'pen'), kind);
        const first = stroke(base, {x: 150, y: 150}, {x: 250, y: 150});
        for (const x of [150, 200, 250]) {
            const down = pressAt(first, {x, y: 150}, CTX).state;
            assert.equal(down.phase, 'drawing');
            const end = {x: 290, y: 260};
            const next = releaseAt(dragTo(down, end, 1, false, [{x: 290, y: 150}]), end);
            assert.equal(next.shapes[0], first.shapes[0]);
            assert.equal(next.shapes.length, 2);
            assert.deepEqual(undo(next).shapes, first.shapes);
            assert.deepEqual(cancelOperation(down).shapes, first.shapes);
        }
        assert.equal(pressAt(setTool(first, 'move'), {x: 200, y: 150}, CTX).state.phase, 'shapemove');
        assert.equal(pressAt(first, {x: 100, y: 100}, CTX).state.phase, 'resizing', '选区手柄保留');
    }
});

test('点中标注：选择工具下拖动它、按住选框手柄缩放它；画图工具下只有已选中的那个能拖', () => {
    const drawn = stroke(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 150});
    assert.equal(drawn.selected, 0);
    // 还选着它，当前工具是箭头：能拖。
    const begun = pressAt(setTool(drawn, 'arrow'), {x: 200, y: 150}, CTX);
    assert.equal(begun.state.phase, 'shapemove');
    const moved = releaseAt(dragTo(begun.state, {x: 210, y: 160}), {x: 210, y: 160});
    const dragged = moved.shapes[0] as unknown as Record<string, number>;
    assert.deepEqual([dragged.x1, dragged.y1, dragged.x2], [60, 60, 160]);
    // 取消选中后，箭头工具下压在它上面是新起一笔；选择工具下压上去是拖它。
    const none = {...moved, selected: null};
    assert.equal(pressAt(setTool(none, 'arrow'), {x: 200, y: 160}, CTX).state.phase, 'drawing');
    assert.equal(pressAt(setTool(none, 'move'), {x: 200, y: 160}, CTX).state.phase, 'shapemove');
    // 选框手柄：拖完之后箭头是 (60,60)→(160,60)，选框向外扩 7（线宽 4 × 1.75）= 选区坐标 (53,53) 114×14，
    // 换到屏幕坐标右下角是 (267,167)。按住它往右下拖 → 箭头按比例摆进拉大的选框。
    const handle = pressAt(moved, {x: 267, y: 167}, CTX);
    assert.equal(handle.state.phase, 'shaperesize');
    const grown = releaseAt(dragTo(handle.state, {x: 367, y: 177}), {x: 367, y: 177});
    assert.equal(grown.phase, 'selected');
    const scaled = grown.shapes[0] as unknown as Record<string, number>;
    assert.ok(scaled.x2 > 250 && scaled.x1 < 67, '按比例放大：' + JSON.stringify(grown.shapes[0]));
    // 选框手柄的命中半径比选区手柄小：贴着线的中线按下是拖动，不是缩放。
    assert.equal(pressAt(moved, {x: 210, y: 160}, CTX).state.phase, 'shapemove');
});

test('文字工具：点选区里空白处起输入（调用方要接管焦点）；点在已有的文字上是改它', () => {
    const text = setTool(selected(), 'text');
    const fresh = pressAt(text, {x: 150, y: 150}, CTX);
    assert.deepEqual([fresh.state.phase, fresh.startTextEdit, fresh.state.editText], ['typing', true, null]);
    const committed: CaptureState = {...releaseAt(pressAt(text, {x: 150, y: 150}, CTX).state, {x: 150, y: 150}), phase: 'selected', draft: null, anchorLocal: null, editText: null,
        shapes: [{type: 'text', x: 50, y: 50, text: '你好', color: '#FF3B30', size: 24}], selected: 0};
    // 文字工具点在文字上：改它（editText = 下标）。
    const again = pressAt(committed, {x: 155, y: 155}, CTX);
    assert.deepEqual([again.state.phase, again.startTextEdit, again.state.editText], ['typing', true, 0]);
    // 别的工具点在文字上：不进文字编辑。
    assert.equal(pressAt(setTool(committed, 'move'), {x: 155, y: 155}, CTX).startTextEdit, false);
    // Esc / 失焦之前这一下是「起文字输入」：调用方据此挡掉按下的默认行为。
    assert.equal(pressAt(setTool(committed, 'move'), {x: 155, y: 155}, CTX).state.phase, 'shapemove', '选择工具下压在文字上是拖它');
});

test('选区手柄优先于标注：标注的线正好经过选区角，按下去是调选区尺寸', () => {
    // 箭杆从 (150,150) 画到选区的右下角 (400,300)：线的后段正好经过那个角上的手柄。
    const through = stroke(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 400, y: 300});
    assert.equal(through.shapes[0].type, 'arrow');
    const corner = pressAt(through, {x: 398, y: 298}, CTX);
    assert.equal(corner.state.phase, 'resizing');
    assert.equal(corner.state.handle, 'se');
    for (const p of [{x: 400, y: 300}, {x: 404, y: 301}]) {
        assert.equal(pressAt(through, p, CTX).state.handle, 'se', '手柄在右下边界和框外的部分也可拖');
    }
    // 离手柄远一点：压在箭杆上，是拖它。
    const shaft = pressAt(through, {x: 250, y: 210}, CTX);
    assert.equal(shaft.state.phase, 'shapemove');
});

test('双击复制：第二下按下时第一下要是提交了东西就先撤掉；提交了不止一步的不动', () => {
    const base = selected();
    // 第一下：画笔点了一下，留下一个点（past 多了一步）。
    const pastBefore = base.past.length;
    const dotted = releaseAt(pressAt(setTool(base, 'pen'), {x: 150, y: 150}, CTX).state, {x: 150, y: 150});
    assert.equal(dotted.shapes.length, 1);
    assert.deepEqual(undoFirstPress(dotted, pastBefore).shapes, [], '双击是为了复制，不是为了留下那一笔');
    // 第一下什么都没提交：原样。
    assert.equal(undoFirstPress(base, pastBefore), base);
    // 橡皮擦第一下擦掉了一个：也撤回。
    const arrow = stroke(setTool(base, 'arrow'), {x: 150, y: 150}, {x: 250, y: 150});
    const erased = releaseAt(pressAt(setTool(arrow, 'eraser'), {x: 200, y: 150}, CTX).state, {x: 200, y: 150});
    assert.equal(erased.shapes.length, 0);
    assert.deepEqual(undoFirstPress(erased, arrow.past.length).shapes, arrow.shapes);
    // 中间提交了两步（点了一下又拖了一下选区）：撤一步回不到双击之前，不动。
    const twice = releaseAt(dragTo(pressAt(dotted, {x: 200, y: 200}, CTX).state, {x: 30, y: 40}), {x: 30, y: 40});
    assert.equal(twice.past.length - pastBefore, 2);
    assert.equal(undoFirstPress(twice, pastBefore), twice);
    assert.equal(canUndo(dotted), true);
});

test('Shift 约束方框和箭头，松开 Shift 恢复自由拖动', () => {
    const a = {x: 150, y: 150}, b = {x: 240, y: 164};
    const arrow = pressAt(setTool(selected(), 'arrow'), a, CTX).state;
    const horizontal = dragTo(arrow, b, 1, true);
    assert.equal((horizontal.draft as any).y2, 50);
    assert.equal((dragTo(horizontal, b, 1).draft as any).y2, 64);
    const diagonal = dragTo(arrow, {x: 200, y: 230}, 1, true).draft as any;
    assert.equal(diagonal.x2, diagonal.y2);
    const rect = pressAt(setTool(selected(), 'shape'), a, CTX).state;
    const square = dragTo(rect, {x: 395, y: 230}, 1, true).draft as any;
    assert.equal(square.w, 150);
    assert.equal(square.h, 150, '正方形不能越过选区下沿');
});

test('方向键优先微移选中标注，取消选中后挪整块，Alt 调尺寸保留标注', () => {
    const picked = stroke(setTool(selected(), 'arrow'), {x: 150, y: 150}, {x: 250, y: 250});
    const shifted = nudgeSelectionBy(picked, 'arrowleft', 10, false, 1.5);
    assert.deepEqual(shifted.selection, picked.selection);
    assert.equal((selectedShape(shifted) as any).x1, 40);
    assert.deepEqual(undo(shifted).shapes, picked.shapes);
    const st = setTool(picked, 'move');
    const left = nudgeSelectionBy(st, 'arrowleft', 1, false);
    assert.deepEqual(left.selection, {x: 99, y: 100, w: 300, h: 200});
    assert.equal(nudgeSelectionBy(st, 'arrowdown', 10, false).selection?.y, 110);
    const wider = nudgeSelectionBy(st, 'arrowright', 10, true);
    assert.deepEqual(wider.selection, {x: 100, y: 100, w: 310, h: 200});
    const shorter = nudgeSelectionBy(st, 'arrowup', 5, true);
    assert.deepEqual(shorter.selection, {x: 100, y: 100, w: 300, h: 195});
    assert.deepEqual(shorter.shapes, st.shapes);
    assert.deepEqual(undo(shorter).shapes, st.shapes);
    assert.equal(nudgeSelectionBy(st, 'c', 1, false), st, '不是方向键：原样');
    assert.deepEqual(left.shapes, st.shapes, '挪选区不动标注');
});
