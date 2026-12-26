// select.ts：统一下拉的控制器——持有状态、开合、键盘、搜索与定位。
// 面板是全局单例（#set-select-pop），同一时刻只有一个实例打开；打开时按模式重建内部子树
// （搜索框 / 列表 / 脚注），关闭时清空。收口走 overlayStack（Esc 栈序 + 外点关闭），
// 定位走 select-model 的纯函数（与旧 select-dropdown 的几何逐值一致，align 默认 auto）。
//
// 值真源是内部 selected 集合。原生 select 只是影子：单选劫持 value/selectedIndex 的 setter
// 承接旧调用方的直接赋值，多选逐 option.selected 回写；用户提交时写影子并派发一次
// input/change，程序化写入静默（不回调 onChange，见设计稿 §8 的事件矩阵）。

import {overlayStack} from '../overlay-stack.ts';
import {isComposingKey} from '../../keymap.ts';
import {createAllRow, createSearchInput, createTrigger, renderFoot, renderOptions, syncAllRow, syncTrigger} from './select-dom.ts';
import type {TriggerParts} from './select-dom.ts';
import {
    buildChange, computePanelGeometry, computePanelWidth, countSelectable, edgeEnabledIndex,
    filterItems, groupItems, nextEnabledIndex, normalizeItems, orderedItems, orderedValues,
    resolveSearchable, resolveTriggerText, widenRatioFromOptions, widenRatioOf,
} from './select-model.ts';
import type {SelectGroup} from './select-model.ts';
import type {
    SelectChange, SelectControl, SelectOption, SelectOptions, SelectValue, SelectWidthOptions,
} from './select-types.ts';
import {SELECT_ICON_SIZE, SELECT_LIMITS, SELECT_WIDEN_DEFAULT} from './select-types.ts';

const PANEL_ID = 'set-select-pop';

type PanelParts = {
    search: HTMLInputElement | null;
    allRow: HTMLButtonElement | null;
    list: HTMLElement;
    foot: HTMLElement | null;
};

type Instance = {
    o: SelectOptions;
    dom: TriggerParts;
    native: HTMLSelectElement | null;
    items: SelectOption[];
    selected: Set<SelectValue>;
    groups: SelectGroup[];
    flat: SelectOption[];
    disabled: boolean;
    searchInput: HTMLInputElement | null;
    activeIndex: number;
    typeahead: string;
    typeaheadTimer: ReturnType<typeof setTimeout> | 0;
    handle: { dispose: Function; } | null;
    bindings: Array<() => void>;
    /** 原生 options 的内容签名：外部改 DOM 时用来判断「真的变了」再重建，避免自写自读的循环。 */
    nativeSig: string;
};

let panelEl: HTMLElement | null = null;
let parts: PanelParts | null = null;
let active: Instance | null = null;
let stackHandle: { dispose: Function; } | null = null;
let anchorObserver: MutationObserver | null = null;
let rafId = 0;

/** 影子 select → 实例，供 refreshSelect 等旧入口找回核心。 */
const byNative = new WeakMap<HTMLSelectElement, Instance>();
/** 实例 → 控制对象，供 destroy 后清理。 */
const controls = new WeakMap<Instance, SelectControl>();

// ---- 面板（全局单例） ----

function ensurePanel(): HTMLElement {
    if (panelEl && panelEl.isConnected) return panelEl;
    panelEl = document.createElement('div');
    panelEl.id = PANEL_ID;
    panelEl.className = 'set-select-pop';
    panelEl.setAttribute('role', 'listbox');
    panelEl.setAttribute('aria-label', '选项');
    panelEl.tabIndex = -1;
    panelEl.addEventListener('keydown', onPanelKeydown);
    document.body.appendChild(panelEl);
    return panelEl;
}

