// widget-image.test.ts：可视化卡片「复制为图像」——取图来路的选择、SVG 光栅化的倍率与垫底、卡片 SVG 源的判定，
// 以及滚动拼接的几何与状态机（整卡可见不滚动、高卡逐片铺满不重不漏、分数缩放比下的滚动吸附、出错与拼不完时
// 滚动位置的还原）。真实的窗口截图与跨进程 iframe 的栅格化时机只能实机验收；这里钉的是几何与状态机。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MAX_SLICES, MIN_BAND_ROWS, captureScrolled, nextSlice, scrollTopFor,
} from '../../src/core/render/scroll-capture.ts';
import type {CaptureRect} from '../../src/core/render/scroll-capture.ts';
import {RASTER_MAX_EDGE, paintBackdrop, rasterScale, widgetImageBlob} from '../../src/core/render/widget-image.ts';
import {widgetSvgSource} from '../../src/core/render/widget.ts';
import {installCaptureGlobals, type StubCanvas} from '../_helpers/capture-globals.ts';

const view = {w: 800, h: 1000};
const rectOf = (plan: {rect: CaptureRect} | null) => plan?.rect;

test('切片几何：取可截带内还没画过的行，上下沿钳进带与整图，横向出视口的一侧裁掉', () => {
    const size = {w: 400, h: 300};
    // 整卡在带里
    assert.deepEqual(rectOf(nextSlice(size, {x: 100, y: 200}, {top: 0, bottom: 600}, 0, view)), {x: 100, y: 200, w: 400, h: 300});
    // 下半截在带外
    assert.deepEqual(rectOf(nextSlice(size, {x: 100, y: 200}, {top: 150, bottom: 400}, 0, view)), {x: 100, y: 200, w: 400, h: 200});
    // 上半截在带外：从第 50 行起，落点跟着偏
    assert.deepEqual(nextSlice(size, {x: 100, y: 100}, {top: 150, bottom: 400}, 0, view),
        {rect: {x: 100, y: 150, w: 400, h: 250}, at: {x: 0, y: 50}});
    // 已画到第 120 行：从 120 起，不重画
    assert.deepEqual(nextSlice(size, {x: 100, y: 100}, {top: 150, bottom: 400}, 120, view),
        {rect: {x: 100, y: 220, w: 400, h: 180}, at: {x: 0, y: 120}});
    // 左侧出了视口：裁掉 50，落点右移 50
    assert.deepEqual(nextSlice(size, {x: -50, y: 200}, {top: 0, bottom: 600}, 0, view),
        {rect: {x: 0, y: 200, w: 350, h: 300}, at: {x: 50, y: 0}});
    // 整个在带外 / 已全部画过 / 横向整个出了视口
    assert.equal(nextSlice(size, {x: 100, y: 2000}, {top: 0, bottom: 600}, 0, view), null);
    assert.equal(nextSlice(size, {x: 100, y: 200}, {top: 0, bottom: 600}, 300, view), null);
    assert.equal(nextSlice(size, {x: 900, y: 200}, {top: 0, bottom: 600}, 0, view), null);
});

test('滚动落位：让目标第 coveredCss 行贴到可截带上沿，与滚动容器自身的位置无关', () => {
    // 目标此刻在视口 y=120、已滚 800：要让第 0 行落到 y=40，得再滚 80
    assert.equal(scrollTopFor(120, 800, 0, 40), 880);
    // 已画 60 行：滚到让第 60 行贴上沿
    assert.equal(scrollTopFor(60, 880, 60, 40), 960);
    // 滚动容器自己在视口的哪里不参与：targetTop 已经是视口坐标
    assert.equal(scrollTopFor(-500, 3000, 400, 0), 2900);
});

// 一条可滚动内容的模型：目标在内容里的 [targetTop, targetTop + height)，可截带是视口里的 [bandTop, bandBottom)。
// scrollTo 像浏览器一样把滚动位置吸附到物理像素网格——分数缩放比下的偏差正是要测的东西。
function world(opts: {targetTop: number; height: number; bandTop: number; bandBottom: number; dpr?: number;
    maxScroll?: number; startTop?: number}) {
    const dpr = opts.dpr ?? 1;
    const env = installCaptureGlobals({dpr, width: view.w, height: view.h});
    const scroller = {
        scrollTop: opts.startTop ?? 0,
        log: [] as number[],
        scrollTo({top}: {top: number}) {
            this.scrollTop = Math.max(0, Math.min(opts.maxScroll ?? 1e6, Math.round(top * dpr) / dpr));
            this.log.push(this.scrollTop);
        },
    };
    const target = {getBoundingClientRect: () => ({
        left: 100, top: opts.targetTop - scroller.scrollTop, width: 400, height: opts.height})};
    // 每次截图记下此刻目标左上角所在的物理像素行：截图矩形相对它应当正好是「已画到的行」
    const shots: Array<{rect: CaptureRect; originY: number}> = [];
    const events: string[] = [];
    const deps = {
        scroller, target,
        band: () => ({top: opts.bandTop, bottom: opts.bandBottom}),
        capture: async (rect: CaptureRect) => {
            shots.push({rect, originY: Math.round((opts.targetTop - scroller.scrollTop) * dpr)});
            return 'png';
        },
        settle: async () => {},
        decode: async () => ({}),
        suspend: () => { events.push('suspend'); },
        resume: () => { events.push('resume'); },
    };
    return {env, scroller, target, shots, events, deps, dpr};
}
type World = ReturnType<typeof world>;

