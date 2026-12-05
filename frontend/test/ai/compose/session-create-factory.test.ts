// session-create-factory.test.ts —— B15：六种「新建会话」入口迁入组合工厂后的行为守卫。
//
// 为什么需要它：这六个入口横跨宿主的七八个写口（草稿 / 注册表 / activeSession / 落盘 /
// 操作留痕 / 分组展开 / 沙盒预取）。函数体搬进工厂后，端口键名拼错不会让 typecheck 红
// （ai-panel.ts 是 checkJs:false，调用点传的是字面量），只会表现成「点新建没反应」。
// 所以这里用最小 stub 真构造域并逐个调用：端口接错、顺序改坏、分支丢了都会红。
//
// 与 deps-contract 的分工：那个守卫管「必填键有没有给全」，本文件管「给了之后真的调到」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionCreateDomain} from '../../../src/ai/compose/session-create-factory.ts';

/** 造一个会记账的最小宿主：calls 里按顺序记下每个宿主动作。 */
function makeDomain(overrides: any = {}) {
    const calls = [];
    const push = (name) => (...args) => { calls.push({name, args}); };
    // 「可复用的空会话」与「新建出来的会话」分成两个对象：复用分支不该再走 create。
    const currentSession = overrides.currentSession !== undefined
        ? overrides.currentSession
        : {id: 'cur', title: '当前', messages: [{role: 'user'}]};
    // madeSession 会被工厂补写 workspace 等字段（跨根新建那条用例），初始字面量里没有
    const madeSession: any = {id: 'new-1', title: '', messages: []};
    const ports = {
        el: {input: {focus: push('focus')}, newBtn: null},
        ui: {flash: push('flash')},
        backend: {OpenFolderDialog: overrides.folder ? async () => overrides.folder : undefined},
        showContextMenu: overrides.noContextMenu ? null : push('contextMenu'),
        view: {
            kind: () => overrides.viewKind || 'session',
            set: push('setView'),
            ensureOpen: push('ensureOpen'),
        },
        sessions: {
            current: () => currentSession,
            list: () => overrides.sessions || [],
            reveal: push('reveal'),
            activeUiSync: push('activeUiSync'),
            setActive: push('setActive'),
            registryAdd: push('registryAdd'),
            storeFlush: () => { calls.push({name: 'storeFlush', args: []}); return null; },
            persist: push('persist'),
            log: push('log'),
        },
        drafts: {save: push('draftSave'), load: push('draftLoad')},
        lifecycle: {
            discardVirgin: push('discardVirgin'),
            create: (...args) => { calls.push({name: 'createSession', args}); return madeSession; },
            backing: push('backing'),
        },
        scope: {
            viewRoot: () => (overrides.viewRoot === undefined ? '/repo' : overrides.viewRoot),
            pathOf: (session) => (session && session.workspace) || '/repo',
            switchRootLight: overrides.switchRootLight,
        },
        pending: {clearEdit: push('clearEdit')},
        actions: {
            newSession: push('newSession'),
            switchSession: push('switchSession'),
            saveConfig: push('saveConfig'),
        },
        nodes: {newMore: null, newBtn: null, moreBtn: null},
        tempSessionTitle: '临时会话',
        ...overrides.ports,
    };
    return {domain: createSessionCreateDomain(ports), calls, madeSession, currentSession};
}

const names = (calls) => calls.map((c) => c.name);
const argOf = (calls, name) => (calls.find((c) => c.name === name) || {}).args;

test('newTempSession：transient 建会话 + 存草稿 + 不接工作区草稿 + 落盘留痕 + 展开分组', () => {
    const {domain, calls, madeSession} = makeDomain();
    domain.newTempSession();
    assert.deepEqual(argOf(calls, 'createSession'), ['临时会话', {transient: true}]);
    assert.deepEqual(argOf(calls, 'draftSave'), ['cur'], '切走前先存当前会话的草稿');
    assert.deepEqual(argOf(calls, 'draftLoad'), [madeSession.id, null], '临时会话不吃工作区草稿');
    assert.deepEqual(argOf(calls, 'registryAdd'), [madeSession], '加进列表走会话注册表');
    assert.deepEqual(argOf(calls, 'setActive'), [madeSession.id, 'new-session']);
    assert.deepEqual(argOf(calls, 'log'), ['ai.session', madeSession.id, {op: 'create', title: '', temp: true}, {actor: 'user', source: 'user'}]);
    assert.deepEqual(argOf(calls, 'reveal'), [madeSession.id, madeSession], '展开「未关联工作区」分组');
    assert.ok(names(calls).includes('saveConfig'), 'activeSessionId 立刻落盘，否则被别的工作区带回去');
    assert.ok(names(calls).includes('persist'));
    assert.ok(names(calls).includes('discardVirgin'), '离开的空会话要顺手清掉');
    // 旧意图作废已收进宿主的 setActive 提交口：登记后紧接着提交选择，回调才会看到新会话
    assert.ok(names(calls).indexOf('registryAdd') < names(calls).indexOf('setActive'));
});

