// capture-fakedom.ts：给截图窗口页面（遮罩页 / 贴图页 / 识别结果页）的行为测试用的最小假 DOM——只实现这几个
// 页面用得到的那部分（节点树、class / style / 属性、事件派发的捕获与冒泡、焦点、指针捕获、canvas 调用记录）。
// 配套的装载器与假引擎在同目录的 capture-harness.ts。事件按 DOM 规范的语义模拟：真实 WebView2 下的焦点 /
// 指针捕获时序仍要靠实机验收。
type Listener = {fn: (ev: FakeEvent) => void; once: boolean; capture: boolean};

export class FakeEvent {
	type: string;
	target: any = null;
	currentTarget: any = null;
	defaultPrevented = false;
	stopped = false;
	stoppedImmediate = false;
	bubbles: boolean;
	cancelable: boolean;
	[key: string]: any;
	constructor(type: string, init: {bubbles?: boolean; cancelable?: boolean} = {}) {
		this.type = type;
		this.bubbles = !!init.bubbles;
		this.cancelable = !!init.cancelable;
	}
	preventDefault(): void { if (this.cancelable) this.defaultPrevented = true; }
	stopPropagation(): void { this.stopped = true; }
	stopImmediatePropagation(): void { this.stopped = true; this.stoppedImmediate = true; }
}

const camel = (name: string): string => name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());

/** 极简选择器：逗号分隔；每段 = 可选标签名 + 若干 .class / [attr]。 */
function matchPart(el: FakeElement, part: string): boolean {
	const m = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+|\[[^\]]+\])*)$/.exec(part.trim());
	if (!m) return false;
	if (m[1] && el.tag.toLowerCase() !== m[1].toLowerCase()) return false;
	const rest = m[2];
	for (const t of rest.match(/\.[\w-]+|\[[^\]]+\]/g) || []) {
		if (t[0] === '.') { if (!el._class.has(t.slice(1))) return false; }
		else if (!el.attrs.has(t.slice(1, -1))) return false;
	}
	return true;
}
const matches = (el: FakeElement, selector: string): boolean => selector.split(',').some((p) => matchPart(el, p));

export class FakeDocument {
	body: FakeElement;
	activeElement: FakeElement;
	_root: FakeElement;
	constructor(root: FakeElement, body: FakeElement) { this._root = root; this.body = body; this.activeElement = body; }
	createElement(tag: string): FakeElement { return tag === 'canvas' ? new FakeCanvas(tag) : tag === 'img' ? new FakeImg(tag) : new FakeElement(tag); }
	addEventListener(type: string, fn: any, opts?: any): void { this._root._docNode().addEventListener(type, fn, opts); }
	removeEventListener(type: string, fn: any, opts?: any): void { this._root._docNode().removeEventListener(type, fn, opts); }
}

