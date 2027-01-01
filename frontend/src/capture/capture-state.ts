// capture-state.ts：截图遮罩的纯状态机（不碰 DOM）。每个转移都返回新对象、不改入参，
// 测试直接喂坐标点就能走完整条链。坐标全是本屏本地的物理像素；标注存在选区坐标系里。
//
// 阶段：idle（还没选区）→ dragging（拖出新选区）→ selected（有选区）⇄ drawing / resizing /
// moving / typing / shapemove / shaperesize（进行中的操作）。历史（撤销 / 重做）只在「提交」时
// 入栈：拖选成立、画完一笔、提交文字、调整尺寸、移动选区、移动 / 缩放 / 删除标注、改一轮
// 样式；半途松手没产生变化的不入栈。
//
// 画完的标注自动成为「选中标注」，颜色和粗细直接改在它身上。
// 画笔工具下不显示标注选框，留给下一笔落笔。切到选择工具可再选中、移动、缩放。

import {
	type Bounds, type Handle, type Point, type Rect,
	clampPoint, clampRect, clampRectInside, pointInRect, rectFromPoints, resizeRect, MIN_SELECTION,
} from './capture-geometry.ts';
import {
	type ArrowHeads, type LineStyle, type MaskKind, type MaskStyle, type PenKind, type Shape, type ShapeKind,
	beginMarker, beginMaskStroke, beginPen, beginTextShape, clampPointToRect, clampRange, extendMaskStroke, extendPen, hitShapeAt,
	isDegenerate, isStrokeShape, kindToDrag,
	maskRegionFromDrag, moveShape, resizeShapeBox, shapeBounds, shapeFromDrag,
	BRUSH_RANGE, DEFAULT_BRUSH_CSS, DEFAULT_COLOR, DEFAULT_FONT_CSS, DEFAULT_HIGHLIGHT_CSS, DEFAULT_MARKER_CSS, DEFAULT_MOSAIC_CSS, DEFAULT_STROKE_CSS,
	FONT_RANGE, HIGHLIGHT_RANGE, MASK_RANGE, MARKER_RANGE, STROKE_RANGE,
	withArrowHeads, withColor, withFontSize, withLineStyle, withMarkerSize, withMaskLevel, withTextBg, withWidth,
} from './capture-shapes.ts';

/**
 * move = 不画标注，选区内拖动移动选区、点标注把它选中；shape 是合并了矩形 / 椭圆 / 直线的形状工具；
 * pen 合并了画笔与荧光笔（档位 penKind）；marker 点一下落一个序号标；eraser 划过标注即删。
 */
export type Tool = 'move' | 'shape' | 'arrow' | 'pen' | 'marker' | 'text' | 'mosaic' | 'eraser';
export const TOOLS: readonly Tool[] = ['move', 'shape', 'arrow', 'pen', 'marker', 'text', 'mosaic', 'eraser'];
/** 切换工具的单键。 */
export const TOOL_KEYS: Readonly<Record<string, Tool>> = {
	v: 'move', s: 'shape', a: 'arrow', p: 'pen', n: 'marker', t: 'text', m: 'mosaic', e: 'eraser',
};

export type Phase = 'idle' | 'dragging' | 'selected' | 'drawing' | 'resizing' | 'moving' | 'typing' | 'shapemove' | 'shaperesize' | 'erasing';

type Snapshot = {selection: Rect | null; shapes: readonly Shape[]};

export const HISTORY_LIMIT = 100;

/** 标注缩放到的最小外接框边长（物理像素）：再小选框的手柄全叠在一起，没法再拖。 */
export const MIN_SHAPE = 4;

export interface CaptureState {
	phase: Phase;
	/** 本屏的物理尺寸：选区不出屏的钳制边界。 */
	bounds: Bounds;
	/** 选区（本屏本地物理像素）；idle 时为 null。 */
	selection: Rect | null;
	/** 已提交的标注（选区坐标系）。 */
	shapes: readonly Shape[];
	/** 进行中的一笔（或正在编辑的文字草稿）。 */
	draft: Shape | null;
	tool: Tool;
	/** 形状工具的当前档位。 */
	shapeKind: ShapeKind;
	/** 框线类图形（矩形 / 椭圆 / 直线 / 箭头）的线型。 */
	lineStyle: LineStyle;
	/** 箭头两端的头。 */
	arrowHeads: ArrowHeads;
	/** 画笔工具的档位（画笔 / 荧光笔）。 */
	penKind: PenKind;
	color: string;
	/** 线宽（CSS px 口径）；落笔时由调用方乘 DPR。 */
	strokeCss: number;
	/** 荧光笔笔宽（CSS px 口径）。 */
	highlightCss: number;
	/** 文字字号（CSS px 口径）。 */
	fontSizeCss: number;
	/** 文字后面垫不垫底色块。 */
	textBg: boolean;
	/** 序号标直径（CSS px 口径）。 */
	markerCss: number;
	/** 遮罩的落法与效果。 */
	maskKind: MaskKind;
	maskStyle: MaskStyle;
	/** 遮罩强度（CSS px 口径）：像素化的格子边长或模糊半径。 */
	maskCss: number;
	/** 涂抹笔刷直径（CSS px 口径）。 */
	brushCss: number;
	/** 进行中操作的起点（屏幕本地物理像素）。 */
	anchor: Point | null;
	/** 落笔起点（选区坐标）。 */
	anchorLocal: Point | null;
	handle: Handle | null;
	/** 缩放 / 移动开始时的选区。 */
	moveFrom: Rect | null;
	/** 拖选或调整边界开始前的快照：选区成立才入历史，不成立就还原。 */
	prev: Snapshot | null;
	/** 按下时光标所在的自动识别区域（屏幕本地物理像素）：松手时若只是点击，就选中它。 */
	pressHover: Rect | null;
	/** 选中的标注（shapes 下标）；没有为 null。 */
	selected: number | null;
	/** 标注移动 / 缩放开始时的原图与它的选框（选区坐标）。 */
	shapeFrom: Shape | null;
	boxFrom: Rect | null;
	/** 改选中标注样式时记下的改前原图：下一次操作之前把它作为一步历史提交。 */
	styleFrom: Shape | null;
	/** 正在编辑已有文字时是它的下标（提交时原地替换）；新落的文字为 null。 */
	editText: number | null;
	/** 橡皮擦这一下按下之前的标注：拖动中每命中一个就删一个，松手时合成一步历史。 */
	eraseFrom: readonly Shape[] | null;
	past: readonly Snapshot[];
	future: readonly Snapshot[];
}

