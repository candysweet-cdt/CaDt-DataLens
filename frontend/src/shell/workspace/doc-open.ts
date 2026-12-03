// shell/doc-open.ts：文档打开族（main.js 拆分 MB3）——打开路径 / 新窗口 / 只读锁 / 定位 / 目标打开。
// 从组合根拆出的 9 个函数，宿主状态经 deps getter 延迟求值，函数类直接注入。
// 打开族之间在模块内直接互调；baseNameOf 是纯函数，被多个模块当 deps 传，main.js 保留薄别名。

type AnyFn = (...args: any[]) => any;

type DocOpenDeps = {
  // 状态类：读写都走 deps 对象（main.js 传带 getter 的对象，避免拍快照）
  file: any;
  docs: any[];
  backend: any;
  settings: any;
  currentMode: string;
  // 函数类：稳定引用（定义在接线点之前的直接注入；之后的经 getter）
  findDocByPath: AnyFn;
  flash: AnyFn;
  detectFormat: AnyFn;
  getFormatSettings: AnyFn;
  openFolderSmart: AnyFn;
  openWithPluginImporter: AnyFn;
  createDoc: AnyFn;
  isScratchPath: AnyFn;
  currentRoot: AnyFn;
  addDocToFocusedGroup: AnyFn;
  rememberRecentOpen: AnyFn;
  activityLog: {log: AnyFn};
  activateDoc: AnyFn;
  applyReadOnlyToDoc: AnyFn;
  syncTabReadOnly: AnyFn;
  refreshPatchView: AnyFn;
  patchViewContext: AnyFn;
  updateStatus: AnyFn;
  syncRunButtonState: AnyFn;
  switchMode: AnyFn;
  navHistory: any;
};

