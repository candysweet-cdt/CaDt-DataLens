// ai-image-view.test.ts：AI 消息图片局部视图（B34）。
//
// 两条语义最要紧：
//   ① 越界图片的放行闸：已批准读根（会话 / 父会话 / 全局）任一覆盖就放行展示——
//     渲染时机没有轮次上下文，不弹审批；
//   ② 原文件不在原位时用会话附图留档兜底，只兜「读不到」；格式 / 体积问题诚实报错。
//
// DOM 用极简桩；backend.ReadImageAsDataURL 返回受控 Promise。

import {registerArchiveMedia} from '../../../src/ai/core/ai-archive-media.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createAIImageView, parkImagesForRerender, restoreParkedImages} from '../../../src/ai/chat/ai-image-view.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

let DOC = null;

function installDoc() {
    const prev = globalThis.document;
    DOC = {createElement: (tag) => makeEl(tag)};
    globalThis.document = DOC;
    return () => { globalThis.document = prev; };
}

// 桩节点要冒充 HTMLElement（classList / querySelectorAll / imgList 等探针），
// 形状对不上 lib.dom 接口 → 按 any 视图使用
function makeEl(tag: any = 'div'): any {
    const el: any = {
        tagName: tag, className: '', textContent: '', innerHTML: '', src: '', alt: '',
        dataset: {}, attrs: {}, children: [], listeners: {}, classes: new Set(),
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); return node; },
        get childNodes() { return this.children; },
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        click() { for (const fn of this.listeners.click || []) fn(); },
        getAttribute: (name) => el.attrs[name] || null,
        setAttribute: (name, value) => { el.attrs[name] = value; },
        replaceChildren(...nodes) { this.children = nodes; },
    };
    el.classList = {
        add: (name) => el.classes.add(name),
        toggle: (name, on) => { if (on) el.classes.add(name); else el.classes.delete(name); },
        has: (name) => el.classes.has(name),
    };
    el.querySelectorAll = () => (el.imgList || []);
    return el;
}

function makeEnv(over: any = {}) {
    const calls = {zoom: [], preview: [], reads: [], errors: []};
    const promises = over.readResults || [];
    const backend = {
        ReadImageAsDataURL: over.noBackend ? undefined : (abs) => {
            calls.reads.push(abs);
            const next = promises.shift();
            if (next === undefined) return Promise.resolve('data:image/png;base64,x');
            if (next instanceof Error) return Promise.reject(next);
            return Promise.resolve(next);
        },
    };
    const current = over.current === undefined ? {id: 's1', messages: [], archived: []} : over.current;
    const deps = {
        backend,
        resolvePath: (value, session) => {
            if (over.resolveThrows && over.outOfWorkspace) {
                const err: any = new Error('路径超出工作区范围：' + value);
                err.outOfWorkspace = true;
                throw err;
            }
            if (over.resolveThrows) throw new Error('普通解析错误');
            return over.resolved || ('D:/ws/' + value);
        },
        sessions: {
            current: () => current,
            byId: (id) => (over.byId || {})[id] || null,
        },
        readRootCovers: (roots, raw) => over.covered === true,
        readRootsOf: (s) => (s && s.readRoots) || null,
        approvedReadRoots: () => over.approved || null,
        openMarkdownImage: (img) => calls.zoom.push(img),
        showPreview: (image) => calls.preview.push(image),
    };
    // 假 deps：桩函数签名宽松（可省参 / 任意返回），对不上 src 的 deps 接口
    return {mod: createAIImageView(deps as any), calls, deps};
}

function imgEl(attrs) {
    const el = makeEl('img');
    Object.assign(el.attrs, attrs || {});
    el.imgList = [el];
    return el;
}

test('resolve：data/blob/http 引用直接跳过（后端只读本地文件）', () => {
    const scope = makeEl();
    scope.imgList = [imgEl({src: 'data:image/png;base64,x'}), imgEl({src: 'https://a.com/b.png'}), imgEl({src: 'blob:x'})];
    const {mod, calls} = makeEnv();
    mod.resolve(scope);
    assert.deepEqual(calls.reads, [], '三种协议都不走后端读取');
});

