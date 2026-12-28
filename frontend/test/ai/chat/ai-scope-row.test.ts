// ai-scope-row.test.ts：空会话作用域行（ai/chat/ai-scope-row.ts）。
// 覆盖四件容易坏的事：① 只在统计行隐藏时出现；② 工作区名按会话根取末段、无根时给「未打开文件夹」；
// ③ 分支只在 Git 可用且会话有根时显示，异步迟到结果不串到新会话；④ 两个可点项都带回会话根。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIScopeRow, scopeRowText} from '../../../src/ai/chat/ai-scope-row.ts';

/** 极简 DOM 桩：只实现作用域行用到的 createElement / append / dataset / classList / 事件。 */
function makeDom() {
    const created: any[] = [];
    const node: any = (tag: string) => {
        const classes = new Set<string>();
        const el: any = {
            tag,
            children: [] as any[],
            dataset: {} as Record<string, string>,
            listeners: {} as Record<string, Array<(e: any) => void>>,
            className: '',
            textContent: '',
            innerHTML: '',
            classList: {
                add: (name: string) => { classes.add(name); },
                remove: (name: string) => { classes.delete(name); },
                contains: (name: string) => classes.has(name),
                toggle: (name: string, force?: boolean) => {
                    const on = force === undefined ? !classes.has(name) : !!force;
                    if (on) classes.add(name);
                    else classes.delete(name);
                    return on;
                },
            },
            append(...kids: any[]) { for (const kid of kids) el.appendChild(kid); },
            appendChild(kid: any) { kid.parent = el; el.children.push(kid); },
            addEventListener(type: string, fn: (e: any) => void) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
            click() { for (const fn of el.listeners.click || []) fn({target: el}); },
            getBoundingClientRect: () => ({left: 8, top: 0, bottom: 24, width: 120, height: 16}),
        };
        created.push(el);
        return el;
    };
    // 桩 document 只实现 createElement（返回假节点），形状对不上 lib.dom 的重载
    (globalThis as any).document = {createElement: node};
    return {created, root: node('div')};
}

