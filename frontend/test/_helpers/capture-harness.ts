// capture-harness.ts：截图窗口页面的行为测试台——用 node:module 的 registerHooks 加载**真实的**页面模块，
// 配最小假 DOM（capture-fakedom.ts）和一个照 internal/screencap 的语义写的假引擎（认领先到先得、不抢占、
// 持有者变化才广播；遮罩页回报 booted 时把当前持有者再广播一遍）。
//
// 为什么要有它：截图域原先只有「纯逻辑单测 + 源码正则对账」，没有一条测试真的把遮罩页实例化过——
// createCaptureToolbar 里一个暂时性死区让整页起不来，146 条测试和门禁却全是绿的。
//
// 装载上的两处替换（都只在测试进程里）：core/ui/public.ts 换成只转出截图域真正用到的那几个工厂的精简门面
// （全部指向仓库里的真实实现文件——整份门面会拖进主窗口的一大批 UI 模块，假 DOM 撑不住）；tooltip 换成空桩。
// 弹层栈（core/ui/overlay-stack.ts）用真的：真实窗口里它的监听挂在 window 捕获阶段，这里由 press()/esc()
// 显式先调它的 dispatchOutsideClick / dispatchEscape 再派发到目标，顺序与真实派发一致，也不受「栈的监听是单例、
// 一个进程只能装一扇窗口」的限制。
import {registerHooks} from 'node:module';
import {FakeElement, FakeEvent, FakeDocument, makeWindow} from './capture-fakedom.ts';

const PUBLIC_STUB = [
	"export {createButton, createButton as Button, createIconButton, createIconButton as IconButton, createMarkerButton} from './button.ts';",
	"export {createCheckbox, createInput, createNumber, createPathInput, createSelect, createSlider, createSwitch, createTextarea, setSelectOptions, configureSelectSearch} from './form-controls.ts';",
	"export {attachDismissibleLayer} from './dismissible-layer.ts';",
].join('\n');
const TOOLTIP_STUB = 'export function hideTooltip() {}\n';

/** 只装一次：同一个测试进程里多个测试文件共用一个 Node 进程时不要重复挂钩。 */
if (!(globalThis as any).__captureHarnessHooks) {
	(globalThis as any).__captureHarnessHooks = true;
	registerHooks({
		load(url: string, context: any, nextLoad: any) {
			const result = nextLoad(url, context);
			if (/\/core\/ui\/public\.ts$/.test(url)) return {...result, source: PUBLIC_STUB, shortCircuit: true};
			if (/\/core\/ui\/tooltip\.ts$/.test(url)) return {...result, source: TOOLTIP_STUB, shortCircuit: true};
			return result;
		},
	});
}

const SRC = new URL('../../src/', import.meta.url);
const moduleUrl = (rel: string): string => new URL(rel, SRC).href;

/** 假 DOM 的全局（document / window / HTMLElement / FileReader / navigator.clipboard）。装之前的样子留着重装回去。 */
const saved: Record<string, PropertyDescriptor | undefined> = {};
const restores: Array<() => void> = [];
function defineGlobal(name: string, value: unknown): void {
	if (!(name in saved)) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
	Object.defineProperty(globalThis, name, {configurable: true, writable: true, value});
}

/** 复制到剪贴板的文字都记在这里；copyOK = false 模拟 Web API 与 Go 绑定都写不进去。 */
export const clipboard = {texts: [] as string[], copyOK: true};

/** 把假 DOM 装进全局。 */
export function installGlobals(): void {
	if ((globalThis as any).__captureHarnessInstalled) return;
	(globalThis as any).__captureHarnessInstalled = true;
	defineGlobal('window', makeWindow().win);
	defineGlobal('document', ((globalThis as any).window as FakeElement)._doc);
	defineGlobal('HTMLElement', FakeElement);
	defineGlobal('FileReader', class {
		result: any = null;
		onload: any = null;
		onerror: any = null;
		readAsDataURL(): void {
			this.result = 'data:image/png;base64,AAAA';
			queueMicrotask(() => this.onload && this.onload());
		}
	});
	// navigator 在 Node 里本来就有：只把 clipboard 换成受控的桩，测完按原来的描述符装回去。
	const nav = (globalThis as any).navigator;
	const hadClipboard = Object.prototype.hasOwnProperty.call(nav, 'clipboard');
	const prevClipboard = Object.getOwnPropertyDescriptor(nav, 'clipboard');
	Object.defineProperty(nav, 'clipboard', {
		configurable: true,
		value: {writeText: async (text: string) => {
			if (!clipboard.copyOK) throw new Error('writeText: not allowed');
			clipboard.texts.push(text);
		}},
	});
	restores.push(() => {
		if (hadClipboard) Object.defineProperty(nav, 'clipboard', prevClipboard!);
		else delete nav.clipboard;
	});
}

