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
  // 同名标签区分：附加目录里的文件在标题里带来源短名（api · config.json）。
  // 返回空串表示沿用原文件名。
  displayNameFor?: (path: string) => string | undefined;
  syncTabReadOnly: AnyFn;
  refreshPatchView: AnyFn;
  patchViewContext: AnyFn;
  updateStatus: AnyFn;
  syncRunButtonState: AnyFn;
  switchMode: AnyFn;
  navHistory: any;
};

export function createDocOpen(deps: DocOpenDeps) {
// 同一窗口内的重复单开共用整次操作（包括插件询问和激活时保存上个标签）。
// 仅合并字面相同的请求。别名/大小写的身份比较由宿主 findDocByPath 决定。
type OpenIntent = {readOnly: boolean; sourceSnapshot?: any};
const opening = new Map<string, {intent: OpenIntent; done: Promise<void>}>();
const openPathsHere = async (paths: any, opts: any = {}) => {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    const intent: OpenIntent = {readOnly: !!opts?.readOnly,
        sourceSnapshot: list.length === 1 && opts?.sourceSnapshot?.path === list[0] ? opts.sourceSnapshot : undefined};
    if (list.length > 1) return openList(list, intent);
    const path = list[0];
    const active = opening.get(path);
    if (active) {
        active.intent.readOnly ||= intent.readOnly;
        // 读盘已完成、标签仍在激活时，只读意图需要立即补给已注册的文档。
        if (intent.readOnly) lockOnOpen(deps.findDocByPath(path));
        return active.done;
    }
    const done = openList(list, intent);
    opening.set(path, {intent, done});
    try { await done; }
    finally { opening.delete(path); }
}

function lockOnOpen(doc: any) {
    if (!doc || doc.readOnlyLocked) return;
    setDocReadOnly(doc, true, {silent: true});
    if (doc.dirty) deps.flash(doc.name + ' 有未保存修改，已设为只读；解锁后可保存');
}

function openFailureDetail(path: string, error: unknown) {
    // 状态栏和日志共用这一行。文件名保留后缀，去掉 Go 文件错误里重复的完整路径。
    const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ').trim();
    const name = Array.from(clean(baseNameOf(path)));
    const label = name.length > 32 ? [...name.slice(0, 21), '…', ...name.slice(-10)].join('') : name.join('');
    const raw = String((error as Error)?.message || error || '');
    const detail = /[\\/]/.test(path) ? raw.replaceAll(path, '').replace(/^(?:stat|read|open)\s*:\s*/i, '') : raw;
    const reason = Array.from(clean(detail));
    const summary = reason.length > 48 ? reason.slice(0, 47).join('') + '…' : reason.join('');
    return (label || '未命名') + (summary ? '（' + summary + '）' : '');
}

async function openList(list: string[], intent: OpenIntent) {
    let target = null;
    let lastNew = null;
    let failed = 0;
    const failures: string[] = [];
    for (const path of list) {
        const existing = deps.findDocByPath(path);
        if (existing) {
            if (intent.readOnly) lockOnOpen(existing);
            target = existing;
            continue;
        }
        try {
            const base = String(path).split(/[\\/]/).pop();
            const preview = deps.detectFormat(base, '');
            const enc = deps.getFormatSettings(preview.id).encoding;
            const data = intent.sourceSnapshot || await deps.backend.OpenFile(path, enc);
            if (data && data.isDir) {
                await deps.openFolderSmart(data.path);
                continue;
            }
            // 内置解析不了（二进制视图）而插件声明能处理这个扩展名：问一句再用只读虚拟文档打开。
            // 拒绝 / 转换失败都返回 null，继续走下面的常规打开（不能因为导入失败就打不开文件）。
            const imported = intent.sourceSnapshot || preview.id === 'dlmap' ? null : await deps.openWithPluginImporter(base, path, data);
            if (imported) {
                target = imported;
                lastNew = imported;
                continue;
            }
            // 批量打开、拖放或另一种路径拼写可能在两次 await 期间已打开它。
            // 必须在新建标签前复查，不能用较早读到的磁盘内容替换用户正在编辑的文档。
            const opened = deps.findDocByPath(data?.path || path);
            if (opened) {
                if (intent.readOnly) lockOnOpen(opened);
                target = opened;
                continue;
            }
            const doc = deps.createDoc(intent.readOnly ? {...data, readOnly: true} : data);
            // 同名标签区分：两个源文件夹里都有 config.json 时，标题必须能看出来源。
            // 前缀放在扩展名之前，扩展名识别（图标 / 语法 / 表格视图）不受影响。
            const display = deps.displayNameFor?.(doc.path || path);
            if (display) doc.name = display;
            // 草稿目录里的文件天然是草稿：不管从「新建 → 临时文件」、草稿架还是最近打开进来，
            // 都拿到 doc.draft（静默落盘 / 关闭空草稿自动删只认这个标记）。
            if (preview.id !== 'dlmap' && deps.isScratchPath(deps.currentRoot(), doc.path)) doc.draft = true;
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
            failed++;
            if (failures.length < 2) failures.push(openFailureDetail(path, e));
        }
    }
    if (target) await deps.activateDoc(lastNew || target);
    if (failed) {
        const count = list.length > 1 ? '（' + failed + '/' + list.length + '）' : '';
        const more = failed > failures.length ? '，另有 ' + (failed - failures.length) + ' 项' : '';
        deps.flash('打开失败' + count + '：' + failures.join('、') + more, true);
    }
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
    const navFrom = opts?.navFrom ?? deps.navHistory.captureOrigin();
    // endLine/endColumn 也是一基坐标；与编辑器取出的选区一致，终列不含，省略终列包含整条末行。
    // selectLength 保留全局搜索原语义（只在首行高亮），两者均无时只移动光标。
    const requestedLine = Math.max(1, Math.round(Number(line) || 1));
    const requestedColumn = Math.max(1, Math.round(Number(column) || 1));
    const endLine: number | undefined = opts?.endLine;
    const endColumn: number | undefined = opts?.endColumn;
    if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < requestedLine ||
        (endColumn !== undefined && (!Number.isSafeInteger(endColumn) || endColumn < 1 ||
            (endLine === requestedLine && endColumn < requestedColumn))))) return null;
    const selectLength = opts && Number(opts.selectLength) > 0 ? Math.round(Number(opts.selectLength)) : 0;
    if (doc !== deps.file) await deps.activateDoc(doc);
    if (endLine !== undefined && doc !== deps.file) return null;
    const mode = doc.format?.table || (endLine !== undefined && deps.currentMode === 'text') ? 'text' : 'code';
    if (deps.currentMode !== mode) deps.switchMode(mode);
    if (mode === 'code') {
        const ready = await waitUntil(() => doc.editor && doc.editor.aceEditor);
        if (!ready || (endLine !== undefined && doc !== deps.file)) return null;
        const ace = doc.editor.aceEditor;
        const lineCount = ace.session.getLength();
        const lineNo = Math.min(requestedLine, lineCount);
        const lineText = ace.session.getLine(lineNo - 1) || '';
        if (typeof opts?.expectedLineText === 'string' && (doc.dirty || lineNo !== requestedLine || lineText !== opts.expectedLineText)) return null;
        // 范围完全越过文件尾时折叠在 EOF，不误选最后一行。
        const columnNo = endLine !== undefined && requestedLine > lineCount ? lineText.length + 1 : Math.min(requestedColumn, lineText.length + 1);
        ace.gotoLine(lineNo, columnNo - 1, false);
        if (endLine !== undefined || selectLength > 0) {
            const last = Math.min(endLine ?? lineNo, lineCount);
            const length = last === lineNo ? lineText.length : ace.session.getLine(last - 1).length;
            const limit = endLine === undefined ? columnNo - 1 + selectLength :
                endColumn === undefined || endLine > lineCount ? length : endColumn - 1;
            ace.selection.setSelectionRange({
                start: {row: lineNo - 1, column: columnNo - 1},
                end: {row: last - 1, column: Math.min(limit, length)},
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
    if (!ready || (endLine !== undefined && doc !== deps.file)) return null;
    const textarea = doc.pane.querySelector('textarea.jsoneditor-text');
    // textarea 与 Ace 均以 1 起算，返回值、选区和历史记录必须落在同一位置。
    // 只扫描换行偏移，不为每次跳转拆出整张 CSV 的所有行字符串。
    const text = textarea.value;
    let lineCount = 1;
    let start = 0, end = text.length;
    let lastStart = 0, lastEnd = text.length;
    for (let lf = text.indexOf('\n'); lf >= 0; lf = text.indexOf('\n', lf + 1)) {
        if (lineCount < requestedLine) start = lf + 1;
        else if (lineCount === requestedLine) end = lf;
        if (endLine !== undefined) {
            if (lineCount < endLine) lastStart = lf + 1;
            else if (lineCount === endLine) lastEnd = lf;
        }
        lineCount++;
    }
    const lineNo = Math.min(requestedLine, lineCount);
    const columnNo = endLine !== undefined && requestedLine > lineCount ? end - start + 1 : Math.min(requestedColumn, end - start + 1);
    const caret = start + columnNo - 1;
    const limit = endLine === undefined ? Math.min(end, caret + selectLength) :
        endColumn === undefined || endLine > lineCount ? lastEnd : Math.min(lastEnd, lastStart + endColumn - 1);
    textarea.focus();
    textarea.setSelectionRange(caret, limit);
    const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 18;
    textarea.scrollTop = Math.max(0, (lineNo - 1) * lineHeight - textarea.clientHeight / 2);
    if (navFrom) deps.navHistory.recordJump(navFrom, {docId: doc.id, path: doc.path || '', line: lineNo, col: columnNo});
    return {
        mode: 'text',
        line: lineNo,
        column: columnNo,
        lineCount,
        requestedLine,
        requestedColumn,
        clamped: lineNo !== requestedLine || columnNo !== requestedColumn,
    };
}

// 常规打开服从新窗口设置。范围是当前编辑器的显式选区请求，必须在本窗口完成，
// 不能经只收路径的 OpenInNewWindows 丢失行列，也不能改写用户切换后的另一份文档。
const openTargets = async (targets: any) => {
    const list = Array.isArray(targets) ? targets : [];
    for (const target of list) {
        if (!target || !target.path) continue;
        if (target.endLine !== undefined) {
            const navFrom = deps.navHistory.captureOrigin();
            await openPathsHere([target.path]);
            const doc = deps.findDocByPath(target.path);
            if (!doc || doc !== deps.file) continue;
            // activateDoc 在下一任务恢复会话光标；等恢复结束后再设置显式选区。
            await new Promise(resolve => setTimeout(resolve, 0));
            if (doc !== deps.file || doc !== deps.findDocByPath(target.path)) continue;
            await selectLineInDoc(doc, target.line, target.column, {
                navFrom, endLine: target.endLine, endColumn: target.endColumn,
            });
            continue;
        }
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
