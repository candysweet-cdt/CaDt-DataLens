// select-dropdown.ts：共享单选下拉的触发器、选项和浮层生命周期。
// 动态控件和静态 HTML 共用一个 Portal，原生 select 保存值与事件。
import {iconSvg} from '../../icons.ts';
import {overlayStack} from '../overlay-stack.ts';

// 浮层几何约束（间距 / 边距 / 高度与宽度下限）。
type SSPopLimits = {
    gap: number;
    edge: number;
    maxHeight: number;
    minWidth: number;
};
type SSPopRect = { width: number; height: number; left: number; top: number; bottom: number; };
type SSPopViewport = { width: number; height: number; };
// 增强实例（sel = 原生 select 值真源；wrap/btn = 触发器；observer 监听 options 增删）。
type SelectInstance = {
    sel: HTMLSelectElement;
    wrap: HTMLElement;
    btn: HTMLButtonElement;
    label: HTMLElement;
};
// 截断检测的片段信息（scrollWidth 与 clientWidth 的差值超过容差即截断）。
type SSSpanInfo = { text: string | null; truncated: boolean; };
export const SS_POP_LIMITS: SSPopLimits = {gap: 6, edge: 8, maxHeight: 320, minWidth: 160};
// 允许弹层超宽时的默认倍数（相对触发器宽度）；未开启时浮层与触发器同宽（旧行为）。
export const SS_POP_WIDEN_DEFAULT = 1.5;
// 浮层宽度可选参数：contentWidth = 量到的内容自然宽度；widenRatio = 允许超宽的倍数上限（≤1 视为不允许）。
export type SSPopWidthOptions = { contentWidth?: number; widenRatio?: number };

// 纯函数：浮层宽度。
// 默认 = max(最小宽度, 触发器宽度)：与触发器同宽，长选项靠省略号 + tooltip 补全。
// 传 widenRatio > 1 时允许比触发器宽：按内容自然宽度取宽，上限为触发器宽度 × ratio；
// 两种模式都受视口边界约束（不溢出屏幕）。
/** @param {SSPopRect} rect @param {SSPopViewport} viewport @param {SSPopLimits} [limits] @param {SSPopWidthOptions} [options] @returns {number} */
export function computePopWidth(rect: SSPopRect, viewport: SSPopViewport, limits: SSPopLimits = SS_POP_LIMITS, options: SSPopWidthOptions = {}): number {
    const maxByViewport = Math.max(0, viewport.width - limits.edge * 2);
    const base = Math.max(rect.width, limits.minWidth);
    const ratio = Number(options.widenRatio);
    if (!(ratio > 1)) return Math.min(base, maxByViewport);
    const cap = Math.min(Math.max(base, rect.width * ratio), maxByViewport);
    const content = Number(options.contentWidth);
    const wanted = Number.isFinite(content) ? Math.max(base, content) : base;
    return Math.min(wanted, cap);
}

// 纯函数：给定触发器矩形 / 视口 / 浮层自然高度，算出浮层几何。
// 规则：优先向下；下方放不下且上方更宽裕时向上；高度同时受 maxHeight 与可用空间约束。
/** @param {SSPopRect} rect @param {SSPopViewport} viewport @param {number} naturalHeight @param {SSPopLimits} [limits] @param {SSPopWidthOptions} [options] @returns {{width: number, height: number, left: number, top: number, up: boolean}} */
export function computePopGeometry(rect: SSPopRect, viewport: SSPopViewport, naturalHeight: number, limits: SSPopLimits = SS_POP_LIMITS, options: SSPopWidthOptions = {}): { width: number; height: number; left: number; top: number; up: boolean; } {
    const {gap, edge, maxHeight} = limits;
    const width = computePopWidth(rect, viewport, limits, options);
    const below = Math.max(0, viewport.height - rect.bottom - gap - edge);
    const above = Math.max(0, rect.top - gap - edge);
    const wanted = Math.min(Math.max(0, naturalHeight), maxHeight);
    const up = below < wanted && above > below;
    const available = up ? above : below;
    const height = Math.min(wanted, available);
    const left = Math.max(edge, Math.min(rect.left, viewport.width - width - edge));
    const top = up
        ? Math.max(edge, rect.top - gap - height)
        : Math.max(edge, Math.min(rect.bottom + gap, viewport.height - edge - height));
    return {width, height, left, top, up};
}

