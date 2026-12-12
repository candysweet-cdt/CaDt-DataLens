// workspace-open.test.ts：MB4 拆出的工作区打开族行为测试。
// 重点：工厂构造冒烟（捕获裸用宿主符号 / TDZ）+ 关键路径（打开 / 关闭 / 侧边栏 / 重活去重），
// 防止「符号存在但调用崩」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceOpen} from '../../src/shell/workspace/workspace-open.ts';

// Node 下无 requestAnimationFrame：注入内存实现，让 applySidebarUI 的 resize 调度不崩。
if (!globalThis.requestAnimationFrame) {
    // 帧回调契约带时间戳参数 → 补一个（测试里没人读它）
    globalThis.requestAnimationFrame = (cb) => { cb(0); return 0; };
}

function makeWorkspaceOpenDeps(overrides = {}) {
    const calls = [];
    const state = {
        workspaceFolder: null,
        settings: {showSidebar: true, sidebarMode: 'tree', sidebarView: 'files'},
        els: {
            sidebar: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, dataset: {}},
            btnSidebar: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abFiles: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abGit: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abStructure: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abChats: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abAppPages: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abDatabase: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
            abMaven: {classList: {toggle: () => {}, add: () => {}, remove: () => {}}, setAttribute: () => {}},
        },
        explorer: {setMode: () => {}, setRoot: () => {}, setVisible: () => {}, setActive: () => {}},
        editor: null,
        structurePanel: {setVisible: () => {}},
        aiPanel: null,
        mavenUi: null,
        dbSidebarRenderHook: null,
        mavenSidebarRenderHook: null,
        wipeguardCtrl: null,
        gitStateCache: {available: false, branch: '', map: new Map(), untrackedSet: new Set(), ignoredSet: new Set()},
        memoWorkspaceChanged: null,
        file: null,
        backend: {},
    };
    const deps = {
        get workspaceFolder() { return state.workspaceFolder; },
        set workspaceFolder(v) { state.workspaceFolder = v; },
        get file() { return state.file; },
        get backend() { return state.backend; },
        get settings() { return state.settings; },
        get els() { return state.els; },
        get explorer() { return state.explorer; },
        get editor() { return state.editor; },
        get structurePanel() { return state.structurePanel; },
        get aiPanel() { return state.aiPanel; },
        get mavenUi() { return state.mavenUi; },
        get dbSidebarRenderHook() { return state.dbSidebarRenderHook; },
        get mavenSidebarRenderHook() { return state.mavenSidebarRenderHook; },
        get wipeguardCtrl() { return state.wipeguardCtrl; },
        get gitStateCache() { return state.gitStateCache; },
        get memoWorkspaceChanged() { return state.memoWorkspaceChanged; },
        get notifyAIGitEntry() { return () => calls.push(['notifyAIGitEntry']); },
        get refreshGitStatus() { return () => calls.push(['refreshGitStatus']); },
        applyViewRoot: (dir) => { calls.push(['applyViewRoot', dir]); return true; },
        syncWorkspaceWatcher: () => calls.push(['syncWorkspaceWatcher']),
        unwatchWipeguardRoot: (dir) => calls.push(['unwatchWipeguardRoot', dir]),
        renderWorkspaceCrumbs: () => calls.push(['renderWorkspaceCrumbs']),
        updateWindowTitle: () => calls.push(['updateWindowTitle']),
        flash: (...a) => calls.push(['flash', ...a]),
        applySettings: () => calls.push(['applySettings']),
        activityLog: {log: (...a) => calls.push(['log', ...a])},
        baseNameOf: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '',
        isMultiWorkspace: () => false,
        pathKey: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
        normalizeWsKey: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
        pluginHostWiring: {emitEvent: (...a) => calls.push(['emitEvent', ...a])},
        getPluginHookBus: () => 'bus',
        workspaceHiddenCtl: {revealOnOpen: (dir) => calls.push(['revealOnOpen', dir])},
        get toggleSidebarFilter() { return () => calls.push(['toggleSidebarFilter']); },
        get renderAppPagesNav() { return () => calls.push(['renderAppPagesNav']); },
        get currentSidebarView() { return () => state.settings.sidebarView || 'files'; },
        get rememberRecentOpen() { return (dir, name, isWs) => calls.push(['rememberRecentOpen', dir, name, isWs]); },
        get saveSessionNow() { return (opts) => calls.push(['saveSessionNow', opts]); },
        get scheduleSessionSave() { return (opts) => calls.push(['scheduleSessionSave', opts]); },
        get sessionPathKey() { return (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); },
        get lifecycleHooksCtl() { return {runForWorkspace: async (d) => { calls.push(['runForWorkspace', d]); return null; }, runForWorkspaceClose: async (d) => { calls.push(['runForWorkspaceClose', d]); return null; }}; },
        ...overrides,
    };
    return {deps, calls, state};
}

