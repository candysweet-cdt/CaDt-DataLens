// capture-flyout.ts：截图工具条的数据模型（纯函数，不碰 DOM）——有哪几个工具、哪个工具带二级菜单、
// 二级菜单里放什么（形状 / 画笔档位、线型、箭头头数、粗细 / 大小 / 强度滑杆、颜色、文字底色、
// 遮罩的落法与效果）。工具条本体（capture-toolbar.ts）只负责把这些画出来；这里可以在 node:test 里直接对账。
//
// 「选中即出选项」：选中了一个标注时，二级菜单的内容跟着那个标注走（而不是当前工具）——选中一个文字
// 就能直接调字号，不必先切到文字工具。菜单末尾随之出现删除 / 复制；标注与当前工具不是一类时，首行
// 多一个它的类型图标，点一下切到那个工具。

import {type CaptureState, type Tool, selectedShape} from '../capture-state.ts';
import {
	type ArrowHeads, type LineStyle, type PenKind, type Shape, type ShapeKind,
	BRUSH_RANGE, FONT_RANGE, HIGHLIGHT_RANGE, MARKER_RANGE, MASK_RANGE, STROKE_RANGE, clampRange,
} from '../capture-shapes.ts';

export type ToolMeta = {tool: Tool; icon: string; label: string; key: string; /** 带下拉（档位 / 落法）的工具画小箭头。 */ chevron: boolean};

/** 工具条上的工具，左到右。选择、橡皮擦没有选项，其余都带二级菜单。 */
export const TOOL_META: readonly ToolMeta[] = [
	{tool: 'move', icon: 'cursor', label: '选择 / 移动', key: 'V', chevron: false},
	{tool: 'shape', icon: 'square', label: '形状', key: 'S', chevron: true},
	{tool: 'arrow', icon: 'arrow-up-right', label: '箭头', key: 'A', chevron: true},
	{tool: 'pen', icon: 'pen', label: '画笔', key: 'P', chevron: true},
	{tool: 'marker', icon: 'number', label: '序号标', key: 'N', chevron: true},
	{tool: 'text', icon: 'text', label: '文字', key: 'T', chevron: true},
	{tool: 'mosaic', icon: 'mosaic', label: '马赛克', key: 'M', chevron: true},
	{tool: 'eraser', icon: 'eraser', label: '橡皮擦', key: 'E', chevron: false},
];

/** 形状工具的档位（合并成一个按钮的下拉）：矩形 / 椭圆 / 直线 / 实心矩形 / 实心椭圆。 */
export const SHAPE_KIND_META: ReadonlyArray<{kind: ShapeKind; icon: string; label: string}> = [
	{kind: 'rect', icon: 'square', label: '矩形'},
	{kind: 'ellipse', icon: 'circle', label: '椭圆'},
	{kind: 'line', icon: 'line', label: '直线'},
	{kind: 'rect-fill', icon: 'square-fill', label: '实心矩形'},
	{kind: 'ellipse-fill', icon: 'circle-fill', label: '实心椭圆'},
];

/** 画笔工具的档位：画笔 / 荧光笔。 */
export const PEN_KIND_META: ReadonlyArray<{kind: PenKind; icon: string; label: string}> = [
	{kind: 'pen', icon: 'pen', label: '画笔'},
	{kind: 'highlighter', icon: 'highlight', label: '荧光笔'},
];

/** 框线的线型（形状 / 箭头的二级菜单里单选）。 */
export const LINE_STYLE_META: ReadonlyArray<{style: LineStyle; label: string}> = [
	{style: 'solid', label: '实线'},
	{style: 'dash', label: '虚线'},
];

/** 箭头两端的头（箭头的二级菜单里单选）。 */
export const ARROW_HEADS_META: ReadonlyArray<{heads: ArrowHeads; label: string}> = [
	{heads: 'single', label: '单头'},
	{heads: 'double', label: '双头'},
];

