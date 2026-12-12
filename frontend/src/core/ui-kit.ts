// ui-kit.js：应用页面（外部工具 / 定时任务 / 操作记录 / 补丁库）共用的视觉原子。
//
// 只抽公共原子，不强制四页同构（用户取舍：各页定制，只统一视觉 token）。
// 纯 DOM 工厂：不 import 任何域模块，域模块可单向依赖本文件；依赖 core/ 的
// form-controls / icons / overlay-stack 三件既有设施，不引入任何新依赖。
//
// 约定：
// - 所有控件走 core/form-controls.js 工厂，不写裸原生控件。
// - 图标走 core/icons.js 的 iconSvg()，不内联 SVG。
// - 页面级浮层（detailDrawer）经 overlay-stack 注册，Esc 由栈序分发，不自挂全局监听。
// - 颜色只用主题变量（--panel2/--border/--text/--muted/--accent/--on-accent/--green/--red/--warn）。

import {createInput} from './ui/form-controls.ts';
import {createBadge} from './ui/badge.ts';
import {copyTextToClipboard} from './clipboard.ts';
import {randomIdSuffix} from './id.ts';
import {iconSvg} from './icons.ts';
import {overlayStack} from './ui/overlay-stack.ts';

/**
 * 页头：标题 + 一句话说明 + 右侧主操作区。
 * tip：标题右侧的说明点（图标 + hover 提示），用于放「警示 / 权限」这类不适合常驻正文的说明。
 * @param {{title?:string, desc?:string, actions?:HTMLElement[], tip?:{text?:string,label?:string,tone?:string,icon?:string}}} o 各字段缺省时代码侧有兜底（''）
 * @returns {HTMLElement}
 */
export function pageHeader(o: { title?: string; desc?: string; actions?: HTMLElement[]; tip?: { text?: string; label?: string; tone?: string; icon?: string }; } = {}): HTMLElement {
    const head = document.createElement('div');
    head.className = 'ap-head';
    const main = document.createElement('div');
    main.className = 'ap-head-main';
    const title = document.createElement('div');
    title.className = 'ap-head-title';
    title.textContent = String(o.title || '');
    if (o.tip && o.tip.text) title.appendChild(headerTip(o.tip));
    main.appendChild(title);
    if (o.desc) {
        const desc = document.createElement('div');
        desc.className = 'ap-head-desc';
        desc.textContent = String(o.desc);
        main.appendChild(desc);
    }
    head.appendChild(main);
    if (Array.isArray(o.actions) && o.actions.length) {
        const actions = document.createElement('div');
        actions.className = 'ap-head-actions';
        for (const el of o.actions) if (el) actions.appendChild(el);
        head.appendChild(actions);
    }
    return head;
}

// 标题旁的说明点：图标按钮 + 全局 [data-tip] 工具提示（不自建浮层）。
// tone=warn 用警示三角并着色，其余沿用信息图标；图标名可显式指定（须在 core/icons 注册）。
function headerTip(tip: { text?: string; label?: string; tone?: string; icon?: string }): HTMLElement {
    const tone = tip.tone === 'warn' ? 'warn' : 'info';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ap-head-tip ap-head-tip-' + tone;
    btn.dataset.tip = String(tip.text || '');
    // 与设置页 ⓘ 说明点同档：指到就出（普通 data-tip 要停留 1s，这里用户是特意来求解释的）
    btn.dataset.tipDelay = '0';
    btn.setAttribute('aria-label', String(tip.label || (tone === 'warn' ? '警示说明' : '说明')));
    btn.innerHTML = iconSvg(tip.icon || (tone === 'warn' ? 'warn' : 'info'), 14);
    return btn;
}

/**
 * 状态徽标的类名串（供「只换档位不重建节点」的就地改写用，见 settings-pane-external-tools 的
 * setSaveState）。与 statusBadge() 同一套类，避免就地改写时漏掉 .mi-badge 那一半。
 * @param {string} [tone]
 * @returns {string}
 */
export function statusBadgeClass(tone: string = 'neutral'): string {
    const safeTone = ['success', 'warn', 'danger', 'neutral'].includes(tone) ? tone : 'neutral';
    // neutral 档在 createBadge 里叫 muted；.ap-badge-* 是旧类名别名（app.css 两组选择器并列）
    return 'mi-badge ' + (safeTone === 'neutral' ? 'muted' : safeTone) + ' ap-badge ap-badge-' + safeTone;
}

