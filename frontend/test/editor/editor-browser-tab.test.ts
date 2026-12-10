// 内嵌浏览器标签页：浮层显隐判定与冻结帧。
// 用最小 DOM 桩跑纯逻辑；真实 WebView2 / Shadow DOM 由浏览器冒烟覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {browserRectsOverlap, createEditorBrowserTab} from '../../src/editor/views/editor-browser-tab.ts';

// 桩注入通道：document/window 只实现被测路径用到的最小成员（fakeDom/fakeEl），
// 没有完整 lib.dom 接口，故经 any 别名写入 globalThis（测试结束按原值还原），
// 避免每处 globalThis.document = … 都要写一次类型转换。
const g: any = globalThis;

const SURFACE = rect(200, 60, 700, 600);

function rect(left, top, right, bottom) {
    return {left, top, right, bottom, width: right - left, height: bottom - top};
}

// fakeEl：鸭子类型 DOM 元素桩（测试会就地补 classList/parentElement/closest 等成员），返回 any。
function fakeEl(r, style = {}): any {
    return {
        isConnected: true,
        className: '',
        style: {...style},
        children: [],
        parentNode: null,
        getClientRects: () => (r && r.width > 0 && r.height > 0 ? [r] : []),
        getBoundingClientRect: () => r,
        contains: () => false,
        closest: () => null,
        appendChild(node) {
            this.children.push(node);
            node.parentNode = this;
            node.isConnected = true;
            return node;
        },
        removeChild(node) {
            this.children = this.children.filter((child) => child !== node);
            node.parentNode = null;
        },
        remove() {
            if (this.parentNode) this.parentNode.removeChild(this);
        },
    };
}

// popups: [{selector, rect, style}]；stacking(x,y) 返回命中测试的元素栈
function fakeDom({popups = [], stacking = null, splitVisible = false} = {}) {
    const surface = fakeEl(SURFACE);
    return {
        surface,
        querySelectorAll: (sel) => popups.filter((p) => p.selector === sel).map((p) => {
            const el = fakeEl(p.rect, p.style);
            return el;
        }),
        getElementById: (id) => (id === 'split-mask'
            ? {style: {display: splitVisible ? 'block' : 'none'}}
            : null),
        elementsFromPoint: () => (stacking ? stacking() : [surface]),
        createElement: () => fakeEl(null),
    };
}

function moduleFor(doc, overrides = {}) {
    const deps = {
        file: doc,
        docs: [doc],
        backend: {},
        flash: () => {},
        ctxMenu: null,
        copyText: () => {},
        openBrowserTab: () => {},
        openNameDialog: () => {},
        renderTabs: () => {},
        setFilename: () => {},
        updateWindowTitle: () => {},
        els: {tabsHost: {appendChild: () => {}}},
        ...overrides,
    };
    return createEditorBrowserTab(deps);
}

// ---- 相交判定（纯函数） ----

test('browserRectsOverlap：真正相交才算遮挡，边缘相切/1px 压边不算', () => {
    assert.equal(browserRectsOverlap(rect(300, 100, 400, 200), SURFACE), true);
    assert.equal(browserRectsOverlap(rect(720, 100, 900, 300), SURFACE), false);
    assert.equal(browserRectsOverlap(rect(700, 100, 900, 300), SURFACE), false); // 刚好贴右边界
    assert.equal(browserRectsOverlap(rect(699, 100, 900, 300), SURFACE), false); // 只压进 1px
    assert.equal(browserRectsOverlap(rect(690, 100, 900, 300), SURFACE), true);  // 压进 10px
    assert.equal(browserRectsOverlap(null, SURFACE), false);
    assert.equal(browserRectsOverlap(rect(300, 100, 400, 200), SURFACE, 0), true);
});

// ---- browserVisibleFor：只隐藏确实压住网页区域的浮层 ----

function visibleFor(popups, extra = {}) {
    const dom = fakeDom({popups, ...extra});
    const doc: any = {id: 'b1', browser: true, browserEl: dom.surface};
    const mod = moduleFor(doc);
    return mod.browserVisibleFor(doc, SURFACE, dom);
}

test('页面上没有任何浮层：网页保持可见', () => {
    assert.equal(visibleFor([]), true);
});

test('AI 面板里的菜单（在网页区域右侧、完全不相交）不再让网页变空白', () => {
    const popups = [{selector: '.ctx-menu:not(.hidden)', rect: rect(720, 300, 900, 520)}];
    assert.equal(visibleFor(popups), true);
});

test('菜单压进网页区域：仍需隐藏原生控件，否则菜单被盖住', () => {
    const popups = [{selector: '.ctx-menu:not(.hidden)', rect: rect(600, 300, 848, 520)}];
    assert.equal(visibleFor(popups), false);
});

test('子菜单也算：querySelectorAll 的全部节点都检查，不能只看第一个', () => {
    const popups = [
        {selector: '.ctx-menu:not(.hidden)', rect: rect(720, 300, 900, 520)}, // 主菜单在右侧
        {selector: '.ctx-menu:not(.hidden)', rect: rect(450, 300, 698, 480)}, // 子菜单往左展开
    ];
    assert.equal(visibleFor(popups), false);
});

