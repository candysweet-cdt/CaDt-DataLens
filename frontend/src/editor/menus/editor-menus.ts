// editor-menus.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// 编辑器右键菜单：选区采集、全选/查找/折叠项、编辑器菜单与空白处菜单、
// 右键菜单初始化（含选中文本时的 AI 联动入口与阅读模式控制器创建）。
//
// deps 由 main.js 显式传入（getter 延迟求值）；原裸标识符引用已重写为 deps.X，
// 对象简写位展开为 key: deps.X。
import {isDocReadOnly} from '../../core/readonly.ts';
import {scratchExtFromName} from '../../core/scratch.ts';
import {renderCodeShot, planCodeShot} from '../../core/code-shot.ts';
import {copyImageBlobToClipboard} from '../../core/image-clipboard.ts';
import {sortLines, dedupeLines, reverseLines, joinLines, canOperateOnLines} from '../tools/line-ops.ts';
import {toggleAceColumnSelect} from '../engine/column-mode.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface EditorMenusDeps {
    aiEditorReferenceMenuItems: any;
    applySettings: any;
    backend: any;
    boundWorkspaceFolder: any;
    canCopyJsonPath: any;
    clearCurrentDocBookmarks: any;
    closeFolder: any;
    closeReadingForEditor: any;
    copyJsonPath: any;
    copyText: any;
    createContextMenu: any;
    createPalette: any;
    createReadingMode: any;
    createScratchFile: any;
    ctxMenu: any;
    currentMode: any;
    defaultFolderDir: any;
    docs: any;
    editor: any;
    els: any;
    file: any;
    flash: any;
    formatDocument: any;
    isDialogOpen: any;
    jumpToPosition: any;
    newDocument: any;
    openBookmarkList: any;
    openBrowserTab: any;
    openDialog: any;
    openFindBar: any;
    openFolderDialog: any;
    openLivePreview: any;
    openPath: any;
    openSettings: any;
    palette: any;
    paletteActions: any;
    pickPreviewKind: any;
    pluginEditorMenuItems: any;
    readingMode: any;
    requestReload: any;
    runController: any;
    /** 内容区层主人（editor/engine/content-layer.ts）：阅读模式进出时切换可见层。 */
    setContentLayer: any;
    settings: any;
    showImageMenu: any;
    showInFolder: any;
    showMdPreviewMenu: any;
    showMdLiveMenu?: any;
    showSvgMenu: any;
    textArea: any;
    toggleBookmark: any;
    workspaceFolder: any;

    // 调用点透传、本文件体不读取：doRedo / doUndo 读在 shell/menu-items.ts，
    // toggleImageInfo 读在 editor/editor-export-menus.ts，两者都不由本工厂创建。
    doRedo?: any;
    doUndo?: any;
    toggleImageInfo?: any;
}

