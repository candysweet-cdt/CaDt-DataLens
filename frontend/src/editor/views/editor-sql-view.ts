// editor-sql-view.ts：从 editor-groups.js 拆出的域模块（factory + 显式依赖注入）。
// 大文件只读 SQL 查询视图：查询执行、状态条、结果表渲染、文档销毁。
//
// deps 经 Object.create 委托继承 editor-groups 的 getter 集，另接
// updateStatus（核心）与 exitSplitView（分屏预览域）的转发箭头。
import {createSelect} from '../../core/ui/form-controls.ts';

// 边界动态数据（doc / SQL 结果 / 导入信息）按读写字段收窄。
type Dict = Record<string, any>;
interface SqlEl {
    wrap: HTMLElement; meta: HTMLElement; input: HTMLTextAreaElement;
    run: HTMLButtonElement; status: HTMLElement; result: HTMLElement;
    limit: HTMLSelectElement; reimport: HTMLButtonElement;
}
interface SqlInfo {id: string; rows?: number; columns?: unknown[]; elapsedMs?: number; truncated?: boolean}
interface SqlResult {
    columns?: string[]; rows?: unknown[][]; nulls?: boolean[][];
    elapsedMs?: number; truncated?: boolean; message?: string;
}
interface SqlDoc {
    name?: string;
    path?: string | null;
    dirty?: boolean;
    enc?: string;
    text?: string;
    savedText?: string;
    content?: string;
    mode?: string;
    sqlSourceMode?: string;
    format?: {id?: string; stringify?: (v: unknown) => string};
    // doc.editor 是同一个 JSONEditor 实例：本模块只用 get / getText，但 mode-switch 那边按
    // setMode / setText 说同一个对象，故成员一律可选（各视图取自己用的那几个）。
    editor?: {
        get?: () => unknown;
        getText?: () => string;
        setMode?: (mode: string) => void;
        setText?: (text: string) => void;
    };
    // pane 是「已完成挂载」才有值的节点：doc-save 卸载时会置回 null（doc.pane = null），
    // 本文件各处也一律先判空——声明成必选等于把一个会变 null 的字段说成恒定存在。
    pane?: HTMLElement | null;
    sqlEl?: SqlEl | null;
    sqlInfo?: SqlInfo | null;
    sqlImporting?: boolean;
    sqlQuery?: string;
    sqlActive?: boolean;
    splitActive?: boolean;
    [key: string]: unknown;
}
interface SqlViewDeps {
    backend: {
        SQLImport?: (path: string, kind: string, enc: string, text: string, useText: boolean) => Promise<SqlInfo>;
        SQLQuery?: (id: string, query: string, limit: number) => Promise<SqlResult>;
        SQLClose?: (id: string) => unknown;
        [key: string]: unknown;
    };
    isSqlSupportedDoc: (doc: SqlDoc) => boolean;
    exitSplitView: (doc: SqlDoc) => void;
    currentMode: string;
    updateStatus: () => void;
    updateSearchState: () => void;
}

