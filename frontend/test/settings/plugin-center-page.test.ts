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
    const main = read('src', 'main.ts') + read('src', 'shell', 'app-pages-host.ts');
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
    // 2026-12-12：「授权与下发」从设置 pane 并入「插件配置」段，DOM 必须同样停在停靠区
    assert.ok(/id="ai-plugin-tools-list"/.test(park),
        '授权列表不在停靠区里：整卡按 id 绑定与渲染，搬到页面骨架里重建就会失去监听');
    const src = read('src', 'settings', 'panes', 'settings-pane-plugins.ts');
    assert.ok(/export function requestPluginCenterSegment/.test(src),
        '深链入口 requestPluginCenterSegment 缺失（openSettings(\'plugins\', preset) 会静默失效）');
    assert.ok(/function pluginCard\(/.test(src),
        '卡片骨架 pluginCard 缺失：市场列表仍用它（已安装列表改成了摘要行 installedRow）');
    assert.ok(/function syncCenterCrumb\(/.test(src),
        '插件设置面板必须走二级页 + 面包屑（塞回标签栏会被插件名撑爆）');
});

test('已安装列表：一行摘要 + 点行开详情弹层', () => {
    const src = read('src', 'settings', 'panes', 'settings-pane-plugins.ts');
    const html = read('index.html');
    // 容器：行间距比卡片更紧（plugin-rows），市场列表仍是卡片
    assert.ok(/class="plugin-list plugin-rows" id="plugin-list"/.test(html),
        '已安装列表容器缺 plugin-rows（行间距与卡片列表不同）');
    // 行：整行可点开详情，开关与 ⋯ 拦冒泡（否则点开关会顺手弹出弹层）
    const rowAt = src.indexOf('function installedRow(');
    assert.ok(rowAt > 0, 'installedRow 缺失：已安装列表必须是一行摘要，不是整张卡片');
    const rowBody = src.slice(rowAt, src.indexOf('\n}', rowAt));
    assert.ok(/openPluginDetail\(p\)/.test(rowBody), '行点击必须打开详情弹层');
    assert.ok(/stopPropagation\(\)/.test(rowBody), '开关与 ⋯ 必须拦掉冒泡，不能触发开详情');
    assert.ok(/role', 'button'|setAttribute\('role'/.test(rowBody), '行是点击面，必须有 button 语义');
    // 详情：居中弹层经 modal-shell（createModal）生成，不再用右侧抽屉 / 挂 apppage-pane
    const detailAt = src.indexOf('function openPluginDetail(');
    assert.ok(detailAt > 0, 'openPluginDetail 缺失');
    const detailBody = src.slice(detailAt, src.indexOf('\n}\n', detailAt));
    assert.ok(/createModal\(/.test(detailBody), '详情必须走 core/ui/modal-shell 的 createModal，不自建浮层');
    assert.ok(/'plugin-detail-modal'/.test(detailBody), '弹层卡片缺 plugin-detail-modal 类（尺寸 / 三段式样式挂在它下面）');
    assert.ok(/mask:\s*'auto'/.test(detailBody), '弹层必须经外壳带遮罩（mask: auto）');
    assert.ok(/showClose:\s*false/.test(detailBody), '外壳标题栏已隐藏，关闭钮必须由头部自建（showClose: false）');
    assert.ok(!/detailDrawer\(/.test(detailBody), '详情已改弹层，不应再走 detailDrawer 抽屉');
    assert.ok(!/closest\('\.apppage-pane'\)/.test(detailBody), '弹层由外壳挂到 body，不再挂 apppage-pane');
    assert.ok(/plugin-detail-acts/.test(detailBody) && /pluginDetailBtn\(/.test(detailBody),
        '弹层底部要有动作行（删除 / 工具权限 / 设置）');
    assert.ok(/plugin-detail-foot/.test(detailBody) && /pluginEnableSwitch\(p\)/.test(detailBody),
        '弹层底部要有启用开关（与列表同源）');
    // 列表渲染走行，不再走卡片
    assert.ok(/listEl\.appendChild\(installedRow\(p\)\)/.test(src),
        'renderPluginsPane 仍用卡片渲染已安装列表');
    assert.ok(!/installedCard\(/.test(src), '旧的 installedCard 应已删除（两份实现会各自漂移）');
});

test('信任提示收进页头标题旁（alert 图标 + hover 提示）', () => {
    const src = read('src', 'settings', 'panes', 'settings-pane-plugins.ts');
    assert.ok(!/plugin-trust-notice/.test(read('index.html')),
        '整块警示条已移除（改挂到页头标题旁，不再常驻占位）');
    assert.ok(/tip: \{\s*tone: 'warn'/.test(src),
        'pageHeader 必须带 warn 档 tip（标题右侧的警示三角说明点）');
    const kit = read('src', 'core', 'ui-kit.ts');
    assert.ok(/function headerTip\(/.test(kit) && /btn\.dataset\.tip = String\(tip\.text/.test(kit),
        'ui-kit 的 pageHeader 必须支持 tip：图标按钮 + data-tip（复用全局工具提示，不另建浮层）');
});