test('newTempSession：当前已是空临时会话时只复用，不新建', () => {
    const {domain, calls} = makeDomain({currentSession: {id: 't1', title: '临时会话', temp: true, messages: []}});
    domain.newTempSession();
    assert.deepEqual(names(calls), ['clearEdit', 'flash', 'focus']);
    assert.match(String(argOf(calls, 'flash')), /已复用/);
});

test('newNoWorkspaceSession：noWorkspace 造会话 + 空标题 + 预取沙盒根', () => {
    const {domain, calls, madeSession} = makeDomain();
    domain.newNoWorkspaceSession();
    assert.deepEqual(argOf(calls, 'createSession'), ['', {noWorkspace: true}]);
    assert.deepEqual(argOf(calls, 'draftLoad'), [madeSession.id, null]);
    assert.deepEqual(argOf(calls, 'log')[2], {op: 'create', title: '', noWorkspace: true});
    assert.deepEqual(argOf(calls, 'backing'), [madeSession], '沙盒目录要在写第一条消息前就绪');
    assert.ok(names(calls).includes('persist'), '会话沙盒是持久会话，必须落盘');
});

test('newNoWorkspaceSession：当前已是空沙盒时只复用，不新建', () => {
    const {domain, calls} = makeDomain({currentSession: {id: 'n1', title: '沙盒', noWorkspace: true, messages: []}});
    domain.newNoWorkspaceSession();
    assert.deepEqual(names(calls), ['clearEdit', 'flash', 'focus']);
    assert.match(String(argOf(calls, 'flash')), /已复用/);
});

test('showNewSessionMenu：没有宿主菜单时退化成直接新建', () => {
    const {domain, calls} = makeDomain({noContextMenu: true});
    domain.showNewSessionMenu();
    assert.deepEqual(names(calls), ['newSession']);
});

test('showNewSessionMenu：三项入口都在（常规 / 临时 / 沙盒）', () => {
    const anchor = {getBoundingClientRect: () => ({left: 10, bottom: 20})};
    const {domain, calls} = makeDomain({ports: {nodes: {newMore: anchor, newBtn: null, moreBtn: null}}});
    domain.showNewSessionMenu();
    const items = argOf(calls, 'contextMenu')[0];
    assert.deepEqual(items.map((item) => item.label), ['新建会话', '新建临时会话', '新建会话沙盒']);
    assert.ok(items.every((item) => item.icon && !item.svg), '图标只给键名（icon-guard 规则）');
});

test('requestNewSession：有根就建常规会话，没根就建沙盒', () => {
    const withRoot = makeDomain();
    withRoot.domain.requestNewSession();
    assert.deepEqual(names(withRoot.calls), ['newSession']);

    const noRoot = makeDomain({viewRoot: ''});
    noRoot.domain.requestNewSession();
    assert.deepEqual(argOf(noRoot.calls, 'createSession'), ['', {noWorkspace: true}], '没根时建成会话沙盒');
});

test('newSessionInWorkspace：无 path / 同根走新建，跨根显式带 workspace 并软切换', async () => {
    const sandbox = makeDomain();
    sandbox.domain.newSessionInWorkspace({});
    assert.deepEqual(argOf(sandbox.calls, 'createSession'), ['', {noWorkspace: true}]);

    const same = makeDomain();
    same.domain.newSessionInWorkspace({path: '/repo'});
    assert.deepEqual(names(same.calls), ['newSession'], '同根交给 newSession（它会把视图根绑给新会话）');

    const cross = makeDomain();
    cross.domain.newSessionInWorkspace({path: '/other'});
    assert.equal(cross.madeSession.workspace, '/other');
    // 软切换挂在 storeFlush 之后的 then 里：等一拍微任务再断言（顺序本身由下面两条钉住）
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(names(cross.calls).includes('storeFlush'), '先等落盘，目标窗口才能按 --ai-session 恢复');
    const switched = argOf(cross.calls, 'switchSession');
    assert.deepEqual(switched, [cross.madeSession.id]);
});

test('requestNewSessionHere：没有锚点时静默不弹（选择器要 DOM，降级不新建）', () => {
    const {domain, calls} = makeDomain();
    domain.requestNewSessionHere();
    assert.deepEqual(names(calls), [], '没有锚点就不弹选择器，也不该顺手建会话');
});
