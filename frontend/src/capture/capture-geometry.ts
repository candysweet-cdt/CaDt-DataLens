// capture-geometry.ts：截图遮罩的纯几何——坐标换算、选区钳制、手柄命中与缩放。
//
// 全链路以**物理像素**为真源（本屏本地坐标）：界面坐标（CSS px）只在事件入口乘一次
// devicePixelRatio，导出时不再换算，选区边界与冻结帧的像素一一对齐。
// P0 的选区不出屏：所有钳制都以「本屏」为界（跨屏拖选见方案 §3.9 的 P1 主从页）。

export type Point = {x: number; y: number};
export type Rect = {x: number; y: number; w: number; h: number};
export type Bounds = {w: number; h: number};

/** 选区的 8 个调整手柄：四角与四边。 */
export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLES: readonly Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** 手柄命中半径（CSS px）：随 DPR 放大，高 DPI 屏上触感不变。 */
export const HANDLE_RADIUS_CSS = 7;

/** 拖选小于这个尺寸（物理像素）视为点击，不进入标注。 */
export const MIN_SELECTION = 3;

/** 有效缩放比：devicePixelRatio 缺失或非法时按 1。 */
export function scaleOf(dpr: number): number {
	return dpr > 0 ? dpr : 1;
}

/** 任意两个角点围成的矩形（自动归一，宽高非负）。 */
export function rectFromPoints(a: Point, b: Point): Rect {
	return {x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y)};
}

/** CSS px 坐标 → 物理像素（取整，不留亚像素选区）。 */
export function toPhysical(clientX: number, clientY: number, dpr: number): Point {
	const scale = scaleOf(dpr);
	return {x: Math.round(clientX * scale), y: Math.round(clientY * scale)};
}

/** 物理像素 → CSS px（给 DOM 定位用）。 */
export function toCss(p: Point, dpr: number): Point {
	const scale = scaleOf(dpr);
	return {x: p.x / scale, y: p.y / scale};
}

/** 把点钳制在 [0, max] 内。 */
export function clampPoint(p: Point, bounds: Bounds): Point {
	return {x: Math.min(bounds.w, Math.max(0, p.x)), y: Math.min(bounds.h, Math.max(0, p.y))};
}

/** 点是否落在矩形内（左闭右开）。 */
export function pointInRect(p: Point, r: Rect): boolean {
	return p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
}

/** 把矩形钳制到本屏内；钳完没有面积（完全在屏外）返回 null。选区与缩放用它：尺寸可以变。 */
export function clampRect(r: Rect, bounds: Bounds): Rect | null {
	// NaN 进来时下面的大小比较全是 false，会原样放行一个 NaN 矩形——先挡住。
	if (![r.x, r.y, r.w, r.h, bounds.w, bounds.h].every(Number.isFinite)) return null;
	const x = Math.max(0, r.x), y = Math.max(0, r.y);
	const right = Math.min(bounds.w, r.x + r.w), bottom = Math.min(bounds.h, r.y + r.h);
	if (right <= x || bottom <= y) return null;
	return {x, y, w: right - x, h: bottom - y};
}

/**
 * 平移着钳制：尺寸不变，位置被限制在本屏内（移动选区用它）。与 clampRect 的区别是
 * 选区整体被拖出屏幕时不会「没有交集」——而是停在屏幕边缘。选区比屏还大时对齐到原点。
 */
export function clampRectInside(r: Rect, bounds: Bounds): Rect {
	const maxX = Math.max(0, bounds.w - r.w), maxY = Math.max(0, bounds.h - r.h);
	return {x: Math.min(maxX, Math.max(0, r.x)), y: Math.min(maxY, Math.max(0, r.y)), w: r.w, h: r.h};
}

