// capture-shapes.ts：标注图形的模型与绘制（选区本地坐标，物理像素）。
//
// 图形存在**选区坐标系**里（原点 = 选区左上角）：整体移动选区时标注跟着走；导出时在离屏
// 画布上按同一坐标系重画，所见即所得。支持矩形 / 椭圆 / 直线（可实心）/ 箭头 / 画笔 / 文字 /
// 遮罩（马赛克或模糊，整块区域或沿笔迹涂抹）。颜色与粗细是图形自己的属性，之后换工具不影响
// 已画的。遮罩直接改写像素（破坏性），导出产物里不含底图原像素（方案 §3.5）。

import {type Point, type Rect, distanceToSegment, rectFromPoints} from './capture-geometry.ts';

/** 箭头的几何（arrowHead 的入参）。 */
export type ArrowGeometry = {x1: number; y1: number; x2: number; y2: number; width: number};

/** 箭头两端的头：single = 只有终点一个头；double = 起点也有。缺省（属性不写）按 single。 */
export type ArrowHeads = 'single' | 'double';

/** 箭头的形状。 */
export type ArrowShape = {type: 'arrow'} & ArrowGeometry & {color: string; dash?: boolean; heads?: ArrowHeads};

/** 序号标：实心圆里一个自动递增的数字（圆心在 x / y，直径 size）。 */
export type MarkerShape = {type: 'marker'; x: number; y: number; n: number; color: string; size: number};

/** 遮罩的两种效果：pixel = 像素化（马赛克），blur = 高斯模糊。 */
export type MaskStyle = 'pixel' | 'blur';

/** 遮罩的两种落法：region = 拖一个矩形，stroke = 拿笔刷沿笔迹涂抹。 */
export type MaskKind = 'region' | 'stroke';

/** 遮罩标注：x / y / w / h 是它的外接框（区域 = 矩形本身，涂抹 = 笔迹各点围成的框）。 */
export type MaskShape = {
	type: 'mask';
	style: MaskStyle;
	kind: MaskKind;
	x: number;
	y: number;
	w: number;
	h: number;
	/** 强度（物理像素）：像素化是格子边长，模糊是半径。 */
	level: number;
	/** 笔刷直径（物理像素，仅涂抹用）。 */
	size: number;
	/** 笔迹各点（区域为空数组）。 */
	points: number[];
};

// dash / heads / highlight / bg 都只在「非默认」时才写上这个属性：默认形状的对象形状与升级前
// 逐字段一致，深比较的测试与历史快照不受影响。
export type Shape =
	| {type: 'rect'; x: number; y: number; w: number; h: number; color: string; width: number; fill: boolean; dash?: boolean}
	| {type: 'ellipse'; x: number; y: number; w: number; h: number; color: string; width: number; fill: boolean; dash?: boolean}
	| {type: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; width: number; dash?: boolean}
	| ArrowShape
	| {type: 'pen'; points: number[]; color: string; width: number; highlight?: boolean}
	| {type: 'text'; x: number; y: number; text: string; color: string; size: number; bg?: boolean}
	| MarkerShape
	| MaskShape;

/** 形状工具的线型：实线 / 虚线。 */
export type LineStyle = 'solid' | 'dash';

/** 画笔工具的档位：普通画笔 / 荧光笔（宽、半透明、正片叠底，盖得住下面的字又看得清）。 */
export type PenKind = 'pen' | 'highlighter';

/** 形状工具的档位：矩形 / 椭圆 / 直线 / 实心矩形 / 实心椭圆（合并成一个按钮的下拉）。 */
export type ShapeKind = 'rect' | 'ellipse' | 'line' | 'rect-fill' | 'ellipse-fill';
export const SHAPE_KINDS: readonly ShapeKind[] = ['rect', 'ellipse', 'line', 'rect-fill', 'ellipse-fill'];

/** 拖拽成形的图形工具（文字是点击落点后输入，遮罩另有一套）。 */
export type DragTool = 'rect' | 'ellipse' | 'line' | 'arrow';

/** 标注色板：红 / 橙 / 黄 / 绿 / 蓝 / 紫 / 白 / 黑，深浅背景上都找得到可用的。 */
export const CAPTURE_COLORS: readonly string[] = ['#FF3B30', '#FF9500', '#FFCC00', '#34C759', '#0A84FF', '#AF52DE', '#FFFFFF', '#000000'];
export const DEFAULT_COLOR: string = CAPTURE_COLORS[0];

/** 文字标注的字体栈（Canvas 与编辑输入框共用同一套，提交前后字形不跳）。 */
export const CAPTURE_TEXT_FONT = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif';
export const CAPTURE_TEXT_WEIGHT = 600;

