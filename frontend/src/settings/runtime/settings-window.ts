// settings/settings-window.ts：窗口与只读模式（settings-ui 的「窗口与只读模式」分节）。
//
// P2 第二个分节。与字数统计节同样的判据：本节的状态（三个「已应用值」缓存）只被
// 本节函数读写，与其余分节零共享。搬出来之后 applySettings / toggleXxx 这些跨节的
// 出口仍留在 settings-ui，由它调用本节的 apply* 系列。
//
// 两个必须保留的行为（改之前先读）：
//   1. applyAlwaysOnTop 带「值未变就不调运行时」守卫——Wails 的 SetAlwaysOnTop 落到
//      SetWindowPos(HWND_TOPMOST, 无 SWP_NOACTIVATE/NOZORDER) 会把窗口无条件提到本档
//      Z 序最顶（win32 实测，非 MSDN 文档语义）。不设防的话，点任一窗口的侧边栏图标都会
//      让另一个窗口跳到前台再被回声顶回来，表现为两窗来回闪一下。
//   2. applyReadOnlyMode 的 appliedReadOnly 守卫同理：它要跨 doc 遍历并可能触发整表重绘。

import {isDocReadOnly} from '../../core/readonly.ts';

export type SettingsWindowDoc = {
    binary?: boolean;
    large?: boolean;
    format?: any;
    tableEl?: any;
    pane?: HTMLElement | null;
    editor?: {
        aceEditor?: {
            getSession: () => {setUseWrapMode: (v: boolean) => void};
            setUseWrapMode?: (v: boolean) => void;
            resize?: () => void;
            setDisplayIndentGuides?: (v: boolean) => void;
            setHighlightIndentGuides?: (v: boolean) => void;
            setReadOnly?: (v: boolean) => void;
            renderer?: {updateFull: (force: boolean) => void};
            [k: string]: any;
        };
        // doc.editor 是同一个 JSONEditor 实例（editor-groups 的 createDocEditor：doc.editor = ed）：
        // 别的视图模块按自己的用法声明它的其它方法（mode-switch 的 setMode/setText）。这里补成
        // 可选成员，三种「doc 视图」才对同一个对象保持一致的说法，而不是互不相交的三个类型。
        setMode?: (mode: string) => void;
        setText?: (text: string) => void;
    } | null;
};

export type SettingsWindowDeps = {
    settings: () => any;
    getDocs: () => SettingsWindowDoc[];
    getFile: () => SettingsWindowDoc | null;
    getMode: () => string;
    rt: () => any;
    els: () => {lock?: HTMLElement | null};
    lockIcon: string;
    unlockIcon: string;
    flash: (message: string, isError?: boolean) => void;
    /** applySettings 本体（留在 settings-ui；本节只调用，不实现）。 */
    applySettings: () => void;
    cancelAutoSave: () => void;
    scheduleAutoSave: () => void;
    getDirty: () => boolean;
    syncRunButtonState: () => void;
    updateStatus: () => void;
    renderCsvTableView: (doc: any) => void;
};

