// editor/undo-guard.ts：Ctrl+Z 捕获拦截（main.js 拆分 MB6）。
// 代码模式下 ace 聚焦会吞掉空撤销栈的 Ctrl+Z（静默无反应）；这里在捕获阶段先判空栈+脏，
// 直接回退到已保存状态。安装一次，deps 状态用 getter 延迟求值。
type AnyFn = (...args: any[]) => any;
type UndoGuardDeps = {
    isPlainTextUndoTarget: AnyFn;
    handleExplorerUndoKey: AnyFn;
    revertDocToSaved: AnyFn;
    isDocReadOnly: AnyFn;
    get currentMode(): string;
    get editor(): any;
    get file(): any;
    get settings(): any;
};

export function installUndoGuard(deps: UndoGuardDeps) {
    window.addEventListener('keydown', (e) => {
        if (!e.ctrlKey || e.shiftKey || e.altKey) return;
        if ((e.key || '').toLowerCase() !== 'z') return;
        if (deps.isPlainTextUndoTarget()) return;
        if (deps.handleExplorerUndoKey(e)) return;
        if (deps.currentMode !== 'code' || !deps.editor || !deps.editor.aceEditor || deps.isDocReadOnly(deps.file, deps.settings)) return;
        let um = null;
        try { um = deps.editor.aceEditor.session.getUndoManager(); } catch (err) { return; }
        if (um && um.hasUndo()) return;
        e.preventDefault();
        e.stopPropagation();
        if (deps.file && deps.file.dirty) deps.revertDocToSaved(deps.file);
    }, true);
}