/** 滑杆范围（CSS px 口径）；落笔时由调用方乘 DPR。 */
export type Range = {min: number; max: number};
export const STROKE_RANGE: Range = {min: 1, max: 20};
export const FONT_RANGE: Range = {min: 12, max: 96};
export const MASK_RANGE: Range = {min: 4, max: 40};
export const BRUSH_RANGE: Range = {min: 6, max: 80};
export const MARKER_RANGE: Range = {min: 16, max: 80};
/** 荧光笔的笔宽（CSS px）：比画笔宽得多，划过去的整行字都盖得住。 */
export const HIGHLIGHT_RANGE: Range = {min: 8, max: 40};
export const DEFAULT_STROKE_CSS = 4;
export const DEFAULT_FONT_CSS = 24;
export const DEFAULT_MOSAIC_CSS = 10;
export const DEFAULT_BRUSH_CSS = 30;
export const DEFAULT_MARKER_CSS = 28;
export const DEFAULT_HIGHLIGHT_CSS = 16;

/** 荧光笔的不透明度与正片叠底：半透明的彩色叠在字上，底下的内容仍然读得出来。 */
export const HIGHLIGHT_ALPHA = 0.45;

/** 文字底色块的不透明度（与文字同色）；内边距按字号的比例给。 */
export const TEXT_BG_ALPHA = 0.3;
const TEXT_BG_PAD = 0.18;

/** 文字的行高（字号的倍数）：单行时文字块的近似高度。 */
export const TEXT_LINE_HEIGHT = 1.3;

/** 把数值收进滑杆范围并取整（非有限数回落到下限）。 */
export function clampRange(r: Range, v: number): number {
	const n = Math.round(Number.isFinite(v) ? v : r.min);
	return Math.min(r.max, Math.max(r.min, n));
}

/** 画笔相邻两点的最小间距（物理像素）：更近的点不记，免得节点数白涨。 */
const PEN_MIN_STEP = 1;

/** 遮罩描边命中的容差（CSS px，随 DPR 放大）。 */
const HIT_TOLERANCE_CSS = 4;

/** 形状档位 → 拖拽成形的工具与是否实心。 */
export function kindToDrag(kind: ShapeKind): {tool: DragTool; fill: boolean} {
	return {tool: kind === 'ellipse' || kind === 'ellipse-fill' ? 'ellipse' : kind === 'line' ? 'line' : 'rect', fill: kind.endsWith('-fill')};
}

/** 拖拽成形的图形：矩形 / 椭圆 / 直线取两点的外接框，箭头从起点指向终点。dash / heads 只在非默认时写上。 */
export function shapeFromDrag(tool: DragTool, a: Point, b: Point, color: string, width: number, fill = false, dash = false, heads: ArrowHeads = 'single'): Shape {
	if (tool === 'arrow') {
		const arrow: ArrowShape = {type: 'arrow', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color, width};
		if (dash) arrow.dash = true;
		if (heads === 'double') arrow.heads = 'double';
		return arrow;
	}
	if (tool === 'line') {
		const line: Shape = {type: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color, width};
		return dash ? {...line, dash: true} : line;
	}
	const r = rectFromPoints(a, b);
	if (tool === 'ellipse') return {type: 'ellipse', x: r.x, y: r.y, w: r.w, h: r.h, color, width, fill, ...(dash ? {dash: true} : {})};
	return {type: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, color, width, fill, ...(dash ? {dash: true} : {})};
}

export function beginPen(p: Point, color: string, width: number, highlight = false): Shape {
	return {type: 'pen', points: [p.x, p.y], color, width, ...(highlight ? {highlight: true} : {})};
}

/** 序号标落在 p（圆心）：n 是它显示的数字，size 是直径（物理像素）。 */
export function beginMarker(p: Point, n: number, color: string, size: number): MarkerShape {
	return {type: 'marker', x: p.x, y: p.y, n: Math.max(1, Math.round(n)), color, size: Math.max(8, Math.round(size))};
}

/** 画笔续点；与上一点太近时原样返回（不产生新对象）。 */
export function extendPen(shape: Shape, p: Point): Shape {
	if (shape.type !== 'pen') return shape;
	const n = shape.points.length;
	if (Math.abs(shape.points[n - 2] - p.x) < PEN_MIN_STEP && Math.abs(shape.points[n - 1] - p.y) < PEN_MIN_STEP) return shape;
	return {...shape, points: [...shape.points, p.x, p.y]};
}

/** 文字标注的初始草稿：点击落点作为文字左上角，size 是物理像素字号。bg 为真时带上底色块（二级菜单的「底色」开着时新落的文字带底色）。 */
export function beginTextShape(p: Point, color: string, size: number, bg = false): Shape {
	// bg 只在开着时写上：默认形状的对象形状与升级前逐字段一致（见上面的类型注释）。
	return {type: 'text', x: p.x, y: p.y, text: '', color, size: Math.max(8, Math.round(size)), ...(bg ? {bg: true} : {})};
}

