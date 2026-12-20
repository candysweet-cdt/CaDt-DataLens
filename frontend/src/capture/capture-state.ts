// capture-state.ts：截图遮罩的纯状态机（不碰 DOM）。每个转移都返回新对象、不改入参，
// 测试直接喂坐标点就能走完整条链。坐标全是本屏本地的物理像素；标注存在选区坐标系里。
//
// 阶段：idle（还没选区）→ dragging（拖出新选区）→ selected（有选区）⇄ drawing / resizing /
// moving（进行中的操作）。历史（撤销 / 重做）只在「提交」时入栈：拖选成立、画完一笔、
// 调整尺寸、移动选区；半途松手没产生变化的不入栈。

import {
	type Bounds, type Handle, type Point, type Rect,
	clampPoint, clampRect, clampRectInside, pointInRect, rectFromPoints, resizeRect, MIN_SELECTION,
} from './capture-geometry.ts';
import {
	type Shape, beginPen, clampPointToRect, extendPen, isDegenerate, shapeFromDrag,
	DEFAULT_COLOR, DEFAULT_STROKE_CSS,
} from './capture-shapes.ts';

/** move = 不画标注，选区内拖动用来移动选区（QQ / 微信的默认态）。 */
export type Tool = 'move' | 'rect' | 'arrow' | 'pen';
export const TOOLS: readonly Tool[] = ['move', 'rect', 'arrow', 'pen'];
/** 切换工具的单键。 */
export const TOOL_KEYS: Readonly<Record<string, Tool>> = {v: 'move', r: 'rect', a: 'arrow', p: 'pen'};

export type Phase = 'idle' | 'dragging' | 'selected' | 'drawing' | 'resizing' | 'moving';

type Snapshot = {selection: Rect | null; shapes: readonly Shape[]};

export const HISTORY_LIMIT = 100;

export interface CaptureState {
	phase: Phase;
	/** 本屏的物理尺寸：选区不出屏的钳制边界。 */
	bounds: Bounds;
	/** 选区（本屏本地物理像素）；idle 时为 null。 */
	selection: Rect | null;
	/** 已提交的标注（选区坐标系）。 */
	shapes: readonly Shape[];
	/** 进行中的一笔。 */
	draft: Shape | null;
	tool: Tool;
	color: string;
	/** 线宽档位（CSS px 口径）；落笔时由调用方乘 DPR。 */
	strokeCss: number;
	/** 进行中操作的起点（屏幕本地物理像素）。 */
	anchor: Point | null;
	/** 落笔起点（选区坐标）。 */
	anchorLocal: Point | null;
	handle: Handle | null;
	/** 缩放 / 移动开始时的选区。 */
	moveFrom: Rect | null;
	/** 拖选开始前的快照：选区成立才入历史，不成立就还原。 */
	prev: Snapshot | null;
	/** 按下时光标所在的自动识别区域（屏幕本地物理像素）：松手时若只是点击，就选中它。 */
	pressHover: Rect | null;
	past: readonly Snapshot[];
	future: readonly Snapshot[];
}

export function initialCaptureState(bounds: Bounds): CaptureState {
	return {
		phase: 'idle', bounds, selection: null, shapes: [], draft: null, tool: 'move',
		color: DEFAULT_COLOR, strokeCss: DEFAULT_STROKE_CSS,
		anchor: null, anchorLocal: null, handle: null, moveFrom: null, prev: null, pressHover: null, past: [], future: [],
	};
}

function snapshot(st: CaptureState): Snapshot {
	return {selection: st.selection, shapes: st.shapes};
}

function sameRect(a: Rect, b: Rect): boolean {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** 选区在屏幕本地坐标下的「原点在左上角」矩形，给落笔坐标换算用。 */
function selectionFrame(sel: Rect): Rect {
	return {x: 0, y: 0, w: sel.w, h: sel.h};
}

// ---- 拖选 ----

/** 按下：还没有选区、或按在选区之外 → 开始拖新选区（旧选区与标注先收进 prev）。
 * hover 是按下时光标所在的自动识别区域（没有选区时才记：松手若只是点击，就选中它）。 */
export function beginSelection(st: CaptureState, p: Point, hover: Rect | null = null): CaptureState {
	if (st.phase !== 'idle' && st.phase !== 'selected') return st;
	const point = clampPoint(p, st.bounds);
	return {
		...st, phase: 'dragging', selection: {x: point.x, y: point.y, w: 0, h: 0}, shapes: [], draft: null,
		anchor: point, anchorLocal: null, handle: null, moveFrom: null, prev: snapshot(st),
		pressHover: st.phase === 'idle' ? hover : null,
	};
}

export function updateSelection(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'dragging' || !st.anchor) return st;
	return {...st, selection: clampRect(rectFromPoints(st.anchor, clampPoint(p, st.bounds)), st.bounds)};
}

