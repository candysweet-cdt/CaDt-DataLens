// settings-ui.js：设置页核心（theme/字体/缩进/只读锁/applySettings/设置搜索/集成状态/字数统计）。
// 操作留痕（docs/unfinished-plans/operation-audit-log.md）——只记状态改变类摘要，正文/剪贴板/密钥永不落盘。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构。
// 对话框族、行式下拉、设置搜索已拆到同目录兄弟模块，经 Object.create 委托同一 deps。
import {createActivityLog} from '../core/activity-log.ts';
import {iconSvg} from '../core/icons.ts';
import {kvGetJson} from '../core/kv-store.ts';
import {mdPreviewWidthCss} from '../core/md-preview-width.ts';
import {isDocReadOnly} from '../core/readonly.ts';
import {CODE_SHOT_RADII, CODE_SHOT_SCALES} from '../core/code-shot.ts';
import {refreshFileIconElements, setFileIconTheme} from '../core/fileicons.ts';
import {themeRegistry} from '../core/theme-registry.ts';
import {CODE_STYLE_AUTO, currentCodeStyleName, isValidCodeStyleId} from './code-styles.ts';
import {createSettingsDialogs} from './settings-dialogs.ts';
import {createSettingsSearch} from './settings-search.ts';
import {createSettingsSelect} from './settings-select.ts';
import {renderShortcutsTable, KEY_STYLES, DEFAULT_KEY_STYLE, isValidKeyStyleId, keyStyleName} from '../core/keybindings.ts';
import {renderEditorShortcutsTable} from '../core/editor-keybindings.ts';
import {SCROLL_STYLES} from '../editor/editor-smooth-scroll.ts';
import {keymap} from '../core/keymap.ts';
import {mergeSettingsInto, stripPerWindowLayout} from './settings-sync.ts';

// ===== 契约类型（与 main.js 组合根的实际接线一一对应；探针见 docs/finished-plans/frontend-typescript.md）=====

// 字体表项（main.js 的 uiFonts / cjkFonts / editorFonts 共用形状；applySettings 需要 family 拼字体栈）。
type SettingsUiFontFace = {
    id: string;
    name: string;
    family: string;
};
// 编辑器补全开关（settings.completion，归一化语义与 core/completion.js 一致）。
type SettingsUiCompletion = {
    files?: boolean;
    sql?: boolean;
    live?: boolean;
};
// 单格式设置（settings.formatSettings 的值形状）。
type SettingsUiFormatSettings = {
    encoding?: string;
    indent?: string;
    eol?: string;
    view?: string;
};
// 设置对象子集——本文件读写的键（main.js defaultSettings 的形状；真实对象还混存
// AI / 阅读 / 运行等大量键，由各域 deps 自行收窄，这里不穷举）。
type SettingsData = {
    fixedKeys: boolean;
    autoSave: boolean;
    openMode: string;
    closeAction: string;
    keyWidth: number;
    sidebarFont: number;
    treeGuides: boolean;
    treeCounts: boolean;
    treeRefreshInterval: number;
    showCadDir: boolean;
    sidebarWidth: number;
    gitCommitAreaHeight: number;
    codeGuides: boolean;
    alwaysOnTop: boolean;
    editorFont: number;
    editorLineHeight: number;
    codeWrap: boolean;
    completion: SettingsUiCompletion;
    scrollStyle: string;
    codeShotTitle: boolean;
    codeShotLineNumbers: boolean;
    codeShotRadius: number;
    codeShotScale: number;
    mdLineNumbers: boolean;
    mdScrollSync: boolean;
    mdPreviewWidth: string;
    aiFullscreenWidth: string;
    aiPanelSide: string;
    autoCheckUpdate: boolean;
    treeExpandDefault: string;
    showBanners: boolean;
    readOnlyMode: boolean;
    theme: string;
    codeStyle: string;
    iconTheme: string;
    keyStyle: string;
    uiFont: string;
    uiCjkFont: string;
    editorFontFamily: string;
    editorCjkFont: string;
    writingMode: boolean;
    memoFont: string;
    writingFont: string;
    writingFontSize: number;
    writingPaper: string;
    writingLineNumbers: boolean;
    writingTypewriter: boolean;
    writingFocus: boolean;
    writingDailyGoal: number;
    formatSettings: Record<string, SettingsUiFormatSettings>;
    activityLog: boolean;
    activityRetentionMonths: number;
    tabCloseMode: string;
    dblClickClose: boolean;
    shiftClickClose: boolean;
};
// 设置页静态元素表（index.html 静态节点，65 个 id 按存在即用注解——本文件无守卫直接
// 解引用的键按非空；带 if 守卫的键保留可空。「操作记录」四键已迁应用页面标签页，
// index.html 无对应元素，恒为 null）。
type SettingsUiEls = {
    fixed: HTMLInputElement;
    width: HTMLInputElement;
    widthVal: HTMLElement;
    font: HTMLInputElement;
    fontVal: HTMLElement;
    editorLineHeight: HTMLInputElement | null;
    editorLineHeightVal: HTMLElement | null;
    sidebarFont: HTMLInputElement;
    sidebarFontVal: HTMLElement;
    treeGuides: HTMLInputElement;
    treeCounts: HTMLInputElement;
    treeRefresh: HTMLSelectElement;
    showCadDir: HTMLInputElement | null;
    codeGuides: HTMLInputElement;
    alwaysOnTop: HTMLInputElement;
    codeWrap: HTMLInputElement;
    completionFiles: HTMLInputElement | null;
    completionSql: HTMLInputElement | null;
    completionLive: HTMLInputElement | null;
    scrollStyle: HTMLSelectElement;
    codeShotTitle: HTMLInputElement;
    codeShotLineNumbers: HTMLInputElement;
    codeShotRadius: HTMLSelectElement;
    codeShotScale: HTMLSelectElement;
    mdLineNumbers: HTMLInputElement;
    mdScrollSync: HTMLInputElement;
    settingsSearch: HTMLInputElement;
    settingsSearchResults: HTMLElement;
    mdPreviewWidth: HTMLSelectElement;
    autoCheckUpdate: HTMLInputElement;
    treeExpand: HTMLSelectElement | null;
    showBanners: HTMLInputElement;
    autoSave: HTMLInputElement;
    openMode: HTMLSelectElement;
    closeAction: HTMLSelectElement | null;
    codeStyle: HTMLSelectElement;
    iconTheme: HTMLSelectElement;
    tabClose: HTMLSelectElement | null;
    dblClickClose: HTMLInputElement | null;
    shiftClickClose: HTMLInputElement | null;
    uiFont: HTMLSelectElement;
    uiCjkFont: HTMLSelectElement;
    editorFontFamily: HTMLSelectElement;
    editorCjkFont: HTMLSelectElement;
    memoFont: HTMLSelectElement;
    writingMode: HTMLInputElement;
    writingFont: HTMLSelectElement;
    writingFontSize: HTMLInputElement;
    writingFontSizeVal: HTMLElement;
    writingPaper: HTMLSelectElement;
    writingLineNumbers: HTMLInputElement;
    writingTypewriter: HTMLInputElement;
    writingFocus: HTMLInputElement;
    writingDailyGoal: HTMLInputElement;
    aiChatFontEn: HTMLSelectElement;
    aiChatFontCjk: HTMLSelectElement;
    aiChatCodeFont: HTMLSelectElement;
    fileAssoc: HTMLInputElement | null;
    contextMenu: HTMLInputElement;
    agentSkill: HTMLInputElement | null;
    skillDirs: HTMLElement | null;
    exePath: HTMLElement;
    refreshIntegration: HTMLElement | null;
    developerMode: HTMLInputElement | null;
    openLogs: HTMLElement | null;
    logPath: HTMLElement | null;
    activityLog: HTMLInputElement | null;
    activityRetention: HTMLInputElement | null;
    openActivity: HTMLElement | null;
    exportActivityJson: HTMLElement | null;
    exportActivityCsv: HTMLElement | null;
    clearActivity: HTMLElement | null;
};
// Wails 运行时子集（main.js 的 rt；窗口形态 / 事件广播）。
type SettingsUiRt = {
    WindowSetAlwaysOnTop: (value: boolean) => void | Promise<void>;
    WindowIsFullscreen: () => Promise<boolean>;
    WindowFullscreen: () => void | Promise<void>;
    WindowUnfullscreen: () => void | Promise<void>;
    EventsEmit: (event: string, data?: unknown) => void;
};
// Ace 编辑器实例子集（本文件触达的方法；调用都在 try/catch 或守卫内）。
type SettingsUiAce = {
    getSession: () => { setUseWrapMode: (value: boolean) => void; };
    setDisplayIndentGuides: (value: boolean) => void;
    setHighlightIndentGuides: (value: boolean) => void;
    renderer: { updateFull: (value: boolean) => void; $textLayer?: { checkForSizeChanges: () => void; }; };
    resize: () => void;
    setReadOnly: (value: boolean) => void;
    getCursorPosition: () => { row: number; column: number; };
    selection: { isEmpty: () => boolean; };
    getSelectedText: () => string;
    getText: () => string;
    setFontSize: (size: number | string) => void;
};
// 标签页文档子集（main.js 的 docs / file / editor；形状兼容 core/readonly.js 的 ReadOnlyDoc）。
type SettingsUiDoc = {
    editor?: { aceEditor?: SettingsUiAce; getText?: () => string; };
    pane?: HTMLElement;
    large?: boolean;
    binary?: boolean;
    readOnlyFixed?: boolean;
    readOnlyLocked?: boolean;
    draft?: boolean;
    splitActive?: boolean;
    format?: { table?: unknown; };
    tableEl?: HTMLElement | null;
};
// 已确认存在编辑器的活动文档（updateWordCount 的 show 判定通过后的收窄形状）。
type SettingsUiActiveDoc = { editor: { aceEditor?: SettingsUiAce; getText: () => string; }; binary?: boolean; large?: boolean; };
// 组合根元素表子集（main.js 的 els；全部可选，本文件都带守卫解引用）。
type SettingsUiElsHost = {
    lock?: HTMLElement | null;
    sidebar?: HTMLElement | null;
    gitCommitArea?: HTMLElement | null;
    stCount?: HTMLElement | null;
};
// 文件树实例子集（explorer 域工厂返回值）。
type SettingsUiExplorerLike = {
    getRoot?: () => string;
    setAutoRefresh?: (interval: number) => void;
    setShowCadDir?: (value: boolean) => void;
};
// AI 面板子集（ai-panel.js 工厂返回值）。
type SettingsUiAIPanelLike = {
    applySettings?: () => void;
    refreshSettings?: () => void;
    closeModelEditor?: (keepOpen: boolean) => void;
};
// 新建菜单管理 pane 子集（settings-pane-new-file-menu.js）。
type SettingsUiNewFileMenuLike = {
    renderNewFileMenuPane?: () => void;
};
// 阅读模式实例子集（reading/reading.js）。
type SettingsUiReadingModeLike = {
    applyReadingSettings: () => void;
};
// createSettingsUI 依赖（main.js 组合根传 getter，全部延迟求值）。
// 必选 = 工厂体内无守卫直接解引用的键；可选 = 带 typeof / 空值守卫的键。
/** 设置页内部各 pane 的渲染器（同域兄弟模块，经组合根汇总注入）。 */
export type SettingsPanesApi = {
    activity(): any;
    appPages(): any;
    envVars(): any;
    fmtTable(): any;
    formatPane(id: string): any;
    langPane(id: string): any;
    plugins(): any;
    pluginSettingsPane?: (pane: string) => void;
    run(): any;
    lifecycle(): any;
    usageStats(): any;
    storage(): any;
};

