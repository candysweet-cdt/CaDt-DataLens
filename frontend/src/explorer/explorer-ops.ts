// explorer-ops.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// 资源管理器域操作：路径改码（重命名/移动/删除联动）、文件剪贴板、
// 新建/重命名/删除对话框、explorer 右键菜单。
//
// deps 由 main.js 显式传入（getter 延迟求值 + 需要回写的状态带 setter）；
// 原 main.js 裸标识符引用已按 deps 名重写为 deps.X。
import {createExplorerHistory} from './explorer-history.ts';
import {BUILTIN_FILE_TYPES, fileTypeMenuItem, resolveNewFileMenu} from './new-file-menu.ts';
import {normalizeScratchExt, scratchDraftName, scratchDir} from '../core/scratch.ts';
import {iconSvg} from '../core/icons.ts';
import {legacyPathKey} from '../core/path-key.ts';
import {el} from '../core/dom.ts';
import {overlayStack} from '../core/ui/overlay-stack.ts';
import {formatBytes} from '../core/humanize.ts';

type ExplorerOpsDeps = {
    actRel: (...args: any[]) => string;
    activityLog: { log: (...args: any[]) => void };
    aiReferenceFileMenuItems: (...args: any[]) => any[];
    backend: { [key: string]: (...args: any[]) => Promise<any> };
    baseNameOf: (path: string) => string;
    closeDocNow: (...args: any[]) => void;
    closedTabs: any[];
    copyStructuredDir: (...args: any[]) => void;
    copyText: (...args: any[]) => void;
    ctxMenu: { open: (...args: any[]) => void };
    currentRootOf: (...args: any[]) => string;
    docs: any[];
    // 文件树实例：启动早期可能尚未创建（组合根在 initExplorer 时才 bind），各用法都带空守卫。
    explorer: Record<string, any> | null;
    exportStructuredDir: (...args: any[]) => void;
    file: Record<string, any>;
    fileClipboard: Record<string, any> | null;
    flash: (msg: string, error?: boolean) => void;
    gitStateCache: Record<string, any>;
    // 调用点传入、本模块当前未读取（透传键）：漏声明会让调用方转 .ts 后报 TS2353
    newFileTypeMenuItems?: any;
    openConfirmDialog: (...args: any[]) => void;
    openDiffDialog: (...args: any[]) => void;
    openFolderWorkspace: (...args: any[]) => void;
    openInNewWindows: (...args: any[]) => void;
    openNameDialog: (...args: any[]) => void;
    openPath: (...args: any[]) => void;
    openSettings: (...args: any[]) => void;
    openWithDefaultApp: (...args: any[]) => void;
    pluginFileActionsFor: (...args: any[]) => any[];
    readingMode: Record<string, any>;
    rememberScratchExt: (...args: any[]) => void;
    renderBreadcrumb: (...args: any[]) => void;
    renderTabs: (...args: any[]) => void;
    renderWorkspaceCrumbs: (...args: any[]) => void;
    setCurrentRoot: (...args: any[]) => void;
    setFilename: (...args: any[]) => void;
    settings: Record<string, any>;
    showFileProperties: (...args: any[]) => void;
    showGitDiff: (...args: any[]) => void;
    showPathInFolder: (...args: any[]) => void;
    switchMode: (...args: any[]) => void;
    updateWindowTitle: (...args: any[]) => void;
    workspaceFolder: string | null;
};
export function createExplorerOps(deps: ExplorerOpsDeps) {

// 「当前根」：单工作区 = 窗口工作区；多工作区 = 聚焦会话的工作区（main.js 注入 currentRootOf）。
// 与 deps.workspaceFolder 的区别：那个是**窗口绑定**（多工作区恒空，且本模块会写回它），
// 这个只读来表达「我在哪个目录」（临时文件落点 / 是否可用 / 复制相对路径）。
// 缺 currentRootOf 时（旧 mock / 单测）回落到 workspaceFolder，行为与改前一致。
function rootOf() {
    if (typeof deps.currentRootOf === 'function') return deps.currentRootOf() || '';
    return deps.workspaceFolder || '';
}

// 文件树操作历史（会话内）：删除 / 重命名 / 移动 / 新建各自记录可逆动作。
const history = createExplorerHistory();

// 撤销动作写盘后走差量刷新，保留树的展开态与滚动位置（refresh() 是用户主动点刷新专用）。
function afterHistoryChange(paths: any) {
    if (!deps.explorer || !deps.explorer.notifyFileChange) return;
    for (const path of paths) {
        if (path) deps.explorer.notifyFileChange(path);
    }
}

function remapPathValue(path: any, oldPath: any, newPath: any) {
    if (!path) return path;
    const target = String(path).replace(/\\/g, '/');
    const oldNorm = String(oldPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!oldNorm) return path;
    const lowerTarget = target.toLowerCase();
    const lowerOld = oldNorm.toLowerCase();
    if (lowerTarget === lowerOld) return newPath;
    if (!lowerTarget.startsWith(lowerOld + '/')) return path;
    return String(newPath).replace(/\\/g, '/').replace(/\/+$/, '') + target.slice(oldNorm.length);
}

function parentFolderOf(path: any) {
    const text = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const index = text.lastIndexOf('/');
    if (index < 0) return '';
    let dir = text.slice(0, index);
    if (/^[a-z]:$/i.test(dir)) dir += '/';
    return dir;
}

function samePathValue(a: any, b: any) {
    const left = legacyPathKey(a || '')
    const right = legacyPathKey(b || '')
    return !!left && left === right;
}

function pathWithinValue(root: any, target: any) {
    const base = legacyPathKey(root || '')
    const child = legacyPathKey(target || '')
    return !!base && (child === base || child.startsWith(base + '/'));
}

function clipboardItems(targets: any) {
    const list = Array.isArray(targets) ? targets : (targets ? [targets] : []);
    const out: any[] = [];
    for (const item of list) {
        if (!item || !item.path) continue;
        if (out.some((entry: any) => samePathValue(entry.path, item.path))) continue;
        out.push({path: item.path, name: item.name || deps.baseNameOf(item.path), isDir: !!item.isDir});
    }
    return out;
}

// 应用内最近一次「写入系统剪贴板」的结果（Promise resolve 为 true=成功 / false=失败 / null=绑定缺失未写）。
// 粘贴前必须等它落地：fire-and-forget 写入若尚未完成或失败，系统剪贴板里残留的是旧内容
// （可能是外部程序复制的文件、甚至带剪切标记），当成用户的选择就会误粘贴 / 误移动。
let pendingSystemWrite: Promise<boolean | null> | null = null;

function setFileClipboard(targets: any, cut: any) {
    const all = clipboardItems(targets);
    const items = all.filter((item: any) =>
        !all.some((other: any) =>
            other.isDir && !samePathValue(other.path, item.path) && pathWithinValue(other.path, item.path)));
    if (!items.length) return;
    // 同步发起写系统剪贴板（CF_HDROP），但记下 Promise 供粘贴前等待；失败只提示、不打断内存态。
    pendingSystemWrite = syncFilesToSystemClipboard(items, !!cut);
    const clip = deps.fileClipboard;
    const same = clip && clip.cut === !!cut &&
        clip.items.length === items.length &&
        items.every((item: any) => clip.items.some((old: any) => samePathValue(old.path, item.path)));
    if (same) {
        if (deps.explorer) deps.explorer.setCutPaths(cut ? items.map((item: any) => item.path) : []);
        return;
    }
    deps.fileClipboard = {items, cut: !!cut};
    if (deps.explorer) deps.explorer.setCutPaths(cut ? items.map((item: any) => item.path) : []);
    deps.flash(items.length === 1
        ? (cut ? '已剪切：' : '已复制：') + items[0].name
        : (cut ? '已剪切 ' : '已复制 ') + items.length + ' 项');
}

// syncFilesToSystemClipboard 把文件列表写进系统剪贴板（后端 CF_HDROP）。
// 返回 Promise<boolean|null>：true=写入成功（系统剪贴板可信）/ false=写入失败（系统剪贴板
// 残留旧内容，粘贴必须回退内存态）/ null=绑定缺失未写（同样回退内存态）。
// 绑定缺失（旧后端 / 非 Windows）时静默跳过，回退纯内存态，与改前行为一致。
function syncFilesToSystemClipboard(items: any, cut: any): Promise<boolean | null> {
    if (!deps.backend || !deps.backend.CopyFilesToClipboard) return Promise.resolve(null);
    try {
        return Promise.resolve(deps.backend.CopyFilesToClipboard(items.map((item: any) => item.path), cut))
            .then(() => true)
            .catch(() => {
                deps.flash('复制到系统剪贴板失败，应用内粘贴仍可用', true);
                return false;
            });
    } catch (e) {
        // 同步抛出（后端代理本身异常）与异步失败同等处理：只提示，不影响内存态。
        deps.flash('复制到系统剪贴板失败，应用内粘贴仍可用', true);
        return Promise.resolve(false);
    }
}

// externalClipItems 把 ReadClipboardFiles 的 entries 归一成内存态同款条目。
// Go 侧已经滤掉不存在的路径（只计入 missing），这里只做去重与缺省名兜底。
function externalClipItems(external: any) {
    const entries = external && Array.isArray(external.entries) ? external.entries : [];
    const items: any[] = [];
    for (const entry of entries) {
        if (!entry || !entry.path) continue;
        if (items.some((old: any) => samePathValue(old.path, entry.path))) continue;
        items.push({path: entry.path, name: entry.name || deps.baseNameOf(entry.path), isDir: !!entry.isDir});
    }
    return items;
}

// resolvePasteClip 是粘贴来源的唯一决策点（纯函数，单测直接调）：
//   systemTrusted=false（应用内刚复制但系统写入失败/未完成，或绑定缺失）时**不看**系统剪贴板，
//   直接用内存态——否则会误粘贴/误移动系统剪贴板里残留的旧外部文件。
//   systemTrusted=true 时：
//   ① 系统剪贴板里有仍然存在的文件 → 用它（哪怕内存态也在：内存态可能已被外部复制覆盖）；
//   ② 系统剪贴板列着文件但全都已不存在 → 明确报失效，不刷一串失败、也不退回陈旧内存态；
//   ③ 系统剪贴板没有文件（文本/图片占着）→ 回退内存态；
//   ④ 两边都没有 → none。
function resolvePasteClip(external: any, memory: any, systemTrusted = true) {
    if (systemTrusted) {
        const items = externalClipItems(external);
        if (items.length) return {status: 'files', clip: {items, cut: !!external.cut}};
        const missing = external ? Math.max(0, Math.floor(Number(external.missing) || 0)) : 0;
        if (missing > 0) return {status: 'missing', clip: null};
    }
    if (memory && Array.isArray(memory.items) && memory.items.length) {
        return {status: 'files', clip: {items: memory.items, cut: !!memory.cut}};
    }
    // 系统可信但报告了失效文件、且内存态为空 → 才提示失效；系统不可信且内存态为空 → 没有文件。
    if (systemTrusted && external) {
        const missing = Math.max(0, Math.floor(Number(external.missing) || 0));
        if (missing > 0) return {status: 'missing', clip: null};
    }
    return {status: 'none', clip: null};
}

// readExternalClipboardFiles 读系统剪贴板里的文件列表；绑定缺失或读取失败返回 null，
// 让 resolvePasteClip 走内存态回退（旧后端 / 剪贴板被别的程序占着）。
async function readExternalClipboardFiles() {
    if (!deps.backend || !deps.backend.ReadClipboardFiles) return null;
    try {
        return await deps.backend.ReadClipboardFiles();
    } catch (e) {
        return null;
    }
}

function applyMovedPath(oldPath: any, newPath: any) {
    let activeChanged = false;
    for (const doc of deps.docs) {
        if (!doc.path) continue;
        const next = remapPathValue(doc.path, oldPath, newPath);
        if (next === doc.path) continue;
        doc.path = next;
        doc.name = deps.baseNameOf(next);
        if (doc === deps.file) activeChanged = true;
    }
    const rootChanged = remapRoots(oldPath, newPath);
    for (const entry of deps.closedTabs) {
        if (entry.path) entry.path = remapPathValue(entry.path, oldPath, newPath);
    }
    if (activeChanged && deps.file) {
        deps.setFilename(deps.file.name, deps.file.path);
        deps.renderBreadcrumb(deps.file.path);
        deps.updateWindowTitle();
    }
    deps.renderTabs();
    return {activeChanged, rootChanged};
}

// 移动可撤销：记录每项的原路径与新路径，正反两个方向都调 MoveEntry + applyMovedPath。
function recordMove(results: any, destDir: any) {
    if (!results.length) return;
    const moves = results.map((result: any) => ({
        from: result.path,
        to: result.newPath,
        name: result.name || deps.baseNameOf(result.path),
        isDir: !!result.isDir,
    }));
    const replay = (forward: any) => async () => {
        const failures: any[] = [];
        for (const move of moves) {
            const src = forward ? move.from : move.to;
            const dir = forward ? destDir : parentFolderOf(move.from);
            try {
                const landed = await deps.backend.MoveEntry(src, dir, move.name);
                applyMovedPath(src, landed);
                afterHistoryChange([src, landed]);
            } catch (e) {
                failures.push(move.name + '：' + (((e as Error)?.message) || e));
            }
        }
        if (failures.length) {
            deps.flash((forward ? '移动' : '移回') + '失败：' + failures[0], true);
            return false;
        }
        deps.flash(forward ? '已移动 ' + moves.length + ' 项' : '已移回 ' + moves.length + ' 项');
        return true;
    };
    history.push({
        label: moves.length > 1 ? '移动 ' + moves.length + ' 项' : '移动“' + moves[0].name + '”',
        undo: replay(false),
        redo: replay(true),
    });
}

async function runPasteItems(clip: any, destDir: any, names?: any) {
    if (!clip || !clip.items.length) throw new Error('剪贴板中没有文件');
    if (!deps.backend.CopyEntry || !deps.backend.MoveEntry) throw new Error('当前版本不支持粘贴');
    const cut = !!clip.cut;
    const results: any[] = [];
    const errors: any[] = [];
    for (const item of clip.items) {
        const name = (names && names[item.path]) || item.name;
        try {
            const newPath = cut
                ? await deps.backend.MoveEntry(item.path, destDir, name)
                : await deps.backend.CopyEntry(item.path, destDir, name);
            results.push({...item, newPath});
        } catch (e) {
            errors.push({item, error: ((e as Error)?.message) || String(e)});
        }
    }
    let activeChanged = false;
    let rootChanged = false;
    if (cut && results.length) {
        for (const result of results) {
            const flags = applyMovedPath(result.path, result.newPath);
            activeChanged = activeChanged || flags.activeChanged;
            rootChanged = rootChanged || flags.rootChanged;
            if (deps.explorer) deps.explorer.removePath(result.path);
            deps.activityLog.log('file.move', destDir, {from: deps.actRel(result.path), count: results.length});
        }
        const moved = new Set(results.map((result: any) => result.path));
        const remaining = clip.items.filter((item: any) => !moved.has(item.path));
        if (remaining.length) {
            deps.fileClipboard = {items: remaining, cut: true};
            if (deps.explorer) deps.explorer.setCutPaths(remaining.map((item: any) => item.path));
        } else {
            deps.fileClipboard = null;
            if (deps.explorer) deps.explorer.setCutPaths([]);
        }
        recordMove(results, destDir);
    }
    if (rootChanged && deps.explorer) deps.explorer.setRoot(rootOf());
    if (rootChanged) deps.renderWorkspaceCrumbs();
    if (deps.explorer && results.length) {
        await deps.explorer.refreshDir(destDir);
        deps.explorer.selectPaths(results.map((result: any) => ({
            path: result.newPath,
            name: deps.baseNameOf(result.newPath),
            isDir: result.isDir,
        })));
        if (activeChanged && deps.file) deps.explorer.setActive(deps.file.path);
    }
    return {
        okCount: results.length,
        failCount: errors.length,
        firstError: errors.length ? errors[0].error : '',
        results,
    };
}

async function moveEntriesByDrag(items: any, destDir: any) {
    if (deps.settings.readOnlyMode) {
        deps.flash('只读模式下不能移动文件', true);
        return;
    }
    if (!deps.backend.MoveEntry) {
        deps.flash('当前版本不支持移动文件', true);
        return;
    }
    const all = clipboardItems(items);
    // 选中的父目录和子项同时拖动时只移动父目录
    const unique = all.filter((item: any) =>
        !all.some((other: any) => other.isDir && !samePathValue(other.path, item.path) && pathWithinValue(other.path, item.path)));
    const movable = unique.filter((item: any) =>
        !samePathValue(item.path, destDir) &&
        !(item.isDir && pathWithinValue(item.path, destDir)) &&
        !samePathValue(parentFolderOf(item.path), destDir));
    if (!movable.length) {
        deps.flash('文件已在该目录中', true);
        return;
    }
    const results: any[] = [];
    const errors: any[] = [];
    for (const item of movable) {
        try {
            const newPath = await deps.backend.MoveEntry(item.path, destDir, item.name);
            results.push({...item, newPath});
            deps.activityLog.log('file.move', destDir, {from: deps.actRel(item.path), count: movable.length});
        } catch (e) {
            errors.push({item, error: ((e as Error)?.message) || String(e)});
        }
    }
    let activeChanged = false;
    let rootChanged = false;
    for (const result of results) {
        const flags = applyMovedPath(result.path, result.newPath);
        activeChanged = activeChanged || flags.activeChanged;
        rootChanged = rootChanged || flags.rootChanged;
        if (deps.explorer) deps.explorer.removePath(result.path);
    }
    if (rootChanged && deps.explorer) deps.explorer.setRoot(rootOf());
    recordMove(results, destDir);
    if (deps.explorer && results.length) {
        await deps.explorer.refreshDir(destDir);
        deps.explorer.selectPaths(results.map((result: any) => ({
            path: result.newPath,
            name: deps.baseNameOf(result.newPath),
            isDir: result.isDir,
        })));
        if (activeChanged && deps.file) deps.explorer.setActive(deps.file.path);
    }
    if (errors.length) {
        const ok = results.length ? '已移动 ' + results.length + ' 项，' : '';
        deps.flash(ok + errors.length + ' 项失败：' + errors[0].error, true);
    } else {
        deps.flash(results.length === 1 ? '已移动：' + deps.baseNameOf(results[0].newPath) : '已移动 ' + results.length + ' 项');
    }
}

async function pasteFileClipboard(targetInfo: any) {
    if (deps.settings.readOnlyMode) {
        deps.flash('只读模式下不能粘贴', true);
        return;
    }
    // 先等应用内最近一次写入系统剪贴板落地：写入失败时系统剪贴板里是旧内容，
    // 不能当成本次选择——否则会误粘贴/误移动外部残留文件。
    // 写入成功 / 从未在应用内复制（pendingSystemWrite=null）时照旧信任系统剪贴板，
    // 这样"资源管理器复制文件 → 应用内粘贴"仍然可用。
    const writeResult = pendingSystemWrite ? await pendingSystemWrite : null;
    const systemTrusted = writeResult !== false;
    // 系统剪贴板可信时优先用它（外部复制的文件靠它）；否则只认内存态。
    const resolved = resolvePasteClip(systemTrusted ? await readExternalClipboardFiles() : null, deps.fileClipboard, systemTrusted);
    if (resolved.status === 'missing') {
        deps.flash('剪贴板里的文件已不存在', true);
        return;
    }
    if (!resolved.clip) {
        deps.flash('剪贴板中没有文件', true);
        return;
    }
    const clip = resolved.clip;
    const destDir = targetInfo && targetInfo.isDir ? targetInfo.path : parentFolderOf(targetInfo && targetInfo.path);
    if (!destDir) {
        deps.flash('无法确定粘贴目录', true);
        return;
    }
    const items = clip.items.filter((item: any) => {
        if (item.isDir && pathWithinValue(item.path, destDir)) return false;
        if (clip.cut && samePathValue(parentFolderOf(item.path), destDir)) return false;
        return true;
    });
    if (!items.length) {
        deps.flash(clip.cut ? '源文件已经在该目录中' : '不能粘贴到文件夹自身或其子目录', true);
        return;
    }
    const skipped = clip.items.length - items.length;
    if (items.length === 1 && clip.items.length === 1) {
        const item = items[0];
        let suggested;
        try {
            suggested = await deps.backend.SuggestCopyName(destDir, item.name, item.isDir);
        } catch (e) {
            deps.flash('粘贴失败：' + e, true);
            return;
        }
        if (suggested === item.name) {
            try {
                const result = await runPasteItems({items, cut: clip.cut}, destDir);
                if (result.failCount) deps.flash('粘贴失败：' + result.firstError, true);
                else deps.flash((clip.cut ? '已移动：' : '已粘贴：') + item.name);
            } catch (e) {
                deps.flash('粘贴失败：' + e, true);
            }
            return;
        }
        deps.openNameDialog({
            title: clip.cut ? '移动' : '粘贴',
            label: '新名称',
            value: suggested,
            selectStem: !item.isDir,
            okLabel: clip.cut ? '移动' : '粘贴',
            onSubmit: async (name: any) => {
                const result = await runPasteItems({items, cut: clip.cut}, destDir, {[item.path]: name});
                if (result.failCount) throw new Error(result.firstError);
            },
        });
        return;
    }
    const names = {};
    let renamed = 0;
    for (const item of items) {
        try {
            const suggested = await deps.backend.SuggestCopyName(destDir, item.name, item.isDir);
            if (suggested !== item.name) {
                (names as Record<string, any>)[item.path] = suggested;
                renamed++;
            }
        } catch (e) {
            deps.flash('粘贴失败：' + e, true);
            return;
        }
    }
    try {
        const result = await runPasteItems({items, cut: clip.cut}, destDir, names);
        if (result.failCount) {
            deps.flash('已粘贴 ' + result.okCount + ' 项，' + result.failCount + ' 项失败：' + result.firstError, true);
        } else {
            deps.flash((clip.cut ? '已移动 ' : '已粘贴 ') + result.okCount + ' 项' +
                (renamed ? '（' + renamed + ' 项自动重命名）' : '') +
                (skipped ? '，跳过 ' + skipped + ' 项' : ''));
        }
    } catch (e) {
        deps.flash('粘贴失败：' + e, true);
    }
}

function openCreateEntryDialog(dirPath: any, isDir: any, suggestedName: any, title: any, initialContent?: any) {
    deps.openNameDialog({
        title: title || (isDir ? '新建文件夹' : '新建文件'),
        label: isDir ? '文件夹名称' : '文件名',
        value: suggestedName || '',
        placeholder: isDir ? '例如：config' : '例如：data.json',
        selectStem: !isDir,
        okLabel: '创建',
        onSubmit: async (name: any) => {
            if (!deps.backend.CreateEntry) throw new Error('当前版本不支持新建');
            const target = await deps.backend.CreateEntry(dirPath, name, isDir);
            // 自定义模板：CreateEntry 建的是空文件（O_EXCL），模板正文随后由 SaveFile 写入。
            const body = !isDir && initialContent ? String(initialContent) : '';
            if (body && deps.backend.SaveFile) await deps.backend.SaveFile(target, body, 'lf', false, 'utf-8');
            if (deps.explorer) {
                await deps.explorer.refreshDir(dirPath);
                // 新建目录此刻必然为空：立即按「已加载空目录」落树（真实读一次），
                // 不给用户一个点开才发现是空的假箭头（反馈：点开闪一下、箭头消失）。
                if (isDir) await deps.explorer.primeCreatedDir(target);
                deps.explorer.selectPath(target, isDir);
            }
            if (isDir) {
                deps.flash('已新建文件夹：' + name.trim());
            } else {
                await deps.openPath(target);
            }
            // 新建可撤销：撤销删除（进回收站），重做则重新创建同名条目并回填模板正文
            history.push({
                label: '新建“' + deps.baseNameOf(target) + '”',
                undo: async () => {
                    if (!deps.backend.DeleteEntry) return false;
                    await deps.backend.DeleteEntry(target);
                    afterHistoryChange([target]);
                    return true;
                },
                redo: async () => {
                    const created = await deps.backend.CreateEntry(dirPath, deps.baseNameOf(target), isDir);
                    if (body && deps.backend.SaveFile) await deps.backend.SaveFile(created, body, 'lf', false, 'utf-8');
                    afterHistoryChange([created]);
                    if (deps.explorer) {
                        await deps.explorer.refreshDir(dirPath);
                        if (isDir) await deps.explorer.primeCreatedDir(created);
                    }
                    return true;
                },
            });
        },
    });
}

// ---- 临时草稿（docs/finished-plans/scratch-file.md）----
//
// 语言清单直接复用「新建文件」的内置类型表：应用里高亮 / 视图 / 运行配方全部按扩展名分派，
// 没有内容嗅探，所以「选语言」= 选扩展名（方案 §6）。零新表。
const scratchLangs = BUILTIN_FILE_TYPES.map((type: any) => {
    const dot = type.name.lastIndexOf('.');
    return {
        ext: type.name.slice(dot).toLowerCase(),
        // 'Markdown 文件' → 'Markdown'；'Shell 脚本' 原样
        label: type.label.replace(/文件$/, ''),
        group: type.group,
    };
});

// scratchLangItems：语言项 → 菜单项（只决定出现与标签，可用性由 scratchMenuItems 统一套）。
function scratchLangItems(dirPath: any, langs: any) {
    return langs.map((lang: any) => ({
        label: lang.label,
        shortcut: lang.ext,
        action: () => createScratchFile(dirPath, lang.ext),
    }));
}

// scratchMenuItems：新建菜单里「临时文件」的子菜单。
// 首行 = 上次用过的扩展名（settings.scratchExt，缺省 .md）一键建，其余是语言清单 + 更多…
function scratchMenuItems(dirPath: any) {
    const defExt = normalizeScratchExt(deps.settings && deps.settings.scratchExt);
    const readOnly = !!(deps.settings && deps.settings.readOnlyMode);
    const items = [
        {label: '临时文件（' + defExt + '）', icon: 'doc', action: () => createScratchFile(dirPath, defExt)},
        {sep: true},
        ...scratchLangItems(dirPath, scratchLangs.filter((lang: any) => lang.group === 'top')),
    ];
    const more = scratchLangs.filter((lang: any) => lang.group !== 'top');
    if (more.length) items.push({label: '更多…', submenu: scratchLangItems(dirPath, more)});
    for (const item of items) {
        if (!item.sep) item.disabled = readOnly;
    }
    return items;
}

// createScratchFile(dirPath, ext, opts)：临时文件的唯一编排。
//   dirPath —— 只表达「从哪个新建入口进来」，**不参与拼路径**：临时文件一律落工作区根的
//              .cadt/scratch/，不能跟着右键点中的子目录走（也不能落进 AI 免审写区 .cadt/tmp）。
//   ext     —— 临时文件扩展名（= 语言）。
//   opts.content —— 初始内容（编辑器选区「存为临时文件」用）。
// 落盘链路：AIEnsureDir（MkdirAll 幂等）→ CreateEntry（O_EXCL）→ SaveFile（有初始内容时）→ openPath。
// 不刷文件树：.cadt 在文件树里本来就被跳过，刷了也看不见，改为一句话 flash。
async function createScratchFile(dirPath: any, ext: any, opts: any = {}) {
    const ws = rootOf();
    if (!ws) {
        deps.flash('临时文件需要先打开工作区文件夹', true);
        return '';
    }
    if (deps.settings && deps.settings.readOnlyMode) {
        deps.flash('只读模式下不能新建临时文件', true);
        return '';
    }
    if (!deps.backend.AIEnsureDir || !deps.backend.CreateEntry || !deps.backend.SaveFile) {
        deps.flash('当前版本不支持临时文件', true);
        return '';
    }
    const dir = scratchDir(ws);
    const usedExt = normalizeScratchExt(ext);
    const content = opts && opts.content != null ? String(opts.content) : '';
    try {
        await deps.backend.AIEnsureDir(dir);
    } catch (e) {
        deps.flash('创建草稿目录失败：' + e, true);
        return '';
    }
    // JetBrains 风格命名：scratch.<ext>，同扩展名撞名时递增 scratch_1 / scratch_2 …
    // CreateEntry 走 O_EXCL 会报「已存在」，递增重试直到成功（上限 100，防极端堆积）。
    let target = '';
    let name = '';
    for (let seq = 0; seq < 100; seq += 1) {
        name = scratchDraftName(usedExt, seq);
        try {
            target = await deps.backend.CreateEntry(dir, name, false);
            break;
        } catch (e) {
            if (seq >= 99) {
                deps.flash('创建临时文件失败：' + e, true);
                return '';
            }
        }
    }
    if (!target) return '';
    if (content) {
        try {
            await deps.backend.SaveFile(target, content, 'lf', false, 'utf-8');
        } catch (e) {
            deps.flash('临时文件已建，但写入内容失败：' + e, true);
        }
    }
    // 「上次用过的扩展名」只影响下一次一键建临时文件，不值得走整份 applySettings（会重刷主题/字体）
    if (typeof deps.rememberScratchExt === 'function') deps.rememberScratchExt(usedExt);
    if (deps.openPath) await deps.openPath(target);
    // 文件树的「临时文件」节点要立刻能看到这份新临时文件（.cadt 不在文件系统通知范围内），
    // 顺手展开 + 选中它——比一句 flash 更明确的「东西在这儿」
    if (deps.explorer && typeof deps.explorer.refreshScratch === 'function') {
        try {
            await deps.explorer.refreshScratch({expand: true});
            if (typeof deps.explorer.selectPath === 'function') deps.explorer.selectPath(target, false);
        } catch (e) {}
    }
    const doc = deps.docs.find((item: any) => samePathValue(item.path, target));
    // 打开路径时 openPathsHere 已按目录判定过；这里补一次，保证「刚建的这份」一定有标记
    if (doc) {
        doc.draft = true;
        // 临时文件的预期是「立刻能写」：空内容 + 预览型格式（.md / .html）的首屏在 createDoc 里
        // 一律是预览视图，这里只对**刚建的空临时文件**改走代码视图，普通文件与已有内容不受影响。
        if (!content && doc.format && doc.format.preview && doc.mode === 'preview' &&
            doc === deps.file && typeof deps.switchMode === 'function') {
            deps.switchMode('code');
        }
    }
    deps.flash('已建临时文件：' + name + '（文件树「临时文件」）');
    history.push({
        label: '新建临时文件“' + name + '”',
        undo: async () => {
            if (!deps.backend.DeleteEntry) return false;
            await deps.backend.DeleteEntry(target); // 回收站，误撤销可取回
            afterHistoryChange([target]);
            return true;
        },
        redo: async () => {
            const created = await deps.backend.CreateEntry(dir, name, false);
            if (content && deps.backend.SaveFile) await deps.backend.SaveFile(created, content, 'lf', false, 'utf-8');
            afterHistoryChange([created]);
            return true;
        },
    });
    return target;
}

// 打开「菜单管理」设置页（右键子菜单底部的「配置菜单…」入口）。
function openNewFileMenuSettings() {
    if (!deps.openSettings) return;
    deps.openSettings('new-file-menu');
}

// newFileMenuItems：按 settings.newFileMenu 合成「新建」子菜单。
// 只决定「出现与顺序」，不绕过 readOnlyMode（入口在 showExplorerMenu 里整体禁用，这里再兜一层）。
function newFileMenuItems(dirPath: any) {
    const {top, more} = resolveNewFileMenu(deps.settings && deps.settings.newFileMenu);
    const readOnly = !!(deps.settings && deps.settings.readOnlyMode);
    const createType = (type: any) => openCreateEntryDialog(
        dirPath, false, type.name, '新建 ' + type.label, type.content);
    const items: any[] = [];
    let specials = 0;
    let types = 0;
    for (const entry of top) {
        if (entry.kind === 'special') {
            specials += 1;
            if (entry.id === 'file.dialog') {
                items.push({label: entry.label, icon: 'file', disabled: readOnly,
                    action: () => openCreateEntryDialog(dirPath, false, '', '新建文件')});
            } else if (entry.id === 'dir.dialog') {
                items.push({label: entry.label, icon: 'folder', disabled: readOnly,
                    action: () => openCreateEntryDialog(dirPath, true, '新建文件夹', '新建文件夹')});
            } else if (entry.id === 'scratch') {
                // 临时草稿：有工作区且非只读才可用；不可用时保留灰占位（不给点了没反应的条目）。
                // 子菜单首行是「上次用过的扩展名」一键建，其余是语言清单（方案 §6）。
                const available = !!rootOf() && !readOnly;
                items.push({
                    label: entry.label,
                    icon: 'doc',
                    disabled: !available,
                    submenu: available ? scratchMenuItems(dirPath) : undefined,
                });
            }
            continue;
        }
        if (specials && !types) items.push({sep: true});
        types += 1;
        items.push({...fileTypeMenuItem(entry, createType), disabled: readOnly});
    }
    if (more.length) {
        items.push({sep: true});
        items.push({
            label: '更多', icon: 'more', disabled: readOnly,
            submenu: more.map((type: any) => fileTypeMenuItem(type, createType)),
        });
    }
    items.push({sep: true});
    items.push({label: '配置菜单…', icon: 'gear', action: openNewFileMenuSettings});
    return items;
}

// 窗口根被重命名/移动后同步所有「当前根」：
//   · 窗口绑定（单工作区）→ 写回 deps.workspaceFolder（真值）
//   · 视图根（多工作区）  → 经 setCurrentRoot 写 lastFocusedRoot
// 只改窗口绑定是不够的：多工作区下 deps.workspaceFolder 恒空、分支根本不进来，
// 而 currentRoot() 仍返回旧路径 → 面包屑 / git / 便签 / 草稿目录全部指向已不存在的目录。
// 返回是否真的改了（调用方据此决定要不要 setRoot / 重画）。
function remapRoots(oldPath: any, newPath: any) {
    let changed = false;
    if (deps.workspaceFolder) {
        const next = remapPathValue(deps.workspaceFolder, oldPath, newPath);
        if (next !== deps.workspaceFolder) {
            deps.workspaceFolder = next;
            changed = true;
        }
    }
    if (typeof deps.setCurrentRoot === 'function') {
        const cur = typeof deps.currentRootOf === 'function' ? deps.currentRootOf() : '';
        const next = cur ? remapPathValue(cur, oldPath, newPath) : '';
        if (next && next !== cur) {
            deps.setCurrentRoot(next);
            changed = true;
        }
    }
    return changed;
}

function applyRenamedPath(oldPath: any, newPath: any) {
    let activeChanged = false;
    for (const doc of deps.docs) {
        if (!doc.path) continue;
        const next = remapPathValue(doc.path, oldPath, newPath);
        if (next === doc.path) continue;
        doc.path = next;
        doc.name = deps.baseNameOf(next);
        if (doc === deps.file) activeChanged = true;
    }
    if (remapRoots(oldPath, newPath)) deps.renderWorkspaceCrumbs();
    for (const entry of deps.closedTabs) {
        if (entry.path) entry.path = remapPathValue(entry.path, oldPath, newPath);
    }
    if (deps.fileClipboard) {
        for (const item of deps.fileClipboard.items) {
            const next = remapPathValue(item.path, oldPath, newPath);
            if (next === item.path) continue;
            item.path = next;
            item.name = deps.baseNameOf(next);
        }
    }
    if (deps.explorer) {
        deps.explorer.pathRenamed(oldPath, newPath);
        if (deps.fileClipboard && deps.fileClipboard.cut) deps.explorer.setCutPaths(deps.fileClipboard.items.map((item: any) => item.path));
        if (activeChanged && deps.file) deps.explorer.setActive(deps.file.path);
    }
    if (activeChanged && deps.file) {
        deps.setFilename(deps.file.name, deps.file.path);
        deps.renderBreadcrumb(deps.file.path);
        deps.updateWindowTitle();
    }
    deps.renderTabs();
    deps.flash('已重命名为：' + deps.baseNameOf(newPath));
}

// 真正执行删除并做联动（关闭文档 / 清剪贴板 / 差量刷新 / 留痕）。
// deleteExplorerEntries 与历史回放共用，避免两套逻辑分叉。
async function performDelete(items: any, opts?: any) {
    const skipLog = !!(opts && opts.skipLog);
    const deleted: any[] = [];
    const failures: any[] = [];
    for (const item of items) {
        try {
            await deps.backend.DeleteEntry(item.path);
            deleted.push(item);
        } catch (e) {
            failures.push(item.name + '：' + (((e as Error)?.message) || e));
        }
    }
    if (deleted.length) {
        for (const doc of deps.docs.slice()) {
            if (!doc.path) continue;
            if (deleted.some((item: any) =>
                item.isDir ? pathWithinValue(item.path, doc.path) : samePathValue(item.path, doc.path))) {
                deps.closeDocNow(doc, false);
            }
        }
        deps.closedTabs = deps.closedTabs.filter((entry: any) => !deleted.some((item: any) =>
            item.isDir ? pathWithinValue(item.path, entry.path) : samePathValue(item.path, entry.path)));
        if (deps.fileClipboard && deps.fileClipboard.cut) {
            deps.fileClipboard.items = deps.fileClipboard.items.filter((item: any) => !deleted.some((target: any) =>
                target.isDir ? pathWithinValue(target.path, item.path) : samePathValue(target.path, item.path)));
            if (!deps.fileClipboard.items.length) deps.fileClipboard = null;
        }
        if (deps.explorer) {
            for (const item of deleted) deps.explorer.removePath(item.path);
            deps.explorer.setCutPaths(deps.fileClipboard && deps.fileClipboard.cut ? deps.fileClipboard.items.map((item: any) => item.path) : []);
            // 删除已在树里就地摘掉；这里只把该目录标脏走差量刷新（列表模式靠它重扫）。
            // 绝不能调 explorer.refresh()：那是「点刷新按钮」的全量重建（tree=null → 逐级重载），
            // 会把展开态与滚动位置一起丢掉，看起来就是整棵树闪一下又折叠回去。
            for (const item of deleted) deps.explorer.notifyFileChange(item.path);
        }
        // 操作留痕：逐项记录（回收站可撤销，故记路径而非仅计数）。回放不重复记。
        if (!skipLog) {
            for (const item of deleted) {
                deps.activityLog.log('file.delete', item.path, {count: deleted.length, toRecycle: true});
            }
        }
    }
    if (failures.length) {
        deps.flash('删除失败：' + failures[0] + (failures.length > 1 ? '（另有 ' + (failures.length - 1) + ' 项失败）' : ''), true);
        return false;
    }
    deps.flash(deleted.length > 1 ? '已删除 ' + deleted.length + ' 个项目' : '已删除：' + deleted[0].name);
    return true;
}

// 从系统回收站还原（撤销删除）；整批全部成功才算成功，避免栈状态与实际文件不一致。
async function performRestore(items: any) {
    if (!deps.backend.RestoreEntry) {
        deps.flash('当前版本不支持从回收站还原', true);
        return false;
    }
    const failures: any[] = [];
    for (const item of items) {
        try {
            await deps.backend.RestoreEntry(item.path);
            afterHistoryChange([item.path]);
        } catch (e) {
            failures.push(item.name + '：' + (((e as Error)?.message) || e));
        }
    }
    if (failures.length) {
        deps.flash('还原失败：' + failures[0] + (failures.length > 1 ? '（另有 ' + (failures.length - 1) + ' 项失败）' : ''), true);
        return false;
    }
    deps.flash(items.length > 1 ? '已还原 ' + items.length + ' 个项目' : '已还原：' + items[0].name);
    return true;
}

function deleteExplorerEntries(targets: any) {
    const list = clipboardItems(targets);
    if (!list.length) return;
    if (!deps.backend.DeleteEntry) {
        deps.flash('当前版本不支持删除', true);
        return;
    }
    if (deps.settings.readOnlyMode) {
        deps.flash('只读模式下不能删除', true);
        return;
    }
    const rootPath = deps.explorer && deps.explorer.getRoot ? deps.explorer.getRoot() : '';
    const deletable = list.filter((item: any) => !(rootPath && samePathValue(rootPath, item.path)));
    if (!deletable.length) {
        deps.flash('不能删除文件树的根目录', true);
        return;
    }
    const openDocs = deps.docs.filter((doc: any) => doc.path && deletable.some((item: any) =>
        item.isDir ? pathWithinValue(item.path, doc.path) : samePathValue(item.path, doc.path)));
    const dirty = openDocs.some((doc: any) => doc.dirty);
    const what = deletable.length === 1 ? '“' + deletable[0].name + '”' : '选中的 ' + deletable.length + ' 个项目';
    const message = dirty
        ? what + '已打开且有未保存的修改，删除后这些修改会一并丢失。\n确定移到回收站吗？'
        : what + '将被移到回收站，确定继续吗？';
    deps.openConfirmDialog(message, async () => {
        const items = deletable.map((item: any) => ({...item}));
        const ok = await performDelete(items);
        if (ok) {
            const label = items.length > 1 ? '删除 ' + items.length + ' 项' : '删除“' + items[0].name + '”';
            history.push({
                label,
                undo: () => performRestore(items),
                redo: () => performDelete(items, {skipLog: true}),
            });
        }
    }, '删除', '删除', 'danger');
}

// 重命名到指定路径并做全链联动；正向与撤销共用。
async function performRename(path: any, newName: any, opts?: any) {
    const newPath = await deps.backend.RenameEntry(path, newName);
    if (!newPath || newPath === path) return false;
    applyRenamedPath(path, newPath);
    afterHistoryChange([path, newPath]);
    if (!(opts && opts.quiet)) deps.activityLog.log('file.rename', newPath, {from: deps.actRel(path)});
    return {newPath};
}

function openRenameEntryDialog(info: any) {
    deps.openNameDialog({
        title: info.isDir ? '重命名文件夹' : '重命名文件',
        label: '新名称',
        value: info.name,
        selectStem: !info.isDir,
        okLabel: '重命名',
        onSubmit: async (name: any) => {
            if (!deps.backend.RenameEntry) throw new Error('当前版本不支持重命名');
            const oldPath = info.path;
            const oldName = deps.baseNameOf(oldPath);
            const result = await performRename(oldPath, name);
            if (!result) return;
            const newPath = result.newPath;
            const label = '重命名“' + oldName + '”';
            history.push({
                label,
                undo: () => performRename(newPath, oldName, {quiet: true}).then((r) => !!r),
                redo: () => performRename(oldPath, name, {quiet: true}).then((r) => !!r),
            });
        },
    });
}

function relativePathFrom(path: any, root: any) {
    if (!path || !root) return '';
    const target = String(path).replace(/\\/g, '/');
    const base = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!base) return '';
    const lowerTarget = target.toLowerCase();
    const lowerBase = base.toLowerCase();
    if (lowerTarget === lowerBase) return '.';
    if (!lowerTarget.startsWith(lowerBase + '/')) return '';
    return target.slice(base.length + 1);
}

