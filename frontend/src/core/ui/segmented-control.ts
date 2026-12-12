// core/ui/segmented-control.ts：通用单选分段控件（中性浮起式）。
// 只负责选项渲染、选中态、滑块、键盘导航与回调；图标、计数、禁用和具体业务均由调用方定义。
// 视觉本体在 styles/app.css 的 .seg-ctl 段，深浅差异由 themes.json 的 --seg-ctl-* 令牌承担。

import {el} from '../dom.ts';
import {iconSvg} from '../icons.ts';

export type SegmentedControlIcon =
    | string
    | HTMLElement
    | ((item: SegmentedControlItem, selected: boolean) => HTMLElement | null);

export type SegmentedControlItem = {
    /** 选项值；同一组内必须唯一。 */
    value: string;
    /** 选项文案；需要完全自定义时传 content，content 优先。 */
    label?: string;
    /** 自定义内容节点，排在 icon 与 label 之前。 */
    content?: HTMLElement;
    /** 注册图标名、现成节点，或按当前选中状态返回节点。 */
    icon?: SegmentedControlIcon;
    /** 图标尺寸（px），仅 icon 为注册图标名时生效。 */
    iconSize?: number;
    /** 计数或短徽标；0 / 空字符串不渲染。 */
    badge?: string | number;
    /** 禁用后不可选中，也不参与键盘导航。 */
    disabled?: boolean;
    /** 附加到选项按钮的类名。 */
    className?: string;
    /** 附加到选项按钮的原生 title。 */
    title?: string;
    /** 覆盖整组 aria-label 的单项说明。 */
    ariaLabel?: string;
    /** 附加到选项按钮的 data-* 属性，供宿主定位或挂载行为。 */
    dataset?: Record<string, string>;
    /** 附加到选项按钮的原生属性。 */
    attrs?: Record<string, string>;
};

export type SegmentedControlSize = 'sm' | 'md' | 'lg';
export type SegmentedControlSemantics = 'tabs' | 'radio';

export type SegmentedControlOptions = {
    /** 受控选中值；未命中选项时回落到第一项可用选项。 */
    value?: string;
    /** 整组无障碍名称。 */
    ariaLabel?: string;
    /** 附加到根节点的类名。 */
    className?: string;
    /** 尺寸档；默认 md。 */
    size?: SegmentedControlSize;
    /** 撑满父容器，选项等分。 */
    block?: boolean;
    /** 纯图标模式：按钮使用固定宽度，label 仍可用于无障碍名称。 */
    iconOnly?: boolean;
    /** tabs = tablist/tab/aria-selected；radio = radiogroup/radio/aria-checked。 */
    semantics?: SegmentedControlSemantics;
    /** 选中值变化时触发；程序化 setValue / setItems 默认静默。 */
    onChange?: (value: string, item: SegmentedControlItem, event?: Event) => void;
    /** 键盘导航是否循环；默认 true。 */
    loop?: boolean;
    /** 是否启用方向键 / Home / End 导航；默认 true。 */
    keyboard?: boolean;
    /** 方向键移动焦点时是否同时选中；radio 默认 true，tabs 默认 false。 */
    activateOnFocus?: boolean;
    /** 点击已选中项是否仍触发 onChange；默认 false。 */
    reselectable?: boolean;
    /** 整组禁用。 */
    disabled?: boolean;
    /** 允许没有选中项（用于当前文档视图不在工具栏选项中的情况）。 */
    allowEmpty?: boolean;
    /** 按下时不抢走当前焦点（便签等行内编辑场景）。 */
    preserveFocusOnPress?: boolean;
    /** 附加到根节点的原生属性。 */
    attrs?: Record<string, string>;
    /** 根节点是否暴露给宿主/诊断工具；默认 false。 */
    expose?: boolean;
};