// 浮层超宽倍数：读 data-pop-widen / data-pop-widen-max（createSelect 的
// popWiden / popWidenMax 也落到这两个属性，静态声明与动态创建共用一套读取）。
// 未声明 / 'false' / '0' → 0（不超宽，保持旧行为）；倍数缺失或非法 → SS_POP_WIDEN_DEFAULT。
/** @param {HTMLSelectElement} sel @returns {number} */
export function widenRatioOf(sel: HTMLSelectElement): number {
    const flag = sel.getAttribute('data-pop-widen');
    if (flag == null || flag === 'false' || flag === '0') return 0;
    const ratio = parseFloat(String(sel.getAttribute('data-pop-widen-max') || ''));
    return Number.isFinite(ratio) && ratio > 1 ? ratio : SS_POP_WIDEN_DEFAULT;
}

// 选项文本拆分：option.text 是主标题（也是触发器显示值），
// data-subtitle 存在时浮层多渲染一行副标题。没有该属性的选项保持原来的单行样式。
// 纯函数，便于单测；调用方只认这个约定，不猜任何分隔符。
/** @param {HTMLOptionElement | null} option @returns {{title: string, subtitle: string}} */
export function optionLabelParts(option: HTMLOptionElement | null): { title: string; subtitle: string; } {
    return {
        title: option ? String(option.text || '') : '',
        subtitle: option && option.dataset ? String(option.dataset.subtitle || '') : '',
    };
}

// tooltip 文本组装（纯函数）：spans 为 [{text, truncated}]，只保留被截断的片段、\n 分行
// （全局 tooltip 气泡对 \n 走 pre-line 换行）。返回空串 = 没有截断，调用方应移除 data-tip。
/** @param {ReadonlyArray<SSSpanInfo | null> | null} spans @returns {string} */
export function tipTextFromSpans(spans: ReadonlyArray<SSSpanInfo | null> | null): string {
    const hit = (spans || []).filter((s) => s && s.truncated && s.text);
    return hit.length ? hit.map((s) => String(( (s) as (SSSpanInfo)).text)).join('\n') : '';
}

// 截断判定容差：子像素取整误差不算截断
const TIP_TOLERANCE = 1;
// 截断文本的「补全文」气泡属于明确求值（用户就是想看被省略的是什么），比普通 data-tip 的
// 停留窗口（700ms）短一档；仍不用 0，避免鼠标掠过下拉框时冒泡。
const TIP_DELAY_MS = 260;

// 按 selectors 顺序找第一个命中的片段组做截断检测，被截断才挂 data-tip（完整文本 \n 分行）。
// 富选项先查 .ss-main/.ss-sub（各自独立截断），单行选项落到 .ss-label；全程无截断则移除。
/** @param {HTMLElement} el @param {ReadonlyArray<string>} selectors */
function syncTipFromSpans(el: HTMLElement, selectors: ReadonlyArray<string>) {
    const apply = (text: string) => {
        if (!text) {
            el.removeAttribute('data-tip');
            el.removeAttribute('data-tip-delay');
            return;
        }
        el.dataset.tip = text;
        el.dataset.tipDelay = String(TIP_DELAY_MS);
    };
    for (const sel of selectors) {
        const nodes = [...el.querySelectorAll(sel)];
        if (!nodes.length) continue;
        apply(tipTextFromSpans(nodes.map((n) => ({
            text: n.textContent,
            truncated: n.scrollWidth > n.clientWidth + TIP_TOLERANCE,
        }))));
        return;
    }
    apply('');
}

const POP_ID = 'set-select-pop';

const instances = new WeakMap<HTMLSelectElement, SelectInstance>();

let popEl: HTMLElement | null = null;

let active: SelectInstance | null = null;
let activeIndex = -1;
let typeahead = '';
let typeaheadTimer: ReturnType<typeof setTimeout> | 0 = 0;
let rafId = 0;
// 浮层的弹层栈条目（openInstance/setSelectCloseAll 收口）

let selectStackHandle: ReturnType<typeof overlayStack.open> | null = null;
let anchorObserver: MutationObserver | null = null;