/** 按当前模式重建面板内部结构；单选不建搜索与脚注。 */
function buildPanel(inst: Instance): PanelParts {
    const panel = ensurePanel();
    panel.innerHTML = '';
    // 面板宽度由 positionActive 的 widen 计算决定（默认 1 倍触发器宽，超宽文本断行），
    // 不再挂 .ss-wrap：断行是 .ss-opt .ss-label 的默认样式，与是否超宽无关。
    // 多选面板里还有搜索框与全选 checkbox，容器不能是 listbox（listbox 只允许 option/group），
    // 改成 dialog，由内层 .ss-list 承担 listbox 语义。
    panel.setAttribute('role', inst.o.multiple ? 'dialog' : 'listbox');
    panel.setAttribute('aria-multiselectable', inst.o.multiple ? 'true' : 'false');

    const searchable = resolveSearchable(inst.o, inst.items.length);
    let search: HTMLInputElement | null = null;
    if (searchable) {
        search = createSearchInput(inst.o);
        search.value = '';
        search.addEventListener('input', () => {
            renderList(inst);
            positionActive();
        });
        search.addEventListener('keydown', onSearchKeydown);
        search.addEventListener('compositionstart', () => {
            inst.typeahead = '\u0000';
        });
        search.addEventListener('compositionend', () => {
            inst.typeahead = '';
            renderList(inst);
            positionActive();
        });
        panel.append(search);
    }
    inst.searchInput = search;

    // 全选行：多选默认展示（selectAll 显式 false 才关），放在搜索框下、列表上，
    // 不随列表滚动；点击作用于「当前筛选结果」。
    const showAll = inst.o.selectAll == null ? !!inst.o.multiple : !!inst.o.selectAll;
    let allRow: HTMLButtonElement | null = null;
    if (showAll) {
        allRow = createAllRow(() => toggleAll(inst));
        panel.append(allRow);
    }

    const list = document.createElement('div');
    list.className = 'ss-list';
    if (inst.o.multiple) {
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-multiselectable', 'true');
        list.setAttribute('aria-label', '选项');
    }
    panel.append(list);

    let foot: HTMLElement | null = null;
    if (inst.o.multiple) {
        foot = document.createElement('div');
        foot.className = 'ss-foot';
        panel.append(foot);
    }
    parts = {search, allRow, list, foot};
    return parts;
}

// ---- 渲染 ----

function renderList(inst: Instance): void {
    if (!parts) return;
    const query = inst.searchInput ? inst.searchInput.value : '';
    inst.groups = filterItems(inst.items, query, {
        search: inst.o.search,
        scope: inst.o.searchScope,
        groupBy: inst.o.groupBy,
    });
    const prevValue = inst.flat[inst.activeIndex] ? inst.flat[inst.activeIndex].value : '';
    inst.flat = renderOptions(parts.list, inst.groups, {
        multiple: !!inst.o.multiple,
        selected: inst.selected,
        iconSize: inst.o.iconSize == null ? SELECT_ICON_SIZE : inst.o.iconSize,
        onPick: (value) => pick(inst, value),
        onHover: (index) => setActiveIndex(inst, index, false),
        brandIconRenderer: inst.o.brandIconRenderer,
    }, inst.o.emptyText == null ? (inst.o.multiple ? '无匹配项' : '无可用选项') : String(inst.o.emptyText));
    // 重绘后按值找回高亮（多选勾选后面板不关，键盘位置不该丢）；
    // 搜索命中后若原高亮已被过滤掉，自动落到首条结果，Enter 可直接选中。
    const keep = prevValue ? inst.flat.findIndex((it) => it.value === prevValue) : -1;
    if (keep >= 0) setActiveIndex(inst, keep, false);
    else if (query.trim() && inst.flat.length) setActiveIndex(inst, 0, false);
    else inst.activeIndex = -1;
    syncAllRowIfNeeded(inst);
    renderFootIfNeeded(inst);
}

function renderFootIfNeeded(inst: Instance): void {
    if (!parts || !parts.foot) return;
    renderFoot(parts.foot, {count: inst.selected.size}, {
        onClear: () => {
            if (!inst.selected.size) return;
            const removed = orderedValues(inst.items, inst.selected)[0];
            inst.selected.clear();
            commit(inst, {removed, source: 'user'}, false);
        },
    });
}

/** 当前筛选结果里可选中的项（全选的作用域）。 */
function visibleSelectable(inst: Instance): SelectOption[] {
    return inst.groups.flatMap((g) => g.items).filter((it) => !it.disabled);
}

function syncAllRowIfNeeded(inst: Instance): void {
    if (!parts || !parts.allRow) return;
    const visible = visibleSelectable(inst);
    const picked = visible.filter((it) => inst.selected.has(it.value)).length;
    syncAllRow(parts.allRow, {
        all: visible.length > 0 && picked === visible.length,
        some: picked > 0 && picked < visible.length,
        disabled: visible.length === 0,
    });
}

