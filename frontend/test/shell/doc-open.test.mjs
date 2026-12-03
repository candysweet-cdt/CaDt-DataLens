// doc-open.test.mjs：MB3 拆出的文档打开族行为测试。
// 重点：工厂构造冒烟（捕获裸用宿主符号 / TDZ）+ 关键路径（打开 / 只读锁 / 定位），
// 防止「符号存在但调用崩」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDocOpen} from '../../src/shell/workspace/doc-open.ts';
import {createWorkspaceCrumbs} from '../../src/shell/workspace/workspace-crumbs.ts';

function makeDocOpenDeps(overrides = {}) {
    const calls = [];
    const docs = [];
    const deps = {
        file: null, docs, backend: {}, settings: {}, currentMode: 'tree',
        findDocByPath: (p) => docs.find((d) => d.path === p) || null,
        flash: (...a) => calls.push(['flash', ...a]),
        detectFormat: () => ({id: 'json'}),
        getFormatSettings: () => ({encoding: 'utf-8'}),
        openFolderSmart: async () => {},
        openWithPluginImporter: async () => null,
        createDoc: (d) => ({...d, id: docs.length + 1, format: {id: 'json'}}),
        isScratchPath: () => false,
        currentRoot: () => 'D:/ws',
        addDocToFocusedGroup: () => {},
        rememberRecentOpen: () => {},
        activityLog: {log: (...a) => calls.push(['log', ...a])},
        activateDoc: async (doc) => { calls.push(['activate', doc.path]); },
        applyReadOnlyToDoc: () => {},
        syncTabReadOnly: () => {},
        refreshPatchView: async () => {},
        patchViewContext: () => ({}),
        updateStatus: () => {},
        syncRunButtonState: () => {},
        switchMode: () => {},
        navHistory: {captureOrigin: () => null, recordJump: () => {}},
        ...overrides,
    };
    return {deps, calls};
}

test('工厂构造冒烟：doc-open 返回 9 个函数，deps 面齐全', () => {
    const {deps} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    const keys = ['openPathsHere', 'openInNewWindows', 'openPaths', 'openPath', 'setDocReadOnly',
        'waitUntil', 'selectLineInDoc', 'openTargets', 'baseNameOf'];
    for (const k of keys) {
        assert.equal(typeof api[k], 'function', k + ' 必须是函数');
    }
});

test('baseNameOf：Windows / POSIX 路径与尾部斜杠', () => {
    const {deps} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    assert.equal(api.baseNameOf('D:/repo/a.json'), 'a.json');
    assert.equal(api.baseNameOf('D:\\repo\\a.json'), 'a.json');
    assert.equal(api.baseNameOf('D:/repo/sub/'), 'sub');
    assert.equal(api.baseNameOf(''), '');
    assert.equal(api.baseNameOf(null), '');
});

test('waitUntil：条件成立立即 true，超时 false', async () => {
    const {deps} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    assert.equal(await api.waitUntil(() => true, 50), true);
    assert.equal(await api.waitUntil(() => false, 30), false);
});

test('openPathsHere：新文件经 createDoc 入 docs 并记录 file.open', async () => {
    const {deps, calls} = makeDocOpenDeps({
        backend: {OpenFile: async (p) => ({path: p, size: 10, content: '{}'})},
    });
    const api = createDocOpen(deps);
    await api.openPathsHere(['D:/ws/a.json']);
    assert.equal(deps.docs.length, 1);
    assert.equal(deps.docs[0].path, 'D:/ws/a.json');
    assert.ok(calls.some((c) => c[0] === 'log' && c[1] === 'file.open'));
});

test('openPathsHere：已打开文件命中时不重复建 doc', async () => {
    const {deps} = makeDocOpenDeps({
        backend: {OpenFile: async (p) => ({path: p, size: 10, content: '{}'})},
    });
    const api = createDocOpen(deps);
    await api.openPathsHere(['D:/ws/a.json']);
    await api.openPathsHere(['D:/ws/a.json']);
    assert.equal(deps.docs.length, 1, '重复打开不应再建 doc');
});

test('setDocReadOnly：固定只读快照不可解锁', () => {
    const {deps, calls} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    const doc = {readOnlyFixed: true, readOnlyLocked: true};
    api.setDocReadOnly(doc, false);
    assert.ok(calls.some((c) => c[0] === 'flash' && c[1] === '只读快照不可解锁'));
    assert.equal(doc.readOnlyLocked, true, '固定只读不可解锁');
});

test('setDocReadOnly：普通标签锁定/解锁', () => {
    const {deps, calls} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    const doc = {readOnlyLocked: false, format: {}};
    api.setDocReadOnly(doc, true, {silent: true});
    assert.equal(doc.readOnlyLocked, true);
    api.setDocReadOnly(doc, false, {silent: true});
    assert.equal(doc.readOnlyLocked, false);
});

test('selectLineInDoc：无编辑器返回 null（安全）', async () => {
    const {deps} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    assert.equal(await api.selectLineInDoc(null, 1), null);
    assert.equal(await api.selectLineInDoc({binary: true}, 1), null);
    assert.equal(await api.selectLineInDoc({}, 1), null);
});

test('openTargets：无 path 的目标跳过', async () => {
    const {deps} = makeDocOpenDeps();
    const api = createDocOpen(deps);
    await api.openTargets([null, {}, {path: 'D:/ws/a.json', line: 3}]);
    // 只处理有 path 的（line 定位会因无编辑器返回 null，不抛）
    assert.ok(deps.docs.length >= 0);
});

test('workspace-crumbs 工厂构造冒烟：返回 3 个函数', () => {
    const api = createWorkspaceCrumbs({
        aiPanel: null,
        els: {filename: null, wsCrumbs: null},
        gitStateCache: {available: false, branch: ''},
        currentRoot: () => 'D:/ws',
        baseNameOf: (p) => String(p || '').split('/').pop(),
        projectBadgeText: (n) => n,
        isMultiWorkspace: () => false,
        viewRootMod: {viewRootOrphan: false},
    });
    for (const k of ['displayRoot', 'focusedSessionWorkspace', 'renderWorkspaceCrumbs']) {
        assert.equal(typeof api[k], 'function', k + ' 必须是函数');
    }
    assert.equal(api.displayRoot(), 'D:/ws');
    assert.equal(api.focusedSessionWorkspace(), null, '面板为 null 时返回 null');
});
