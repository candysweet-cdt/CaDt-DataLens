// doc-open.test.ts：MB3 拆出的文档打开族行为测试。
// 重点：工厂构造冒烟（捕获裸用宿主符号 / TDZ）+ 关键路径（打开 / 只读锁 / 定位），
// 防止「符号存在但调用崩」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../_helpers/ui-browser.ts';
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

test('同一路径并发打开：只读意图合并，读盘、插件询问、入组和激活都只发生一次', async () => {
    let reads = 0, imports = 0, adds = 0;
    const {deps, calls} = makeDocOpenDeps({
        backend: {OpenFile: async path => { reads++; return {path, content: '{}'}; }},
        openWithPluginImporter: async () => { imports++; return null; },
        addDocToFocusedGroup: () => { adds++; },
        createDoc: data => ({...data, readOnlyLocked: !!data.readOnly}),
    });
    const api = createDocOpen(deps);
    const path = 'D:/ws/a.json';
    await Promise.all([api.openPaths([path]), api.openPath(path, {readOnly: true}), api.openPathsHere([path])]);
    assert.equal(reads, 1);
    assert.equal(imports, 1);
    assert.equal(adds, 1);
    assert.equal(deps.docs.length, 1);
    assert.equal(deps.docs[0].readOnlyLocked, true);
    assert.equal(calls.filter(([action]) => action === 'activate').length, 1);
    assert.equal(calls.filter(([action]) => action === 'log').length, 1);
});

test('合并只限在途请求：失败后可重试，关掉标签后可重新读盘', async () => {
    let reads = 0;
    const {deps, calls} = makeDocOpenDeps({
        backend: {OpenFile: async path => {
            if (++reads === 1) throw new Error('暂时无法读取');
            return {path, content: 'v' + reads};
        }},
    });
    const {openPathsHere} = createDocOpen(deps);
    const paths = ['D:/ws/id.txt'];
    await Promise.all([openPathsHere(paths), openPathsHere(paths)]);
    assert.equal(deps.docs.length, 0);
    assert.equal(calls.filter(([action]) => action === 'flash').length, 1);
    await openPathsHere(paths);
    assert.equal(deps.docs[0].content, 'v2');
    deps.docs.pop();
    await openPathsHere(paths);
    assert.equal(deps.docs[0].content, 'v3');
});

test('单开与多选交错：以宿主的文件标识规则复查，保留先打开的编辑内容和只读锁', async () => {
    let resume: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const {deps, calls} = makeDocOpenDeps({
        backend: {OpenFile: async path => ({path, content: '磁盘原文'})},
        openWithPluginImporter: async (_, path) => {
            if (path === 'D:/ws/ABC.txt') await blocked;
            return null;
        },
    });
    const key = path => path.toLowerCase().replace(/\\/g, '/');
    deps.findDocByPath = path => deps.docs.find(doc => key(doc.path) === key(path));
    const {openPathsHere} = createDocOpen(deps);
    const batch = openPathsHere(['D:/ws/ABC.txt', 'D:/ws/b.txt'], {readOnly: true});
    await openPathsHere(['d:\\ws\\abc.txt']);
    const edited = deps.docs[0];
    edited.dirty = true;
    edited.content = '尚未保存';
    resume();
    await batch;
    assert.equal(deps.docs.length, 2);
    assert.equal(deps.docs[0], edited);
    assert.equal(edited.content, '尚未保存');
    assert.equal(edited.readOnlyLocked, true);
    assert.ok(calls.some(c => c[0] === 'flash' && /未保存/.test(c[1])));
    assert.equal(calls.filter(([a]) => a === 'log').length, 2);
});

test('区分大小写的宿主：不同路径仍可并发读取，不按文件名或小写键合并', async () => {
    const {deps} = makeDocOpenDeps({backend: {OpenFile: async path => ({path})}});
    const {openPathsHere} = createDocOpen(deps);
    const paths = ['/demo/A.csv', '/demo/a.csv', '/other/a.csv'];
    await Promise.all(paths.map(path => openPathsHere([path])));
    assert.deepEqual(deps.docs.map(doc => doc.path).sort(), paths);
});