/** 跨域动作与目录数据：不属于设置域，只能由组合根注入。 */
export type SettingsHostExtra = {
    readingMode?: any;
    newFileMenuPane?: any;
    allFormatDefs: any[];
    appPages: any[];
    langDefs: any[];
    applyWritingMode(): void;
    applyEditorKeybindingsToAll?: () => void;
    applyCompletionSettingsToAll?: () => void;
    repaintMemoFont?: () => void;
    renderCsvTableView(doc: any): void;
    renderMarkdownPreview(doc: any): void;
    syncAllBrowserTabs?: () => void;
    syncRunButtonState(): void;
    syncTerminalTheme?: () => void;
    updateAiWidthWidget(): void;
    updateStatus(): void;
    updateWritingStats(): void;
    openAppPageTab?: (pageId: string) => void;
};

/** AI 域入口。 */
export type SettingsAiApi = {
    panel?: any;
    init(): void;
};

/**
 * 设置页依赖：从 60 个平权字段收成 9 个入口。
 *
 * 之前每个键都是 main.js 的一个 getter（`get renderLangPane() { return renderLangPane; }`），
 * 消费者无法判断哪些是状态、哪些是行为、哪些是别域的东西。现在按归属分组：
 *   · doc / workspace / settings / notify / ui —— 有主的状态服务（state/，tier 1）
 *   · backend —— 宿主后端桥
 *   · panes —— 设置页自己的兄弟模块
 *   · host —— 跨域动作与目录数据
 *   · ai —— AI 域
 */
type SettingsUiDeps = {
    doc: import('../state/doc-service.ts').DocService;
    workspace: import('../state/workspace-service.ts').WorkspaceService;
    settings: import('../state/settings-service.ts').SettingsService;
    notify: import('../state/notify-service.ts').NotifyService;
    ui: import('../state/ui-shell-service.ts').UiShellService;
    backend: import('../types/backend').Backend;
    panes: SettingsPanesApi;
    host: SettingsHostExtra;
    ai: SettingsAiApi;
};

// ===== 设置 UI 入口与变更记录 =====
/** @param {SettingsUiDeps} deps */
export function createSettingsUI(deps: SettingsUiDeps) {

const activityLog = createActivityLog({
    backend: deps.backend,
    settings: () => deps.settings.value,
    relativize: (p: string) => actRel(p),
});

// actRel 工作区内转相对路径（正斜杠）；工作区外保留用户主动打开的绝对路径。
/** @param {string} path @returns {string} */
function actRel(path: string): string {
    const raw = String(path || '');
    if (!raw) return '';
    try {
        const root = deps.workspace.folder || (deps.workspace.explorer && deps.workspace.explorer.getRoot ? deps.workspace.explorer.getRoot() : '');
        if (root) {
            const rel = deps.workspace.relativePathFrom(raw, root);
            if (rel) return rel;
        }
    } catch (e) {}
    return raw;
}

// 设置变更留痕：与上次 applySettings 的快照对比；逐键记 ≤8 条，超出合并为一条汇总。

let lastSettingsSnapshot: Record<string, unknown> | null = null;

// 跨窗口设置同步（2026-11-22）：本窗口 applySettings 写完 localStorage 后广播 settings-changed；
// 收到别的窗口的广播时置 applyingRemote=true，原地合并内存 + 重绘，但不再广播（防环）。
// 布局键（PER_WINDOW_LAYOUT_KEYS）每窗口独立：广播仍带全量快照，但接收方合并前剥掉——
// 点侧边栏图标只属于当前窗口，不该镜像到别的窗口。
// 用 payload 携带完整快照而非只靠 localStorage——WebView2 多窗口是否共享 localStorage 未强依赖，
// 双保险：payload 到达后也顺手写回本窗口 localStorage，供方案 C（打开设置重读）兜底。
let applyingRemoteSettings = false;

/** @param {Record<string, unknown> | null} prev @param {Record<string, unknown>} next @returns {Array<{key: string, from: unknown, to: unknown}>} */
function diffSettingsForLog(prev: Record<string, unknown> | null, next: Record<string, unknown>): Array<{ key: string; from: unknown; to: unknown; }> {
    const keys = new Set([...Object.keys(prev || {}), ...Object.keys(next || {})]);
    
    const changed: Array<{ key: string; from: unknown; to: unknown; }> = [];
    for (const key of keys) {
        const before = prev ? prev[key] : undefined;
        if (Object.is(before, next[key]) && typeof before === typeof next[key]) continue;
        if (JSON.stringify(before) === JSON.stringify(next[key])) continue;
        changed.push({key, from: before, to: next[key]});
    }
    return changed;
}

/** @param {Record<string, unknown>} snapshot */
function logSettingsChange(snapshot: Record<string, unknown>) {
    if (lastSettingsSnapshot === null) return;
    const changed = diffSettingsForLog(lastSettingsSnapshot, snapshot);
    if (changed.length === 1) {
        activityLog.log('settings.change', changed[0].key, {from: changed[0].from, to: changed[0].to});
    } else if (changed.length > 1 && changed.length <= 8) {
        for (const item of changed) {
            activityLog.log('settings.change', item.key, {from: item.from, to: item.to});
        }
    } else if (changed.length > 8) {
        activityLog.log('settings.change', '', {count: changed.length, keys: changed.map((c) => c.key).join(',')});
    }
}

// ===== 格式设置读取 =====
/** @param {string} id @returns {SettingsUiFormatSettings} */
function getFormatSettings(id: string): SettingsUiFormatSettings {
    return deps.settings.value.formatSettings[id] || deps.settings.value.defaultFormatSettings()[id] || {encoding: 'auto', indent: '2', eol: 'follow', view: 'tree'};
}


const elsSettings: SettingsUiEls = {
    // 存在即用（无守卫直接解引用的键）：按 index.html 静态节点断言非空
    fixed:  (document.getElementById('opt-fixed-keys')) as (HTMLInputElement),
    width:  (document.getElementById('opt-key-width')) as (HTMLInputElement),
    widthVal:  (document.getElementById('opt-key-width-val')) as (HTMLElement),
    font:  (document.getElementById('opt-font-size')) as (HTMLInputElement),
    fontVal:  (document.getElementById('opt-font-size-val')) as (HTMLElement),
    editorLineHeight:  (document.getElementById('opt-editor-line-height')) as (HTMLInputElement | null),
    editorLineHeightVal: document.getElementById('opt-editor-line-height-val'),
    sidebarFont:  (document.getElementById('opt-sidebar-font')) as (HTMLInputElement),
    sidebarFontVal:  (document.getElementById('opt-sidebar-font-val')) as (HTMLElement),
    treeGuides:  (document.getElementById('opt-tree-guides')) as (HTMLInputElement),
    treeCounts:  (document.getElementById('opt-tree-counts')) as (HTMLInputElement),
    treeRefresh:  (document.getElementById('opt-tree-refresh')) as (HTMLSelectElement),
    showCadDir:  (document.getElementById('opt-show-cad-dir')) as (HTMLInputElement | null),
    codeGuides:  (document.getElementById('opt-code-guides')) as (HTMLInputElement),
    alwaysOnTop:  (document.getElementById('opt-always-on-top')) as (HTMLInputElement),
    codeWrap:  (document.getElementById('opt-code-wrap')) as (HTMLInputElement),
    completionFiles:  (document.getElementById('opt-completion-files')) as (HTMLInputElement | null),
    completionSql:  (document.getElementById('opt-completion-sql')) as (HTMLInputElement | null),
    completionLive:  (document.getElementById('opt-completion-live')) as (HTMLInputElement | null),
    scrollStyle:  (document.getElementById('opt-scroll-style')) as (HTMLSelectElement),
    codeShotTitle:  (document.getElementById('opt-code-shot-title')) as (HTMLInputElement),
    codeShotLineNumbers:  (document.getElementById('opt-code-shot-line-numbers')) as (HTMLInputElement),
    codeShotRadius:  (document.getElementById('opt-code-shot-radius')) as (HTMLSelectElement),
    codeShotScale:  (document.getElementById('opt-code-shot-scale')) as (HTMLSelectElement),
    mdLineNumbers:  (document.getElementById('opt-md-line-numbers')) as (HTMLInputElement),
    mdScrollSync:  (document.getElementById('opt-md-scroll-sync')) as (HTMLInputElement),
    settingsSearch:  (document.getElementById('settings-search')) as (HTMLInputElement),
    settingsSearchResults:  (document.getElementById('settings-search-results')) as (HTMLElement),
    mdPreviewWidth:  (document.getElementById('opt-md-preview-width')) as (HTMLSelectElement),
    autoCheckUpdate:  (document.getElementById('opt-auto-update')) as (HTMLInputElement),
    treeExpand:  (document.getElementById('opt-tree-expand')) as (HTMLSelectElement | null),
    showBanners:  (document.getElementById('opt-show-banners')) as (HTMLInputElement),
    autoSave:  (document.getElementById('opt-auto-save')) as (HTMLInputElement),
    openMode:  (document.getElementById('opt-open-mode')) as (HTMLSelectElement),
    closeAction:  (document.getElementById('opt-close-action')) as (HTMLSelectElement | null),
    // 字体类下拉在 change 回调闭包里二次解引用，非空注解免去闭包重窄化
    codeStyle:  (document.getElementById('opt-code-style')) as (HTMLSelectElement),
    iconTheme:  (document.getElementById('opt-icon-theme')) as (HTMLSelectElement),
    tabClose:  (document.getElementById('opt-tab-close')) as (HTMLSelectElement | null),
    dblClickClose:  (document.getElementById('opt-dblclick-close')) as (HTMLInputElement | null),
    shiftClickClose:  (document.getElementById('opt-shiftclick-close')) as (HTMLInputElement | null),
    uiFont:  (document.getElementById('opt-ui-font')) as (HTMLSelectElement),
    uiCjkFont:  (document.getElementById('opt-ui-cjk-font')) as (HTMLSelectElement),
    editorFontFamily:  (document.getElementById('opt-editor-font')) as (HTMLSelectElement),
    editorCjkFont:  (document.getElementById('opt-editor-cjk-font')) as (HTMLSelectElement),
    memoFont:  (document.getElementById('opt-memo-font')) as (HTMLSelectElement),
    writingMode:  (document.getElementById('opt-writing-mode')) as (HTMLInputElement),
    writingFont:  (document.getElementById('opt-writing-font')) as (HTMLSelectElement),
    writingFontSize:  (document.getElementById('opt-writing-size')) as (HTMLInputElement),
    writingFontSizeVal:  (document.getElementById('opt-writing-size-val')) as (HTMLElement),
    writingPaper:  (document.getElementById('opt-writing-paper')) as (HTMLSelectElement),
    writingLineNumbers:  (document.getElementById('opt-writing-line-numbers')) as (HTMLInputElement),
    writingTypewriter:  (document.getElementById('opt-writing-typewriter')) as (HTMLInputElement),
    writingFocus:  (document.getElementById('opt-writing-focus')) as (HTMLInputElement),
    writingDailyGoal:  (document.getElementById('opt-writing-goal')) as (HTMLInputElement),
    aiChatFontEn:  (document.getElementById('ai-opt-chatfont-en')) as (HTMLSelectElement),
    aiChatFontCjk:  (document.getElementById('ai-opt-chatfont-cjk')) as (HTMLSelectElement),
    aiChatCodeFont:  (document.getElementById('ai-opt-chatfont-code')) as (HTMLSelectElement),
    fileAssoc:  (document.getElementById('opt-file-assoc')) as (HTMLInputElement | null),
    contextMenu:  (document.getElementById('opt-context-menu')) as (HTMLInputElement),
    agentSkill:  (document.getElementById('opt-agent-skill')) as (HTMLInputElement | null),
    skillDirs: document.getElementById('opt-skill-dirs'),
    exePath:  (document.getElementById('opt-exe-path')) as (HTMLElement),
    refreshIntegration: document.getElementById('opt-refresh-integration'),
    developerMode:  (document.getElementById('opt-developer-mode')) as (HTMLInputElement | null),
    openLogs: document.getElementById('opt-open-logs'),
    logPath: document.getElementById('opt-log-path'),
    activityLog:  (document.getElementById('opt-activity-log')) as (HTMLInputElement | null),
    activityRetention:  (document.getElementById('opt-activity-retention')) as (HTMLInputElement | null),
    // 「操作记录」四键已迁应用页面标签页，index.html 无对应元素，恒为 null
    openActivity: document.getElementById('opt-open-activity'),
    exportActivityJson: document.getElementById('opt-export-activity-json'),
    exportActivityCsv: document.getElementById('opt-export-activity-csv'),
    clearActivity: document.getElementById('opt-clear-activity'),
};

// 快捷键表：由 core/keybindings.ts 单一来源渲染，不再在 index.html 手抄一份。
// 表内容跟随当前快捷键风格（keymap.style），切换风格后立刻重绘。
const shortcutsTable = document.getElementById('shortcuts-table');
// ===== 快捷键与主题下拉 =====
function renderShortcuts() {
    if (shortcutsTable) {
        shortcutsTable.innerHTML = renderShortcutsTable(keymap.style)
            + renderEditorShortcutsTable(keymap.style);
    }
}
renderShortcuts();
// 风格一变（设置页切换，或 main.js 启动时按存档切换）就重绘文案表。
keymap.subscribe(() => renderShortcuts());

/** @param {HTMLElement} select @param {ReadonlyArray<{id: string, name: string}>} list */
function fillFontSelect(select: HTMLElement, list: ReadonlyArray<{ id: string; name: string; }>) {
    select.textContent = '';
    for (const face of list) {
        const opt = document.createElement('option');
        opt.value = face.id;
        opt.textContent = face.name;
        select.appendChild(opt);
    }
}
/** @param {HTMLSelectElement | null} select @param {ReadonlyArray<{id: string, name: string}>} items @param {string} selected */
function fillThemeSelect(select: HTMLSelectElement | null, items: ReadonlyArray<{ id: string; name: string; }>, selected: string) {
    if (!select) return;
    select.textContent = '';
    for (const item of items) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.name;
        select.appendChild(option);
    }
    select.value = items.some((item) => item.id === selected) ? selected : (items[0]?.id || '');
}

