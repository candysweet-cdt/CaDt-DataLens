// capture-overlay.ts：截图遮罩页的组合根——建 DOM、接指针 / 键盘、驱动状态机、与 Go 握手。
//
// 一块显示器一扇窗：本页只管自己这块屏（帧、坐标、选区都不出屏）。纯逻辑全在兄弟模块，
// 这里只有「事件 → 状态机 → 重绘」的接线和几条绑定：
//   ScreenCaptureProgress  booted（换回本窗口名）/ painted（帧已画好；Go 收齐各屏才统一显示）
//   ScreenCaptureRegionAt  选区的自动识别（指针所在处别的程序的窗口矩形）
//   ScreenCaptureFinish    复制 / 保存
//   ScreenCaptureDismiss   收起
// Esc 不自挂监听：整个遮罩面经 core/ui/public.ts 的 attachDismissibleLayer 登记进弹层栈，
// 由栈统一分发（overlay-esc-guard 口径；新代码不从 core/ui/ 的实现文件深引）。
// 方案与取舍见 docs/unfinished-plans/screen-capture.md。

import type {Backend, CaptureRegion} from '../types/backend.d.ts';
import {attachDismissibleLayer, createIconButton, createInput, createMarkerButton} from '../core/ui/public.ts';
import {iconSvg} from '../core/icons.ts';
import {el} from '../core/dom.ts';
import {formatColorHex} from '../core/humanize.ts';
import {blobToDataURL, canvasToPngBlob} from '../core/image-clipboard.ts';
import {
	type Handle, type Point, type Rect,
	HANDLES, TOOLBAR_GAP_CSS, clampRect, cursorForHandle, handleAnchor, handleAt,
	magnifierAnchor, pointInRect, scaleOf, toCss, toPhysical, toolbarPlacement,
} from './capture-geometry.ts';
import {CAPTURE_COLORS, CAPTURE_SIZE_PRESETS, captureTextFont, drawShape} from './capture-shapes.ts';
import {
	type CaptureState, type Tool,
	beginDraw, beginMove, beginResize, beginSelection, beginText, canRedo, canUndo, cancelOperation,
	endDraw, endMove, endResize, endSelection, endText, exportSelection, gestureInProgress, initialCaptureState, redo,
	setColor, setSizePreset, setTool, sizePresetIndex, undo, updateDraw, updateMove, updateResize, updateSelection,
	updateText, TOOL_KEYS,
} from './capture-state.ts';
import {captureFileHint, composeCaptureCanvas} from './capture-export.ts';
import {type CaptureFramePayload, failedStage, paintedStage, parseCaptureFrame, parseCaptureOwner} from './capture-frame.ts';
import {MAG_SIZE_CSS, drawMagnifier, samplePixel} from './capture-magnifier.ts';

export type FinishAction = 'copy' | 'save' | 'save-as';

export interface CaptureOverlayDeps {
	backend: Backend;
	/** 订阅 capture-frame（入口把窗口生命周期的事件桥接进来；订阅随窗口生命周期释放，不单独解绑）。 */
	onFrame: (cb: (payload: unknown) => void) => void;
	/** 订阅 capture-owner（全局单选区的持有者广播；同样随窗口生命周期释放）。 */
	onOwner: (cb: (payload: unknown) => void) => void;
	doc: Document;
	win: Window;
	/** 保存完成后「已保存到 …」提示的停留时长（毫秒）。 */
	toastMs?: number;
}

export interface CaptureOverlay {
	start: () => Promise<void>;
	dispose: () => void;
}

/** 自动识别的节流间隔（毫秒）：指针移动时每秒最多问 Go 25 次。 */
const PROBE_INTERVAL_MS = 40;

/** 导出 data URL 的长度上限（字符）。JS→Go 的调用通道一次最多收 64 MiB，超了只会得到一条英文的
 * 通道错误；在这里先挡下、说人话。4K 全屏选区最坏约 44 MB，碰不到它。 */
const MAX_EXPORT_CHARS = 60 * 1024 * 1024;

const TOOL_META: ReadonlyArray<{tool: Tool; icon: string; label: string; key: string}> = [
	{tool: 'move', icon: 'cursor', label: '移动选区', key: 'V'},
	{tool: 'rect', icon: 'square', label: '矩形', key: 'R'},
	{tool: 'ellipse', icon: 'circle', label: '椭圆', key: 'O'},
	{tool: 'arrow', icon: 'arrow-up-right', label: '箭头', key: 'A'},
	{tool: 'pen', icon: 'pen', label: '画笔', key: 'P'},
	{tool: 'text', icon: 'text', label: '文字', key: 'T'},
	{tool: 'mosaic', icon: 'mosaic', label: '马赛克', key: 'M'},
];