// 整图上每一片的落点（drawImage 的后四个参数）必须从第 0 行起首尾相接铺满、横向铺满。
function assertTiled(canvas: StubCanvas, height: number, width = 400): number[][] {
    const rows = canvas.drawn.map(entry => entry.args);
    rows.sort((a, b) => a[1] - b[1]);
    let edge = 0;
    for (const [dx, dy, dw, dh] of rows) {
        assert.deepEqual([dx, dy], [0, edge], '片从上一次画到的行接着画：' + JSON.stringify(rows));
        assert.equal(dw, width, '横向铺满');
        assert.ok(dh > 0);
        edge = dy + dh;
    }
    assert.equal(edge, height, '铺到最后一行：' + JSON.stringify(rows));
    return rows;
}

test('整卡就在可截带里：只截一片，不滚动、不惊动宿主', async () => {
    // 已滚 1800：目标此刻停在视口 y=200，整卡落在带 [100, 600) 里
    const w = world({targetTop: 2000, height: 300, bandTop: 100, bandBottom: 600, startTop: 1800});
    try {
        const image = await captureScrolled(w.target as any, w.deps as any);
        assert.equal(image?.complete, true, '完整');
        assert.equal(w.shots.length, 1);
        assert.deepEqual(w.shots[0].rect, {x: 100, y: 200, w: 400, h: 300});
        assert.deepEqual(w.scroller.log, [], '没滚动');
        assert.deepEqual(w.events, [], '没滚动就不暂停 / 恢复宿主');
        assert.deepEqual(assertTiled(w.env.canvases[0], 300), [[0, 0, 400, 300]]);
        assert.equal(w.env.canvases[0].width, 400, '画布 = 目标尺寸');
        assert.equal(w.env.canvases[0].height, 300);
        assert.equal(await image!.blob.type, 'image/png');
    } finally { w.env.restore(); }
});

test('比可截带高的卡：逐片滚动拼接，片首尾相接铺满，结束时滚动位置还原', async () => {
    const w = world({targetTop: 3000, height: 1500, bandTop: 100, bandBottom: 600, startTop: 5000});
    try {
        const image = await captureScrolled(w.target as any, w.deps as any);
        assert.equal(image?.complete, true);
        assert.deepEqual(w.scroller.log, [2898, 3396, 3894, 4392, 5000], '每片让已画到的行落到带上沿之下，最后还原');
        assert.equal(w.shots.length, 4);
        // 每片的截图矩形都在可截带内，且相对此刻目标左上角正好是「已画到的行」
        const rows = assertTiled(w.env.canvases[0], 1500);
        w.shots.forEach((shot, i) => {
            assert.ok(shot.rect.y >= 100 && shot.rect.y + shot.rect.h <= 600, '第 ' + i + ' 片出带 ' + JSON.stringify(shot));
            assert.equal(shot.rect.y - shot.originY, rows[i][1], '第 ' + i + ' 片落点');
            assert.equal(shot.rect.h, rows[i][3]);
        });
        // 每次程序滚动之前都暂停宿主，全部结束（还原之后）才恢复
        assert.deepEqual(w.events, ['suspend', 'suspend', 'suspend', 'suspend', 'resume']);
    } finally { w.env.restore(); }
});

test('分数缩放比 150%：滚动位置被吸附到物理像素网格，片之间仍不重不漏', async () => {
    const w = world({targetTop: 333.4, height: 1400, bandTop: 100.3, bandBottom: 600.2, dpr: 1.5});
    try {
        const image = await captureScrolled(w.target as any, w.deps as any);
        assert.equal(image?.complete, true);
        assert.deepEqual([w.env.canvases[0].width, w.env.canvases[0].height], [600, 2100]);
        const bandTop = Math.ceil(100.3 * 1.5), bandBottom = Math.floor(600.2 * 1.5);
        const rows = assertTiled(w.env.canvases[0], 2100, 600);
        assert.equal(w.shots.length, 3, '分数缩放比下也是多片');
        for (const [i, shot] of w.shots.entries()) {
            assert.ok(shot.rect.y >= bandTop && shot.rect.y + shot.rect.h <= bandBottom, '第 ' + i + ' 片压到浮层 ' + JSON.stringify(shot));
            for (const value of Object.values(shot.rect)) assert.ok(Number.isInteger(value), '物理像素取整 ' + JSON.stringify(shot));
            assert.equal(shot.rect.y - shot.originY, rows[i][1], '第 ' + i + ' 片：吸附之后落点仍对得上');
        }
    } finally { w.env.restore(); }
});