function refreshThemeSelects() {
    fillThemeSelect(elsSettings.codeStyle, [
        {id: CODE_STYLE_AUTO, name: '跟随软件主题'},
        ...themeRegistry.listCodeThemes(),
    ], currentCodeStyle());
    fillThemeSelect(elsSettings.iconTheme, themeRegistry.listIconThemes(), deps.settings.value.iconTheme || 'opensource');
}

refreshThemeSelects();
if (elsSettings.codeStyle) elsSettings.codeStyle.addEventListener('change', () => setCodeStyle(elsSettings.codeStyle.value));
if (elsSettings.iconTheme) elsSettings.iconTheme.addEventListener('change', () => setIconTheme(elsSettings.iconTheme.value));
// 快捷键风格下拉：选项来自 core/keybindings.ts 单一来源（同代码主题下拉），
// 必须早于 createSettingsSelect 的行式下拉增强（增强时会读取 options 生成自定义面板）。
// 快捷键风格下拉在 change 回调闭包里二次解引用，断言非空免去闭包重窄化
const keyStyleSelect =  (document.getElementById('opt-key-style')) as (HTMLSelectElement);
if (keyStyleSelect) {
    keyStyleSelect.textContent = '';
    for (const style of KEY_STYLES) {
        const opt = document.createElement('option');
        opt.value = style.id;
        opt.textContent = style.name;
        keyStyleSelect.appendChild(opt);
    }
    keyStyleSelect.addEventListener('change', () => setKeyStyle(keyStyleSelect.value));
}
// 滚动手感下拉：选项来自 editor-smooth-scroll.ts 的 SCROLL_STYLES 单一来源（同代码主题下拉写法）。
if (elsSettings.scrollStyle) {
    elsSettings.scrollStyle.textContent = '';
    for (const style of SCROLL_STYLES) {
        const opt = document.createElement('option');
        opt.value = style.value;
        opt.textContent = style.label;
        elsSettings.scrollStyle.appendChild(opt);
    }
    elsSettings.scrollStyle.addEventListener('change', () => {
        deps.settings.value.scrollStyle = elsSettings.scrollStyle.value;
        applySettings();
    });
}
// 便签字体档位：改完走 applySettings（落盘 + 广播 + 重绘），字号 CSS 变量在 applySettings 里写。
if (elsSettings.memoFont) elsSettings.memoFont.addEventListener('change', () => {
    deps.settings.value.memoFont = elsSettings.memoFont.value;
    applySettings();
});
// 代码截图样式（渲染档位单一来源在 core/code-shot.js 的 CODE_SHOT_RADII / CODE_SHOT_SCALES）
elsSettings.codeShotTitle.addEventListener('change', () => {
    deps.settings.value.codeShotTitle = elsSettings.codeShotTitle.checked;
    applySettings();
});
elsSettings.codeShotLineNumbers.addEventListener('change', () => {
    deps.settings.value.codeShotLineNumbers = elsSettings.codeShotLineNumbers.checked;
    applySettings();
});
elsSettings.codeShotRadius.addEventListener('change', () => {
    const radius = Number(elsSettings.codeShotRadius.value);
    deps.settings.value.codeShotRadius = CODE_SHOT_RADII.includes(radius) ? radius : 10;
    applySettings();
});
elsSettings.codeShotScale.addEventListener('change', () => {
    const scale = Number(elsSettings.codeShotScale.value);
    deps.settings.value.codeShotScale = CODE_SHOT_SCALES.includes(scale) ? scale : 2;
    applySettings();
});
fillFontSelect(elsSettings.uiFont, deps.ui.fonts.ui);
fillFontSelect(elsSettings.uiCjkFont, deps.ui.fonts.cjk);
fillFontSelect(elsSettings.editorFontFamily, deps.ui.fonts.editor);
fillFontSelect(elsSettings.editorCjkFont, deps.ui.fonts.cjk);
fillFontSelect(elsSettings.aiChatFontEn, [
    {id: 'follow', name: '跟随界面英文字体'},
    ...deps.ui.fonts.ui.map((f) => ({id: 'ui:' + f.id, name: f.name})),
    ...deps.ui.fonts.editor.map((f) => ({id: 'mono:' + f.id, name: f.name + '（等宽）'})),
]);
fillFontSelect(elsSettings.aiChatFontCjk, [
    {id: 'follow', name: '跟随界面中文字体'},
    ...deps.ui.fonts.cjk.map((f) => ({id: 'cjk:' + f.id, name: f.name})),
]);
fillFontSelect(elsSettings.aiChatCodeFont, [
    {id: 'follow', name: '跟随编辑器字体'},
    ...deps.ui.fonts.editor.map((f) => ({id: 'mono:' + f.id, name: f.name})),
]);