export function initialCaptureState(bounds: Bounds): CaptureState {
	return {
		phase: 'idle', bounds, selection: null, shapes: [], draft: null, tool: 'move', shapeKind: 'rect',
		lineStyle: 'solid', arrowHeads: 'single', penKind: 'pen',
		color: DEFAULT_COLOR, strokeCss: DEFAULT_STROKE_CSS, highlightCss: DEFAULT_HIGHLIGHT_CSS, fontSizeCss: DEFAULT_FONT_CSS,
		textBg: false, markerCss: DEFAULT_MARKER_CSS,
		maskKind: 'region', maskStyle: 'pixel', maskCss: DEFAULT_MOSAIC_CSS, brushCss: DEFAULT_BRUSH_CSS,
		anchor: null, anchorLocal: null, handle: null, moveFrom: null, prev: null, pressHover: null,
		selected: null, shapeFrom: null, boxFrom: null, styleFrom: null, editText: null, eraseFrom: null, past: [], future: [],
	};
}

function snapshot(st: CaptureState): Snapshot {
	return {selection: st.selection, shapes: st.shapes};
}

/** 把快照压进历史（清空重做栈）。 */
function recorded(st: CaptureState, before: Snapshot): Pick<CaptureState, 'past' | 'future'> {
	return {past: [...st.past, before].slice(-HISTORY_LIMIT), future: []};
}

function sameRect(a: Rect, b: Rect): boolean {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** 选区在屏幕本地坐标下的「原点在左上角」矩形，给落笔坐标换算用。 */
function selectionFrame(sel: Rect): Rect {
	return {x: 0, y: 0, w: sel.w, h: sel.h};
}

/** 屏幕本地坐标 → 选区坐标（钳在选区里：标注只画在选区内）。 */
function localOf(st: CaptureState, p: Point): Point {
	return clampPointToRect({x: p.x - (st.selection?.x ?? 0), y: p.y - (st.selection?.y ?? 0)}, st.selection ? selectionFrame(st.selection) : {x: 0, y: 0, w: 0, h: 0});
}

function replaceShape(shapes: readonly Shape[], index: number, shape: Shape): Shape[] {
	return shapes.map((s, i) => (i === index ? shape : s));
}

function validIndex(shapes: readonly Shape[], index: number | null): number | null {
	return index !== null && index >= 0 && index < shapes.length ? index : null;
}

const scaleOf = (scale: number): number => (scale > 0 ? scale : 1);

// ---- 拖选 ----

/** 按下：还没有选区、或按在选区之外 → 开始拖新选区（旧选区与标注先收进 prev）。
 * hover 是按下时光标所在的自动识别区域：没有选区时松手若只是点击，就选中它（单击选窗口）；
 * 已有选区时在选区外松手只是点击 = 清掉它（见 endSelection），那种时候不做识别、hover 为空。 */
export function beginSelection(st: CaptureState, p: Point, hover: Rect | null = null): CaptureState {
	if (st.phase !== 'idle' && st.phase !== 'selected') return st;
	const point = clampPoint(p, st.bounds);
	// 换选区 = 抛下当前选区里的标注：先把选中标注没提交的样式改动落成一步历史，快照里才有它。
	const base = commitStyleEdit(st);
	return {
		...base, phase: 'dragging', selection: {x: point.x, y: point.y, w: 0, h: 0}, shapes: [], draft: null,
		// 选中态先留着（拖选期间不画选框）：半途取消时原样回来；选区成立才清。
		anchor: point, anchorLocal: null, handle: null, moveFrom: null, prev: snapshot(base),
		pressHover: hover, shapeFrom: null, boxFrom: null,
	};
}

export function updateSelection(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'dragging' || !st.anchor) return st;
	return {...st, selection: clampRect(rectFromPoints(st.anchor, clampPoint(p, st.bounds)), st.bounds)};
}

/** 拖选半途取消：还原到拖选之前（连同原先选中的标注），不入历史。 */
function cancelSelection(st: CaptureState): CaptureState {
	const prev = st.prev;
	return {
		...st, phase: prev && prev.selection ? 'selected' : 'idle',
		selection: prev ? prev.selection : null, shapes: prev ? prev.shapes : [], anchor: null, prev: null, pressHover: null,
	};
}

/**
 * 松开（p 是松手位置）：选区够大 → selected（把拖选前的快照入历史）；太小视为点击——
 * 没有选区时落在按下时识别到的窗口上就选中那块区域（单击选窗口）；
 * 已有选区时在选区外点一下 = 清掉它，回到可以重新选区（2026-12-27 实机反馈：以前是「换成点到的
 * 那个窗口」，识别不到就像被忽略，用户想的是「点外面就能重选」）。
 */
