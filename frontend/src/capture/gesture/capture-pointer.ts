// capture-pointer.ts：遮罩页的指针手势（纯函数，不碰 DOM）——按下时按命中优先级起哪种手势、
// 拖动中与松手时状态机怎么转移。遮罩页（capture-overlay.ts）只负责把事件换算成坐标再调这里，
// 所以「画一个矩形 / 擦掉一个标注 / 点中标注拖动」这些行为可以在 node:test 里喂坐标走完整条链。
//
// 坐标都是本屏本地的物理像素。选区里的双击 = 复制，判定在 capture-geometry.ts（isDoublePress），
// 发生在命中判定之前——落在标注上也照样复制，不会被「拖动标注」抢走。

import {type Point, type Rect, SHAPE_HANDLE_RADIUS_CSS, handleAt, pointInRect} from '../capture-geometry.ts';
import {
	type CaptureState,
	beginDraw, beginErase, beginMove, beginResize, beginSelection, beginShapeMove, beginShapeResize, beginText, canUndo,
	endDraw, endErase, endMove, endResize, endSelection, endShapeMove, endShapeResize,
	nudgeSelectedShape, nudgeSelection, resizeSelectionBy, selectShape, selectedBox, shapeAtPoint, undo,
	updateDraw, updateErase, updateMove, updateResize, updateSelection, updateShapeMove, updateShapeResize,
} from '../capture-state.ts';

export interface PressContext {
	/** 缩放比（DPR）：手柄命中容差等按 CSS 口径给的量要换算成物理像素。 */
	scale: number;
	/** 按下时光标所在的自动识别区域（没有选区时松手若只是点击，就选中它）。 */
	hovered: Rect | null;
}

export interface PressResult {
	state: CaptureState;
	/** 这一下按下起了文字输入：调用方要挡掉这次按下的默认行为并把焦点交给输入框。 */
	startTextEdit: boolean;
	/** 从「本页没有选区」起手：调用方要向 Go 认领全局选区的持有权。 */
	claims: boolean;
}

/** 选区坐标（原点 = 选区左上角）。 */
function localOf(sel: Rect, p: Point): Point {
	return {x: p.x - sel.x, y: p.y - sel.y};
}

const same = (st: CaptureState, extra: Partial<PressResult> = {}): PressResult => ({state: st, startTextEdit: false, claims: false, ...extra});

/**
 * 主键按下。命中优先级（选区里）：选区手柄 → 选中标注的选框手柄 → 压在标注上 → 选区内部 → 选区之外。
 * 压在标注上：文字工具点一段文字 = 改它；选择工具下任何标注都能拖；画图工具下只有已选中的那个能拖
 * （不然每一笔都会被旧标注抢走）。选区内没压着东西：选择工具移动选区、文字工具落字、橡皮擦开始擦、
 * 其余工具起一笔。
 */