/** 全选 / 取消全选当前筛选结果（受 maxSelected 约束）。 */
function toggleAll(inst: Instance): void {
    const visible = visibleSelectable(inst);
    if (!visible.length) return;
    const allPicked = visible.every((it) => inst.selected.has(it.value));
    if (allPicked) {
        for (const it of visible) inst.selected.delete(it.value);
    } else {
        const max = inst.o.maxSelected;
        for (const it of visible) {
            if (max != null && inst.selected.size >= max) break;
            inst.selected.add(it.value);
        }
    }
    commit(inst, {source: 'user'}, false);
}

/** 同步触发器文案与开合态。 */
function syncTriggerText(inst: Instance): void {
    const picked = orderedItems(inst.items, inst.selected);
    syncTrigger(inst.dom, resolveTriggerText(picked, inst.o), {open: active === inst, disabled: inst.disabled});
}

// ---- 影子 select ----

/** 新建影子 select（无 optgroup，扁平映射 items）。 */
function buildNative(inst: Instance): HTMLSelectElement {
    const sel = document.createElement('select');
    sel.className = 'set-select-native';
    if (inst.o.multiple) sel.multiple = true;
    if (inst.o.id) sel.id = inst.o.id + '-native';
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    inst.dom.element.append(sel);
    return sel;
}

/** 把 items/selected 写回影子；emit=true 时派发 input+change（用户提交路径）。 */
function syncNative(inst: Instance, emit: boolean): void {
    const sel = inst.native;
    if (!sel) return;
    // 接管的原生 select 是调用方的数据源（可能带 optgroup / data-subtitle，也可能被外部遍历），
    // 结构与 items 一致时只同步 selected，不重建；只有 setItems 换了候选才重建。
    const same = sel.options.length === inst.items.length
        && [...sel.options].every((node, i) => node.value === inst.items[i].value);
    if (!same) {
        sel.innerHTML = '';
        for (const opt of inst.items) {
            const node = document.createElement('option');
            node.value = opt.value;
            node.textContent = opt.label == null ? opt.value : opt.label;
            node.selected = inst.selected.has(opt.value);
            if (opt.disabled) node.disabled = true;
            sel.append(node);
        }
    } else {
        [...sel.options].forEach((node) => { node.selected = inst.selected.has(node.value); });
    }
    inst.nativeSig = nativeSignature(sel);
    if (emit) {
        sel.dispatchEvent(new Event('input', {bubbles: true}));
        sel.dispatchEvent(new Event('change', {bubbles: true}));
    }
}

/** 单选影子：劫持 value/selectedIndex，让旧调用方的直接赋值同步到核心。 */
function bindNativeAccessors(inst: Instance): void {
    const sel = inst.native;
    if (!sel || inst.o.multiple) return;
    for (const key of ['value', 'selectedIndex'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, key);
        if (!descriptor?.get || !descriptor.set) continue;
        const {get, set} = descriptor;
        Object.defineProperty(sel, key, {
            configurable: true,
            get(this: HTMLSelectElement) { return get.call(this); },
            set(this: HTMLSelectElement, value: any) {
                set.call(this, value);
                // 旧调用方会先 replaceChildren 换 options 再赋值（form-controls 的 setOptions），
                // 所以这里必须按当前 DOM 重建候选，而不是只改选中集合。
                refreshFromNative(this);
            },
        });
    }
}

// ---- 提交 ----

function commit(inst: Instance, delta: { added?: SelectValue; removed?: SelectValue; source: 'user' | 'api'; }, emit: boolean): void {
    syncNative(inst, emit);
    syncTriggerText(inst);
    if (active === inst) renderList(inst);
    const change = buildChange(inst.items, inst.selected, delta.source, delta);
    if (delta.source === 'user' && typeof inst.o.onChange === 'function') inst.o.onChange(change);
}

