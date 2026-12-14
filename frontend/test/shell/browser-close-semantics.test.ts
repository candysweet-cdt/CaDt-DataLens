// browser-close-semantics.test.ts：浏览器标签页「关闭」语义的接线护栏。
//
// 关闭行为按来源分两类，必须保持独立：
//   · 用户自己开的浏览器 / 个人浏览器、用户交给 AI 接管的标签 → BrowserClose 真关
//   · AI 会话自建的标签页（tab 模式后台创建 / mode=background 实例被点开成标签页）
//     → 退回后台（实例离屏保留、会话 browserTabId 不动，AI 继续用同一实例）
//   · AI 主动 close_browser_tab                              → 真关（不能套用「用户关标签」的退回后台语义）
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const src = (rel: string) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');

import {createSessionBrowserController} from '../../src/shell/sessions/session-browser-controller.ts';
import type {SessionBrowserDoc} from '../../src/shell/sessions/session-browser-controller.ts';
import {shouldStowBrowserDocOnClose} from '../../src/core/tab-kinds.ts';
import {createAppBrowserMemoActions} from '../../src/shell/actions/app-action-browser-memo.ts';
import {browserPort} from '../../src/ai/steward/browser.ts';
import type {Host, Snapshot, Ticket} from '../../src/ai/steward/context.ts';

// 切出顶层函数体：签名到下一个顶格 function 之前
function sliceTop(text: string, signature: string) {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到：' + signature);
    const rest = text.slice(start + signature.length);
    const next = /\nfunction [A-Za-z_]/.exec(rest);
    return signature + (next ? rest.slice(0, next.index) : rest);
}

test('materializeBrowserTab 打显式标记（background 实例被点开）', () => {
    const ui = src('bridge/bridge-ui.ts');
    const materialized = sliceTop(ui, 'function materializeBrowserTab(');
    assert.match(materialized, /browserBgMaterialized:\s*true/,
        'materializeBrowserTab 必须打标记，否则关标签页会真关掉 AI 的后台实例');
    // AI 自建标签页的判据是 aiSessionId，不靠这个标记：openBrowserTab 不能顺手打上，
    // 否则「mode=background 被点开」与「tab 模式后台创建」在语义上分不开
    const opened = sliceTop(ui, 'function openBrowserTab(');
    assert.doesNotMatch(opened, /browserBgMaterialized/,
        'openBrowserTab 不能打这个标记（AI 自建标签页的退回后台由 aiSessionId 判据负责）');
});

test('closeDocNow：只在非强制 + 判据命中时退回后台，其余走 BrowserClose', () => {
    const body = sliceTop(src('editor/editor-groups.ts'),
        'function closeDocNow(doc: any, remember: any = true, opts: any = undefined) {');
    assert.match(body, /opts && opts\.closeBrowserInstance/, 'AI 主动关闭必须能强制真关');
    assert.match(body, /shouldStowBrowserDocOnClose\(doc\)/, '退回后台判据走 core 单一来源');
    assert.match(body, /deps\.stowAIBrowserTab\(doc\)/, '宿主钩子未接线时退回后台会静默失效');
    assert.match(body, /if \(!stowed && doc\.browser && deps\.backend\.BrowserClose\)/,
        'BrowserClose 必须在「没退回后台」分支里');
});

test('adopt_browser_tab 打 browserAITakenOver：接管标签关闭仍是真关', () => {
    const body = sliceTop(src('shell/actions/app-action-browser-memo.ts'), 'adopt_browser_tab: async (p, ctx) => {');
    assert.match(body, /doc\.browserAITakenOver\s*=\s*true/,
        '接管标签必须显式排除出「关标签退回后台」（否则用户关自己的标签，实例留在后台跑）');
});

