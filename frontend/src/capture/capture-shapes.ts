// capture-shapes.ts：标注图形的模型与绘制（选区本地坐标，物理像素）。
//
// 图形存在**选区坐标系**里（原点 = 选区左上角）：整体移动选区时标注跟着走；导出时在离屏
// 画布上按同一坐标系重画，所见即所得。支持矩形 / 椭圆 / 箭头 / 画笔 / 文字 / 马赛克；
// 颜色与粗细是图形自己的属性，之后换工具不影响已画的。马赛克直接改写像素（破坏性），
// 导出产物里不含底图原像素（方案 §3.5）。

import {type Point, type Rect, rectFromPoints} from './capture-geometry.ts';

/** 箭头的几何（arrowHead 的入参）。 */
export type ArrowGeometry = {x1: number; y1: number; x2: number; y2: number; width: number};

/** 箭头的形状。 */
export type ArrowShape = {type: 'arrow'} & ArrowGeometry & {color: string};

export type Shape =
	| {type: 'rect'; x: number; y: number; w: number; h: number; color: string; width: number}
	| {type: 'ellipse'; x: number; y: number; w: number; h: number; color: string; width: number}
	| ArrowShape
	| {type: 'pen'; points: number[]; color: string; width: number}
	| {type: 'text'; x: number; y: number; text: string; color: string; size: number}
	| {type: 'mosaic'; x: number; y: number; w: number; h: number; block: number};

/** 拖拽成形的图形工具（文字是点击落点后输入，不走拖拽）。 */
export type DragTool = 'rect' | 'ellipse' | 'arrow' | 'mosaic';

/** 标注色板：红 / 橙 / 黄 / 绿 / 蓝 / 紫 / 白 / 黑，深浅背景上都找得到可用的。 */
export const CAPTURE_COLORS: readonly string[] = ['#FF3B30', '#FF9500', '#FFCC00', '#34C759', '#0A84FF', '#AF52DE', '#FFFFFF', '#000000'];
export const DEFAULT_COLOR: string = CAPTURE_COLORS[0];

/** 文字标注的字体栈（Canvas 与编辑输入框共用同一套，提交前后字形不跳）。 */
export const CAPTURE_TEXT_FONT = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif';
export const CAPTURE_TEXT_WEIGHT = 600;

/** 粗细 / 字号 / 马赛克块大小的档位（CSS px 口径）；落笔时由调用方乘 DPR。 */
export type SizePreset = {id: string; label: string; strokeCss: number; fontCss: number; mosaicCss: number};
export const CAPTURE_SIZE_PRESETS: readonly SizePreset[] = Object.freeze([
	{id: 's', label: '小', strokeCss: 2, fontCss: 16, mosaicCss: 10},
	{id: 'm', label: '中', strokeCss: 4, fontCss: 24, mosaicCss: 16},
	{id: 'l', label: '大', strokeCss: 7, fontCss: 34, mosaicCss: 24},
	{id: 'xl', label: '特大', strokeCss: 10, fontCss: 46, mosaicCss: 34},
]);
export const STROKE_WIDTHS_CSS: readonly number[] = CAPTURE_SIZE_PRESETS.map((preset) => preset.strokeCss);
export const DEFAULT_STROKE_CSS = STROKE_WIDTHS_CSS[0];
export const DEFAULT_FONT_CSS = CAPTURE_SIZE_PRESETS[0].fontCss;
export const DEFAULT_MOSAIC_CSS = CAPTURE_SIZE_PRESETS[0].mosaicCss;

/** 画笔相邻两点的最小间距（物理像素）：更近的点不记，免得节点数白涨。 */
const PEN_MIN_STEP = 1;

/** 拖拽成形的图形：矩形 / 椭圆取两点的外接框，箭头从起点指向终点，马赛克的 block = width。 */
export function shapeFromDrag(tool: DragTool, a: Point, b: Point, color: string, width: number): Shape {
	if (tool === 'arrow') return {type: 'arrow', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color, width};
	const r = rectFromPoints(a, b);
	if (tool === 'ellipse') return {type: 'ellipse', x: r.x, y: r.y, w: r.w, h: r.h, color, width};
	if (tool === 'mosaic') return {type: 'mosaic', x: r.x, y: r.y, w: r.w, h: r.h, block: Math.max(2, Math.round(width))};
	return {type: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, color, width};
}

export function beginPen(p: Point, color: string, width: number): Shape {
	return {type: 'pen', points: [p.x, p.y], color, width};
}

/** 文字标注的初始草稿：点击落点作为文字左上角，size 是物理像素字号。 */
export function beginTextShape(p: Point, color: string, size: number): Shape {
	return {type: 'text', x: p.x, y: p.y, text: '', color, size: Math.max(8, Math.round(size))};
}

