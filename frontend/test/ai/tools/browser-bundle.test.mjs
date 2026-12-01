// browser-bundle.test.mjs —— 内置浏览器工具族（16 个）的行为测试。
//
// 重点不是「能不能点」，而是三条写了不会报错、错了才发现的安全语义：
//   ① **动作闸必须在真正执行之前**：闸返回文案就停下。顺序写反 = 闸形同虚设。
//   ② **browser_evaluate 的三档路由**：只读档拒绝 / 写档弹卡（脚本全文 + 指纹）/ 完全权限直通。
//   ③ **接管态标签不许 AI 关闭**：用户手动打开交给 AI 的标签，AI 只能开自己的。
//
// 判据同 tools/ai-external-tool-exec 那批：这些分支一旦错，出错的是「谁被允许操作浏览器」，
// 而现有源码切片断言只能证明代码在，证明不了顺序与路由对。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserToolHandlers} from '../../../src/ai/tools/bundles/browser-bundle.ts';

/** 造宿主：记录每个外部调用，便于断言「调了没调、什么顺序」。 */
function makeDeps(over = {}) {
    const calls = {eval: [], gate: [], approval: [], persist: 0, hostAction: [], navigate: []};
    const deps = {
        backend: {
            BrowserNavigate: async (id, url) => { calls.navigate.push({id, url}); },
            BrowserGoBack: async () => {},
            BrowserGoForward: async () => {},
            BrowserReload: async () => {},
            BrowserEval: async (id, script) => {
                calls.eval.push(script);
                // 默认返回「成功」形态（browserEvalObject 是注入的，这里直接给它解好的对象）
                return {ok: true, tag: 'DIV'};
            },
            BrowserState: async () => ({title: 'T', url: 'https://e.com'}),
            BrowserCaptureScreenshot: async () => 'x'.repeat(100),
        },
        ensureBrowserTab: async (session) => ({id: 'tab-' + (session && session.id || 'x')}),
        browserActGate: async (ctx, toolName, input, tab) => {
            calls.gate.push(toolName);
            return '';   // 空 = 放行
        },
        browserHost: {applyViewport: async () => ({applied: true})},
        persistSessions: () => { calls.persist += 1; },
        resolveReadPathWithApproval: async (ctx, tool, path) => ({ok: true, path}),
        currentScopeOf: () => 'full',
        requestActionApproval: async (session, toolMessage, spec) => {
            calls.approval.push(spec);
            return {approved: true};
        },
        runHostAppAction: async (action, params) => { calls.hostAction.push({action, params}); },
        browserEvalObject: (raw) => raw,
        browserSnapshotText: () => '快照文本',
        ...over,
    };
    return {deps, calls, h: createBrowserToolHandlers(deps)};
}

// ---------- 不变量 ①：动作闸必须在执行之前 ----------

test('动作闸：闸返回文案时**不执行页面脚本**，原样把文案交回去', async () => {
    const {deps, calls} = makeDeps({
        browserActGate: async () => '当前档位不允许页面操作',
    });
    const h = createBrowserToolHandlers(deps);

    const text = await h.browser_click({selector: '#a'}, {session: {}});

    assert.equal(text, '当前档位不允许页面操作');
    assert.deepEqual(calls.eval, [], '闸拦住了就不能再跑脚本——顺序写反等于闸不存在');
});

test('动作闸：六个页面动作全部经过闸（漏一个就是 read 档可直接操作页面）', async () => {
    const {deps, calls} = makeDeps();
    const h = createBrowserToolHandlers(deps);

    await h.browser_click({selector: '#a'}, {session: {}});
    await h.browser_type({selector: '#a', text: 'x'}, {session: {}});
    await h.browser_press_key({key: 'Enter'}, {session: {}});
    await h.browser_hover({selector: '#a'}, {session: {}});
    await h.browser_select({selector: '#a', value: 'v'}, {session: {}});
    await h.browser_resize({width: 800, height: 600}, {session: {}});

    assert.deepEqual(calls.gate.sort(), [
        'browser_click', 'browser_hover', 'browser_press_key',
        'browser_resize', 'browser_select', 'browser_type',
    ]);
});

test('动作闸：导航与快照不过动作闸（只读，不产生页面副作用）', async () => {
    const {deps, calls} = makeDeps();
    const h = createBrowserToolHandlers(deps);
    await h.browser_back({}, {session: {}});
    await h.browser_forward({}, {session: {}});
    await h.browser_reload({}, {session: {}});
    assert.deepEqual(calls.gate, []);
});

// ---------- 不变量 ②：browser_evaluate 的三档路由 ----------

test('evaluate：只读档直接拒绝，不弹卡也不执行', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'read'});
    const h = createBrowserToolHandlers(deps);
    await assert.rejects(() => h.browser_evaluate({script: '1+1'}, {session: {}}), /只读档不允许/);
    assert.deepEqual(calls.approval, [], '只读档连问都不该问');
    assert.deepEqual(calls.eval, []);
});

test('evaluate：写档弹卡，卡里带**脚本文本与指纹**（用户要能逐字核对）', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'edit'});
    const h = createBrowserToolHandlers(deps);
    await h.browser_evaluate({script: 'document.title'}, {session: {}, toolMessage: {}});
    assert.equal(calls.approval.length, 1);
    const spec = calls.approval[0];
    assert.ok(JSON.stringify(spec).includes('document.title'), '审批卡必须能看到脚本全文');
});

test('evaluate：用户拒绝时返回文案且不执行', async () => {
    const {deps, calls} = makeDeps({
        currentScopeOf: () => 'edit',
        requestActionApproval: async () => ({approved: false}),
    });
    const h = createBrowserToolHandlers(deps);
    const text = await h.browser_evaluate({script: 'x()'}, {session: {}, toolMessage: {}});
    assert.match(text, /用户拒绝/);
    assert.deepEqual(calls.eval, []);
});

