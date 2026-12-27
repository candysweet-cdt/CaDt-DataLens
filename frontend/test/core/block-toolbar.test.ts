// block-toolbar.ts：块浮动工具条纯渲染组件测试（轻量 DOM 桩，套路同 badge.test）。
// 组件只负责渲染：建钮、挂 tooltip/aria-label、拦截点击冒泡并回调调用方；
// 业务（复制什么、打开什么）一律不在这里，桩里用记录回调验证透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    createBlockToolbar,
    inBlockToolbarCone,
    bindBlockToolbarSafeHover,
    BLOCK_TOOLBAR_OPEN_CLASS,
} from '../../src/core/ui/block-toolbar.ts';

function fakeEl(tag) {
    return {
        tag,
        className: '',
        children: [],
        dataset: {},
        attrs: {},
        listeners: {},
        innerHTML: '',
        appendChild(node) { this.children.push(node); return node; },
        append(...nodes) { this.children.push(...nodes); },
        setAttribute(name, value) { this.attrs[name] = value; },
        addEventListener(type, fn) { this.listeners[type] = fn; },
    };
}
// 最小文档桩（只要 createElement）→ 放宽
globalThis.document = {
    createElement: (tag) => fakeEl(tag),
} as any;

test('createBlockToolbar：按动作列表渲染图标钮，tip 同步到 dataset 与 aria-label', () => {
    const bar = createBlockToolbar([
        {icon: 'copy', tip: '复制表格'},
        {icon: 'expand-diagonal', tip: '全屏查看表格'},
    ]);
    assert.equal(bar.className, 'block-toolbar');
    assert.equal(bar.children.length, 2);
    const [copyBtn, fullBtn] = bar.children as unknown as any[];
    assert.equal(copyBtn.tag, 'button');
    assert.equal(copyBtn.className, 'block-toolbar-btn');
    assert.equal(copyBtn.dataset.tip, '复制表格');
    assert.equal(copyBtn.attrs['aria-label'], '复制表格');
    assert.match(copyBtn.innerHTML, /<svg/, '钮里必须是注册表 SVG 图标');
    assert.equal(fullBtn.dataset.tip, '全屏查看表格');
});

test('createBlockToolbar：点击拦截冒泡并把钮元素透传给回调', () => {
    let seenButton = null;
    let seenEvent = null;
    const bar = createBlockToolbar([
        {icon: 'copy', tip: '复制', onClick: (button, event) => { seenButton = button; seenEvent = event; }},
    ]);
    const btn = bar.children[0] as any;
    const ev = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
    };
    btn.listeners.click(ev);
    assert.equal(ev.defaultPrevented, true, '点击必须 preventDefault');
    assert.equal(ev.propagationStopped, true, '点击必须 stopPropagation（不冒泡到消息区）');
    assert.equal(seenButton, btn, '回调拿到的是钮元素本身（调用方需要时可自行换图标）');
    assert.equal(seenEvent, ev);
});

test('createBlockToolbar：无回调的钮只渲染不绑监听，空列表返回空条，缺省 tip 用图标名兜底', () => {
    const bar = createBlockToolbar([{icon: 'copy'}]);
    const btn = bar.children[0] as any;
    assert.equal(btn.dataset.tip, 'copy', 'tip 缺省时用 icon 名兜底');
    assert.equal(btn.attrs['aria-label'], 'copy');
    assert.equal(btn.listeners.click, undefined, '没给回调就不绑监听');
    assert.equal(createBlockToolbar([]).children.length, 0, '空动作列表返回空条');
    assert.equal(createBlockToolbar(null as any).children.length, 0, '非法入参安全返回空条');
    // 额外类名拼到条与钮上
    const styled = createBlockToolbar([{icon: 'copy', className: 'x-btn'}], {className: 'x-bar'});
    assert.equal(styled.className, 'block-toolbar x-bar');
    assert.equal(styled.children[0].className, 'block-toolbar-btn x-btn');
});

test('block-toolbar 样式本体在公共组件族的 .block-toolbar 段（胶囊条 + 图标钮）', () => {
    // 2026-12-21 起公共组件底子统一住在 styles/components/（见 window-style-guard.mjs）。
    const css = readFileSync(new URL('../../src/styles/components/buttons.css', import.meta.url), 'utf8');
    assert.match(css, /\.block-toolbar \{[^}]*border-radius: var\(--r-full\);/,
        '工具条必须是胶囊条');
    assert.match(css, /\.block-toolbar-btn \{[^}]*width: var\(--ctl-h-sm\);/,
        '图标钮走控件高度令牌');
    assert.match(css, /\.block-toolbar-btn:hover \{[^}]*background: var\(--hover\);/,
        '图标钮必须有 hover 反馈');
});

// 安全三角：包层 x∈[100,1000]、顶边 y=100；工具条浮在右上角上方 x∈[920,1000]、y∈[66,100]
const TOOLBAR_RECT = {left: 920, top: 66, right: 1000, bottom: 100, width: 80, height: 34};