/** 遮罩的落法与效果（马赛克工具的二级菜单里两组单选）。 */
export const MASK_KIND_META: ReadonlyArray<{kind: 'region' | 'stroke'; label: string}> = [
	{kind: 'region', label: '区域'},
	{kind: 'stroke', label: '涂抹'},
];
export const MASK_STYLE_META: ReadonlyArray<{style: 'pixel' | 'blur'; label: string}> = [
	{style: 'pixel', label: '马赛克'},
	{style: 'blur', label: '模糊'},
];

/** 标注归哪个工具管：二级菜单按它出选项。 */
export function toolOfShape(shape: Shape): Tool {
	switch (shape.type) {
		case 'rect': case 'ellipse': case 'line': return 'shape';
		case 'arrow': return 'arrow';
		case 'pen': return 'pen';
		case 'marker': return 'marker';
		case 'text': return 'text';
		default: return 'mosaic';
	}
}

/** 工具按钮上的图标：形状 / 画笔工具显示当前档位。 */
export function toolIcon(tool: Tool, shapeKind: ShapeKind, penKind: PenKind = 'pen'): string {
	if (tool === 'shape') return SHAPE_KIND_META.find((meta) => meta.kind === shapeKind)?.icon ?? 'square';
	if (tool === 'pen') return PEN_KIND_META.find((meta) => meta.kind === penKind)?.icon ?? 'pen';
	return TOOL_META.find((meta) => meta.tool === tool)?.icon ?? 'cursor';
}

/** 「选中的标注属于哪个工具」的类型图标：按标注自己的类型给（矩形 / 椭圆 / 直线各是各的）。 */
export function shapeTypeIcon(shape: Shape): string {
	switch (shape.type) {
		case 'rect': return shape.fill ? 'square-fill' : 'square';
		case 'ellipse': return shape.fill ? 'circle-fill' : 'circle';
		case 'line': return 'line';
		case 'arrow': return 'arrow-up-right';
		case 'pen': return shape.highlight ? 'highlight' : 'pen';
		case 'marker': return 'number';
		case 'text': return 'text';
		default: return 'mosaic';
	}
}

/** 带二级菜单的工具：选择、橡皮擦没有自己的选项（选择工具下点中标注时，出的是那个标注的选项）。 */
export function hasFlyout(tool: Tool): boolean {
	return tool !== 'move' && tool !== 'eraser';
}

/** 此刻该不该有二级菜单：带选项的工具照常；选择工具下要有选中的标注；橡皮擦从不。 */
export function flyoutWanted(st: CaptureState): boolean {
	if (hasFlyout(st.tool)) return true;
	return st.tool === 'move' && !!selectedShape(st);
}

export type SliderSpec = {label: string; min: number; max: number; value: number};

/** 二级菜单的内容清单：工具条据此决定画哪几行、滑杆的范围与当前值。 */
export interface FlyoutModel {
	/** 二级菜单此刻归属的工具（选中了标注时是那个标注自己的工具）。 */
	tool: Tool;
	/** 菜单内容来自选中的标注、且与当前工具不是一类：首行显示它的类型图标，点一下切过去。 */
	picked: boolean;
	/** 有选中的标注：菜单末尾出现删除 / 复制。 */
	actions: boolean;
	/** 形状档位行（仅形状工具）。 */
	kinds: boolean;
	/** 画笔档位行（仅画笔工具）。 */
	penKinds: boolean;
	/** 线型单选（形状 / 箭头）。 */
	lineStyle: boolean;
	/** 单头 / 双头单选（仅箭头）。 */
	heads: boolean;
	/** 粗细（形状 / 箭头 / 画笔 / 荧光笔）、大小（文字 / 序号标）或强度（马赛克：像素化的格子 / 模糊的半径）。 */
	slider: SliderSpec | null;
	/** 涂抹笔刷直径（仅马赛克的涂抹落法）。 */
	brush: SliderSpec | null;
	/** 颜色（带描边 / 文字的工具）。 */
	color: boolean;
	/** 文字底色开关（仅文字）。 */
	textBg: boolean;
	/** 遮罩的落法与效果两组单选 + 清除（仅马赛克工具）。 */
	mask: boolean;
	/** 能清除的遮罩是否存在。 */
	canClear: boolean;
}

const NO_OPTIONS = {kinds: false, penKinds: false, lineStyle: false, heads: false, textBg: false};

