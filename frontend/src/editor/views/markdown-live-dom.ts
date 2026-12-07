// 可视编辑的 DOM 与源码偏移转换。隐藏标记仍在文本序列中，
// 因此选区无需通过 HTML 反向序列化，源文件里的 Markdown 拼写得以保留。
import type {LiveMarkdownNode} from './markdown-live-format.ts';

export type LiveCaretPoint = {node: Node; offset: number};

export function buildMarkdownLiveDom(owner: Document, tree: LiveMarkdownNode): Node {
    let offset = 0;
    function build(value: LiveMarkdownNode): Node {
        if (typeof value === 'string') {
            offset += value.length;
            return owner.createTextNode(value);
        }
        const start = offset;
        const element = owner.createElement(value.tag === 'syntax' ? 'span' : value.tag);
        if (value.start !== undefined) element.setAttribute('start', String(value.start));
        element.append(...value.children.map(build));
        if (value.inline || value.tag === 'syntax') {
            element.classList.add(value.inline ? 'md-live-inline' : 'md-live-syntax');
            element.dataset.liveStart = String(start);
            element.dataset.liveEnd = String(offset);
        }
        return element;
    }
    return build(tree);
}

export function revealMarkdownLiveSyntax(block: HTMLElement, caret?: number) {
    for (const el of block.querySelectorAll<HTMLElement>('.md-live-inline, .md-live-syntax')) {
        const start = Number(el.dataset.liveStart);
        const end = Number(el.dataset.liveEnd);
        const inside = caret !== undefined && caret > start && caret < end;
        const inline = el.classList.contains('md-live-inline');
        const standalone = !el.parentElement?.classList.contains('md-live-inline');
        // 分段空行用于记录源码偏移。展开空白会让活动段落突然增高，首字输入后又收回。
        el.classList.toggle('md-live-reveal', inside && (inline || (standalone && /\S/.test(el.textContent ?? ''))));
    }
}

export function markdownLiveDomOffset(block: HTMLElement, point: LiveCaretPoint) {
    const range = block.ownerDocument.createRange();
    range.setStart(block, 0);
    range.setEnd(point.node, point.offset);
    return range.toString().length;
}

export function markdownLiveCaretPoint(block: HTMLElement, sourceOffset: number): LiveCaretPoint {
    const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let cursor = 0;
    let nearest: LiveCaretPoint = {node: block.firstElementChild ?? block, offset: 0};
    let distance = Infinity;
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        const length = (current as Text).length;
        const marker = current.parentElement?.closest('.md-live-syntax');
        const visible = !marker || marker.matches('.md-live-reveal, .md-live-reveal > .md-live-syntax');
        if (visible && length) {
            const offset = Math.max(0, Math.min(length, sourceOffset - cursor));
            const diff = Math.abs(cursor + offset - sourceOffset);
            if (diff < distance) {
                nearest = {node: current, offset};
                distance = diff;
            }
            if (diff === 0) return nearest;
        }
        cursor += length;
    }
    return nearest;
}

export function revealMarkdownLiveCaret(scroller: HTMLElement, point: LiveCaretPoint, region: HTMLElement) {
    if (!scroller.clientHeight) return;
    const range = region.ownerDocument.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    const caret = range.getBoundingClientRect();
    const element = point.node instanceof Element ? point.node : point.node.parentElement;
    const line = element?.closest('p, li, h1, h2, h3, h4, h5, h6, td, th') ?? region;
    const bounds = caret.height ? caret : line.getBoundingClientRect();
    const top = scroller.getBoundingClientRect().top + scroller.clientTop;
    const bottom = top + scroller.clientHeight;
    if (bounds.top < top) scroller.scrollTop -= top - bounds.top;
    else if (bounds.bottom > bottom) scroller.scrollTop += bounds.bottom - bottom;
}
