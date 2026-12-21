// shell/shortcut-router.ts：全局快捷键分发的「目标判定」前置层。
//
// 从 main.js 搬出（P1）：这 8 个函数是快捷键分发的判断题——当前焦点能不能
// 被全局快捷键抢、Ctrl+Z/Y 该走谁的历史栈、文件树有没有选中项。它们原先散在组合根里，
// 与初始化顺序混在一起；本身没有状态，只读 DOM 与几个外部实例。
//
// 判定口径（改之前先读）：
//   · isTypingTarget —— 普通输入控件与 Ace 都算「正在打字」
//   · isPlainTextUndoTarget —— Ctrl+Z/Y 交给控件自己的撤销栈（Ace / jsoneditor 除外）
//   · isPlainTextEntryTarget —— 编辑器内允许 Git 快捷键（Ace 不算纯文本输入）
//   · isExplorerUndoTarget —— 文件树聚焦时撤销走 explorerOps（删除可从回收站还原）

export type ShortcutRouterDeps = {
    // 全部用 getter：本模块在组合根靠前处创建，而依赖可能声明在更后面。
    /** 查找栏状态（editor/find-bar.ts 持有）。 */
    findState: () => {open: boolean};
    findTarget: () => any;
    closeFindBar: (opts?: any) => void;
    ensureFindBarHost: () => void;
    runFind: (opts?: any) => void;
    /** 对话框遮罩（判断是否有模态挡在前面）。 */
    elsDialogs: () => {mask: HTMLElement};
    /** 文件树实例；未初始化时为空。 */
    explorer: () => any;
    explorerOps: () => {undoExplorer: () => void; redoExplorer: () => void};
};

export function createShortcutRouter(deps: ShortcutRouterDeps) {
    function updateSearchState() {
        if (!deps.findState().open) return;
        if (!deps.findTarget()) {
            deps.closeFindBar({keepFocus: true});
            return;
        }
        deps.ensureFindBarHost();
        deps.runFind({keepIndex: true});
    }

    function isDialogOpen() {
        return !deps.elsDialogs().mask.classList.contains('hidden');
    }

    function isTypingTarget() {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return false;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
        if (el.isContentEditable) return true;
        return !!(el.closest && el.closest('.ace_editor'));
    }

    // Ctrl+Z / Ctrl+Y：普通文本输入控件（AI 输入框、设置项、查找框等）的撤销交给控件自己的撤销栈，
    // 别被全局快捷键抢去做编辑器 undo/redo；Ace / jsoneditor 仍走 doUndo/doRedo（含空栈回退已保存态）。
    function isPlainTextUndoTarget() {
        if (!isTypingTarget()) return false;
        const active = document.activeElement as HTMLElement | null;
        if (!active) return false;
        if (active.closest && active.closest('.ace_editor')) return false;
        if (active.closest('.md-live')) return false;
        if (active.matches && active.matches('textarea.jsoneditor-text')) return false;
        return true;
    }

    // 文件树聚焦时 Ctrl+Z/Y 走 explorerOps 的操作历史（删除可从回收站还原），而不是编辑器撤销。
    // 必须在捕获层拦截器和冒泡层全局快捷键之前判定。
    function isExplorerUndoTarget() {
        const explorer = deps.explorer();
        return !!(explorer && explorer.hasFocus && explorer.hasFocus());
    }

    function handleExplorerUndoKey(e: KeyboardEvent) {
        if (!isExplorerUndoTarget()) return false;
        const key = (e.key || '').toLowerCase();
        const redo = key === 'y' || (key === 'z' && e.shiftKey);
        if (!redo && key !== 'z') return false;
        e.preventDefault();
        e.stopPropagation();
        if (redo) deps.explorerOps().redoExplorer();
        else deps.explorerOps().undoExplorer();
        return true;
    }

    // 编辑器（Ace 隐藏输入框）不算纯文本输入，允许编辑器内使用 Git 快捷键
    function isPlainTextEntryTarget() {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return false;
        if (el.closest && el.closest('.ace_editor')) return false;
        const tag = (el.tagName || '').toLowerCase();
        return tag === 'input' || tag === 'textarea' || tag === 'select' || !!el.isContentEditable;
    }

    function treeShortcutSelection() {
        // 焦点在附加文件夹（成员树）里时，复制 / 剪切 / 粘贴由成员树自己处理：
        // 主文件树的选择不能抢走这组快捷键。
        if (document.querySelector('.workspace-member-tree[data-active="1"]')) return null;
        const explorer = deps.explorer();
        const selected = explorer && explorer.getSelection();
        if (!selected || !selected.length || !explorer.hasFocus() || isTypingTarget() || isDialogOpen()) return null;
        return selected;
    }

    return {
        handleExplorerUndoKey,
        isDialogOpen,
        isExplorerUndoTarget,
        isPlainTextEntryTarget,
        isPlainTextUndoTarget,
        isTypingTarget,
        treeShortcutSelection,
        updateSearchState,
    };
}
