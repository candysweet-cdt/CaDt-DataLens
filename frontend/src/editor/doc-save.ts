// editor/doc-save.ts：文档保存族（main.js 拆分 MB1）——保存 / 重载 / 另存为 / 批量保存。
// 从组合根拆出的 7 个函数，宿主状态经 deps getter/setter 延迟求值，函数类直接注入。
// 保存族之间在模块内直接互调；写前冲突检测、草稿重建、操作留痕均随函数整包搬迁。

type AnyFn = (...args: any[]) => any;
type DocSaveDeps = {
  // 状态类：读写都走 deps 对象（main.js 传带 getter/setter 的对象，避免拍快照）
  file: any;
  editor: any;
  docs: any[];
  settings: any;
  backend: any;
  els: any;
  currentMode: string;
  // 函数类：稳定引用
  flash: AnyFn;
  createDoc: AnyFn;
  createDocEditor: AnyFn;
  renderBookmarks: AnyFn;
  updateDocChrome: AnyFn;
  setDirty: AnyFn;
  applyAceMode: AnyFn;
  canSplitDoc: AnyFn;
  enterSplitView: AnyFn;
  humanizeCounts: AnyFn;
  releaseVideo: AnyFn;
  releaseAudio: AnyFn;
  flushCsvCellEditor: AnyFn;
  getFormatSettings: AnyFn;
  openConfirmDialog: AnyFn;
  openSaveConflictDialog: AnyFn;
  isScratchPath: AnyFn;
  currentRoot: AnyFn;
  activityLog: {log: AnyFn};
  actRel: AnyFn;
  updateStatus: AnyFn;
  setFilename: AnyFn;
  renderBreadcrumb: AnyFn;
  renderTabs: AnyFn;
  updateWindowTitle: AnyFn;
  updateTabDirty: AnyFn;
  updateBackendDirty: AnyFn;
  parentFolderOf: AnyFn;
  syncExplorerActive: AnyFn;
  isDocReadOnly: AnyFn;
  isTabReadOnlyLocked: AnyFn;
};

