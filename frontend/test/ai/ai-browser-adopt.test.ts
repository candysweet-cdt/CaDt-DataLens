// ai-browser-adopt.test.ts —— AI 接管用户浏览器标签页（adopt_browser_tab）的接线护栏。
//
// 这个动作跨三份清单（技能表 / APP_ACTIONS / runAppAction switch）+ 审批链 + 会话状态 +
// 关闭守卫，依赖真实 DOM / Wails 后端，只能在源码层面锁住（同 ai-tool-wiring / 标签身份护栏惯例）。
// 纯函数行为在 test/ai/tools/ai-browser-tools.test.ts 里测。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildActionApprovalSpec} from '../../src/core/action-approval-spec.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const main = read('../../src/main.ts');
// appAction* 已拆到 shell/app-action-context.ts（超线治理第 3 批）
const appAction = read('../../src/shell/actions/app-action-context.ts');
// T5 起 app_control 执行体在 tools/bundles/app-bundle.ts，合并取源
const panel = stripTypes(read('../../src/ai/ai-panel.ts')) + read('../../src/ai/tools/bundles/app-bundle.ts');
// 浏览器工具族执行体（AP-15c）：browser_close 等分支的接线断言读这里
const browserBundle = read('../../src/ai/tools/bundles/browser-bundle.ts');
// 浏览器宿主能力（AP-16b）：闸、标签页生命周期、快照文本
const browserHost = read('../../src/ai/tools/ai-browser-host.ts');
// 技能表文案已迁 app-action-catalog.ts（tool-action-registry P2），清单断言跟过去。
const constants = read('../../src/ai/core/app-action-catalog.ts');
const store = read('../../src/ai/session/ai-session-store.ts');
// 浏览器标签/便签动作执行体已迁 shell/app-action-browser-memo.ts（MB7d）
const appBrowserMemo = read('../../src/shell/actions/app-action-browser-memo.ts');

test('三处清单都登记了 adopt_browser_tab', () => {
    assert.ok(constants.includes("name: 'adopt_browser_tab'"), '技能表要下发动作，模型才知道能用');
    // APP_ACTIONS 已迁 shell/app-action-context.ts（tool-action-registry P2），登记断言跟过去
    assert.ok(/'open_browser_tab', 'close_browser_tab', 'adopt_browser_tab'/.test(appAction),
        'APP_ACTIONS 要登记（shell/app-action-context.ts）');
    assert.ok(appBrowserMemo.includes('adopt_browser_tab: async (p, ctx) =>'), 'runAppAction 要有执行分支');
});

test('adopt case 全档弹高危审批卡，无审批通道时拒绝', () => {
    const start = appBrowserMemo.indexOf('adopt_browser_tab: async (p, ctx) =>');
    const end = appBrowserMemo.indexOf('close_browser_tab: (p, ctx) =>', start);
    const body = appBrowserMemo.slice(start, end);
    assert.ok(body.includes("typeof ctx.requestActionApproval !== 'function'"), '没有审批通道必须确定性拒绝');
    // 审批文案与风险在注册表里（P 第 2 步），case 只传 vars
    assert.ok(body.includes("buildActionApprovalSpec('adopt_browser_tab'"), '审批规格要经注册表构造');
    assert.ok(body.includes('adopted: true'), '批准后回执');
    assert.ok(body.includes('adopted: false'), '拒绝后回执');

    const spec = buildActionApprovalSpec('adopt_browser_tab', {url: 'https://x.test/', name: 'OA', id: 'b1', reason: 'r'});
    assert.equal(spec.action, 'adopt_browser_tab', '审批规格动作名');
    assert.equal(spec.risk, 'high', '必须高危卡（全档必弹）');
    // spec.warnings 的静态类型是 unknown（规格是 duck-typed 结构）→ 断言处收窄成字符串数组
    assert.ok((spec.warnings as string[]).some((w) => w.includes('登录态')), '警告要说明读取的是用户已登录页面');
});