/** 遮罩区域：两点的外接框。level 是物理像素的格子边长或模糊半径。 */
export function maskRegionFromDrag(a: Point, b: Point, style: MaskStyle, level: number): MaskShape {
	const r = rectFromPoints(a, b);
	return {type: 'mask', style, kind: 'region', x: r.x, y: r.y, w: r.w, h: r.h, level, size: 0, points: []};
}

/** 涂抹落笔：单点也是一个点按（画成圆点），之后每续一点同步外接框。 */
export function beginMaskStroke(p: Point, size: number, style: MaskStyle, level: number): MaskShape {
	return {type: 'mask', style, kind: 'stroke', x: p.x, y: p.y, w: 0, h: 0, level, size, points: [p.x, p.y]};
}

export function extendMaskStroke(s: MaskShape, p: Point): MaskShape {
	const n = s.points.length;
	if (Math.abs(s.points[n - 2] - p.x) < PEN_MIN_STEP && Math.abs(s.points[n - 1] - p.y) < PEN_MIN_STEP) return s;
	const points = [...s.points, p.x, p.y];
	const r = strokeBounds(points);
	return {...s, points, x: r.x, y: r.y, w: r.w, h: r.h};
}

/** 笔迹各点围成的框（单点退化为零尺寸）。 */
function strokeBounds(points: readonly number[]): Rect {
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (let i = 0; i < points.length; i += 2) {
		minX = Math.min(minX, points[i]);
		maxX = Math.max(maxX, points[i]);
		minY = Math.min(minY, points[i + 1]);
		maxY = Math.max(maxY, points[i + 1]);
	}
	return {x: minX, y: minY, w: maxX - minX, h: maxY - minY};
}

/** 把点钳在矩形内：标注只画在选区里。 */
export function clampPointToRect(p: Point, r: Rect): Point {
	return {x: Math.min(r.x + r.w, Math.max(r.x, p.x)), y: Math.min(r.y + r.h, Math.max(r.y, p.y))};
}

/** 遮罩真正盖住像素的范围：区域就是矩形本身，涂抹是笔迹外扩半个笔刷。 */
export function maskRegion(s: MaskShape): Rect {
	const half = s.kind === 'stroke' ? s.size / 2 : 0;
	return {x: s.x - half, y: s.y - half, w: s.w + half * 2, h: s.h + half * 2};
}

/** 图形的外接框：选框、擦除与局部重绘的范围用它。scale 是绘制时的缩放比（箭头头部的下限按 CSS 口径给）。 */
export function shapeBounds(s: Shape, scale: number): Rect {
	// 箭头要包住头部三角（半宽可达线宽的 1.75 倍、且不小于 4 CSS px）与起点圆点（半径 = 线宽）；
	// 其余描边图形向外扩半个线宽；遮罩取它盖住像素的范围；序号标是圆的外接方框；文字按字号给个保守框。
	if (s.type === 'text') {
		const lines = s.text.split('\n');
		const widest = Math.max(1, ...lines.map(textLineWidth));
		return {x: s.x, y: s.y, w: widest * s.size, h: Math.max(1, lines.length) * s.size * TEXT_LINE_HEIGHT};
	}
	if (s.type === 'marker') return {x: s.x - s.size / 2, y: s.y - s.size / 2, w: s.size, h: s.size};
	if (s.type === 'mask') return maskRegion(s);
	// 线状标注（直线 / 箭头 / 画笔）的选框至少留 6 CSS px 的边：贴着线的话，选框的边手柄会盖住整条中线，
	// 点着线去拖就成了缩放（手柄命中半径是 4 CSS px）。
	const pad = s.type === 'arrow' ? Math.max(s.width, 6 * scale, 4 * scale, s.width * 1.75) : Math.max(s.width / 2, 6 * scale);
	let base: Rect;
	if (s.type === 'rect' || s.type === 'ellipse') base = {x: s.x, y: s.y, w: s.w, h: s.h};
	else if (s.type === 'arrow' || s.type === 'line') base = rectFromPoints({x: s.x1, y: s.y1}, {x: s.x2, y: s.y2});
	else base = strokeBounds(s.points);
	return {x: base.x - pad, y: base.y - pad, w: base.w + pad * 2, h: base.h + pad * 2};
}

/** 一行文字的宽度（em）：CJK 与全角字符按一个字宽、其余按拉丁字母的平均字宽估。 */
function textLineWidth(line: string): number {
	let units = 0;
	for (const ch of line) units += ch.charCodeAt(0) > 0x2e7f ? 1 : 0.62;
	return units;
}

/** 图形是否「什么都没画」：零尺寸的框 / 箭头 / 直线 / 遮罩区域，一个点都没有的画笔与涂抹，空白文字。序号标落下了就算。 */
export function isDegenerate(s: Shape): boolean {
	if (s.type === 'marker') return false;
	if (s.type === 'rect' || s.type === 'ellipse') return s.w < 1 || s.h < 1;
	if (s.type === 'arrow' || s.type === 'line') return Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 1;
	if (s.type === 'text') return s.text.trim().length < 1;
	if (s.type === 'mask') return s.kind === 'region' ? s.w < 1 || s.h < 1 : s.points.length < 2;
	return s.points.length < 2;
}