/** Canvas 文字字体串（绘制与测量共用）。 */
export function captureTextFont(size: number): string {
	return CAPTURE_TEXT_WEIGHT + ' ' + Math.max(8, Math.round(size)) + 'px ' + CAPTURE_TEXT_FONT;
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
	// 其余描边图形向外扩半个线宽；马赛克不含描边；文字按字号给个保守框。
	if (s.type === 'text') {
		const lines = s.text.split('\n');
		const longest = Math.max(1, ...lines.map((line) => line.length));
		return {x: s.x, y: s.y, w: longest * s.size * 0.62, h: Math.max(1, lines.length) * s.size * 1.3};
	}
	if (s.type === 'mosaic') return {x: s.x, y: s.y, w: s.w, h: s.h};
	const pad = s.type === 'arrow' ? Math.max(s.width, Math.max(4 * scale, s.width * 1.75)) : s.width / 2;
	let base: Rect;
	if (s.type === 'rect' || s.type === 'ellipse') base = {x: s.x, y: s.y, w: s.w, h: s.h};
	else if (s.type === 'arrow') base = rectFromPoints({x: s.x1, y: s.y1}, {x: s.x2, y: s.y2});
	else {
		const xs: number[] = [], ys: number[] = [];
		for (let i = 0; i < s.points.length; i += 2) {
			xs.push(s.points[i]);
			ys.push(s.points[i + 1]);
		}
		base = rectFromPoints({x: Math.min(...xs), y: Math.min(...ys)}, {x: Math.max(...xs), y: Math.max(...ys)});
	}
	return {x: base.x - pad, y: base.y - pad, w: base.w + pad * 2, h: base.h + pad * 2};
}

/** 图形是否「什么都没画」：零尺寸的框 / 箭头，一个点都没有的画笔，空白文字。 */
export function isDegenerate(s: Shape): boolean {
	if (s.type === 'rect' || s.type === 'ellipse' || s.type === 'mosaic') return s.w < 1 || s.h < 1;
	if (s.type === 'arrow') return Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 1;
	if (s.type === 'text') return s.text.trim().length < 1;
	return s.points.length < 2;
}

/** 只建路径，不描边（箭头只描箭杆全长；头部三角与起点圆点由 drawShape 另画）。 */
export function traceShape(ctx: CanvasRenderingContext2D, s: Shape): void {
	ctx.beginPath();
	if (s.type === 'rect') {
		ctx.rect(s.x, s.y, s.w, s.h);
	} else if (s.type === 'ellipse') {
		ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, Math.PI * 2);
	} else if (s.type === 'arrow') {
		ctx.moveTo(s.x1, s.y1);
		ctx.lineTo(s.x2, s.y2);
	} else if (s.type === 'pen' && s.points.length >= 2) {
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
 * 马赛克：把矩形区域按 block 大小的格子取平均色再填回（破坏性像素化）。
 * 就地改写画布像素——调用方须保证底图已经画在当前画布上（遮罩预览与导出都是同一顺序）。
 */
export function drawMosaic(ctx: CanvasRenderingContext2D, s: Extract<Shape, {type: 'mosaic'}>): void {
	const x = Math.round(s.x), y = Math.round(s.y), w = Math.round(s.w), h = Math.round(s.h);
	if (w < 1 || h < 1) return;
	const block = Math.max(2, Math.round(s.block));
	try {
		const image = ctx.getImageData(x, y, w, h);
		const px = image.data;
		for (let cy = 0; cy < h; cy += block) {
			const yEnd = Math.min(h, cy + block);
			for (let cx = 0; cx < w; cx += block) {
				const xEnd = Math.min(w, cx + block);
				let r = 0, g = 0, b = 0, a = 0, n = 0;
				for (let yy = cy; yy < yEnd; yy += 1) {
					const row = yy * w;
					for (let xx = cx; xx < xEnd; xx += 1) {
						const i = (row + xx) * 4;
						r += px[i]; g += px[i + 1]; b += px[i + 2]; a += px[i + 3];
						n += 1;
					}
				}
				const rr = Math.round(r / n), gg = Math.round(g / n), bb = Math.round(b / n), aa = Math.round(a / n);
				for (let yy = cy; yy < yEnd; yy += 1) {
					const row = yy * w;
					for (let xx = cx; xx < xEnd; xx += 1) {
						const i = (row + xx) * 4;
						px[i] = rr; px[i + 1] = gg; px[i + 2] = bb; px[i + 3] = aa;
					}
				}
			}
		}
		ctx.putImageData(image, x, y);
	} catch (err) {
		// 忽略原因：画布被跨源污染时读不到像素——马赛克退化成不画（预览与导出都不报错）
		console.warn('马赛克绘制失败', err);
	}
}

/**
 * 描边 / 填字 / 像素化绘制。箭杆画到头部根部，另画实心三角头部与起点圆点；只有一个点的画笔画成圆点。
 * lineCap / lineJoin 由调用方设成 round（遮罩画布与导出画布口径一致）。scale 是绘制时的缩放比。
 */
export function drawShape(ctx: CanvasRenderingContext2D, s: Shape, scale: number): void {
	if (s.type === 'mosaic') {
		drawMosaic(ctx, s);
		return;
	}
	if (s.type === 'text') {
		ctx.fillStyle = s.color;
		ctx.font = captureTextFont(s.size);
		ctx.textBaseline = 'top';
		ctx.fillText(s.text, s.x, s.y);
		return;
	}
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