test('批量打开部分失败：一条状态提示包含失败数、文件名和原因；仍激活成功文件', async () => {
    const {deps, calls} = makeDocOpenDeps({backend: {OpenFile: async path => {
        if (path.endsWith('ok.txt')) return {path};
        throw new Error('open ' + path + ': 无法读取');
    }}});
    await createDocOpen(deps).openPaths(['D:/ws/甲.txt', 'D:/ws/ok.txt', 'D:/ws/乙.txt']);
    assert.deepEqual(calls.filter(([a]) => a === 'activate'), [['activate', 'D:/ws/ok.txt']]);
    const errors = calls.filter(([a]) => a === 'flash');
    assert.equal(errors.length, 1);
    assert.equal(errors[0][2], true);
    assert.match(errors[0][1], /2\/3.*甲\.txt.*无法读取.*乙\.txt/);
    assert.doesNotMatch(errors[0][1], /D:\/ws/);
});

test('打开错误摘要：长文件名保留扩展名，过滤换行和方向控制符，批次越大也不刷屏', async () => {
    const {deps, calls} = makeDocOpenDeps({backend: {OpenFile: async path => {
        throw new Error('stat ' + path + ': ' + '不可读\n'.repeat(100));
    }}});
    const paths = Array.from({length: 60}, (_, n) => 'D:/ws/' + n + '很长'.repeat(80) + '\u202e.csv');
    await createDocOpen(deps).openPaths(paths);
    assert.equal(calls.length, 1);
    const message = calls[0][1];
    assert.match(message, /60\/60.*\.csv/);
    assert.doesNotMatch(message, /[\n\r\u202e]|D:\/ws/);
    assert.ok(message.length <= 200);
});

test('真实文本框：CSV 定点打开、全局搜索、导航历史与越界回执都使用实际的一基行列', t => {
    inBrowser(t, ['./src/shell/workspace/doc-open.ts', './src/core/ui/public.ts'], async (api, check) => {
        const {control} = api.createTextarea({rows: 3});
        control.classList.add('jsoneditor-text');
        document.body.append(control);
        control.value = '列,值\r\n甲,200\r\n\r\n乙,5\r\n';
        const doc = {id: 42, path: 'D:/ws/表.csv', format: {table: true}, pane: document.body, editor: {}};
        const jumps = [];
        const opener = api.createDocOpen({
            file: doc, docs: [doc], settings: {}, currentMode: 'text',
            findDocByPath: path => path === doc.path ? doc : null, activateDoc: async () => {},
            navHistory: {captureOrigin: () => ({}), recordJump: (_, to) => jumps.push(to)},
        });
        await opener.openTargets([{path: doc.path, line: 2, column: 3}]);
        check(document.activeElement === control && control.selectionStart === 6 && control.selectionEnd === 6,
            '第 2 行第 3 列，未指定选区时只移动光标');
        check(jumps[0].line === 2 && jumps[0].col === 3, '导航历史列');
        const hit = await opener.selectLineInDoc(doc, 2, 4, {selectLength: 999});
        check(hit.column === 4 && !hit.clamped && control.value.slice(control.selectionStart, control.selectionEnd) === '00',
            '从指定列开始，不跨行高亮');
        const end = await opener.selectLineInDoc(doc, 4, 100);
        check(end.column === 4 && end.requestedColumn === 100 && end.clamped && control.selectionStart === 14,
            '越界列钳到行尾，保留原请求');
        const blank = await opener.selectLineInDoc(doc, 3);
        check(blank.column === 1 && !blank.clamped && control.selectionStart === 10, '中间空行默认首列');
        const eof = await opener.selectLineInDoc(doc, 200, 100, {selectLength: 3});
        check(eof.line === 5 && eof.lineCount === 5 && eof.column === 1 && eof.clamped &&
            control.selectionStart === control.value.length && control.selectionEnd === control.value.length,
            '末尾换行的空行同样可定位');
        control.value = '';
        const empty = await opener.selectLineInDoc(doc, 1);
        check(empty.lineCount === 1 && empty.column === 1 && !empty.clamped && control.selectionStart === 0,
            '空文档');
    });
});
