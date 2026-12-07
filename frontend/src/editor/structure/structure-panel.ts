// structure-panel.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// 结构面板：语言结构解析（Worker + 缓存）、面板初始化与大纲渲染、
// 结构化复制 / 导出菜单。
//
// deps 由 main.js 显式传入（getter 延迟求值）；原裸标识符引用已重写为 deps.X，
// 对象简写位展开为 key: deps.X。
import {iconSvg} from '../../core/icons.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface StructurePanelDeps {
    STRUCTURE_CACHE_LIMIT: any;
    applySidebarUI: any;
    copyStructureTree: any;
    createStructurePanel: any;
    ctxMenu: any;
    currentMode: any;
    currentSidebarView: any;
    els: any;
    exportStructureTree: any;
    file: any;
    parseStructure: any;
    persistSettingsLight: any;
    selectLineInDoc: any;
    settings: any;
    structureCache: any;
    structurePanel: any;
    structureRefreshTimer: any;
    structureWorker: any;
    structureWorkerBroken: any;
    structureWorkerPending: any;
    structureWorkerSeq: any;

    // 调用点透传、本文件体不读取的三键：aiPanel / iconSvg / settingsKey。
    // iconSvg 本模块直接从 ../core/icons.ts import，settingsKey 全仓无人读；
    // 保留声明是为了容忍调用点的对象字面量（main 转 .ts 后多传键会报 excess property）。
    aiPanel?: any;
    iconSvg?: any;
    settingsKey?: any;
}

