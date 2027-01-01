// ai-session-permission-view.test.ts —— 权限胶囊 / 计划开关 / 桌面提示的渲染行为（B38）。
//
// 这些元素原先由面板里两个函数直接画，只能靠源码切片断言「有没有那行 classList.toggle」。
// 现在用假节点跑真实渲染：档位 → 胶囊类名 / 文案 / 子节点，桌面态 → 胶囊与跑马灯。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionPermissionView} from '../../../src/ai/session/ai-session-permission-view.ts';

function makeClassList() {
    const set = new Set();
    return {
        add: (name) => set.add(name),
        toggle(name, on) { if (on) set.add(name); else set.delete(name); },
        contains: (name) => set.has(name),
        all: () => [...set],
    };
}

// 假节点：只实现渲染器用到的成员（className / classList / dataset / attrs / querySelector…），
// 对不上 HTMLElement 的完整形状；`tag` 更是桩自己的字段（真 DOM 靠 nodeName），
// 因此形参与返回值都按 any 收——这是 duck-typed 桩，不是要冒充 HTMLElement。
function makeNode(children: any = {}): any {
    const node = {
        className: '',
        textContent: '',
        innerHTML: '',
        dataset: {},
        attrs: {},
        classList: makeClassList(),
        replaced: null,
        appended: [],
        setAttribute(name, value) { node.attrs[name] = String(value); },
        append(...items) { node.appended.push(...items); },
        appendChild(item) { node.appended.push(item); return item; },
        replaceChildren(...items) { node.replaced = items; },
        querySelector: (selector) => children[selector] || null,
    };
    return node;
}

// over 是逐用例的覆盖项（session / desktopEnabled / desktopActive / desktopReason…），
// 形状随用例变化、只在本文件内约定；不给它 any 的话 `over.session` 会被推成 {} 上的缺属性。
function makeEnv(over: any = {}): any {
    const iconCalls = [];
    const nodes: any = {
        permission: makeNode(),
        plan: makeNode(),
        chipDesktop: makeNode({
            '.ai-chip-icon': makeNode(),
            '.ai-chip-label': makeNode(),
        }),
        desktopMarquee: makeNode({'.ai-marquee-text': makeNode()}),
        panel: makeNode(),
        visualNotice: makeNode(),
    };
    const session = over.session === undefined ? {id: 's1', scope: 'read', planMode: false} : over.session;
    const view = createAISessionPermissionView({
        nodes: () => nodes,
        dom: {
            el: (tag) => {
                const created = makeNode();
                created.tag = tag;
                return created;
            },
            // 桩：createTextNode 的最小替身，只给渲染器要用的 textContent，不对齐完整 Node 接口
            text: (value) => ({text: String(value)}) as any,
        },
        sessions: {current: () => session},
        // 宿主没注入这个端口的窗口形态（over.noVisualNotice）不传
        ...(!over.noVisualNotice ? {visualNotice: () => nodes.visualNotice} : {}),
        desktop: {
            enabledOn: () => !!over.desktopEnabled,
            activeOn: () => !!over.desktopActive,
            activeInfo: () => (over.desktopReason ? {reason: over.desktopReason} : null),
        },
    });
    return {view, nodes, session, iconCalls};
}

test('聊天权限图标提示跟随当前档位，切回工作模式时清除', () => {
    const {view, nodes, session} = makeEnv({session: {id:'chat', mode:'chat', scope:'full'}});
    view.refresh();
    assert.match(nodes.permission.dataset.tip, /^完全权限 .*不再询问/);
    session.scope = 'read';
    view.refresh();
    assert.equal(nodes.permission.dataset.scope, 'read');
    assert.match(nodes.permission.dataset.tip, /^只读访问 .*仅查看文件和页面，不做修改$/);
    session.mode = 'work';
    view.refresh();
    assert.equal(nodes.permission.dataset.tip, undefined);
    assert.equal(nodes.permission.dataset.scope, undefined);
});

test('权限胶囊：四档 → 图标/文案/下拉箭头三件套 + aria 与类名', () => {
    const {view, nodes} = makeEnv({session: {id: 's1', scope: 'full', planMode: false}});
    view.refresh();
    const [icon, label, chev] = nodes.permission.replaced;
    assert.equal(icon.className, 'ai-permission-icon');
    assert.match(icon.innerHTML, /<svg/, '档位图标必须外显');
    assert.equal(label.className, 'ai-permission-label');
    assert.equal(label.textContent, '完全权限');
    assert.equal(chev.className, 'ai-chip-chev', '必须带下拉箭头，避免被当成开关');
    assert.equal(nodes.permission.attrs['aria-label'], '权限：完全权限');
    assert.equal(nodes.permission.classList.contains('ai-permission-pill'), true);
    assert.equal(nodes.permission.classList.contains('active'), true);
    assert.equal(nodes.permission.classList.contains('danger'), true, 'full 是高危档，用警告红');
});

test('权限胶囊：read 档不点亮、不标红', () => {
    const {view, nodes} = makeEnv({session: {id: 's1', scope: 'read'}});
    view.refresh();
    assert.equal(nodes.permission.classList.contains('active'), false);
    assert.equal(nodes.permission.classList.contains('danger'), false);
    assert.equal(nodes.permission.replaced[1].textContent, '只读访问');
});

test('计划开启时给胶囊设置 active 和 aria-pressed', () => {
    const {view, nodes} = makeEnv({session: {id: 's1', scope: 'read', planMode: true}});
    view.refresh();
    assert.equal(nodes.plan.classList.contains('active'), true);
    assert.equal(nodes.plan.attrs['aria-pressed'], 'true');
    assert.match(nodes.plan.dataset.tip, /只读探索并给出计划/);
});