export type SegmentedControl = {
    element: HTMLDivElement;
    /** 当前选中值。 */
    getValue: () => string;
    /** 设置选中值；非法值 / 禁用项返回 false 且保持原值。 */
    setValue: (value: string, fire?: boolean) => boolean;
    /** 替换选项并尽量保留当前选中值；不触发 onChange。 */
    setItems: (items: readonly SegmentedControlItem[], value?: string) => void;
    /** 局部更新某个选项的展示字段并刷新按钮；不触发 onChange。 */
    updateItem: (value: string, patch: Partial<Omit<SegmentedControlItem, 'value'>>) => void;
    /** 所有选项按钮，顺序与输入一致。 */
    getButtons: () => HTMLButtonElement[];
    /** 宿主布局变化后手动重算滑块位置。 */
    refreshThumb: () => void;
    /** 整组禁用状态。 */
    setDisabled: (disabled: boolean) => void;
    /** 释放根节点上的委托监听与观察器。 */
    destroy: () => void;
};

type ItemRecord = {item: SegmentedControlItem; button: HTMLButtonElement | null; dataKeys?: string[]; attrKeys?: string[]};

function iconNode(icon: SegmentedControlIcon | undefined, item: SegmentedControlItem, selected: boolean): HTMLElement | null {
    if (!icon) return null;
    if (typeof icon === 'function') return icon(item, selected);
    if (typeof icon !== 'string') return icon;
    const span = el('span', 'seg-ctl-icon');
    span.innerHTML = iconSvg(icon, item.iconSize || 14);
    return span;
}

class SegmentedControlImpl implements SegmentedControl {
    readonly element: HTMLDivElement;
    private readonly thumb: HTMLSpanElement;
    private readonly semantics: SegmentedControlSemantics;
    private readonly activateOnFocus: boolean;
    private records: ItemRecord[] = [];
    private current = '';
    private disabled: boolean;
    private thumbReady = false;
    private thumbFrame = 0;
    private thumbObserver: ResizeObserver | null = null;
    private thumbHover = false;

    private readonly options: SegmentedControlOptions;

    constructor(options: SegmentedControlOptions, items: readonly SegmentedControlItem[]) {
        this.options = options;
        this.element = el('div', 'seg-ctl') as HTMLDivElement;
        this.thumb = el('span', 'seg-ctl-thumb') as HTMLSpanElement;
        this.thumb.setAttribute('aria-hidden', 'true');
        this.element.appendChild(this.thumb);
        this.semantics = options.semantics || 'tabs';
        this.activateOnFocus = options.activateOnFocus ?? this.semantics === 'radio';
        this.disabled = !!options.disabled;
        this.records = (items || []).map((item) => ({item, button: null}));
        this.current = this.normalizeInitialValue(options.value);
        this.applyRootAttrs();
        this.renderAll();
        this.scheduleThumb(false);
        this.watchThumb();
        this.element.addEventListener('pointerover', this.onPointerOver);
        this.element.addEventListener('pointerleave', this.onPointerLeave);
        this.element.addEventListener('pointerdown', this.onPointerDown);
        this.element.addEventListener('click', this.onClick);
        this.element.addEventListener('keydown', this.onKeydown);
        if (options.expose) (this.element as HTMLDivElement & { __segmentedControl?: SegmentedControl }).__segmentedControl = this;
    }

    getValue = (): string => this.current;

    setValue = (value: string, fire = false, event?: Event): boolean => {
        if (value === '' && this.options.allowEmpty) {
            if (this.disabled || this.current === '') return false;
            this.current = '';
            this.thumbHover = false;
            this.renderAll();
            this.scheduleThumb(true);
            return true;
        }
        const record = this.records.find(({item}) => item.value === value && !item.disabled);
        if (this.disabled || !record || value === this.current) return false;
        const changed = this.current !== value;
        this.current = value;
        this.thumbHover = false;
        this.renderAll();
        this.scheduleThumb(true);
        if (fire && changed) this.options.onChange?.(value, record.item, event);
        return changed;
    };