const elsDialogs: Record<string, HTMLElement | null> = {
    mask: document.getElementById('dialog-mask'),
    settings: document.getElementById('dlg-settings'),
    confirm: document.getElementById('dlg-confirm'),
    confirmText: document.getElementById('dlg-confirm-text'),
    confirmOk: document.getElementById('btn-discard'),
    closeConfirm: document.getElementById('dlg-close-confirm'),
    closeConfirmText: document.getElementById('dlg-close-confirm-text'),
    closeConfirmDetail: document.getElementById('dlg-close-confirm-detail'),
    closeConfirmRemember: document.getElementById('close-confirm-remember'),
    closeExit: document.getElementById('btn-close-exit'),
    closeTray: document.getElementById('btn-close-tray'),
    closeCancel: document.getElementById('btn-close-cancel'),
    conflict: document.getElementById('dlg-save-conflict'),
    runDirty: document.getElementById('dlg-run-dirty'),
    runDirtyText: document.getElementById('dlg-run-dirty-text'),
    runDirtySave: document.getElementById('btn-run-dirty-save'),
    runDirtyTemp: document.getElementById('btn-run-dirty-temp'),
    runDirtyCancel: document.getElementById('btn-run-dirty-cancel'),
    runDirtyRemember: document.getElementById('run-dirty-remember'),
    runConfirm: document.getElementById('dlg-run-confirm'),
    runConfirmText: document.getElementById('dlg-run-confirm-text'),
    runConfirmOk: document.getElementById('btn-run-confirm-ok'),
    runConfirmCancel: document.getElementById('btn-run-confirm-cancel'),
    conflictText: document.getElementById('dlg-save-conflict-text'),
    conflictReload: document.getElementById('btn-conflict-reload'),
    conflictOverwrite: document.getElementById('btn-conflict-overwrite'),
    conflictCancel: document.getElementById('btn-conflict-cancel'),
    name: document.getElementById('dlg-name'),
    nameTitle: document.getElementById('dlg-name-title'),
    nameLabel: document.getElementById('dlg-name-label'),
    nameInput: document.getElementById('dlg-name-input'),
    nameError: document.getElementById('dlg-name-error'),
    nameOk: document.getElementById('btn-name-ok'),
    goto: document.getElementById('dlg-goto'),
    gotoInput: document.getElementById('dlg-goto-input'),
    gotoError: document.getElementById('dlg-goto-error'),
    props: document.getElementById('dlg-props'),
    propsGrid: document.getElementById('dlg-props-grid'),
    update: document.getElementById('dlg-update'),
    updateStatus: document.getElementById('dlg-update-status'),
    updateNotes: document.getElementById('dlg-update-notes'),
    updateDownload: document.getElementById('btn-update-download'),
    updatePage: document.getElementById('btn-update-page'),
    writing: document.getElementById('dlg-writing'),
    writingToday: document.getElementById('dlg-writing-today'),
    writingSession: document.getElementById('dlg-writing-session'),
    writingSpeed: document.getElementById('dlg-writing-speed'),
    writingTotal: document.getElementById('dlg-writing-total'),
    writingGoalBar: document.getElementById('dlg-writing-goalbar'),
    writingGoalFill: document.getElementById('dlg-writing-goalfill'),
    writingGoalInput: document.getElementById('dlg-writing-goal-input'),
    writingName: document.getElementById('dlg-writing-name'),
    writingNameText: document.getElementById('dlg-writing-name-text'),
    writingNameGender: document.getElementById('opt-writing-name-gender'),
};


let syncedOpenMode: string | null = null;
// ===== 主题与代码样式 =====
/** @param {string | null} value */
function setSyncedOpenMode(value: string | null) {
    syncedOpenMode = value;
}

function syncOpenMode() {
    if (syncedOpenMode === null) {
        syncedOpenMode = deps.settings.value.openMode;
        return;
    }
    if (syncedOpenMode === deps.settings.value.openMode) return;
    syncedOpenMode = deps.settings.value.openMode;
    if (deps.backend && deps.backend.SetOpenMode) {
        try {
            deps.backend.SetOpenMode(deps.settings.value.openMode);
        } catch (e) {}
    }
}

// 关闭行为（ask / exit / tray）：判定在后端 beforeClose，所以每次变化都要推过去落盘。
// 首次 applySettings 只记快照不推送——启动时后端已从 config.json 读到同一个值。

let syncedCloseAction: string | null = null;
function syncCloseAction() {
    const raw = deps.settings.value.closeAction;
    const value = raw === 'tray' || raw === 'ask' ? raw : 'exit';
    if (syncedCloseAction === null) {
        syncedCloseAction = value;
        return;
    }
    if (syncedCloseAction === value) return;
    syncedCloseAction = value;
    if (deps.backend && deps.backend.SetCloseAction) {
        try {
            deps.backend.SetCloseAction(value);
        } catch (e) {}
    }
}

let appliedTheme = '';
function currentTheme() {
    return themeRegistry.getUiTheme(deps.settings.value.theme) || themeRegistry.listUiThemes()[0];
}

function applyTheme(force = false) {
    const theme = currentTheme();
    if (!force && appliedTheme === theme.id) return;
    document.documentElement.dataset.theme = theme.id;
    appliedTheme = theme.id;
    if (deps.backend && deps.backend.SetWindowBg) {
        const n = parseInt(theme.bg.slice(1), 16);
        try {
            deps.backend.SetWindowBg((n >> 16) & 255, (n >> 8) & 255, n & 255);
        } catch (e) {}
    }
}

// 代码主题独立于界面主题；auto 不写属性，让 token 自然回落到界面变量。

let appliedCodeStyle: string | null = null;
function currentCodeStyle() {
    return String(deps.settings.value.codeStyle || CODE_STYLE_AUTO);
}

function applyCodeStyle(force = false) {
    const requested = currentCodeStyle();
    const id = isValidCodeStyleId(requested, themeRegistry.listCodeThemes()) ? requested : CODE_STYLE_AUTO;
    if (!force && appliedCodeStyle === id) return;
    if (id === CODE_STYLE_AUTO) delete document.documentElement.dataset.codeStyle;
    else document.documentElement.dataset.codeStyle = id;
    appliedCodeStyle = id;
    if (elsSettings.codeStyle && [...elsSettings.codeStyle.options].some((option) => option.value === requested)) {
        elsSettings.codeStyle.value = requested;
    }
}

/** @param {string} id */
function setCodeStyle(id: string) {
    const value = String(id || CODE_STYLE_AUTO);
    if (!isValidCodeStyleId(value, themeRegistry.listCodeThemes())) return;
    deps.settings.value.codeStyle = value;
    applySettings();
    deps.notify.flash('代码主题：' + currentCodeStyleName(deps.settings.value.theme, value, themeRegistry.listCodeThemes(), themeRegistry.listUiThemes()));
}

let appliedIconTheme = '';
function applyFileIconTheme(force = false) {
    const id = themeRegistry.hasIconTheme(deps.settings.value.iconTheme) ? deps.settings.value.iconTheme : 'opensource';
    if (!force && appliedIconTheme === id) return;
    setFileIconTheme(id, themeRegistry.iconThemeMap());
    refreshFileIconElements();
    appliedIconTheme = id;
    if (elsSettings.iconTheme && [...elsSettings.iconTheme.options].some((option) => option.value === id)) {
        elsSettings.iconTheme.value = id;
    }
}

/** @param {string} id */
function setIconTheme(id: string) {
    if (!themeRegistry.hasIconTheme(id)) return;
    deps.settings.value.iconTheme = id;
    applySettings();
    deps.notify.flash('文件图标主题：' + (themeRegistry.getIconTheme(id)?.name || id));
}

function reconcileThemes() {
    return themeRegistry.reconcileSettings(deps.settings.value);
}

function refreshThemes() {
    refreshThemeSelects();
    applyTheme(true);
    applyCodeStyle(true);
    applyFileIconTheme(true);
    if (typeof selMod.enhanceSelect === 'function') {
        selMod.enhanceSelect(elsSettings.codeStyle);
        selMod.enhanceSelect(elsSettings.iconTheme);
    }
}

// 快捷键风格：切换整套键位方案（settings.keyStyle）。
// 运行时索引在 core/keymap.js（全局单例，main.js 的按键链查同一份），
// 这里切完立即生效；文案表同步重绘，两者同源（core/keybindings.ts 一张表）。
/** @param {string} id */
function setKeyStyle(id: string) {
    const value = String(id || '');
    if (!isValidKeyStyleId(value)) return;
    deps.settings.value.keyStyle = value;
    keymap.setStyle(value);   // 运行时索引立即切换，行为随之生效；文案表由订阅回调重绘
    // 编辑器内键位（Ace CommandManager）不走全局 keymap，需单独重绑所有已开编辑器
    if (typeof deps.host.applyEditorKeybindingsToAll === 'function') deps.host.applyEditorKeybindingsToAll();
    if (keyStyleSelect) keyStyleSelect.value = value;
    applySettings();
    deps.notify.flash('快捷键风格：' + keyStyleName(value));
}

/** @param {string} id */
function setTheme(id: string) {
    if (!themeRegistry.hasUiTheme(id)) return;
    deps.settings.value.theme = id;
    applySettings();
    // 主题切换后必须重绘预览：mermaid 出的 SVG 颜色是渲染时写死的，不重绘会把深色图表贴在浅色界面上。
    // （原先这里有一行 `&& doc && false` 的残留判断，preview 下会先抛 ReferenceError 把重绘掐掉。）
    // 分屏视图 currentMode 是 'code' 但右侧预览同样挂着 mermaid 图，一并重绘（报告 §1.3.2）。
    if (deps.doc.file && (deps.doc.currentMode === 'preview' || deps.doc.file.splitActive)) deps.host.renderMarkdownPreview(deps.doc.file);
    deps.notify.flash('主题：' + currentTheme().name);
}

// ===== 窗口与只读模式 =====
function applyCodeWrap() {
    for (const doc of deps.doc.docs) {
        const ace = doc && doc.editor && doc.editor.aceEditor;
        if (!ace) continue;
        try {
            ace.getSession().setUseWrapMode(!!deps.settings.value.codeWrap);
        } catch (e) {}
    }
    if (deps.doc.editor && deps.doc.editor.aceEditor) {
        try {
            deps.doc.editor.aceEditor.resize();
        } catch (e) {}
    }
}

