// ai-image-view.test.ts：AI 消息图片局部视图（B34）。
//
// 两条语义最要紧：
//   ① 越界图片的放行闸：已批准读根（会话 / 父会话 / 全局）任一覆盖就放行展示——
//     渲染时机没有轮次上下文，不弹审批；
//   ② 原文件不在原位时用会话附图留档兜底，只兜「读不到」；格式 / 体积问题诚实报错。
//
// DOM 用极简桩；backend.ReadImageAsDataURL 返回受控 Promise。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIImageView} from '../../../src/ai/chat/ai-image-view.ts';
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
