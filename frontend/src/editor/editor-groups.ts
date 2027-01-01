// editor-groups.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// 编辑器分栏（编辑器组 + 二叉分割树，VS Code 式）
import {conversationScrollPosition} from '../core/conversation/conversation-scroll.ts';
import {createSideTabState} from './engine/side-tab-state.ts';
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {createEditorUtil, splitMaskBorderRadius} from './engine/editor-util.ts';
import {bindDocComposition} from './engine/doc-auto-save.ts';
import DOMPurify from 'dompurify';
import {iconSvg} from '../core/icons.ts';
import {createDragReorder} from '../core/ui/drag-reorder.ts';
import {createSegmentedControl, type SegmentedControl} from '../core/ui/segmented-control.ts';
import type {DragReorderHandle} from '../core/ui/drag-reorder.ts';
import {isDocReadOnly, isDocHeavy, isTabReadOnlyFixed, isTabReadOnlyLocked} from '../core/readonly.ts';
import {isBlankDraftText} from '../core/scratch.ts';
import {createEditorAceHooks} from './engine/editor-ace-hooks.ts';
import {beforeEditorRebuild, reopenCompletionAfterRebuild} from './engine/editor-completion.ts';
import {createEditorSmoothScroll} from './engine/editor-smooth-scroll.ts';
import {createEditorCsvView} from './views/editor-csv-view.ts';
import {createEditorSplitPreview} from './views/editor-split-preview.ts';
import {createEditorDocumentView} from './views/editor-document-view.ts';
import {createEditorPdfView} from './views/editor-pdf-view.ts';
import {createEditorModelView} from './views/editor-model-view.ts';
import {createEditorBrowserTab} from './views/editor-browser-tab.ts';
import {createEditorSqlView} from './views/editor-sql-view.ts';
import {createEditorDocExtras} from './engine/editor-doc-extras.ts';
import {createEditorExportMenus} from './menus/editor-export-menus.ts';
import {createEditorPluginView} from './views/editor-plugin-view.ts';
import {isPluginViewMode, pluginViewLabel, pluginViewUnavailable, viewerIdFromMode} from '../plugin/registries/plugin-viewers.ts';
import {editorDecorationsForDoc as editorDecorationsForDocOf, createPluginSuggestCompleter} from '../plugin/host/plugin-consumers.ts';
import {createFileIcon, fileIconSpec} from '../core/fileicons.ts';
import {formats, detectFormat, defaultMediaMode, isKnownCodeFileName} from '../core/formats.ts';
import {deferHeavyDocText} from './engine/heavy-edit.ts';
import {truncateLongLines} from './engine/long-line.ts';
import {installStickyScroll} from './engine/sticky-scroll.ts';

import {tabKindOf, tabMetaOf, tabIconName, shouldStowBrowserDocOnClose} from '../core/tab-kinds.ts';
import {mountDlmap} from './dlmap/dlmap-view.ts';
import {mountDlmapStudio} from './dlmap/dlmap-studio.ts';
import './dlmap/dlmap.css';
import {showPatchView, disposePatchView} from './patch-view.ts';
import {createExternalDocSync} from './engine/external-doc-sync.ts';
// 宿主注入的宽 deps：只列工厂体实际读取的键；函数键统一签名，值键按实际形态标注。
type Dict = Record<string, any>;
interface EditorGroupsDeps {
    TREE_MAX_CHILDREN: number;
    activityLog: {log(event: string, name: string, detail: any): void};
    aiPanel: Dict | null;
    /** 浏览器工具栏的准星按钮：进入网页元素拾取（main.ts 的 pickBrowserElement）。 */
    pickBrowserElement?: (doc: any) => void;
    /**
     * AI 会话自建的浏览器标签页关闭时退回后台（main.ts 的 stowAIBrowserTab：
     * 实例离屏保留 + 重新登记后台归属 + 收掉可见标签）。
     * 返回 true = 已接管，closeDocNow 不再 BrowserClose；缺省（浮窗等）按真关处理。
     */
    stowAIBrowserTab?: (doc: any) => boolean;
    backend: Dict;
    browserTabRestore: Dict | null;
    /**
     * 内容区层主人（editor/engine/content-layer.ts）：#tabs-host / #welcome / #reading-view
     * 等层的互斥切换唯一入口。本文件只发 'tabs' / 'welcome' 两种指令。
     */
    setContentLayer: (layer: 'tabs' | 'welcome') => unknown;
    closedTabs: any[];
    ctxMenu: Dict | null;
    currentMode: string;
    dirty: boolean;
    docSeq: number;
    docs: any[];
    editor: any;
    editorLocale: any;
    els: Dict;
    explorer: Dict | null;
    file: any;
    plainTextExtensions: Set<string>;
    settings: Dict;
    structurePanel: Dict | null;
    workspaceFolder: string | null;
    mapOrigin: () => any;
    mapOpen: (path:string) => Promise<void>;
    mapPreview: (ref:any,revision:number,path:string,opts:any) => Promise<void>;
    mapSelect: (doc:any,line:number,origin:any,text:string) => Promise<any>;
    applyEditorKeybindings: (...args: any[]) => any;
    applyReadOnlyToDoc: (...args: any[]) => any;
    applyWritingMode: (...args: any[]) => any;
    cancelAutoSave: (...args: any[]) => any;
    closeDialogs: (...args: any[]) => any;
    closeFootPopover: (...args: any[]) => any;
    createAgentTeamView: (...args: any[]) => any;
    createAgentView: (...args: any[]) => any;
    createAppPageView: (...args: any[]) => any;
    createBgTermView: (...args: any[]) => any;
    createDbTabView: (...args: any[]) => any;
    createGroupMemberView: (...args: any[]) => any;
    createMemoView: (...args: any[]) => any;
    createSideChatView: (...args: any[]) => any;
    createComposerExpandView: (...args: any[]) => any;
    /** 桌面控制标签页（段列表 + 操作流水，每会话一个）。 */
    createDesktopOpsView: (...args: any[]) => any;
    /** 截图标签页（屏幕截图「在应用内打开」，每张图一个；视图在 bridge 域）。 */
    createCaptureImageView: (...args: any[]) => any;
    findDocByPath: (...args: any[]) => any;
    flash: (...args: any[]) => any;
    /** 浏览器标签页【AI】胶囊点击：打开 AI 面板并切到绑定会话（main.ts 后段定义，getter 注入）。 */
    focusAISession?: (...args: any[]) => any;
    fmtSize: (...args: any[]) => any;
    formatDisplayName: (...args: any[]) => any;
    getFormatSettings: (...args: any[]) => any;
    installReadOnlyGuards: (...args: any[]) => any;
    /** 编辑区是否收起（AI 浏览器首次创建时「内容区为空」判定用）。 */
    isEditorCollapsed?: (...args: any[]) => any;
    isHtmlDoc: (...args: any[]) => any;
    isSvgDoc: (...args: any[]) => any;
    mdPreviewWidthLabel: (...args: any[]) => any;
    normalizeLegacySqlMode: (...args: any[]) => any;
    noteNavCursorActivity: (...args: any[]) => any;
    notifyFailure: (...args: any[]) => any;
    onDocVisible: (...args: any[]) => any;
    openBrowserTab: (...args: any[]) => any;
    openConfirmDialog: (...args: any[]) => any;
    openPath: (...args: any[]) => any;
    openSettings: (...args: any[]) => any;
    reloadActive: (...args: any[]) => any;
    save: (...args: any[]) => any;
    scheduleAutoSave: (...args: any[]) => any;
    saveSessionNow: (...args: any[]) => any;
    scheduleCursorPosition: (...args: any[]) => any;
    scheduleCursorStat: (...args: any[]) => any;
    scheduleSessionSave: (...args: any[]) => any;
    scheduleStructureRefresh: (...args: any[]) => any;
    scheduleWordCount: (...args: any[]) => any;
    scheduleWritingCaret: (...args: any[]) => any;
    setDirty: (...args: any[]) => any;
    setDocReadOnly: (...args: any[]) => any;
    setDragCursor: (...args: any[]) => any;
    splitKindFor: (...args: any[]) => any;
    switchMode: (...args: any[]) => any;
    syncExplorerActive: (...args: any[]) => any;
    syncRunButtonState: (...args: any[]) => any;
    updateBackendDirty: (...args: any[]) => any;
    updateSearchState: (...args: any[]) => any;
    updateTabDirty: (...args: any[]) => any;
    updateWindowTitle: (...args: any[]) => any;
    updateWordCount: (...args: any[]) => any;
    updateWritingStats: (...args: any[]) => any;
    viewLabel: (...args: any[]) => any;
    viewOptionsFor: (...args: any[]) => any;

    // —— 以下键由调用点透传、本文件体不直接读：本模块用 Object.create(deps) 把整包
    // 继承给下面创建的兄弟工厂（editor-export-menus / editor-split-preview / editor-csv-view /
    // editor-doc-extras / editor-browser-tab / editor-ace-hooks），键在那些模块里以 deps.X 读取。
    // 漏声明不影响运行时，但调用点（main.js 转 .ts 后）的对象字面量会报 excess property。
    aiReferenceFileMenuItems?: any;
    applySettings?: any;
    baseNameOf?: any;
    canSplitDoc?: any;
    copyText?: any;
    CSV_COL_MIN_WIDTH?: any;
    CSV_ROW_NUM_WIDTH?: any;
    gitStateCache?: any;
    isSqlSupportedDoc?: any;
    jumpToPosition?: any;
    knownDocViews?: any;
    markdownRenderer?: any;
    openDiffDialog?: any;
    openInNewWindows?: any;
    openNameDialog?: any;
    parentFolderOf?: any;
    pathWithinValue?: any;
    pendingDocViews?: any;
    renderMarkdownHtml?: any;
    renderMermaidBlocks?: any;
    resolveMarkdownImages?: any;
    rt?: any;
    sessionPathKey?: any;
    persistSettingsLight?: any;
    updateCursorPosition?: any;
    // 调用点透传、当前全仓无人读取（历史遗留）：保留声明以容忍调用点，删键需改调用点。
    settingsKey?: any;
}

// 全局 JSONEditor 构造器：只列本模块创建实例时传入/读回的形状。
interface JSONEditorCtor {
    new (container: HTMLElement, options: Record<string, any>): {
        aceEditor?: any;
        setText(text: string): void;
        set(value: unknown): void;
        getText(): string;
        get(): unknown;
        collapseAll?: () => void;
        [key: string]: any;
    };
}

// detectFormat 返回的格式驱动：只列本模块实际读取的字段。
interface DetectedFormat {
    id?: string; rawOnly?: boolean; preview?: boolean; table?: boolean;
    parse?: (...args: any[]) => any; stringify?: (...args: any[]) => any;
    [key: string]: any;
}