// ---- 全局浮层（唯一 DOM 节点，挂 body，绕过所有 overflow 裁剪） ----
function ensurePop() {
    if (popEl && popEl.isConnected) return popEl;
    popEl = document.createElement('div');
    popEl.id = POP_ID;
    popEl.className = 'set-select-pop';
    popEl.setAttribute('role', 'listbox');
    popEl.setAttribute('aria-label', '选项');
    popEl.tabIndex = -1;
    popEl.addEventListener('keydown', onPopKeydown);
    popEl.addEventListener('mousemove', onPopHover);
    document.body.appendChild(popEl);
    return popEl;
}

/** @returns {HTMLButtonElement[]} */
function itemNodes() {
    return popEl ? [...( (popEl.querySelectorAll('.ss-opt')) as (NodeListOf<HTMLButtonElement>))] : [];
}

/** @param {SelectInstance} inst */
function refresh(inst: SelectInstance) {
    const sel = inst.sel;
    inst.label.textContent = sel.options[sel.selectedIndex]
        ? optionLabelParts(sel.options[sel.selectedIndex]).title : '';
    const disabled = !!sel.disabled;
    inst.btn.disabled = disabled;
    inst.wrap.classList.toggle('is-disabled', disabled);
    if (disabled && active === inst) setSelectCloseAll();
}

/** @param {SelectInstance} inst */
function renderOptions(inst: SelectInstance) {
    const pop = ensurePop();
    pop.innerHTML = '';
    let group = '';
    [...inst.sel.options].forEach((option, idx) => {
        const parent = option.parentElement;
        // tagName==='OPTGROUP' 时按 optgroup 取 label（HTMLElement 上没有该成员）
        const g = parent && parent.tagName === 'OPTGROUP' ? (( (parent) as (HTMLOptGroupElement)).label || '') : '';
        if (g !== group) {
            group = g;
            if (g) {
                const head = document.createElement('div');
                head.className = 'ss-group';
                head.textContent = g;
                head.setAttribute('role', 'presentation');
                pop.appendChild(head);
            }
        }
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ss-opt' + (option.selected ? ' selected' : '');
        item.id = 'ss-opt-' + idx;
        item.dataset.index = String(idx);
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', option.selected ? 'true' : 'false');
        item.disabled = !!option.disabled;
        const {title, subtitle} = optionLabelParts(option);
        const text = document.createElement('span');
        text.className = 'ss-label';
        if (subtitle) {
            item.classList.add('ss-opt-rich');
            const main = document.createElement('span');
            main.className = 'ss-main';
            main.textContent = title;
            const sub = document.createElement('span');
            sub.className = 'ss-sub';
            sub.textContent = subtitle;
            text.append(main, sub);
        } else {
            text.textContent = title;
        }
        item.appendChild(text);
        if (option.selected) {
            const check = document.createElement('span');
            check.className = 'ss-check';
            check.innerHTML = iconSvg('check', 12);
            item.appendChild(check);
        }
        item.addEventListener('click', () => pick(inst, idx));
        pop.appendChild(item);
    });
    if (!inst.sel.options.length) {
        const empty = document.createElement('div');
        empty.className = 'ss-empty';
        empty.textContent = '无可用选项';
        pop.appendChild(empty);
    }
}

// ---- 定位 ----
function positionActive() {
    if (!active || !popEl) return;
    const viewport = {width: window.innerWidth, height: window.innerHeight};
    const rect = active.btn.getBoundingClientRect();
    const widenRatio = widenRatioOf(active.sel);
    const widthOptions: SSPopWidthOptions = {widenRatio};
    const scroll = popEl.scrollTop;
    popEl.style.maxHeight = 'none';
    popEl.style.overflowY = 'hidden';
    popEl.classList.toggle('ss-wrap', widenRatio > 1);
    // 允许超宽时先量内容自然宽度：width:max-content 让整行文本撑开、max-width 截住上限，
    // 得到的宽度再交回纯函数（触发器宽度 × ratio 与视口双重约束）；多出的文本由 .ss-wrap 换行。
    if (widenRatio > 1) {
        const capByTrigger = Math.max(rect.width * widenRatio, SS_POP_LIMITS.minWidth);
        popEl.style.width = 'max-content';
        popEl.style.maxWidth = Math.min(capByTrigger, Math.max(0, viewport.width - SS_POP_LIMITS.edge * 2)) + 'px';
        widthOptions.contentWidth = popEl.offsetWidth;
        popEl.style.maxWidth = '';
    }
    popEl.style.width = computePopWidth(rect, viewport, SS_POP_LIMITS, widthOptions) + 'px';
    const natural = popEl.offsetHeight;
    const geo = computePopGeometry(rect, viewport, natural, SS_POP_LIMITS, widthOptions);
    popEl.style.width = geo.width + 'px';
    popEl.style.left = geo.left + 'px';
    popEl.style.top = geo.top + 'px';
    popEl.style.maxHeight = geo.height + 'px';
    popEl.style.overflowY = natural > geo.height + 1 ? 'auto' : 'hidden';
    popEl.scrollTop = scroll; // 重定位不打断列表内部滚动位置
    popEl.classList.toggle('up', geo.up);
    // 几何定稿后才检测截断（滚动条出现会再挤掉几像素宽度），被省略号截断的选项挂 data-tip
    itemNodes().forEach((item) => syncTipFromSpans(item, ['.ss-main, .ss-sub', '.ss-label']));
}