export function pressAt(st: CaptureState, p: Point, ctx: PressContext): PressResult {
	const scale = ctx.scale;
	const sel = st.selection;
	if (st.phase === 'selected' && sel) {
		// 手柄中心就在边线上，落在选区外的半个手柄也要能拖。
		const selHandle = handleAt(p, sel, scale);
		if (selHandle) return same(beginResize(st, selHandle, p));
	}
	if (st.phase === 'selected' && sel && pointInRect(p, sel)) {
		// 画笔与荧光笔允许在上一个落点接笔、交叉、描粗。切到选择工具才拖动旧笔迹。
		if (st.tool === 'pen') return same(beginDraw(st, p, scale));
		const box = selectedBox(st, scale);
		// 选框手柄的命中半径比选区手柄小：不然标注自己的线会落进边手柄的命中带，点着线去拖就成了缩放。
		const shapeHandle = box ? handleAt(localOf(sel, p), box, scale, SHAPE_HANDLE_RADIUS_CSS) : null;
		if (shapeHandle) return same(beginShapeResize(st, shapeHandle, p, scale));
		const hit = shapeAtPoint(st, p, scale);
		const target = hit >= 0 ? st.shapes[hit] : null;
		const editText = !!target && target.type === 'text' && st.tool === 'text';
		if (editText) {
			const next = beginText(st, p, scale, hit);
			return same(next, {startTextEdit: next.phase === 'typing'});
		}
		if (target && (st.tool === 'move' || hit === st.selected)) return same(beginShapeMove(selectShape(st, hit), p));
		if (st.tool === 'move') return same(beginMove(selectShape(st, null), p));
		if (st.tool === 'text') {
			const next = beginText(st, p, scale);
			return same(next, {startTextEdit: next.phase === 'typing'});
		}
		if (st.tool === 'eraser') return same(beginErase(st, p, scale));
		return same(beginDraw(st, p, scale));
	}
	// 选区之外（有选区时在选区外另起一个）或还没有选区：开始拖选。没有选区时记下识别到的窗口——松手只是
	// 点击就选中它；已有选区时松手只是点击 = 清掉它（见 endSelection），那时不做识别，持有权也不变、不用再认领。
	if (st.phase === 'idle') return same(beginSelection(st, p, ctx.hovered), {claims: true});
	if (st.phase === 'selected') return same(beginSelection(st, p, ctx.hovered), {claims: !sel});
	return same(st);
}

/** 拖动中：按进行中的手势更新。没有手势时原样返回。 */
export function dragTo(st: CaptureState, p: Point, scale = 1, shift = false, samples?: readonly Point[]): CaptureState {
	switch (st.phase) {
		case 'dragging': return updateSelection(st, p);
		case 'drawing': return updateDraw(st, p, shift, samples);
		case 'resizing': return updateResize(st, p);
		case 'moving': return updateMove(st, p);
		case 'shapemove': return updateShapeMove(st, p, scale);
		case 'shaperesize': return updateShapeResize(st, p);
		case 'erasing': return updateErase(st, p, scale);
		default: return st;
	}
}

/** 松开：按进行中的手势收尾（成形的一笔进历史、拖选成立……）。没有手势时原样返回。 */
export function releaseAt(st: CaptureState, p: Point): CaptureState {
	switch (st.phase) {
		case 'dragging': return endSelection(st, p);
		case 'drawing': return endDraw(st);
		case 'resizing': return endResize(st);
		case 'moving': return endMove(st);
		case 'shapemove': return endShapeMove(st);
		case 'shaperesize': return endShapeResize(st);
		case 'erasing': return endErase(st);
		default: return st;
	}
}

/**
 * 选区里的第二下按下被判成双击（= 复制）。pastBefore 是第一下按下时的历史长度：第一下要是提交了东西
 * ——画笔 / 涂抹点一下就是一个点、橡皮擦擦掉了一个、选择工具下手抖挪了选区——先撤掉那一步；双击是为了
 * 复制，不是为了留下那一笔。提交了不止一步的不动（撤一步也回不到双击之前的样子）。
 */
export function undoFirstPress(st: CaptureState, pastBefore: number): CaptureState {
	return st.past.length - pastBefore === 1 && canUndo(st) ? undo(st) : st;
}

/** 键盘微调选区：方向键整体挪动，Alt + 方向键改尺寸（以左上角为锚）；times 是倍率（Shift 十倍）。 */
export function nudgeSelectionBy(st: CaptureState, key: string, times: number, resize: boolean, scale = 1): CaptureState {
	const d = NUDGE[key];
	if (!d) return st;
	if (!resize && st.selected !== null) return nudgeSelectedShape(st, d.x * times, d.y * times, scale);
	return resize ? resizeSelectionBy(st, d.x * times, d.y * times) : nudgeSelection(st, d.x * times, d.y * times);
}

const NUDGE: Readonly<Record<string, Point>> = {
	arrowleft: {x: -1, y: 0}, arrowright: {x: 1, y: 0}, arrowup: {x: 0, y: -1}, arrowdown: {x: 0, y: 1},
};
