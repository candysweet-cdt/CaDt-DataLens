// app-pages-nav.js：侧栏「应用页面」面板渲染 + 关键词搜索的测试。
// 轻量 DOM 桩（套路同 core/empty-state.test.ts）：验证过滤纯函数 + 渲染/点击接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normQuery, matchesQuery, filterGroups, createAppPagesNav} from '../../src/shell/app-pages-nav.ts';

// 返回 any：桩节点是 duck-typed 的，字面量推断会把 listeners/dataset 收成 {}，
// 测试读 node.listeners.click 时就炸。桩本身就允许任意形状。
function fakeEl(tag): any {
    const node = {
        tag,
        className: '',
        children: [],
        listeners: {},
        dataset: {},
        value: '',
        innerHTML: '',
        type: '',
        scrollTop: 0,
        _text: '',
        append(...nodes) { this.children.push(...nodes); },
        appendChild(n) { this.children.push(n); return n; },
        setAttribute(key, val) { (this.attrs ||= {})[key] = String(val); },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        dispatch(type, evt = {}) { for (const fn of this.listeners[type] || []) fn(evt); },
    };
    // 真实 DOM 里 textContent = '' 会清空所有子节点；桩必须模拟，否则重绘测试失真
    Object.defineProperty(node, 'textContent', {
        get() { return this._text; },
        set(v) { this._text = String(v); this.children.length = 0; },
    });
    return node;
}

function installDom(nodes) {
    // 最小文档桩（只要 createElement / createTextNode）→ 放宽
    globalThis.document = {
        createElement: (tag) => fakeEl(tag),
        createTextNode: (text) => ({textContent: String(text)}),
        getElementById: (id) => nodes[id] || null,
    } as any;
}

test('normQuery：去全部空白 + 小写，空值兜底', () => {
    assert.equal(normQuery('  HTTP  '), 'http');
    assert.equal(normQuery('AI  工具'), 'ai工具', '内部空白也去掉');
    assert.equal(normQuery('智能体'), '智能体');
    assert.equal(normQuery(null), '');
    assert.equal(normQuery(undefined), '');
});

test('matchesQuery：label / desc / group / hint / id 任一命中，空词全中', () => {
    const item = {label: '外部工具', desc: 'MCP 服务器', group: 'AI 工具', hint: 'Ctrl+B', id: 'external-tools'};
    assert.equal(matchesQuery(item, ''), true, '空词不过滤');
    assert.equal(matchesQuery(item, '外部'), true, '命中 label');
    assert.equal(matchesQuery(item, 'mcp'), true, '命中 desc，且大小写不敏感');
    assert.equal(matchesQuery(item, 'ai 工具'), true, '命中 group');
    assert.equal(matchesQuery(item, 'ai工具'), true, '内部空白不敏感：ai工具 命中 AI 工具');
    assert.equal(matchesQuery(item, 'ai  工具'), true, '多个内部空白同样命中');
    assert.equal(matchesQuery(item, 'ctrl'), true, '命中 hint');
    assert.equal(matchesQuery(item, 'external-tools'), true, '命中 id');
    assert.equal(matchesQuery(item, '不存在'), false);
    // 缺字段不炸
    assert.equal(matchesQuery({}, ''), true);
    assert.equal(matchesQuery({}, 'x'), false);
});

test('filterGroups：按关键词过滤，保留分组顺序，空组丢弃', () => {
    const groups = [
        {group: '统计', pages: [{id: 'usage-stats', label: '使用统计', desc: 'Token 用量'}]},
        {group: 'AI 工具', pages: [
            {id: 'agents', label: '智能体', desc: '群聊成员'},
            {id: 'cognition', label: '认知索引', desc: '索引治理'},
        ]},
    ];
    assert.deepEqual(filterGroups(groups, ''), groups, '空词原样返回（同一引用）');
    const hit = filterGroups(groups, 'token');
    assert.equal(hit.length, 1);
    assert.equal(hit[0].group, '统计');
    assert.deepEqual(hit[0].pages.map((p) => p.id), ['usage-stats']);
    const hit2 = filterGroups(groups, '索引');
    assert.equal(hit2.length, 1);
    assert.equal(hit2[0].group, 'AI 工具');
    assert.deepEqual(hit2[0].pages.map((p) => p.id), ['cognition']);
    assert.deepEqual(filterGroups(groups, 'zzz'), [], '无命中返回空数组');
});

test('createAppPagesNav.render：空词渲染动作行 + 分组页面，点击各自触发', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = '';
    installDom({'app-pages-nav': root, 'app-pages-filter': input});

    let actionRuns = 0;
    const opened = [];
    const nav = createAppPagesNav({
        settings: () => ({}),
        actions: () => [{id: 'browser', label: '新建浏览器标签页', icon: 'browser', hint: 'Ctrl+Alt+B', run: () => { actionRuns++; }}],
        openPage: (id) => opened.push(id),
    });
    nav.render();

    const items = root.children.filter((c) => c.className === 'app-pages-nav-item');
    const actionItem = items.find((c) => c.dataset.pageId === 'browser');
    assert.ok(actionItem, '空词下渲染动作行');
    assert.equal(actionItem.dataset.tip, 'Ctrl+Alt+B');
    actionItem.listeners.click[0]({});
    assert.equal(actionRuns, 1, '点动作行触发 run');
    assert.equal(root.children.some((c) => c.className === 'app-pages-nav-sep'), true, '有动作行时渲染分隔线');
    assert.ok(root.children.some((c) => c.className === 'app-pages-nav-group'), '真实注册表页面也一并渲染');
    // 搜索框只绑定一次
    nav.render();
    assert.equal(input.listeners.input.length, 1, '重复 render 不重复绑定 input 监听');
});