test('计划关闭时移除胶囊的 active 状态', () => {
    const {view, nodes} = makeEnv({session: {id: 's1', scope: 'read', planMode: false}});
    view.refresh();
    assert.equal(nodes.plan.classList.contains('active'), false);
    assert.equal(nodes.plan.attrs['aria-pressed'], 'false');
    assert.match(nodes.plan.dataset.tip, /先只读探索并给出计划/);
});

test('桌面控制未启用：标题胶囊隐藏、跑马灯隐藏、面板不留顶部空位', () => {
    const {view, nodes} = makeEnv({desktopEnabled: false});
    view.refresh();
    assert.equal(nodes.chipDesktop.classList.contains('hidden'), true);
    assert.equal(nodes.desktopMarquee.classList.contains('hidden'), true);
    assert.equal(nodes.panel.classList.contains('desktop-active'), false);
    assert.match(nodes.chipDesktop.dataset.tip, /本会话已启用/);
});

test('桌面控制已启用未进入：胶囊显示为「桌面控制」、不点亮', () => {
    const {view, nodes} = makeEnv({desktopEnabled: true, desktopActive: false});
    view.refresh();
    assert.equal(nodes.chipDesktop.classList.contains('hidden'), false);
    assert.equal(nodes.chipDesktop.classList.contains('active'), false);
    assert.equal(nodes.chipDesktop.querySelector('.ai-chip-label').textContent, '桌面控制');
});

test('控制模式进行中：胶囊点亮、label 改「桌面控制中」、跑马灯带原因', () => {
    const {view, nodes} = makeEnv({desktopEnabled: true, desktopActive: true, desktopReason: '整理文件'});
    view.refresh();
    assert.equal(nodes.chipDesktop.classList.contains('active'), true);
    assert.equal(nodes.chipDesktop.querySelector('.ai-chip-label').textContent, '桌面控制中');
    assert.equal(nodes.desktopMarquee.classList.contains('hidden'), false);
    assert.equal(nodes.panel.classList.contains('desktop-active'), true);
    assert.match(nodes.desktopMarquee.querySelector('.ai-marquee-text').textContent,
        /AI 正在控制你的电脑：整理文件 · 点此立即收回/);
    assert.match(nodes.chipDesktop.dataset.tip, /点此关闭桌面控制并立即收回/);
});

test('桌面胶囊图标只注入一次（重复刷新不重写 innerHTML）', () => {
    const {view, nodes} = makeEnv({desktopEnabled: true});
    const icon = nodes.chipDesktop.querySelector('.ai-chip-icon');
    view.refresh();
    const firstRender = icon.innerHTML;
    icon.innerHTML = 'sentinel';
    view.refresh();
    assert.notEqual(firstRender, '');
    assert.equal(icon.innerHTML, 'sentinel', '已注入过就不再写：dataset.ready 是幂等标记');
    assert.equal(icon.dataset.ready, '1');
});

test('没有当前会话：不抛错，胶囊按只读兜底、桌面提示全隐藏', () => {
    const {view, nodes} = makeEnv({session: null});
    assert.doesNotThrow(() => view.refresh());
    assert.equal(nodes.permission.replaced[1].textContent, '只读访问');
    assert.equal(nodes.chipDesktop.classList.contains('hidden'), true);
});

test('节点缺失（部分窗口形态）时静默跳过，桌面提示仍照常同步', () => {
    const {view, nodes} = makeEnv({desktopEnabled: true, desktopActive: false});
    nodes.permission = null;
    nodes.plan = null;
    assert.doesNotThrow(() => view.refresh());
    assert.equal(nodes.chipDesktop.classList.contains('hidden'), false);
});

test('refresh 是幂等的：连续两次得到同样的类名集合', () => {
    const {view, nodes} = makeEnv({session: {id: 's1', scope: 'auto', planMode: true}, desktopEnabled: true});
    view.refresh();
    const first = nodes.permission.classList.all().sort();
    view.refresh();
    assert.deepEqual(nodes.permission.classList.all().sort(), first);
});

test('「配图已禁用」提示：只在聊天会话的禁用档出现，其它档与工作会话都不出声', () => {
    const off = makeEnv({session: {id: 'c1', mode: 'chat', scope: 'edit', visualMode: 'off'}});
    off.view.refresh();
    assert.equal(off.nodes.visualNotice.hidden, false);
    assert.equal(off.nodes.visualNotice.textContent, '配图已禁用');

    const quiet: any[] = [
        {id: 'c2', mode: 'chat', scope: 'edit', visualMode: 'rich'},
        {id: 'c3', mode: 'chat', scope: 'edit', visualMode: 'normal'},
        // 旧聊天会话没有这个字段：默认较多，不该提示
        {id: 'c4', mode: 'chat', scope: 'edit'},
        // 工作会话即使带着 off 也不算（这个字段对它没有意义）
        {id: 'w1', mode: 'work', scope: 'read', visualMode: 'off'},
    ];
    for (const session of quiet) {
        const env = makeEnv({session});
        env.view.refresh();
        assert.equal(env.nodes.visualNotice.hidden, true, '不该显示：' + session.id);
        assert.equal(env.nodes.visualNotice.textContent, '');
    }

    // 宿主没注入这个端口的窗口形态（悬浮窗 / 窄档）静默跳过，不抛错
    const bare = makeEnv({noVisualNotice: true});
    assert.doesNotThrow(() => bare.view.refresh());
});