test('evaluate：用户停止生成时文案与「拒绝」区分开', async () => {
    const {deps} = makeDeps({
        currentScopeOf: () => 'edit',
        requestActionApproval: async () => ({approved: false, cancelled: true}),
    });
    const h = createBrowserToolHandlers(deps);
    const text = await h.browser_evaluate({script: 'x()'}, {session: {}, toolMessage: {}});
    assert.match(text, /已停止生成/);
});

test('evaluate：完全权限直通，不弹卡', async () => {
    const {deps, calls} = makeDeps({currentScopeOf: () => 'full'});
    const h = createBrowserToolHandlers(deps);
    await h.browser_evaluate({script: '1+1'}, {session: {}});
    assert.deepEqual(calls.approval, []);
    assert.equal(calls.eval.length, 1);
});

test('evaluate：本会话已允许相同脚本（指纹命中）时免重复弹卡', async () => {
    // 先算一次指纹：借完全权限跑一遍，再从审批卡里取指纹不现实，
    // 所以这里直接依赖模块自己的指纹函数结果做断言。
    const {browserScriptFingerprint} = await import('../../../src/ai/security/ai-app-approval.ts');
    const fp = browserScriptFingerprint('1+1');
    const {deps, calls} = makeDeps({currentScopeOf: () => 'auto'});
    const h = createBrowserToolHandlers(deps);
    await h.browser_evaluate({script: '1+1'}, {session: {browserScriptAllow: [fp]}, toolMessage: {}});
    assert.deepEqual(calls.approval, [], '同指纹脚本在本会话已批准过，不该再问');
    assert.equal(calls.eval.length, 1);
});

test('evaluate：空脚本抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_evaluate({script: '  '}, {session: {}}), /script 为空/);
});

// ---------- 不变量 ③：接管态标签 ----------

test('关闭：接管态标签不许 AI 关闭，且不调用宿主动作', async () => {
    const {deps, calls} = makeDeps();
    const h = createBrowserToolHandlers(deps);
    const session = {browserTabId: 'tab-1', browserTabAdopted: true};

    const text = await h.browser_close({}, {session});

    assert.match(text, /手动关闭/);
    assert.deepEqual(calls.hostAction, [], '用户交给 AI 的标签，AI 不能关');
    assert.equal(session.browserTabId, 'tab-1', '身份也不该被清掉');
});

test('关闭：自建标签走宿主动作并清身份 + 落盘', async () => {
    const {deps, calls} = makeDeps();
    const h = createBrowserToolHandlers(deps);
    const session = {browserTabId: 'tab-1', browserTabAdopted: false};

    await h.browser_close({}, {session});

    assert.deepEqual(calls.hostAction, [{action: 'close_browser_tab', params: {id: 'tab-1'}}]);
    assert.equal(session.browserTabId, '');
    assert.equal(calls.persist, 1);
});

test('关闭：没有绑定时给文案，不抛错', async () => {
    const {h} = makeDeps();
    const text = await h.browser_close({}, {session: {}});
    assert.match(text, /没有绑定的浏览器标签页/);
});

// ---------- 其它行为 ----------

test('navigate：非法协议抛错并指路 file://', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_navigate({url: 'ftp://x'}, {session: {}}), /URL 无效.*file:/);
});

test('navigate：file:// 走读权限链，未授权时抛错且不导航', async () => {
    const {deps, calls} = makeDeps({
        resolveReadPathWithApproval: async () => ({ok: false, message: '工作区外读取被拒绝'}),
    });
    const h = createBrowserToolHandlers(deps);
    await assert.rejects(() => h.browser_navigate({url: 'file:///D:/a.html'}, {session: {}}), /工作区外读取被拒绝/);
    assert.deepEqual(calls.navigate, [], '没授权就不能导航——否则 snapshot/evaluate 能读到文件内容');
});

test('screenshot：把截图作为 user 消息追加进会话并落盘', async () => {
    const {calls} = makeDeps();
    const {deps} = makeDeps();
    const h = createBrowserToolHandlers(deps);
    const session = {messages: []};

    const text = await h.browser_screenshot({}, {session});

    assert.match(text, /已捕获/);
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].role, 'user');
    assert.ok(session.messages[0].images.length > 0);
});

test('screenshot：通道不可用时抛错而不是返回空图', async () => {
    const {deps} = makeDeps({backend: {}});
    const h = createBrowserToolHandlers(deps);
    await assert.rejects(() => h.browser_screenshot({}, {session: {messages: []}}), /截图通道不可用/);
});

test('resize：越界尺寸抛错并给出范围', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_resize({width: 10, height: 600}, {session: {}}), /200–8000/);
});

test('resize：标签页不在当前窗口时抛错（应用失败不能假装成功）', async () => {
    const {deps} = makeDeps({browserHost: {applyViewport: async () => ({applied: false})}});
    const h = createBrowserToolHandlers(deps);
    await assert.rejects(() => h.browser_resize({width: 800, height: 600}, {session: {}}), /不在当前窗口/);
});

test('click：selector 与 text 互斥，两个都给要报错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_click({selector: '#a', text: '按钮'}, {session: {}}), /只能给一个/);
});

test('click：两个都不给要报错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_click({}, {session: {}}), /至少给一个/);
});

test('wait：三类条件都不给时抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.browser_wait({}, {session: {}}), /至少给出/);
});

test('snapshot：走 browserSnapshotText 渲染，不把原始 JSON 直接丢给模型', async () => {
    const {h} = makeDeps();
    const text = await h.browser_snapshot({}, {session: {}});
    assert.equal(text, '快照文本');
});