export function endSelection(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'dragging') return st;
	const sel = st.selection;
	if (sel && sel.w >= MIN_SELECTION && sel.h >= MIN_SELECTION) {
		return {
			...st, phase: 'selected', anchor: null, prev: null, pressHover: null, selected: null,
			...recorded(st, st.prev ?? snapshot(st)),
		};
	}
	if (st.prev && st.prev.selection) return clearSelection(st);
	if (st.pressHover && pointInRect(p, st.pressHover)) return adoptRegion(st, st.pressHover);
	return cancelSelection(st);
}

/**
 * 清掉选区（连同里面的标注）：回到没有选区，可以重新拖选、或点一下选窗口。清之前的样子入历史——
 * 手滑点到了外面，按 Ctrl+Z 就能连标注一起回来。
 */
function clearSelection(st: CaptureState): CaptureState {
	return {
		...st, phase: 'idle', selection: null, shapes: [], draft: null, selected: null,
		anchor: null, anchorLocal: null, handle: null, moveFrom: null, prev: null, pressHover: null,
		shapeFrom: null, boxFrom: null, styleFrom: null, editText: null, eraseFrom: null,
		...recorded(st, st.prev ?? snapshot(st)),
	};
}

/** 点击落在一个自动识别到的窗口上：直接选中那块区域（单击选窗口）；区域在本屏没有可用面积按取消拖选处理。 */
export function adoptRegion(st: CaptureState, region: Rect): CaptureState {
	if (st.phase !== 'dragging') return st;
	const clamped = clampRect(region, st.bounds);
	if (!clamped || clamped.w < MIN_SELECTION || clamped.h < MIN_SELECTION) return cancelSelection(st);
	return {
		...st, phase: 'selected', selection: clamped, anchor: null, prev: null, pressHover: null, selected: null,
		...recorded(st, st.prev ?? snapshot(st)),
	};
}

/**
 * 新一轮截图恢复上次的选区（帧元数据里的 restore，本屏本地的物理像素）：没有标注、不入历史，
 * 可以直接复制 / 标注，也可以在选区外另起一个、或点一下选区外把它清掉。缩到屏内后不够一个选区的，原样返回（= 没有可恢复的）。
 */
export function restoreSelection(st: CaptureState, region: Rect): CaptureState {
	if (st.phase !== 'idle') return st;
	const clamped = clampRect(region, st.bounds);
	if (!clamped || clamped.w < MIN_SELECTION || clamped.h < MIN_SELECTION) return st;
	return {...st, phase: 'selected', selection: clamped};
}

// ---- 画标注 ----

/** 下一个序号标的数字：现有序号标里最大的那个加一（没有就是 1）。删掉中间一个不重排后面的。 */
export function nextMarkerNumber(shapes: readonly Shape[]): number {
	let max = 0;
	for (const s of shapes) if (s.type === 'marker' && s.n > max) max = s.n;
	return max + 1;
}

/** 选区内按下且当前是拖拽类工具：开始一笔。p 为屏幕本地物理像素，scale 为 DPR（把 CSS 口径的档位换算成物理像素）。 */
export function beginDraw(st: CaptureState, p: Point, scale = 1): CaptureState {
	if (st.phase !== 'selected' || !st.selection || st.tool === 'move' || st.tool === 'text' || st.tool === 'eraser') return st;
	const local = localOf(st, p);
	const k = scaleOf(scale);
	const width = Math.max(1, Math.round(st.strokeCss * k));
	let draft: Shape;
	if (st.tool === 'pen') {
		draft = st.penKind === 'highlighter'
			? beginPen(local, st.color, Math.max(1, Math.round(st.highlightCss * k)), true)
			: beginPen(local, st.color, width);
	} else if (st.tool === 'marker') draft = beginMarker(local, nextMarkerNumber(st.shapes), st.color, st.markerCss * k);
	else if (st.tool === 'mosaic') {
		const level = Math.max(2, Math.round(st.maskCss * k));
		draft = st.maskKind === 'stroke'
			? beginMaskStroke(local, Math.max(2, Math.round(st.brushCss * k)), st.maskStyle, level)
			: maskRegionFromDrag(local, local, st.maskStyle, level);
	} else {
		const kind = st.tool === 'shape' ? kindToDrag(st.shapeKind) : {tool: 'arrow' as const, fill: false};
		draft = shapeFromDrag(kind.tool, local, local, st.color, width, kind.fill, st.lineStyle === 'dash', kind.tool === 'arrow' ? st.arrowHeads : 'single');
	}
	// 起新的一笔：上一笔的样式改动先落成一步历史。选中态先留着（画的过程中不画选框），
	// 半途取消时原样回来；这一笔成形（或被丢弃）时才换成它（或清空）。
	return {...commitStyleEdit(st), phase: 'drawing', draft, anchorLocal: local, shapeFrom: null, boxFrom: null};
}

/** Shift 拖动：方框 / 正圆保持等边，直线和箭头吸到最近的 45°，两种都不越出选区。 */
function constrainedPoint(a: Point, p: Point, bounds: Bounds, line: boolean): Point {
	const dx = p.x - a.x, dy = p.y - a.y;
	const x = Math.abs(dx), y = Math.abs(dy);
	if (line) {
		const threshold = Math.tan(Math.PI / 8);
		if (y <= x * threshold) return {x: p.x, y: a.y};
		if (x <= y * threshold) return {x: a.x, y: p.y};
	}
	const size = Math.min(line ? Math.round((x + y) / 2) : Math.max(x, y),
		dx < 0 ? a.x : bounds.w - a.x, dy < 0 ? a.y : bounds.h - a.y);
	return {x: a.x + (dx < 0 ? -size : size), y: a.y + (dy < 0 ? -size : size)};
}

