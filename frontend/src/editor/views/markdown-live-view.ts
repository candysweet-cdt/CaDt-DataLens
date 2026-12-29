// Markdown 即时编辑视图。常见块在排版中直接编辑，复杂块复用预览和块内源码。
// 浏览器负责选区和组字，Ace 会话负责原文、变更通知及撤销历史。
import {markdownSourceChange, markdownSourceOffset, markdownSourcePosition, markdownSourceSpans, type SourceSpan} from './markdown-live-source.ts';
import {projectMarkdownLiveBlock, projectMarkdownLiveCell, type ParseLiveMarkdown} from './markdown-live-format.ts';
import {buildMarkdownLiveDom, markdownLiveCaretPoint, markdownLiveDomOffset, normalizeLiveWhitespace, revealMarkdownLiveCaret, revealMarkdownLiveSyntax, type LiveCaretPoint} from './markdown-live-dom.ts';
import {markdownVerticalOrigin, markdownVerticalTarget} from './markdown-live-vertical.ts';
import {editLiveTable, markdownTableCellChange} from './markdown-live-table-source.ts';
import {liveTableActions, mountLiveTableToolbar} from './markdown-live-table-tools.ts';
import {mapMarkdownLiveTable, updateMarkdownLiveTable, type MarkdownLiveCell} from './markdown-live-table.ts';
import {applyLiveCommand, insertParagraphAround, liveCommandLineRange} from './markdown-live-commands.ts';
import {parseMarkdownFence, parseMathBlock, type MarkdownFence, type MathBlock} from './markdown-live-fence.ts';

type LiveBlock = SourceSpan & {
    element: HTMLElement;
    kind?: string;
    /** 原始 HTML 块（html_block）：不投影，悬停提示类型，点击进代码块式源码编辑。 */
    html?: boolean;
    table?: MarkdownLiveCell[][];
    preview?: {raw: string; children: Node[]};
    fence?: MarkdownFence;
    math?: MathBlock;
};
// 代码围栏 / 公式块 / HTML 块的专用编辑区：code 为可编辑正文，lang 为语言信息串（仅围栏），
// preview 为公式块的 KaTeX 独立预览区（不参与光标与选区映射）。
type ActiveFence = {
    zone: 'code' | 'lang';
    kind: 'fence' | 'math' | 'html';
    block: LiveBlock;
    code: HTMLElement;
    lang?: HTMLElement;
    preview?: HTMLElement;
    body: SourceSpan;
    info?: SourceSpan;
};
type LiveOptions = {
    tableHost: {menu?: any; copy: (text: string, label: string) => unknown; flash: (text: string, error: boolean) => void};
    body: HTMLElement;
    ace: any;
    renderHtml: (text: string) => string;
    parse: ParseLiveMarkdown;
    parseInline: ParseLiveMarkdown;
    /** 剪贴板图片落盘：写入数据 URL，返回 Markdown 引用路径；失败返回 undefined（宿主负责提示） */
    saveImage?: (dataUrl: string) => Promise<string | undefined>;
    afterRender: () => void;
};

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const lf = (text: string) => text.replace(/\r\n?/g, '\n');
// 按整行范围改写的命令：作用域必须是普通文本块（非单元格 / 围栏语言区）
const LINE_LEVEL_COMMANDS = new Set(['heading', 'heading-up', 'heading-down', 'blockquote', 'bullet-list', 'ordered-list', 'task-list', 'indent', 'outdent']);