test('工厂构造冒烟：workspace-open 返回 12 个函数，deps 面齐全', () => {
    const {deps} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    const keys = ['defaultFolderDir', 'openFolderDialog', 'syncWindowRegRegistration',
        'openFolderWorkspace', 'openFolderSmart', 'closeFolder', 'applySidebarUI',
        'toggleSidebar', 'setSidebarMode', 'syncExplorerActive', 'currentSessionScopeRoot',
        'workspaceMarkOpened'];
    for (const k of keys) {
        assert.equal(typeof api[k], 'function', k + ' 必须是函数');
    }
});

test('defaultFolderDir：优先工作区，其次文件目录，最后空串', () => {
    const {deps, state} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    assert.equal(api.defaultFolderDir(), '');
    state.workspaceFolder = 'D:/ws';
    assert.equal(api.defaultFolderDir(), 'D:/ws');
    state.workspaceFolder = null;
    state.file = {path: 'D:/ws/sub/a.json'};
    assert.equal(api.defaultFolderDir(), 'D:/ws/sub');
});

test('openFolderWorkspace：单工作区写 workspaceFolder + 全链刷新', async () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps({
        backend: {WorkspaceMarkOpened: async () => true},
    });
    const api = createWorkspaceOpen(deps);
    await api.openFolderWorkspace('D:/ws');
    assert.equal(state.workspaceFolder, 'D:/ws', '单工作区应写入窗口绑定根');
    assert.ok(calls.some((c) => c[0] === 'syncWorkspaceWatcher'));
    assert.ok(calls.some((c) => c[0] === 'renderWorkspaceCrumbs'));
    assert.ok(calls.some((c) => c[0] === 'updateWindowTitle'));
    assert.ok(calls.some((c) => c[0] === 'refreshGitStatus'));
    assert.ok(calls.some((c) => c[0] === 'applySettings'));
    assert.ok(calls.some((c) => c[0] === 'log' && c[1] === 'workspace.open'));
});

test('openFolderWorkspace：多工作区走 applyViewRoot，不写 workspaceFolder', async () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps({
        isMultiWorkspace: () => true,
    });
    const api = createWorkspaceOpen(deps);
    await api.openFolderWorkspace('D:/ws');
    assert.equal(state.workspaceFolder, null, '多工作区不写窗口绑定根');
    assert.ok(calls.some((c) => c[0] === 'applyViewRoot' && c[1] === 'D:/ws'));
});

// 多工作区换根后「空对话跟着新根走」：会话的 workspace 在创建时固化，换根只换视图，
// 不通知面板的话那张空对话仍绑老仓库，在里面发第一条消息工具根就落错了。
test('openFolderWorkspace / openFolderSmart：多工作区换根后通知面板改绑空会话', async () => {
    const adopted = [];
    const aiPanel = {bridgeAdoptEmptySessionToRoot: (dir) => { adopted.push(dir); return true; }};
    const {deps} = makeWorkspaceOpenDeps({isMultiWorkspace: () => true, aiPanel});
    const api = createWorkspaceOpen(deps);
    api.openFolderWorkspace('D:/ws-a');
    assert.deepEqual(adopted, ['D:/ws-a']);
    await api.openFolderSmart('D:/ws-b');
    assert.deepEqual(adopted, ['D:/ws-a', 'D:/ws-b']);
});