interface ToolView {
	active?: boolean;
	disabled?: boolean;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function createCaptureOverlay(deps: CaptureOverlayDeps): CaptureOverlay {
	const doc = deps.doc;
	const win = deps.win;
	const backend = deps.backend;
	const toastMs = deps.toastMs ?? 700;

	const dpr = (): number => scaleOf(win.devicePixelRatio);
	let state: CaptureState = initialCaptureState({w: 0, h: 0});
	// frame 是已解码上屏的冻结帧；frameEl 是承载它的 <img>（新一轮换 src 后 decode 成功才更新 frame）。
	let frame: HTMLImageElement | null = null;
	let monitor: Rect = {x: 0, y: 0, w: 0, h: 0};
	let hover: Rect | null = null;
	let pointer: Point | null = null;
	let myName = '';
	let sessionId = '';
	// 全局只允许一个选区：别的屏先起手后本屏转被动（整屏压暗、不再起选区 / 标注）。
	let lockedByOther = false;
	// 本页是否持有（或正在认领）选区：持有者在选区清回无选区时让出。
	let ownsSelection = false;
	let claimPending = false;
	let pendingFrame: CaptureFramePayload | null = null;
	let busy = false;
	let disposed = false;
	// frameSeq / frameAbort：帧加载的代次与取消闸。新一轮、resetPage 或 dispose 一到，旧加载立即作废。
	let frameSeq = 0;
	let frameAbort: AbortController | null = null;
	let frameBlobUrl = '';
	let probeSeq = 0;
	let lastProbeAt = -Infinity;
	let probeTimer = 0;
	let toastTimer = 0;
	// 遮罩面在弹层栈里的登记：中止信号一到即出栈（窗口卸载时收口）。
	const layerAbort = new AbortController();
	let detachLayer: (() => void) | null = null;
	const offs: Array<() => void> = [];
	const repaints: Array<() => void> = [];
	const measureCanvas = doc.createElement('canvas');
	const measureCtx = measureCanvas.getContext('2d');
	let popover: {el: HTMLElement; abort: AbortController; anchor: HTMLElement} | null = null;
	let textEdit: {input: HTMLInputElement} | null = null;

	// ---- DOM ----
	const root = doc.createElement('div');
	root.className = 'capture-root';
	const frameEl = doc.createElement('img');
	frameEl.className = 'capture-frame';
	frameEl.alt = '';
	frameEl.draggable = false;
	// 面层独占指针事件：选区框、手柄、标注画布都是 pointer-events: none，事件落在这一层；工具条在
	// 它之上、自己处理点击。监听不能挂在 root 上——工具条按钮的按下会冒泡上来被抓指针捕获、起拖选，
	// click 于是派发到两者的共同祖先 root，按钮一个都点不动。
	const surface = el('div', 'capture-surface');
	const dimTop = el('div', 'capture-dim');
	const dimBottom = el('div', 'capture-dim');
	const dimLeft = el('div', 'capture-dim');
	const dimRight = el('div', 'capture-dim');
	const hoverEl = el('div', 'capture-hover');
	const selEl = el('div', 'capture-selection');
	const canvas = doc.createElement('canvas');
	canvas.className = 'capture-shapes';
	const handles = new Map<Handle, HTMLElement>();
	// 画布先入 DOM、手柄后入：画布现在会画底图（不透明），手柄必须叠在它上面才看得见。
	selEl.appendChild(canvas);
	for (const name of HANDLES) {
		const node = el('div', 'capture-handle');
		selEl.appendChild(node);
		handles.set(name, node);
	}
	const sizeEl = el('div', 'capture-size');
	const toolbar = el('div', 'capture-toolbar');
	toolbar.setAttribute('role', 'toolbar');
	toolbar.setAttribute('aria-label', '截图工具条');
	const magEl = el('div', 'capture-magnifier');
	const magCanvas = doc.createElement('canvas');
	magCanvas.className = 'capture-magnifier-canvas';
	const magSwatch = el('span', 'capture-swatch');
	const magText = el('span', 'capture-magnifier-text');
	const magInfo = el('div', 'capture-magnifier-info');
	magInfo.append(magSwatch, magText);
	magEl.append(magCanvas, magInfo);
	const magCtx = magCanvas.getContext('2d');
	// 取色用的 1×1 暂存画布（不进 DOM）：色值直接从冻结帧取，不读画了网格线和红框的放大镜。
	const picker = doc.createElement('canvas');
	picker.width = 1;
	picker.height = 1;
	const pickerCtx = picker.getContext('2d');
	const toastEl = el('div', 'capture-toast');
	toastEl.setAttribute('role', 'status');
	root.append(frameEl, surface, dimTop, dimBottom, dimLeft, dimRight, hoverEl, selEl, sizeEl, toolbar, magEl, toastEl);

	function on(target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void {
		target.addEventListener(type, handler, options);
		offs.push(() => target.removeEventListener(type, handler, options));
	}

	/** 工具条按钮：plain 外观 + 本页自己的 .capture-tool 样式（独立窗口不加载主窗的 overlay.css）。 */
	function toolButton(icon: string, label: string, onClick: (event: MouseEvent) => void, view: () => ToolView, extraClass = ''): HTMLButtonElement {
		const button = createIconButton({
			icon, accessibleName: label, tip: label, appearance: 'plain', iconSize: 20,
			className: ('capture-tool ' + extraClass).trim(), onClick,
		});
		toolbar.appendChild(button);
		repaints.push(() => {
			const next = view();
			button.classList.toggle('is-active', !!next.active);
			button.setAttribute('aria-pressed', next.active ? 'true' : 'false');
			button.disabled = !!next.disabled;
		});
		return button;
	}

	function chevronNode(): HTMLElement {
		const node = el('span', 'capture-picker-arrow');
		node.insertAdjacentHTML('afterbegin', iconSvg('chevron-down', 12));
		return node;
	}

	function pickerTrigger(className: string, label: string, content: HTMLElement[]): HTMLButtonElement {
		const button = createMarkerButton({
			className: 'capture-tool capture-picker ' + className, accessibleName: label, tip: label,
		});
		button.setAttribute('aria-haspopup', 'menu');
		button.setAttribute('aria-expanded', 'false');
		button.append(...content);
		return button;
	}

	// ---- 下拉浮层（颜色 / 粗细）：统一登记进弹层栈，Esc 与外点由栈收口 ----
	function closePopover(): void {
		if (!popover) return;
		const current = popover;
		popover = null;
		current.anchor.setAttribute('aria-expanded', 'false');
		current.abort.abort();
		current.el.remove();
	}

	function openPopover(id: string, anchor: HTMLElement, className: string, build: (node: HTMLElement) => void): void {
		if (popover && popover.anchor === anchor) {
			closePopover();
			return;
		}
		closePopover();
		const node = el('div', 'capture-popover ' + className);
		build(node);
		node.style.visibility = 'hidden';
		root.appendChild(node);
		const rect = anchor.getBoundingClientRect();
		const vw = win.innerWidth, vh = win.innerHeight;
		const w = node.offsetWidth, h = node.offsetHeight;
		const left = Math.max(8, Math.min(vw - w - 8, rect.left + rect.width / 2 - w / 2));
		let top = rect.bottom + 8;
		if (top + h > vh - 8) top = Math.max(8, rect.top - h - 8);
		node.style.left = Math.round(left) + 'px';
		node.style.top = Math.round(top) + 'px';
		node.style.visibility = '';
		const abort = new AbortController();
		popover = {el: node, abort, anchor};
		anchor.setAttribute('aria-expanded', 'true');
		attachDismissibleLayer({
			id, kind: 'menu', element: node, anchor, outside: true,
			close: () => closePopover(),
		}, abort.signal);
	}

	function openColorPopover(anchor: HTMLElement): void {
		openPopover('capture-color', anchor, 'capture-color-pop', (node) => {
			const grid = el('div', 'capture-swatch-grid');
			for (const color of CAPTURE_COLORS) {
				const active = state.color.toLowerCase() === color.toLowerCase();
				const swatch = createMarkerButton({
					className: 'capture-swatch-btn' + (active ? ' is-active' : ''),
					accessibleName: '颜色 ' + color, tip: color,
					onClick: () => {
						state = setColor(state, color);
						closePopover();
						render();
					},
				});
				swatch.style.background = color;
				grid.appendChild(swatch);
			}
			node.appendChild(grid);
			const custom = createInput({
				type: 'color', value: state.color.toLowerCase(), className: 'capture-color-input',
				attrs: {'aria-label': '自定义颜色'},
			});
			custom.control.addEventListener('input', () => {
				state = setColor(state, custom.control.value);
				render();
			});
			custom.control.addEventListener('change', () => closePopover());
			const row = el('label', 'capture-color-custom');
			row.append(el('span', 'capture-color-custom-label', '自定义'), custom.element);
			node.appendChild(row);
		});
	}

	function openSizePopover(anchor: HTMLElement): void {
		const activeIndex = sizePresetIndex(state);
		openPopover('capture-size', anchor, 'capture-size-pop', (node) => {
			const list = el('div', 'capture-size-list');
			CAPTURE_SIZE_PRESETS.forEach((preset, index) => {
				const button = createMarkerButton({
					className: 'capture-size-option' + (index === activeIndex ? ' is-active' : ''),
					accessibleName: preset.label,
					onClick: () => {
						state = setSizePreset(state, index);
						closePopover();
						render();
					},
				});
				const sample = el('span', 'capture-size-sample');
				sample.style.height = Math.max(2, preset.strokeCss) + 'px';
				button.append(sample, el('span', 'capture-size-label', preset.label));
				list.appendChild(button);
			});
			node.appendChild(list);
		});
	}

	function sizeTitle(tool: Tool): string {
		if (tool === 'text') return '字号';
		if (tool === 'mosaic') return '马赛克大小';
		return '粗细';
	}

	function sizeValue(tool: Tool): string {
		if (tool === 'text') return state.fontSizeCss + 'px';
		if (tool === 'mosaic') return state.mosaicCss + 'px';
		return state.strokeCss + 'px';
	}

	function buildToolbar(): void {
		for (const meta of TOOL_META) {
			toolButton(meta.icon, meta.label + ' (' + meta.key + ')', () => {
				if (state.phase === 'typing') commitTextEdit();
				closePopover();
				state = setTool(state, meta.tool);
				render();
			}, () => ({active: state.tool === meta.tool}));
		}
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));

		const colorSwatch = el('span', 'capture-color-dot');
		const colorTrigger = pickerTrigger('capture-color-trigger', '颜色', [colorSwatch, chevronNode()]);
		colorTrigger.addEventListener('click', () => openColorPopover(colorTrigger));
		toolbar.appendChild(colorTrigger);

		const sizeSample = el('span', 'capture-line-sample');
		const sizeTrigger = pickerTrigger('capture-size-trigger', '粗细', [sizeSample, chevronNode()]);
		sizeTrigger.addEventListener('click', () => openSizePopover(sizeTrigger));
		toolbar.appendChild(sizeTrigger);
		repaints.push(() => {
			colorSwatch.style.background = state.color;
			sizeSample.style.height = Math.max(2, Math.round(state.strokeCss)) + 'px';
			const label = sizeTitle(state.tool) + '（' + sizeValue(state.tool) + '）';
			sizeTrigger.dataset.tip = label;
			sizeTrigger.setAttribute('aria-label', label);
		});

		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
		toolButton('undo', '撤销 (Ctrl+Z)', () => step(undo(state)), () => ({disabled: !canUndo(state)}));
		toolButton('redo', '重做 (Ctrl+Y)', () => step(redo(state)), () => ({disabled: !canRedo(state)}));
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
		toolButton('download', '保存 (Ctrl+S)', () => void finish('save'), () => ({disabled: !exportReady()}));
		toolButton('copy', '复制 (Enter)', () => void finish('copy'), () => ({disabled: !exportReady()}), 'capture-tool-primary');
		toolButton('close', '取消 (Esc)', () => void runDismiss(), () => ({}), 'capture-tool-close');
	}

