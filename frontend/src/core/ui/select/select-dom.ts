// select-dom.ts：统一下拉的渲染层——输入状态，输出 DOM，不持有状态、不挂全局监听。
// 触发器与选项沿用旧 select-dropdown 的类名（.set-select / .ss-opt / .ss-label / .ss-check），
// 多选只是在同一套行结构上加 .ss-opt-multi（方块勾位 + order 提前），不再单独维护一套面板。
//
// 单选与多选的视觉差异全部由 CSS 承担：
//   · 单选 .ss-check 在行尾、仅选中时显示（勾号）
//   · 多选 .ss-check 用 order:-1 提到行首、始终显示（空框 / 填充）

import {iconSvg} from '../../icons.ts';
import type {SelectOption, SelectOptions, SelectValue} from './select-types.ts';
import {SELECT_ICON_SIZE} from './select-types.ts';
import type {SelectGroup} from './select-model.ts';

/** 渲染上下文：状态由控制器给，渲染层只读。 */
export interface RenderContext {
    multiple: boolean;
    selected: ReadonlySet<SelectValue>;
    iconSize: number;
    /** 点击一行（已处理 disabled）。 */
    onPick: (value: SelectValue) => void;
    /** 悬停/聚焦高亮（键盘导航用）。 */
    onHover?: (index: number) => void;
}

/** 触发器三件套。element 是挂进布局的容器，trigger 是按钮，labelEl 是文案槽。 */
export interface TriggerParts {
    element: HTMLElement;
    trigger: HTMLButtonElement;
    labelEl: HTMLElement;
}

/**
 * 建触发器：容器 + 按钮 + 文案槽 + chevron。
 * existingWrap 用于「接管已有容器」的场景（静态 select 增强时容器已由调用方插入文档），
 * 此时只往里追加按钮，不改容器的 className。原生影子由 select-native 负责插入。
 */
export function createTrigger(o: SelectOptions, wrapClass: string, existingWrap?: HTMLElement): TriggerParts {
    const element = existingWrap || document.createElement('span');
    if (!existingWrap) {
        element.className = wrapClass;
        if (o.id) element.id = o.id;
        if (o.variant === 'compact') element.classList.add('set-select-compact');
    }

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'set-select-btn';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (o.multiple) trigger.setAttribute('aria-multiselectable', 'true');
    if (o.disabled) trigger.disabled = true;
    if (o.title != null) trigger.setAttribute('aria-label', String(o.title));
    for (const [key, value] of Object.entries(o.attrs || {})) {
        if (value == null || value === false) continue;
        trigger.setAttribute(key, value === true ? '' : String(value));
    }

    const labelEl = document.createElement('span');
    labelEl.className = 'ss-label';
    const chev = document.createElement('span');
    chev.className = 'ss-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = iconSvg('chevron-down', 12);
    trigger.append(labelEl, chev);
    element.append(trigger);
    return {element, trigger, labelEl};
}

/** 同步触发器文案与开合态。 */
export function syncTrigger(parts: TriggerParts, text: string, opts: { open: boolean; disabled: boolean; }): void {
    parts.labelEl.textContent = text;
    parts.trigger.disabled = opts.disabled;
    parts.element.classList.toggle('open', opts.open);
    parts.element.classList.toggle('is-disabled', opts.disabled);
    parts.trigger.setAttribute('aria-expanded', opts.open ? 'true' : 'false');
}

/** 一行的图标槽（icon 名字取自 core/icons.ts，未知名字由 iconSvg 返回空串）。 */
function iconSlot(name: string, size: number): HTMLElement {
    const slot = document.createElement('span');
    slot.className = 'ss-icon';
    slot.setAttribute('aria-hidden', 'true');
    slot.innerHTML = iconSvg(name, size);
    return slot;
}

/**
 * 渲染选项列表（含组头与空态），返回当前可见的扁平选项数组——键盘导航按这个数组走，
 * 组头不参与索引。每次重绘都重建行，避免增量更新的状态残留。
 */
export function renderOptions(listEl: HTMLElement, groups: SelectGroup[], ctx: RenderContext, emptyText: string): SelectOption[] {
    listEl.innerHTML = '';
    const flat: SelectOption[] = [];
    for (const group of groups) {
        if (group.group) {
            const head = document.createElement('div');
            head.className = 'ss-group';
            head.textContent = group.group;
            head.setAttribute('role', 'presentation');
            listEl.append(head);
        }
        for (const opt of group.items) {
            listEl.append(renderRow(opt, ctx, flat.length));
            flat.push(opt);
        }
    }
    if (!flat.length) {
        const empty = document.createElement('div');
        empty.className = 'ss-empty';
        empty.textContent = emptyText;
        listEl.append(empty);
    }
    return flat;
}