/** 拖选半途取消：还原到拖选之前，不入历史。 */
function cancelSelection(st: CaptureState): CaptureState {
	const prev = st.prev;
	return {
		...st, phase: prev && prev.selection ? 'selected' : 'idle',
		selection: prev ? prev.selection : null, shapes: prev ? prev.shapes : [], anchor: null, prev: null, pressHover: null,
	};
}

/**
 * 松开（p 是松手位置）：选区够大 → selected（把拖选前的快照入历史）；太小视为点击——落在按下时
 * 识别到的窗口上就选中那块区域（单击选窗口），否则回到拖选前。
 */
export function endSelection(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'dragging') return st;
	const sel = st.selection;
	if (sel && sel.w >= MIN_SELECTION && sel.h >= MIN_SELECTION) {
		return {
			...st, phase: 'selected', anchor: null, prev: null, pressHover: null,
			past: [...st.past, st.prev ?? snapshot(st)].slice(-HISTORY_LIMIT), future: [],
		};
	}
	if (st.pressHover && pointInRect(p, st.pressHover)) return adoptRegion(st, st.pressHover);
	return cancelSelection(st);
}

/** 点击落在一个自动识别到的窗口上：直接选中那块区域（单击选窗口）；区域在本屏没有可用面积按取消拖选处理。 */
export function adoptRegion(st: CaptureState, region: Rect): CaptureState {
	if (st.phase !== 'dragging') return st;
	const clamped = clampRect(region, st.bounds);
	if (!clamped || clamped.w < MIN_SELECTION || clamped.h < MIN_SELECTION) return cancelSelection(st);
	return {
		...st, phase: 'selected', selection: clamped, anchor: null, prev: null, pressHover: null,
		past: [...st.past, st.prev ?? snapshot(st)].slice(-HISTORY_LIMIT), future: [],
	};
}

// ---- 画标注 ----

/** 选区内按下且当前是画笔类工具：开始一笔。p 为屏幕本地物理像素，strokePx 为物理线宽。 */
export function beginDraw(st: CaptureState, p: Point, strokePx: number): CaptureState {
	if (st.phase !== 'selected' || !st.selection || st.tool === 'move') return st;
	const local = clampPointToRect({x: p.x - st.selection.x, y: p.y - st.selection.y}, selectionFrame(st.selection));
	const width = Math.max(1, Math.round(strokePx));
	const draft = st.tool === 'pen' ? beginPen(local, st.color, width) : shapeFromDrag(st.tool, local, local, st.color, width);
	return {...st, phase: 'drawing', draft, anchorLocal: local};
}

export function updateDraw(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'drawing' || !st.selection || !st.draft || !st.anchorLocal) return st;
	const local = clampPointToRect({x: p.x - st.selection.x, y: p.y - st.selection.y}, selectionFrame(st.selection));
	const draft = st.draft.type === 'pen'
		? extendPen(st.draft, local)
		: shapeFromDrag(st.draft.type, st.anchorLocal, local, st.color, st.draft.width);
	return {...st, draft};
}

/** 松开：成形的一笔提交进历史；什么都没画出来的丢弃。 */
export function endDraw(st: CaptureState): CaptureState {
	if (st.phase !== 'drawing') return st;
	const base: CaptureState = {...st, phase: 'selected', draft: null, anchorLocal: null};
	if (!st.draft || isDegenerate(st.draft)) return base;
	return {...base, shapes: [...st.shapes, st.draft], past: [...st.past, snapshot(st)].slice(-HISTORY_LIMIT), future: []};
}

// ---- 调整与移动 ----

export function beginResize(st: CaptureState, handle: Handle, p: Point): CaptureState {
	if (st.phase !== 'selected' || !st.selection) return st;
	return {...st, phase: 'resizing', handle, anchor: p, moveFrom: st.selection};
}

export function updateResize(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'resizing' || !st.anchor || !st.moveFrom || !st.handle) return st;
	const next = clampRect(resizeRect(st.moveFrom, st.handle, p.x - st.anchor.x, p.y - st.anchor.y), st.bounds);
	return next ? {...st, selection: next} : st;
}

/**
 * 松开：尺寸真的变了才提交，并清空标注——标注锚在选区坐标系上，尺寸一变位置就错（可撤销）。
 * 缩得比 MIN_SELECTION 还小的还原：肉眼看不见的选区没有意义，手柄也全都叠在一起没法再拖。
 */
