// ai-group-view.test.ts —— 群聊视图挂载（ai-group-view.ts + ai-group-view-parts.ts）。
//
// 守两条语义：
//   ① 群聊视图能挂载：parts 里的纯渲染函数（memberInitial / memberColorHex / buildRichHtml）是
//      ai-group-ui-model.ts 的纯函数，必须直接 import，不能当成宿主 deps 键读——渲染函数外提时它们
//      曾被误写成 `deps.xxx`，而宿主的 deps 里从来没有这三个，视图一挂载就抛 TypeError（首帧
//      bindComposer → refresh → rescanPills → renderMirror 必经 buildRichHtml）。
//   ② deps 只传宿主能力：flash / getAIConfig 在 parts 里是无守卫直调的，createAIGroupView 必须把
//      **已兜底**的版本交给 parts（原始 deps 上这两个键都可能缺失）。
//
// DOM 用最小桩：只实现挂载首帧与一次 flush 走到的 createElement / append / classList / dataset /
// addEventListener / 量测属性（0）。不测样式，不断言布局。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIGroupView} from '../../../src/ai/group/ai-group-view.ts';

function makeEl(tag = 'div') {
    const classes = new Set<string>();
    const node: any = {
        tagName: String(tag).toUpperCase(), textContent: '', innerHTML: '',
        dataset: {}, style: {setProperty() {}, removeProperty() { return ''; }},
        attrs: {} as Record<string, string>,
        children: [] as any[], listeners: {} as Record<string, Array<(...a: any[]) => void>>,
        classes, parentElement: null as any,
        // 量测：桩里一律 0，滚动跟随与自适应高度都走「无内容」分支
        scrollTop: 0, scrollHeight: 0, clientHeight: 0, clientWidth: 0, offsetHeight: 0, clientLeft: 0,
        scrollLeft: 0, scrollWidth: 0, selectionStart: 0, selectionEnd: 0, value: '',
        append(...nodes: any[]) { for (const n of nodes) this.appendChild(n); },
        appendChild(child: any) { child.parentElement = this; this.children.push(child); return child; },
        insertBefore(child: any, ref: any) {
            child.parentElement = this;
            const i = ref ? this.children.indexOf(ref) : -1;
            if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
            return child;
        },
        removeChild(child: any) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentElement = null; return child; },
        remove() { if (this.parentElement) this.parentElement.removeChild(this); },
        contains(x: any) { return this === x || this.children.some((c: any) => c.contains && c.contains(x)); },
        addEventListener(type: string, fn: (...a: any[]) => void) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        removeEventListener(type: string, fn: (...a: any[]) => void) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); },
        click() { for (const fn of this.listeners.click || []) fn({target: this, preventDefault() {}, stopPropagation() {}}); },
        dispatchEvent(ev: any) {
            const type = ev && ev.type;
            for (const fn of this.listeners[type] || []) fn(ev);
            return true;
        },
        focus() {}, blur() {}, setSelectionRange() {}, setRangeText() {},
        scrollTo() {},
        getAttribute(name: string) { return name in this.attrs ? this.attrs[name] : null; },
        setAttribute(name: string, value: any) { this.attrs[name] = String(value); },
        removeAttribute(name: string) { delete this.attrs[name]; },
        getBoundingClientRect() { return {x: 0, y: 0, left: 0, top: 0, width: 0, height: 0}; },
        querySelectorAll(sel: string) {
            const want = sel.replace(/^\./, '');
            const out: any[] = [];
            const walk = (n: any) => { for (const c of n.children) { if (c.classes.has(want)) out.push(c); walk(c); } };
            walk(this);
            return out;
        },
        querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null; },
    };
    // className 与 classes 同一份真源：el(tag, cls) 是 `node.className = cls` 整串赋值（不走 classList.add），
    // 只在 classList 上维护集合会让按类名查找全部落空。
    Object.defineProperty(node, 'className', {
        get() { return [...classes].join(' '); },
        set(value: string) { classes.clear(); for (const c of String(value || '').split(/\s+/)) if (c) classes.add(c); },
    });
    node.classList = {
        add(...names: string[]) { for (const n of names) node.classes.add(n); },
        remove(...names: string[]) { for (const n of names) node.classes.delete(n); },
        toggle(name: string, on?: boolean) { if (on === undefined) on = !node.classes.has(name); if (on) node.classes.add(name); else node.classes.delete(name); return on; },
        contains(name: string) { return node.classes.has(name); },
    };
    return node;
}