// ---- 命中（点选标注） ----

export type ShapeHit = 'stroke' | 'inside';

function strokeTolerance(width: number, scale: number): number {
	return Math.max(HIT_TOLERANCE_CSS * (scale > 0 ? scale : 1), width / 2);
}

/** 点是否压在图形上：'stroke' = 描边 / 实心图形 / 文字（优先认领），'inside' = 空心框的内部，null = 没碰到。 */
export function hitShape(p: Point, s: Shape, scale: number): ShapeHit | null {
	const k = scale > 0 ? scale : 1;
	const tol = HIT_TOLERANCE_CSS * k;
	if (s.type === 'rect' || s.type === 'ellipse') {
		const inside = p.x >= s.x - tol && p.x <= s.x + s.w + tol && p.y >= s.y - tol && p.y <= s.y + s.h + tol;
		if (!inside) return null;
		if (s.fill) return 'inside';
		if (s.type === 'rect') {
			const edge = Math.min(Math.abs(p.x - s.x), Math.abs(p.x - (s.x + s.w)), Math.abs(p.y - s.y), Math.abs(p.y - (s.y + s.h)));
			return edge <= strokeTolerance(s.width, k) ? 'stroke' : 'inside';
		}
		const rx = Math.max(0.5, s.w / 2), ry = Math.max(0.5, s.h / 2);
		const d = Math.hypot((p.x - (s.x + rx)) / rx, (p.y - (s.y + ry)) / ry);
		return Math.abs(d - 1) * Math.min(rx, ry) <= strokeTolerance(s.width, k) ? 'stroke' : d < 1 ? 'inside' : null;
	}
	if (s.type === 'marker') return Math.hypot(p.x - s.x, p.y - s.y) <= s.size / 2 + tol ? 'stroke' : null;
	if (s.type === 'text') {
		const b = shapeBounds(s, k);
		return p.x >= b.x - tol && p.x <= b.x + b.w + tol && p.y >= b.y - tol && p.y <= b.y + b.h + tol ? 'stroke' : null;
	}
	if (s.type === 'mask') {
		if (s.kind === 'stroke') return s.points.length >= 2 && strokeDistance(p, s.points) <= strokeTolerance(s.size, k) ? 'stroke' : null;
		const inside = p.x >= s.x - tol && p.x <= s.x + s.w + tol && p.y >= s.y - tol && p.y <= s.y + s.h + tol;
		return inside ? 'inside' : null;
	}
	if (s.type === 'pen') return s.points.length >= 2 && strokeDistance(p, s.points) <= strokeTolerance(s.width, k) ? 'stroke' : null;
	const a = {x: s.x1, y: s.y1}, b = {x: s.x2, y: s.y2};
	const t = strokeTolerance(s.width, k);
	if (distanceToSegment(p, a, b) <= t) return 'stroke';
	if (s.type === 'arrow') {
		const head = arrowHead(s, k);
		if (head) {
			const tip = {x: s.x2, y: s.y2};
			const bx = s.x2 - head.ux * head.length, by = s.y2 - head.uy * head.length;
			const wing = (sign: number): Point => ({x: bx + head.uy * head.half * sign, y: by - head.ux * head.half * sign});
			if (distanceToSegment(p, tip, wing(1)) <= t || distanceToSegment(p, tip, wing(-1)) <= t) return 'stroke';
		}
	}
	return null;
}

function strokeDistance(p: Point, points: readonly number[]): number {
	let best = Infinity;
	for (let i = 0; i + 3 < points.length; i += 2) {
		best = Math.min(best, distanceToSegment(p, {x: points[i], y: points[i + 1]}, {x: points[i + 2], y: points[i + 3]}));
	}
	return best;
}

/** 点选标注：自上而下（后画的在上）先找描边压中的，没有再找空心框内部包住的；都没中返回 -1。 */
export function hitShapeAt(p: Point, shapes: readonly Shape[], scale: number): number {
	let inside = -1;
	for (let i = shapes.length - 1; i >= 0; i -= 1) {
		const hit = hitShape(p, shapes[i], scale);
		if (hit === 'stroke') return i;
		if (hit === 'inside' && inside < 0) inside = i;
	}
	return inside;
}

// ---- 移动 / 缩放 / 改样式 ----

export function moveShape(s: Shape, dx: number, dy: number): Shape {
	if (s.type === 'marker') return {...s, x: s.x + dx, y: s.y + dy};
	if (s.type === 'rect' || s.type === 'ellipse') return {...s, x: s.x + dx, y: s.y + dy};
	if (s.type === 'text') return {...s, x: s.x + dx, y: s.y + dy};
	if (s.type === 'mask') {
		return {...s, x: s.x + dx, y: s.y + dy, points: s.points.map((v, i) => v + (i % 2 === 0 ? dx : dy))};
	}
	if (s.type === 'arrow' || s.type === 'line') return {...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy};
	return {...s, points: s.points.map((v, i) => v + (i % 2 === 0 ? dx : dy))};
}

