// block-toolbar.ts：块浮动工具条纯渲染组件测试（轻量 DOM 桩，套路同 badge.test）。
// 组件只负责渲染：建钮、挂 tooltip/aria-label、拦截点击冒泡并回调调用方；
// 业务（复制什么、打开什么）一律不在这里，桩里用记录回调验证透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createBlockToolbar} from '../../src/core/ui/block-toolbar.ts';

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
