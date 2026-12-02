// app-bundle：app_control（T5 从 executeToolInner 的 case 抽出，单块最大）。
// 判定顺序即策略：总开关 → 计划模式白名单 → 只读直通 → 执行。这里逐段钉住顺序与语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppControlToolHandlers} from '../../../src/ai/tools/bundles/app-bundle.ts';

// 依赖倒置后 deps 是嵌套端口（host / reports / permissions / mcpConfig / images）。
// 测试仍按搬家前的平铺键书写，这里统一翻译，避免逐处改调用点。
function make(opts) {
    const o = opts || {};
    const log = {ran: [], queued: [], persisted: 0};
    const handlers = createAppControlToolHandlers({
        appControlOn: () => o.on !== false,
        host: {
            run: async (action, params) => {
                log.ran.push({action, params});
                return o.result === undefined ? 'OK' : o.result;
            },
            names: () => ['click', 'get_state'],
        },
        reports: {
            insight: {
                sessionStatsText: async () => 'STATS',
                usageStatsText: async () => 'USAGE',
                requestCompactAction: async () => 'COMPACT',
            },
            health: {healthText: async () => 'HEALTH'},
            permissions: {permissionsText: () => 'PERMS'},
        },
        permissions: {
            projectRules: async () => [{id: 'r1'}],
            scopeOf: () => 'edit',
            requestAction: async () => ({approved: true}),
            readPath: async () => (o.readDenied ? {ok: false, message: '越界'} : {ok: true}),
        },
        mcpConfig: {
            actions: ['get_mcp_servers'],
            run: async () => 'MCP',
        },
        requestDesktopControl: async () => 'DESKTOP-ASKED',
        persistSessions: () => { log.persisted += 1; },
        entryOf: () => (o.noImageInput ? {modalities: {image: false}} : {modalities: {image: true}}),
        images: {
            limits: () => ({maxImagesPerMessage: 3, maxNormalizedDimension: 100, maxImagePixels: 1e6, maxImageDimension: 2000}),
            maxBase64: 1000,
            // 真实 aiNormalizeImage 会校验 mime 白名单与 data：桩必须给出完整载荷（搬家前
            // 测试用的是 aiNormalizeImage 的平铺桩，依赖倒置后它是 import 的单例，不再可替）。
            preparePayload: async () => ({mime: 'image/png', data: 'AAA'}),
            queueToSession: (session, msg) => log.queued.push(msg),
        },
        resolveSessionBrowserTabId: () => 't-new',
        resolveBrowserTabAdoption: () => false,
    });
    return {handlers, log};
}
const actx = (extra) => Object.assign({session: {id: 's1', messages: []}, toolMessage: {}}, extra || {});

test('总开关关闭 / 缺 action 直接拒绝', async () => {
    await assert.rejects(() => make({on: false}).handlers.app_control({action: 'click'}, actx()), /应用操作已被禁用/);
    await assert.rejects(() => make({}).handlers.app_control({}, actx()), /action 为空/);
});

test('计划模式白名单：便签写 / 点击 / 设置写 / 旧别名一律拦', async () => {
    const {handlers, log} = make({});
    const ctx = actx({session: {id: 's1', planMode: true, messages: []}});
    for (const action of ['add_memo', 'click', 'set_setting_row', 'add_pre_command', 'request_desktop_control']) {
        await assert.rejects(() => handlers.app_control({action}, ctx), /计划模式下禁止|计划模式下禁止写快捷便签/, action + ' 应被拦');
    }
    assert.equal(log.ran.length, 0, '被拦的动作一个都不该执行');
    // 只读动作不受计划模式限制
    assert.equal(await handlers.app_control({action: 'get_state'}, ctx), 'OK');
});

test('只读动作走各自模块，不经过宿主动作桥', async () => {
    const {handlers, log} = make({});
    assert.equal(await handlers.app_control({action: 'get_session_stats'}, actx()), 'STATS');
    assert.equal(await handlers.app_control({action: 'get_health'}, actx()), 'HEALTH');
    assert.equal(await handlers.app_control({action: 'get_permissions'}, actx()), 'PERMS');
    assert.equal(await handlers.app_control({action: 'request_desktop_control'}, actx()), 'DESKTOP-ASKED');
    assert.equal(log.ran.length, 0, '只读动作不该进宿主动作桥');
});