	function exportReady(): boolean {
		return !!state.selection && (state.phase === 'selected' || state.phase === 'typing');
	}

	function step(next: CaptureState): void {
		state = next;
		render();
	}

	// ---- 文字标注输入框（元素级 Esc 语义：data-esc-local 让弹层栈让路，打字时不误关遮罩） ----
	function removeTextEdit(): void {
		if (!textEdit) return;
		const input = textEdit.input;
		textEdit = null;
		input.remove();
	}

	function fitTextInput(): void {
		if (!textEdit || !state.draft || state.draft.type !== 'text') return;
		const draft = state.draft;
		const scale = dpr();
		const cssSize = Math.max(8, draft.size / scale);
		let width = cssSize;
		if (measureCtx) {
			measureCtx.font = captureTextFont(draft.size);
			width = Math.max(cssSize, measureCtx.measureText(draft.text || ' ').width / scale + 4);
		}
		const input = textEdit.input;
		input.style.left = draft.x / scale + 'px';
		input.style.top = draft.y / scale + 'px';
		input.style.width = Math.ceil(width + 10) + 'px';
		input.style.height = Math.ceil(cssSize * 1.35) + 'px';
		input.style.fontSize = cssSize + 'px';
		input.style.color = draft.color;
	}

	function beginTextEdit(): void {
		removeTextEdit();
		if (state.phase !== 'typing' || !state.draft || state.draft.type !== 'text') return;
		const built = createInput({
			className: 'capture-text-input', value: state.draft.text, spellcheck: false, tabFillPlaceholder: false,
			placeholder: '输入文字', attrs: {'aria-label': '文字标注', 'data-esc-local': ''},
		});
		const input = built.control as HTMLInputElement;
		input.addEventListener('input', () => {
			if (!textEdit || textEdit.input !== input) return;
			state = updateText(state, input.value);
			fitTextInput();
			render();
		});
		input.addEventListener('keydown', (e: KeyboardEvent) => {
			e.stopPropagation();
			if (e.isComposing || e.keyCode === 229) return;
			if (e.key === 'Enter') {
				e.preventDefault();
				commitTextEdit();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				cancelTextEdit();
			}
		});
		input.addEventListener('blur', () => {
			if (textEdit && textEdit.input === input) commitTextEdit();
		});
		textEdit = {input};
		selEl.appendChild(input);
		fitTextInput();
		render();
		try {
			input.focus({preventScroll: true});
		} catch (err) {
			// 忽略原因：个别环境不支持 focus 选项时退回普通 focus，仍要拿到输入焦点
			input.focus();
		}
	}