test('inBlockToolbarCone：左端斜向移向工具条的过渡路径在安全区内', () => {
    const exitX = 400, exitY = 100; // 从表左侧斜向移动、越过包层上沿的离开点
    assert.equal(inBlockToolbarCone(exitX, exitY, exitX, exitY, TOOLBAR_RECT), true); // 顶点
    assert.equal(inBlockToolbarCone(600, 85, exitX, exitY, TOOLBAR_RECT), true); // 走廊中段
    assert.equal(inBlockToolbarCone(880, 70, exitX, exitY, TOOLBAR_RECT), true); // 接近左下沿
    assert.equal(inBlockToolbarCone(960, 80, exitX, exitY, TOOLBAR_RECT), true); // 工具条内
    assert.equal(inBlockToolbarCone(915, 80, exitX, exitY, TOOLBAR_RECT), true); // 工具条左缘外扩 pad 内
});

test('inBlockToolbarCone：背离工具条或远离走廊立即判外；退化矩形安全', () => {
    const exitX = 400, exitY = 100;
    assert.equal(inBlockToolbarCone(350, 110, exitX, exitY, TOOLBAR_RECT), false); // 往回往左下走
    assert.equal(inBlockToolbarCone(300, 60, exitX, exitY, TOOLBAR_RECT), false); // 上方偏左远处（去别的段落）
    assert.equal(inBlockToolbarCone(700, 140, exitX, exitY, TOOLBAR_RECT), false); // 下方深处
    assert.equal(inBlockToolbarCone(950, 80, exitX, exitY, null), false);
    assert.equal(inBlockToolbarCone(950, 80, exitX, exitY, {left: 920, top: 100, right: 920, bottom: 100}), false);
});

test('bindBlockToolbarSafeHover：离开包层进走廊保持显形，进工具条清计时，出走廊立即收起', async () => {
    const docListeners: Record<string, any> = {};
    const winListeners: Record<string, any> = {};
    const prevDocAdd = (globalThis.document as any).addEventListener;
    const prevDocRemove = (globalThis.document as any).removeEventListener;
    const prevWindow = (globalThis as any).window;
    (globalThis.document as any).addEventListener = (type: string, fn: any) => { docListeners[type] = fn; };
    (globalThis.document as any).removeEventListener = (type: string) => { delete docListeners[type]; };
    (globalThis as any).window = {
        addEventListener: (type: string, fn: any) => { winListeners[type] = fn; },
        removeEventListener: (type: string) => { delete winListeners[type]; },
    };

    const makeTarget = (rect: any) => {
        const classes = new Set<string>();
        const listeners: Record<string, any> = {};
        return {
            classes,
            listeners,
            isConnected: true,
            classList: {add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c)},
            addEventListener: (type: string, fn: any) => { listeners[type] = fn; },
            removeEventListener: (type: string) => { delete listeners[type]; },
            contains: () => false,
            getBoundingClientRect: () => rect,
        };
    };
    const wrap = makeTarget({left: 100, top: 100, right: 1000, bottom: 500});
    const toolbar = makeTarget(TOOLBAR_RECT);

    try {
        const dispose = bindBlockToolbarSafeHover(wrap as any, toolbar as any, {delayMs: 40});
        wrap.listeners.pointerenter({clientX: 200, clientY: 200});
        assert.equal(wrap.classes.has(BLOCK_TOOLBAR_OPEN_CLASS), false);

        // 从表左侧斜向移出包层：进入过渡区，JS 类保持显形
        wrap.listeners.pointerleave({clientX: 400, clientY: 100, pointerType: 'mouse', relatedTarget: null});
        assert.equal(wrap.classes.has(BLOCK_TOOLBAR_OPEN_CLASS), true, '离开包层后应立即补显形类');
        assert.ok(docListeners.pointermove, '过渡区期间应监听指针移动');

        // 走廊内移动：保持显形
        docListeners.pointermove({clientX: 600, clientY: 85});
        assert.equal(wrap.classes.has(BLOCK_TOOLBAR_OPEN_CLASS), true, '安全三角内不得收起');

        // 走出安全三角：立即收起并撤掉 document 监听
        docListeners.pointermove({clientX: 300, clientY: 60});
        assert.equal(wrap.classes.has(BLOCK_TOOLBAR_OPEN_CLASS), false, '出走廊应立即收起');
        assert.equal(docListeners.pointermove, undefined, '收起后必须解绑 document 指针监听');

        // 再次进入走廊并停住不动：计时到点后自动收起，不永久挂住
        wrap.listeners.pointerleave({clientX: 400, clientY: 100, pointerType: 'mouse', relatedTarget: null});
        await new Promise(resolve => setTimeout(resolve, 80));
        assert.equal(wrap.classes.has(BLOCK_TOOLBAR_OPEN_CLASS), false, '停在走廊不动超过延迟后应收起');

        dispose();
        assert.equal(Object.keys(docListeners).length, 0);
        assert.equal(Object.keys(winListeners).length, 0);
    } finally {
        (globalThis.document as any).addEventListener = prevDocAdd;
        (globalThis.document as any).removeEventListener = prevDocRemove;
        if (prevWindow === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = prevWindow;
    }
});
