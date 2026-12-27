// capture-image-view.test.ts：图片标签页视图的行为（node:test）——用最小假 DOM 驱动真实模块，钉住「事件接线」
// 这一层：图外点击不复制、单击延迟复制、双击只切换缩放、拖动被打断后不跟着走、读数不出界、失败提示不被抹掉、
// 小图只高亮「适应窗口」、滚轮按量缩放、卸载撤销副本并摘掉监听。
// 纯几何 / 手势 / 延迟复制本身在 capture-image-model.test.ts；这里只看视图把它们接对了没有。
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

// 视图 import 了 .css：Node 不认，给它一个空模块（要在 import 视图之前装好）。
registerHooks({
    resolve(spec: string, ctx: any, next: (s: string, c: any) => any) {
        if (spec.endsWith('.css')) return {url: 'data:text/javascript,export default {}', format: 'module', shortCircuit: true};
        return next(spec, ctx);
    },
});

// ---- 最小假 DOM（只实现视图用到的那几样）----
class ClassList {
    node: FakeNode;
    constructor(node: FakeNode) { this.node = node; }
    list(): string[] { return this.node.className.split(/\s+/).filter(Boolean); }
    add(...names: string[]): void { this.node.className = [...new Set([...this.list(), ...names])].join(' '); }
    remove(...names: string[]): void { this.node.className = this.list().filter((n) => !names.includes(n)).join(' '); }
    contains(name: string): boolean { return this.list().includes(name); }
    toggle(name: string, force?: boolean): boolean {
        const want = force === undefined ? !this.contains(name) : !!force;
        if (want) this.add(name); else this.remove(name);
        return want;
    }
}
class FakeNode {
    tagName: string; className = ''; children: FakeNode[] = []; parentNode: FakeNode | null = null; parentElement: FakeNode | null = null;
    style: Record<string, string> = {}; _text = ''; hidden = false; dataset: Record<string, string> = {}; attrs: Record<string, string> = {};
    listeners = new Map<string, Set<EventListener>>();
    clientWidth = 800; clientHeight = 600; offsetWidth = 0; offsetHeight = 0; box = {left: 0, top: 0, width: 800, height: 600};
    disabled = false; naturalWidth = 0; naturalHeight = 0; sampled: number[] = [0, 0];
    _cl: ClassList | null = null;
    constructor(tag: string) { this.tagName = tag.toUpperCase(); }
    get classList(): ClassList { return this._cl || (this._cl = new ClassList(this)); }
    get textContent(): string { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v: string) { this.children = []; this._text = String(v); }
    appendChild(c: FakeNode): FakeNode {
        if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
        c.parentNode = this; c.parentElement = this; this.children.push(c); return c;
    }
    append(...cs: FakeNode[]): void { cs.forEach((c) => this.appendChild(c)); }
    replaceChildren(...cs: FakeNode[]): void {
        this.children.forEach((c) => { c.parentNode = null; c.parentElement = null; });
        this.children = []; this._text = ''; cs.forEach((c) => this.appendChild(c));
    }
    setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
    getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
    addEventListener(type: string, handler: EventListener, options?: {signal?: AbortSignal}): void {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(handler);
        if (options?.signal) options.signal.addEventListener('abort', () => set!.delete(handler));
    }
    fire(type: string, init: Record<string, unknown> = {}): void {
        const ev = {type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init};
        for (const h of [...(this.listeners.get(type) || [])]) (h as (e: unknown) => void).call(this, ev);
    }
    listenerCount(): number { return [...this.listeners.values()].reduce((n, s) => n + s.size, 0); }
    getBoundingClientRect(): {left: number; top: number; width: number; height: number} { return {...this.box}; }
    setPointerCapture(_id: number): void { /* 假 DOM 不需要真的捕获 */ }
    getContext(): {clearRect(): void; drawImage(img: FakeNode, sx: number, sy: number): void; getImageData(): {data: number[]}} {
        const node = this;
        return {
            clearRect() {},
            drawImage(_img, sx, sy) { node.sampled = [sx, sy]; },
            // 左半边红、右半边蓝：按取到的像素坐标给确定颜色。
            getImageData() { return {data: [...(node.sampled[0] < 200 ? [255, 0, 0] : [0, 128, 255]), 255]}; },
        };
    }
}

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
const copied: string[] = [];
const revoked: string[] = [];
Object.defineProperty(globalThis, 'document', {configurable: true, writable: true, value: {createElement: (tag: string) => new FakeNode(tag)}});
Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async (text: string) => { copied.push(text); }}});
URL.createObjectURL = () => 'blob:mock-1';
URL.revokeObjectURL = (url: string) => { revoked.push(url); };
after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument); else delete (globalThis as any).document;
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard); else delete (navigator as any).clipboard;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
});