export class FakeElement {
	parentNode: FakeElement | null = null;
	childNodes: FakeElement[] = [];
	tag: string;
	_class = new Set<string>();
	style: any;
	dataset: Record<string, string> = {};
	attrs = new Map<string, string>();
	hidden = false;
	disabled = false;
	_text = '';
	value: any = '';
	classList: any;
	_ls = new Map<string, Listener[]>();
	[key: string]: any;
	constructor(tag: string) {
		this.tag = tag;
		const cls = this._class;
		this.classList = {
			add: (...names: string[]) => { for (const n of names) cls.add(n); },
			remove: (...names: string[]) => { for (const n of names) cls.delete(n); },
			toggle: (name: string, force?: boolean) => {
				const on = force === undefined ? !cls.has(name) : !!force;
				if (on) cls.add(name); else cls.delete(name);
				return on;
			},
			contains: (name: string) => cls.has(name),
		};
		const style: any = {};
		style.setProperty = (name: string, v: any) => { style[name] = String(v); style[camel(name)] = String(v); };
		style.getPropertyValue = (name: string) => (Object.prototype.hasOwnProperty.call(style, name) ? String(style[name]) : '');
		style.removeProperty = (name: string) => { delete style[name]; delete style[camel(name)]; };
		this.style = style;
	}
	_docNode(): FakeElement { return this.childNodes[0]; }
	get tagName(): string { return this.tag.toUpperCase(); }
	get className(): string { return [...this._class].join(' '); }
	set className(v: string) {
		// 就地改写同一个 Set：classList 的闭包持有的是这个 Set（真实 DOM 里 className 与 classList 是同一份状态的 two views）。
		this._class.clear();
		for (const n of String(v).split(/\s+/).filter(Boolean)) this._class.add(n);
	}
	get id(): string { return this.attrs.get('id') || ''; }
	set id(v: string) { this.attrs.set('id', v); }
	get title(): string { return this.attrs.get('title') || ''; }
	set title(v: string) { this.attrs.set('title', v); }
	get textContent(): string { return this._text; }
	set textContent(v: string) { this.replaceChildren(); this._text = String(v); }
	setAttribute(name: string, value: any): void {
		const v = value === true ? '' : String(value);
		this.attrs.set(name, v);
		if (name === 'class') this.className = v;
		else if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = v;
		else if (name === 'hidden') this.hidden = true;
		else if (name === 'disabled') this.disabled = true;
	}
	getAttribute(name: string): string | null { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
	removeAttribute(name: string): void {
		this.attrs.delete(name);
		if (name.startsWith('data-')) delete this.dataset[camel(name.slice(5))];
		else if (name === 'hidden') this.hidden = false;
		else if (name === 'disabled') this.disabled = false;
	}
	get isConnected(): boolean { let n: FakeElement | null = this; while (n && n.parentNode) n = n.parentNode; return !!n && n.tag === '#window'; }
	appendChild<T extends FakeElement>(c: T): T {
		if (c.parentNode) c.parentNode.removeChild(c);
		c.parentNode = this;
		this.childNodes.push(c);
		return c;
	}
	append(...nodes: FakeElement[]): void { for (const n of nodes) this.appendChild(n); }
	removeChild<T extends FakeElement>(c: T): T {
		const at = this.childNodes.indexOf(c);
		if (at >= 0) this.childNodes.splice(at, 1);
		c.parentNode = null;
		return c;
	}
	remove(): void {
		if (!this.parentNode) return;
		this.parentNode.removeChild(this);
		const doc = docOf(this);
		if (doc && doc.activeElement === this) doc.activeElement = doc.body;
	}
	replaceChildren(...nodes: FakeElement[]): void { for (const c of [...this.childNodes]) this.removeChild(c); for (const n of nodes) this.appendChild(n); }
	replaceChild<T extends FakeElement>(neo: T, old: FakeElement): T {
		const at = this.childNodes.indexOf(old);
		if (at < 0) throw new Error('replaceChild：旧节点不是本节点的子节点');
		this.childNodes[at] = neo;
		neo.parentNode = this;
		old.parentNode = null;
		return old as unknown as T;
	}
	get firstElementChild(): FakeElement | null { return this.childNodes[0] ?? null; }
	get children(): FakeElement[] { return this.childNodes; }
	contains(n: FakeElement | null): boolean { for (let c = n; c; c = c.parentNode) if (c === this) return true; return false; }
	set innerHTML(html: string) { this.replaceChildren(...parseHtml(html)); }
	get innerHTML(): string { return this.childNodes.map((c) => c._outer || '').join(''); }
	insertAdjacentHTML(where: string, html: string): void {
		const nodes = parseHtml(html);
		if (where === 'afterbegin') this.childNodes.unshift(...nodes);
		else this.childNodes.push(...nodes);
		for (const n of nodes) n.parentNode = this;
	}
	closest(selector: string): FakeElement | null { for (let n: FakeElement | null = this; n; n = n.parentNode) if (matches(n, selector)) return n; return null; }
	querySelectorAll(selector: string): FakeElement[] {
		const out: FakeElement[] = [];
		const walk = (n: FakeElement): void => { for (const c of n.childNodes) { if (matches(c, selector)) out.push(c); walk(c); } };
		walk(this);
		return out;
	}
	querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
	addEventListener(type: string, fn: any, opts?: any): void {
		const o = typeof opts === 'boolean' ? {capture: opts} : (opts || {});
		this._ls.set(type, [...(this._ls.get(type) || []), {fn, once: !!o.once, capture: !!o.capture}]);
	}
	removeEventListener(type: string, fn: any, _opts?: any): void { this._ls.set(type, (this._ls.get(type) || []).filter((l) => l.fn !== fn)); }
	dispatchEvent(ev: FakeEvent): boolean {
		if (!ev.target) ev.target = this;
		const path: FakeElement[] = [];
		for (let n: FakeElement | null = this; n; n = n.parentNode) path.push(n);
		for (let i = path.length - 1; i >= 1; i--) { run(path[i], ev, true); if (ev.stoppedImmediate || ev.stopped) return !ev.defaultPrevented; }
		run(this, ev, 'at');
		if (ev.bubbles && !ev.stopped) {
			for (let i = 1; i < path.length; i++) { run(path[i], ev, false); if (ev.stopped) break; }
		}
		return !ev.defaultPrevented;
	}
	focus(): void {
		const doc = docOf(this);
		if (!doc) { return; }
		const prev = doc.activeElement;
		if (prev === this) return;
		doc.activeElement = this;
		if (prev) prev.dispatchEvent(new FakeEvent('blur'));
		this.dispatchEvent(new FakeEvent('focus'));
	}
	blur(): void { const doc = docOf(this); if (doc && doc.activeElement === this) { doc.activeElement = doc.body; this.dispatchEvent(new FakeEvent('blur')); } }
	setPointerCapture(): void {}
	releasePointerCapture(): void {}
	get offsetWidth(): number { return this.hidden ? 0 : this._w[0]; }
	get offsetHeight(): number { return this.hidden ? 0 : this._w[1]; }
	get offsetLeft(): number { return 0; }
	get offsetTop(): number { return 0; }
	get _w(): [number, number] {
		if (this.tag === 'canvas' && this.width) return [this.width, this.height || 0];
		if (this._class.has('capture-toolbar')) return [600, 46];
		if (this._class.has('capture-popover')) return [200, 90];
		return [100, 20];
	}
	getBoundingClientRect(): any { return {left: 0, top: 0, right: this.offsetWidth, bottom: this.offsetHeight, width: this.offsetWidth, height: this.offsetHeight, x: 0, y: 0}; }
}

function run(node: FakeElement, ev: FakeEvent, phase: true | false | 'at'): void {
	for (const l of [...(node._ls.get(ev.type) || [])]) {
		if (phase === true && !l.capture) continue;
		if (phase === false && l.capture) continue;
		if (l.once) node.removeEventListener(ev.type, l.fn);
		ev.currentTarget = node;
		l.fn.call(node, ev);
		if (ev.stoppedImmediate) return;
	}
}
function docOf(n: FakeElement): FakeDocument | null { let r: FakeElement | null = n; while (r && r.parentNode) r = r.parentNode; return r && r.tag === '#window' ? (r as any)._doc : null; }

function parseHtml(html: string): FakeElement[] {
	const out: FakeElement[] = [];
	const re = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
	let depth = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html))) {
		if (m[0][1] === '/') { depth--; continue; }
		if (depth === 0) {
			const el = new FakeElement(m[1]);
			for (const a of m[2].matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] ?? true);
			el._outer = m[0];
			out.push(el);
		}
		if (!m[0].endsWith('/>')) depth++;
	}
	return out;
}

