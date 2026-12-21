// segmented-control.test.ts：通用单选分段控件契约测试（轻量 DOM 桩）。
// 只验证组件能力：选项/图标/徽标/禁用、受控值、回调、键盘、滑块与销毁；
// 不绑定任何业务，调用方自己决定选项和选中后做什么。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSegmentedControl} from '../../src/core/ui/segmented-control.ts';

function fakeEl(tag: string) {
    const classes = new Set<string>();
    let text = '';
    const node: any = {
        tag,
        className: '',
        textContent: '',
        children: [] as any[],
        dataset: {} as Record<string, string>,
        attrs: {} as Record<string, string>,
        style: {transition: '', width: '', height: '', transform: '', opacity: ''},
        listeners: {} as Record<string, Function>,
        parentNode: null,
        isConnected: true,
        offsetWidth: 40,
        offsetHeight: 28,
        offsetLeft: 0,
        offsetTop: 0,
        disabled: false,
        tabIndex: 0,
        type: '',
        title: '',
        innerHTML: '',
        classList: {
            add(...names: string[]) { for (const name of names) classes.add(name); },
            remove(...names: string[]) { for (const name of names) classes.delete(name); },
            contains(name: string) { return classes.has(name); },
        },
        append(...nodes: any[]) { for (const child of nodes) this.appendChild(child); },
        appendChild(child: any) {
            if (child.parentNode) child.parentNode.removeChild(child);
            this.children.push(child);
            child.parentNode = this;
            return child;
        },
        insertBefore(child: any, anchor: any) {
            if (child.parentNode) child.parentNode.removeChild(child);
            const index = anchor ? this.children.indexOf(anchor) : -1;
            if (index < 0) this.children.push(child);
            else this.children.splice(index, 0, child);
            child.parentNode = this;
            return child;
        },
        removeChild(child: any) {
            const index = this.children.indexOf(child);
            if (index >= 0) this.children.splice(index, 1);
            child.parentNode = null;
            return child;
        },
        replaceChildren(...nodes: any[]) {
            for (const child of this.children) child.parentNode = null;
            this.children = [];
            for (const child of nodes) this.appendChild(child);
        },
        remove() { this.parentNode?.removeChild(this); },
        contains(child: any) { return child === this || this.children.some((candidate) => candidate.contains(child)); },
        closest() { return null; },
        matches() { return false; },
        focus() { this.focused = true; },
        setAttribute(name: string, value: any) { this.attrs[name] = String(value); },
        getAttribute(name: string) { return this.attrs[name] ?? null; },
        removeAttribute(name: string) { delete this.attrs[name]; },
        addEventListener(type: string, fn: Function) { (this.listeners[type] ||= []).push(fn); },
        removeEventListener(type: string, fn: Function) {
            const list = this.listeners[type] || [];
            const index = list.indexOf(fn);
            if (index >= 0) list.splice(index, 1);
        },
        dispatch(type: string, event: any = {}) { for (const fn of this.listeners[type] || []) fn(event); },
    };
    Object.defineProperty(node, 'textContent', {
        get() { return text; },
        set(value) { text = String(value); },
    });
    Object.defineProperty(node, 'className', {
        get() { return [...classes].join(' '); },
        set(value) {
            classes.clear();
            for (const name of String(value).split(/\s+/).filter(Boolean)) classes.add(name);
        },
    });
    return node;
}