type Mounted = {doc: any; bar: FakeNode; stage: FakeNode; image: FakeNode; readout: FakeNode; info: FakeNode; spec: {src: string}};
type View = {openCaptureImageTab(image: any): any; createCaptureImageView(doc: any): void};
// registerHooks 装好之后才能 import 视图（顶层的静态 import 会先于钩子执行）。
const {createBridgeCaptureImageView} = await import('../../src/bridge/views/bridge-capture-image-view.ts') as {createBridgeCaptureImageView(deps: any): View};

/** 挂一张 width×height 的图；stageW / stageH 是舞台大小。图适应后触发 load，取色画布按像素坐标给颜色。 */
function mount(width: number, height: number, stageW = 800, stageH = 600): Mounted {
    const view = createBridgeCaptureImageView({
        docs: [], activateDoc() {}, addDocToFocusedGroup() {}, els: {tabsHost: new FakeNode('div')},
    });
    const spec = {token: 'img' + Math.random().toString(16).slice(2, 10), name: '截图 2026-12-26 071005.png', src: 'blob:mock-1', width, height};
    const doc = view.openCaptureImageTab(spec);
    view.createCaptureImageView(doc);
    const pane = doc.pane as FakeNode, bar = pane.children[0] as FakeNode, stage = pane.children[1] as FakeNode;
    const image = stage.children[0] as FakeNode, readout = stage.children[1] as FakeNode;
    stage.clientWidth = stageW; stage.clientHeight = stageH; stage.box = {left: 0, top: 0, width: stageW, height: stageH};
    readout.offsetWidth = 120; readout.offsetHeight = 22;
    image.naturalWidth = width; image.naturalHeight = height;
    image.fire('load');
    return {doc, bar, stage, image, readout, info: bar.children[4] as FakeNode, spec};
}
const move = (stage: FakeNode, x: number, y: number, buttons = 1) => stage.fire('pointermove', {clientX: x, clientY: y, pointerId: 1, buttons});
const press = (stage: FakeNode, x: number, y: number) => stage.fire('pointerdown', {clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1});
const up = (stage: FakeNode, x: number, y: number) => stage.fire('pointerup', {clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 0});
const click = (stage: FakeNode, x: number, y: number) => { press(stage, x, y); up(stage, x, y); };
const wheel = (stage: FakeNode, deltaY: number) => stage.fire('wheel', {clientX: 400, clientY: 300, deltaY, deltaMode: 0});
/** 等过单击的延迟复制窗口（240ms）。 */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 420));
const scaleOf = (image: FakeNode) => Number(/scale\(([\d.]+)\)/.exec(image.style.transform)![1]);
const readoutX = (readout: FakeNode) => Number(/translate\((-?[\d.]+)px/.exec(readout.style.transform || '')![1]);

test('取色点击：只在图上点击才复制；单击延迟到双击判定窗之后；图外点击不带上一次的色值', async () => {
    copied.length = 0;
    // 竖长图 400×2000：适应后 120×600，舞台 x∈[340, 460) 才是图。
    const v = mount(400, 2000);
    move(v.stage, 400, 300);
    assert.equal(v.readout.hidden, false, '停在图上报色值');
    move(v.stage, 100, 300);
    assert.equal(v.readout.hidden, true, '移到图外收起读数');
    click(v.stage, 100, 300);
    await settle();
    assert.deepEqual(copied, [], '图外（棋盘底）点击不复制——以前会把上一次的色值复制走');

    click(v.stage, 400, 300);
    assert.deepEqual(copied, [], '不是立刻复制：要等双击的判定时间窗');
    await settle();
    assert.equal(copied.length, 1, '单击图上：稍等后复制一次');
    assert.match(copied[0], /^#[0-9A-F]{6}$/i);
});

test('双击在「适应窗口」与「实际大小」之间切换，一次都不复制', async () => {
    copied.length = 0;
    const v = mount(1000, 800);
    const before = v.image.style.transform;
    move(v.stage, 400, 300);
    click(v.stage, 400, 300);
    click(v.stage, 400, 300);
    v.stage.fire('dblclick', {clientX: 400, clientY: 300});
    await settle();
    assert.notEqual(v.image.style.transform, before, '双击切换了缩放');
    assert.deepEqual(copied, [], '双击的前两下各是一次点击，不该各复制一次');
});

test('拖动：按住拖才平移；被系统打断（pointercancel / 丢失捕获 / 没按键却在动）之后不再跟着走', () => {
    const v = mount(1000, 800);
    move(v.stage, 400, 300);
    press(v.stage, 400, 300);
    move(v.stage, 460, 300);
    const dragged = v.image.style.transform;
    assert.notEqual(dragged, 'translate(25px, 0px) scale(0.75)', '按住拖动会平移');
    v.stage.fire('pointercancel', {clientX: 460, clientY: 300, pointerId: 1});
    v.stage.fire('lostpointercapture', {clientX: 460, clientY: 300, pointerId: 1});
    move(v.stage, 700, 500, 0);
    assert.equal(v.image.style.transform, dragged, '打断之后不按键的移动不再平移');

    // 松开事件丢了、只剩 buttons = 0 的移动：手势同样作废。
    const lost = mount(1000, 800);
    press(lost.stage, 400, 300);
    move(lost.stage, 460, 300);
    const t0 = lost.image.style.transform;
    move(lost.stage, 600, 400, 0);
    assert.equal(lost.image.style.transform, t0, '没按键却在动：不接着上一回拖');
    // 没拖过的按下与松开算点击，不是拖。
    const plain = mount(1000, 800);
    const still = plain.image.style.transform;
    press(plain.stage, 400, 300);
    move(plain.stage, 402, 301);
    up(plain.stage, 402, 301);
    assert.equal(plain.image.style.transform, still, '没越过阈值的移动不平移');
});

test('取色读数：停在图上跟着指针走、始终留在舞台内；移到图外收起', () => {
    const v = mount(1000, 800);
    move(v.stage, 300, 200);
    assert.equal(v.readout.hidden, false);
    assert.equal(readoutX(v.readout), 314, '默认挂在指针右上方');
    // 适应状态下舞台右边有留白，(790, 200) 不在图上：先双击放到 1:1（图超出舞台），右边缘才是图。
    click(v.stage, 400, 300);
    click(v.stage, 400, 300);
    v.stage.fire('dblclick', {clientX: 400, clientY: 300});
    assert.equal(scaleOf(v.image), 1);
    move(v.stage, 790, 200);
    assert.equal(v.readout.hidden, false, '图超出舞台后，贴着右边缘仍停在图上');
    assert.equal(readoutX(v.readout), 656, '贴右边缘时翻到指针左边');
    // 窄舞台（读数比舞台还宽）：以前按 stage.clientWidth - 150 定位会得到负数、整个被裁掉。
    const narrow = mount(400, 2000, 120, 600);
    move(narrow.stage, 60, 300);
    assert.equal(readoutX(narrow.readout), 0);
    move(narrow.stage, 118, 300);
    assert.equal(readoutX(narrow.readout), 0);
    // 拖动把图挪开之后，原来的留白处露出来的是棋盘底：停在那里不报色值。
    const shifted = mount(1000, 800);
    press(shifted.stage, 400, 300);
    move(shifted.stage, 460, 300);
    up(shifted.stage, 460, 300);
    move(shifted.stage, 400, 300);
    assert.equal(shifted.readout.hidden, false, '图内仍报色值');
    move(shifted.stage, 10, 300);
    assert.equal(shifted.readout.hidden, true, '图外收起');
});

test('滚轮缩放按量连续算；缩到边界时这一下什么都不动', () => {
    const v = mount(1000, 800);
    const s0 = scaleOf(v.image);
    wheel(v.stage, -4);
    const s1 = scaleOf(v.image);
    wheel(v.stage, -100);
    const s2 = scaleOf(v.image);
    assert.ok(Math.abs(s1 / s0 - Math.pow(1.1, 0.04)) < 1e-9, '触控板的 4 像素只缩一点点');
    assert.ok(Math.abs(s2 / s1 - 1.1) < 1e-9, '鼠标一格 1.1 倍');
    // 一路缩到下限再滚：倍率不变。
    const floor = mount(100, 100);
    for (let i = 0; i < 80; i++) wheel(floor.stage, 100);
    const bottom = scaleOf(floor.image);
    wheel(floor.stage, 100);
    assert.equal(scaleOf(floor.image), bottom, '已在下限，再滚也不变');
    assert.equal(bottom, 0.05);
});

test('模式按钮：小图只高亮「适应窗口」；点「实际大小」后切换过去', () => {
    const v = mount(100, 100);
    assert.equal((v.bar.children[0] as FakeNode).classList.contains('is-active'), true);
    assert.equal((v.bar.children[1] as FakeNode).classList.contains('is-active'), false, '以前小图适应后两个按钮同时高亮');
    (v.bar.children[1] as FakeNode).fire('click');
    assert.equal((v.bar.children[0] as FakeNode).classList.contains('is-active'), false);
    assert.equal((v.bar.children[1] as FakeNode).classList.contains('is-active'), true);
    assert.equal(v.info.textContent, '100 × 100   100%');
});

test('图读不出来：提示留在工具条上，之后的缩放不把它抹回尺寸读数', () => {
    const v = mount(1000, 800);
    v.image.fire('error');
    assert.match(v.info.textContent, /读不出来/);
    wheel(v.stage, -100);
    assert.match(v.info.textContent, /读不出来/, '失败后缩放，提示仍在');
    assert.equal(v.stage.classList.contains('is-missing'), true);
});

test('卸载：撤销这张图的副本地址一次、监听全部摘掉、tabUnmount 清空', () => {
    revoked.length = 0;
    const v = mount(1000, 800);
    const before = v.stage.listenerCount() + v.image.listenerCount();
    assert.ok(before > 5, '挂载后有一批监听');
    v.doc.tabUnmount();
    v.doc.tabUnmount && v.doc.tabUnmount();
    assert.deepEqual(revoked, ['blob:mock-1'], 'blob 地址只撤销一次');
    assert.equal(v.stage.listenerCount() + v.image.listenerCount(), 0, '监听全部摘掉');
    assert.equal(v.doc.tabUnmount, null);
});

test('同一张图（同一 token）再开一次只是激活已有标签页，不重复建', () => {
    const docs: any[] = [];
    const view = createBridgeCaptureImageView({
        docs, activateDoc() {}, addDocToFocusedGroup() {}, els: {tabsHost: new FakeNode('div')},
    });
    const spec = {token: 'imgabc123', name: '截图.png', src: 'blob:mock-1', width: 10, height: 10};
    const first = view.openCaptureImageTab(spec);
    const again = view.openCaptureImageTab(spec);
    assert.equal(docs.length, 1);
    assert.equal(again, first);
    assert.equal(first.name, '截图', '标签名去掉了扩展名');
});
