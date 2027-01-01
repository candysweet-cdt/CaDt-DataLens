// ai-browser-host.test.ts —— 浏览器宿主能力的行为测试。
//
// 这个模块 从 ai-panel.ts 搬出来（133 行）。它与 tools/bundles/browser-bundle
// 的分工是「宿主能力 vs 工具编排」，两处都靠源码切片覆盖过一段时间。
//
// **本文件的存在理由是一次真实失误**：搬迁时我把 browserSnapshotText 的正文段写成了
// 「固定三行、上限 4000、不压平空白、空正文也输出」，而原实现是「压平空白、空正文不输出、
// 上限 1500 并标注已截断」。typecheck 过、26+12 条测试过、源码切片过，全都没抓到——
// 因为没人测过这个函数的行为。是事后用 git 逐字对比才发现并修回的。
// 所以下面「页面快照文本」那组断言，锁的就是当时被改坏的四件事。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserHost} from '../../../src/ai/tools/ai-browser-host.ts';

function makeDeps(overrides = {}) {
    const calls = {openTab: [], persist: 0, approval: []};
    // 依赖倒置后 deps 是嵌套端口（view / appActions / session / approval），测试按新形状构造。
    // overrides 仍按搬家前的平铺键书写，这里翻译一次。
    const FLAT = {
        browserHost: ['view'],
        runHostAppAction: ['appActions', 'run'],
        persistSessions: ['session', 'persist'],
        currentScopeOf: ['session', 'scopeOf'],
        requestActionApproval: ['approval', 'request'],
    };
    const deps = {
        backend: {
            BrowserState: async (id) => ({id, url: 'https://example.com/page', title: '示例'}),
        },
        view: {openTab: () => {}},
        appActions: {
            run: async (action, params) => {
                calls.openTab.push({action, params});
                return {browserTab: {id: 'tab-new'}};
            },
        },
        session: {
            persist: () => { calls.persist += 1; },
            scopeOf: () => 'full',
        },
        approval: {
            request: async (session, toolMessage, spec) => {
                calls.approval.push(spec);
                return {approved: true};
            },
        },
    };
    for (const [flat, path] of Object.entries(FLAT)) {
        if (!(flat in overrides)) continue;
        if (path.length === 1) deps[path[0]] = overrides[flat];
        else deps[path[0]][path[1]] = overrides[flat];
        delete overrides[flat];
    }
    Object.assign(deps, overrides);
    return {deps, calls};
}

// ---------- 页面快照文本：搬迁时被改坏、现已修回的四件事 ----------

test('页面快照：正文压平空白（innerText 的大量换行会吃满上下文）', () => {
    const {deps} = makeDeps();
    const text = createBrowserHost(deps).browserSnapshotText({
        title: 'T', url: 'https://e.com',
        text: '  第一行\n\n\n第二行\t第三行  ',
    });

    assert.match(text, /文本摘要：第一行 第二行 第三行/);
    assert.ok(!/\n\n/.test(text), '正文里的换行要被压平，不能原样带进上下文');
});

test('页面快照：正文超过 1500 字才截断，且显式标注「已截断」', () => {
    const {deps} = makeDeps();
    const host = createBrowserHost(deps);

    const exact = host.browserSnapshotText({title: 'T', url: 'u', text: 'a'.repeat(1500)});
    assert.ok(!exact.includes('已截断'), '正好 1500 字不算超');

    const over = host.browserSnapshotText({title: 'T', url: 'u', text: 'a'.repeat(2000)});
    assert.match(over, /已截断/, '超了要标注——否则模型会以为读到的是全文');
    assert.ok(over.includes('a'.repeat(1500) + '…'), '保留前 1500 字再标省略');
});

test('页面快照：空正文不输出「文本摘要」这一行', () => {
    const {deps} = makeDeps();
    const text = createBrowserHost(deps).browserSnapshotText({title: 'T', url: 'u', text: '   '});

    assert.ok(!text.includes('文本摘要'), '没有正文就不该有这一行');
});