// ===== 视图挂载与整篇渲染 =====
export function mountMarkdownLiveView({body, ace, renderHtml, parse, parseInline, saveImage, afterRender, tableHost}: LiveOptions) {
    const owner = body.ownerDocument;
    const scroller = body.parentElement;
    const session = ace.session;
    const RangeClass = ace.getSelectionRange().constructor;
    const events = new AbortController();
    let source = '';
    let blocks: LiveBlock[] = [];
    let active: LiveBlock | undefined;
    let tail: LiveBlock | undefined;
    let activeCell: {cell: MarkdownLiveCell; preview: Node[]; changed: boolean} | undefined;
    let activeFence: ActiveFence | undefined;
    // 右键菜单打开时会抢走编辑焦点（focusout → deactivate），上方/下方段落等
    // 需要块边界的命令改用 focusAt 时保存的范围，不依赖活动块存活；
    // render() 会重排块偏移，一并失效（外部改源后宁可不动作，不插错位置）
    let focusedBounds: SourceSpan | undefined;
    // focusAt 命中的编辑作用域：行级命令（标题/引用/列表/缩进）在表格单元格或
    // 围栏语言区内必须拒判——整行改写会破坏表格行与围栏标记（审查 🔴2）
    let focusedScope: 'text' | 'cell' | 'lang' = 'text';
    let composing: {span: SourceSpan; caret: number} | undefined;
    let placedCaret: (LiveCaretPoint & {source: number}) | undefined;
    let dragStart: LiveBlock | undefined;
    let verticalX: number | undefined;
    let applying = false;
    let externalPending = false;
    let refreshQueued = false;

    body.classList.add('md-live');
    body.tabIndex = 0;
    body.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
    body.setAttribute('role', 'textbox');
    body.setAttribute('aria-label', 'Markdown 即时编辑');
    body.setAttribute('aria-multiline', 'true');
    body.spellcheck = false;
    const toolbar = mountLiveTableToolbar(body, events.signal, tableHost.menu, tableTarget);

    function render(caret?: number, blockStart?: number, goal?: number, snapshot?: string) {
        toolbar.hide();
        tail = undefined;
        const scrollTop = scroller?.scrollTop;
        active = undefined;
        activeCell = undefined;
        activeFence = undefined;
        focusedBounds = undefined;
        placedCaret = undefined;
        source = snapshot ?? lf(session.getValue());
        externalPending = false;
        const template = owner.createElement('template');
        template.innerHTML = renderHtml(source);
        // plaintext-only 宿主被引擎强制 pre-wrap，渲染 HTML 的块间换行会变成幽灵空行，进 DOM 前先清洗。
        normalizeLiveWhitespace(template.content);
        const rendered = Array.from(template.content.children).filter((el): el is HTMLElement =>
            el instanceof HTMLElement && el.matches('.md-block[data-md-start][data-md-end]'));
        blocks = markdownSourceSpans(source, rendered.map(el => ({
            start: Number(el.dataset.mdStart), end: Number(el.dataset.mdEnd),
            list: el.firstElementChild?.matches('ul, ol'),
        }))).map(({start, end, block}) => {
            const element = block === null ? owner.createElement('div') : rendered[block];
            element.classList.add('md-live-block');
            element.style.removeProperty('display');
            // 渲染内容可以包含原生 HTML，浏览器只编辑活动源码块。
            element.querySelectorAll('[contenteditable]').forEach(el => el.removeAttribute('contenteditable'));
            element.contentEditable = 'false';
            const raw = source.slice(start, end);
            if (block === null) {
                element.classList.add(raw.trim() ? 'md-live-raw' : 'md-live-gap');
                if (raw.trim()) element.textContent = raw;
            }
            const entry: LiveBlock = {start, end, element};
            // 单块分类与可编辑投影用同一次解析；全文预览仍负责跨块引用和净化。
            let tokens: ReturnType<ParseLiveMarkdown> | undefined;
            const parseBlock = () => tokens ??= parse(raw);
            const table = element.querySelector<HTMLTableElement>(':scope > table');
            if (table) element.classList.add('md-live-table');
            if (table && parseBlock()[0]?.type === 'table_open') {
                entry.table = mapMarkdownLiveTable(table, raw, start);
            }
            if (!entry.table) {
                // 代码围栏与公式块非活动时沿用预览（高亮 / KaTeX），进入后再挂专用编辑区
                entry.fence = parseMarkdownFence(raw, start);
                if (!entry.fence) entry.math = parseMathBlock(raw, start);
                if (!entry.fence && !entry.math && parseBlock()[0]?.type === 'html_block') {
                    entry.html = true;
                    element.classList.add('md-live-html');
                }
            }
            if (!entry.table) formatBlock(entry, true, parseBlock);
            return entry;
        });
        body.replaceChildren(...blocks.map(block => block.element));
        afterRender();
        if (caret !== undefined) {
            const block = blocks.find(block => block.start === blockStart && caret <= block.end)
                ?? blocks.find(block => block.start === caret && !block.element.classList.contains('md-live-gap'))
                ?? blocks.find(block => caret >= block.start && caret <= block.end);
            if (block) {
                activate(block, caret, scrollTop, goal);
                return;
            }
        }
        if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop;
    }

// ===== 块级投影与预览绘制（高亮 / KaTeX / HTML 块） =====
    function formatBlock(block: LiveBlock, preservePreviewLinks = false, parseBlock = parse) {
        const raw = source.slice(block.start, block.end);
        const projected = projectMarkdownLiveBlock(raw, parseBlock);
        block.kind = undefined;
        if (typeof projected !== 'object') return false;
        const previous = !preservePreviewLinks && block.element.childNodes.length === 1 ? block.element.firstElementChild : null;
        const content = buildMarkdownLiveDom(owner, projected, previous);
        if (content.textContent !== raw) return false;
        // 整篇预览能解析远处的引用定义，单块解析缺乏这些上下文。
        if (preservePreviewLinks && content instanceof Element &&
            block.element.querySelectorAll('a').length !== content.querySelectorAll('a').length) return false;
        block.kind = projected.tag;
        block.element.classList.remove('md-live-gap', 'md-live-raw', 'md-live-source');
        block.element.classList.add('md-live-formatted');
        if (content !== previous) block.element.replaceChildren(content);
        return true;
    }

    function paintActive(block: LiveBlock) {
        if (block.fence) return paintFence(block, block.fence);
        if (block.math) return paintMath(block, block.math);
        if (block.html) return paintHtml(block);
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

    // —— 代码围栏与公式块的专用编辑区（交接文档 §1）：语言单独改，正文整块编辑 ——
    function paintFence(block: LiveBlock, fence: MarkdownFence) {
        const wrap = owner.createElement('div');
        wrap.className = 'md-live-fence';
        const bar = owner.createElement('div');
        bar.className = 'md-live-fence-bar';
        const lang = owner.createElement('span');
        lang.className = 'md-live-fence-lang';
        lang.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
        lang.spellcheck = false;
        lang.setAttribute('aria-label', '代码语言');
        lang.textContent = source.slice(fence.infoStart, fence.infoEnd);
        const code = owner.createElement('pre');
        code.className = 'md-live-fence-code';
        code.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
        code.spellcheck = false;
        code.textContent = source.slice(fence.bodyStart, fence.bodyEnd);
        bar.append(lang);
        wrap.append(bar, code);
        block.element.classList.remove('md-live-source');
        block.element.replaceChildren(wrap);
        activeFence = {
            zone: 'code', kind: 'fence', block, code, lang,
            body: {start: fence.bodyStart, end: fence.bodyEnd},
            info: {start: fence.infoStart, end: fence.infoEnd},
        };
    }

    function paintMath(block: LiveBlock, math: MathBlock) {
        const wrap = owner.createElement('div');
        wrap.className = 'md-live-math';
        const code = owner.createElement('pre');
        code.className = 'md-live-math-code';
        code.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
        code.spellcheck = false;
        code.textContent = source.slice(math.bodyStart, math.bodyEnd);
        const preview = owner.createElement('div');
        preview.className = 'md-live-math-preview';
        // 预览走共享渲染净化链；KaTeX 输出不参与光标与复制范围计算
        preview.innerHTML = renderHtml(source.slice(block.start, block.end));
        wrap.append(code, preview);
        block.element.classList.remove('md-live-source');
        block.element.replaceChildren(wrap);
        activeFence = {
            zone: 'code', kind: 'math', block, code, preview,
            body: {start: math.bodyStart, end: math.bodyEnd},
        };
    }

    /** HTML 块（Typora 式）：整块源码进代码块式编辑区，类型标签固定为 HTML，不可编辑。 */
    function paintHtml(block: LiveBlock) {
        const wrap = owner.createElement('div');
        wrap.className = 'md-live-fence';
        const bar = owner.createElement('div');
        bar.className = 'md-live-fence-bar';
        const label = owner.createElement('span');
        label.className = 'md-live-fence-label';
        label.textContent = 'HTML';
        const code = owner.createElement('pre');
        code.className = 'md-live-fence-code';
        code.contentEditable = ace.getReadOnly() ? 'false' : 'plaintext-only';
        code.spellcheck = false;
        code.textContent = source.slice(block.start, block.end);
        bar.append(label);
        wrap.append(bar, code);
        block.element.classList.remove('md-live-source');
        block.element.replaceChildren(wrap);
        activeFence = {
            zone: 'code', kind: 'html', block, code,
            body: {start: block.start, end: block.end},
        };
    }

    /** 源码在快速路径内变化后，只刷新专用编辑区的文本与预览，不重建 DOM（保持组字与焦点稳定）。 */
    function repaintActive(block: LiveBlock) {
        if (activeFence?.kind === 'html' && activeFence.block === block) {
            activeFence.body = {start: block.start, end: block.end};
            activeFence.code.textContent = source.slice(block.start, block.end);
            return;
        }
        if (block.fence) {
            const fence = parseMarkdownFence(source.slice(block.start, block.end), block.start);
            if (fence) {
                block.fence = fence;
                if (activeFence) {
                    activeFence.body = {start: fence.bodyStart, end: fence.bodyEnd};
                    activeFence.info = {start: fence.infoStart, end: fence.infoEnd};
                    if (activeFence.code) activeFence.code.textContent = source.slice(fence.bodyStart, fence.bodyEnd);
                    if (activeFence.lang) activeFence.lang.textContent = source.slice(fence.infoStart, fence.infoEnd);
                }
                return;
            }
            block.fence = undefined;
            // 专用编辑区已被 replaceChildren 移除：必须同步清引用，
            // 否则 editRegion 会返回 detach 元素与陈旧范围，后续击键错位或被吞
            activeFence = undefined;
            paintActive(block);
            return;
        }
        if (block.math) {
            const math = parseMathBlock(source.slice(block.start, block.end), block.start);
            if (math) {
                block.math = math;
                if (activeFence) {
                    activeFence.body = {start: math.bodyStart, end: math.bodyEnd};
                    if (activeFence.code) activeFence.code.textContent = source.slice(math.bodyStart, math.bodyEnd);
                    if (activeFence.preview) activeFence.preview.innerHTML = renderHtml(source.slice(block.start, block.end));
                }
                return;
            }
            block.math = undefined;
            activeFence = undefined;
            paintActive(block);
            return;
        }
        paintActive(block);
    }

// ===== 活动块 / 单元格 / 围栏的激活与退出 =====
    /** 输入事件按目标决定围栏编辑区当前作用域（正文或语言信息串）。 */
    function fenceZoneFor(target: Node | null) {
        if (!activeFence) return;
        const el = target instanceof Element ? target : target?.parentElement;
        if (!el) return;
        if (activeFence.lang && (el === activeFence.lang || activeFence.lang.contains(el))) activeFence.zone = 'lang';
        else if (el === activeFence.code || activeFence.code.contains(el)) activeFence.zone = 'code';
    }

    function placeActive(caret: number, scrollTop?: number, goal?: number) {
        const region = editRegion();
        if (goal !== undefined && region) {
            // 先让目标首/末行可命中，再设置最终选区。中途不跳到行尾、不写两次 Ace。
            const edge = markdownLiveCaretPoint(region.element, caret - region.start);
            if (scroller) revealMarkdownLiveCaret(scroller, edge, region.element);
            caret = markdownVerticalTarget(region, edge, caret, goal);
            scrollTop = scroller?.scrollTop;
        }
        selectCaret(caret, scrollTop);
        syncAceCaret(caret);
    }

    function activate(block: LiveBlock, caret: number, scrollTop = scroller?.scrollTop, goal?: number) {
        if (block.table) {
            const cell = block.table.flat().find(({source}) => caret >= source.start && caret <= source.end) ?? block.table[0][0];
            activateCell(block, cell, caret, scrollTop, goal);
            return;
        }
        active = block;
        block.element.removeAttribute('contenteditable');
        block.element.classList.add('md-live-active');
        if (!block.kind) {
            block.preview = {raw: source.slice(block.start, block.end), children: Array.from(block.element.childNodes)};
            paintActive(block);
        }
        // 预览命中有时只能给出整块末端，不能把插入点留在代码闭合符或列表后的隐藏空行。
        if (activeFence) {
            const info = activeFence.info;
            if (info && caret >= info.start && caret <= info.end) activeFence.zone = 'lang';
            const region = editRegion()!;
            caret = Math.min(region.end, Math.max(region.start, caret));
        } else if (block.kind === 'ul' || block.kind === 'ol') {
            const tail = /\n[ \t\n]*$/.exec(source.slice(block.start, block.end));
            if (tail) caret = Math.min(caret, block.end - tail[0].length);
        }
        placeActive(caret, scrollTop, goal);
    }

    function paintCell(cell: MarkdownLiveCell) {
        const raw = source.slice(cell.source.start, cell.source.end);
        const projection = projectMarkdownLiveCell(raw, parseInline);
        const content = projection && buildMarkdownLiveDom(owner, projection);
        cell.element.replaceChildren(raw
            ? (content?.textContent === raw ? content : owner.createTextNode(raw))
            : owner.createElement('br'));
    }

    function activateCell(block: LiveBlock, cell: MarkdownLiveCell, caret: number, scrollTop = scroller?.scrollTop, goal?: number) {
        active = block;
        // 只让单元格成为编辑宿主，table 和行容器使用预览原本的空白与列宽算法。
        activeCell = {cell, preview: Array.from(cell.element.childNodes), changed: false};
        cell.element.classList.add('md-live-cell-active');
        cell.element.contentEditable = 'true';
        paintCell(cell);
        const offset = Math.max(cell.source.start, Math.min(cell.source.end, caret));
        placeActive(offset, scrollTop, goal);
        if (!ace.getReadOnly()) toolbar.show(cell.element);
    }

    // 菜单获焦后活动格可能已恢复为预览。保存索引和源码快照，失效时拒绝写回。
    function tableTarget(block = active, cell = activeCell?.cell) {
        if (!block?.table || !cell) return;
        const {row, column} = cell;
        const {start, end} = block;
        const snapshot = source;
        const rows = block.table.length;
        const columns = block.table[0].length;
        return {rows, columns, row, column, readonly: !!ace.getReadOnly(),
            run(command: string, size?: {rows: number; columns: number}) {
                if (events.signal.aborted || composing || (externalPending && refresh()) || snapshot !== source) return;
                const raw = source.slice(start, end);
                if (command === 'copy') {
                    void Promise.resolve(tableHost.copy(raw, '表格')).catch(e => tableHost.flash(String(e), true));
                    return;
                }
                if (ace.getReadOnly()) return;
                try {
                    const patch = editLiveTable(raw, {row, column}, command, size);
                    writeSource({start, end}, patch.text);
                    render();
                    const next = blocks.find(b => b.start === start);
                    const target = next?.table?.[patch.row]?.[patch.column];
                    if (patch.text && next && target) activateCell(next, target, target.source.start);
                    else {
                        body.focus({preventScroll: true});
                        syncAceCaret(start);
                    }
                } catch (e) {
                    tableHost.flash((e as Error).message, true);
                }
            }};
    }

    function tableMenuAt(x: number, y: number) {
        const element = owner.elementFromPoint(x, y)?.closest('td,th');
        if (!element || !body.contains(element)) return;
        const block = blockOf(element);
        const cell = block?.table?.flat().find(c => c.element === element);
        const target = cell && tableTarget(block, cell);
        return target && liveTableActions(target);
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
        normalizeLiveWhitespace(template.content);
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
        activeFence = undefined;
        placedCaret = undefined;
        if (block === tail) {
            block.element.remove();
            blocks.pop();
            tail = undefined;
            return true;
        }
        block.element.contentEditable = 'false';
        block.element.classList.remove('md-live-active', 'md-live-source');
        if (activeCell) {
            toolbar.hide();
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

// ===== 光标与选区映射 =====
    function selectCaret(caret: number, scrollTop = scroller?.scrollTop) {
        const region = editRegion();
        if (!region) return;
        const offset = caret - region.start;
        revealMarkdownLiveSyntax(region.element, offset);
        const point = markdownLiveCaretPoint(region.element, offset);
        const focusTarget = activeFence ? region.element : activeCell?.cell.element ?? body;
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
        if (activeFence) {
            const useLang = activeFence.zone === 'lang' && activeFence.lang;
            const span = useLang ? activeFence.info! : activeFence.body;
            const element = useLang ? activeFence.lang! : activeFence.code;
            return {...span, element};
        }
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
        const region = editRegion();
        // 普通块内的原生移行不必逐块查找归属；只有跨块选区才需要预览边界。
        if (region?.element.contains(node)) return region.start + markdownLiveDomOffset(region.element, {node, offset});
        const block = blockOf(node);
        return end ? block?.end : block?.start;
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

// ===== 源码写回与块偏移维护 =====
    function writeSource({start, end}: SourceSpan, insert: string) {
        verticalX = undefined;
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
                // 除块边界外，专用区域也保存了 Ace 原文中的绝对偏移。
                if (candidate.fence) {
                    candidate.fence.infoStart += delta;
                    candidate.fence.infoEnd += delta;
                }
                const bodySpan = candidate.fence ?? candidate.math;
                if (bodySpan) {
                    bodySpan.bodyStart += delta;
                    bodySpan.bodyEnd += delta;
                }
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

    function replaceCell(block: LiveBlock, span: SourceSpan, insert: string, focus: boolean, caretOverride?: number) {
        const edit = activeCell;
        if (!edit || !block.table) return;
        const cell = edit.cell;
        const previous = source.slice(cell.source.start, cell.source.end);
        const caretInInsert = caretOverride === undefined ? insert.length : caretOverride - span.start;
        const change = markdownTableCellChange(source, cell.source, span, insert, caretInInsert);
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

    function replace({start, end}: SourceSpan, insert: string, focus = true, caretOverride?: number, reparseBlocks = false) {
        if (ace.getReadOnly()) return;
        // 当前 DOM 选区属于当前快照，不能用旧偏移修改更新后的文档。
        if (externalPending && refresh()) return;
        insert = lf(insert);
        // 文末空段只在首次输入时补齐 Markdown 段间换行，与输入合并为一次可撤销编辑。
        if (tail && insert && start === source.length && end === start) {
            const prefix = !source || source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n';
            insert = prefix + insert;
            if (caretOverride !== undefined) caretOverride += prefix.length;
            reparseBlocks = true;
        }
        const cell = activeCell?.cell.source;
        if (active && cell && start >= cell.start && end <= cell.end) {
            replaceCell(active, {start, end}, insert, focus, caretOverride);
            return;
        }
        const caret = caretOverride ?? start + insert.length;
        // 开闭标记紧挨的空围栏没有正文行。首次输入要补分隔换行，否则文字会吞掉闭合标记。
        if (insert && activeFence?.zone === 'code' && start === end && start === activeFence.body.start &&
            start === activeFence.body.end && source[start - 1] === '\n' && source[start] !== '\n' &&
            (active?.fence?.terminated || active?.math?.terminated)) insert += '\n';
        writeSource({start, end}, insert);
        if (!reparseBlocks && active && !activeCell && !insert.includes('\n\n') && start >= active.start && end <= active.end &&
            !(insert.trim() && active.element.classList.contains('md-live-gap'))) {
            const scrollTop = scroller?.scrollTop;
            source = lf(session.getValue());
            // Ctrl+B / 链接等命令把光标夹在标记中间，移动后续块必须使用实际长度差。
            shiftBlockOffsets(active, insert.length - (end - start));
            // 专用编辑区（围栏 / 公式）只刷新文本与预览；其余重投影整块
            repaintActive(active);
            if (focus) selectCaret(caret, scrollTop);
            syncAceCaret(caret);
        } else {
            render(focus ? caret : undefined);
        }
    }

// ===== 输入与组字（删除 / beforeinput / 中文输入法） =====
    function handleDelete(event: InputEvent, span: SourceSpan) {
        if (span.start !== span.end) return replace(span, '');
        if (tail && span.start === source.length) {
            if (event.inputType.endsWith('Backward')) {
                deactivate();
                const last = [...blocks].reverse().find(b => !b.element.classList.contains('md-live-gap'));
                if (last) activate(last, visibleEdge(last, true));
            }
            return;
        }
        const backward = event.inputType.endsWith('Backward');
        // 正文、语言栏及公式都各自只编辑一个字段，边缘单字删除不能吃掉字段外的换行/定界符。
        const bounds = activeFence ? (activeFence.zone === 'lang' ? activeFence.info : activeFence.body) : activeCell?.cell.source;
        const text = backward ? source.slice(bounds?.start ?? 0, span.start) : source.slice(span.end, bounds?.end);
        if (!text) return;
        const segment = graphemes.segment(text).containing(backward ? text.length - 1 : 0);
        const length = segment?.segment.length ?? 1;
        replace(backward ? {start: span.start - length, end: span.end} : {start: span.start, end: span.end + length}, '');
    }

    function beforeInput(event: InputEvent) {
        if (event.isComposing && composing && !ace.getReadOnly()) return;
        fenceZoneFor(event.target as Node | null);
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
            else if (!exitEmptyItem(span)) replace(span, paragraphBreak(span.start));
        }
        if (event.inputType.startsWith('delete') && event.inputType !== 'deleteByCut') handleDelete(event, span);
    }

    function startComposition() {
        verticalX = undefined;
        const region = editRegion();
        if (!region || ace.getReadOnly()) return;
        const span = selected();
        if (span && span.start >= region.start && span.end <= region.end) composing = {span, caret: span.end};
    }

    function finishComposition(focus: boolean, committed?: string) {
        if (!composing) return;
        const {span, caret} = composing;
        composing = undefined;
        // 组字期间延迟外部刷新；确认和取消都要协调最新源文，不能把旧选区写回。
        if (externalPending && refresh()) return;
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

// ===== 鼠标交互（点击定位 / 空项退出 / 段落切分 / 回车） =====
    // 末块可能是表格、图片或 HTML，不能把文末位置交给块内的光标映射。
    function focusTail() {
        if (ace.getReadOnly() || composing) return;
        if (externalPending) refresh();
        if (tail) return selectCaret(source.length);
        if (!deactivate()) render();
        const element = owner.createElement('div');
        element.className = 'md-live-block md-live-gap';
        tail = {element, start: source.length, end: source.length};
        blocks.push(tail);
        body.append(element);
        activate(tail, source.length);
    }

    function belowContent(y: number) {
        return y >= body.getBoundingClientRect().bottom - parseFloat(getComputedStyle(body).paddingBottom);
    }

    function click(event: MouseEvent) {
        event.preventDefault();
        event.stopPropagation();
        if (composing || ace.getReadOnly() || owner.getSelection()?.isCollapsed === false) return;
        if (!(event.target instanceof Node)) return;
        if (event.target === body && belowContent(event.clientY)) return focusTail();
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

    function exitEmptyItem(span: SourceSpan) {
        if (span.start !== span.end || !active || activeCell || activeFence ||
            (active.kind !== 'ul' && active.kind !== 'ol' && active.kind !== 'blockquote')) return false;
        const {lineStart, lineEnd} = liveCommandLineRange(source, span);
        const line = source.slice(lineStart, lineEnd);
        const marker = active.kind === 'blockquote' ? /^ {0,3}>[ \t]*$/
            : /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+(?:\[[ xX]\][ \t]*)?)?$/;
        if (!marker.test(line)) return false;
        if (externalPending && refresh()) return true;
        // 只替换当前空项。两侧已有的换行必须保留，段落之间不足一行时才补齐。
        const before = lineStart && source[lineStart - 2] !== '\n' ? '\n' : '';
        const after = lineEnd < source.length && source[lineEnd + 1] !== '\n' ? '\n' : '';
        writeSource({start: lineStart, end: lineEnd}, before + after);
        render(lineStart + before.length);
        return true;
    }

    function paragraphBreak(offset: number) {
        const kind = active?.kind;
        if (!kind) return '\n';
        if (kind === 'ul' || kind === 'ol') {
            const start = Math.max(source.lastIndexOf('\n', offset - 1) + 1, active!.start);
            const marker = /^( {0,3})([-+*]|(\d{1,9})([.)]))[ \t]+/.exec(source.slice(start, offset));
            if (marker) {
                const next = marker[3] ? String(Number(marker[3]) + 1) + marker[4] : marker[2];
                const task = /^\[[ xX]\][ \t]+/.test(source.slice(start + marker[0].length, offset));
                return '\n' + marker[1] + next + (task ? ' [ ] ' : ' ');
            }
        }
        if (kind === 'blockquote') return '\n> ';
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
            if (!event.shiftKey && exitEmptyItem(span)) return;
            replace(span, event.shiftKey ? (active.kind ? '  \n' : '\n') : paragraphBreak(span.start));
        } else if (span.start !== span.end) {
            replace(span, '\n\n');
        } else {
            const block = blocks.find(block => span.start >= block.start && span.start <= block.end);
            if (block) activate(block, span.start);
        }
    }

// ===== 上下移动与跨块导航 =====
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

    // Chromium 不会可靠地越过 contenteditable=false 的相邻预览块。
    // 只接管单光标在可见边缘处的横向一步，块内移动、组字、修饰键及扩选仍交给浏览器。
    function visibleEdge(block: LiveBlock, last: boolean) {
        if (block.table) {
            const cell = last ? block.table.at(-1)!.at(-1)! : block.table[0][0];
            return last ? cell.source.end : cell.source.start;
        }
        const bodySpan = block.fence ?? block.math;
        if (bodySpan) return last ? bodySpan.bodyEnd : bodySpan.bodyStart;
        if (!block.kind) return last ? block.end : block.start;
        const point = markdownLiveCaretPoint(block.element, last ? block.end - block.start : 0);
        return block.start + markdownLiveDomOffset(block.element, point);
    }

    function neighbour(block: LiveBlock, step: number) {
        let index = blocks.indexOf(block) + step;
        while (blocks[index]?.element.classList.contains('md-live-gap')) index += step;
        return blocks[index];
    }

    function verticalMove(event: KeyboardEvent) {
        const region = editRegion();
        const selection = owner.getSelection();
        if (!active || !region || activeFence?.zone === 'lang' || !selection?.isCollapsed ||
            !selection.rangeCount || !region.element.contains(selection.anchorNode)) {
            verticalX = undefined;
            return false;
        }
        const down = event.key === 'ArrowDown';
        const origin = markdownVerticalOrigin(region, selection.getRangeAt(0), down, verticalX);
        verticalX = origin.x;
        // 块内交给原生视觉行移动，保留折行亲和性、字形和输入法行为。
        if (!origin.atEdge) return false;
        const step = down ? 1 : -1;
        const cell = activeCell?.cell;
        const sibling = cell && active.table?.[cell.row + step]?.[cell.column];
        const next = sibling ? active : neighbour(active, step);
        if (!next) return false;
        const row = next.table?.at(down ? 0 : -1);
        const target = sibling ?? (row && (row.find(c => c.element.getBoundingClientRect().right >= origin.x) ?? row.at(-1)));
        const caret = target ? (down ? target.source.start : target.source.end) : visibleEdge(next, !down);
        event.preventDefault();
        if (!deactivate()) render(caret, next.start, origin.x);
        else if (target) activateCell(next, target, caret, undefined, origin.x);
        else activate(next, caret, undefined, origin.x);
        verticalX = origin.x;
        return true;
    }

    function crossBlock(event: KeyboardEvent) {
        if (!active || activeCell || activeFence?.zone === 'lang' || ace.getReadOnly() || event.defaultPrevented ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return false;
        const span = selected();
        if (!span || span.start !== span.end) return false;
        const forward = event.key === 'ArrowRight';
        const edge = visibleEdge(active, forward);
        if (forward ? span.start < edge : span.start > edge) return false;
        const step = forward ? 1 : -1;
        const next = neighbour(active, step);
        if (!next) return false;
        const caret = visibleEdge(next, !forward);
        event.preventDefault();
        if (deactivate()) activate(next, caret);
        else render(caret, next.start);
        return true;
    }

// ===== 剪贴板、外部变更刷新与事件绑定 =====
    function clipboard(event: ClipboardEvent) {
        if (!event.clipboardData || composing) return;
        if (event.type === 'paste') {
            event.preventDefault();
            if (ace.getReadOnly()) return;
            // 剪贴板带图片时优先落盘插入（文本与图片并存以图片为准，Typora 同口径）；
            // 文件读取与写盘异步进行，完成后在光标处插入引用
            const imageItem = Array.from(event.clipboardData.items ?? [])
                .find((item) => item.type.startsWith('image/'));
            if (imageItem) {
                if (!saveImage) return;
                const file = imageItem.getAsFile();
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => {
                    void Promise.resolve(saveImage(String(reader.result))).then(mdPath => {
                        if (!mdPath || events.signal.aborted) return;
                        const cursor = ace.getCursorPosition();
                        const caret = markdownSourceOffset(source, cursor.row, cursor.column);
                        const span = selected() ?? {start: caret, end: caret};
                        runCommand('insert', '![图片](' + mdPath + ')', span);
                    });
                };
                reader.readAsDataURL(file);
                return;
            }
            const span = selected();
            if (span && event.clipboardData.types.includes('text/plain')) {
                const text = event.clipboardData.getData('text/plain');
                // 多行粘贴可以在没有空行时分出标题、段落、列表等不同块；不沿用旧的单块边界。
                // 围栏与单元格仍走字段内编辑，保持普通文本和表格转义语义。
                replace(span, text, true, undefined, !activeFence && !activeCell && /[\r\n]/.test(text));
            }
            return;
        }
        const span = selected();
        if (!span || span.start === span.end) return;
        event.preventDefault();
        event.clipboardData.setData('text/plain', source.slice(span.start, span.end));
        if (event.type === 'cut') replace(span, '');
    }

    function refresh() {
        if (events.signal.aborted || composing || !externalPending) return false;
        externalPending = false;
        const text = lf(session.getValue());
        if (source === text) return false;
        const cursor = ace.getCursorPosition();
        const caret = active && body.contains(owner.activeElement) ? markdownSourceOffset(text, cursor.row, cursor.column) : undefined;
        render(caret, undefined, undefined, text);
        return true;
    }

    const options = {signal: events.signal};
    const changed = () => {
        if (applying) return;
        externalPending = true;
        if (refreshQueued) return;
        refreshQueued = true;
        queueMicrotask(() => { refreshQueued = false; refresh(); });
    };
    session.on('change', changed);
    body.addEventListener('pointerdown', event => {
        verticalX = undefined;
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
    scroller?.addEventListener('click', event => {
        if (event.target === scroller && belowContent(event.clientY)) focusTail();
    }, options);
    body.addEventListener('auxclick', event => event.preventDefault(), options);
    body.addEventListener('drop', event => event.preventDefault(), options);
    body.addEventListener('beforeinput', beforeInput, options);
    body.addEventListener('compositionstart', startComposition, options);
    body.addEventListener('compositionend', event => finishComposition(true, event.data), options);
    function leaveEditor(event: FocusEvent) {
        if (event.relatedTarget instanceof Node && (body.contains(event.relatedTarget) || toolbar.bar.contains(event.relatedTarget))) return;
        verticalX = undefined;
        finishComposition(false);
        if (!events.signal.aborted && !deactivate()) render();
    }
    body.addEventListener('focusout', leaveEditor, options);
    toolbar.bar.addEventListener('focusout', leaveEditor, options);
    owner.addEventListener('selectionchange', () => {
        const region = editRegion();
        if (!region || composing || !body.contains(owner.activeElement)) return;
        const span = selected();
        // 原生上下移动没有 beforeinput，Ace 也需要跟随，否则切回源码时仍在上一行。
        if (!ace.getReadOnly() && span && span.start === span.end && span.start !== placedCaret?.source &&
            region.element.contains(owner.getSelection()?.anchorNode ?? null)) syncAceCaret(span.start);
        revealMarkdownLiveSyntax(region.element, span?.start === span?.end && span ? span.start - region.start : undefined);
    }, options);
    body.addEventListener('keydown', event => {
        const vertical = (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
            !(event.defaultPrevented || event.isComposing || composing || event.shiftKey || event.ctrlKey ||
                event.altKey || event.metaKey || ace.getReadOnly());
        if (!vertical) verticalX = undefined;
        if (event.isComposing || composing) return;
        if (event.key === 'End' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !ace.getReadOnly()) {
            event.preventDefault();
            return focusTail();
        }
        fenceZoneFor(event.target as Node | null);
        if (vertical ? verticalMove(event) : crossBlock(event)) return;
        if (/^(Arrow|Home|End)/.test(event.key)) placedCaret = undefined;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            const fenceEl = activeFence ? (activeFence.zone === 'lang' && activeFence.lang ? activeFence.lang : activeFence.code) : undefined;
            owner.getSelection()?.selectAllChildren(fenceEl ?? activeCell?.cell.element ?? body);
        }
        if (event.key === 'Tab' && !ace.getReadOnly() && !event.altKey && !event.ctrlKey && !event.metaKey) {
            // 成功移格后阻止浏览器再跳一次；表格首尾仍允许键盘用户离开。
            if (moveCell(event.shiftKey ? 'previous' : 'next')) {
                event.preventDefault();
                return;
            }
            if (activeFence && activeFence.zone === 'code') {
                // 围栏正文里的 Tab 插入缩进，不把焦点移出代码区
                const span = selected();
                if (span) {
                    event.preventDefault();
                    replace(span, '  ');
                }
            }
        }
        if (event.key === 'Enter') enter(event);
    }, options);
    body.addEventListener('focusin', event => fenceZoneFor(event.target as Node | null), options);
    // 从源码切换时宿主会直接聚焦画布。只处理首次键盘焦点，后续点击仍使用实际命中点。
    body.addEventListener('focusin', event => {
        if (event.target !== body || active || dragStart || ace.getReadOnly()) return;
        const pos = ace.getCursorPosition();
        const caret = markdownSourceOffset(source, pos.row, pos.column);
        const contains = (b: LiveBlock) => caret >= b.start && caret <= b.end;
        // 源码光标在空白行时也要有活动区，否则上下键只会滚动面板。
        const block = blocks.find(b => (b.kind || b.table || b.fence || b.math) && contains(b))
            ?? blocks.find(b => b.element.classList.contains('md-live-gap') && contains(b));
        if (block) activate(block, caret === block.start ? visibleEdge(block, false) : caret);
    }, {...options, once: true});
    for (const type of ['copy', 'cut', 'paste'] as const) body.addEventListener(type, clipboard, options);
    render();

    // —— 命令入口：局部快捷键与右键菜单共用（键盘与右键调用同一套 Markdown 动作） ——

// ===== 命令入口与右键菜单 =====
    /** 当前可操作的源码范围：选区优先，其次活动单元格，再次活动块内光标。 */
    function currentSpan(): SourceSpan | undefined {
        const span = selected();
        if (span) return span;
        if (activeCell) return {...activeCell.cell.source};
        if (activeFence) return {...(activeFence.zone === 'lang' && activeFence.info ? activeFence.info : activeFence.body)};
        if (active) {
            const cursor = ace.getCursorPosition();
            const caret = Math.min(Math.max(markdownSourceOffset(source, cursor.row, cursor.column), active.start), active.end);
            return {start: caret, end: caret};
        }
        return undefined;
    }

    /** 执行一条 Markdown 命令；spanOverride 供右键菜单传打开菜单时保存的范围。 */
    function runCommand(command: string, args?: any, spanOverride?: SourceSpan): boolean {
        if (ace.getReadOnly() || composing) return false;
        if (command === 'table-action') {
            const target = tableTarget();
            if (!target) return false;
            target.run(args);
            return true;
        }
        if (externalPending && refresh() && spanOverride) return false;
        // 上方 / 下方段落：按块边界插入空行（键盘用活动块，菜单用 focusAt 保存的边界），
        // 走整篇重绘让新空行成为可编辑的间隙块
        if (command === 'paragraph-above' || command === 'paragraph-below') {
            const bounds = active ? {start: active.start, end: active.end} : focusedBounds;
            if (!bounds || bounds.start > source.length || bounds.end > source.length) return false;
            const patch = insertParagraphAround(source, bounds, command === 'paragraph-above' ? 'above' : 'below');
            writeSource({start: patch.start, end: patch.end}, patch.insert);
            render(patch.caret);
            return true;
        }
        // 行级命令按整行改写：在表格单元格、围栏语言区或代码正文里会把表格行 /
        // 围栏与代码内容一起改坏，必须拒判（返回 false 放行全局键位，审查 🔴2）
        if (LINE_LEVEL_COMMANDS.has(command)) {
            const scope = activeCell ? 'cell'
                : activeFence ? (activeFence.zone === 'lang' ? 'lang' : 'code')
                : (active ? 'text' : focusedScope);
            if (scope !== 'text') return false;
        }
        const span = spanOverride ?? currentSpan();
        if (!span || span.start < 0 || span.end > source.length || span.start > span.end) return false;
        const patch = applyLiveCommand(command, source, span, args);
        if (!patch) return false;
        replace({start: patch.start, end: patch.end}, patch.insert, true, patch.caret);
        return true;
    }

    /** 读取源码范围文本（剪贴板动作使用；范围按当前源码钳制）。 */
    function readSpan(span: SourceSpan | undefined): string {
        if (!span) return '';
        const start = Math.max(0, Math.min(source.length, span.start));
        const end = Math.max(start, Math.min(source.length, span.end));
        return source.slice(start, end);
    }

    /** 右键菜单入口：激活命中点所在块 / 单元格并返回可操作范围（交接文档 §3）。 */
    function focusAt(x: number, y: number): SourceSpan | undefined {
        if (composing) return currentSpan();
        const hit = owner.caretRangeFromPoint?.(x, y);
        const node = owner.elementFromPoint(x, y)?.closest('td,th') ?? hit?.startContainer ?? null;
        if (!node) return currentSpan();
        const block = blockOf(node);
        if (!block) return currentSpan();
        focusedBounds = {start: block.start, end: block.end};
        if (block.table) {
            const target = node instanceof Element ? node : node.parentElement;
            const element = target?.closest('td,th');
            const cell = block.table.flat().find(cell => cell.element === element) ?? block.table[0][0];
            focusedScope = 'cell';
            if (cell && cell !== activeCell?.cell) {
                const caret = clickOffset({...cell.source, element: cell.element}, {clientX: x, clientY: y} as MouseEvent);
                // 与 click() 同一兜底：deactivate 失败说明活动块有未恢复的编辑，
                // 整篇重绘后按 blockStart 重新激活，不操作 detach 的旧块元素（审查 🟡3）
                if (deactivate()) activateCell(block, cell, caret);
                else render(caret, block.start);
            }
            return currentSpan();
        }
        focusedScope = activeFence?.zone === 'lang' ? 'lang' : 'text';
        if (active !== block) {
            const caret = clickOffset(block, {clientX: x, clientY: y} as MouseEvent);
            if (deactivate()) activate(block, caret);
            else render(caret, block.start);
        }
        return currentSpan();
    }

    return {refresh, runCommand, currentSpan, focusAt, tableMenuAt, readSpan, dispose() {
        finishComposition(false);
        events.abort();
        session.off('change', changed);
        body.classList.remove('md-live');
        for (const attr of ['contenteditable', 'tabindex', 'role', 'aria-label', 'aria-multiline', 'spellcheck']) body.removeAttribute(attr);
        body.replaceChildren();
    }};
}