function scheduleReposition() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (active) positionActive();
    });
}

/** @param {Event} e */
function onViewportChange(e: Event) {
    if (!active) return;
    if (e && e.target === popEl) return; // 面板内部滚动不改位置
    if (!active.wrap.isConnected) { setSelectCloseAll(); return; }
    const r = active.btn.getBoundingClientRect();
    if (!r.width || r.bottom <= SS_POP_LIMITS.edge || r.top >= window.innerHeight - SS_POP_LIMITS.edge) {
        setSelectCloseAll();
        return;
    }
    scheduleReposition();
}

// ---- 键盘 / 焦点 ----
/** @param {number} idx @param {boolean} [scroll=true] */
function setActiveIndex(idx: number, scroll: boolean = true) {
    const items = itemNodes();
    if (!items.length) return;
    const next = Math.max(0, Math.min(items.length - 1, idx));
    if (activeIndex === next && items[next].classList.contains('ss-focus')) return;
    activeIndex = next;
    items.forEach((el, i) => el.classList.toggle('ss-focus', i === next));
    const node = items[next];
    if (popEl && node) {
        popEl.setAttribute('aria-activedescendant', node.id);
        if (scroll) {
            const top = node.offsetTop;
            const bottom = top + node.offsetHeight;
            if (top < popEl.scrollTop) popEl.scrollTop = top - 4;
            else if (bottom > popEl.scrollTop + popEl.clientHeight) popEl.scrollTop = bottom - popEl.clientHeight + 4;
        }
    }
}

/** @param {number} delta */
function moveActive(delta: number) {
    const items = itemNodes();
    if (!items.length) return;
    let i = activeIndex < 0 ? (delta > 0 ? -1 : 0) : activeIndex;
    for (let n = 0; n < items.length; n++) {
        i = (i + delta + items.length) % items.length;
        if (!items[i].disabled) break;
    }
    setActiveIndex(i);
}

/** @param {boolean} first */
function jumpToEdge(first: boolean) {
    const items = itemNodes();
    let idx = -1;
    if (first) idx = items.findIndex((el) => !el.disabled);
    else for (let i = items.length - 1; i >= 0; i--) if (!items[i].disabled) { idx = i; break; }
    if (idx >= 0) setActiveIndex(idx);
}

/** @param {string} ch */
function typeaheadTo(ch: string) {
    clearTimeout(typeaheadTimer);
    typeahead += ch.toLowerCase();
    typeaheadTimer = setTimeout(() => { typeahead = ''; }, 600);
    const items = itemNodes();
    // .ss-opt 文本由 renderOptions 注入，textContent 按非空 string 取值
    const hit = items.findIndex((el) => !el.disabled && ( (el.textContent) as (string)).trim().toLowerCase().startsWith(typeahead));
    if (hit >= 0) setActiveIndex(hit);
}

/** @param {KeyboardEvent} e */
function onPopKeydown(e: KeyboardEvent) {
    if (!active) return;
    switch (e.key) {
        case 'ArrowDown': e.preventDefault(); moveActive(1); break;
        case 'ArrowUp': e.preventDefault(); moveActive(-1); break;
        case 'Home': e.preventDefault(); jumpToEdge(true); break;
        case 'End': e.preventDefault(); jumpToEdge(false); break;
        case 'Enter':
        case ' ': {
            e.preventDefault();
            const items = itemNodes();
            const node = items[activeIndex];
            if (node && !node.disabled) pick(active, Number(node.dataset.index));
            break;
        }
        case 'Tab': {
            e.preventDefault();
            const btn = active.btn;
            setSelectCloseAll();
            btn.focus({preventScroll: true});
            break;
        }
        default:
            if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) typeaheadTo(e.key);
    }
}

