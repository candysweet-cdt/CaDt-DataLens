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
import {readFileSync} from 'node:fs';
import {createSessionCreateDomain} from '../../../src/ai/compose/session-create-factory.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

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
        ...overrides.ports,
    };
    return {domain: createSessionCreateDomain(ports), calls, madeSession, currentSession};
}

const names = (calls) => calls.map((c) => c.name);
const argOf = (calls, name) => (calls.find((c) => c.name === name) || {}).args;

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

test('showNewSessionMenu：两项入口都在（常规 / 沙盒），临时会话入口已移除', () => {
    const anchor = {getBoundingClientRect: () => ({left: 10, bottom: 20})};
    const {domain, calls} = makeDomain({ports: {nodes: {newMore: anchor, newBtn: null, moreBtn: null}}});
    domain.showNewSessionMenu();
    const items = argOf(calls, 'contextMenu')[0];
    assert.deepEqual(items.map((item) => item.label), ['新建会话', '新建会话沙盒']);
    assert.ok(items.every((item) => item.icon && !item.svg), '图标只给键名（icon-guard 规则）');
});

test('侧栏「新建会话」按钮最右边有「⋯」分体按钮，且排在「自动化」之前', () => {
    const html = read('../../../index.html');
    const split = html.indexOf('class="ai-session-action-split"');
    const main = html.indexOf('id="ai-session-action-new"');
    const more = html.indexOf('id="ai-session-action-more"');
    const auto = html.indexOf('id="ai-session-action-auto"');
    assert.ok(split > 0 && main > split && more > main && auto > more,
        '结构应为 split > 新建会话 > ⋯ > 自动化');
    assert.ok(more - main < 900, '「⋯」必须紧跟在新建会话按钮里（同一个分体容器）');
    const between = html.slice(main, more);
    assert.ok(between.includes('新建会话'));
    assert.ok(html.indexOf('</button>', main) < more, '⋯ 必须位于主体按钮之外（不能嵌套 button）');
});

test('「新建会话」按钮内部右侧有 ⌄（选工作区），且是 span 不是嵌套 button', () => {
    const html = read('../../../index.html');
    const main = html.indexOf('id="ai-session-action-new"');
    const chev = html.indexOf('id="ai-session-action-chev"');
    const closeMain = html.indexOf('</button>', main);
    assert.ok(chev > main, '⌄ 必须在主体按钮内');
    assert.ok(chev < closeMain, '⌄ 必须嵌在主体按钮内部（不是独立胶囊）');
    const chevTag = html.slice(chev - 60, chev);
    assert.ok(!/<button[^>]*$/.test(chevTag.replace(/<span[^>]*$/, '')), '⌄ 不能是 button（非法嵌套）');
    assert.ok(/<span id="ai-session-action-chev"/.test(html), '⌄ 必须是 span');
});

test('⋯ 按钮绑定 showNewSessionMenu，菜单不再给出临时会话入口', () => {
    const panel = stripTypes(read('../../../src/ai/ai-panel.ts'));
    assert.match(panel, /const sessionActionNewMoreBtn = document\.getElementById\('ai-session-action-more'\);/);
    const chrome = read('../../../src/ai/panel/ai-panel-chrome-bindings.ts');
    assert.match(chrome, /if \(nodes\.sessionActionNewMoreBtn\) \{\s*\n\s*nodes\.sessionActionNewMoreBtn\.addEventListener\('click', \(\) => \{\s*\n\s*deps\.ensureOpen\(\);\s*\n\s*deps\.sessionActions\.showMenu\(\);/);
    const create = read('../../../src/ai/compose/session-create-factory.ts');
    assert.match(create, /label: '新建会话'/);
    assert.match(create, /label: '新建会话沙盒'/);
    assert.doesNotMatch(create, /新建临时会话/);
    assert.doesNotMatch(panel, /新建临时会话/);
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

// —— focusStartupWorkspace（多工作区窗口带显式目录启动）——
function withMultiWorkspace(fn: () => void) {
    const g = globalThis as any;
    const had = Object.prototype.hasOwnProperty.call(g, 'window');
    const prev = g.window;
    g.window = {...(prev || {}), __harnessWindow: true};
    try { fn(); } finally {
        if (had) g.window = prev; else delete g.window;
    }
}

test('focusStartupWorkspace：多工作区下优先切到目标根已有会话，不新建', () => {
    withMultiWorkspace(() => {
        const sessions = [
            {id: 'w1', title: 'web 会话', workspace: '/repo/web', updatedAt: 10},
            {id: 'b1', title: '后端会话', workspace: '/repo/backend', updatedAt: 20},
        ];
        const {domain, calls} = makeDomain({
            sessions, currentSession: {id: 'w1', title: 'web 会话', workspace: '/repo/web'}, viewRoot: '/repo/backend',
        });
        assert.equal(domain.focusStartupWorkspace('/repo/backend/'), true);
        assert.deepEqual(argOf(calls, 'switchSession'), ['b1', 'workspace-startup']);
        assert.deepEqual(argOf(calls, 'reveal')[0], 'b1');
        assert.equal(calls.some((c) => c.name === 'createSession'), false, '已有会话时不应新建');
    });
});

test('focusStartupWorkspace：目标根无会话时新建绑定该根的空会话，不动当前会话', () => {
    withMultiWorkspace(() => {
        const {domain, calls, madeSession} = makeDomain({
            sessions: [{id: 'w1', title: 'web 会话', workspace: '/repo/web', updatedAt: 10}],
            currentSession: {id: 'w1', title: 'web 会话', workspace: '/repo/web', messages: [{role: 'user'}]},
            viewRoot: '/repo/backend',
        });
        assert.equal(domain.focusStartupWorkspace('/repo/backend'), true);
        assert.deepEqual(argOf(calls, 'createSession'), ['', {}]);
        assert.equal(madeSession.workspace, '/repo/backend');
        assert.deepEqual(argOf(calls, 'setActive'), ['new-1', 'new-session']);
        assert.ok(names(calls).includes('registryAdd'));
        assert.ok(names(calls).includes('persist'));
        assert.equal(calls.some((c) => c.name === 'discardVirgin'), false, '不能顺手删掉别的窗口正在用的空会话');
        assert.equal(calls.some((c) => c.name === 'switchSession'), false);
    });
});

test('focusStartupWorkspace：当前会话已属于目标根时什么都不做', () => {
    withMultiWorkspace(() => {
        const {domain, calls} = makeDomain({
            sessions: [{id: 'b1', workspace: '/repo/backend', updatedAt: 20}],
            currentSession: {id: 'b1', workspace: '/repo/backend'}, viewRoot: '/repo/backend',
        });
        assert.equal(domain.focusStartupWorkspace('/repo/backend'), true);
        assert.deepEqual(names(calls), []);
    });
});

test('focusStartupWorkspace：单工作区返回 false 且不动作', () => {
    const {domain, calls} = makeDomain({viewRoot: '/repo/backend'});
    assert.equal(domain.focusStartupWorkspace('/repo/backend'), false);
    assert.deepEqual(names(calls), []);
});