/** 把一串点从 from 框等比摆进 to 框。 */
function mappedPoints(points: readonly number[], from: Rect, to: Rect): number[] {
	const sx = from.w > 0 ? to.w / from.w : 1, sy = from.h > 0 ? to.h / from.h : 1;
	return points.map((v, i) => (i % 2 === 0 ? to.x + (v - from.x) * sx : to.y + (v - from.y) * sy));
}

/** 把图形从 from 框等比摆进 to 框（选框的八个手柄拖动时用）：位置与尺寸按比例换算，文字按高度改字号。 */
export function resizeShapeBox(s: Shape, from: Rect, to: Rect): Shape {
	if (s.type === 'rect' || s.type === 'ellipse') return {...s, x: to.x, y: to.y, w: to.w, h: to.h};
	if (s.type === 'text') return {...s, x: to.x, y: to.y, size: Math.max(8, Math.round(s.size * (from.h > 0 ? to.h / from.h : 1)))};
	if (s.type === 'marker') {
		// 圆心落在新框正中，直径按两轴里缩得少的那个走（选框被拉成长方形时圆不变成椭圆）。
		const k = from.w > 0 && from.h > 0 ? Math.min(to.w / from.w, to.h / from.h) : 1;
		return {...s, x: to.x + to.w / 2, y: to.y + to.h / 2, size: Math.max(8, Math.round(s.size * k))};
	}
	if (s.type === 'mask') {
		if (s.kind === 'region') return {...s, x: to.x, y: to.y, w: to.w, h: to.h};
		// 涂抹的 from / to 含笔刷外扩，笔迹本身只按中心点的框换算。
		const half = s.size / 2;
		const inner = (r: Rect): Rect => ({x: r.x + half, y: r.y + half, w: Math.max(0, r.w - s.size), h: Math.max(0, r.h - s.size)});
		const points = mappedPoints(s.points, inner(from), inner(to));
		const b = strokeBounds(points);
		return {...s, points, x: b.x, y: b.y, w: b.w, h: b.h};
	}
	if (s.type === 'arrow' || s.type === 'line') {
		const [x1, y1, x2, y2] = mappedPoints([s.x1, s.y1, s.x2, s.y2], from, to);
		return {...s, x1, y1, x2, y2};
	}
	return {...s, points: mappedPoints(s.points, from, to)};
}

/** 能改颜色与粗细的描边类图形（矩形 / 椭圆 / 直线 / 箭头 / 画笔）；序号标没有线宽，大小另走 withMarkerSize。 */
export type StrokeShape = Exclude<Shape, Extract<Shape, {type: 'text'}> | MaskShape | MarkerShape>;

export function isStrokeShape(s: Shape): s is StrokeShape {
	return s.type !== 'text' && s.type !== 'mask' && s.type !== 'marker';
}

export function withColor(s: Shape, color: string): Shape {
	return s.type === 'mask' ? s : {...s, color};
}

/** width 是物理像素线宽。 */
export function withWidth(s: Shape, width: number): Shape {
	return isStrokeShape(s) ? {...s, width: Math.max(1, Math.round(width))} : s;
}

/** size 是物理像素字号。 */
export function withFontSize(s: Shape, size: number): Shape {
	return s.type === 'text' ? {...s, size: Math.max(8, Math.round(size))} : s;
}

/** size 是序号标的直径（物理像素）。 */
export function withMarkerSize(s: Shape, size: number): Shape {
	return s.type === 'marker' ? {...s, size: Math.max(8, Math.round(size))} : s;
}

/** level 是物理像素的格子边长或模糊半径。 */
export function withMaskLevel(s: Shape, level: number): Shape {
	return s.type === 'mask' ? {...s, level: Math.max(2, Math.round(level))} : s;
}

/** 图形当前的线型（矩形 / 椭圆 / 直线 / 箭头有虚线；其余恒为实线）。 */
export function lineStyleOf(s: Shape): LineStyle {
	return 'dash' in s && s.dash ? 'dash' : 'solid';
}

/** 改线型：只对有框线的图形生效；实线把 dash 属性去掉（默认形状不带这个键）。 */
export function withLineStyle(s: Shape, style: LineStyle): Shape {
	if (s.type !== 'rect' && s.type !== 'ellipse' && s.type !== 'line' && s.type !== 'arrow') return s;
	if (lineStyleOf(s) === style) return s;
	const {dash: _drop, ...rest} = s;
	return style === 'dash' ? {...rest, dash: true} : rest;
}

