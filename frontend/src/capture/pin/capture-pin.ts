// capture-pin.ts：钉在桌面的贴图页——一张图铺满窗口：拖动移动、滚轮缩放、双击 / Esc 关闭，右键复制 / 保存 / 关闭；
// 指针悬停时右上角浮出操作条（复制 / 保存 / 缩小 / 放大 / 实际大小 / 不透明度 / 关闭）。
//
// 取图走与帧同一条路由（token 由建窗时的 URL 查询串带来，见 capture-frame.ts 的 pinTokenFromSearch）；
// 图取到并 decode 之后才报 ScreenCapturePinReady，宿主据此显示窗口（贴图窗是透明窗口，此前什么都不画）。
// 窗口几何全在宿主：拖动是 Wails 的原生窗口拖动（根节点上的 --wails-draggable），缩放是 Go 侧按物理
// 像素以光标为锚重摆窗口（ScreenCapturePinZoom），页面只把图铺满。不透明度只在页面上做——整张图
// 一起变透明，窗口还在这儿接着鼠标；「实际大小」把图还原成 1:1（拖到缩放比不同的另一块屏之后用得上）。
// Esc 不自挂监听：整张贴图经 core/ui/public.ts 的 attachDismissibleLayer 登记进弹层栈，右键菜单开在
// 栈顶，Esc 先关菜单再关窗（overlay-esc-guard 口径）。

import type {Backend} from '../../types/backend.d.ts';
import {attachDismissibleLayer, createButton, createIconButton} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {PIN_ZOOM_STEP, pinImageURL, zoomFactor} from '../capture-frame.ts';
import {createPopoverHost} from '../toolbar/capture-popover.ts';
import {actualSizeFactor, clampOpacity, nextOpacityPreset, opacityPercent, OPACITY_MAX, OPACITY_STEP} from './capture-pin-model.ts';

/** 两次缩放请求之间的最小间隔（毫秒）：滚轮事件按它合并，宿主那边最多每秒收到 25 次。 */
export const PIN_ZOOM_MERGE_MS = 40;

/** 结果提示的默认停留时长（毫秒）。 */
const PIN_STATUS_MS = 1800;

export interface CapturePinDeps {
    backend: Backend;
    doc: Document;
    win: Window;
    /** 贴图 token（入口从 URL 查询串里取）；形状不对时为 null，页面报错后关窗。 */
    token: string | null;
    /** 关掉本窗口。 */
    close: () => void;
}

export interface CapturePin {
	/** 图取到并画好之后落定；失败时 reject，调用方负责提示与关窗。 */
	ready: Promise<void>;
	dispose: () => void;
}