    setItems = (items: readonly SegmentedControlItem[], value?: string): void => {
        this.records = (items || []).map((item) => ({item, button: null}));
        this.element.replaceChildren(this.thumb);
        this.applyRootAttrs();
        this.thumbHover = false;
        this.current = this.normalizeInitialValue(value !== undefined ? value : this.current);
        this.renderAll();
        this.thumbReady = false;
        this.scheduleThumb(false);
        this.watchThumb();
    };

    updateItem = (value: string, patch: Partial<Omit<SegmentedControlItem, 'value'>>): void => {
        const record = this.records.find(({item}) => item.value === value);
        if (!record) return;
        Object.assign(record.item, patch);
        this.renderItem(record);
        this.scheduleThumb(false);
    };

    getButtons = (): HTMLButtonElement[] =>
        this.records.map(({button}) => button).filter((button): button is HTMLButtonElement => !!button);

    refreshThumb = (): void => this.scheduleThumb(false);

    setDisabled = (next: boolean): void => {
        if (this.disabled === next) return;
        this.disabled = next;
        this.thumbHover = false;
        this.applyRootAttrs();
        this.renderAll();
        this.scheduleThumb(false);
    };

    destroy = (): void => {
        if (this.thumbFrame) cancelAnimationFrame(this.thumbFrame);
        this.thumbFrame = 0;
        this.thumbObserver?.disconnect();
        this.thumbObserver = null;
        if (this.options.expose) {
            delete (this.element as HTMLDivElement & { __segmentedControl?: SegmentedControl }).__segmentedControl;
        }
        this.element.removeEventListener('pointerover', this.onPointerOver);
        this.element.removeEventListener('pointerleave', this.onPointerLeave);
        this.element.removeEventListener('pointerdown', this.onPointerDown);
        this.element.removeEventListener('click', this.onClick);
        this.element.removeEventListener('keydown', this.onKeydown);
    };

    private applyRootAttrs(): void {
        this.element.className = 'seg-ctl'
            + (this.options.size && this.options.size !== 'md' ? ' seg-ctl-' + this.options.size : '')
            + (this.options.block ? ' seg-ctl-block' : '')
            + (this.options.iconOnly ? ' seg-ctl-icon-only' : '')
            + (this.options.className ? ' ' + this.options.className : '');
        this.element.setAttribute('role', this.semantics === 'radio' ? 'radiogroup' : 'tablist');
        if (this.options.ariaLabel !== '') this.element.setAttribute('aria-label', this.options.ariaLabel || '视图切换');
        else if (typeof this.element.removeAttribute === 'function') this.element.removeAttribute('aria-label');
        this.element.setAttribute('aria-orientation', 'horizontal');
        if (this.options.attrs) {
            for (const [key, value] of Object.entries(this.options.attrs)) this.element.setAttribute(key, value);
        }
        if (this.disabled) this.element.setAttribute('aria-disabled', 'true');
        else if (typeof this.element.removeAttribute === 'function') this.element.removeAttribute('aria-disabled');
    }

    private enabledRecords(): ItemRecord[] {
        return this.records.filter(({item}) => !item.disabled && !this.disabled);
    }

    private firstEnabledValue(): string {
        if (this.options.allowEmpty) return '';
        return this.records.find(({item}) => !item.disabled)?.item.value || '';
    }

    private normalizeInitialValue(value: string | undefined): string {
        const exact = this.records.find(({item}) => item.value === value && !item.disabled);
        return exact?.item.value || this.firstEnabledValue();
    }

