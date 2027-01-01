// explorer-file-clipboard.test.ts：跨应用文件剪贴板的**粘贴来源决策**（纯逻辑）。
//
// 覆盖方案 docs/unfinished-plans/cross-app-file-clipboard.md §五 阶段 2–3：
//   - 系统剪贴板（资源管理器复制/剪切过来的）优先，空则回退应用内存态；
//   - 剪贴板里列着但已不存在的文件不刷一串失败，全部失效时给一条明确提示；
//   - 复制/剪切同步写系统剪贴板（fire-and-forget，写失败只提示不影响内存态）；
//   - 只读模式拦粘贴。
// 真实 Win32 剪贴板由 Go 侧 internal/clipboard 的单测与手工验收覆盖，这里只测 JS 决策。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createExplorerOps} from '../../src/explorer/explorer-ops.ts';

// makeDeps 造一份最小可用 deps：backend / explorer / settings 是浅合并，
// 用例只覆盖自己关心的方法，其余保持默认。
function makeDeps(patch = {}) {
    const calls = {copied: [], moved: [], flashed: [], system: [], refreshed: []};
    const deps = {
        settings: {readOnlyMode: false},
        docs: [],
        closedTabs: [],
        file: null,
        fileClipboard: null,
        actRel: (path) => path,
        activityLog: {log: () => {}},
        baseNameOf: (path) => String(path || '').replace(/\\/g, '/').split('/').pop(),
        flash: (message) => calls.flashed.push(message),
        renderTabs: () => {},
        renderWorkspaceCrumbs: () => {},
        setFilename: () => {},
        renderBreadcrumb: () => {},
        updateWindowTitle: () => {},
        openNameDialog: () => {},
        explorer: {
            refreshDir: async (dir) => calls.refreshed.push(dir),
            selectPaths: () => {},
            removePath: () => {},
            setActive: () => {},
            setRoot: () => {},
            setCutPaths: () => {},
            getSelection: () => [],
            getRoot: () => 'D:/ws',
            refresh: () => {},
        },
        backend: {
            SuggestCopyName: async (dir, name) => name,
            CopyEntry: async (src, dir, name) => {
                calls.copied.push({src, dir, name});
                return dir + '/' + name;
            },
            MoveEntry: async (src, dir, name) => {
                calls.moved.push({src, dir, name});
                return dir + '/' + name;
            },
            // 默认：系统剪贴板里没有文件（纯内存态路径，即改前行为）
            ReadClipboardFiles: async () => ({entries: [], cut: false, missing: 0}),
            CopyFilesToClipboard: async (paths, cut) => {
                calls.system.push({paths, cut});
            },
        },
    };
    for (const key of Object.keys(patch)) {
        const value = patch[key];
        if (value && typeof value === 'object' && !Array.isArray(value) && deps[key] && typeof deps[key] === 'object') {
            Object.assign(deps[key], value);
        } else {
            deps[key] = value;
        }
    }
    // deps 是逐键覆盖的桩，凑不齐完整 ExplorerOpsDeps → 放宽调用点
    return {deps, calls, mod: (createExplorerOps as any)(deps)};
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const DEST = {path: 'D:/ws/dest', isDir: true};

// ---- resolvePasteClip（决策纯函数） ----

test('系统剪贴板里有文件就以它为准（哪怕内存态也在）', () => {
    const {mod} = makeDeps();
    const resolved = mod.resolvePasteClip(
        {entries: [{path: 'C:/ext/a.txt', name: 'a.txt', isDir: false}], cut: false, missing: 0},
        {items: [{path: 'C:/app/b.txt', name: 'b.txt', isDir: false}], cut: true},
    );
    assert.equal(resolved.status, 'files');
    assert.deepEqual(resolved.clip.items.map((item) => item.path), ['C:/ext/a.txt']);
    assert.equal(resolved.clip.cut, false, '剪切标记取系统剪贴板的，不能沿用内存态');
});

test('系统剪贴板没有文件时回退内存态，剪切标记跟着内存态', () => {
    const {mod} = makeDeps();
    const resolved = mod.resolvePasteClip(
        {entries: [], cut: false, missing: 0},
        {items: [{path: 'C:/app/b.txt', name: 'b.txt', isDir: false}], cut: true},
    );
    assert.equal(resolved.status, 'files');
    assert.deepEqual(resolved.clip.items.map((item) => item.path), ['C:/app/b.txt']);
    assert.equal(resolved.clip.cut, true);
});

test('绑定缺失 / 读取失败（external 为 null）也回退内存态', () => {
    const {mod} = makeDeps();
    assert.equal(mod.resolvePasteClip(null, null).status, 'none');
    const resolved = mod.resolvePasteClip(null, {items: [{path: 'C:/app/b.txt', name: 'b.txt'}], cut: false});
    assert.equal(resolved.status, 'files');
    assert.equal(resolved.clip.items.length, 1);
});

test('剪贴板里的文件全部失效时明确报失效，不退回陈旧内存态', () => {
    const {mod} = makeDeps();
    const resolved = mod.resolvePasteClip(
        {entries: [], cut: true, missing: 3},
        {items: [{path: 'C:/app/b.txt', name: 'b.txt'}], cut: false},
    );
    assert.equal(resolved.status, 'missing');
    assert.equal(resolved.clip, null);
});

test('systemTrusted=false：完全忽略系统剪贴板，只用内存态（写入失败/未完成）', () => {
    const {mod} = makeDeps();
    const resolved = mod.resolvePasteClip(
        {entries: [{path: 'C:/外部/B.txt', name: 'B.txt', isDir: false}], cut: true, missing: 0},
        {items: [{path: 'D:/ws/A.txt', name: 'A.txt', isDir: false}], cut: false},
        false,
    );
    assert.equal(resolved.status, 'files');
    assert.deepEqual(resolved.clip.items.map((item) => item.path), ['D:/ws/A.txt']);
    assert.equal(resolved.clip.cut, false, '剪切标记也必须取内存态，不能沿用系统剪贴板的');
});

test('外部条目缺 name 时用 basename 兜底，重复路径只留一条', () => {
    const {mod} = makeDeps();
    const resolved = mod.resolvePasteClip({
        entries: [
            {path: 'C:/ext/数据 表.csv', isDir: false},
            {path: 'C:\\ext\\数据 表.csv', isDir: false},
        ],
        cut: false,
        missing: 0,
    }, null);
    assert.equal(resolved.clip.items.length, 1, 'Windows 路径大小写/斜杠归一后算同一条');
    assert.equal(resolved.clip.items[0].name, '数据 表.csv');
});

// ---- setFileClipboard：同步写系统剪贴板 ----

test('复制/剪切把路径列表同步写进系统剪贴板（fire-and-forget）', async () => {
    const {deps, calls, mod} = makeDeps();
    mod.setFileClipboard([{path: 'D:/ws/a.json', name: 'a.json', isDir: false}], true);
    await tick();
    assert.deepEqual(calls.system, [{paths: ['D:/ws/a.json'], cut: true}]);
    assert.deepEqual(deps.fileClipboard.items.map((item) => item.path), ['D:/ws/a.json']);
    assert.equal(deps.fileClipboard.cut, true);
});

test('写系统剪贴板失败只提示，内存态照旧生效（应用内粘贴仍可用）', async () => {
    const {deps, calls, mod} = makeDeps({
        backend: {
            CopyFilesToClipboard: async () => {
                throw new Error('clipboard busy');
            },
        },
    });
    mod.setFileClipboard([{path: 'D:/ws/a.json', name: 'a.json', isDir: false}], false);
    await tick();
    assert.deepEqual(calls.flashed, ['已复制：a.json', '复制到系统剪贴板失败，应用内粘贴仍可用']);
    assert.equal(deps.fileClipboard.items.length, 1);
});

test('旧后端没有 CopyFilesToClipboard 时静默跳过（不抛、不提示）', async () => {
    const {deps, calls, mod} = makeDeps({backend: {CopyFilesToClipboard: null}});
    mod.setFileClipboard([{path: 'D:/ws/a.json', name: 'a.json', isDir: false}], false);
    await tick();
    assert.deepEqual(calls.flashed, ['已复制：a.json']);
    assert.equal(deps.fileClipboard.items.length, 1);
});

test('系统写入失败：粘贴用应用内复制的文件，绝不误动系统剪贴板残留的外部文件', async () => {
    // 高危回归：应用内复制 A → 写系统剪贴板失败 → 系统剪贴板仍是外部 B（且带剪切标记）。
    // 若粘贴误信系统剪贴板，会移动 B（误删用户外部文件）。必须回退内存态用 A。
    const {calls, mod} = makeDeps({
        backend: {
            CopyFilesToClipboard: async () => { throw new Error('clipboard busy'); },
            ReadClipboardFiles: async () => ({
                entries: [{path: 'C:/外部/B.txt', name: 'B.txt', isDir: false}], cut: true, missing: 0,
            }),
        },
    });
    mod.setFileClipboard([{path: 'D:/ws/A.txt', name: 'A.txt', isDir: false}], false);
    await tick();
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.copied.map((item) => item.src), ['D:/ws/A.txt'], '应复制应用内的 A');
    assert.deepEqual(calls.moved, [], '绝不能移动系统剪贴板残留的外部 B');
});