test('resolve：本地图片读成功后写 src 与文件名，并挂点击放大', () => {
    const img = imgEl({'data-ai-src': 'shot.png'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod, calls} = makeEnv({resolved: 'D:/ws/shot.png'});
    mod.resolve(scope);
    img.listeners.click[0]();
    assert.deepEqual(calls.zoom, [img]);
    return Promise.resolve().then(() => {
        assert.deepEqual(calls.reads, ['D:/ws/shot.png']);
        assert.equal(img.src, 'data:image/png;base64,x');
        assert.equal(img.dataset.aiLocalName, 'shot.png');
        assert.equal(img.className, '', '成功不标 broken');
    });
});

test('resolve：越界且没有已批准读根覆盖 → 标 broken 并给原因', () => {
    const img = imgEl({'data-ai-src': 'C:/outside/x.png'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod, calls} = makeEnv({resolveThrows: true, outOfWorkspace: true, covered: false});
    mod.resolve(scope);
    return Promise.resolve().then(() => {
        assert.deepEqual(calls.reads, [], '越界不放行就不读');
        assert.equal(img.classes.has('ai-img-broken'), true);
        assert.match(img.dataset.tip, /图片无法加载：路径超出工作区范围/);
    });
});

test('resolve：越界但父会话的已批准读根覆盖 → 归一化后照读（渲染时机不弹审批）', () => {
    const img = imgEl({'data-ai-src': 'C:/outside/x.png'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod, calls} = makeEnv({
        resolveThrows: true, outOfWorkspace: true, covered: true,
        current: {id: 's1', parentSessionId: 'p1', messages: [], archived: []},
        byId: {p1: {id: 'p1', readRoots: ['C:/outside']}},
    });
    mod.resolve(scope);
    return Promise.resolve().then(() => {
        assert.deepEqual(calls.reads, ['C:/outside/x.png'], '归一化路径交给后端');
        assert.equal(img.classes.has('ai-img-broken'), false);
    });
});

test('resolve：读取失败但会话附图留档兜底（同 ref 命中）', async () => {
    const img = imgEl({'data-ai-src': 'shot.png'});
    const scope = makeEl();
    scope.imgList = [img];
    // findAttached 是真实 import 的 aiFindAttachedImageByRef：构造会话附图让它命中
    const {mod} = makeEnv({
        readResults: [new Error('io')],
        current: {id: 's1', messages: [{images: [{name: 'shot.png', data: 'img-data'}]}], archived: []},
    });
    mod.resolve(scope);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.match(img.src, /img-data/, '显示的是会话附图留档（aiImageSrc 包装 data URL）');
});

test('resolve：读取失败且没有附图留档 → broken + 原因', async () => {
    const img = imgEl({'data-ai-src': 'shot.png'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod} = makeEnv({readResults: [new Error('io')], current: {id: 's1', messages: [], archived: []}});
    mod.resolve(scope);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(img.classes.has('ai-img-broken'), true);
    assert.match(img.dataset.tip, /图片无法加载：D:\/ws\/shot.png/);
});

test('resolve：后端返回空 url（格式不支持或超 30MB）诚实报错，不用附图兜底', async () => {
    const img = imgEl({'data-ai-src': 'big.bmp'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod} = makeEnv({readResults: [null], current: {id: 's1', messages: [], archived: []}});
    mod.resolve(scope);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(img.classes.has('ai-img-broken'), true);
    assert.match(img.dataset.tip, /格式不支持或超过 30MB/);
});

test('resolve：幂等（resolved 标记）与无后端能力时只挂放大钩子', () => {
    const img = imgEl({'data-ai-src': 'a.png'});
    const scope = makeEl();
    scope.imgList = [img];
    const {mod} = makeEnv({noBackend: true});
    mod.resolve(scope);
    assert.equal(typeof img.listeners.click[0], 'function');
    assert.equal(img.dataset.aiResolved, undefined, '没有读取能力就不置 resolved');
    // 再跑一遍：zoomable 已置，不会重复挂监听
    mod.resolve(scope);
    assert.equal(img.listeners.click.length, 1);
});

// ── 重渲染保活（流式整段重建不销毁图片节点） ──────────────────────────────

function parkImg(attrs: Record<string, string> = {}): any {
    const el: any = {
        tagName: 'img', attrs: {...attrs}, dataset: {}, parentNode: null,
        getAttribute(name: string) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
        setAttribute(name: string, value: string) { this.attrs[name] = String(value); },
        removeAttribute(name: string) { delete this.attrs[name]; },
        remove() {
            const parent = this.parentNode;
            if (!parent) return;
            const i = parent.children.indexOf(this);
            if (i >= 0) parent.children.splice(i, 1);
            this.parentNode = null;
        },
        replaceWith(other: any) {
            const parent = this.parentNode;
            if (!parent) return;
            const i = parent.children.indexOf(this);
            if (i >= 0) parent.children[i] = other;
            other.parentNode = parent;
            this.parentNode = null;
        },
    };
    return el;
}

function parkRoot(children: any[] = []): any {
    const root: any = {
        children,
        querySelectorAll(sel: string) {
            return sel === 'img' ? this.children.filter((c: any) => c.tagName === 'img') : [];
        },
    };
    for (const child of children) child.parentNode = root;
    return root;
}

test('parkImagesForRerender：摘出全部 <img>，源键优先 data-ai-src（解析前后稳定）、回退 src', () => {
    const local = parkImg({'data-ai-src': 'a.png', src: 'data:image/png;base64,A'});
    const remote = parkImg({src: 'https://x/b.png'});
    const keyless = parkImg({});
    const root = parkRoot([local, remote, keyless]);
    const parked = parkImagesForRerender(root);
    assert.deepEqual(parked.map(p => p.key), ['a.png', 'https://x/b.png']);
    assert.equal(parked[0].node, local, '保留原节点引用');
    assert.equal(parked[1].node, remote);
    assert.deepEqual(root.children, [keyless], '带源键的摘出，取不到键的节点不参与保活');
});

test('restoreParkedImages：按源键移植原节点（保留 src / 已解析标记），alt 以当前帧为准', () => {
    const kept = parkImg({'data-ai-src': 'a.png', alt: '旧'});
    kept.src = 'data:image/png;base64,A';
    kept.dataset.aiResolved = '1';
    const slot = parkImg({'data-ai-src': 'a.png', alt: '新'});
    const other = parkImg({'data-ai-src': 'z.png'});
    const root = parkRoot([slot, other]);
    const moved = restoreParkedImages([{node: kept, key: 'a.png'}], root);
    assert.equal(moved, 1);
    assert.equal(root.children[0], kept, '新槽位换回原节点：加载状态与点击监听随节点保留，不重发后端读取');
    assert.equal(kept.src, 'data:image/png;base64,A');
    assert.equal(kept.dataset.aiResolved, '1');
    assert.equal(kept.getAttribute('alt'), '新', 'alt 跟随当前帧的 markdown 原文');
    assert.equal(root.children[1], other, '没配对上的新槽位原样留下，交给 resolveAIImages');
});

test('restoreParkedImages：同源多张按文档序配对，无槽位的旧节点淘汰', () => {
    const first = parkImg({src: 'https://x/same.png'});
    const second = parkImg({src: 'https://x/same.png'});
    const slot = parkImg({src: 'https://x/same.png'});
    const root = parkRoot([slot]);
    const moved = restoreParkedImages([{node: first, key: 'https://x/same.png'}, {node: second, key: 'https://x/same.png'}], root);
    assert.equal(moved, 1);
    assert.equal(root.children[0], first, '按序取第一张');
    assert.equal(restoreParkedImages(null, root), 0, '空列表安全返回');
});

test('流式重建保活接线：主消息区与子代理视图都在 innerHTML 前后 park / restore 图片，且早于 resolveAIImages', () => {
    const cards = stripTypes(readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8'));
    const update = cards.slice(cards.indexOf('function updateAssistantElement'));
    const parkAt = update.indexOf('parkImagesForRerender(md)');
    const htmlAt = update.indexOf('md.innerHTML = ctx.ui.renderMarkdown(content');
    const restoreAt = update.indexOf('restoreParkedImages(parkedImages, md)');
    const resolveAt = update.indexOf('resolveAIImages(md)');
    assert.ok(parkAt > 0 && parkAt < htmlAt, '整段重写前先摘出图片节点');
    assert.ok(restoreAt > htmlAt && restoreAt < resolveAt,
        '移植必须早于 resolveAIImages（已解析节点带 aiResolved，解析器会跳过它）');
    const agent = stripTypes(readFileSync(new URL('../../../src/ai/agent/ai-agent-view.ts', import.meta.url), 'utf8'));
    const paint = agent.slice(agent.indexOf('function paintAgentMarkdown'));
    const paintPark = paint.indexOf('parkImagesForRerender(node)');
    const paintHtml = paint.indexOf('renderMarkdown(text');
    const paintRestore = paint.indexOf('restoreParkedImages(parkedImages, node)');
    const paintEnhance = paint.indexOf('enhanceAnswerBody(node');
    assert.ok(paintPark > 0 && paintPark < paintHtml, '子代理视图同样先摘后写');
    assert.ok(paintRestore > paintHtml && paintRestore < paintEnhance, '写完先移植再跑正文增强链');
    const chat = stripTypes(readFileSync(new URL('../../../src/ai/compose/chat-factory.ts', import.meta.url), 'utf8'));
    const think = chat.slice(chat.indexOf('function renderThinkBody'));
    const thinkPark = think.indexOf('parkImagesForRerender(body)');
    const thinkHtml = think.indexOf('body.innerHTML = ports.ui.renderMarkdown');
    const thinkRestore = think.indexOf('restoreParkedImages(parkedImages, body)');
    const thinkResolve = think.indexOf('ports.ui.resolveAIImages(body)');
    assert.ok(thinkPark > 0 && thinkPark < thinkHtml, '思考链同样先摘后写');
    assert.ok(thinkRestore > thinkHtml && thinkRestore < thinkResolve, '思考链写完先移植再解析图片');
});

// ── strip ──────────────────────────────────────────────────────────────────

test('strip：附图缩略条；已归档无 data 的槽位显示「图片已归档」占位', () => {
    const restore = installDoc();
    try {
    const {mod, calls} = makeEnv({});
    const images = [
        {name: 'a.png', data: 'AAA'},
        {name: 'b.png', logFile: 'log', data: null},
        {name: 'c.png', data: null},
        {name: 'd.png', data: 'DDD'},
    ];
    const strip = mod.strip(images, 'ai-img-strip', 'ai-img');
    assert.equal(strip.className, 'ai-img-strip');
    assert.equal(strip.children.length, 3, '无 data 又无 logFile 的槽位跳过');
    assert.match(strip.children[0].src, /AAA/, 'src 经 aiImageSrc 包装为 data URL');
    assert.equal(strip.children[1].textContent, '图片已归档');
    assert.equal(strip.children[1].className, 'ai-user-image-missing');
    strip.children[0].click();
    assert.deepEqual(calls.preview, [images[0]]);
    } finally { restore(); }
});

test('strip：非数组 / 空数组 / 全空槽位返回 null（调用方不挂空条）', () => {
    const restore = installDoc();
    try {
    const {mod} = makeEnv({});
    assert.equal(mod.strip(null, 'a', 'b'), null);
    assert.equal(mod.strip([], 'a', 'b'), null);
    assert.equal(mod.strip([{data: null}], 'a', 'b'), null);
    } finally { restore(); }
});

// ── 接线守卫（B34）─────────────────────────────────────────────────────────

test('B34 接线：面板只留装配与转发，两个实现都在模块里', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    const content = stripTypes(readFileSync(new URL('../../../src/ai/chat/ai-message-content.ts', import.meta.url), 'utf8'));
    assert.match(panel, /createAIMessageContent\(\{/);
    assert.match(content, /createAIImageView\(\{/);
    assert.doesNotMatch(panel + content, /function resolveAIImages|function buildImageStrip/);
    assert.match(panel, /resolveAIImages: \(root\) => resolveAIImages\(root\)/, '只许转发');
    assert.match(content, /resolveAIImages: imageViews\.resolve/);
    assert.match(content, /const buildImageStrip = imageViews\.strip/);
    // 会话和批准读根必须从面板接入，读根判定只交由图片模块。
    assert.match(panel, /readRootsOf, approvedReadRoots: \(\) => config\.approvedReadRoots/);
    assert.match(content, /\.\.\.images, resolvePath: files\.aiResolveScopePath, readRootCovers: \(roots, raw\) => readRootCoversAny\(roots[\s\S]{0,45}, raw\)/);
    assert.match(content, /openMarkdownImage: img => openMarkdownImage/);
    assert.match(content, /showPreview: item => showImagePreview/);
});

test('归档缩略图进入视口再读，首次失败后点击重试并预览', async () => {
    const restore = installDoc();
    const old = globalThis.IntersectionObserver;
    let enter: () => void;
    globalThis.IntersectionObserver = class {
        constructor(callback) { enter = () => callback([{isIntersecting:true}]); }
        observe() {}
        disconnect() {}
    } as any;
    try {
        const {mod, calls} = makeEnv({});
        const image = {name:'shot', mime:'image/png', data:''};
        let reads = 0;
        registerArchiveMedia(image, async () => { if (++reads === 2) image.data = 'YQ=='; });
        const img = mod.strip([image], 'strip', 'image').children[0];
        assert.equal(reads, 0);
        enter!();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(reads, 1);
        assert.match(img.alt, /重试/);
        await img.listeners.click[0]();
        assert.equal(img.src, 'data:image/png;base64,YQ==');
        assert.deepEqual(calls.preview, [image]);
    } finally {
        globalThis.IntersectionObserver = old;
        restore();
    }
});