/** 刷新微任务（分支名走一次 Promise.resolve().then）。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function byClass(root: any, cls: string): any {
    return root.children.find((child: any) => String(child.className).split(/\s+/).includes(cls));
}

function nameOf(btn: any): string {
    const span = (btn.children || []).find((child: any) => String(child.className).includes('ai-scope-name'));
    return span ? String(span.textContent) : '';
}

function setup(overrides: any = {}) {
    const dom = makeDom();
    const events: Array<[string, string]> = [];
    let session: any = {id: 's1', workspace: 'D:/work/CaDt-DataLens'};
    const mod = createAIScopeRow({
        root: dom.root,
        currentSession: () => session,
        scopeRootOf: (s: any) => (s && s.workspace) || '',
        gitStatusFor: async () => ({available: true, branch: 'master'}),
        onWorkspaceClick: (_anchor: any, path: string) => events.push(['ws', path]),
        onBranchClick: (_anchor: any, path: string) => events.push(['br', path]),
        ...overrides,
    });
    return {
        dom, events, mod,
        setSession(next: any) { session = next; },
        workspaceBtn: () => byClass(dom.root, 'ai-scope-workspace'),
        branchBtn: () => byClass(dom.root, 'ai-scope-branch'),
    };
}

test('scopeRowText：末段名 / 无工作区 / 分支可见性', () => {
    assert.deepEqual(scopeRowText('D:/work/CaDt-DataLens', 'master'), {
        workspace: 'CaDt-DataLens', hasWorkspace: true, branch: 'master', showBranch: true,
    });
    // 尾部分隔符先剥再取末段：Windows 路径与正斜杠两种写法同口径
    assert.equal(scopeRowText('D:\\work\\CaDt-DataLens\\', '').workspace, 'CaDt-DataLens');
    assert.deepEqual(scopeRowText('', 'master'), {
        workspace: '未打开文件夹', hasWorkspace: false, branch: 'master', showBranch: false,
    });
    assert.equal(scopeRowText(null, null).showBranch, false);
    // 会话沙盒：工作区位置显示「不设工作区」，不显示分支
    assert.deepEqual(scopeRowText('D:/sandbox/dir', 'master', true), {
        workspace: '不设工作区', hasWorkspace: false, branch: 'master', showBranch: false,
    });
});

test('空会话渲染：本地只读、工作区取会话根末段、分支异步补上', async () => {
    const t = setup();
    t.mod.render(true);
    await flush();
    assert.equal(t.dom.root.classList.contains('hidden'), false, '统计行隐藏时作用域行要出现');
    const exec = byClass(t.dom.root, 'ai-scope-exec');
    assert.equal(nameOf(exec), '本地', '执行位置固定为本地');
    assert.equal(t.dom.root.children.length, 3, '本地 / 工作区 / 分支三个节点');
    assert.equal(nameOf(t.workspaceBtn()), 'CaDt-DataLens');
    assert.equal(t.workspaceBtn().dataset.tip, undefined, '这一行不挂 tooltip（整行是元信息，不弹气泡）');
    assert.equal(t.branchBtn().classList.contains('hidden'), false);
    assert.equal(nameOf(t.branchBtn()), 'master');
});

test('有消息后整行隐藏，且不再等异步分支结果', async () => {
    const t = setup();
    t.mod.render(true);
    await flush();
    t.mod.render(false);
    assert.equal(t.dom.root.classList.contains('hidden'), true, '统计行回来时作用域行让位');
});

test('无工作区会话：给「未打开文件夹」，点工作区回调空路径', () => {
    const t = setup();
    t.setSession({id: 's2', workspace: ''});
    t.mod.render(true);
    assert.equal(nameOf(t.workspaceBtn()), '未打开文件夹');
    assert.equal(t.branchBtn().classList.contains('hidden'), true, '没有根就没有分支');
    t.workspaceBtn().click();
    assert.deepEqual(t.events, [['ws', '']]);
});

test('沙盒会话：工作区位置显示「不设工作区」，不探分支，点胶囊回调空路径', () => {
    let probed = 0;
    const sandboxSession = {id: 's3', workspace: '', noWorkspace: true};
    const t = setup({
        currentSession: () => sandboxSession,
        gitStatusFor: () => { probed += 1; return {available: true, branch: 'master'}; },
    });
    t.mod.render(true);
    assert.equal(nameOf(t.workspaceBtn()), '不设工作区');
    assert.equal(t.branchBtn().classList.contains('hidden'), true, '沙盒没有分支段');
    assert.equal(probed, 0, '沙盒不发起 Git 探测');
    t.workspaceBtn().click();
    assert.deepEqual(t.events, [['ws', '']]);
});

test('默认聊天隐藏环境栏，开启工作工具、绑定目录或切回工作会话后恢复', () => {
    const t = setup();
    const chat = {id:'chat', mode:'chat', noWorkspace:true};
    for (const session of [chat, {...chat, workTools:true}, {...chat, noWorkspace:false, workspace:'D:/work'},
        {...chat, mode:'work'}, chat]) {
        t.setSession(session);
        t.mod.render(true);
        assert.equal(t.dom.root.classList.contains('hidden'), session === chat);
    }
});

test('Git 不可用：只隐藏分支段，工作区仍是有效信息', async () => {
    const t = setup({gitStatusFor: async () => ({available: false, reason: '不在 git 仓库内'})});
    t.mod.render(true);
    await flush();
    assert.equal(t.branchBtn().classList.contains('hidden'), true);
    assert.equal(nameOf(t.workspaceBtn()), 'CaDt-DataLens');
});

test('点分支回调带回会话根（不是窗口根）', async () => {
    const t = setup();
    t.mod.render(true);
    await flush();
    t.branchBtn().click();
    assert.deepEqual(t.events, [['br', 'D:/work/CaDt-DataLens']]);
});

test('异步竞态：切到另一个会话后，迟到的旧分支结果不串过去', async () => {
    const pending: Array<(value: any) => void> = [];
    const t = setup({gitStatusFor: () => new Promise((resolve) => pending.push(resolve))});
    t.mod.render(true);
    t.setSession({id: 's2', workspace: 'D:/work/other'});
    t.mod.render(true);
    assert.equal(pending.length, 2, '两个会话各发起一次探测');
    // 新会话先回来，旧会话后回来：旧结果必须被序号丢弃
    pending[1]({available: true, branch: 'feature'});
    await flush();
    assert.equal(nameOf(t.branchBtn()), 'feature');
    pending[0]({available: true, branch: 'master'});
    await flush();
    assert.equal(nameOf(t.branchBtn()), 'feature', '旧会话的迟到结果不能覆盖');
    assert.equal(nameOf(t.workspaceBtn()), 'other');
});