	function commitTextEdit(): void {
		if (!textEdit) return;
		removeTextEdit();
		if (state.phase === 'typing') state = endText(state);
		render();
	}

	function cancelTextEdit(): void {
		if (!textEdit) return;
		removeTextEdit();
		if (state.phase === 'typing') state = cancelOperation(state);
		render();
	}

	// ---- 重绘 ----
	function place(node: HTMLElement, x: number, y: number, w: number, h: number): void {
		node.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
		node.style.width = w + 'px';
		node.style.height = h + 'px';
	}

	function cursorNow(): string {
		const sel = state.selection;
		if (lockedByOther) return 'default';
		if (state.phase === 'moving') return 'move';
		if (state.phase === 'typing') return 'text';
		if (!sel || state.phase !== 'selected' || !pointer) return 'crosshair';
		const handle = handleAt(pointer, sel, dpr());
		if (handle) return cursorForHandle(handle);
		if (pointInRect(pointer, sel)) {
			if (state.tool === 'move') return 'move';
			if (state.tool === 'text') return 'text';
		}
		return 'crosshair';
	}

	function renderSelection(sel: Rect, scale: number, vw: number, vh: number): void {
		const origin = toCss({x: sel.x, y: sel.y}, scale);
		const w = sel.w / scale, h = sel.h / scale;
		place(selEl, origin.x, origin.y, w, h);
		for (const [name, node] of handles) {
			const anchor = handleAnchor(name);
			node.style.left = anchor.x * 100 + '%';
			node.style.top = anchor.y * 100 + '%';
		}
		// 画布的像素尺寸 = 选区的物理尺寸：标注按物理像素画，导出时原样重画。
		canvas.width = sel.w;
		canvas.height = sel.h;
		canvas.style.width = w + 'px';
		canvas.style.height = h + 'px';
		const ctx = canvas.getContext('2d');
		if (ctx) {
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			// 底图与标注画在同一张画布上：马赛克才能就地改写底图像素，预览与导出所见一致。
			if (frame) ctx.drawImage(frame, sel.x, sel.y, sel.w, sel.h, 0, 0, sel.w, sel.h);
			for (const s of state.shapes) drawShape(ctx, s, scale);
			// 文字编辑中由输入框显示草稿，画布上不重复画一遍。
			if (state.draft && state.draft.type !== 'text') drawShape(ctx, state.draft, scale);
		}
		sizeEl.textContent = sel.w + ' × ' + sel.h;
		const sizeW = sizeEl.offsetWidth, sizeH = sizeEl.offsetHeight;
		const below = origin.y + h + 4 + sizeH <= vh;
		place(sizeEl, Math.max(0, Math.min(vw - sizeW, origin.x + w + 6 - sizeW)),
			below ? origin.y + h + 4 : origin.y + h - 4 - sizeH, sizeW, sizeH);
		// 拖选阶段 toolbar 是 display:none：此时量尺寸得 0。隐藏时不碰，显示出来那次再量。
		if (!toolbar.hidden) {
			// 只量自然外宽、只写 transform 定位：不把四舍五入成整数的 offsetWidth 写回内联 width。
			// 实测自然宽 588.x 被写成 588 时，内容盒会差零点几个像素把最后的关闭按钮挤折行。
			toolbar.style.width = '';
			toolbar.style.height = '';
			const box = toolbar.getBoundingClientRect();
			const tw = box.width, th = box.height;
			const placement = toolbarPlacement(sel, scale, vh, th);
			const y = placement === 'below' ? origin.y + h + TOOLBAR_GAP_CSS
				: placement === 'above' ? origin.y - TOOLBAR_GAP_CSS - th
					// 选区内侧：贴着底边、不出屏
					: Math.max(TOOLBAR_GAP_CSS, Math.min(origin.y + h - TOOLBAR_GAP_CSS - th, vh - th));
			toolbar.style.transform = 'translate(' + Math.max(0, Math.min(vw - tw, origin.x + w / 2 - tw / 2)) + 'px, ' + y + 'px)';
		}
	}