export function createCapturePin(deps: CapturePinDeps): CapturePin {
	const doc = deps.doc;
	const win = deps.win;
	// 宿主节点接滚轮（图与操作条都在它里面）；不透明度只作用在贴图本身上，操作条不跟着变淡。
	const host = el('div', 'pin-host');
	const root = el('div', 'pin-root');
	const image = doc.createElement('img');
	image.className = 'pin-image';
	image.alt = '';
	image.draggable = false;
	root.appendChild(image);
	const bar = el('div', 'pin-bar');
	bar.setAttribute('role', 'toolbar');
	bar.setAttribute('aria-label', '贴图操作');
	// 复制 / 保存 / 缩放的结果说在画面上：贴图窗里没有状态栏，以前失败只进控制台，用户点了没任何反应。
	const status = el('div', 'pin-status');
	status.setAttribute('role', 'status');
	host.append(root, bar, status);
	const popovers = createPopoverHost(doc, host);
	const ac = new AbortController();
	let objectUrl = '';
	let disposed = false;
	let opacity = OPACITY_MAX;
	let statusTimer = 0;
	// 缩放请求的合并：攒着的缩放量（倍率取对数，连乘就是连加）、上一次发出的时刻、有没有一次在途。
	let zoomLog = 0;
	let zoomSentAt = -Infinity;
	let zoomTimer = 0;
	let zoomBusy = false;

	function listen(target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void {
		target.addEventListener(type, handler, {signal: ac.signal, ...options});
	}

	/** 在画面底部说一句（复制 / 保存 / 缩放的结果），停一会儿自己消失。 */
	function say(text: string, ms = PIN_STATUS_MS): void {
		status.textContent = text;
		status.classList.add('is-on');
		if (statusTimer) win.clearTimeout(statusTimer);
		statusTimer = win.setTimeout(() => {
			statusTimer = 0;
			status.classList.remove('is-on');
		}, ms);
	}

	function reason(err: unknown): string {
		return err instanceof Error ? err.message : String(err);
	}

	async function load(): Promise<void> {
		const url = deps.token ? pinImageURL(deps.token) : null;
		if (!url) throw new Error('缺少贴图标识，没法取图');
		const resp = await win.fetch(url, {cache: 'no-store'});
		if (!resp.ok) throw new Error('贴图路由返回 ' + resp.status);
		objectUrl = URL.createObjectURL(await resp.blob());
		image.src = objectUrl;
		await image.decode();
		if (disposed) return;
		doc.body.appendChild(host);
		await deps.backend.ScreenCapturePinReady();
	}

	async function save(): Promise<void> {
		try {
			const result = await deps.backend.ScreenCapturePinSave();
			if (result && !result.ok && !result.canceled) throw new Error(result.message || '保存失败');
			say(result && !result.canceled ? '已保存' : '已取消保存');
		} catch (err) {
			console.warn('保存贴图失败', err);
			say('保存失败：' + reason(err), 3000);
		}
	}

	function copy(): void {
		void Promise.resolve()
			.then(() => deps.backend.ScreenCapturePinCopy())
			.then(() => say('已复制'), (err: unknown) => {
				console.warn('复制贴图失败', err);
				say('复制失败', 3000);
			});
	}

	/**
	 * 请求缩放 factor 倍。宿主按物理像素以光标为锚重摆窗口，连着几次的倍率合并成一次发过去结果一样；触控板
	 * 一秒能来上百个滚轮事件，以前每个事件都走一次 IPC、而且只看正负号（一下跳 10%）。现在第一个请求立刻发
	 * （跟手），之后 PIN_ZOOM_MERGE_MS 之内的合并成一次，同一时刻最多一次在途。
	 */
	function zoomBy(factor: number): void {
		if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
		zoomLog += Math.log(factor);
		pumpZoom();
	}

	function pumpZoom(): void {
		if (zoomBusy || zoomTimer || zoomLog === 0) return;
		const wait = PIN_ZOOM_MERGE_MS - (Date.now() - zoomSentAt);
		if (wait > 0) zoomTimer = win.setTimeout(sendZoom, wait);
		else sendZoom();
	}

	function sendZoom(): void {
		zoomTimer = 0;
		if (zoomBusy || zoomLog === 0) return;
		const factor = Math.exp(zoomLog);
		zoomLog = 0;
		zoomBusy = true;
		zoomSentAt = Date.now();
		void Promise.resolve()
			.then(() => deps.backend.ScreenCapturePinZoom(factor))
			.catch((err: unknown) => {
				console.warn('贴图缩放失败', err);
				say('缩放失败', 3000);
			})
			.then(() => {
				zoomBusy = false;
				pumpZoom();
			});
	}

	/** 不透明度按钮：档位循环；提示里报当前取值，顺带说 Ctrl + 滚轮能微调。 */
	const opacityButton = createIconButton({
		icon: 'opacity', accessibleName: '不透明度 ' + opacityPercent(opacity), tip: '', appearance: 'plain', iconSize: 16, className: 'capture-tool',
		onClick: () => setOpacity(nextOpacityPreset(opacity)),
	});

	function setOpacity(next: number): void {
		opacity = clampOpacity(next);
		root.style.opacity = String(opacity);
		const label = '不透明度 ' + opacityPercent(opacity);
		opacityButton.setAttribute('aria-label', label);
		opacityButton.dataset.tip = label + '（Ctrl + 滚轮微调）';
	}

	function barButton(icon: string, label: string, run: () => void): HTMLButtonElement {
		return createIconButton({icon, accessibleName: label, tip: label, appearance: 'plain', iconSize: 16, className: 'capture-tool', onClick: run});
	}

	bar.append(
		barButton('copy', '复制', copy),
		barButton('download', '保存…', () => void save()),
		barButton('minus', '缩小', () => zoomBy(1 / PIN_ZOOM_STEP)),
		barButton('plus', '放大', () => zoomBy(PIN_ZOOM_STEP)),
		// 按下的位置就是缩放的锚点（宿主以光标为锚），所以从操作条上还原不会把图甩到别处。
		barButton('size-actual', '实际大小（1:1）', () => zoomBy(actualSizeFactor(image.naturalWidth, win.innerWidth, win.devicePixelRatio))),
		opacityButton,
		barButton('close', '关闭', () => deps.close()),
	);
	setOpacity(opacity);

	function menuItem(label: string, icon: string, run: () => void): HTMLButtonElement {
		return createButton({label, icon, appearance: 'plain', onClick: run});
	}

	function openMenu(at: {x: number; y: number}): void {
		popovers.openMenuAt('capture-pin-menu', at, 'capture-pin-menu', {w: win.innerWidth, h: win.innerHeight}, (node) => {
			node.append(
				menuItem('复制', 'copy', () => {
					popovers.closeMenu();
					copy();
				}),
				menuItem('保存…', 'save', () => {
					popovers.closeMenu();
					void save();
				}),
				menuItem('关闭', 'close', () => {
					popovers.closeMenu();
					deps.close();
				}),
			);
		});
	}

	// 整张贴图进弹层栈：Esc 关窗。图还没取到时根节点没进 DOM（isAlive 为假），Esc 不起作用。
	attachDismissibleLayer({id: 'capture-pin', kind: 'popover', element: root, close: deps.close}, ac.signal);
	listen(host, 'wheel', (e) => {
		const event = e as WheelEvent;
		event.preventDefault();
		// Ctrl + 滚轮调不透明度；平时滚轮缩放。
		if (event.ctrlKey) setOpacity(opacity - Math.sign(event.deltaY) * OPACITY_STEP);
		else zoomBy(zoomFactor(event.deltaY, event.deltaMode));
	}, {passive: false});
	listen(root, 'dblclick', () => deps.close());
	listen(root, 'contextmenu', (e) => {
		const event = e as MouseEvent;
		event.preventDefault();
		openMenu({x: event.clientX, y: event.clientY});
	});
	// 键盘落在文档上（根节点不接焦点）：Ctrl+C 复制、Ctrl+S 保存；Esc 归弹层栈。
	listen(win, 'keydown', (e) => {
		const event = e as KeyboardEvent;
		if (!(event.ctrlKey || event.metaKey) || event.isComposing) return;
		const key = event.key.toLowerCase();
		if (key === 'c') {
			event.preventDefault();
			copy();
		} else if (key === 's') {
			event.preventDefault();
			void save();
		}
	});

	return {
		ready: load(),
		dispose: () => {
			disposed = true;
			ac.abort();
			if (zoomTimer) win.clearTimeout(zoomTimer);
			if (statusTimer) win.clearTimeout(statusTimer);
			popovers.closeAll();
			host.remove();
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		},
	};
}