/** 用户点击/键盘选中一行。 */
function pick(inst: Instance, value: SelectValue): void {
    const opt = inst.items.find((it) => it.value === value);
    if (!opt || opt.disabled) return;
    if (inst.o.multiple) {
        const had = inst.selected.has(value);
        if (!had && inst.o.maxSelected != null && inst.selected.size >= inst.o.maxSelected) return;
        if (had && inst.o.minSelected != null && inst.selected.size <= inst.o.minSelected) return;
        if (had) inst.selected.delete(value);
        else inst.selected.add(value);
        commit(inst, had ? {removed: value, source: 'user'} : {added: value, source: 'user'}, true);
        return;
    }
    if (inst.selected.size === 1 && inst.selected.has(value)) {
        closeActive();
        return;
    }
    inst.selected.clear();
    inst.selected.add(value);
    commit(inst, {added: value, source: 'user'}, true);
    if (inst.o.closeOnPick !== false) closeActive();
}

// ---- 键盘 ----

function setActiveIndex(inst: Instance, index: number, scroll: boolean = true): void {
    if (!parts) return;
    const rows = [...parts.list.querySelectorAll<HTMLButtonElement>('.ss-opt')];
    if (!rows.length) return;
    const next = Math.max(0, Math.min(rows.length - 1, index));
    inst.activeIndex = next;
    rows.forEach((row, i) => row.classList.toggle('ss-focus', i === next));
    const node = rows[next];
    const owner = (inst.o.multiple && parts.list) ? parts.list : panelEl;
    if (owner) owner.setAttribute('aria-activedescendant', node.id || (node.id = 'ss-opt-' + next));
    if (scroll && parts.list) {
        const top = node.offsetTop;
        const bottom = top + node.offsetHeight;
        if (top < parts.list.scrollTop) parts.list.scrollTop = top - 4;
        else if (bottom > parts.list.scrollTop + parts.list.clientHeight) {
            parts.list.scrollTop = bottom - parts.list.clientHeight + 4;
        }
    }
}

function moveActive(inst: Instance, delta: number): void {
    const idx = nextEnabledIndex(inst.flat, inst.activeIndex, delta);
    if (idx >= 0) setActiveIndex(inst, idx);
}

function onPanelKeydown(e: KeyboardEvent): void {
    const inst = active;
    if (!inst) return;
    // 搜索框内的按键由 onSearchKeydown 独占处理（事件会冒泡到面板，避免方向键/Enter 重复消费）
    if (e.target === inst.searchInput) return;
    switch (e.key) {
        case 'ArrowDown': e.preventDefault(); moveActive(inst, 1); break;
        case 'ArrowUp': e.preventDefault(); moveActive(inst, -1); break;
        case 'Home': {
            e.preventDefault();
            const idx = edgeEnabledIndex(inst.flat, true);
            if (idx >= 0) setActiveIndex(inst, idx);
            break;
        }
        case 'End': {
            e.preventDefault();
            const idx = edgeEnabledIndex(inst.flat, false);
            if (idx >= 0) setActiveIndex(inst, idx);
            break;
        }
        case 'Enter':
        case ' ': {
            e.preventDefault();
            const node = inst.flat[inst.activeIndex];
            if (node) pick(inst, node.value);
            break;
        }
        case 'Tab': {
            e.preventDefault();
            const trigger = inst.dom.trigger;
            closeActive();
            if (trigger.isConnected) trigger.focus({preventScroll: true});
            break;
        }
        case 'Escape':
            break; // 归 overlay-stack 按层序退
        default: {
            if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
            // 带搜索框（单选/多选）：直接打字即开始筛选，用户不必先点一下搜索框
            if (inst.searchInput) {
                e.preventDefault();
                inst.searchInput.focus({preventScroll: true});
                inst.searchInput.value = e.key;
                renderList(inst);
                positionActive();
                return;
            }
            e.preventDefault();
            typeaheadTo(inst, e.key);
        }
    }
}