export function updateDraw(st: CaptureState, p: Point, shift = false, samples?: readonly Point[]): CaptureState {
	if (st.phase !== 'drawing' || !st.selection || !st.draft || !st.anchorLocal) return st;
	const local = localOf(st, p);
	const d = st.draft;
	let draft: Shape;
	if (d.type === 'pen') draft = extendPen(d, local, samples?.map((sample) => localOf(st, sample)));
	else if (d.type === 'mask') {
		draft = d.kind === 'stroke' ? extendMaskStroke(d, local) : maskRegionFromDrag(st.anchorLocal, local, d.style, d.level);
	} else if (d.type === 'text' || d.type === 'marker') return st;
	else {
		// 拖拽中按草稿自己带的线型 / 头数重画，不回头读工具档位：中途档位变了也不改这一笔。
		const tip = shift ? constrainedPoint(st.anchorLocal, local, st.selection, d.type === 'arrow' || d.type === 'line') : local;
		draft = shapeFromDrag(d.type, st.anchorLocal, tip, d.color, d.width, 'fill' in d ? d.fill === true : false,
			'dash' in d ? d.dash === true : false, d.type === 'arrow' ? (d.heads ?? 'single') : 'single');
	}
	return draft === d ? st : {...st, draft};
}

/** 松开：成形的一笔提交进历史并成为选中标注；什么都没画出来的丢弃。 */
export function endDraw(st: CaptureState): CaptureState {
	if (st.phase !== 'drawing') return st;
	const base: CaptureState = {...st, phase: 'selected', draft: null, anchorLocal: null, selected: null};
	if (!st.draft || isDegenerate(st.draft)) return base;
	const shapes = [...st.shapes, st.draft];
	return {...base, shapes, selected: shapes.length - 1, ...recorded(st, snapshot(st))};
}

// ---- 橡皮擦 ----

/** 删掉下标那一个标注；选中的如果排在它后面，下标前移，正好是它则取消选中。 */
function withoutShape(st: CaptureState, index: number): Pick<CaptureState, 'shapes' | 'selected'> {
	return {
		shapes: st.shapes.filter((_, i) => i !== index),
		selected: st.selected === null ? null : st.selected === index ? null : st.selected > index ? st.selected - 1 : st.selected,
	};
}

/** 橡皮擦在选区内按下：进入擦除态，压着的标注立刻删掉；没压着也进入（拖过去再删）。整次拖动合成一步历史。 */
export function beginErase(st: CaptureState, p: Point, scale = 1): CaptureState {
	if (st.phase !== 'selected' || !st.selection || st.tool !== 'eraser') return st;
	// 选中的标注先留着：删掉的要是排在它前面的，下标前移；正好是它才取消选中。
	const ready = commitStyleEdit(st);
	const begun: CaptureState = {...ready, phase: 'erasing', eraseFrom: ready.shapes, shapeFrom: null, boxFrom: null};
	const hit = shapeAtPoint(begun, p, scale);
	return hit < 0 ? begun : {...begun, ...withoutShape(begun, hit)};
}

export function updateErase(st: CaptureState, p: Point, scale = 1): CaptureState {
	if (st.phase !== 'erasing') return st;
	const hit = shapeAtPoint(st, p, scale);
	return hit < 0 ? st : {...st, ...withoutShape(st, hit)};
}

/** 松开：真的删掉了东西才入历史（快照是按下之前的标注）。 */
export function endErase(st: CaptureState): CaptureState {
	if (st.phase !== 'erasing' || !st.eraseFrom) return st;
	const base: CaptureState = {...st, phase: 'selected', eraseFrom: null};
	if (st.shapes === st.eraseFrom) return base;
	return {...base, ...recorded(st, {selection: st.selection, shapes: st.eraseFrom})};
}

// ---- 文字标注 ----

/** 文字工具在选区内点击：落点作为文字左上角，进入 typing 阶段（输入框由遮罩页接管）；二级菜单里「底色」
 * 开着时新落的文字带底色块。editIndex 给出时是改已有的那段文字（提交时原地替换），与当前工具无关。 */
export function beginText(st: CaptureState, p: Point, scale = 1, editIndex: number | null = null): CaptureState {
	if (st.phase !== 'selected' || !st.selection || (st.tool !== 'text' && editIndex === null)) return st;
	if (editIndex !== null) {
		const target = st.shapes[editIndex];
		if (!target || target.type !== 'text') return st;
		return {...commitStyleEdit(st), phase: 'typing', draft: {...target}, anchorLocal: {x: target.x, y: target.y}, selected: editIndex, editText: editIndex};
	}
	const local = localOf(st, p);
	return {
		...commitStyleEdit(st), phase: 'typing', draft: beginTextShape(local, st.color, st.fontSizeCss * scaleOf(scale), st.textBg),
		anchorLocal: local, selected: null, editText: null,
	};
}

/**
 * 输入中挪动草稿的位置（选区坐标，物理像素）。文字块不许伸出选区——提交后它画在只有选区那么大的画布上，
 * 伸出去的部分会被裁掉：落点靠右 / 靠下时，由遮罩页在文字变宽、变多的同时把左上角往左上挪。
 */
export function moveTextDraft(st: CaptureState, x: number, y: number): CaptureState {
	if (st.phase !== 'typing' || !st.draft || st.draft.type !== 'text' || !st.selection) return st;
	const next = clampPointToRect({x: Math.round(x), y: Math.round(y)}, selectionFrame(st.selection));
	return next.x === st.draft.x && next.y === st.draft.y ? st : {...st, draft: {...st.draft, x: next.x, y: next.y}};
}