function installDom() {
    const prev: Record<string, any> = {};
    const g = globalThis as any;
    const save = (k: string) => { prev[k] = g[k]; };
    save('document'); save('window'); save('requestAnimationFrame'); save('getComputedStyle');
    save('HTMLElement');
    // parts 的 rebuildAvatars 用 `document.activeElement instanceof HTMLElement` 判断焦点头像；
    // 浏览器里 HTMLElement 恒存在，最小桩里没有，补一个空构造器让 instanceof 走 false 分支即可
    // （桩节点不继承它，document.activeElement 也恒为 undefined，本组用例不测焦点恢复）。
    g.HTMLElement = class HTMLElement {};
    const docListeners: Record<string, Array<(...a: any[]) => void>> = {};
    g.document = {
        createElement: (tag: string) => makeEl(tag),
        addEventListener: (type: string, fn: (...a: any[]) => void) => { (docListeners[type] = docListeners[type] || []).push(fn); },
        removeEventListener: (type: string, fn: (...a: any[]) => void) => { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); },
        body: makeEl('body'),
    };
    g.window = {__aiFloatWindow: false};
    g.requestAnimationFrame = (fn: () => void) => { fn(); return 0; };
    g.getComputedStyle = () => ({getPropertyValue: () => ''});
    return () => { for (const k of Object.keys(prev)) g[k] = prev[k]; };
}

// 运行时桩：群聊视图只用 subscribe + groupById + activeStreamOf + 各动作入口，全部无副作用。
function makeRuntime(group: any, listeners: Set<() => void>) {
    const noop = () => {};
    return {
        subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
        groupById: (id: string) => (id === group.id ? group : null),
        activeStreamOf: () => group.__stream || null,
        discussionSnapshot: () => ({phase: 'idle'}),
        relaySnapshot: () => null,
        sendUserMessage: noop, startDiscussion: noop, pauseDiscussion: noop, resumeDiscussion: noop, endDiscussion: noop,
        startRelay: noop, pauseRelay: noop, resumeRelay: noop, endRelay: noop, stopOne: noop,
        exportMinutes: () => '', polishMinutes: (t: string) => t, bringMinutesBack: noop, compressShared: (t: string) => t,
        addActionItem: noop, updateActionItem: noop,
    };
}

const members = (ids: string[]) => ({memberIds: ids, roles: {}, mutedAgentIds: []});
const agents = [
    {id: 'a1', name: '甲成员', color: 'blue'},
    {id: 'a2', name: '乙成员', color: 'green'},
];

// ─── ① 挂载：parts 的纯函数走 import，不依赖宿主 deps ───

// 挂载 + 断言 + 兜底清理：群聊视图有节流 / 计时定时器，断言失败时若不 dispose，残留的 interval
// 会拖住 node --test 的进程（整个 npm test 都收不了尾）。所以 dispose 放 finally，不依赖断言通过。
async function withMounted(build: () => any, run: (handle: any, host: any) => void | Promise<void>) {
    const restore = installDom();
    let handle: any = null;
    const host = makeEl('section');
    try {
        handle = build().mountPanel({groupId: 'g1'}, host);
        await run(handle, host);
    } finally {
        try { if (handle && handle.dispose) handle.dispose(); } catch (e) { /* 清理尽力而为：断言失败的原因另有报告 */ }
        restore();
    }
}

