// shell/global-keydown.ts：window keydown 的全局快捷键分发。
//
// 从 main.ts 搬出。原先是一个 333 行的内联回调，超过单函数红线；
// 现在入口只做前置层，动作链按**原顺序**切成 5 段。分段不是为了好看，是因为
// 这条链同时决定「谁先命中」和「要不要放行」——顺序一改，快捷键就会互相抢。
//
// 三态返回值（关键，改之前先读）：
//   consumed —— 原代码分支里 `return;`：已处理，连插件快捷键也不再跑；
//   matched  —— 原代码分支命中但没有 `return;`：链到此为止，但仍会落到插件快捷键；
//   none     —— 没命中，继续下一段。
// 这个区分不是新设计，是原文里真实存在的行为：例如 tree.delete 无选中项时
// 不拦截默认行为，但也不会再让后面的 file/view 分支生效。
//
// 依赖全部经 deps 注入：本模块不读 window / document 全局，便于在 node 里测。
import {isAccel} from '../core/platform/accel.ts';

export interface GlobalKeydownDeps {
    // ── 前置判定 ──
    isGlobalSearchOpen: () => boolean;
    shiftDoubleTap: {onKeyDown: (e: any) => void};
    keymap: {combo: (e: any) => any; is: (kb: any, action: string) => boolean};
    isDialogOpen: () => boolean;
    isTypingTarget: () => boolean;
    isPlainTextEntryTarget: () => boolean;
    isPlainTextUndoTarget: () => boolean;

    // ── Markdown 即时编辑局部命令（可选）：焦点在 .md-live 内时的 Ctrl+B / Ctrl+0–6 等走这里 ──
    markdownLiveCommand?: {dispatch: (e: any) => 'consumed' | 'none'};

    // ── 弹层与菜单 ──
    quickSwitch: {open: boolean};
    handleQuickSwitchKey: (e: any) => boolean;
    toggleQuickSwitch: () => void;
    palette: {isOpen: () => boolean; toggle: () => void};
    menuKeyMap: Record<string, string>;
    showMenuBar: () => void;
    openMenuByKind: (kind: string) => void;

    // ── 顶层导航 ──
    openGlobalSearch: () => void;
    toggleSidebar: () => void;

    // ── Git ──
    isGitAvailable: () => boolean;
    gitPopOpenCommit: () => void;
    gitPopUpdateProject: () => void;
    gitPopPush: () => void;
    gitPopNewBranch: () => void;

    // ── 运行 ──
    runController: {run: () => void; stop: () => void};
    startRunProject: () => void;
    toggleDockView: (view: string) => void;

    // ── 域动作 ──
    toggleSidebarView: (view: string) => void;
    toggleAIPanel: () => void;
    pickBrowserElement: () => void;
    openInNewWindows: (paths: string[]) => void;
    jumpBookmark: (delta: number) => void;
    openBookmarkList: () => void;
    toggleBookmark: () => void;
    treeShortcutSelection: () => string[] | null;
    deleteExplorerEntries: (items: string[]) => void;
    setFileClipboard: (items: string[], cut: boolean) => void;
    pasteFileClipboard: (dest: string) => void;
    openGotoDialog: () => void;
    jsonPathCopy: {canCopyJsonPath: () => boolean; copyJsonPath: () => void};
    navHistory: {canBack: () => boolean; canForward: () => boolean; back: () => void; forward: () => void};
    formatDocument: () => void;
    openBrowserTab: (url: string) => void;
    openMemoTab: () => void;
    saveAs: () => void;
    save: () => void;
    openNewWindow: () => void;
    reopenClosedTab: () => void;
    openJsonQuery: () => void;
    newDocument: () => void;
    requestCloseDoc: (doc: any) => void;
    openSettings: (pane: string) => void;
    terminalUI: {open: boolean};
    toggleTerminalPanel: (open?: boolean) => void;
    isDeveloperMode: () => boolean;
    openDialog: () => void;
    handleExplorerUndoKey: (e: any) => boolean;
    doUndo: () => void;
    doRedo: () => void;
    getActiveElement: () => any;
    els: {findInput: any};
    openFindBar: () => void;

    // ── 缩放 ──
    zoomImageBy: (file: any, dir: number) => void;
    zoomCsvTable: (file: any, dir: number) => void;
    zoomSvgRenderBy: (file: any, dir: number) => void;
    isSvgDoc: (doc: any) => boolean;
    expandAllWithGuard: (file: any) => void;
    collapseAllEditor: () => void;
    toggleFocusedNode: (dir: string) => void;
    hasEditor: () => boolean;