function onSearchKeydown(e: KeyboardEvent): void {
    const inst = active;
    if (!inst || isComposingKey(e)) return;
    if (e.key === 'Escape') return; // 归 overlay-stack
    if (e.key === 'Tab') {
        closeActive();
        return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(inst, 1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(inst, -1); return; }
    if (e.key === 'Enter') {
        const node = inst.flat[inst.activeIndex];
        if (node) { e.preventDefault(); pick(inst, node.value); }
    }
}

function typeaheadTo(inst: Instance, ch: string): void {
    clearTimeout(inst.typeaheadTimer);
    inst.typeahead += ch.toLowerCase();
    inst.typeaheadTimer = setTimeout(() => { inst.typeahead = ''; }, 600);
    const hit = inst.flat.findIndex((it) => !it.disabled
        && String(it.label == null ? it.value : it.label).trim().toLowerCase().startsWith(inst.typeahead));
    if (hit >= 0) setActiveIndex(inst, hit);
}

// ---- 定位 ----

function positionActive(): void {
    const inst = active;
    if (!inst || !panelEl) return;
    const viewport = {width: window.innerWidth, height: window.innerHeight};
    const rect = inst.dom.trigger.getBoundingClientRect();
    const widthMode = inst.o.panelWidth;
    const widthRatio = Number(inst.o.widthRatio);
    // 宽度优先级：widthRatio（触发器宽 × 固定倍率）> panelWidth（'trigger' 同宽 / 数字固定像素 / 'content' 按内容）
    // > widen（'data-pop-widen' 同义，默认 0 = 触发器宽，超宽文本断行不截断）。
    let fixedWidth = Number.isFinite(widthRatio) && widthRatio > 0 ? rect.width * widthRatio : 0;
    if (!fixedWidth && widthMode === 'trigger') fixedWidth = rect.width;
    else if (!fixedWidth && typeof widthMode === 'number' && widthMode > 0) fixedWidth = widthMode;
    // 'content'：宽度只由内容决定，上限放宽到视口（不受默认 1 倍与 widen 倍数限制）
    const ratio = widthMode === 'content'
        ? Math.max(SELECT_WIDEN_DEFAULT, viewport.width / Math.max(1, rect.width))
        : widenRatioFromOptions(inst.o);
    const widthOptions: SelectWidthOptions = {
        widenRatio: ratio,
        align: inst.o.align || 'auto',
        ...(fixedWidth > 0 ? {fixedWidth} : {}),
    };
    const listScroll = parts ? parts.list.scrollTop : 0;
    panelEl.style.maxHeight = 'none';
    panelEl.style.overflowY = 'hidden';
    if (ratio > 1 && !fixedWidth) {
        const capByTrigger = Math.max(rect.width * ratio, SELECT_LIMITS.minWidth);
        panelEl.style.width = 'max-content';
        panelEl.style.maxWidth = Math.min(capByTrigger, Math.max(0, viewport.width - SELECT_LIMITS.edge * 2)) + 'px';
        widthOptions.contentWidth = panelEl.offsetWidth;
        panelEl.style.maxWidth = '';
    }
    panelEl.style.width = computePanelWidth(rect, viewport, SELECT_LIMITS, widthOptions) + 'px';
    const natural = panelEl.offsetHeight;
    const geo = computePanelGeometry(rect, viewport, natural, SELECT_LIMITS, widthOptions);
    panelEl.style.width = geo.width + 'px';
    panelEl.style.left = geo.left + 'px';
    panelEl.style.top = geo.top + 'px';
    // 未超限时不设 maxHeight：offsetHeight 是整数，而行高 1.35×13px = 17.55px 这类小数会累积，
    // 一旦把 maxHeight 钉在取整后的高度，.ss-list 就比内容少零点几像素，两行也会冒出滚动条。
    // 只有真的超出可用空间（clipped）才限高，让 .ss-list 去滚。
    const clipped = natural > geo.height + 0.5;
    panelEl.style.maxHeight = clipped ? geo.height + 'px' : 'none';
    panelEl.style.overflowY = 'hidden'; // 滚动交给 .ss-list，面板本身不滚
    if (parts && listScroll) parts.list.scrollTop = listScroll;
    panelEl.classList.toggle('up', geo.up);
}

function scheduleReposition(): void {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (active) positionActive();
    });
}

function onViewportChange(e: Event): void {
    const inst = active;
    if (!inst) return;
    // 面板内部滚动（.ss-list）不改位置：否则每次滚轮都会重定位，而重定位前要把 maxHeight
    // 临时置 none 重新测量，列表高度一变就把 scrollTop 钳回 0——表现为「滚不动」。
    const target = e ? (e.target as Node | null) : null;
    if (target && panelEl && (target === panelEl || panelEl.contains(target))) return;
    if (!inst.dom.trigger.isConnected) { closeActive(); return; }
    const r = inst.dom.trigger.getBoundingClientRect();
    if (!r.width || r.bottom <= SELECT_LIMITS.edge || r.top >= window.innerHeight - SELECT_LIMITS.edge) {
        closeActive();
        return;
    }
    scheduleReposition();
}

