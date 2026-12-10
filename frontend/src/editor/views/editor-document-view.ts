// editor-document-view.ts：二进制文档（docx / xlsx / pptx / 压缩包）的只读标签页视图。
// 文本来自 Go 侧 ExtractDocumentText（零依赖提取）：docx 渲染 Markdown、xlsx 渲染值表格、
// pptx 与压缩包渲染等宽文本。整页只读——doc.binary 已由 core/readonly.ts 计入只读判定。

import {createMarkdownRenderer} from '../../core/render/markdown.ts';
import {parseSheetSections} from '../../core/render/doc-sheets.ts';
import {renderEmptyState} from '../../core/ui/empty-state.ts';

interface DocumentViewDeps {
    backend: any;
    file?: any;
    flash: (msg: string, isError?: boolean) => void;
    currentMode: string;
    updateStatus: () => void;
    updateSearchState: () => void;
    showBanner: (doc: any, error: any) => void;
    switchMode: (mode: string) => void;
}

const KIND_LABELS: Record<string, string> = {
    docx: 'Word 文档',
    xlsx: 'Excel 工作簿',
    pptx: 'PowerPoint 演示文稿',
    zip: 'ZIP 压缩包',
    tar: 'TAR 压缩包',
    gz: 'GZIP 压缩包',
    bz2: 'BZIP2 压缩包',
};

// xlsx 段解析在 core/render/doc-sheets.ts（纯函数，单测直接覆盖），这里只负责渲染。

let markdownHtml: ((text: string, env?: unknown) => string) | null = null;

function renderMarkdown(text: string): string {
    if (!markdownHtml) markdownHtml = createMarkdownRenderer().renderMarkdownHtml as (text: string, env?: unknown) => string;
    return markdownHtml(text, {});
}

export function createEditorDocumentView(deps: DocumentViewDeps) {
    function createDocumentView(doc: any) {
        if (doc.docViewEl || !doc.pane) return;
        const wrap = document.createElement('div');
        wrap.className = 'doc-view';
        const bar = document.createElement('div');
        bar.className = 'doc-view-bar';
        const meta = document.createElement('span');
        meta.className = 'doc-view-meta';
        bar.append(meta);
        const body = document.createElement('div');
        body.className = 'doc-view-body';
        wrap.append(bar, body);
        doc.pane.appendChild(wrap);
        doc.docViewEl = wrap;
        doc.docViewBody = body;
        doc.docViewMeta = meta;
    }

    function setMeta(doc: any, text: string) {
        if (doc.docViewMeta) doc.docViewMeta.textContent = text;
    }

    function renderTable(doc: any, sheets: Array<{name: string; rows: string[][]}>) {
        const body = doc.docViewBody;
        if (!body) return;
        body.textContent = '';
        if (!sheets.length) {
            body.textContent = '（没有可显示的工作表）';
            return;
        }
        const tabs = document.createElement('div');
        tabs.className = 'doc-sheet-tabs';
        const holder = document.createElement('div');
        body.append(tabs, holder);
        let active = 0;
        const renderActive = () => {
            holder.textContent = '';
            const sheet = sheets[active];
            if (!sheet) return;
            const table = document.createElement('table');
            table.className = 'doc-view-table';
            const tbody = document.createElement('tbody');
            sheet.rows.forEach((row, rowIndex) => {
                const tr = document.createElement('tr');
                for (const value of row) {
                    const cell = document.createElement(rowIndex === 0 ? 'th' : 'td');
                    cell.textContent = value == null ? '' : String(value);
                    tr.appendChild(cell);
                }
                tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            holder.appendChild(table);
            Array.from(tabs.children).forEach((tab, i) => tab.classList.toggle('active', i === active));
        };
        sheets.forEach((sheet, index) => {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'doc-sheet-tab';
            tab.textContent = sheet.name;
            tab.addEventListener('click', () => {
                active = index;
                renderActive();
            });
            tabs.appendChild(tab);
        });
        renderActive();
    }

    function renderResult(doc: any, res: any) {
        const body = doc.docViewBody;
        if (!body) return;
        const kind = String(res && res.kind || doc.document || '');
        const text = String(res && res.text || '');
        const label = KIND_LABELS[kind] || '文档';
        const note = res && res.truncated ? ' · 已截断' : '';
        setMeta(doc, label + (res && res.title ? ' · ' + res.title : '') + note);
        if (!text) {
            // 空文档是正常结果（空 docx / 空压缩包），不该当成提取失败退回二进制视图。
            body.textContent = '';
            body.appendChild(renderEmptyState({icon: 'doc', title: '文档为空', hint: '这个文件里没有可提取的文本'}));
            return;
        }
        if (kind === 'xlsx') {
            renderTable(doc, parseSheetSections(text));
            return;
        }
        if (kind === 'docx') {
            body.innerHTML = '<div class="ai-md doc-view-md">' + renderMarkdown(text) + '</div>';
            return;
        }
        const pre = document.createElement('pre');
        pre.className = 'doc-view-text';
        pre.textContent = text;
        body.textContent = '';
        body.appendChild(pre);
    }

    function loadDocumentView(doc: any) {
        if (!doc || doc.docViewLoaded || doc.docViewLoading) return;
        doc.docViewLoading = true;
        const seq = (doc._docViewSeq = (doc._docViewSeq || 0) + 1);
        setMeta(doc, '正在提取文本…');
        const load = deps.backend && deps.backend.ExtractDocumentText
            ? deps.backend.ExtractDocumentText(doc.path)
            : Promise.reject(new Error('当前后端不支持文档提取'));
        Promise.resolve(load).then((res: any) => {
            if (seq !== doc._docViewSeq || !doc.docViewBody) return;
            if (!res) throw new Error('文档里没有可提取的文本');
            doc.docViewLoaded = true;
            renderResult(doc, res);
        }).catch((err: any) => {
            if (seq !== doc._docViewSeq) return;
            setMeta(doc, '无法提取文档：' + ((err && err.message) || err));
            if (doc === deps.file && deps.currentMode === 'document') {
                deps.flash('文档无法提取，已切换到二进制视图', true);
                deps.switchMode('binary');
            }
        }).finally(() => {
            doc.docViewLoading = false;
        });
    }

    function showDocumentView(doc: any) {
        if (!doc || !doc.document) return;
        createDocumentView(doc);
        if (doc.pane) doc.pane.classList.add('document-active');
        loadDocumentView(doc);
    }

    function hideDocumentView(doc: any) {
        if (!doc || !doc.pane) return;
        doc.pane.classList.remove('document-active');
    }

    function enterDocumentView(doc: any) {
        if (!doc || !doc.document || !doc.editor) return;
        doc.loading = true;
        try {
            doc.editor.setMode('code');
            doc.mode = 'document';
            deps.currentMode = 'document';
            showDocumentView(doc);
            deps.showBanner(doc, doc.parseError);
            deps.updateStatus();
            deps.updateSearchState();
        } catch (e) {
            deps.flash('切换文档视图失败：' + ((e as Error).message || e), true);
        } finally {
            doc.loading = false;
        }
    }

    function releaseDocument(doc: any) {
        if (!doc) return;
        doc._docViewSeq = (doc._docViewSeq || 0) + 1;
        const el = doc.docViewEl;
        if (el && typeof el.remove === 'function') el.remove();
        doc.docViewEl = null;
        doc.docViewBody = null;
        doc.docViewMeta = null;
        doc.docViewLoaded = false;
        doc.docViewLoading = false;
    }

    return {createDocumentView, showDocumentView, hideDocumentView, enterDocumentView, releaseDocument, loadDocumentView};
}