export function createDocSave(deps: DocSaveDeps) {
const requestReload = async () => {
    const doc = deps.file;
    if (!doc || !doc.path) return;
    if (doc.dirty) {
        deps.openConfirmDialog('重新加载将丢弃未保存的修改。', () => reloadActive(), '丢弃并重新加载', '重新加载', 'danger');
    } else {
        await reloadActive();
    }
}

const reloadActive = async (opts: any = {}) => {
    const doc = deps.file;
    if (!doc || !doc.path) return false;
    try {
        const data = await deps.backend.OpenFile(doc.path, deps.getFormatSettings(doc.format.id).encoding);
        const fresh = deps.createDoc(data);
        const keepMode = doc.mode;
        const wasSplit = !!doc.splitActive;
        clearTimeout(doc.splitTimer);
        doc.splitTimer = 0;
        doc.splitActive = false;
        doc.splitKind = '';
        doc.splitDivider = null;
        doc.htmlPreviewEl = null;
        doc.htmlFrame = null;
        doc.htmlPreviewRoot = null;
        doc.htmlRootTried = false;
        if (doc.editor) doc.editor.destroy();
        if (doc.pane) doc.pane.remove();
        doc.editor = null;
        doc.pane = null;
        doc.tableEl = null;
        doc.tableScroll = null;
        doc.tableMeta = null;
        doc.tableUndo = [];
        doc.tableRedo = [];
        doc.previewEl = null;
        doc.previewScroll = null;
        doc.previewBody = null;
        if (doc.imageResizeObserver) {
            doc.imageResizeObserver.disconnect();
            doc.imageResizeObserver = null;
        }
        doc.imageEl = null;
        doc.imageScroll = null;
        doc.imageCanvas = null;
        doc.imageNode = null;
        doc.imageStatus = null;
        doc.imageUrl = null;
        doc.imageLoading = false;
        doc.imageError = null;
        doc.imageWidth = 0;
        doc.imageHeight = 0;
        doc.imageScale = 0;
        doc.imageZoom = null;
        doc.imagePan = null;
        // 重新加载会重建 pane：先把视频/音频断源，否则旧解码器还在播
        deps.releaseVideo(doc);
        doc.videoReleased = false;
        deps.releaseAudio(doc);
        doc.audioReleased = false;
        doc.loading = false;
        doc.bannerDismissed = false;
        Object.assign(doc, fresh, {id: doc.id, dirty: false, untitled: false, text: null, content: data.content, bookmarks: doc.bookmarks || new Set()});
        let nextMode = keepMode;
        if (doc.binary) {
            nextMode = doc.video && keepMode === 'video' ? 'video'
                : doc.audio && keepMode === 'audio' ? 'audio'
                : doc.image && keepMode === 'image' ? 'image' : 'binary';
        } else if (doc.format.preview) {
            if (doc.large) nextMode = 'code';
            else if (!['preview', 'code', 'text'].includes(nextMode)) nextMode = 'preview';
        } else if (!doc.treeAvailable) {
            nextMode = 'code';
        } else if (!['code', 'text', 'table'].includes(nextMode)) {
            nextMode = 'tree';
        }
        if (nextMode === 'table' && !doc.format.table) nextMode = 'tree';
        doc.mode = nextMode;
        deps.editor = null;
        deps.createDocEditor(doc);
        deps.renderBookmarks(doc);
        doc.pane.classList.add('active');
        deps.editor = doc.editor;
        deps.currentMode = doc.mode;
        deps.updateDocChrome();
        deps.setDirty(false);
        deps.applyAceMode();
        if (wasSplit && deps.canSplitDoc(doc)) deps.enterSplitView(doc);
        deps.humanizeCounts();
        if (!opts.quiet) deps.flash('已重新加载 ' + doc.name);
        return true;
    } catch (e: any) {
        if (!opts.quiet) deps.flash('重新加载失败：' + e, true);
        return false;
    }
}

const saveDoc = async (doc: any, opts: any = {}) => {
    if (!doc || doc.browser || doc.large || doc.binary || !doc.editor) return false;
    if (deps.isDocReadOnly(doc, deps.settings)) {
        if (!opts.auto && !opts.silent) {
            deps.flash(deps.isTabReadOnlyLocked(doc) ? '本标签已只读锁定，解除后才能保存' : '只读锁定中，解锁后才能保存', true);
        }
        return false;
    }
    if (doc === deps.file) deps.flushCsvCellEditor();
    const fmt = doc.format;
    const fs = deps.getFormatSettings(fmt.id);
    const savedMode = doc.mode;
    const snapshot = doc.editor.getText();
    let text;
    if (!doc.dirty && doc.rawText != null) {
        text = doc.rawText;
    } else if (savedMode === 'table' || savedMode === 'code' || savedMode === 'text' || fmt.rawOnly) {
        // 原文路径：是否保存交给用户——解析失败不再拦截，按原文落盘（手动保存时给非阻断提示；
        // 表格模式的序列化内容由应用生成，失败静默）。tree 模式（下方分支）是真实数据路径，校验保留。
        text = snapshot;
        if (!fmt.rawOnly && savedMode !== 'table') {
            try {
                fmt.parse(text);
            } catch (e: any) {
                if (!opts.auto) deps.flash(fmt.name + ' 无效，已按原文保存：' + e.message);
            }
        }
    } else {
        let value;
        try {
            value = JSON.parse(snapshot);
        } catch (e: any) {
            if (!opts.auto) deps.flash('无法读取树内容：' + e.message, true);
            return false;
        }
        text = fmt.stringify(value);
    }
    let path = doc.path;
    const origPath = path || '';
    const hadPath = !!path;
    if (opts.saveAs || !path) {
        if (opts.auto) return false;
        path = await deps.backend.SaveFileDialog(doc.name || '未命名.json');
        if (!path) return false;
    }
    try {
        const eol = fs.eol === 'follow' ? doc.eol : fs.eol;
        const enc = fs.encoding === 'auto' ? (doc.enc || 'utf-8') : fs.encoding;
        // 写前冲突检测：磁盘 mtime 与打开 / 上次保存时不一致时不静默覆盖外部修改
        const tracked = !opts.saveAs && hadPath && !doc.untitled && !!doc.diskMtime && !!deps.backend.SaveFileChecked;
        let saveMtime = 0;
        if (tracked) {
            let result = await deps.backend.SaveFileChecked(path, text, eol, doc.hasBom, enc, doc.diskMtime);
            if (result && result.conflict) {
                if (!doc.dirty) {
                    await discardDocAndReload(doc);
                    deps.flash('文件已在外部修改，已重新加载 ' + doc.name);
                    return true;
                }
                if (opts.auto) {
                    doc.staleOnDisk = true;
                    deps.renderTabs();
                    deps.flash('文件已在外部修改，已跳过自动保存：' + doc.name, true);
                    return false;
                }
                const choice = await deps.openSaveConflictDialog(doc, result.deleted);
                if (choice === 'cancel') return false;
                if (choice === 'reload') {
                    await discardDocAndReload(doc);
                    deps.flash('已重新加载 ' + doc.name);
                    return false;
                }
                result = await deps.backend.SaveFileChecked(path, text, eol, doc.hasBom, enc, '');
                if (!result || result.conflict) return false;
            }
            saveMtime = (result && result.mtime) || 0;
        } else {
            await deps.backend.SaveFile(path, text, eol, doc.hasBom, enc);
        }
        if (!saveMtime && deps.backend.GetFileStat) {
            try {
                const st = await deps.backend.GetFileStat(path);
                if (st && st.exists) saveMtime = st.mtime || 0;
            } catch (e: any) {}
        }
        doc.diskMtime = saveMtime || '';
        doc.staleOnDisk = false;
        doc.enc = enc;
        doc.path = path;
        doc.name = path.split(/[\\/]/).pop();
        doc.untitled = false;
        // 落点决定草稿身份：另存为到草稿目录 → 变成草稿；存到别处 → 不再是草稿
        // （关标签时的「空草稿自动删」只认这个标记，普通文件绝不能被误删）
        doc.draft = deps.isScratchPath(deps.currentRoot(), path);
        doc.mode = savedMode;
        // 操作留痕：另存为 / 首次落盘（新建）/ 普通保存三类；自动保存不记。
        if (opts.saveAs) {
            deps.activityLog.log('file.saveAs', path, {from: deps.actRel(origPath), bytes: text.length});
        } else if (!hadPath) {
            deps.activityLog.log('file.create', path, {bytes: text.length});
        } else if (!opts.auto) {
            deps.activityLog.log('file.save', path, {bytes: text.length, mode: 'save'});
        }
        doc.text = snapshot;
        doc.bases[savedMode] = snapshot;
        doc.savedText = snapshot;
        if (doc.treeAvailable) doc.rawText = text;
        if (doc.parseError) {
            doc.parseError = null;
            if (deps.file === doc) deps.els.banner.classList.add('hidden');
        }
        if (deps.file === doc) {
            const now = doc.editor ? doc.editor.getText() : snapshot;
            if (now !== snapshot) {
                doc.text = now;
                doc.mode = deps.currentMode;
            }
            deps.updateStatus();
            deps.setFilename(doc.name, doc.path);
            deps.renderBreadcrumb(doc.path);
            deps.renderTabs();
            deps.setDirty(now !== snapshot);
            deps.updateWindowTitle();
        } else {
            doc.dirty = false;
            deps.updateTabDirty(doc);
            deps.renderTabs();
            deps.updateBackendDirty();
        }
        if (!opts.auto && !opts.silent) deps.flash('已保存 ' + doc.name);
        return true;
    } catch (e: any) {
        // 草稿目录被清掉（存储清理 / 手动删除）后，已打开草稿的保存会 ENOENT：SaveFile 是裸
        // os.WriteFile，不建父目录。重建目录后静默重试一次（方案 §4 的护栏），普通文件不走这条。
        const msg = String((e && e.message) || e);
        if (doc.draft && !opts.reenoentRetry && deps.backend.AIEnsureDir &&
            /no such deps.file|not exist|系统找不到|不存在/i.test(msg)) {
            try {
                await deps.backend.AIEnsureDir(deps.parentFolderOf(doc.path));
                return await saveDoc(doc, {...opts, reenoentRetry: true});
            } catch (e2) {}
        }
        deps.flash((opts.auto ? '自动保存失败：' : '保存失败：') + e, true);
        return false;
    }
}

const save = async (opts: any = {}) => {
    return saveDoc(deps.file, opts);
}

// 放弃缓冲区修改并以磁盘版本为准：前台标签立即重载，后台标签切换时重载
const discardDocAndReload = async (doc: any) => {
    doc.dirty = false;
    if (doc === deps.file) {
        await reloadActive({quiet: true});
        return;
    }
    doc.staleOnDisk = true;
    deps.updateTabDirty(doc);
    deps.renderTabs();
}

const saveAs = async () => {
    const ok = await saveDoc(deps.file, {saveAs: true});
    if (ok) deps.syncExplorerActive();
    return ok;
}

const saveAll = async () => {
    let saved = 0;
    let failed = false;
    for (const doc of deps.docs.slice()) {
        if (!doc.dirty || !doc.path) continue;
        const ok = await saveDoc(doc, {silent: true});
        if (ok) saved++;
        else failed = true;
    }
    const skipped = deps.docs.some((d) => d.dirty && !d.path);
    if (saved) {
        deps.flash('已保存 ' + saved + ' 个文件' + (failed || skipped ? '，部分未保存' : ''), failed || skipped);
    } else if (failed || skipped) {
        deps.flash(skipped ? '未命名文件请单独另存为' : '保存失败', true);
    }
}

  return {requestReload, reloadActive, saveDoc, save, discardDocAndReload, saveAs, saveAll};
}
