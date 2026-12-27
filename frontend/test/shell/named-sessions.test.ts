// named-sessions 编排护栏：saveNamedSession 编码现场不碰自动槽；openNamedSession 工作区
// 校验、关标签走 closeDocNow（不 splice）、虚拟标签按 kind 分派、恢复后同步一次自动槽。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createNamedSessions} from '../../src/shell/sessions/named-sessions.ts';

function makeDeps(overrides: any = {}) {
    const doc = (path) => ({id: 'd-' + path, path, name: path, mode: 'code', dirty: false});
    const docs = [doc('a.txt'), doc('b.txt')];
    const group = {id: 'g1', docIds: docs.map((d) => d.id), activeId: docs[0].id};
    const views = new Map();
    const pendingViews = new Map();
    const calls = {close: [], openPaths: [], virtual: [], scheduleSave: 0, confirm: [], logs: [], flashes: []};
    const deps = {
        docs, file: docs[0], editorGroups: [group], splitRoot: null, workspaceFolder: '', currentMode: 'code',
        knownDocViews: views, pendingDocViews: pendingViews,
        store: {
            get: () => overrides.snap || null,
            list: () => [], upsert: () => true, remove: () => true, rename: () => true,
        },
        groupDocs: (g) => docs.filter((d) => g.docIds.includes(d.id)),
        groupOfDoc: () => group,
        rememberDocView: () => {},
        closeDocNow: (d) => calls.close.push(d.id),
        createGroup: () => ({id: 'g-new', docIds: [], activeId: null}),
        setFocusedGroupId: () => {},
        setSplitRoot: () => {},
        openPathsHere: async (paths) => { calls.openPaths.push(paths); },
        findDocByPath: (p) => docs.find((d) => d.path === p) || null,
        activateDoc: async () => {},
        switchMode: () => {},
        renderEditorLayout: () => {},
        openFolderWorkspace: () => {},
        scheduleSessionSave: () => { calls.scheduleSave += 1; },
        openConfirmDialog: (msg, action, okLabel, title, variant) => { calls.confirm.push([msg, action, okLabel, title, variant]); },
        tabOpeners: {
            openVirtualDoc: (...a) => calls.virtual.push(['text', ...a]),
            openBrowserTab: (...a) => calls.virtual.push(['browser', ...a]),
            openMemoTab: () => calls.virtual.push(['memo']),
            openBgTermTab: (...a) => calls.virtual.push(['terminal', ...a]),
            openAppPageTab: (...a) => calls.virtual.push(['apppage', ...a]),
            openAgentTab: (...a) => calls.virtual.push(['agent', ...a]),
            openAgentTeamTab: (...a) => calls.virtual.push(['team', ...a]),
            openSideChatTab: (...a) => calls.virtual.push(['sidechat', ...a]),
            openGroupMemberTab: (...a) => calls.virtual.push(['groupmember', ...a]),
            openOrchestrationTab: (...a) => calls.virtual.push(['orchestration', ...a]),
            openDbTableTab: (...a) => calls.virtual.push(['dbTable', ...a]),
            openDbConsoleTab: (...a) => calls.virtual.push(['dbConsole', ...a]),
            openDbRedisKeyTab: (...a) => calls.virtual.push(['dbRedisKey', ...a]),
        },
        backend: null,
        flash: (m, e) => calls.flashes.push([m, e]),
        logFrontend: (l, m) => calls.logs.push([l, m]),
        ...overrides,
    };
    return {deps, calls, docs};
}

function makeSnap(overrides = {}) {
    return {
        version: 1, id: 's-1', name: '上午', createdAt: 1, updatedAt: 2, workspace: '',
        groups: [{paths: ['a.txt'], virtuals: [], active: 'a.txt'}], split: null,
        modes: {}, views: {}, virtuals: [], ...overrides,
    };
}

test('saveNamedSession：编码文件标签 + modes(原始 path) + views(归一键) + 虚拟标签', () => {
    let written = null;
    const {deps} = makeDeps({
        store: {upsert: (s) => { written = s; return true; }, get: () => null, list: () => [], remove: () => true, rename: () => true},
    });
    deps.knownDocViews.set('a.txt', {scroll: 10});
    const ns = createNamedSessions(deps);
    const snap = ns.saveNamedSession('测试');
    assert.ok(snap && written === snap);
    assert.deepEqual(snap.groups[0].paths, ['a.txt', 'b.txt']);
    assert.equal(snap.modes['a.txt'], 'code', 'modes 用原始 path');
    assert.ok(snap.views['a.txt'], 'views 用归一键');
    assert.equal(snap.name, '测试');
    assert.equal(snap.workspace, '');
});