	function renderMagnifier(scale: number, vw: number, vh: number): void {
		const live = !lockedByOther && !!frame && !!pointer && (state.phase === 'idle' || state.phase === 'dragging');
		magEl.hidden = !live || !magCtx;
		if (!live || !frame || !pointer || !magCtx) return;
		const size = Math.round(MAG_SIZE_CSS * scale);
		if (magCanvas.width !== size) magCanvas.width = size;
		if (magCanvas.height !== size) magCanvas.height = size;
		magCtx.setTransform(scale, 0, 0, scale, 0, 0);
		drawMagnifier(magCtx, frame, pointer);
		const color = pickerCtx ? samplePixel(pickerCtx, frame, pointer) : null;
		const hex = color ? formatColorHex(color.r, color.g, color.b) : '';
		magSwatch.hidden = !color;
		magSwatch.style.background = hex;
		magText.textContent = pointer.x + ', ' + pointer.y + (hex ? '   ' + hex : '');
		// 按整体实测尺寸（画布 + 色值条）定位：只按画布算的话贴屏底时色值条被裁掉。
		const at = magnifierAnchor(toCss(pointer, scale), {w: magEl.offsetWidth, h: magEl.offsetHeight}, vw, vh);
		magEl.style.transform = 'translate(' + at.x + 'px, ' + at.y + 'px)';
	}

	function render(): void {
		const scale = dpr();
		const vw = win.innerWidth, vh = win.innerHeight;
		const sel = state.selection;
		// 压暗层围着「当前焦点框」开洞：有选区围选区，没选区围自动识别到的窗口。
		// 别的屏先起手后本屏转被动：整屏压暗，不再显示悬停框与放大镜。
		const focus: Rect | null = sel && state.phase !== 'idle' ? sel : (lockedByOther ? null : hover);
		if (focus) {
			const f = toCss({x: focus.x, y: focus.y}, scale);
			const fw = focus.w / scale, fh = focus.h / scale;
			place(dimTop, 0, 0, vw, f.y);
			place(dimBottom, 0, f.y + fh, vw, Math.max(0, vh - f.y - fh));
			place(dimLeft, 0, f.y, f.x, fh);
			place(dimRight, f.x + fw, f.y, Math.max(0, vw - f.x - fw), fh);
		} else {
			place(dimTop, 0, 0, vw, vh);
			place(dimBottom, 0, 0, 0, 0);
			place(dimLeft, 0, 0, 0, 0);
			place(dimRight, 0, 0, 0, 0);
		}
		hoverEl.hidden = lockedByOther || !(hover && state.phase === 'idle');
		if (hover && !lockedByOther) place(hoverEl, hover.x / scale, hover.y / scale, hover.w / scale, hover.h / scale);
		selEl.hidden = !sel;
		sizeEl.hidden = !sel;
		// 从有选区开始工具条就常驻（打字 / 画 / 缩放 / 移动中不闪走），只有重新拖选时藏起来。
		toolbar.hidden = !sel || state.phase === 'dragging';
		if (sel) renderSelection(sel, scale, vw, vh);
		renderMagnifier(scale, vw, vh);
		for (const repaint of repaints) repaint();
		root.style.cursor = lockedByOther ? 'default' : cursorNow();
		syncOwnership();
	}

	function showToast(text: string, ms: number): void {
		toastEl.textContent = text;
		toastEl.classList.add('is-on');
		if (toastTimer) win.clearTimeout(toastTimer);
		toastTimer = win.setTimeout(() => {
			toastTimer = 0;
			toastEl.classList.remove('is-on');
		}, ms);
	}

	// ---- 全局单选区（先起手屏锁定） ----
	/** 本页把选区清回无选区（取消 / 撤销到底等）时让出持有权，其它屏恢复可起手。 */
	function syncOwnership(): void {
		if (disposed || !sessionId || claimPending || !ownsSelection || state.selection) return;
		ownsSelection = false;
		void backend.ScreenCaptureRelease().catch((err: unknown) => console.warn('释放截图选区持有权失败', err));
	}

	/** 丢弃本地抢先画出的选区（并发起手没抢到持有权时）：回到 idle、不碰持有权。 */
	function dropLocalSelection(): void {
		closePopover();
		removeTextEdit();
		state = initialCaptureState(state.bounds);
	}

	/** 应用持有者快照：别的屏先起手时本页转被动（丢弃本地选区、不再起选区 / 标注）。 */
	function applyOwner(owner: string): void {
		const mine = !!owner && owner === myName;
		if (owner === '' || mine) {
			lockedByOther = false;
			ownsSelection = mine;
		} else {
			lockedByOther = true;
			ownsSelection = false;
			claimPending = false;
			hover = null;
			pointer = null;
			if (state.selection) dropLocalSelection();
		}
		render();
	}