test('页面快照：完全空页面给「（页面为空）」，不是三行废话', () => {
    const {deps} = makeDeps();
    const text = createBrowserHost(deps).browserSnapshotText({});

    assert.match(text, /（无标题）/);
    assert.match(text, /（页面为空）/);
    assert.equal(text.split('\n').length, 2, '只有标题行 + 空页面提示');
});

test('页面快照：可交互元素与链接各限 30 条', () => {
    const {deps} = makeDeps();
    const inputs = Array.from({length: 40}, (_, i) => ({tag: 'INPUT', id: 'i' + i, value: 'private'}));
    const links = Array.from({length: 40}, (_, i) => ({text: 'L' + i, href: 'https://e.com/' + i}));

    const text = createBrowserHost(deps).browserSnapshotText({title: 'T', url: 'u', inputs, links});

    assert.equal((text.match(/^- - INPUT/gm) || []).length + (text.match(/^- INPUT/gm) || []).length, 30,
        '可交互元素截到 30 条');
    assert.equal((text.match(/^- L\d+ → /gm) || []).length, 30, '链接截到 30 条');
    assert.doesNotMatch(text, /private/);
    assert.match(text, /链接（前 30 个）/, '标题里要说明只给了前 30 个');
});

test('页面快照：无文本的链接被跳过（不给空行占位置）', () => {
    const {deps} = makeDeps();
    const text = createBrowserHost(deps).browserSnapshotText({title: 'T', url: 'u', links: [{}, {text: '有', href: 'h'}]});

    assert.equal((text.match(/^- /gm) || []).length, 1);
    assert.match(text, /有 → h/);
});

// ---------- 脚本结果解包：那次三处同时坏的根因 ----------

test('脚本结果解包：普通 JSON 对象直接返回', () => {
    const host = createBrowserHost(makeDeps().deps);
    assert.deepEqual(host.browserEvalObject('{"ok":true,"tag":"DIV"}'), {ok: true, tag: 'DIV'});
});

test('脚本结果解包：二次编码的字符串再解一层（脚本自己 JSON.stringify 的情形）', () => {
    const host = createBrowserHost(makeDeps().deps);
    const doublyEncoded = JSON.stringify(JSON.stringify({ok: true, value: 42}));

    assert.deepEqual(host.browserEvalObject(doublyEncoded), {ok: true, value: 42});
});

test('脚本结果解包：内层不是 JSON 时原样返回字符串（不二次解析失败）', () => {
    const host = createBrowserHost(makeDeps().deps);
    assert.equal(host.browserEvalObject('"纯文本结果"'), '纯文本结果');
});

test('脚本结果解包：外层就不是 JSON 时抛错（不是静默给 undefined）', () => {
    const host = createBrowserHost(makeDeps().deps);
    // 按 CDP 的 {result:{value}} 形态硬解会得到 undefined，让三处调用方各自报出莫名其妙的错；
    // 这里必须显式失败，才能一眼看出是解包层的问题。
    assert.throws(() => host.browserEvalObject('not json'), /脚本结果解析失败/);
});

// ---------- 标签页生命周期 ----------

test('标签页：已有绑定且 BrowserState 有效时直接复用，不新建', async () => {
    const {deps, calls} = makeDeps();
    const session = {id: 's1', browserTabId: 'tab-old'};

    const tab = await createBrowserHost(deps).ensureBrowserTab(session);

    assert.equal(tab.id, 'tab-old');
    assert.deepEqual(calls.openTab, [], '标签还活着就别重建');
    assert.equal(calls.persist, 0, '没变化不落盘');
});