test('stowAIBrowserTab：重新登记后台归属 + 探活 + 停靠', () => {
    const main = src('main.ts');
    assert.equal(main.match(/createSessionBrowserController\(\{/g)?.length, 1);
    assert.match(main, /get stowAIBrowserTab\(\) \{ return sessionBrowser\.stowAIBrowserTab;/);
    assert.doesNotMatch(main, /backgroundBrowserSessions/);
    const body = sliceTop(src('shell/sessions/session-browser-controller.ts').replace(/^    /gm, ''),
        'function stowAIBrowserTab(doc: SessionBrowserDoc): boolean {');
    assert.match(body, /backgroundBrowserSessions\.set\(/, '不重新登记，会话改绑时就回收不到这个实例');
    assert.match(body, /BrowserState/, '实例可能已不存在（打开失败回滚），必须先探活');
    assert.match(body, /BrowserStow/, '必须让控件离屏停靠，否则原生窗口会一直压在内容区原位');
    assert.match(body, /BrowserClose/, '探活失败时要按真关收尾，别留下死登记');
});

test('终端胶囊关闭回报 stowed，HUD 据它决定是否清会话绑定', () => {
    const main = src('main.ts');
    assert.match(main, /get closeBrowserTab\(\) \{ return sessionBrowser\.closeBrowserTabById;/);
    const controller = src('shell/sessions/session-browser-controller.ts').replace(/^    /gm, '');
    assert.match(sliceTop(controller, 'async function closeBrowserTabById(tabId: string) {'), /stowed/,
        'closeBrowserTabById 要回报是否退回后台');
    const hud = src('ai/agent/ai-head-hud.ts');
    const start = hud.indexOf('function closeAiBrowserTab()');
    assert.ok(start >= 0, '找不到 closeAiBrowserTab');
    const body = hud.slice(start, start + 2000);
    const stowedAt = body.indexOf('res && res.stowed');
    const forgetAt = body.indexOf('forgetBrowserTab(');
    assert.ok(stowedAt >= 0, 'HUD 要识别「退回后台」返回值');
    assert.ok(forgetAt > stowedAt, '退回后台时不能清会话 browserTabId（清了 AI 就会新建实例）');
});

test('AI 主动 close_browser_tab 真关实例', () => {
    const body = src('shell/actions/app-action-browser-memo.ts');
    assert.match(body, /closeBrowserInstance:\s*true/,
        'AI 说「已关闭」就必须真释放，不能留下后台实例');
});

test('文档来源决定关闭语义，不能仅凭有无会话或标题推断', () => {
    for (const [doc, shouldStow] of [
        [null, false], [{aiSessionId: 's'}, false],
        [{browser: true, browserPersist: true}, false],
        [{browser: true, aiSessionId: 's', browserAITakenOver: true}, false],
        [{browser: true, aiSessionId: 's'}, true],
        [{browser: true, aiSessionId: 'steward-ticket', browserProfile: 'steward-example'}, true],
        [{browser: true, browserBgMaterialized: true}, true],
    ] as const) assert.equal(shouldStowBrowserDocOnClose(doc), shouldStow, JSON.stringify(doc));
});

test('真实管家端口 → 应用动作：专属 profile 只按需打开，普通会话换绑不会清管家归属', async () => {
    const ticket: Ticket = {id: 'lease', owner: 'win', state: 'opening', tab: '',
        profile: 'steward-' + 'a'.repeat(40), target: 'web', at: 0};
    const snapshot: Snapshot = {owner: 'win', revision: 1, identity: {id: 'i', name: 'T', sessionId: 's'},
        grants: [], tasks: [], notes: [], browser: '', browsers: [],
        limits:{parallel:3,children:3,rounds:8,tokens:120000,daily:48}};
    const docs = [{id: 'old', browser: true, aiSessionId: 's', browserProfile: 'sess-s'}];
    const released: string[] = [];
    const unused = () => assert.fail('不能借用个人标签或走其他动作');
    const actions = createAppBrowserMemoActions({
        openBrowserTab: (_url: string, profile: string, opts: {aiSessionId: string}) => {
            const doc = {id: 'tab-' + docs.length, browser: true, aiSessionId: opts.aiSessionId, browserProfile: profile};
            docs.push(doc);
            return doc;
        },
        docs: () => docs, releaseBackgroundBrowser: (id: string) => released.push(id),
        openBackgroundBrowser: unused, shouldAutoShowBrowser: unused, closeDocNow: unused, memoApi: unused,
        appActionFindBrowserDoc: unused, buildActionApprovalSpec: unused, sessionTitleOf: unused,
        memoListFilterOf: unused, memoListResultOf: unused,
    });
    const host = {backend: {BrowserState: async (id: string) => ({id})},
        runHostAppAction: (action: string, params: unknown) => actions[action](params, {})} as Host;
    const port = browserPort(host, async (op, values) => {
        if (op === 'open') return {...snapshot, ticket};
        assert.equal(op, 'ready');
        ticket.tab = String(values?.value);
        ticket.state = 'ready';
        snapshot.browsers = [ticket];
        return {...snapshot, ticket};
    }, () => snapshot);
    assert.equal(docs.length, 1);
    const [one, two] = await Promise.all([port.open('web'), port.open('web')]);
    assert.equal(one.tab, two.tab);
    assert.equal(docs.length, 2);
    assert.equal(docs[0].aiSessionId, 's');
    await actions.open_browser_tab({aiSessionId: 's', activate: false, profileKey: 'sess-s'}, {});
    assert.deepEqual(docs.map(d => d.browserProfile), ['sess-s', ticket.profile, 'sess-s']);
    assert.deepEqual(docs.map(d => d.aiSessionId), ['', 'steward-lease', 's']);
    assert.deepEqual(released, ['steward-lease', 's']);
    assert.equal((await port.open('web')).tab, one.tab);
    snapshot.owner = 'another-window';
    await assert.rejects(port.change(ticket, 'take'), /所属窗口/);
});

function windowHarness(options: {
    probe?: (id: string) => Promise<Record<string, unknown>>;
    canMount?: () => boolean;
} = {}) {
    const docs = new Map<string, SessionBrowserDoc>();
    const closed: string[] = [], activated: string[] = [], opened: string[] = [];
    const stowed: [string, number, number][] = [];
    const ui = {floating: false, file: false, collapsed: false, active: 'normal'};
    const controller = createSessionBrowserController({
        backend: {
            BrowserOpen: async (_id, url, profile) => { opened.push(profile); return {url}; },
            BrowserState: options.probe || (async id => ({id})),
            BrowserClose: async id => { closed.push(id); },
            BrowserStow: async (id, w, h) => { stowed.push([id, w, h]); },
        },
        isFloat: () => ui.floating, hasFile: () => ui.file, isEditorCollapsed: () => ui.collapsed,
        getPanel: () => ({isOpen: () => true, bridgeListSessions: () => [{id: ui.active, active: true}]}),
        findDoc: id => docs.get(id), activateDoc: doc => { activated.push(doc.id); },
        reveal: id => { activated.push('reveal:' + id); },
        materialize: (id, info) => {
            if (options.canMount && !options.canMount()) return null;
            const doc = {id, browser: true, aiSessionId: info?.aiSessionId, browserBgMaterialized: true};
            docs.set(id, doc);
            return doc;
        },
        closeDoc: doc => {
            docs.delete(doc.id);
            if (shouldStowBrowserDocOnClose(doc)) controller.stowAIBrowserTab(doc);
            else closed.push(doc.id);
        },
        flash: message => assert.fail(message),
    });
    return {controller, ui, docs, activated, stowed, closed, opened};
}

test('实例句柄同步返回；跨窗口、跨会话以及管家专属 profile 不随当前会话一起回收', async () => {
    const a = windowHarness(), b = windowHarness();
    const first = a.controller.openBackgroundBrowserTab('', 'sess-normal');
    const other = a.controller.openBackgroundBrowserTab('', 'sess-other');
    const separate = b.controller.openBackgroundBrowserTab('', 'sess-normal');
    await Promise.all([first.browserOpenPromise, other.browserOpenPromise, separate.browserOpenPromise]);
    assert.deepEqual(a.opened, ['sess-normal', 'sess-other']);
    const stewardDoc = {id: 'dedicated', browser: true, aiSessionId: 'steward-lease', browserProfile: 'steward-xxx'};
    assert.equal(a.controller.stowAIBrowserTab(stewardDoc), true);
    await a.controller.releaseBackgroundBrowserForSession('normal');
    assert.deepEqual(a.closed, [first.id]);
    assert.deepEqual(b.closed, []);
    await a.controller.releaseBackgroundBrowserForSession('other');
    assert.deepEqual(a.closed, [first.id, other.id]);
    assert.equal(a.controller.showBrowserTab(stewardDoc.id)?.aiSessionId, 'steward-lease');
    await b.controller.releaseBackgroundBrowserForSession('normal');
    assert.deepEqual(b.closed, [separate.id]);
});

test('后台挂出、再次激活、收起与回收由同一控制器协调，保留固定视口', async () => {
    const {controller: ctl, activated, closed, stowed} = windowHarness();
    const tab = ctl.openBackgroundBrowserTab('', 'sess-normal');
    await tab.browserOpenPromise;
    const doc = ctl.showBrowserTab(tab.id);
    assert.equal(doc?.aiSessionId, 'normal');
    assert.ok(doc);
    assert.equal(ctl.showBrowserTab(tab.id), doc);
    assert.deepEqual(activated, [tab.id, 'reveal:' + tab.id]);
    await ctl.releaseBackgroundBrowserForSession('normal');
    assert.deepEqual(closed, []);
    doc.browserViewport = {mode: 'fixed', width: 1024, height: 768};
    assert.deepEqual(await ctl.closeBrowserTabById(tab.id), {closed: true, stowed: true});
    await Promise.resolve();
    assert.deepEqual(stowed, [[tab.id, 1024, 768]]);
    await ctl.releaseBackgroundBrowserForSession('normal');
    await ctl.releaseBackgroundBrowserForSession('normal');
    assert.deepEqual(closed, [tab.id]);
});

test('首次前台判定必须读取最新编辑状态和当前会话，浮窗始终不抢焦点', () => {
    const {controller: ctl, ui} = windowHarness();
    assert.equal(ctl.browserShouldAutoShow('normal'), true);
    ui.file = true;
    assert.equal(ctl.browserShouldAutoShow('normal'), false);
    ui.collapsed = true;
    assert.equal(ctl.browserShouldAutoShow('normal'), true);
    ui.active = 'other';
    assert.equal(ctl.browserShouldAutoShow('normal'), false);
    ui.floating = true;
    assert.equal(ctl.browserShouldAutoShow('other'), false);
});

test('收起后立即挂出再收起：只允许最后一次探活提交，迟到失败不能关掉新视图', async () => {
    const replies: Array<(state: Record<string, unknown>) => void> = [];
    const h = windowHarness({probe: () => new Promise(resolve => replies.push(resolve))});
    const first = {id: 'old', browser: true, aiSessionId: 's'};
    const ctl = h.controller;
    ctl.stowAIBrowserTab(first);
    assert.ok(ctl.showBrowserTab(first.id));
    await ctl.closeBrowserTabById(first.id);
    replies[0]({});
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.closed, []);
    assert.ok(ctl.showBrowserTab(first.id));
    replies[1]({id: first.id});
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.stowed, []);
    assert.ok(h.docs.has(first.id));
});

test('未能挂出时保留后台归属；回收后即使探活失败也不会重复关闭', async () => {
    let respond!: (state: Record<string, unknown>) => void;
    const h = windowHarness({probe: () => new Promise(resolve => { respond = resolve; }), canMount: () => false});
    const ctl = h.controller;
    ctl.stowAIBrowserTab({id: 'a', browser: true, aiSessionId: 's'});
    assert.equal(ctl.showBrowserTab('a'), null);
    await ctl.releaseBackgroundBrowserForSession('s');
    respond({});
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.closed, ['a']);
});
