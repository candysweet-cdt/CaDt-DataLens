// @ts-check
// mode-switch.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {showPatchView, hidePatchView} from '../editor/patch-view.js';
import {isPluginViewMode} from './plugin-viewers.js';

/**
 * 活动文档的最小面（覆盖层切换与 render/patch 退场；editor/bases/format 为本模块
 * 无守卫解引用键，故必选）。
 * @typedef {Object} ModeSwitchDoc
 * @property {boolean} [splitActive]
 * @property {boolean} [sqlActive]
 * @property {boolean} [image]
 * @property {boolean} [video]
 * @property {boolean} [audio]
 * @property {boolean} [binary]
 * @property {boolean} [loading]
 * @property {boolean} [dirty]
 * @property {string} [rawText]
 * @property {string} [text]
 * @property {Record<string, string>} bases
 * @property {string} [mode]
 * @property {string} [_svgSrcText]
 * @property {ModeSwitchFormat} format
 * @property {{setMode: (mode: string) => void, setText: (text: string) => void}} editor
 */
/**
 * 当前格式引擎的最小面（formats.js 门面）。
 * @typedef {Object} ModeSwitchFormat
 * @property {string} [id]
 * @property {string} [name]
 * @property {boolean} [patch]
 * @property {boolean} [preview]
 * @property {boolean} [table]
 * @property {(text: string) => unknown} parse
 * @property {(value: unknown) => string} stringify
 */
/**
 * 编辑器门面的最小面（editor-groups）。
 * @typedef {Object} ModeSwitchEditorLike
 * @property {(mode: string) => void} setMode
 * @property {(text: string) => void} setText
 * @property {() => string} getText
 * @property {() => unknown} get
 * @property {(value: unknown) => void} set
 * @property {unknown} [aceEditor] 仅整体透传给 hookCodeFoldRanges / hookMultiCursor
 */
/**
 * @typedef {Object} ModeSwitchDeps
 * @property {string} currentMode 当前视图模式（覆盖层退场时回写，可写键）
 * @property {ModeSwitchDoc | null} [file] 当前活动文档
 * @property {ModeSwitchEditorLike | null} [editor] 编辑器门面
 * @property {boolean} [dirty] 是否有未保存修改（树→code 快路径）
 * @property {{log: (action: string, target: string, meta?: Record<string, unknown>) => void}} activityLog
 * @property {(doc: ModeSwitchDoc) => void} refreshPatchMarkers
 * @property {(doc: ModeSwitchDoc) => void} enterSplitView
 * @property {(doc: ModeSwitchDoc) => void} exitSplitView
 * @property {(doc: ModeSwitchDoc | null | undefined) => void} enterSqlView 无文档时也入口（SQL 是覆盖层，无文档进入仅建空层）
 * @property {(doc: ModeSwitchDoc) => void} closeSqlView
 * @property {(doc: ModeSwitchDoc, mode: string) => void} enterPluginView
 * @property {(doc: ModeSwitchDoc) => void} hidePluginView
 * @property {(doc: ModeSwitchDoc) => void} enterImageView
 * @property {(doc: ModeSwitchDoc) => void} enterVideoView
 * @property {(doc: ModeSwitchDoc) => void} enterAudioView
 * @property {(doc: ModeSwitchDoc) => void} hideVideoView
 * @property {(doc: ModeSwitchDoc) => void} hideAudioView
 * @property {(doc: ModeSwitchDoc) => void} enterBinaryView
 * @property {(doc: ModeSwitchDoc) => void} enterTextView
 * @property {(doc: ModeSwitchDoc) => void} enterMarkdownPreview
 * @property {(doc: ModeSwitchDoc) => void} enterHtmlPreview
 * @property {(doc: ModeSwitchDoc, mode: string) => void} leaveHtmlPreview
 * @property {(doc: ModeSwitchDoc, mode: string) => void} leaveMarkdownPreview
 * @property {(doc: ModeSwitchDoc) => void} enterSvgRender
 * @property {(doc: ModeSwitchDoc) => void} hideSvgRender
 * @property {(doc: ModeSwitchDoc) => void} enterCsvTable
 * @property {(doc: ModeSwitchDoc, mode: string) => void} leaveCsvTable
 * @property {(doc: ModeSwitchDoc) => boolean} isHtmlDoc
 * @property {(doc: ModeSwitchDoc) => boolean} isSvgDoc
 * @property {() => void} updateStatus
 * @property {() => void} updateSearchState
 * @property {(doc: ModeSwitchDoc) => void} applyReadOnlyToDoc
 * @property {() => void} applyAceMode
 * @property {(doc: ModeSwitchDoc, ms: number) => void} scheduleGitGutter
 * @property {(ace: unknown) => void} hookCodeFoldRanges
 * @property {(ace: unknown) => void} hookMultiCursor
 * @property {(message: string, isError?: boolean) => void} flash
 * @property {() => unknown} patchViewContext
 */

/** @param {ModeSwitchDeps} deps */
export function createModeSwitch(deps) {

/** @param {string} mode */
function switchMode(mode) {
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
function applySwitchMode(mode) {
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
            const err = /** @type {Error} */ (e);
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
            const err = /** @type {Error} */ (e);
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
            const err = /** @type {Error} */ (e);
            deps.flash(doc.format.name + ' 解析失败：' + err.message, true);
            return;
        }
        doc.loading = true;
        try {
            deps.editor.setText(JSON.stringify(value, null, 2));
            deps.editor.setMode('tree');
            deps.editor.set(value);
        } catch (e) {
            const err = /** @type {Error} */ (e);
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
