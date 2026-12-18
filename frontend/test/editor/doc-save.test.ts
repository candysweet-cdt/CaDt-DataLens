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

// 冲突回执、确认与读盘都是独立的异步边界；用门闩控制顺序，不依赖计时。
function makeConflict(dirty = true) {
    const {doc, buffer} = makeTextDoc();
    const events: string[] = [];
    Object.assign(doc, {dirty, editor: {...doc.editor, destroy: () => events.push('destroy')}});
    const disk = {path: doc.path, name: doc.name, content: '磁盘版本', format: doc.format, diskMtime: 'm1'};
    const {deps, calls} = makeDeps({
        file: doc, docs: [doc],
        backend: {
            SaveFileChecked: async (...args: any[]) => {
                events.push(args[5] ? 'check' : 'overwrite');
                return {conflict: true};
            },
            OpenFile: async () => { events.push('open'); return disk; },
        },
        openSaveConflictDialog: async () => { events.push('ask'); return 'reload'; },
        createDocEditor: target => {
            target.editor = {getText: () => target.content, destroy: () => {}};
            target.pane = {classList: {add: () => {}}};
        },
        setDirty: value => events.push('dirty:' + value),
    });
    return {doc, buffer, deps, events, disk, api: createDocSave(deps),
        notices: () => calls.filter(([type]) => type === 'flash').map(([, text]) => text)};
}

test('保存冲突：确认后文件被删或变成目录，不丢编辑内容也不报重载成功', async () => {
    for (const scenario of ['deleted', 'directory', 'clean-deleted']) {
        const dirty = scenario !== 'clean-deleted';
        const {doc, deps, events, api, notices} = makeConflict(dirty);
        const editor = doc.editor;
        if (!dirty) deps.backend = {SaveFileChecked: async () => ({conflict: true, deleted: true})};
        deps.backend = {...deps.backend, OpenFile: async () => {
            if (scenario === 'directory') return {isDir: true, path: doc.path, name: doc.name};
            throw new Error('文件不存在');
        }};
        assert.equal(await api.save(), false);
        assert.equal(doc.dirty, dirty);
        assert.equal(doc.editor, editor);
        assert.equal(doc.diskMtime, 'm0');
        assert.equal(doc.staleOnDisk, true);
        assert.equal(events.includes('destroy'), false);
        assert.equal(notices().length, 1);
        assert.match(notices()[0], /重新加载失败/);
        assert.doesNotMatch(notices()[0], /已重新加载|已保存/);
    }
});

test('保存冲突：后台标签不被丢弃或冒充已重载', async () => {
    for (const dirty of [true, false]) {
        const {doc, deps, events, api, notices} = makeConflict(dirty);
        deps.file = makeTextDoc().doc;
        assert.equal(await api.saveDoc(doc), false);
        assert.equal(doc.dirty, dirty);
        assert.equal(doc.staleOnDisk, true);
        assert.deepEqual(events, ['check']);
        assert.doesNotMatch(notices().join(''), /已重新加载|已保存/);
    }
});

test('保存冲突：弹窗期间改变文档，原确认既不能丢弃新编辑也不能覆盖磁盘', async () => {
    for (const choice of ['reload', 'overwrite']) {
        const {doc, buffer, deps, events, api, notices} = makeConflict();
        const asked = deferred<void>();
        const answer = deferred<string>();
        deps.openSaveConflictDialog = () => { asked.resolve(); return answer.promise; };
        const pending = api.save();
        await asked.promise;
        buffer.value = '更新的内容';
        doc.editRevision++;
        answer.resolve(choice);
        assert.equal(await pending, false);
        assert.deepEqual(events, ['check']);
        assert.equal(doc.dirty, true);
        assert.equal(doc.editor.getText(), '更新的内容');
        assert.doesNotMatch(notices().join(''), /已重新加载|已保存/);
    }
});

test('保存冲突：读盘期间切换、关标签、换路径、换编辑器、编辑或组字均废弃旧回执', async () => {
    for (const change of ['switch', 'close', 'path', 'editor', 'edit', 'ime', 'encoding', 'csv']) {
        const {doc, buffer, deps, events, disk, api, notices} = makeConflict();
        const opening = deferred<void>();
        const read = deferred<typeof disk>();
        deps.backend = {...deps.backend, OpenFile: () => { opening.resolve(); return read.promise; }};
        const pending = api.save();
        await opening.promise;
        assert.equal(doc.dirty, true, '读完前不可提前清掉未保存状态');
        if (change === 'switch') deps.file = makeTextDoc().doc;
        if (change === 'close') deps.docs = [];
        if (change === 'path') doc.path = 'D:/ws/new.txt';
        if (change === 'editor') doc.editor = {getText: () => '新编辑器'};
        if (change === 'edit') { buffer.value = '输入中'; doc.editRevision++; }
        if (change === 'ime') Object.assign(doc, {composing: true});
        if (change === 'encoding') doc.enc = 'gbk';
        if (change === 'csv') doc.csvPendingCell = {value: '未提交'};
        const editor = doc.editor;
        read.resolve(disk);
        assert.equal(await pending, false);
        assert.equal(doc.dirty, true, change);
        assert.equal(doc.editor, editor, change);
        assert.equal(events.includes('destroy'), false, change);
        assert.doesNotMatch(notices().join(''), /已重新加载|已保存/, change);
    }
});

