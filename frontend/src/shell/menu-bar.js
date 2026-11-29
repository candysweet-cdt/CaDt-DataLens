// @ts-check
// menu-bar.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// IDEA 新 UI 式主菜单：平时隐藏，点三横把工具栏左侧换成横排菜单条；Alt+字母直接唤出对应菜单
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。

/**
 * Ace 编辑器实例的最小面（仅格式化整段替换用到）。
 * @typedef {Object} MenuBarAceLike
 * @property {() => void} selectAll
 * @property {() => unknown} getSelectionRange
 * @property {{replace: (range: unknown, text: string) => unknown}} session
 * @property {{moveTo: (row: number, column: number) => void}} selection
 * @property {() => void} clearSelection
 */
/**
 * 编辑器门面的最小面（editor-groups 的 editor 门面）。
 * @typedef {Object} MenuBarEditorLike
 * @property {() => string} getText
 * @property {(text: string) => void} setText
 * @property {MenuBarAceLike} [aceEditor]
 */
/**
 * 当前格式引擎的最小面（formats.js 门面）。
 * @typedef {Object} MenuBarFormat
 * @property {string} id
 * @property {string} name
 * @property {boolean} [rawOnly]
 * @property {(text: string) => unknown} parse
 * @property {(value: unknown) => string} stringify
 */
/**
 * 活动文档的最小面（格式化与表格撤销栈）。
 * @typedef {Object} MenuBarDocLike
 * @property {string} [path]
 * @property {boolean} [large]
 * @property {boolean} [binary]
 * @property {boolean} [loading]
 * @property {MenuBarFormat | null} [format]
 * @property {ParentNode} [pane] 文档所在面板（点编辑器按钮用；缺省回落 els.editor）
 * @property {Array<{full: boolean, before: string, after: string}>} [tableUndo]
 * @property {Array<{full: boolean, before: string, after: string}>} [tableRedo]
 */
/**
 * 主菜单条的依赖面（main.js 传 getter 活引用；不在创建期解构）。
 * @typedef {Object} MenuBarDeps
 * @property {() => void} closeAllMenus
 * @property {(menuEl: Element) => void} openMenu
 * @property {{editor: HTMLElement}} els 顶层元素表（编辑器容器）
 * @property {MenuBarEditorLike | null} [editor] 编辑器门面（无文件时为 null）
 * @property {MenuBarDocLike | null} [file] 当前活动文档
 * @property {{readOnlyMode?: boolean}} settings 全量设置（本模块只读 readOnlyMode）
 * @property {() => void} flushCsvCellEditor
 * @property {(message: string, warn?: boolean) => void} flash
 * @property {string} currentMode 当前视图模式（tree/code/text/table）
 * @property {(kind: string) => {indent: string | number}} getFormatSettings
 * @property {() => HTMLTextAreaElement | null} textArea
 * @property {(doc: MenuBarDocLike) => void} markDocDirty
 * @property {() => void} updateStatus
 * @property {{log: (action: string, target?: string | null, meta?: Record<string, unknown>) => void}} activityLog
 * @property {(doc: MenuBarDocLike) => void} renderCsvTableView
 */

/** @param {MenuBarDeps} deps */
export function createMenuBar(deps) {

const tbMenu = /** @type {HTMLElement} */ (document.getElementById('tb-menu'));
const menuBar = /** @type {HTMLElement} */ (document.getElementById('menubar'));
const toolbarEl = /** @type {HTMLElement} */ (document.getElementById('toolbar'));
const menuKeyMap = {KeyF: 'file', KeyE: 'edit', KeyO: 'format', KeyV: 'view', KeyU: 'tools', KeyT: 'theme', KeyH: 'help'};
/** @type {HTMLElement | null} */
let openMenuEl = null;

function showMenuBar() {
    toolbarEl.classList.add('menu-active');
    menuBar.classList.remove('hidden');
}

function hideMenuBar() {
    deps.closeAllMenus();
    toolbarEl.classList.remove('menu-active');
    menuBar.classList.add('hidden');
}

/** @param {string} kind */
function openMenuByKind(kind) {
    const menuEl = menuBar.querySelector('.menu[data-menu="' + kind + '"]');
    if (menuEl) deps.openMenu(menuEl);
}

tbMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    showMenuBar();
});