test('openNamedSession：工作区不匹配时拒绝，不关标签', async () => {
    const {deps, calls} = makeDeps({
        snap: makeSnap({workspace: 'D:/other'}),
        workspaceFolder: 'D:/current',
    });
    const ns = createNamedSessions(deps);
    const ok = await ns.openNamedSession('s-1');
    assert.equal(ok, false);
    assert.equal(calls.close.length, 0, '不关标签');
    assert.ok(calls.flashes.some((f) => f[1] === true));
});

test('openNamedSession：关标签走 closeDocNow，重建文件标签，恢复后同步一次自动槽', async () => {
    const {deps, calls, docs} = makeDeps({snap: makeSnap()});
    const ns = createNamedSessions(deps);
    const ok = await ns.openNamedSession('s-1');
    assert.equal(ok, true);
    assert.equal(calls.close.length, docs.length, '逐个 closeDocNow');
    assert.deepEqual(calls.openPaths, [['a.txt']]);
    assert.equal(calls.scheduleSave, 1, '恢复后只同步一次自动槽');
});

test('openNamedSession：虚拟标签按 kind 分派，未知 kind 跳过不阻断', async () => {
    const {deps, calls} = makeDeps({
        snap: makeSnap({virtuals: [
            {kind: 'memo', marker: 'memo', id: 'm', name: '便签'},
            {kind: 'browser', marker: 'browser', id: 'b', name: '网页', browserUrl: 'https://x'},
            {kind: 'no-such-kind', marker: 'x', id: 'z', name: '未知'},
        ]}),
    });
    const ns = createNamedSessions(deps);
    await ns.openNamedSession('s-1');
    assert.ok(calls.virtual.some((v) => v[0] === 'memo'));
    assert.ok(calls.virtual.some((v) => v[0] === 'browser'));
    assert.ok(!calls.virtual.some((v) => v[0] === 'no-such-kind'), '未知 kind 不重建');
    assert.ok(calls.logs.some((l) => l[0] === 'warn' && /不可恢复|未实现/.test(l[1])));
});

test('openNamedSession：有脏标签时走确认链，同意后才关标签+重建', async () => {
    const {deps, calls, docs} = makeDeps({snap: makeSnap()});
    deps.docs[0].dirty = true;
    const ns = createNamedSessions(deps);
    await ns.openNamedSession('s-1');
    assert.equal(calls.close.length, 0, '确认前不关标签');
    assert.equal(calls.confirm.length, 1, '走确认链征得同意');
    assert.ok(/丢弃/.test(calls.confirm[0][0]));
    // 真正执行确认回调（项目范式：ai-sandbox-startup-check.test.ts）——验证同意后路径
    await calls.confirm[0][1]();
    assert.equal(calls.close.length, docs.length, '同意后逐个 closeDocNow');
    assert.ok(calls.openPaths.length >= 1, '同意后重建文件标签');
    assert.equal(calls.scheduleSave, 1, '同意后同步一次自动槽');
});

test('openNamedSession：缺确认能力时有脏标签则拒绝（不静默丢弃）', async () => {
    const {deps, calls} = makeDeps({snap: makeSnap(), openConfirmDialog: undefined});
    deps.docs[0].dirty = true;
    const ns = createNamedSessions(deps);
    const ok = await ns.openNamedSession('s-1');
    assert.equal(ok, false);
    assert.equal(calls.close.length, 0, '不关标签');
    assert.ok(calls.flashes.some((f) => f[1] === true && /未保存/.test(f[0])));
});

