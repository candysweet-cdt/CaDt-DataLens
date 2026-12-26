// shell/menu-items.ts：菜单条各下拉的菜单项清单（main.js 拆分 MB8）。
// menuItems(kind) 按 kind 返回文件/编辑/格式/视图/主题/工具/帮助七个下拉的条目树；
// 纯数据构造（无副作用），所有宿主能力经 deps 注入：值状态走 deps.x()，函数走 deps.x。
import {INTERIOR_EVALUATION, INTERIOR_PAGE_ID} from '../../core/app-pages.ts';

type AnyFn = (...args: any[]) => any;
type MenuItemsDeps = {
    currentMode: () => string; file: () => any; docs: () => any[]; workspaceFolder: () => string | null;
    closedTabs: () => any[]; settings: () => Record<string, any>; terminalUI: () => any;
    pickBrowserElement: AnyFn;
    developerMode: () => boolean; rtFullscreen: () => boolean; aiPanel: () => any; editor: () => any;
    palette: () => any; keymap: () => any; themeRegistry: () => any; runController: () => any;
    batchConvert: () => any; readingMode: () => any; namedSessionUI: () => any;
    CODE_STYLE_AUTO: () => string; appFeedbackUrl: () => string;
    parentDirOf: AnyFn;
    newDocumentMenuItems: AnyFn;
    openNewWindow: AnyFn;
    openHarnessWindow: AnyFn;
    /** 应用动作表（截图等动作从这里取，避免逐项注入长参数）。 */
    appActions: () => any;
    openBrowserTab: AnyFn;
    openMemoTab: AnyFn;
    openDialog: AnyFn;
    openFolderDialog: AnyFn;
    recentOpenMenuItems: AnyFn;
    save: AnyFn;
    closeFolder: AnyFn;
    saveAs: AnyFn;
    saveAll: AnyFn;
    requestReload: AnyFn;
    reloadAllFromDisk: AnyFn;
    showInFolder: AnyFn;
    copyText: AnyFn;
    showFileProperties: AnyFn;
    copyStructuredDir: AnyFn;
    exportStructuredDir: AnyFn;
    requestCloseDoc: AnyFn;
    closeDocsWithConfirm: AnyFn;
    reopenClosedTab: AnyFn;
    openSettings: AnyFn;
    exitApp: AnyFn;
    doUndo: AnyFn;
    doRedo: AnyFn;
    findTarget: AnyFn;
    openFindBar: AnyFn;
    getShortcut: AnyFn;
    openGlobalSearch: AnyFn;
    formatDocument: AnyFn;
    clickEditorButton: AnyFn;
    repairJsonAction: AnyFn;
    convertMenuItems: AnyFn;
    writingFormatable: AnyFn;
    applyWritingFormat: AnyFn;
    openQuickSwitch: AnyFn;
    openBookmarkList: AnyFn;
    viewOptionsFor: AnyFn;
    viewDisabled: AnyFn;
    switchMode: AnyFn;
    getDockView: AnyFn;
    toggleDockView: AnyFn;
    toggleSidebar: AnyFn;
    setSidebarMode: AnyFn;
    currentSidebarView: AnyFn;
    toggleSidebarView: AnyFn;
    toggleCodeWrap: AnyFn;
    toggleWritingMode: AnyFn;
    expandAllWithGuard: AnyFn;
    toggleFullscreen: AnyFn;
    toggleAlwaysOnTop: AnyFn;
    toggleAIPanel: AnyFn;
    setAIPanelMode: AnyFn;
    isEditorCollapsed: AnyFn;
    toggleEditorCollapsed: AnyFn;
    setTheme: AnyFn;
    setCodeStyle: AnyFn;
    isDocReadOnly: AnyFn;
    startRunProject: AnyFn;
    jsonQuerySupported: AnyFn;
    openJsonQuery: AnyFn;
    openDiffDialog: AnyFn;
    openSchemaValidation: AnyFn;
    openWritingNameDialog: AnyFn;
    insertSceneSeparator: AnyFn;
    appPageGroups: AnyFn;
    openAppPageTab: AnyFn;
    getPluginCommands: AnyFn;
    commandAppliesTo: AnyFn;
    pluginCommandEnv: AnyFn;
    evalCommandWhen: AnyFn;
    runPluginCommand: AnyFn;
    checkForUpdates: AnyFn;
    showChangelog: AnyFn;
    showTutorial: AnyFn;
    /** 重新打开首次启动向导（帮助菜单入口；设置页还有一处）。 */
    showOnboarding: AnyFn;
    openExternalUrl: AnyFn;
    showTerms: AnyFn;
    showPrivacy: AnyFn;
};