export function createSettingsWindow(deps: SettingsWindowDeps) {
    function applyCodeWrap() {
        for (const doc of deps.getDocs()) {
            const ace = doc && doc.editor && doc.editor.aceEditor;
            if (!ace) continue;
            try {
                ace.getSession().setUseWrapMode.call(ace.getSession(), !!deps.settings().codeWrap);
            } catch (e) {}
        }
        const editor = deps.getFile();
        if (editor && editor.editor && editor.editor.aceEditor) {
            try {
                editor.editor.aceEditor.resize?.();
            } catch (e) {}
        }
    }

    function applyCodeGuides() {
        for (const doc of deps.getDocs()) {
            const ace = doc && doc.editor && doc.editor.aceEditor;
            if (!ace) continue;
            try {
                ace.setDisplayIndentGuides?.(!!deps.settings().codeGuides);
                ace.setHighlightIndentGuides?.(!!deps.settings().codeGuides);
                ace.renderer?.updateFull(true);
            } catch (e) {}
        }
    }

    // 置顶值未变就不调用运行时：applySettings 是高频出口（侧边栏切换、跨窗口
    // settings-changed 同步与发送方回声都会触发），而 Wails 的 SetAlwaysOnTop 落到
    // SetWindowPos(HWND_TOPMOST/NOTOPMOST, 无 SWP_NOACTIVATE/NOZORDER) 时会把窗口无条件提到
    // 本档 Z 序最顶——值没变也一样（win32 实测，非 MSDN 文档语义）。不设防的话，任何窗口点
    // 侧边栏图标都会让另一个窗口跳到前台、再被发送方回声顶回来，表现为两窗来回闪一下。
    let lastAppliedAlwaysOnTop: boolean | null = null;

    function applyAlwaysOnTop() {
        const next = !!deps.settings().alwaysOnTop;
        if (lastAppliedAlwaysOnTop === next) return;
        const rt = deps.rt();
        if (!rt || !rt.WindowSetAlwaysOnTop) return;
        try {
            rt.WindowSetAlwaysOnTop(next);
            lastAppliedAlwaysOnTop = next;
        } catch (e) {}
    }

    let rtFullscreen = false;

    async function syncFullscreenState() {
        const rt = deps.rt();
        if (!rt || !rt.WindowIsFullscreen) return;
        try {
            rtFullscreen = !!(await rt.WindowIsFullscreen());
        } catch (e) {}
    }

    async function toggleFullscreen() {
        const rt = deps.rt();
        if (!rt || !rt.WindowFullscreen) return;
        await syncFullscreenState();
        try {
            if (rtFullscreen) {
                rt.WindowUnfullscreen();
                rtFullscreen = false;
            } else {
                rt.WindowFullscreen();
                rtFullscreen = true;
            }
            deps.flash('全屏：' + (rtFullscreen ? '开' : '关'));
        } catch (e) {
            deps.flash('全屏切换失败：' + e, true);
        }
    }

    function toggleAlwaysOnTop() {
        deps.settings().alwaysOnTop = !deps.settings().alwaysOnTop;
        deps.applySettings();
        deps.flash('窗口置顶：' + (deps.settings().alwaysOnTop ? '开' : '关'));
    }

    function toggleCodeWrap() {
        deps.settings().codeWrap = !deps.settings().codeWrap;
        deps.applySettings();
        deps.flash('代码视图自动换行：' + (deps.settings().codeWrap ? '开' : '关'));
    }

    let appliedReadOnly: boolean | null = null;

    function updateLockButton() {
        const locked = !!deps.settings().readOnlyMode;
        const lock = deps.els().lock;
        if (lock) {
            lock.classList.toggle('locked', locked);
            lock.setAttribute('aria-pressed', String(locked));
            lock.dataset.tip = locked ? '解除只读锁定' : '只读锁定';
            lock.innerHTML = locked ? deps.lockIcon : deps.unlockIcon;
        }
    }

    function installReadOnlyGuards(pane: HTMLElement | null, doc: SettingsWindowDoc | null) {
        if (!pane) return;
        // 每次事件都重新求值：标签页只读锁可以在不刷新编辑器的情况下切换。
        const locked = () => isDocReadOnly(doc as any, deps.settings());
        // e.target 按事件目标可能是非 Element 节点（文本节点等）先收窄，再沿用原有 closest 探测
        const inTreeField = (target: EventTarget | null) => {
            const el = target as Element | null;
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
            const target = e.target as Element | null;
            if (target && target.closest && target.closest('.jsoneditor-tree')) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
    }

    function applyReadOnlyToDoc(doc: SettingsWindowDoc | null) {
        if (!doc || !doc.editor) return;
        const locked = isDocReadOnly(doc as any, deps.settings());
        if (doc.editor.aceEditor) {
            try {
                doc.editor.aceEditor.setReadOnly?.(!!(doc.large || doc.binary || locked));
            } catch (e) {}
        }
        if (doc.pane) {
            doc.pane.classList.toggle('app-readonly', locked);
            const liveMarkdown = doc.pane.querySelector<HTMLElement>('.md-live');
            if (liveMarkdown) liveMarkdown.contentEditable = locked ? 'false' : 'plaintext-only';
            const liveCell = liveMarkdown?.querySelector<HTMLElement>('.md-live-cell-active');
            if (liveCell) liveCell.contentEditable = locked ? 'false' : 'true';
            const textarea = doc.pane.querySelector('textarea.jsoneditor-text') as HTMLTextAreaElement | null;
            if (textarea) textarea.readOnly = locked || !!doc.binary;
            (doc.pane.querySelectorAll('.jsoneditor-tree input, .jsoneditor-tree select') as NodeListOf<HTMLInputElement | HTMLSelectElement>).forEach((control) => {
                control.disabled = locked;
            });
            if (doc.format && doc.format.table && doc.tableEl && doc.pane.classList.contains('table-active')) {
                deps.renderCsvTableView(doc);
            }
        }
    }

    function applyReadOnlyMode() {
        deps.syncRunButtonState();
        updateLockButton();
        const locked = !!deps.settings().readOnlyMode;
        if (appliedReadOnly === locked) return;
        appliedReadOnly = locked;
        document.documentElement.classList.toggle('app-locked', locked);
        for (const doc of deps.getDocs()) applyReadOnlyToDoc(doc);
        if (deps.getFile()) deps.updateStatus();
        if (locked) deps.cancelAutoSave();
        else if (deps.settings().autoSave && deps.getDirty()) deps.scheduleAutoSave();
    }

    return {
        /** 全屏状态缓存（main.js 解构需要）。 */
        get rtFullscreen() { return rtFullscreen; },
        applyAlwaysOnTop,
        applyCodeGuides,
        applyCodeWrap,
        applyReadOnlyMode,
        applyReadOnlyToDoc,
        installReadOnlyGuards,
        syncFullscreenState,
        toggleAlwaysOnTop,
        toggleCodeWrap,
        toggleFullscreen,
        updateLockButton,
    };
}