/** @param {MouseEvent} e */
function onPopHover(e: MouseEvent) {
    if (!active) return;
    // e.target 可能是非 Element 节点，先收窄再沿用原有 closest 探测；命中项按按钮取 disabled
    const target =  (e.target) as (Element | null);
    const node = target && target.closest ? ( (target.closest('.ss-opt')) as (HTMLButtonElement)) : null;
    if (!node || node.disabled) return;
    const items = itemNodes();
    const idx = items.indexOf(node);
    if (idx >= 0) setActiveIndex(idx, false);
}

/** @param {SelectInstance} inst @returns {(e: KeyboardEvent) => void} */
function onBtnKeydown(inst: SelectInstance): (e: KeyboardEvent) => void {
    return (e) => {
        const sel = inst.sel;
        if (e.key === 'Escape') { setSelectCloseAll(); return; }
        let step = 0;
        if (e.key === 'ArrowDown') step = 1;
        else if (e.key === 'ArrowUp') step = -1;
        else if (e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            const list = [...sel.options];
            if (!list.length) return;
            const idx = e.key === 'Home'
                ? list.findIndex((o) => !o.disabled)
                : list.reduce((acc, o, i) => (!o.disabled ? i : acc), 0);
            selectOption(inst, idx);
            return;
        }
        if (!step) return;
        // 关闭状态下的 ↑↓ 沿用旧习惯：直接换值并派发 change
        e.preventDefault();
        let idx = sel.selectedIndex < 0 ? (step > 0 ? -1 : 0) : sel.selectedIndex;
        for (let n = 0; n < sel.options.length; n++) {
            idx = (idx + step + sel.options.length) % sel.options.length;
            if (!sel.options[idx].disabled) break;
        }
        selectOption(inst, idx);
    };
}

// ---- 值提交 / 开合 ----
function selectOption(inst: SelectInstance, idx: number) {
    const option = inst.sel.options[idx];
    if (!option || option.disabled || inst.sel.disabled) return false;
    if (inst.sel.selectedIndex !== idx) {
        inst.sel.selectedIndex = idx;
        inst.sel.dispatchEvent(new Event('input', {bubbles: true}));
        inst.sel.dispatchEvent(new Event('change', {bubbles: true}));
    }
    return true;
}

function pick(inst: SelectInstance, idx: number) {
    if (!selectOption(inst, idx)) return;
    if (active === inst) setSelectCloseAll();
    if (!active && inst.btn.isConnected) inst.btn.focus({preventScroll: true});
}

/** @param {SelectInstance} inst */
function openInstance(inst: SelectInstance) {
    if (inst.sel.disabled) return;
    if (active === inst) { setSelectCloseAll(); return; }
    const r = inst.btn.getBoundingClientRect();
    // 触发器滚出视口（例如程序化 click 到隐藏行的下拉）时不打开，避免浮层飘在窗口外
    if (!r.width || r.bottom <= SS_POP_LIMITS.edge || r.top >= window.innerHeight - SS_POP_LIMITS.edge) {
        setSelectCloseAll();
        return;
    }
    setSelectCloseAll();
    active = inst;
    activeIndex = -1;
    typeahead = '';
    inst.wrap.classList.add('open');
    inst.btn.setAttribute('aria-expanded', 'true');
    inst.sel.dataset.ssOpen = '1';
    const pop = ensurePop();
    renderOptions(inst);
    pop.classList.add('open');
    pop.style.visibility = 'hidden';
    positionActive();
    pop.style.visibility = '';
    setActiveIndex(Math.max(0, inst.sel.selectedIndex), false);
    document.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    pop.focus({preventScroll: true});
    anchorObserver = new MutationObserver((records) => {
        if (!inst.wrap.isConnected || records.some(({target, type}) =>
            type === 'attributes' && target !== pop && target.contains(inst.wrap) && !inst.btn.getClientRects().length)) {
            setSelectCloseAll();
        }
    });
    anchorObserver.observe(document.body, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'],
    });
    selectStackHandle = overlayStack.open({
        id: POP_ID, kind: 'popover', el: pop, anchor: inst.wrap, closeOnOutsideClick: true,
        onClose: () => {
            const btn = active && active.btn;
            const restore = !!popEl && document.activeElement === popEl;
            setSelectCloseAll();
            if (restore && btn?.isConnected) btn.focus({preventScroll: true});
            return true;
        },
    });
}