const frames: FrameRequestCallback[] = [];
(globalThis as any).requestAnimationFrame = (fn: FrameRequestCallback) => { frames.push(fn); return frames.length; };
(globalThis as any).cancelAnimationFrame = () => {};
(globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
(globalThis as any).document = {createElement: (tag: string) => fakeEl(tag)} as any;

function flushFrame(): void {
    const pending = frames.splice(0);
    for (const fn of pending) fn(0);
}

function click(control: ReturnType<typeof createSegmentedControl>, value: string): void {
    const button = control.getButtons().find((candidate) => candidate.dataset.value === value)!;
    const event = {target: {closest: () => button}};
    (control.element as any).dispatch('click', event);
}

test('渲染 tablist/tab、图标、徽标与自定义属性，iconOnly 不显示 label', () => {
    const control = createSegmentedControl([
        {value: 'a', label: '已安装', icon: 'puzzle', badge: 5, dataset: {seg: 'installed'}, attrs: {id: 'installed-tab'}},
        {value: 'b', label: '市场', icon: 'download'},
    ], {value: 'a', ariaLabel: '插件中心', iconOnly: true, className: 'host-class'});
    const root = control.element as any;
    assert.equal(root.attrs.role, 'tablist');
    assert.equal(root.attrs['aria-label'], '插件中心');
    assert.equal(control.element.className.includes('host-class'), true);
    assert.equal(control.element.className.includes('seg-ctl-icon-only'), true);
    const [first, second] = control.getButtons() as any[];
    assert.equal(first.attrs.role, 'tab');
    assert.equal(first.attrs['aria-selected'], 'true');
    assert.equal(first.attrs['aria-label'], '已安装');
    assert.equal(first.attrs.id, 'installed-tab');
    assert.equal(first.dataset.seg, 'installed');
    assert.equal(first.children[0].className, 'seg-ctl-icon');
    assert.match(first.children[0].innerHTML, /<svg/);
    assert.equal(first.children[1].className, 'seg-ctl-badge');
    assert.equal(first.children[1].textContent, '5');
    assert.equal(first.children.some((child) => child.className === 'seg-ctl-label'), false);
    assert.equal(second.attrs['aria-selected'], 'false');
    assert.equal(second.tabIndex, -1);
});

test('受控选中值：点击回调、静默 setValue、非法值保持原值', () => {
    const changes: string[] = [];
    const control = createSegmentedControl([
        {value: 'a', label: 'A'},
        {value: 'b', label: 'B'},
        {value: 'c', label: 'C', disabled: true},
    ], {value: 'a', reselectable: true, onChange: (value) => changes.push(value)});
    click(control, 'b');
    assert.equal(control.getValue(), 'b');
    assert.deepEqual(changes, ['b']);
    assert.equal(control.setValue('a'), true);
    assert.deepEqual(changes, ['b'], 'setValue 默认静默');
    assert.equal(control.setValue('missing'), false);
    assert.equal(control.setValue('c'), false);
    assert.equal(control.getValue(), 'a');
    click(control, 'c');
    assert.equal(control.getValue(), 'a');
    click(control, 'a');
    assert.deepEqual(changes, ['b', 'a'], 'reselectable 允许重复点击当前项并触发回调');
});

test('radio 语义、整组禁用与重新启用', () => {
    const control = createSegmentedControl([{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], {
        value: 'b', semantics: 'radio', ariaLabel: '模式',
    });
    const root = control.element as any;
    assert.equal(root.attrs.role, 'radiogroup');
    assert.equal((control.getButtons()[1] as any).attrs['aria-checked'], 'true');
    control.setDisabled(true);
    assert.equal(root.attrs['aria-disabled'], 'true');
    assert.equal(control.getButtons().every((button) => button.disabled), true);
    click(control, 'a');
    assert.equal(control.getValue(), 'b');
    control.setDisabled(false);
    assert.equal(root.attrs['aria-disabled'], undefined);
    click(control, 'a');
    assert.equal(control.getValue(), 'a');
});

test('键盘导航：radio 默认激活、tabs 手动激活、Home/End 与禁用项跳过', () => {
    const radio = createSegmentedControl([
        {value: 'a', label: 'A'}, {value: 'x', label: 'X', disabled: true}, {value: 'b', label: 'B'},
    ], {value: 'a', semantics: 'radio'});
    const [a, , b] = radio.getButtons() as any[];
    (radio.element as any).dispatch('keydown', {target: {closest: () => a}, key: 'ArrowRight', preventDefault() {}});
    assert.equal(radio.getValue(), 'b');
    assert.equal(b.focused, true);
    (radio.element as any).dispatch('keydown', {target: {closest: () => b}, key: 'Home', preventDefault() {}});
    assert.equal(radio.getValue(), 'a');

    const tabs = createSegmentedControl([{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], {value: 'a'});
    const [ta, tb] = tabs.getButtons() as any[];
    (tabs.element as any).dispatch('keydown', {target: {closest: () => ta}, key: 'ArrowRight', preventDefault() {}});
    assert.equal(tabs.getValue(), 'a');
    assert.equal(tb.focused, true);
    (tabs.element as any).dispatch('keydown', {target: {closest: () => tb}, key: 'End', preventDefault() {}});
    assert.equal(tabs.getValue(), 'a');
});

test('滑块：初始定位、点击滑动、hover 不前移、尺寸更新与销毁', () => {
    const control = createSegmentedControl([{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], {value: 'a'});
    const thumb = control.element.children[0] as any;
    const [a, b] = control.getButtons() as any[];
    a.offsetLeft = 2; a.offsetTop = 2;
    b.offsetLeft = 44; b.offsetTop = 2;
    flushFrame();
    assert.equal(thumb.style.transform, 'translate(2px, 2px)');
    assert.equal(thumb.style.opacity, '1');

    // hover 只提亮文字，滑块不动（曾经会做「悬停预览」，误触感强）
    (control.element as any).dispatch('pointerover', {target: {closest: () => b}});
    flushFrame();
    assert.equal(thumb.style.transform, 'translate(2px, 2px)', '指针悬停不移动滑块');
    assert.equal(control.getValue(), 'a', '悬停不改选中值');

    click(control, 'b');
    flushFrame();
    assert.equal(thumb.style.transform, 'translate(44px, 2px)');
    assert.equal(thumb.style.transition, '', '切换时恢复 CSS 滑动过渡');
    b.offsetWidth = 64;
    control.refreshThumb();
    flushFrame();
    assert.equal(thumb.style.width, '64px');
    assert.equal(thumb.style.transition, '', '尺寸校正后恢复 CSS 过渡，下一次切换仍可动画');

    control.destroy();
    const root = control.element as any;
    assert.deepEqual(root.listeners.click, []);
    assert.deepEqual(root.listeners.keydown, []);
    assert.equal(root.listeners.pointerover, undefined, '不再注册 hover 监听（滑块只跟随选中项）');
});

test('setItems / updateItem 保留当前值并刷新徽标，allowEmpty 支持无选中项', () => {
    const control = createSegmentedControl([{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], {value: 'b'});
    control.updateItem('b', {badge: 9});
    assert.equal((control.getButtons()[1] as any).children.at(-1).textContent, '9');
    control.setItems([{value: 'a', label: 'A', dataset: {seg: 'x'}, attrs: {title: 'old'}}, {value: 'b', label: 'B'}], 'a');
    control.updateItem('a', {dataset: {}, attrs: {}});
    assert.equal((control.getButtons()[0] as any).dataset.seg, undefined, '收缩 dataset 时旧键必须移除');
    assert.equal((control.getButtons()[0] as any).attrs.title, undefined, '收缩 attrs 时旧键必须移除');
    control.setItems([{value: 'a', label: 'A'}, {value: 'c', label: 'C'}]);
    assert.equal(control.getValue(), 'a', '旧选中值消失时回落到第一项');
    assert.equal(control.getButtons().length, 2);
    assert.equal(control.element.children[0].className, 'seg-ctl-thumb', 'setItems 后滑块仍在首位');

    const empty = createSegmentedControl([{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], {allowEmpty: true});
    assert.equal(empty.getValue(), '');
    assert.equal(empty.getButtons()[0].tabIndex, 0, '无选中项时首项仍可键盘到达');
    assert.equal(empty.getButtons()[1].tabIndex, -1, '无选中项时 roving tabindex 只留一个入口');
    empty.setDisabled(true);
    assert.equal(empty.setValue(''), false, '整组禁用时空值也不能写入');
    empty.setDisabled(false);
    assert.equal(empty.setValue(''), false);
    flushFrame();
    assert.equal((empty.element.children[0] as any).style.opacity, '0');
});

test('样式与主题令牌：滑块过渡、减少动态效果、深浅对称', () => {
    // 2026-12-21 起公共组件底子统一住在 styles/components/（见 window-style-guard.mjs）。
    const css = readFileSync(new URL('../../src/styles/components/buttons.css', import.meta.url), 'utf8');
    const themes = JSON.parse(readFileSync(new URL('../../src/core/theme/themes.json', import.meta.url), 'utf8'));
    assert.match(css, /\.seg-ctl-thumb \{[^}]*transition:\s*transform var\(--dur-2\)/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.seg-ctl-thumb \{ transition: none; \}/);
    for (const theme of themes.uiThemes.filter((item: any) => item.id === 'dark' || item.id === 'light')) {
        for (const key of ['--seg-ctl-track-bg', '--seg-ctl-active-bg', '--seg-ctl-active-line', '--seg-ctl-active-shadow']) {
            assert.equal(typeof theme.vars[key], 'string', `${theme.id} 缺 ${key}`);
        }
    }
});