test('open_browser_tab 的 file:// 走读权限链；被拒就不执行', async () => {
    const ok = make({});
    await ok.handlers.app_control({action: 'open_browser_tab', params: {url: 'file:///D:/dir/page.html'}}, actx());
    assert.equal(ok.log.ran[0].params.url, 'file:///D:/dir/page.html');

    const denied = make({readDenied: true});
    await assert.rejects(() => denied.handlers.app_control({action: 'open_browser_tab', params: {url: 'file:///D:/dir/page.html'}}, actx()), /越界/);
    assert.equal(denied.log.ran.length, 0, '读权限被拒时不能打开');

    // 非法 file:// 在进读权限链之前就被挡下（真实 normalizeFileUrlTarget 要求绝对路径）
    const bad = make({});
    await assert.rejects(() => bad.handlers.app_control({action: 'open_browser_tab', params: {url: 'file:///etc/x'}}, actx()), /绝对路径/);
    assert.equal(bad.log.ran.length, 0);
});

test('接管态的标签禁止 AI 关闭（注入 protectedId）', async () => {
    const {handlers, log} = make({});
    const ctx = actx({session: {id: 's1', browserTabAdopted: true, browserTabId: 'tab-9', messages: []}});
    await handlers.app_control({action: 'close_browser_tab', params: {}}, ctx);
    assert.equal(log.ran[0].params.protectedId, 'tab-9');
});

test('宿主抛错时把可用动作列进提示（模型才知道下一步）', async () => {
    const bad = createAppControlToolHandlers({
        appControlOn: () => true,
        host: {
            run: async () => { throw new Error('未知动作'); },
            names: () => ['click', 'get_state'],
        },
        reports: {insight: {}, health: {}, permissions: {}},
        permissions: {
            projectRules: async () => [],
            scopeOf: () => 'edit',
            requestAction: async () => ({}),
            readPath: async () => ({ok: true}),
        },
        mcpConfig: {actions: [], run: async () => ''},
        requestDesktopControl: async () => '',
        persistSessions: () => {},
        entryOf: () => ({}),
        images: {
            limits: () => ({maxImagesPerMessage: 1}),
            maxBase64: 1,
            preparePayload: async () => ({}),
            queueToSession: () => {},
        },
    });
    assert.ok(bad);
    await assert.rejects(() => bad.app_control({action: 'nope'}, actx()), /未知动作（可用动作：click, get_state）/);
});

test('screenshot：把 base64 转成图片消息推入会话并落盘', async () => {
    const {handlers, log} = make({result: {image: 'BASE64', mime: 'image/png', name: 'shot'}});
    const ctx = actx();
    const out = await handlers.app_control({action: 'screenshot'}, ctx);
    assert.match(out, /截图已捕获/);
    assert.equal(ctx.session.messages.length, 1);
    assert.deepEqual(ctx.session.messages[0].images[0].mime, 'image/png');
    assert.equal(log.persisted, 1);
});

test('get_memo：贴图入队、data URL 不进工具结果、读不出的要有文本提示', async () => {
    const {handlers, log} = make({
        result: {scope: 'ws', text: '便签正文', images: [{rel: 'a.png', dataUrl: 'data:image/png;base64,AAA'}], missingImages: ['b.png']},
    });
    const out = await handlers.app_control({action: 'get_memo'}, actx());
    assert.equal(log.queued.length, 1, '贴图要排到轮末再入队');
    assert.equal(/data:image/.test(out), false, '工具结果里绝不能带 data URL');
    assert.equal(JSON.parse(out).attachedImages, 1);
    assert.match(JSON.parse(out).imageNote, /贴图 b\.png 无法读取/);
});

test('get_memo：模型不支持图像输入时如实说明，不入队', async () => {
    const {handlers, log} = make({
        noImageInput: true,
        result: {scope: 'ws', text: 't', images: [{rel: 'a.png', dataUrl: 'data:image/png;base64,AAA'}]},
    });
    const out = JSON.parse(await handlers.app_control({action: 'get_memo'}, actx()));
    assert.equal(log.queued.length, 0);
    assert.match(out.imageNote, /当前模型未启用图像输入/);
});