	function onOwnerEvent(payload: unknown): void {
		const parsed = parseCaptureOwner(payload);
		if (!parsed || disposed || !sessionId || parsed.sessionId !== sessionId) return;
		applyOwner(parsed.owner);
	}

	/** 从「本页没有选区」起手时向 Go 认领：返回自己即持有，否则转被动并丢弃本地选区。 */
	function claimSelection(): void {
		if (!sessionId || !myName || claimPending || ownsSelection) return;
		const sid = sessionId;
		claimPending = true;
		void backend.ScreenCaptureClaim()
			.then((owner: string) => {
				if (disposed || sessionId !== sid) return;
				claimPending = false;
				applyOwner(owner);
			})
			.catch((err: unknown) => {
				claimPending = false;
				console.warn('认领截图选区失败', err);
			});
	}

	// ---- 自动识别 ----
	function fireProbe(p: Point): void {
		const seq = ++probeSeq;
		void backend.ScreenCaptureRegionAt(Math.round(monitor.x + p.x), Math.round(monitor.y + p.y))
			.then((region: CaptureRegion | null) => {
				// 迟到的回复（指针已经动了 / 已经开始选了 / 已被别的屏锁定）一律丢弃。
				if (disposed || seq !== probeSeq || state.phase !== 'idle' || lockedByOther) return;
				hover = region && region.found
					? clampRect({x: region.x - monitor.x, y: region.y - monitor.y, w: region.width, h: region.height}, {w: monitor.w, h: monitor.h})
					: null;
				render();
			})
			.catch((err: unknown) => {
				console.warn('截图区域识别失败', err);
			});
	}

	/** 节流：间隔内的移动合并成一次，用最新指针位置补发，停在哪儿就识别到哪儿。 */
	function probe(): void {
		if (lockedByOther) return;
		const now = win.performance.now();
		const wait = PROBE_INTERVAL_MS - (now - lastProbeAt);
		if (wait <= 0) {
			lastProbeAt = now;
			if (pointer) fireProbe(pointer);
		} else if (!probeTimer) {
			probeTimer = win.setTimeout(() => {
				probeTimer = 0;
				lastProbeAt = win.performance.now();
				if (!disposed && !lockedByOther && pointer && state.phase === 'idle') fireProbe(pointer);
			}, wait);
		}
	}

	// ---- 帧 ----
	function onFrameEvent(payload: unknown): void {
		const parsed = parseCaptureFrame(payload);
		if (!parsed || disposed) return;
		if (!myName) pendingFrame = parsed; // 窗口名还没换回来：先记着，booted 返回后再认领
		else if (parsed.target === myName) void loadFrame(parsed);
	}