function copyPathMenuItems(targets: any) {
    const list = clipboardItems(targets);
    const root = rootOf() || (deps.explorer && deps.explorer.getRoot ? deps.explorer.getRoot() : '');
    const absolute = list.map((item: any) => item.path).join('\r\n');
    const relativeParts = list.map((item: any) => relativePathFrom(item.path, root));
    const relative = relativeParts.every(Boolean) ? relativeParts.join('\r\n') : '';
    const names = list.map((item: any) => item.name).join('\r\n');
    return [
        {label: '绝对路径', subId: 'absolute', disabled: !absolute, action: () => deps.copyText(absolute, '绝对路径')},
        {label: '相对路径', subId: 'relative', disabled: !relative, action: () => deps.copyText(relative, '相对路径')},
        {sep: true},
        {label: '文件名', subId: 'name', disabled: !names, action: () => deps.copyText(names, '文件名')},
    ];
}

async function undoExplorer() {
    if (!history.canUndo()) return false;
    const label = history.peekUndo();
    const ok = await history.undo();
    if (ok) deps.flash('已撤销：' + label);
    return ok;
}

async function redoExplorer() {
    if (!history.canRedo()) return false;
    const label = history.peekRedo();
    const ok = await history.redo();
    if (ok) deps.flash('已重做：' + label);
    return ok;
}

