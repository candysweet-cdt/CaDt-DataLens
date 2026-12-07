// select-native.ts：原生 select 的兼容入口——静态声明增强、旧工厂接管、外部刷新。
// P0–P4 期间这三个函数必须保持旧签名与旧语义（62 处 data-app-select + 约 63 处动态调用点
// 依赖它们），内部全部委托 core 的 adoptNativeSelect / refreshFromNative。
//
// 旧实现（select-dropdown.ts）在本文件接管后只做 re-export，见该文件头部说明。

import {adoptNativeSelect, refreshFromNative} from './select.ts';

/** 已增强的 select，防止重复挂触发器（旧实现用 WeakMap<sel, instance>，这里等价）。 */
const mounted = new WeakSet<HTMLSelectElement>();

/**
 * 接管一个原生 select：在 wrap 里建触发器，select 降为隐藏影子。
 * 调用方负责把 wrap 插入文档并保证 select 在 wrap 内（或相邻，本函数会把它移入）。
 */
export function attachSelectDropdown(sel: HTMLSelectElement, wrap: HTMLElement): void {
    if (!sel || mounted.has(sel)) return;
    mounted.add(sel);
    adoptNativeSelect(sel, wrap);
}

/** 增强静态声明：`select[data-app-select]` 后面插入容器并接管。 */
export function mountStaticSelects(root: ParentNode = document): void {
    root.querySelectorAll<HTMLSelectElement>('select[data-app-select]').forEach((sel) => {
        if (mounted.has(sel)) return;
        const wrap = document.createElement('div');
        sel.after(wrap);
        attachSelectDropdown(sel, wrap);
    });
}

/**
 * 外部直接改了 select.options 之后调用：按当前 DOM 重建核心候选与选中态。
 * 只写 options 不调用本函数的场景走 setter 劫持（单选）或 change 事件（多选）。
 */
export function refreshSelect(sel: HTMLSelectElement | null): void {
    if (!sel) return;
    refreshFromNative(sel);
}

/** 该 select 是否已被接管（测试与守卫用）。 */
export function isSelectMounted(sel: HTMLSelectElement): boolean {
    return mounted.has(sel);
}