test('全屏遮罩 / 全屏 AI 面板：矩形与网页区域相交，隐藏', () => {
    const full = rect(0, 0, 1280, 800);
    assert.equal(visibleFor([{selector: '#dialog-mask:not(.hidden)', rect: full}]), false);
    assert.equal(visibleFor([{selector: '#ai-panel.ai-fullscreen:not(.hidden)', rect: full}]), false);
});

test('display:none 的浮层（零矩形）不算遮挡', () => {
    assert.equal(visibleFor([{selector: '.ctx-menu:not(.hidden)', rect: rect(0, 0, 0, 0)}]), true);
});

test('visibility:hidden 的残留元素（ai-model-picker 关闭态）不算遮挡', () => {
    // 关闭时元素留在 DOM、矩形非零，靠 inline visibility:hidden 隐藏——必须过滤，
    // 否则模型选择器开过一次后网页就永远被误判成遮挡
    const popups = [{selector: '.ai-model-picker', rect: rect(300, 100, 500, 300), style: {visibility: 'hidden'}}];
    assert.equal(visibleFor(popups), true);
});

test('全量排查补入的 fixed 浮层：相交即隐藏、不相交不误伤', () => {
    const over = rect(300, 100, 500, 300);   // 压住网页区域
    const right = rect(720, 300, 900, 520);  // 右侧 AI 面板范围内，不相交
    const sels = [
        '.ai-model-picker',
        '.ai-model-list-pop',
        '.ai-turn-usage',
        '.enc-popover:not(.hidden)',
        '.ai-dialog.ai-dialog-top:not(.hidden)',
    ];
    for (const sel of sels) {
        assert.equal(visibleFor([{selector: sel, rect: over}]), false, `${sel} 相交时应隐藏`);
        assert.equal(visibleFor([{selector: sel, rect: right}]), true, `${sel} 不相交时不应隐藏`);
    }
});

test('菜单条下拉面板单独判定：父级 .menu 不相交但下拉面板压住网页也要隐藏', () => {
    // .menu.open 的矩形只是顶部按钮，不相交；.dropdown 是 absolute、往下展开压住网页
    const popups = [
        {selector: '#menubar .menu.open', rect: rect(240, 40, 340, 60)},
        {selector: '#menubar .menu > .dropdown:not(.hidden)', rect: rect(240, 65, 500, 400)},
    ];
    assert.equal(visibleFor(popups), false);
    // 下拉没展开（hidden）时：即使 .menu.open 也不影响网页
    assert.equal(visibleFor([{selector: '#menubar .menu.open', rect: rect(240, 40, 340, 60)}]), true);
});

test('分栏拖拽遮罩单独判定：显示时隐藏', () => {
    assert.equal(visibleFor([], {splitVisible: true}), false);
});

test('未列入选择器表的浮层由命中测试兜底；右下角 toast 不算', () => {
    const outside = fakeEl(rect(300, 200, 400, 300));
    assert.equal(visibleFor([], {stacking: () => [outside]}), false);
    const toast = fakeEl(rect(300, 200, 400, 300));
    toast.closest = (sel) => (sel === '#app-toasts' ? {} : null);
    assert.equal(visibleFor([], {stacking: () => [toast]}), true);
});

test('浏览器标签不是当前文件：一律隐藏', () => {
    const doc: any = {id: 'b1', browser: true, browserEl: fakeEl(SURFACE)};
    const other: any = {id: 'b2'};
    const mod = moduleFor(doc, {file: other});
    assert.equal(mod.browserVisibleFor(doc, SURFACE, fakeDom()), false);
});

// ---- syncBrowserTab：冻结帧显隐与非重叠浮层自愈 ----

async function nextTick() {
    await new Promise((resolve) => setTimeout(resolve, 10));
}