test('openFolderSmart：无工作区时落到 openFolderWorkspace', async () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps({
        backend: {WorkspaceMarkOpened: async () => true},
    });
    const api = createWorkspaceOpen(deps);
    await api.openFolderSmart('D:/ws');
    assert.equal(state.workspaceFolder, 'D:/ws');
    assert.ok(calls.some((c) => c[0] === 'log' && c[1] === 'workspace.open'));
});

test('openFolderSmart：已有工作区且同目录 → 提示不重开', async () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    state.workspaceFolder = 'D:/ws';
    await api.openFolderSmart('D:/ws');
    assert.ok(calls.some((c) => c[0] === 'flash' && c[1] === '该目录已在当前窗口打开'));
});

test('closeFolder：清 workspaceFolder + 关文件树 + 停校准', async () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps({
        backend: {WorkspaceMarkOpened: async () => true},
    });
    const api = createWorkspaceOpen(deps);
    state.workspaceFolder = 'D:/ws';
    state.wipeguardCtrl = {stopCalibrationLoop: () => calls.push(['stopCalibrationLoop'])};
    await api.openFolderWorkspace('D:/ws');
    calls.length = 0;
    api.closeFolder();
    assert.equal(state.workspaceFolder, null, '关闭后窗口绑定根清空');
    assert.ok(calls.some((c) => c[0] === 'unwatchWipeguardRoot' && c[1] === 'D:/ws'));
    assert.ok(calls.some((c) => c[0] === 'flash' && c[1] === '已关闭文件夹'));
});

test('toggleSidebar：翻转 showSidebar 并 applySettings + applySidebarUI', () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    api.toggleSidebar();
    assert.equal(state.settings.showSidebar, false, '默认翻转');
    assert.ok(calls.some((c) => c[0] === 'applySettings'));
    api.toggleSidebar(true);
    assert.equal(state.settings.showSidebar, true, 'force=true 置位');
});

test('setSidebarMode：合法模式更新，非法忽略', () => {
    const {deps, calls, state} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    api.setSidebarMode('list');
    assert.equal(state.settings.sidebarMode, 'list');
    assert.equal(state.settings.showSidebar, true);
    api.setSidebarMode('bogus');
    assert.equal(state.settings.sidebarMode, 'list', '非法模式不改');
});

test('syncExplorerActive：有文件路径时 setActive 传路径，无文件传 null', () => {
    const {deps, state} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    let activePath = 'unset';
    // setActive 在 deps 里声明成无参回调，但实现会把路径传进来 → 放宽
    state.explorer = {setActive: (p) => { activePath = p; }} as any;
    state.file = {path: 'D:/ws/a.json'};
    api.syncExplorerActive({reveal: false});
    assert.equal(activePath, 'D:/ws/a.json');
    state.file = null;
    api.syncExplorerActive();
    assert.equal(activePath, null);
});

test('currentSessionScopeRoot：面板未初始化返回空串', () => {
    const {deps} = makeWorkspaceOpenDeps();
    const api = createWorkspaceOpen(deps);
    assert.equal(api.currentSessionScopeRoot(), '');
});

test('workspaceMarkOpened：后端有 WorkspaceMarkOpened 时走后端', async () => {
    const {deps} = makeWorkspaceOpenDeps({
        backend: {WorkspaceMarkOpened: async () => true},
    });
    const api = createWorkspaceOpen(deps);
    assert.equal(await api.workspaceMarkOpened('D:/ws'), true);
});

test('workspaceMarkOpened：后端缺失时退回本窗口集合（首次 true，重复 false）', async () => {
    const {deps} = makeWorkspaceOpenDeps({backend: {}});
    const api = createWorkspaceOpen(deps);
    assert.equal(await api.workspaceMarkOpened('D:/ws'), true, '首次放行');
    assert.equal(await api.workspaceMarkOpened('D:/ws'), false, '重复拦截');
    assert.equal(await api.workspaceMarkOpened('D:/other'), true, '其它工作区放行');
});