/** 手柄命中：先四角、再四边，都不中返回 null。 */
export function handleAt(p: Point, sel: Rect, dpr: number): Handle | null {
	const r = HANDLE_RADIUS_CSS * scaleOf(dpr);
	const left = sel.x, right = sel.x + sel.w, top = sel.y, bottom = sel.y + sel.h;
	const nearX = (x: number): boolean => Math.abs(p.x - x) <= r;
	const nearY = (y: number): boolean => Math.abs(p.y - y) <= r;
	const withinX = p.x >= left - r && p.x <= right + r;
	const withinY = p.y >= top - r && p.y <= bottom + r;
	if (nearX(left) && nearY(top)) return 'nw';
	if (nearX(right) && nearY(top)) return 'ne';
	if (nearX(left) && nearY(bottom)) return 'sw';
	if (nearX(right) && nearY(bottom)) return 'se';
	if (nearY(top) && withinX) return 'n';
	if (nearY(bottom) && withinX) return 's';
	if (nearX(left) && withinY) return 'w';
	if (nearX(right) && withinY) return 'e';
	return null;
}

/** 拖动手柄：对边 / 对角固定，被拖的边或角随位移移动；越过锚点时自然翻转。 */
export function resizeRect(start: Rect, handle: Handle, dx: number, dy: number): Rect {
	const left = start.x, top = start.y, right = start.x + start.w, bottom = start.y + start.h;
	return rectFromPoints(
		{x: handle.includes('w') ? left + dx : left, y: handle.includes('n') ? top + dy : top},
		{x: handle.includes('e') ? right + dx : right, y: handle.includes('s') ? bottom + dy : bottom},
	);
}

/** 各手柄对应的鼠标指针。 */
export function cursorForHandle(handle: Handle | null): string {
	switch (handle) {
		case 'nw': case 'se': return 'nwse-resize';
		case 'ne': case 'sw': return 'nesw-resize';
		case 'n': case 's': return 'ns-resize';
		case 'e': case 'w': return 'ew-resize';
		default: return 'crosshair';
	}
}

/** 手柄在选区上的锚点（0–1，给 CSS 定位）。 */
export function handleAnchor(handle: Handle): Point {
	return {
		x: handle.includes('w') ? 0 : handle.includes('e') ? 1 : 0.5,
		y: handle.includes('n') ? 0 : handle.includes('s') ? 1 : 0.5,
	};
}

/** 工具条与选区的间距（CSS px）。 */
export const TOOLBAR_GAP_CSS = 8;

/** 工具条相对选区的落位。 */
export type ToolbarPlacement = 'below' | 'above' | 'inside';

/**
 * 工具条放选区下方 / 上方 / 选区内侧：默认在下方；下方放不下（贴屏底）且上方放得下就翻上去；
 * 两边都放不下时贴选区底边内侧。整屏选区（单击桌面、单击最大化窗口都会选中整屏）与近整屏
 * 选区走最后一种——否则工具条落到屏幕外，复制 / 保存 / 撤销按钮一个都看不见。
 */
export function toolbarPlacement(sel: Rect, dpr: number, viewportCssH: number, toolbarCssH: number): ToolbarPlacement {
	const scale = scaleOf(dpr);
	const need = TOOLBAR_GAP_CSS + toolbarCssH;
	if ((sel.y + sel.h) / scale + need <= viewportCssH) return 'below';
	if (sel.y / scale >= need) return 'above';
	return 'inside';
}

/**
 * 放大镜跟随指针（全部 CSS px）：默认在右下，贴右 / 贴下就翻到左 / 上，不出屏。
 * box 是放大镜整体的实测尺寸（画布 + 下面的色值条），不是画布边长——按画布算的话贴底时色值条被裁掉。
 */
export function magnifierAnchor(pointerCss: Point, box: Bounds, viewportCssW: number, viewportCssH: number): Point {
	const gap = 18;
	let x = pointerCss.x + gap;
	let y = pointerCss.y + gap;
	if (x + box.w > viewportCssW) x = pointerCss.x - gap - box.w;
	if (y + box.h > viewportCssH) y = pointerCss.y - gap - box.h;
	return {x: Math.max(0, Math.min(x, viewportCssW - box.w)), y: Math.max(0, Math.min(y, viewportCssH - box.h))};
}