export function createDocOpen(deps: DocOpenDeps) {
const openPathsHere = async (paths: any, opts: any = {}) => {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    // 打开文件时就带只读锁：只作用于新建/命中的这个标签，不影响全局锁与其它标签。
    const readOnly = !!(opts && opts.readOnly);
    let target = null;
    let lastNew = null;
    let lastError = null;
    for (const path of list) {
        const existing = deps.findDocByPath(path);
        if (existing) {
            if (readOnly && !existing.readOnlyLocked) {
                setDocReadOnly(existing, true, {silent: true});
                if (existing.dirty) deps.flash(existing.name + ' 有未保存修改，已设为只读；解锁后可保存');
            }
            target = existing;
            continue;
        }
        try {
            const base = String(path).split(/[\\/]/).pop();
            const preview = deps.detectFormat(base, '');
            const enc = deps.getFormatSettings(preview.id).encoding;
            const data = await deps.backend.OpenFile(path, enc);
            if (data && data.isDir) {
                await deps.openFolderSmart(data.path);
                continue;
            }
            // 内置解析不了（二进制视图）而插件声明能处理这个扩展名：问一句再用只读虚拟文档打开。
            // 拒绝 / 转换失败都返回 null，继续走下面的常规打开（不能因为导入失败就打不开文件）。
            const imported = await deps.openWithPluginImporter(base, path, data);
            if (imported) {
                target = imported;
                lastNew = imported;
                continue;
            }
            const doc = deps.createDoc(readOnly ? {...data, readOnly: true} : data);
            // 草稿目录里的文件天然是草稿：不管从「新建 → 临时文件」、草稿架还是最近打开进来，
            // 都拿到 doc.draft（静默落盘 / 关闭空草稿自动删只认这个标记）。
            if (deps.isScratchPath(deps.currentRoot(), doc.path)) doc.draft = true;
            deps.docs.push(doc);
            deps.addDocToFocusedGroup(doc);
            deps.rememberRecentOpen(doc.path, doc.name, false);
            deps.activityLog.log('file.open', doc.path, {
                format: (doc.format && doc.format.id) || '',
                size: data.size || 0,
                batch: list.length > 1 ? list.length : undefined,
            });
            target = doc;
            lastNew = doc;
        } catch (e) {
            lastError = e;
        }
    }
    if (target) await deps.activateDoc(lastNew || target);
    if (lastError) deps.flash('打开失败：' + lastError, true);
}

const openInNewWindows = async (paths: any) => {
    try {
        await deps.backend.OpenInNewWindows(paths);
        deps.flash('已在新窗口打开 ' + paths.length + ' 个文件');
    } catch (e) {
        deps.flash('打开新窗口失败：' + e, true);
    }
}

const openPaths = async (paths: any, opts: any = {}) => {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    // 「以只读打开」是显式的标签级动作：即使设置了「新窗口打开」，也落在当前窗口，
    // 否则新窗口里的标签拿不到这把锁，功能就静默失效了。
    if (opts && opts.readOnly) {
        await openPathsHere(list, opts);
        return;
    }
    if (deps.settings.openMode === 'window') {
        if (deps.docs.length === 0) {
            await openPathsHere([list[0]], opts);
            if (list.length > 1) await openInNewWindows(list.slice(1));
        } else {
            await openInNewWindows(list);
        }
        return;
    }
    await openPathsHere(list, opts);
}

const openPath = async (path: any, opts: any) => {
    await openPaths([path], opts);
}

// 标签页只读锁：只改 doc 自己，不动全局 settings.readOnlyMode。
// 全局锁开着时解除标签锁仍然只读，提示里说清楚，免得用户以为坏了。
// 固定只读（审阅快照）不允许解锁：这是硬防线，菜单不给入口，这里再挡一次，
// 免得别的代码路径 / app_control 把 doc.readOnlyLocked 改掉后快照变成可编辑。
const setDocReadOnly = (doc: any, locked: boolean, opts: any = {}) => {
    if (!doc) return;
    if (doc.readOnlyFixed) {
        if (!locked) deps.flash('只读快照不可解锁', true);
        return;
    }
    doc.readOnlyLocked = !!locked;
    deps.applyReadOnlyToDoc(doc);
    deps.syncTabReadOnly(doc);
    // 补丁视图对只读锁是呈现敏感的（可应用 ↔ 纯 diff 两种形态），锁一变必须重渲染：
    // 从锁→解锁要把应用入口带回来（需要重新预检），从解锁→锁要退化成纯 diff。
    if (doc.format && doc.format.patch && doc.patchState) {
        deps.refreshPatchView(doc, deps.patchViewContext()).catch(() => {});
    }
    if (doc === deps.file) {
        deps.updateStatus();
        deps.syncRunButtonState();
    }
    if (!opts.silent) {
        deps.flash(doc.readOnlyLocked
            ? (deps.settings.readOnlyMode ? '本标签已只读锁定（全局只读锁也处于开启状态）' : '本标签已只读锁定，其它标签不受影响')
            : '已解除本标签只读锁定');
    }
}

const waitUntil = (check: AnyFn, timeout = 1200) => {
    return new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
            try {
                if (check()) return resolve(true);
            } catch (e) {}
            if (Date.now() - start >= timeout) return resolve(false);
            setTimeout(tick, 30);
        };
        tick();
    });
}