export class FakeCanvas extends FakeElement {
	width = 300;
	height = 150;
	private _ctx: any = null;
	getContext(): any {
		if (this._ctx) return this._ctx;
		const ctx: any = {canvas: this, font: '10px sans-serif', calls: [] as any[]};
		for (const m of ['setTransform', 'clearRect', 'drawImage', 'beginPath', 'stroke', 'fill', 'rect', 'ellipse', 'moveTo', 'lineTo', 'quadraticCurveTo', 'arc', 'closePath', 'fillText', 'strokeRect', 'setLineDash', 'save', 'restore', 'putImageData']) {
			ctx[m] = (...a: any[]) => { ctx.calls.push([m, ...a]); };
		}
		ctx.measureText = (t: string) => { const px = parseFloat(/([\d.]+)px/.exec(ctx.font)?.[1] || '10'); return {width: [...t].length * px * 0.6}; };
		ctx.getImageData = (_x: number, _y: number, w: number, h: number) => ({width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w * h * 4))});
		return (this._ctx = new Proxy(ctx, {get: (t, k) => (k in t ? t[k] : (..._a: any[]) => undefined)}));
	}
	toBlob(cb: (b: Blob) => void): void { cb(new Blob(['png'], {type: 'image/png'})); }
}

export class FakeImg extends FakeElement {
	naturalWidth = 1920;
	naturalHeight = 1080;
	set src(v: string) { this.setAttribute('src', v); }
	get src(): string { return this.getAttribute('src') || ''; }
	decode(): Promise<void> { return Promise.resolve(); }
}

/** 建一扇假窗口：window(根) → #document → html → body。 */
export function makeWindow(opts: {width?: number; height?: number; dpr?: number} = {}): {win: FakeElement; doc: FakeDocument} {
	const win = new FakeElement('#window');
	const docNode = new FakeElement('#document');
	const html = new FakeElement('html');
	const body = new FakeElement('body');
	win.append(docNode);
	docNode.append(html);
	html.append(body);
	const doc = new FakeDocument(win, body);
	(win as any)._doc = doc;
	Object.assign(win, {innerWidth: opts.width ?? 1920, innerHeight: opts.height ?? 1080, devicePixelRatio: opts.dpr ?? 1, performance});
	for (const k of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) (win as any)[k] = (globalThis as any)[k];
	return {win, doc};
}