/** 把全局恢复成装之前的样子（测试文件的 after 钩子里调）。 */
export function restoreGlobals(): void {
	for (const restore of restores.splice(0)) restore();
	for (const name of Object.keys(saved)) {
		if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!);
		else delete (globalThis as any)[name];
	}
	for (const name of Object.keys(saved)) delete saved[name];
	(globalThis as any).__captureHarnessInstalled = false;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export {FakeElement, FakeEvent, FakeDocument, makeWindow};

// 被测模块在 import 期间就可能碰 document / window：全局先装好，再动态 import。
installGlobals();

// ---- 真实模块（registerHooks 装好之后才能 import，所以是动态的）----
export const overlayModule: any = await import(moduleUrl('capture/capture-overlay.ts'));
export const pinModule: any = await import(moduleUrl('capture/pin/capture-pin.ts'));
export const ocrModule: any = await import(moduleUrl('capture/ocr/capture-ocr-result.ts'));
export const frameModule: any = await import(moduleUrl('capture/capture-frame.ts'));
export const stackModule: any = await import(moduleUrl('core/ui/overlay-stack.ts'));
const overlayStack = stackModule.overlayStack;

// ---- 假引擎（照 screencap.go 的认领 / 释放 / 广播语义）----
export interface EngineBehavior {
	region: {x: number; y: number; w: number; h: number} | null;
	/** 区域识别的延迟（毫秒），模拟 IPC 往返。 */
	regionDelay: number;
	/** booted 的延迟（毫秒）：让某块屏的页面比别的屏晚拿到窗口名。 */
	bootedDelay: number;
	/** 让某个遮罩窗的认领失败（值 = 错误消息）。 */
	claimFail: Record<string, string>;
	claimDelay: Record<string, number>;
	finish: {ok: boolean; copied: boolean; message: string};
	finishError: string | null;
	toAIError: string | null;
	openError: string | null;
	dismissError: string | null;
	pinCopyError: string | null;
	pinSaveError: string | null;
	pinZoomError: string | null;
	pinZoomDelay: number;
	ocrBackend: string;
	ocrText: string;
}