/** 输入过程中同步草稿文字（不碰历史）。 */
export function updateText(st: CaptureState, text: string): CaptureState {
	if (st.phase !== 'typing' || !st.draft || st.draft.type !== 'text') return st;
	if (st.draft.text === text) return st;
	return {...st, draft: {...st.draft, text}};
}

/** 提交文字：空白文字丢弃（改已有文字时保留原文）；非空提交进历史并回 selected，提交的那段成为选中标注。 */
export function endText(st: CaptureState): CaptureState {
	if (st.phase !== 'typing') return st;
	const index = validIndex(st.shapes, st.editText);
	const base: CaptureState = {...st, phase: 'selected', draft: null, anchorLocal: null, editText: null};
	if (!st.draft || st.draft.type !== 'text' || isDegenerate(st.draft)) return {...base, selected: index};
	if (index === null) {
		const shapes = [...st.shapes, st.draft];
		return {...base, shapes, selected: shapes.length - 1, ...recorded(st, snapshot(st))};
	}
	return {...base, shapes: replaceShape(st.shapes, index, st.draft), selected: index, ...recorded(st, snapshot(st))};
}

// ---- 调整与移动选区 ----

export function beginResize(st: CaptureState, handle: Handle, p: Point): CaptureState {
	if (st.phase !== 'selected' || !st.selection) return st;
	const ready = commitStyleEdit(st);
	return {...ready, phase: 'resizing', handle, anchor: p, moveFrom: st.selection, prev: snapshot(ready)};
}

export function updateResize(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'resizing' || !st.anchor || !st.moveFrom || !st.handle || !st.prev) return st;
	const next = clampRect(resizeRect(st.moveFrom, st.handle, p.x - st.anchor.x, p.y - st.anchor.y), st.bounds);
	if (!next) return st;
	// 每次从手势起点重新换算，标注对齐冻结帧。缩进时由画布裁剪，重新拉开还能看见完整标注。
	const dx = st.moveFrom.x - next.x, dy = st.moveFrom.y - next.y;
	const shapes = dx || dy ? st.prev.shapes.map((s) => moveShape(s, dx, dy)) : st.prev.shapes;
	return {...st, selection: next, shapes};
}

/** 尺寸真的变了才提交。框缩得看不见时连标注一起恢复。 */
export function endResize(st: CaptureState): CaptureState {
	if (st.phase !== 'resizing' || !st.moveFrom || !st.selection || !st.prev) return st;
	const base: CaptureState = {...st, phase: 'selected', anchor: null, handle: null, moveFrom: null, prev: null};
	const sel = st.selection;
	if (sameRect(st.moveFrom, sel) || sel.w < MIN_SELECTION || sel.h < MIN_SELECTION) return {...base, ...st.prev};
	return {...base, selected: null, ...recorded(st, st.prev)};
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
	return {...base, ...recorded(st, {selection: st.moveFrom, shapes: st.shapes})};
}

/** 键盘微调选区（方向键）：整体挪动，标注跟着走。 */
export function nudgeSelection(st: CaptureState, dx: number, dy: number): CaptureState {
	const begun = beginMove(st, {x: 0, y: 0});
	if (begun.phase !== 'moving') return st;
	return endMove(updateMove(begun, {x: dx, y: dy}));
}

/** Alt + 方向键改选区尺寸：左上角不动，右 / 下边移出去或收回来。 */
export function resizeSelectionBy(st: CaptureState, dw: number, dh: number): CaptureState {
	const begun = beginResize(st, 'se', {x: 0, y: 0});
	if (begun.phase !== 'resizing') return st;
	return endResize(updateResize(begun, {x: dw, y: dh}));
}

// ---- 选中标注 ----

/** 选中的标注（下标失效时为 null）。 */
export function selectedShape(st: CaptureState): Shape | null {
	const i = validIndex(st.shapes, st.selected);
	return i === null ? null : st.shapes[i];
}

/** 选中的标注的选框（选区坐标）：选框与手柄画在它上面。 */
export function selectedBox(st: CaptureState, scale = 1): Rect | null {
	const s = selectedShape(st);
	return s ? shapeBounds(s, scaleOf(scale)) : null;
}

/** 屏幕本地坐标点上压着的标注（自上而下先认描边、再认空心框内部）；没有返回 -1。 */
export function shapeAtPoint(st: CaptureState, p: Point, scale = 1): number {
	if (!st.selection) return -1;
	return hitShapeAt({x: p.x - st.selection.x, y: p.y - st.selection.y}, st.shapes, scaleOf(scale));
}

/** 当前工具的二级菜单（颜色 / 粗细 / 字号 / 遮罩强度）能不能改在选中的标注上。 */
export function restyleable(st: CaptureState, tool: Tool = st.tool): boolean {
	const s = selectedShape(st);
	if (!s) return false;
	if (tool === 'text') return s.type === 'text';
	if (tool === 'mosaic') return s.type === 'mask';
	if (tool === 'marker') return s.type === 'marker';
	if (tool === 'eraser' || tool === 'move') return false;
	if (tool === 'pen') return s.type === 'pen';
	return isStrokeShape(s);
}

/** 选中一处的标注（null = 取消选中）。 */
export function selectShape(st: CaptureState, index: number | null): CaptureState {
	if (st.phase !== 'selected') return st;
	return {...commitStyleEdit(st), selected: validIndex(st.shapes, index)};
}

/** 按在选中的标注上：开始拖动它。 */
export function beginShapeMove(st: CaptureState, p: Point): CaptureState {
	const s = selectedShape(st);
	if (st.phase !== 'selected' || !s) return st;
	return {...commitStyleEdit(st), phase: 'shapemove', anchor: p, shapeFrom: s};
}

