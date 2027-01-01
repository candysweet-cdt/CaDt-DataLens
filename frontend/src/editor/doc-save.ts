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
  scheduleAutoSave: AnyFn;
  scheduleSessionSave: AnyFn;
  syncSavedTab: AnyFn;
  updateBackendDirty: AnyFn;
  parentFolderOf: AnyFn;
  syncExplorerActive: AnyFn;
  isDocReadOnly: AnyFn;
  isTabReadOnlyLocked: AnyFn;
  // 视图状态捕获/恢复（editor-doc-extras）：重载保位用，可选以兼容未接线宿主
  captureDocView?: AnyFn;
  applyDocView?: AnyFn;
};

export function createDocSave(deps: DocSaveDeps) {
// 确认只针对当时那个标签及其缓冲区。编码、换行和未提交单元格不一定推进 editRevision。
function captureReloadGuard(doc: any, snapshot?: string) {
    const {path, editor, editRevision, diskMtime, dirty, mode, enc, eol, hasBom, csvPendingCell} = doc;
    const cellValue = csvPendingCell?.value;
    return () => deps.file === doc && deps.docs.includes(doc) && doc.path === path && doc.editor === editor &&
        doc.editRevision === editRevision && doc.diskMtime === diskMtime && doc.dirty === dirty && !doc.composing &&
        doc.mode === mode && doc.enc === enc && doc.eol === eol && doc.hasBom === hasBom &&
        doc.csvPendingCell === csvPendingCell && doc.csvPendingCell?.value === cellValue &&
        (snapshot === undefined || editor.getText() === snapshot);
}

const requestReload = async (opts: any = {}) => {
    const doc = deps.file;
    if (!doc || !doc.path) return;
    const guard = captureReloadGuard(doc);
    const reload = () => reloadActive({...opts, guard});
    if (doc.dirty) {
        deps.openConfirmDialog('重新加载将丢弃未保存的修改。', reload, '丢弃并重新加载', '重新加载', 'danger');
    } else {
        await reload();
    }
}

const reloadActive = async (opts: any = {}) => {
    const cancelled = () => {
        if (!opts.quiet) deps.flash('标签或内容已变化，已取消重新加载', true);
        return false;
    };
    if (opts.guard && !opts.guard()) return cancelled();
    const doc = opts.external && opts.externalDoc ? opts.externalDoc : deps.file;
    if (!doc || !doc.path || doc.mapReview) return false;
    const visible = () => opts.external && opts.canApplyExternal ? opts.canApplyExternal() : deps.file === doc;
    const blocked = () => doc.mapReview || doc.dirty || doc.composing || doc.csvPendingCell || doc.saveInFlight;
    if (opts.external && (!visible() || blocked())) return false;
    const {path, editor, editRevision, diskMtime, diskVersion} = doc;
    try {
        // 解码用的编码：默认取该格式的「打开编码」设置；状态栏「重新读取」会显式传一次性的
        // 新编码（opts.encoding），只在本次重读生效，不改用户的格式偏好。
        const decodeEnc = opts.encoding || deps.getFormatSettings(doc.format.id).encoding;
        const data = await deps.backend.OpenFile(path, decodeEnc);
        if (opts.guard && !opts.guard()) return cancelled();
        if (!data || data.isDir || typeof data.content !== 'string') throw new Error('无法读取有效的文件内容');
        if (doc.path !== path || doc.editor !== editor || !deps.docs.includes(doc)) return false;
        if (opts.external && (doc.diskMtime !== diskMtime || doc.diskVersion !== diskVersion)) return false;
        if (!visible() || (opts.external && (blocked() || doc.editRevision !== editRevision))) {
            doc.staleOnDisk = true;
            deps.syncSavedTab(doc);
            return false;
        }
        if (opts.external && diskVersion && data.version === diskVersion) {
            if (doc.staleOnDisk || doc.missingOnDisk) {
                doc.staleOnDisk = doc.missingOnDisk = false;
                deps.syncSavedTab(doc);
            }
            return false;
        }
        const active = deps.file === doc;
        const paneHost = doc.pane?.parentElement;
        const fresh = deps.createDoc(data);
        // 重载保位：销毁旧编辑器前抓住光标/滚动/折叠，重建后还回去——
        // 否则 AI 改文件后标签跳回顶部，用户找不到刚才看的位置。
        // 书签不走这里：下方 Object.assign 已保留 doc.bookmarks。
        const savedView = typeof deps.captureDocView === 'function' ? deps.captureDocView(doc) : null;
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
        doc.markdownLive?.dispose();
        delete doc.markdownLive;
        if(doc.format?.id==='dlmap'){
            doc.mapPending=doc.mapPosition?.()
            doc.tabUnmount?.()
            delete doc.mapSave
            delete doc.mapRestore
            delete doc.mapPosition
        }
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
        Object.assign(doc, fresh, {id: doc.id, dirty: false, staleOnDisk: false, missingOnDisk: false, csvPendingCell: null,
            untitled: false, text: null, content: data.content, bookmarks: doc.bookmarks || new Set()});
        let nextMode = keepMode;
        if (doc.binary) {
            nextMode = doc.video && keepMode === 'video' ? 'video'
                : doc.audio && keepMode === 'audio' ? 'audio'
                : doc.image && keepMode === 'image' ? 'image' : 'binary';
        } else if (doc.format.preview) {
            if (doc.large) nextMode = 'code';
            else if (!['preview', 'md-live', 'code', 'text'].includes(nextMode)) nextMode = 'preview';
        } else if (!doc.treeAvailable) {
            nextMode = 'code';
        } else if (!['code', 'text', 'table'].includes(nextMode)) {
            nextMode = 'tree';
        }
        if (nextMode === 'table' && !doc.format.table) nextMode = 'tree';
        doc.mode = nextMode;
        if (active) deps.editor = null;
        deps.createDocEditor(doc);
        deps.renderBookmarks(doc);
        doc.pane.classList.add('active');
        if (active) {
            deps.editor = doc.editor;
            deps.currentMode = doc.mode;
            deps.updateDocChrome();
            deps.setDirty(false);
            deps.applyAceMode();
        } else {
            if (paneHost?.isConnected) paneHost.appendChild(doc.pane);
            deps.syncSavedTab(doc);
            doc.editor?.aceEditor?.resize();
        }
        if (savedView && typeof deps.applyDocView === 'function') {
            try { deps.applyDocView(doc, savedView); } catch (e) { /* 忽略原因：视图状态恢复是尽力而为，文档重载已成功，旧视图与新档位不兼容时按默认视图继续。 */ }
        }
        if (wasSplit && deps.canSplitDoc(doc)) deps.enterSplitView(doc);
        if (active) deps.humanizeCounts();
        if (!opts.quiet) deps.flash('已重新加载 ' + doc.name);
        return true;
    } catch (e: any) {
        if (opts.external && doc.path === path && doc.editor === editor && doc.diskVersion === diskVersion) opts.retryExternal?.();
        if (!opts.quiet) deps.flash('重新加载失败：' + e, true);
        return false;
    }
}

const writeDoc = async (doc: any, opts: any) => {
    if(doc?.format?.id==='dlmap'){
        if(opts.auto||deps.isDocReadOnly(doc,deps.settings))return false
        if(opts.saveAs){deps.flash('请在图内创建副本',true);return false}
        return !!(await doc.mapSave?.())
    }
    if (!doc || doc.browser || doc.large || doc.binary || !doc.editor) return false;
    if (doc.composing || (opts.auto && (!doc.dirty || (opts.shouldSave && !opts.shouldSave())))) return false;
    if (deps.isDocReadOnly(doc, deps.settings)) {
        if (!opts.auto && !opts.silent) {
            // 截断档要单独说清原因：它不是「用户锁的」，去解锁会发现没有解锁入口
            const reason = doc.lineTruncated
                ? '单行过长，编辑器只保存了截断后的文本，为避免丢内容不能保存'
                : (deps.isTabReadOnlyLocked(doc) ? '本标签已只读锁定，解除后才能保存' : '只读锁定中，解锁后才能保存');
            deps.flash(reason, true);
        }
        return false;
    }
    if (!opts.auto && doc.mode === 'table') deps.flushCsvCellEditor(doc);
    const fmt = doc.format;
    const fs = deps.getFormatSettings(fmt.id);
    const savedMode = doc.mode;
    const {editor, editRevision, eol: originalEol, enc: originalEnc, hasBom} = doc;
    const snapshot = editor.getText(); // CSV 的编辑器缓冲区只包含已提交的单元格。
    if (opts.auto && doc.csvPendingCell && snapshot === doc.bases[savedMode]) return false;
    let text;
    if (!doc.dirty && doc.rawText != null) {
        text = doc.rawText;
    } else if (savedMode === 'table' || savedMode === 'code' || savedMode === 'text' || fmt.rawOnly) {
        // 原文路径：是否保存交给用户——解析失败不再拦截，按原文落盘（手动保存时给非阻断提示；
        // 表格模式的序列化内容由应用生成，失败静默）。tree 模式（下方分支）是真实数据路径，校验保留。
        text = snapshot;
        if (!opts.auto && !fmt.rawOnly && savedMode !== 'table') {
            try {
                fmt.parse(text);
            } catch (e: any) {
                deps.flash(fmt.name + ' 无效，已按原文保存：' + e.message);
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
        const eol = fs.eol === 'follow' ? originalEol : fs.eol;
        const enc = fs.encoding === 'auto' ? (originalEnc || 'utf-8') : fs.encoding;
        // 写前冲突检测：磁盘 mtime 与打开 / 上次保存时不一致时不静默覆盖外部修改
        const tracked = !opts.saveAs && hadPath && !doc.untitled && !!doc.diskMtime && !!deps.backend.SaveFileChecked;
        let saveMtime = 0;
        let diskVersion = '';
        if (tracked) {
            const expectedMtime = doc.diskMtime;
            const guard = captureReloadGuard(doc, snapshot);
            let result = await deps.backend.SaveFileChecked(path, text, eol, hasBom, enc, doc.diskVersion || expectedMtime);
            if (result && result.conflict) {
                // 先标记当前冲突；已经被关闭、另存或重建的标签不能接收旧回执。
                if (!deps.docs.includes(doc) || doc.path !== path || doc.editor !== editor || doc.diskMtime !== expectedMtime) return false;
                doc.staleOnDisk = true;
                deps.syncSavedTab(doc);
                if (opts.auto) {
                    deps.flash('文件已在外部修改，已跳过自动保存：' + doc.name, true);
                    return false;
                }
                if (!guard()) {
                    deps.flash('文件有冲突，请回到对应标签确认后再保存：' + doc.name, true);
                    return false;
                }
                if (!doc.dirty) return discardDocAndReload(doc, guard);
                const choice = await deps.openSaveConflictDialog(doc, result.deleted);
                if (choice === 'reload') {
                    await discardDocAndReload(doc, guard);
                    return false; // 已选择放弃写入，不算保存成功。
                }
                if (choice !== 'overwrite') return false;
                if (!guard()) {
                    deps.flash('标签或内容已变化，已取消覆盖：' + doc.name, true);
                    return false;
                }
                result = await deps.backend.SaveFileChecked(path, text, eol, hasBom, enc, '');
                if (!result || result.conflict) return false;
            }
            saveMtime = (result && result.mtime) || 0;
            diskVersion = result?.version || '';
        } else {
            await deps.backend.SaveFile(path, text, eol, hasBom, enc);
        }
        if (!saveMtime && deps.backend.GetFileStat) {
            try {
                const st = await deps.backend.GetFileStat(path);
                if (st && st.exists) saveMtime = st.mtime || 0;
            } catch (e: any) {}
        }
        // 操作留痕：另存为 / 首次落盘（新建）/ 普通保存三类；自动保存不记。
        if (opts.saveAs) {
            deps.activityLog.log('file.saveAs', path, {from: deps.actRel(origPath), bytes: text.length});
        } else if (!hadPath) {
            deps.activityLog.log('file.create', path, {bytes: text.length});
        } else if (!opts.auto) {
            deps.activityLog.log('file.save', path, {bytes: text.length, mode: 'save'});
        }
        // 重载或关闭已经换掉缓冲区，旧回执不再修改它的状态。
        if (doc.editor === editor && (doc.path || '') === origPath) {
            applySaveResult(doc, {path, snapshot, text, enc, savedMode, saveMtime, diskVersion, editRevision,
                originalEol, originalEnc, hasBom});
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
                return await writeDoc(doc, {...opts, reenoentRetry: true});
            } catch (e2) {}
        }
        deps.flash((opts.auto ? '自动保存失败：' : '保存失败：') + e, true);
        return false;
    }
}

type SavedDocument = {
    path: string;
    snapshot: string;
    text: string;
    enc: string;
    savedMode: string;
    saveMtime: string | number;
    diskVersion: string;
    editRevision?: number;
    originalEol?: string;
    originalEnc?: string;
    hasBom?: boolean;
};

function applySaveResult(doc: any, result: SavedDocument) {
    const {path, snapshot, text, enc, savedMode, saveMtime, editRevision, originalEol, originalEnc, hasBom} = result;
    const identityChanged = doc.path !== path || !!doc.untitled;
    const wasDirty = doc.dirty;
    const currentText = doc.editor.getText();
    // 同一视图直接比较文本（包括撤销回已保存状态）。切过视图时用文档版本，
    // 避免把同一份数据的树/文本表示差异当成编辑，也不让旧回执把视图切回去。
    const textChanged = doc.mode === savedMode ? currentText !== snapshot : doc.editRevision !== editRevision;
    const metadataChanged = doc.eol !== originalEol || doc.enc !== originalEnc || doc.hasBom !== hasBom;
    const dirty = !!(textChanged || metadataChanged || doc.csvPendingCell);
    const encodingChanged = doc.enc === originalEnc && doc.enc !== enc;

    doc.diskMtime = saveMtime || '';
    doc.diskVersion = result.diskVersion;
    doc.staleOnDisk = false;
    doc.missingOnDisk = false;
    if (encodingChanged) doc.enc = enc;
    if (identityChanged) {
        doc.path = path;
        doc.name = path.split(/[\\/]/).pop();
        doc.untitled = false;
        doc.draft = deps.isScratchPath(deps.currentRoot(), path);
        deps.scheduleSessionSave();
    }
    doc.text = currentText;
    doc.bases[savedMode] = snapshot;
    doc.savedText = snapshot;
    if (doc.treeAvailable) doc.rawText = text;
    if (!dirty) doc.bases[doc.mode] = currentText;
    doc.dirty = dirty;
    if (!dirty && doc.parseError) {
        doc.parseError = null;
        if (deps.file === doc) deps.els.banner.classList.add('hidden');
    }
    if (deps.file === doc) {
        deps.setDirty(dirty, {keepAutoSave: true});
        if (identityChanged) {
            deps.setFilename(doc.name, doc.path);
            deps.renderBreadcrumb(doc.path);
        }
        if (identityChanged || encodingChanged) deps.updateStatus();
    } else {
        deps.updateBackendDirty();
    }
    deps.syncSavedTab(doc, identityChanged);
    // 写盘中撤销回旧基线会取消计时器，回执推进基线后要补排一次。
    if (!wasDirty && dirty && !doc.csvPendingCell) deps.scheduleAutoSave(doc);
}

const saveDoc = async (doc: any, opts: any = {}) => {
    if (!doc) return false;
    const write = () => writeDoc(doc, opts);
    const pending = (doc.saveInFlight ?? Promise.resolve()).then(write, write);
    doc.saveInFlight = pending;
    try {
        return await pending;
    } finally {
        if (doc.saveInFlight === pending) doc.saveInFlight = null;
    }
}

const save = async (opts: any = {}) => {
    return saveDoc(deps.file, opts);
}

// 只在重载真正落到原标签时清脏；重读失败由 reloadActive 直接提示。
const discardDocAndReload = async (doc: any, guard = captureReloadGuard(doc)) => {
    return reloadActive({guard});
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
        else if (doc.dirty) failed = true; // 冲突时主动重载不是写盘失败。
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
