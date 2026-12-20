// capture-shapes.ts：标注图形的模型与绘制（选区本地坐标，物理像素）。
//
// 图形存在**选区坐标系**里（原点 = 选区左上角）：整体移动选区时标注跟着走；导出时在离屏
// 画布上按同一坐标系重画，所见即所得。P0 三种：矩形、箭头、画笔；椭圆 / 文字 / 马赛克等
// 随 P1 再加（方案 §2.2）。颜色与线宽是图形自己的属性，之后换工具不影响已画的。

import {type Point, type Rect, rectFromPoints} from './capture-geometry.ts';

/** 箭头的几何（arrowHead 的入参）。 */
export type ArrowGeometry = {x1: number; y1: number; x2: number; y2: number; width: number};

/** 箭头的形状。 */
export type ArrowShape = {type: 'arrow'} & ArrowGeometry & {color: string};

export type Shape =
	| {type: 'rect'; x: number; y: number; w: number; h: number; color: string; width: number}
	| ArrowShape
	| {type: 'pen'; points: number[]; color: string; width: number};

/** 标注色板：红 / 橙 / 绿 / 蓝 / 白，深浅背景上都看得清。 */
export const CAPTURE_COLORS: readonly string[] = ['#FF3B30', '#FF9500', '#34C759', '#0A84FF', '#FFFFFF'];
export const DEFAULT_COLOR: string = CAPTURE_COLORS[0];

/** 线宽档位（CSS px 口径）：落笔时乘 DPR 换成物理像素，导出原样写。 */
export const STROKE_WIDTHS_CSS: readonly number[] = [2, 4, 7];
export const DEFAULT_STROKE_CSS = 2;

/** 画笔相邻两点的最小间距（物理像素）：更近的点不记，免得节点数白涨。 */
const PEN_MIN_STEP = 1;

/** 拖拽成形的图形：矩形取两点的外接框，箭头从起点指向终点。 */
export function shapeFromDrag(tool: 'rect' | 'arrow', a: Point, b: Point, color: string, width: number): Shape {
	if (tool === 'arrow') return {type: 'arrow', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color, width};
	const r = rectFromPoints(a, b);
	return {type: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, color, width};
}

export function beginPen(p: Point, color: string, width: number): Shape {
	return {type: 'pen', points: [p.x, p.y], color, width};
}

/** 画笔续点；与上一点太近时原样返回（不产生新对象）。 */
export function extendPen(shape: Shape, p: Point): Shape {
	if (shape.type !== 'pen') return shape;
	const n = shape.points.length;
	if (Math.abs(shape.points[n - 2] - p.x) < PEN_MIN_STEP && Math.abs(shape.points[n - 1] - p.y) < PEN_MIN_STEP) return shape;
	return {...shape, points: [...shape.points, p.x, p.y]};
}

/** 把点钳在矩形内：标注只画在选区里。 */
export function clampPointToRect(p: Point, r: Rect): Point {
	return {x: Math.min(r.x + r.w, Math.max(r.x, p.x)), y: Math.min(r.y + r.h, Math.max(r.y, p.y))};
}

/** 图形的外接框：擦除与局部重绘的范围用它。scale 是绘制时的缩放比（箭头头部的下限按 CSS 口径给）。 */
export function shapeBounds(s: Shape, scale: number): Rect {
	// 箭头要包住头部三角（半宽可达线宽的 1.75 倍、且不小于 4 CSS px）与起点圆点（半径 = 线宽）；
	// 其余图形向外扩半个线宽。
	const pad = s.type === 'arrow' ? Math.max(s.width, Math.max(4 * scale, s.width * 1.75)) : s.width / 2;
	let base: Rect;
	if (s.type === 'rect') base = {x: s.x, y: s.y, w: s.w, h: s.h};
	else if (s.type === 'arrow') base = rectFromPoints({x: s.x1, y: s.y1}, {x: s.x2, y: s.y2});
	else {
		const xs: number[] = [], ys: number[] = [];
		for (let i = 0; i < s.points.length; i += 2) {
			xs.push(s.points[i]);
			ys.push(s.points[i + 1]);
		}
		base = rectFromPoints({x: Math.min(...xs), y: Math.min(...ys)}, {x: Math.max(...xs), y: Math.max(...ys)});
	}
	return {x: base.x - pad, y: base.y - pad, w: base.w + pad*2, h: base.h + pad*2};
}

