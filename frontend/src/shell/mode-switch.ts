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
    binary?: boolean;
    loading?: boolean;
    dirty?: boolean;
    rawText?: string;
    text?: string;
    bases: Record<string, string>;
    mode?: string;
    _svgSrcText?: string;
    format: ModeSwitchFormat;
    editor: { setMode: (mode: string) => void; setText: (text: string) => void; };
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
    hideVideoView: (doc: ModeSwitchDoc) => void;
    hideAudioView: (doc: ModeSwitchDoc) => void;
    enterBinaryView: (doc: ModeSwitchDoc) => void;
    enterTextView: (doc: ModeSwitchDoc) => void;
    enterMarkdownPreview: (doc: ModeSwitchDoc) => void;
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

/** @param {ModeSwitchDeps} deps */
export function createModeSwitch(deps: ModeSwitchDeps) {

/** @param {string} mode */
function switchMode(mode: string) {
    const fromMode = deps.currentMode;
    const docBefore = deps.file;
    const wasSplit = !!(docBefore && docBefore.splitActive);
    applySwitchMode(mode);
    if (deps.file && deps.file.format && deps.file.format.patch && deps.currentMode !== 'patch') deps.refreshPatchMarkers(deps.file);
    const splitChanged = !!(deps.file && deps.file.splitActive) !== wasSplit;
    if (deps.currentMode !== fromMode || splitChanged) {
        deps.activityLog.log('view.switch', deps.currentMode, {from: fromMode});
    }
}

/** @param {string} mode */
function applySwitchMode(mode: string) {
    if (!deps.editor) return;
    const doc = deps.file;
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
    // 离开视频/音频视图：都是覆盖层，不清掉 active 类会把编辑器挡住（同时暂停播放）
    if (deps.currentMode === 'video' && doc) deps.hideVideoView(doc);
    if (deps.currentMode === 'audio' && doc) deps.hideAudioView(doc);
    if (mode === 'binary') {
        if (doc && doc.binary) deps.enterBinaryView(doc);
        return;
    }
    if (mode === 'text' && (deps.currentMode === 'image' || deps.currentMode === 'binary' || deps.currentMode === 'video' || deps.currentMode === 'audio' || isPluginViewMode(deps.currentMode)) && doc) {
        deps.enterTextView(doc);
        return;
    }
    if (mode === 'preview') {
        // 'preview' 对两种文档复用：Markdown 渲染预览 / HTML iframe 预览
        if (doc && doc.format.preview) deps.enterMarkdownPreview(doc);
        else if (doc && deps.isHtmlDoc(doc)) deps.enterHtmlPreview(doc);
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