function showExplorerMenu(info: any, x: any, y: any) {
    if (!deps.ctxMenu || !info) return;
    // 「临时草稿」固定节点是界面给的入口，不是一个用户可以搬/删的普通目录：
    // 只给「新建草稿 / 刷新 / 定位 / 去清理」四件事，避免误删整个 scratch 目录。
    if (info.scratch) {
        const readOnly = !!(deps.settings && deps.settings.readOnlyMode);
        deps.ctxMenu.open([
            {label: '新建临时文件', icon: 'plus', disabled: readOnly, submenu: scratchMenuItems(info.path)},
            {sep: true},
            {label: '刷新', icon: 'refresh', action: () => deps.explorer && deps.explorer.refreshScratch && deps.explorer.refreshScratch({expand: true})},
            {label: '在文件管理器中显示', icon: 'folder', action: () => deps.showPathInFolder(info.path)},
            {sep: true},
            {label: '存储与清理…', icon: 'gear', action: () => deps.openSettings && deps.openSettings('storage')},
        ], x, y);
        return;
    }
    const isDir = !!info.isDir;
    const selected = deps.explorer ? deps.explorer.getSelection() : [];
    const targets = selected.length ? selected : [{path: info.path, name: info.name, isDir}];
    const rootPath = deps.explorer && deps.explorer.getRoot ? deps.explorer.getRoot() : '';
    const deletable = targets.filter((item: any) => !(rootPath && samePathValue(rootPath, item.path)));
    const items: any[] = [];
    // 低频项收进菜单最底部的「更多…」二级菜单（文件菜单瘦身）：在新窗口打开 / 独立窗口查看 / 阅读此文件 / 计算哈希。
    const moreItems: any[] = [];
    if (isDir) {
        items.push({
            label: '新建',
            icon: 'plus',
            disabled: !!deps.settings.readOnlyMode,
            submenu: newFileMenuItems(info.path),
        });
        items.push({label: '作为书籍阅读', icon: 'doc', action: () => deps.readingMode && deps.readingMode.openBook(info.path)});
        items.push({label: '用默认应用打开', icon: 'open-folder', action: () => deps.openWithDefaultApp(info.path)});
    } else {
        items.push({label: '打开', icon: 'open-folder', action: () => deps.openPath(info.path)});
        items.push({label: '以只读打开', icon: 'open-folder', action: () => deps.openPath(info.path, {readOnly: true})});
        items.push({label: '用默认应用打开', icon: 'open-folder', action: () => deps.openWithDefaultApp(info.path)});
        moreItems.push({label: '在新窗口中打开', icon: 'new-window', action: () => deps.openInNewWindows([info.path])});
        // 轻量查看窗（辅助窗第二批）：只读、不占工作区归属，双击即看的正路
        if (deps.backend && deps.backend.OpenLightView) {
            moreItems.push({label: '在独立窗口查看（轻量）', icon: 'new-window', action: () => {
                deps.backend.OpenLightView(info.path).catch((e: any) => deps.flash && deps.flash('打开轻量查看窗失败：' + (((e as Error)?.message) || e), true));
            }});
        }
        if (deps.readingMode && /\.(md|markdown|mdx|txt|docx|epub)$/i.test(info.name || '')) {
            moreItems.push({label: '阅读此文件', icon: 'doc', action: () => deps.readingMode.openSingleFile(info.path)});
        }
        items.push(...deps.aiReferenceFileMenuItems({path: info.path, name: info.name}));
        if (deps.gitStateCache.map.get(info.path.replace(/\\/g, '/'))) {
            items.push({label: 'Git：查看差异', icon: 'diff', action: () => deps.showGitDiff(info.path)});
        }
        const compareTargets = selected.filter((item: any) => item && item.path && !item.isDir);
        if (compareTargets.length === 2) {
            items.push({
                label: '比较这两个文件…',
                icon: 'doc',
                action: () => deps.openDiffDialog(compareTargets[0].path, compareTargets[1].path),
            });
        }
    }
    items.push({sep: true});
    // 插件文件树右键动作（按路径/扩展名命中）：宿主只拿菜单项数据，执行体在插件侧
    if (typeof deps.pluginFileActionsFor === 'function') {
        try {
            const pluginActions = deps.pluginFileActionsFor(info.path) || [];
            for (const a of pluginActions) {
                items.push({
                    label: '插件：' + a.label,
                    icon: 'puzzle',
                    action: () => Promise.resolve(a.run(a.ctx || {path: info.path, name: info.name, isDir}))
                        .catch((e: any) => deps.flash && deps.flash('插件动作失败：' + (((e as Error)?.message) || e), true)),
                });
            }
            if (pluginActions.length) items.push({sep: true});
        } catch (e) {}
    }
    items.push({label: '复制', shortcut: 'Ctrl+C', icon: 'copy', action: () => setFileClipboard(targets, false)});
    items.push({
        label: '剪切',
        shortcut: 'Ctrl+X',
        icon: 'cut',
        disabled: !!deps.settings.readOnlyMode,
        action: () => setFileClipboard(targets, true),
    });
    items.push({
        label: '粘贴',
        shortcut: 'Ctrl+V',
        icon: 'paste',
        // 系统剪贴板里的文件只有异步读得到，菜单是同步渲染的，所以不再按内存态禁用：
        // 只拦只读模式（写盘），点下去再异步判定「剪贴板里没有文件」并提示。
        disabled: !!deps.settings.readOnlyMode,
        action: () => pasteFileClipboard(info),
    });
    items.push({sep: true});
    if (isDir) {
        items.push({label: '设为文件树根目录', icon: 'folder', action: () => deps.openFolderWorkspace(info.path)});
        items.push({
            label: '结构化目录',
            iconHtml: iconSvg('structured-dir'),
            submenu: [
                {label: '复制', icon: 'copy', action: () => deps.copyStructuredDir(info.path)},
                {label: '导出…', icon: 'save', action: () => deps.exportStructuredDir(info.path)},
            ],
        });
        items.push({sep: true});
    }
    items.push({
        label: '重命名…',
        icon: 'rename',
        disabled: !!deps.settings.readOnlyMode || targets.length !== 1,
        action: () => openRenameEntryDialog(info),
    });
    items.push({
        label: '删除',
        shortcut: 'Delete',
        icon: 'trash',
        danger: true,
        disabled: !!deps.settings.readOnlyMode || !deletable.length,
        action: () => deleteExplorerEntries(targets),
    });
    // 主从菜单默认子项：点「复制路径」直达上次选过的形式（首次默认绝对路径），悬停展开可换。
    items.push({label: '复制路径', icon: 'copy', defaultSubKey: 'explorer-copy-path', defaultSub: 'absolute', submenu: copyPathMenuItems(targets)});
    items.push({label: '在文件管理器中显示', icon: 'folder', action: () => deps.showPathInFolder(info.path)});
    // 计算哈希（候选功能路线图 §4.5）：单文件动作，一次读盘四算法（下载校验 / 文件比对）
    if (!isDir && targets.length === 1 && deps.backend && typeof deps.backend.ComputeFileHash === 'function') {
        moreItems.push({label: '计算哈希…', icon: 'shield', action: () => showFileHashDialog(info.path)});
    }
    items.push({sep: true});
    items.push({label: '属性…', icon: 'info', action: () => deps.showFileProperties(info.path)});
    // 「更多…」收纳低频项，放在菜单最底部；没有可收纳项时不渲染空菜单。
    // 注：文件树右键不再提供「刷新」——外部变更已由文件系统通知差量刷新，工具栏刷新按钮仍是显式全量重建入口。
    if (moreItems.length) {
        items.push({sep: true});
        items.push({label: '更多…', icon: 'more', submenu: moreItems});
    }
    deps.ctxMenu.open(items, x, y);
}