/** 图形是否「什么都没画」：零尺寸的矩形 / 箭头，或一个点都没有的画笔。 */
export function isDegenerate(s: Shape): boolean {
	if (s.type === 'rect') return s.w < 1 || s.h < 1;
	if (s.type === 'arrow') return Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 1;
	return s.points.length < 2;
}

/** 只建路径，不描边（箭头只描箭杆全长；头部三角与起点圆点由 drawShape 另画）。 */
export function traceShape(ctx: CanvasRenderingContext2D, s: Shape): void {
	ctx.beginPath();
	if (s.type === 'rect') {
		ctx.rect(s.x, s.y, s.w, s.h);
	} else if (s.type === 'arrow') {
		ctx.moveTo(s.x1, s.y1);
		ctx.lineTo(s.x2, s.y2);
	} else if (s.points.length >= 2) {
		ctx.moveTo(s.points[0], s.points[1]);
		for (let i = 2; i < s.points.length; i += 2) ctx.lineTo(s.points[i], s.points[i + 1]);
	}
}

/**
 * 箭头头部的尺寸（物理像素）。scale 是绘制时的缩放比：长度与半宽随线宽放大，下限按 CSS 口径
 * 给定再乘 scale——同一个线宽档在 100% / 150% 屏上观感一致（下限写成固定物理像素的话，
 * 高 DPI 屏上头部反而更小）。长度不超过箭杆长度；箭杆比头部还短时半宽同比例收窄。
 */
export function arrowHead(s: ArrowGeometry, scale: number): {length: number; half: number; ux: number; uy: number} | null {
	const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
	if (len < 1) return null;
	const k = scale > 0 ? scale : 1;
	const full = Math.max(10 * k, s.width * 3.5);
	const length = Math.min(full, len);
	return {length, half: Math.max(4 * k, s.width * 1.75) * length / full, ux: (s.x2 - s.x1) / len, uy: (s.y2 - s.y1) / len};
}

/**
 * 描边绘制。箭杆画到头部根部，另画实心三角头部与起点圆点；只有一个点的画笔画成圆点。
 * lineCap / lineJoin 由调用方设成 round（遮罩画布与导出画布口径一致）。scale 是绘制时的缩放比。
 */
export function drawShape(ctx: CanvasRenderingContext2D, s: Shape, scale: number): void {
	ctx.strokeStyle = s.color;
	ctx.fillStyle = s.color;
	ctx.lineWidth = s.width;
	if (s.type === 'arrow') {
		const head = arrowHead(s, scale);
		if (!head) return;
		ctx.beginPath();
		ctx.moveTo(s.x1, s.y1);
		ctx.lineTo(s.x2 - head.ux * head.length, s.y2 - head.uy * head.length);
		ctx.stroke();
		ctx.beginPath();
		ctx.moveTo(s.x2, s.y2);
		ctx.lineTo(s.x2 - head.ux * head.length - head.uy * head.half, s.y2 - head.uy * head.length + head.ux * head.half);
		ctx.lineTo(s.x2 - head.ux * head.length + head.uy * head.half, s.y2 - head.uy * head.length - head.ux * head.half);
		ctx.closePath();
		ctx.fill();
		ctx.beginPath();
		ctx.arc(s.x1, s.y1, s.width, 0, Math.PI * 2);
		ctx.fill();
		return;
	}
	if (s.type === 'pen' && s.points.length === 2) {
		ctx.beginPath();
		ctx.arc(s.points[0], s.points[1], s.width / 2, 0, Math.PI * 2);
		ctx.fill();
		return;
	}
	traceShape(ctx, s);
	ctx.stroke();
}
