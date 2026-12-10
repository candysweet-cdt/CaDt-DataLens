// mode-switch.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {showPatchView, hidePatchView} from '../editor/patch-view.ts';
import {isPluginViewMode} from '../plugin/registries/plugin-viewers.ts';

// 活动文档的最小面（覆盖层切换与 render/patch 退场；editor/bases/format 为本模块
// 无守卫解引用键，故必选）。
type ModeSwitchDoc = {
    splitActive?: boolean;
    sqlActive?: boolean;
    image?: boolean;
    video?: boolean;
    audio?: boolean;
    /** 文档视图种类（docx / xlsx / pptx / archive），空串 = 不挂文档视图 */
    document?: string;
    /** PDF 视图标记 */
    pdf?: boolean;
    /** 3D 模型标记 */
    model?: boolean;
    binary?: boolean;
    loading?: boolean;
    dirty?: boolean;
    rawText?: string;
    text?: string;
    bases: Record<string, string>;
    mode?: string;
    _svgSrcText?: string;
    // 编辑器面板根（jsoneditor pane / 各覆盖视图挂载点），滚动容器探测用
    pane?: HTMLElement | null;
    // Markdown 预览滚动容器与持久真源（editor-split-preview 的 createMarkdownPreview 挂上）
    previewScroll?: HTMLElement | null;
    previewScrollTop?: number;
    format: ModeSwitchFormat;
    editor: { setMode: (mode: string) => void; setText: (text: string) => void; aceEditor?: any; };
};
// 当前格式引擎的最小面（formats.js 门面）。
type ModeSwitchFormat = {
    id?: string;
    name?: string;
    patch?: boolean;
    preview?: boolean;
    table?: boolean;
    parse: (text: string) => unknown;
    stringify: (value: unknown) => string;
};
// 编辑器门面的最小面（editor-groups）。
type ModeSwitchEditorLike = {
    setMode: (mode: string) => void;
    setText: (text: string) => void;
    getText: () => string;
    get: () => unknown;
    set: (value: unknown) => void;
    aceEditor?: unknown;
};
type ModeSwitchDeps = {
    currentMode: string;
    file?: ModeSwitchDoc | null;
    editor?: ModeSwitchEditorLike | null;
    dirty?: boolean;
    activityLog: { log: (action: string, target: string, meta?: Record<string, unknown>) => void; };
    refreshPatchMarkers: (doc: ModeSwitchDoc) => void;
    enterSplitView: (doc: ModeSwitchDoc) => void;
    exitSplitView: (doc: ModeSwitchDoc) => void;
    enterSqlView: (doc: ModeSwitchDoc | null | undefined) => void;
    closeSqlView: (doc: ModeSwitchDoc) => void;
    enterPluginView: (doc: ModeSwitchDoc, mode: string) => void;
    hidePluginView: (doc: ModeSwitchDoc) => void;
    enterImageView: (doc: ModeSwitchDoc) => void;
    enterVideoView: (doc: ModeSwitchDoc) => void;
    enterAudioView: (doc: ModeSwitchDoc) => void;
    enterDocumentView: (doc: ModeSwitchDoc) => void;
    enterPdfView: (doc: ModeSwitchDoc) => void;
    enterModelView: (doc: ModeSwitchDoc) => void;
    hideVideoView: (doc: ModeSwitchDoc) => void;
    hideAudioView: (doc: ModeSwitchDoc) => void;
    hideDocumentView: (doc: ModeSwitchDoc) => void;
    hidePdfView: (doc: ModeSwitchDoc) => void;
    hideModelView: (doc: ModeSwitchDoc) => void;
    enterBinaryView: (doc: ModeSwitchDoc) => void;
    enterTextView: (doc: ModeSwitchDoc) => void;
    enterMarkdownPreview: (doc: ModeSwitchDoc, mode?: 'preview' | 'md-live') => void;
    enterHtmlPreview: (doc: ModeSwitchDoc) => void;
    leaveHtmlPreview: (doc: ModeSwitchDoc, mode: string) => void;
    leaveMarkdownPreview: (doc: ModeSwitchDoc, mode: string) => void;
    enterSvgRender: (doc: ModeSwitchDoc) => void;
    hideSvgRender: (doc: ModeSwitchDoc) => void;
    enterCsvTable: (doc: ModeSwitchDoc) => void;
    leaveCsvTable: (doc: ModeSwitchDoc, mode: string) => void;
    isHtmlDoc: (doc: ModeSwitchDoc) => boolean;
    isSvgDoc: (doc: ModeSwitchDoc) => boolean;
    updateStatus: () => void;
    updateSearchState: () => void;
    applyReadOnlyToDoc: (doc: ModeSwitchDoc) => void;
    applyAceMode: () => void;
    scheduleGitGutter: (doc: ModeSwitchDoc, ms: number) => void;
    hookCodeFoldRanges: (ace: unknown) => void;
    hookMultiCursor: (ace: unknown) => void;
    flash: (message: string, isError?: boolean) => void;
    patchViewContext: () => unknown;
};