test('标签页：绑定已失效时重建，并清掉「接管态」', async () => {
    const {deps, calls} = makeDeps({
        backend: {BrowserState: async () => null},
    });
    const session = {id: 's1', browserTabId: 'tab-dead', browserTabAdopted: true};

    const tab = await createBrowserHost(deps).ensureBrowserTab(session);

    assert.equal(tab.id, 'tab-new');
    assert.equal(session.browserTabAdopted, false, '惰性重建的标签是会话自建的，不再是用户接管的');
    assert.equal(calls.persist, 1, '身份变了要落盘');
    assert.equal(calls.openTab[0].params.profileKey, 'sess-s1', '每会话独立 profile');
});

test('标签页：没有浏览器宿主时直接报错（不是静默返回空 id）', async () => {
    const {deps} = makeDeps({view: null});
    await assert.rejects(() => createBrowserHost(deps).ensureBrowserTab({id: 's1'}), /浏览器宿主不可用/);
});

test('标签页：创建失败（宿主没回 id）时报错', async () => {
    const {deps} = makeDeps({
        backend: {BrowserState: async () => null},
        appActions: {run: async () => ({browserTab: {}})},
    });
    await assert.rejects(() => createBrowserHost(deps).ensureBrowserTab({id: 's1'}), /标签页创建失败/);
});

// ---------- 页面动作闸 ----------

test('动作闸：read 档一律 deny（闸在弹卡之前）', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'read'});

    const denied = await createBrowserHost(deps).browserActGate({session: {}}, 'browser_click', {}, {id: 'tab'});

    assert.ok(denied, '要有拒绝文案');
    assert.equal(calls.approval.length, 0, 'read 档连问都不问');
});

test('动作闸：full 档直通，不弹卡', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'full'});

    const denied = await createBrowserHost(deps).browserActGate({session: {}}, 'browser_click', {}, {id: 'tab'});

    assert.equal(denied, '');
    assert.equal(calls.approval.length, 0);
});

test('动作闸：ask 档已记住该 origin 时免重复询问', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const session = {browserActAllowOrigins: ['https://example.com']};

    const denied = await createBrowserHost(deps).browserActGate({session}, 'browser_click', {}, {id: 'tab'});

    assert.equal(denied, '');
    assert.equal(calls.approval.length, 0, '同一站点记住过就不再问');
});

test('动作闸：ask 档未记住时弹卡；用户拒绝返回文案、取消返回「已停止」', async () => {
    const asked = makeDeps({
        currentScopeOf: () => 'edit',
        requestActionApproval: async () => ({approved: false}),
    });
    const denied = await createBrowserHost(asked.deps).browserActGate({session: {}, toolMessage: {}}, 'browser_click', {}, {id: 'tab'});
    assert.match(denied, /拒绝了本次页面操作/);

    const cancelled = makeDeps({
        currentScopeOf: () => 'edit',
        requestActionApproval: async () => ({approved: false, cancelled: true}),
    });
    const stopped = await createBrowserHost(cancelled.deps).browserActGate({session: {}, toolMessage: {}}, 'browser_click', {}, {id: 'tab'});
    assert.match(stopped, /已停止生成/);
});

test('动作闸：没有会话或标签页时不拦（返回空串）', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const host = createBrowserHost(deps);

    assert.equal(await host.browserActGate({}, 'browser_click', {}, {id: 'tab'}), '');
    assert.equal(await host.browserActGate({session: {}}, 'browser_click', {}, null), '');
    assert.equal(calls.approval.length, 0);
});

// ---------- 会话后台浏览器授权（AI 自己的标签页）----------

test('动作闸：AI 自己的标签页在 ask 档首次操作弹会话级授权卡（含脚本）', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const session = {id: 's1', title: '查资料', browserTabId: 'tab-own'};
    const denied = await createBrowserHost(deps).browserActGate({session, toolMessage: {}}, 'browser_click', {}, {id: 'tab-own'});
    assert.equal(denied, '');
    assert.equal(calls.approval.length, 1);
    assert.equal(calls.approval[0].action, 'browser_background_access');
    assert.match(JSON.stringify(calls.approval[0]), /查资料/);
});