/** 拖动中：标注整体跟着指针走，但不许拖出选区（画的时候就只在选区里画）。 */
export function updateShapeMove(st: CaptureState, p: Point, scale = 1): CaptureState {
	if (st.phase !== 'shapemove' || !st.anchor || !st.shapeFrom || !st.selection || st.selected === null) return st;
	const b = shapeBounds(st.shapeFrom, scaleOf(scale));
	const frame = selectionFrame(st.selection);
	// 裁剪过的标注可能已有一部分在框外，微调时允许移回，不能一步跳到边缘。
	const shift = (delta: number, lo: number, hi: number): number => Math.min(Math.max(0, hi), Math.max(Math.min(0, lo), delta));
	const dx = shift(p.x - st.anchor.x, frame.x - b.x, frame.x + frame.w - (b.x + b.w));
	const dy = shift(p.y - st.anchor.y, frame.y - b.y, frame.y + frame.h - (b.y + b.h));
	const shape = dx || dy ? moveShape(st.shapeFrom, dx, dy) : st.shapeFrom;
	return shape === st.shapes[st.selected] ? st : {...st, shapes: replaceShape(st.shapes, st.selected, shape)};
}

/** 松开：位置真的变了才提交。 */
export function endShapeMove(st: CaptureState): CaptureState {
	if (st.phase !== 'shapemove' || !st.shapeFrom || st.selected === null) return st;
	const base: CaptureState = {...st, phase: 'selected', anchor: null, shapeFrom: null};
	if (st.shapes[st.selected] === st.shapeFrom) return base;
	return {...base, ...recorded(st, {selection: st.selection, shapes: replaceShape(st.shapes, st.selected, st.shapeFrom)})};
}

/** 按在选中标注的选框手柄上：开始缩放它。 */
export function beginShapeResize(st: CaptureState, handle: Handle, p: Point, scale = 1): CaptureState {
	const s = selectedShape(st);
	if (st.phase !== 'selected' || !s) return st;
	return {...commitStyleEdit(st), phase: 'shaperesize', handle, anchor: p, shapeFrom: s, boxFrom: shapeBounds(s, scaleOf(scale))};
}

/** 把选框裁进选区里：标注只画在选区内，缩放也不能把它放大出去。 */
function boxInside(r: Rect, frame: Rect): Rect {
	const x = Math.max(frame.x, r.x), y = Math.max(frame.y, r.y);
	return {x, y, w: Math.max(0, Math.min(frame.x + frame.w, r.x + r.w) - x), h: Math.max(0, Math.min(frame.y + frame.h, r.y + r.h) - y)};
}

/** 拖动中：选框跟着手柄走（裁在选区里），标注等比摆进新选框。缩到比 MIN_SHAPE 还小的这一帧不生效。 */
export function updateShapeResize(st: CaptureState, p: Point): CaptureState {
	if (st.phase !== 'shaperesize' || !st.anchor || !st.boxFrom || !st.shapeFrom || !st.handle || !st.selection || st.selected === null) return st;
	const box = boxInside(resizeRect(st.boxFrom, st.handle, p.x - st.anchor.x, p.y - st.anchor.y), selectionFrame(st.selection));
	if (box.w < MIN_SHAPE || box.h < MIN_SHAPE) return st;
	return {...st, shapes: replaceShape(st.shapes, st.selected, resizeShapeBox(st.shapeFrom, st.boxFrom, box))};
}

/** 松开：形状真的变了才提交。 */
export function endShapeResize(st: CaptureState): CaptureState {
	if (st.phase !== 'shaperesize' || !st.shapeFrom || st.selected === null) return st;
	const base: CaptureState = {...st, phase: 'selected', anchor: null, handle: null, shapeFrom: null, boxFrom: null};
	if (st.shapes[st.selected] === st.shapeFrom) return base;
	return {...base, ...recorded(st, {selection: st.selection, shapes: replaceShape(st.shapes, st.selected, st.shapeFrom)})};
}

/** 删除选中的标注（Delete / Backspace）。 */
export function deleteSelectedShape(st: CaptureState): CaptureState {
	if (st.phase !== 'selected' || !selectedShape(st) || st.selected === null) return st;
	return {...st, ...withoutShape(st, st.selected), shapeFrom: null, boxFrom: null, styleFrom: null, ...recorded(st, snapshot(st))};
}

/** 复制选中的标注：副本错开一点落在旁边并成为选中标注（序号标的副本用下一个编号）。 */
export function duplicateSelectedShape(st: CaptureState, scale = 1): CaptureState {
	const s = selectedShape(st);
	if (st.phase !== 'selected' || !s || !st.selection || st.selected === null) return st;
	const ready = commitStyleEdit(st);
	const source = ready.shapes[st.selected];
	const frame = selectionFrame(st.selection);
	const b = shapeBounds(source, scaleOf(scale));
	// 默认往右下错开 10 像素；哪一侧出界就往哪一侧的反方向错。
	const step = 10 * scaleOf(scale);
	const dx = b.x + b.w + step <= frame.w ? step : -step, dy = b.y + b.h + step <= frame.h ? step : -step;
	const copy = source.type === 'marker' ? {...moveShape(source, dx, dy), n: nextMarkerNumber(ready.shapes)} : moveShape(source, dx, dy);
	const shapes = [...ready.shapes, copy];
	return {...ready, shapes, selected: shapes.length - 1, shapeFrom: null, boxFrom: null, ...recorded(ready, snapshot(ready))};
}

