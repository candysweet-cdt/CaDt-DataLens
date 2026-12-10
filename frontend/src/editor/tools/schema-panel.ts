// schema-panel.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// ---- JSON Schema 校验 ----
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {validateJsonSchema} from '../../core/json/jsonschema.ts';
import {buildJsonLineMap} from '../../core/json/jsonpath.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {iconSvg} from '../../core/icons.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface SchemaPanelDeps {
    backend: any;
    baseNameOf: any;
    copyText: any;
    docs: any;
    file: any;
    flash: any;
    selectLineInDoc: any;
    structureTextForDoc: any;
}

export function createSchemaPanel(deps: SchemaPanelDeps) {

type SchemaError = { path: string; keyword: string; message: string; };
const schemaState: {
    open: boolean;
    doc: any;
    lineMap: Map<string, { line: number; column: number; }>;
    errors: SchemaError[];
    previousFocus: Element | null;
} = {open: false, doc: null, lineMap: new Map(), errors: [], previousFocus: null};

// 校验面板的弹层栈条目（modal 档，遮罩即容器）；Esc 由栈按层序退
let schemaStackHandle: { dispose: Function } | null = null;

function schemaEls() {
    return {
        mask: document.getElementById('js-mask'),
        summary: document.getElementById('js-summary'),
        list: document.getElementById('js-list'),
        schema: document.getElementById('js-schema'),
        close: document.getElementById('js-close'),
        reselect: document.getElementById('js-reselect'),
    };
}

function closeSchemaPanel() {
    if (!schemaState.open) return;
    schemaState.open = false;
    if (schemaStackHandle) {
        schemaStackHandle.dispose();
        schemaStackHandle = null;
    }
    const {mask} = schemaEls();
    if (mask) mask.classList.add('hidden');
    const prev = schemaState.previousFocus;
    schemaState.previousFocus = null;
    const prevEl = prev as HTMLElement | null;
    if (prevEl && prevEl.isConnected && typeof prevEl.focus === 'function') {
        try { prevEl.focus(); } catch (e) {}
    }
}

function renderSchemaErrors(errors: any) {
    const {list} = schemaEls();
    if (!list) return;
    list.textContent = '';
    if (!errors.length) {
        const ok = document.createElement('div');
        ok.className = 'js-ok';
        const badge = document.createElement('span');
        badge.className = 'js-ok-badge';
        const check = document.createElement('span');
        check.innerHTML = iconSvg('circle-check', 16);
        badge.append(check, document.createTextNode('校验通过，没有发现不符合 Schema 的数据。'));
        ok.appendChild(badge);
        list.appendChild(ok);
        return;
    }
    const fragment = document.createDocumentFragment();
    for (const error of errors) {
        const row = document.createElement('div');
        row.className = 'js-row';
        const path = document.createElement('span');
        path.className = 'js-path';
        path.textContent = error.path;
        const keyword = document.createElement('span');
        keyword.className = 'js-keyword';
        keyword.textContent = error.keyword || '';
        const message = document.createElement('span');
        message.className = 'js-message';
        message.textContent = error.message;
        row.append(path, keyword, message);
        row.addEventListener('click', async () => {
            const loc = schemaState.lineMap.get(error.path);
            if (loc && schemaState.doc && deps.docs.includes(schemaState.doc)) {
                closeSchemaPanel();
                await deps.selectLineInDoc(schemaState.doc, loc.line, loc.column);
            } else {
                await deps.copyText(error.path, '路径');
            }
        });
        fragment.appendChild(row);
    }
    list.appendChild(fragment);
}

async function openSchemaValidation() {
    const doc = deps.file;
    if (!doc || doc.binary || doc.large || doc.lineTruncated || !doc.format || (doc.format.id !== 'json' && doc.format.id !== 'jsonl')) {
        deps.flash('JSON Schema 校验仅支持 JSON/JSONL 文件', true);
        return;
    }
    if (!deps.backend.OpenFilesDialog) {
        deps.flash('当前环境不支持选择 Schema 文件', true);
        return;
    }
    let paths = [];
    try {
        paths = await deps.backend.OpenFilesDialog();
    } catch (e) {
        deps.flash('选择 Schema 文件失败：' + e, true);
        return;
    }
    const schemaPath = (paths || [])[0];
    if (!schemaPath) return;
    let schema;
    try {
        const data = await deps.backend.OpenFile(schemaPath, 'auto');
        if (!data || data.binary) throw new Error('Schema 是二进制文件');
        schema = JSON.parse(String(data.content == null ? '' : data.content));
    } catch (e) {
        deps.flash('读取 Schema 失败：' + ((e as Error)?.message || e), true);
        return;
    }
    const text = deps.structureTextForDoc(doc);
    let value;
    try {
        value = doc.format.parse(text);
    } catch (e) {
        deps.flash('当前文件解析失败：' + ((e as Error)?.message || e), true);
        return;
    }
    const errors = validateJsonSchema(value, schema);
    if (!schemaState.open) schemaState.previousFocus = document.activeElement;
    schemaState.open = true;
    schemaState.doc = doc;
    schemaState.errors = errors;
    schemaState.lineMap = doc.format.id === 'json' ? buildJsonLineMap(text) : new Map();
    const elsS = schemaEls();
    elsS.mask!.classList.remove('hidden');
    if (schemaStackHandle) schemaStackHandle.dispose();
    schemaStackHandle = overlayStack.open({
        id: 'js-mask', kind: 'modal', el: elsS.mask!,
        onClose: () => { closeSchemaPanel(); return true; },
    });
    elsS.summary!.textContent = errors.length
        ? (doc.name + ' · ' + errors.length + ' 个错误')
        : (doc.name + ' · 校验通过');
    elsS.schema!.textContent = 'Schema：' + (deps.baseNameOf(schemaPath) || schemaPath);
    renderSchemaErrors(errors);
    if (elsS.list) elsS.list.scrollTop = 0;
}

function bindSchemaPanel() {
    const elsS = schemaEls();
    if (!elsS.mask) return;
    if (elsS.close) elsS.close.addEventListener('click', closeSchemaPanel);
    if (elsS.reselect) elsS.reselect.addEventListener('click', () => openSchemaValidation());
    elsS.mask.addEventListener('mousedown', (e: any) => {
        if (e.target === elsS.mask) closeSchemaPanel();
    });
    // Esc 已归全局弹层栈（openSchemaValidation 注册），不再需要 document capture 监听
}
bindSchemaPanel();


    return {openSchemaValidation};
}