	async function loadFrame(payload: CaptureFramePayload): Promise<void> {
		// 新一轮到达先取消上一轮还没完成的加载；代次（seq）与 signal 双闸挡住迟到回写。
		if (frameAbort) frameAbort.abort();
		const ac = new AbortController();
		frameAbort = ac;
		const seq = ++frameSeq;
		const stale = (): boolean => disposed || ac.signal.aborted || seq !== frameSeq;
		let lastErr: unknown = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (stale()) return;
			let blobUrl = '';
			try {
				// 先 fetch 成 Blob 再喂 <img>（object URL）：PNG 帧约 4 MB（原 BMP 14.75 MB），走本地路由，
				// 比直链 <img>.src 经 WebResourceRequested 边下边解码快且稳；失败时也能立刻拿到状态码。
				const resp = await win.fetch(payload.url, {cache: 'no-store', signal: ac.signal});
				if (!resp.ok) throw new Error('帧路由返回 ' + resp.status);
				const blob = await resp.blob();
				if (stale()) return;
				blobUrl = URL.createObjectURL(blob);
				frameEl.src = blobUrl;
				await frameEl.decode();
				if (stale() || frameEl.getAttribute('src') !== blobUrl) {
					URL.revokeObjectURL(blobUrl);
					return;
				}
			} catch (err) {
				if (blobUrl) {
					if (frameEl.getAttribute('src') === blobUrl) frameEl.removeAttribute('src');
					URL.revokeObjectURL(blobUrl);
				}
				if (stale()) return; // 被收起 / 新一轮取消的中止不算失败，不上报 failed
				lastErr = err;
				continue;
			}
			// 解码成功并确认仍是本轮才生效：替换旧 object URL、提交显示器参数（失败轮不污染当前帧的坐标）。
			const prevUrl = frameBlobUrl;
			frameBlobUrl = blobUrl;
			if (prevUrl && prevUrl !== blobUrl) URL.revokeObjectURL(prevUrl);
			if (frameAbort === ac) frameAbort = null;
			monitor = {x: payload.x, y: payload.y, w: payload.width, h: payload.height};
			closePopover();
			removeTextEdit();
			frame = frameEl;
			state = initialCaptureState({w: payload.width, h: payload.height});
			hover = null;
			pointer = null;
			sessionId = payload.sessionId;
			lockedByOther = false;
			ownsSelection = false;
			claimPending = false;
			// 保活期间主题变更会把窗口背景改回主题色（settings-changed → applyAppearance）：帧画好后、
			// 显示之前再压回黑色，免得露出来的瞬间闪一下主题色。
			void backend.SetWindowBg(0, 0, 0).catch((err: unknown) => console.warn('设置遮罩背景失败', err));
			render();
			try {
				await backend.ScreenCaptureProgress(paintedStage(payload.sessionId));
			} catch (err) {
				// 没报上去时 Go 侧的看护计时同样会收起这一轮；不能让它变成未处理的 rejection。
				console.warn('截图进度上报失败', err);
			}
			return;
		}
		// 两次都失败且仍是本轮有效加载：立即上报 failed，让 Go 清会话、隐藏遮罩并弹系统通知，
		// 不再静默 return 让用户干等看护超时（那期间热键还一直被入口闸挡住）。
		if (stale()) return;
		frameEl.removeAttribute('src');
		console.warn('截图冻结帧加载失败（已重试一次）', lastErr);
		try {
			await backend.ScreenCaptureProgress(failedStage(payload.sessionId));
		} catch (err) {
			console.warn('截图失败上报失败', err);
		}
	}

	function resetPage(): void {
		// 递增代次并中止在途加载：迟到的 decode 回调醒来后看到 seq 已变，不会回写或上报 painted。
		frameSeq += 1;
		if (frameAbort) {
			frameAbort.abort();
			frameAbort = null;
		}
		if (frameBlobUrl) {
			URL.revokeObjectURL(frameBlobUrl);
			frameBlobUrl = '';
		}
		closePopover();
		removeTextEdit();
		state = initialCaptureState({w: monitor.w, h: monitor.h});
		hover = null;
		pointer = null;
		sessionId = '';
		lockedByOther = false;
		ownsSelection = false;
		claimPending = false;
		frame = null;
		// 保活期间不占着解码后的整屏位图；下一轮的帧到达时重新加载。
		frameEl.removeAttribute('src');
		render();
	}

	// ---- 完成 / 收起 ----
	/** 请求 Go 收起本轮并清页面。失败时保持原状——帧一清，Esc / 右键 / 键盘全被「没有帧」挡住，
	 * 用户面对一扇置顶窗只剩 Alt+F4；留着原状，Esc 就能重试。调用期间 busy 由调用方持有。 */
	async function dismiss(): Promise<void> {
		// 记下发起时的代次：收起 IPC 在途期间若热键已开了新一轮，迟到的回复不能把新帧抹掉。
		const epoch = frameSeq;
		try {
			await backend.ScreenCaptureDismiss();
			if (frameSeq === epoch) resetPage();
		} catch (err) {
			console.warn('收起截图失败', err);
			showToast('收起截图失败，请按 Esc 重试', 3000);
		}
	}

	async function runDismiss(): Promise<void> {
		if (busy) return;
		busy = true;
		await dismiss();
		busy = false;
	}

	function pause(ms: number): Promise<void> {
		return new Promise((resolve) => {
			win.setTimeout(resolve, ms);
		});
	}

	async function finish(action: FinishAction): Promise<void> {
		if (busy || !frame) return;
		if (state.phase === 'typing') commitTextEdit();
		const plan = exportSelection(state);
		if (busy || !plan) return;
		busy = true;
		try {
			const composed = composeCaptureCanvas(doc, frame, plan.selection, plan.shapes, dpr());
			if (!composed) throw new Error('无法合成截图');
			const dataURL = await blobToDataURL(await canvasToPngBlob(composed));
			if (dataURL.length > MAX_EXPORT_CHARS) throw new Error('选区太大，无法导出，请缩小选区后再试');
			const hint = captureFileHint(new Date(), plan.selection.w, plan.selection.h);
			const result = await backend.ScreenCaptureFinish(dataURL, action, hint);
			if (!result) throw new Error('截图没有返回结果');
			if (result.canceled) {
				showToast('已取消保存', 1500);
				return;
			}
			if (!result.ok) throw new Error(result.message || '截图失败');
			// 遮罩一收起窗口就被隐藏，页面上的提示留不住。复制：立刻消失本身就是反馈，不停留；
			// 保存：停留片刻让「存到哪儿了」看得见——保存目录没有别的出口，保存后顺带复制失败的
			// 附注也只有这里能看到。
			if (action !== 'copy') {
				showToast(result.message || '已保存', toastMs);
				await pause(toastMs);
			}
			await dismiss();
		} catch (err) {
			console.warn('截图完成失败', err);
			showToast('截图失败：' + errorMessage(err), 3000);
		} finally {
			busy = false;
			render();
		}
	}

	// ---- 指针 / 键盘 ----
	function startSelection(p: Point, hovered: Rect | null): void {
		// 按下时光标停在一个自动识别到的窗口上：松手时若只是点击，就选中那块区域。
		// 从「本页没有选区」起手要先向 Go 认领（全局只允许一个选区，先起手屏锁定）。
		const needsClaim = !state.selection;
		state = beginSelection(state, p, hovered);
		if (needsClaim) claimSelection();
	}

	/** 手势半途取消（指针捕获丢失 / pointercancel / 右键）：还原到这次操作之前。 */
	function cancelGesture(): void {
		if (!gestureInProgress(state)) return;
		state = cancelOperation(state);
		render();
	}

	function onSecondary(): void {
		if (lockedByOther) return;
		// 右键逐级回退：正在输入文字先取消文字；手势进行中取消这一下；有步可撤就撤销；否则收起。
		if (state.phase === 'typing') {
			cancelTextEdit();
			return;
		}
		if (gestureInProgress(state)) cancelGesture();
		else if (canUndo(state)) step(undo(state));
		else void runDismiss();
	}

	/** 起了手势才抓指针捕获：拖出窗口也收得到 move / up。 */
	function capturePointer(e: PointerEvent): void {
		try {
			surface.setPointerCapture(e.pointerId);
		} catch {
			// 忽略原因：指针已抬起等边界情况下抓不到捕获，只是不能拖出窗口，不影响后续处理
		}
	}

	function onPointerDown(e: PointerEvent): void {
		if (busy || lockedByOther) return;
		if (e.button === 2) {
			onSecondary();
			return;
		}
		if (!frame || e.button !== 0) return;
		if (state.phase === 'typing') {
			// 正在输入文字时点画面：先提交文字，这一下不另起选区或图形。
			commitTextEdit();
			return;
		}
		closePopover();
		// 上一个手势没等到松手（有 lostpointercapture 兜着，理论上到不了这里）：先还原，别卡在拖拽态。
		cancelGesture();
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
		probeSeq += 1;
		const hovered = hover;
		hover = null;
		const sel = state.selection;
		let startTextEdit = false;
		if (state.phase === 'selected' && sel) {
			const handle = handleAt(p, sel, dpr());
			if (handle) state = beginResize(state, handle, p);
			else if (pointInRect(p, sel)) {
				if (e.detail >= 2) {
					void finish('copy');
					return;
				}
				if (state.tool === 'move') state = beginMove(state, p);
				else if (state.tool === 'text') {
					state = beginText(state, p, dpr());
					startTextEdit = state.phase === 'typing';
				} else state = beginDraw(state, p, state.strokeCss * dpr(), dpr());
			} else startSelection(p, hovered);
		} else if (state.phase === 'idle') startSelection(p, hovered);
		else return;
		if (gestureInProgress(state)) capturePointer(e);
		render();
		if (startTextEdit) beginTextEdit();
	}

	function onPointerMove(e: PointerEvent): void {
		if (!frame || lockedByOther) return;
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
		// 正在输入文字时移动指针不改选区 / 标注，也避免每次都重画整块选区画布。
		if (state.phase === 'typing') return;
		// 手势进行中却已经没有按键按着：松手事件丢了（切窗、系统打断），按取消处理——
		// 否则选区会一直跟着没按键的光标走。
		if (gestureInProgress(state) && e.buttons === 0) {
			cancelGesture();
			return;
		}
		switch (state.phase) {
			case 'dragging': state = updateSelection(state, p); break;
			case 'drawing': state = updateDraw(state, p); break;
			case 'resizing': state = updateResize(state, p); break;
			case 'moving': state = updateMove(state, p); break;
			case 'idle': probe(); break;
			default: break;
		}
		render();
	}

	function onPointerUp(e: PointerEvent): void {
		if (!frame || lockedByOther || e.button !== 0) return;
		const p = toPhysical(e.clientX, e.clientY, dpr());
		switch (state.phase) {
			case 'dragging': state = endSelection(state, p); break;
			case 'drawing': state = endDraw(state); break;
			case 'resizing': state = endResize(state); break;
			case 'moving': state = endMove(state); break;
			default: return;
		}
		render();
	}

	function onKeyDown(e: KeyboardEvent): void {
		if (busy || !frame || lockedByOther || e.isComposing || state.phase === 'typing') return;
		const key = e.key.toLowerCase();
		if (e.ctrlKey || e.metaKey) {
			if (key === 'c') {
				e.preventDefault();
				void finish('copy');
			} else if (key === 's') {
				e.preventDefault();
				void finish(e.shiftKey ? 'save-as' : 'save');
			} else if (key === 'z') {
				e.preventDefault();
				step(e.shiftKey ? redo(state) : undo(state));
			} else if (key === 'y') {
				e.preventDefault();
				step(redo(state));
			}
			return;
		}
		if (e.altKey) return;
		if (key === 'enter') {
			e.preventDefault();
			void finish('copy');
			return;
		}
		const tool = TOOL_KEYS[key];
		if (tool) {
			closePopover();
			step(setTool(state, tool));
		}
	}

	// ---- 生命周期 ----
	async function start(): Promise<void> {
		buildToolbar();
		doc.body.appendChild(root);
		// 整个遮罩面进弹层栈：Esc 由栈分发到 close（收起本轮截图）。没有帧也照常收起——万一遮罩在
		// 没有会话的情况下露出来（系统还原了它最小化的窗口），Esc 得收得掉。
		detachLayer = attachDismissibleLayer({
			id: 'capture-overlay', kind: 'popover', element: root,
			close: () => {
				void runDismiss();
			},
		}, layerAbort.signal);
		deps.onFrame(onFrameEvent);
		deps.onOwner(onOwnerEvent);
		on(surface, 'pointerdown', (e) => onPointerDown(e as PointerEvent));
		on(surface, 'pointermove', (e) => onPointerMove(e as PointerEvent));
		on(surface, 'pointerup', (e) => onPointerUp(e as PointerEvent));
		on(surface, 'pointercancel', cancelGesture);
		on(surface, 'lostpointercapture', cancelGesture);
		on(surface, 'contextmenu', (e) => e.preventDefault());
		on(win, 'resize', () => {
			closePopover();
			render();
		});
		on(win, 'keydown', (e) => onKeyDown(e as KeyboardEvent));
		render();
		// 先订阅再报 booted：Go 会在处理 booted 时投帧，那一条先于本函数返回到达。
		myName = await backend.ScreenCaptureProgress('booted');
		if (disposed) return;
		const queued = pendingFrame;
		pendingFrame = null;
		if (queued && queued.target === myName) void loadFrame(queued);
	}

	function dispose(): void {
		disposed = true;
		frameSeq += 1;
		if (frameAbort) {
			frameAbort.abort();
			frameAbort = null;
		}
		if (frameBlobUrl) {
			URL.revokeObjectURL(frameBlobUrl);
			frameBlobUrl = '';
		}
		closePopover();
		removeTextEdit();
		if (probeTimer) win.clearTimeout(probeTimer);
		if (toastTimer) win.clearTimeout(toastTimer);
		for (const off of offs.splice(0)) off();
		layerAbort.abort();
		detachLayer = null;
		root.remove();
	}

	return {start, dispose};
}
