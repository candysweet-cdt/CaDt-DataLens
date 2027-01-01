// capture-toolbar.ts：截图工具条与它的二级菜单（建 DOM、摆位、拖动）。
//
//   抓手、选择与标注工具、撤销重做、识别与分享、保存 / 取消 / 复制。
//                  └ 二级菜单：形状 / 画笔档位、线型、箭头头数、粗细 / 大小 / 笔宽滑杆、颜色、文字底色；
//                              马赛克的落法 / 效果 / 笔刷 / 强度 / 清除；选中了标注时末尾另有删除 / 复制
//
// 粗细、大小、颜色不占工具条：选中带选项的工具时展开二级菜单，再点一下该工具收起；画图时它不收走
// （QQ / 微信的形态）。选中了一个标注，二级菜单的内容跟着那个标注走（见 capture-flyout.ts）。
// 工具条本身可以拖着走——记下相对默认位置的偏移，选区移动 / 缩放时跟着走，双击空白处回到默认位置。
// 工具条只发动作，状态真源在遮罩页（capture-overlay.ts）。「文字识别」只在配置了 OCR 外部工具时出现。

import {createButton, createIconButton, createInput, createMarkerButton, createSlider} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {el} from '../../core/dom.ts';
import {type Bounds, type Point, type Rect, TOOLBAR_GAP_CSS, clampOrigin, toolbarPlacement} from '../capture-geometry.ts';
import {type CaptureState, type Tool, selectedShape} from '../capture-state.ts';
import {type ArrowHeads, type LineStyle, type PenKind, CAPTURE_COLORS, type MaskKind, type MaskStyle, type ShapeKind, lineStyleOf} from '../capture-shapes.ts';
import {
	type FlyoutModel, type SliderSpec,
	ARROW_HEADS_META, LINE_STYLE_META, MASK_KIND_META, MASK_STYLE_META, PEN_KIND_META, SHAPE_KIND_META, TOOL_META,
	flyoutModel, flyoutStructureKey, flyoutWanted, shapeTypeIcon, sliderLabel, sliderValue, toolIcon,
} from './capture-flyout.ts';
import {type PopoverHandle, type PopoverHost} from './capture-popover.ts';

export interface CaptureToolbarModel {
	state: CaptureState;
	canUndo: boolean;
	canRedo: boolean;
	/** 选区落定，可以复制 / 保存 / 钉在桌面。 */
	canExport: boolean;
	/** 文字识别（OCR）的外部工具：配置了才出现按钮；busy = 正在识别。 */
	ocr: {available: boolean; label: string} | null;
	ocrBusy: boolean;
	/** 选中标注的选框（CSS px、屏幕坐标）：它成为菜单的锚点时用（选择工具下点中标注出的选项条贴着它）。 */
	pickBox?: Rect | null;
	/** 显示器的缩放比：滑杆按 CSS 像素显示选中标注的粗细 / 字号（标注上存的是物理像素）。 */
	scale?: number;
}

export interface CaptureToolbarActions {
	setTool: (tool: Tool) => void;
	/** 选中一个标注（下标；null = 取消选中）。 */
	selectShape: (index: number | null) => void;
	setShapeKind: (kind: ShapeKind) => void;
	setColor: (color: string) => void;
	setStrokeCss: (value: number) => void;
	setFontSizeCss: (value: number) => void;
	setMarkerCss: (value: number) => void;
	setHighlightCss: (value: number) => void;
	setLineStyle: (style: LineStyle) => void;
	setArrowHeads: (heads: ArrowHeads) => void;
	setPenKind: (kind: PenKind) => void;
	setTextBg: (on: boolean) => void;
	setMaskKind: (kind: MaskKind) => void;
	setMaskStyle: (style: MaskStyle) => void;
	setMaskCss: (value: number) => void;
	setBrushCss: (value: number) => void;
	clearMasks: () => void;
	deleteSelected: () => void;
	duplicateSelected: () => void;
	undo: () => void;
	redo: () => void;
	save: () => void;
	copy: () => void;
	cancel: () => void;
	pin: () => void;
	ocr: () => void;
	toAI: () => void;
	openInApp: () => void;
}

