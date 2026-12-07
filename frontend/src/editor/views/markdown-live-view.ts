// Markdown 即时编辑视图。常见块在排版中直接编辑，复杂块复用预览和块内源码。
// 浏览器负责选区和组字，Ace 会话负责原文、变更通知及撤销历史。
import {markdownSourceChange, markdownSourceOffset, markdownSourcePosition, markdownSourceSpans, type SourceSpan} from './markdown-live-source.ts';
import {projectMarkdownLiveBlock, projectMarkdownLiveCell, type ParseLiveMarkdown} from './markdown-live-format.ts';
import {buildMarkdownLiveDom, markdownLiveCaretPoint, markdownLiveDomOffset, revealMarkdownLiveCaret, revealMarkdownLiveSyntax, type LiveCaretPoint} from './markdown-live-dom.ts';
import {markdownTableCellChange} from './markdown-live-table-source.ts';
import {mapMarkdownLiveTable, updateMarkdownLiveTable, type MarkdownLiveCell} from './markdown-live-table.ts';

type LiveBlock = SourceSpan & {
    element: HTMLElement;
    kind?: string;
    table?: MarkdownLiveCell[][];
    preview?: {raw: string; children: Node[]};
};
type LiveOptions = {
    body: HTMLElement;
    ace: any;
    renderHtml: (text: string) => string;
    parse: ParseLiveMarkdown;
    parseInline: ParseLiveMarkdown;
    afterRender: () => void;
};

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const lf = (text: string) => text.replace(/\r\n?/g, '\n');