export function createEditorSqlView(deps: SqlViewDeps) {

// ---------- 大文件只读 SQL 查询视图 ----------

function sqlKindFor(doc: SqlDoc | null | undefined): string {
    if (!doc) return '';
    if (doc.format && doc.format.id === 'jsonl') return 'jsonl';
    const ext = String(doc.name || '').split('.').pop()!.toLowerCase();
    return ext === 'tsv' ? 'tsv' : 'csv';
}

function currentSqlSourceText(doc: SqlDoc | null | undefined): string {
    try {
        if (doc && doc.editor) {
            const sourceMode = doc.sqlSourceMode || doc.mode;
            if (sourceMode === 'tree' && doc.format && typeof doc.format.stringify === 'function' && doc.editor.get) {
                return doc.format.stringify(doc.editor.get());
            }
            // editor 缺 getText 时落到下面的 text / savedText / content 兜底（与 catch 分支同一条退路）
            if (doc.editor.getText) return doc.editor.getText();
        }
    } catch {}
    return (doc && (doc.text || doc.savedText || doc.content)) || '';
}

function createSqlView(doc: SqlDoc): void {
    if (!doc || !doc.pane || doc.sqlEl) return;
    const wrap = document.createElement('div');
    wrap.className = 'sql-view';
    const bar = document.createElement('div');
    bar.className = 'sql-bar';
    const meta = document.createElement('span');
    meta.className = 'sql-meta';
    meta.textContent = '尚未导入';
    const hint = document.createElement('span');
    hint.className = 'sql-hint';
    hint.textContent = '查询临时副本，不会修改原文件';
    const limit = createSelect({
        options: [100, 500, 1000, 5000].map((value) => ({value, label: '最多 ' + value + ' 行'})),
        value: 500,
        className: 'sql-limit',
        variant: 'compact',
        attrs: {'aria-label': '结果行数上限'},
    });
    const reimport = document.createElement('button');
    reimport.type = 'button';
    reimport.className = 'sql-btn';
    reimport.textContent = '重新导入';
    bar.append(meta, hint, limit.element, reimport);
    const queryWrap = document.createElement('div');
    queryWrap.className = 'sql-query-wrap';
    const input = document.createElement('textarea');
    input.className = 'sql-query';
    input.spellcheck = false;
    input.placeholder = 'SELECT * FROM t LIMIT 100;';
    input.value = 'SELECT * FROM t LIMIT 100;';
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'sql-btn primary';
    run.textContent = '运行 (Ctrl+Enter)';
    queryWrap.append(input, run);
    const status = document.createElement('div');
    status.className = 'sql-status';
    const result = document.createElement('div');
    result.className = 'sql-result-wrap';
    wrap.append(bar, queryWrap, status, result);
    doc.pane.appendChild(wrap);
    doc.sqlEl = {wrap, meta, input, run, status, result, limit: limit.control, reimport};
    run.addEventListener('click', () => runSqlQuery(doc));
    reimport.addEventListener('click', () => importSqlDoc(doc, true));
    input.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            runSqlQuery(doc);
        }
    });
    limit.control.addEventListener('change', () => {
        if (doc.sqlInfo) runSqlQuery(doc);
    });
}

function sqlSetStatus(doc: SqlDoc, text: string | null | undefined, isError: unknown): void {
    if (!doc || !doc.sqlEl) return;
    doc.sqlEl.status.textContent = text || '';
    doc.sqlEl.status.classList.toggle('error', !!isError);
}

async function importSqlDoc(doc: SqlDoc, force: boolean): Promise<void> {
    if (!doc || !doc.sqlEl || doc.sqlImporting) return;
    if (doc.sqlInfo && !force) return;
    if (!deps.backend.SQLImport) {
        sqlSetStatus(doc, '当前版本不支持 SQL 查询', true);
        return;
    }
    if (doc.sqlInfo) {
        try { await deps.backend.SQLClose!(doc.sqlInfo.id); } catch {}
        doc.sqlInfo = null;
    }
    doc.sqlImporting = true;
    sqlSetStatus(doc, '正在导入临时副本…', false);
    if (doc.sqlEl.run) doc.sqlEl.run.disabled = true;
    try {
        const kind = sqlKindFor(doc);
        const useText = !doc.path || !!doc.dirty;
        const text = useText ? currentSqlSourceText(doc) : '';
        const info = await deps.backend.SQLImport!(doc.path || '', kind, doc.enc || 'utf-8', text, useText);
        doc.sqlInfo = info;
        doc.sqlEl.meta.textContent = info.rows + ' 行 × ' + (info.columns || []).length + ' 列 · 导入 ' +
            info.elapsedMs + ' ms' + (info.truncated ? ' · 已截断' : '');
        doc.sqlEl.input.value = doc.sqlQuery || 'SELECT * FROM t LIMIT 100;';
        doc.sqlQuery = doc.sqlEl.input.value;
        sqlSetStatus(doc, useText ? '已导入编辑器当前内容（含未保存修改）' : '已导入磁盘文件', false);
        await runSqlQuery(doc);
    } catch (e) {
        sqlSetStatus(doc, '导入失败：' + String((e as {message?: string} | null)?.message || e), true);
    } finally {
        doc.sqlImporting = false;
        if (doc.sqlEl && doc.sqlEl.run) doc.sqlEl.run.disabled = false;
    }
}