test('同步链路：不相交菜单不隐藏控件；相交浮层隐藏并显示定格帧；关闭后恢复', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const popups = [];
        const dom = fakeDom({popups});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const surface = dom.surface;
        const doc: any = {id: 'b1', browser: true, browserEl: surface, browserUrl: 'file:///report.html'};
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(['bounds', ...args]); },
            BrowserSetVisible: async (id, v) => { calls.push(['visible', id, v]); },
            BrowserEnsureZ: async () => { calls.push(['z']); },
            BrowserSnapshot: async () => { calls.push(['snapshot']); return 'AAAA'; },
        };
        const mod = moduleFor(doc, {backend});

        // ① 首次同步：SetBounds + 抓一帧备好定格图
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.some((c) => c[0] === 'bounds'), true);
        await doc.browserSnapshotPending;
        assert.equal(doc.browserSnapshot.url, 'file:///report.html');

        // ② 右侧 AI 面板弹出菜单（不相交）：控件保持可见
        popups.push({selector: '.ctx-menu:not(.hidden)', rect: rect(720, 300, 900, 520)});
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.some((c) => c[0] === 'visible' && c[2] === false), false);
        assert.equal(doc.browserApplied.visible, true);
        assert.equal(doc.browserSnapshotEl || null, null);

        // ③ 菜单展开到网页区域（相交）：隐藏控件，但定格帧仍在
        popups[0].rect = rect(600, 300, 848, 520);
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.some((c) => c[0] === 'visible' && c[2] === false), true);
        assert.equal(doc.browserApplied.visible, false);
        assert.ok(doc.browserSnapshotEl, '相交浮层期间应显示定格帧');
        assert.equal(doc.browserSnapshotEl.src, 'data:image/png;base64,AAAA');

        // ④ 浮层关闭：重新 SetBounds 并撤掉定格帧
        dom.querySelectorAll = () => [];
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(doc.browserApplied.visible, true);
        assert.equal(doc.browserSnapshotEl || null, null);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('syncAllBrowserTabs：多个浏览器标签各自同步，互不被全局锁吞掉', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        // 共用 dom.surface 作为 browserEl：命中测试桩 elementsFromPoint 返回的就是它，
        // 否则会被 browserHasUnknownOverlay 误判成「有浮层遮挡」而一律不显示。
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://b.com'};
        const backend = {
            BrowserSetBounds: async (id) => { calls.push(['bounds', id]); },
            BrowserSetVisible: async (id, v) => { calls.push(['visible', id, v]); },
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
        };
        // file 指向 A：B 是非活动标签，应被判定隐藏
        const mod = moduleFor(docA, {file: docA, docs: [docA, docB], backend});
        mod.syncAllBrowserTabs();
        await nextTick();
        assert.ok(calls.some((c) => c[0] === 'bounds' && c[1] === 'a'), '活动标签 A 应摆位/显示');
        assert.ok(calls.some((c) => c[0] === 'visible' && c[1] === 'b' && c[2] === false),
            '非活动标签 B 必须收到隐藏，不能被另一个标签的同步吞掉');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('syncAllBrowserTabs：非活动浏览器标签被隐藏后，切回活动态能恢复显示', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        // 共用 dom.surface 作为 browserEl：命中测试桩 elementsFromPoint 返回的就是它，
        // 否则会被 browserHasUnknownOverlay 误判成「有浮层遮挡」而一律不显示。
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://b.com'};
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
        };
        // 直接构造 deps（不走 moduleFor 的展开复制）：file 必须是 getter 活引用，
        // 与 main.js 的 `get file() { return file; }` 一致——activateDoc 切换的是
        // 宿主变量，模块内部经 deps.file 读到的应是新值。
        let currentFile = docA;
        const deps = {
            get file() { return currentFile; },
            docs: [docA, docB],
            backend,
            flash: () => {}, ctxMenu: null, copyText: () => {}, openBrowserTab: () => {},
            openNameDialog: () => {}, renderTabs: () => {}, setFilename: () => {},
            updateWindowTitle: () => {}, els: {tabsHost: {appendChild: () => {}}},
        };
        const mod = createEditorBrowserTab(deps);
        // 第一阶段：A 活动，B 隐藏
        mod.syncAllBrowserTabs();
        await nextTick();
        assert.equal(docB.browserApplied.visible, false, 'B 初始应隐藏');
        // 第二阶段：切到 B（模拟 activateDoc 改了宿主 file 变量）
        currentFile = docB;
        mod.syncAllBrowserTabs();
        await nextTick();
        assert.equal(docB.browserApplied.visible, true, '切回 B 后应重新摆位显示');
        assert.equal(docA.browserApplied.visible, false, 'A 变为非活动应被隐藏');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// 后端报「需要重新摆位」（Go 侧控件还停在停靠态）：作废缓存，下一轮重新挂载。
// 不纠正的话前端永远走「状态没变」分支，网页区一直空白，只能靠用户手动改尺寸。
test('z 序自检报「需要重新摆位」：作废摆位缓存，下一轮同步重新挂载', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const doc: any = {id: 'b1', browser: true, browserEl: dom.surface, browserUrl: 'https://x.com'};
        let failSelfCheck = true;
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(['bounds', ...args]); },
            BrowserSetVisible: async () => {},
            BrowserEnsureZ: async () => {
                calls.push(['z']);
                if (failSelfCheck) throw new Error('浏览器控件不在内容区，需要重新摆位');
            },
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});

        // ① 首次同步：挂载
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.filter((c) => c[0] === 'bounds').length, 1);

        // ② 尺寸没变：只做自检，不再重复 SetBounds；自检报错 → 缓存作废
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.filter((c) => c[0] === 'bounds').length, 1);
        assert.equal(doc.browserApplied, null, '自检报错后必须作废摆位缓存');

        // ③ 下一轮：重新挂载（用当前矩形，而不是等用户手动改尺寸）
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.filter((c) => c[0] === 'bounds').length, 2);

        // ④ 自检恢复正常：回到「状态没变」分支，不再重复跨进程摆位
        failSelfCheck = false;
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.filter((c) => c[0] === 'bounds').length, 2);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// ---- 固定视口：contain 等比缩放，不再把控件铺出标签页区域 ----