/** 箭头的头（单头 / 双头）；非箭头原样返回。单头把 heads 属性去掉。 */
export function withArrowHeads(s: Shape, heads: ArrowHeads): Shape {
	if (s.type !== 'arrow') return s;
	const current: ArrowHeads = s.heads ?? 'single';
	if (current === heads) return s;
	const {heads: _drop, ...rest} = s;
	return heads === 'double' ? {...rest, heads: 'double'} : rest;
}

/** 文字底色块开 / 关；非文字原样返回。关把 bg 属性去掉。 */
export function withTextBg(s: Shape, on: boolean): Shape {
	if (s.type !== 'text' || !!s.bg === on) return s;
	const {bg: _drop, ...rest} = s;
	return on ? {...rest, bg: true} : rest;
}

/** Canvas 文字字体串（绘制与测量共用）。 */
export function captureTextFont(size: number): string {
	return CAPTURE_TEXT_WEIGHT + ' ' + Math.max(8, Math.round(size)) + 'px ' + CAPTURE_TEXT_FONT;
}

/** 只建路径，不描边（箭头只描箭杆全长；头部三角与起点圆点由 drawShape 另画）。 */
export function traceShape(ctx: CanvasRenderingContext2D, s: Shape): void {
	ctx.beginPath();
	if (s.type === 'rect') {
		ctx.rect(s.x, s.y, s.w, s.h);
	} else if (s.type === 'ellipse') {
		ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, Math.PI * 2);
	} else if (s.type === 'arrow' || s.type === 'line') {
		ctx.moveTo(s.x1, s.y1);
		ctx.lineTo(s.x2, s.y2);
	} else if (s.type === 'pen' && s.points.length >= 2) {
		tracePen(ctx, s.points);
	} else if (s.type === 'mask' && s.kind === 'stroke') {
		tracePolyline(ctx, s.points, 0, 0);
	}
}

function tracePolyline(ctx: CanvasRenderingContext2D, points: readonly number[], dx: number, dy: number): void {
	ctx.moveTo(points[0] + dx, points[1] + dy);
	for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i] + dx, points[i + 1] + dy);
}

/** 画笔的笔迹走「中点二次贝塞尔」：各点当控制点、相邻两点的中点当端点，折线就成了顺滑的曲线。 */
function tracePen(ctx: CanvasRenderingContext2D, points: readonly number[]): void {
	const n = points.length >> 1;
	ctx.moveTo(points[0], points[1]);
	if (n === 2) {
		ctx.lineTo(points[2], points[3]);
		return;
	}
	for (let i = 1; i < n - 1; i++) {
		const x = points[2 * i], y = points[2 * i + 1];
		ctx.quadraticCurveTo(x, y, (x + points[2 * i + 2]) / 2, (y + points[2 * i + 3]) / 2);
	}
	ctx.lineTo(points[2 * n - 2], points[2 * n - 1]);
}