export function createEngine(): any {
	const log: string[] = [];
	const frames = new Map<string, (p: any) => void>();
	const owners = new Map<string, (p: any) => void>();
	const zooms: number[] = [];
	let session: {id: string; owner: string} | null = {id: 'S1', owner: ''};
	const behavior: EngineBehavior = {
		region: null, regionDelay: 0, bootedDelay: 0, claimFail: {}, claimDelay: {},
		finish: {ok: true, copied: true, message: 'ok'}, finishError: null, toAIError: null, openError: null, dismissError: null,
		pinCopyError: null, pinSaveError: null, pinZoomError: null, pinZoomDelay: 0, ocrBackend: '', ocrText: '',
	};
	const broadcast = (p: any): void => {
		for (const cb of owners.values()) cb(p);
	};
	return {
		log, frames, owners, zooms, behavior,
		session: () => session,
		setSession: (s: any) => {
			session = s;
		},
		emitFrame: (p: any) => {
			for (const cb of frames.values()) cb(p);
		},
		/** 直接投一条持有者广播（照引擎：持有权变化时发给全部遮罩窗）。 */
		emitOwner: (p: any) => broadcast(p),
		backend(name: string) {
			return {
				async ScreenCaptureProgress(stage: string) {
					if (stage === 'booted') {
						if (behavior.bootedDelay) await sleep(behavior.bootedDelay);
						log.push(name + ':Progress:booted');
						// 与引擎一致：刚回报 booted 的页面可能没听过之前的持有者广播，把当前的再广播一遍。
						if (session) broadcast({sessionId: session.id, owner: session.owner});
						return name;
					}
					log.push(name + ':Progress:' + stage);
					return name;
				},
				async ScreenCaptureRegionAt(x: number, y: number) {
					if (behavior.regionDelay) await sleep(behavior.regionDelay);
					log.push(name + ':RegionAt:' + x + ',' + y);
					const r = behavior.region;
					return r ? {found: true, x: r.x, y: r.y, width: r.w, height: r.h} : {found: false, x: 0, y: 0, width: 0, height: 0};
				},
				async ScreenCaptureClaim() {
					log.push(name + ':Claim');
					if (!session) throw new Error('当前没有进行中的截图');
					await sleep(behavior.claimDelay[name] || 0);
					if (behavior.claimFail[name]) {
						log.push(name + ':Claim!fail');
						throw new Error(behavior.claimFail[name]);
					}
					if (session.owner) return session.owner;
					session.owner = name;
					broadcast({sessionId: session.id, owner: name});
					return name;
				},
				async ScreenCaptureRelease() {
					log.push(name + ':Release');
					if (session && session.owner === name) {
						session.owner = '';
						broadcast({sessionId: session.id, owner: ''});
					}
				},
				async ScreenCaptureFinish(_dataURL: string, action: string) {
					log.push(name + ':Finish:' + action);
					if (behavior.finishError) throw new Error(behavior.finishError);
					return {...behavior.finish};
				},
				async ScreenCaptureDismiss() {
					log.push(name + ':Dismiss');
					if (behavior.dismissError) throw new Error(behavior.dismissError);
					session = null;
				},
				async ScreenCapturePin() {
					log.push(name + ':Pin');
				},
				async ScreenCaptureOCR() {
					log.push(name + ':OCR');
				},
				async ScreenCaptureToAI() {
					log.push(name + ':ToAI');
					if (behavior.toAIError) throw new Error(behavior.toAIError);
				},
				async ScreenCaptureOpenInApp() {
					log.push(name + ':OpenInApp');
					if (behavior.openError) throw new Error(behavior.openError);
				},
				async ScreenCaptureRememberSelection(x: number, y: number, w: number, h: number) {
					log.push(name + ':Remember:' + [x, y, w, h].join(','));
				},
				async GetScreenCaptureSettings() {
					return {ocrBackend: behavior.ocrBackend || ''};
				},
				async CopyText(text: string) {
					if (!clipboard.copyOK) throw new Error('CopyText: denied');
					clipboard.texts.push(text);
				},
				async ScreenCapturePinCopy() {
					log.push(name + ':PinCopy');
					if (behavior.pinCopyError) throw new Error(behavior.pinCopyError);
				},
				async ScreenCapturePinSave() {
					log.push(name + ':PinSave');
					if (behavior.pinSaveError) throw new Error(behavior.pinSaveError);
					return {ok: true, canceled: false, copied: false, path: 'D:\\shots\\a.png', message: '已保存到 D:\\shots\\a.png'};
				},
				async ScreenCapturePinZoom(factor: number) {
					zooms.push(factor);
					log.push(name + ':PinZoom:' + factor);
					if (behavior.pinZoomDelay) await sleep(behavior.pinZoomDelay);
					if (behavior.pinZoomError) throw new Error(behavior.pinZoomError);
				},
				async ScreenCapturePinReady() {
					log.push(name + ':PinReady');
				},
				async ScreenCaptureOCRText(token: string) {
					return token ? behavior.ocrText : '';
				},
			};
		},
	};
}

// ---- 指针捕获（press/move/up 里按真实语义路由）----
const captureMap = new Map<number, FakeElement>();
(FakeElement.prototype as any).setPointerCapture = function (id: number) {
	captureMap.set(id, this);
};
(FakeElement.prototype as any).releasePointerCapture = function (id: number) {
	captureMap.delete(id);
};

export interface PageApi {
	name: string;
	win: any;
	doc: any;
	overlay: any;
	started: Promise<void>;
	log: (s: string) => void;
	frameCb: (p: any) => void;
	ownerCb: (p: any) => void;
	q: (sel: string) => any;
	surface: () => any;
	sel: () => any;
	size: () => any;
	toast: () => any;
	toolbar: () => any;
	input: () => any;
	tool: (label: string) => any;
	hasSelection: () => boolean;
	selBox: () => {x: any; w: any; h: any};
}