test('可截带被压矮：只用到没被盖住的那一截，不够高就不拼', async () => {
    const thin = world({targetTop: 3000, height: 1500, bandTop: 100, bandBottom: 100 + (MIN_BAND_ROWS - 1)});
    try {
        assert.equal(await captureScrolled(thin.target as any, thin.deps as any), null);
        assert.deepEqual(thin.scroller.log, [], '太矮就不滚动');
        assert.deepEqual(thin.events, []);
    } finally { thin.env.restore(); }
    // 刚够：第一片从带上沿之下起、到带下沿止
    const low = world({targetTop: 3000, height: 1500, bandTop: 100, bandBottom: 480, maxScroll: 2898});
    try {
        const image = await captureScrolled(low.target as any, low.deps as any);
        assert.equal(image?.complete, false, '滚到底也够不着：只交出拼到的部分');
        assert.deepEqual(low.shots.map(shot => shot.rect), [{x: 100, y: 102, w: 400, h: 378}]);
        assert.equal(low.env.canvases.length, 2, '没拼完时另裁一张');
        assert.deepEqual([low.env.canvases[1].width, low.env.canvases[1].height], [400, 378]);
        assertTiled(low.env.canvases[0], 378);
    } finally { low.env.restore(); }
});

test('中途出错：滚动位置照样还原、宿主照样恢复，错误原样抛给调用方', async () => {
    const w = world({targetTop: 3000, height: 1500, bandTop: 100, bandBottom: 600, startTop: 777});
    const boom = w.deps.capture;
    let calls = 0;
    w.deps.capture = async (rect: CaptureRect) => { if (++calls === 2) throw new Error('截图异常'); return boom(rect); };
    try {
        await assert.rejects(captureScrolled(w.target as any, w.deps as any), /截图异常/);
        assert.equal(w.scroller.scrollTop, 777);
        assert.equal(w.scroller.log.at(-1), 777, '最后一步是还原');
        assert.deepEqual(w.events, ['suspend', 'suspend', 'resume'], '出错的这一片也先暂停过');
    } finally { w.env.restore(); }
});

test('片数用尽也不会死循环：交出已拼好的部分', async () => {
    // 可截带只有最小高度：10000px 的卡要 400 多片，超过 MAX_SLICES
    const w = world({targetTop: 3000, height: 10000, bandTop: 100, bandBottom: 100 + MIN_BAND_ROWS});
    try {
        const image = await captureScrolled(w.target as any, w.deps as any);
        assert.equal(image?.complete, false);
        assert.equal(w.shots.length, MAX_SLICES);
        assert.equal(w.scroller.log.at(-1), 0, '滚动位置还原');
    } finally { w.env.restore(); }
});

