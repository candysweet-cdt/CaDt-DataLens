// editor/bookmark-ui.ts：书签的 UI 入口（总览 / 列表 / 清除 / 删除 / 跳转）。
//
// 从 main.js 搬出（2026-12 P1）。与 editor/bookmark-actions.ts 的分工：
//   · bookmark-actions.ts —— app_control 动作的执行体（list_bookmarks / add_bookmark / …）
//   · 本文件 —— 菜单 / 快捷键 / 面板按钮触发的 UI 动作
//
// 口径（沿用原注释）：书签随会话快照只持久化打开中的标签页，聚合与增删只针对打开中的文档；
// path 指到未打开文件时先打开（add/goto），未打开文件的删除直接报错。
import {bookmarkOverview} from './bookmark-list.ts';

export type BookmarkUiDeps = {
    getFile: () => any;
    getDocs: () => unknown[];
    findDocByPath: (path: string) => any;
    openPaths: (paths: string[]) => Promise<void>;
    selectLineInDoc: (doc: any, line: number) => Promise<any>;
    openQuickSwitchAt: (pane: string) => void;
    clearDocBookmarks: (doc: any) => number;
    removeBookmarkAt: (doc: any, row: number) => {existed?: boolean};
    rememberDocView: (doc: any) => void;
    flash: (message: string, isError?: boolean) => void;
};

export function createBookmarkUi(deps: BookmarkUiDeps) {
    function bookmarkOverviewForUI() {
        return bookmarkOverview(deps.getDocs());
    }

    function openBookmarkList() {
        deps.openQuickSwitchAt('bookmarks');
    }

    function clearDocBookmarksCurrent() {
        const file = deps.getFile();
        if (!file) {
            deps.flash('当前没有打开的文件');
            return;
        }
        const count = deps.clearDocBookmarks(file);
        if (!count) {
            deps.flash('当前文件没有书签');
            return;
        }
        deps.rememberDocView(file);
        deps.flash('已清除 ' + count + ' 个书签');
    }

    function removeBookmarkEntry(entry: any) {
        const doc = deps.findDocByPath(entry && entry.path);
        if (!doc) return false;
        const result = deps.removeBookmarkAt(doc, Number(entry && entry.row) || 0);
        if (result.existed) deps.rememberDocView(doc);
        return result.existed;
    }

    async function jumpBookmarkEntry(entry: any) {
        const path = entry && entry.path;
        if (!path) return;
        await deps.openPaths([path]);
        const doc = deps.findDocByPath(path);
        if (doc) await deps.selectLineInDoc(doc, (Number(entry && entry.row) || 0) + 1);
    }

    return {bookmarkOverviewForUI, clearDocBookmarksCurrent, jumpBookmarkEntry, openBookmarkList, removeBookmarkEntry};
}