    private renderItem(record: ItemRecord): void {
        const {item} = record;
        const selected = item.value === this.current;
        const button = record.button || el('button') as HTMLButtonElement;
        record.button = button;
        button.type = 'button';
        button.className = 'seg-ctl-item'
            + (selected ? ' active' : '')
            + (item.className ? ' ' + item.className : '');
        for (const key of record.dataKeys || []) delete button.dataset[key];
        for (const key of record.attrKeys || []) button.removeAttribute(key);
        if (item.dataset) {
            for (const [key, value] of Object.entries(item.dataset)) button.dataset[key] = value;
        }
        button.dataset.value = item.value;
        record.dataKeys = [...Object.keys(item.dataset || {}), 'value'];
        if (item.attrs) {
            for (const [key, value] of Object.entries(item.attrs)) button.setAttribute(key, value);
        }
        record.attrKeys = Object.keys(item.attrs || {});
        button.setAttribute('role', this.semantics === 'radio' ? 'radio' : 'tab');
        const accessibleName = item.ariaLabel || item.title || item.label || item.value;
        button.setAttribute('aria-label', accessibleName);
        button.setAttribute(this.semantics === 'radio' ? 'aria-checked' : 'aria-selected', selected ? 'true' : 'false');
        const firstEnabled = this.records.find((record) => !record.item.disabled)?.item.value;
        const keyboardFallback = !this.current && this.options.allowEmpty && item.value === firstEnabled;
        button.tabIndex = (selected || keyboardFallback) && !this.disabled && !item.disabled ? 0 : -1;
        button.disabled = this.disabled || !!item.disabled;
        if (item.title) button.title = item.title;
        else if (typeof button.removeAttribute === 'function') button.removeAttribute('title');

        button.replaceChildren();
        if (item.content) button.appendChild(item.content);
        const icon = iconNode(item.icon, item, selected);
        if (icon) button.appendChild(icon);
        if (item.label && !this.options.iconOnly) button.appendChild(el('span', 'seg-ctl-label', item.label));
        if (item.badge != null && item.badge !== '') {
            button.appendChild(el('span', 'seg-ctl-badge', item.badge));
        }
        if (!button.parentNode) this.element.appendChild(button);
    }

    private renderAll(): void {
        for (const record of this.records) this.renderItem(record);
    }

    private selectedButton(): HTMLButtonElement | null {
        return this.records.find(({item}) => item.value === this.current)?.button || null;
    }

    private hoveredButton(): HTMLButtonElement | null {
        if (!this.thumbHover) return null;
        return this.records.find((record) => !record.item.disabled && record.button?.matches(':hover'))?.button || null;
    }

    private thumbTarget(): HTMLButtonElement | null {
        return this.hoveredButton() || this.selectedButton();
    }

    private moveThumb(animate: boolean): void {
        const button = this.thumbTarget();
        if (!button || !this.element.isConnected) {
            this.thumb.style.opacity = '0';
            return;
        }
        this.thumb.style.opacity = '1';
        const width = button.offsetWidth;
        const height = button.offsetHeight;
        if (!width || !height) return;
        let left = button.offsetLeft;
        let top = button.offsetTop;
        if (typeof button.getBoundingClientRect === 'function' && typeof this.element.getBoundingClientRect === 'function') {
            const buttonRect = button.getBoundingClientRect();
            const rootRect = this.element.getBoundingClientRect();
            left = buttonRect.left - rootRect.left - this.element.clientLeft;
            top = buttonRect.top - rootRect.top - this.element.clientTop;
        }
        if (!this.thumbReady) {
            this.thumb.style.transition = 'none';
            this.thumbReady = true;
        } else if (!animate) {
            this.thumb.style.transition = 'none';
        } else {
            this.thumb.style.transition = '';
        }
        this.thumb.style.width = width + 'px';
        this.thumb.style.height = height + 'px';
        this.thumb.style.transform = `translate(${left}px, ${top}px)`;
        if (!animate) {
            // 读一次布局让“无过渡”的校正值落地，下一帧再恢复 CSS 过渡。
            void this.thumb.offsetWidth;
            this.thumb.style.transition = '';
        }
    }

    private scheduleThumb(animate = true): void {
        if (typeof requestAnimationFrame !== 'function') {
            this.moveThumb(animate);
            return;
        }
        if (this.thumbFrame) cancelAnimationFrame(this.thumbFrame);
        this.thumbFrame = requestAnimationFrame(() => {
            this.thumbFrame = 0;
            this.moveThumb(animate);
        });
    }