test('取图来路：拿得到 SVG 的卡片矢量光栅化（不碰区域截图），其余走区域截图，没有绑定就返回 null', async () => {
    const saved = {Image: (globalThis as any).Image, getComputedStyle: (globalThis as any).getComputedStyle};
    // 假 <img>：src 一赋值就解码完成，固有尺寸取 data URL 里 SVG 的 width / height
    (globalThis as any).Image = class {
        naturalWidth = 0; naturalHeight = 0; onload: (() => void) | null = null;
        set src(url: string) {
            const svg = decodeURIComponent(url.slice(url.indexOf(',') + 1));
            this.naturalWidth = Number(/width="(\d+)"/.exec(svg)?.[1] || 0);
            this.naturalHeight = Number(/height="(\d+)"/.exec(svg)?.[1] || 0);
            queueMicrotask(() => this.onload?.());
        }
    };
    (globalThis as any).getComputedStyle = () => ({backgroundColor: 'rgb(18, 22, 30)'});
    const node = (lang: string, code: string, ready = true) => ({
        dataset: {widgetReady: ready ? '1' : '', widgetLang: lang},
        parentElement: {parentElement: null},
        querySelector: (selector: string) => selector === '.ai-widget-body'
            ? {getBoundingClientRect: () => ({left: 100, top: 100, width: 400, height: 300})}
            : (code ? {textContent: code} : null),
    }) as any;
    const calls: CaptureRect[] = [];
    const env = installCaptureGlobals();
    try {
        // 静态 svg 卡：走 SVG，按 2 倍出图，垫上卡片底下的背景色
        const svg = node('svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"></svg>');
        const vector = await widgetImageBlob(svg, {captureRegion: async (rect: CaptureRect) => { calls.push(rect); return 'png'; },
            scroller: {scrollTop: 0, scrollTo() {}} as any, band: () => ({top: 0, bottom: 900})});
        assert.equal(calls.length, 0, '矢量来路不截窗口');
        assert.deepEqual([vector?.complete, vector?.blob.type], [true, 'image/png']);
        const canvas = env.canvases[0];
        assert.deepEqual([canvas.width, canvas.height], [400, 200], 'viewBox 200×100 按 2 倍光栅化');
        assert.deepEqual(canvas.fills.map(fill => fill.style), ['#ffffff', 'rgb(18, 22, 30)', 'rgb(18, 22, 30)'],
            '先铺白色，再从外层祖先到自己逐层铺背景色');
        assert.equal(canvas.drawn.length, 1);
        // 拿得到 SVG 的卡片：没有区域截图的绑定也能复制
        assert.equal((await widgetImageBlob(svg))?.complete, true);
        // 活 HTML 卡（没有 SVG）：走区域截图
        const live = node('html', '<button>x</button>');
        const shot = await widgetImageBlob(live, {captureRegion: async (rect: CaptureRect) => { calls.push(rect); return 'png'; },
            scroller: {scrollTop: 0, scrollTo() {}} as any, band: () => ({top: 0, bottom: 900})});
        assert.equal(shot?.complete, true);
        assert.deepEqual(calls, [{x: 100, y: 100, w: 400, h: 300}]);
        assert.equal(await widgetImageBlob(live), null, '没有区域截图的绑定：拿不到图');
        // 卡片没挂出来（没有 body）也拿不到
        const bare = {dataset: {widgetReady: '1', widgetLang: 'html'}, querySelector: () => null} as any;
        assert.equal(await widgetImageBlob(bare, {captureRegion: async () => 'png',
            scroller: {} as any, band: () => ({top: 0, bottom: 900})}), null);
    } finally {
        env.restore();
        (globalThis as any).Image = saved.Image;
        (globalThis as any).getComputedStyle = saved.getComputedStyle;
    }
});

test('光栅化倍率：默认 2 倍，超长边与总像素封顶', () => {
    assert.equal(rasterScale(680, 400), 2);
    assert.ok(Math.abs(rasterScale(5000, 400) - RASTER_MAX_EDGE / 5000) < 1e-9, '长边封顶');
    assert.ok(rasterScale(3000, 3000) < 2 && rasterScale(3000, 3000) > 1.8, '总像素封顶：900 万像素约 1.89 倍');
    assert.ok(rasterScale(0, 0) > 0, '退化尺寸不除零');
});

test('垫底：白色打底，再由外到内铺各层背景色', () => {
    const fills: Array<[string, number[]]> = [];
    const context = {fillStyle: '', fillRect: (x: number, y: number, w: number, h: number) => fills.push([context.fillStyle, [x, y, w, h]])} as any;
    const computed = new Map<any, string>();
    const outer: any = {parentElement: null};
    const middle: any = {parentElement: outer};
    const inner: any = {parentElement: middle};
    computed.set(outer, 'rgb(1, 1, 1)');
    computed.set(inner, 'rgba(2, 2, 2, 0.5)');
    const saved = (globalThis as any).getComputedStyle;
    (globalThis as any).getComputedStyle = (el: any) => ({backgroundColor: computed.get(el) || 'rgba(0, 0, 0, 0)'});
    try { paintBackdrop(context, inner, 10, 20); } finally { (globalThis as any).getComputedStyle = saved; }
    assert.deepEqual(fills, [['#ffffff', [0, 0, 10, 20]], ['rgb(1, 1, 1)', [0, 0, 10, 20]], ['rgba(0, 0, 0, 0)', [0, 0, 10, 20]],
        ['rgba(2, 2, 2, 0.5)', [0, 0, 10, 20]]]);
});

test('卡片的 SVG 源：静态 svg 卡给围栏源码，裸片段补成完整 svg；其它卡片与未就绪的卡没有', () => {
    const node = (lang: string, code: string, ready = true) => ({
        dataset: {widgetReady: ready ? '1' : '', widgetLang: lang},
        querySelector: () => (code ? {textContent: code} : null),
    }) as any;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
    assert.equal(widgetSvgSource(node('svg', svg)), svg);
    assert.match(widgetSvgSource(node('svg', '<circle cx="5" cy="5" r="4"/>')), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 680 400">/);
    for (const notSvg of [node('html', '<b>x</b>'), node('mermaid', 'graph TD; A-->B'), node('gallery', 'a.png'), node('svg', ''),
        node('svg', svg, false)]) assert.equal(widgetSvgSource(notSvg), null);
    assert.equal(widgetSvgSource(null), null);
});
