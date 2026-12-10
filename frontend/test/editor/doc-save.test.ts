// doc-save.test.ts：MB1 拆出的保存族行为测试。
// 重点：工厂构造冒烟（捕获裸用宿主符号 / TDZ）+ 关键保存路径，防止「符号存在但调用崩」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDocSave} from '../../src/editor/doc-save.ts';
import {bindDocComposition, createDocAutoSave} from '../../src/editor/engine/doc-auto-save.ts';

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
        scheduleAutoSave: () => {}, scheduleSessionSave: () => {}, syncSavedTab: () => {},
        updateBackendDirty: () => {}, parentFolderOf: (p) => p, syncExplorerActive: () => {},
        isDocReadOnly: (doc, settings) => !!settings.readOnly,
        isTabReadOnlyLocked: () => false,
        captureDocView: () => null,
        applyDocView: () => {},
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

function makeTextDoc(mode = 'code') {
    const buffer = {value: '第一版'};
    const doc = {
        path: 'D:/ws/sample.txt', name: 'sample.txt', mode, dirty: true, diskMtime: 'm0',
        text: buffer.value, bases: {[mode]: '原文'}, savedText: '原文', enc: 'utf-8', format: {rawOnly: true},
        editor: {getText: () => buffer.value}, editRevision: 1, csvPendingCell: null,
        staleOnDisk: false,
    };
    return {doc, buffer};
}

function deferred<T>() {
    let resolve: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return {promise, resolve};
}

test('普通保存回执只同步原标签及脏状态，另存为额外更新名称和路径', async () => {
    const {doc} = makeTextDoc();
    const {deps, calls} = makeDeps({
        file: doc, docs: [doc],
        backend: {
            SaveFileChecked: async () => ({mtime: 'm1'}),
            SaveFile: async () => {},
            SaveFileDialog: async () => 'D:/ws/new.txt',
        },
        setDirty: (value) => calls.push(['dirty', value]),
        syncSavedTab: (target, changed) => calls.push(['tab', target.path, changed]),
        setFilename: (name, path) => calls.push(['filename', name, path]),
        renderBreadcrumb: (path) => calls.push(['breadcrumb', path]),
        updateStatus: () => calls.push(['status']),
    });
    const api = createDocSave(deps);
    assert.equal(await api.save({auto: true}), true);
    assert.deepEqual(calls, [['dirty', false], ['tab', 'D:/ws/sample.txt', false]]);

    calls.length = 0;
    assert.equal(await api.saveAs(), true);
    assert.deepEqual(calls.filter(([kind]) => kind !== 'log'), [
        ['dirty', false], ['filename', 'new.txt', 'D:/ws/new.txt'], ['breadcrumb', 'D:/ws/new.txt'],
        ['status'], ['tab', 'D:/ws/new.txt', true], ['flash', '已保存 new.txt'],
    ]);
});

test('同一文档串行保存，后台回执保留较新编辑，第二次保存使用更新后的 mtime', async () => {
    const {doc, buffer} = makeTextDoc();
    const firstWrite = deferred<{mtime: string}>();
    const firstStarted = deferred<void>();
    const writes = [];
    const tabStates = [];
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        backend: {
            SaveFileChecked: async (_path, text, _eol, _bom, _enc, mtime) => {
                writes.push([text, mtime]);
                if (writes.length === 1) {
                    firstStarted.resolve();
                    return firstWrite.promise;
                }
                return {mtime: 'm2'};
            },
        },
        syncSavedTab: target => tabStates.push([target.dirty, target.text, target.savedText]),
    });
    const api = createDocSave(deps);
    const first = api.save({auto: true});
    await firstStarted.promise;
    buffer.value = '第二版';
    doc.editRevision++;
    const second = api.save({auto: true});
    deps.file = null;
    assert.deepEqual(writes, [['第一版', 'm0']]);

    firstWrite.resolve({mtime: 'm1'});
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.deepEqual(tabStates, [[true, '第二版', '第一版'], [false, '第二版', '第二版']]);
    assert.deepEqual(writes, [['第一版', 'm0'], ['第二版', 'm1']]);
});

test('较新的编码和视图不会被慢写盘的旧回执覆盖', async () => {
    const {doc} = makeTextDoc();
    const reply = deferred<{mtime: string}>();
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        backend: {SaveFileChecked: () => reply.promise},
    });
    const api = createDocSave(deps);
    const saved = api.save({auto: true});
    await Promise.resolve();
    Object.assign(doc, {mode: 'text', enc: 'gbk'});
    reply.resolve({mtime: 'm1'});
    assert.equal(await saved, true);
    assert.equal(doc.mode, 'text');
    assert.equal(doc.enc, 'gbk');
    assert.equal(doc.dirty, true);
});