// ---- 视图切换滚动位置保持（纯函数部分，可单测）----
// jsoneditor 的 setText 内部是 aceEditor.setValue(e, -1)（navigateFileStart：光标/滚动
// 归零），setMode 更是整编辑器重建；预览/树/表格切回来时源码视图因此置顶。
// 切换前捕获源视图滚动快照，切换后按目标视图恢复：同类容器（Ace↔Ace、DOM↔DOM）用
// 精确像素，跨容器用比例映射——tree 的 pretty-print、CSV 行高、Markdown 渲染高度都
// 和源码不同，只有比例才有对应关系（口径与分屏滚动同步一致）。
// 图片/二进制/音视频/SVG 渲染/HTML iframe 预览与文本没有可映射的内容坐标，不参与；
// 分屏有自己的双向滚动同步，也不参与。

// 滚动快照：kind 标记容器类型（ace=Ace 会话像素，el=普通可滚动容器像素），
// top/max 为该容器内的滚动位置与最大滚动量。
export type SwitchScrollSnap = {kind: 'ace' | 'el'; top: number; max: number};

// 与文本没有可映射内容坐标的视图（及自带滚动同步的覆盖层）不参与滚动保持
export function isScrollExcludedMode(mode: string): boolean {
    return mode === 'image' || mode === 'video' || mode === 'audio' || mode === 'document' || mode === 'pdf' || mode === 'model' || mode === 'binary' ||
        mode === 'render' || mode === 'split' || mode === 'sql' || mode === 'patch' ||
        isPluginViewMode(mode);
}

// snap（源容器）→ 目标容器滚动值：同类取精确像素（钳到目标 max），跨类按比例映射
export function mapSwitchScrollTop(snap: SwitchScrollSnap, targetKind: 'ace' | 'el', targetMax: number): number {
    if (targetMax <= 0) return 0;
    const top = snap.kind === targetKind
        ? snap.top
        : (snap.max > 0 ? snap.top / snap.max : 0) * targetMax;
    return Math.max(0, Math.min(Math.round(top), targetMax));
}

