// 可视编辑的 DOM 与源码偏移转换。隐藏标记仍在文本序列中，
// 因此选区无需通过 HTML 反向序列化，源文件里的 Markdown 拼写得以保留。
import type {LiveMarkdownNode} from './markdown-live-format.ts';

export type LiveCaretPoint = {node: Node; offset: number};

type Projected = Exclude<LiveMarkdownNode, string>;
type ListItem = {tree: LiveMarkdownNode; element: HTMLElement; start: number; end: number};
type ListIndex = {
    items: ListItem[];
    observer: MutationObserver;
    revealed?: HTMLElement;
};

// 只索引由投影器生成的长平铺列表，不接纳预览 HTML；节点移除后索引可一起回收。
// 每次仍完整解析当前块，逐项比较投影树（不只比较可见文本），因此标记配对改变也能更新。
const lists = new WeakMap<Element, ListIndex>();

function sameProjection(a: LiveMarkdownNode, b: LiveMarkdownNode): boolean {
    if (typeof a === 'string' || typeof b === 'string') return a === b;
    if (a.tag !== b.tag || a.inline !== b.inline || a.start !== b.start || a.children.length !== b.children.length) return false;
    return a.children.every((child, i) => sameProjection(child, b.children[i]));
}

function listIndex(el?: Element | null): ListIndex | undefined {
    if (!el) return;
    const index = lists.get(el);
    if (!index) return;
    // 输入法或浏览器可能已原地改写内容，微任务还没分发时也必须立即退回完整路径。
    if (!index.observer.takeRecords().length) return index;
    index.observer.disconnect();
    lists.delete(el);
}

function itemAt(index: ListIndex, caret: number) {
    let low = 0;
    let high = index.items.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (index.items[mid].end < caret) low = mid + 1;
        else high = mid;
    }
    return index.items[low];
}

function buildListItem(owner: Document, tree: LiveMarkdownNode, start: number): ListItem {
    const element = buildDom(owner, tree, start) as HTMLElement;
    return {tree, element, start, end: start + element.textContent.length};
}

function updateList(index: ListIndex, tree: Projected, owner: Document) {
    let start = 0;
    for (let i = 0; i < index.items.length; i++) {
        const old = index.items[i];
        if (!sameProjection(old.tree, tree.children[i])) {
            const next = buildListItem(owner, tree.children[i], start);
            old.element.replaceWith(next.element);
            index.items[i] = next;
        } else if (old.start !== start) {
            // 维护已有 data-live-* 的块内绝对偏移，不能让上游编辑令下方标记和占位换行错位。
            const delta = start - old.start;
            for (const marker of old.element.querySelectorAll<HTMLElement>('[data-live-start]')) {
                marker.dataset.liveStart = String(Number(marker.dataset.liveStart) + delta);
                marker.dataset.liveEnd = String(Number(marker.dataset.liveEnd) + delta);
            }
            old.start = start;
            old.end += delta;
        }
        // 即使内容相同也只引用本轮投影，避免不同项的字符串切片留住多份旧原文。
        index.items[i].tree = tree.children[i];
        start = index.items[i].end;
    }
    index.observer.takeRecords(); // 只消费本次同步替换列表项产生的记录。
}

export function buildMarkdownLiveDom(owner: Document, tree: LiveMarkdownNode, previous?: Element | null): Node {
    if (typeof tree === 'string' || !['ul', 'ol'].includes(tree.tag) || tree.children.length < 32 ||
        !tree.children.every(child => typeof child === 'object' && child.tag === 'li')) {
        return buildDom(owner, tree, 0);
    }
    const index = listIndex(previous);
    if (index && previous && previous.localName === tree.tag && index.items.length === tree.children.length &&
        previous.getAttribute('start') === (tree.start === undefined ? null : String(tree.start))) {
        updateList(index, tree, owner);
        return previous;
    }
    const list = owner.createElement(tree.tag);
    if (tree.start !== undefined) list.setAttribute('start', String(tree.start));
    const items: ListItem[] = [];
    for (const child of tree.children) {
        const item = buildListItem(owner, child, items.at(-1)?.end ?? 0);
        items.push(item);
        list.appendChild(item.element);
    }
    const observer = new MutationObserver(() => {
        observer.disconnect();
        lists.delete(list);
    });
    observer.observe(list, {subtree: true, childList: true, characterData: true});
    lists.set(list, {items, observer});
    return list;
}

function buildDom(owner: Document, tree: LiveMarkdownNode, offset: number): Node {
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
    const index = listIndex(block.firstElementChild);
    if (!index) return revealWithin(block, caret);
    // 平铺列表的行内语法不能跨项。只清除上次所在项，再更新当前项。
    const current = caret === undefined ? undefined : itemAt(index, caret)?.element;
    if (index.revealed && current !== index.revealed) revealWithin(index.revealed);
    if (current) revealWithin(current, caret);
    index.revealed = current;
}