/**
 * 状态徽标。tone ∈ success | warn | danger | neutral。
 *
 * 薄封装 core/badge.ts 的 createBadge —— 两个工厂产出**同一组类**，视觉只维护 app.css 的
 * `.mi-badge` 段一份（方案 §4「徽标」，P2 收口）。保留 `.ap-badge` / `.ap-badge-*` 兼容类：
 * ai.css 有 `:not(.ap-badge)` 的选择器依赖它，且仍有 DOM 直写点在用旧类名。
 * @param {string} text
 * @param {string} [tone]
 * @returns {HTMLElement}
 */
export function statusBadge(text: string, tone: string = 'neutral'): HTMLElement {
    const safeTone = ['success', 'warn', 'danger', 'neutral'].includes(tone) ? tone : 'neutral';
    const badge = createBadge({
        text,
        tone: safeTone === 'neutral' ? 'muted' : safeTone as 'success' | 'warn' | 'danger',
    });
    badge.className = statusBadgeClass(safeTone);
    return badge;
}

/**
 * 命令栏：搜索框（防抖）+ 筛选区 + 右侧动作区。
 * 返回 {element, input, setSearch}，setSearch 用于外部重置搜索词（不触发回调）。
 * @param {{placeholder?:string, debounceMs?:number, onSearch?:(v:string)=>void,
 *          filters?:HTMLElement[], actions?:HTMLElement[]}} o
 */
export function commandBar(o: { placeholder?: string; debounceMs?: number; onSearch?: (v: string) => void; filters?: HTMLElement[]; actions?: HTMLElement[]; } = {}) {
    const bar = document.createElement('div');
    bar.className = 'ap-cmdbar';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'ap-cmd-search';
    // 搜索图标：iconSvg 默认 14px，放进 16 网格的容器里尺寸合适
    searchWrap.insertAdjacentHTML('afterbegin', iconSvg('search', 14));
    const {element: input, control} = createInput({
        type: 'search',
        placeholder: String(o.placeholder || '搜索'),
        className: 'dlg-input ap-cmd-input',
        attrs: {'aria-label': String(o.placeholder || '搜索')},
    });
    searchWrap.appendChild(input);
    bar.appendChild(searchWrap);

    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    const debounceMs = Number(o.debounceMs) >= 0 ? Number(o.debounceMs) : 200;
    control.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            if (typeof o.onSearch === 'function') o.onSearch(control.value.trim());
        }, debounceMs);
    });

    if (Array.isArray(o.filters) && o.filters.length) {
        const filters = document.createElement('div');
        filters.className = 'ap-cmd-filters';
        for (const el of o.filters) if (el) filters.appendChild(el);
        bar.appendChild(filters);
    }
    if (Array.isArray(o.actions) && o.actions.length) {
        const actions = document.createElement('div');
        actions.className = 'ap-cmd-actions';
        for (const el of o.actions) if (el) actions.appendChild(el);
        bar.appendChild(actions);
    }

    return {
        element: bar,
        input: control,
        setSearch(v = '', fire = false) {
            clearTimeout(timer);
            control.value = String(v || '');
            if (fire && typeof o.onSearch === 'function') o.onSearch(control.value.trim());
        },
        destroy() { clearTimeout(timer); },
    };
}

/**
 * 筛选 chips：一组单选按钮，点击切换 active 并回调。
 * @param {{items?:Array<{value:string,label:string}>, value?:string, onChange?:(v:string)=>void}} o items 缺省不渲染 chips
 * @returns {{element:HTMLElement, setValue:(v:string)=>void}}
 */
export function filterChips(o: { items?: Array<{ value: string; label: string; }>; value?: string; onChange?: (v: string) => void; } = {}): { element: HTMLElement; setValue: (v: string) => void; } {
    const wrap = document.createElement('div');
    wrap.className = 'ap-chips';
    let current = String(o.value == null ? '' : o.value);
    
    const buttons: HTMLButtonElement[] = [];

    /** @param {string} v */
    function setValue(v: string) {
        current = String(v == null ? '' : v);
        for (const b of buttons) b.classList.toggle('active', b.dataset.value === current);
    }
    for (const item of (o.items || [])) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ap-chip';
        btn.dataset.value = String(item.value);
        btn.textContent = String(item.label);
        btn.addEventListener('click', () => {
            setValue(item.value);
            if (typeof o.onChange === 'function') o.onChange(String(item.value));
        });
        buttons.push(btn);
        wrap.appendChild(btn);
    }
    setValue(current);
    return {element: wrap, setValue};
}