test('openNamedSession：工作区被占用/隐藏时拒绝，不关标签', async () => {
    // 被占用
    const a = makeDeps({
        snap: makeSnap({workspace: 'D:/other'}),
        backend: {IsWorkspaceOpen: async () => true},
    });
    const okA = await createNamedSessions(a.deps).openNamedSession('s-1');
    assert.equal(okA, false);
    assert.equal(a.calls.close.length, 0, '占用时不关标签');
    assert.ok(a.calls.flashes.some((f) => /另一个窗口/.test(f[0])));

    // 被隐藏
    const b = makeDeps({
        snap: makeSnap({workspace: 'D:/hidden'}),
        isWorkspaceHidden: () => true,
    });
    const okB = await createNamedSessions(b.deps).openNamedSession('s-1');
    assert.equal(okB, false);
    assert.equal(b.calls.close.length, 0, '隐藏时不关标签');
});

test('rebuildVirtual：db 标签按 entryId 解析 entry 对象，解析失败跳过不阻断', async () => {
    const entry = {id: 'e-1', name: '本地库'};
    const {deps, calls} = makeDeps({
        snap: makeSnap({virtuals: [
            {kind: 'dbTable', entryId: 'e-1', db: 'main', table: 'users', tableKind: 'table'},
            {kind: 'dbConsole', entryId: 'missing'},
            {kind: 'memo'},
        ]}),
        backend: {DBListConnections: async () => [entry]},
    });
    await createNamedSessions(deps).openNamedSession('s-1');
    const tableCall = calls.virtual.find((v) => v[0] === 'dbTable');
    assert.ok(tableCall, '解析成功的 dbTable 应重建');
    assert.equal(tableCall[1], entry, '第一参数是 entry 对象而非 entryId');
    assert.equal(tableCall[2], 'main');
    assert.equal(tableCall[3].name, 'users');
    assert.equal(tableCall[3].kind, 'table');
    assert.ok(calls.logs.some((l) => l[0] === 'warn' && /连接条目不存在/.test(l[1])), '解析失败记 warn');
    assert.ok(calls.virtual.some((v) => v[0] === 'memo'), '单个失败不阻断其余');
});

test('rebuildVirtual：截断文本用占位说明且固定只读', async () => {
    const {deps, calls} = makeDeps({
        snap: makeSnap({virtuals: [{kind: 'text', name: '大文档', content: '', truncated: true, viewKind: 'document'}]}),
    });
    await createNamedSessions(deps).openNamedSession('s-1');
    const textCall = calls.virtual.find((v) => v[0] === 'text');
    assert.ok(textCall);
    assert.match(textCall[2], /未纳入命名会话快照/, '截断应给占位说明');
    assert.equal(textCall[3].readOnlyFixed, true);
});

test('编排层不直接 splice docs / 不 remove pane', () => {
    const src = readFileSync(new URL('../../src/shell/sessions/named-sessions.ts', import.meta.url), 'utf8');
    assert.ok(!/deps\.docs\.splice/.test(src), '不直接 splice docs');
    assert.ok(!/\.pane\.remove\(/.test(src), '不直接 remove pane');
    assert.ok(/closeDocNow/.test(src), '关闭走 closeDocNow');
    assert.ok(/scheduleSessionSave/.test(src), '恢复后同步自动槽');
});

test('侧聊专属组支持索引零，跳过草稿和不匹配的主会话', async () => {
    const {deps,docs,calls}:any=makeDeps();
    const g=deps.editorGroups[0];
    docs.length=0;
    for(const id of ['one','draft']) docs.push({id,sideChat:id,sideChatMeta:{ownerId:'a'}} as any);
    g.docIds=['one','draft'];
    g.activeId='one';
    deps.splitRoot='g1';
    let active=true;
    deps.aiPanel={bridgeLoadSide:async()=>true,bridgeSideChatState:(id:string)=>({
        work:true,ownerId:'a',inPlace:active,draft:id==='draft',
    })};
    const ns=createNamedSessions(deps);
    const snap=ns.saveNamedSession('侧聊');
    assert.equal(snap.split,0);
    assert.equal(snap.virtuals.length,1);
    assert.equal(snap.virtuals[0].slot,0);
    assert.equal(snap.virtuals[0].selected,true);
    deps.store.get=()=>snap;
    let split='';
    deps.setSplitRoot=(id:string)=>{split=id;};
    await ns.openNamedSession(snap.id);
    assert.equal(split,'g-new');
    assert.equal(calls.virtual[0][1].ownerId,'a');
    active=false;
    await ns.openNamedSession(snap.id);
    assert.equal(calls.virtual.length,1);
});
