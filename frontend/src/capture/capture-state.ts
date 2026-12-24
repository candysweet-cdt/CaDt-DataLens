// capture-state.ts：截图遮罩的纯状态机（不碰 DOM）。每个转移都返回新对象、不改入参，
// 测试直接喂坐标点就能走完整条链。坐标全是本屏本地的物理像素；标注存在选区坐标系里。
//
// 阶段：idle（还没选区）→ dragging（拖出新选区）→ selected（有选区）⇄ drawing / resizing /
// moving / typing（进行中的操作）。历史（撤销 / 重做）只在「提交」时入栈：拖选成立、画完一笔、
// 提交文字、调整尺寸、移动选区；半途松手没产生变化的不入栈。

import {
	type Bounds, type Handle, type Point, type Rect,
	clampPoint, clampRect, clampRectInside, pointInRect, rectFromPoints, resizeRect, MIN_SELECTION,
} from './capture-geometry.ts';
import {
	type Shape, beginPen, beginTextShape, clampPointToRect, extendPen, isDegenerate, shapeFromDrag,
	CAPTURE_SIZE_PRESETS, DEFAULT_COLOR, DEFAULT_FONT_CSS, DEFAULT_MOSAIC_CSS, DEFAULT_STROKE_CSS,
} from './capture-shapes.ts';

/** move = 不画标注，选区内拖动用来移动选区（QQ / 微信的默认态）。 */
export type Tool = 'move' | 'rect' | 'ellipse' | 'arrow' | 'pen' | 'text' | 'mosaic';
export const TOOLS: readonly Tool[] = ['move', 'rect', 'ellipse', 'arrow', 'pen', 'text', 'mosaic'];
/** 切换工具的单键。 */
export const TOOL_KEYS: Readonly<Record<string, Tool>> = {
	v: 'move', r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen', t: 'text', m: 'mosaic',
};

export type Phase = 'idle' | 'dragging' | 'selected' | 'drawing' | 'resizing' | 'moving' | 'typing';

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
	/** 文字字号档位（CSS px 口径）。 */
	fontSizeCss: number;
	/** 马赛克块大小档位（CSS px 口径）。 */
	mosaicCss: number;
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
		color: DEFAULT_COLOR, strokeCss: DEFAULT_STROKE_CSS, fontSizeCss: DEFAULT_FONT_CSS, mosaicCss: DEFAULT_MOSAIC_CSS,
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

/** 选区内按下且当前是拖拽类工具：开始一笔。p 为屏幕本地物理像素，strokePx 为物理线宽，scale 为 DPR。 */
export function beginDraw(st: CaptureState, p: Point, strokePx: number, scale = 1): CaptureState {
	if (st.phase !== 'selected' || !st.selection || st.tool === 'move' || st.tool === 'text') return st;
	const local = clampPointToRect({x: p.x - st.selection.x, y: p.y - st.selection.y}, selectionFrame(st.selection));
	const width = Math.max(1, Math.round(strokePx));
	const draft = st.tool === 'pen'
		? beginPen(local, st.color, width)
		: st.tool === 'mosaic'
			? shapeFromDrag('mosaic', local, local, st.color, Math.max(2, Math.round(st.mosaicCss * (scale > 0 ? scale : 1))))
			: shapeFromDrag(st.tool, local, local, st.color, width);
	return {...st, phase: 'drawing', draft, anchorLocal: local};
}

export function updateDraw(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'drawing' || !st.selection || !st.draft || !st.anchorLocal) return st;
	const local = clampPointToRect({x: p.x - st.selection.x, y: p.y - st.selection.y}, selectionFrame(st.selection));
	let draft: Shape;
	if (st.draft.type === 'pen') draft = extendPen(st.draft, local);
	else if (st.draft.type === 'mosaic') draft = shapeFromDrag('mosaic', st.anchorLocal, local, st.color, st.draft.block);
	else if (st.draft.type === 'text') return st;
	else draft = shapeFromDrag(st.draft.type, st.anchorLocal, local, st.color, st.draft.width);
	return {...st, draft};
}

/** 松开：成形的一笔提交进历史；什么都没画出来的丢弃。 */
export function endDraw(st: CaptureState): CaptureState {
	if (st.phase !== 'drawing') return st;
	const base: CaptureState = {...st, phase: 'selected', draft: null, anchorLocal: null};
	if (!st.draft || isDegenerate(st.draft)) return base;
	return {...base, shapes: [...st.shapes, st.draft], past: [...st.past, snapshot(st)].slice(-HISTORY_LIMIT), future: []};
}

// ---- 文字标注 ----

/** 文字工具在选区内点击：落点作为文字左上角，进入 typing 阶段（输入框由遮罩页接管）。 */
export function beginText(st: CaptureState, p: Point, scale = 1): CaptureState {
	if (st.phase !== 'selected' || !st.selection || st.tool !== 'text') return st;
	const local = clampPointToRect({x: p.x - st.selection.x, y: p.y - st.selection.y}, selectionFrame(st.selection));
	const k = scale > 0 ? scale : 1;
	const draft = beginTextShape(local, st.color, st.fontSizeCss * k);
	return {...st, phase: 'typing', draft, anchorLocal: local};
}

/** 输入过程中同步草稿文字（不碰历史）。 */
export function updateText(st: CaptureState, text: string): CaptureState {
	if (st.phase !== 'typing' || !st.draft || st.draft.type !== 'text') return st;
	if (st.draft.text === text) return st;
	return {...st, draft: {...st.draft, text}};
}

/** 提交文字：空白文字丢弃；非空提交进历史并回 selected。 */
export function endText(st: CaptureState): CaptureState {
	if (st.phase !== 'typing') return st;
	const base: CaptureState = {...st, phase: 'selected', draft: null, anchorLocal: null};
	if (!st.draft || st.draft.type !== 'text' || isDegenerate(st.draft)) return base;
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

/** 切换粗细 / 字号 / 马赛克档位（三者一起更新，工具条只放一个下拉）。 */
export function setSizePreset(st: CaptureState, index: number): CaptureState {
	const preset = CAPTURE_SIZE_PRESETS[index] ?? CAPTURE_SIZE_PRESETS[0];
	return {...st, strokeCss: preset.strokeCss, fontSizeCss: preset.fontCss, mosaicCss: preset.mosaicCss};
}

/** 当前所处档位下标（没有精确命中返回 -1）。 */
export function sizePresetIndex(st: CaptureState): number {
	return CAPTURE_SIZE_PRESETS.findIndex((preset) => preset.strokeCss === st.strokeCss
		&& preset.fontCss === st.fontSizeCss && preset.mosaicCss === st.mosaicCss);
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
		case 'typing': return {...st, phase: 'selected', draft: null, anchorLocal: null};
		case 'resizing': case 'moving':
			return {...st, phase: 'selected', selection: st.moveFrom ?? st.selection, anchor: null, handle: null, moveFrom: null};
		default: return st;
	}
}