    // ── 弹层栈 ──
    overlayStack: {dispatchEscape: (e: any) => boolean; size: () => number};
    closeTopDialog: () => void;

    // ── 插件快捷键 ──
    pluginCommandEnv: () => any;
    matchCommandShortcut: (commands: any[], kb: any, env: any) => any;
    getPluginCommands: () => any[];
    runPluginCommand: (command: any) => void;

    // ── 状态读取 ──
    getFile: () => any;
    getMode: () => string;
    getSettings: () => any;
    getExplorer: () => any;
    flash: (msg: string, isErr?: boolean) => void;
    getRuntime: () => any;
    isTerminalWindowMode: () => boolean;
}

/** 三态结果：见文件头。 */
type SegResult = 'consumed' | 'matched' | 'none';

const stop = (e: any) => {
    e.preventDefault();
    e.stopPropagation();
};

// ===== 全局键盘分发工厂（createGlobalKeydown：overlay / git-run / view-bookmarks / tree / edit-file 各 handler 分派） =====
export function createGlobalKeydown(deps: GlobalKeydownDeps): (e: any) => void {
    // ── 段 1：弹层 / 菜单 / 顶层导航 ─────────────────────────────────────
    function handleOverlays(e: any, kb: any): SegResult {
        if (deps.keymap.is(kb, 'view.quickSwitch')) {
            if (deps.isDialogOpen()) return 'consumed';
            stop(e);
            deps.toggleQuickSwitch();
            return 'consumed';
        }
        if (deps.quickSwitch.open) {
            if (deps.handleQuickSwitchKey(e)) e.preventDefault();
            e.stopPropagation();
            return 'consumed';
        }
        if (deps.palette.isOpen()) {
            // 输入框内的键由 palette 自行处理，全局键屏蔽
            return 'consumed';
        }
        if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && deps.menuKeyMap[e.code]) {
            stop(e);
            deps.showMenuBar();
            deps.openMenuByKind(deps.menuKeyMap[e.code]);
            return 'consumed';
        }
        if (deps.keymap.is(kb, 'view.palette')) {
            stop(e);
            deps.palette.toggle();
            return 'consumed';
        }
        // 全局搜索：VS Code 风格下是 Ctrl+P / Ctrl+Shift+F；
        // CandySweet / IDEA 风格走双击 Shift（在 keyup 里结算，见 main.ts 的监听）。
        if (deps.keymap.is(kb, 'edit.globalSearch')) {
            stop(e);
            deps.openGlobalSearch();
            return 'consumed';
        }
        // Markdown 即时编辑的局部命令（Ctrl+B / Ctrl+I / Ctrl+0–6 / 引用列表等）：
        // 保留弹层与全局搜索的优先级，在侧栏、Git 及其他全局动作之前结算
        // （交接文档 §2；.md-live 冒泡阶段监听抢不过 window 捕获阶段的全局路由）。
        if (deps.markdownLiveCommand?.dispatch(e) === 'consumed') return 'consumed';
        if (deps.keymap.is(kb, 'view.sidebar')) {
            stop(e);
            deps.toggleSidebar();
            return 'consumed';
        }
        return 'none';
    }

    // ── 段 2：Git 与运行 ────────────────────────────────────────────────
    function handleGitAndRun(e: any, kb: any, key: string): SegResult {
        if (!deps.isDialogOpen() && deps.isGitAvailable() && !deps.isPlainTextEntryTarget()) {
            if (isAccel(e) && !e.altKey && !e.shiftKey && key === 'k') {
                stop(e);
                deps.gitPopOpenCommit();
                return 'consumed';
            }
            if (isAccel(e) && !e.altKey && !e.shiftKey && key === 't') {
                stop(e);
                deps.gitPopUpdateProject();
                return 'consumed';
            }
            if (isAccel(e) && e.shiftKey && !e.altKey && key === 'k') {
                stop(e);
                deps.gitPopPush();
                return 'consumed';
            }
            if (isAccel(e) && e.altKey && !e.shiftKey && key === 'n') {
                stop(e);
                deps.gitPopNewBranch();
                return 'consumed';
            }
        }
        if (!deps.isDialogOpen() && (deps.keymap.is(kb, 'run.current') || deps.keymap.is(kb, 'run.stop'))) {
            stop(e);
            if (deps.keymap.is(kb, 'run.stop')) deps.runController.stop();
            else deps.runController.run();
            return 'consumed';
        }
        if (!deps.isDialogOpen() && deps.keymap.is(kb, 'run.project')) {
            stop(e);
            deps.startRunProject();
            return 'consumed';
        }
        if (!deps.isDialogOpen() && deps.keymap.is(kb, 'run.panel')) {
            stop(e);
            deps.toggleDockView('run');
            return 'consumed';
        }
        return 'none';
    }

    // ── 段 3：视图 / AI / 书签（原链前段）──────────────────────────────
    function handleViewAndBookmarks(e: any, kb: any): SegResult {
        if (deps.keymap.is(kb, 'view.structure')) toggleSidebarViewAndStop(e, 'structure');
        else if (deps.keymap.is(kb, 'view.chats')) toggleSidebarViewAndStop(e, 'chats');
        else if (deps.keymap.is(kb, 'ai.togglePanel')) { stop(e); deps.toggleAIPanel(); }
        else if (deps.keymap.is(kb, 'ai.pickBrowserElement')) { stop(e); deps.pickBrowserElement(); }
        else if (deps.keymap.is(kb, 'file.openInNewWindow')) {
            stop(e);
            const file = deps.getFile();
            if (file && file.path) deps.openInNewWindows([file.path]);
        } else if (deps.keymap.is(kb, 'edit.nextBookmark') && !inMemberTree(e)) { stop(e); deps.jumpBookmark(1); }
        else if (deps.keymap.is(kb, 'edit.bookmarkList')) { stop(e); deps.openBookmarkList(); }
        else if (deps.keymap.is(kb, 'edit.prevBookmark') && !inMemberTree(e)) { stop(e); deps.jumpBookmark(-1); }
        else return 'none';
        // 原链这一段的分支都没有 `return;`：命中即停止 else-if，但仍会落到插件快捷键。
        return 'matched';
    }

    function toggleSidebarViewAndStop(e: any, view: string) {
        stop(e);
        deps.toggleSidebarView(view);
    }

    // 焦点/目标在附加文件夹成员树里时，F2 / Shift+F2 归成员树（重命名），不能先被全局书签快捷键吃掉。
    function inMemberTree(e: any): boolean {
        const target = e && e.target;
        return !!(target && typeof target === 'object' && typeof target.closest === 'function' && target.closest('.workspace-member-tree'));
    }

    // ── 段 4：文件树 ────────────────────────────────────────────────────
    function handleTree(e: any, kb: any): SegResult {
        if (deps.keymap.is(kb, 'tree.delete')) {
            const selected = deps.treeShortcutSelection();
            if (selected && selected.length) {
                stop(e);
                deps.deleteExplorerEntries(selected);
            }
        } else if (deps.keymap.is(kb, 'tree.copy') || deps.keymap.is(kb, 'tree.cut') || deps.keymap.is(kb, 'tree.paste')) {
            const selected = deps.treeShortcutSelection();
            if (selected) {
                stop(e);
                if (deps.keymap.is(kb, 'tree.copy')) deps.setFileClipboard(selected, false);
                else if (deps.keymap.is(kb, 'tree.cut')) {
                    if (deps.getSettings().readOnlyMode) deps.flash('只读模式下不能剪切', true);
                    else deps.setFileClipboard(selected, true);
                } else {
                    if (deps.getSettings().readOnlyMode) deps.flash('只读模式下不能粘贴', true);
                    else {
                        const explorer = deps.getExplorer();
                        deps.pasteFileClipboard(explorer.getAnchor() || selected[selected.length - 1]);
                    }
                }
            }
        } else return 'none';
        return 'matched';
    }

    // ── 段 5：编辑 / 导航 / 文件（原链中段）─────────────────────────────
    function handleEditAndFile(e: any, kb: any): SegResult {
        if (deps.keymap.is(kb, 'edit.gotoLine')) {
            const mode = deps.getMode();
            if ((mode === 'code' || mode === 'text') && deps.getFile() && !deps.isDialogOpen()) {
                stop(e);
                deps.openGotoDialog();
            }
        } else if (deps.keymap.is(kb, 'edit.copyJsonPath')) {
            // Alt+Shift+P：复制光标处 JSON 路径（可用性与编排全在 editor/json-path-copy）
            if (!deps.isDialogOpen() && deps.jsonPathCopy.canCopyJsonPath()) {
                stop(e);
                deps.jsonPathCopy.copyJsonPath();
            }
        } else if (deps.keymap.is(kb, 'edit.navBack') || deps.keymap.is(kb, 'edit.navForward')) {
            // 按实际方向判栈（联合判定会在「back 栈空但 forward 非空」时吞掉 Alt+←）；
            // 该向栈空时不拦截默认行为
            const wantsBack = deps.keymap.is(kb, 'edit.navBack');
            const canNav = wantsBack ? deps.navHistory.canBack() : deps.navHistory.canForward();
            if (!deps.isDialogOpen() && canNav) {
                stop(e);
                if (wantsBack) deps.navHistory.back();
                else deps.navHistory.forward();
            }
        } else if (deps.keymap.is(kb, 'edit.format')) { stop(e); deps.formatDocument(); }
        else if (deps.keymap.is(kb, 'file.newBrowserTab')) { stop(e); deps.openBrowserTab('about:blank'); }
        else if (deps.keymap.is(kb, 'file.newMemo')) { stop(e); deps.openMemoTab(); }
        else if (deps.keymap.is(kb, 'file.saveAs')) { stop(e); deps.saveAs(); }
        else if (deps.keymap.is(kb, 'file.save')) { stop(e); deps.save(); }
        else if (deps.keymap.is(kb, 'file.newWindow')) { stop(e); deps.openNewWindow(); }
        else if (deps.keymap.is(kb, 'file.reopenTab')) { stop(e); deps.reopenClosedTab(); }
        else if (deps.keymap.is(kb, 'view.jsonQuery')) { stop(e); deps.openJsonQuery(); }
        else if (deps.keymap.is(kb, 'file.new')) { stop(e); deps.newDocument(); }
        else if (deps.keymap.is(kb, 'file.closeTab')) {
            stop(e);
            const file = deps.getFile();
            if (file) deps.requestCloseDoc(file);
        } else if (deps.keymap.is(kb, 'file.settings')) { stop(e); deps.openSettings('general'); }
        else if (deps.keymap.is(kb, 'edit.toggleBookmark')) {
            // F11：切换行书签（全屏不再绑定快捷键）
            stop(e);
            deps.toggleBookmark();
        } else return 'none';
        return 'matched';
    }