test('动作闸：会话已有后台授权时 AI 自己的标签页直接放行', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const session = {id: 's1', browserTabId: 'tab-own', browserBackgroundGrant: true};
    const denied = await createBrowserHost(deps).browserActGate({session, toolMessage: {}}, 'browser_click', {}, {id: 'tab-own'});
    assert.equal(denied, '');
    assert.equal(calls.approval.length, 0);
});

test('动作闸：接管标签不享受会话后台授权，仍走同站点卡', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const session = {id: 's1', browserTabId: 'tab-user', browserTabAdopted: true, browserBackgroundGrant: true};
    const denied = await createBrowserHost(deps).browserActGate({session, toolMessage: {}}, 'browser_click', {}, {id: 'tab-user'});
    assert.equal(denied, '');
    assert.equal(calls.approval.length, 1);
    assert.equal(calls.approval[0].action, 'browser_act', '接管标签仍按站点授权');
});

test('动作闸：计划模式直接拒绝页面操作（旧轮工具表也要兜住）', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'full'});
    const denied = await createBrowserHost(deps).browserActGate(
        {session: {id: 's1', planMode: true, browserTabId: 'tab-own'}, toolMessage: {}},
        'browser_click', {}, {id: 'tab-own'});
    assert.match(denied, /计划模式不允许操作浏览器页面/);
    assert.equal(calls.approval.length, 0);
});

test('browserBackgroundAccess：接管标签返回明确拒绝，而不是静默放行', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const text = await createBrowserHost(deps).browserBackgroundAccess(
        {session: {id: 's1', browserTabAdopted: true}, toolMessage: {}}, 'browser_click');
    assert.match(text, /接管的浏览器标签页/);
    assert.equal(calls.approval.length, 0, '接管标签不能弹会话级后台授权');
});

// ---------- 首次创建是否切前台（只判定一次）----------

function autoShowDeps(auto, over = {}) {
    return makeDeps({
        backend: {BrowserState: async () => null},
        autoShow: auto,
        ...over,
    });
}

test('首次创建：判定通过（内容区空 + 面板在本会话）→ activate=true，并带上 AI 会话归属', async () => {
    const seen: string[] = [];
    const {deps, calls} = autoShowDeps({
        shouldShow: (id) => { seen.push(String(id)); return true; },
    });
    const session = {id: 's1', title: '会话一'};
    await createBrowserHost(deps).ensureBrowserTab(session);
    const params = calls.openTab[0].params;
    assert.deepEqual(seen, ['s1'], '判定要拿到发起工具的会话 id');
    assert.equal(params.activate, true);
    assert.equal(params.aiSessionId, 's1');
    assert.equal(params.aiSessionTitle, '会话一');
});

test('首次创建：判定不通过（内容区有用户文档 / 面板不在本会话）→ 后台创建，不抢焦点', async () => {
    const {deps, calls} = autoShowDeps({shouldShow: () => false});
    await createBrowserHost(deps).ensureBrowserTab({id: 's1'});
    assert.equal(calls.openTab[0].params.activate, false);
});

test('首次创建：mode=background 透传（建无标签后台实例，不进标签栏）', async () => {
    const {deps, calls} = autoShowDeps({shouldShow: () => false});
    await createBrowserHost(deps).ensureBrowserTab({id: 's1'}, {mode: 'background'});
    assert.equal(calls.openTab[0].params.mode, 'background');
});

test('已有标签页：不再重新判定、不再调用自动前台判定', async () => {
    let decided = 0;
    const {deps, calls} = makeDeps({
        autoShow: {
            shouldShow: () => { decided++; return true; },
        },
    });
    const session = {id: 's1', browserTabId: 'tab-old'};
    await createBrowserHost(deps).ensureBrowserTab(session);
    assert.deepEqual(calls.openTab, []);
    assert.equal(decided, 0, '已有标签页不能重新判定（否则会从用户手里抢回焦点）');
});