export function createEditorGroups(deps: EditorGroupsDeps) {
    // 独立工具函数（editor-util.ts）：不碰分组树状态、不调工厂内其他函数
    // 两个转发由本文件提供（util 的 hideSplitMask / snapshotActiveDoc 要用），
    // 但它们定义在下面几节的 deps 里，所以经 getter 惰性传，避免 TDZ。
    const util = createEditorUtil(Object.assign(Object.create(deps), {
        syncAllBrowserTabs: () => browserTab.syncAllBrowserTabs(),
        capturePreviewScroll: (doc: any) => splitPreview.capturePreviewScroll(doc),
    }));
    const {
        groupDocs,
        leafDepth,
        splitReplaceLeaf,
        docInfoOf,
        makeSplitDivider,
        syncTabSpacer,
        viewIconFor,
        viewDisabledFor,
        virtualTabIcon,
        taskSnippetForTab,
        tabLockTitle,
        ensureSplitMask,
        hideSplitMask,
        renderBreadcrumb,
        treeHistory,
        textArea,
        toggleFocusedNode,
        snapshotActiveDoc,
        patchRootPath,
        refreshPatchMarkers,
        createDoc,
        setFilename,
        handleAIWorkspaceFileChanged,
        draftTextOf,
        showPathInFolder,
        openWithDefaultApp,
        reopenClosedTab,
    } = util;

// 失败 / 后台事件通知（消息中心 + toast + 节流）：文件被外部改动未重载等
const notifyFailure = (...args: any[]) => (typeof deps.notifyFailure === 'function' ? deps.notifyFailure(...args) : undefined);

let editorGroups: any[] = [];
let splitRoot: any = null;
let focusedGroupId: any = null;
let groupSeq = 0;
let dragTabId: any = null;
let dragTabGroupId: any = null;
let dropZone: any = null;
// 每个标签条一个排序内核实例；renderEditorLayout 重建 DOM 时统一销毁（旧实例挂在脱离节点上会泄漏）。
let tabReorders: Array<{gid: any; handle: DragReorderHandle}> = [];
// 跨分页拖动会话：源条 dragstart 建立，源条 dragend 释放。
// 目标条通过 acceptExternalDrag 拿到 {docId, span}，按指针位置参与落点判定。
let tabDragSession: {docId: any; gid: any; span: number} | null = null;

function disposeTabReorders() {
    for (const entry of tabReorders) entry.handle.destroy();
    tabReorders = [];
    // 视图分段挂在标签条 DOM 上；重建前经暴露的句柄销毁，避免把观察器留在脱离节点上。
    const host = deps.els.tabsHost as HTMLElement | undefined;
    const nodes = host?.querySelectorAll<HTMLElement>('.tb-view-seg');
    for (const node of Array.from(nodes || [])) {
        (node as HTMLElement & { __segmentedControl?: SegmentedControl }).__segmentedControl?.destroy();
    }
    tabDragSession = null;
}

// 组内排序：内核起拖时快照标签几何，drop 只消费记录的意图，不再读被让位动画推开的实时 rect。
// 指针离开标签条进入内容区后 strip 不再收到 dragover，分栏落区由 wireHostDnd 接管。
function mountTabReorder(strip: any, gid: any, g: any) {
    if (!g) return;
    const docIdOf = (rawId: string) => {
        const found = deps.docs.find((doc: any) => String(doc.id) === rawId);
        return found ? found.id : rawId;
    };
    const handle = createDragReorder({
        container: strip,
        itemSelector: '.tab[data-doc-id]',
        axis: 'x',
        // 插入位占位框：拖动标签原位收起，落点显示一个半透明的自身克隆（VS Code 式）
        mode: 'slot',
        onDragStart: (rawId: string) => {
            dragTabId = docIdOf(rawId);
            dragTabGroupId = gid;
            hideSplitMask();
            dropZone = null;
            // 跨分页拖动会话：让其它标签条也参与落点判定（外部拖动模式）
            const srcTab = strip.querySelector('.tab[data-doc-id="' + rawId + '"]') as HTMLElement | null;
            const span = srcTab ? srcTab.getBoundingClientRect().width : 0;
            tabDragSession = {docId: dragTabId, gid, span};
            for (const entry of tabReorders) {
                if (entry.gid !== gid) entry.handle.acceptExternalDrag(String(rawId), span);
            }
        },
        onDragOver: (event: DragEvent) => {
            // 标签条上的拖动只排序：挡住 host 的分栏落区，避免同时闪出分栏遮罩
            event.stopPropagation();
        },
        onDrop: (draggedId: string, targetId: string, before: boolean) => {
            // 内核先收尾再重建标签条：moveTabInGroup → renderTabs 会销毁当前实例
            queueMicrotask(() => moveTabInGroup(gid, docIdOf(draggedId), docIdOf(targetId), before));
        },
        onExternalDrop: (externalId: string, targetId: string, before: boolean) => {
            // 跨分页落点：目标条内核先收尾（releaseExternalDrag），再重建标签条
            queueMicrotask(() => moveTabAcrossGroups(gid, docIdOf(externalId), docIdOf(targetId), before));
        },
        onDragEnd: () => {
            dragTabId = null;
            dragTabGroupId = null;
            hideSplitMask();
            dropZone = null;
            tabDragSession = null;
            for (const entry of tabReorders) entry.handle.releaseExternalDrag();
        },
    });
    tabReorders.push({gid, handle});
}
const SPLIT_MAX_DEPTH = 3;
const SPLIT_MIN_W = 240;
const SPLIT_MIN_H = 180;

// ---- 滚轮平滑滚动域（editor-smooth-scroll.ts）：覆盖 Ace 离散跳行的 mousewheel 处理器 ----
const smoothDeps = Object.create(deps);
smoothDeps.getSettings = () => deps.settings;
smoothDeps.getDocs = () => deps.docs;
const smoothScroll = createEditorSmoothScroll(smoothDeps);
const hookAceSmoothScroll = (...a: Parameters<typeof smoothScroll.hookAce>) => smoothScroll.hookAce(...a);
const unhookAceSmoothScroll = (...a: Parameters<typeof smoothScroll.unhookAce>) => smoothScroll.unhookAce(...a);

// ---- Ace 会话钩子域：applyAceMode / 折叠范围 / 多光标 / python token（editor-ace-hooks.js） ----
// 派生 deps 注入平滑滚动转发箭头（延迟求值）：applyAceMode 在 setMode 换 session 后要重挂滚轮。
const aceDeps = Object.create(deps);
aceDeps.hookAceSmoothScroll = (...a: Parameters<typeof hookAceSmoothScroll>) => hookAceSmoothScroll(...a);
// 插件行内建议（registerInlineSuggestProvider）：把 suggest 包成 Ace 异步 completer 注入补全链。
// 按当前文档现算 ctx（格式 / 路径 / 工作区 / 会话），采纳走宿主补全插入，不造幽灵文本 DOM。
aceDeps.pluginSuggestCompleters = (doc: any) => [createPluginSuggestCompleter(() => ({
    formatId: (doc && doc.format && doc.format.id) || '',
    path: String((doc && doc.path) || ''),
    workspace: String((deps.workspaceFolder || '')),
    sessionId: String((doc && doc.sessionId) || ''),
}))];
const aceHooks = createEditorAceHooks(aceDeps);
const applyAceMode = (...a: Parameters<typeof aceHooks.applyAceMode>) => aceHooks.applyAceMode(...a);
const hookCodeFoldRanges = (...a: Parameters<typeof aceHooks.hookCodeFoldRanges>) => aceHooks.hookCodeFoldRanges(...a);
const hookMultiCursor = (...a: Parameters<typeof aceHooks.hookMultiCursor>) => aceHooks.hookMultiCursor(...a);
const initCodeFoldHover = (...a: Parameters<typeof aceHooks.initCodeFoldHover>) => aceHooks.initCodeFoldHover(...a);

// ---- CSV/TSV 表格视图域（editor-csv-view.js） ----
const csvDeps = Object.create(deps);
csvDeps.markDocDirty = (...a: Parameters<typeof markDocDirty>) => markDocDirty(...a);
csvDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
const csvView = createEditorCsvView(csvDeps);
const createCsvTableView = (...a: Parameters<typeof csvView.createCsvTableView>) => csvView.createCsvTableView(...a);
const renderCsvTableView = (...a: Parameters<typeof csvView.renderCsvTableView>) => csvView.renderCsvTableView(...a);
const tableHistory = (...a: Parameters<typeof csvView.tableHistory>) => csvView.tableHistory(...a);
const showCsvTableView = (...a: Parameters<typeof csvView.showCsvTableView>) => csvView.showCsvTableView(...a);
const flushCsvCellEditor = (...a: Parameters<typeof csvView.flushCsvCellEditor>) => csvView.flushCsvCellEditor(...a);
// 关标签要顺手关掉列统计面板：它挂的是 document 捕获阶段的 keydown 监听，
// 不清会永久残留（闭包持有整个 doc），之后按 Esc 还会被它 stopPropagation 吞掉。
const closeCsvColumnStats = (...a: Parameters<typeof csvView.closeCsvColumnStats>) => csvView.closeCsvColumnStats(...a);
const applyCsvTableZoom = (...a: Parameters<typeof csvView.applyCsvTableZoom>) => csvView.applyCsvTableZoom(...a);
const zoomCsvTable = (...a: Parameters<typeof csvView.zoomCsvTable>) => csvView.zoomCsvTable(...a);
const enterCsvTable = (...a: Parameters<typeof csvView.enterCsvTable>) => csvView.enterCsvTable(...a);
const leaveCsvTable = (...a: Parameters<typeof csvView.leaveCsvTable>) => csvView.leaveCsvTable(...a);

// ---- 分屏与预览视图域（editor-split-preview.js） ----
const spDeps = Object.create(deps);
spDeps.applyAceMode = (...a: Parameters<typeof applyAceMode>) => applyAceMode(...a);
spDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
spDeps.showBanner = (...a: Parameters<typeof showBanner>) => showBanner(...a);
spDeps.syncTabViewTools = (...a: Parameters<typeof syncTabViewTools>) => syncTabViewTools(...a);
spDeps.patchMarkdownPreview = (...a: Parameters<typeof exportMenus.patchMarkdownPreview>) => exportMenus.patchMarkdownPreview(...a);
spDeps.renderMarkdownBlocksHtml = (...a: Parameters<typeof exportMenus.renderMarkdownBlocksHtml>) => exportMenus.renderMarkdownBlocksHtml(...a);
const splitPreview = createEditorSplitPreview(spDeps);
const createMarkdownPreview = (...a: Parameters<typeof splitPreview.createMarkdownPreview>) => splitPreview.createMarkdownPreview(...a);
const renderMarkdownPreview = (...a: Parameters<typeof splitPreview.renderMarkdownPreview>) => splitPreview.renderMarkdownPreview(...a);
const restorePreviewScroll = (...a: Parameters<typeof splitPreview.restorePreviewScroll>) => splitPreview.restorePreviewScroll(...a);
const capturePreviewScroll = (...a: Parameters<typeof splitPreview.capturePreviewScroll>) => splitPreview.capturePreviewScroll(...a);

// 应用页面的 pane 内滚动恢复：内层 .apppage-scroll 的位置由各自视图工厂实时
// 存进 doc（appPageScrollTop），切标签（pane 被 display:none
// 隐藏）与整段重建（pane 被摘除插回）都会让 DOM scrollTop 归零，回来时按 doc 上的值
// 写回。与 Markdown 预览的 previewScrollTop 同一套路、并列互不干扰。
function restorePaneScroll(doc: any) {
    if (!doc || !doc.pane) return;
    const top = Number.isFinite(doc.appPageScrollTop) ? doc.appPageScrollTop
        : null;
    if (top === null) return;
    const scroller = doc.pane.querySelector('.apppage-scroll');
    if (scroller) {
        try { (scroller as HTMLElement).scrollTop = top; } catch (e) { /* 忽略原因：滚动位置恢复是尽力而为，节点已脱离文档时写失败不影响标签页恢复。 */ }
    }
}
const showMarkdownPreview = (...a: Parameters<typeof splitPreview.showMarkdownPreview>) => splitPreview.showMarkdownPreview(...a);
const enterMarkdownPreview = (...a: Parameters<typeof splitPreview.enterMarkdownPreview>) => splitPreview.enterMarkdownPreview(...a);
const leaveMarkdownPreview = (...a: Parameters<typeof splitPreview.leaveMarkdownPreview>) => splitPreview.leaveMarkdownPreview(...a);
const showHtmlPreview = (...a: Parameters<typeof splitPreview.showHtmlPreview>) => splitPreview.showHtmlPreview(...a);
const hideHtmlPreview = (...a: Parameters<typeof splitPreview.hideHtmlPreview>) => splitPreview.hideHtmlPreview(...a);
const enterHtmlPreview = (...a: Parameters<typeof splitPreview.enterHtmlPreview>) => splitPreview.enterHtmlPreview(...a);
const leaveHtmlPreview = (...a: Parameters<typeof splitPreview.leaveHtmlPreview>) => splitPreview.leaveHtmlPreview(...a);
const releaseHtmlPreview = (...a: Parameters<typeof splitPreview.releaseHtmlPreview>) => splitPreview.releaseHtmlPreview(...a);
const mdSyncScrollFromAce = (...a: Parameters<typeof splitPreview.mdSyncScrollFromAce>) => splitPreview.mdSyncScrollFromAce(...a);
const scheduleSplitPreview = (...a: Parameters<typeof splitPreview.scheduleSplitPreview>) => splitPreview.scheduleSplitPreview(...a);
const enterSplitView = (...a: Parameters<typeof splitPreview.enterSplitView>) => splitPreview.enterSplitView(...a);
const exitSplitView = (...a: Parameters<typeof splitPreview.exitSplitView>) => splitPreview.exitSplitView(...a);
const createImageView = (...a: Parameters<typeof splitPreview.createImageView>) => splitPreview.createImageView(...a);
const showImageView = (...a: Parameters<typeof splitPreview.showImageView>) => splitPreview.showImageView(...a);
const enterImageView = (...a: Parameters<typeof splitPreview.enterImageView>) => splitPreview.enterImageView(...a);
const createVideoView = (...a: Parameters<typeof splitPreview.createVideoView>) => splitPreview.createVideoView(...a);
const showVideoView = (...a: Parameters<typeof splitPreview.showVideoView>) => splitPreview.showVideoView(...a);
const hideVideoView = (...a: Parameters<typeof splitPreview.hideVideoView>) => splitPreview.hideVideoView(...a);
const enterVideoView = (...a: Parameters<typeof splitPreview.enterVideoView>) => splitPreview.enterVideoView(...a);
const pauseVideoInDoc = (...a: Parameters<typeof splitPreview.pauseVideoInDoc>) => splitPreview.pauseVideoInDoc(...a);
const releaseVideo = (...a: Parameters<typeof splitPreview.releaseVideo>) => splitPreview.releaseVideo(...a);
const releaseImage = (...a: Parameters<typeof splitPreview.releaseImage>) => splitPreview.releaseImage(...a);
const createAudioView = (...a: Parameters<typeof splitPreview.createAudioView>) => splitPreview.createAudioView(...a);
const showAudioView = (...a: Parameters<typeof splitPreview.showAudioView>) => splitPreview.showAudioView(...a);
const hideAudioView = (...a: Parameters<typeof splitPreview.hideAudioView>) => splitPreview.hideAudioView(...a);
const enterAudioView = (...a: Parameters<typeof splitPreview.enterAudioView>) => splitPreview.enterAudioView(...a);
const pauseAudioInDoc = (...a: Parameters<typeof splitPreview.pauseAudioInDoc>) => splitPreview.pauseAudioInDoc(...a);
const releaseAudio = (...a: Parameters<typeof splitPreview.releaseAudio>) => splitPreview.releaseAudio(...a);

// ---- 文档视图域（editor-document-view.ts）：docx / xlsx / pptx / 压缩包的只读视图 ----
// deps 用显式字面量而不是 Object.create(deps)：deps 契约守卫只认对象字面量实参，
// 走原型链的话键名抄错在 typecheck（checkJs:false）与守卫里都看不见。
const documentView = createEditorDocumentView({
    get backend() { return deps.backend; },
    get file() { return deps.file; },
    get currentMode() { return deps.currentMode; },
    set currentMode(v: string) { deps.currentMode = v; },
    flash: (msg: string, isError?: boolean) => deps.flash(msg, isError),
    updateStatus: () => updateStatus(),
    updateSearchState: () => deps.updateSearchState(),
    showBanner: (doc: any, error: any) => showBanner(doc, error),
    switchMode: (mode: string) => deps.switchMode(mode),
});
const createDocumentView = (...a: Parameters<typeof documentView.createDocumentView>) => documentView.createDocumentView(...a);
const showDocumentView = (...a: Parameters<typeof documentView.showDocumentView>) => documentView.showDocumentView(...a);
const hideDocumentView = (...a: Parameters<typeof documentView.hideDocumentView>) => documentView.hideDocumentView(...a);
const enterDocumentView = (...a: Parameters<typeof documentView.enterDocumentView>) => documentView.enterDocumentView(...a);
const releaseDocument = (...a: Parameters<typeof documentView.releaseDocument>) => documentView.releaseDocument(...a);

// ---- PDF 视图域（editor-pdf-view.ts）：pdf.js 懒加载 + canvas 渲染 ----
const pdfView = createEditorPdfView({
    get backend() { return deps.backend; },
    get file() { return deps.file; },
    get currentMode() { return deps.currentMode; },
    set currentMode(v: string) { deps.currentMode = v; },
    flash: (msg: string, isError?: boolean) => deps.flash(msg, isError),
    updateStatus: () => updateStatus(),
    updateSearchState: () => deps.updateSearchState(),
    showBanner: (doc: any, error: any) => showBanner(doc, error),
    switchMode: (mode: string) => deps.switchMode(mode),
});
const createPdfView = (...a: Parameters<typeof pdfView.createPdfView>) => pdfView.createPdfView(...a);
const showPdfView = (...a: Parameters<typeof pdfView.showPdfView>) => pdfView.showPdfView(...a);
const hidePdfView = (...a: Parameters<typeof pdfView.hidePdfView>) => pdfView.hidePdfView(...a);
const enterPdfView = (...a: Parameters<typeof pdfView.enterPdfView>) => pdfView.enterPdfView(...a);
const releasePdf = (...a: Parameters<typeof pdfView.releasePdf>) => pdfView.releasePdf(...a);

// ---- 3D 视图域（editor-model-view.ts）：three.js 懒加载 + 自研 STL/OBJ 解析 ----
const modelView = createEditorModelView({
    get backend() { return deps.backend; },
    get file() { return deps.file; },
    get currentMode() { return deps.currentMode; },
    set currentMode(v: string) { deps.currentMode = v; },
    flash: (msg: string, isError?: boolean) => deps.flash(msg, isError),
    updateStatus: () => updateStatus(),
    updateSearchState: () => deps.updateSearchState(),
    showBanner: (doc: any, error: any) => showBanner(doc, error),
    switchMode: (mode: string) => deps.switchMode(mode),
});
const createModelView = (...a: Parameters<typeof modelView.createModelView>) => modelView.createModelView(...a);
const showModelView = (...a: Parameters<typeof modelView.showModelView>) => modelView.showModelView(...a);
const hideModelView = (...a: Parameters<typeof modelView.hideModelView>) => modelView.hideModelView(...a);
const enterModelView = (...a: Parameters<typeof modelView.enterModelView>) => modelView.enterModelView(...a);
const releaseModel = (...a: Parameters<typeof modelView.releaseModel>) => modelView.releaseModel(...a);
// 切标签时释放/重建 WebGL 上下文：面板只是被隐藏，浏览器对活动上下文有上限。
const pauseModelInDoc = (...a: Parameters<typeof modelView.pauseModelInDoc>) => modelView.pauseModelInDoc(...a);
const resumeModelInDoc = (...a: Parameters<typeof modelView.resumeModelInDoc>) => modelView.resumeModelInDoc(...a);
const applyImageZoom = (...a: Parameters<typeof splitPreview.applyImageZoom>) => splitPreview.applyImageZoom(...a);
const zoomImageBy = (...a: Parameters<typeof splitPreview.zoomImageBy>) => splitPreview.zoomImageBy(...a);
const enterSvgRender = (...a: Parameters<typeof splitPreview.enterSvgRender>) => splitPreview.enterSvgRender(...a);
const hideSvgRender = (...a: Parameters<typeof splitPreview.hideSvgRender>) => splitPreview.hideSvgRender(...a);
const zoomSvgRenderBy = (...a: Parameters<typeof splitPreview.zoomSvgRenderBy>) => splitPreview.zoomSvgRenderBy(...a);
const enterBinaryView = (...a: Parameters<typeof splitPreview.enterBinaryView>) => splitPreview.enterBinaryView(...a);
const enterTextView = (...a: Parameters<typeof splitPreview.enterTextView>) => splitPreview.enterTextView(...a);

// ---- 插件自定义视图域（editor-plugin-view.ts） ----
// 覆盖层形态：底层编辑器照常持有内容，切走 destroy、切回重新 mount。
const pvDeps = Object.create(deps);
pvDeps.hideImageView = (...a: Parameters<typeof splitPreview.hideImageView>) => splitPreview.hideImageView(...a);
pvDeps.hideVideoView = (...a: Parameters<typeof splitPreview.hideVideoView>) => splitPreview.hideVideoView(...a);
pvDeps.hideAudioView = (...a: Parameters<typeof splitPreview.hideAudioView>) => splitPreview.hideAudioView(...a);
pvDeps.applyAceMode = (...a: Parameters<typeof applyAceMode>) => applyAceMode(...a);
pvDeps.showBanner = (...a: Parameters<typeof showBanner>) => showBanner(...a);
pvDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
pvDeps.markDocDirty = (...a: Parameters<typeof markDocDirty>) => markDocDirty(...a);
const pluginView = createEditorPluginView(pvDeps);
const enterPluginView = (...a: Parameters<typeof pluginView.enterPluginView>) => pluginView.enterPluginView(...a);
const showPluginView = (...a: Parameters<typeof pluginView.showPluginView>) => pluginView.showPluginView(...a);
const hidePluginView = (...a: Parameters<typeof pluginView.hidePluginView>) => pluginView.hidePluginView(...a);
const disposePluginView = (...a: Parameters<typeof pluginView.disposePluginView>) => pluginView.disposePluginView(...a);

// ---- 浏览器标签域（editor-browser-tab.js） ----
const browserTabDeps = Object.create(deps);
browserTabDeps.renderTabs = (...a: Parameters<typeof renderTabs>) => renderTabs(...a);
browserTabDeps.setFilename = (...a: Parameters<typeof setFilename>) => setFilename(...a);
const browserTab = createEditorBrowserTab(browserTabDeps);
const createBrowserView = (...a: Parameters<typeof browserTab.createBrowserView>) => browserTab.createBrowserView(...a);
const syncBrowserTab = (...a: Parameters<typeof browserTab.syncBrowserTab>) => browserTab.syncBrowserTab(...a);
const syncAllBrowserTabs = (...a: Parameters<typeof browserTab.syncAllBrowserTabs>) => browserTab.syncAllBrowserTabs(...a);

// 虚拟标签页类型 → 视图工厂（键是 core/tab-kinds.js 的 kind）。
// 工厂本体留在各域（binary 在 bridge、浏览器在 editor-browser-tab），本表只做分派；
// 用箭头函数而不是直接引用，保持 deps 的 getter 惰性（域实例在本模块之后才创建）。
const VIRTUAL_TAB_VIEWS = {
    browser: (doc: any) => createBrowserView(doc),
    memo: (doc: any) => deps.createMemoView(doc),
    terminal: (doc: any) => deps.createBgTermView(doc),
    'agent': (doc: any) => deps.createAgentView(doc),
    team: (doc: any) => deps.createAgentTeamView(doc),
    sidechat: (doc: any) => deps.createSideChatView(doc),
    composerExpand: (doc: any) => deps.createComposerExpandView(doc),
    groupmember: (doc: any) => deps.createGroupMemberView(doc),
    // 应用页面（使用统计 / 定时任务 …）：一个类型装 N 个功能页，按 doc.appPage 分派在工厂内部
    apppage: (doc: any) => deps.createAppPageView(doc),
    // AI 回答里 ```model 围栏的「预览」：只读 3D 视图（可旋转缩放），正文在 doc.modelText
    modelPreview: (doc: any) => modelView.createModelPreviewDoc(doc, deps.els.tabsHost),
    // 桌面控制（每会话一个标签页）：段列表 + 操作流水，正文在 ai/desktop/ai-desktop-ops-view.ts
    desktopOps: (doc: any) => deps.createDesktopOpsView(doc),
    // 截图（屏幕截图「在应用内打开」，每张图一个）：视图在 bridge/views/bridge-capture-image-view.ts
    captureImage: (doc: any) => deps.createCaptureImageView(doc),
    dlmapStudio: (doc: any) => mountDlmapStudio(doc,deps,requestCloseDoc),
    // 数据库（侧栏会话树打开，方案 §11.8）：数据表 / 查询控制台 / Redis 键查看器三个标签类型，
    // 分派都在 main.js 注入的同一工厂内部（按 doc.dbTableSpec / doc.dbConsoleSpec / doc.dbRedisKeySpec）
    dbTable: (doc: any) => deps.createDbTabView(doc),
    dbConsole: (doc: any) => deps.createDbTabView(doc),
    dbRedisKey: (doc: any) => deps.createDbTabView(doc),
};
const updateBrowserTitle = (...a: Parameters<typeof browserTab.updateBrowserTitle>) => browserTab.updateBrowserTitle(...a);
const setBrowserViewport = (...a: Parameters<typeof browserTab.setBrowserViewport>) => browserTab.setBrowserViewport(...a);
const browserViewportLabel = (...a: Parameters<typeof browserTab.browserViewportLabel>) => browserTab.browserViewportLabel(...a);

// ---- SQL 查询视图域（editor-sql-view.js） ----
const sqlDeps = Object.create(deps);
sqlDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
sqlDeps.exitSplitView = (...a: Parameters<typeof exitSplitView>) => exitSplitView(...a);
const sqlView = createEditorSqlView(sqlDeps);
const disposeSqlDoc = (...a: Parameters<typeof sqlView.disposeSqlDoc>) => sqlView.disposeSqlDoc(...a);
const closeSqlView = (...a: Parameters<typeof sqlView.closeSqlView>) => sqlView.closeSqlView(...a);
const enterSqlView = (...a: Parameters<typeof sqlView.enterSqlView>) => sqlView.enterSqlView(...a);

// ---- 文档周边杂项域（editor-doc-extras.js） ----
const extrasDeps = Object.create(deps);
extrasDeps.groupDocs = (...a: Parameters<typeof groupDocs>) => groupDocs(...a);
extrasDeps.groupOfDoc = (...a: Parameters<typeof groupOfDoc>) => groupOfDoc(...a);
extrasDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
extrasDeps.closeDocsWithConfirm = (...a: Parameters<typeof closeDocsWithConfirm>) => closeDocsWithConfirm(...a);
extrasDeps.requestCloseDoc = (...a: Parameters<typeof requestCloseDoc>) => requestCloseDoc(...a);
extrasDeps.showPathInFolder = (...a: Parameters<typeof showPathInFolder>) => showPathInFolder(...a);
extrasDeps.reopenClosedTab = (...a: Parameters<typeof reopenClosedTab>) => reopenClosedTab(...a);
extrasDeps.renderMarkdownPreview = (...a: Parameters<typeof renderMarkdownPreview>) => renderMarkdownPreview(...a);
extrasDeps.syncTabViewTools = (...a: Parameters<typeof syncTabViewTools>) => syncTabViewTools(...a);
const docExtras = createEditorDocExtras(extrasDeps);
const hideBanner = (...a: Parameters<typeof docExtras.hideBanner>) => docExtras.hideBanner(...a);
const dismissBanner = (...a: Parameters<typeof docExtras.dismissBanner>) => docExtras.dismissBanner(...a);
const showBanner = (...a: Parameters<typeof docExtras.showBanner>) => docExtras.showBanner(...a);
const humanizeCounts = (...a: Parameters<typeof docExtras.humanizeCounts>) => docExtras.humanizeCounts(...a);
const renderBookmarks = (...a: Parameters<typeof docExtras.renderBookmarks>) => docExtras.renderBookmarks(...a);
const toggleBookmark = (...a: Parameters<typeof docExtras.toggleBookmark>) => docExtras.toggleBookmark(...a);
const jumpBookmark = (...a: Parameters<typeof docExtras.jumpBookmark>) => docExtras.jumpBookmark(...a);
const addBookmarkAt = (...a: Parameters<typeof docExtras.addBookmarkAt>) => docExtras.addBookmarkAt(...a);
const removeBookmarkAt = (...a: Parameters<typeof docExtras.removeBookmarkAt>) => docExtras.removeBookmarkAt(...a);
const clearDocBookmarks = (...a: Parameters<typeof docExtras.clearDocBookmarks>) => docExtras.clearDocBookmarks(...a);
const applyPendingDocView = (...a: Parameters<typeof docExtras.applyPendingDocView>) => docExtras.applyPendingDocView(...a);
const captureDocView = (...a: Parameters<typeof docExtras.captureDocView>) => docExtras.captureDocView(...a);
const applyDocView = (...a: Parameters<typeof docExtras.applyDocView>) => docExtras.applyDocView(...a);
const rememberDocView = (...a: Parameters<typeof docExtras.rememberDocView>) => docExtras.rememberDocView(...a);
const scheduleGitGutter = (...a: Parameters<typeof docExtras.scheduleGitGutter>) => docExtras.scheduleGitGutter(...a);
const expandAllWithGuard = (...a: Parameters<typeof docExtras.expandAllWithGuard>) => docExtras.expandAllWithGuard(...a);
const setupTreeContextMenu = (...a: Parameters<typeof docExtras.setupTreeContextMenu>) => docExtras.setupTreeContextMenu(...a);

// ---- Markdown 块渲染与导出菜单域（editor-export-menus.ts） ----
const menusDeps = Object.create(deps);
menusDeps.renderMarkdownPreview = (...a: Parameters<typeof renderMarkdownPreview>) => renderMarkdownPreview(...a);
menusDeps.updateStatus = (...a: Parameters<typeof updateStatus>) => updateStatus(...a);
menusDeps.closeDocsWithConfirm = (...a: Parameters<typeof closeDocsWithConfirm>) => closeDocsWithConfirm(...a);
menusDeps.requestCloseDoc = (...a: Parameters<typeof requestCloseDoc>) => requestCloseDoc(...a);
menusDeps.showPathInFolder = (...a: Parameters<typeof showPathInFolder>) => showPathInFolder(...a);
menusDeps.openWithDefaultApp = (...a: Parameters<typeof openWithDefaultApp>) => openWithDefaultApp(...a);
menusDeps.reopenClosedTab = (...a: Parameters<typeof reopenClosedTab>) => reopenClosedTab(...a);
menusDeps.groupDocs = (...a: Parameters<typeof groupDocs>) => groupDocs(...a);
menusDeps.groupOfDoc = (...a: Parameters<typeof groupOfDoc>) => groupOfDoc(...a);
// 分栏合回入口：把分组状态与移动/合并函数转给菜单域（getter 活引用，不拍快照）
menusDeps.editorGroups = () => editorGroups;
menusDeps.moveDocToGroup = (...a: Parameters<typeof moveDocToGroup>) => moveDocToGroup(...a);
menusDeps.mergeEditorGroup = (...a: Parameters<typeof mergeEditorGroup>) => mergeEditorGroup(...a);
// 图片信息开关（editor-split-preview.js）：图片右键菜单「图片信息」与工具条开关同一入口
menusDeps.toggleImageInfo = (...a: Parameters<typeof splitPreview.toggleImageInfo>) => splitPreview.toggleImageInfo(...a);
const exportMenus = createEditorExportMenus(menusDeps);
const showSvgMenu = (...a: Parameters<typeof exportMenus.showSvgMenu>) => exportMenus.showSvgMenu(...a);
const showImageMenu = (...a: Parameters<typeof exportMenus.showImageMenu>) => exportMenus.showImageMenu(...a);
const toggleImageInfo = (...a: Parameters<typeof splitPreview.toggleImageInfo>) => splitPreview.toggleImageInfo(...a);
const showMdPreviewMenu = (...a: Parameters<typeof exportMenus.showMdPreviewMenu>) => exportMenus.showMdPreviewMenu(...a);
const showTabMenu = (...a: Parameters<typeof exportMenus.showTabMenu>) => exportMenus.showTabMenu(...a);

function nextGroupId() { return 'g' + (++groupSeq); }
function groupById(gid: any) { return editorGroups.find((g: any) => g.id === gid) || null; }
function groupOfDoc(docId: any) { return editorGroups.find((g: any) => g.docIds.includes(docId)) || null; }
function focusedGroup() { return groupById(focusedGroupId) || editorGroups[0] || null; }
function createGroup(docIds?: any) {
    const g = { id: nextGroupId(), docIds: docIds || [], activeId: (docIds && docIds.length ? docIds[0] : null) };
    editorGroups.push(g);
    if (!focusedGroupId) focusedGroupId = g.id;
    return g;
}
// 新开文件归入当前聚焦组（多开时只 activate 最后一个，其余仍需可见）
const sideTabs = createSideTabState((id:string)=>{
    const doc = deps.docs.find((d:any)=>d.sideChat===id);
    if (doc) closeDocNow(doc,false);
});
const hiddenSides = sideTabs.hidden;
function addDocToFocusedGroup(doc: any) {
    if (!doc) return null;
    if (doc.sideChatMeta?.ownerId) sideTabs.bind(deps.aiPanel,syncSideTabs);
    const g = focusedGroup() || createGroup();
    if (!g.docIds.includes(doc.id)) g.docIds.push(doc.id);
    return g;
}
function groupDepth(gid: any) { return splitRoot ? leafDepth(splitRoot, gid, 0) : 0; }
function collapseTree(node: any): any {
    if (typeof node === 'string') return groupById(node) ? node : null;
    const a: any = collapseTree(node.a);
    const b: any = collapseTree(node.b);
    if (a === null) return b;
    if (b === null) return a;
    return { dir: node.dir, ratio: node.ratio, a, b };
}
function removeGroupIfEmpty(gid: any) {
    if (!gid) return;
    const idx = editorGroups.findIndex((g: any) => g.id === gid);
    if (idx < 0) return;
    if (editorGroups[idx].docIds.length) return;
    editorGroups.splice(idx, 1);
    if (splitRoot) splitRoot = collapseTree(splitRoot);
    if (focusedGroupId === gid || !groupById(focusedGroupId)) {
        const fg = focusedGroup();
        focusedGroupId = fg ? fg.id : null;
    }
}
function moveTabInGroup(gid: any, srcId: any, targetId: any, before: any) {
    const g = groupById(gid);
    if (!g) return;
    const si = g.docIds.indexOf(srcId);
    const ti = g.docIds.indexOf(targetId);
    if (si < 0 || ti < 0 || srcId === targetId) return;
    g.docIds.splice(si, 1);
    const idx = g.docIds.indexOf(targetId);
    g.docIds.splice(before ? idx : idx + 1, 0, srcId);
    renderTabs();
}

// 跨分页拖动：把 srcId 从源组移到 destGid，按 targetId 前/后精确插入。
// 源组若只剩这一个标签，removeGroupIfEmpty 会移除空组并让 splitRoot 收拢（分页栏关闭）。
// 焦点与激活跟随被拖标签（与 moveDocToGroup 一致）。
function moveTabAcrossGroups(destGid: any, srcId: any, targetId: any, before: any) {
    const doc = deps.docs.find((d: any) => d && d.id === srcId);
    if (!doc) return;
    const src = groupOfDoc(srcId);
    const dest = groupById(destGid);
    if (!src || !dest || src.id === dest.id) return;
    src.docIds = src.docIds.filter((id: any) => id !== srcId);
    if (src.activeId === srcId) src.activeId = src.docIds[0] || null;
    // 唯一标签被拖走：源分页栏直接关闭（空组移除 + splitRoot 收拢）
    removeGroupIfEmpty(src.id);
    const ti = dest.docIds.indexOf(targetId);
    dest.docIds.splice(ti < 0 ? dest.docIds.length : (before ? ti : ti + 1), 0, srcId);
    dest.activeId = srcId;
    focusedGroupId = dest.id;
    renderTabs();
    activateDoc(doc);
}

// ---- app_control 分组动作（完整分组操作）：返回 {ok, ...} 或 {ok:false, error} ----


function groupSnapshot() {
    const focused = focusedGroup();
    const focusedId = focused ? focused.id : '';
    return editorGroups.map((g: any, index: any) => ({
        index,
        id: g.id,
        focused: g.id === focusedId,
        active: (docInfoOf(g.activeId) || {}).name || '',
        docs: g.docIds.map(docInfoOf).filter(Boolean),
    }));
}

function resolveGroupRef(ref: any) {
    if (typeof ref === 'number' || (typeof ref === 'string' && /^\d+$/.test(ref.trim()))) {
        const index = Number(ref);
        const group = editorGroups[index];
        return group ? {group, index} : null;
    }
    const id = String(ref == null ? '' : ref).trim();
    const index = editorGroups.findIndex((g: any) => g.id === id);
    return index >= 0 ? {group: editorGroups[index], index} : null;
}

function focusEditorGroup(ref: any) {
    const hit = resolveGroupRef(ref);
    if (!hit) return {ok: false, error: '找不到编辑器分组：' + String(ref)};
    focusGroupById(hit.group.id);
    return {ok: true, index: hit.index, id: hit.group.id};
}

function moveDocToGroup(docId: any, ref: any) {
    const doc = deps.docs.find((item: any) => item && item.id === docId);
    if (!doc) return {ok: false, error: '找不到标签：' + String(docId)};
    const hit = resolveGroupRef(ref);
    if (!hit) return {ok: false, error: '找不到编辑器分组：' + String(ref)};
    const src = groupOfDoc(doc.id);
    if (!src) return {ok: false, error: '标签不在任何编辑器分组'};
    if (src.id === hit.group.id) return {ok: false, error: '标签已在该分组'};
    src.docIds = src.docIds.filter((id: any) => id !== doc.id);
    if (src.activeId === doc.id) src.activeId = src.docIds[0] || null;
    removeGroupIfEmpty(src.id);
    hit.group.docIds.push(doc.id);
    hit.group.activeId = doc.id;
    focusedGroupId = hit.group.id;
    renderTabs();
    activateDoc(doc);
    // 源组若被 removeGroupIfEmpty 摘掉且排在目标组前面，hit.index 已过期——按 id 重算。
    return {ok: true, group: {index: editorGroups.findIndex((g: any) => g.id === hit.group.id), id: hit.group.id}};
}

// 把标签拆到同组旁边的新分组（与拖拽到边缘同一条 performDrop 通路）。
function splitDocToGroup(docId: any, zone: any) {
    const side = ['left', 'right', 'top', 'bottom'].includes(zone) ? zone : 'right';
    const src = groupOfDoc(docId);
    if (!src) return {ok: false, error: '找不到标签所在的编辑器分组'};
    if (src.docIds.length <= 1) {
        return {ok: false, error: '该分组只有这一个标签：拆分会留下空分组；请先在同一分组保留另一个标签，或用 split_open 并排打开两个文件'};
    }
    performDrop({gid: src.id, zone: side}, docId);
    const group = groupOfDoc(docId);
    return {
        ok: !!(group && editorGroups.length > 1),
        group: group ? {id: group.id, index: editorGroups.findIndex((item: any) => item.id === group.id)} : null,
        side,
    };
}

function mergeEditorGroup(ref: any, intoRef: any) {
    const hit = resolveGroupRef(ref == null ? focusedGroupId : ref);
    if (!hit) return {ok: false, error: '找不到要解散的分组：' + String(ref)};
    const src = hit.group;
    let target: any = null;
    if (intoRef != null && intoRef !== '') {
        const into = resolveGroupRef(intoRef);
        if (!into) return {ok: false, error: '找不到目标分组：' + String(intoRef)};
        target = into.group;
    } else {
        target = editorGroups.find((g: any) => g.id !== src.id) || null;
    }
    if (!target) return {ok: false, error: '至少要保留一个编辑器分组'};
    if (target.id === src.id) return {ok: false, error: '源分组与目标分组相同'};
    for (const id of src.docIds) {
        if (!target.docIds.includes(id)) target.docIds.push(id);
    }
    if (!target.activeId || !target.docIds.includes(target.activeId)) {
        target.activeId = (src.activeId && target.docIds.includes(src.activeId)) ? src.activeId : (target.docIds[0] || null);
    }
    src.docIds = [];
    src.activeId = null;
    focusedGroupId = target.id;
    removeGroupIfEmpty(src.id);
    renderTabs();
    const activeDoc = deps.docs.find((d: any) => d.id === target.activeId);
    if (activeDoc) activateDoc(activeDoc);
    return {ok: true, group: {id: target.id, index: editorGroups.findIndex((g: any) => g.id === target.id)}};
}

function renderTabs() { renderEditorLayout(); }

function renderEditorLayout() {
    externalDocs.syncDirectories();
    deps.syncRunButtonState();
    // 提示条先移出布局区，避免被整体清空
    if (deps.els.banner && deps.els.banner.parentElement === deps.els.tabsHost) deps.els.layerHost.appendChild(deps.els.banner);
    // 整段重建会把标签条横向滚动位置清零，先按组记下来，重建完原样恢复。
    // 否则重绘会把用户
    // 手动滚到一半的标签条弹回激活标签的定位点，标签多时表现为「怎么都滚不到末尾」。
    const prevStripScroll = new Map();
    for (const stripEl of deps.els.tabsHost.querySelectorAll('.egroup[data-gid] > .etabs')) {
        prevStripScroll.set(stripEl.parentElement.dataset.gid, stripEl.scrollLeft);
    }
    // 记录焦点：整段 textContent='' 再插回会把子树内的焦点丢掉（Ace 的隐藏 textarea 失焦），
    // 重建后若焦点所属 pane 仍是激活则恢复（见函数末尾）。
    const prevActive = document.activeElement as HTMLElement | null;
    const prevActivePane = prevActive && prevActive.closest ? prevActive.closest('.jsoneditor-pane') : null;
    const hadFocusInEditor = !!(prevActive && deps.els.tabsHost.contains(prevActive));
    // 补全弹层重建存活：重建会让 completer 的 blur-detach 把开着弹层关掉（blur 瞬间不可拦，
    // bundle showPopup 每次重挂监听），重建前记录、焦点归还后重开（editor-completion.js）
    const rebuildAce = prevActivePane && deps.docs
        ? ((deps.docs.find((d: any) => d.pane === prevActivePane) || {}).editor || {}).aceEditor || null
        : null;
    const completionWasOpen = rebuildAce ? beforeEditorRebuild(rebuildAce) : false;
    // 预览滚动位置存进 doc：整段重建会把 pane 摘除插回、DOM scrollTop 归零。
    // 只对活动 doc capture——非活动 doc 的 pane 隐藏，DOM scrollTop 已归零，读了会覆盖持久值。
    if (deps.file) capturePreviewScroll(deps.file);
    // 每个分栏的逻辑图都有独立的画布和详情滚动位置，摘除子树前保留。
    for (const d of deps.docs) d.mapDetach?.();
    disposeTabReorders();
    deps.els.tabsHost.textContent = '';
    const root = splitRoot || (focusedGroupId || (editorGroups[0] && editorGroups[0].id));
    if (!root || !editorGroups.length) return;
    buildSplitNode(deps.els.tabsHost, root);
    deps.scheduleSessionSave();
    for (const g of editorGroups) {
        const host = deps.els.tabsHost.querySelector('.egroup[data-gid="' + g.id + '"] .ehost');
        if (!host) continue;
        const list = groupDocs(g);
        for (const d of list) {
            if (d.pane && d.pane.parentElement !== host) host.appendChild(d.pane);
        }
        const active = list.find((d: any) => d.id === g.activeId) || list[0];
        if (active) g.activeId = active.id;
        for (const d of list) {
            if (d.pane) d.pane.classList.toggle('active', d.id === g.activeId);
        }
        active?.mapReattach?.();
    }
    // 提示条：放在聚焦分栏的标签条下方
    const fgWrap = deps.els.tabsHost.querySelector('.egroup[data-gid="' + (focusedGroupId || (editorGroups[0] && editorGroups[0].id) || '') + '"]');
    if (fgWrap) {
        const fgHost = fgWrap.querySelector('.ehost');
        if (fgHost && deps.els.banner.parentElement !== fgWrap) fgWrap.insertBefore(deps.els.banner, fgHost);
    }
    // 全局 file 对齐聚焦组（直接更新 chrome，绝不递归回 renderTabs）
    // 只对齐视图已建出来（doc.pane 存在）的文档：空内容区下后台建的浏览器标签没有 pane，
    // 在这里被记成活动文档会导致状态「有活动文件」但内容区仍停在欢迎页。
    if (!deps.file || !groupOfDoc(deps.file.id)) {
        const fg = focusedGroup();
        const fd = fg ? deps.docs.find((d: any) => d.id === fg.activeId) : null;
        if (fd && fd.pane) {
            deps.file = fd;
            deps.editor = fd.editor || null;
            deps.dirty = !!fd.dirty;
            // file 对齐到新活动 doc 时必须同步 currentMode，否则残留上一个 doc 的
            // 视图模式（browser doc 关闭后状态栏/工具条会卡在「网页视图」）
            deps.currentMode = deps.normalizeLegacySqlMode(fd);
        }
    }
    if (deps.file) {
        setFilename(deps.file.name, deps.file.path);
        renderBreadcrumb(deps.file.path);
        showBanner(deps.file, deps.file.parseError);
        deps.updateWindowTitle();
        updateStatus();
        deps.updateSearchState();
    }
    // 重建完成：先恢复各组标签条的横滚位置（超出新上限由浏览器自动收敛）；
    // 只有首次构建（此前不存在该组的标签条）才做激活标签定位——已有位置就尊重它，
    // 切换标签时的定位由 activateDoc 显式补发，别把用户手动滚出的位置拽回去。
    const freshGids = new Set();
    for (const wrap of deps.els.tabsHost.querySelectorAll('.egroup[data-gid]')) {
        const stripEl = wrap.querySelector(':scope > .etabs');
        if (!stripEl) continue;
        const prev = prevStripScroll.get(wrap.dataset.gid);
        if (prev === undefined) freshGids.add(wrap.dataset.gid);
        else stripEl.scrollLeft = prev;
    }
    if (freshGids.size) scheduleRevealActiveTabs(freshGids);
    // 恢复焦点：重建前焦点在编辑器内、且所属 pane 重建后仍是激活文档时，把它还回去。
    // 标签切换移走旧 pane 时，焦点留给新标签。
    if (hadFocusInEditor && prevActivePane) {
        const activePane = deps.els.tabsHost.querySelector('.jsoneditor-pane.active');
        if (activePane && activePane.contains(prevActivePane)) {
            // 按焦点 pane 反查文档，不依赖 deps.file 当前值（多分栏下焦点组可能不是 file 组）
            const doc = deps.docs.find((d: any) => d.pane === prevActivePane);
            const ed = doc && doc.editor;
            if (ed && ed.aceEditor) {
                try { ed.aceEditor.focus(); } catch (e) {}
            } else if (prevActive && prevActive.isConnected && typeof prevActive.focus === 'function') {
                try { prevActive.focus(); } catch (e) {}
            }
        }
    }
    // 补全弹层重开：重建前开着、且焦点已归还本编辑器时重开一次（blur-detach 的存活补丁）
    if (rebuildAce) reopenCompletionAfterRebuild(rebuildAce, completionWasOpen);
    // 预览滚动恢复：整段重建后 DOM scrollTop 已归零，用 doc 上存的值还回去。
    // 分屏时 restorePreviewScroll 走 mdSyncScrollFromAce（以 Ace 滚动为真源对齐）。
    if (deps.file) restorePreviewScroll(deps.file);
    // 应用页面同理：位置由视图工厂实时存进 doc，重建后写回内层 .apppage-scroll。
    if (deps.file) restorePaneScroll(deps.file);
}

function buildSplitNode(parent: any, node: any) {
    if (typeof node === 'string') { buildGroup(parent, node); return; }
    const wrap = document.createElement('div');
    wrap.className = 'esplit esplit-' + node.dir;
    const a = document.createElement('div');
    a.className = 'esplit-child';
    a.style.flexBasis = (node.ratio * 100) + '%';
    buildSplitNode(a, node.a);
    const b = document.createElement('div');
    b.className = 'esplit-child';
    buildSplitNode(b, node.b);
    wrap.append(a, makeSplitDivider(node), b);
    parent.appendChild(wrap);
}


function buildGroup(parent: any, gid: any) {
    const g = groupById(gid);
    const wrap = document.createElement('div');
    wrap.className = 'egroup';
    wrap.dataset.gid = gid;
    const strip = document.createElement('div');
    strip.className = 'etabs';
    const single = editorGroups.length === 1 && !splitRoot;
    const hide = !g || !g.docIds.length || (deps.settings.openMode === 'window' && g.docIds.length === 1 && single);
    if (hide) strip.classList.add('hidden');
    const host = document.createElement('div');
    host.className = 'ehost';
    // 新标签淡入：标签条整段重建，光靠 CSS 的常驻 animation 会让每次切标签都全体重播，
    // 故在分组对象上记下上次的 docId，只给集合里没有的那颗挂 .tab-enter（样式见 app.css 的 .tab.tab-enter）。
    // 状态挂分组而不是宿主模块顶层（R5 守卫），且不进 groupSnapshot()，随分组解散一起消失。
    // 首次渲染（prevIds 为 undefined）不标记：启动阶段整窗都在出现，再让标签淡入只是噪声。
    const prevIds = g ? g.lastTabIds : null;
    const nowIds = new Set<string>();
    if (g) for (const d of groupDocs(g)) {
        const el = buildGroupTab(g, d, strip);
        const id = String(d.id);
        nowIds.add(id);
        if (prevIds && !prevIds.has(id)) el.classList.add('tab-enter');
        strip.appendChild(el);
    }
    if (g) g.lastTabIds = nowIds;
    mountTabReorder(strip, gid, g);
    wrap.append(strip, host);
    wireHostDnd(host, gid);
    host.addEventListener('mousedown', () => {
        if (focusedGroupId !== gid) focusGroupById(gid);
    });
    parent.appendChild(wrap);
    // 标签条右侧工具区（视图切换 + 标签页操作），每个分栏组独立一份
    if (!hide) {
        const tools = buildGroupTools(gid);
        if (tools) {
            wrap.appendChild(tools);
            syncTabSpacer(wrap);
        }
    }
}


// 编辑区从收起态展开后调用：收起期间重建过的组 spacer 全是 0（工具区宽度量不到），
// 展开后逐组重量；只有 spacer 确实被修正的组才补发激活标签定位——收起期间打开的标签
// 当时 reveal 不了（scrollWidth 与 clientWidth 都是 0，revealActiveTabs 直接跳过），
// 展开后要把它滚出工具区的覆盖范围。纯开合循环（无重建）spacer 不变，不定位，
// 别把用户手动滚出的标签条位置拽回激活标签。
function refreshTabStripSpacers() {
    let changed = false;
    for (const wrap of deps.els.tabsHost.querySelectorAll('.egroup[data-gid]')) {
        if (syncTabSpacer(wrap)) changed = true;
    }
    if (changed) scheduleRevealActiveTabs();
}

// 视图模式图标：局部键 → 注册表键（14 网格散落 SVG 已按 16 网格重画收编 core/icons.js，
// 尺寸由 .tb-view svg 的 CSS 规则统一 14px；sql/code/text/preview/image 与 database/code/
// doc/image 同形复用，不另立键）
// 注意：本表是遗留副本，实际生效的一份在 engine/editor-util.ts:26（viewIconFor 读那张）。
const VIEW_ICONS = {
    tree: 'view-tree',
    table: 'view-table',
    sql: 'database',
    code: 'code',
    text: 'doc',
    preview: 'image',
    image: 'image',
    binary: 'view-binary',
    video: 'view-video',
    audio: 'view-audio',
    document: 'doc',
    pdf: 'view-pdf',
    model: 'view-3d',
    render: 'view-render',
    patch: 'view-patch',
    split: 'view-split',
};



function buildGroupTools(gid: any) {
    const g = groupById(gid);
    if (!g || !g.docIds.length) return null;
    const doc = deps.docs.find((d: any) => d.id === g.activeId) || groupDocs(g)[0];
    if (!doc) return null;
    const tools = document.createElement('div');
    tools.className = 'tb-tools';
    const activeMode = doc.splitActive ? 'split' : doc.mode;
    const viewItems = deps.viewOptionsFor(doc.format, doc, { toolbar: true })
        .filter(([mode]: any) => mode !== 'sql' && !viewDisabledFor(doc, mode))
        .map(([mode, label]: any) => ({
            value: mode,
            label,
            icon: (item: any) => {
                const icon = document.createElement('span');
                icon.innerHTML = viewIconFor(item.value);
                return icon;
            },
            title: label,
            ariaLabel: label,
            className: 'tb-view',
            dataset: {mode},
        }));
    const viewControl = createSegmentedControl(viewItems, {
        value: activeMode,
        ariaLabel: '文档视图',
        allowEmpty: true,
        size: 'sm',
        iconOnly: true,
        className: 'tb-view-seg',
        expose: true,
        onChange: async (mode) => {
            if (deps.file !== doc) await activateDoc(doc);
            if (doc.splitActive || deps.currentMode !== mode) deps.switchMode(mode);
            renderTabs();
        },
    });
    tools.appendChild(viewControl.element);
    // SQL 是覆盖层：不属于单选视图组，保持独立按钮，可与底层视图同时高亮。
    if (deps.viewOptionsFor(doc.format, doc, { toolbar: true }).some(([mode]: any) => mode === 'sql')) {
        const sqlBtn = document.createElement('button');
        sqlBtn.type = 'button';
        sqlBtn.className = 'tb-view' + (doc.sqlActive ? ' active' : '');
        sqlBtn.dataset.mode = 'sql';
        sqlBtn.dataset.tip = 'SQL';
        sqlBtn.setAttribute('aria-label', 'SQL');
        sqlBtn.setAttribute('aria-pressed', String(!!doc.sqlActive));
        sqlBtn.innerHTML = viewIconFor('sql');
        sqlBtn.addEventListener('click', async () => {
            if (deps.file !== doc) await activateDoc(doc);
            deps.switchMode('sql');
            renderTabs();
        });
        tools.appendChild(sqlBtn);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'tb-more';
    more.dataset.tip = '标签页操作';
    more.innerHTML = iconSvg('more-vertical', 14);
    more.addEventListener('click', () => {
        const r = more.getBoundingClientRect();
        showTabbarToolsMenu(r.left, r.bottom + 4, gid);
    });
    tools.appendChild(more);
    return tools;
}

// 视图切换不一定重建标签条（底部状态栏、设置默认视图、快捷菜单等入口只调 switchMode），
// 这里按各分栏组当前文档同步视图按钮的选中态。
function syncTabViewTools() {
    for (const wrap of document.querySelectorAll('.egroup[data-gid]')) {
        const g = groupById((wrap as HTMLElement).dataset.gid);
        const doc = g ? (deps.docs.find((d: any) => d.id === g.activeId) || groupDocs(g)[0]) : null;
        const activeMode = doc ? (doc.splitActive ? 'split' : doc.mode) : '';
        for (const btn of wrap.querySelectorAll<HTMLElement>('.tb-view[data-mode="sql"]')) {
            btn.classList.toggle('active', !!(doc && doc.sqlActive));
            btn.setAttribute('aria-pressed', String(!!(doc && doc.sqlActive)));
        }
        const viewControl = (wrap.querySelector('.tb-view-seg') as (HTMLElement & { __segmentedControl?: SegmentedControl }) | null)?.__segmentedControl;
        viewControl?.setValue(activeMode);
    }
}

function showTabbarToolsMenu(x: any, y: any, gid: any) {
    if (!deps.ctxMenu) return;
    const clean = deps.docs.filter((d: any) => !d.dirty);
    const groups = editorGroups.filter((g: any) => g.docIds.length);
    const src = groupById(gid) || focusedGroup();
    const activeDoc = src ? deps.docs.find((d: any) => d.id === src.activeId) || groupDocs(src)[0] : null;
    const targets = groups.filter((g: any) => g !== src);
    const labelOf = (g: any) => (deps.docs.find((d: any) => d.id === g.activeId) || groupDocs(g)[0] || {}).name || '分组 ' + g.id;
    deps.ctxMenu.open([
        {label: '新建浏览器标签页', icon: 'search', action: () => deps.openBrowserTab('about:blank')},
        {label: '转到文件…', shortcut: 'Ctrl+Shift+N', icon: 'search', action: () => {}},
        {sep: true},
        // 分屏后把本组激活标签合回其他分组 / 把整个分组并回去。只有一组时没有目标，置灰。
        {label: '移动到分组', icon: 'view-split', disabled: !activeDoc || !targets.length, submenu: targets.map((g: any) => ({
            label: labelOf(g),
            action: () => moveDocToGroup(activeDoc.id, g.id),
        }))},
        {label: '合并分组', icon: 'group', disabled: !src || targets.length < 1, submenu: targets.map((g: any) => ({
            label: labelOf(g),
            action: () => mergeEditorGroup(src.id, g.id),
        }))},
        {sep: true},
        {label: '关闭所有标签页', action: () => closeDocsWithConfirm(deps.docs.slice(), '关闭所有标签页将丢弃未保存的修改。')},
        {label: '关闭未修改标签页', disabled: !clean.length, action: () => closeDocsWithConfirm(clean)},
        {sep: true},
        {label: '配置编辑器标签页…', icon: 'gear', action: () => deps.openSettings('editor-tabs')},
    ], x, y);
}

function focusGroupById(gid: any) {
    focusedGroupId = gid;
    const g = groupById(gid);
    const d = g ? deps.docs.find((x: any) => x.id === g.activeId) : null;
    if (d && deps.file !== d) activateDoc(d);
}


function tabTooltip(doc: any) {
    const lockTip = doc && doc.lineTruncated ? '\n（单行过长，已截断显示，不可编辑）'
        : isTabReadOnlyFixed(doc) ? '\n（只读快照，不可解锁）'
        : isTabReadOnlyLocked(doc) ? '\n（本标签只读锁定，右键可解除）' : '';
    // 子代理详情：多行显示父级与任务摘要，让标签栏里看不出归属的纯文本在悬停时说清来路
    if (doc.agentView && doc.agentViewSpec) {
        const spec = doc.agentViewSpec;
        const bits = [spec.name || doc.name];
        if (spec.parentLabel) bits.push('父：' + spec.parentLabel);
        // 层号 = depth+1（内部 depth 主代理为 0，人读层号以主代理为第 1 层，与 HUD/团队树一致）。
        // editor-groups 不 import ai 域（单向依赖），这里按同一口径就地算。
        if (spec.depth >= 1) bits.push('第 ' + (spec.depth + 1) + ' 层');
        // 运行态行（bridge 层经快照写入 spec.runtimeText）：轮次 · 耗时 · token · 状态
        if (spec.runtimeText) bits.push(spec.runtimeText);
        if (spec.task) bits.push(taskSnippetForTab(spec.task));
        return bits.join('\n') + lockTip;
    }
    return (doc.path || doc.name) + (doc.missingOnDisk ? '\n（磁盘文件已移走或删除，编辑内容已保留）' : doc.staleOnDisk ? '\n（已在外部修改）' : '') + lockTip;
}

function syncSavedTab(doc: any, identityChanged = false) {
    if (identityChanged) externalDocs.syncDirectories();
    const tab = (deps.els.tabsHost as HTMLElement).querySelector<HTMLElement>('.etabs .tab[data-doc-id="' + doc.id + '"]');
    if (!tab) return;
    tab.classList.toggle('dirty', !!doc.dirty);
    tab.classList.toggle('stale', !!doc.staleOnDisk);
    tab.dataset.tip = tabTooltip(doc);
    if (identityChanged) {
        const name = tab.querySelector('.tab-name');
        if (name) name.textContent = doc.name;
        tab.querySelector('.tab-icon')?.replaceWith(createFileIcon(doc.name, 'tab-icon'));
        refreshTabStripSpacers();
        if (deps.file === doc) deps.syncRunButtonState();
    }
}


// 切换标签页只读锁后同步角标，不必重建整条标签栏。
function syncTabReadOnly(doc: any) {
    if (!doc) return;
    const tab = document.querySelector('.etabs .tab[data-doc-id="' + doc.id + '"]');
    if (!tab) return;
    const locked = isTabReadOnlyLocked(doc);
    tab.classList.toggle('tab-readonly', locked);
    (tab as HTMLElement).dataset.tip = tabTooltip(doc);
    const existing = tab.querySelector('.tab-lock');
    if (locked && !existing) {
        const lock = document.createElement('span');
        lock.className = 'tab-lock';
        lock.dataset.tip = tabLockTitle(doc);
        lock.innerHTML = iconSvg('lock', 12);
        const close = tab.querySelector('.tab-close');
        if (close) tab.insertBefore(lock, close);
        else tab.appendChild(lock);
    } else if (!locked && existing) {
        existing.remove();
    }
}

function buildGroupTab(g: any, doc: any, strip: any) {
    const tab = document.createElement('div');
    tab.className = 'tab' + (doc.id === g.activeId ? ' active' : '') + (doc.dirty ? ' dirty' : '') + (doc.staleOnDisk ? ' stale' : '') + (isTabReadOnlyLocked(doc) ? ' tab-readonly' : '');
    tab.dataset.docId = String(doc.id);
    (tab as HTMLElement).dataset.tip = tabTooltip(doc);
    // 视图型虚拟标签页（浏览器 / 终端 / 子代理 …）用注册表指定的固定图标；
    // 其余（含计划 / 差异等无路径文本文档）走按扩展名解析的文件图标。
    const virtualIcon = tabIconName(doc);
    const icon = virtualIcon ? virtualTabIcon(virtualIcon) : createFileIcon(doc.name, 'tab-icon');
    const dot = document.createElement('span');
    dot.className = 'tab-dot';
    const name = document.createElement('span');
    name.className = 'tab-name';
    if (doc.agentView && doc.agentViewSpec?.state) icon.dataset.agentState = doc.agentViewSpec.state;
    name.textContent = doc.name;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.dataset.tip = '关闭';
    close.innerHTML = iconSvg('close', 12);
    close.addEventListener('click', (e: any) => {
        e.stopPropagation();
        requestCloseDoc(doc);
    });
    if (isTabReadOnlyLocked(doc)) {
        const lock = document.createElement('span');
        lock.className = 'tab-lock';
        lock.dataset.tip = tabLockTitle(doc);
        lock.innerHTML = iconSvg('lock', 12);
        tab.append(icon, dot, name, lock, close);
    } else {
        tab.append(icon, dot, name, close);
    }
    tab.addEventListener('click', (e: any) => {
        if (e.shiftKey && deps.settings.shiftClickClose !== false) {
            e.preventDefault();
            requestCloseDoc(doc);
            return;
        }
        activateDoc(doc);
    });
    tab.addEventListener('dblclick', (e) => {
        // 关闭按钮和 Shift+单击已在 click 处理；显式启用的「双击关闭」优先。
        if (close.contains(e.target as Node) || (e.shiftKey && deps.settings.shiftClickClose !== false)) return;
        if (deps.settings.dblClickClose) {
            requestCloseDoc(doc);
            return;
        }
        const panel = deps.aiPanel;
        if (panel?.getMode() === 'dock') panel.toggle();
    });
    tab.addEventListener('contextmenu', (e: any) => {
        e.preventDefault();
        e.stopPropagation();
        activateDoc(doc);
        showTabMenu(doc, e.clientX, e.clientY);
    });
    tab.addEventListener('auxclick', (e: any) => {
        if (e.button === 1) {
            e.preventDefault();
            requestCloseDoc(doc);
        }
    });
    // 拖动：组内排序交给 mountTabReorder 的内核（快照几何 + 意图消费）；
    // 跨区拖出分栏由 wireHostDnd 在内容区接管（指针离开标签条后 strip 不再收 dragover）。
    return tab;
}

// 标签条横滚定位：把每个分栏组的激活标签滚进可视区。
// 不用 scrollIntoView —— 它会连带滚动祖先容器，且 inline:'nearest' 对「部分可见」的
// 标签不动作，导致激活标签经常停在可视区外。这里显式改 .etabs 自己的 scrollLeft。
let revealTabsRaf = 0;
let revealTabsFilter: any = null; // null = 全部组；Set(gid) = 只定位这些组（重建恢复过位置的组不再定位）
let revealTargetDocId: any = null; // 按 id 精确定位的目标标签（app_control activate_tab 用）；null = 走 .tab.active
function scheduleRevealActiveTabs(gids: any = null) {
    if (revealTabsRaf) {
        // 同帧合并：无条件定位（null）吞掉组过滤；否则取并集
        if (revealTabsFilter) {
            if (!gids) revealTabsFilter = null;
            else for (const gid of gids) revealTabsFilter.add(gid);
        }
        return;
    }
    revealTabsFilter = gids ? new Set(gids) : null;
    revealTabsRaf = requestAnimationFrame(() => {
        revealTabsRaf = 0;
        const filter = revealTabsFilter;
        revealTabsFilter = null;
        revealActiveTabs(filter);
        revealTargetDocId = null;
    });
}
// 按 doc id 把目标标签滚进可视区（app_control activate_tab 的滚轮定位盲区修复）。
// 复用 scheduleRevealActiveTabs 的同帧去重与越界判定，只把过滤范围收敛到目标所在的分组：
// 多分屏下不能因为激活一个标签就把其他分栏用户手动滚出的位置拽回。
function revealTabById(docId: any) {
    if (docId == null) return;
    // groupOfDoc 用 docIds.includes() 严格匹配，必须传原始 id（文件 doc 是数字）；
    // DOM 的 data-doc-id 是字符串，比对时才 String 归一。两者口径不同，别混用。
    const g = groupOfDoc(docId);
    revealTargetDocId = String(docId);
    const filter = g ? new Set([g.id]) : null;
    if (revealTabsRaf) {
        // activateDoc 刚调度过无参 reveal（filter=null，会吞掉后续 Set）：按 id 定位是
        // 有明确目标的精确定位，直接覆盖过滤范围，确保只滚目标组、不碰其他分栏。
        revealTabsFilter = filter;
        return;
    }
    scheduleRevealActiveTabs(filter);
}

function revealActiveTabs(gids: any = null) {
    for (const wrap of deps.els.tabsHost.querySelectorAll('.egroup[data-gid]')) {
        if (gids && !gids.has(wrap.dataset.gid)) continue;
        const strip = wrap.querySelector('.etabs');
        if (!strip || strip.classList.contains('hidden') || strip.scrollWidth <= strip.clientWidth) continue;
        // 指定了目标 id 时按 data-doc-id 精确找标签（不依赖 .active class 是否同步）；
        // 否则沿用原口径找本组激活标签。多分屏下目标 id 只存在于它所在的组，其余组找不到即跳过。
        const tab = revealTargetDocId
            ? Array.from(strip.querySelectorAll('.tab[data-doc-id]')).find((t: any) => t.dataset.docId === revealTargetDocId)
            : strip.querySelector('.tab.active[data-doc-id]');
        if (!tab) continue;
        // 右侧工具区是绝对定位覆盖在标签条上的；末尾 spacer 的宽度就是它占的宽度，
        // 滚到最右时给激活标签留出这段，别让「视图切换/更多」把标签压住。
        const spacer = strip.querySelector('.tb-spacer');
        const rightInset = spacer ? spacer.offsetWidth : 0;
        const pad = 8;
        const sr = strip.getBoundingClientRect();
        const tr = tab.getBoundingClientRect();
        if (tr.left < sr.left + pad) {
            strip.scrollLeft = Math.max(0, strip.scrollLeft - (sr.left + pad - tr.left));
        } else if (tr.right > sr.right - rightInset - pad) {
            strip.scrollLeft += tr.right - (sr.right - rightInset - pad);
        }
    }
}

function wireHostDnd(host: any, gid: any) {
    host.addEventListener('dragover', (e: any) => {
        if (dragTabId === null) return;
        const srcG = groupById(dragTabGroupId);
        const selfSingle = srcG && srcG.id === gid && srcG.docIds.length <= 1;
        const tg = groupById(gid);
        const canSplit = !selfSingle && !!tg && tg.docIds.length > 0 && groupDepth(gid) < SPLIT_MAX_DEPTH;
        const cell = host.parentElement;
        if (!cell) return;
        const rect = cell.getBoundingClientRect();
        const relX = (e.clientX - rect.x) / rect.width;
        const relY = (e.clientY - rect.y) / rect.height;
        let zone = 'center';
        if (canSplit) {
            if (relX < 0.25) zone = 'left';
            else if (relX > 0.75) zone = 'right';
            else if (relY < 0.25) zone = 'top';
            else if (relY > 0.75) zone = 'bottom';
        }
        if (zone === 'left' || zone === 'right') {
            if (rect.width / 2 < SPLIT_MIN_W) zone = 'center';
        } else if (zone === 'top' || zone === 'bottom') {
            if (rect.height / 2 < SPLIT_MIN_H) zone = 'center';
        }
        dropZone = { gid, zone, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        showSplitMask();
    });
    host.addEventListener('dragleave', (e: any) => {
        if (!host.contains(e.relatedTarget)) { hideSplitMask(); dropZone = null; }
    });
    host.addEventListener('drop', (e: any) => {
        if (dragTabId === null) return;
        e.preventDefault();
        e.stopPropagation();
        const dz = dropZone;
        hideSplitMask();
        dropZone = null;
        const srcId = dragTabId;
        dragTabId = null;
        dragTabGroupId = null;
        if (!dz) { renderTabs(); return; }
        try {
            performDrop(dz, srcId);
        } catch (err) {
            deps.flash('分栏失败：' + ((err as Error)?.message || err), true);
            renderTabs();
        }
    });
}


function showSplitMask() {
    syncAllBrowserTabs();
    if (!dropZone) return;
    const area = deps.els.layerHost.getBoundingClientRect();
    const r = dropZone.rect;
    let mx = r.x, my = r.y, mw = r.w, mh = r.h;
    if (dropZone.zone === 'left' || dropZone.zone === 'right') mw = r.w / 2;
    if (dropZone.zone === 'right') mx = r.x + r.w / 2;
    if (dropZone.zone === 'top' || dropZone.zone === 'bottom') mh = r.h / 2;
    if (dropZone.zone === 'bottom') my = r.y + r.h / 2;
    const left = mx - area.x;
    const top = my - area.y;
    const m = ensureSplitMask();
    m.style.left = left + 'px';
    m.style.top = top + 'px';
    m.style.width = mw + 'px';
    m.style.height = mh + 'px';
    m.style.borderRadius = splitMaskBorderRadius({left, top, width: mw, height: mh}, area);
    m.style.display = 'block';
}


function performDrop(dz: any, srcId: any) {
    const doc = deps.docs.find((d: any) => d.id === srcId);
    if (!doc) { renderTabs(); return; }
    const srcG = groupOfDoc(doc.id);
    if (!srcG) { renderTabs(); return; }
    // 源组只剩这一个标签：拆出去会留下空组，任何落点都只激活（要合回去走「移动到分组」）。
    if (srcG.id === dz.gid && srcG.docIds.length <= 1) {
        activateDoc(doc);
        renderTabs();
        return;
    }
    // center 落点：跨组 = 把该标签移动到目标组（合回去，源组空了由 moveDocToGroup 收缩 splitRoot）；
    // 同组 = 只激活。同组排序由标签条内核（mountTabReorder）在 drop 时直接提交，不进这里。
    if (dz.zone === 'center') {
        if (dz.gid !== srcG.id) moveDocToGroup(doc.id, dz.gid);
        else { activateDoc(doc); renderTabs(); }
        return;
    }
    const dir = (dz.zone === 'left' || dz.zone === 'right') ? 'col' : 'row';
    const side = (dz.zone === 'left' || dz.zone === 'top') ? 'before' : 'after';
    // 从源组移除
    srcG.docIds = srcG.docIds.filter((id: any) => id !== doc.id);
    if (srcG.activeId === doc.id) srcG.activeId = srcG.docIds[0] || null;
    removeGroupIfEmpty(srcG.id);
    // 目标组保留剩余文档，新组获得被拖文档
    const tg = groupById(dz.gid);
    if (!tg) { activateDoc(doc); renderTabs(); return; }
    tg.docIds = tg.docIds.filter((id: any) => id !== doc.id);
    if (tg.activeId === doc.id) tg.activeId = tg.docIds[0] || null;
    const ng = createGroup([doc.id]);
    ng.activeId = doc.id;
    // 单组尚未成树时以该组为根直接生成两层；已有树则替换对应叶子
    const base = splitRoot || dz.gid;
    splitRoot = (typeof base === 'string')
        ? { dir, ratio: 0.5, a: side === 'before' ? ng.id : base, b: side === 'before' ? base : ng.id }
        : splitReplaceLeaf(base, dz.gid, dir, side, ng.id);
    focusedGroupId = ng.id;
    renderTabs();
    activateDoc(doc);
}




function doUndo() {
    if (!deps.editor || isDocReadOnly(deps.file, deps.settings)) return;
    if (deps.currentMode === 'md-live') {
        if (!deps.file?.composing) deps.editor.aceEditor?.execCommand('undo');
        return;
    }
    if (deps.currentMode === 'tree') {
        const btn = deps.editor.dom && deps.editor.dom.undo;
        if (btn && !btn.disabled) { treeHistory('undo'); return; }
    } else if (deps.currentMode === 'table') {
        if (deps.file && deps.file.tableUndo && deps.file.tableUndo.length) { tableHistory('undo'); return; }
    } else if (deps.currentMode === 'code' && deps.editor.aceEditor) {
        const um = deps.editor.aceEditor.session.getUndoManager();
        if (um && um.hasUndo()) { deps.editor.aceEditor.execCommand('undo'); return; }
    } else if (deps.currentMode === 'text') {
        const ta = textArea();
        if (ta) {
            ta.focus();
            if (document.execCommand('undo')) return;
        }
    }
    // 操作栈为空但文件仍处于修改状态：Ctrl+Z 直接退回未修改（已保存）状态
    if (deps.file && deps.file.dirty) revertDocToSaved(deps.file);
}

// revertDocToSaved：把文档内容回退到最后一次保存（或打开/新建）时的状态
function revertDocToSaved(doc: any) {
    if (!doc || !doc.editor) return;
    const target = doc.savedText != null ? doc.savedText : (doc.content != null ? doc.content : '');
    let value: any = null;
    if (deps.currentMode === 'tree') {
        try { value = doc.format.parse(target); } catch (e) { deps.flash('无法回退：已保存内容解析失败', true); return; }
    }
    doc.loading = true;
    try {
        if (deps.currentMode === 'tree') deps.editor.set(value);
        else deps.editor.setText(target);
        doc.text = target;
        doc.bases[doc.mode] = target;
        doc.dirty = false;
        if (deps.file === doc) {
            deps.setDirty(false);
            updateStatus();
            deps.updateWindowTitle();
        }
        deps.updateTabDirty(doc);
        deps.updateBackendDirty();
        if (deps.currentMode === 'table') renderCsvTableView(doc);
    } finally {
        doc.loading = false;
    }
}

function doRedo() {
    if (!deps.editor || isDocReadOnly(deps.file, deps.settings) || (deps.currentMode === 'md-live' && deps.file?.composing)) return;
    if (deps.currentMode === 'tree') treeHistory('redo');
    else if (deps.currentMode === 'table') tableHistory('redo');
    else if ((deps.currentMode === 'code' || deps.currentMode === 'md-live') && deps.editor.aceEditor) deps.editor.aceEditor.execCommand('redo');
    else if (deps.currentMode === 'text') {
        const ta = textArea();
        if (ta) {
            ta.focus();
            document.execCommand('redo');
        }
    }
}


// ---- 状态栏「AI 写入」徽标 ----
// 由 ai-panel 的写操作事件驱动：每次落盘推一次状态，不轮询磁盘，
// 因此外部编辑器 / git 造成的改动不会点亮它。
// 显隐沿用状态栏既有做法（切换 display），自动隐藏时长与 flash() 的 5s 对齐。

// 状态栏的文件专属字段（尺寸 / 缩放 / 编码 / 行尾 / 行列 / 字数 / 路径 / 写作徽标）。
// 视图型虚拟标签页没有文件形态，这些字段一律清空——留着就是上一个文件的值，属于明显的错信息。
function clearFileStatusFields() {
    deps.els.stSize.textContent = '';
    deps.els.stZoom.textContent = '';
    deps.els.stZoom.dataset.tip = '';
    deps.els.stMdWidth.style.display = 'none';
    deps.els.stMdWidth.textContent = '';
    deps.els.stEol.textContent = '';
    deps.els.stEnc.textContent = '';
    deps.els.stPos.textContent = '';
    const stCount = document.getElementById('st-count');
    if (stCount) stCount.textContent = '';
    // st-path 不进 main.js 的 els（超线组合根只减不增），同上 st-count 先例直接取
    const stPath = document.getElementById('st-path');
    if (stPath) stPath.textContent = '';
    if (deps.els.stWriting) deps.els.stWriting.style.display = 'none';
}

function updateStatus() {
    if (deps.aiPanel && deps.aiPanel.refreshContext) {
        try { deps.aiPanel.refreshContext(); } catch (e) {}
    }
    if (!deps.file) return;
    deps.scheduleSessionSave();
    syncTabViewTools();
    // 视图型虚拟标签页（core/tab-kinds.js 登记的那几类：浏览器 / 便签 / 应用页面 / 子代理详情 /
    // 数据表 / 查询控制台 …）不是文件：状态栏只报类型名，不再拼「· 树视图」这种文件视图后缀
    // （currentMode 停在切走前那个文件的模式，拼上去是错信息）。浏览器单独显示 URL——比类型名有用。
    const virtualMeta = tabMetaOf(deps.file);
    if (virtualMeta) {
        if (deps.file.browser) {
            const url = String(deps.file.browserUrl || '');
            deps.els.stMode.textContent = '网页 · ' + (url === 'about:blank' ? '空白页' : (url.length > 60 ? url.slice(0, 60) + '…' : url));
        } else {
            deps.els.stMode.textContent = virtualMeta.label;
        }
        // 写作模式 / 写作统计的清理仍要走一遍：虚拟标签没有 Ace 也没有正文，
        // 这两处会把「写作模式」的观感从上一个文档身上收回来（浏览器标签以前也漏了这一步）。
        deps.updateWritingStats();
        deps.applyWritingMode();
        clearFileStatusFields();
        return;
    }
    const fmt = deps.file.format;
    const view = deps.file.splitActive ? deps.viewLabel('split') : deps.viewLabel(deps.file.sqlActive ? 'sql' : deps.currentMode);
    const roSuffix = !isDocReadOnly(deps.file, deps.settings) ? ''
        : isTabReadOnlyFixed(deps.file) ? ' · 只读快照'
            : isTabReadOnlyLocked(deps.file) ? ' · 本标签只读' : ' · 只读';
    deps.els.stMode.textContent = deps.formatDisplayName(deps.file) + ' · ' + view + roSuffix;
    deps.els.stSize.textContent = deps.fmtSize(deps.file.size);
    const tableZoom = deps.currentMode === 'table' && deps.file.format && deps.file.format.table;
    const svgScale = deps.file.svgRenderScale && (deps.currentMode === 'render' || (deps.file.splitActive && deps.file.splitKind === 'svg'));
    const renderZoom = svgScale ? Math.round(deps.file.svgRenderScale * 100) + '%' : '';
    const zoom = deps.file.image && deps.currentMode === 'image' && deps.file.imageScale
        ? Math.round(deps.file.imageScale * 100) + '%'
        : renderZoom || (tableZoom ? Math.round((deps.file.tableZoom || 1) * 100) + '%' : '');
    deps.els.stZoom.textContent = zoom;
    deps.els.stZoom.dataset.tip = zoom
        ? (tableZoom ? '表格缩放比例（点击选择，Ctrl+滚轮调整）' : '图片缩放比例（点击选择，Ctrl+滚轮调整，双击图片恢复适配）')
        : '';
    const showMdWidth = !!(deps.file.format && deps.file.format.preview && deps.currentMode === 'preview' && !deps.file.large);
    deps.els.stMdWidth.style.display = showMdWidth ? '' : 'none';
    deps.els.stMdWidth.textContent = showMdWidth ? '宽度 · ' + deps.mdPreviewWidthLabel(deps.settings.mdPreviewWidth) : '';
    deps.updateWordCount();
    deps.updateWritingStats();
    deps.applyWritingMode();
    if (deps.file.binary) {
        deps.els.stEol.textContent = '';
        deps.els.stEnc.textContent = '';
        deps.els.stEol.style.display = 'none';
        deps.els.stEnc.style.display = 'none';
        deps.scheduleCursorPosition();
        // 导航历史 dwell 锚点（editor/nav-history.js）：状态栏刷新即光标变动，喂给 2s 停留计时
        if (typeof deps.noteNavCursorActivity === 'function') deps.noteNavCursorActivity();
        return;
    }
    deps.els.stEol.style.display = '';
    deps.els.stEnc.style.display = '';
    const eolSetting = fmt ? deps.getFormatSettings(fmt.id).eol : 'follow';
    deps.els.stEol.textContent = (eolSetting === 'follow' ? deps.file.eol : eolSetting).toUpperCase();
    const enc = (deps.file.enc || 'utf-8').toUpperCase();
    deps.els.stEnc.textContent = enc + (deps.file.hasBom && enc === 'UTF-8' ? ' BOM' : '');
    deps.scheduleCursorPosition();
    // 导航历史 dwell 锚点（editor/nav-history.js）：同上
    if (typeof deps.noteNavCursorActivity === 'function') deps.noteNavCursorActivity();
    if (typeof deps.scheduleStructureRefresh === 'function') deps.scheduleStructureRefresh(deps.file);
}



function markDocDirty(doc: any) {
    if (!doc || !doc.editor) return;
    const deferred = deferHeavyDocText(doc);
    const text = deferred ? null : doc.editor.getText();
    doc.editRevision = (doc.editRevision || 0) + 1;
    if (!deferred) doc.text = text;
    // 插件视图挂着的文档：把新文本推给视图（ctx.onChange），视图自己决定重绘
    if (typeof doc.pluginViewNotify === 'function') {
        try {
            doc.pluginViewNotify(text);
        } catch (e) {
            console.warn('[plugin-viewer] onChange 抛错：', e);
        }
    }
    // 虚拟文档的内容变更回调（openVirtualDoc 的 opts.onChange）：编辑时把最新文本推回宿主。
    if (typeof doc.virtualDocOnChange === 'function') {
        try {
            doc.virtualDocOnChange(text, doc);
        } catch (e) {
            console.warn('[virtual-doc] onChange 抛错：', e);
        }
    }
    const base = doc.bases[doc.mode];
    const next = !!(deferred || doc.untitled || doc.csvPendingCell || base == null || text !== base);
    if (deps.file === doc) {
        deps.setDirty(next);
    } else {
        doc.dirty = next;
        deps.updateTabDirty(doc);
        deps.updateBackendDirty();
        deps.scheduleAutoSave(doc);
    }
    if (typeof deps.scheduleStructureRefresh === 'function') {
        doc.structureRev = (doc.structureRev || 0) + 1;
        deps.scheduleStructureRefresh(doc);
    }
    if (doc.splitActive) scheduleSplitPreview(doc);
    scheduleGitGutter(doc, 0);
}

// 补丁视图的宿主上下文：把主界面的能力（打开文件、重载、提示）注入进去，
// 补丁视图本身不直接依赖 main.js 的全局状态。
let patchViewHostCtx: any = null;


function patchAbsPath(rel: any) {
    const root = patchRootPath().replace(/[\\/]+$/, '');
    if (!root || !rel) return rel || '';
    return root + '/' + String(rel).replace(/\\/g, '/');
}

async function reloadAfterPatch(files: any) {
    // 不做整树全量刷新（清空重建会闪）；逐文件走轻量差量通知，
    // 120ms 防抖会把同一次补丁应用的多个文件合并成一次局部刷新。
    const explorer = deps.explorer;
    if (explorer && typeof explorer.notifyFileChange === 'function') {
        for (const rel of files || []) explorer.notifyFileChange(patchAbsPath(rel));
    }
    for (const rel of files || []) {
        const doc = deps.findDocByPath(patchAbsPath(rel));
        if (!doc) continue;
        if (doc.dirty) {
            const detail = doc.name + ' 已被补丁修改，但编辑器里有未保存内容，未自动重载';
            deps.flash(detail, true);
            // B 级：磁盘已变但编辑器保留旧内容，继续编辑可能覆盖补丁结果。
            notifyFailure('文件已被修改但未重载', detail, {key: 'stale-patch:' + doc.name, kind: 'error'});
            continue;
        }
        if (doc === deps.file) {
            patchViewHostCtx.suppressNotify = true;
            try { await deps.reloadActive({quiet: true}); } catch (e) {}
            patchViewHostCtx.suppressNotify = false;
        } else {
            doc.staleOnDisk = true;
        }
    }
}

function patchViewContext() {
    if (patchViewHostCtx) return patchViewHostCtx;
    patchViewHostCtx = {
        backend: deps.backend,
        suppressNotify: false,
        getRoot: patchRootPath,
        chooseFolder: (dir: any) => deps.backend.OpenFolderDialog(dir || ''),
        openPath: (rel: any) => {
            const abs = patchAbsPath(rel);
            if (abs) deps.openPath(abs);
        },
        notifyChanged: (files: any) => { reloadAfterPatch(files); },
        flash: (msg: any, isErr: any) => deps.flash(msg, isErr),
        // 补丁视图的「只读」开关：改标签只读锁（与右键菜单同一状态），锁变化会触发本视图重渲染
        setDocReadOnly: (doc: any, locked: any) => deps.setDocReadOnly(doc, locked),
        // 原生 select 的浮层增强（设置页同款），用于去掉「应用模式」的浏览器原生下拉外观
        openConfirmDialog: (message: any, action: any, okLabel: any, title: any, variant: any, options: any) => deps.openConfirmDialog(message, action, okLabel, title, variant, options),
    };
    return patchViewHostCtx;
}



function createDocEditor(doc: any) {
    if(doc.format?.id==='dlmap'){
        if(!doc.pane) mountDlmap(doc,deps,syncSavedTab)
        return
    }
    if (doc.editor) return;
    // 插件视图未注册（插件被禁用 / 卸载）：回落默认视图，别把标签页卡在一个空模式上
    if (isPluginViewMode(doc.mode) && !pluginView.pluginViewAvailable(doc.mode)) doc.mode = '';
    // 视图型虚拟标签页（浏览器 / 后台终端 / 子代理详情 …）：类型判定与视图工厂分派都在这里，
    // 类型清单的单一来源是 core/tab-kinds.js（视图实现仍在本域与各调用方，不进 core）。
    const virtualKind = tabKindOf(doc);
    if (virtualKind) {
        // 这些视图没有 doc.editor，用 doc.pane 判断是否已建过；
        // 否则每次激活都会再建一套面板，旧面板就留在编辑器里叠着。
        if (doc.pane) return;
        const factory = (VIRTUAL_TAB_VIEWS as Record<string, any>)[virtualKind.kind];
        if (factory) factory(doc);
        return;
    }
    const fmt = doc.format;
    const fs = deps.getFormatSettings(fmt.id);
    const showJsonErrors = fmt.id === 'json' && /\.json$/i.test(doc.name || '');
    const patchRequested = !!fmt.patch && (doc.mode === 'patch' || !doc.mode);
    const tableRequested = !!fmt.table && doc.mode === 'table';
    // HTML 与 Markdown 共用 'preview' 模式名：前者是 iframe 纯预览，后者是 Markdown 渲染
    const htmlPreviewRequested = !!(deps.isHtmlDoc && deps.isHtmlDoc(doc)) && doc.mode === 'preview';
    const liveRequested = fmt.id === 'markdown' && doc.mode === 'md-live' && !doc.large;
    const previewRequested = liveRequested || ((!!fmt.preview || htmlPreviewRequested) && doc.mode === 'preview');
    const splitRequested = doc.mode === 'split' && !!deps.splitKindFor(doc);
    const imageRequested = !!fmt.image && doc.mode === 'image';
    const videoRequested = !!fmt.video && doc.mode === 'video';
    const audioRequested = !!fmt.audio && doc.mode === 'audio';
    const documentRequested = !!fmt.document && doc.mode === 'document';
    const pdfRequested = !!fmt.pdf && doc.mode === 'pdf';
    const modelRequested = !!fmt.model && doc.mode === 'model';
    const binaryMode = !!fmt.image || !!fmt.video || !!fmt.audio || !!fmt.document || !!fmt.pdf || !!fmt.model || fmt.id === 'bytes';
    let startMode = doc.mode === 'text' ? 'text' : (!doc.treeAvailable ? 'code' : (doc.mode === 'code' ? 'code' : 'tree'));
    if (tableRequested || patchRequested) startMode = 'text';
    if (previewRequested || splitRequested) startMode = 'code';
    let initialText: any = null;
    let initialValue: any = null;
    if (startMode === 'code' || startMode === 'text') {
        initialText = doc.content || '';
        // 单行超长截断（调研 #1）：只在 Ace 的显示文本上截，结构化视图仍用完整
        // doc.content（下方 parse 走的是 doc.content，不受影响）。截断即固定只读，
        // 见 core/readonly.ts 的 lineTruncated。
        if (startMode === 'code') {
            const longLine = truncateLongLines(initialText);
            if (longLine.truncated) {
                initialText = longLine.text;
                doc.lineTruncated = true;
                doc.lineTruncationRows = longLine.rows;
            }
        }
    } else {
        try {
            initialValue = util.takeTree(doc);
        } catch (e) {
            startMode = 'code';
            initialText = doc.content || '';
            doc.treeAvailable = false;
            doc.parseError = e;
        }
    }
    const pane = document.createElement('div');
    pane.className = 'jsoneditor-pane active';
    deps.els.tabsHost.appendChild(pane);
    deps.installReadOnlyGuards(pane, doc);
    pane.addEventListener('click', (e: any) => {
        const target = e.target;
        if (!target || !target.closest) return;
        const fold = target.closest('.jsoneditor-value.value-fold');
        if (fold) {
            const row = fold.closest('tr.jsoneditor-expandable');
            const button = row ? row.querySelector('button.jsoneditor-collapsed') : null;
            if (button) {
                e.preventDefault();
                e.stopPropagation();
                button.click();
                queueMicrotask(humanizeCounts);
                return;
            }
        }
        if (target.closest('button.jsoneditor-collapsed, button.jsoneditor-expanded')) {
            queueMicrotask(humanizeCounts);
        }
    }, true);
    doc.loading = true;
    // JSONEditor 由 vendored 脚本挂到全局，globalThis 上无静态声明，故此处一次性收窄到构造器签名。
    const ed = new (globalThis as unknown as {JSONEditor: JSONEditorCtor}).JSONEditor(pane, {
        mode: startMode,
        modes: fmt.table ? ['tree', 'text'] : (doc.treeAvailable ? ['tree', 'code', 'text'] : ['code', 'text']),
        mainMenuBar: true,
        navigationBar: !fmt.rawOnly,
        statusBar: false,
        showErrorTable: showJsonErrors,
        maxVisibleChilds: deps.TREE_MAX_CHILDREN,
        language: 'zh-CN',
        languages: deps.editorLocale,
        indentation: fs.indent === 'tab' ? '\t' : Number(fs.indent),
        onChange() {
            if (doc.loading) return;
            markDocDirty(doc);
        },
        onModeChange(mode: any) {
            if (!doc.editor) return;
            if (doc.splitActive && mode !== 'code') exitSplitView(doc);
            doc.mode = mode;
            if (deps.file === doc) {
                deps.currentMode = mode;
                applyAceMode();
                updateStatus();
                deps.updateSearchState();
            }
            setTimeout(() => {
                if (!doc.editor || doc.mode !== mode) return;
                doc.text = doc.editor.getText();
                if (!doc.dirty) doc.bases[mode] = doc.text;
                deps.applyReadOnlyToDoc(doc);
                scheduleGitGutter(doc, 300);
            }, 0);
        },
        onError(err: any) {
            if (deps.file === doc) deps.flash(err.message, true);
        },
    });
    doc.editor = ed;
    doc.pane = pane;
    doc.composing = false;
    bindDocComposition(pane, doc, deps);
    if (ed.aceEditor) {
        // IME 行内标记模式（关浮窗 textarea）：applyAceMode 在 text 等模式会提前返回，
        // 这里无条件设一次，保证所有模式首帧组字就不是浮窗叠印模式。
        try { ed.aceEditor.setOption('useTextareaForIME', false); } catch (e) {}
        // 降能力档（中间档 5–10 MB / 大文件 / 截断档）：折叠与整行高亮都是按行常驻的
        // 开销，一律不开；补全另在 editor-completion 的启用判定里拦（isDocHeavy）。
        const heavyDoc = isDocHeavy(doc);
        if (!heavyDoc) hookCodeFoldRanges(ed.aceEditor);
        // 忽略原因：老 Ace 没有 setFoldStyle，设置不上只是折标还在，不影响编辑
        else { try { ed.aceEditor.session.setFoldStyle('manual'); } catch (e) {} }
        // 忽略原因：选项名在 Ace 版本间有差异，失败只是少了整行高亮
        try { ed.aceEditor.setHighlightActiveLine(!heavyDoc); } catch (e) {}
        hookMultiCursor(ed.aceEditor);
        hookAceSmoothScroll(ed.aceEditor);
        // 粘性上下文条（调研 #26）：降能力档不装——它每次滚动都要读一段文本，
        // 正是中间档要省的开销；Markdown 文档按标题取上下文，其余按代码块取。
        if (!heavyDoc) {
            // 忽略原因：粘性条是纯视觉增强，装不上不影响编辑与保存
            try {
                installStickyScroll(ed.aceEditor, {
                    isMarkdown: () => !!(doc.format && doc.format.id === 'markdown'),
                });
            } catch (e) { /* 忽略原因：粘性条是纯视觉增强，装不上不影响编辑与保存 */ }
        }
        // 插件编辑器装饰（registerEditorDecoration）：provide(ctx) → marker 数组，
        // 宿主归一化成 Ace marker（生命周期跟文档走，closeDocNow 清理）
        // 装饰求值失败（插件 provide 抛错）已在消费层吞掉，这里只兜宿主侧意外；装饰是纯视觉增强
        try { applyPluginDecorations(ed.aceEditor, doc); } catch (e) {}
        // 编辑器内键位随快捷键风格联动（复制行 / 删除行 / 多选…）；必须在 Ace 建好 commands 后调用
        if (typeof deps.applyEditorKeybindings === 'function') deps.applyEditorKeybindings(ed.aceEditor);
        // 选区变化只更新位置，全文统计由 input 驱动。
        ed.aceEditor.on('changeSelection', deps.scheduleCursorStat);
        ed.aceEditor.on('input', deps.scheduleWordCount);
        ed.aceEditor.on('input', deps.scheduleCursorStat);
        // 写作模式：光标变化驱动打字机滚动与段落聚焦（内部自判生效条件）
        ed.aceEditor.on('changeSelection', () => deps.scheduleWritingCaret(ed.aceEditor));
        ed.aceEditor.on('input', () => deps.scheduleWritingCaret(ed.aceEditor));
    }
    if (deps.settings.treeExpandDefault === 'collapse' && startMode === 'tree' && doc.treeAvailable && !doc.large) {
        setTimeout(() => {
            try { if (doc.editor) doc.editor.collapseAll(); } catch (e) {}
        }, 50);
    }
    if (startMode === 'code' || startMode === 'text') {
        ed.setText(initialText != null ? initialText : '');
    } else {
        ed.set(initialValue);
    }
    if (isDocReadOnly(doc, deps.settings) && ed.aceEditor) {
        ed.aceEditor.setReadOnly(true);
    }
    if (ed.aceEditor) {
        try {
            ed.aceEditor.session.setUseWrapMode(!!deps.settings.codeWrap);
            ed.aceEditor.setDisplayIndentGuides(!!deps.settings.codeGuides);
            ed.aceEditor.setHighlightIndentGuides(!!deps.settings.codeGuides);
        } catch (e) {}
    }
    setupTreeContextMenu(doc);
    // 插件视图是覆盖层：底层按常规基础模式建，doc.mode 保留 'plugin:<id>'（视图下拉 /
    // 标签页按钮 / 会话恢复都认这一个字段，不能被下面的基础模式覆盖掉）
    const requestedPluginMode = isPluginViewMode(doc.mode) ? doc.mode : '';
    doc.mode = requestedPluginMode || (splitRequested ? 'split' : liveRequested ? 'md-live' : previewRequested ? 'preview' : tableRequested ? 'table' : imageRequested ? 'image' : videoRequested ? 'video' : audioRequested ? 'audio' : documentRequested ? 'document' : pdfRequested ? 'pdf' : modelRequested ? 'model' : binaryMode ? 'binary' : startMode);
    // 补丁视图是覆盖层：底层编辑器仍按 text 起始，但 doc.mode 必须记成 patch，
    // 否则首次打开时状态栏显示补丁、视图按钮却选中文本。
    if (patchRequested) doc.mode = 'patch';
    doc.text = ed.getText();
    // 打开/恢复/重载属于程序化全文替换：清掉码字观察基线，下一次观察以当前内容重新起算
    delete doc._writingLast;
    delete doc._writingBase;
    if (fmt.table) createCsvTableView(doc);
    if (fmt.preview) createMarkdownPreview(doc);
    if (fmt.image) createImageView(doc);
    if (fmt.video) createVideoView(doc);
    if (fmt.audio) createAudioView(doc);
    if (fmt.document) createDocumentView(doc);
    if (fmt.pdf) createPdfView(doc);
    if (fmt.model) createModelView(doc);
    if (patchRequested) showPatchView(doc, patchViewContext());
    if (tableRequested) showCsvTableView(doc);
    if (htmlPreviewRequested) showHtmlPreview(doc);
    else if (previewRequested) showMarkdownPreview(doc);
    if (imageRequested) showImageView(doc);
    if (videoRequested) showVideoView(doc);
    if (audioRequested) showAudioView(doc);
    if (documentRequested) showDocumentView(doc);
    if (pdfRequested) showPdfView(doc);
    if (modelRequested) showModelView(doc);
    if (requestedPluginMode) showPluginView(doc);
    if (!doc.dirty) doc.bases[doc.mode] = doc.text;
    deps.applyReadOnlyToDoc(doc);
    doc.content = null;
    doc.loading = false;
    if (fmt.patch) refreshPatchMarkers(doc);
    scheduleGitGutter(doc, 200);
}

// 插件编辑器装饰（registerEditorDecoration）：provide(ctx) → marker 数组，宿主归一化成
// Ace marker（生命周期跟文档走，closeDocNow 清理）。marker 形状 {row, column, length?, cssClass?}
// ——row/column 必填，cssClass 缺省 'plugin-deco'；长度按行尾到行尾（整行高亮）。
function applyPluginDecorations(ace: any, doc: any) {
    if (!ace || !ace.session) return;
    if (doc._pluginDecorationIds) {
        for (const id of doc._pluginDecorationIds) {
            // 重建装饰时旧 marker 可能已被 Ace 随 session 换掉，删不掉无所谓
            try { ace.session.removeMarker(id); } catch (e) {}
        }
        doc._pluginDecorationIds = [];
    }
    const fmtId = (doc.format && doc.format.id) || '';
    const hits = editorDecorationsForDocOf(
        fmtId, doc, String((deps.workspaceFolder || '')), String((doc.sessionId || '')));
    if (!hits.length) return;
    const Range = ace.Range;
    if (!Range) return;
    const ids: any[] = [];
    for (const hit of hits) {
        for (const m of (hit.markers || [])) {
            if (!m || typeof m !== 'object') continue;
            const row = Number(m.row);
            const column = Number(m.column);
            if (!Number.isFinite(row) || !Number.isFinite(column)) continue;
            const start = new Range(row, column, row, column);
            const endRow = Number.isFinite(Number(m.length)) && Number(m.length) > 0
                ? row + Math.floor(Number(m.length) - 1) : row;
            const end = new Range(endRow, column, endRow, column);
            try {
                ids.push(ace.session.addMarker(end, String(m.cssClass || 'plugin-deco'), 'fullLine'));
                // 单个 marker 越界 / class 非法只跳过这一条，其余装饰照常渲染
            } catch (e) {}
        }
    }
    doc._pluginDecorationIds = ids;
}




function updateDocChrome() {
    if (!deps.file) return;
    setFilename(deps.file.name, deps.file.path);
    renderBreadcrumb(deps.file.path);
    showBanner(deps.file, deps.file.parseError);
    deps.setContentLayer('tabs');
    deps.updateWindowTitle();
    updateStatus();
    deps.updateSearchState();
    renderTabs();
    if (deps.aiPanel) deps.aiPanel.refreshDockFill();
    // 有内容被打开 / 切到前台：宿主据此解开编辑区收起态。必须放在 refreshDockFill 之后——
    // 一旦有 activeFile，面板就不再 ai-dock-fill 占满，此时若编辑区还收着就是「面板不满、
    // 内容区不可见」的空白状态。收起从来不是固定锁，看内容就展开。
    if (deps.onDocVisible) deps.onDocVisible(deps.file);
    syncAllBrowserTabs();
}

function showWelcome() {
    syncAllBrowserTabs();
    if (!deps.docs.length) {
        editorGroups = [];
        splitRoot = null;
        focusedGroupId = null;
    }
    deps.cancelAutoSave();
    if (deps.editor) {
        deps.editor.destroy();
        deps.editor = null;
    }
    deps.file = null;
    deps.dirty = false;
    deps.currentMode = 'tree';
    deps.setContentLayer('welcome');
    setFilename('未打开文件', '');
    deps.els.filename.classList.remove('dirty');
    deps.els.breadcrumb.textContent = '';
    deps.els.stDirty.textContent = '';
    deps.els.stMessage.textContent = '';
    deps.els.stMode.textContent = '';
    deps.els.stSize.textContent = '';
    deps.els.stEol.textContent = '';
    deps.els.stEnc.textContent = '';
    deps.els.stEol.style.display = '';
    deps.els.stEnc.style.display = '';
    // 关掉最后一个标签回欢迎页时，同步清掉文档相关指示项：字数 / 缩放 / 光标位置。
    // 这三项只在有文档时更新（updateStatus / updateWordCount），漏清会把上一个文件的
    // 「全文 4058 字」「1:1」一直挂在欢迎页状态栏上（网页标签分支已在 updateStatus 清过）。
    deps.els.stCount.textContent = '';
    deps.els.stCount.style.display = 'none';
    deps.els.stZoom.textContent = '';
    deps.els.stPos.textContent = '';
    const stPath = document.getElementById('st-path');
    if (stPath) stPath.textContent = '';
    deps.els.banner.classList.add('hidden');
    deps.closeFootPopover();
    deps.closeDialogs();
    if (deps.els.stWriting) deps.els.stWriting.style.display = 'none';
    deps.applyWritingMode();
    deps.updateSearchState();
    renderTabs();
    deps.updateBackendDirty();
    deps.updateWindowTitle();
    deps.syncExplorerActive();
    if (deps.structurePanel) deps.structurePanel.setDoc(null);
    if (deps.aiPanel) deps.aiPanel.refreshDockFill();
}

let activateToken = 0;
const activatingSaves = new WeakMap<object, {revision:number; promise:Promise<any>}>();
// 临时隐藏只摘工作侧聊。保留文档描述和组内位置，不触发文件关闭或停止任务。
function syncSideTabs(owner:string) {
    const outgoing = deps.docs.filter((d:any) => d.sideChatMeta?.ownerId && d.sideChatMeta.ownerId !== owner);
    const incoming = hiddenSides.get(owner) || [];
    if (!outgoing.length && !incoming.length) return;
    const layout={tree:splitRoot,ids:editorGroups.map((g:any)=>g.id)};
    const removed = new Set(outgoing.map((d:any) => d.id));
    const lost = removed.has(deps.file?.id);
    const oldGroup = focusedGroup();
    for (const doc of outgoing) {
        const g = groupOfDoc(doc.id);
        const index = g?.docIds.indexOf(doc.id) ?? -1;
        const parent = doc.sideChatMeta.ownerId;
        const rows = hiddenSides.get(parent) || [];
        rows.push({doc, group:g?.id, index, before:g?.docIds[index+1], active:g?.activeId === doc.id});
        const state = deps.aiPanel?.bridgeSideChatState?.(doc.sideChat);
        if (!state || (state.ok && state.work && !state.ownerGone)) hiddenSides.set(parent, rows);
        else rows.pop();
        doc.sideChatMeta.layout=layout;
        doc.sideChatMeta.generation = (doc.sideChatMeta.generation || 0)+1;
        doc.sideChatMeta.scroll = conversationScrollPosition(doc.sideChatBody,doc.sideChatMeta.scroll);
        delete doc.sideChatMeta.initialQuestion; // 延迟挂载的提问保留为草稿，切回时不自动发出。
        doc.tabUnmount?.();
        doc.pane?.remove();
        doc.editor?.destroy?.();
        doc.pane = doc.editor = doc.sideChatRoot = doc.sideChatBody = null;
        deps.docs.splice(deps.docs.indexOf(doc),1);
    }
    if (lost) { deps.file = deps.editor = null; deps.dirty = false; }
    for (const g of editorGroups) {
        g.docIds = g.docIds.filter((id:string) => !removed.has(id));
        if (removed.has(g.activeId)) {
            const prior = outgoing.find((d:any)=>d.id===g.activeId)?.sideChatMeta.fileId;
            g.activeId = g.docIds.includes(prior) ? prior : g.docIds[0] || null;
        }
    }
    hiddenSides.delete(owner);
    // 纯侧聊分组隐藏时从树中移除；其余组未变化时恢复原分屏和比例。
    const previous=incoming[0]?.doc.sideChatMeta?.layout;
    if (previous?.tree && editorGroups.every((g:any)=>previous.ids.includes(g.id)) &&
        previous.ids.every((id:string)=>groupById(id) || incoming.some(row=>row.group===id))) {
        for (const id of previous.ids) if (!groupById(id)) createGroup().id=id;
        splitRoot=previous.tree;
    }
    const restored:typeof incoming = [];
    for (const row of incoming.sort((a,b) => b.index-a.index)) {
        const {doc} = row;
        const state=deps.aiPanel?.bridgeSideChatState?.(doc.sideChat);
        if (state && (!state.ok || !state.work || state.ownerId!==owner)) continue;
        if (deps.docs.some((d:any) => d.id === doc.id)) continue;
        const g = groupById(row.group) || focusedGroup() || createGroup();
        const before = g.docIds.indexOf(row.before);
        g.docIds.splice(before < 0 ? Math.min(g.docIds.length, Math.max(0,row.index)) : before,0,doc.id);
        deps.docs.push(doc);
        restored.push(row);
        if (!g.activeId || (row.active && incoming.some(r => r.doc.id === g.activeId))) g.activeId = doc.id;
    }
    for (const g of [...editorGroups]) if (!g.docIds.length) removeGroupIfEmpty(g.id);
    if (!deps.docs.length) { showWelcome(); return; }
    const next = groupById(oldGroup?.id) || focusedGroup() || editorGroups[0];
    const side = sideTabs.preferred(restored);
    const target = side || deps.docs.find((d:any) => d.id === next?.activeId) || deps.docs[0];
    for (const g of editorGroups) {
        const d = deps.docs.find((d:any) => d.id === g.activeId);
        if (d?.sideChat && !d.pane && d !== target) createDocEditor(d);
    }
    // 只切换视图。复用文档激活的保存与竞态检查，不走新建侧聊的输入框聚焦路径。
    if (side || !deps.file) {
        void activateDoc(target);
    }
    renderTabs();
}
let lastTabSwitchLog = {id: null, at: 0};

async function activateDoc(doc: any) {
    if (!doc || (doc.sideChat && !deps.docs.includes(doc))) return;
    const generation = doc.sideChatMeta?.generation;
    const token = ++activateToken;
    // 同一文档的快速路径只在该文档的视图确实已建出来（doc.pane 存在）时成立：
    // 空内容区下后台建的标签（如 AI 浏览器 activate=false）没有 pane、内容区还停在欢迎页；
    // 若它被当成了活动文档，直接早退会让「点终端胶囊行打开」毫无反应。
    // 这种情况必须落到完整激活路径：建视图、切到 tabs 层、refreshDockFill 解开占满态。
    if (doc === deps.file && doc.pane) {
        sideTabs.visited(doc);
        const g0 = groupOfDoc(doc.id);
        if (g0) { g0.activeId = doc.id; focusedGroupId = g0.id; }
        // 同一文档重新激活（单例虚拟文档的入口按钮如活动栏便签 / 点已激活的标签页）：
        // updateDocChrome 不走，但「要看到这份内容」的意图是真的——仍要通知宿主解开
        // 编辑区收起态，否则 AI 让位收起后，点便签按钮 / 点当前标签页毫无反应。
        if (deps.onDocVisible) deps.onDocVisible(doc);
        // 即便已是 active，若被手动横滚出可视区，重新聚焦时也应滚回定位
        scheduleRevealActiveTabs();
        externalDocs.refresh(doc);
        return;
    }
    // 切换标签时先暂停上一个标签的视频/音频：面板只是被隐藏，不会自动停音频
    pauseVideoInDoc(deps.file);
    pauseAudioInDoc(deps.file);
    // 3D 视图同理：隐藏不等于释放 WebGL 上下文，切回来时再按缓存顶点重建
    pauseModelInDoc(deps.file);
    let g = groupOfDoc(doc.id);
    if (!g) {
        g = focusedGroup() || createGroup();
        if (!g.docIds.includes(doc.id)) g.docIds.push(doc.id);
    }
    deps.cancelAutoSave();
    // 切标签前先把上一个文件的改动落盘。临时草稿（doc.draft）不依赖 autoSave 开关：
    // 草稿的预期是「随手写、不用管」，切走再切回来不能丢那一次输入。
    const prev = deps.file;
    if (prev?.csvPendingCell) flushCsvCellEditor();
    if ((deps.settings.autoSave || (prev && prev.draft)) &&
        prev && prev.format?.id !== 'dlmap' && deps.dirty && prev.path && !prev.large) {
        const revision = prev.editRevision || 0;
        let task = activatingSaves.get(prev);
        if (!task || task.revision !== revision) {
            task = {revision, promise:Promise.resolve(deps.save({auto:true}))};
            activatingSaves.set(prev, task);
        }
        try { await task.promise; }
        finally { if (activatingSaves.get(prev) === task) activatingSaves.delete(prev); }
        if (token !== activateToken || generation !== doc.sideChatMeta?.generation || deps.file !== prev || !deps.docs.includes(doc)) return;
        g = groupOfDoc(doc.id);
        if (!g) return;
    }
    if (doc.sideChatMeta?.ownerId) {
        sideTabs.visited(doc);
        const prior=deps.docs.find((item:any)=>item.id===g.activeId);
        const ref=prior?.path ? prior.id : prior?.sideChatMeta?.fileId;
        if (ref!=null) doc.sideChatMeta.fileId=ref;
    }
    g.activeId = doc.id;
    focusedGroupId = g.id;
    snapshotActiveDoc();
    deps.file = doc;
    deps.dirty = !!doc.dirty;
    deps.currentMode = deps.normalizeLegacySqlMode(doc);
    deps.setContentLayer('tabs');
    if (!deps.els.tabsHost.querySelector('.egroup[data-gid="' + g.id + '"]')) renderEditorLayout();
    for (const d of groupDocs(g)) {
        d.mapDetach?.();
        if (d.pane) d.pane.classList.remove('active');
    }
    if (!doc.editor) createDocEditor(doc);
    renderBookmarks(doc);
    const host = deps.els.tabsHost.querySelector('.egroup[data-gid="' + g.id + '"] .ehost');
    if (host && doc.pane && doc.pane.parentElement !== host) host.appendChild(doc.pane);
    doc.pane.classList.add('active');
    doc.mapReattach?.();
    resumeModelInDoc(doc);
    deps.editor = doc.editor;
    updateDocChrome();
    // 标签条重建只对首次构建的组做激活标签定位（renderEditorLayout），切换标签后
    // 「把激活标签滚进可视区」由这里显式兜底，背景重绘不再抢用户的滚动位置。
    scheduleRevealActiveTabs();
    deps.setDirty(doc.dirty);
    applyAceMode();
    if (doc.splitActive || doc.mode === 'split') enterSplitView(doc);
    humanizeCounts();
    if (deps.editor && deps.editor.aceEditor) {
        setTimeout(() => {
            if (deps.editor === doc.editor && deps.editor && deps.editor.aceEditor) {
                deps.editor.aceEditor.resize();
                if (deps.file === doc) applyPendingDocView(doc);
            }
            // 预览滚动恢复：此时 DOM 布局已就绪（ace.resize 后），scrollHeight 可读。
            // 纯预览用 doc.previewScrollTop，分屏用 Ace 滚动对齐——解决切回跳到顶部 / 双页不对齐。
            if (deps.file === doc) restorePreviewScroll(doc);
            // 应用页面同理：切走时 pane 被 display:none 隐藏会把 DOM scrollTop
            // 钳回 0，回来时按工厂实时存进 doc 的值写回内层 .apppage-scroll。
            if (deps.file === doc) restorePaneScroll(doc);
        }, 0);
    }
    deps.syncExplorerActive({reveal: false});
    if (deps.structurePanel) deps.structurePanel.setDoc(doc);
    // 操作留痕：标签切换，同一标签 2s 内去重（避免连点噪音）。
    const now = Date.now();
    if (lastTabSwitchLog.id !== doc.id || now - lastTabSwitchLog.at > 2000) {
        lastTabSwitchLog = {id: doc.id, at: now};
        deps.activityLog.log('tab.switch', doc.name, {});
    }
    externalDocs.syncDirectories();
    externalDocs.refresh(doc);
}

function visibleExternalDoc(doc: any): boolean {
    return deps.file === doc || (!!doc?.pane && groupOfDoc(doc.id)?.activeId === doc.id);
}
const externalDocs = createExternalDocSync({
    docs: () => deps.docs, active: () => deps.file, backend: () => deps.backend,
    visible: visibleExternalDoc, mark: syncSavedTab, flash: deps.flash,
    reload: (doc, retry, current) => deps.reloadActive({quiet: true, external: true, externalDoc: doc,
        canApplyExternal: () => current() && visibleExternalDoc(doc), retryExternal: retry}),
});
const handleExternalDocChanges = externalDocs.handle;
queueMicrotask(externalDocs.syncDirectories);
window.addEventListener('focus', externalDocs.focus);
window.addEventListener('pagehide', () => {
    window.removeEventListener('focus', externalDocs.focus);
    externalDocs.dispose();
}, {once: true});



// isBlankDraft：空白临时草稿——关闭标签即自动删除（不走确认）。
// 只认 doc.draft，普通文档永远不会被判成空白草稿（方案 §7.3 第 2 条）。
function isBlankDraft(doc: any) {
    return !!doc && !!doc.draft && isBlankDraftText(draftTextOf(doc));
}

function requestCloseDoc(doc: any) {
    if (!doc) return;
    if (doc === deps.file) flushCsvCellEditor();
    // 空白草稿没有可丢的内容，不必拿「未保存的修改」拦一次
    if(doc.mapReview){
        deps.openConfirmDialog('关闭后会丢弃待审候选和未保存的修改。',()=>closeDocNow(doc),'丢弃并关闭','关闭逻辑图','danger')
    } else if (doc.dirty && !isBlankDraft(doc)) {
        deps.openConfirmDialog('“' + doc.name + '”有未保存的修改，关闭标签后将丢弃。', () => closeDocNow(doc), '丢弃并关闭', '关闭标签', 'danger');
    } else {
        closeDocNow(doc);
    }
}

// opts.closeBrowserInstance：AI 主动关闭（close_browser_tab）要真释放 WebView2 实例；
// 其它路径（用户关标签、切换命名会话、打开失败回滚）按 doc 归属决定是否退回后台。
function closeDocNow(doc: any, remember: any = true, opts: any = undefined) {
    const idx = deps.docs.indexOf(doc);
    if (idx < 0) return;
    deps.cancelAutoSave(doc);
    // 空白草稿关标签 = 回收站删掉，不弹确认、不留关闭栈（方案 §7.3 第 2 条）
    const blankDraft = isBlankDraft(doc);
    // 操作留痕：脏标签关闭 = 放弃修改（保存后的关闭到这里 dirty 已清零）。
    if (doc.dirty) deps.activityLog.log('tab.closeDirty', doc.name, {discarded: true});
    else deps.activityLog.log('tab.close', doc.name, {});
    disposeSqlDoc(doc);
    disposePatchView(doc);
    closeCsvColumnStats(doc);
    // 视频视图：先断源再摘节点，否则解码器与文件句柄要等 GC 才释放
    releaseVideo(doc);
    releaseAudio(doc);
    releaseDocument(doc);
    releasePdf(doc);
    releaseModel(doc);
    releaseImage(doc);
    releaseHtmlPreview(doc);
    // 插件视图：调插件自己的 destroy 再摘挂载点，漏了会留下定时器 / 全局监听
    disposePluginView(doc);
    const wasActive = doc === deps.file;
    if (doc.path && remember && !blankDraft) {
        deps.closedTabs.push({path: doc.path, name: doc.name});
        if (deps.closedTabs.length > 12) deps.closedTabs.shift();
    }
    // 空白草稿删文件：走回收站（误删可取回），失败静默——关标签不该被一次删除失败挡住
    if (blankDraft && doc.path && deps.backend && deps.backend.DeleteEntry) {
        // 删完再刷文件树的「临时草稿」节点（.cadt 不在文件系统通知范围内）
        const refreshScratchTree = () => {
            if (!deps.explorer || typeof deps.explorer.refreshScratch !== 'function') return;
            try {
                const pending = deps.explorer.refreshScratch();
                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch (e) {}
        };
        try {
            const pending = deps.backend.DeleteEntry(doc.path);
            if (pending && typeof pending.then === 'function') pending.then(refreshScratchTree, refreshScratchTree);
            else refreshScratchTree();
        } catch (e) {
            refreshScratchTree();
        }
    }
    // AI 会话自建的浏览器标签页关闭 = 退回后台（实例离屏保留、会话 browserTabId 不动），
    // AI 继续在同一实例上操作；mode=background 实例被点开成的标签页同样走这条。
    // 其余浏览器 doc 真关（释放 WebView2）：用户自己开的标签、个人浏览器、用户交给 AI 接管的
    // 标签页，以及 AI 主动关闭（opts.closeBrowserInstance）。
    const stowed = !(opts && opts.closeBrowserInstance) && shouldStowBrowserDocOnClose(doc) &&
        typeof deps.stowAIBrowserTab === 'function' && deps.stowAIBrowserTab(doc) === true;
    if (!stowed && doc.browser && deps.backend.BrowserClose) {
        deps.backend.BrowserClose(doc.id).catch(() => {});
    }
    // 个人浏览器标签关闭 = 用户不想看它了：从恢复列表移除并释放恢复租约
    // （登录态仍在 profile 磁盘里，重开不用重新登录）。见 shell/browser-tab-restore.js。
    if (doc.browser && doc.browserPersist && deps.browserTabRestore) {
        deps.browserTabRestore.notePersonalClosed();
    }
    // 视图型虚拟标签页的统一卸载契约：各域建视图时把清理函数挂到 doc.tabUnmount
    // （后台终端断订阅、子代理/团队卸挂载点、支线退注册、群聊成员退 runtime、便签冲盘并让出写权）。
    // 各域只清理「标签页这一层」——作业继续在后台跑、子代理继续跑、会话内容不受影响。
    // 唯一走别的通道的是浏览器（BrowserClose 要调 Go 侧释放 WebView2 实例），在上面单独处理。
    if (doc.tabUnmount) {
        doc.tabUnmount();
        doc.tabUnmount = null;
    }
    deps.docs.splice(idx, 1);
    // 真正关闭最后一个标签后再清理，避免解绑回调再次关闭同一文档。
    if (doc.sideChatMeta?.ownerId && !deps.docs.some((other:any)=>other.sideChat===doc.sideChat)) {
        deps.aiPanel?.bridgeSideDraftClosed?.(doc.sideChat);
    }
    externalDocs.syncDirectories();
    doc.markdownLive?.dispose();
    if (doc.editor) {
        if (doc.editor.aceEditor) unhookAceSmoothScroll(doc.editor.aceEditor);
        // 插件编辑器装饰（Ace marker）随文档销毁一起清，避免跨文档残留
        if (doc._pluginDecorationIds) {
            for (const id of doc._pluginDecorationIds) {
                // 关标签时文档正在销毁，marker 可能已随 session 释放，删不掉无所谓
                try { doc.editor.aceEditor.session.removeMarker(id); } catch (e) {}
            }
            doc._pluginDecorationIds = [];
        }
        doc.editor.destroy();
        doc.editor = null;
    }
    if (doc.pane) {
        doc.pane.remove();
        doc.pane = null;
    }
    const g = groupOfDoc(doc.id);
    if (g) {
        g.docIds = g.docIds.filter((id: any) => id !== doc.id);
        if (g.activeId === doc.id) g.activeId = g.docIds[0] || null;
        removeGroupIfEmpty(g.id);
    }
    if (deps.docs.length === 0) {
        editorGroups = [];
        splitRoot = null;
        focusedGroupId = null;
        deps.editor = null;
        showWelcome();
        // 用户主动关掉最后一个标签：允许写入空快照
        deps.saveSessionNow({allowEmpty: true});
        return;
    }
    deps.scheduleSessionSave({allowEmpty: true});
    if (wasActive) {
        deps.editor = null;
        deps.file = null;
        deps.dirty = false;
        let next: any = null;
        if (g && g.docIds.length) {
            const at = Math.min(idx, g.docIds.length - 1);
            const prior = doc.sideChatMeta?.ownerId && doc.sideChatMeta.fileId;
            if (prior && g.docIds.includes(prior) && !groupDocs(g).some((d:any)=>d.sideChatMeta?.ownerId)) {
                next = deps.docs.find((d:any)=>d.id===prior);
            }
            next ||= deps.docs.find((d: any) => d.id === g.docIds[at]) || deps.docs.find((d: any) => d.id === g.docIds[0]);
        }
        if (!next) {
            const fg = focusedGroup();
            next = fg ? deps.docs.find((d: any) => d.id === fg.activeId) : null;
        }
        if (!next) next = deps.docs[Math.min(idx, deps.docs.length - 1)] || deps.docs[0];
        renderTabs();
        activateDoc(next);
    } else {
        renderTabs();
        deps.updateBackendDirty();
    }
}



function closeDocsWithConfirm(list: any, message?: any) {
    const targets = (list || []).filter((doc: any) => deps.docs.includes(doc));
    if (!targets.length) return;
    const run = () => {
        for (const doc of targets.slice()) closeDocNow(doc);
    };
    if (targets.some((doc: any) => doc.dirty || doc.mapReview)) {
        deps.openConfirmDialog(message || '有未保存的修改，关闭后将丢弃。', run, '丢弃并关闭', '关闭标签', 'danger');
    } else {
        run();
    }
}



    function setFocusedGroupId(v: any) { focusedGroupId = v; }
    function setSplitRoot(v: any) { splitRoot = v; }

    const sideLayout={
        rows:sideTabs.rows,
        park:(doc:any,group:string,index:number,active:boolean)=>{
            sideTabs.bind(deps.aiPanel,syncSideTabs);
            sideTabs.park(doc,group,index,active);
        },
        clear:()=>hiddenSides.clear(),
    };
    return {sideLayout,syncSideTabs, activateDoc, applyDocView, captureDocView, setFocusedGroupId, setSplitRoot, addDocToFocusedGroup, get editorGroups() { return editorGroups; }, applyAceMode, applyCsvTableZoom, applyImageZoom, browserViewportLabel, closeDocNow, closeDocsWithConfirm, closeSqlView, createDoc, createDocEditor, createGroup, dismissBanner, doRedo, doUndo, enterAudioView, enterBinaryView, enterDocumentView, enterModelView, enterPdfView, enterCsvTable, enterHtmlPreview, enterImageView, enterMarkdownPreview, enterPluginView, enterSplitView, enterSqlView, enterSvgRender, enterTextView, enterVideoView, exitSplitView, expandAllWithGuard, flushCsvCellEditor, get focusedGroupId() { return focusedGroupId; }, groupDocs, groupOfDoc, groupSnapshot, focusEditorGroup, moveDocToGroup, splitDocToGroup, mergeEditorGroup, handleAIWorkspaceFileChanged, handleExternalDocChanges, hideAudioView, hideDocumentView, hideModelView, hidePdfView, hideBanner, hideHtmlPreview, hidePluginView, hideSvgRender, hideVideoView, hookCodeFoldRanges, hookMultiCursor, hookAceSmoothScroll, unhookAceSmoothScroll, humanizeCounts, initCodeFoldHover, jumpBookmark, addBookmarkAt, removeBookmarkAt, clearDocBookmarks, leaveCsvTable, leaveHtmlPreview, leaveMarkdownPreview, markDocDirty, mdSyncScrollFromAce, moveTabInGroup, openWithDefaultApp, patchViewContext, refreshPatchMarkers, rememberDocView, renderBookmarks, renderBreadcrumb, renderCsvTableView, renderEditorLayout, renderMarkdownPreview, renderTabs, refreshTabStripSpacers, reopenClosedTab, revealTabById, releaseAudio, releaseDocument, releaseImage, releaseModel, releasePdf, releaseVideo, requestCloseDoc, revertDocToSaved, scheduleGitGutter, setBrowserViewport, setFilename, showBanner, showHtmlPreview, showImageMenu, toggleImageInfo, showMdPreviewMenu, showPathInFolder, showSvgMenu, get splitRoot() { return splitRoot; }, syncAllBrowserTabs, syncBrowserTab, syncSavedTab, syncTabReadOnly, textArea, toggleBookmark, toggleFocusedNode, updateBrowserTitle, updateDocChrome, updateStatus, zoomCsvTable, zoomImageBy, zoomSvgRenderBy};
}