const selectLineInDoc = async (doc: any, line: any, column = 0, opts: any = null) => {
    if (!doc || doc.binary || !doc.editor) return null;
    // 导航历史埋点（docs/unfinished-plans/cursor-nav-history.md）：所有「跳转」都经此漏斗，
    // 这里取跳转前光标，落点处 recordJump——JSONPath 命中 / 报错跳行 / 书签 / 大纲 / CLI 定位自动进栈
    const navFrom = deps.navHistory.captureOrigin();
    // opts.selectLength > 0：定位后高亮区间（全局搜索命中语义），否则只定位不选
    const selectLength = opts && Number(opts.selectLength) > 0 ? Math.round(Number(opts.selectLength)) : 0;
    if (doc !== deps.file) await deps.activateDoc(doc);
    const mode = doc.format && doc.format.table ? 'text' : 'code';
    if (deps.currentMode !== mode) deps.switchMode(mode);
    if (mode === 'code') {
        const ready = await waitUntil(() => doc.editor && doc.editor.aceEditor);
        if (!ready) return null;
        const ace = doc.editor.aceEditor;
        const lineCount = ace.session.getLength();
        const requestedLine = Math.max(1, Math.round(Number(line) || 1));
        const lineNo = Math.min(requestedLine, lineCount);
        const lineText = ace.session.getLine(lineNo - 1) || '';
        const requestedColumn = Math.max(1, Math.round(Number(column) || 1));
        const columnNo = Math.min(requestedColumn, lineText.length + 1);
        ace.gotoLine(lineNo, columnNo - 1, false);
        if (selectLength > 0) {
            // 高亮命中区间（end 钳在行尾内）
            const endCol = Math.min(columnNo - 1 + selectLength, lineText.length);
            ace.selection.setSelectionRange({
                start: {row: lineNo - 1, column: columnNo - 1},
                end: {row: lineNo - 1, column: endCol},
            }, false);
        } else {
            // 只定位、不选中：跳过来就整行高亮，看起来像误触了选中（用户报的就是这个）。
            // 需要高亮区间时由调用方自己加 marker，不靠选区顶替。
            ace.clearSelection();
        }
        ace.scrollToLine(lineNo, true, true, () => {});
        ace.focus();
        if (navFrom) deps.navHistory.recordJump(navFrom, {docId: doc.id, path: doc.path || '', line: lineNo, col: columnNo});
        return {
            mode: 'code',
            line: lineNo,
            column: columnNo,
            lineCount,
            requestedLine,
            requestedColumn,
            clamped: lineNo !== requestedLine || columnNo !== requestedColumn,
        };
    }
    const ready = await waitUntil(() => doc.pane && doc.pane.querySelector('textarea.jsoneditor-text'));
    if (!ready) return null;
    const textarea = doc.pane.querySelector('textarea.jsoneditor-text');
    const lines = textarea.value.split('\n');
    const requestedLine = Math.max(1, Math.round(Number(line) || 1));
    const index = Math.min(requestedLine - 1, lines.length - 1);
    let start = 0;
    for (let i = 0; i < index; i++) start += lines[i].length + 1;
    textarea.focus();
    if (selectLength > 0) {
        // 高亮命中区间：列 1 基，end 钳在本行行尾（与 global-search 原实现同口径）
        const selStart = start + Math.max(0, (Math.round(Number(column)) || 1) - 1);
        const selEnd = Math.min(selStart + selectLength, start + lines[index].length);
        textarea.setSelectionRange(selStart, Math.max(selStart, selEnd));
    } else {
        // 同上：光标落在行首即可，不把整行选成选区
        textarea.setSelectionRange(start, start);
    }
    const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 18;
    textarea.scrollTop = Math.max(0, index * lineHeight - textarea.clientHeight / 2);
    if (navFrom) deps.navHistory.recordJump(navFrom, {docId: doc.id, path: doc.path || '', line: index + 1, col: 1});
    return {
        mode: 'text',
        line: index + 1,
        column: 0,
        lineCount: lines.length,
        requestedLine,
        requestedColumn: 0,
        clamped: index + 1 !== requestedLine,
    };
}

// 结构视图读取的源文本：树视图用打开时的原文（行号与源文件一致），
// 代码/文本/预览用编辑器当前内容，SVG 渲染视图用进入渲染前保存的原文。

const openTargets = async (targets: any) => {
    const list = Array.isArray(targets) ? targets : [];
    for (const target of list) {
        if (!target || !target.path) continue;
        await openPaths([target.path], undefined);
        if (!target.line) continue;
        const doc = deps.findDocByPath(target.path);
        if (doc) await selectLineInDoc(doc, target.line, target.column);
    }
}

const baseNameOf = (path: any) => {
    const s = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
}

  return {openPathsHere, openInNewWindows, openPaths, openPath, setDocReadOnly, waitUntil, selectLineInDoc, openTargets, baseNameOf};
}