/** 虚线的节与隙（物理像素）：随线宽放大，细线也有 3 像素的下限，不然密得看不出是虚线。 */
function dashPattern(width: number): number[] {
	return [Math.max(3, width * 3), Math.max(3, width * 2)];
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
 * 像素化一张整幅暂存画布：按 block 大小的格子取平均色再填回（破坏性像素化）。
 * 格线对齐主画布的原点（offsetX / offsetY 是暂存画布在主画布里的位置）：涂抹时外接框一直在变，
 * 格子若跟着框走就会一边涂一边闪。
 */
function pixelate(ctx: CanvasRenderingContext2D, w: number, h: number, blockPx: number, offsetX: number, offsetY: number): void {
	const block = Math.max(2, Math.round(blockPx));
	// 第一格可能被原点切掉一截：从画布外的那条格线起算。
	const startX = block - (((offsetX % block) + block) % block);
	const startY = block - (((offsetY % block) + block) % block);
	try {
		const image = ctx.getImageData(0, 0, w, h);
		const px = image.data;
		for (let y0 = -startY; y0 < h; y0 += block) {
			const cy = Math.max(0, y0), yEnd = Math.min(h, y0 + block);
			if (yEnd <= cy) continue;
			for (let x0 = -startX; x0 < w; x0 += block) {
				const cx = Math.max(0, x0), xEnd = Math.min(w, x0 + block);
				if (xEnd <= cx) continue;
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
		ctx.putImageData(image, 0, 0);
	} catch (err) {
		// 忽略原因：画布被跨源污染时读不到像素——像素化退化成不画（预览与导出都不报错）
		console.warn('马赛克绘制失败', err);
	}
}

/**
 * 遮罩（马赛克 / 模糊）。效果一律先画在一张暂存画布上再合成回主画布：读像素与模糊只动暂存，
 * 涂抹再拿笔迹描边当蒙版只留下盖住的部分。调用方须保证底图与更早的标注已经画在 ctx 上
 * （遮罩预览与导出是同一顺序）。scratch 由调用方持有复用（涂抹 / 模糊每帧都要用）。
 */
export function drawMask(ctx: CanvasRenderingContext2D, s: MaskShape, scratch?: HTMLCanvasElement): void {
	if (isDegenerate(s)) return;
	const blur = s.style === 'blur';
	const level = Math.max(2, Math.round(s.level));
	const margin = blur ? level * 3 : 0;
	const b = maskRegion(s);
	// 取样区 = 遮罩盖住的范围 + 模糊余量，钳在画布内；到不了画布的（全在外面）不画。
	const cw = ctx.canvas.width, ch = ctx.canvas.height;
	const x = Math.max(0, Math.floor(b.x - margin)), y = Math.max(0, Math.floor(b.y - margin));
	const right = Math.min(cw, Math.ceil(b.x + b.w + margin)), bottom = Math.min(ch, Math.ceil(b.y + b.h + margin));
	const w = right - x, h = bottom - y;
	if (w < 1 || h < 1) return;
	const canvas = scratch ?? ctx.canvas.ownerDocument.createElement('canvas');
	if (canvas.width !== w) canvas.width = w;
	if (canvas.height !== h) canvas.height = h;
	const sc = canvas.getContext('2d');
	if (!sc) return;
	sc.setTransform(1, 0, 0, 1, 0, 0);
	sc.filter = 'none';
	sc.globalCompositeOperation = 'source-over';
	sc.clearRect(0, 0, w, h);
	if (!blur) sc.drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h);
	if (blur) {
		// 直接带着滤镜从主画布取：取样区贴着画布边缘的那一侧，模糊核会采到画布外的透明、
		// 在边缘留下一圈发暗的边——把同一块再环绕平铺画几份，把核的触角补足。
		sc.filter = 'blur(' + level + 'px)';
		const xs = x === 0 || right === cw ? [-w, 0, w] : [0];
		const ys = y === 0 || bottom === ch ? [-h, 0, h] : [0];
		for (const dy of ys) {
			for (const dx of xs) sc.drawImage(ctx.canvas, x, y, w, h, dx, dy, w, h);
		}
		sc.filter = 'none';
	} else pixelate(sc, w, h, level, x, y);
	// 模糊的取样区比遮罩本身大一圈余量、涂抹的取样区是笔迹的外接框：都只留遮罩真正盖住的像素
	//（像素化的区域取样区就是它自己，不用裁）。
	if (s.kind === 'stroke') {
		sc.globalCompositeOperation = 'destination-in';
		sc.fillStyle = '#000';
		sc.strokeStyle = '#000';
		sc.lineCap = 'round';
		sc.lineJoin = 'round';
		sc.lineWidth = Math.max(1, s.size);
		if (s.points.length === 2) {
			sc.beginPath();
			sc.arc(s.points[0] - x, s.points[1] - y, s.size / 2, 0, Math.PI * 2);
			sc.fill();
		} else {
			sc.beginPath();
			tracePolyline(sc, s.points, -x, -y);
			sc.stroke();
		}
	} else if (blur) {
		sc.globalCompositeOperation = 'destination-in';
		sc.fillStyle = '#000';
		sc.fillRect(s.x - x, s.y - y, s.w, s.h);
	}
	ctx.drawImage(canvas, x, y);
}

/**
 * 描边 / 填字 / 序号标 / 遮罩绘制。虚线按图形自己的线型设；荧光笔走半透明正片叠底；箭杆画到头部根部，
 * 另画实心三角头部（双头时起点也是一个头，否则是起点圆点）；只有一个点的画笔画成圆点。
 * lineCap / lineJoin 由调用方设成 round（遮罩画布与导出画布口径一致）。scale 是绘制时的缩放比。
 */
export function drawShape(ctx: CanvasRenderingContext2D, s: Shape, scale: number, scratch?: HTMLCanvasElement): void {
	if (s.type === 'mask') {
		drawMask(ctx, s, scratch);
		return;
	}
	if (s.type === 'text') {
		drawText(ctx, s);
		return;
	}
	if (s.type === 'marker') {
		drawMarker(ctx, s);
		return;
	}
	const highlight = s.type === 'pen' && s.highlight === true;
	if (highlight) {
		ctx.save();
		ctx.globalCompositeOperation = 'multiply';
		ctx.globalAlpha = HIGHLIGHT_ALPHA;
	}
	ctx.strokeStyle = s.color;
	ctx.fillStyle = s.color;
	ctx.lineWidth = s.width;
	const dash = lineStyleOf(s) === 'dash';
	if (dash) ctx.setLineDash(dashPattern(s.width));
	if (s.type === 'arrow') {
		drawArrow(ctx, s, scale);
	} else if (s.type === 'pen' && s.points.length === 2) {
		ctx.beginPath();
		ctx.arc(s.points[0], s.points[1], s.width / 2, 0, Math.PI * 2);
		ctx.fill();
	} else {
		traceShape(ctx, s);
		ctx.stroke();
		if ((s.type === 'rect' || s.type === 'ellipse') && s.fill) ctx.fill();
	}
	if (dash) ctx.setLineDash([]);
	if (highlight) ctx.restore();
}

function drawArrow(ctx: CanvasRenderingContext2D, s: ArrowShape, scale: number): void {
	const head = arrowHead(s, scale);
	if (!head) return;
	const double = (s.heads ?? 'single') === 'double';
	// 箭杆两端都止于头部根部（单头的起点那一端没有头，画到起点）。
	const tail = double ? head.length : 0;
	ctx.beginPath();
	ctx.moveTo(s.x1 + head.ux * tail, s.y1 + head.uy * tail);
	ctx.lineTo(s.x2 - head.ux * head.length, s.y2 - head.uy * head.length);
	ctx.stroke();
	drawArrowHead(ctx, s.x2, s.y2, head.ux, head.uy, head.length, head.half);
	if (double) {
		drawArrowHead(ctx, s.x1, s.y1, -head.ux, -head.uy, head.length, head.half);
		return;
	}
	ctx.beginPath();
	ctx.arc(s.x1, s.y1, s.width, 0, Math.PI * 2);
	ctx.fill();
}

/** 实心三角头：尖端在 (x, y)，(ux, uy) 是从杆指向尖端的方向。 */
function drawArrowHead(ctx: CanvasRenderingContext2D, x: number, y: number, ux: number, uy: number, length: number, half: number): void {
	const bx = x - ux * length, by = y - uy * length;
	ctx.beginPath();
	ctx.moveTo(x, y);
	ctx.lineTo(bx - uy * half, by + ux * half);
	ctx.lineTo(bx + uy * half, by - ux * half);
	ctx.closePath();
	ctx.fill();
}

/** 序号标：实心圆 + 居中的数字；数字的颜色按圆的亮度取黑或白，黄 / 白的圆上也是清楚的。 */
function drawMarker(ctx: CanvasRenderingContext2D, s: MarkerShape): void {
	ctx.fillStyle = s.color;
	ctx.beginPath();
	ctx.arc(s.x, s.y, Math.max(4, s.size) / 2, 0, Math.PI * 2);
	ctx.fill();
	const digits = String(s.n).length;
	const font = s.size * (digits < 2 ? 0.6 : digits < 3 ? 0.5 : 0.4);
	ctx.fillStyle = colorLuma(s.color) > 0.6 ? '#000' : '#fff';
	ctx.font = captureTextFont(Math.round(font));
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	ctx.fillText(String(s.n), s.x, s.y);
	// 其余绘制都按左对齐、顶基线画：这里改过的一律复位。
	ctx.textAlign = 'left';
	ctx.textBaseline = 'top';
}

/** #RGB / #RRGGBB 的相对亮度（0–1）；解析不出来按 0（深色，配白字）。 */
export function colorLuma(color: string): number {
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color).trim());
	if (!hex) return 0;
	let h = hex[1];
	if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
	const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

type TextShape = Extract<Shape, {type: 'text'}>;

/** 文字：按行画（换行符分行，行高 = 字号 × TEXT_LINE_HEIGHT）；开了底色先在后面垫一块与文字同色的半透明块。 */
function drawText(ctx: CanvasRenderingContext2D, s: TextShape): void {
	const lines = s.text.split('\n');
	ctx.font = captureTextFont(s.size);
	ctx.textBaseline = 'top';
	if (s.bg) drawTextBackdrop(ctx, s, lines);
	ctx.fillStyle = s.color;
	for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], s.x, s.y + i * s.size * TEXT_LINE_HEIGHT);
}

