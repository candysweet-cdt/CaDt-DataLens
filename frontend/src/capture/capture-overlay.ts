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
import {attachDismissibleLayer, createIconButton} from '../core/ui/public.ts';
import {el} from '../core/dom.ts';
import {formatColorHex} from '../core/humanize.ts';
import {blobToDataURL, canvasToPngBlob} from '../core/image-clipboard.ts';
import {
	type Handle, type Point, type Rect,
	HANDLES, TOOLBAR_GAP_CSS, clampRect, cursorForHandle, handleAnchor, handleAt,
	magnifierAnchor, pointInRect, scaleOf, toCss, toPhysical, toolbarPlacement,
} from './capture-geometry.ts';
import {drawShape} from './capture-shapes.ts';
import {
	type CaptureState, type Tool,
	beginDraw, beginMove, beginResize, beginSelection, canRedo, canUndo, cancelOperation,
	endDraw, endMove, endResize, endSelection, exportSelection, gestureInProgress, initialCaptureState, redo,
	setTool, undo, updateDraw, updateMove, updateResize, updateSelection, TOOL_KEYS,
} from './capture-state.ts';
import {captureFileHint, composeCaptureCanvas} from './capture-export.ts';
import {type CaptureFramePayload, parseCaptureFrame} from './capture-frame.ts';
import {MAG_SIZE_CSS, drawMagnifier, samplePixel} from './capture-magnifier.ts';

export type FinishAction = 'copy' | 'save' | 'save-as';

export interface CaptureOverlayDeps {
	backend: Backend;
	/** 订阅 capture-frame（入口把窗口生命周期的事件桥接进来；订阅随窗口生命周期释放，不单独解绑）。 */
	onFrame: (cb: (payload: unknown) => void) => void;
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
	{tool: 'rect', icon: 'crop', label: '矩形', key: 'R'},
	{tool: 'arrow', icon: 'arrow-up-right', label: '箭头', key: 'A'},
	{tool: 'pen', icon: 'pen', label: '画笔', key: 'P'},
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
	let pendingFrame: CaptureFramePayload | null = null;
	let busy = false;
	let disposed = false;
	let probeSeq = 0;
	let lastProbeAt = -Infinity;
	let probeTimer = 0;
	let toastTimer = 0;
	// 遮罩面在弹层栈里的登记：中止信号一到即出栈（窗口卸载时收口）。
	const layerAbort = new AbortController();
	let detachLayer: (() => void) | null = null;
	const offs: Array<() => void> = [];
	const repaints: Array<() => void> = [];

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
	for (const name of HANDLES) {
		const node = el('div', 'capture-handle');
		selEl.appendChild(node);
		handles.set(name, node);
	}
	selEl.appendChild(canvas);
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
	function toolButton(icon: string, label: string, onClick: (event: MouseEvent) => void, view: () => ToolView): HTMLButtonElement {
		const button = createIconButton({icon, accessibleName: label, tip: label, appearance: 'plain', className: 'capture-tool', onClick});
		toolbar.appendChild(button);
		repaints.push(() => {
			const next = view();
			button.classList.toggle('is-active', !!next.active);
			button.setAttribute('aria-pressed', next.active ? 'true' : 'false');
			button.disabled = !!next.disabled;
		});
		return button;
	}

	function buildToolbar(): void {
		for (const meta of TOOL_META) {
			toolButton(meta.icon, meta.label + ' (' + meta.key + ')', () => {
				state = setTool(state, meta.tool);
				render();
			}, () => ({active: state.tool === meta.tool}));
		}
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
		toolButton('undo', '撤销 (Ctrl+Z)', () => step(undo(state)), () => ({disabled: !canUndo(state)}));
		toolButton('redo', '重做 (Ctrl+Y)', () => step(redo(state)), () => ({disabled: !canRedo(state)}));
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
		toolButton('save', '保存 (Ctrl+S)', () => void finish('save'), () => ({disabled: state.phase !== 'selected'}));
		toolButton('copy', '复制 (Enter)', () => void finish('copy'), () => ({disabled: state.phase !== 'selected'}));
		toolbar.appendChild(el('span', 'capture-toolbar-sep'));
		toolButton('close', '取消 (Esc)', () => void runDismiss(), () => ({}));
	}