/** @param {ModeSwitchDeps} deps */
export function createModeSwitch(deps: ModeSwitchDeps) {

// ---- 视图切换滚动位置保持（DOM 探测部分）----

// Ace 当前滚动快照（像素口径与 mdSyncScrollFromPreview 的换算一致）
function aceScrollSnap(doc: ModeSwitchDoc | null | undefined): SwitchScrollSnap | null {
    const ace = doc && doc.editor && doc.editor.aceEditor;
    if (!ace) return null;
    try {
        const top = Math.max(0, Math.round(ace.session.getScrollTop() || 0));
        const lineHeight = ace.renderer.lineHeight || 16;
        const scroller = ace.renderer.scroller || ace.container;
        const max = Math.max(0, Math.round(ace.session.getScreenLength() * lineHeight - scroller.clientHeight));
        if (max <= 0 && top <= 0) return null;
        return {kind: 'ace', top, max};
    } catch (e) {
        return null;
    }
}

// 普通可滚动容器快照；不可滚（max<=0）返回 null——此时顶部就是唯一位置，无需恢复
function elScrollSnap(el: HTMLElement | null): SwitchScrollSnap | null {
    if (!el) return null;
    const max = el.scrollHeight - el.clientHeight;
    if (max <= 0) return null;
    return {kind: 'el', top: Math.max(0, Math.round(el.scrollTop || 0)), max};
}

// jsoneditor text 模式的滚动容器是 textarea（code 模式 Ace 的隐藏输入框也是 textarea，排除）
function findTextarea(doc: ModeSwitchDoc): HTMLElement | null {
    if (!doc || !doc.pane) return null;
    const list = doc.pane.querySelectorAll('textarea');
    for (const el of Array.from(list)) {
        if (!(el instanceof HTMLElement)) continue;
        if (el.classList.contains('ace_text-input')) continue;
        return el;
    }
    return null;
}

// jsoneditor tree 模式的滚动容器（_createTable 里 className='jsoneditor-tree' 的 div；
// 内部表格同名类，故限定 DIV 标签取外层）
function findTreeScrollable(doc: ModeSwitchDoc): HTMLElement | null {
    if (!doc || !doc.pane) return null;
    const el = doc.pane.querySelector('div.jsoneditor-tree');
    return el instanceof HTMLElement ? el : null;
}

function captureSwitchScroll(doc: ModeSwitchDoc | null | undefined, fromMode: string): SwitchScrollSnap | null {
    if (!doc || doc.splitActive) return null;
    if (isScrollExcludedMode(fromMode)) return null;
    if (fromMode === 'code' || fromMode === 'text') {
        const snap = aceScrollSnap(doc);
        if (snap) return snap;
        return elScrollSnap(findTextarea(doc));
    }
    if (fromMode === 'preview' || fromMode === 'md-live') {
        // HTML iframe 预览不映射（正文在 iframe 里，同源可读但内容坐标无对应关系）
        if (deps.isHtmlDoc(doc)) return null;
        return elScrollSnap(doc.previewScroll || null);
    }
    if (fromMode === 'tree') return elScrollSnap(findTreeScrollable(doc));
    if (fromMode === 'table') {
        const el = doc.pane ? doc.pane.querySelector('.csv-table-scroll') : null;
        return elScrollSnap(el instanceof HTMLElement ? el : null);
    }
    return null;
}

function restoreSwitchScroll(doc: ModeSwitchDoc | null | undefined, snap: SwitchScrollSnap | null, targetMode: string): void {
    if (!doc || !snap || doc.splitActive) return;
    if (isScrollExcludedMode(targetMode)) return;
    if (targetMode === 'code' || targetMode === 'text') {
        const ace = doc.editor && doc.editor.aceEditor;
        if (ace) {
            const maxOf = () => {
                const lineHeight = ace.renderer.lineHeight || 16;
                const scroller = ace.renderer.scroller || ace.container;
                return Math.max(0, Math.round(ace.session.getScreenLength() * lineHeight - scroller.clientHeight));
            };
            const apply = () => {
                // 忽略原因：setScrollTop 在会话刚重建/布局未就绪时可能抛错，rAF 重试兜底，滚动失败不值得打断切换
                try { ace.session.setScrollTop(mapSwitchScrollTop(snap, 'ace', maxOf())); } catch (e) {}
            };
            apply();
            // setMode 是整编辑器重建，首帧布局可能未就绪（max 算出 0 会钳到顶），下一帧再钉一次
            requestAnimationFrame(apply);
            return;
        }
        const ta = findTextarea(doc);
        if (ta) {
            const max = ta.scrollHeight - ta.clientHeight;
            if (max > 0) ta.scrollTop = mapSwitchScrollTop(snap, 'el', max);
        }
        return;
    }
    if (targetMode === 'preview' || targetMode === 'md-live') {
        if (deps.isHtmlDoc(doc)) return;
        const scroll = doc.previewScroll;
        if (!scroll) return;
        const max = scroll.scrollHeight - scroll.clientHeight;
        if (max <= 0) return;
        scroll.scrollTop = mapSwitchScrollTop(snap, 'el', max);
        // 同步持久真源，切标签的 restorePreviewScroll 不会把位置拉回旧值
        doc.previewScrollTop = Math.round(scroll.scrollTop || 0);
        return;
    }
    if (targetMode === 'tree') {
        const el = findTreeScrollable(doc);
        const max = el ? el.scrollHeight - el.clientHeight : 0;
        if (el && max > 0) el.scrollTop = mapSwitchScrollTop(snap, 'el', max);
        return;
    }
    if (targetMode === 'table') {
        const el = doc.pane ? doc.pane.querySelector('.csv-table-scroll') : null;
        if (el instanceof HTMLElement) {
            const max = el.scrollHeight - el.clientHeight;
            if (max > 0) el.scrollTop = mapSwitchScrollTop(snap, 'el', max);
        }
    }
}

/** @param {string} mode */
function switchMode(mode: string) {
    const fromMode = deps.currentMode;
    const docBefore = deps.file;
    const wasSplit = !!(docBefore && docBefore.splitActive);
    const scrollSnap = captureSwitchScroll(docBefore, fromMode);
    applySwitchMode(mode);
    if (deps.file && deps.file.format && deps.file.format.patch && deps.currentMode !== 'patch') deps.refreshPatchMarkers(deps.file);
    restoreSwitchScroll(deps.file, scrollSnap, mode);
    const splitChanged = !!(deps.file && deps.file.splitActive) !== wasSplit;
    if (deps.currentMode !== fromMode || splitChanged) {
        deps.activityLog.log('view.switch', deps.currentMode, {from: fromMode});
    }
}

/** @param {string} mode */
function applySwitchMode(mode: string) {
    if (!deps.editor) return;
    const doc = deps.file;
    if (doc && deps.currentMode === 'md-live') {
        if (mode === 'md-live') return;
        deps.leaveMarkdownPreview(doc, mode === 'text' ? 'text' : 'code');
        if (mode === 'code' || mode === 'text') return;
    }
    if (mode === 'split') {
        if (doc) deps.enterSplitView(doc);
        return;
    }
    if (doc && doc.splitActive) deps.exitSplitView(doc);
    if (mode === 'sql') {
        // SQL 是覆盖层：再点一次（或菜单再次选择）关闭，回到原视图
        if (doc && doc.sqlActive) deps.closeSqlView(doc);
        else deps.enterSqlView(doc);
        return;
    }
    if (doc && doc.sqlActive) deps.closeSqlView(doc);
    // patch 是覆盖层：即使 currentMode 仍是 patch，也要允许重新显示（状态错位时可自愈）
    if (deps.currentMode === mode && mode !== 'patch') return;
    // 插件自定义视图（plugin:<id>）也是覆盖层：进入时挂载，离开时先销毁再走常规切换
    if (isPluginViewMode(mode)) {
        if (doc) deps.enterPluginView(doc, mode);
        return;
    }
    if (doc && isPluginViewMode(deps.currentMode)) deps.hidePluginView(doc);
    if (mode === 'image') {
        if (doc && doc.image) deps.enterImageView(doc);
        return;
    }
    if (mode === 'video') {
        if (doc && doc.video) deps.enterVideoView(doc);
        return;
    }
    if (mode === 'audio') {
        if (doc && doc.audio) deps.enterAudioView(doc);
        return;
    }
    if (mode === 'document') {
        if (doc && doc.document) deps.enterDocumentView(doc);
        return;
    }
    if (mode === 'pdf') {
        if (doc && doc.pdf) deps.enterPdfView(doc);
        return;
    }
    if (mode === 'model') {
        if (doc && doc.model) deps.enterModelView(doc);
        return;
    }
    // 离开视频/音频/文档/PDF/3D 视图：都是覆盖层，不清掉 active 类会把编辑器挡住（同时暂停播放）
    if (deps.currentMode === 'video' && doc) deps.hideVideoView(doc);
    if (deps.currentMode === 'audio' && doc) deps.hideAudioView(doc);
    if (deps.currentMode === 'document' && doc) deps.hideDocumentView(doc);
    if (deps.currentMode === 'pdf' && doc) deps.hidePdfView(doc);
    if (deps.currentMode === 'model' && doc) deps.hideModelView(doc);
    if (mode === 'binary') {
        if (doc && doc.binary) deps.enterBinaryView(doc);
        return;
    }
    if (mode === 'text' && (deps.currentMode === 'image' || deps.currentMode === 'binary' || deps.currentMode === 'video' || deps.currentMode === 'audio' || deps.currentMode === 'document' || deps.currentMode === 'pdf' || deps.currentMode === 'model' || isPluginViewMode(deps.currentMode)) && doc) {
        deps.enterTextView(doc);
        return;
    }
    if (mode === 'preview') {
        // 'preview' 对两种文档复用：Markdown 渲染预览 / HTML iframe 预览
        if (doc && doc.format.preview) deps.enterMarkdownPreview(doc);
        else if (doc && deps.isHtmlDoc(doc)) deps.enterHtmlPreview(doc);
        return;
    }
    if (mode === 'md-live') {
        if (doc?.format.id === 'markdown') deps.enterMarkdownPreview(doc, 'md-live');
        return;
    }
    if (mode === 'render') {
        if (doc && deps.isSvgDoc(doc)) deps.enterSvgRender(doc);
        return;
    }
    if (deps.currentMode === 'render') {
        if (doc) {
            deps.hideSvgRender(doc);
            // 退出渲染视图：先恢复 SVG 源文本到 code 模式编辑器，
            // 再按 code 视图继续走通用切换（render→tree 走 XML 解析建树）
            doc.loading = true;
            try {
                doc.editor.setMode('code');
                const src = doc._svgSrcText != null && doc._svgSrcText.trim()
                    ? doc._svgSrcText
                    : (doc.rawText != null ? doc.rawText : (doc.text || ''));
                doc.editor.setText(src);
                doc.text = src;
            } catch (e) {
                console.warn('leave render view failed', e);
            } finally {
                doc.loading = false;
            }
            doc.mode = 'code';
            deps.currentMode = 'code';
            delete doc._svgSrcText;
            deps.updateStatus();
            deps.updateSearchState();
        }
    }
    if (deps.currentMode === 'preview') {
        if (doc) {
            if (deps.isHtmlDoc(doc)) deps.leaveHtmlPreview(doc, mode);
            else deps.leaveMarkdownPreview(doc, mode);
        }
        return;
    }
    if (mode === 'patch') {
        if (doc && doc.format && doc.format.patch) {
            doc.mode = 'patch';
            deps.currentMode = 'patch';
            deps.applyReadOnlyToDoc(doc);
            showPatchView(doc, deps.patchViewContext());
            deps.updateStatus();
            deps.updateSearchState();
        }
        return;
    }
    if (deps.currentMode === 'patch') {
        hidePatchView(doc);
        if (doc && (mode === 'code' || mode === 'text')) {
            // 底层编辑器可能已经是目标模式，setMode 不会触发 onModeChange；
            // 这里显式同步 doc.mode/currentMode，否则按钮会卡在「补丁视图」。
            const text = deps.editor.getText();
            doc.loading = true;
            try {
                deps.editor.setMode(mode);
                deps.editor.setText(text);
            } catch (e) {
                console.warn('switch mode failed', e);
            } finally {
                doc.loading = false;
            }
            doc.mode = mode;
            deps.currentMode = mode;
            doc.text = text;
            if (!doc.dirty) doc.bases[mode] = text;
            deps.applyAceMode();
            deps.updateStatus();
            deps.updateSearchState();
            deps.applyReadOnlyToDoc(doc);
            deps.scheduleGitGutter(doc, 300);
            return;
        }
    }
    if (mode === 'table') {
        if (doc && doc.format.table) deps.enterCsvTable(doc);
        return;
    }
    if (deps.currentMode === 'table') {
        if (doc) deps.leaveCsvTable(doc, mode);
        return;
    }
    if ((mode === 'code' || mode === 'text') && deps.currentMode === 'tree' && doc && !deps.dirty && doc.rawText != null) {
        doc.loading = true;
        try {
            deps.editor.setMode(mode);
            deps.editor.setText(doc.rawText);
            if (deps.editor.aceEditor) { deps.hookCodeFoldRanges(deps.editor.aceEditor); deps.hookMultiCursor(deps.editor.aceEditor); }
        } catch (e) {
            console.warn('switch mode failed', e);
        } finally {
            doc.loading = false;
        }
        return;
    }
    if ((mode === 'code' || mode === 'text') && deps.currentMode === 'tree' && doc && doc.format.id !== 'json') {
        let value;
        try {
            value = deps.editor.get();
        } catch (e) {
            const err =  (e) as (Error);
            deps.flash('无法读取树内容：' + err.message, true);
            return;
        }
        const text = doc.format.stringify(value);
        doc.loading = true;
        try {
            deps.editor.setMode(mode);
            deps.editor.setText(text);
            doc.text = text;
        } catch (e) {
            const err =  (e) as (Error);
            deps.flash('切换视图失败：' + err.message, true);
        } finally {
            doc.loading = false;
        }
        return;
    }
    if ((mode === 'code' || mode === 'text') && (deps.currentMode === 'code' || deps.currentMode === 'text') && doc) {
        const text = deps.editor.getText();
        doc.loading = true;
        try {
            deps.editor.setMode(mode);
            deps.editor.setText(text);
        } catch (e) {
            console.warn('switch mode failed', e);
        } finally {
            doc.loading = false;
        }
        return;
    }
    if (mode === 'tree' && (deps.currentMode === 'code' || deps.currentMode === 'text') && doc && doc.format.id !== 'json') {
        let value;
        try {
            value = doc.format.parse(deps.editor.getText());
        } catch (e) {
            const err =  (e) as (Error);
            deps.flash(doc.format.name + ' 解析失败：' + err.message, true);
            return;
        }
        doc.loading = true;
        try {
            deps.editor.setText(JSON.stringify(value, null, 2));
            deps.editor.setMode('tree');
            deps.editor.set(value);
        } catch (e) {
            const err =  (e) as (Error);
            deps.flash('切换树视图失败：' + err.message, true);
        } finally {
            doc.loading = false;
        }
        return;
    }
    try {
        deps.editor.setMode(mode);
    } catch (e) {}
}


    return {switchMode};
}
