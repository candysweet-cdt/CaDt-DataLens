// capture-overlay.ts：截图遮罩页的组合根——建 DOM、接指针 / 键盘、驱动状态机、与 Go 握手。
//
// 一块显示器一扇窗：本页只管自己这块屏（帧、坐标、选区都不出屏）。纯逻辑全在兄弟模块，
// 这里只有「事件 → 状态机 → 重绘」的接线和几条绑定：
//   ScreenCaptureProgress  booted（换回本窗口名）/ painted（帧已画好；Go 收齐各屏才统一显示）
//   ScreenCaptureRegionAt  选区的自动识别（指针所在处别的程序的窗口矩形）
//   ScreenCaptureFinish    复制 / 保存
//   ScreenCapturePin       钉在桌面（选区连同标注开成一扇置顶贴图窗）
//   ScreenCaptureOCR       文字识别：选区图发给外部工具里配置的 OCR 后端，结果开一扇结果窗
//   ScreenCaptureToAI / OpenInApp   把选区图交给主窗口（图片附件进 AI 输入区 / 以图片标签页打开）
//   ScreenCaptureRememberSelection  每截走一块就记一块（开了「记住上次选区」时下一轮直接框出）
//   ScreenCaptureDismiss   收起
// 指针手势的判定与转移在 gesture/capture-pointer.ts（纯函数，有行为测试）；这里只做坐标换算与重绘。
// Esc 不自挂监听：整个遮罩面经 core/ui/public.ts 的 attachDismissibleLayer 登记进弹层栈，
// 由栈统一分发（overlay-esc-guard 口径；新代码不从 core/ui/ 的实现文件深引）。
// 方案与取舍见 docs/unfinished-plans/screen-capture.md。

import type {Backend, CaptureRegion} from '../types/backend.d.ts';
import {attachDismissibleLayer, createTextarea} from '../core/ui/public.ts';
import {copyTextToClipboard} from '../core/clipboard.ts';
import {el} from '../core/dom.ts';
import {formatColorHex, formatColorRgb} from '../core/humanize.ts';
import {blobToDataURL, canvasToPngBlob} from '../core/image-clipboard.ts';
import {
	type Handle, type Point, type PressMark, type Rect,
	CLICK_SLOP_CSS, HANDLES, MIN_SELECTION, SHAPE_HANDLE_RADIUS_CSS, clampRect, cursorForHandle, handleAnchor, handleAt, isDoublePress,
	magnifierAnchor, pointInRect, scaleOf, sizeLabelAnchor, toCss, toPhysical, withinCss,
} from './capture-geometry.ts';
import {CAPTURE_TEXT_FONT, CAPTURE_TEXT_WEIGHT, TEXT_LINE_HEIGHT, captureTextFont, drawShape, type Shape} from './capture-shapes.ts';
import {
	type CaptureState,
	canRedo, canUndo, cancelOperation, clearMasks, deleteSelectedShape, duplicateSelectedShape, endText, exportSelection, gestureInProgress,
	initialCaptureState, moveTextDraft, redo, selectShape, selectedBox, selectedShape, setColor, setArrowHeads, setBrushCss, setFontSizeCss, setHighlightCss,
	setLineStyle, setMarkerCss, setMaskCss, setMaskKind, setMaskStyle, setPenKind, setShapeKind, setStrokeCss, setTextBg, setTool, shapeAtPoint,
	restoreSelection,
	TOOL_KEYS, undo, updateText,
} from './capture-state.ts';
import {captureFileHint, composeCaptureCanvas} from './capture-export.ts';
import {capturePenCursor, capturePenSamples, createCaptureInk} from './gesture/capture-pen.ts';
import {type CaptureFramePayload, failedStage, paintedStage, parseCaptureFrame, parseCaptureOwner} from './capture-frame.ts';
import {MAG_SIZE_CSS, drawMagnifier, samplePixel} from './capture-magnifier.ts';
import {dragTo, nudgeSelectionBy, pressAt, releaseAt, undoFirstPress} from './gesture/capture-pointer.ts';
import {MENU_CLOSE_SWALLOW_MS, createPopoverHost} from './toolbar/capture-popover.ts';
import {createCaptureToolbar, type CaptureToolbar} from './toolbar/capture-toolbar.ts';

export type FinishAction = 'copy' | 'save' | 'save-as';

/** 导出计划：选区与它上面的标注。 */
type ExportPlan = NonNullable<ReturnType<typeof exportSelection>>;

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

/** 松手时按下处的窗口识别还没回来，最多等这么久再判定这一下点在了哪扇窗口上（刚移过去就点）。 */
const CLICK_PROBE_WAIT_MS = 150;

/** 识别结果的新鲜度：按下点离「它是为哪个指针位置识别的」不超过这么多 CSS 像素才算数。 */
const PROBE_FRESH_CSS = 2;

/** 一次主键按下的记号（双击的兜底要回看两下）：sel 是按下时指针落在的那块选区，落在选区外为 null。 */
type PressNote = PressMark & {sel: Rect | null};

/** 选区画布上一次画的内容；这些都没变就不用重画。 */
type Painted = {frame: string; sel: Rect; scale: number; shapes: readonly Shape[]; draft: Shape | null; highlight: boolean; editing: number | null};

/** 归给焦点所在输入控件的按键：滑杆 / 取色框自己的操作键（无修饰键时）。其余按键照常当截图快捷键。 */
const CONTROL_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

/** 导出 data URL 的长度上限（字符）。JS→Go 的调用通道一次最多收 64 MiB，超了只会得到一条英文的
 * 通道错误；在这里先挡下、说人话。4K 全屏选区最坏约 44 MB，碰不到它。 */
const MAX_EXPORT_CHARS = 60 * 1024 * 1024;

