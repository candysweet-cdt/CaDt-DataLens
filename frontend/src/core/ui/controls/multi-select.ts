// multi-select.ts：多选控件的兼容外壳（P1 起）。
// 实现已并入 core/ui/select/ 的统一核心，本文件只保留旧签名
// {element, control, value, close, setItems, setSelected} 与旧纯函数导出，
// 供 ai/settings/ai-settings-dialog.ts 等存量调用点继续使用。
// 新代码请直接 createSelect({multiple: true, ...})。

import {createSelect} from '../select/select.ts';
import type {SelectOption, SelectValue} from '../select/select-types.ts';
import {filterItems, groupItems, normalizeItems, toggleValue} from '../select/select-model.ts';

export type MultiSelectItem = {
    value: string;
    label?: string;
    group?: string;
};

export type MultiSelectOptions = {
    items?: MultiSelectItem[];
    /** 已选值集合（value 串数组）；不在 items 里的值会被忽略（失效引用不留悬空勾选）。 */
    selected?: string[];
    placeholder?: string;
    emptyText?: string;
    searchPlaceholder?: string;
    /** 触发器文案：空选文案 / 已选计数文案（参数为已选个数）。 */
    emptyLabel?: string;
    countLabel?: (count: number) => string;
    id?: string;
    disabled?: boolean;
    title?: string;
    className?: string;
    panelWidth?: number;
    /** 每次勾选变化后调用（参数为按 items 顺序排列的已选值数组）。 */
    onChange?: (values: string[]) => void;
};

/** 按 group 分组（保序）——旧纯函数，转调 select-model.groupItems。 */
export function groupMultiSelectItems(items: MultiSelectItem[]) {
    return groupItems(normalizeItems(items as SelectOption[]));
}

/** 搜索过滤——旧纯函数，转调 select-model.filterItems（默认 visible 口径）。 */
export function filterMultiSelectItems(items: MultiSelectItem[], query: string) {
    return filterItems(normalizeItems(items as SelectOption[]), query);
}

/** 切换一个值的选中态——旧纯函数，转调 select-model.toggleValue。 */
export function toggleMultiSelectValue(selected: string[], items: MultiSelectItem[], value: string): SelectValue[] {
    return toggleValue(selected, normalizeItems(items as SelectOption[]), String(value));
}

/**
 * 多选控件（兼容外壳）。返回 {element, control, value, setItems, setSelected, close}：
 * control 仍是触发器按钮（旧调用点只在它上面挂事件/读 disabled），value 是 getter 返回已选数组。
 */
export function createMultiSelect(o: MultiSelectOptions = {}) {
    const ctrl = createSelect({
        multiple: true,
        searchable: true,
        items: o.items,
        values: o.selected,
        emptyLabel: o.emptyLabel,
        countLabel: o.countLabel ? (count: number) => o.countLabel!(count) : undefined,
        emptyText: o.emptyText,
        searchPlaceholder: o.searchPlaceholder,
        id: o.id,
        disabled: o.disabled,
        title: o.title,
        className: 'fc-multi' + (o.className ? ' ' + o.className : ''),
        // 未指定宽度时沿用触发器的 1.5 倍。
        ...(o.panelWidth ? {panelWidth: o.panelWidth} : {widthRatio: 1.5}),
        onChange: (ev) => {
            if (typeof o.onChange === 'function') o.onChange(ev.values);
        },
    });
    const trigger = ctrl.element.querySelector('.set-select-btn') as HTMLButtonElement;
    return {
        element: ctrl.element,
        control: trigger,
        get value(): string[] { return ctrl.values; },
        close: () => ctrl.close(),
        setItems: (next: MultiSelectItem[]) => ctrl.setItems(next as SelectOption[]),
        setSelected: (next: string[]) => ctrl.setValues(next),
    };
}