export function createStructurePanelController(deps: StructurePanelDeps) {

function structureTextForDoc(doc: any) {
    if (!doc || doc.binary) return '';
    if (doc === deps.file && doc.editor) {
        if (deps.currentMode === 'render') {
            return doc._svgSrcText || doc.rawText || doc.text || '';
        }
        if (deps.currentMode === 'tree' && doc.format && !doc.format.rawOnly) {
            return doc.rawText != null ? doc.rawText : (doc.text || '');
        }
        if (deps.currentMode === 'table' && doc.pane) {
            const textarea = doc.pane.querySelector('textarea.jsoneditor-text');
            if (textarea) return textarea.value;
        }
        return doc.editor.getText() || '';
    }
    return doc.rawText != null ? doc.rawText : (doc.text || doc.content || '');
}

async function jumpToStructureNode(node: any) {
    if (!deps.file || !node || deps.file.binary) return;
    const line = Math.max(1, Number(node.line) || 1);
    const column = Math.max(1, Number(node.column) || 1);
    await deps.selectLineInDoc(deps.file, line, column);
    if (deps.structurePanel) deps.structurePanel.setCursor(line);
}

function getStructureWorker() {
    if (deps.structureWorkerBroken) return null;
    if (deps.structureWorker) return deps.structureWorker;
    try {
        deps.structureWorker = new Worker(new URL('./structure-worker.ts', import.meta.url), {type: 'module'});
        deps.structureWorker.onmessage = (event: any) => {
            const data = event.data || {};
            const pending = deps.structureWorkerPending.get(data.id);
            if (!pending) return;
            deps.structureWorkerPending.delete(data.id);
            if (data.ok) {
                pending.resolve(data.result);
            } else {
                pending.reject(new Error(data.error || '结构解析失败'));
            }
        };
        deps.structureWorker.onerror = () => {
            deps.structureWorkerBroken = true;
            deps.structureWorker = null;
            for (const pending of deps.structureWorkerPending.values()) {
                pending.reject(new Error('结构解析 Worker 不可用'));
            }
            deps.structureWorkerPending.clear();
        };
    } catch (e) {
        deps.structureWorkerBroken = true;
        deps.structureWorker = null;
    }
    return deps.structureWorker;
}

function rememberStructureResult(key: any, parsed: any) {
    deps.structureCache.set(key, parsed);
    while (deps.structureCache.size > deps.STRUCTURE_CACHE_LIMIT) {
        deps.structureCache.delete(deps.structureCache.keys().next().value);
    }
    return parsed;
}

// 同一文档同一修订只解析一次；解析在 Worker 里做，切标签命中缓存
function parseStructureCached(name: any, text: any, doc: any) {
    const key = (doc && doc.id ? doc.id : '') + ':' + ((doc && doc.structureRev) || 0) + ':' + text.length;
    const cached = deps.structureCache.get(key);
    if (cached) return Promise.resolve(cached);
    const worker = getStructureWorker();
    if (!worker) return Promise.resolve(rememberStructureResult(key, deps.parseStructure(name, text)));
    return new Promise((resolve: any) => {
        const id = ++deps.structureWorkerSeq;
        deps.structureWorkerPending.set(id, {
            resolve: (parsed: any) => resolve(rememberStructureResult(key, parsed)),
            reject: () => {
                const workerNow = deps.structureWorker;
                deps.structureWorkerBroken = true;
                deps.structureWorker = null;
                try {
                    if (workerNow) workerNow.terminate();
                } catch (e) {}
                resolve(rememberStructureResult(key, deps.parseStructure(name, text)));
            },
        });
        worker.postMessage({id, name, text});
    });
}

function scheduleStructureRefresh(doc: any) {
    if (!deps.structurePanel || !deps.settings.showSidebar || deps.currentSidebarView() !== 'structure') return;
    if (doc && deps.file && doc !== deps.file) return;
    clearTimeout(deps.structureRefreshTimer);
    deps.structureRefreshTimer = setTimeout(() => {
        deps.structureRefreshTimer = 0;
        if (!deps.structurePanel || !deps.settings.showSidebar || deps.currentSidebarView() !== 'structure') return;
        deps.structurePanel.refresh();
    }, 500);
}

function initStructurePanel() {
    if (!deps.els.structureBody) return;
    deps.structurePanel = deps.createStructurePanel({
        body: deps.els.structureBody,
        refreshBtn: deps.els.structureRefresh,
        collapseBtn: deps.els.structureCollapse,
        getText: (doc: any) => structureTextForDoc(doc),
        getCursorLine: () => {
            try {
                return deps.file && deps.file.editor && deps.file.editor.aceEditor
                    ? deps.file.editor.aceEditor.getCursorPosition().row + 1 : 0;
            } catch (e) {
                return 0;
            }
        },
        onJump: (node: any) => jumpToStructureNode(node),
        parseAsync: (name: any, text: any, doc: any) => parseStructureCached(name, text, doc),
    });
    if (deps.els.structureExport) {
        deps.els.structureExport.innerHTML = iconSvg('structured-dir');
        deps.els.structureExport.addEventListener('click', () => showStructureExportMenu());
    }
    deps.structurePanel.setDoc(deps.file);
    deps.applySidebarUI();
}

// 结构面板的结构化复制 / 导出：文本格式与「结构化目录」一致
function structureTreeText(format?: any) {
    try {
        return deps.structurePanel && typeof deps.structurePanel.structureText === 'function'
            ? String(deps.structurePanel.structureText(format, deps.settings.structureExportLineNums) || '') : '';
    } catch (e) {
        return '';
    }
}

function showStructureExportMenu() {
    if (!deps.ctxMenu) return;
    const has = !!structureTreeText();
    const copyItems = [
        {label: '树形结构', subId: 'tree', action: () => deps.copyStructureTree('tree')},
        {label: '缩进列表', subId: 'indent', action: () => deps.copyStructureTree('indent')},
        {label: 'Markdown 列表', subId: 'markdown', action: () => deps.copyStructureTree('markdown')},
        {label: 'Mermaid 大纲', subId: 'mermaid', action: () => deps.copyStructureTree('mermaid')},
    ];
    const exportItems = [
        {label: '树形结构', subId: 'tree', action: () => deps.exportStructureTree('tree')},
        {label: '缩进列表', subId: 'indent', action: () => deps.exportStructureTree('indent')},
        {label: 'Markdown 列表', subId: 'markdown', action: () => deps.exportStructureTree('markdown')},
        {label: 'Mermaid 大纲', subId: 'mermaid', action: () => deps.exportStructureTree('mermaid')},
    ];
    const r = deps.els.structureExport.getBoundingClientRect();
    deps.ctxMenu.open([
        // 主从菜单默认子项：点「复制为」直达上次选过的格式（首次默认树形结构），悬停展开可换。
        {label: '复制为', icon: 'copy', disabled: !has, defaultSubKey: 'structure-copy', defaultSub: 'tree', submenu: copyItems},
        {label: '导出为…', icon: 'save', disabled: !has, defaultSubKey: 'structure-export', defaultSub: 'tree', submenu: exportItems},
        {sep: true},
        {label: '附带行号', checked: deps.settings.structureExportLineNums, action: toggleStructureExportLineNums},
    ], r.left, r.bottom + 4);
}

function toggleStructureExportLineNums() {
    deps.settings.structureExportLineNums = !deps.settings.structureExportLineNums;
    deps.persistSettingsLight(); // 偏好键：广播后别的窗口内存副本才不会停在旧值
    showStructureExportMenu();
}

    return {
        structureTextForDoc,
        jumpToStructureNode,
        getStructureWorker,
        rememberStructureResult,
        parseStructureCached,
        scheduleStructureRefresh,
        initStructurePanel,
        structureTreeText,
        showStructureExportMenu,
        toggleStructureExportLineNums,
    };
}