test('群聊视图：按真实宿主 deps 形状（无 memberInitial / buildRichHtml 等纯函数键）也能挂载', async () => {
    // deps 形状与 ai-group-wiring.ts 的调用点一致：没有 memberInitial / memberColorHex / buildRichHtml
    const view = createAIGroupView({
        runtime: makeRuntime({id: 'g1', title: '测试群', messages: [], events: [], meta: members(['a1', 'a2'])}, new Set()),
        getAIConfig: () => ({agents}),
        renderMarkdown: (t: string) => String(t),
        enhanceAnswerBody: () => {},
        flash: () => {},
        openMemberTab: () => {},
        showSessions: () => {},
        groupHub: {list: () => [{id: 'g1', title: '测试群'}], open: () => {}, create: () => {}},
        openGroupSettings: () => {},
    });
    await withMounted(() => view, (handle, host) => {
        assert.ok(handle && typeof handle.dispose === 'function', 'mountPanel 应返回带 dispose 的句柄');
        const shell = host.children[0];
        assert.ok(shell, '宿主下应挂出群聊外壳');
        // 空群：首帧渲染空态卡，成员头像取首字母（memberInitial 走 import 的结果，不是 undefined）
        const empty = shell.querySelectorAll('.gc-empty-state');
        assert.equal(empty.length, 1, '空群应渲染空态卡');
        assert.deepEqual(empty[0].querySelectorAll('.gc-avatar').map((n: any) => n.textContent).sort(), ['乙', '甲'],
            '空态卡的头像应是两位成员名的首字母');
        // 输入区镜像层：首帧 rescanPills → renderMirror 必经 buildRichHtml，没抛错即说明它是函数
        assert.equal(shell.querySelectorAll('.gc-input-mirror').length, 1, '应渲染输入镜像层');
    });
});

test('群聊视图：成员发言中的流式行按 import 的 memberColorHex 上色', async () => {
    const group: any = {id: 'g1', title: '测试群', messages: [], events: [], meta: members(['a1', 'a2'])};
    const listeners = new Set<() => void>();
    const view = createAIGroupView({
        runtime: makeRuntime(group, listeners),
        getAIConfig: () => ({agents}),
        renderMarkdown: (t: string) => String(t),
        flash: () => {},
        groupHub: {list: () => []},
    });
    await withMounted(() => view, async (handle, host) => {
        group.__stream = {roundId: 'r1', agentName: '甲成员', agentColor: 'blue'};
        for (const fn of listeners) fn();
        // scheduleFlush 有 80ms 节流：等一拍让 flush 落地
        await new Promise((r) => setTimeout(r, 160));
        const streaming = host.children[0].querySelectorAll('.gc-msg-streaming');
        assert.equal(streaming.length, 1, '应渲染出一条流式发言行');
        const avatar = streaming[0].querySelector('.gc-avatar');
        assert.equal(avatar.textContent, '甲', '流式行头像取成员名首字母（memberInitial）');
        assert.ok(avatar.style.background, '流式行头像应有背景色（memberColorHex 的返回值）');
    });
});

// ─── ② deps 只放宿主能力：缺 flash / getAIConfig 也不能让 parts 抛错 ───

test('群聊视图：宿主不传 flash / getAIConfig 时用兜底值，parts 的无守卫直调不抛错', async () => {
    // 刻意不传 flash / getAIConfig / openMemberTab / showSessions / notifyFailure
    const group = {id: 'g1', title: '测试群', messages: [], events: [], meta: members(['a1'])};
    const view = createAIGroupView({runtime: makeRuntime(group, new Set()), groupHub: {list: () => []}} as any);
    await withMounted(() => view, (handle) => {
        assert.ok(handle, '缺可选宿主能力时仍应挂载');
    });
});

test('群聊视图：parts 的 deps 类型不再放行纯函数键（源码对账）', async () => {
    const {readSrc} = await import('../../_helpers/src-read.ts');
    const parts = readSrc('ai/group/ai-group-view-parts.ts');
    assert.match(parts, /import \{buildRichHtml, memberColorHex, memberInitial\} from '\.\/ai-group-ui-model\.ts';/,
        '三个纯函数必须从 ai-group-ui-model.ts import');
    assert.doesNotMatch(parts, /deps\.(buildRichHtml|memberColorHex|memberInitial)\b/,
        '纯函数不许再从 deps 读（宿主 deps 里没有它们）');
    assert.doesNotMatch(parts, /export type GroupViewPartsDeps = any;/,
        'parts 的 deps 类型不许退回 any（退回后键名抄错 tsc 抓不到）');
    const view = readSrc('ai/group/ai-group-view.ts');
    assert.doesNotMatch(view, /createGroupViewParts\(deps\)/,
        '不许把原始 deps 整包交给 parts——parts 里 flash / getAIConfig 是无守卫直调的，要传已兜底的版本');
});