// ---- 开合 ----

function openInstance(inst: Instance): void {
    if (inst.disabled || active === inst) return;
    const r = inst.dom.trigger.getBoundingClientRect();
    if (!r.width || r.bottom <= SELECT_LIMITS.edge || r.top >= window.innerHeight - SELECT_LIMITS.edge) return;
    closeActive();
    active = inst;
    inst.activeIndex = -1;
    inst.typeahead = '';
    buildPanel(inst);
    renderList(inst);
    syncTriggerText(inst);
    const panel = ensurePanel();
    panel.classList.add('open');
    panel.style.visibility = 'hidden';
    positionActive();
    panel.style.visibility = '';
    setActiveIndex(inst, Math.max(0, inst.selected.size ? inst.flat.findIndex((it) => inst.selected.has(it.value)) : -1), false);
    document.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    (inst.searchInput || panel).focus({preventScroll: true});
    anchorObserver = new MutationObserver((records) => {
        if (!inst.dom.trigger.isConnected || records.some(({target, type}) =>
            type === 'attributes' && target !== panel && target.contains(inst.dom.element) && !inst.dom.trigger.getClientRects().length)) {
            closeActive();
        }
    });
    anchorObserver.observe(document.body, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'],
    });
    stackHandle = overlayStack.open({
        id: PANEL_ID, kind: 'popover', el: panel, anchor: inst.dom.element, closeOnOutsideClick: true,
        onClose: () => {
            const trigger = active && active.dom.trigger;
            const restore = !!panelEl && panelEl.contains(document.activeElement);
            closeActive();
            if (restore && trigger?.isConnected) trigger.focus({preventScroll: true});
            return true;
        },
    });
    if (typeof inst.o.onOpen === 'function') inst.o.onOpen();
}

function closeActive(): void {
    const inst = active;
    if (stackHandle) { stackHandle.dispose(); stackHandle = null; }
    anchorObserver?.disconnect();
    anchorObserver = null;
    if (panelEl) {
        panelEl.classList.remove('open', 'up');
        panelEl.removeAttribute('aria-activedescendant');
        panelEl.innerHTML = '';
    }
    document.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    parts = null;
    active = null;
    if (inst) {
        inst.searchInput = null;
        syncTriggerText(inst);
        if (typeof inst.o.onClose === 'function') inst.o.onClose();
    }
}

// ---- 构造 ----

