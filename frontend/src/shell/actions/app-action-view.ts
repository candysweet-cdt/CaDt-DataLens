// shell/app-action-view.ts：app_control 视图/导航/书签动作（main.js 拆分 MB7c）。
// set_view / goto_line / list_bookmarks / add_bookmark / remove_bookmark / clear_bookmarks /
// goto_bookmark / toggle_sidebar / set_sidebar_view / toggle_terminal / set_dock_view
// 十一个 case 的执行体，从 runAppAction 的 switch 迁入（查表直达）。
type AnyFn = (...args: any[]) => any;
type AppViewDeps = {
    switchMode: AnyFn; appActionDocInfo: AnyFn; selectLineInDoc: AnyFn; toggleSidebarView: AnyFn;
    currentSidebarView: () => string; switchSidebarView: AnyFn; applySettings: AnyFn;
    toggleDockView: AnyFn; getDockView: () => string; setDockView: AnyFn; applyDockView: AnyFn;
    toggleTerminalPanel: AnyFn;
    file: () => any; editor: () => any; settings: () => Record<string, any>;
    terminalUI: () => any; currentMode: () => string;
    // getter 活引用（main.ts 传 `() => bookmarkActions`）：对象直传会让五个书签动作在调用那一刻才炸
    bookmarkActions: () => any;
    setShowSidebar: (v: boolean) => void;
};

export function createAppViewActions(deps: AppViewDeps): Record<string, (p: any, ctx: any) => any> {
    // 构造期 fail-fast：把对象当 getter 传进来时五个书签动作会同时静默失效（2026-12-05 实机走查命中）
    if (typeof deps.bookmarkActions !== 'function') {
        throw new Error('createAppViewActions: deps.bookmarkActions 必须是 getter（() => bookmarkActions），不能直传对象');
    }
    return {
        set_view: (p) => {
            const mode = String(p.mode || '').trim();
            if (!mode) throw new Error('set_view 需要 mode');
            if (!deps.file() || !deps.editor()) throw new Error('当前没有打开的文件');
            deps.switchMode(mode);
            return {activeFile: deps.appActionDocInfo(deps.file()), mode: deps.file().mode || deps.currentMode()};
        },
        goto_line: async (p) => {
            const line = Math.round(Number(p.line));
            if (!line || line < 1) throw new Error('goto_line 需要正整数 line');
            if (!deps.file()) throw new Error('当前没有打开的文件');
            if (deps.file().binary) throw new Error('当前文档是二进制或图片文件，没有行号可定位');
            const column = Math.max(0, Math.round(Number(p.column) || 0));
            const landed = await deps.selectLineInDoc(deps.file(), line, column);
            if (!landed) throw new Error('当前文档不支持按行定位（该视图没有行号）');
            const result: Record<string, any> = {file: deps.file().name, line: landed.line, column: landed.column};
            if (landed.clamped) {
                result.requestedLine = landed.requestedLine;
                if (landed.requestedColumn && landed.requestedColumn !== landed.column) {
                    result.requestedColumn = landed.requestedColumn;
                }
                result.note = '请求位置超出范围（共 ' + landed.lineCount + ' 行），已定位到第 ' + landed.line + ' 行';
            }
            return result;
        },
        // ===== 书签（跨文件行书签；执行体拆到 deps.editor()/bookmark-actions.js，phase4 M2）=====
        list_bookmarks: (p) => {
            return deps.bookmarkActions().listBookmarks();
        },
        add_bookmark: (p) => {
            return deps.bookmarkActions().addBookmark(p);
        },
        remove_bookmark: (p) => {
            return deps.bookmarkActions().removeBookmark(p);
        },
        clear_bookmarks: (p) => {
            return deps.bookmarkActions().clearBookmarks(p);
        },
        goto_bookmark: (p) => {
            return deps.bookmarkActions().gotoBookmark(p);
        },
        toggle_sidebar: (p) => {
            deps.toggleSidebarView(['files', 'git', 'structure', 'chats'].includes(p.view) ? p.view : deps.settings().sidebarView || 'files');
            return {sidebar: {visible: !!deps.settings().showSidebar, view: deps.currentSidebarView()}};
        },
        set_sidebar_view: (p) => {
            if (!['files', 'git', 'structure'].includes(p.view)) throw new Error('set_sidebar_view 需要 view = files / git / structure');
            deps.switchSidebarView(p.view);
            if (!deps.settings().showSidebar) {
                deps.setShowSidebar(true);
                deps.applySettings();
            }
            return {sidebar: {visible: !!deps.settings().showSidebar, view: deps.currentSidebarView()}};
        },
        toggle_terminal: (p) => {
            deps.toggleDockView('terminal');
            return {terminal: {open: !!(deps.terminalUI() && deps.terminalUI().open), view: deps.getDockView()}};
        },
        set_dock_view: (p) => {
            // 底部面板切换内容（terminal / debug / run / graph）；面板收起时一并打开
            const view = String(p.view || '').trim().toLowerCase();
            if (!['terminal', 'debug', 'run', 'graph'].includes(view)) {
                throw new Error('view 只能是 terminal / debug / run / graph');
            }
            deps.setDockView(view);
            deps.applyDockView();
            if (deps.terminalUI() && !deps.terminalUI().open) deps.toggleTerminalPanel(true);
            return {terminal: {open: !!(deps.terminalUI() && deps.terminalUI().open), view: deps.getDockView()}};
        },
    };
}