/** 建一页遮罩页（一页一块屏，各自一扇假窗口）。 */
export async function makeOverlay(engine: any, name: string, opts: {width?: number; height?: number; dpr?: number} = {}): Promise<PageApi> {
	const {win, doc} = makeWindow(opts);
	win.fetch = async () => ({ok: true, status: 200, blob: async () => new Blob(['png'])});
	const api: any = {win, doc, name, log: (s: string) => engine.log.push(name + s)};
	api.overlay = overlayModule.createCaptureOverlay({
		backend: engine.backend(name), doc, win,
		onFrame: (cb: (p: any) => void) => {
			engine.frames.set(name, cb);
			api.frameCb = cb;
		},
		onOwner: (cb: (p: any) => void) => {
			engine.owners.set(name, cb);
			api.ownerCb = cb;
		},
	});
	api.started = api.overlay.start();
	live.push(api.overlay);
	api.q = (sel: string) => doc.body.querySelector(sel);
	api.surface = () => api.q('.capture-surface');
	api.sel = () => api.q('.capture-selection');
	api.size = () => api.q('.capture-size');
	api.toast = () => api.q('.capture-toast');
	api.toolbar = () => api.q('.capture-toolbar');
	api.input = () => api.q('.capture-text-input');
	api.tool = (label: string) => api.toolbar().querySelectorAll('button').find((b: any) => (b.getAttribute('aria-label') || '').startsWith(label));
	api.hasSelection = () => !api.sel().hidden;
	api.selBox = () => {
		const st = api.sel().style;
		return {x: st.transform, w: st.width, h: st.height};
	};
	return api as PageApi;
}

/** 本进程里建出来的全部页面（遮罩页 / 贴图页 / 识别结果页）：disposeAll 统一销毁，测试之间不互相残留。 */
const live: Array<{dispose: () => void}> = [];

/** 建好、booted、上帧，等到 painted 上报——下面的大多数用例从这个状态开始。 */
export async function readyOverlay(engine: any, name = 'cap-A'): Promise<PageApi> {
	const page = await makeOverlay(engine, name);
	await page.started;
	engine.emitFrame(framePayload(name));
	await sleep(20);
	return page;
}

/** 销毁本进程里还没销毁的页面（测试文件的 after 钩子里调，再 restoreGlobals）。 */
export function disposeAll(): void {
	for (const item of live.splice(0)) item.dispose();
}

/** 建一页贴图页（钉在桌面的小窗）。ready 落定 = 图取到并 decode、已报 PinReady。 */
export async function makePin(engine: any, opts: {token?: string | null; width?: number; height?: number; dpr?: number} = {}): Promise<any> {
	const {win, doc} = makeWindow({width: opts.width ?? 400, height: opts.height ?? 300, dpr: opts.dpr});
	win.fetch = async () => ({ok: true, status: 200, blob: async () => new Blob(['png'])});
	const api: any = {win, doc, closed: 0};
	api.pin = pinModule.createCapturePin({
		backend: engine.backend('pin'), doc, win,
		token: opts.token === undefined ? 'pinab12cd' : opts.token,
		close: () => {
			api.closed++;
		},
	});
	live.push(api.pin);
	api.q = (sel: string) => doc.body.querySelector(sel);
	api.host = () => api.q('.pin-host');
	api.root = () => api.q('.pin-root');
	api.bar = () => api.q('.pin-bar');
	api.status = () => api.q('.pin-status');
	api.image = () => api.q('.pin-image');
	api.ready = api.pin.ready;
	return api;
}

/** 建一页文字识别结果页并等文本取回来。 */
export async function makeOcr(engine: any, opts: {token?: string | null; backendLabel?: string} = {}): Promise<any> {
	const {win, doc} = makeWindow();
	const api: any = {win, doc, closed: 0};
	api.page = ocrModule.createCaptureOcrResult({
		backend: engine.backend('ocr'), doc,
		token: opts.token === undefined ? 'ocrab12cd' : opts.token,
		backendLabel: opts.backendLabel,
		close: () => {
			api.closed++;
		},
	});
	live.push(api.page);
	api.q = (sel: string) => doc.body.querySelector(sel);
	api.textarea = () => api.q('.ocr-text');
	api.status = () => api.q('.ocr-status');
	api.button = (label: string) => doc.body.querySelectorAll('button').find((b: any) => b.textContent === label);
	api.ready = api.page.ready;
	await api.ready;
	return api;
}

export function framePayload(target: string, extra: any = {}): any {
	const hex = (value: string): string => [...value].map((ch) => ch.charCodeAt(0).toString(16)).join('');
	return {sessionId: 'S1', target, url: '/__capture/' + hex(target) + '.png', x: 0, y: 0, width: 1920, height: 1080, scale: 1, restore: null, ...extra};
}

export function ownerPayload(owner: string, sessionId = 'S1'): any {
	return {sessionId, owner};
}