function revealWithin(block: HTMLElement, caret?: number) {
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
    const index = listIndex(block.firstElementChild);
    const li = index && (point.node instanceof Element ? point.node : point.node.parentElement)?.closest('li');
    const row = li && index?.items.find(item => item.element === li);
    const range = block.ownerDocument.createRange();
    range.setStart(row ? row.element : block, 0);
    range.setEnd(point.node, point.offset);
    return (row ? row.start : 0) + range.toString().length;
}

export function markdownLiveCaretPoint(block: HTMLElement, sourceOffset: number): LiveCaretPoint {
    const index = listIndex(block.firstElementChild);
    const item = index && itemAt(index, sourceOffset);
    if (item) {
        const local = caretIn(item.element, sourceOffset, item.start, true);
        if (local) return local;
    }
    // 前缀或隐藏语法的最近可见位置可能在相邻项。未精确命中时保留原来的整块判定。
    return caretIn(block, sourceOffset, 0, false)!;
}

function caretIn(block: HTMLElement, sourceOffset: number, cursor: number, exactOnly: boolean) {
    // 空项、续写的引用和段尾硬换行都没有可见文字，光标应在占位 br 前，而不是上一行。
    const marker = block.querySelector<HTMLElement>('.md-live-syntax[data-live-end="' + sourceOffset + '"]');
    const parent = marker?.parentElement;
    if (parent && marker?.nextSibling?.nodeName === 'BR') {
        if (marker.nextSibling.nextSibling?.nodeName === 'BR') {
            return {node: parent, offset: Array.from(parent.childNodes).indexOf(marker) + 2};
        }
        if (!marker.previousSibling && parent.matches('li, p')) return {node: parent, offset: 1};
    }
    const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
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
    return exactOnly ? undefined : nearest;
}

export function markdownLiveCaretRect(point: LiveCaretPoint, region: HTMLElement, goal?: number) {
    const range = region.ownerDocument.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    const rects = Array.from(range.getClientRects());
    // 折行处同一 UTF-16 偏移可能同时落在上行行尾与下行行首。连续移动取最近一侧。
    if (rects.length) return goal === undefined ? rects.at(-1)! :
        rects.reduce((a, b) => Math.abs(a.left - goal) < Math.abs(b.left - goal) ? a : b);
    // 空列表项、硬换行末尾及可编辑空段的占位光标可能没有文字矩形。
    const br = point.node.childNodes[point.offset];
    if (br instanceof HTMLBRElement) return br.getBoundingClientRect();
    // 围栏以换行开头/结尾或连续空行时，Chromium 折叠选区可能没有矩形。
    // 量相邻换行符本身，避免把多行代码当做一行，或刚进首行就滚到块尾。
    if (point.node instanceof Text) {
        const {node, offset} = point;
        if (node.data[offset] === '\n') range.setEnd(node, offset + 1);
        else if (offset && node.data[offset - 1] === '\n') range.setStart(node, offset - 1);
        const blank = range.getBoundingClientRect();
        if (blank.height) return blank;
    }
    const element = point.node instanceof Element ? point.node : point.node.parentElement;
    const line = element?.closest('p, li, h1, h2, h3, h4, h5, h6, td, th') ?? region;
    return line.getBoundingClientRect();
}

export function revealMarkdownLiveCaret(scroller: HTMLElement, point: LiveCaretPoint, region: HTMLElement) {
    if (!scroller.clientHeight) return;
    const bounds = markdownLiveCaretRect(point, region);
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
    const children = Array.from(root.childNodes);
    for (let i = 0; i < children.length; i++) {
        const node = children[i];
        if (node.nodeType === ELEMENT_NODE) {
            const tag = (node as Element).tagName?.toUpperCase();
            if (!tag || !WHITESPACE_KEEP_TAGS.has(tag)) normalizeLiveWhitespace(node);
            continue;
        }
        if (node.nodeType !== TEXT_NODE) continue;
        const parent = node.parentElement;
        if (parent && WHITESPACE_KEEP_TAGS.has(parent.tagName.toUpperCase())) continue;
        const text = node.textContent ?? '';
        if (/[^ \t\r\n\f\v]/.test(text)) {
            if (/[\n\t\r\f\v]| {2,}/.test(text)) node.textContent = text.replace(/[ \t\r\n\f\v]+/g, ' ');
            continue;
        }
        // 按连续空白段查看快照两侧。逐节点复制实时 childNodes 会把长列表、表格变成二次扫描。
        const first = i;
        while (i + 1 < children.length && children[i + 1].nodeType === TEXT_NODE &&
            !/[^ \t\r\n\f\v]/.test(children[i + 1].textContent ?? '')) i++;
        const remove = parent && (blockEdge(parent, children[first - 1]) || blockEdge(parent, children[i + 1]));
        for (let j = first; j <= i; j++) {
            if (!children[j].textContent) continue;
            if (remove) children[j].remove();
            else children[j].textContent = ' ';
        }
    }
}

function blockEdge(parent: Element, sibling: ChildNode | undefined): boolean {
    if (!sibling) return BLOCK_TAGS.has(parent.tagName.toUpperCase());
    return sibling.nodeType === ELEMENT_NODE && BLOCK_TAGS.has((sibling as Element).tagName.toUpperCase());
}