/** @param {string} sel */
function clickEditorButton(sel) {
    if (!deps.editor) return;
    const pane = deps.file && deps.file.pane ? deps.file.pane : deps.els.editor;
    const btn = pane.querySelector(sel);
    // 可点击按钮都是 HTMLElement（Element 接口没有 click）
    if (btn) (/** @type {HTMLElement} */ (btn)).click();
}

function formatDocument() {
    if (!deps.editor || !deps.file) return;
    deps.flushCsvCellEditor();
    const doc = deps.file;
    if (deps.settings.readOnlyMode) {
        deps.flash('只读锁定中，解锁后才能格式化', true);
        return;
    }
    if (doc.large || doc.binary || (doc.format && doc.format.rawOnly)) {
        deps.flash('当前文件不支持格式化', true);
        return;
    }
    if (deps.currentMode === 'tree') {
        deps.flash('格式化请在代码视图或文本视图中使用');
        return;
    }
    const text = deps.editor.getText();
    // large/binary/rawOnly 已在上面拦截，可走到这里的文档都带 format（cast 仅过类型）
    const fmt = /** @type {MenuBarFormat} */ (doc.format);
    let value;
    try {
        value = fmt.parse(text);
    } catch (e) {
        const err = /** @type {Error} */ (e);
        deps.flash(fmt.name + ' 无效，无法格式化：' + err.message, true);
        return;
    }
    let formatted;
    if (fmt.id === 'json') {
        const indent = deps.getFormatSettings('json').indent;
        formatted = JSON.stringify(value, null, indent === 'tab' ? '\t' : Number(indent));
    } else {
        formatted = fmt.stringify(value);
    }
    if (formatted === text) return;
    if (deps.currentMode === 'table') {
        if (!doc.tableUndo) doc.tableUndo = [];
        if (!doc.tableRedo) doc.tableRedo = [];
        doc.tableUndo.push({full: true, before: text, after: formatted});
        if (doc.tableUndo.length > 100) doc.tableUndo.shift();
        doc.tableRedo.length = 0;
    }
    doc.loading = true;
    try {
        if (deps.currentMode === 'code' && deps.editor.aceEditor) {
            const ace = deps.editor.aceEditor;
            ace.selectAll();
            ace.session.replace(ace.getSelectionRange(), formatted);
            ace.selection.moveTo(0, 0);
            ace.clearSelection();
        } else if (deps.currentMode === 'text') {
            const ta = deps.textArea();
            if (ta) {
                ta.focus();
                ta.select();
                let inserted = false;
                try {
                    inserted = document.execCommand('insertText', false, formatted);
                } catch (e) {}
                if (!inserted) {
                    ta.value = formatted;
                    ta.dispatchEvent(new Event('input', {bubbles: true}));
                }
                ta.setSelectionRange(0, 0);
            } else {
                deps.editor.setText(formatted);
            }
        } else {
            deps.editor.setText(formatted);
        }
    } catch (e) {
        const err = /** @type {Error} */ (e);
        deps.flash('格式化失败：' + err.message, true);
        return;
    } finally {
        doc.loading = false;
    }
    deps.markDocDirty(doc);
    deps.updateStatus();
    deps.activityLog.log('file.format', doc.path, {kind: 'format'});
    if (deps.currentMode === 'table') deps.renderCsvTableView(doc);
}


    function getOpenMenuEl() { return openMenuEl; }
    /** @param {HTMLElement | null} v */
    function setOpenMenuEl(v) { openMenuEl = v; }

    return {clickEditorButton, formatDocument, getOpenMenuEl, hideMenuBar, menuBar, menuKeyMap, openMenuByKind, setOpenMenuEl, showMenuBar};
}