export function createEditorMenus(deps: EditorMenusDeps) {

function selectedText() {
    if (!deps.editor) return '';
    if ((deps.currentMode === 'code' || deps.currentMode === 'split') && deps.editor.aceEditor) return deps.editor.aceEditor.getSelectedText();
    if (deps.currentMode === 'text') {
        const ta = deps.textArea();
        if (ta) return ta.value.slice(ta.selectionStart, ta.selectionEnd);
    }
    return '';
}

async function ctxCopy() {
    const text = selectedText();
    if (text) await deps.copyText(text, '所选内容');
}

async function ctxCut() {
    if (!deps.editor || deps.file.binary || deps.file.large) return;
    if (deps.currentMode === 'code' && deps.editor.aceEditor) {
        const ace = deps.editor.aceEditor;
        const text = ace.getSelectedText();
        if (!text) return;
        if (!(await deps.copyText(text, '所选内容'))) return;
        ace.session.replace(ace.getSelectionRange(), '');
        ace.focus();
    } else if (deps.currentMode === 'text') {
        const ta = deps.textArea();
        if (!ta) return;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        if (start === end) return;
        if (!(await deps.copyText(ta.value.slice(start, end), '所选内容'))) return;
        ta.setRangeText('', start, end, 'end');
        ta.dispatchEvent(new Event('input', {bubbles: true}));
        ta.focus();
    }
}

async function ctxPaste() {
    if (!deps.editor || deps.file.binary || deps.file.large) return;
    if (!deps.backend.GetClipboardText) return;
    let text = '';
    try {
        text = await deps.backend.GetClipboardText();
    } catch (e) {
        deps.flash('读取剪贴板失败：' + e, true);
        return;
    }
    if (!text) return;
    if (deps.currentMode === 'code' && deps.editor.aceEditor) {
        deps.editor.aceEditor.focus();
        deps.editor.aceEditor.insert(text);
    } else if (deps.currentMode === 'text') {
        const ta = deps.textArea();
        if (!ta) return;
        ta.focus();
        ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
        ta.dispatchEvent(new Event('input', {bubbles: true}));
    }
}

function ctxSelectAll() {
    if (deps.currentMode === 'code' && deps.editor && deps.editor.aceEditor) {
        deps.editor.aceEditor.focus();
        deps.editor.aceEditor.selectAll();
    } else if (deps.currentMode === 'text') {
        const ta = deps.textArea();
        if (ta) {
            ta.focus();
            ta.select();
        }
    }
}

function ctxFind() {
    deps.openFindBar();
}

function ctxFold(command: any) {
    if (deps.currentMode === 'code' && deps.editor && deps.editor.aceEditor) {
        deps.editor.aceEditor.execCommand(command);
    }
}

// —— 行级操作（调研 #23）：排序 / 去重 / 反序 / 拼接 ——
// 作用范围：有选区取选区覆盖的整行（结束落在行首时不含该行），无选区取光标行。
// 回写走 session.replace（一次 replace = 一个 undo 单元），Ctrl+Z 可整步撤回。
function lineOpTarget() {
    const ace = deps.editor && deps.editor.aceEditor;
    if (!ace || !ace.session) return null;
    const sel = ace.getSelectionRange();
    let startRow = sel.start.row;
    let endRow = sel.end.row;
    const multi = startRow !== endRow || sel.start.column !== sel.end.column;
    if (multi && sel.end.column === 0 && endRow > startRow) endRow -= 1;
    const lines: string[] = [];
    for (let row = startRow; row <= endRow; row += 1) lines.push(ace.session.getLine(row));
    return {ace, session: ace.session, startRow, endRow, lines};
}

function lineOpReady() {
    if (!deps.file || deps.file.binary) return false;
    if (isDocReadOnly(deps.file, deps.settings)) return false;
    if (deps.currentMode !== 'code' || !deps.editor || !deps.editor.aceEditor) return false;
    return true;
}

function applyLineOp(transform: (lines: string[]) => string[] | string | null) {
    const target = lineOpTarget();
    if (!target) return;
    let next: string[] | string | null = null;
    try {
        next = transform(target.lines.map((line) => line));
    } catch (e) {
        deps.flash('行操作失败：' + ((e as Error)?.message || e), true);
        return;
    }
    if (next == null) return;
    const text = Array.isArray(next) ? next.join('\n') : String(next);
    if (text === target.lines.join('\n')) {
        deps.flash('内容没有变化');
        return;
    }
    const Range = target.ace.Range || (window as any).ace?.require?.('ace/range')?.Range;
    if (!Range) {
        deps.flash('行操作失败：找不到 Range 构造器', true);
        return;
    }
    const lastCol = target.session.getLine(target.endRow).length;
    target.session.replace(new Range(target.startRow, 0, target.endRow, lastCol), text);
    target.ace.focus();
}

// —— 代码截图：有选区取涉及的所有整行，无选区取全文；当前主题/代码风格所见即所得 ——
function codeShotInfo() {
    const ace = deps.editor && deps.editor.aceEditor;
    if (!ace) return null;
    const session = ace.session || (ace.getSession && ace.getSession());
    if (!session) return null;
    const selected = ace.getSelectedText ? String(ace.getSelectedText() || '') : '';
    const plan = planCodeShot({
        range: ace.getSelectionRange ? ace.getSelectionRange() : null,
        hasSelection: !!selected,
        lineCount: session.getLength(),
    });
    return {ace, selected, plan};
}

async function makeCodeShot() {
    const info = codeShotInfo();
    if (!info) throw new Error('当前没有可用的代码编辑器');
    if (info.plan.error) throw new Error(info.plan.error);
    const shot = deps.settings || {};
    return renderCodeShot({
        ace: info.ace,
        name: (deps.file && deps.file.name) || '代码',
        rangeLabel: info.selected
            ? '第 ' + (info.plan.startRow! + 1) + '–' + (info.plan.endRow! + 1) + ' 行'
            : '全文 ' + info.plan.lines + ' 行',
        title: shot.codeShotTitle === true,
        lineNumbers: shot.codeShotLineNumbers !== false,
        radius: Number(shot.codeShotRadius),
        scale: Number(shot.codeShotScale),
        fontSize: info.ace.getFontSize ? (parseFloat(info.ace.getFontSize()) || 0) : 0,
        lineHeight: (info.ace.renderer && Number(info.ace.renderer.lineHeight)) || 0,
    });
}

function toggleCodeShotTitle() {
    deps.settings.codeShotTitle = !deps.settings.codeShotTitle;
    deps.applySettings();
    deps.flash('代码截图标题：' + (deps.settings.codeShotTitle ? '开' : '关'));
}

async function copyCodeShot() {
    try {
        const blob = await makeCodeShot() as Blob;
        const ok = await copyImageBlobToClipboard(blob);
        deps.flash(ok ? '已复制代码图片' : '剪贴板不支持图片', !ok);
    } catch (e) {
        deps.flash('复制失败：' + ((e as Error)?.message || e), true);
    }
}

async function exportCodeShot() {
    try {
        const blob = await makeCodeShot() as Blob;
        const dataUrl = await new Promise((resolve: any) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob as Blob);
        });
        if (!dataUrl) throw new Error('PNG 数据生成失败');
        const raw = (deps.file && (deps.file.name || deps.file.path)) || '代码';
        const stem = (String(raw).split(/[\\/]/).pop() || '').replace(/\.[^.]+$/, '') || '代码';
        let dest = '';
        try {
            dest = await deps.backend.SaveFileDialog(stem + '.png');
        } catch (e) {
            return;
        }
        if (!dest) return;
        await deps.backend.SaveDataURL(dest, dataUrl);
        deps.flash('已导出 PNG：' + String(dest).split(/[\\/]/).pop());
    } catch (e) {
        deps.flash('导出失败：' + ((e as Error)?.message || e), true);
    }
}