function createCore(o: SelectOptions, native: HTMLSelectElement | null, wrapClass: string, existingWrap?: HTMLElement): SelectControl {
    const dom = createTrigger(o, wrapClass, existingWrap);
    const items = normalizeItems(o.items);
    const selected = new Set<SelectValue>();
    const wanted = Array.isArray(o.values) ? o.values : (o.value != null ? [o.value] : []);
    for (const v of wanted) {
        const key = String(v);
        if (items.some((it) => it.value === key)) selected.add(key);
    }

    const inst: Instance = {
        o, dom, native: null, items, selected,
        groups: groupItems(items, o.groupBy),
        flat: items,
        disabled: !!o.disabled,
        searchInput: null,
        activeIndex: -1,
        typeahead: '',
        typeaheadTimer: 0,
        handle: null,
        bindings: [],
        nativeSig: '',
    };

    if (native) {
        inst.native = native;
        native.classList.add('set-select-native');
        if (o.id) native.id = o.id;
        dom.element.append(native);
    } else {
        inst.native = buildNative(inst);
    }
    byNative.set(inst.native, inst);
    bindNativeAccessors(inst);
    syncNative(inst, false);
    syncTriggerText(inst);
    // 运行时填充的静态 select（预设、模型列表…）接管时还是空的：监听原生 options 变化，
    // 内容签名变了才重建候选。旧 select-dropdown 靠同一个 MutationObserver 兜住这类场景。
    if (native) {
        const observer = new MutationObserver(() => refreshFromNative(native));
        observer.observe(native, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ['disabled', 'selected', 'value', 'label', 'data-subtitle', 'data-brand-icon', 'data-keywords'],
        });
        inst.bindings.push(() => observer.disconnect());
    }

    const onTriggerClick = () => { if (active === inst) closeActive(); else openInstance(inst); };
    const onTriggerKeydown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { closeActive(); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!active) {
                openInstance(inst);
                return;
            }
            moveActive(inst, e.key === 'ArrowDown' ? 1 : -1);
        }
    };
    dom.trigger.addEventListener('click', onTriggerClick);
    dom.trigger.addEventListener('keydown', onTriggerKeydown);
    inst.bindings.push(() => dom.trigger.removeEventListener('click', onTriggerClick));
    inst.bindings.push(() => dom.trigger.removeEventListener('keydown', onTriggerKeydown));

    const control: SelectControl = {
        element: dom.element,
        get control() { return inst.native as HTMLSelectElement; },
        get value() {
            const picked = orderedValues(inst.items, inst.selected);
            return picked.length ? picked[0] : null;
        },
        get values() { return orderedValues(inst.items, inst.selected); },
        get selectedItems() { return orderedItems(inst.items, inst.selected); },
        setValue(v: SelectValue | null) {
            inst.selected.clear();
            if (v != null && inst.items.some((it) => it.value === String(v))) inst.selected.add(String(v));
            syncNative(inst, false);
            syncTriggerText(inst);
            if (active === inst) renderList(inst);
        },
        setValues(vs: SelectValue[]) {
            inst.selected.clear();
            for (const v of Array.isArray(vs) ? vs : []) {
                const key = String(v);
                if (inst.items.some((it) => it.value === key)) inst.selected.add(key);
            }
            syncNative(inst, false);
            syncTriggerText(inst);
            if (active === inst) renderList(inst);
        },
        setItems(next: SelectOptions['items']) {
            inst.items = normalizeItems(next);
            inst.groups = groupItems(inst.items, o.groupBy);
            const known = new Set(inst.items.map((it) => it.value));
            for (const v of [...inst.selected]) if (!known.has(v)) inst.selected.delete(v);
            syncNative(inst, false);
            syncTriggerText(inst);
            if (active === inst) { buildPanel(inst); renderList(inst); positionActive(); }
        },
        setDisabled(next: boolean) {
            inst.disabled = !!next;
            dom.trigger.disabled = inst.disabled;
            dom.element.classList.toggle('is-disabled', inst.disabled);
            if (inst.disabled && active === inst) closeActive();
        },
        configure(opts) {
            if (!opts) return;
            if (opts.searchable !== undefined) inst.o.searchable = opts.searchable;
            if (opts.placeholder != null) inst.o.searchPlaceholder = String(opts.placeholder);
            if (opts.scope) inst.o.searchScope = opts.scope;
            if (opts.brandIconRenderer) inst.o.brandIconRenderer = opts.brandIconRenderer;
            if (active === inst) {
                buildPanel(inst);
                renderList(inst);
                positionActive();
                inst.searchInput?.focus({preventScroll: true});
            }
        },
        open() { openInstance(inst); },
        close() { if (active === inst) closeActive(); },
        destroy() {
            if (active === inst) closeActive();
            for (const off of inst.bindings) off();
            inst.bindings = [];
            if (inst.native) byNative.delete(inst.native);
            dom.element.remove();
        },
    };
    controls.set(inst, control);
    return control;
}

/** 新建下拉（影子 select 由核心创建）。 */
export function createSelect(o: SelectOptions = {}): SelectControl {
    return createCore(o, null, 'set-select' + (o.className ? ' ' + o.className : ''));
}

/**
 * 接管一个已存在的原生 select：保留其节点与 options 结构（调用方可能遍历 sel.options），
 * 只把它降为隐藏影子。静态声明与旧 createSelect 都走这条路径。
 */