// 动态 surface 桩：矩形跟随内联宽高（模拟真实布局：fixed 尺寸 + margin:auto 居中）
function fakeSurfaceIn(viewRect, toolbarH) {
    const el = fakeEl(null);
    el.classList = {add() {}, remove() {}};
    el.parentElement = {
        isConnected: true,
        getBoundingClientRect: () => viewRect,
        querySelector: (sel) => (sel === '.browser-toolbar'
            ? {getBoundingClientRect: () => rect(0, 0, viewRect.width, toolbarH)}
            : null),
    };
    el.getBoundingClientRect = () => {
        const availW = viewRect.width;
        const availH = viewRect.height - toolbarH;
        const w = el.style.width ? parseFloat(el.style.width) : availW;
        const h = el.style.height ? parseFloat(el.style.height) : availH;
        const left = (availW - w) / 2;
        const top = toolbarH + (availH - h) / 2;
        return rect(left, top, left + w, top + h);
    };
    el.getClientRects = () => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? [r] : [];
    };
    return el;
}

test('固定视口 1280×720 放进 900×564 区域：contain 缩放到 900×506，逻辑视口原样上报', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        g.document = fakeDom({popups: []});
        g.window = {devicePixelRatio: 1};
        const surface = fakeSurfaceIn(rect(0, 0, 900, 600), 36);
        g.document.elementsFromPoint = () => [surface];
        const doc: any = {id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com', browserViewport: {mode: 'fit'}};
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(args); },
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        mod.setBrowserViewport(doc, {mode: 'fixed', width: 1280, height: 720});
        await nextTick();
        assert.equal(calls.length, 1, '切换预设后恰好一次 SetBounds');
        const [id, x, y, w, h, vpW, vpH] = calls[0];
        assert.equal(id, 'b1');
        assert.equal(w, 900);
        assert.equal(h, 506); // round(720 * min(900/1280, 564/720))
        assert.equal(vpW, 1280, '逻辑视口原样交给后端，由后端按缩放设页面视口');
        assert.equal(vpH, 720);
        assert.ok(x >= 0 && y >= 36 && y + h <= 600, '控件矩形不得越出网页区域盖住工具栏/外部界面');
        assert.equal(doc.browserApplied.vpW, 1280, '逻辑视口纳入已应用缓存');
        assert.equal(doc.browserApplied.vpH, 720);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('自适应模式：上报 0 视口（页面随控件尺寸走），物理尺寸按 dpr 换算', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        g.document = fakeDom({popups: []});
        g.window = {devicePixelRatio: 1.25};
        const surface = fakeSurfaceIn(rect(0, 0, 800, 600), 40);
        g.document.elementsFromPoint = () => [surface];
        const doc: any = {id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com', browserViewport: {mode: 'fixed', width: 4000, height: 3000}};
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(args); },
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        mod.setBrowserViewport(doc, {mode: 'fit'});
        await nextTick();
        const [, , , w, h, vpW, vpH] = calls[0];
        assert.equal(w, 1000); // 800css * 1.25
        assert.equal(h, 700);
        assert.equal(vpW, 0);
        assert.equal(vpH, 0);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('预览缩放：档位只缩画面不改逻辑视口，超过「放得下」按实际比例显示', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        g.document = fakeDom({popups: []});
        g.window = {devicePixelRatio: 1};
        const surface = fakeSurfaceIn(rect(0, 0, 900, 600), 36);
        g.document.elementsFromPoint = () => [surface];
        const doc: any = {id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com', browserViewport: {mode: 'fit'}};
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(args); },
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        // 进入固定视口：默认「适应窗口」，900×506
        mod.setBrowserViewport(doc, {mode: 'fixed', width: 1280, height: 720});
        await nextTick();
        assert.equal(mod.browserViewportLabel(doc), '1280×720 · 适应');

        // 50%：画面减半，逻辑视口不变，按钮按真实比例显示
        mod.setBrowserZoom(doc, 50);
        await nextTick();
        const last = calls[calls.length - 1];
        assert.equal(last[3], 640, '50% 时可视宽 = 1280 × 0.5');
        assert.equal(last[4], 360);
        assert.equal(last[5], 1280, '缩放不改变页面逻辑视口');
        assert.equal(mod.browserViewportLabel(doc), '1280×720 · 50%');

        // 100% 超出容器：按 contain 兜底到 70%，按钮显示真实比例而不是「100%」
        mod.setBrowserZoom(doc, 100);
        await nextTick();
        assert.equal(mod.browserViewportLabel(doc), '1280×720 · 70%');

        // 回自适应：缩放档位不再参与显示
        mod.setBrowserViewport(doc, {mode: 'fit'});
        await nextTick();
        assert.equal(mod.browserViewportLabel(doc), '自适应');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// ---- 菜单弹出前预隐藏原生控件（消除闪一帧）----

test('hideBrowserBeforeMenu：可见控件先发隐藏并等完成，期间 browserMenuOpening 堵住轮询 Show', async () => {
    const prevWindow = g.window;
    g.window = {devicePixelRatio: 1};
    try {
        const calls = [];
        let resolveHide;
        const doc: any = {
            id: 'b1', browser: true, browserEl: fakeEl(SURFACE), browserUrl: 'https://example.com',
            browserApplied: {visible: true, x: 1, y: 2, w: 3, h: 4, scale: 1},
        };
        const backend = {
            BrowserSetBounds: async (...a) => { calls.push(['bounds', ...a]); },
            BrowserSetVisible: (id, v) => { calls.push(['visible', id, v]); return new Promise((r) => { resolveHide = r; }); },
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});

        const pending = mod.hideBrowserBeforeMenu(doc);
        assert.equal(doc.browserMenuOpening, true, '等待期间必须堵住轮询');
        assert.deepEqual(calls[0], ['visible', 'b1', false], '立即发隐藏请求');
        assert.equal(doc.browserApplied, null, '作废可见缓存，避免状态卡死');

        // 等待期间轮询进来：browserMenuOpening 让它按不可见处理，不会 Show
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(calls.some((c) => c[0] === 'bounds'), false, '菜单弹出前不得重新摆位/显示控件');

        resolveHide();
        await pending;
        mod.afterBrowserMenuOpen(doc);
        assert.equal(doc.browserMenuOpening, false, '菜单进 DOM 后放行');
        await nextTick(); // 等 afterBrowserMenuOpen 触发的 syncBrowserTab 异步回调跑完
    } finally {
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('hideBrowserBeforeMenu：控件已隐藏时不重复发隐藏请求', async () => {
    const calls = [];
    const doc: any = {
        id: 'b1', browser: true, browserEl: fakeEl(SURFACE), browserUrl: 'https://example.com',
        browserApplied: {visible: false},
    };
    const backend = {
        BrowserSetVisible: (id, v) => { calls.push(['visible', id, v]); return Promise.resolve(); },
    };
    const mod = moduleFor(doc, {backend});
    await mod.hideBrowserBeforeMenu(doc);
    assert.equal(calls.length, 0, '已隐藏就不必再跨进程调用');
    assert.equal(doc.browserMenuOpening, true);
});

test('createBrowserView：工具栏按钮写入 data-tip（全局 tooltip，非原生 title）', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const mkEl = () => ({
            className: '', dataset: {}, style: {}, children: [],
            classList: {add() {}, remove() {}, toggle() {}},
            appendChild(n) { this.children.push(n); n.parentNode = this; return n; },
            append(...ns) { for (const n of ns) { this.children.push(n); n.parentNode = this; } },
            addEventListener() {},
            getBoundingClientRect: () => rect(0, 0, 800, 600),
            getClientRects: () => [rect(0, 0, 800, 600)],
            isConnected: true,
        });
        g.document = {
            createElement: mkEl,
            getElementById: () => ({style: {display: 'none'}}),
            querySelectorAll: () => [],
            elementsFromPoint: () => [],
        };
        g.window = {devicePixelRatio: 1};
        const doc: any = {id: 'b1', browser: true, browserUrl: 'about:blank', browserViewport: {mode: 'fit'}};
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        mod.createBrowserView(doc);
        await nextTick(); // 等末尾 syncBrowserTab 的异步回调跑完，别在测试结束后访问桩
        // 后退/前进走 mkBtn 的 title → data-tip；视口按钮单独写，也一并核对
        assert.equal(doc.browserBackBtn.dataset.tip, '后退');
        assert.equal(doc.browserFwdBtn.dataset.tip, '前进');
        assert.equal(doc.browserViewportBtn.dataset.tip.startsWith('视口尺寸与预览缩放：'), true);
        // 工具栏 tooltip 一律往上弹：下方紧贴 WebView2 原生控件（HWND 盖住 DOM），默认往下会被整块盖住
        assert.equal(doc.browserBackBtn.dataset.tipPlacement, 'top');
        assert.equal(doc.browserFwdBtn.dataset.tipPlacement, 'top');
        assert.equal(doc.browserViewportBtn.dataset.tipPlacement, 'top');
        // 后台刷新开关已收进「更多操作」菜单，不再占工具栏；此处只核对工具栏按钮的 tooltip。
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// ---- 地址栏【AI】会话胶囊 ----

function makePillDom() {
    const mkEl = () => {
        const classes = new Set();
        const el: any = {
            className: '', dataset: {}, style: {}, children: [], listeners: {}, textContent: '',
            classList: {
                add(n) { classes.add(n); },
                remove(n) { classes.delete(n); },
                toggle(n, on) { if (on === undefined ? !classes.has(n) : on) classes.add(n); else classes.delete(n); },
                contains(n) { return classes.has(n); },
            },
            appendChild(n) { this.children.push(n); n.parentNode = this; return n; },
            append(...ns) { for (const n of ns) { this.children.push(n); n.parentNode = this; } },
            addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
            click() { for (const fn of this.listeners.click || []) fn({preventDefault() {}, stopPropagation() {}}); },
            setAttribute() {},
            focus() {},
            getBoundingClientRect: () => rect(0, 0, 800, 600),
            getClientRects: () => [rect(0, 0, 800, 600)],
            isConnected: true,
        };
        return el;
    };
    return {
        document: {
            createElement: mkEl,
            getElementById: () => ({style: {display: 'none'}}),
            querySelectorAll: () => [],
            elementsFromPoint: () => [],
        },
    };
}

async function withPillEnv(fn: () => Promise<void>) {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const dom = makePillDom();
        g.document = dom.document;
        g.window = {devicePixelRatio: 1};
        await fn();
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
}

test('AI 胶囊：AI 创建的标签页显示胶囊，提示带会话标题，点击跳回该会话', async () => {
    await withPillEnv(async () => {
        const focused: string[] = [];
        const doc: any = {
            id: 'b-ai', browser: true, browserUrl: 'https://a.com',
            aiSessionId: 'sess-42', aiSessionTitle: '查资料',
        };
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserStow: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend, focusAISession: (id: string) => { focused.push(id); }});
        mod.createBrowserView(doc);
        await nextTick();

        assert.ok(doc.browserAIPill, '应创建【AI】胶囊');
        assert.equal(doc.browserAIPill.textContent, 'AI');
        assert.equal(doc.browserAIPill.classList.contains('hidden'), false);
        assert.match(doc.browserAIPill.dataset.tip, /查资料/);
        assert.match(doc.browserAIPill.dataset.tip, /点击打开该会话/);
        assert.equal(doc.browserAIPill.dataset.tipPlacement, 'top');

        doc.browserAIPill.click();
        assert.deepEqual(focused, ['sess-42']);
    });
});

test('AI 胶囊：用户自己打开的普通标签页不显示', async () => {
    await withPillEnv(async () => {
        const doc: any = {id: 'b-user', browser: true, browserUrl: 'https://a.com', browserProfile: 'tab-x'};
        const backend = {BrowserSetBounds: async () => {}, BrowserStow: async () => {}, BrowserSnapshot: async () => ''};
        const mod = moduleFor(doc, {backend});
        mod.createBrowserView(doc);
        await nextTick();
        assert.ok(doc.browserAIPill);
        assert.equal(doc.browserAIPill.classList.contains('hidden'), true, '普通标签不显示胶囊');
    });
});

test('AI 胶囊：旧标签页没有 aiSessionId 时从 browserProfile（sess-<id>）回退识别', async () => {
    await withPillEnv(async () => {
        const focused: string[] = [];
        const doc: any = {id: 'b-old', browser: true, browserUrl: 'https://a.com', browserProfile: 'sess-legacy-7'};
        const backend = {BrowserSetBounds: async () => {}, BrowserStow: async () => {}, BrowserSnapshot: async () => ''};
        const mod = moduleFor(doc, {backend, focusAISession: (id: string) => { focused.push(id); }});
        mod.createBrowserView(doc);
        await nextTick();
        assert.equal(doc.browserAIPill.classList.contains('hidden'), false);
        doc.browserAIPill.click();
        assert.deepEqual(focused, ['legacy-7']);
    });
});

test('AI 胶囊：视图创建后才被 AI 接管（adopt）的标签页，下一次同步会把胶囊亮出来', async () => {
    await withPillEnv(async () => {
        const focused: string[] = [];
        const doc: any = {id: 'b-late', browser: true, browserUrl: 'https://a.com', browserProfile: 'tab-x'};
        const backend = {BrowserSetBounds: async () => {}, BrowserStow: async () => {}, BrowserSnapshot: async () => ''};
        const mod = moduleFor(doc, {backend, focusAISession: (id: string) => { focused.push(id); }});
        mod.createBrowserView(doc);
        await nextTick();
        assert.equal(doc.browserAIPill.classList.contains('hidden'), true);

        // adopt_browser_tab 在视图创建之后写入归属
        doc.aiSessionId = 'sess-late';
        doc.aiSessionTitle = '接管会话';
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.equal(doc.browserAIPill.classList.contains('hidden'), false);
        assert.match(doc.browserAIPill.dataset.tip, /接管会话/);
        doc.browserAIPill.click();
        assert.deepEqual(focused, ['sess-late']);
    });
});

// ---- 后台 resize：固定视口必须随停靠一起下发 ----

test('非活动浏览器标签停靠时带上 doc 的固定视口（后台 resize 真正生效）', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {
            id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://b.com',
            browserViewport: {mode: 'fixed', width: 800, height: 600},
        };
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserStow: async (...args) => { calls.push(args); },
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = createEditorBrowserTab({file: docA, docs: [docA, docB], backend});
        mod.syncAllBrowserTabs();
        await nextTick();
        assert.deepEqual(calls.at(-1), ['b', 800, 600], '后台固定视口必须下发，不能只改前端 doc');

        // 切回自适应：下一次停靠要传 0,0（Go 侧清除固定视口）
        docB.browserViewport = {mode: 'fit'};
        docB.browserApplied = null;
        mod.syncBrowserTab(docB);
        await nextTick();
        assert.deepEqual(calls.at(-1), ['b', 0, 0]);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// ---- 后台刷新非活动标签：只刷元信息，不 Show 隐藏控件 ----

test('后台刷新默认关：syncAllBrowserTabs 不调 BrowserState', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://b.com'};
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
            BrowserState: async () => { calls.push(['state']); return {url: 'https://b.com', title: 'B'}; },
        };
        const settings = {browserBgRefresh: false};
        const mod = createEditorBrowserTab({file: docA, docs: [docA, docB], backend, settings});
        mod.syncAllBrowserTabs();
        await nextTick();
        assert.equal(calls.length, 0, '开关关闭时不得跨进程读隐藏标签状态');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('后台刷新开启：非活动标签用 BrowserState 刷新网址/标题，不调 SetVisible(true)', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://old.com'};
        const backend = {
            BrowserSetBounds: async (id) => { calls.push(['bounds', id]); },
            BrowserSetVisible: async (id, v) => { calls.push(['visible', id, v]); },
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
            BrowserState: async (id) => {
                calls.push(['state', id]);
                return {url: 'https://new.com', title: '新标题'};
            },
        };
        const settings = {browserBgRefresh: true};
        const mod = createEditorBrowserTab({
            file: docA, docs: [docA, docB], backend, settings,
            renderTabs: () => {}, setFilename: () => {}, updateWindowTitle: () => {},
        });
        mod.syncAllBrowserTabs();
        await nextTick();
        // B 是非活动标签：应读状态刷新元信息
        assert.ok(calls.some((c) => c[0] === 'state' && c[1] === 'b'), '应读非活动标签 B 的状态');
        assert.equal(docB.browserUrl, 'https://new.com', '网址应更新为最新');
        assert.equal(docB.name, '新标题', '标题应更新为最新');
        // 硬约束：绝不能 Show 隐藏控件——没有任何 SetVisible(true)
        assert.equal(calls.some((c) => c[0] === 'visible' && c[2] === true), false,
            '后台刷新不得 Show 隐藏的 WebView2');
        // 活动标签 A 不需要后台读状态
        assert.equal(calls.some((c) => c[0] === 'state' && c[1] === 'a'), false, '活动标签不需要后台刷新');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('后台刷新失败：静默保留旧元信息与冻结帧，不抛错', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const docA: any = {id: 'a', browser: true, browserEl: dom.surface, browserUrl: 'https://a.com'};
        const docB: any = {id: 'b', browser: true, browserEl: dom.surface, browserUrl: 'https://keep.com'};
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => '',
            BrowserState: async () => { throw new Error('宿主忙'); },
        };
        const settings = {browserBgRefresh: true};
        const mod = createEditorBrowserTab({file: docA, docs: [docA, docB], backend, settings});
        // 不应抛错
        await mod.browserBgRefreshTick(true);
        await nextTick();
        assert.equal(docB.browserUrl, 'https://keep.com', '失败时保留旧网址');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('切回可见时强制抓新帧：从隐藏态恢复的那一帧 force=true', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const snapshots = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const doc: any = {id: 'b1', browser: true, browserEl: dom.surface, browserUrl: 'https://example.com'};
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserEnsureZ: async () => {},
            BrowserSnapshot: async () => { snapshots.push(Date.now()); return 'AAAA'; },
        };
        const mod = moduleFor(doc, {backend});
        // 先隐藏：刚抓过一帧（就在节流周期内），非 force 刷新会被 2s 节流挡住
        doc.browserApplied = {visible: false};
        doc.browserSnapshot = {url: 'https://example.com', src: 'data:image/png;base64,AAAA'};
        doc.browserSnapshotAt = Date.now();
        // 切回可见：SetBounds 成功后应强制刷新（force 绕过 2s 节流）
        mod.syncBrowserTab(doc);
        await nextTick();
        assert.ok(snapshots.length >= 1, '切回可见应强制抓一帧，即使仍在 2s 节流周期内');
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

// ---- 视口形态自愈：doc 与 surface 不一致时，同步前先收敛 ----
// 事故背景：其它入口（后台 AI 改视口 / 视图重建）只更新了 doc 与后端、没碰 DOM，
// 于是 doc 已是「自适应」而 surface 还留着固定视口的类与 1280px 内联宽度——
// 页面继续按 1280 布局，右边被裁、底部多一条横向滚动条，按钮上却写着「自适应」。

// 带真实 classList 的 surface 桩（fakeSurfaceIn 的 classList 是空壳，验不了类名）
function surfaceWithClasses(viewRect, toolbarH) {
    const el = fakeEl(null);
    const classes = new Set();
    el.classList = {
        add(n) { classes.add(n); },
        remove(n) { classes.delete(n); },
        toggle(n, on) { if (on === undefined ? !classes.has(n) : on) classes.add(n); else classes.delete(n); },
        contains(n) { return classes.has(n); },
    };
    el.parentElement = {
        isConnected: true,
        getBoundingClientRect: () => viewRect,
        querySelector: (sel) => (sel === '.browser-toolbar'
            ? {getBoundingClientRect: () => rect(0, 0, viewRect.width, toolbarH)}
            : null),
    };
    el.getBoundingClientRect = () => {
        const availW = viewRect.width;
        const availH = viewRect.height - toolbarH;
        const w = el.style.width ? parseFloat(el.style.width) : availW;
        const h = el.style.height ? parseFloat(el.style.height) : availH;
        const left = (availW - w) / 2;
        const top = toolbarH + (availH - h) / 2;
        return rect(left, top, left + w, top + h);
    };
    el.getClientRects = () => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? [r] : [];
    };
    return el;
}

test('视口自愈：doc 是自适应时清掉 surface 残留的固定视口类与内联宽高，按容器尺寸上报', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const surface = surfaceWithClasses(rect(0, 0, 900, 600), 36);
        dom.elementsFromPoint = () => [surface];
        // 残留态：类 + 1280×800 内联尺寸（旧固定视口留下的），doc 却说自适应
        surface.classList.add('browser-surface-fixed');
        surface.style.width = '1280px';
        surface.style.height = '800px';
        surface.style.flex = 'none';
        surface.style.margin = 'auto';
        const doc: any = {id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com', browserViewport: {mode: 'fit'}};
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(args); },
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        mod.syncBrowserTab(doc);
        await nextTick();

        assert.equal(surface.classList.contains('browser-surface-fixed'), false, '固定视口类必须撤掉');
        assert.equal(surface.style.width, '', '内联宽度归零，surface 回到 flex 填充');
        assert.equal(surface.style.height, '');
        assert.equal(surface.style.flex, '');
        assert.equal(calls.length, 1);
        assert.equal(calls[0][3], 900, '上报的是当前容器宽，不是残留的 1280');
        assert.equal(calls[0][5], 0, '自适应传 0 视口');
        assert.equal(doc.browserApplied.vpW, 0);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('视口自愈：doc 是固定视口而 surface 还是自适应形态时，补上固定尺寸并带视口上报', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const calls = [];
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const surface = surfaceWithClasses(rect(0, 0, 900, 600), 36);
        dom.elementsFromPoint = () => [surface];
        // 视图创建前 doc 已被（AI 后台）设成固定视口：surface 还是自适应形态
        const doc: any = {
            id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com',
            browserViewport: {mode: 'fixed', width: 1280, height: 720},
        };
        const backend = {
            BrowserSetBounds: async (...args) => { calls.push(args); },
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        const mod = moduleFor(doc, {backend});
        mod.syncBrowserTab(doc);
        await nextTick();

        assert.equal(surface.classList.contains('browser-surface-fixed'), true, '必须补上固定视口类');
        assert.equal(surface.style.width, '900px', '固定视口按容器 contain 缩放');
        assert.equal(surface.style.height, '506px');
        assert.equal(calls[0][3], 900);
        assert.equal(calls[0][5], 1280, '逻辑视口原样交给后端');
        assert.equal(doc.browserApplied.vpH, 720);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});

test('自定义视口尺寸：弹窗用两个字段（宽 / 高），提交值按「宽×高」解析', async () => {
    const prevDocument = g.document;
    const prevWindow = g.window;
    try {
        const dom = fakeDom({popups: []});
        g.document = dom;
        g.window = {devicePixelRatio: 1};
        const surface = fakeSurfaceIn(rect(0, 0, 900, 600), 36);
        dom.elementsFromPoint = () => [surface];
        const doc: any = {
            id: 'b1', browser: true, browserEl: surface, browserUrl: 'https://example.com',
            browserViewport: {mode: 'fixed', width: 1024, height: 768},
        };
        const backend = {
            BrowserSetBounds: async () => {},
            BrowserSetVisible: async () => {},
            BrowserSnapshot: async () => '',
        };
        let captured: any = null;
        const mod = moduleFor(doc, {backend, openNameDialog: (opts: any) => { captured = opts; }});
        mod.showBrowserViewportDialog(doc);

        assert.ok(captured, '应打开命名对话框');
        assert.equal(captured.title, '自定义视口尺寸');
        assert.equal(captured.fields.length, 2, '宽、高各一个输入框，不再是一个「1280×800」文本框');
        assert.deepEqual(captured.fields.map((f: any) => f.label), ['宽（像素）', '高（像素）']);
        assert.deepEqual(captured.fields.map((f: any) => f.value), ['1024', '768']);
        assert.equal('value' in captured, false, '不再走单框的 value/placeholder');

        await captured.onSubmit('1280×800');
        assert.equal(doc.browserViewport.mode, 'fixed');
        assert.equal(doc.browserViewport.width, 1280);
        assert.equal(doc.browserViewport.height, 800);
        await nextTick(); // 等提交触发的同步回调跑完，别在测试结束后访问桩

        await assert.rejects(async () => captured.onSubmit('9999×100'), /200–8000/);
    } finally {
        if (prevDocument === undefined) delete g.document;
        else g.document = prevDocument;
        if (prevWindow === undefined) delete g.window;
        else g.window = prevWindow;
    }
});