/** 自绘笔刷光标的固定直径（CSS px）：橡皮擦没有笔刷大小，画个不大不小的圈表示「划过去就删」。 */
const ERASER_CURSOR_CSS = 22;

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
	// 文字识别的外部工具（来源 / 工具名）：没配置就是 null，工具条上不出「文字识别」。
	let ocrInfo: {available: boolean; label: string} | null = null;
	let ocrBusy = false;
	// 全局只允许一个选区：别的屏先起手后本屏转被动（整屏压暗、不再起选区 / 标注）。
	let lockedByOther = false;
	// 本页是否持有（或正在认领）选区：持有者在选区清回无选区时让出。
	let ownsSelection = false;
	let claimPending = false;
	// 认领失败过：不再反复重试（否则每次重绘都去撞一次）。别的屏真起手了，广播照旧会把本页转被动。
	let claimFailed = false;
	// 窗口名还没换回来时收到的帧，按目标窗各记一条——帧事件是全窗口广播，几块屏几乎同时回报 booted 时
	// 别的屏的帧也会到这里，只记「最后一条」会被它盖掉，本页的帧就再也等不到了。
	const pendingFrames = new Map<string, CaptureFramePayload>();
	// 最近一次持有者广播（不论属于哪一轮）：本页的帧比它晚到时，据此恢复「别的屏已先起手」的被动态。
	let lastOwner: {sessionId: string; owner: string} | null = null;
	let busy = false;
	let disposed = false;
	// frameSeq / frameAbort：帧加载的代次与取消闸。新一轮、resetPage 或 dispose 一到，旧加载立即作废。
	let frameSeq = 0;
	let loadingSession = '';
	let frameAbort: AbortController | null = null;
	let frameBlobUrl = '';
	let probeSeq = 0;
	let lastProbeAt = -Infinity;
	let probeTimer = 0;
	// 在途的窗口识别；hover 是为 hoverAt 这个指针位置识别出来的（按下时据此判断它过没过期）。
	let probeInFlight: Promise<void> | null = null;
	let hoverAt: Point | null = null;
	let toastTimer = 0;
	// 主键按下的记号：lastPress 只记落在选区里的（选区里双击 = 复制，靠它自己量，见 capture-geometry.ts 的
	// isDoublePress）；lastPress / prevPress 记每一次按下，给浏览器 dblclick 的兜底回看「前两下落在哪」。
	let lastPress: PressMark | null = null;
	let lastPressAny: PressNote | null = null;
	let prevPressAny: PressNote | null = null;
	let pressSeq = 0;
	// 松手了、但这一下是不是「点中了某扇窗口」还在等识别结果（见 onPointerUp）：期间不算手势被打断。
	let releasePending = false;
	// 遮罩面在弹层栈里的登记：中止信号一到即出栈（窗口卸载时收口）。
	const layerAbort = new AbortController();
	let detachLayer: (() => void) | null = null;
	const offs: Array<() => void> = [];
	const measureCanvas = doc.createElement('canvas');
	const measureCtx = measureCanvas.getContext('2d');
	// 遮罩（马赛克 / 模糊）的暂存画布：每次重绘都要用，建一次反复使。
	const scratch = doc.createElement('canvas');
	let textEdit: {input: HTMLTextAreaElement} | null = null;
	// 选区画布上一次画的内容：没变就不重画（铺满马赛克的选区整块重画要几十毫秒，指针在选区上滑过不该每次都付）。
	let painted: Painted | null = null;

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
	const ink = doc.createElement('canvas');
	ink.className = 'capture-ink';
	const paintInk = createCaptureInk(ink);
	let penCursor = {width: 0, css: ''};
	const handles = new Map<Handle, HTMLElement>();
	// 画布先入 DOM、手柄后入：画布现在会画底图（不透明），手柄必须叠在它上面才看得见。
	selEl.append(canvas, ink);
	// 选区四角的 L 形角标：细框线在复杂画面上不显眼，白角标一眼能看出框在哪儿。
	for (const corner of ['nw', 'ne', 'sw', 'se']) selEl.appendChild(el('span', 'capture-corner capture-corner-' + corner));
	// 选中标注的选框与它的八个手柄（缩放标注用），叠在画布上、选区手柄之下。
	const shapeBox = el('div', 'capture-shape-box');
	const shapeHandles = new Map<Handle, HTMLElement>();
	for (const name of HANDLES) {
		const node = el('div', 'capture-handle');
		shapeBox.appendChild(node);
		shapeHandles.set(name, node);
	}
	selEl.appendChild(shapeBox);
	for (const name of HANDLES) {
		const node = el('div', 'capture-handle');
		selEl.appendChild(node);
		handles.set(name, node);
	}
	const sizeEl = el('div', 'capture-size');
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
	const pickerCtx = picker.getContext('2d', {willReadFrequently: true});
	const toastEl = el('div', 'capture-toast');
	toastEl.setAttribute('role', 'status');
	// 自绘的笔刷光标：画笔 / 荧光笔 / 序号标 / 涂抹 / 橡皮擦在指针处画一个实际大小的圈（系统光标藏起来）。
	const brushEl = el('div', 'capture-brush-cursor');
	brushEl.setAttribute('aria-hidden', 'true');
	root.append(frameEl, surface, dimTop, dimBottom, dimLeft, dimRight, hoverEl, selEl, sizeEl, magEl, brushEl, toastEl);

	function on(target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void {
		target.addEventListener(type, handler, options);
		offs.push(() => target.removeEventListener(type, handler, options));
	}

	// ---- 浮层与工具条 ----
	const popovers = createPopoverHost(doc, root);

	function exportReady(): boolean {
		return !!state.selection && (state.phase === 'selected' || state.phase === 'typing');
	}

	/** 状态机转移动作：没有变化不重绘。 */
	function step(next: CaptureState): void {
		if (next === state) return;
		state = next;
		render();
	}

	const toolbar: CaptureToolbar = createCaptureToolbar({
		doc, root, host: popovers,
		actions: {
			setTool: (tool) => step(setTool(state, tool)),
			selectShape: (index) => step(selectShape(state, index)),
			setShapeKind: (kind) => step(setShapeKind(state, kind)),
			setColor: (color) => step(setColor(state, color)),
			setStrokeCss: (value) => step(setStrokeCss(state, value, dpr())),
			setFontSizeCss: (value) => step(setFontSizeCss(state, value, dpr())),
			setMarkerCss: (value) => step(setMarkerCss(state, value, dpr())),
			setHighlightCss: (value) => step(setHighlightCss(state, value, dpr())),
			setLineStyle: (style) => step(setLineStyle(state, style)),
			setArrowHeads: (heads) => step(setArrowHeads(state, heads)),
			setPenKind: (kind) => step(setPenKind(state, kind)),
			setTextBg: (on) => step(setTextBg(state, on)),
			setMaskKind: (kind) => step(setMaskKind(state, kind)),
			setMaskStyle: (style) => step(setMaskStyle(state, style)),
			setMaskCss: (value) => step(setMaskCss(state, value, dpr())),
			setBrushCss: (value) => step(setBrushCss(state, value)),
			clearMasks: () => step(clearMasks(state)),
			deleteSelected: () => step(deleteSelectedShape(state)),
			duplicateSelected: () => step(duplicateSelectedShape(state, dpr())),
			undo: () => step(undo(state)),
			redo: () => step(redo(state)),
			save: () => void finish('save'),
			copy: () => void finish('copy'),
			cancel: () => void runDismiss(),
			pin: () => void pinSelection(),
			ocr: () => void runOcr(),
			toAI: () => void runShare('toAI'),
			openInApp: () => void runShare('openInApp'),
		},
	});

	// ---- 文字标注输入框（元素级 Esc 语义：data-esc-local 让弹层栈让路，打字时不误关遮罩）----
	// 多行：回车换行，Ctrl + 回车提交；失焦也提交（与单行时一致）。
	function removeTextEdit(): void {
		if (!textEdit) return;
		const input = textEdit.input;
		textEdit = null;
		input.remove();
	}

	/** 文字块此刻的尺寸（选区坐标下的物理像素）：宽取最长的一行（每行单独量），高按行数 × 行高——与画布上的画法同一口径。 */
	function textBlockSize(draft: Extract<Shape, {type: 'text'}>): {w: number; h: number} {
		const lines = draft.text.split('\n');
		let width = draft.size;
		if (measureCtx) {
			measureCtx.font = captureTextFont(draft.size);
			width = Math.max(draft.size, ...lines.map((line) => measureTextWidth(measureCtx, line)));
		} else {
			width = Math.max(draft.size, ...lines.map((line) => [...line].length * draft.size));
		}
		return {w: width, h: Math.max(1, lines.length) * draft.size * TEXT_LINE_HEIGHT};
	}

	/**
	 * 文字块不许伸出选区：提交后它画在只有选区那么大的画布上，伸出去的部分会被裁掉。落点靠右 / 靠下时，
	 * 随着文字变宽、变多把草稿的左上角往左上挪，输入框跟着草稿走（以前落点只钳到选区的右 / 下边线，
	 * 输入框从那里向右下伸出去，贴着屏幕右下角的选区里文字一提交就没了半截）。
	 */
	function keepTextInside(): void {
		const draft = state.draft;
		if (!state.selection || !draft || draft.type !== 'text') return;
		const block = textBlockSize(draft);
		state = moveTextDraft(state, Math.min(draft.x, state.selection.w - block.w), Math.min(draft.y, state.selection.h - block.h));
	}

	function fitTextInput(): void {
		if (!textEdit || !state.draft || state.draft.type !== 'text') return;
		const draft = state.draft;
		const scale = dpr();
		const cssSize = Math.max(8, draft.size / scale);
		const lines = draft.text.split('\n');
		const width = textBlockSize(draft).w / scale + 4;
		const input = textEdit.input;
		input.style.left = draft.x / scale + 'px';
		input.style.top = draft.y / scale + 'px';
		input.style.width = Math.ceil(width + 10) + 'px';
		input.style.height = Math.ceil(cssSize * TEXT_LINE_HEIGHT * lines.length + 6) + 'px';
		input.style.fontSize = cssSize + 'px';
		input.style.color = draft.color;
		// 与画布同一套字体字重：输入框若跟着界面字体设置走，提交的一瞬间字形会跳一下。
		input.style.fontFamily = CAPTURE_TEXT_FONT;
		input.style.fontWeight = String(CAPTURE_TEXT_WEIGHT);
	}

	/** 量一行文字的宽度（物理像素）；上下文读不到字宽时按一个字宽估。 */
	function measureTextWidth(ctx: CanvasRenderingContext2D, line: string): number {
		return ctx.measureText(line || ' ').width || [...line].length * (state.draft && state.draft.type === 'text' ? state.draft.size : 16);
	}

	/** 把焦点交给输入框；个别环境不支持 focus 选项时退回普通 focus，仍要拿到输入焦点。 */
	function focusInput(input: HTMLTextAreaElement): void {
		try {
			input.focus({preventScroll: true});
		} catch (err) {
			// 忽略原因：focus 选项不被支持只是少防一次滚动，焦点照样要给
			input.focus();
		}
	}

	function beginTextEdit(): void {
		removeTextEdit();
		if (state.phase !== 'typing' || !state.draft || state.draft.type !== 'text') return;
		const built = createTextarea({
			className: 'capture-text-input', value: state.draft.text, spellcheck: false,
			placeholder: '输入文字', attrs: {'aria-label': '文字标注', 'data-esc-local': '', rows: '1'},
		});
		const input = built.control as HTMLTextAreaElement;
		input.addEventListener('input', () => {
			if (!textEdit || textEdit.input !== input) return;
			state = updateText(state, input.value);
			keepTextInside();
			fitTextInput();
			render();
		});
		input.addEventListener('keydown', (e: KeyboardEvent) => {
			e.stopPropagation();
			if (e.isComposing || e.keyCode === 229) return;
			// 回车换行是输入框的默认行为，不拦；Ctrl + 回车提交，Esc 取消。
			if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				commitTextEdit();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				cancelTextEdit();
			}
		});
		// 失焦即提交——但晚一拍再判：焦点要是被同一次按下 / 一次抢焦点拿走又马上还回来（见 focusTextEdit），
		// 这一拍结束时焦点还在输入框里，不算失焦。
		input.addEventListener('blur', () => {
			win.setTimeout(() => {
				if (textEdit && textEdit.input === input && doc.activeElement !== input) commitTextEdit();
			}, 0);
		});
		textEdit = {input};
		selEl.appendChild(input);
		keepTextInside();
		fitTextInput();
		render();
		focusTextEdit(input);
	}

	/**
	 * 把焦点给输入框并守住。起手那一下是 pointerdown：此刻 focus() 给了焦点，浏览器随后处理同一次按下
	 * （mousedown 的默认行为）又会把它拿走——输入框一 blur 就被当成提交，空文字直接丢弃，看起来就是
	 * 「点了没反应」。所以按下那一下先 preventDefault（见 onPointerDown），再等这次事件派发完补一次焦点。
	 */
	function focusTextEdit(input: HTMLTextAreaElement): void {
		const claim = (): void => {
			if (textEdit && textEdit.input === input && doc.activeElement !== input) focusInput(input);
		};
		claim();
		win.setTimeout(claim, 0);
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

	/** 屏幕本地点 → 选区坐标。 */
	function localOf(p: Point): Point {
		const sel = state.selection;
		return sel ? {x: p.x - sel.x, y: p.y - sel.y} : p;
	}

	function penTip(): string {
		const width = state.penKind === 'highlighter' ? state.highlightCss : state.strokeCss;
		if (penCursor.width !== width) penCursor = {width, css: capturePenCursor(width)};
		return penCursor.css;
	}

	function cursorNow(): string {
		const sel = state.selection;
		if (lockedByOther) return 'default';
		if (state.phase === 'moving' || state.phase === 'shapemove') return 'move';
		if (state.phase === 'typing') return 'text';
		// 擦除拖动中系统光标也藏掉，指针处只有自绘的圈。
		if (state.phase === 'erasing') return 'none';
		if (state.phase === 'drawing' && state.tool === 'pen') return penTip();
		if (!sel || state.phase !== 'selected' || !pointer) return 'crosshair';
		const scale = dpr();
		const handle = handleAt(pointer, sel, scale);
		if (handle) return cursorForHandle(handle);
		if (state.tool === 'pen') return pointInRect(pointer, sel) ? penTip() : 'crosshair';
		const box = selectedBox(state, scale);
		// 与手势判定同一口径（gesture/capture-pointer.ts）：光标显示什么，点下去就是什么。
		const shapeHandle = box ? handleAt(localOf(pointer), box, scale, SHAPE_HANDLE_RADIUS_CSS) : null;
		if (shapeHandle) return cursorForHandle(shapeHandle);
		if (pointInRect(pointer, sel)) {
			// 自绘笔刷圈的工具把系统光标藏掉（拖动、缩放选框时仍然用上面的手柄光标）。
			if (brushDiameterNow() !== null) return 'none';
			// 选择工具下压在任何标注上都是「拖它」；画图工具下只有已选中的那个能拖。
			const hit = shapeAtPoint(state, pointer, scale);
			if (hit >= 0 && (state.tool === 'move' || hit === state.selected)) return 'move';
			if (state.tool === 'move') return 'move';
			if (state.tool === 'text') return 'text';
		}
		return 'crosshair';
	}

	/** 当前工具的笔刷圈直径（CSS px）；不画的工具返回 null。只在选区内、选区落定时画。 */
	function brushDiameterNow(): number | null {
		if (!state.selection || state.phase !== 'selected' || !pointer || !pointInRect(pointer, state.selection)) return null;
		if (state.tool === 'eraser') return ERASER_CURSOR_CSS;
		if (state.tool === 'marker') return state.markerCss;
		if (state.tool === 'mosaic' && state.maskKind === 'stroke') return state.brushCss;
		return null;
	}

	/** 笔刷圈跟着指针走；没有（或指针不在选区里）就藏起来。擦除拖动中也跟着，直径按橡皮擦的固定大小。 */
	function renderBrushCursor(): void {
		const diameter = lockedByOther ? null : state.phase === 'erasing' ? ERASER_CURSOR_CSS : brushDiameterNow();
		brushEl.hidden = diameter === null || !pointer;
		if (diameter === null || !pointer) return;
		const css = toCss(pointer, dpr());
		brushEl.style.transform = 'translate(' + (css.x - diameter / 2) + 'px, ' + (css.y - diameter / 2) + 'px)';
		brushEl.style.width = diameter + 'px';
		brushEl.style.height = diameter + 'px';
	}

	function renderSelection(sel: Rect, scale: number): void {
		const origin = toCss({x: sel.x, y: sel.y}, scale);
		const w = sel.w / scale, h = sel.h / scale;
		place(selEl, origin.x, origin.y, w, h);
		for (const [name, node] of handles) {
			const anchor = handleAnchor(name);
			node.style.left = anchor.x * 100 + '%';
			node.style.top = anchor.y * 100 + '%';
		}
		// 选中标注的选框：画完一笔 / 点中一个标注时贴着它显示（拖动、缩放中也跟着）；改文字时输入框已经在那儿，不叠。
		const box = state.tool === 'pen' ? null : selectedBox(state, scale);
		const boxShown = !!box && (state.phase === 'selected' || state.phase === 'shapemove' || state.phase === 'shaperesize');
		shapeBox.hidden = !boxShown;
		if (box) {
			place(shapeBox, box.x / scale, box.y / scale, box.w / scale, box.h / scale);
			for (const [name, node] of shapeHandles) {
				const anchor = handleAnchor(name);
				node.style.left = anchor.x * 100 + '%';
				node.style.top = anchor.y * 100 + '%';
			}
		}
		renderAnnotations(sel, scale);
	}

	function renderSize(sel: Rect, scale: number, vw: number, vh: number, toolbarAbove: boolean): void {
		const size = sel.w + ' × ' + sel.h;
		if (sizeEl.textContent !== size) sizeEl.textContent = size;
		const sizeW = sizeEl.offsetWidth, sizeH = sizeEl.offsetHeight;
		const at = sizeLabelAnchor(sel, scale, {w: sizeW, h: sizeH, toolbarAbove}, vw, vh);
		sizeEl.style.transform = 'translate(' + at.x + 'px, ' + at.y + 'px)';
	}

	/** 只有马赛克、模糊和荧光笔需要读底图。普通草稿单独画，移动时不用重算已经画好的遮罩。 */
	function renderAnnotations(sel: Rect, scale: number): void {
		const editing = state.phase === 'typing' ? state.editText : null;
		const pending = state.draft && state.draft.type !== 'text' ? state.draft : null;
		const composite = (s: Shape) => s.type === 'mask' || (s.type === 'pen' && s.highlight);
		const draft = pending?.type === 'mask' ? pending : null;
		const highlight = pending?.type === 'pen' && !!pending.highlight;
		ink.hidden = !pending || !!draft;
		if (!ink.hidden && pending) {
			if (ink.width !== sel.w) ink.width = sel.w;
			if (ink.height !== sel.h) ink.height = sel.h;
		}
		paintInk(ink.hidden ? null : pending, scale);
		// 拖框和空选区下直接透出冻结帧，不在每次移动时分配整屏画布、复印底图。
		canvas.hidden = !state.shapes.length && !draft && !highlight;
		if (canvas.hidden) {
			painted = null;
			return;
		}
		const unchanged = !!painted && painted.frame === frameBlobUrl && painted.sel === sel && painted.scale === scale
			&& painted.shapes === state.shapes && painted.draft === draft && painted.highlight === highlight && painted.editing === editing;
		if (!unchanged) {
			if (canvas.width !== sel.w) canvas.width = sel.w;
			if (canvas.height !== sel.h) canvas.height = sel.h;
			const ctx = canvas.getContext('2d');
			if (ctx) {
				ctx.lineCap = 'round';
				ctx.lineJoin = 'round';
				// 底图与标注画在同一张画布上：遮罩才能就地改写底图像素，预览与导出所见一致。
				if (frame && (draft || highlight || state.shapes.some(composite))) ctx.drawImage(frame, sel.x, sel.y, sel.w, sel.h, 0, 0, sel.w, sel.h);
				else ctx.clearRect(0, 0, sel.w, sel.h);
				// 正在改一段已有的文字时，原文由输入框显示，画布上那一份先不画（不然叠成两层）。
				state.shapes.forEach((s, index) => {
					if (index !== editing) drawShape(ctx, s, scale, scratch);
				});
				if (draft) drawShape(ctx, draft, scale, scratch);
				painted = {frame: frameBlobUrl, sel, scale, shapes: state.shapes, draft, highlight, editing};
			}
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
		// 坐标 + 十六进制 + RGB；按 C 把色值复制走。
		magText.textContent = pointer.x + ', ' + pointer.y + (hex ? '   ' + hex + '  ' + formatColorRgb(color!.r, color!.g, color!.b) : '');
		// 按整体实测尺寸（画布 + 色值条）定位：只按画布算的话贴屏底时色值条被裁掉。
		const at = magnifierAnchor(toCss(pointer, scale), {w: magEl.offsetWidth, h: magEl.offsetHeight}, vw, vh);
		magEl.style.transform = 'translate(' + at.x + 'px, ' + at.y + 'px)';
	}

	function render(): void {
		root.style.visibility = frame ? 'visible' : 'hidden';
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
		// 悬停框只在还没有选区时出现（单击选窗口的提示）；拖选进行中即使识别结果迟到也不画。
		hoverEl.hidden = lockedByOther || !hover || state.phase !== 'idle';
		if (hover && !lockedByOther) place(hoverEl, hover.x / scale, hover.y / scale, hover.w / scale, hover.h / scale);
		selEl.hidden = !sel;
		sizeEl.hidden = !sel;
		if (sel) renderSelection(sel, scale);
		renderMagnifier(scale, vw, vh);
		// 从有选区开始工具条就常驻（打字 / 画 / 缩放 / 移动中不闪走），只有重新拖选时藏起来。
		const css = sel ? {x: sel.x / scale, y: sel.y / scale, w: sel.w / scale, h: sel.h / scale} : null;
		// 选中标注的选框（CSS px、屏幕坐标）：它与当前工具不是一类时，选项条贴着它摆。
		const picked = selectedShape(state);
		const local = picked && sel ? selectedBox(state, scale) : null;
		const pickBox = local && sel ? {x: (sel.x + local.x) / scale, y: (sel.y + local.y) / scale, w: local.w / scale, h: local.h / scale} : null;
		toolbar.render({state, canUndo: canUndo(state), canRedo: canRedo(state), canExport: exportReady(), ocr: ocrInfo, ocrBusy, pickBox, scale});
		const toolbarAbove = toolbar.layout(sel && state.phase !== 'dragging' ? css : null, {w: vw, h: vh});
		if (sel) renderSize(sel, scale, vw, vh, toolbarAbove);
		root.style.cursor = lockedByOther ? 'default' : cursorNow();
		renderBrushCursor();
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

	function hideToast(): void {
		if (toastTimer) win.clearTimeout(toastTimer);
		toastTimer = 0;
		toastEl.classList.remove('is-on');
		toastEl.textContent = '';
	}

	// ---- 全局单选区（先起手屏锁定） ----
	/** 持有权跟着选区走：本页把选区清回无选区（取消 / 撤销到底等）时让出，其它屏恢复可起手；
	 *  有选区却不是持有者（撤销到底让出去之后又重做回来）时重新认领。 */
	function syncOwnership(): void {
		if (disposed || !sessionId || claimPending) return;
		if (state.selection) {
			// 别的屏已经先起手的话，认领的返回值会让本页转被动并丢掉本地选区。
			if (ownsSelection || lockedByOther || claimFailed) return;
			claimSelection();
			return;
		}
		if (!ownsSelection) return;
		ownsSelection = false;
		void backend.ScreenCaptureRelease().catch((err: unknown) => console.warn('释放截图选区持有权失败', err));
	}

	/** 丢弃本地抢先画出的选区（并发起手没抢到持有权时）：回到 idle、不碰持有权。 */
	function dropLocalSelection(): void {
		popovers.closeAll();
		toolbar.hideFlyout();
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
			hoverAt = null;
			pointer = null;
			if (state.selection) dropLocalSelection();
		}
		render();
	}

	function onOwnerEvent(payload: unknown): void {
		const parsed = parseCaptureOwner(payload);
		if (!parsed || disposed) return;
		if (parsed.ended) {
			if (parsed.sessionId === (loadingSession || sessionId)) resetPage();
			return;
		}
		// 不论属于哪一轮都先记下：本页的帧可能比这条广播晚到（多屏冷启动时各页回报 booted 有先有后），
		// 那一轮的持有者广播会被下面的会话号检查挡掉，帧到了再按它恢复「别的屏已先起手」的被动态。
		lastOwner = {sessionId: parsed.sessionId, owner: parsed.owner};
		if (!sessionId || parsed.sessionId !== sessionId) return;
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
				if (disposed || sessionId !== sid) return; // 期间换了新一轮：那一轮已经把认领状态重置过
				claimPending = false;
				// 本地选区照常能用（复制 / 保存不靠持有权），只是多屏时别的屏也能起选区；记下来，不再反复重试。
				claimFailed = true;
				console.warn('认领截图选区失败', err);
			});
	}

	// ---- 自动识别 ----
	/** 现在这个位置要不要问 Go「指针下方是哪扇窗口」：只在还没有选区时（有选区时在选区外点一下是清掉它、拖动是另起选区，都用不着识别）。 */
	function probeable(): boolean {
		return !!pointer && state.phase === 'idle';
	}

	/** hover 此刻还算不算数：它得正是为指针所在的这个位置识别的（刚从别的窗口移过来就点，上一次的结果已经过期）。 */
	function hoverFreshAt(p: Point): boolean {
		return !!hoverAt && withinCss(p, hoverAt, PROBE_FRESH_CSS, dpr());
	}

	function fireProbe(p: Point): void {
		const seq = ++probeSeq;
		lastProbeAt = win.performance.now();
		const done = (): void => {
			if (probeInFlight === settled) probeInFlight = null;
		};
		const settled: Promise<void> = backend.ScreenCaptureRegionAt(Math.round(monitor.x + p.x), Math.round(monitor.y + p.y))
			.then((region: CaptureRegion | null) => {
				done();
				// 迟到的回复（之后又发过探测 / 已被别的屏锁定 / 选区已落定且指针在它里面）一律丢弃。拖选刚起头、
				// 选区还没成形的那一下照常收：「刚移过去就点」时，按下处的窗口识别要靠它，松手时才判得出点在了哪。
				if (disposed || seq !== probeSeq || lockedByOther) return;
				if (!probeable() && state.phase !== 'dragging') return;
				hover = region && region.found
					? clampRect({x: region.x - monitor.x, y: region.y - monitor.y, w: region.width, h: region.height}, {w: monitor.w, h: monitor.h})
					: null;
				hoverAt = p;
				render();
			})
			.catch((err: unknown) => {
				done();
				console.warn('截图区域识别失败', err);
			});
		probeInFlight = settled;
	}

	/** 节流：间隔内的移动合并成一次，用最新指针位置补发，停在哪儿就识别到哪儿。 */
	function probe(): void {
		if (lockedByOther) return;
		const now = win.performance.now();
		const wait = PROBE_INTERVAL_MS - (now - lastProbeAt);
		if (wait <= 0) {
			if (pointer) fireProbe(pointer);
		} else if (!probeTimer) {
			probeTimer = win.setTimeout(() => {
				probeTimer = 0;
				if (!disposed && !lockedByOther && probeable()) fireProbe(pointer as Point);
			}, wait);
		}
	}

	/** 停掉节流的补发（按下 / 指针离面 / 收起之后不该再有迟到的探测）。 */
	function cancelProbeTimer(): void {
		if (!probeTimer) return;
		win.clearTimeout(probeTimer);
		probeTimer = 0;
	}

	// ---- 帧 ----
	function onFrameEvent(payload: unknown): void {
		const parsed = parseCaptureFrame(payload);
		if (!parsed || disposed) return;
		if (!myName) pendingFrames.set(parsed.target, parsed); // 窗口名还没换回来：按目标窗各记一条，booted 返回后再认自己的
		else if (parsed.target === myName) void loadFrame(parsed);
	}

	async function loadFrame(payload: CaptureFramePayload): Promise<void> {
		// 新一轮到达先取消上一轮还没完成的加载；代次（seq）与 signal 双闸挡住迟到回写。
		if (frameAbort) frameAbort.abort();
		const ac = new AbortController();
		frameAbort = ac;
		const seq = ++frameSeq;
		loadingSession = payload.sessionId;
		// 保活页跨轮复用，每轮与取帧并行刷新 OCR 配置。
		ocrInfo = null;
		void backend.GetScreenCaptureSettings()
			.then((settings) => {
				if (disposed || seq !== frameSeq || !settings) return;
				const label = String(settings.ocrBackend || '').trim();
				ocrInfo = label ? {available: true, label} : null;
				if (state.selection) render();
			})
			.catch((err: unknown) => console.warn('读取截图设置失败', err));
		const stale = (): boolean => disposed || ac.signal.aborted || seq !== frameSeq;
		let lastErr: unknown = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (stale()) return;
			let blobUrl = '';
			try {
				// 先 fetch 成 Blob 再喂 <img>（object URL）：帧走本地路由，比直链 <img>.src 经
				// WebResourceRequested 边下边解码快且稳；失败时也能立刻拿到状态码。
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
			popovers.closeAll();
			removeTextEdit();
			frame = frameEl;
			state = initialCaptureState({w: payload.width, h: payload.height});
			// 开了「记住上次选区」且上次截的正是这块屏：直接框出来，不用再拖一遍。它是本页凭帧元数据画出的
			// 选区，同样要认领持有权——别的屏先起手了就丢掉它转被动。
			const restore = payload.restore;
			if (restore) state = restoreSelection(state, {x: restore.x, y: restore.y, w: restore.width, h: restore.height});
			hover = null;
			hoverAt = null;
			pointer = null;
			cancelProbeTimer();
			loadingSession = '';
			sessionId = payload.sessionId;
			// 这一轮的持有者广播要是比这帧先到（别的屏先回报了 booted 并起手），按它恢复被动态；否则各屏都可起手。
			const ownerNow = lastOwner && lastOwner.sessionId === sessionId ? lastOwner.owner : '';
			lockedByOther = !!ownerNow && ownerNow !== myName;
			ownsSelection = false;
			claimPending = false;
			claimFailed = false;
			prevPressAny = null;
			toolbar.resetOffset();
			toolbar.hideFlyout();
			lastPress = null;
			lastPressAny = null;
			render();
			if (state.selection) claimSelection();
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
		loadingSession = '';
		probeSeq += 1;
		probeInFlight = null;
		releasePending = false;
		painted = null;
		paintInk(null, dpr());
		for (const surface of [canvas, ink, scratch, magCanvas, picker]) surface.width = surface === picker ? 1 : 0;
		if (frameAbort) {
			frameAbort.abort();
			frameAbort = null;
		}
		if (frameBlobUrl) {
			URL.revokeObjectURL(frameBlobUrl);
			frameBlobUrl = '';
		}
		popovers.closeAll();
		removeTextEdit();
		cancelProbeTimer();
		// 提示是挂在画面上的：页面清了它还亮着，就会出现在下一轮的截图上。
		hideToast();
		state = initialCaptureState({w: monitor.w, h: monitor.h});
		hover = null;
		hoverAt = null;
		pointer = null;
		sessionId = '';
		lockedByOther = false;
		ownsSelection = false;
		claimPending = false;
		claimFailed = false;
		lastPress = null;
		lastPressAny = null;
		prevPressAny = null;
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

	/** 把选区与标注合成成 PNG 的 data URL；太大时在这里挡下并说人话（通道一次最多收 64 MiB）。 */
	async function composePlan(plan: ExportPlan): Promise<string> {
		const image = frame;
		if (!image) throw new Error('截图画面还没准备好');
		const composed = composeCaptureCanvas(doc, image, plan.selection, plan.shapes, dpr(), scratch);
		if (!composed) throw new Error('无法合成截图');
		const dataURL = await blobToDataURL(await canvasToPngBlob(composed));
		if (dataURL.length > MAX_EXPORT_CHARS) throw new Error('选区太大，无法导出，请缩小选区后再试');
		// 每条导出路径（复制 / 保存 / 贴图 / 识别……）都经过这里：截走一块就记一块。
		rememberSelection(plan.selection);
		return dataURL;
	}

	/** 记下刚截走的选区（设置里开了「记住上次选区」时下一轮直接框出它）。尽力而为：记不下不影响截图。 */
	function rememberSelection(sel: Rect): void {
		backend.ScreenCaptureRememberSelection(sel.x, sel.y, sel.w, sel.h)
			.catch((err: unknown) => console.warn('记住截图选区失败', err));
	}

	async function finish(action: FinishAction): Promise<void> {
		if (busy || !frame) return;
		if (state.phase === 'typing') commitTextEdit();
		const plan = exportSelection(state);
		if (busy || !plan) return;
		busy = true;
		try {
			const dataURL = await composePlan(plan);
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

	/** 钉在桌面：选区连同标注开成一扇置顶贴图窗（落在原位），本轮截图随即收起。 */
	async function pinSelection(): Promise<void> {
		if (busy || !frame) return;
		if (state.phase === 'typing') commitTextEdit();
		const plan = exportSelection(state);
		if (busy || !plan) return;
		busy = true;
		try {
			const dataURL = await composePlan(plan);
			await backend.ScreenCapturePin(dataURL, monitor.x + plan.selection.x, monitor.y + plan.selection.y, plan.selection.w, plan.selection.h);
			await dismiss();
		} catch (err) {
			console.warn('钉在桌面失败', err);
			showToast('钉在桌面失败：' + errorMessage(err), 3000);
		} finally {
			busy = false;
			render();
		}
	}

	/**
	 * 文字识别：选区连同标注合成图发给外部工具里配置的 OCR 后端（Go 侧按 ocr 能力槽依次调用），
	 * 识别结果由 Go 开一扇结果窗。不等结果就先把遮罩收起——识别要几秒到几十秒，屏幕不该一直冻着。
	 * 点这一下就是授权：按钮的提示里写明了发往哪家。
	 */
	async function runOcr(): Promise<void> {
		if (busy || !frame || ocrBusy) return;
		if (state.phase === 'typing') commitTextEdit();
		const plan = exportSelection(state);
		if (busy || !plan) return;
		busy = true;
		ocrBusy = true;
		render();
		try {
			const dataURL = await composePlan(plan);
			await backend.ScreenCaptureOCR(dataURL);
			ocrBusy = false;
			await dismiss();
		} catch (err) {
			ocrBusy = false;
			console.warn('文字识别失败', err);
			showToast('文字识别失败：' + errorMessage(err), 3000);
		} finally {
			busy = false;
			render();
		}
	}

	/**
	 * 把选区图交给主窗口：toAI = 作为图片附件进 AI 输入区（不自动发送）；openInApp = 以图片标签页打开。
	 * 图存进 Go 的内存仓、主窗口经路由取（不落盘）。受理即收起遮罩——主窗口那边随后会被带到前面；
	 * 没有主窗口能接收时把原因留在遮罩上，这一轮截图还在，可以改走复制 / 保存。
	 */
	async function runShare(kind: 'toAI' | 'openInApp'): Promise<void> {
		if (busy || !frame) return;
		if (state.phase === 'typing') commitTextEdit();
		const plan = exportSelection(state);
		if (!plan) return;
		busy = true;
		const label = kind === 'toAI' ? '发给 AI' : '在应用内打开';
		const failed = kind === 'toAI' ? '发给 AI 失败：' : '在应用内打开失败：';
		try {
			const dataURL = await composePlan(plan);
			if (kind === 'toAI') await backend.ScreenCaptureToAI(dataURL);
			else await backend.ScreenCaptureOpenInApp(dataURL);
			await dismiss();
		} catch (err) {
			console.warn(label + '失败', err);
			showToast(failed + errorMessage(err), 3000);
		} finally {
			busy = false;
			render();
		}
	}

	/** 把指针处的颜色值（HEX）写进剪贴板（按 C）。冻结帧上取色，有没有放大镜都行。 */
	async function copyColorUnderPointer(): Promise<void> {
		if (!frame || !pointer || !pickerCtx) return;
		const color = samplePixel(pickerCtx, frame, pointer);
		if (!color) return;
		const hex = formatColorHex(color.r, color.g, color.b);
		try {
			// copyTextToClipboard 不抛错、只返回有没有写进去：得看返回值，不然写失败了也提示「已复制」。
			const ok = await copyTextToClipboard(hex, {goCopy: (text) => backend.CopyText(text)});
			showToast(ok ? '已复制 ' + hex : '复制色值失败', ok ? 900 : 1500);
		} catch (err) {
			// 忽略原因：个别环境不给写剪贴板，提示一下即可，不影响截图本身
			console.warn('复制色值失败', err);
			showToast('复制色值失败', 1500);
		}
	}

	// ---- 指针 / 键盘 ----
	/** 手势半途取消（指针捕获丢失 / pointercancel / 右键）：还原到这次操作之前。 */
	function cancelGesture(): void {
		if (!gestureInProgress(state)) return;
		state = cancelOperation(state);
		// 这一下按下没有正常松开（系统打断、丢了捕获）：不算一次「点击」，接不上双击。
		lastPress = null;
		render();
	}

	function onSecondary(): void {
		if (lockedByOther) return;
		// 右键逐级回退：调色板开着先关它；正在输入文字先取消文字；手势进行中取消这一下；二级菜单开着先收它；
		// 有选中的标注先取消选中；有步可撤就撤销；否则收起。
		// 调色板的外点关闭由弹层栈在捕获阶段做，走到这里时它已经关了——按「刚刚关掉」认，别再往下退一步
		// （一路退到收起截图，这一轮画的标注就全丢了）。栈没关（没装栈 / 打开的当帧）就自己关。
		if (popovers.menuClosedRecently(MENU_CLOSE_SWALLOW_MS)) return;
		if (popovers.openMenuId() !== null) {
			popovers.closeMenu();
			return;
		}
		if (state.phase === 'typing') {
			cancelTextEdit();
			return;
		}
		if (gestureInProgress(state)) {
			cancelGesture();
			return;
		}
		if (toolbar.flyoutOpen()) {
			toolbar.hideFlyout();
			return;
		}
		if (state.phase === 'selected' && state.selected !== null) {
			step(selectShape(state, null));
			return;
		}
		if (canUndo(state)) step(undo(state));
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
			// 右键打断了左键的连击：中间隔着别的按键就不算双击。
			lastPress = null;
			lastPressAny = null;
			onSecondary();
			return;
		}
		if (!frame || e.button !== 0) return;
		if (state.phase === 'typing') {
			// 正在输入文字时点画面：先提交文字，这一下不另起选区或图形。
			commitTextEdit();
			return;
		}
		// 这一下只是把开着的调色板点关了：到此为止，别接着在画面上起手——否则在选区外点一下「关调色板」会顺手
		// 把选区清掉。弹层栈在捕获阶段就关了它时按「刚刚关掉」认；栈没来得及关（或者没装栈）时
		// 在这里关。与右键的逐级回退同一口径。
		if (popovers.menuClosedRecently(MENU_CLOSE_SWALLOW_MS)) return;
		if (popovers.openMenuId() !== null) {
			popovers.closeMenu();
			return;
		}
		// 上一个手势没等到松手（有 lostpointercapture 兜着，理论上到不了这里）：先还原，别卡在拖拽态。
		releasePending = false;
		cancelGesture();
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
		pressSeq += 1;
		const sel = state.selection;
		const scale = dpr();
		const inside = state.phase === 'selected' && !!sel && pointInRect(p, sel);
		// hover 只在它正是为指针此刻的位置识别出来时才算数：刚从别的窗口移过来就点，上一次的结果已经过期——
		// 拿它当按下处的窗口，松手时落点不在它里面，这一下就白点了。过期的就丢掉；没有选区时这一下可能是
		// 「点一下选窗口」（刚移过去就点），立刻为按下处补发一次识别。有选区时在选区外按下只有两种结果——
		// 拖出新的选区，或者点一下清掉它——都用不着识别，不白发 IPC。
		let hovered = hover;
		if (hovered && !hoverFreshAt(p)) hovered = null;
		hover = null;
		hoverAt = null;
		cancelProbeTimer();
		if (!hovered && state.phase === 'idle') fireProbe(p);
		prevPressAny = lastPressAny;
		lastPressAny = {at: win.performance.now(), p, past: state.past.length, released: false, sel: inside ? sel : null};
		if (inside && sel) {
			// 选区里双击 = 复制（哪个工具都认）。pointerdown 不带连击计数（Chromium 里 e.detail 恒为 0，
			// 以前拿 e.detail >= 2 判双击从来没成立过），所以自己量：上一下是选区里的一次「点击」、
			// 间隔与落点都在双击范围内（isDoublePress）。
			const press = lastPress;
			if (press && isDoublePress(press, p, win.performance.now(), scale)) {
				lastPress = null;
				// 第一下要是提交了东西——画笔 / 涂抹点一下就是一个点、橡皮擦擦掉了一个——先撤掉：
				// 双击是为了复制，不是为了留下那一笔。
				state = undoFirstPress(state, press.past);
				void finish('copy');
				return;
			}
			lastPress = {at: win.performance.now(), p, past: state.past.length, released: false};
		} else lastPress = null;
		// 起哪种手势按命中优先级定（见 gesture/capture-pointer.ts）；从「没有选区」起手要先向 Go 认领。
		const pressed = pressAt(state, p, {scale, hovered});
		if (pressed.claims) claimSelection();
		state = pressed.state;
		// 起文字输入：挡掉这次按下的默认行为，浏览器就不会在 mousedown 里把刚给的焦点拿走（见 focusTextEdit）。
		if (pressed.startTextEdit) e.preventDefault();
		if (gestureInProgress(state)) capturePointer(e);
		render();
		if (pressed.startTextEdit) beginTextEdit();
	}

	/** 松手时这一下能不能直接判定：拖出了够大的选区，或者是个点击且按下处的窗口已经认出来了。 */
	function releaseResolvable(p: Point): boolean {
		const sel = state.selection;
		if (!sel || sel.w >= MIN_SELECTION || sel.h >= MIN_SELECTION) return true;
		return !!state.pressHover && pointInRect(p, state.pressHover);
	}

	function onPointerMove(e: PointerEvent): void {
		if (!frame || lockedByOther) return;
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
		// 正在输入文字时移动指针不改选区 / 标注，也避免每次都重画整块选区画布。
		if (state.phase === 'typing') return;
		if (state.phase === 'selected') {
			root.style.cursor = cursorNow();
			renderBrushCursor();
			return;
		}
		// 这一下已经松手、正在等按下处的识别结果判定（见 onPointerUp）：松手后的零星移动不碰手势。
		if (releasePending) {
			render();
			return;
		}
		// 手势进行中却已经没有按键按着：松手事件丢了（切窗、系统打断），按取消处理——
		// 否则选区会一直跟着没按键的光标走。
		if (gestureInProgress(state) && e.buttons === 0) {
			cancelGesture();
			return;
		}
		if (state.phase === 'drawing' && state.draft?.type === 'pen') {
			const scale = dpr();
			const samples = capturePenSamples(e, scale);
			// 画圈回到起点也是拖动，不能让紧接着的一笔误触双击复制。
			const start = lastPress?.p;
			if (start && (!withinCss(p, start, CLICK_SLOP_CSS, scale) ||
				samples?.some((q) => !withinCss(q, start, CLICK_SLOP_CSS, scale)))) lastPress = lastPressAny = null;
			state = dragTo(state, p, scale, false, samples);
			paintInk(state.draft, scale);
			return;
		}
		if (probeable()) probe();
		else {
			// 回到选区里（或在拖动 / 缩放中）：认出来的窗口框不再有效。刚按下的那一下除外——松手要靠它判定点在了哪。
			if (hover && state.phase !== 'dragging') {
				hover = null;
				hoverAt = null;
			}
			state = dragTo(state, p, dpr(), e.shiftKey);
			if (state.phase === 'drawing' && state.selection) {
				// 笔划进行中只有草稿和笔刷跟着走，避免每次移动都测量选区和工具条。
				renderAnnotations(state.selection, dpr());
				renderBrushCursor();
				return;
			}
		}
		render();
	}

	function settleRelease(p: Point): void {
		releasePending = false;
		// 这一下是点击，而按下处的窗口识别在按住期间才回来：现在认出来了就按它判（单击选窗口）。
		if (state.phase === 'dragging' && hover && hoverFreshAt(p) && pointInRect(p, hover)) state = {...state, pressHover: hover};
		const hadSelection = !!state.prev?.selection;
		state = releaseAt(state, p);
		// 选区刚被「在它外面点一下」清掉：有选区时不做识别，指针没动就不会有悬停框。立刻为指针所在处补一次
		// 识别——框出点到的那个窗口，接着再点一下就是选它。
		if (hadSelection && !state.selection && pointer) fireProbe(p);
		render();
	}

	/** 最多等一件事这么久（毫秒）：对端不回话也不能让页面一直悬着。 */
	function within(ms: number, promise: Promise<void>): Promise<void> {
		return new Promise((resolve) => {
			let done = false;
			const finish = (): void => {
				if (!done) {
					done = true;
					resolve();
				}
			};
			win.setTimeout(finish, ms);
			promise.then(finish, finish);
		});
	}

	function onPointerUp(e: PointerEvent): void {
		if (!frame || lockedByOther || e.button !== 0) return;
		const p = toPhysical(e.clientX, e.clientY, dpr());
		// 快速甩笔时最后一段可能只有 up，没有 move。补上终点，避免短线、箭头或选区丢失。
		if (gestureInProgress(state) && (!pointer || p.x !== pointer.x || p.y !== pointer.y)) {
			state = dragTo(state, p, dpr(), e.shiftKey);
			pointer = p;
		}
		// 这一下按下到松开没拖出多远 = 一次「点击」，才有资格当下一双击的第一下（拖动过的不算）。
		if (lastPress && !lastPress.released) lastPress.released = withinCss(p, lastPress.p, CLICK_SLOP_CSS, dpr());
		if (lastPressAny && !lastPressAny.released) lastPressAny.released = withinCss(p, lastPressAny.p, CLICK_SLOP_CSS, dpr());
		// 这一下看着是「点一下选窗口」，可按下处的识别还没回来（刚移过去就点）：等它一小会儿再判定，
		// 不然只能按「没点在任何已识别的窗口上」处理，这一下就白点了。期间又有新的按下，这一下就作废。
		if (state.phase === 'dragging' && probeInFlight && !releaseResolvable(p)) {
			const press = pressSeq;
			releasePending = true;
			void within(CLICK_PROBE_WAIT_MS, probeInFlight).then(() => {
				releasePending = false;
				if (disposed || press !== pressSeq || state.phase !== 'dragging') return;
				settleRelease(p);
			});
			return;
		}
		settleRelease(p);
	}

	/** 按键该不该让给焦点所在的输入控件：只有「无修饰键 + 控件自己的操作键」才让（滑杆 / 取色框的方向键、
	 *  Home / End / 翻页键；文本类控件的字符键）。其余按键照常当截图快捷键——以前焦点一落到二级菜单的滑杆上
	 *  就一律让路，拖过一次粗细之后 Ctrl+C / Enter / Ctrl+Z 全都没了反应。 */
	function keyBelongsToControl(e: KeyboardEvent): boolean {
		if (e.ctrlKey || e.metaKey || e.altKey) return false;
		const target = e.target;
		const control = target instanceof HTMLElement ? target.closest('input, textarea') : null;
		if (!control) return false;
		if (control.tagName.toLowerCase() === 'textarea') return true;
		const type = ((control as HTMLInputElement).type || 'text').toLowerCase();
		return /^(?:text|search|email|url|tel|password|number)$/.test(type) || CONTROL_KEYS.has(e.key);
	}

	function onKeyDown(e: KeyboardEvent): void {
		if (busy || !frame || lockedByOther || e.isComposing || state.phase === 'typing') return;
		if (keyBelongsToControl(e)) return;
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
			} else if (key === 'd' && state.phase === 'selected' && state.selected !== null) {
				// Ctrl+D 复制选中的标注。
				e.preventDefault();
				step(duplicateSelectedShape(state, dpr()));
			}
			return;
		}
		if (key === 'enter') {
			e.preventDefault();
			void finish('copy');
			return;
		}
		if (state.phase === 'selected') {
			// 选中了一个标注：Delete 删掉，方向键只挪标注（Shift 一次 10 像素）。
			if (state.selected !== null) {
				if (key === 'delete' || key === 'backspace') {
					e.preventDefault();
					step(deleteSelectedShape(state));
					return;
				}
				if (NUDGES[key] && !e.altKey) {
					e.preventDefault();
					step(nudgeSelectionBy(state, key, e.shiftKey ? 10 : 1, false, dpr()));
					return;
				}
			} else if (NUDGES[key]) {
				// 没有选中的标注：方向键挪动选区，Alt + 方向键改尺寸（Shift 一次 10 像素）。
				e.preventDefault();
				step(nudgeSelectionBy(state, key, e.shiftKey ? 10 : 1, e.altKey));
				return;
			}
		}
		if (e.altKey) return;
		// C：把指针处的颜色值复制走（放大镜显示的就是它）。
		if (key === 'c' && !e.shiftKey) {
			e.preventDefault();
			void copyColorUnderPointer();
			return;
		}
		const tool = TOOL_KEYS[key];
		if (tool) {
			// 手势进行中状态机不换工具（这一笔按落笔工具画完）：二级菜单的展开态也不该跟着翻。
			if (gestureInProgress(state) && tool !== state.tool) return;
			toolbar.closeMenu();
			toolbar.chooseTool(tool);
		}
	}

	/** 两块选区是不是同一块（位置与大小都没变）。 */
	function sameRect(a: Rect, b: Rect): boolean {
		return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
	}

	/** 方向键 → 位移（选中标注的微移与选区的键盘微调共用）。 */
	const NUDGES: Readonly<Record<string, Point>> = {
		arrowleft: {x: -1, y: 0}, arrowright: {x: 1, y: 0}, arrowup: {x: 0, y: -1}, arrowdown: {x: 0, y: 1},
	};

	// ---- 生命周期 ----
	async function start(): Promise<void> {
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
		on(surface, 'pointercancel', () => {
			releasePending = false;
			cancelGesture();
		});
		on(surface, 'lostpointercapture', () => {
			// 松手之后捕获自动释放也会来一次 lostpointercapture：这一下松手正在等识别结果判定（见 onPointerUp），
			// 不算丢捕获，别把手势取消掉。
			if (releasePending) return;
			cancelGesture();
		});
		on(surface, 'pointerleave', () => {
			// 指针离开了遮罩面（出了本窗、或者到了工具条上）：放大镜、笔刷圈、识别到的窗口框都不该留在原处。
			// 拖动中指针被捕获，不会走到这里；保险起见手势进行中什么都不动。
			if (gestureInProgress(state)) return;
			pointer = null;
			hover = null;
			hoverAt = null;
			cancelProbeTimer();
			render();
		});
		on(surface, 'contextmenu', (e) => e.preventDefault());
		// 双击的兜底：自己量的间隔没认出来（系统把双击速度调得比默认慢），但浏览器按系统设置判成了双击——
		// 选择工具下照样复制。这时第二下按下已经按普通的一下处理过（选择工具下单纯按一下不会留下东西）。
		// 画图工具不走这条：它们的第二下可能已经画出了一个点，由上面自己量的那条路负责先撤掉再复制。
		on(surface, 'dblclick', (e) => {
			const event = e as MouseEvent;
			const p = toPhysical(event.clientX, event.clientY, dpr());
			if (busy || !frame || lockedByOther || state.tool !== 'move') return;
			if (state.phase !== 'selected' || !state.selection || !pointInRect(p, state.selection)) return;
		// 两下都得落在同一块、双击之前就在那儿的选区里。在选区外双击是在换选区——第一下清掉了旧选区、第二下
		// 点中了指针下的窗口——不是复制，不能就这么把截图收起。
			const first = prevPressAny;
			if (!first || !first.sel || !first.released || !sameRect(first.sel, state.selection)) return;
			if (!isDoublePress(first, p, win.performance.now(), dpr())) return;
			lastPress = null;
			void finish('copy');
		});
		on(win, 'resize', () => {
			popovers.closeAll();
			toolbar.hideFlyout();
			render();
		});
		on(win, 'keydown', (e) => onKeyDown(e as KeyboardEvent));
		render();
		// 先订阅再报 booted：Go 会在处理 booted 时投帧，那一条先于本函数返回到达。
		myName = await backend.ScreenCaptureProgress('booted');
		if (disposed) return;
		const queued = pendingFrames.get(myName) ?? null;
		pendingFrames.clear();
		if (queued) void loadFrame(queued);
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
		popovers.closeAll();
		toolbar.dispose();
		removeTextEdit();
		cancelProbeTimer();
		if (toastTimer) win.clearTimeout(toastTimer);
		for (const off of offs.splice(0)) off();
		layerAbort.abort();
		detachLayer = null;
		root.remove();
	}

	return {start, dispose};
}