// ===== 工厂与菜单数据入口 =====
export function createMenuItems(deps: MenuItemsDeps) {
// ===== 视图菜单：模式与面板开关 =====
/** 结构树相关条目（排序 / 变换 / 展开收起）是否可用：仅结构树视图、且不是 rawOnly 格式。 */
function treeModeActive() {
    return deps.currentMode() === 'tree' && !!deps.file() && !(deps.file().format && deps.file().format.rawOnly);
}

// ===== 视图菜单：分屏与更多收纳 =====
/**
 * 「视图」分组条目（单一来源）：主菜单「视图」与活动栏「更多」弹层
 * （activity-bar.ts 的 buildMoreMenuItems）共用这份定义——逐项增删只改这里，不会两处清单漂移。
 * 主菜单顶层只留高频直开项（视图模式 / 侧边栏 / 终端 / AI 面板），其余收进子菜单（viewMenuSubmenus）。
 */
function viewMenuParts(tree: boolean) {
    const splitActive = !!(deps.file() && deps.file().splitActive);
    const viewModes = deps.viewOptionsFor(deps.file() && deps.file().format, deps.file()).map(([mode, label]: any[]) => ({
        label,
        checked: mode === 'split' ? splitActive
            : (mode === 'sql' ? !!(deps.file() && deps.file().sqlActive) : (!splitActive && deps.currentMode() === mode)),
        disabled: deps.viewDisabled(mode),
        action: () => deps.switchMode(mode),
    }));
    return {
        quick: [
            {label: '快速切换…', shortcut: 'Ctrl+`', icon: 'select-all', action: deps.openQuickSwitch},
            {label: '书签总览', shortcut: deps.getShortcut('edit.bookmarkList', deps.keymap().style), action: deps.openBookmarkList},
        ],
        viewModes,
        terminal: {label: '终端面板', shortcut: 'Alt+F12', checked: deps.terminalUI().open && deps.getDockView() === 'terminal', action: () => deps.toggleDockView('terminal')},
        debugConsole: deps.developerMode()
            ? [{label: '调试控制台', shortcut: 'F12', checked: deps.terminalUI().open && deps.getDockView() === 'debug', action: () => deps.toggleDockView('debug')}]
            : [],
        sidebar: {label: '文件侧边栏', shortcut: 'Ctrl+B', checked: !!deps.settings().showSidebar, action: () => deps.toggleSidebar()},
        fileList: {label: '文件列表', checked: deps.settings().sidebarMode === 'list', action: () => deps.setSidebarMode('list')},
        fileTree: {label: '文件树', checked: deps.settings().sidebarMode === 'tree', action: () => deps.setSidebarMode('tree')},
        structure: {label: '结构视图', shortcut: 'Alt+7', checked: !!deps.settings().showSidebar && deps.currentSidebarView() === 'structure', action: () => deps.toggleSidebarView('structure')},
        chats: {label: 'AI 会话', shortcut: 'Alt+8', checked: !!deps.settings().showSidebar && deps.currentSidebarView() === 'chats', action: () => deps.toggleSidebarView('chats')},
        codeWrap: {label: '自动换行', checked: !!deps.settings().codeWrap, action: deps.toggleCodeWrap},
        writingMode: {label: '写作模式', checked: !!deps.settings().writingMode, action: deps.toggleWritingMode},
        readingMode: {label: '阅读模式', checked: !!(deps.readingMode() && deps.readingMode().isActive()), action: () => deps.readingMode() && deps.readingMode().toggle()},
        expandAll: {label: '展开全部', shortcut: 'Ctrl+Shift+=', disabled: !tree, action: () => deps.file() && deps.expandAllWithGuard(deps.file())},
        collapseAll: {label: '收起全部', shortcut: 'Ctrl+Shift+-', disabled: !tree, action: () => deps.editor() && deps.editor().collapseAll()},
        fullscreen: {label: '全屏', checked: !!deps.rtFullscreen(), action: deps.toggleFullscreen},
        alwaysOnTop: {label: '窗口置顶', checked: !!deps.settings().alwaysOnTop, action: deps.toggleAlwaysOnTop},
        aiPanel: {
            label: 'AI 助手面板',
            shortcut: 'Alt+9',
            checked: deps.aiPanel() ? deps.aiPanel().isOpen() : !!deps.settings().aiPanelOpen,
            action: () => deps.toggleAIPanel(),
        },
        pickBrowserElement: {
            label: '指向网页元素…',
            shortcut: deps.getShortcut('ai.pickBrowserElement', deps.keymap().style),
            icon: 'scan',
            action: () => deps.pickBrowserElement(),
        },
        aiPanelMode: {
            label: 'AI 面板显示方式',
            submenu: [
                {label: '停靠', checked: deps.settings().aiFloatMode === 'dock', action: () => deps.setAIPanelMode('dock')},
                {label: '全屏', checked: deps.settings().aiFloatMode === 'fullscreen', action: () => deps.setAIPanelMode('fullscreen')},
                {label: '悬浮', action: () => deps.setAIPanelMode('float')},
            ],
        },
        collapseEditor: {label: '收起编辑区', checked: deps.isEditorCollapsed(), action: deps.toggleEditorCollapsed},
    };
}

/**
 * 「视图」菜单的子菜单分组（主菜单「视图」与活动栏「更多」弹层共用）：
 * 侧边栏（开关 + 侧栏视图模式）/ 编辑器 / 窗口。
 * 「更多」的 panels 在侧边栏组之后追加 终端面板（+ 开发者模式的调试控制台）。
 */
function viewMenuSubmenus(tree: boolean) {
    const p = viewMenuParts(tree);
    return {
        p,
        sidebar: [p.sidebar, p.fileList, p.fileTree, {sep: true}, p.structure, p.chats],
        editor: [p.codeWrap, p.writingMode, p.readingMode, {sep: true}, p.expandAll, p.collapseAll, {sep: true}, p.collapseEditor],
        window: [p.fullscreen, p.alwaysOnTop],
    };
}

/**
 * 活动栏「更多」弹层用的视图分组（与主菜单「视图」同源）。
 * 刻意不含「视图模式」与「AI 面板显示方式」：前者留在主菜单「视图」/ 快速切换 / 目标工具栏，
 * 后者留在主菜单「视图」——「更多」只留分层后的高频开关。
 */
function viewMoreSections() {
    const g = viewMenuSubmenus(treeModeActive());
    const p = g.p;
    return {
        quick: p.quick,
        panels: [...g.sidebar, {sep: true}, p.terminal, ...p.debugConsole],
        editor: g.editor,
        window: g.window,
        ai: [p.aiPanel, p.pickBrowserElement],
    };
}

// ===== 菜单项分派（按菜单名） =====
function menuItems(kind: string) {
    const tree = treeModeActive();
    const canSave = !!deps.file() && !deps.file().large && !deps.file().binary;
    const hasPath = !!(deps.file() && deps.file().path);
    const hasDirty = deps.docs().some((d) => d.dirty);
    switch (kind) {
// ===== 文件与编辑菜单 =====
        case 'file': {
            const otherDocs = deps.docs().filter((d: any) => d !== deps.file());
            const reloadable = deps.docs().some((d) => d.path);
            const exportDir = deps.workspaceFolder() || (hasPath ? deps.parentDirOf(deps.file().path) : '');
            return [
                {
                    // 「新建」是收纳容器：文档类型（newDocumentMenuItems）与窗口 / 浏览器 / 便签入口一起收进来。
                    // 不声明 defaultSubKey——点主项只展开子菜单（容器项不直达首项）。
                    label: '新建', shortcut: 'Ctrl+N', icon: 'plus',
                    submenu: [
                        ...deps.newDocumentMenuItems(),
                        {sep: true},
                        {label: '新建窗口', shortcut: 'Ctrl+Shift+N', icon: 'new-window', action: deps.openNewWindow},
                        {label: '新建 harness 窗口', icon: 'sparkles', action: deps.openHarnessWindow},
                        {label: '新建浏览器标签页', shortcut: 'Ctrl+Alt+B', icon: 'browser', action: () => deps.openBrowserTab('about:blank')},
                        {label: '打开我的浏览器', icon: 'browser', action: () => deps.openBrowserTab('about:blank', '', {personal: true})},
                        {label: '快捷便签面板', shortcut: 'Ctrl+Alt+T', icon: 'memo', action: () => deps.openMemoTab()},
                    ],
                },
                {label: '打开…', shortcut: 'Ctrl+O', icon: 'open-folder', action: deps.openDialog},
                {label: '打开文件夹…', icon: 'folder', action: deps.openFolderDialog},
                {label: '打开书籍…', icon: 'doc', action: () => deps.readingMode() && deps.readingMode().openBookshelf()},
                {label: '最近打开', icon: 'history', submenu: deps.recentOpenMenuItems()},
                {
                    label: '命名标签会话', icon: 'bookmark', submenu: [
                        {label: '保存标签页为命名会话…', icon: 'save', action: () => deps.namedSessionUI().promptSave()},
                        // 打开与「管理」是同一个对话框（openManager 内含打开 / 重命名 / 删除），合并为一项。
                        {label: '命名会话管理…', icon: 'gear', action: () => deps.namedSessionUI().openManager()},
                    ],
                },
                {label: '关闭文件夹', icon: 'close', disabled: !deps.workspaceFolder(), action: deps.closeFolder},
                {sep: true},
                {label: '保存', shortcut: 'Ctrl+S', icon: 'save', disabled: !canSave, action: () => deps.save()},
                {label: '另存为…', shortcut: 'Ctrl+Shift+S', icon: 'save', disabled: !canSave, action: deps.saveAs},
                {label: '保存全部', disabled: !hasDirty, action: deps.saveAll},
                {sep: true},
                {
                    // 主从菜单默认子项：点主项直达「重新加载」（首次默认），悬停展开可换。
                    // 父项置灰 = 两个子项都不可用。
                    label: '重新加载', icon: 'refresh', disabled: !hasPath && !reloadable,
                    defaultSubKey: 'menu-bar-reload', defaultSub: 'file',
                    submenu: [
                        {label: '重新加载', icon: 'refresh', subId: 'file', disabled: !hasPath, action: deps.requestReload},
                        {label: '从磁盘全部重新加载', icon: 'download', subId: 'all', disabled: !reloadable, action: deps.reloadAllFromDisk},
                    ],
                },
                {
                    // 文件级动作收纳：位置 / 路径 / 属性 / 导出。
                    label: '文件信息', icon: 'info',
                    submenu: [
                        {label: '打开文件位置', icon: 'folder', disabled: !hasPath, action: deps.showInFolder},
                        {
                            label: '复制路径',
                            icon: 'copy',
                            disabled: !hasPath,
                            // 主从菜单默认子项：点「复制路径」直达上次选过的形式（首次默认完整路径），悬停展开可换。
                            defaultSubKey: 'menu-bar-copy-path',
                            defaultSub: 'full',
                            submenu: [
                                {label: '复制完整路径', icon: 'copy', subId: 'full', action: () => deps.copyText(deps.file().path, '路径')},
                                {label: '复制所在目录', icon: 'copy', subId: 'dir', action: () => deps.copyText(deps.parentDirOf(deps.file().path), '目录路径')},
                                {label: '复制文件名', icon: 'copy', subId: 'name', action: () => deps.copyText(deps.file().name, '文件名')},
                            ],
                        },
                        {label: '文件属性…', icon: 'info', disabled: !hasPath, action: deps.showFileProperties},
                        {
                            label: '导出',
                            icon: 'export',
                            submenu: [
                                {label: '复制结构化目录', disabled: !exportDir, action: () => deps.copyStructuredDir(exportDir)},
                                {label: '导出结构化目录…', disabled: !exportDir, action: () => deps.exportStructuredDir(exportDir)},
                            ],
                        },
                    ],
                },
                {sep: true},
                {
                    // 主从菜单默认子项：点主项直达「关闭标签」（Ctrl+W），悬停展开可换其余关闭 / 重开动作。
                    // 父项置灰 = 没有任何可关闭 / 可重开的标签。
                    label: '关闭标签', shortcut: 'Ctrl+W', icon: 'close',
                    disabled: !deps.file() && !otherDocs.length && !deps.docs().length && !deps.closedTabs().length,
                    defaultSubKey: 'menu-bar-close-tab', defaultSub: 'current',
                    submenu: [
                        {label: '关闭标签', shortcut: 'Ctrl+W', icon: 'close', subId: 'current', disabled: !deps.file(), action: () => deps.requestCloseDoc(deps.file())},
                        {label: '关闭其他标签', subId: 'others', disabled: !otherDocs.length, action: () => deps.closeDocsWithConfirm(otherDocs)},
                        {label: '关闭所有标签', subId: 'all', disabled: !deps.docs().length, action: () => deps.closeDocsWithConfirm(deps.docs().slice(), '关闭所有标签页将丢弃未保存的修改。')},
                        {label: '重新打开关闭的标签页', shortcut: 'Ctrl+Shift+T', icon: 'undo', subId: 'reopen', disabled: !deps.closedTabs().length, action: deps.reopenClosedTab},
                    ],
                },
                {label: '设置…', shortcut: 'Ctrl+,', icon: 'gear', action: () => deps.openSettings('general')},
                {sep: true},
                {label: '退出', icon: 'close', action: deps.exitApp},
            ];
        }
        case 'edit':
            return [
                {label: '撤销', shortcut: 'Ctrl+Z', icon: 'undo', action: deps.doUndo},
                {label: '重做', shortcut: 'Ctrl+Y', icon: 'redo', action: deps.doRedo},
                {sep: true},
                {label: '查找…', shortcut: 'Ctrl+F', icon: 'search', disabled: !deps.findTarget(), action: deps.openFindBar},
                {label: '全局搜索…', shortcut: deps.getShortcut('edit.globalSearch', deps.keymap().style), icon: 'search', action: deps.openGlobalSearch},
            ];
// ===== 格式化 / 视图 / 主题菜单 =====
        case 'format':
            return [
                {label: '格式化', shortcut: 'Ctrl+Alt+L', action: deps.formatDocument},
                {label: '压缩', action: () => deps.clickEditorButton('.jsoneditor-compact')},
                {sep: true},
                {label: '修复 JSON', disabled: !deps.file() || !deps.file().format || deps.file().format.id !== 'json' || !!deps.file().binary, action: deps.repairJsonAction},
                {label: '转换为…', disabled: !deps.file() || !deps.file().format || !!deps.file().binary || !!deps.file().large, submenu: deps.convertMenuItems()},
                {sep: true},
                {
                    label: '小说排版',
                    disabled: !deps.writingFormatable(),
                    submenu: [
                        {label: '整理段落', action: () => deps.applyWritingFormat(false)},
                        {label: '段首缩进两格', disabled: !deps.file() || !deps.file().format || deps.file().format.id !== 'text', action: () => deps.applyWritingFormat(true)},
                    ],
                },
                {sep: true},
                {label: '排序', disabled: !tree, action: () => deps.clickEditorButton('.jsoneditor-sort')},
                {label: '变换…', disabled: !tree, action: () => deps.clickEditorButton('.jsoneditor-transform')},
            ];
        case 'view': {
            const g = viewMenuSubmenus(tree);
            const p = g.p;
            return [
                ...p.quick,
                {sep: true},
                ...p.viewModes,
                {sep: true},
                // 侧边栏分组收拢侧栏开关与各视图模式（文件列表 / 文件树 / 结构视图 / AI 会话）。
                {label: '侧边栏', submenu: g.sidebar},
                p.terminal,
                ...p.debugConsole,
                p.aiPanel,
                {sep: true},
                {label: '编辑器', submenu: g.editor},
                {label: 'AI', submenu: [p.pickBrowserElement, p.aiPanelMode]},
                {label: '窗口', submenu: g.window},
            ];
        }
        case 'theme': {
            const items: any[] = [];
            let prevGroup = '';
            deps.themeRegistry().listUiThemes().forEach((theme: any) => {
                if (prevGroup && theme.group !== prevGroup) items.push({sep: true});
                items.push({
                    label: theme.name,
                    checked: deps.settings().theme === theme.id,
                    swatch: theme.bg,
                    swatchAccent: theme.accent,
                    action: () => deps.setTheme(theme.id),
                });
                prevGroup = theme.group;
            });
            // 代码风格是独立通道：与上面的软件主题自由组合，切换只改代码着色。
            items.push({sep: true});
            const codeItems: any[] = [{
                label: '跟随软件主题',
                checked: (deps.settings().codeStyle || deps.CODE_STYLE_AUTO()) === deps.CODE_STYLE_AUTO(),
                action: () => deps.setCodeStyle(deps.CODE_STYLE_AUTO()),
            }];
            let prevCodeGroup = '';
            deps.themeRegistry().listCodeThemes().forEach((style: any) => {
                if (prevCodeGroup && style.group !== prevCodeGroup) codeItems.push({sep: true});
                codeItems.push({
                    label: style.name,
                    checked: deps.settings().codeStyle === style.id,
                    action: () => deps.setCodeStyle(style.id),
                });
                prevCodeGroup = style.group;
            });
            items.push({label: '代码主题', submenu: codeItems});
            return items;
        }
// ===== 工具与帮助菜单 =====
        case 'tools': {
            const items: any[] = [{
                label: '运行当前文件',
                shortcut: 'F5',
                icon: 'play',
                disabled: !deps.file() || !deps.runController().isSupported({name: deps.file().name, path: deps.file().path}) || deps.isDocReadOnly(deps.file(), deps.settings()),
                action: () => deps.runController().run(),
            }, {
                label: '停止运行',
                shortcut: 'Shift+F5',
                icon: 'close',
                disabled: !deps.runController().hasRunning(),
                action: () => deps.runController().stop(),
            }, {
                label: '运行面板',
                shortcut: 'Alt+F11',
                icon: 'terminal',
                action: () => deps.runController().togglePanel(),
            }, {
                label: '运行项目…',
                shortcut: 'Ctrl+F5',
                icon: 'terminal',
                disabled: !deps.file() && !deps.workspaceFolder(),
                action: () => deps.startRunProject(),
            }, {sep: true}, {
                label: 'JSONPath 查询…',
                shortcut: 'Ctrl+Shift+J',
                icon: 'search',
                disabled: !deps.jsonQuerySupported(deps.file()),
                action: deps.openJsonQuery,
            }, {
                // 批量转换队列（batch-convert-queue.md）：目录 / 多文件 → 目标格式 → 逐个写副本
                label: '批量转换…',
                icon: 'refresh',
                action: () => deps.batchConvert().openBatchConvertDialog(),
            }, {
                label: '比较两个文件…',
                icon: 'doc',
                disabled: deps.docs().filter((d: any) => d.path && !d.binary).length < 2,
                action: () => deps.openDiffDialog(),
            }, {
                // 屏幕截图：与全局热键同一条链路。热键提示不写在这里——热键可改绑，菜单是同步构造的，
                // 写死一个组合键会失真（当前键在「设置 → 快捷键」里看）。
                label: '屏幕截图',
                icon: 'crop',
                action: () => void deps.appActions().startScreenCapture(),
            }, {
                // 延迟截图：等悬停提示 / 右键菜单摆出来再截。倒计时气泡挂在鼠标所在屏的正中、不抢焦点，
                // 点它取消；等不及就再触发一次截图（热键 / 菜单），立刻开始。
                // 子项名自带「延迟」二字：命令面板展开子菜单时不带父项名。
                label: '延迟截图',
                icon: 'clock',
                submenu: [3, 5, 10].map((seconds) => ({
                    label: '延迟 ' + seconds + ' 秒截图',
                    action: () => void deps.appActions().startScreenCaptureDelayed(seconds),
                })),
            }, {
                label: 'JSON Schema 校验…',
                icon: 'check',
                disabled: !deps.file() || deps.file().binary || !deps.file().format || (deps.file().format.id !== 'json' && deps.file().format.id !== 'jsonl'),
                action: deps.openSchemaValidation,
            }];
            items.push({sep: true},
                {label: '起名器…', icon: 'sparkles', action: deps.openWritingNameDialog},
                {label: '插入： 场景分隔符', icon: 'plus', disabled: !deps.file() || !!deps.file().binary || !!deps.file().large, action: deps.insertSceneSeparator});
            // 应用页面（使用统计 / 外部工具 / 定时任务 / 操作记录 / 补丁库）：从设置对话框搬出来的
            // 数据浏览面板，现在各自是一个内容区标签页。清单单一来源 core/app-pages.js；
            // 提示：paletteActions() 会递归展开 submenu，所以命令面板自动就能搜到这几项。
            items.push({sep: true}, {
                label: '应用页面',
                icon: 'list',
                submenu: deps.appPageGroups(deps.settings()).flatMap((group: any, index: number) => [
                    ...(index ? [{sep: true}] : []),
                    ...group.pages.map((page: any) => ({
                        label: page.label,
                        icon: page.icon,
                        action: () => deps.openAppPageTab(page.id),
                    })),
                ]),
            });
            const toolCmds = deps.getPluginCommands().filter((cmd: any) => deps.commandAppliesTo(cmd, 'tools'));
            if (!toolCmds.length) {
                items.push({sep: true}, {label: '（暂无插件命令）', disabled: true});
            } else {
                items.push({sep: true}, ...toolCmds.map((cmd: any) => {
                    const cmdEnv = deps.pluginCommandEnv(cmd);
                    return {
                        label: cmd.label,
                        icon: cmd.icon || undefined,
                        shortcut: cmd.shortcut ? cmd.shortcut.label : '',
                        // 标记来源：命令面板遍历菜单时据此跳过，改用插件自己的分组前缀
                        pluginCommand: true,
                        disabled: !deps.evalCommandWhen(cmd, cmdEnv),
                        action: () => deps.runPluginCommand(cmd),
                    };
                }));
            }
            return items;
        }
        case 'help': {
            const items: any[] = [
                {label: '检查更新…', icon: 'download', action: deps.checkForUpdates},
                {label: '更新日志', icon: 'doc', action: deps.showChangelog},
                {label: '教程', icon: 'doc', action: deps.showTutorial},
                {label: '模式引导', icon: 'sparkles', action: deps.showOnboarding},
                {label: '反馈', icon: 'feedback', action: () => deps.openExternalUrl(deps.appFeedbackUrl())},
                {sep: true},
                {label: '用户协议', icon: 'doc', action: deps.showTerms},
                {label: '隐私协议', icon: 'shield', action: deps.showPrivacy},
                {sep: true},
                {label: '命令面板', shortcut: 'Ctrl+Shift+P', icon: 'search', action: () => deps.palette() && deps.palette().toggle()},
                {label: '快捷键', icon: 'keyboard', action: () => deps.openSettings('shortcuts')},
            ];
            // 开发者工具（WebView2 DevTools）不在帮助菜单：调试控制台工具栏右侧的图标按钮
            // （terminal/debugconsole.ts 的 devtools 按钮）才是入口——它只在开发者模式下
            // 可见，且生产构建未带 devtools 标签时 Go 侧会明确报错而不是静默无反应。
            if (INTERIOR_EVALUATION) items.push({label: '组件交互评测…', icon: 'toolbox', action: () => deps.openAppPageTab(INTERIOR_PAGE_ID)});
            items.push({label: '关于 CaDt-DataLens', icon: 'info', action: () => deps.openSettings('about')});
            return items;
        }
        default:
            return [];
    }
}
    return {menuItems, viewMoreSections};
}