async function runSqlQuery(doc: SqlDoc): Promise<void> {
    if (!doc || !doc.sqlEl || !doc.sqlInfo) return;
    if (!deps.backend.SQLQuery) {
        sqlSetStatus(doc, '当前版本不支持 SQL 查询', true);
        return;
    }
    const query = doc.sqlEl.input.value.trim();
    if (!query) {
        sqlSetStatus(doc, '请输入 SQL', true);
        return;
    }
    doc.sqlQuery = doc.sqlEl.input.value;
    const limit = Number(doc.sqlEl.limit.value) || 500;
    doc.sqlEl.run.disabled = true;
    sqlSetStatus(doc, '查询中…', false);
    try {
        const result = await deps.backend.SQLQuery!(doc.sqlInfo.id, query, limit);
        renderSqlResult(doc, result);
    } catch (e) {
        doc.sqlEl.result.textContent = '';
        sqlSetStatus(doc, '查询失败：' + String((e as {message?: string} | null)?.message || e), true);
    } finally {
        doc.sqlEl.run.disabled = false;
    }
}

function renderSqlResult(doc: SqlDoc, result: SqlResult | null | undefined): void {
    const box = doc.sqlEl!.result;
    box.textContent = '';
    const columns = (result && result.columns) || [];
    const rows = (result && result.rows) || [];
    const nulls = (result && result.nulls) || [];
    const meta = rows.length + ' 行 × ' + columns.length + ' 列 · ' + (result?.elapsedMs || 0) + ' ms' +
        (result?.truncated ? ' · 已截断（可加 LIMIT 或调大上限）' : '') +
        (result?.message ? ' · ' + result.message : '');
    sqlSetStatus(doc, meta, false);
    if (!columns.length) {
        const empty = document.createElement('div');
        empty.className = 'sql-empty';
        empty.textContent = result?.message || '语句已执行（无结果集）';
        box.appendChild(empty);
        return;
    }
    const table = document.createElement('table');
    table.className = 'sql-result-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const column of columns) {
        const th = document.createElement('th');
        th.textContent = column;
        headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (let r = 0; r < rows.length; r++) {
        const tr = document.createElement('tr');
        for (let c = 0; c < columns.length; c++) {
            const td = document.createElement('td');
            const isNull = !!(nulls[r] && nulls[r][c]);
            if (isNull) {
                const span = document.createElement('span');
                span.className = 'sql-null';
                span.textContent = 'NULL';
                td.appendChild(span);
            } else {
                const value = rows[r][c] == null ? '' : String(rows[r][c]);
                td.textContent = value;
                if (value) td.dataset.tip = value.length > 200 ? value.slice(0, 200) + '…' : value;
            }
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    box.appendChild(table);
}

function disposeSqlDoc(doc: SqlDoc): void {
    if (!doc || !doc.sqlInfo) return;
    const id = doc.sqlInfo.id;
    doc.sqlInfo = null;
    try {
        if (deps.backend.SQLClose) Promise.resolve(deps.backend.SQLClose(id)).catch(() => {});
    } catch {}
}

// SQL 查询是可开关的覆盖层（类似搜索栏）：打开时盖在当前视图上，视图选中态不变；
// 关闭时直接移除覆盖层，底层视图原样恢复，无需重新解析。
// 参数收 null / undefined：mode-switch 在「当前无文档」时也会调进来（deps.file 可为空），
// 本函数第一行就 return——声明成收不到空值会逼调用方在别处塞假 doc。
function enterSqlView(doc: SqlDoc | null | undefined): void {
    // pane 可能缺（未挂载 / 已卸载的 doc）——没有容器就没什么可覆盖的，直接不进入。
    if (!doc || !deps.isSqlSupportedDoc(doc) || !doc.editor || !doc.pane) return;
    if (doc.splitActive) deps.exitSplitView(doc);
    doc.sqlSourceMode = deps.currentMode;
    doc.pane.classList.add('sql-active');
    doc.sqlActive = true;
    createSqlView(doc);
    deps.updateStatus();
    deps.updateSearchState();
    if (!doc.sqlInfo) importSqlDoc(doc, false);
    else if (doc.dirty) sqlSetStatus(doc, '文件有未保存修改；点「重新导入」可生效', false);
    setTimeout(() => {
        if (doc.sqlEl && doc.sqlEl.input) doc.sqlEl.input.focus();
    }, 0);
}

function closeSqlView(doc: SqlDoc): void {
    if (!doc || !doc.sqlActive || !doc.pane) return;
    doc.pane.classList.remove('sql-active');
    doc.sqlActive = false;
    deps.updateStatus();
    deps.updateSearchState();
}

    return {
        sqlKindFor,
        createSqlView,
        renderSqlResult,
        disposeSqlDoc,
        closeSqlView,
        enterSqlView,
    };
}