// ---- 事件（先过弹层栈的 window 捕获语义，再派发到目标）----
export function pointer(rawTarget: any, type: string, x: number, y: number, extra: any = {}): FakeEvent {
	const ev = new FakeEvent(type, {bubbles: true, cancelable: true});
	const pointerId = extra.pointerId ?? 1;
	Object.assign(ev, {clientX: x, clientY: y, pointerId, pointerType: 'mouse', isPrimary: true, detail: 0, shiftKey: !!extra.shiftKey});
	if (extra.samples) Object.assign(ev, {getCoalescedEvents: () => extra.samples});
	ev.button = extra.button ?? 0;
	// 真实事件：拖动中（指针仍被捕获）的 pointermove 带着 buttons = 1；其余移动为 0。
	ev.buttons = extra.buttons ?? (type === 'pointerdown' ? 1 : type === 'pointermove' && captureMap.has(pointerId) ? 1 : 0);
	let target = rawTarget;
	if (type !== 'pointerdown' && captureMap.has(pointerId)) target = captureMap.get(pointerId);
	if (type === 'pointerdown') captureMap.delete(pointerId);
	// window 捕获阶段（弹层栈的外点关闭）跑在目标的处理器之前：真实派发里此时事件的目标已经定好了。
	ev.target = target;
	if (type === 'pointerdown') overlayStack.dispatchOutsideClick(ev);
	target.dispatchEvent(ev);
	// mousedown 的默认行为：可聚焦元素拿到焦点（pointerdown 被 preventDefault 时不发生）。
	if (type === 'pointerdown' && !ev.defaultPrevented && /^(button|input|textarea|a|select)$/i.test(target.tag)) target.focus();
	if ((type === 'pointerup' || type === 'pointercancel') && captureMap.has(pointerId)) {
		const captured = captureMap.get(pointerId)!;
		captureMap.delete(pointerId);
		captured.dispatchEvent(Object.assign(new FakeEvent('lostpointercapture'), {pointerId}));
	}
	return ev;
}
export const down = (t: any, x: number, y: number, extra?: any) => pointer(t, 'pointerdown', x, y, extra);
export const move = (t: any, x: number, y: number, extra?: any) => pointer(t, 'pointermove', x, y, extra);
export const up = (t: any, x: number, y: number, extra?: any) => pointer(t, 'pointerup', x, y, extra);

/** 拖出一个选区。 */
export function select(page: PageApi, x1: number, y1: number, x2: number, y2: number): void {
	down(page.surface(), x1, y1);
	move(page.surface(), x2, y2);
	up(page.surface(), x2, y2);
}

export function mouse(t: any, type: string, x: number, y: number, extra: any = {}): FakeEvent {
	const ev = new FakeEvent(type, {bubbles: true, cancelable: true});
	Object.assign(ev, {clientX: x, clientY: y, button: 0});
	ev.buttons = 0;
	t.dispatchEvent(ev);
	return ev;
}

/** 点一个按钮（工具条 / 二级菜单 / 调色板里的）：按下会把焦点给它，再派发 click。 */
export function clickButton(button: any): void {
	down(button, 0, 0);
	up(button, 0, 0);
	mouse(button, 'click', 0, 0);
}

export function key(target: any, init: any): FakeEvent {
	const ev = new FakeEvent('keydown', {bubbles: true, cancelable: true});
	Object.assign(ev, {key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, repeat: false, isComposing: false}, init);
	target.dispatchEvent(ev);
	return ev;
}

/** 一次 Esc：先过弹层栈（window 捕获阶段，栈消费了就不再往下传），没被消费才派发到目标。 */
export function esc(target: any): FakeEvent {
	const ev = new FakeEvent('keydown', {bubbles: true, cancelable: true});
	Object.assign(ev, {key: 'Escape', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, repeat: false, isComposing: false});
	ev.target = target; // 捕获阶段跑在目标之前，但事件的目标已经定好了（data-esc-local 的判断看它）
	overlayStack.dispatchEscape(ev);
	if (!ev.stoppedImmediate) target.dispatchEvent(ev);
	return ev;
}

export function wheel(target: any, deltaY: number, extra: any = {}): FakeEvent {
	const ev = new FakeEvent('wheel', {bubbles: true, cancelable: true});
	Object.assign(ev, {clientX: 300, clientY: 200, deltaY, deltaMode: 0}, extra);
	target.dispatchEvent(ev);
	return ev;
}

export const engineLog = (engine: any, re: RegExp): string[] => engine.log.filter((l: string) => re.test(l));
export {overlayStack, moduleUrl};