export function adoptNativeSelect(sel: HTMLSelectElement, wrap: HTMLElement): SelectControl {
    const items: SelectOption[] = [];
    let selectedValues: SelectValue[] = [];
    for (const opt of [...sel.options]) {
        items.push(optionFromNative(opt));
        if (opt.selected) selectedValues.push(String(opt.value));
    }
    const multiple = sel.multiple || sel.size > 1;
    const widen = widenRatioOf(sel);
    const widthRatio = parseFloat(String(sel.getAttribute('data-pop-width') || ''));
    // 搜索框：由 data-searchable 声明（form-controls 的 createSelect 会把 searchable 落到这里）。
    // 未声明时保持旧行为（不装搜索框），存量 60+ 处调用点不受影响。
    const searchableAttr = String(sel.getAttribute('data-searchable') || '');
    const searchPlaceholder = String(sel.getAttribute('data-search-placeholder') || '');
    const searchScope = String(sel.getAttribute('data-search-scope') || '');
    const o: SelectOptions = {
        items,
        multiple,
        ...(multiple ? {values: selectedValues} : {value: selectedValues[0]}),
        disabled: sel.disabled,
        id: sel.id || undefined,
        className: sel.className,
        title: sel.getAttribute('aria-label') || sel.title || undefined,
        ...(widen > 1 ? {widen} : {}),
        ...(Number.isFinite(widthRatio) && widthRatio > 0 ? {widthRatio} : {}),
        ...(searchableAttr === 'auto' ? {searchable: 'auto' as const} : (searchableAttr ? {searchable: true} : {})),
        ...(searchPlaceholder ? {searchPlaceholder} : {}),
        ...(searchScope === 'extended' || searchScope === 'all' ? {searchScope} : {}),
    };
    wrap.className = 'set-select' + (sel.className ? ' ' + sel.className : '');
    return createCore(o, sel, wrap.className, wrap);
}

/** 按影子 select 找回控制对象（旧 refreshSelect 用）。 */
export function instanceOfNative(sel: HTMLSelectElement): { control: SelectControl; inst: Instance; } | null {
    const inst = byNative.get(sel);
    const control = inst && controls.get(inst);
    return inst && control ? {control, inst} : null;
}

/** 用原生 select 当前的 options 重建核心候选（外部直接改 DOM 后调用）。 */
/** 原生 option → 核心选项（含副标题 / 品牌图标 / 搜索别名）。 */
function optionFromNative(opt: HTMLOptionElement): SelectOption {
    const group = opt.parentElement && opt.parentElement.tagName === 'OPTGROUP'
        ? ((opt.parentElement as HTMLOptGroupElement).label || '')
        : '';
    const data = opt.dataset || {};
    const desc = data.subtitle ? String(data.subtitle) : '';
    const brandIcon = data.brandIcon ? String(data.brandIcon) : '';
    const keywords = data.keywords ? String(data.keywords).trim().split(/\s+/).filter(Boolean) : [];
    return {
        value: String(opt.value),
        label: String(opt.text || opt.value),
        ...(desc ? {desc} : {}),
        ...(group ? {group} : {}),
        ...(brandIcon ? {brandIcon} : {}),
        ...(keywords.length ? {keywords} : {}),
        ...(opt.disabled ? {disabled: true} : {}),
    };
}

/** 原生 options 的内容签名（值 / 文本 / 选中 / 禁用 / 副标题 / 品牌图标 / 别名），用于变更检测。 */
function nativeSignature(sel: HTMLSelectElement): string {
    const parts: string[] = [];
    for (const opt of [...sel.options]) {
        parts.push([
            opt.value, opt.text, opt.selected ? '1' : '0', opt.disabled ? '1' : '0',
            (opt.dataset && opt.dataset.subtitle) || '',
            (opt.dataset && opt.dataset.brandIcon) || '',
            (opt.dataset && opt.dataset.keywords) || '',
        ].join('\u0000'));
    }
    return parts.join('\u0001');
}

export function refreshFromNative(sel: HTMLSelectElement): void {
    const found = instanceOfNative(sel);
    if (!found) return;
    const {inst} = found;
    const sig = nativeSignature(sel);
    if (sig === inst.nativeSig) return;
    inst.nativeSig = sig;
    const items: SelectOption[] = [];
    const selectedValues: SelectValue[] = [];
    for (const opt of [...sel.options]) {
        items.push(optionFromNative(opt));
        if (opt.selected) selectedValues.push(String(opt.value));
    }
    inst.items = items;
    inst.groups = groupItems(items, inst.o.groupBy);
    inst.selected.clear();
    for (const v of selectedValues) inst.selected.add(v);
    syncTriggerText(inst);
    if (active === inst) { renderList(inst); positionActive(); }
}

/** 关闭当前打开的下拉（外点/切页等场景）。 */
export function closeActiveSelect(): void {
    closeActive();
}
