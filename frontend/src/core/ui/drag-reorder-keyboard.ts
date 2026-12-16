// core/ui/drag-reorder-keyboard.ts：拖拽排序内核的键盘交互辅助。
// 纯逻辑（方向键步进、键位命令）与可访问性外壳（焦点补齐、live 播报、失焦取消）在这里，
// 排序状态机与让位渲染仍由 drag-reorder.ts 持有。

import type {DragAxis, DragAxisRect, DragDropTarget} from './drag-reorder.ts';

export type KeyboardMove = 'prev' | 'next' | 'first' | 'last';
export type KeyboardCommand = KeyboardMove | 'pick' | 'drop' | 'cancel' | 'tab';

const NATIVE_FOCUSABLE = 'button, a[href], input, select, textarea, summary, [contenteditable=""], [contenteditable="true"]';
const SHORTCUTS = 'Space Enter ArrowUp ArrowDown ArrowLeft ArrowRight Home End Escape';

/**
 * 键盘步进：按方向（前 / 后 / 首 / 末）找下一个可放置的落点。
 * 跳过拖动项自身与被 canDrop 拒绝的落点；已在可放置端点 / 边界时返回 null（无移动）。
 */
export function nextKeyboardTarget(
    rects: readonly DragAxisRect[],
    draggedId: string,
    current: DragDropTarget | null,
    move: KeyboardMove,
    canDrop?: (draggedId: string, targetId: string, before: boolean) => boolean,
): DragDropTarget | null {
    const rest = rects.filter((rect) => rect.id !== draggedId);
    if (!rest.length) return null;
    const from = Math.max(0, rects.findIndex((rect) => rect.id === draggedId));
    const slotOfTarget = (hit: DragDropTarget | null): number => {
        if (!hit) return Math.min(from, rest.length);
        const idx = rest.findIndex((rect) => rect.id === hit.targetId);
        if (idx < 0) return Math.min(from, rest.length);
        return idx + (hit.before ? 0 : 1);
    };
    const targetOfSlot = (slot: number): DragDropTarget => {
        if (slot >= rest.length) return {targetId: rest[rest.length - 1].id, before: false};
        return {targetId: rest[slot].id, before: true};
    };
    const accepted = (slot: number): DragDropTarget | null => {
        if (slot < 0 || slot > rest.length) return null;
        const hit = targetOfSlot(slot);
        if (canDrop && !canDrop(draggedId, hit.targetId, hit.before)) return null;
        return hit;
    };
    const start = slotOfTarget(current);
    if (move === 'first' || move === 'last') {
        const step = move === 'first' ? 1 : -1;
        let slot = move === 'first' ? 0 : rest.length;
        for (; slot >= 0 && slot <= rest.length; slot += step) {
            const hit = accepted(slot);
            if (!hit) continue;
            return slot === start ? null : hit;
        }
        return null;
    }
    const step = move === 'next' ? 1 : -1;
    for (let slot = start + step; slot >= 0 && slot <= rest.length; slot += step) {
        const hit = accepted(slot);
        if (hit) return hit;
    }
    return null;
}

/** 键位 → 命令；未拾起时只认拾起键，拾起后才认移动 / 放下 / 取消。 */
export function keyboardCommandFor(key: string, axis: DragAxis, grabbed: boolean): KeyboardCommand | null {
    if (key === 'Tab') return grabbed ? 'tab' : null;
    if (key === 'Escape') return grabbed ? 'cancel' : null;
    if (key === ' ' || key === 'Spacebar' || key === 'Enter') return grabbed ? 'drop' : 'pick';
    if (!grabbed) return null;
    if (key === 'Home') return 'first';
    if (key === 'End') return 'last';
    if (axis === 'x') {
        if (key === 'ArrowLeft') return 'prev';
        if (key === 'ArrowRight') return 'next';
        return null;
    }
    if (key === 'ArrowUp') return 'prev';
    if (key === 'ArrowDown') return 'next';
    return null;
}

export interface KeyboardReorderHost {
    container: HTMLElement;
    axis: DragAxis;
    focusSelector: string;
    /** 键盘拾起中 */
    isGrabbed: () => boolean;
    /** 指针 / HTML5 拖动中（与键盘拾起互斥） */
    isPointerDragging: () => boolean;
    /** 聚焦元素 → 所属项与稳定 id；命不中 / 被 canDrag 拒绝时返回 null */
    locate: (focusEl: HTMLElement) => {itemEl: HTMLElement; id: string} | null;
    /** 是否值得给该焦点目标补 tabindex */
    acceptsFocus: (focusEl: HTMLElement) => boolean;
    labelOf: (id: string, itemEl: HTMLElement) => string;
    /** 进入键盘拾起，返回拾起后的位置（1-based）与总数 */
    pick: (itemEl: HTMLElement, id: string) => {index: number; total: number} | null;
    /** 方向键移动落点，返回新位置与总数；null = 没有更多可放置位置 */
    move: (move: KeyboardMove) => {index: number; total: number} | null;
    /** 放下：提交（或原位收尾），返回最终位置与是否发生变化 */
    drop: () => {index: number; total: number; label: string; changed: boolean} | null;
    /** 取消：回到原位 */
    cancel: () => {index: number; label: string} | null;
}