function setSelectCloseAll() {
    const inst = active;
    if (selectStackHandle) {
        selectStackHandle.dispose();
        selectStackHandle = null;
    }
    anchorObserver?.disconnect();
    anchorObserver = null;
    if (popEl) {
        popEl.classList.remove('open');
        popEl.removeAttribute('aria-activedescendant');
        popEl.innerHTML = '';
        popEl.style.visibility = '';
    }
    document.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    clearTimeout(typeaheadTimer);
    active = null;
    activeIndex = -1;
    if (inst) {
        inst.sel.dataset.ssOpen = '';
        inst.wrap.classList.remove('open');
        inst.btn.setAttribute('aria-expanded', 'false');
    }
}

// HTMLSelectElement 的属性赋值不会发出事件。为已挂载的值真源同步按钮，
// 兼容设置页、运行配置等仍通过原生接口写 value / selectedIndex 的调用。
function bindValueAccessors(inst: SelectInstance) {
    for (const key of ['value', 'selectedIndex']) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, key);
        if (!descriptor?.get || !descriptor.set) continue;
        const {get, set} = descriptor;
        Object.defineProperty(inst.sel, key, {
            configurable: true,
            get() { return get.call(this); },
            set(value) {
                set.call(this, value);
                refreshOptions(inst);
            },
        });
    }
}

function refreshOptions(inst: SelectInstance) {
    refresh(inst);
    if (active !== inst) return;
    renderOptions(inst);
    positionActive();
    setActiveIndex(Math.max(0, inst.sel.selectedIndex), false);
}

export function refreshSelect(sel: HTMLSelectElement | null) {
    const inst = sel && instances.get(sel);
    if (inst) refreshOptions(inst);
}

export function attachSelectDropdown(sel: HTMLSelectElement, wrap: HTMLElement) {
    if (sel.multiple || sel.size > 1) throw new Error('统一下拉仅支持单选');
    wrap.className = 'set-select ' + sel.className;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'set-select-btn';
    btn.tabIndex = sel.tabIndex;
    btn.setAttribute('role', 'combobox');
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', POP_ID);
    const ariaLabel = sel.getAttribute('aria-label') || sel.title || sel.dataset.tip || sel.labels?.[0]?.textContent?.trim();
    const labelledBy = sel.getAttribute('aria-labelledby');
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (labelledBy) btn.setAttribute('aria-labelledby', labelledBy);
    const label = document.createElement('span');
    label.className = 'ss-label';
    const chev = document.createElement('span');
    chev.className = 'ss-chev';
    chev.innerHTML = iconSvg('chevron-down', 12);
    btn.append(label, chev);
    wrap.appendChild(btn);
    sel.classList.add('set-select-native');
    const inst: SelectInstance = {sel, wrap, btn, label};
    instances.set(sel, inst);
    bindValueAccessors(inst);
    btn.addEventListener('click', () => openInstance(inst));
    btn.addEventListener('keydown', onBtnKeydown(inst));
    const syncBtnTip = () => {
        if (btn.getAttribute('aria-expanded') === 'true') { btn.removeAttribute('data-tip'); return; }
        // select 原则：不挂描述性 tooltip。只保留 syncTipFromSpans 的「截断文字补全文」气泡，
        // 不再把 sel.dataset.tip / title 复制成触发按钮的气泡（aria-label 仍照常用于无障碍）。
        syncTipFromSpans(btn, ['.ss-label']);
    };
    btn.addEventListener('mouseover', syncBtnTip);
    btn.addEventListener('focus', syncBtnTip);
    sel.addEventListener('change', () => refresh(inst));
    new MutationObserver(() => refreshOptions(inst)).observe(sel, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['disabled', 'selected', 'value', 'label', 'data-subtitle', 'data-pop-widen', 'data-pop-widen-max'],
    });
    refresh(inst);
}

// 静态声明保留原节点和 id，便于设置页等原有绑定继续通过原生 select 读写。
export function mountStaticSelects(root: ParentNode = document) {
    root.querySelectorAll<HTMLSelectElement>('select[data-app-select]').forEach((sel) => {
        if (instances.has(sel)) return;
        const wrap = document.createElement('div');
        sel.after(wrap);
        attachSelectDropdown(sel, wrap);
    });
}
