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

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
// pre/code/textarea 的空白有语义，整棵子树不动。
const WHITESPACE_KEEP_TAGS = new Set(['PRE', 'CODE', 'TEXTAREA']);
// CSS white-space:normal 语义下的块级盒（表单/表格族也在此列）。
const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT', 'DD',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
    'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

/**
 * 按 white-space:normal 语义清洗渲染 HTML 的空白文本节点。
 * plaintext-only 编辑宿主会被引擎强制成 pre-wrap（内联样式与 !important 都压不过），
 * 渲染 HTML 里标签间的换行会渲染成幽灵空行；CSS 修正不了，只能在 DOM 层去掉不可见空白。
 * 规则：贴着块边界的纯空白节点删除（匿名块行首/行尾的空白在 normal 语义下被裁掉）；
 * 两个行内兄弟之间的空白是词间空格，压成单个空格；文本节点里的空白串折叠成一个空格
 * （NBSP 等不可折叠空白保留）。pre/code/textarea 子树不动。
 */
export function normalizeLiveWhitespace(root: Node): void {
    for (const node of Array.from(root.childNodes)) {
        if (node.nodeType === TEXT_NODE) {
            const text = node.textContent ?? '';
            if (!text) continue;
            const parent = node.parentElement;
            if (parent && WHITESPACE_KEEP_TAGS.has(parent.tagName.toUpperCase())) continue;
            if (!/[^ \t\r\n\f\v]/.test(text)) {
                if (parent && (blockEdge(parent, node, -1) || blockEdge(parent, node, 1))) node.remove();
                else node.textContent = ' ';
            } else if (/[\n\t\r\f\v]| {2,}/.test(text)) {
                node.textContent = text.replace(/[ \t\r\n\f\v]+/g, ' ');
            }
        } else if (node.nodeType === ELEMENT_NODE) {
            const tag = (node as Element).tagName?.toUpperCase();
            if (!tag || !WHITESPACE_KEEP_TAGS.has(tag)) normalizeLiveWhitespace(node);
        }
    }
}

// 向 dir 越过连续的纯空白文本节点找第一个实质兄弟：块级元素，或块级容器的边界，
// 都算「块边界」。纯空白只要贴着块边界就不可见，两个行内兄弟之间的空白才渲染成空格。
function blockEdge(parent: Node, node: ChildNode, dir: -1 | 1): boolean {
    const siblings = Array.from(parent.childNodes);
    let i = siblings.indexOf(node) + dir;
    while (i >= 0 && i < siblings.length) {
        const sibling = siblings[i];
        if (sibling.nodeType === TEXT_NODE && !/[^ \t\r\n\f\v]/.test(sibling.textContent ?? '')) {
            i += dir;
            continue;
        }
        return sibling.nodeType === ELEMENT_NODE && BLOCK_TAGS.has((sibling as Element).tagName.toUpperCase());
    }
    return BLOCK_TAGS.has((parent as Element).tagName.toUpperCase());
}