/** 方向键微移选中的标注（物理像素）；出了选区的位移被钳住。 */
export function nudgeSelectedShape(st: CaptureState, dx: number, dy: number, scale = 1): CaptureState {
	if (st.phase !== 'selected') return st;
	const begun = beginShapeMove(st, {x: 0, y: 0});
	if (begun.phase !== 'shapemove') return st;
	const moved = updateShapeMove(begun, {x: dx, y: dy}, scale);
	return endShapeMove(moved);
}

// ---- 工具与样式 ----

export function setTool(st: CaptureState, tool: Tool): CaptureState {
	// 操作进行中不换工具：原样返回同一个对象（调用方据此判断「什么都没发生」）。
	if (st.phase !== 'idle' && st.phase !== 'selected') return st;
	const ready = commitStyleEdit(st);
	if (ready === st && st.tool === tool) return st;
	// 换了工具：上一个选中标注的选框收起——新工具的二级菜单出的是它自己的选项，不再跟着旧标注走。
	return ready.tool === tool ? {...ready, tool} : {...ready, tool, selected: null, shapeFrom: null, boxFrom: null};
}

/** 形状档位：同时切到形状工具。 */
export function setShapeKind(st: CaptureState, kind: ShapeKind): CaptureState {
	if (st.phase !== 'idle' && st.phase !== 'selected') return st;
	const ready = setTool(st, 'shape');
	return ready.shapeKind === kind ? ready : {...ready, shapeKind: kind};
}

/** 样式设置只在选区落定（或还没选区）时生效；进行中的手势不插手。 */
function styleReady(st: CaptureState): boolean {
	return st.phase === 'idle' || st.phase === 'selected';
}

/** 把选中标注的样式改动落成一步历史（没有待提交的原样返回）。 */
function commitStyleEdit(st: CaptureState): CaptureState {
	if (!st.styleFrom || st.selected === null) return st.styleFrom ? {...st, styleFrom: null} : st;
	const index = validIndex(st.shapes, st.selected);
	if (index === null) return {...st, styleFrom: null, selected: null};
	return {...st, styleFrom: null, ...recorded(st, {selection: st.selection, shapes: replaceShape(st.shapes, index, st.styleFrom)})};
}

/** 改样式：既更新工具的当前档（下一笔用它），也直接改在选中的同类标注上。 */
function restyle(st: CaptureState, apply: (s: Shape) => Shape): CaptureState {
	const i = validIndex(st.shapes, st.selected);
	if (i === null) return st;
	const next = apply(st.shapes[i]);
	if (next === st.shapes[i]) return st;
	return {...st, styleFrom: st.styleFrom ?? st.shapes[i], shapes: replaceShape(st.shapes, i, next)};
}

export function setColor(st: CaptureState, color: string): CaptureState {
	if (!styleReady(st)) return st;
	return restyle({...st, color}, (s) => withColor(s, color));
}

export function setStrokeCss(st: CaptureState, strokeCss: number, scale = 1): CaptureState {
	if (!styleReady(st)) return st;
	const next = clampRange(STROKE_RANGE, strokeCss);
	return restyle({...st, strokeCss: next}, (s) => withWidth(s, next * scaleOf(scale)));
}

export function setFontSizeCss(st: CaptureState, fontSizeCss: number, scale = 1): CaptureState {
	if (!styleReady(st)) return st;
	const next = clampRange(FONT_RANGE, fontSizeCss);
	return restyle({...st, fontSizeCss: next}, (s) => withFontSize(s, next * scaleOf(scale)));
}

/** 线型：既更新工具档位，也改在选中的框线类标注上。 */
export function setLineStyle(st: CaptureState, lineStyle: LineStyle): CaptureState {
	if (!styleReady(st)) return st;
	return restyle(st.lineStyle === lineStyle ? st : {...st, lineStyle}, (s) => withLineStyle(s, lineStyle));
}

/** 箭头的头数：同上。 */
export function setArrowHeads(st: CaptureState, heads: ArrowHeads): CaptureState {
	if (!styleReady(st)) return st;
	return restyle(st.arrowHeads === heads ? st : {...st, arrowHeads: heads}, (s) => withArrowHeads(s, heads));
}

/** 画笔 / 荧光笔档位：只管下一笔，不改已画的笔迹。 */
export function setPenKind(st: CaptureState, penKind: PenKind): CaptureState {
	if (!styleReady(st)) return st;
	const picked = selectedShape(st);
	const ready = picked?.type === 'pen' && !!picked.highlight !== (penKind === 'highlighter') ? selectShape(st, null) : st;
	return ready.penKind === penKind ? ready : {...ready, penKind};
}

/** 荧光笔笔宽（CSS px 口径）；改在选中的荧光笔笔迹上。 */
export function setHighlightCss(st: CaptureState, highlightCss: number, scale = 1): CaptureState {
	if (!styleReady(st)) return st;
	const next = clampRange(HIGHLIGHT_RANGE, highlightCss);
	return restyle({...st, highlightCss: next}, (s) => (s.type === 'pen' && s.highlight ? withWidth(s, next * scaleOf(scale)) : s));
}

/** 文字底色块：开 / 关，也改在选中的文字上。 */
export function setTextBg(st: CaptureState, on: boolean): CaptureState {
	if (!styleReady(st)) return st;
	return restyle(st.textBg === on ? st : {...st, textBg: on}, (s) => withTextBg(s, on));
}

/** 序号标直径（CSS px 口径）；改在选中的序号标上。 */
export function setMarkerCss(st: CaptureState, markerCss: number, scale = 1): CaptureState {
	if (!styleReady(st)) return st;
	const next = clampRange(MARKER_RANGE, markerCss);
	return restyle({...st, markerCss: next}, (s) => withMarkerSize(s, next * scaleOf(scale)));
}