test('重载保位：销毁旧编辑器前捕获视图，重建后还回去', async () => {
    const savedView = {cursor: [9, 3], scrollTop: 480, folds: [[2, 5]]};
    const captured: any[] = [];
    const applied: any[] = [];
    const order: string[] = [];
    const paneEl = {classList: {add: () => {}}, remove: () => { order.push('pane-remove'); }};
    const oldEditor = {destroy: () => { order.push('destroy'); }};
    const doc = {
        path: 'D:/ws/sample.txt', name: 'sample.txt', mode: 'code', dirty: false,
        format: {id: 'text', rawOnly: true}, treeAvailable: false,
        editor: oldEditor, pane: paneEl, bookmarks: new Set([4]),
    };
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        backend: {OpenFile: async () => ({content: '新内容', name: 'sample.txt', format: {id: 'text', rawOnly: true}})},
        createDoc: (data: any) => ({...data, id: 99, bookmarks: new Set()}),
        createDocEditor: (target: any) => {
            order.push('create');
            target.editor = {destroy: () => {}};
            target.pane = paneEl;
        },
        captureDocView: (target: any) => { captured.push(target); order.push('capture'); return savedView; },
        applyDocView: (target: any, view: any) => { applied.push([target, view]); order.push('apply'); },
        applyAceMode: () => { order.push('applyAceMode'); },
    });
    const api = createDocSave(deps);
    assert.equal(await api.reloadActive({quiet: true}), true);
    assert.deepEqual(captured, [doc], '捕获必须发生在销毁之前、针对同一个 doc');
    assert.equal(applied.length, 1);
    assert.equal(applied[0][0], doc);
    assert.deepEqual(applied[0][1], savedView);
    assert.ok(order.indexOf('capture') < order.indexOf('destroy'), '捕获必须在 destroy 之前');
    assert.ok(order.indexOf('applyAceMode') < order.indexOf('apply'), '恢复必须在 applyAceMode 之后（模式/字体已定）');
    assert.deepEqual([...doc.bookmarks], [4], '书签保留，不被 fresh 覆盖');
});

test('未接线 captureDocView 时重载照常完成（可选依赖不炸）', async () => {
    const paneEl = {classList: {add: () => {}}, remove: () => {}};
    const doc = {
        path: 'D:/ws/sample.txt', name: 'sample.txt', mode: 'code', dirty: false,
        format: {id: 'text', rawOnly: true}, treeAvailable: false,
        editor: {destroy: () => {}}, pane: paneEl, bookmarks: new Set(),
    };
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        backend: {OpenFile: async () => ({content: 'x', name: 'sample.txt', format: {id: 'text', rawOnly: true}})},
        createDoc: (data: any) => ({...data, id: 99}),
        createDocEditor: (target: any) => { target.editor = {}; target.pane = paneEl; },
        captureDocView: undefined,
        applyDocView: undefined,
    });
    const api = createDocSave(deps);
    assert.equal(await api.reloadActive({quiet: true}), true);
});

test('CSV 自动保存只写已提交的缓冲区，手动保存仍提交单元格', async () => {
    const {doc, buffer} = makeTextDoc('table');
    doc.csvPendingCell = {value: '正在编辑'};
    const writes = [];
    let commits = 0;
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        flushCsvCellEditor: target => {
            assert.equal(target, doc);
            commits++;
            buffer.value = '已提交的下一格';
            doc.csvPendingCell = null;
        },
        backend: {
            SaveFileChecked: async (_path, text) => {
                writes.push(text);
                return {mtime: 'm1'};
            },
        },
    });
    const api = createDocSave(deps);
    assert.equal(await api.save({auto: true}), true);
    assert.equal(commits, 0);
    assert.equal(doc.dirty, true);
    assert.ok(doc.csvPendingCell);
    assert.equal(await api.save({auto: true}), false, '只剩未提交单元格时不重复写同一份数据');
    assert.equal(await api.save(), true);
    assert.equal(commits, 1);
    assert.equal(doc.dirty, false);
    assert.deepEqual(writes, ['第一版', '已提交的下一格']);
});

test('输入法组字暂停防抖，结束后重新等满 1 秒，保存仍跟随原文档', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {doc} = makeTextDoc();
    const pane = new EventTarget();
    const composingDoc = {...doc, pane};
    let activeDoc = composingDoc;
    const saved = [];
    const autoSave = createDocAutoSave({
        getActiveDoc: () => activeDoc, getSettings: () => ({autoSave: true}),
        save: async target => { saved.push(target); return true; },
        onError: t.assert.fail,
    });
    bindDocComposition(pane, composingDoc, autoSave);
    autoSave.scheduleAutoSave();
    t.mock.timers.tick(900);
    pane.dispatchEvent(new Event('compositionstart'));
    autoSave.scheduleAutoSave();
    t.mock.timers.tick(5000);
    assert.deepEqual(saved, []);

    pane.dispatchEvent(new Event('compositionend'));
    activeDoc = {...composingDoc, path: 'D:/ws/other.txt'};
    t.mock.timers.tick(999);
    assert.deepEqual(saved, []);
    t.mock.timers.tick(1);
    assert.deepEqual(saved, [composingDoc]);
});

test('在写盘队列里等待的防抖请求会被较新的输入取消', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {doc, buffer} = makeTextDoc();
    const firstWrite = deferred<{mtime: string}>();
    const firstStarted = deferred<void>();
    const writes = [];
    const {deps} = makeDeps({
        file: doc, docs: [doc],
        backend: {
            SaveFileChecked: async (_path, text) => {
                writes.push(text);
                if (writes.length === 1) {
                    firstStarted.resolve();
                    return firstWrite.promise;
                }
                return {mtime: 'm2'};
            },
        },
    });
    const api = createDocSave(deps);
    const requested = [];
    const autoSave = createDocAutoSave({
        getActiveDoc: () => doc, getSettings: () => ({autoSave: true}),
        save: (target, request) => {
            const pending = api.saveDoc(target, request);
            requested.push(pending);
            return pending;
        },
        onError: t.assert.fail,
    });
    const first = api.save({auto: true});
    await firstStarted.promise;
    buffer.value = '第二版';
    autoSave.scheduleAutoSave();
    t.mock.timers.tick(1000);
    buffer.value = '第三版';
    autoSave.scheduleAutoSave();
    firstWrite.resolve({mtime: 'm1'});
    await first;
    assert.equal(await requested[0], false);
    assert.deepEqual(writes, ['第一版']);
    t.mock.timers.tick(1000);
    assert.equal(await requested[1], true);
    assert.deepEqual(writes, ['第一版', '第三版']);
});