export function mountMarkdownLiveView({body, ace, renderHtml, parse, parseInline, afterRender}: LiveOptions) {
    const owner = body.ownerDocument;
    const scroller = body.parentElement;
    const session = ace.session;
    const RangeClass = ace.getSelectionRange().constructor;
    const events = new AbortController();
    let source = '';
    let blocks: LiveBlock[] = [];
    let active: LiveBlock | undefined;
    let activeCell: {cell: MarkdownLiveCell; preview: Node[]; changed: boolean} | undefined;
    let composing: {span: SourceSpan; caret: number} | undefined;
    let placedCaret: (LiveCaretPoint & {source: number}) | undefined;
    let dragStart: LiveBlock | undefined;
    let applying = false;

    body.classList.add('md-live');
    body.tabIndex = 0;
    body.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
    body.setAttribute('role', 'textbox');
    body.setAttribute('aria-label', 'Markdown 即时编辑');
    body.setAttribute('aria-multiline', 'true');
    body.spellcheck = false;

    function render(caret?: number, blockStart?: number) {
        const scrollTop = scroller?.scrollTop;
        active = undefined;
        activeCell = undefined;
        placedCaret = undefined;
        source = lf(session.getValue());
        const template = owner.createElement('template');
        template.innerHTML = renderHtml(source);
        const rendered = Array.from(template.content.children).filter((el): el is HTMLElement =>
            el instanceof HTMLElement && el.matches('.md-block[data-md-start][data-md-end]'));
        blocks = markdownSourceSpans(source, rendered.map(el => ({
            start: Number(el.dataset.mdStart), end: Number(el.dataset.mdEnd),
        }))).map(({start, end, block}) => {
            const element = block === null ? owner.createElement('div') : rendered[block];
            element.classList.add('md-live-block');
            element.style.removeProperty('display');
            // 渲染内容可以包含原生 HTML，浏览器只编辑活动源码块。
            element.querySelectorAll('[contenteditable]').forEach(el => el.removeAttribute('contenteditable'));
            element.contentEditable = 'false';
            if (block === null) {
                const raw = source.slice(start, end);
                element.classList.add(raw.trim() ? 'md-live-raw' : 'md-live-gap');
                if (raw.trim()) element.textContent = raw;
            }
            const entry: LiveBlock = {start, end, element};
            const table = element.querySelector<HTMLTableElement>(':scope > table');
            if (table) element.classList.add('md-live-table');
            if (table && parse(source.slice(start, end))[0]?.type === 'table_open') {
                entry.table = mapMarkdownLiveTable(table, source.slice(start, end), start);
            }
            if (!entry.table) formatBlock(entry, true);
            return entry;
        });
        body.replaceChildren(...blocks.map(block => block.element));
        afterRender();
        if (caret !== undefined) {
            const block = blocks.find(block => block.start === blockStart && caret <= block.end)
                ?? blocks.find(block => caret >= block.start && caret <= block.end);
            if (block) {
                activate(block, caret, scrollTop);
                return;
            }
        }
        if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop;
    }

    function formatBlock(block: LiveBlock, preservePreviewLinks = false) {
        const raw = source.slice(block.start, block.end);
        const projected = projectMarkdownLiveBlock(raw, parse);
        block.kind = undefined;
        if (typeof projected !== 'object') return false;
        const content = buildMarkdownLiveDom(owner, projected);
        if (content.textContent !== raw) return false;
        // 整篇预览能解析远处的引用定义，单块解析缺乏这些上下文。
        if (preservePreviewLinks && content instanceof Element &&
            block.element.querySelectorAll('a').length !== content.querySelectorAll('a').length) return false;
        block.kind = projected.tag;
        block.element.classList.remove('md-live-gap', 'md-live-raw', 'md-live-source');
        block.element.classList.add('md-live-formatted');
        block.element.replaceChildren(content);
        return true;
    }

    function paintActive(block: LiveBlock) {
        if (formatBlock(block)) return;
        const raw = source.slice(block.start, block.end);
        block.kind = undefined;
        block.element.classList.remove('md-live-formatted');
        if (!raw.trim()) {
            const blank = buildMarkdownLiveDom(owner, {tag: 'p', children: [
                {tag: 'syntax', children: [raw]}, {tag: 'br', children: []},
            ]});
            block.element.classList.remove('md-live-source');
            block.element.replaceChildren(blank);
            return;
        }
        block.element.classList.add('md-live-source');
        block.element.replaceChildren(owner.createTextNode(raw));
    }

    function activate(block: LiveBlock, caret: number, scrollTop = scroller?.scrollTop) {
        if (block.table) {
            const cell = block.table.flat().find(({source}) => caret >= source.start && caret <= source.end) ?? block.table[0][0];
            activateCell(block, cell, caret, scrollTop);
            return;
        }
        active = block;
        block.element.removeAttribute('contenteditable');
        block.element.classList.add('md-live-active');
        if (!block.kind) {
            block.preview = {raw: source.slice(block.start, block.end), children: Array.from(block.element.childNodes)};
            paintActive(block);
        }
        selectCaret(caret, scrollTop);
        syncAceCaret(caret);
    }

    function paintCell(cell: MarkdownLiveCell) {
        const raw = source.slice(cell.source.start, cell.source.end);
        const projection = projectMarkdownLiveCell(raw, parseInline);
        const content = projection && buildMarkdownLiveDom(owner, projection);
        cell.element.replaceChildren(raw
            ? (content?.textContent === raw ? content : owner.createTextNode(raw))
            : owner.createElement('br'));
    }

    function activateCell(block: LiveBlock, cell: MarkdownLiveCell, caret: number, scrollTop = scroller?.scrollTop) {
        active = block;
        // 只让单元格成为编辑宿主，table 和行容器使用预览原本的空白与列宽算法。
        activeCell = {cell, preview: Array.from(cell.element.childNodes), changed: false};
        cell.element.classList.add('md-live-cell-active');
        cell.element.contentEditable = 'true';
        paintCell(cell);
        const offset = Math.max(cell.source.start, Math.min(cell.source.end, caret));
        selectCaret(offset, scrollTop);
        syncAceCaret(offset);
    }

    function restoreCell(block: LiveBlock, edit: NonNullable<typeof activeCell>) {
        const {cell, changed, preview} = edit;
        cell.element.classList.remove('md-live-cell-active');
        cell.element.removeAttribute('contenteditable');
        if (!changed) {
            cell.element.replaceChildren(...preview);
            return;
        }
        const template = owner.createElement('template');
        const documentContext = source.slice(cell.source.start, cell.source.end).includes('[');
        template.innerHTML = renderHtml(documentContext ? source : source.slice(block.start, block.end));
        // 引用链接和图片可能在其他块中定义，交还给全文渲染器解析。
        const row = markdownSourcePosition(source, block.start).row;
        const root = documentContext ? template.content.querySelector(`.md-block[data-md-start="${row}"]`) : template.content;
        const rendered = root?.querySelector('table')?.rows[cell.row]?.cells[cell.column];
        if (rendered) {
            cell.element.replaceChildren(...rendered.childNodes);
            afterRender();
        }
    }

    function deactivate() {
        const block = active;
        if (!block) return true;
        active = undefined;
        placedCaret = undefined;
        block.element.contentEditable = 'false';
        block.element.classList.remove('md-live-active', 'md-live-source');
        if (activeCell) {
            const edit = activeCell;
            activeCell = undefined;
            restoreCell(block, edit);
        } else if (block.kind) {
            revealMarkdownLiveSyntax(block.element);
        } else if (block.preview?.raw === source.slice(block.start, block.end)) {
            block.element.replaceChildren(...block.preview.children);
        } else {
            return false;
        }
        delete block.preview;
        return true;
    }

    function selectCaret(caret: number, scrollTop = scroller?.scrollTop) {
        const region = editRegion();
        if (!region) return;
        const offset = caret - region.start;
        revealMarkdownLiveSyntax(region.element, offset);
        const point = markdownLiveCaretPoint(region.element, offset);
        const focusTarget = activeCell?.cell.element ?? body;
        if (owner.activeElement !== focusTarget) focusTarget.focus({preventScroll: true});
        const selection = owner.getSelection();
        selection?.collapse(point.node, point.offset);
        // 浏览器可能把空段落的光标归一到相邻的 br。记录实际锚点以保留隐藏空行中的源码位置。
        placedCaret = selection?.anchorNode ? {node: selection.anchorNode, offset: selection.anchorOffset, source: caret}
            : {...point, source: caret};
        if (scroller && scrollTop !== undefined) {
            // 清理重绘和浏览器选区自动滚动带来的位移，再仅在光标越出视口时滚动。
            scroller.scrollTop = scrollTop;
            revealMarkdownLiveCaret(scroller, placedCaret, region.element);
        }
    }

    function editRegion() {
        const cell = activeCell?.cell;
        return cell ? {...cell.source, element: cell.element} : active;
    }

    function syncAceCaret(caret: number) {
        ace.selection.moveToPosition(markdownSourcePosition(source, caret));
        ace.clearSelection();
    }

    function blockOf(node: Node) {
        const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
        const blockEl = el?.closest('.md-live-block');
        return blocks.find(block => block.element === blockEl);
    }

    function boundary(node: Node, offset: number, end: boolean): number | undefined {
        if (node === body) return end ? (blocks[offset - 1]?.end ?? 0) : (blocks[offset]?.start ?? source.length);
        const block = blockOf(node);
        if (!block) return undefined;
        const region = editRegion();
        if (block !== active || !region?.element.contains(node)) return end ? block.end : block.start;
        return region.start + markdownLiveDomOffset(region.element, {node, offset});
    }

    function selected(range?: AbstractRange): SourceSpan | undefined {
        const sel = owner.getSelection();
        range ??= sel?.rangeCount ? sel.getRangeAt(0) : undefined;
        if (!range || !body.contains(range.startContainer) || !body.contains(range.endContainer)) return;
        const remembered = range.collapsed && placedCaret?.node === range.startContainer && placedCaret.offset === range.startOffset;
        const start = remembered ? placedCaret?.source : boundary(range.startContainer, range.startOffset, false);
        const end = range.collapsed ? start : boundary(range.endContainer, range.endOffset, true);
        if (start === undefined || end === undefined || start > end) return;
        if (activeCell && active?.element.contains(range.startContainer) && active.element.contains(range.endContainer)) {
            const bounds = activeCell.cell.source;
            const from = Math.max(start, bounds.start);
            const to = Math.min(end, bounds.end);
            return from <= to ? {start: from, end: to} : undefined;
        }
        return {start, end};
    }

    function writeSource({start, end}: SourceSpan, insert: string) {
        if (source.slice(start, end) === insert) return;
        const from = markdownSourcePosition(source, start);
        const to = markdownSourcePosition(source, end);
        session.markUndoGroup();
        applying = true;
        try {
            session.replace(new RangeClass(from.row, from.column, to.row, to.column), insert);
        } finally {
            applying = false;
        }
        session.markUndoGroup();
    }

    function shiftBlockOffsets(block: LiveBlock, delta: number) {
        let afterActive = false;
        for (const candidate of blocks) {
            if (afterActive) {
                candidate.start += delta;
                for (const row of candidate.table ?? []) {
                    for (const cell of row) {
                        cell.source.start += delta;
                        cell.source.end += delta;
                    }
                }
            }
            if (afterActive || candidate === block) candidate.end += delta;
            if (candidate === block) afterActive = true;
        }
    }

    function replaceCell(block: LiveBlock, span: SourceSpan, insert: string, focus: boolean) {
        const edit = activeCell;
        if (!edit || !block.table) return;
        const cell = edit.cell;
        const previous = source.slice(cell.source.start, cell.source.end);
        const change = markdownTableCellChange(source, cell.source, span, insert);
        const delta = change.text.length - previous.length;
        if (previous !== change.text) {
            const patch = markdownSourceChange(previous, change.text);
            writeSource({start: cell.source.start + patch.start, end: cell.source.start + patch.end}, patch.insert);
            edit.changed = true;
            source = lf(session.getValue());
            shiftBlockOffsets(block, delta);
            if (!updateMarkdownLiveTable(block.table, source.slice(block.start, block.end), block.start)) {
                render(focus ? change.caret : undefined);
                return;
            }
            // 连续输入时，刚输入的前后空格仍属于活动格，直到离开该格。
            cell.source = {...cell.source, ...change.range};
        }
        const scrollTop = scroller?.scrollTop;
        paintCell(cell);
        if (focus) selectCaret(change.caret, scrollTop);
        syncAceCaret(change.caret);
    }

    function replace({start, end}: SourceSpan, insert: string, focus = true) {
        if (ace.getReadOnly()) return;
        if (source !== lf(session.getValue())) {
            render();
            return;
        }
        insert = lf(insert);
        const cell = activeCell?.cell.source;
        if (active && cell && start >= cell.start && end <= cell.end) {
            replaceCell(active, {start, end}, insert, focus);
            return;
        }
        const caret = start + insert.length;
        writeSource({start, end}, insert);
        if (active && !activeCell && !insert.includes('\n\n') && start >= active.start && end <= active.end &&
            !(insert.trim() && active.element.classList.contains('md-live-gap'))) {
            const scrollTop = scroller?.scrollTop;
            source = lf(session.getValue());
            shiftBlockOffsets(active, caret - end);
            paintActive(active);
            if (focus) selectCaret(caret, scrollTop);
            syncAceCaret(caret);
        } else {
            render(focus ? caret : undefined);
        }
    }

    function handleDelete(event: InputEvent, span: SourceSpan) {
        if (span.start !== span.end) return replace(span, '');
        const backward = event.inputType.endsWith('Backward');
        const bounds = activeCell?.cell.source;
        const text = backward ? source.slice(bounds?.start ?? 0, span.start) : source.slice(span.end, bounds?.end);
        if (!text) return;
        const segment = graphemes.segment(text).containing(backward ? text.length - 1 : 0);
        const length = segment?.segment.length ?? 1;
        replace(backward ? {start: span.start - length, end: span.end} : {start: span.start, end: span.end + length}, '');
    }

    function beforeInput(event: InputEvent) {
        if (event.isComposing && composing && !ace.getReadOnly()) return;
        event.preventDefault();
        if (composing || ace.getReadOnly()) return;
        if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
            ace.execCommand(event.inputType === 'historyUndo' ? 'undo' : 'redo');
            return;
        }
        const browserDeleteRange = event.inputType.startsWith('delete') && !event.inputType.startsWith('deleteContent');
        const target = browserDeleteRange ? event.getTargetRanges()[0] : undefined;
        const region = editRegion();
        const withinActive = target && region && region.element.contains(target.startContainer)
            && region.element.contains(target.endContainer);
        const span = selected(withinActive ? target : undefined);
        if (!span) return;
        if (event.inputType === 'insertText' || event.inputType === 'insertReplacementText') replace(span, event.data ?? '');
        if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
            if (activeCell) replace(span, '\n');
            else replace(span, paragraphBreak(span.start));
        }
        if (event.inputType.startsWith('delete') && event.inputType !== 'deleteByCut') handleDelete(event, span);
    }

    function startComposition() {
        const region = editRegion();
        if (!region || ace.getReadOnly()) return;
        const span = selected();
        if (span && span.start >= region.start && span.end <= region.end) composing = {span, caret: span.end};
    }

    function finishComposition(focus: boolean, committed?: string) {
        if (!composing) return;
        const {span, caret} = composing;
        composing = undefined;
        if (!active) return;
        if (ace.getReadOnly()) return render();
        if (committed) return replace(span, committed, focus);
        const {start, end, element} = editRegion()!;
        const change = markdownSourceChange(source.slice(start, end), element.textContent ?? '');
        if (committed === undefined && (change.start !== change.end || change.insert)) {
            replace({start: start + change.start, end: start + change.end}, change.insert, focus);
        } else {
            if (activeCell) paintCell(activeCell.cell);
            else paintActive(active);
            if (focus) selectCaret(caret);
        }
    }

    function click(event: MouseEvent) {
        event.preventDefault();
        event.stopPropagation();
        if (composing || ace.getReadOnly() || owner.getSelection()?.isCollapsed === false) return;
        if (!(event.target instanceof Node)) return;
        const block = blockOf(event.target);
        if (!block) return;
        if (block.table) {
            const target = event.target instanceof Element ? event.target : event.target.parentElement;
            const element = target?.closest('td,th');
            const cell = block.table.flat().find(cell => cell.element === element);
            if (cell && cell !== activeCell?.cell) {
                const caret = clickOffset({...cell.source, element: cell.element}, event);
                if (deactivate()) activateCell(block, cell, caret);
                else render(caret, block.start);
            }
            return;
        }
        if (block === active) return;
        const caret = clickOffset(block, event);
        if (deactivate()) activate(block, caret);
        else render(caret, block.start);
    }

    function clickOffset(block: LiveBlock, event: MouseEvent) {
        const sel = owner.getSelection();
        const hit = owner.caretRangeFromPoint?.(event.clientX, event.clientY);
        if (block.kind && hit && block.element.contains(hit.startContainer)) {
            return block.start + markdownLiveDomOffset(block.element, {node: hit.startContainer, offset: hit.startOffset});
        }
        if (block.kind && sel?.anchorNode && block.element.contains(sel.anchorNode)) {
            return block.start + markdownLiveDomOffset(block.element, {node: sel.anchorNode, offset: sel.anchorOffset});
        }
        const point = hit && block.element.contains(hit.startContainer)
            ? {node: hit.startContainer, offset: hit.startOffset}
            : (sel?.anchorNode && block.element.contains(sel.anchorNode) ? {node: sel.anchorNode, offset: sel.anchorOffset} : undefined);
        const fragment = point?.node.nodeType === Node.TEXT_NODE ? point.node.textContent : '';
        const raw = source.slice(block.start, block.end);
        const offset = fragment ? raw.indexOf(fragment) : -1;
        return offset >= 0 && offset === raw.lastIndexOf(fragment!)
            ? block.start + offset + (point?.offset ?? 0) : block.end;
    }

    function paragraphBreak(offset: number) {
        const kind = active?.kind;
        if (!kind) return '\n';
        if (kind === 'ul' || kind === 'ol') {
            const start = Math.max(source.lastIndexOf('\n', offset - 1) + 1, active!.start);
            const marker = /^( {0,3})([-+*]|(\d{1,9})([.)]))[ \t]+/.exec(source.slice(start, offset));
            if (marker) {
                const next = marker[3] ? String(Number(marker[3]) + 1) + marker[4] : marker[2];
                return '\n' + marker[1] + next + ' ';
            }
        }
        return '\n\n';
    }

    function enter(event: KeyboardEvent) {
        if (ace.getReadOnly() || event.ctrlKey || event.metaKey || event.altKey) return;
        const span = selected();
        if (!span) return;
        event.preventDefault();
        if (activeCell) {
            if (event.shiftKey) replace(span, '\n');
            else moveCell('down');
            return;
        }
        // Chromium 的 plaintext-only 容器会把普通回车也报告为 insertLineBreak。
        // 用键盘事件区分新段落和 Shift+Enter，同时把组字确认留给输入法。
        if (active) {
            replace(span, event.shiftKey ? (active.kind ? '  \n' : '\n') : paragraphBreak(span.start));
        } else if (span.start !== span.end) {
            replace(span, '\n\n');
        } else {
            const block = blocks.find(block => span.start >= block.start && span.start <= block.end);
            if (block) activate(block, span.start);
        }
    }

    function moveCell(direction: 'next' | 'previous' | 'down') {
        const block = active;
        const cell = activeCell?.cell;
        if (!block?.table || !cell) return false;
        const cells = block.table.flat();
        const next = direction === 'down' ? block.table[cell.row + 1]?.[cell.column]
            : cells[cells.indexOf(cell) + (direction === 'next' ? 1 : -1)];
        if (!next) return false;
        const scrollTop = scroller?.scrollTop;
        deactivate();
        activateCell(block, next, next.source.start, scrollTop);
        return true;
    }

    function clipboard(event: ClipboardEvent) {
        const span = selected();
        if (!span || !event.clipboardData || composing) return;
        if (event.type === 'paste') {
            event.preventDefault();
            if (event.clipboardData.types.includes('text/plain')) replace(span, event.clipboardData.getData('text/plain'));
        } else if (span.start !== span.end) {
            event.preventDefault();
            event.clipboardData.setData('text/plain', source.slice(span.start, span.end));
            if (event.type === 'cut') replace(span, '');
        }
    }

    function refresh() {
        if (events.signal.aborted || composing) return;
        const text = lf(session.getValue());
        if (source === text) return;
        const cursor = ace.getCursorPosition();
        const caret = active && body.contains(owner.activeElement) ? markdownSourceOffset(text, cursor.row, cursor.column) : undefined;
        render(caret);
    }

    const options = {signal: events.signal};
    const changed = () => { if (!applying) queueMicrotask(refresh); };
    session.on('change', changed);
    body.addEventListener('pointerdown', event => {
        placedCaret = undefined;
        dragStart = event.button === 0 && event.target instanceof Node ? blockOf(event.target) : undefined;
    }, options);
    body.addEventListener('mouseup', event => {
        const start = dragStart;
        dragStart = undefined;
        const end = event.target instanceof Node ? blockOf(event.target) : undefined;
        if (!start || !end || start === end || composing) return;
        // Chromium 会把鼠标选区截在不可编辑节点边界。跨块时显式选中完整的源码块，
        // 让屏幕上的选区与后续复制、剪切和粘贴使用的范围一致。
        const first = blocks.indexOf(start);
        const last = blocks.indexOf(end);
        if (first < 0 || last < 0) return;
        event.preventDefault();
        body.focus({preventScroll: true});
        owner.getSelection()?.setBaseAndExtent(body, first <= last ? first : first + 1,
            body, first <= last ? last + 1 : last);
    }, options);
    body.addEventListener('click', click, {...options, capture: true});
    body.addEventListener('auxclick', event => event.preventDefault(), options);
    body.addEventListener('drop', event => event.preventDefault(), options);
    body.addEventListener('beforeinput', beforeInput, options);
    body.addEventListener('compositionstart', startComposition, options);
    body.addEventListener('compositionend', event => finishComposition(true, event.data), options);
    body.addEventListener('focusout', event => {
        if (event.relatedTarget instanceof Node && body.contains(event.relatedTarget)) return;
        finishComposition(false);
        if (!events.signal.aborted && !deactivate()) render();
    }, options);
    owner.addEventListener('selectionchange', () => {
        const region = editRegion();
        if (!region || composing || !body.contains(owner.activeElement)) return;
        const span = selected();
        revealMarkdownLiveSyntax(region.element, span?.start === span?.end && span ? span.start - region.start : undefined);
    }, options);
    body.addEventListener('keydown', event => {
        if (event.isComposing || composing) return;
        if (/^(Arrow|Home|End)/.test(event.key)) placedCaret = undefined;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            owner.getSelection()?.selectAllChildren(activeCell?.cell.element ?? body);
        }
        if (event.key === 'Tab' && !ace.getReadOnly() && moveCell(event.shiftKey ? 'previous' : 'next')) event.preventDefault();
        if (event.key === 'Enter') enter(event);
    }, options);
    for (const type of ['copy', 'cut', 'paste'] as const) body.addEventListener(type, clipboard, options);
    render();

    return {refresh, dispose() {
        finishComposition(false);
        events.abort();
        session.off('change', changed);
        body.classList.remove('md-live');
        for (const attr of ['contenteditable', 'tabindex', 'role', 'aria-label', 'aria-multiline', 'spellcheck']) body.removeAttribute(attr);
        body.replaceChildren();
    }};
}