function applyCodeGuides() {
    for (const doc of deps.doc.docs) {
        const ace = doc && doc.editor && doc.editor.aceEditor;
        if (!ace) continue;
        try {
            ace.setDisplayIndentGuides(!!deps.settings.value.codeGuides);
            ace.setHighlightIndentGuides(!!deps.settings.value.codeGuides);
            ace.renderer.updateFull(true);
        } catch (e) {}
    }
}

// 置顶值未变就不调用运行时（2026-11-22）：applySettings 是高频出口（侧边栏切换、跨窗口
// settings-changed 同步与发送方回声都会触发），而 Wails 的 SetAlwaysOnTop 落到
// SetWindowPos(HWND_TOPMOST/NOTOPMOST, 无 SWP_NOACTIVATE/NOZORDER) 时会把窗口无条件提到
// 本档 Z 序最顶——值没变也一样（win32 实测，非 MSDN 文档语义）。不设防的话，任何窗口点
// 侧边栏图标都会让另一个窗口跳到前台、再被发送方回声顶回来，表现为两窗来回闪一下。

let lastAppliedAlwaysOnTop: boolean | null = null;

function applyAlwaysOnTop() {
    const next = !!deps.settings.value.alwaysOnTop;
    if (lastAppliedAlwaysOnTop === next) return;
    if (!deps.ui.rt || !deps.ui.rt.WindowSetAlwaysOnTop) return;
    try {
        deps.ui.rt.WindowSetAlwaysOnTop(next);
        lastAppliedAlwaysOnTop = next;
    } catch (e) {}
}

let rtFullscreen = false;

async function syncFullscreenState() {
    if (!deps.ui.rt || !deps.ui.rt.WindowIsFullscreen) return;
    try {
        rtFullscreen = !!(await deps.ui.rt.WindowIsFullscreen());
    } catch (e) {}
}

async function toggleFullscreen() {
    if (!deps.ui.rt || !deps.ui.rt.WindowFullscreen) return;
    await syncFullscreenState();
    try {
        if (rtFullscreen) {
            deps.ui.rt.WindowUnfullscreen();
            rtFullscreen = false;
        } else {
            deps.ui.rt.WindowFullscreen();
            rtFullscreen = true;
        }
        deps.notify.flash('全屏：' + (rtFullscreen ? '开' : '关'));
    } catch (e) {
        deps.notify.flash('全屏切换失败：' + e, true);
    }
}

function toggleAlwaysOnTop() {
    deps.settings.value.alwaysOnTop = !deps.settings.value.alwaysOnTop;
    applySettings();
    deps.notify.flash('窗口置顶：' + (deps.settings.value.alwaysOnTop ? '开' : '关'));
}

function toggleCodeWrap() {
    deps.settings.value.codeWrap = !deps.settings.value.codeWrap;
    applySettings();
    deps.notify.flash('代码视图自动换行：' + (deps.settings.value.codeWrap ? '开' : '关'));
}


let appliedReadOnly: boolean | null = null;

function updateLockButton() {
    const locked = !!deps.settings.value.readOnlyMode;
    if (deps.ui.els.lock) {
        deps.ui.els.lock.classList.toggle('locked', locked);
        deps.ui.els.lock.setAttribute('aria-pressed', String(locked));
        deps.ui.els.lock.dataset.tip = locked ? '解除只读锁定' : '只读锁定';
        deps.ui.els.lock.innerHTML = locked ? deps.ui.lockIcon : deps.ui.unlockIcon;
    }
}