export function setMaskKind(st: CaptureState, maskKind: MaskKind): CaptureState {
	return styleReady(st) ? {...st, maskKind} : st;
}

export function setMaskStyle(st: CaptureState, maskStyle: MaskStyle): CaptureState {
	if (!styleReady(st)) return st;
	return restyle({...st, maskStyle}, (s) => (s.type === 'mask' && s.style !== maskStyle ? {...s, style: maskStyle} : s));
}

export function setMaskCss(st: CaptureState, maskCss: number, scale = 1): CaptureState {
	if (!styleReady(st)) return st;
	const next = clampRange(MASK_RANGE, maskCss);
	return restyle({...st, maskCss: next}, (s) => (s.type === 'mask' ? withMaskLevel(s, next * scaleOf(scale)) : s));
}

export function setBrushCss(st: CaptureState, brushCss: number): CaptureState {
	return styleReady(st) ? {...st, brushCss: clampRange(BRUSH_RANGE, brushCss)} : st;
}

/** 清除全部遮罩（马赛克 / 模糊），算一步历史。 */
export function clearMasks(st: CaptureState): CaptureState {
	if (st.phase !== 'selected') return st;
	const shapes = st.shapes.filter((s) => s.type !== 'mask');
	if (shapes.length === st.shapes.length) return st;
	// 选中的如果不是遮罩，它还选着：去掉前面的遮罩之后下标前移，按剩下的标注重算。
	const kept = st.selected !== null && st.shapes[st.selected] && st.shapes[st.selected].type !== 'mask'
		? st.shapes.slice(0, st.selected).filter((s) => s.type !== 'mask').length : null;
	return {...st, shapes, selected: kept, shapeFrom: null, boxFrom: null, styleFrom: null, ...recorded(st, snapshot(st))};
}

// ---- 历史 ----

/** 能否撤销 / 重做：只在选区落定（或还没选区）时，操作进行中不动历史。 */
export function canUndo(st: CaptureState): boolean {
	return (st.phase === 'idle' || st.phase === 'selected') && (st.past.length > 0 || st.styleFrom !== null);
}

export function canRedo(st: CaptureState): boolean {
	return (st.phase === 'idle' || st.phase === 'selected') && st.future.length > 0;
}

/** 撤销 / 重做之后选中态一律清空：标注数组已经换了一批，旧下标没有意义。 */
function settle(st: CaptureState, target: Snapshot, past: readonly Snapshot[], future: readonly Snapshot[]): CaptureState {
	return {
		...st, selection: target.selection, shapes: target.shapes, phase: target.selection ? 'selected' : 'idle',
		selected: null, shapeFrom: null, boxFrom: null, styleFrom: null, prev: null, past, future,
	};
}

export function undo(st: CaptureState): CaptureState {
	if (!canUndo(st)) return st;
	const committed = commitStyleEdit(st);
	return settle(committed, committed.past[committed.past.length - 1], committed.past.slice(0, -1), [...committed.future, snapshot(committed)].slice(-HISTORY_LIMIT));
}

export function redo(st: CaptureState): CaptureState {
	if (!canRedo(st)) return st;
	const committed = commitStyleEdit(st);
	if (committed.future.length === 0) return committed;
	const next = committed.future[committed.future.length - 1];
	return settle(committed, next, [...committed.past, snapshot(committed)].slice(-HISTORY_LIMIT), committed.future.slice(0, -1));
}

/** 导出计划：只有选区落定时可用。选区给拷贝——历史快照与它共用同一个对象，改了会一起变。 */
export function exportSelection(st: CaptureState): {selection: Rect; shapes: readonly Shape[]} | null {
	if (st.phase !== 'selected' || !st.selection || st.selection.w < MIN_SELECTION || st.selection.h < MIN_SELECTION) return null;
	return {selection: {...st.selection}, shapes: st.shapes};
}

/** 是否有进行中的手势（拖选 / 画 / 缩放 / 移动 / 拖动标注 / 擦除）。 */
export function gestureInProgress(st: CaptureState): boolean {
	return st.phase === 'dragging' || st.phase === 'drawing' || st.phase === 'resizing' || st.phase === 'moving'
		|| st.phase === 'shapemove' || st.phase === 'shaperesize' || st.phase === 'erasing';
}

/**
 * 进行中的操作半途取消（指针捕获丢失 / pointercancel / 没等到松手）：一切还原到这次操作开始
 * 之前，不入历史。没有进行中的操作时原样返回。
 */
export function cancelOperation(st: CaptureState): CaptureState {
	switch (st.phase) {
		case 'dragging': return cancelSelection(st);
		case 'drawing': return {...st, phase: 'selected', draft: null, anchorLocal: null};
		case 'typing': return {...st, phase: 'selected', draft: null, anchorLocal: null, editText: null};
		case 'erasing': return {...st, phase: 'selected', shapes: st.eraseFrom ?? st.shapes, eraseFrom: null};
		case 'resizing':
			return {...st, ...st.prev, phase: 'selected', prev: null, anchor: null, handle: null, moveFrom: null};
		case 'moving':
			return {...st, phase: 'selected', selection: st.moveFrom ?? st.selection, anchor: null, handle: null, moveFrom: null};
		case 'shapemove': case 'shaperesize': {
			const shapes = st.shapeFrom && st.selected !== null ? replaceShape(st.shapes, st.selected, st.shapeFrom) : st.shapes;
			return {...st, phase: 'selected', shapes, anchor: null, handle: null, shapeFrom: null, boxFrom: null};
		}
		default: return st;
	}
}