/**
 * 二级菜单的内容清单：工具条据此决定画哪几行、滑杆的范围与当前值。scale 是显示器的缩放比——标注上的
 * 粗细 / 字号存的是物理像素，滑杆按 CSS 像素显示，要换算回去。
 */
export function flyoutModel(st: CaptureState, scale = 1): FlyoutModel {
	const empty: FlyoutModel = {tool: st.tool, picked: false, actions: false, ...NO_OPTIONS, slider: null, brush: null, color: false, mask: false, canClear: false};
	if (!flyoutWanted(st)) return empty;
	const pickedShape = selectedShape(st);
	const tool = pickedShape ? toolOfShape(pickedShape) : st.tool;
	const base: FlyoutModel = {
		...empty, tool,
		picked: !!pickedShape && tool !== st.tool,
		actions: !!pickedShape,
	};
	// 滑杆显示的是「动了它会改到谁」的取值：有选中的标注就是它的，否则是工具档位。以前一律取工具档位——
	// 选中的矩形线宽是 10、滑杆却停在 4，一拖先跳回滑杆的位置；而同一张菜单里的线型 / 头数 / 底色是按选中标注显示的。
	const css = (px: number): number => Math.round(px / (scale > 0 ? scale : 1));
	const p = pickedShape;
	const lineWidth = (ok: boolean): number | null => (ok && p && 'width' in p ? css(p.width) : null);
	const dotSize = (ok: boolean): number | null => (ok && p && (p.type === 'marker' || p.type === 'text') ? css(p.size) : null);
	const stroke = {label: '粗细', ...STROKE_RANGE, value: st.strokeCss};
	const strokeOf = (ok: boolean): typeof stroke => ({...stroke, value: lineWidth(ok) ?? st.strokeCss});
	switch (tool) {
		case 'shape':
			return {...base, kinds: true, lineStyle: true, slider: strokeOf(p?.type === 'rect' || p?.type === 'ellipse' || p?.type === 'line'), color: true};
		case 'arrow':
			return {...base, lineStyle: true, heads: true, slider: strokeOf(p?.type === 'arrow'), color: true};
		case 'pen': {
			// 荧光笔档位下滑杆调的是笔宽（另一段范围），普通画笔调线宽。
			const highlighter = p ? p.type === 'pen' && p.highlight === true : st.penKind === 'highlighter';
			const mine = p?.type === 'pen';
			return {...base, penKinds: true, color: true,
				slider: highlighter
					? {label: '笔宽', ...HIGHLIGHT_RANGE, value: lineWidth(mine) ?? st.highlightCss}
					: strokeOf(mine)};
		}
		case 'marker':
			return {...base, slider: {label: '大小', ...MARKER_RANGE, value: dotSize(p?.type === 'marker') ?? st.markerCss}, color: true};
		case 'text':
			return {...base, slider: {label: '大小', ...FONT_RANGE, value: dotSize(p?.type === 'text') ?? st.fontSizeCss}, color: true, textBg: true};
		default:
			return {
				...base,
				slider: {label: st.maskStyle === 'blur' ? '强度' : '像素', ...MASK_RANGE, value: p?.type === 'mask' ? css(p.level) : st.maskCss},
				brush: st.maskKind === 'stroke' ? {label: '笔刷', ...BRUSH_RANGE, value: st.brushCss} : null,
				color: false, mask: true, canClear: st.shapes.some((s) => s.type === 'mask'),
			};
	}
}

/** 二级菜单的结构键：它没变时只同步取值（滑杆正被拖着不能重建），变了才整块重画。 */
export function flyoutStructureKey(model: FlyoutModel): string {
	return [
		model.tool, model.picked, model.actions, model.kinds, model.penKinds, model.lineStyle, model.heads, model.color, model.textBg, model.mask,
		model.brush ? 'brush' : '', model.slider?.label ?? '',
	].join('|');
}

/** 滑杆读数：整数。 */
export function sliderLabel(value: number): string {
	return String(Math.round(value));
}

/** 把滑杆上来的数值收进它的范围。 */
export function sliderValue(spec: SliderSpec, raw: number): number {
	return clampRange({min: spec.min, max: spec.max}, raw);
}