/** 单行：图标 + 文案（主/副标题）+ 角标 + 勾位。 */
function renderRow(opt: SelectOption, ctx: RenderContext, index: number): HTMLButtonElement {
    const selected = ctx.selected.has(opt.value);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ss-opt'
        + (ctx.multiple ? ' ss-opt-multi' : '')
        + (opt.desc ? ' ss-opt-rich' : '')
        + (selected ? ' selected' : '');
    row.dataset.value = opt.value;
    row.dataset.index = String(index);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (opt.disabled) row.disabled = true;

    if (opt.icon) row.append(iconSlot(opt.icon, ctx.iconSize || SELECT_ICON_SIZE));

    const label = document.createElement('span');
    label.className = 'ss-label';
    if (opt.desc) {
        const main = document.createElement('span');
        main.className = 'ss-main';
        main.textContent = opt.label == null ? opt.value : opt.label;
        const sub = document.createElement('span');
        sub.className = 'ss-sub';
        sub.textContent = opt.desc;
        label.append(main, sub);
    } else {
        label.textContent = opt.label == null ? opt.value : opt.label;
    }
    row.append(label);

    if (opt.badge) {
        const badge = document.createElement('span');
        badge.className = 'ss-badge';
        badge.textContent = opt.badge;
        row.append(badge);
    }

    const check = document.createElement('span');
    check.className = 'ss-check';
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = iconSvg('check', 12);
    row.append(check);

    if (!opt.disabled) {
        row.addEventListener('click', () => ctx.onPick(opt.value));
        if (ctx.onHover) {
            row.addEventListener('mousemove', () => ctx.onHover!(index));
        }
    }
    return row;
}

/** 搜索框（面板顶部常驻）。 */
export function createSearchInput(o: SelectOptions): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ss-search';
    input.placeholder = o.searchPlaceholder == null ? '搜索…' : String(o.searchPlaceholder);
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', input.placeholder);
    return input;
}

/** 脚注：已选计数 + 清空。全选已上移到列表顶部的独立行（.ss-all-row）。 */
export interface FootHandlers {
    onClear: () => void;
}

export function renderFoot(footEl: HTMLElement, state: { count: number; }, handlers: FootHandlers): void {
    footEl.innerHTML = '';
    const countEl = document.createElement('span');
    countEl.className = 'ss-count';
    countEl.textContent = state.count ? `已选 ${state.count} 个` : '未选择';
    footEl.append(countEl);
    if (state.count) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'ss-clear';
        clearBtn.textContent = '清空';
        clearBtn.addEventListener('click', handlers.onClear);
        footEl.append(clearBtn);
    }
}

/** 全选行：列表顶部一条与选项同构的复选框行（role=checkbox，支持 mixed 半选态）。 */
export function createAllRow(onToggle: () => void): HTMLButtonElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ss-all-row';
    row.setAttribute('role', 'checkbox');
    row.setAttribute('aria-checked', 'false');
    const check = document.createElement('span');
    check.className = 'ss-check';
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = iconSvg('check', 12);
    const label = document.createElement('span');
    label.className = 'ss-all-label';
    label.textContent = '全选';
    row.append(check, label);
    row.addEventListener('click', onToggle);
    return row;
}

/** 同步全选行的三态（全选 / 半选 / 未选）与可用性。 */
export function syncAllRow(row: HTMLButtonElement, state: { all: boolean; some: boolean; disabled: boolean; }): void {
    row.classList.toggle('checked', state.all);
    row.classList.toggle('mixed', state.some);
    row.setAttribute('aria-checked', state.all ? 'true' : state.some ? 'mixed' : 'false');
    row.disabled = state.disabled;
}

const TIP_TOLERANCE = 1;
const TIP_DELAY_MS = 260;

/**
 * 截断补全：按 selectors 顺序找第一个命中的片段组，被截断才挂 data-tip（完整文本 \n 分行）。
 * 与旧 select-dropdown.syncTipFromSpans 同口径（容差 1px、延迟 260ms）。
 */
export function syncTipFromSpans(el: HTMLElement, selectors: ReadonlyArray<string>): void {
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
        const spans = nodes.map((n) => ({
            text: n.textContent,
            truncated: n.scrollWidth > n.clientWidth + TIP_TOLERANCE,
        }));
        apply(spans.filter((s) => s.truncated && s.text).map((s) => String(s.text)).join('\n'));
        return;
    }
    apply('');
}