export interface CaptureToolbar {
	/** 摆到相对选区的位置（都是 CSS px）。返回工具条是否占用选区上方，供尺寸标签避让。 */
	layout: (anchor: Rect | null, viewport: Bounds) => boolean;
	/** 状态变了之后同步按钮态与二级菜单的取值。 */
	render: (model: CaptureToolbarModel) => void;
	/** 键盘切工具：与点工具按钮同一条路（带选项的工具会展开它的二级菜单）。 */
	chooseTool: (tool: Tool) => void;
	/** 收起二级菜单（换了没有选项的工具、选区没了）。 */
	hideFlyout: () => void;
	/** 关掉调色板（画面上按下、换工具时）。 */
	closeMenu: () => void;
	/** 二级菜单此刻是否展开着。 */
	flyoutOpen: () => boolean;
	resetOffset: () => void;
	dispose: () => void;
}

type SliderUi = {spec: SliderSpec; control: {setValue: (value: number) => void; value: number}};

interface FlyoutUi {
	variants: Map<ShapeKind, HTMLButtonElement>;
	penKinds: Map<PenKind, HTMLButtonElement>;
	pick: HTMLButtonElement | null;
	lineStyles: Map<LineStyle, HTMLButtonElement>;
	heads: Map<string, HTMLButtonElement>;
	maskKinds: Map<string, HTMLButtonElement>;
	maskStyles: Map<string, HTMLButtonElement>;
	slider: SliderUi | null;
	brush: SliderUi | null;
	colorTrigger: HTMLButtonElement | null;
	colorDot: HTMLElement | null;
	colors: Map<string, HTMLButtonElement>;
	textBg: HTMLButtonElement | null;
	clear: HTMLButtonElement | null;
	del: HTMLButtonElement | null;
	dup: HTMLButtonElement | null;
}

/** 二级菜单与工具条之间的小三角高度（CSS px）。 */
const FLYOUT_GAP = 8;