// ---- pasteFileClipboard：读哪边、怎么粘贴 ----

test('粘贴优先用系统剪贴板里的文件（资源管理器复制过来的）', async () => {
    const {calls, mod} = makeDeps({
        fileClipboard: {items: [{path: 'D:/ws/stale.json', name: 'stale.json', isDir: false}], cut: false},
        backend: {
            ReadClipboardFiles: async () => ({
                entries: [{path: 'C:/外部/a.txt', name: 'a.txt', isDir: false}],
                cut: false,
                missing: 0,
            }),
        },
    });
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.copied.map((item) => item.src), ['C:/外部/a.txt']);
    assert.deepEqual(calls.moved, []);
});

test('系统剪贴板标了剪切（DROPEFFECT_MOVE）时粘贴走移动', async () => {
    const {calls, mod} = makeDeps({
        backend: {
            ReadClipboardFiles: async () => ({
                entries: [{path: 'C:/外部/cut.txt', name: 'cut.txt', isDir: false}],
                cut: true,
                missing: 0,
            }),
        },
    });
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.moved.map((item) => item.src), ['C:/外部/cut.txt']);
    assert.deepEqual(calls.copied, []);
});

test('系统剪贴板无文件时用内存态（改前行为不变）', async () => {
    const {calls, mod} = makeDeps({
        fileClipboard: {items: [{path: 'D:/ws/a.json', name: 'a.json', isDir: false}], cut: false},
    });
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.copied.map((item) => item.src), ['D:/ws/a.json']);
});

