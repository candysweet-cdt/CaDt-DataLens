// core/ui/drag-reorder-settle.ts：拖拽排序松手后的 FLIP 落位过渡（与 interaction-data 同节奏）。
// 按稳定 id 识别节点：只对同容器内、id 相同的节点生效；节点被整页重建且 id 不再对应时自然跳过。

export type SettleRect = {id: string; left: number; top: number; width: number; height: number};

/** 在清理拖动视觉之前记录各项的视觉矩形（含让位 transform 的位移）。 */
export function captureSettleRects(
    container: HTMLElement,
    selector: string,
    idOf: (el: HTMLElement) => string,
): Map<string, SettleRect> {
    const out = new Map<string, SettleRect>();
    for (const node of container.querySelectorAll(selector)) {
        if (!(node instanceof HTMLElement)) continue;
        const id = idOf(node);
        if (!id) continue;
        const box = node.getBoundingClientRect();
        out.set(id, {id, left: box.left, top: box.top, width: box.width, height: box.height});
    }
    return out;
}

/** 清理拖动视觉前调用：记录各项矩形；slot 模式下被拖项用占位框矩形代表其视觉位置。 */
export function captureSettleSnapshot(
    container: HTMLElement,
    selector: string,
    idOf: (el: HTMLElement) => string,
    draggedId: string,
    slotEl: HTMLElement | null,
): Map<string, SettleRect> {
    const out = captureSettleRects(container, selector, idOf);
    if (slotEl && slotEl.isConnected) {
        const box = slotEl.getBoundingClientRect();
        if (box.width > 1 && box.height > 1) {
            out.set(draggedId, {id: draggedId, left: box.left, top: box.top, width: box.width, height: box.height});
        }
    }
    return out;
}

/**
 * 下一帧对同容器内同 id 的节点播放 FLIP：从拖动中的视觉位置平滑回到新布局位置。
 * 尊重 prefers-reduced-motion；节点不可动画 / 容器已卸载时安静跳过。
 */
export function playSettle(
    container: HTMLElement,
    selector: string,
    idOf: (el: HTMLElement) => string,
    before: Map<string, SettleRect>,
    duration = 145,
): void {
    if (!before.size) return;
    if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    requestAnimationFrame(() => {
        if (!container.isConnected) return;
        for (const node of container.querySelectorAll(selector)) {
            if (!(node instanceof HTMLElement)) continue;
            const id = idOf(node);
            const from = before.get(id);
            if (!from || from.width < 1 || from.height < 1) continue;
            const to = node.getBoundingClientRect();
            if (to.width < 1 || to.height < 1) continue;
            const dx = from.left - to.left;
            const dy = from.top - to.top;
            if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
            if (typeof node.animate !== 'function') continue;
            node.animate(
                [{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}],
                {duration, easing: 'cubic-bezier(.2,.76,.2,1)'},
            );
        }
    });
}