test('保存冲突：成功重载后才清脏，选择丢弃未保存内容不计入写盘成功', async () => {
    for (const dirty of [true, false]) {
        const {api, events, doc, notices} = makeConflict(dirty);
        assert.equal(await api.save(), !dirty);
        assert.equal(doc.dirty, false);
        assert.equal(doc.staleOnDisk, false);
        assert.equal(doc.editor.getText(), '磁盘版本');
        assert.equal(doc.diskMtime, 'm1');
        assert.deepEqual(events, ['check', ...(dirty ? ['ask'] : []), 'open', 'destroy', 'dirty:false']);
        assert.equal(notices().length, 1);
        assert.match(notices()[0], /已重新加载/);
    }
});

test('冲突原样确认覆盖、取消和自动保存分支仍遵守用户选择', async () => {
    for (const choice of ['cancel', 'overwrite', 'auto']) {
        const {api, events, doc, deps} = makeConflict();
        deps.openSaveConflictDialog = async () => { events.push('ask'); return choice; };
        deps.backend = {
            SaveFileChecked: async (...args: any[]) => {
                events.push(args[5] ? 'check' : 'overwrite');
                return args[5] ? {conflict: true} : {ok: true, mtime: 'm2'};
            },
        };
        const written = choice === 'overwrite';
        assert.equal(await api.save({auto: choice === 'auto'}), written);
        assert.equal(doc.dirty, !written);
        assert.equal(doc.staleOnDisk, !written);
        assert.equal(doc.diskMtime, written ? 'm2' : 'm0');
        assert.deepEqual(events, ['check', ...(choice === 'auto' ? [] : ['ask']), ...(written ? ['overwrite', 'dirty:false'] : [])]);
    }
});

test('手动重新加载：换标签后旧确认不能误丢弃另一个标签的内容', async () => {
    const {api, deps, doc, events, notices} = makeConflict();
    const other = makeTextDoc().doc;
    let confirm: () => Promise<boolean>;
    deps.openConfirmDialog = (_msg?: string, action?: () => Promise<boolean>) => { confirm = action; };
    await api.requestReload();
    deps.docs.push(other);
    deps.file = other;
    assert.equal(await confirm(), false);
    assert.equal(doc.dirty, true);
    assert.equal(other.dirty, true);
    assert.deepEqual(events, []);
    assert.match(notices()[0], /取消重新加载/);
});

test('全部保存：冲突时主动重载成功，不误报保存失败也不算写入', async () => {
    const {api, doc, notices} = makeConflict();
    await api.saveAll();
    assert.equal(doc.dirty, false);
    assert.equal(notices().length, 1);
    assert.match(notices()[0], /已重新加载/);
});

test('主窗：受检写入优先使用内容版本，保存后同时更新版本与时间', async () => {
    const {doc} = makeTextDoc();
    Object.assign(doc,{diskVersion:'v0'});
    const versions = [];
    const {deps}=makeDeps({file:doc,docs:[doc],backend:{
        SaveFileChecked:async (...args: any[])=>{ versions.push(args.at(-1)); return {mtime:'m1',version:'v1'}; }
    }});
    assert.equal(await createDocSave(deps).save({auto:true}),true);
    assert.deepEqual(versions,['v0']);
    assert.equal(doc.diskMtime,'m1');
    assert.equal(Reflect.get(doc,'diskVersion'),'v1');
});

test('外部原子替换：另一可见分栏同 mtime 但新版本，只重载该页面板', async () => {
    const {doc, deps, disk, api, events} = makeConflict(false);
    const focused = makeTextDoc().doc;
    const appended = [];
    Object.assign(doc, {diskVersion: 'v1', pane: {
        remove() {},
        parentElement: {isConnected: true, appendChild: n => appended.push(n)},
    }});
    Object.assign(disk, {version: 'v2', diskVersion: 'v2', diskMtime: doc.diskMtime});
    const originalEditor = focused.editor;
    Object.assign(deps, {file: focused, editor: originalEditor, docs: [focused, doc], currentMode: 'tree'});
    assert.equal(await api.reloadActive({quiet: true, external: true, externalDoc: doc, canApplyExternal: () => true}), true);
    assert.equal(doc.diskMtime, 'm0');
    assert.equal(doc.editor.getText(), '磁盘版本');
    assert.equal(deps.file, focused);
    assert.equal(deps.editor, originalEditor);
    assert.equal(deps.currentMode, 'tree');
    assert.deepEqual(events, ['open', 'destroy']);
    assert.deepEqual(appended, [(doc as typeof doc & {pane: unknown}).pane]);
});

test('外部重载：读取期间开始编辑、关闭、或离开分栏时不销毁旧缓冲', async () => {
    for (const mode of ['edit', 'close', 'hidden']) {
        const {doc, deps, disk, api, events} = makeConflict(false);
        const reply = deferred<typeof disk>();
        deps.backend = {OpenFile: () => reply.promise};
        let visible = true;
        const original = doc.editor;
        const running = api.reloadActive({quiet: true, external: true, externalDoc: doc, canApplyExternal: () => visible});
        if (mode === 'edit') { doc.editRevision++; doc.dirty = true; }
        else if (mode === 'close') { deps.docs = []; }
        else visible = false;
        reply.resolve(disk);
        assert.equal(await running, false, mode);
        assert.equal(doc.editor, original, mode);
        assert.equal(events.includes('destroy'), false, mode);
        assert.equal(doc.diskMtime, 'm0', mode);
    }
});