test('剪贴板里的文件全部失效：一条提示，不发起任何复制', async () => {
    const {calls, mod} = makeDeps({
        backend: {
            ReadClipboardFiles: async () => ({entries: [], cut: true, missing: 2}),
        },
    });
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.copied, []);
    assert.deepEqual(calls.moved, []);
    assert.deepEqual(calls.flashed, ['剪贴板里的文件已不存在']);
});

test('两边的剪贴板都空：提示没有文件，不报错', async () => {
    const {calls, mod} = makeDeps();
    await mod.pasteFileClipboard(DEST);
    assert.deepEqual(calls.flashed, ['剪贴板中没有文件']);
    assert.deepEqual(calls.copied, []);
});

test('只读模式拦粘贴：不读剪贴板、不写盘', async () => {
    let read = 0;
    const {calls, mod} = makeDeps({
        settings: {readOnlyMode: true},
        fileClipboard: {items: [{path: 'D:/ws/a.json', name: 'a.json', isDir: false}], cut: false},
        backend: {
            ReadClipboardFiles: async () => {
                read++;
                return {entries: [], cut: false, missing: 0};
            },
        },
    });
    await mod.pasteFileClipboard(DEST);
    assert.equal(read, 0, '只读模式不必读系统剪贴板');
    assert.deepEqual(calls.flashed, ['只读模式下不能粘贴']);
    assert.deepEqual(calls.copied, []);
});

test('右键菜单的粘贴项只按只读模式禁用（异步判定留给点击后）', () => {
    let items = null;
    const {deps} = makeDeps({
        ctxMenu: {open: (list) => {
            items = list;
        }},
        gitStateCache: {map: new Map()},
        workspaceFolder: 'D:/ws',
        aiReferenceFileMenuItems: () => [],
        readingMode: null,
        showPathInFolder: () => {},
        showFileProperties: () => {},
        showGitDiff: () => {},
        openDiffDialog: () => {},
        openFolderWorkspace: () => {},
        copyStructuredDir: () => {},
        exportStructuredDir: () => {},
        openWithDefaultApp: () => {},
        openInNewWindows: () => {},
        openRenameEntryDialog: () => {},
        newFileTypeMenuItems: () => [],
    });
    // deps 是逐键覆盖的桩，凑不齐完整 ExplorerOpsDeps → 放宽调用点
    const mod = (createExplorerOps as any)(deps);
    mod.showExplorerMenu({path: 'D:/ws/dest', name: 'dest', isDir: true}, 10, 10, null);
    const paste = items[0].row.find((item) => item.label === '粘贴');
    assert.ok(paste, '文件树右键菜单应有「粘贴」');
    assert.equal(!!paste.disabled, false, '内存态为空也不能禁用——系统剪贴板里可能有文件');
});
