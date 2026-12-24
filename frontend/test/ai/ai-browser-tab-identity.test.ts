// ai-browser-tab-identity.test.ts —— app_control 浏览器标签动作与 browser_* 工具
// 共享会话标签页身份的接线护栏（高频 bug）。
//
// 根因：AI 用 app_control open_browser_tab 打开网页（新建标签页，但不写 session.browserTabId），
// 随后 browser_screenshot 走 ensureBrowserTab 看不到 id，又开一个 about:blank「新标签页」并截到白图。
// 这些接线依赖真实 DOM / Wails 后端，只能在源码层面锁住（同 ai-tool-wiring 惯例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
// T5 起 app_control 执行体在 tools/bundles/app-bundle.ts，合并取源
const panel = stripTypes(read('../../src/ai/ai-panel.ts')) + read('../../src/ai/tools/bundles/app-bundle.ts');
const browserTools = read('../../src/ai/tools/ai-browser-tools.ts');

test('ai-panel 从 ai-browser-tools 导入 resolveSessionBrowserTabId', () => {
    // B19：import 随实现走。app_control 执行体早已搬到 tools/bundles/app-bundle.ts（见第 12 行），
    // 它从 '../ai-browser-tools.ts' 导入；原先只认 ai-panel.ts 的 './tools/...' 写法，
    // 等长尾批把这两行 import 从主文件清掉后就误报了。断言的是「这个纯函数被导入并使用」，
    // 不是「import 必须写在主文件里」——所以相对路径两种形态都接受。
    assert.match(panel, /import\s*\{[\s\S]*?resolveSessionBrowserTabId[\s\S]*?\}\s*from\s*['"](?:\.\/tools\/|\.\.\/)ai-browser-tools\.ts['"]/);
});

test('app_control 分支在 open/adopt/close 后同步会话标签页身份与接管态', () => {
    // 必须调用 resolveSessionBrowserTabId，并把结果写回 ctx.session.browserTabId
    assert.match(panel, /resolveSessionBrowserTabId\(action,\s*params,\s*result,\s*ctx\.session\.browserTabId\)/);
    assert.match(panel, /ctx\.session\.browserTabId\s*=\s*nextId/);
    // 接管态同步：调 resolveBrowserTabAdoption 并写回 session.browserTabAdopted
    assert.match(panel, /resolveBrowserTabAdoption\(action,\s*result,\s*ctx\.session\.browserTabAdopted\)/);
    assert.match(panel, /ctx\.session\.browserTabAdopted\s*=\s*nextAdopted/);
    // 持久化标记同步：调 resolveBrowserTabPersist 并写回 session.browserTabPersist
    assert.match(panel, /resolveBrowserTabPersist\(action,\s*params,\s*result,\s*ctx\.session\.browserTabPersist\)/);
    assert.match(panel, /ctx\.session\.browserTabPersist\s*=\s*nextPersist/);
    // 且只在身份 / 接管态 / 持久化标记变化时落盘，避免每轮无谓写盘
    assert.match(panel, /if\s*\(nextId\s*!==\s*ctx\.session\.browserTabId[\s\S]{0,420}persistSessions\(\)/);
});

test('同步接线覆盖 open / adopt / close 三个动作', () => {
    const block = panel.slice(panel.indexOf("action === 'open_browser_tab' || action === 'adopt_browser_tab'"));
    assert.ok(block.length > 0, '找不到三动作同步分支');
    assert.ok(block.slice(0, 160).includes("action === 'close_browser_tab'"));
});

test('ai-panel 从 ai-browser-tools 导入 resolveBrowserTabAdoption', () => {
    // 同上：import 随实现走，两种相对路径都接受。
    assert.match(panel, /import\s*\{[\s\S]*?resolveBrowserTabAdoption[\s\S]*?\}\s*from\s*['"](?:\.\/tools\/|\.\.\/)ai-browser-tools\.ts['"]/);
});

test('resolveSessionBrowserTabId / resolveBrowserTabAdoption 落在纯函数层而非面板内联', () => {
    for (const name of ['resolveSessionBrowserTabId', 'resolveBrowserTabAdoption']) {
        assert.match(browserTools, new RegExp('export function ' + name + '\\('));
        // 纯函数层不碰 session / persist 等运行时状态（截到下一个 export function 为止）
        const start = browserTools.indexOf('export function ' + name);
        const rest = browserTools.slice(start + 1);
        const next = rest.indexOf('export function ');
        const fnBody = next >= 0 ? rest.slice(0, next) : rest;
        assert.ok(!/\bpersistSessions\b|\bctx\./.test(fnBody), name + ' 不该碰运行时状态');
    }
});
