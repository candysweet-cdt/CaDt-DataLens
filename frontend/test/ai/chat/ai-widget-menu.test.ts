// ai-widget-menu.test.ts：消息区右键菜单里的可视化卡片两项——菜单项何时出现、复制代码取的是围栏源码，
// 以及「复制为图像」走窗口区域截图时宿主侧的三样：可截带避到底部堆叠区之上、拼接期间暂停并在结束后恢复
// 贴底跟随与历史加载、拼接期间给面板挂上藏浮层的类。像素与剪贴板只能实机验收（node 里没有剪贴板 API，
// 这里断言的是「截不到剪贴板时给的是那条提示」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {CAPTURING_CLASS, createAIWidgetMenu} from '../../../src/ai/chat/ai-widget-menu.ts';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';
import {installCaptureGlobals} from '../../_helpers/capture-globals.ts';

// 一张已挂好的活 HTML 卡（没有 SVG 可取）：围栏源码在 .ai-widget-src code 里，画面在 .ai-widget-body 里。
function liveWidget(opts: {bodyTop?: number; bodyHeight?: number; code?: string; ready?: boolean} = {}) {
    const bodyTop = opts.bodyTop ?? 1500, bodyHeight = opts.bodyHeight ?? 1500;
    const scroller = {
        scrollTop: 0,
        getBoundingClientRect: () => ({top: 0, bottom: 1000}),
        scrollTo({top}: {top: number}) { this.scrollTop = Math.max(0, top); },
    };
    const code = {textContent: opts.code ?? '<button>hi</button>'};
    const widget = {
        dataset: {widgetReady: opts.ready === false ? '' : '1', widgetLang: 'html'},
        // 目标在内容里的 [bodyTop, bodyTop + bodyHeight)，随滚动移动
        querySelector: (selector: string) => selector === '.ai-widget-src code' ? code
            : selector === '.ai-widget-body'
                ? {getBoundingClientRect: () => ({left: 20, top: bodyTop - scroller.scrollTop, width: 400, height: bodyHeight})}
                : null,
    };
    return {widget, scroller};
}

function harness(opts: {captureRegion?: ((rect: any) => Promise<string>) | null; stackTop?: number; widget?: ReturnType<typeof liveWidget>} = {}) {
    const live = opts.widget || liveWidget();
    const classes = new Set<string>();
    const panel = {
        classList: {add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name)},
    };
    const copied: Array<[string, string | undefined]> = [];
    const flashes: Array<[string, boolean | undefined]> = [];
    const shots: any[] = [];
    const seen: Array<{held: boolean; stick: boolean; capturing: boolean}> = [];
    const menu = createAIWidgetMenu({
        messages: () => live.scroller as any,
        bottomStack: () => ({getBoundingClientRect: () => ({top: opts.stackTop ?? 700})}) as any,
        panel: () => panel as any,
        captureRegion: opts.captureRegion === null ? null : async (rect: any) => {
            shots.push(rect);
            seen.push({held: conversationScrollState(live.scroller).scrollHeld(), stick: conversationScrollState(live.scroller).stickBottomOn(), capturing: classes.has(CAPTURING_CLASS)});
            return 'png';
        },
        copyText: async (text: string, label?: string) => { copied.push([text, label]); },
        flash: (text: string, error?: boolean) => { flashes.push([text, error]); },
    });
    return {menu, live, classes, copied, flashes, shots, seen};
}