    private watchThumb(): void {
        this.thumbObserver?.disconnect();
        if (typeof ResizeObserver === 'undefined') return;
        this.thumbObserver = new ResizeObserver(() => this.scheduleThumb(false));
        this.thumbObserver.observe(this.element);
        for (const {button} of this.records) if (button) this.thumbObserver.observe(button);
    }

    private moveFocus(from: number, direction: number): void {
        const enabled = this.enabledRecords();
        if (!enabled.length) return;
        const active = enabled[from];
        const index = active ? enabled.indexOf(active) : -1;
        let nextIndex = index + direction;
        if (this.options.loop === false) nextIndex = Math.max(0, Math.min(enabled.length - 1, nextIndex));
        else nextIndex = (nextIndex + enabled.length) % enabled.length;
        const next = enabled[nextIndex];
        next?.button?.focus();
        if (next && this.activateOnFocus) this.setValue(next.item.value, false);
        else this.scheduleThumb(true);
    }

    private onPointerOver = (event: PointerEvent): void => {
        const target = event.target as Element | null;
        const button = target?.closest?.('button[data-value]') as HTMLButtonElement | null;
        if (!button || !this.element.contains(button) || button.disabled) return;
        this.thumbHover = true;
        this.scheduleThumb(true);
    };

    private onPointerLeave = (): void => {
        if (!this.thumbHover) return;
        this.thumbHover = false;
        this.scheduleThumb(true);
    };

    private onPointerDown = (event: PointerEvent): void => {
        if (!this.options.preserveFocusOnPress || event.button !== 0) return;
        const target = event.target as Element | null;
        const button = target?.closest?.('button[data-value]') as HTMLButtonElement | null;
        if (!button || !this.element.contains(button) || button.disabled) return;
        event.preventDefault();
    };

    private onClick = (event: Event): void => {
        const target = event.target as Element | null;
        const button = target?.closest?.('button[data-value]') as HTMLButtonElement | null;
        if (!button || !this.element.contains(button) || button.disabled) return;
        const value = button.dataset.value || '';
        if (value === this.current && !this.options.reselectable) return;
        this.thumbHover = false;
        if (value === this.current) {
            this.scheduleThumb(true);
            const record = this.records.find(({item}) => item.value === value);
            if (record) this.options.onChange?.(value, record.item, event);
            return;
        }
        this.setValue(value, true, event);
    };

    private onKeydown = (event: KeyboardEvent): void => {
        if (this.options.keyboard === false || this.disabled) return;
        const target = event.target as HTMLElement | null;
        const button = target?.closest?.('button[data-value]') as HTMLButtonElement | null;
        if (!button || !this.element.contains(button) || button.disabled) return;
        const enabled = this.enabledRecords();
        const index = enabled.findIndex(({button: candidate}) => candidate === button);
        if (index < 0) return;
        let handled = true;
        switch (event.key) {
            case 'ArrowRight':
            case 'ArrowDown':
                this.moveFocus(index, 1);
                break;
            case 'ArrowLeft':
            case 'ArrowUp':
                this.moveFocus(index, -1);
                break;
            case 'Home':
                enabled[0]?.button?.focus();
                if (enabled[0] && this.activateOnFocus) this.setValue(enabled[0].item.value, false);
                else this.scheduleThumb(true);
                break;
            case 'End': {
                const last = enabled[enabled.length - 1];
                last?.button?.focus();
                if (last && this.activateOnFocus) this.setValue(last.item.value, false);
                else this.scheduleThumb(true);
                break;
            }
            default:
                handled = false;
        }
        if (handled) event.preventDefault();
    };
}

/**
 * 创建通用单选分段控件。组件不内置任何业务选项，也不直接读写应用状态。
 */
export function createSegmentedControl(
    items: readonly SegmentedControlItem[],
    options: SegmentedControlOptions = {},
): SegmentedControl {
    return new SegmentedControlImpl(options, items);
}
