// doc-save.test.mjs：MB1 拆出的保存族行为测试。
// 重点：工厂构造冒烟（捕获裸用宿主符号 / TDZ）+ 关键保存路径，防止「符号存在但调用崩」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDocSave} from '../../src/editor/doc-save.ts';

function makeDeps(overrides = {}) {
    const calls = [];
    const deps = {
        file: null, editor: null, docs: [], settings: {}, backend: {}, els: {}, currentMode: 'tree',
        flash: (...a) => calls.push(['flash', ...a]),
        createDoc: (d) => ({...d, id: 1}),
        createDocEditor: () => {}, renderBookmarks: () => {}, updateDocChrome: () => {},
        setDirty: () => {}, applyAceMode: () => {}, canSplitDoc: () => false, enterSplitView: () => {},
        humanizeCounts: () => {}, releaseVideo: () => {}, releaseAudio: () => {},
        flushCsvCellEditor: () => {}, getFormatSettings: () => ({encoding: 'utf-8', eol: '\n'}),
        openConfirmDialog: () => {}, openSaveConflictDialog: async () => 'overwrite',
        isScratchPath: () => false, currentRoot: () => 'D:/ws',
        activityLog: {log: (...a) => calls.push(['log', ...a])},
        actRel: (p) => p, updateStatus: () => {}, setFilename: () => {}, renderBreadcrumb: () => {},
        renderTabs: () => {}, updateWindowTitle: () => {}, updateTabDirty: () => {},
        updateBackendDirty: () => {}, parentFolderOf: (p) => p, syncExplorerActive: () => {},
        isDocReadOnly: (doc, settings) => !!settings.readOnly,
        isTabReadOnlyLocked: () => false,
        ...overrides,
    };
    return {deps, calls};
}

test('工厂构造冒烟：返回 7 个函数，deps 面齐全', () => {
    const {deps} = makeDeps();
    const api = createDocSave(deps);
    for (const k of ['requestReload', 'reloadActive', 'saveDoc', 'save', 'discardDocAndReload', 'saveAs', 'saveAll']) {
        assert.equal(typeof api[k], 'function', k + ' 必须是函数');
    }
});

test('saveDoc：只读文档直接拒绝，不落盘', async () => {
    const {deps} = makeDeps({settings: {readOnly: true}});
    const api = createDocSave(deps);
    const doc = {path: 'D:/ws/a.json', editor: {getText: () => '{}'}, format: {id: 'json'}, dirty: true};
    assert.equal(await api.saveDoc(doc), false);
});

test('saveAll：跳过未命名文档，只保存有路径且脏的', async () => {
    const saved = [];
    const {deps} = makeDeps({
        docs: [
            {path: 'D:/ws/a.json', dirty: true, editor: {getText: () => '{}'}, format: {id: 'json', stringify: (v) => JSON.stringify(v), parse: (s) => JSON.parse(s), name: 'JSON'}, bases: {}, diskMtime: 1},
            {path: '', dirty: true},
        ],
        backend: {SaveFile: async (p) => saved.push(p), GetFileStat: async () => ({exists: true, mtime: 2})},
    });
    const api = createDocSave(deps);
    await api.saveAll();
    assert.deepEqual(saved, ['D:/ws/a.json']);
});