/** 文字底色块：宽度按实测（画布读不到字宽时退回估算），四边留一点内边距，圆角。 */
function drawTextBackdrop(ctx: CanvasRenderingContext2D, s: TextShape, lines: string[]): void {
	let widest = 1;
	if (typeof ctx.measureText === 'function') {
		for (const line of lines) widest = Math.max(widest, ctx.measureText(line).width);
	} else {
		widest = Math.max(1, ...lines.map(textLineWidth)) * s.size;
	}
	// 内边距取到 0.1 像素：字号 × 比例会带出一长串浮点尾数，画到画布上没有意义。
	const pad = Math.round(s.size * TEXT_BG_PAD * 10) / 10;
	const x = s.x - pad, y = s.y, w = widest + pad * 2, h = lines.length * s.size * TEXT_LINE_HEIGHT;
	const alpha = ctx.globalAlpha;
	ctx.globalAlpha = alpha * TEXT_BG_ALPHA;
	ctx.fillStyle = s.color;
	ctx.beginPath();
	const rounded = ctx as CanvasRenderingContext2D & {roundRect?: (x: number, y: number, w: number, h: number, r?: number) => void};
	if (typeof rounded.roundRect === 'function') rounded.roundRect(x, y, w, h, Math.min(6, pad));
	else ctx.rect(x, y, w, h);
	ctx.fill();
	ctx.globalAlpha = alpha;
}
