// 插件中心（应用页面）迁移守卫（2026-12-11）。
//
// 钉住三件事，都是「迁移后被下一个人改回去」的高风险点：
//   1. 设置对话框里不再有 data-pane="plugins" 的 pane（整段已搬到 #plugin-park）；
//   2. 设置侧栏的插件入口带 data-open-app-page="plugins"，且**不带** data-pane
//      （带上会指向不存在的 pane，设置树 / 设置搜索会收录它，点出一片空白）；
//   3. 挂载器接线：APP_PAGES 有 plugins 项、main.ts 的 appPageMounters 有对应分派、
//      深链入口 requestPluginCenterSegment 仍在。
//
// 为什么用源码断言而不是 DOM 测试：这页依赖 index.html 的静态停靠区与 Wails 绑定，
// 真正的集成只能在应用里跑；能静态钉住的是「接线不许断」。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, '..', '..');
const read = (...p: string[]) => readFileSync(join(frontend, ...p), 'utf8');

test('设置对话框不再有 plugins pane，整段 DOM 停在 #plugin-park', () => {
    const html = read('index.html');
    assert.ok(!/data-pane="plugins"/.test(html),
        '设置页的 plugins pane 又回来了：原「设置 → 插件」整页已迁为应用页面「插件中心」');
    const park = html.match(/<div id="plugin-park"[\s\S]*?<!-- 「外部工具」/);
    assert.ok(park, '#plugin-park 停靠区缺失或结构被改（它必须整段停在 index.html 里，节点身份不能重建）');
    assert.ok(/id="plugin-add"/.test(park[0]), '安装来源按钮不在停靠区里');
    assert.ok(/id="plugin-market-list"/.test(park[0]), '市场列表不在停靠区里');
});

test('设置侧栏的插件入口开标签页，且不带 data-pane', () => {
    const html = read('index.html');
    const btn = html.match(/<button[^>]*data-open-app-page="plugins"[^>]*>/);
    assert.ok(btn, '设置侧栏的插件入口没有改成 data-open-app-page="plugins"');
    assert.ok(!/data-pane=/.test(btn[0]),
        '带了 data-pane 会指向已不存在的 pane：设置树与设置搜索只收录 [data-pane]，点了是白页');
});

test('appPageMounters 有 plugins 分派，注册表有对应项', () => {
    const main = read('src', 'main.ts');
    assert.ok(/['"]plugins['"]\s*:\s*\(root/.test(main), 'main.ts 的 appPageMounters 缺 plugins 分派');
    const pages = read('src', 'core', 'app-pages.ts');
    assert.ok(/id:\s*'plugins'/.test(pages), 'APP_PAGES 缺 plugins 项（侧栏导航与设置搜索都从这张表生成）');
});

test('深链入口与卡片式版式的几条硬结构都还在', () => {
    const html = read('index.html');
    const park = (html.match(/<div id="plugin-park"[\s\S]*?<!-- 「外部工具」/) || [''])[0];
    assert.ok(/id="plugin-action-dock"/.test(park),
        '动作条缺失：它必须停在停靠区里——按钮按 id 在模块加载时绑定，动态建就绑不上了');
    assert.ok(!/plugin-list-box/.test(park),
        '列表外层框又回来了：卡片式列表不该再套一层带边框的容器（两层边框是改版前的形态）');
    assert.ok(/id="plugin-path-mode"/.test(park),
        '目录位置分段容器必须留在停靠区，由通用组件接管');
    assert.ok(!/<select[^>]*id="plugin-/.test(park),
        '插件中心里又出现了 select：目录位置与市场数据源都走通用分段控件');
    const src = read('src', 'settings', 'panes', 'settings-pane-plugins.ts');
    assert.ok(/export function requestPluginCenterSegment/.test(src),
        '深链入口 requestPluginCenterSegment 缺失（openSettings(\'plugins\', preset) 会静默失效）');
    assert.ok(/function pluginCard\(/.test(src),
        '卡片骨架 pluginCard 缺失：已安装与市场两个列表必须共用一处组装，否则迟早改一处忘一处');
    assert.ok(/function syncCenterCrumb\(/.test(src),
        '插件设置面板必须走二级页 + 面包屑（塞回标签栏会被插件名撑爆）');
});