// —— 文件哈希（候选功能路线图 §4.5）：弹层立即出现并显示「计算中…」，
// ComputeFileHash 返回后逐行填值；大文件读盘期间可随时 Esc 关闭（onClose 置 disposed，
// 迟到的 resolve 不再碰 DOM）。只读源文件，不写盘。 ——
const FILE_HASH_ALGOS = ['md5', 'sha1', 'sha256', 'sha512'];
const FILE_HASH_LABELS = {
    md5: 'MD5（仅校验用）',
    sha1: 'SHA-1（仅校验用）',
    sha256: 'SHA-256（推荐）',
    sha512: 'SHA-512',
};

function showFileHashDialog(path: any) {
    if (!deps.backend || !deps.backend.ComputeFileHash) {
        deps.flash('当前版本不支持文件哈希', true);
        return;
    }
    let disposed = false;
    const rows = {};
    const root = el('div', 'dialog explorer-hash-dlg');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '文件哈希');
    // 标准 .dialog 外壳：头部用 .dialog-head 命中 main.js 的 createDialogDrag 规则（可拖动）
    const head = el('div', 'dialog-head');
    const headMain = el('div', 'dialog-head-main');
    const headIcon = el('span', 'dialog-icon');
    headIcon.innerHTML = iconSvg('shield', 16);
    headMain.append(headIcon, el('span', 'dialog-title', '文件哈希'));
    const headClose = el('button', 'dialog-close');
    (headClose as HTMLButtonElement).type = 'button';
    headClose.setAttribute('aria-label', '关闭');
    headClose.innerHTML = iconSvg('close', 12);
    headClose.addEventListener('click', () => closeDialog());
    head.append(headMain, headClose);
    root.appendChild(head);

    const body = el('div', 'dialog-body');
    const name = String(path).split(/[\\/]/).pop() || path;
    const fileCard = el('div', 'explorer-hash-file');
    fileCard.appendChild(el('div', 'explorer-hash-fname', name));
    const meta = el('div', 'explorer-hash-meta', '计算中…');
    fileCard.appendChild(meta);
    body.appendChild(fileCard);
    for (const algo of FILE_HASH_ALGOS) {
        const row = el('div', 'explorer-hash-row' + (algo === 'sha256' ? ' rec' : ''));
        const label = el('span', 'explorer-hash-name', (FILE_HASH_LABELS as Record<string, string>)[algo] || algo);
        const value = el('span', 'explorer-hash-value mono', '…');
        const copyBtn = el('button', 'dlg-btn explorer-hash-copy', '复制');
        (copyBtn as HTMLButtonElement).type = 'button';
        (copyBtn as HTMLButtonElement).disabled = true;
        copyBtn.addEventListener('click', () => {
            const text = (rows as Record<string, any>)[algo] && (rows as Record<string, any>)[algo].done ? value.textContent : '';
            if (text) Promise.resolve(deps.copyText(text, algo.toUpperCase() + ' 哈希')).catch(() => {});
        });
        row.append(label, value, copyBtn);
        body.appendChild(row);
        (rows as Record<string, any>)[algo] = {value, copyBtn, done: false};
    }
    root.appendChild(body);

    const foot = el('div', 'dialog-footer');
    const copyAllBtn = el('button', 'dlg-btn', '复制全部');
    (copyAllBtn as HTMLButtonElement).type = 'button';
    (copyAllBtn as HTMLButtonElement).disabled = true;
    copyAllBtn.addEventListener('click', () => {
        const text = FILE_HASH_ALGOS
            .filter((algo: any) => (rows as Record<string, any>)[algo] && (rows as Record<string, any>)[algo].done)
            .map((algo: any) => algo + '  ' + (rows as Record<string, any>)[algo].value.textContent)
            .join('\r\n');
        if (text) Promise.resolve(deps.copyText(text, '全部哈希')).catch(() => {});
    });
    const closeBtn = el('button', 'dlg-btn', '关闭');
    (closeBtn as HTMLButtonElement).type = 'button';
    closeBtn.addEventListener('click', () => closeDialog());
    foot.append(closeBtn, copyAllBtn);
    root.appendChild(foot);
    // 弹层硬规范：注册进 overlay-stack + 自挂 DOM（overlay-stack 只管栈序与 z-index，
    // el 的挂载 / 拆除是调用方职责——审查 P0；先 root.remove() 自拆再 dispose 出栈）
    const handle = overlayStack.open({
        id: 'explorer-hash-dialog',
        kind: 'modal',
        el: root,
        onClose: () => {
            closeDialog();
            return true;
        },
    });
    document.body.appendChild(root);

    function closeDialog() {
        disposed = true;
        root.remove();
        handle.dispose();
    }
    const started = Date.now();
    Promise.resolve(deps.backend.ComputeFileHash(path, FILE_HASH_ALGOS))
        .then((result: any) => {
            if (disposed || !result) return;
            const hashes = (result && result.hashes) || {};
            meta.textContent = formatBytes(Number(result.size) || 0) +
                ' · ' + Math.max(0, Number(result.elapsedMs) || (Date.now() - started)) + ' ms' +
                (result.mock ? ' · dev mock' : '');
            let allDone = true;
            for (const algo of FILE_HASH_ALGOS) {
                const row = (rows as Record<string, any>)[algo];
                const value = hashes[algo];
                if (value) {
                    row.value.textContent = String(value);
                    (row.copyBtn as HTMLButtonElement).disabled = false;
                    row.done = true;
                } else {
                    row.value.textContent = '—（该算法未返回）';
                    allDone = false;
                }
            }
            (copyAllBtn as HTMLButtonElement).disabled = !allDone;
        })
        .catch((e: any) => {
            if (disposed) return;
            meta.textContent = '计算失败：' + (((e as Error)?.message) || e);
            meta.classList.add('explorer-hash-error');
        });
}

    return {
        remapPathValue,
        parentFolderOf,
        samePathValue,
        pathWithinValue,
        clipboardItems,
        setFileClipboard,
        resolvePasteClip,
        applyMovedPath,
        runPasteItems,
        moveEntriesByDrag,
        pasteFileClipboard,
        openCreateEntryDialog,
        newFileMenuItems,
        // 临时草稿：编排与菜单各一份，供 文件 → 新建 / 编辑器右键 复用（不复制实现）
        createScratchFile,
        scratchMenuItems,
        applyRenamedPath,
        deleteExplorerEntries,
        openRenameEntryDialog,
        undoExplorer,
        redoExplorer,
        canUndoExplorer: () => history.canUndo(),
        canRedoExplorer: () => history.canRedo(),
        relativePathFrom,
        copyPathMenuItems,
        showExplorerMenu,
    };
}