test('close_browser_tab 有 protectedId 守卫，且在关闭之前', () => {
    const start = appBrowserMemo.indexOf('close_browser_tab: (p, ctx) => {');
    const body = appBrowserMemo.slice(start, start + 700);
    assert.ok(body.includes('protectedDoc'), '按 protectedId 找到接管标签');
    assert.ok(body.includes('AI 不能关闭'), '明确拒绝文案');
    assert.ok(body.indexOf('protectedDoc') < body.indexOf('closeDocNow(target'), '守卫必须在关闭之前');
});

test('browser_close 工具拦截接管态标签，且在关闭调用之前', () => {
    // 执行体已随 AP-15c 迁到 tools/bundles/browser-bundle.ts：断言关心的是
    // 「拦截在不在、顺序对不对」，不关心它写在哪个文件，所以按新位置读。
    const start = browserBundle.indexOf('browser_close: async (');
    assert.ok(start >= 0, '找不到 browser_close 的 handler');
    const body = browserBundle.slice(start, start + 800);
    assert.ok(body.includes('ctx.session.browserTabAdopted'), '检查接管态');
    assert.ok(body.includes('请手动关闭'), '拒绝文案');
    assert.ok(body.indexOf('ctx.session.browserTabAdopted') < body.indexOf("runHostAppAction('close_browser_tab'"), '拦截在关闭调用之前');
});

test('app_control 给 close_browser_tab 注入 protectedId', () => {
    assert.ok(/action === 'close_browser_tab' && ctx && ctx\.session && ctx\.session\.browserTabAdopted/.test(panel));
    assert.ok(/params\.protectedId = ctx\.session\.browserTabId/.test(panel));
});

test('计划模式拦截 adopt_browser_tab', () => {
    const anchor = panel.indexOf('// 接管用户浏览器标签是会话能力变更');
    assert.ok(anchor > 0, '找不到计划模式拦截注释');
    assert.ok(panel.slice(anchor, anchor + 200).includes("'adopt_browser_tab'"));
});

test('接管态随会话持久化：加载归一 + 落盘归一', () => {
    // N2 起 normalizeSession 在 session/ai-session-normalize.ts
    assert.ok(readFileSync(new URL('../../src/ai/session/ai-session-normalize.ts', import.meta.url), 'utf8')
        .includes('browserTabAdopted: raw.browserTabAdopted === true'));
    assert.ok(/browserTabAdopted: \(session && session\.browserTabAdopted\) === true/.test(store));
});

test('ensureBrowserTab 惰性重建时清除接管态', () => {
    // 实现已随 AP-16b 迁到 tools/ai-browser-host.ts：断言关心「重建后清接管态在不在」。
    // 绑定与接管态需要在状态读取后重新校验；按函数终点定位，避免依赖字符数。
    const start = browserHost.indexOf('async function ensureBrowserTab(');
    assert.ok(start > 0, '找不到 ensureBrowserTab');
    const end=browserHost.indexOf('return {browserActGate,',start);
    assert.ok(end>start);
    const body=browserHost.slice(start,end);
    assert.ok(body.includes('session.browserTabAdopted = false'));
    assert.ok(body.includes('session.browserTabId!==boundId'));
});

test('get_state 的浏览器标签暴露精确定位字段', () => {
    const start = appAction.indexOf('function appActionDocInfo(doc: any)');
    assert.ok(start > 0, '找不到 appActionDocInfo');
    const body = appAction.slice(start, start + 1200);
    assert.ok(/info(?:\s+as\s+any)?\)?\.browserUrl/.test(body), '暴露 URL 供定位');
    assert.ok(/info(?:\s+as\s+any)?\)?\.browserTabId/.test(body), '暴露 id 供精确定位');
});

test('浏览器标签定位辅助存在且四选一', () => {
    const start = appAction.indexOf('function appActionFindBrowserDoc(ref: any)');
    assert.ok(start > 0, '找不到定位辅助函数');
    const body = appAction.slice(start, start + 900);
    for (const key of ['r.id', 'r.name', 'r.url', 'r.index']) {
        assert.ok(body.includes(key), '定位辅助要支持 ' + key);
    }
    assert.ok(body.includes('matches.length > 1'), '多命中要报错，不随便选一个');
});