/** @param {HTMLElement | null} pane @param {SettingsUiDoc | null} doc */
function installReadOnlyGuards(pane: HTMLElement | null, doc: SettingsUiDoc | null) {
    if (!pane) return;
    // 每次事件都重新求值：标签页只读锁可以在不刷新编辑器的情况下切换。
    const locked = () => isDocReadOnly(doc, deps.settings.value);
    // e.target 按事件目标可能是非 Element 节点（文本节点等）先收窄，再沿用原有 closest 探测
    /** @param {EventTarget | null} target */
    const inTreeField = (target: EventTarget | null) => {
        const el =  (target) as (Element | null);
        return !!(el && el.closest && el.closest('.jsoneditor-field, .jsoneditor-value'));
    };
    pane.addEventListener('beforeinput', (e) => {
        if (!locked() || !inTreeField(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
    }, true);
    pane.addEventListener('keydown', (e) => {
        if (!locked() || !inTreeField(e.target)) return;
        const key = e.key;
        if ((e.ctrlKey || e.metaKey) && ['c', 'C', 'a', 'A'].includes(key)) return;
        if (['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return;
        e.preventDefault();
        e.stopPropagation();
    }, true);
    for (const type of ['paste', 'cut', 'drop']) {
        pane.addEventListener(type, (e) => {
            if (!locked() || !inTreeField(e.target)) return;
            e.preventDefault();
            e.stopPropagation();
        }, true);
    }
    pane.addEventListener('contextmenu', (e) => {
        if (!locked()) return;
        const target =  (e.target) as (Element | null);
        if (target && target.closest && target.closest('.jsoneditor-tree')) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);
}

/** @param {SettingsUiDoc | null} doc */
function applyReadOnlyToDoc(doc: SettingsUiDoc | null) {
    if (!doc || !doc.editor) return;
    const locked = isDocReadOnly(doc, deps.settings.value);
    if (doc.editor.aceEditor) {
        try {
            doc.editor.aceEditor.setReadOnly(!!(doc.large || doc.binary || locked));
        } catch (e) {}
    }
    if (doc.pane) {
        doc.pane.classList.toggle('app-readonly', locked);
        const textarea =  (doc.pane.querySelector('textarea.jsoneditor-text')) as (HTMLTextAreaElement | null);
        if (textarea) textarea.readOnly = locked || !!doc.binary;
        ( (doc.pane.querySelectorAll('.jsoneditor-tree input, .jsoneditor-tree select')) as (NodeListOf<HTMLInputElement | HTMLSelectElement>)).forEach((control) => {
            control.disabled = locked;
        });
        if (doc.format && doc.format.table && doc.tableEl && doc.pane.classList.contains('table-active')) {
            deps.host.renderCsvTableView(doc);
        }
    }
}

function applyReadOnlyMode() {
    deps.host.syncRunButtonState();
    updateLockButton();
    const locked = !!deps.settings.value.readOnlyMode;
    if (appliedReadOnly === locked) return;
    appliedReadOnly = locked;
    document.documentElement.classList.toggle('app-locked', locked);
    for (const doc of deps.doc.docs) applyReadOnlyToDoc(doc);
    if (deps.doc.file) deps.host.updateStatus();
    if (locked) deps.doc.cancelAutoSave();
    else if (deps.settings.value.autoSave && deps.doc.dirty) deps.doc.scheduleAutoSave();
}

// ===== 设置应用 =====
// 关于页横幅随系统时间切换：白天（6–18 点）用 light 版配图，夜间（其余时段）用 dark 版。
// 只影响「关于」页顶部的横幅配图，不改变应用主题；打开设置 / 换肤 / 启动时刷新。
function syncAboutBannerByTime() {
    const hour = new Date().getHours();
    document.documentElement.classList.toggle('about-night', hour >= 18 || hour < 6);
}

function applySettings() {
    // 便签字体档位非法值收敛（档位表见 bridge/memo-model.js 的 MEMO_FONT_TIERS）
    if (!['default', 'large', 'mono'].includes(deps.settings.value.memoFont)) deps.settings.value.memoFont = 'default';
    // 阅读列宽：auto = min(容器宽度, 1320px)（默认），0 = 不限宽跟随，其余是固定像素
    document.documentElement.style.setProperty('--md-preview-max', mdPreviewWidthCss(deps.settings.value.mdPreviewWidth));
    const aiWidth = String(deps.settings.value.aiFullscreenWidth || 'auto');
    document.documentElement.style.setProperty('--ai-fullscreen-width',
        aiWidth === 'auto' ? 'min(100%, 920px)' : (aiWidth === '0' ? '100%' : aiWidth + 'px'));
    deps.host.updateAiWidthWidget();
    document.documentElement.classList.toggle('keycol-natural', !deps.settings.value.fixedKeys);
    document.documentElement.classList.toggle('tree-guides', !!deps.settings.value.treeGuides);
    syncAboutBannerByTime();
    applyTheme();
    applyCodeStyle();
    applyFileIconTheme();
    if (keyStyleSelect) keyStyleSelect.value = String(deps.settings.value.keyStyle || DEFAULT_KEY_STYLE);
    if (typeof deps.host.syncTerminalTheme === 'function') {
        try {
            deps.host.syncTerminalTheme();
        } catch (e) {}
    }
    if (deps.ui.els.sidebar && deps.settings.value.sidebarWidth) {
        deps.ui.els.sidebar.style.width = deps.settings.value.sidebarWidth + 'px';
    }
    // AI 面板停靠侧（dock 分屏与内容区互换；ai-panel.js 的 applyPanelSide 同步按钮态）
    const topRowEl = document.getElementById('top-row');
    if (topRowEl) topRowEl.classList.toggle('ai-left', deps.settings.value.aiPanelSide === 'left');
    if (deps.ui.els.gitCommitArea) {
        if (deps.settings.value.gitCommitAreaHeight) {
            deps.ui.els.gitCommitArea.style.height = deps.settings.value.gitCommitAreaHeight + 'px';
            deps.ui.els.gitCommitArea.style.flex = 'none';
        } else {
            deps.ui.els.gitCommitArea.style.height = '';
            deps.ui.els.gitCommitArea.style.flex = '';
        }
    }
    if (typeof deps.settings.value.applySidebarUI === 'function') {
        try {
            deps.settings.value.applySidebarUI();
        } catch (e) {}
    }
    document.documentElement.style.setProperty('--key-col-w', deps.settings.value.keyWidth + 'px');
    elsSettings.fixed.checked = deps.settings.value.fixedKeys;
    elsSettings.width.value = String(deps.settings.value.keyWidth);
    elsSettings.width.disabled = !deps.settings.value.fixedKeys;
    elsSettings.widthVal.textContent = String(deps.settings.value.keyWidth);
    elsSettings.font.value = String(deps.settings.value.editorFont);
    elsSettings.fontVal.textContent = String(deps.settings.value.editorFont);
    if (elsSettings.editorLineHeight) elsSettings.editorLineHeight.value = String(deps.settings.value.editorLineHeight);
    if (elsSettings.editorLineHeightVal) elsSettings.editorLineHeightVal.textContent = String(deps.settings.value.editorLineHeight);
    elsSettings.sidebarFont.value = String(deps.settings.value.sidebarFont);
    elsSettings.sidebarFontVal.textContent = String(deps.settings.value.sidebarFont);
    elsSettings.treeGuides.checked = !!deps.settings.value.treeGuides;
    elsSettings.treeCounts.checked = !!deps.settings.value.treeCounts;
    elsSettings.treeRefresh.value = String(deps.settings.value.treeRefreshInterval);
    if (deps.workspace.explorer && deps.workspace.explorer.setAutoRefresh) deps.workspace.explorer.setAutoRefresh(deps.settings.value.treeRefreshInterval);
    if (elsSettings.showCadDir) elsSettings.showCadDir.checked = deps.settings.value.showCadDir !== false;
    if (deps.workspace.explorer && deps.workspace.explorer.setShowCadDir) deps.workspace.explorer.setShowCadDir(deps.settings.value.showCadDir !== false);
    elsSettings.autoSave.checked = !!deps.settings.value.autoSave;
    elsSettings.codeGuides.checked = !!deps.settings.value.codeGuides;
    elsSettings.alwaysOnTop.checked = !!deps.settings.value.alwaysOnTop;
    elsSettings.codeWrap.checked = !!deps.settings.value.codeWrap;
    // 补全三开关（settings.completion 归一化语义与 core/completion.js 一致：缺省=开/开/关）
    const comp =  (deps.settings.value.completion && typeof deps.settings.value.completion === 'object' ? deps.settings.value.completion : {}) as (SettingsUiCompletion);
    if (elsSettings.completionFiles) elsSettings.completionFiles.checked = comp.files !== false;
    if (elsSettings.completionSql) elsSettings.completionSql.checked = comp.sql !== false;
    if (elsSettings.completionLive) elsSettings.completionLive.checked = comp.live === true;
    if (elsSettings.scrollStyle) elsSettings.scrollStyle.value = SCROLL_STYLES.some((s) => s.value === deps.settings.value.scrollStyle) ? deps.settings.value.scrollStyle : 'standard';
    elsSettings.codeShotTitle.checked = !!deps.settings.value.codeShotTitle;
    elsSettings.codeShotLineNumbers.checked = deps.settings.value.codeShotLineNumbers !== false;
    elsSettings.codeShotRadius.value = String(CODE_SHOT_RADII.includes(Number(deps.settings.value.codeShotRadius)) ? Number(deps.settings.value.codeShotRadius) : 10);
    elsSettings.codeShotScale.value = String(CODE_SHOT_SCALES.includes(Number(deps.settings.value.codeShotScale)) ? Number(deps.settings.value.codeShotScale) : 2);
    elsSettings.mdLineNumbers.checked = !!deps.settings.value.mdLineNumbers;
    elsSettings.mdScrollSync.checked = deps.settings.value.mdScrollSync !== false;
    elsSettings.mdPreviewWidth.value = String(deps.settings.value.mdPreviewWidth);
    elsSettings.autoCheckUpdate.checked = deps.settings.value.autoCheckUpdate !== false;
    if (elsSettings.treeExpand) elsSettings.treeExpand.value = deps.settings.value.treeExpandDefault;
    elsSettings.showBanners.checked = !!deps.settings.value.showBanners;
    elsSettings.openMode.value = deps.settings.value.openMode;
    if (elsSettings.closeAction) elsSettings.closeAction.value = deps.settings.value.closeAction === 'tray' ? 'tray' : 'exit';
    if (elsSettings.activityLog) elsSettings.activityLog.checked = deps.settings.value.activityLog !== false;
    if (elsSettings.activityRetention) elsSettings.activityRetention.value = String(deps.settings.value.activityRetentionMonths || 12);
    document.documentElement.dataset.tabClose = deps.settings.value.tabCloseMode;
    if (elsSettings.tabClose) elsSettings.tabClose.value = deps.settings.value.tabCloseMode;
    if (elsSettings.dblClickClose) elsSettings.dblClickClose.checked = !!deps.settings.value.dblClickClose;
    if (elsSettings.shiftClickClose) elsSettings.shiftClickClose.checked = deps.settings.value.shiftClickClose !== false;
    syncOpenMode();
    syncCloseAction();
    document.documentElement.style.setProperty('--editor-font', deps.settings.value.editorFont + 'px');
    // 代码编辑器行高：Ace 从字体度量（measureNode.clientHeight）算行高，measureNode 用 font:inherit
    // 继承 .ace_editor 的 line-height；变量须在下方 setFontSize（触发度量重算）之前写入。
    document.documentElement.style.setProperty('--editor-line-height', String(deps.settings.value.editorLineHeight));
    document.documentElement.style.setProperty('--sidebar-font', deps.settings.value.sidebarFont + 'px');
    // 便签字体档位：写全局 CSS 变量，已打开的便签即时生效；档位值与 bridge/memo-model.js 的 MEMO_FONT_TIERS 对齐。
    const memoFont = deps.settings.value.memoFont || 'default';
    const memoFontSpec = memoFont === 'large' ? ['16px', 'inherit']
        : memoFont === 'mono' ? ['13px', 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace']
        : ['12.5px', 'inherit'];
    document.documentElement.style.setProperty('--memo-font-size', memoFontSpec[0]);
    document.documentElement.style.setProperty('--memo-font-family', memoFontSpec[1]);
    // 便签视图把变量写成 .memo-root 内联样式（就近遮蔽 :root），且折叠判据按档位算——
    // 必须重绘已开面板才能即时生效（字号 + 折叠一起刷新）。
    if (typeof deps.host.repaintMemoFont === 'function') {
        try { deps.host.repaintMemoFont(); } catch (e) {}
    }
    const uiFace = deps.ui.fonts.ui.find((f) => f.id === deps.settings.value.uiFont) || deps.ui.fonts.ui[0];
    const editorFace = deps.ui.fonts.editor.find((f) => f.id === deps.settings.value.editorFontFamily) || deps.ui.fonts.editor[0];
    const uiCjk = deps.ui.fonts.cjk.find((f) => f.id === deps.settings.value.uiCjkFont) || deps.ui.fonts.cjk[0];
    const editorCjk = deps.ui.fonts.cjk.find((f) => f.id === deps.settings.value.editorCjkFont) || deps.ui.fonts.cjk[0];
    document.documentElement.style.setProperty('--ui-font', uiFace.family + ', ' + uiCjk.family + ', sans-serif');
    document.documentElement.style.setProperty('--editor-font-family', editorFace.family + ', ' + editorCjk.family + ', monospace');
    if (deps.ai.panel && typeof deps.ai.panel.applySettings === 'function') {
        try { deps.ai.panel.applySettings(); } catch (e) {}
    }
    if (elsSettings.memoFont) elsSettings.memoFont.value = deps.settings.value.memoFont || 'default';
    elsSettings.uiFont.value = uiFace.id;
    elsSettings.uiCjkFont.value = uiCjk.id;
    elsSettings.editorFontFamily.value = editorFace.id;
    elsSettings.editorCjkFont.value = editorCjk.id;
    elsSettings.writingMode.checked = !!deps.settings.value.writingMode;
    elsSettings.writingFont.value = deps.settings.value.writingFont;
    elsSettings.writingFontSize.value = String(deps.settings.value.writingFontSize);
    elsSettings.writingFontSizeVal.textContent = String(deps.settings.value.writingFontSize);
    elsSettings.writingPaper.value = deps.settings.value.writingPaper;
    elsSettings.writingLineNumbers.checked = !!deps.settings.value.writingLineNumbers;
    elsSettings.writingTypewriter.checked = deps.settings.value.writingTypewriter !== false;
    elsSettings.writingFocus.checked = deps.settings.value.writingFocus !== false;
    elsSettings.writingDailyGoal.value = String(deps.settings.value.writingDailyGoal || 0);
    if (deps.doc.editor && deps.doc.editor.aceEditor) {
        try {
            const ace = deps.doc.editor.aceEditor;
            ace.setFontSize(deps.settings.value.editorFont);
            // 行高由 --editor-line-height 驱动；setFontSize 在字号未变时会跳过度量重算，
            // 这里显式触发一次，让 Ace 重新测量 measureNode.clientHeight 并更新每行像素。
            if (ace.renderer && ace.renderer.$textLayer && typeof ace.renderer.$textLayer.checkForSizeChanges === 'function') {
                ace.renderer.$textLayer.checkForSizeChanges();
            }
        } catch (e) {}
    }
    applyCodeWrap();
    applyCodeGuides();
    applyAlwaysOnTop();
    applyReadOnlyMode();
    // 补全设置热生效：live/总开关变更即时应用到已开编辑器（依赖 main.js 注入的组合根回调）
    if (typeof deps.host.applyCompletionSettingsToAll === 'function') {
        try { deps.host.applyCompletionSettingsToAll(); } catch (e) {}
    }
    deps.host.applyWritingMode();
    if (deps.ai.panel && deps.ai.panel.applySettings) {
        try { deps.ai.panel.applySettings(); } catch (e) {}
    }
    if (deps.host.readingMode) {
        try { deps.host.readingMode.applyReadingSettings(); } catch (e) {}
    }
    try {
        localStorage.setItem(deps.settings.value.key, JSON.stringify(deps.settings.value));
    } catch (e) {}
    // 设置变更留痕：首次调用（启动恢复）只建快照，不记变更。
    try {
        logSettingsChange(JSON.parse(JSON.stringify(deps.settings.value)));
        lastSettingsSnapshot = JSON.parse(JSON.stringify(deps.settings.value));
    } catch (e) {}
    // 临时草稿（doc.draft）不依赖 autoSave 开关，设置变更后也要把它的防抖保存重新挂上
    if ((deps.settings.value.autoSave || (deps.doc.file && deps.doc.file.draft)) && deps.doc.dirty &&
        !isDocReadOnly(deps.doc.file, deps.settings.value)) deps.doc.scheduleAutoSave();
    else deps.doc.cancelAutoSave();
    broadcastSettings();
}

// ===== 设置同步与落盘 =====
// broadcastSettings：settings-changed 的唯一广播点（applySettings / persistSettingsLight 共用）。
// 全量快照走 payload（localStorage 是否跨窗口共享不强依赖）；远端触发期间静默，防回声环。
function broadcastSettings() {
    if (applyingRemoteSettings || !deps.ui.rt || typeof deps.ui.rt.EventsEmit !== 'function') return;
    try {
        deps.ui.rt.EventsEmit('settings-changed', {values: JSON.parse(JSON.stringify(deps.settings.value))});
    } catch (e) {}
}

// persistSettingsLight：轻量落盘出口——只写 localStorage + 广播，不做全量重绘。
// 供拖分割线、草稿扩展名记忆这类高频/局部小改动用：它们同样改了 settings 对象，
// 漏广播会让别的窗口内存副本停在旧值；走 applySettings 的全量重绘对它们又是浪费。
// 布局键进广播无害：接收方 applyRemoteSettings 会剥掉（PER_WINDOW_LAYOUT_KEYS）。
function persistSettingsLight() {
    try {
        localStorage.setItem(deps.settings.value.key, JSON.stringify(deps.settings.value));
    } catch (e) {}
    broadcastSettings();
}

// applyRemoteSettings：收到别的窗口的 settings-changed 广播后，把快照原地合并进内存副本。
// 必须原地合并（Object.assign）而非替换对象——ai-panel / ai-cognition 等模块持有 settings
// 的值快照引用（ai-panel.js:327 `const settings = opts.settings`），换对象它们读不到新值。
// payload 是权威来源；顺手写回本窗口 localStorage，供 openSettings 的方案 C 兜底。
/** @param {unknown} values */
function applyRemoteSettings(values: unknown) {
    if (!values || typeof values !== 'object') return;
    applyingRemoteSettings = true;
    try {
        // 布局键（侧栏显隐/视图/宽度、AI 面板形态等）每窗口独立，跨窗合并前剥掉——
        // 这里是广播与方案 C 重读（reloadSettingsFromDisk）的共同必经点，别处不要再直并。
        const changed = mergeSettingsInto(deps.settings.value, stripPerWindowLayout(values));
        if (!changed.length) return; // 同源回声（发出的窗口自己也收）：值没变，不重绘
        try { localStorage.setItem(deps.settings.value.key, JSON.stringify(deps.settings.value)); } catch (e) {}
        applySettings();
    } finally {
        applyingRemoteSettings = false;
    }
}

// reloadSettingsFromDisk：方案 C 兜底——打开设置页时从 localStorage 重读一次再渲染。
// 处理「广播事件在设置页未打开时到达、但 localStorage 是共享的」这类场景；若本地存储不共享，
// 读到的仍是旧值，此时纯靠事件广播（applyRemoteSettings）保证正确，本函数无副作用。
function reloadSettingsFromDisk() {
    // 只读一次本窗口 localStorage 快照；读不到 / 损坏时保持现状（正确性由事件广播兜底）
    const stored = kvGetJson(deps.settings.value.key, null);
    if (!stored || typeof stored !== 'object') return;
    applyRemoteSettings(stored);
}


// 关于页版本号唯一来源是 Go 的 appVersion（GetAppVersion 绑定），index.html 只留占位符。
let aboutVersionText = '';
// ===== 设置页打开与导航 =====
async function fillAboutVersion() {
    const el = document.getElementById('about-version');
    if (!el) return;
    if (aboutVersionText) {
        el.textContent = aboutVersionText;
        return;
    }
    try {
        if (deps.backend && deps.backend.GetAppVersion) {
            const version = await deps.backend.GetAppVersion();
            if (version) {
                aboutVersionText = version;
                el.textContent = version;
            }
        }
    } catch (e) {
        // 尽力而为：版本取不到就保留占位符，不打扰用户
    }
}

/** @param {string} pane */
function selectSettingsPane(pane: string) {
    searchMod.resetSettingsSearch();
    // 菜单管理是动态行：进本页时重建一次，保证显隐/顺序/模板改动立刻可见
    if (pane === 'new-file-menu' && deps.host.newFileMenuPane && typeof deps.host.newFileMenuPane.renderNewFileMenuPane === 'function') {
        deps.host.newFileMenuPane.renderNewFileMenuPane();
    }
    // 同 pane 可能有多个入口（主入口 + data-anchor 锚点入口），只亮主入口；
    // 锚点入口的高亮由点击它的 writing-mode.js 单点纠正，避免点主入口时几颗一起亮。
    ( (document.querySelectorAll('.snav-item')) as (NodeListOf<HTMLElement>)).forEach((b) => b.classList.toggle('active', b.dataset.pane === pane && !b.dataset.anchor));
    ( (document.querySelectorAll('.settings-pane')) as (NodeListOf<HTMLElement>)).forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== pane));
    const group = document.getElementById('snav-formats');
    if (group) {
        const inFormats = pane === 'formats' || String(pane).startsWith('fmt-');
        if (inFormats && !group.classList.contains('expanded')) {
            group.classList.add('expanded');
            const parent = group.querySelector('.snav-parent');
            if (parent) parent.setAttribute('aria-expanded', 'true');
        }
    }
    const langGroup = document.getElementById('snav-langs');
    if (langGroup) {
        const inLangs = String(pane).startsWith('lang-');
        if (inLangs && !langGroup.classList.contains('expanded')) {
            langGroup.classList.add('expanded');
            const parent = langGroup.querySelector('.snav-parent');
            if (parent) parent.setAttribute('aria-expanded', 'true');
        }
    }
    // AI 分组已平铺到「AI」section 下（无 snav-ai 折叠组），无需展开逻辑。
    if (pane === 'formats') deps.panes.fmtTable();
    else if (String(pane).startsWith('fmt-')) deps.panes.formatPane(pane.slice(4));
    else if (String(pane).startsWith('lang-')) deps.panes.langPane(pane.slice(5));
    else if (pane === 'plugins') deps.panes.plugins();
    else if (String(pane).startsWith('plugin-') && deps.panes.pluginSettingsPane) deps.panes.pluginSettingsPane(pane);
    else if (pane === 'run') deps.panes.run();
    else if (pane === 'lifecycle' && typeof deps.panes.lifecycle === 'function') deps.panes.lifecycle();
    else if (pane === 'envvars') deps.panes.envVars();
    else if (pane === 'app-pages' && typeof deps.panes.appPages === 'function') deps.panes.appPages();
    else if (pane === 'storage') deps.panes.storage();
    else if (pane === 'developer') {
        // 开发者页只剩日志与调试控制台；补丁库已迁为内容区标签页（应用页面 → 补丁库）
        // 外部工具同理已迁（应用页面 → 外部工具），AI 子页不再有它
    }
    // 插件工具页的授权列表来自运行时插件注册表，切进来时随 AI 设置一起刷新一次
    if (pane === 'ai' || pane === 'models' || pane === 'gen-models' || pane === 'orchestration' || pane === 'persona' || pane === 'context' || pane === 'preferences' || pane === 'plugin-tools') {
        if (!deps.ai.panel) deps.ai.init();
        if (deps.ai.panel && typeof deps.ai.panel.refreshSettings === 'function') {
            try { deps.ai.panel.refreshSettings(); } catch (e) {}
        }
    }
    // 定时任务已迁为内容区标签页（应用页面 → 定时任务），CRUD 后由页面自己刷新列表
    // 动态面板（格式总览 / 格式子页 / 运行 / AI 设置）每次重建都会生成新的 select，
    // 渲染完再增强一次，避免它们退回原生外观。
    selMod.enhanceSetSelects();
}

/** @param {string} [pane='general'] @param {string} [preset] */
function openSettings(pane: string = 'general', preset?: string) {
    // 方案 C：打开设置前先从 localStorage 重读一次，兜住事件广播错过的变更。
    reloadSettingsFromDisk();
    dlgMod.openDialogEl( (elsDialogs.settings) as (HTMLElement));
    searchMod.resetSettingsSearch();
    selectSettingsPane(pane);
    // 插件市场搜索预设（端侧分类器状态行的「下载语义模型」跳转带 onnx 关键词进来）
    if (pane === 'plugins' && preset) {
        const search =  (document.getElementById('plugin-market-search')) as (HTMLInputElement | null);
        if (search) {
            search.value = preset;
            search.dispatchEvent(new Event('input', {bubbles: true}));
        }
    }
    // 左栏逐项图标：按 data-icon 用 iconSvg 填充（唯一图标来源，只填一次）
    if (deps.ui.iconSvg) {
        ( (document.querySelectorAll('.snav-ic[data-icon]')) as (NodeListOf<HTMLElement>)).forEach((el) => {
            if (!el.dataset.done) {
                // 选择器已保证 data-icon 存在，按 string 取值
                el.innerHTML = deps.ui.iconSvg( (el.dataset.icon) as (string), 13);
                el.dataset.done = '1';
            }
        });
    }
    // 横幅配图按打开时刻刷新：设置页可能跨过白天/夜间边界一直开着
    syncAboutBannerByTime();
    deps.settings.value.refreshDeveloperMode();
    deps.settings.value.refreshLogPath();
    if (pane === 'about') {
        const status = document.getElementById('about-update-status');
        if (status) {
            status.textContent = '';
            status.className = 'about-update-status';
        }
        fillAboutVersion();
    }
    if (pane === 'integration') syncIntegrationStatus();
}

// 打开设置并定位到某行：pane 切过去后把目标行滚到视口中央并高亮闪烁
// （.settings-hit 模式与 settings-search 的命中高亮同款，1600ms 同步）。
// 传控件元素（如开关 input），向上找 .set-row；行不存在（pane 不对/已改名）静默跳过。
/** @param {string} pane @param {HTMLElement | null} controlEl */
function openSettingsAtRow(pane: string, controlEl: HTMLElement | null) {
    openSettings(pane);
    const row = controlEl && controlEl.closest ? controlEl.closest('.set-row') : null;
    if (!row) return;
    requestAnimationFrame(() => {
        if (!row.isConnected) return;
        row.scrollIntoView({block: 'center'});
        row.classList.add('settings-hit');
        setTimeout(() => row.classList.remove('settings-hit'), 1600);
    });
}


// ===== 集成状态 =====
async function syncIntegrationStatus() {
    if (!elsSettings.fileAssoc) return;
    if (!deps.backend.GetIntegrationStatus) {
        elsSettings.exePath.textContent = '当前版本不支持系统集成';
        return;
    }
    try {
        // 绑定面该返回值还是 unknown（d.ts「待补」），按 Go 侧 IntegrationStatus 字段收窄
        const status =  (await deps.backend.GetIntegrationStatus()) as ({ fileAssoc?: boolean; contextMenu?: boolean; executable?: string; });
        elsSettings.fileAssoc.checked = !!status.fileAssoc;
        elsSettings.contextMenu.checked = !!status.contextMenu;
        elsSettings.exePath.textContent = status.executable || '—';
        elsSettings.exePath.dataset.tip = status.executable || '';
    } catch (e) {
        deps.notify.flash('读取系统集成状态失败：' + e, true);
    }
    if (deps.backend.GetAgentSkillStatus && elsSettings.agentSkill) {
        try {
            // 同上：AgentSkillStatus 也是 unknown，按 Go 侧字段收窄
            const skill =  (await deps.backend.GetAgentSkillStatus()) as ({ home?: string; targets: Array<{ dir: string; registered: boolean; }>; });
            elsSettings.agentSkill.checked = skill.targets.some((t) => t.registered);
            if (elsSettings.skillDirs) {
                const home = skill.home || '';
                elsSettings.skillDirs.innerHTML = skill.targets.map((t) => {
                    const raw = home && t.dir.startsWith(home) ? '~' + t.dir.slice(home.length) : t.dir;
                    const dir = raw.replace(/\\/g, '/');
                    const mark = iconSvg(t.registered ? 'check' : 'circle', 11);
                    return '<span class="skill-dir-state">' + mark + dir + '</span>';
                }).join('');
            }
        } catch (e) {
            if (elsSettings.skillDirs) elsSettings.skillDirs.textContent = '读取技能状态失败';
        }
    }
}

/** @param {'SetFileAssociation'|'SetContextMenu'|'SetAgentSkill'} kind @param {HTMLInputElement} checkbox @param {string} label */
async function applyIntegration(kind: 'SetFileAssociation' | 'SetContextMenu' | 'SetAgentSkill', checkbox: HTMLInputElement, label: string) {
    const enabled = checkbox.checked;
    if (!deps.backend[kind]) {
        checkbox.checked = !enabled;
        deps.notify.flash('当前版本不支持系统集成', true);
        return;
    }
    for (const el of [elsSettings.fileAssoc, elsSettings.contextMenu, elsSettings.agentSkill]) {
        if (el) el.disabled = true;
    }
    try {
        await deps.backend[kind](enabled);
        deps.notify.flash(label + (enabled ? '已注册' : '已取消'));
    } catch (e) {
        deps.notify.flash(label + (enabled ? '注册失败：' : '取消注册失败：') + e, true);
    } finally {
        for (const el of [elsSettings.fileAssoc, elsSettings.contextMenu, elsSettings.agentSkill]) {
            if (el) el.disabled = false;
        }
        await syncIntegrationStatus();
    }
}


// ===== 字数统计 =====
function cursorPositionForDoc() {
    if (!deps.doc.file) return null;
    if (deps.doc.currentMode === 'code' && deps.doc.file.editor && deps.doc.file.editor.aceEditor) {
        const pos = deps.doc.file.editor.aceEditor.getCursorPosition();
        return {line: pos.row + 1, column: pos.column + 1};
    }
    if (deps.doc.currentMode === 'text' && deps.doc.file.pane) {
        const textarea =  (deps.doc.file.pane.querySelector('textarea.jsoneditor-text')) as (HTMLTextAreaElement | null);
        if (textarea) {
            const lines = textarea.value.slice(0, textarea.selectionEnd).split('\n');
            return {line: lines.length, column: lines[lines.length - 1].length + 1};
        }
    }
    return null;
}

// countWords 字数统计：CJK 字符逐个计 + 拉丁单词计 1（IDEA 风格)
// 对最近一次输入做备忘：updateWordCount 与写作统计同 tick 各调一次，大文本免二次正则

let countWordsCacheText: string | null = null;
let countWordsCacheTotal = 0;
/** @param {string} text */
function countWords(text: string) {
    const s = String(text || '');
    if (!s) return 0;
    if (s === countWordsCacheText) return countWordsCacheTotal;
    const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    const latin = (s.match(/[A-Za-z0-9]+(?:[''-][A-Za-z0-9]+)*/g) || []).length;
    countWordsCacheText = s;
    countWordsCacheTotal = cjk + latin;
    return countWordsCacheTotal;
}

let wordCountTimer = 0;

function updateWordCount() {
    if (!deps.ui.els.stCount) return;
    const show = !!(deps.doc.file && deps.doc.file.editor && !deps.doc.file.binary && !deps.doc.file.large);
    deps.ui.els.stCount.style.display = show ? '' : 'none';
    if (!show) return;
    // show 判定已确认 file.editor 存在，收窄成活动文档形状再取编辑器
    const file =  (deps.doc.file) as (SettingsUiActiveDoc);
    let sel = 0;
    const ace = file.editor.aceEditor;
    if (ace && !ace.selection.isEmpty()) {
        sel = countWords(ace.getSelectedText());
    } else if (deps.doc.currentMode === 'preview') {
        // getSelection 在部分上下文返回 null（原代码会 TypeError），补空值回退
        sel = countWords(String(window.getSelection ? (window.getSelection()?.toString() || '') : ''));
    }
    const total = countWords(file.editor.getText());
    deps.ui.els.stCount.textContent = sel > 0 ? ('选中 ' + sel + ' · 全文 ' + total + ' 字') : ('全文 ' + total + ' 字');
    deps.ui.els.stCount.dataset.tip = '字数统计（CJK 字符数 + 英文单词数）';
}

function scheduleWordCount() {
    clearTimeout(wordCountTimer);
    wordCountTimer = setTimeout(() => {
        updateWordCount();
        deps.host.updateWritingStats();
    }, 150);
}



// 三个兄弟模块：对话框族 / 行式下拉 / 设置搜索。经 Object.create 委托原 deps（getter 惰性），只补宿主能力
const dlgDeps = Object.create(deps);
dlgDeps.elsDialogs = elsDialogs;
dlgDeps.openSettings = openSettings;
const dlgMod = createSettingsDialogs(dlgDeps);

// settings-select 只用到图标工厂；deps 已按服务分组，这里传收窄后的依赖
const selMod = createSettingsSelect({iconSvg: deps.ui.iconSvg});

const searchDeps = Object.create(deps);
searchDeps.selectSettingsPane = selectSettingsPane;
searchDeps.elsSettings = elsSettings;
// 应用页面命中后收掉设置弹层，避免标签页被模态挡住（同 settings-pane-app-pages 的行为）
searchDeps.closeSettings = () => dlgMod.closeDialogs();
const searchMod = createSettingsSearch(searchDeps);
themeRegistry.subscribe(refreshThemes);

// 通用「跳到应用页面」按钮委托：某些设置项的前置配置在应用页面标签页（如默认桌面控制
// 要先在外部工具页安装），用 data-open-app-page="<pageId>" 给一条按钮通路，避免只靠
// desc 文字指路。委托到设置对话框根容器，动态渲染的按钮也生效。
// openAppPageTab 由组合根在后面定义（getter 延迟求值），typeof 判断必须放在回调里避开 TDZ。
if (elsDialogs.settings) {
    elsDialogs.settings.addEventListener('click', (e) => {
        // e.target 可能是非 Element 节点，先收窄再沿用原有 closest 探测
        const target =  (e.target) as (Element | null);
        const appBtn = target && target.closest ? target.closest('[data-open-app-page]') : null;
        if (appBtn) {
            const pageId = appBtn.getAttribute('data-open-app-page');
            if (!pageId || typeof deps.host.openAppPageTab !== 'function') return;
            deps.host.openAppPageTab(pageId);
            dlgMod.closeDialogs();
            return;
        }
        // 正交维度互跳（语言↔运行、插件↔权限）：只切 pane，不关设置弹层。
        const paneBtn = target && target.closest ? target.closest('[data-open-pane],[data-open-pane-from]') : null;
        if (paneBtn) {
            let pane = paneBtn.getAttribute('data-open-pane');
            const fromId = paneBtn.getAttribute('data-open-pane-from');
            if (fromId) {
                const src =  (document.getElementById(fromId)) as (HTMLInputElement | null);
                const prefix = paneBtn.getAttribute('data-open-pane-prefix') || '';
                if (src && src.value) pane = prefix + src.value;
            }
            if (!pane) return;
            selectSettingsPane(pane);
            const anchorId = paneBtn.getAttribute('data-open-anchor');
            if (anchorId) {
                requestAnimationFrame(() => {
                    const group = document.getElementById(anchorId);
                    if (!group || !group.isConnected) return;
                    group.scrollIntoView({block: 'center'});
                    group.classList.add('settings-hit');
                    setTimeout(() => group.classList.remove('settings-hit'), 1600);
                });
            }
        }
    });
}

    return {
        ...dlgMod, ...selMod, ...searchMod,
        actRel, activityLog, applyCodeStyle, applyIntegration, applyReadOnlyToDoc, applyRemoteSettings, applySettings, countWords, currentCodeStyle, currentTheme, cursorPositionForDoc, elsDialogs, elsSettings, getFormatSettings, installReadOnlyGuards, openSettings, openSettingsAtRow, persistSettingsLight, reconcileThemes, refreshThemes, rtFullscreen, scheduleWordCount, selectSettingsPane, setCodeStyle, setIconTheme, setSyncedOpenMode, setTheme, syncIntegrationStatus, syncedOpenMode, toggleAlwaysOnTop, toggleCodeWrap, toggleFullscreen, updateLockButton, updateWordCount,
    };
}
