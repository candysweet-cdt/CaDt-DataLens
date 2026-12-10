// json-query.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// ---- JSONPath 查询栏 ----
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {buildJsonLineMap, queryJsonPath} from '../../core/json/jsonpath.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {renderEmptyState} from '../../core/ui/empty-state.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface JsonQueryDeps {
    copyText: any;
    docs: any;
    file: any;
    flash: any;
    selectLineInDoc: any;
    structureTextForDoc: any;
}

export function createJsonQuery(deps: JsonQueryDeps) {

const JSON_QUERY_FORMATS = new Set(['json', 'jsonl', 'yaml', 'toml', 'ini']);
const JSON_QUERY_LIMIT = 500;
type QueryResult = { path: string; value: any; };
const jsonQuery: {
    open: boolean;
    doc: any;
    rootValue: any;
    lineMap: Map<string, { line: number; column: number; }>;
    results: QueryResult[];
    index: number;
    seq: number;
    timer: number;
    previousFocus: Element | null;
} = {
    open: false,
    doc: null,
    rootValue: null,
    lineMap: new Map(),
    results: [],
    index: -1,
    seq: 0,
    timer: 0,
    previousFocus: null,
};

// 查询栏的弹层栈条目（modal 档，遮罩即容器）；Esc 由栈按层序退
let jpStackHandle: { dispose: Function } | null = null;

function jpEls() {
    return {
        mask: document.getElementById('jp-mask'),
        input: document.getElementById('jp-input') as HTMLInputElement | null,
        list: document.getElementById('jp-list'),
        count: document.getElementById('jp-count'),
        root: document.getElementById('jp-root'),
    };
}

function jsonQuerySupported(doc: any) {
    // lineTruncated：查询要基于完整正文，截断显示档的文本不是真值
    return !!doc && !doc.binary && !doc.large && !doc.lineTruncated && !!doc.format && JSON_QUERY_FORMATS.has(doc.format.id);
}

function jsonQueryValuePreview(value: any) {
    if (typeof value === 'string') {
        const quoted = JSON.stringify(value);
        return quoted.length > 220 ? quoted.slice(0, 220) + '…"' : quoted;
    }
    try {
        const text = JSON.stringify(value);
        return text.length > 220 ? text.slice(0, 220) + '…' : text;
    } catch (e) {
        return String(value);
    }
}

/** 结果行的值类型短标（string / number / …），用于类型徽标。 */
function jsonValueTypeOf(value: any) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

/**
 * JSONPath 空态：走 core/empty-state 统一观感（图标圈 + 标题 + 提示）。
 * @param  text 主文案
 * @param  [icon] 图标名（icons.js 注册名）
 * @param  [hint] 次级提示
 */
function showJsonQueryEmpty(text: string, icon: string = 'search', hint: string = '') {
    const {list} = jpEls();
    if (!list) return;
    list.textContent = '';
    list.appendChild(renderEmptyState({icon, title: text, hint}));
}

function openJsonQuery() {
    const doc = deps.file;
    if (!jsonQuerySupported(doc)) {
        deps.flash('当前文件不支持 JSONPath 查询（JSON/JSONL/YAML/TOML/INI）', true);
        return;
    }
    const elsJp = jpEls();
    if (!elsJp.mask || !elsJp.input) return;
    const text = deps.structureTextForDoc(doc);
    let rootValue;
    try {
        rootValue = doc.format.parse(text);
    } catch (e) {
        deps.flash('解析失败：' + ((e as Error)?.message || e), true);
        return;
    }
    jsonQuery.open = true;
    jsonQuery.doc = doc;
    jsonQuery.rootValue = rootValue;
    jsonQuery.lineMap = doc.format.id === 'json' ? buildJsonLineMap(text) : new Map();
    jsonQuery.results = [];
    jsonQuery.index = -1;
    jsonQuery.seq++;
    jsonQuery.previousFocus = document.activeElement;
    elsJp.mask.classList.remove('hidden');
    if (jpStackHandle) jpStackHandle.dispose();
    jpStackHandle = overlayStack.open({
        id: 'jp-mask', kind: 'modal', el: elsJp.mask,
        onClose: () => { closeJsonQuery(); return true; },
    });
    elsJp.input.value = '';
    elsJp.count!.textContent = '';
    const kind = Array.isArray(rootValue) ? '数组' : (rootValue && typeof rootValue === 'object' ? '对象' : typeof rootValue);
    elsJp.root!.textContent = (doc.name || '') + ' · $ · ' + kind;
    showJsonQueryEmpty('输入 JSONPath 开始查询', 'search', '支持 $.items[0].name 这类路径，输入后按 Enter');
    elsJp.input.focus();
}

function closeJsonQuery() {
    if (!jsonQuery.open) return;
    jsonQuery.open = false;
    if (jpStackHandle) {
        jpStackHandle.dispose();
        jpStackHandle = null;
    }
    clearTimeout(jsonQuery.timer);
    jsonQuery.seq++;
    const {mask} = jpEls();
    if (mask) mask.classList.add('hidden');
    const prev = jsonQuery.previousFocus;
    jsonQuery.previousFocus = null;
    const prevEl = prev as HTMLElement | null;
    if (prevEl && prevEl.isConnected && typeof prevEl.focus === 'function') {
        try { prevEl.focus(); } catch (e) {}
    }
}

function scheduleJsonQuery() {
    clearTimeout(jsonQuery.timer);
    jsonQuery.timer = setTimeout(runJsonQuery, 160);
}

function renderJsonQueryResults(matches: any, truncated: any) {
    const {list, count} = jpEls();
    if (!list) return;
    jsonQuery.results = matches;
    jsonQuery.index = matches.length ? 0 : -1;
    list.textContent = '';
    count!.textContent = matches.length + ' 项' + (truncated ? '（仅显示前 ' + JSON_QUERY_LIMIT + '）' : '');
    if (!matches.length) {
        showJsonQueryEmpty('没有匹配结果', 'tray', '换个 JSONPath 表达式试试');
        return;
    }
    matches.forEach((match: any, index: any) => {
        const row = document.createElement('div');
        row.className = 'gs-row jp-row' + (index === 0 ? ' selected' : '');
        row.dataset.i = String(index);
        row.setAttribute('role', 'option');
        const main = document.createElement('div');
        main.className = 'jp-main';
        const path = document.createElement('div');
        path.className = 'jp-path';
        path.textContent = match.path;
        const value = document.createElement('div');
        value.className = 'jp-value';
        value.textContent = jsonQueryValuePreview(match.value);
        const type = document.createElement('span');
        type.className = 'jp-type';
        type.dataset.t = jsonValueTypeOf(match.value);
        type.textContent = type.dataset.t;
        main.append(path, type, value);
        const loc = jsonQuery.lineMap.get(match.path);
        const meta = document.createElement('span');
        meta.className = 'jp-meta';
        meta.textContent = loc ? '第 ' + loc.line + ' 行' : '';
        row.append(main, meta);
        row.addEventListener('click', () => openJsonQueryHit(index));
        row.addEventListener('mouseenter', () => setJsonQuerySelection(index));
        list.appendChild(row);
    });
}

function setJsonQuerySelection(index: any) {
    const {list} = jpEls();
    if (!list) return;
    const rows = list.querySelectorAll('.jp-row');
    jsonQuery.index = Math.max(0, Math.min(rows.length - 1, index));
    rows.forEach((row: any, i: any) => row.classList.toggle('selected', i === jsonQuery.index));
    const current = rows[jsonQuery.index];
    if (current && current.scrollIntoView) current.scrollIntoView({block: 'nearest'});
}

function runJsonQuery() {
    if (!jsonQuery.open) return;
    const {input, count} = jpEls();
    const expr = input ? input.value : '';
    const seq = ++jsonQuery.seq;
    if (!expr.trim()) {
        count!.textContent = '';
        showJsonQueryEmpty('输入 JSONPath 开始查询', 'search', '支持 $.items[0].name 这类路径，输入后按 Enter');
        return;
    }
    let matches;
    try {
        matches = queryJsonPath(jsonQuery.rootValue, expr);
    } catch (e) {
        count!.textContent = '语法错误';
        showJsonQueryEmpty('JSONPath 语法无效', 'warn', (e as Error)?.message || String(e));
        return;
    }
    if (!jsonQuery.open || seq !== jsonQuery.seq) return;
    const truncated = matches.length > JSON_QUERY_LIMIT;
    renderJsonQueryResults(matches.slice(0, JSON_QUERY_LIMIT), truncated);
}

async function openJsonQueryHit(index: any) {
    const match = jsonQuery.results[index];
    if (!match) return;
    const doc = jsonQuery.doc;
    const loc = jsonQuery.lineMap.get(match.path);
    if (loc && doc && deps.docs.includes(doc)) {
        closeJsonQuery();
        await deps.selectLineInDoc(doc, loc.line, loc.column);
        return;
    }
    await deps.copyText(match.path, 'JSONPath 路径');
}

function handleJsonQueryKey(e: any) {
    // Esc 不在这里处理：查询栏已进全局弹层栈，栈按层序关；方向键 / Enter 仍归输入框
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setJsonQuerySelection(jsonQuery.index + (e.key === 'ArrowDown' ? 1 : -1));
        return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        openJsonQueryHit(jsonQuery.index);
    }
}

function bindJsonQuery() {
    const {input, mask} = jpEls();
    if (!input || !mask) return;
    input.addEventListener('input', scheduleJsonQuery);
    input.addEventListener('keydown', handleJsonQueryKey);
    mask.addEventListener('mousedown', (e: any) => {
        if (e.target === mask) closeJsonQuery();
    });
}
bindJsonQuery();


    return {jsonQuerySupported, openJsonQuery};
}