function showEditorMenu(x: any, y: any) {
    if (!deps.ctxMenu || !deps.file) return;
    const code = deps.currentMode === 'code' && !!deps.editor && !!deps.editor.aceEditor;
    const canShot = (deps.currentMode === 'code' || deps.currentMode === 'split') &&
        !!(deps.editor && deps.editor.aceEditor);
    const text = deps.currentMode === 'text';
    const editable = code || text;
    const readonly = isDocReadOnly(deps.file, deps.settings);
    const hasPath = !!deps.file.path;
    const referenceItems = deps.aiEditorReferenceMenuItems();
    // 选区「存为临时文件」：菜单构建时取一次文本（菜单抢焦点后选区状态不可靠）。
    // 存的是另一个文件，不修改原文档，所以标签级只读锁不拦；全局只读锁代表「整机不写」，拦住。
    const selection = selectedText();
    const canScratch = !!selection.trim() && !!deps.workspaceFolder &&
        !(deps.settings && deps.settings.readOnlyMode) &&
        typeof deps.createScratchFile === 'function';
    // 代码视图下提供运行入口，可用状态与标题栏 ▶ / 工具菜单一致
    const runSupported = !!deps.runController && !readonly &&
        deps.runController.isSupported({name: deps.file.name, path: deps.file.path});
    deps.ctxMenu.open([
        // 撤销/重做不放右键菜单（既定原则：菜单只留操作，撤销走 Ctrl+Z/Y）。
        {label: '剪切', shortcut: 'Ctrl+X', icon: 'cut', disabled: !editable || readonly, action: ctxCut},
        {label: '复制', shortcut: 'Ctrl+C', icon: 'copy', disabled: !editable, action: ctxCopy},
        {label: '粘贴', shortcut: 'Ctrl+V', icon: 'paste', disabled: !editable || readonly, action: ctxPaste},
        {label: '全选', shortcut: 'Ctrl+A', icon: 'select-all', disabled: !editable, action: ctxSelectAll},
        // 列选择模式（调研 #24）：开模式后左键直接拖矩形、Shift+方向键扩展；
        // 不按模式时仍可用中键拖动或 Alt+单击补光标（原有行为不变）。
        {
            label: '列选择模式',
            icon: 'group',
            checked: !!(deps.editor && deps.editor.aceEditor && deps.editor.aceEditor.$cadtColumnMode),
            disabled: !code,
            action: () => {
                const ace = deps.editor && deps.editor.aceEditor;
                if (!ace) return;
                const on = toggleAceColumnSelect(ace);
                deps.flash(on ? '列选择模式：开（左键拖动选中矩形，Shift+方向键扩展）' : '列选择模式：关');
            },
        },
        ...(canShot ? [{
            label: '代码截图',
            icon: 'save',
            submenu: [
                {label: '带标题', checked: !!deps.settings.codeShotTitle, action: toggleCodeShotTitle},
                {sep: true},
                {label: '复制为图片', icon: 'copy', action: copyCodeShot},
                {label: '导出为 PNG…', icon: 'save', action: exportCodeShot},
            ],
        }] : []),
        // 从选区建临时文件（对齐 JetBrains Alt+Enter → Create new scratch file from selection）：
        // 扩展名沿用当前文档，**不嗅探选区内容**——高亮 / 视图 / 运行配方全按扩展名分派（方案 §6）
        ...(canScratch ? [{
            label: '存为临时文件',
            icon: 'doc',
            action: () => deps.createScratchFile(
                deps.workspaceFolder, scratchExtFromName(deps.file && deps.file.name), {content: selection}),
        }] : []),
        {sep: true},
        {label: '查找…', shortcut: 'Ctrl+F', icon: 'search', disabled: !editable, action: ctxFind},
        // 光标 → JSONPath（docs/unfinished-plans/json-cursor-path-copy.md）：编排全在 editor/json-path-copy.js，
        // 只有 JSON / JSONL 文档才出现；路径取不到（越界等）时置灰
        ...(deps.canCopyJsonPath ? [{
            label: '复制 JSON 路径',
            shortcut: 'Alt+Shift+P',
            icon: 'copy',
            disabled: !deps.canCopyJsonPath(),
            action: deps.copyJsonPath,
        }] : []),
        {label: '格式化', shortcut: 'Ctrl+Alt+L', disabled: !deps.file || readonly || !!deps.file.format.rawOnly, action: deps.formatDocument},
        {label: '重新加载', icon: 'refresh', disabled: !hasPath, action: deps.requestReload},
        ...(code ? [{sep: true}, {label: '运行', shortcut: 'F5', icon: 'play', disabled: !runSupported, action: () => deps.runController.run()}] : []),
        {sep: true},
        {
            label: '折叠',
            icon: 'chevron-down',
            disabled: !code,
            submenu: [
                {label: '折叠当前', action: () => ctxFold('fold')},
                {label: '展开当前', action: () => ctxFold('unfold')},
                {sep: true},
                {label: '全部折叠', action: () => ctxFold('foldall')},
                {label: '全部展开', action: () => ctxFold('unfoldall')},
            ],
        },
        {sep: true},
        {
            // 行级操作（调研 #23）：CSV/JSONL/清单类文本的高频手改动作，不必绕去批量转换工具。
            // 没有选区时作用于光标行；只有一行时排序/去重/反序/拼接都无意义，整组置灰。
            label: '行操作',
            icon: 'sort',
            disabled: !lineOpReady(),
            submenu: [
                {label: '升序排序', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? sortLines(lines) : null)},
                {label: '降序排序', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? sortLines(lines, {desc: true}) : null)},
                {label: '排序（忽略大小写）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? sortLines(lines, {ignoreCase: true}) : null)},
                {label: '按行长度排序', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? sortLines(lines, {byLength: true}) : null)},
                {sep: true},
                {label: '去重（保留首次出现）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? dedupeLines(lines) : null)},
                {label: '去重（忽略大小写）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? dedupeLines(lines, {ignoreCase: true}) : null)},
                {label: '反序', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? reverseLines(lines) : null)},
                {sep: true},
                {label: '拼接为一行（空格）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? joinLines(lines, ' ') : null)},
                {label: '拼接为一行（逗号）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? joinLines(lines, ', ') : null)},
                {label: '拼接为一行（直接相连）', disabled: !lineOpReady(), action: () => applyLineOp((lines) => canOperateOnLines(lines) ? joinLines(lines, '') : null)},
            ],
        },
        {sep: true},
        {
            label: '书签',
            icon: 'bookmark',
            disabled: !editable,
            submenu: [
                {label: '切换当前行书签', shortcut: 'F11', action: deps.toggleBookmark},
                {label: '书签总览…', shortcut: 'Shift+F11', action: deps.openBookmarkList},
                {label: '清除本文档书签', action: deps.clearCurrentDocBookmarks},
            ],
        },
        {sep: true},
        ...referenceItems,
        ...(referenceItems.length ? [{sep: true}] : []),
        {label: '复制文件路径', icon: 'copy', disabled: !hasPath, action: () => deps.copyText(deps.file.path, '路径')},
        {label: '打开文件位置', icon: 'folder', disabled: !hasPath, action: deps.showInFolder},
        // 实时预览外置窗（辅助窗第二批）：md/html/svg/图片可开，保存落盘后自动跟随
        ...(deps.pickPreviewKind && deps.file && deps.file.path && deps.pickPreviewKind(deps.file.path) ? [{
            label: '在独立窗口实时预览',
            icon: 'new-window',
            action: () => deps.openLivePreview && deps.openLivePreview(),
        }] : []),
        // 插件命令（contexts 含 editorContext）：菜单项由宿主组装后注入，本域不碰插件逻辑
        ...(deps.pluginEditorMenuItems ? deps.pluginEditorMenuItems() : []),
    ], x, y);
}

function showBlankMenu(x: any, y: any) {
    if (!deps.ctxMenu) return;
    const items: any[] = [
        {label: '新建', shortcut: 'Ctrl+N', icon: 'plus', action: deps.newDocument},
        {label: '打开文件…', shortcut: 'Ctrl+O', icon: 'open-folder', action: deps.openDialog},
        {label: '打开文件夹…', icon: 'folder', action: deps.openFolderDialog},
    ];
    // 「关闭文件夹」只对**窗口绑定的**工作区有意义：多工作区窗口没有绑定目录
    // （deps.workspaceFolder 在那里是 currentRoot()，非空但没有可关的窗口文件夹），
    // 显示出来点了只会清掉视图根，故隐藏。
    const boundFolder = typeof deps.boundWorkspaceFolder === 'function'
        ? deps.boundWorkspaceFolder()
        : deps.workspaceFolder;
    if (boundFolder) items.push({label: '关闭文件夹', icon: 'close', action: deps.closeFolder});
    items.push({sep: true}, {label: '设置…', shortcut: 'Ctrl+,', icon: 'gear', action: () => deps.openSettings('general')});
    deps.ctxMenu.open(items, x, y);
}

function initContextMenus() {
    deps.ctxMenu = deps.createContextMenu();
    deps.palette = deps.createPalette({
        mask: deps.els.paletteMask, input: deps.els.paletteInput, list: deps.els.paletteList,
        getActions: deps.paletteActions,
        // 底部「快捷键…」：直达设置页的键位面板（data-pane="shortcuts"）
        footKeys: document.getElementById('palette-keys'),
        onOpenKeymap: () => deps.openSettings('shortcuts'),
    });
    // ---- 阅读模式（docs/finished-plans/reading-mode.md）：视图容器 + 控制器，只读 ----
    const readingContainer = document.getElementById('reading-view');
    if (readingContainer) {
        deps.readingMode = deps.createReadingMode({
            container: readingContainer,
            getBackend: () => deps.backend,
            getSetting: (key: any, dflt: any) => {
                const v = deps.settings[key];
                return v === undefined ? dflt : v;
            },
            setSetting: (key: any, value: any) => {
                deps.settings[key] = value;
                deps.applySettings();
            },
            getWorkspace: () => deps.workspaceFolder || '',
            isDarkTheme: () => /dark|darcula|night/i.test(String(deps.settings.theme)),
            isDialogOpen: deps.isDialogOpen,
            openInEditor: (path: any, line: any) => {
                deps.closeReadingForEditor();
                deps.openPath(path);
                if (line && line > 0) {
                    setTimeout(() => {
                        try {
                            deps.jumpToPosition(line, 1);
                        } catch (e) {}
                    }, 250);
                }
            },
            // 阅读正文里的 http(s) 链接走内置浏览器标签页（与编辑器预览同口径）
            openBrowserTab: (url: any) => deps.openBrowserTab(url, ''),
            showFlash: (msg: any) => deps.flash(msg),
            chooseDirectory: async () => {
                try {
                    return await deps.backend.OpenFolderDialog(deps.defaultFolderDir());
                } catch (e) {
                    return '';
                }
            },
            showInFolder: (path: any) => deps.backend.ShowInFolder(path).catch(() => {}),
            // 阅读模式进出 → 切换内容区可见层（#reading-view 与 #tabs-host / #welcome 互斥）。
            // 过去这里没接：阅读模式只给自己去 hidden，靠 z-index 盖住编辑器，导致编辑器
            // 仍可见、仍持有焦点、仍收键盘事件。
            onActiveChanged: (active: boolean) => deps.setContentLayer(active ? 'reading' : 'restore'),
        });
    }
    if (!deps.els.mainPane) return;
    deps.els.mainPane.addEventListener('contextmenu', (e: any) => {
        if (e.target.closest && e.target.closest('.ctx-menu')) return;
        if (!deps.file) {
            e.preventDefault();
            e.stopPropagation();
            showBlankMenu(e.clientX, e.clientY);
            return;
        }
        // Markdown 预览区（完整预览或分屏右栏）：专用右键菜单
        const paneEl = e.target.closest && e.target.closest('.jsoneditor-pane');
        const pd = paneEl ? deps.docs.find((d: any) => d.pane === paneEl) : null;
        // Markdown 即时编辑区：专用右键菜单（剪贴板 / 常用格式 / 段落 / 插入，见 markdown-live-menu.ts）
        if (pd?.markdownLive && e.target.closest('.md-live')) {
            e.preventDefault();
            e.stopPropagation();
            deps.showMdLiveMenu?.(pd, e.clientX, e.clientY);
            return;
        }
        if (pd && pd.previewBody && e.target.closest && e.target.closest('.md-preview-view')) {
            e.preventDefault();
            e.stopPropagation();
            deps.showMdPreviewMenu(pd, e.clientX, e.clientY);
            return;
        }
        if (pd && pd.svgRenderEl && e.target.closest && e.target.closest('.svg-render-view')) {
            e.preventDefault();
            e.stopPropagation();
            deps.showSvgMenu(pd, e.clientX, e.clientY);
            return;
        }
        if (pd && pd.imageEl && e.target.closest && e.target.closest('.image-preview-view')) {
            e.preventDefault();
            e.stopPropagation();
            deps.showImageMenu(pd, e.clientX, e.clientY);
            return;
        }
        if (deps.currentMode === 'tree' || deps.currentMode === 'table' || deps.currentMode === 'preview' ||
            deps.currentMode === 'image' || deps.currentMode === 'video' || deps.currentMode === 'audio' || deps.currentMode === 'binary') return;
        e.preventDefault();
        e.stopPropagation();
        showEditorMenu(e.clientX, e.clientY);
    });
}

    return {
        selectedText,
        ctxCopy,
        ctxCut,
        ctxPaste,
        ctxSelectAll,
        ctxFind,
        ctxFold,
        // 即时编辑右键菜单复用同一 ctxMenu 实例（markdown-live-menu.ts 经此拿到弹层栈）
        getCtxMenu: () => deps.ctxMenu,
        showEditorMenu,
        showBlankMenu,
        initContextMenus,
    };
}