	function step(next: CaptureState): void {
		state = next;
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
		if (state.phase === 'moving') return 'move';
		if (!sel || state.phase !== 'selected' || !pointer) return 'crosshair';
		const handle = handleAt(pointer, sel, dpr());
		if (handle) return cursorForHandle(handle);
		return pointInRect(pointer, sel) && state.tool === 'move' ? 'move' : 'crosshair';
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
			for (const s of state.shapes) drawShape(ctx, s, scale);
			if (state.draft) drawShape(ctx, state.draft, scale);
		}
		sizeEl.textContent = sel.w + ' × ' + sel.h;
		const sizeW = sizeEl.offsetWidth, sizeH = sizeEl.offsetHeight;
		const below = origin.y + h + 4 + sizeH <= vh;
		place(sizeEl, Math.max(0, Math.min(vw - sizeW, origin.x + w + 6 - sizeW)),
			below ? origin.y + h + 4 : origin.y + h - 4 - sizeH, sizeW, sizeH);
		const tw = toolbar.offsetWidth, th = toolbar.offsetHeight;
		const placement = toolbarPlacement(sel, scale, vh, th);
		const y = placement === 'below' ? origin.y + h + TOOLBAR_GAP_CSS
			: placement === 'above' ? origin.y - TOOLBAR_GAP_CSS - th
				// 选区内侧：贴着底边、不出屏
				: Math.max(TOOLBAR_GAP_CSS, Math.min(origin.y + h - TOOLBAR_GAP_CSS - th, vh - th));
		place(toolbar, Math.max(0, Math.min(vw - tw, origin.x + w / 2 - tw / 2)), y, tw, th);
	}

	function renderMagnifier(scale: number, vw: number, vh: number): void {
		const live = !!frame && !!pointer && (state.phase === 'idle' || state.phase === 'dragging');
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
		const focus: Rect | null = sel && state.phase !== 'idle' ? sel : hover;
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
		hoverEl.hidden = !(hover && state.phase === 'idle');
		if (hover) place(hoverEl, hover.x / scale, hover.y / scale, hover.w / scale, hover.h / scale);
		selEl.hidden = !sel;
		sizeEl.hidden = !sel;
		toolbar.hidden = state.phase !== 'selected';
		if (sel) renderSelection(sel, scale, vw, vh);
		renderMagnifier(scale, vw, vh);
		for (const repaint of repaints) repaint();
		root.style.cursor = cursorNow();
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

	// ---- 自动识别 ----
	function fireProbe(p: Point): void {
		const seq = ++probeSeq;
		void backend.ScreenCaptureRegionAt(Math.round(monitor.x + p.x), Math.round(monitor.y + p.y))
			.then((region: CaptureRegion | null) => {
				// 迟到的回复（指针已经动了 / 已经开始选了）一律丢弃。
				if (disposed || seq !== probeSeq || state.phase !== 'idle') return;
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
		const now = win.performance.now();
		const wait = PROBE_INTERVAL_MS - (now - lastProbeAt);
		if (wait <= 0) {
			lastProbeAt = now;
			if (pointer) fireProbe(pointer);
		} else if (!probeTimer) {
			probeTimer = win.setTimeout(() => {
				probeTimer = 0;
				lastProbeAt = win.performance.now();
				if (!disposed && pointer && state.phase === 'idle') fireProbe(pointer);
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
		monitor = {x: payload.x, y: payload.y, w: payload.width, h: payload.height};
		frameEl.src = payload.url;
		try {
			await frameEl.decode();
		} catch (err) {
			// 解码失败就不报 painted：Go 侧的看护计时到点会收起这一轮并提示，而不是盖上一块黑屏。
			console.warn('截图冻结帧解码失败', err);
			return;
		}
		if (disposed || frameEl.getAttribute('src') !== payload.url) return;
		frame = frameEl;
		state = initialCaptureState({w: payload.width, h: payload.height});
		hover = null;
		pointer = null;
		// 保活期间主题变更会把窗口背景改回主题色（settings-changed → applyAppearance）：帧画好后、
		// 显示之前再压回黑色，免得露出来的瞬间闪一下主题色。
		void backend.SetWindowBg(0, 0, 0).catch((err: unknown) => console.warn('设置遮罩背景失败', err));
		render();
		try {
			await backend.ScreenCaptureProgress('painted');
		} catch (err) {
			// 没报上去时 Go 侧的看护计时同样会收起这一轮；不能让它变成未处理的 rejection。
			console.warn('截图进度上报失败', err);
		}
	}

	function resetPage(): void {
		state = initialCaptureState({w: monitor.w, h: monitor.h});
		hover = null;
		pointer = null;
		frame = null;
		// 保活期间不占着解码后的整屏位图；下一轮的帧到达时重新加载。
		frameEl.removeAttribute('src');
		render();
	}

	// ---- 完成 / 收起 ----
	/** 请求 Go 收起本轮并清页面。失败时保持原状——帧一清，Esc / 右键 / 键盘全被「没有帧」挡住，
	 * 用户面对一扇置顶窗只剩 Alt+F4；留着原状，Esc 就能重试。调用期间 busy 由调用方持有。 */
	async function dismiss(): Promise<void> {
		try {
			await backend.ScreenCaptureDismiss();
			resetPage();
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
		const plan = exportSelection(state);
		if (busy || !frame || !plan) return;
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
		state = beginSelection(state, p, hovered);
	}

	/** 手势半途取消（指针捕获丢失 / pointercancel / 右键）：还原到这次操作之前。 */
	function cancelGesture(): void {
		if (!gestureInProgress(state)) return;
		state = cancelOperation(state);
		render();
	}

	function onSecondary(): void {
		// 右键逐级回退：手势进行中取消这一下；有步可撤就撤销；否则收起。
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
		if (busy) return;
		if (e.button === 2) {
			onSecondary();
			return;
		}
		if (!frame || e.button !== 0) return;
		// 上一个手势没等到松手（有 lostpointercapture 兜着，理论上到不了这里）：先还原，别卡在拖拽态。
		cancelGesture();
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
		probeSeq += 1;
		const hovered = hover;
		hover = null;
		const sel = state.selection;
		if (state.phase === 'selected' && sel) {
			const handle = handleAt(p, sel, dpr());
			if (handle) state = beginResize(state, handle, p);
			else if (pointInRect(p, sel)) {
				if (e.detail >= 2) {
					void finish('copy');
					return;
				}
				state = state.tool === 'move' ? beginMove(state, p) : beginDraw(state, p, state.strokeCss * dpr());
			} else startSelection(p, hovered);
		} else if (state.phase === 'idle') startSelection(p, hovered);
		else return;
		if (gestureInProgress(state)) capturePointer(e);
		render();
	}

	function onPointerMove(e: PointerEvent): void {
		if (!frame) return;
		const p = toPhysical(e.clientX, e.clientY, dpr());
		pointer = p;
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
		if (!frame || e.button !== 0) return;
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
		if (busy || !frame || e.isComposing) return;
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
		if (tool) step(setTool(state, tool));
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
		on(surface, 'pointerdown', (e) => onPointerDown(e as PointerEvent));
		on(surface, 'pointermove', (e) => onPointerMove(e as PointerEvent));
		on(surface, 'pointerup', (e) => onPointerUp(e as PointerEvent));
		on(surface, 'pointercancel', cancelGesture);
		on(surface, 'lostpointercapture', cancelGesture);
		on(surface, 'contextmenu', (e) => e.preventDefault());
		on(win, 'resize', () => render());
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
		if (probeTimer) win.clearTimeout(probeTimer);
		if (toastTimer) win.clearTimeout(toastTimer);
		for (const off of offs.splice(0)) off();
		layerAbort.abort();
		detachLayer = null;
		root.remove();
	}

	return {start, dispose};
}