export function endResize(st: CaptureState): CaptureState {
	if (st.phase !== 'resizing' || !st.moveFrom || !st.selection) return st;
	const base: CaptureState = {...st, phase: 'selected', anchor: null, handle: null, moveFrom: null};
	const sel = st.selection;
	if (sameRect(st.moveFrom, sel)) return base;
	if (sel.w < MIN_SELECTION || sel.h < MIN_SELECTION) return {...base, selection: st.moveFrom};
	return {...base, shapes: [], past: [...st.past, {selection: st.moveFrom, shapes: st.shapes}].slice(-HISTORY_LIMIT), future: []};
}

export function beginMove(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'selected' || !st.selection) return st;
	return {...st, phase: 'moving', anchor: p, moveFrom: st.selection};
}

export function updateMove(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'moving' || !st.anchor || !st.moveFrom) return st;
	const from = st.moveFrom;
	// 平移钳制：选区尺寸不变，整体被拖出屏幕时停在屏幕边缘。
	return {...st, selection: clampRectInside({x: from.x + p.x - st.anchor.x, y: from.y + p.y - st.anchor.y, w: from.w, h: from.h}, st.bounds)};
}

/** 松开：位置真的变了才提交；标注跟着选区走（它们在选区坐标系里，不用改）。 */
export function endMove(st: CaptureState): CaptureState {
	if (st.phase !== 'moving' || !st.moveFrom || !st.selection) return st;
	const base: CaptureState = {...st, phase: 'selected', anchor: null, moveFrom: null};
	if (sameRect(st.moveFrom, st.selection)) return base;
	return {...base, past: [...st.past, {selection: st.moveFrom, shapes: st.shapes}].slice(-HISTORY_LIMIT), future: []};
}

// ---- 工具与历史 ----

export function setTool(st: CaptureState, tool: Tool): CaptureState {
	if (st.phase !== 'idle' && st.phase !== 'selected') return st;
	return {...st, tool};
}

export function setColor(st: CaptureState, color: string): CaptureState {
	return {...st, color};
}

export function setStrokeCss(st: CaptureState, strokeCss: number): CaptureState {
	return {...st, strokeCss};
}

/** 能否撤销 / 重做：只在选区落定（或还没选区）时，操作进行中不动历史。 */
export function canUndo(st: CaptureState): boolean {
	return (st.phase === 'idle' || st.phase === 'selected') && st.past.length > 0;
}

export function canRedo(st: CaptureState): boolean {
	return (st.phase === 'idle' || st.phase === 'selected') && st.future.length > 0;
}

export function undo(st: CaptureState): CaptureState {
	if (!canUndo(st)) return st;
	const before = st.past[st.past.length - 1];
	return {
		...st, selection: before.selection, shapes: before.shapes,
		phase: before.selection ? 'selected' : 'idle',
		past: st.past.slice(0, -1), future: [...st.future, snapshot(st)].slice(-HISTORY_LIMIT),
	};
}

export function redo(st: CaptureState): CaptureState {
	if (!canRedo(st)) return st;
	const next = st.future[st.future.length - 1];
	return {
		...st, selection: next.selection, shapes: next.shapes,
		phase: next.selection ? 'selected' : 'idle',
		future: st.future.slice(0, -1), past: [...st.past, snapshot(st)].slice(-HISTORY_LIMIT),
	};
}

/** 导出计划：只有选区落定时可用。选区给拷贝——历史快照与它共用同一个对象，改了会一起变。 */
export function exportSelection(st: CaptureState): {selection: Rect; shapes: readonly Shape[]} | null {
	if (st.phase !== 'selected' || !st.selection || st.selection.w < MIN_SELECTION || st.selection.h < MIN_SELECTION) return null;
	return {selection: {...st.selection}, shapes: st.shapes};
}

/** 是否有进行中的手势（拖选 / 画 / 缩放 / 移动）。 */
export function gestureInProgress(st: CaptureState): boolean {
	return st.phase === 'dragging' || st.phase === 'drawing' || st.phase === 'resizing' || st.phase === 'moving';
}

/**
 * 进行中的操作半途取消（指针捕获丢失 / pointercancel / 没等到松手）：一切还原到这次操作开始
 * 之前，不入历史。没有进行中的操作时原样返回。
 */
export function cancelOperation(st: CaptureState): CaptureState {
	switch (st.phase) {
		case 'dragging': return cancelSelection(st);
		case 'drawing': return {...st, phase: 'selected', draft: null, anchorLocal: null};
		case 'resizing': case 'moving':
			return {...st, phase: 'selected', selection: st.moveFrom ?? st.selection, anchor: null, handle: null, moveFrom: null};
		default: return st;
	}
}