/**
 * 状态块：空态 / 加载 / 错误 / 旧后端降级。kind ∈ empty | loading | error | info。
 * @param {string} kind
 * @param {string} text
 * @param {HTMLElement} [action] 可选 CTA
 * @returns {HTMLElement}
 */
export function stateBlock(kind: string, text: string, action?: HTMLElement): HTMLElement {
    const el = document.createElement('div');
    const safeKind = ['empty', 'loading', 'error', 'info'].includes(kind) ? kind : 'info';
    el.className = 'ap-state ap-state-' + safeKind;
    const label = document.createElement('span');
    label.className = 'ap-state-text';
    label.textContent = String(text || '');
    el.appendChild(label);
    if (action) el.appendChild(action);
    return el;
}

/**
 * 详情抽屉：右侧滑出面板，经 overlay-stack 注册（Esc 栈序关闭）。
 * 返回 {element, close, handle}；调用方负责 element 的挂载位置与 destroy。
 * @param {{title?:string, onClose?:()=>void, content?:HTMLElement}} o
 */
export function detailDrawer(o: { title?: string; onClose?: () => void; content?: HTMLElement; } = {}) {
    const el = document.createElement('div');
    el.className = 'ap-drawer';
    const head = document.createElement('div');
    head.className = 'ap-drawer-head';
    const title = document.createElement('div');
    title.className = 'ap-drawer-title';
    title.textContent = String(o.title || '详情');
    head.appendChild(title);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dlg-icon-btn ap-drawer-close';
    closeBtn.dataset.tip = '关闭（Esc）';
    closeBtn.setAttribute('aria-label', '关闭详情');
    closeBtn.insertAdjacentHTML('afterbegin', iconSvg('close', 14));
    head.appendChild(closeBtn);
    const body = document.createElement('div');
    body.className = 'ap-drawer-body';
    if (o.content) body.appendChild(o.content);
    el.append(head, body);

    let disposed = false;
    const handle = overlayStack.open({
        id: 'app-page-drawer-' + randomIdSuffix(6),
        kind: 'popover',
        el,
        onClose() {
            close();
            return true;
        },
    });
    function close() {
        if (disposed) return;
        disposed = true;
        handle.dispose();
        if (typeof o.onClose === 'function') o.onClose();
        if (el.parentNode) el.parentNode.removeChild(el);
    }
    closeBtn.addEventListener('click', close);
    return {element: el, body, close, handle};
}

// 完整时间 / 相对时间：统一到 core/humanize.js，这里 re-export 供应用页面沿用。
export {formatFullTime, relativeTime} from './humanize.ts';

/**
 * 复制按钮：点击把 text 写入剪贴板并 flash 反馈。
 * @param {() => string} getText
 * @param {{flash?:(msg:string,isError?:boolean)=>void, label?:string, tip?:string}} [o]
 */
export function copyButton(getText: () => string, o: { flash?: (msg: string, isError?: boolean) => void; label?: string; tip?: string; } = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dlg-icon-btn ap-copy-btn';
    btn.dataset.tip = String(o.tip || '复制');
    btn.setAttribute('aria-label', String(o.tip || '复制'));
    btn.insertAdjacentHTML('afterbegin', iconSvg('copy', 14));
    if (o.label) btn.appendChild(document.createTextNode(' ' + String(o.label)));
    btn.addEventListener('click', async () => {
        const text = typeof getText === 'function' ? String(getText() || '') : '';
        // 统一走 core/clipboard.js：应用页面拿不到 Go 绑定，这里只有 Web API 这一跳
        const ok = await copyTextToClipboard(text);
        if (typeof o.flash === 'function') o.flash(ok ? '已复制' : '复制失败', !ok);
    });
    return btn;
}

/**
 * 图标动作按钮：统一 data-tip + aria-label，消除「只有图标没有语义」的问题。
 * @param {{icon?:string, tip?:string, onClick?:()=>void, danger?:boolean, label?:string}} o onClick/tip 缺省时按钮降级为纯图标
 */
export function iconButton(o: { icon?: string; tip?: string; onClick?: () => void; danger?: boolean; label?: string; } = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dlg-icon-btn ap-icon-btn' + (o.danger ? ' ap-icon-btn-danger' : '');
    btn.dataset.tip = String(o.tip || '');
    btn.setAttribute('aria-label', String(o.tip || ''));
    btn.insertAdjacentHTML('afterbegin', iconSvg(String(o.icon || 'info'), 14));
    if (o.label) btn.appendChild(document.createTextNode(' ' + String(o.label)));
    if (typeof o.onClick === 'function') btn.addEventListener('click', o.onClick);
    return btn;
}