test('createAppPagesNav.render：输入关键词触发重绘，无命中显示空态', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = '';
    installDom({'app-pages-nav': root, 'app-pages-filter': input});
    const nav = createAppPagesNav({
        settings: () => ({}),
        actions: () => [],
        openPage: () => {},
    });
    nav.render();
    // 输入一个绝不可能命中的词 → 重绘 → 空态
    input.value = 'zzzz-不存在';
    input.dispatch('input');
    assert.equal(root.children.length, 1, '无命中时只剩空态');
    assert.equal(root.children[0].className, 'empty-state');
    assert.equal(root.children[0].children.some((c) => c.textContent === '没有匹配的应用页面'), true);
    // 清空 → 恢复（真实注册表一定有页面）
    input.value = '';
    input.dispatch('input');
    assert.ok(root.children.some((c) => c.className === 'app-pages-nav-group'), '清空关键词后恢复分组');
    assert.ok(!root.children.some((c) => c.className === 'empty-state'), '恢复后不再有空态');
});

test('createAppPagesNav.render：点页面行调用 openPage(id)', () => {
    const root = fakeEl('div');
    installDom({'app-pages-nav': root, 'app-pages-filter': null}); // 无搜索框也能渲染
    const opened = [];
    const nav = createAppPagesNav({
        settings: () => ({}),
        actions: () => [],
        openPage: (id) => opened.push(id),
    });
    nav.render();
    const pageItem = root.children.find((c) => c.className === 'app-pages-nav-item');
    assert.ok(pageItem, '真实注册表至少渲染一个页面行');
    pageItem.listeners.click[0]({});
    assert.equal(opened.length, 1);
    assert.ok(opened[0], 'openPage 收到非空页面 id');
});

test('createAppPagesNav.render：部分命中只留命中分组/页面行（render 级接线）', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = '';
    installDom({'app-pages-nav': root, 'app-pages-filter': input});
    const nav = createAppPagesNav({settings: () => ({}), actions: () => [], openPage: () => {}});
    nav.render();
    const allGroups = root.children.filter((c) => c.className === 'app-pages-nav-group').map((c) => c.textContent);
    assert.ok(allGroups.length >= 3, '空词下有多个分组');

    // 输入只命中「定时」分组的词 → render 后只剩该分组
    input.value = '定时';
    input.dispatch('input');
    const groups = root.children.filter((c) => c.className === 'app-pages-nav-group').map((c) => c.textContent);
    assert.deepEqual(groups, ['定时'], '部分命中只保留命中分组，空组被丢弃');
    const items = root.children.filter((c) => c.className === 'app-pages-nav-item');
    assert.equal(items.length, 1, '只剩一条命中的页面行');
    assert.equal(items[0].dataset.pageId, 'schedules');
});

test('createAppPagesNav.render：内部空白不敏感（ai工具 命中 AI 工具分组）', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = 'ai工具';
    installDom({'app-pages-nav': root, 'app-pages-filter': input});
    const nav = createAppPagesNav({settings: () => ({}), actions: () => [], openPage: () => {}});
    nav.render();
    const groups = root.children.filter((c) => c.className === 'app-pages-nav-group').map((c) => c.textContent);
    assert.deepEqual(groups, ['AI 工具'], 'ai工具（无空格）命中 AI 工具分组');
});

test('createAppPagesNav.render：条件页按 settings 的 visibleWhen 过滤', () => {
    const root = fakeEl('div');
    installDom({'app-pages-nav': root, 'app-pages-filter': null});
    const nav = createAppPagesNav({settings: () => ({aiCognition: true}), actions: () => [], openPage: () => {}});
    nav.render();
    const withCog = root.children.some((c) => c.dataset.pageId === 'cognition');
    assert.equal(withCog, true, 'aiCognition=true 时认知索引入口出现');

    const nav2 = createAppPagesNav({settings: () => ({aiCognition: false}), actions: () => [], openPage: () => {}});
    nav2.render();
    const withoutCog = root.children.some((c) => c.dataset.pageId === 'cognition');
    assert.equal(withoutCog, false, 'aiCognition=false 时认知索引入口隐藏');
});

test('createAppPagesNav.render：只命中动作行时不画悬空分隔线（M1）', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = 'browser'; // 只命中动作行，页面分组全被过滤掉
    installDom({'app-pages-nav': root, 'app-pages-filter': input});
    const nav = createAppPagesNav({
        settings: () => ({}),
        actions: () => [{id: 'browser', label: '新建浏览器标签页', icon: 'browser', hint: 'Ctrl+Alt+B', run: () => {}}],
        openPage: () => {},
    });
    nav.render();
    assert.equal(root.children.some((c) => c.className === 'app-pages-nav-item'), true, '动作行在');
    assert.equal(root.children.some((c) => c.className === 'app-pages-nav-sep'), false, '下方无分组时不画分隔线');
});

test('createAppPagesNav.render：重绘保留滚动位置（M2）', () => {
    const root = fakeEl('div');
    const input = fakeEl('input');
    input.value = '';
    installDom({'app-pages-nav': root, 'app-pages-filter': input});
    const nav = createAppPagesNav({settings: () => ({}), actions: () => [], openPage: () => {}});
    nav.render();
    root.scrollTop = 120;
    input.value = '工具';
    input.dispatch('input');
    assert.equal(root.scrollTop, 120, '逐字输入重绘后滚动位置不归零');
});

test('createAppPagesNav.render：无宿主节点时安全返回', () => {
    installDom({});
    const nav = createAppPagesNav({settings: () => ({}), actions: () => [], openPage: () => {}});
    assert.doesNotThrow(() => nav.render());
});