/**
 * 绑定键盘排序：容器委托 keydown / focusout，并在 body 上挂一个 live region 播报。
 * 原生可聚焦手柄（button 等）不补属性；span 一类手柄补 tabindex=0 与 aria-keyshortcuts，
 * destroy 时只还原内核自己补的那部分。
 */
export function bindKeyboardReorder(host: KeyboardReorderHost) {
    const live = document.createElement('div');
    live.className = 'drag-reorder-live';
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    document.body.appendChild(live);

    function announce(text: string): void {
        if (!text) return;
        if (live.textContent === text) {
            // 相同文案连续播报：先清空再写入，读屏才会重新朗读
            live.textContent = '';
            requestAnimationFrame(() => {
                live.textContent = text;
            });
            return;
        }
        live.textContent = text;
    }

    const marked = new Map<HTMLElement, {shortcuts: string | null}>();

    function syncFocusTargets(): void {
        for (const node of host.container.querySelectorAll(host.focusSelector)) {
            if (!(node instanceof HTMLElement)) continue;
            if (marked.has(node)) continue;
            if (node.matches(NATIVE_FOCUSABLE) || node.hasAttribute('tabindex')) continue;
            if (!host.acceptsFocus(node)) continue;
            marked.set(node, {shortcuts: node.getAttribute('aria-keyshortcuts')});
            node.setAttribute('tabindex', '0');
            if (!node.hasAttribute('aria-keyshortcuts')) node.setAttribute('aria-keyshortcuts', SHORTCUTS);
        }
    }

    function cancelGrabbed(): void {
        if (!host.isGrabbed()) return;
        const res = host.cancel();
        if (res) announce(`已取消，${res.label} 回到第 ${res.index} 位`);
    }

    function onKeyDown(event: KeyboardEvent): void {
        if (event.isComposing) return;
        const focusEl = event.target instanceof Element ? event.target.closest(host.focusSelector) : null;
        if (!(focusEl instanceof HTMLElement) || !host.container.contains(focusEl)) return;
        const grabbed = host.isGrabbed();
        const command = keyboardCommandFor(event.key, host.axis, grabbed);
        if (!command) return;
        if (!grabbed && host.isPointerDragging()) return;
        const hit = host.locate(focusEl);
        if (!grabbed && !hit) return;
        if (command === 'tab') {
            if (event.repeat) return;
            const res = host.cancel();
            if (res) announce(`已取消，${res.label} 回到第 ${res.index} 位`);
            return;
        }
        event.stopPropagation();
        if (command === 'cancel') {
            event.preventDefault();
            if (event.repeat) return;
            const res = host.cancel();
            if (res) announce(`已取消，${res.label} 回到第 ${res.index} 位`);
            return;
        }
        if (command === 'pick') {
            event.preventDefault();
            if (event.repeat || !hit) return;
            const label = host.labelOf(hit.id, hit.itemEl);
            const pos = host.pick(hit.itemEl, hit.id);
            if (pos) announce(`${label} 已拾起，第 ${pos.index} 位，共 ${pos.total} 项。方向键移动，空格或回车放下，Esc 取消`);
            return;
        }
        if (command === 'drop') {
            event.preventDefault();
            if (event.repeat) return;
            const res = host.drop();
            if (res) announce(res.changed ? `${res.label} 已放在第 ${res.index} 位` : `${res.label} 保持第 ${res.index} 位`);
            return;
        }
        event.preventDefault();
        const res = host.move(command);
        const label = hit ? host.labelOf(hit.id, hit.itemEl) : '';
        if (!res) {
            announce(`${label ? label + '：' : ''}已到可放置的边界`);
            return;
        }
        announce(`第 ${res.index} 位，共 ${res.total} 项${label ? ' · ' + label : ''}，空格放下`);
    }

    function onFocusOut(event: FocusEvent): void {
        if (!host.isGrabbed()) return;
        const from = event.target instanceof Element ? event.target.closest(host.focusSelector) : null;
        if (!from) return;
        cancelGrabbed();
    }

    function onVisibility(): void {
        if (document.hidden) cancelGrabbed();
    }

    host.container.addEventListener('keydown', onKeyDown);
    host.container.addEventListener('focusout', onFocusOut);
    window.addEventListener('blur', cancelGrabbed);
    document.addEventListener('visibilitychange', onVisibility);

    return {
        syncFocusTargets,
        announce,
        destroy(): void {
            host.container.removeEventListener('keydown', onKeyDown);
            host.container.removeEventListener('focusout', onFocusOut);
            window.removeEventListener('blur', cancelGrabbed);
            document.removeEventListener('visibilitychange', onVisibility);
            for (const [node, prev] of marked) {
                node.removeAttribute('tabindex');
                if (prev.shortcuts === null) node.removeAttribute('aria-keyshortcuts');
                else node.setAttribute('aria-keyshortcuts', prev.shortcuts);
            }
            marked.clear();
            live.remove();
        },
    };
}