export function createCaptureToolbar(deps: {doc: Document; root: HTMLElement; host: PopoverHost; actions: CaptureToolbarActions}): CaptureToolbar {
	const host = deps.host;
	const actions = deps.actions;
	const ac = new AbortController();
	const listen = (target: EventTarget, type: string, handler: EventListener): void => {
		target.addEventListener(type, handler, {signal: ac.signal});
	};

	// ---- 工具条骨架 ----
	const toolbar = el('div', 'capture-toolbar');
	toolbar.setAttribute('role', 'toolbar');
	toolbar.setAttribute('aria-label', '截图工具条');
	// 抓手只是「这里能拖」的提示：整个条的空白处都能拖，它自己不接事件。
	const grip = el('span', 'capture-toolbar-grip');
	grip.setAttribute('aria-hidden', 'true');
	grip.insertAdjacentHTML('afterbegin', iconSvg('grip', 14));
	toolbar.appendChild(grip);

	// model / flyoutShown 等状态必须先于下面建按钮的循环声明：toolLabel 会读 model（暂时性死区里读 let 就是
	// ReferenceError——曾经因此整个截图页起不来，而只有正则对账的测试对此毫无反应）。
	let model: CaptureToolbarModel | null = null;
	let flyoutShown = false;
	let anchored = false;
	// 工具条的当前位置、默认位置与用户拖出来的偏移（都是 CSS px）。
	let position: Point = {x: 0, y: 0};
	let origin: Point = {x: 0, y: 0};
	let offset: Point | null = null;
	let viewport: Bounds = {w: 0, h: 0};
	let flyoutBuilt = '';
	let preferAbove = false;

	const toolButtons = new Map<Tool, {button: HTMLButtonElement; chevron: HTMLElement; icon: string}>();
	for (const meta of TOOL_META) {
		const button = createIconButton({
			icon: meta.icon, accessibleName: toolLabel(meta.tool, meta.label), tip: toolLabel(meta.tool, meta.label),
			appearance: 'plain', iconSize: 20, className: 'capture-tool',
			onClick: () => selectTool(meta.tool),
		});
		const chevron = el('span', 'capture-picker-arrow');
		chevron.insertAdjacentHTML('afterbegin', iconSvg('chevron-down', 12));
		button.appendChild(chevron);
		toolbar.appendChild(button);
		toolButtons.set(meta.tool, {button, chevron, icon: meta.icon});
	}

	function separator(): void {
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
	}

	function actionButton(icon: string, label: string, run: () => void): HTMLButtonElement {
		const button = createIconButton({icon, accessibleName: label, tip: label, appearance: 'plain', iconSize: 20, className: 'capture-tool', onClick: run});
		toolbar.appendChild(button);
		return button;
	}

	separator();
	const undoButton = actionButton('undo', '撤销 (Ctrl+Z)', () => actions.undo());
	const redoButton = actionButton('redo', '重做 (Ctrl+Y)', () => actions.redo());
	separator();
	// 文字识别：配置了 OCR 外部工具才出现（去向写在提示里——点一下图就发给那家服务）。
	const ocrButton = actionButton('scan-text', '文字识别', () => actions.ocr());
	ocrButton.hidden = true;
	ocrButton.classList.add('capture-ocr');
	const pinButton = actionButton('pin', '钉在桌面', () => actions.pin());
	// 发给 AI：作为图片附件进主窗口的 AI 输入区，发不发由用户决定。
	const toAIButton = actionButton('sparkles', '发给 AI', () => actions.toAI());
	// 在应用内打开：主窗口开一个图片标签页（缩放 / 取色），图不落盘。
	const openButton = actionButton('image', '在应用内打开', () => actions.openInApp());
	separator();
	const saveButton = actionButton('download', '保存 (Ctrl+S)', () => actions.save());
	const cancelButton = actionButton('close', '取消 (Esc)', () => actions.cancel());
	cancelButton.classList.add('capture-tool-close');
	const copyButton = actionButton('check', '复制 (Enter / 选区内双击)', () => actions.copy());
	copyButton.classList.add('capture-tool-primary');
	copyButton.appendChild(el('span', 'capture-copy-label', '复制'));
	deps.root.appendChild(toolbar);

	/** 工具按钮的无障碍名称：形状工具带上当前档位。 */
	function toolLabel(tool: Tool, label: string): string {
		const meta = TOOL_META.find((m) => m.tool === tool);
		const key = meta ? ' (' + meta.key + ')' : '';
		if (!model) return label + key;
		if (tool === 'shape') {
			const kind = SHAPE_KIND_META.find((k) => k.kind === model!.state.shapeKind);
			return label + '：' + (kind ? kind.label : '') + key;
		}
		if (tool === 'pen') {
			const kind = PEN_KIND_META.find((k) => k.kind === model!.state.penKind);
			return label + '：' + (kind ? kind.label : '') + key;
		}
		return label + key;
	}

	function selectTool(tool: Tool): void {
		host.closeMenu();
		// 换到别的工具：展开它的二级菜单；点的是当前工具：切换展开 / 收起。显不显示得出来由 renderFlyout
		// 按状态判（选择工具要有选中的标注才有菜单）。
		const before = model ? model.state.tool : null;
		actions.setTool(tool);
		// 状态机没换成（手势进行中，这一笔按落笔工具画完）：展开态原样保留，二级菜单不该凭空开或关。
		if (model && before !== null && model.state.tool === before && before !== tool) return;
		flyoutShown = before === null || before !== tool || !flyoutShown;
		// 点的是当前工具时状态机什么都不变、宿主不会重绘：二级菜单的展开 / 收起得自己落地。
		renderFlyout();
	}

	// ---- 二级菜单 ----
	// 不进弹层栈（见 capture-popover.ts）：Esc 不会被它拦下，按一次直接退出截图。展开时才建节点、收起就移除。
	let flyout: PopoverHandle | null = null;
	let ui: FlyoutUi = emptyUi();

	function emptyUi(): FlyoutUi {
		return {
			variants: new Map(), penKinds: new Map(), pick: null, lineStyles: new Map(), heads: new Map(),
			maskKinds: new Map(), maskStyles: new Map(), slider: null, brush: null, colorTrigger: null, colorDot: null,
			colors: new Map(), textBg: null, clear: null, del: null, dup: null,
		};
	}

	function hideFlyoutElement(): void {
		if (!flyout) return;
		flyout.close();
		flyout = null;
		ui = emptyUi();
		flyoutBuilt = '';
	}

	function makeSlider(parent: HTMLElement, spec: SliderSpec, onInput: (value: number) => void): SliderUi {
		parent.appendChild(el('span', 'capture-flyout-label', spec.label));
		const built = createSlider({
			min: spec.min, max: spec.max, step: 1, value: spec.value, className: 'capture-slider',
			format: sliderLabel, onInput: (value: number) => onInput(sliderValue(spec, value)),
		});
		parent.appendChild(built.element);
		return {spec, control: built};
	}

	function segment(parent: HTMLElement, className: string, label: string, pressed: boolean, onPick: () => void): HTMLButtonElement {
		const button = createMarkerButton({className, accessibleName: label, onClick: onPick});
		button.textContent = label;
		button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
		button.classList.toggle('is-active', pressed);
		parent.appendChild(button);
		return button;
	}

	/** 二级菜单里的图标按钮（档位、删除、复制）。 */
	function flyoutIcon(parent: HTMLElement, icon: string, label: string, run: () => void, className = 'capture-tool'): HTMLButtonElement {
		const button = createIconButton({icon, accessibleName: label, tip: label, appearance: 'plain', iconSize: 16, className, onClick: run});
		parent.appendChild(button);
		return button;
	}

	function buildFlyout(fm: FlyoutModel): void {
		const node = flyout!.el;
		node.replaceChildren();
		ui = emptyUi();
		const st = model!.state;
		const picked = fm.picked ? selectedShape(st) : null;
		const options = el('div', 'capture-flyout-row');
		// 第一行只放画法和尺寸，颜色可直接在下排点选。
		if (fm.kinds || fm.penKinds || picked) {
			const row = options;
			if (picked) {
				const meta = TOOL_META.find((m) => m.tool === fm.tool);
				const label = meta ? meta.label : '';
				// 点类型图标 = 切到这个标注的工具，并且它还选着（接着调它的选项）。下标点击时才读：菜单是按结构键
				// 复用的，建菜单时捕获的下标会停在那一刻（点过别的标注之后再点它，选框会跳回旧的标注）。
				ui.pick = flyoutIcon(row, shapeTypeIcon(picked), '切到' + label, () => {
					const index = model ? model.state.selected : null;
					actions.setTool(fm.tool);
					if (index !== null) actions.selectShape(index);
					flyoutShown = true;
					renderFlyout();
				}, 'capture-tool capture-pick');
				ui.pick.title = '选中的是' + label + '标注：这里的选项调的是它。点此切到' + label + '工具';
				row.appendChild(el('span', 'capture-flyout-sep'));
			}
			for (const meta of SHAPE_KIND_META) {
				if (!fm.kinds) break;
				ui.variants.set(meta.kind, flyoutIcon(row, meta.icon, meta.label, () => actions.setShapeKind(meta.kind), 'capture-tool capture-variant'));
			}
			for (const meta of PEN_KIND_META) {
				if (!fm.penKinds) continue;
				ui.penKinds.set(meta.kind, flyoutIcon(row, meta.icon, meta.label, () => actions.setPenKind(meta.kind), 'capture-tool capture-variant'));
			}
			if (fm.kinds || fm.penKinds) row.appendChild(el('span', 'capture-flyout-sep'));
		}
		node.appendChild(options);
		const details = el('div', 'capture-flyout-row');
		if (fm.mask) {
			const kinds = el('div', 'capture-seg');
			for (const meta of MASK_KIND_META) ui.maskKinds.set(meta.kind, segment(kinds, 'capture-seg-btn', meta.label, false, () => actions.setMaskKind(meta.kind)));
			const styles = el('div', 'capture-seg');
			for (const meta of MASK_STYLE_META) ui.maskStyles.set(meta.style, segment(styles, 'capture-seg-btn', meta.label, false, () => actions.setMaskStyle(meta.style)));
			options.append(kinds, styles);
			if (fm.brush) ui.brush = makeSlider(details, fm.brush, (value) => actions.setBrushCss(value));
		}
		if (fm.lineStyle) {
			const seg = el('div', 'capture-seg');
			for (const meta of LINE_STYLE_META) ui.lineStyles.set(meta.style, segment(seg, 'capture-seg-btn', meta.label, false, () => actions.setLineStyle(meta.style)));
			options.appendChild(seg);
		}
		if (fm.heads) {
			const seg = el('div', 'capture-seg');
			for (const meta of ARROW_HEADS_META) ui.heads.set(meta.heads, segment(seg, 'capture-seg-btn', meta.label, false, () => actions.setArrowHeads(meta.heads)));
			options.appendChild(seg);
		}
		if (fm.slider) {
			const onInput = fm.tool === 'text' ? actions.setFontSizeCss
				: fm.tool === 'mosaic' ? actions.setMaskCss
					: fm.tool === 'marker' ? actions.setMarkerCss
						: fm.slider.label === '笔宽' ? actions.setHighlightCss : actions.setStrokeCss;
			ui.slider = makeSlider(options, fm.slider, onInput);
		}
		if (fm.color) {
			for (const color of CAPTURE_COLORS) {
				const swatch = createMarkerButton({
					className: 'capture-quick-color', accessibleName: '颜色 ' + color,
					onClick: () => actions.setColor(color),
				});
				swatch.style.background = color;
				ui.colors.set(color, swatch);
				details.appendChild(swatch);
			}
			const dot = el('span', 'capture-color-dot');
			const trigger = createMarkerButton({className: 'capture-tool capture-picker capture-color-trigger', accessibleName: '更多颜色', tip: '更多颜色'});
			trigger.setAttribute('aria-haspopup', 'menu');
			trigger.setAttribute('aria-expanded', 'false');
			trigger.append(dot, chevronNode());
			listen(trigger, 'click', () => openPalette(trigger));
			details.appendChild(trigger);
			ui.colorTrigger = trigger;
			ui.colorDot = dot;
		}
		if (fm.textBg) {
			// 取值点击时才读：菜单按结构键复用，这里捕获的 state 会停在建菜单那一刻（以前只能开不能关）。
			// 显示的是「动了它会改到谁」——选中了文字就是它的底色，否则是工具档位（与 syncFlyout 同一口径）。
			ui.textBg = segment(details, 'capture-seg-btn capture-text-bg', '底色', textBgShown(st), () => {
				if (model) actions.setTextBg(!textBgShown(model.state));
			});
		}
		if (fm.mask) {
			const clear = createButton({label: '清除', size: 'sm', onClick: () => actions.clearMasks()});
			details.appendChild(clear);
			ui.clear = clear;
		}
		// 末尾：选中标注的动作。
		if (fm.actions) {
			details.appendChild(el('span', 'capture-flyout-sep'));
			ui.del = flyoutIcon(details, 'trash', '删除标注 (Delete)', () => actions.deleteSelected());
			ui.dup = flyoutIcon(details, 'copy', '复制标注 (Ctrl+D)', () => actions.duplicateSelected());
		}
		if (details.childNodes.length > 0) node.appendChild(details);
		flyoutBuilt = flyoutStructureKey(fm);
	}

	function chevronNode(): HTMLElement {
		const node = el('span', 'capture-picker-arrow');
		node.insertAdjacentHTML('afterbegin', iconSvg('chevron-down', 12));
		return node;
	}

	/** 「底色」开关此刻显示的取值：选中了文字就是它的底色，否则是工具档位。 */
	function textBgShown(st: CaptureState): boolean {
		const picked = selectedShape(st);
		return picked && picked.type === 'text' ? picked.bg === true : st.textBg;
	}

	/** 同步取值：滑杆正被拖着时只在外部值真的变了的时候才写回，不抢用户的手。线型 / 头数 / 画笔档位按选中的标注显示。 */
	function syncFlyout(st: CaptureState, fm: FlyoutModel): void {
		const picked = fm.actions ? selectedShape(st) : null;
		for (const [kind, button] of ui.variants) button.classList.toggle('is-active', st.shapeKind === kind);
		for (const [kind, button] of ui.penKinds) {
			const active = picked && picked.type === 'pen' ? (picked.highlight === true) === (kind === 'highlighter') : st.penKind === kind;
			button.classList.toggle('is-active', active);
		}
		for (const [style, button] of ui.lineStyles) setPressed(button, (picked ? lineStyleOf(picked) : st.lineStyle) === style);
		for (const [heads, button] of ui.heads) setPressed(button, (picked && picked.type === 'arrow' ? picked.heads ?? 'single' : st.arrowHeads) === heads);
		if (ui.textBg) setPressed(ui.textBg, textBgShown(st));
		for (const [kind, button] of ui.maskKinds) setPressed(button, st.maskKind === kind);
		for (const [style, button] of ui.maskStyles) setPressed(button, st.maskStyle === style);
		if (ui.slider && fm.slider && ui.slider.control.value !== fm.slider.value) ui.slider.control.setValue(fm.slider.value);
		if (ui.brush && fm.brush && ui.brush.control.value !== fm.brush.value) ui.brush.control.setValue(fm.brush.value);
		const color = currentColor(st);
		if (ui.colorDot) ui.colorDot.style.background = color;
		for (const [value, button] of ui.colors) setPressed(button, value.toLowerCase() === color);
		if (ui.clear) ui.clear.disabled = !fm.canClear;
	}

	function setPressed(button: HTMLButtonElement, pressed: boolean): void {
		button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
		button.classList.toggle('is-active', pressed);
	}

	function renderFlyout(): void {
		const st = model?.state;
		const visible = !!st && flyoutShown && flyoutWanted(st) && anchored;
		if (!st || !visible) {
			hideFlyoutElement();
			return;
		}
		if (!flyout) flyout = host.openFlyout('capture-flyout', () => {});
		const fm = flyoutModel(st, model?.scale);
		if (flyoutStructureKey(fm) !== flyoutBuilt) buildFlyout(fm);
		syncFlyout(st, fm);
		placeFlyout();
	}

	function currentColor(st: CaptureState): string {
		const picked = selectedShape(st);
		return (picked && picked.type !== 'mask' ? picked.color : st.color).toLowerCase();
	}

	function openPalette(trigger: HTMLElement): void {
		const st = model?.state;
		if (!st) return;
		const current = currentColor(st);
		host.openMenu('capture-color', trigger, 'capture-color-pop', viewport, (node) => {
			const grid = el('div', 'capture-swatch-grid');
			for (const color of CAPTURE_COLORS) {
				const swatch = createMarkerButton({
					className: 'capture-swatch-btn' + (current === color.toLowerCase() ? ' is-active' : ''),
					accessibleName: '颜色 ' + color, tip: color,
					onClick: () => {
						actions.setColor(color);
						host.closeMenu();
					},
				});
				swatch.style.background = color;
				grid.appendChild(swatch);
			}
			node.appendChild(grid);
			const custom = createInput({
				type: 'color', value: current, className: 'capture-color-input',
				attrs: {'aria-label': '自定义颜色'},
			});
			listen(custom.control, 'input', () => actions.setColor((custom.control as HTMLInputElement).value));
			listen(custom.control, 'change', () => host.closeMenu());
			const row = el('label', 'capture-color-custom');
			row.append(el('span', 'capture-color-custom-label', '自定义'), custom.element);
			node.appendChild(row);
		});
	}

	// ---- 摆位 ----
	function placeFlyout(): void {
		if (!flyout) return;
		const fw = flyout.el.offsetWidth, fh = flyout.el.offsetHeight;
		// 锚点：选中的标注与当前工具不是一类时是它的选框（选项条贴着选框，像上下文工具条），否则是当前工具的按钮。
		const fm = model ? flyoutModel(model.state) : null;
		const box = fm && fm.picked && model && model.pickBox ? model.pickBox : null;
		const active = model ? toolButtons.get(model.state.tool) : undefined;
		const button = active ? active.button.getBoundingClientRect() : toolbar.getBoundingClientRect();
		const arrow = (box ? box.x + box.w / 2 : button.left + button.width / 2);
		// 上下以选框 / 工具条自己为准（工具条只写 transform 定位，按钮的矩形不等于条的边）。
		const top = box ? box.y : position.y;
		const bottom = box ? box.y + box.h : position.y + toolbar.offsetHeight;
		// 对着锚点居中；贴屏边时整条挪进来（与 host.place 的钳制同一口径，小三角才对得上）。
		const x = Math.max(0, Math.min(Math.max(0, viewport.w - fw), arrow - fw / 2));
		// 工具条翻到选区上方时，展开方向也翻过去，避免菜单压进选区。
		const aboveFits = top >= fh + 2 * FLYOUT_GAP;
		const below = !aboveFits || ((!!box || !preferAbove) && bottom + FLYOUT_GAP + fh <= viewport.h - FLYOUT_GAP);
		const y = below ? bottom + FLYOUT_GAP : top - FLYOUT_GAP - fh;
		host.place(flyout.el, {x, y}, viewport);
		// 小三角：落在锚点那一侧，横向对准锚点中心。
		flyout.el.dataset.side = below ? 'below' : 'above';
		flyout.el.classList.toggle('is-picked', !!box);
		flyout.el.style.setProperty('--capture-arrow-x', Math.round(Math.min(fw - 16, Math.max(16, arrow - x))) + 'px');
	}

	function applyPosition(next: Point): void {
		position = clampOrigin(next, {w: toolbar.offsetWidth, h: toolbar.offsetHeight}, viewport.w, viewport.h);
		toolbar.style.transform = 'translate(' + Math.round(position.x) + 'px, ' + Math.round(position.y) + 'px)';
	}

	function layout(anchor: Rect | null, box: Bounds): boolean {
		viewport = box;
		anchored = !!anchor;
		toolbar.hidden = !anchor;
		if (!anchor) {
			renderFlyout();
			return false;
		}
		// 只量自然尺寸、只写 transform 定位：不把四舍五入成整数的 offsetWidth 写回内联 width。
		// 实测自然宽 588.x 被写成 588 时，内容盒会差零点几个像素把最后的关闭按钮挤折行。
		toolbar.style.width = '';
		toolbar.style.height = '';
		const tw = toolbar.offsetWidth, th = toolbar.offsetHeight;
		// 三态落位（下方 / 上方 / 选区内侧）：toolbarPlacement 吃的是「物理像素 ÷ 缩放比」，这里全是 CSS px，按 1 传即可。
		const placement = toolbarPlacement(anchor, 1, box.h, th);
		preferAbove = placement === 'above';
		const y = placement === 'below' ? anchor.y + anchor.h + TOOLBAR_GAP_CSS
			: placement === 'above' ? anchor.y - TOOLBAR_GAP_CSS - th
				// 选区内侧：贴着底边、不出屏
				: Math.max(TOOLBAR_GAP_CSS, Math.min(anchor.y + anchor.h - TOOLBAR_GAP_CSS - th, box.h - th));
		origin = {x: anchor.x + anchor.w - tw, y};
		applyPosition(offset ? {x: origin.x + offset.x, y: origin.y + offset.y} : origin);
		renderFlyout();
		return preferAbove;
	}

	function render(next: CaptureToolbarModel): void {
		model = next;
		const st = next.state;
		for (const [tool, item] of toolButtons) {
			const meta = TOOL_META.find((m) => m.tool === tool);
			const active = st.tool === tool;
			item.button.classList.toggle('is-active', active);
			item.button.setAttribute('aria-pressed', active ? 'true' : 'false');
			item.chevron.hidden = !meta || !meta.chevron;
			const icon = toolIcon(tool, st.shapeKind, st.penKind);
			if (icon !== item.icon && item.button.firstElementChild) {
				const holder = el('span');
				holder.insertAdjacentHTML('afterbegin', iconSvg(icon, 20));
				if (holder.firstElementChild) item.button.replaceChild(holder.firstElementChild, item.button.firstElementChild);
				item.icon = icon;
			}
			const label = toolLabel(tool, meta ? meta.label : '');
			item.button.dataset.tip = label;
			item.button.setAttribute('aria-label', label);
		}
		undoButton.disabled = !next.canUndo;
		redoButton.disabled = !next.canRedo;
		pinButton.disabled = toAIButton.disabled = openButton.disabled = saveButton.disabled = copyButton.disabled = !next.canExport;
		// 文字识别：没配置 OCR 外部工具就不出现；提示里写明发往哪家（点一下 = 把选区图发给它）。
		const ocr = next.ocr && next.ocr.available ? next.ocr : null;
		ocrButton.hidden = !ocr;
		ocrButton.disabled = !ocr || !next.canExport || next.ocrBusy;
		ocrButton.classList.toggle('is-busy', next.ocrBusy);
		const ocrLabel = ocr ? (next.ocrBusy ? '正在识别…' : '文字识别：发给 ' + ocr.label) : '文字识别';
		ocrButton.dataset.tip = ocrLabel;
		ocrButton.setAttribute('aria-label', ocrLabel);
		renderFlyout();
	}

	// ---- 拖动工具条 ----
	let drag: {id: number; grabX: number; grabY: number} | null = null;
	listen(toolbar, 'pointerdown', (e) => {
		const event = e as PointerEvent;
		const target = event.target as HTMLElement;
		if (event.button !== 0 || target.closest('button, input, a')) return;
		event.preventDefault();
		drag = {id: event.pointerId, grabX: event.clientX - position.x, grabY: event.clientY - position.y};
		try {
			toolbar.setPointerCapture(event.pointerId);
		} catch {
			// 忽略原因：个别情况下抓不到捕获，只是拖出窗口后不再跟随，不影响后续处理
		}
		toolbar.classList.add('is-dragging');
	});
	listen(toolbar, 'pointermove', (e) => {
		const event = e as PointerEvent;
		if (!drag || event.pointerId !== drag.id) return;
		const next = clampOrigin({x: event.clientX - drag.grabX, y: event.clientY - drag.grabY}, {w: toolbar.offsetWidth, h: toolbar.offsetHeight}, viewport.w, viewport.h);
		offset = {x: next.x - origin.x, y: next.y - origin.y};
		applyPosition(next);
		placeFlyout();
	});
	const endDrag = (e: Event): void => {
		const event = e as PointerEvent;
		if (!drag || event.pointerId !== drag.id) return;
		drag = null;
		toolbar.classList.remove('is-dragging');
	};
	listen(toolbar, 'pointerup', endDrag);
	listen(toolbar, 'pointercancel', endDrag);
	listen(toolbar, 'lostpointercapture', endDrag);
	// 双击空白处：回到跟着选区走的默认位置。
	listen(toolbar, 'dblclick', (e) => {
		if ((e.target as HTMLElement).closest('button, input, a')) return;
		resetOffset();
	});

	function resetOffset(): void {
		offset = null;
		applyPosition(origin);
		placeFlyout();
	}

	return {
		layout,
		render,
		chooseTool: selectTool,
		hideFlyout: () => {
			flyoutShown = false;
			hideFlyoutElement();
		},
		closeMenu: () => host.closeMenu(),
		flyoutOpen: () => flyoutShown && !!flyout,
		resetOffset,
		dispose: () => {
			ac.abort();
			host.closeMenu();
			hideFlyoutElement();
			toolbar.remove();
		},
	};
}
