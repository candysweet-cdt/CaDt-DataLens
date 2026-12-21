// window-component-style-render.test.ts —— 公共组件的「真实渲染」回归守卫。
//
// 静态扫描（window-component-style.test.ts）能证明「窗口引了组件族文件」，
// 但证明不了「组件在浏览器里真的长成那样」：选择器可能被别的规则盖掉、
// 变量没定义会静默落到浏览器默认值、:where() 的零特异性可能整条失效。
// 这条用真实 Chromium（test/_helpers/ui-browser.ts）造出真正的组件，
// 读 getComputedStyle 逐项比对——主窗口与独立窗口用同一套断言，
// 两边的观感必须一致。
//
// 覆盖：普通 / 主 / 危险按钮、输入框、复选框、模态外壳、操作菜单；
// 深色与浅色两套主题各跑一遍；并留一条负向对照证明守卫真的能抓到回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const read = (file: string) => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8');

// 公共组件族（主窗口与独立窗口共用的同一份）
const COMPONENTS = [
    'styles/components/buttons.css',
    'styles/components/inputs.css',
    'styles/components/select.css',
    'styles/components/dialogs.css',
    'styles/components/overlays.css',
    'styles/components/feedback.css',
];
const BASE = ['styles/base.css', 'styles/tokens.css'];

// 主窗口的样式面：组件族 + 主窗业务 CSS
const mainCss = [
    ...BASE, ...COMPONENTS,
    'styles/app.css', 'styles/settings.css', 'styles/overlay.css', 'styles/theme-light.css',
].map(read).join('\n');

// 独立便签窗的样式面：组件族 + 自己的窗口 CSS（不含任何主窗业务 CSS）
const memoCss = [
    ...BASE, ...COMPONENTS,
    'styles/windows/aux-window.css', 'styles/windows/memo-view.css', 'styles/windows/memo.css',
].map(read).join('\n');

// 负向对照：独立窗漏引组件族（就是这次回归的形态）——组件必须退回浏览器默认外观
const brokenCss = [
    ...BASE,
    'styles/windows/aux-window.css', 'styles/windows/memo-view.css', 'styles/windows/memo.css',
].map(read).join('\n');

const PROBE_MODULE = './test/_helpers/component-style-probe.ts';

test('主窗口：公共组件的计算样式符合令牌口径（深浅两套主题）', t => {
    inBrowser(t, [PROBE_MODULE], async (api, check) => {
        api.probeComponentStyles(check);
    }, mainCss);
});

test('独立便签窗：同一套组件的计算样式与主窗口一致', t => {
    inBrowser(t, [PROBE_MODULE], async (api, check) => {
        api.probeComponentStyles(check);
    }, memoCss);
});

test('负向对照：漏引组件族时按钮退回浏览器默认外观（证明上面两条真的在守）', t => {
    inBrowser(t, [PROBE_MODULE], async (api, check) => {
        api.probeMissingComponentStyles(check);
    }, brokenCss);
});

test('组件交互变体与状态：禁用 / sm / active / 图标钮 / 分段 / 开关 / 步进 / 滑杆 / 下拉 / 空状态 / 进度 / 徽标（深浅两套主题）', t => {
    inBrowser(t, [PROBE_MODULE], async (api, check) => {
        api.probeComponentVariants(check);
    }, mainCss);
});
