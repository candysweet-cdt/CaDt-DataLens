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
    const body = sliceTop(src('main.ts'), 'function stowAIBrowserTab(doc: any): boolean {');
    assert.match(body, /backgroundBrowserSessions\.set\(/, '不重新登记，会话改绑时就回收不到这个实例');
    assert.match(body, /BrowserState/, '实例可能已不存在（打开失败回滚），必须先探活');
    assert.match(body, /BrowserStow/, '必须让控件离屏停靠，否则原生窗口会一直压在内容区原位');
    assert.match(body, /BrowserClose/, '探活失败时要按真关收尾，别留下死登记');
});

test('终端胶囊关闭回报 stowed，HUD 据它决定是否清会话绑定', () => {
    const main = src('main.ts');
    assert.match(sliceTop(main, 'async function closeBrowserTabById(tabId: any) {'), /stowed/,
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
