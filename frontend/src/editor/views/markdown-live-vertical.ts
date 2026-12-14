// Markdown 即时编辑的上下键几何。用浏览器实际排版判定视觉行；
// 不按源码行号或字符宽度推算，也不调用 Selection.modify 试探、再回滚选区。
import {markdownLiveCaretPoint, markdownLiveDomOffset, markdownLiveCaretRect as caretRect, type LiveCaretPoint} from './markdown-live-dom.ts';
import type {SourceSpan} from './markdown-live-source.ts';

type Region = SourceSpan & {element: HTMLElement};

export function markdownVerticalOrigin(region: Region, range: Range, down: boolean, goal?: number) {
    const current = caretRect({node: range.startContainer, offset: range.startOffset}, region.element, goal);
    const edge = markdownLiveCaretPoint(region.element, down ? region.end - region.start : 0);
    const last = caretRect(edge, region.element);
    // 同一行上的代码、链接、中文与 emoji 字高并不一定相同，比较中心是否仍在目标行内。
    const y = current.top + current.height / 2;
    return {x: goal ?? current.left, atEdge: down ? y >= last.top : y <= last.bottom};
}

/** 目标块已经挂好且边缘已滚进视区。由浏览器命中真实字形，避免在组合字符中间下刀。 */
export function markdownVerticalTarget(region: Region, point: LiveCaretPoint, edge: number, x: number) {
    const {element, start, end} = region;
    if (start === end) return edge;
    const line = caretRect(point, element);
    const box = element.getClientRects().length ? element : element.firstElementChild;
    if (!box || !line.height) return edge;
    const bounds = box.getBoundingClientRect();
    const hitX = Math.min(bounds.right - 2, Math.max(bounds.left + 2, x));
    const hit = element.ownerDocument.caretRangeFromPoint?.(hitX, line.top + line.height / 2);
    if (!hit || !element.contains(hit.startContainer)) return edge;
    const offset = markdownLiveDomOffset(element, {node: hit.startContainer, offset: hit.startOffset});
    return start + Math.min(end - start, Math.max(0, offset));
}