test('菜单项：右键落在卡片上才有；复制代码取围栏源码；拿得到图才给「复制为图像」', async () => {
    const outside = harness();
    assert.equal(outside.menu.forTarget(null), null);
    assert.equal(outside.menu.forTarget({closest: () => null}), null);
    // 没有 body 的目标（比如文字节点）也不该抛
    assert.equal(outside.menu.forTarget({}), null);

    // 拿得到 SVG 的静态卡：没有区域截图的绑定也能复制图像
    const svgCode = {textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"></svg>'};
    const staticSvg = {dataset: {widgetReady: '1', widgetLang: 'svg'}, querySelector: (s: string) => s === '.ai-widget-src code' ? svgCode : null};
    const vectorOnly = harness({captureRegion: null});
    const svgItems = vectorOnly.menu.forTarget({closest: () => staticSvg})!;
    assert.deepEqual([svgItems.copyCode.label, svgItems.copyCode.icon, svgItems.copyImage?.label, svgItems.copyImage?.icon],
        ['复制代码', 'copy', '复制为图像', 'image']);

    // 活 HTML 卡拿不到 SVG：有区域截图才有「复制为图像」
    const live = liveWidget();
    assert.equal(harness({captureRegion: null, widget: live}).menu.forTarget({closest: () => live.widget})!.copyImage, null);
    const withShot = harness({widget: live});
    const items = withShot.menu.forTarget({closest: () => live.widget})!;
    assert.equal(items.copyImage?.label, '复制为图像');
    // 复制代码：复制的是围栏源码，标签与消息区既有的「复制代码」一致
    await items.copyCode.action();
    assert.deepEqual(withShot.copied, [['<button>hi</button>', '代码']]);

    // 没就绪的卡（生成中 / 回退成源码）：只有复制代码；围栏是空的就什么都不给
    const pending = liveWidget({ready: false});
    assert.equal(harness({widget: pending}).menu.forTarget({closest: () => pending.widget})!.copyImage, null);
    const empty = liveWidget({code: '  '});
    assert.equal(harness({widget: empty}).menu.forTarget({closest: () => empty.widget}), null);
});

test('复制为图像：可截带到不了底部堆叠区，拼接期间暂停贴底跟随与历史加载、藏浮层，结束后全部恢复', async () => {
    // 等画面的两帧与 PNG 解码都走桩：node 里没有 rAF，也没有 <img>
    const saved = {raf: (globalThis as any).requestAnimationFrame, image: (globalThis as any).Image};
    (globalThis as any).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
    (globalThis as any).Image = class {
        onload: (() => void) | null = null;
        set src(_url: string) { queueMicrotask(() => this.onload?.()); }
    };
    const env = installCaptureGlobals({dpr: 1, width: 800, height: 1000});
    try {
        const h = harness({stackTop: 700});
        await h.menu.forTarget({closest: () => h.live.widget})!.copyImage!.action();
        // 1500px 的卡、可截带只有 [0, 700)：逐片拼，每一片都在带内
        assert.ok(h.shots.length >= 3, '多片：' + h.shots.length);
        for (const rect of h.shots) assert.ok(rect.y >= 0 && rect.y + rect.h <= 700, '出带 ' + JSON.stringify(rect));
        // 截图进行时：贴底意图摘掉、历史加载暂停、面板挂着藏浮层的类
        assert.ok(h.seen.length && h.seen.every(state => !state.stick && state.held && state.capturing), JSON.stringify(h.seen));
        // 结束后：滚动位置还原，三样都恢复
        assert.equal(h.live.scroller.scrollTop, 0);
        assert.equal(conversationScrollState(h.live.scroller).stickBottomOn(), true);
        assert.equal(conversationScrollState(h.live.scroller).scrollHeld(), false);
        assert.equal(h.classes.has(CAPTURING_CLASS), false);
        // node 里没有剪贴板 API：给的是「剪贴板不支持」而不是「已复制」
        assert.deepEqual(h.flashes, [['剪贴板不支持图像', true]]);
    } finally {
        env.restore();
        (globalThis as any).requestAnimationFrame = saved.raf;
        (globalThis as any).Image = saved.image;
    }
});

test('复制为图像：没有区域截图的绑定时活卡不显示这一项，不让用户点了个寂寞', () => {
    const live = liveWidget();
    const h = harness({captureRegion: null, widget: live});
    const items = h.menu.forTarget({closest: () => live.widget})!;
    assert.equal(items.copyImage, null);
    assert.equal(items.copyCode.label, '复制代码');
});