// ===== 面板 / 撤销 / 查找 / 缩放与插件快捷键（handlePanelUndoFind / handleUndo / handleFind / handleZoomAndEscape / handlePluginShortcut） =====
    // ── 段 6：底部面板 / 打开 / 撤销 / 查找 ─────────────────────────────
    function handlePanelUndoFind(e: any, kb: any): SegResult {
        if (deps.keymap.is(kb, 'view.closeDockPanel')) {
            // Shift+Esc（JetBrains 语义）：底部面板打开时收起；面板未开或对话框打开时不拦截
            if (deps.isDialogOpen() || !deps.terminalUI.open) return 'consumed';
            stop(e);
            // 终端独立窗口只有一个面板：收起等于一块空白窗口，改为关窗
            if (deps.isTerminalWindowMode()) {
                try {
                    const rt = deps.getRuntime();
                    if (rt && rt.WindowClose) rt.WindowClose();
                } catch (e2) {}
                return 'consumed';
            }
            deps.toggleTerminalPanel(false);
            return 'matched';
        }
        if (deps.keymap.is(kb, 'view.terminal')) { stop(e); deps.toggleDockView('terminal'); return 'matched'; }
        if (deps.keymap.is(kb, 'view.debug')) {
            // F12：底部面板切换到调试控制台（仅开发者模式）
            if (!deps.isDeveloperMode()) return 'consumed';
            stop(e);
            deps.toggleDockView('debug');
            return 'matched';
        }
        if (deps.keymap.is(kb, 'file.open')) { stop(e); deps.openDialog(); return 'matched'; }
        if (deps.keymap.is(kb, 'edit.undo')) return handleUndo(e, true);
        if (deps.keymap.is(kb, 'edit.redo')) return handleUndo(e, false);
        if (deps.keymap.is(kb, 'edit.find')) return handleFind(e);
        return 'none';
    }

    function handleUndo(e: any, undo: boolean): SegResult {
        if (deps.isPlainTextUndoTarget()) return 'consumed';
        if (deps.handleExplorerUndoKey(e)) return 'consumed';
        stop(e);
        if (undo) deps.doUndo();
        else deps.doRedo();
        return 'matched';
    }

    function handleFind(e: any): SegResult {
        if (deps.isDialogOpen()) return 'consumed';
        const active = deps.getActiveElement();
        const inFind = active === deps.els.findInput;
        const inEditor = !!active && ((active.closest && active.closest('.ace_editor')) ||
            (active.matches && active.matches('textarea.jsoneditor-text')));
        if (!inFind && !inEditor && deps.isTypingTarget()) return 'consumed';
        stop(e);
        if (inFind) {
            deps.els.findInput.select();
            return 'consumed';
        }
        deps.openFindBar();
        return 'matched';
    }

    // ── 段 7：缩放与 Escape（原链尾段）──────────────────────────────────
    function handleZoomAndEscape(e: any, kb: any): SegResult {
        if (isAccel(e) && (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd' ||
            e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract')) {
            const vplus = e.key === '+' || e.key === '=' || e.code === 'NumpadAdd';
            const file = deps.getFile();
            const mode = deps.getMode();
            if (mode === 'image' && file && file.image) {
                stop(e);
                deps.zoomImageBy(file, vplus ? -1 : 1);
                return 'consumed';
            }
            if (mode === 'table' && file && file.format && file.format.table) {
                stop(e);
                deps.zoomCsvTable(file, vplus ? -1 : 1);
                return 'consumed';
            }
            if (mode === 'render' && file && deps.isSvgDoc(file)) {
                stop(e);
                deps.zoomSvgRenderBy(file, vplus ? -1 : 1);
                return 'consumed';
            }
            stop(e);
            if (!deps.hasEditor() || !file || mode !== 'tree' || !file.format || file.format.rawOnly) return 'consumed';
            const plus = e.key === '+' || e.key === '=' || e.code === 'NumpadAdd';
            if (e.shiftKey) {
                if (plus) deps.expandAllWithGuard(file);
                else deps.collapseAllEditor();
            } else {
                deps.toggleFocusedNode(plus ? 'expand' : 'collapse');
            }
            return 'consumed';
        }
        if (e.key === 'Escape') {
            // 全局弹层栈接管 Esc：一次只退栈顶层。栈让路时也不能兜底，否则
            // 「Esc 只清搜索词」会连带关掉整个设置窗——只在栈真空时兜一次设置对话框族。
            if (deps.overlayStack.dispatchEscape(e)) return 'consumed';
            if (deps.overlayStack.size() === 0) deps.closeTopDialog();
            return 'matched';
        }
        return 'none';
    }

    function handlePluginShortcut(e: any, kb: any) {
        // 插件命令快捷键：内置键位优先——走到这里说明没命中任何内置动作。
        // 对话框打开或正在输入框里打字时不触发，避免抢走正常输入。
        if (deps.isDialogOpen() || deps.isTypingTarget()) return;
        const env = deps.pluginCommandEnv();
        const cmd = deps.matchCommandShortcut(deps.getPluginCommands(), kb, env);
        if (!cmd) return;
        stop(e);
        deps.runPluginCommand(cmd);
    }

    return function handleKeydown(e: any) {
        if (deps.isGlobalSearchOpen()) return;
        // 双击 Shift 判定：每个 keydown 都喂给状态机（中间按任意键要能清零配对）。
        // 这里只更新状态，真正触发在 keyup 结算——保证是两次完整的「按下 + 抬起」。
        deps.shiftDoubleTap.onKeyDown(e);
        if (e.key === 'Shift' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) return;
        // 快捷键风格查表：事件归一化成 'Ctrl+Shift+P' 这样的组合串，再按当前风格命中动作。
        // 风格（settings.keyStyle）切换后索引重建，这里立即按新风格生效。
        const kb = deps.keymap.combo(e);
        const key = e.key.toLowerCase();

        const segments = [
            () => handleOverlays(e, kb),
            () => handleGitAndRun(e, kb, key),
            () => handleViewAndBookmarks(e, kb),
            () => handleTree(e, kb),
            () => handleEditAndFile(e, kb),
            () => handlePanelUndoFind(e, kb),
            () => handleZoomAndEscape(e, kb),
        ];
        for (const seg of segments) {
            const result = seg();
            if (result === 'consumed') return;
            if (result === 'matched') break;
        }
        handlePluginShortcut(e, kb);
    };
}
