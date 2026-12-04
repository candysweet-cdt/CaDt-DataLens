// ai-cognition-page.test.mjs —— 「认知索引」应用页面的接线守卫。
//
// 背景（用户需求）：开启认知索引（settings.aiCognition）后，「应用页面」出现
// 「认知索引」页，浏览 .cadt/cognition/ 卷；关闭后入口消失。它是 APP_PAGES 第一个
// **条件可见页**（visibleWhen 机制），漏接线都是静默降级：
// · 漏登记 appPageMounters → 标签页只显示「界面尚未就绪」且不自愈；
// · 入口调用点漏传 settings → visibleWhen 过滤永远不生效（或全藏）；
// · settings-changed 不刷新 → 开关翻转后侧栏/已开标签停在旧状态。
import {readImpls} from '../../_helpers/src-read.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {APP_PAGES, appPageOf, appPageGroups} from '../../../src/core/app-pages.ts';
import {ICONS} from '../../../src/core/icons.ts';
import {readAllStyles} from '../../_helpers/css.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');

// 应用页面宿主已搬 shell/app-pages-host.ts（P2）
const mainSrc = readImpls(['main', 'ai-panel-events']) + read('src/shell/app-pages-host.ts');
const navSrc = read('src/shell/app-pages-nav.ts');
const pageSrc = read('src/ai/settings/ai-cognition-page.ts');
const dirPaneSrc = read('src/settings/panes/settings-pane-app-pages.ts');
const cssSrc = readAllStyles();
const mockSrc = read('src/dev/mock-backend.ts');

test('APP_PAGES 注册 cognition：图标在册、条件键是 aiCognition', () => {
    const page = appPageOf('cognition');
    assert.ok(page, 'core/app-pages.js 必须注册 cognition 应用页面');
    assert.equal(page.label, '认知索引');
    assert.equal(page.group, 'AI 工具');
    assert.equal(page.visibleWhen, 'aiCognition', '条件可见键必须是 settings.aiCognition');
    assert.ok(ICONS[page.icon], '页面图标 ' + page.icon + ' 必须先登记 core/icons.ts');
});

test('appPageGroups：按 settings.aiCognition 过滤，其余页面不受影响', () => {
    const labelsOf = (groups) => groups.flatMap((g) => g.pages.map((p) => p.id));
    const on = labelsOf(appPageGroups({aiCognition: true}));
    assert.ok(on.includes('cognition'), '开启时应出现认知索引');
    for (const off of [{aiCognition: false}, {}, undefined]) {
        const ids = labelsOf(appPageGroups(off));
        assert.ok(!ids.includes('cognition'), '关闭/缺省时应隐藏认知索引（' + JSON.stringify(off) + '）');
        for (const always of ['usage-stats', 'external-tools', 'agents', 'schedules', 'activity', 'patches']) {
            assert.ok(ids.includes(always), '无条件页不得被误伤：' + always);
        }
    }
    // appPageOf 不过滤：已开的认知标签在开关关掉后仍要能 resolve 图标与标题
    assert.ok(appPageOf('cognition'), 'appPageOf 必须无条件返回注册表项（标签页 resolve 依赖它）');
});

test('main.js：挂载器登记 cognition，工厂 deps 完整', () => {
    // perWorkspace 页：每个标签页新建独立实例（模块有模块级状态，共用会互相覆盖），
    // 并把绑定的工作区根传给 mount。
    // 实际签名带类型注解：(root: any, ws: any) => {，断言不绑注解写法
    assert.ok(/'cognition': \(root[^)]*\) => \{[\s\S]{0,220}?makeCognitionPage\(ws\)[\s\S]{0,220}?\.mount\(root, ws\)/.test(mainSrc),
        'appPageMounters 必须登记 cognition，且每标签新建实例并传绑定根（漏了 = 标签页只显示「界面尚未就绪」）');
    assert.ok(/function makeCognitionPage\(workspaceRoot: string\)/.test(mainSrc),
        '认知索引要用工厂（每标签一实例），不能共用单例——模块内部有 hostEl / snapshot 等模块级状态');
    assert.ok(/import \{createAICognitionPage\} from '\.\/ai\/settings\/ai-cognition-page\.ts';/.test(mainSrc),
        'main.js 必须导入 createAICognitionPage');
    assert.ok(/get openCognitionSettings\(\)/.test(mainSrc) && /getElementById\('ai-opt-cognition'\)/.test(mainSrc),
        '「去设置开启」CTA 必须定位到 AI 页的认知开关行（openSettingsAtRow 先例）');
    assert.ok(/get getWorkspace\(\)/.test(mainSrc),
        '页面必须注入 getWorkspace（无挂载根时的回落来源）');
});

test('四个入口全部传 settings 给 appPageGroups（visibleWhen 的统一漏斗）', () => {
    // 侧栏面板已拆到 app-pages/app-pages-nav.js（组合根只留接线），漏斗随之下沉；
    // main.js 侧只剩 ab-more 与 tools 菜单两处直接调用，故计数按 2 判。
    const bare = mainSrc.match(/appPageGroups\(\)/g) || [];
    assert.deepEqual(bare, [], 'main.js 不得再有 appPageGroups() 裸调用（条件页会永远隐藏）');
    const withSettings = mainSrc.match(/appPageGroups\(settings\)/g) || [];
    // tools 菜单那处已迁 shell/menu-items.ts（MB8），按 deps.appPageGroups(deps.settings()) 形态核对。
    const menuSrc = read('src/shell/titlebar/menu-items.ts');
    const menuWithSettings = /appPageGroups\(deps\.settings\(\)\)/.test(menuSrc) ? 1 : 0;
    // ab-more「更多」弹层的条目组装已迁 shell/titlebar/activity-bar.ts（buildMoreMenuItems）：
    // 模块内按 appPageGroups(deps.settings) 调，组合根在点击时把**当前** settings 传进去。
    const barSrc = read('src/shell/titlebar/activity-bar.ts');
    const barPassesSettings = /appPageGroups\(deps\.settings\)/.test(barSrc)
        && /buildMoreMenuItems\(\{[^}]*\bsettings,/.test(mainSrc);
    assert.ok(withSettings.length + menuWithSettings + (barPassesSettings ? 1 : 0) >= 2,
        'ab-more / tools 菜单两处都要传 settings，实得 ' + (withSettings.length + menuWithSettings + (barPassesSettings ? 1 : 0)));
    assert.ok(/appPageGroups\(deps\.settings\(\)\)/.test(navSrc),
        '侧栏「应用页面」面板必须传 deps.settings()（拆出去后漏斗在这里）');
    assert.ok(/settings: \(\) => settings,/.test(mainSrc),
        'main.js 创建 appPagesNav 时必须注入 getter（否则面板拿到启动时的死快照）');
    assert.ok(/appPageGroups\(deps\.settings\)/.test(dirPaneSrc),
        '设置目录 pane 必须传 deps.settings（main.js 侧注入 get settings）');
    assert.ok(/get settings\(\) \{ return settings; \},/.test(mainSrc),
        'main.js 创建 settingsPaneAppPages 时必须注入 get settings');
});

test('main.js：settings-changed 用 payload 权威值 + lastCog 基线判翻转（本地开关路径也生效）', () => {
    // 回归 H1：本地开关「先改 settings 再广播」，广播到达时 settings 已是新值，
    // 拿 settings.aiCognition 当 before 会让比较恒 false。必须用 payload.values + 独立基线。
    assert.ok(!/const cogBefore = settings\.aiCognition/.test(mainSrc),
        '不得再用 settings.aiCognition 当翻转前基线（本地开关路径恒 false）');
    assert.ok(/const nowCog = values\.aiCognition === true;/.test(mainSrc),
        '翻转判定必须用 payload.values 的权威快照');
    assert.ok(/let lastCog[^;]*;/.test(mainSrc) && /nowCog !== lastCog/.test(mainSrc),
        '必须用模块级 lastCog 独立基线比对（跨窗口/本窗口两条路径统一）');
    assert.ok(/refreshAppPagesNavIfVisible\(\)/.test(mainSrc) && /refreshCognitionPageIfVisible\(\)/.test(mainSrc),
        '翻转后必须同时刷新侧栏入口与已开的认知页');
    const helper = mainSrc.slice(mainSrc.indexOf('function refreshCognitionPageIfVisible'), mainSrc.indexOf('function refreshCognitionPageIfVisible') + 900);
    // 多工作区下同一个页面可能开着多份（各绑一个仓库），所以要遍历全部标签而不是 find 第一个
    assert.ok(/doc\.appPage !== 'cognition'/.test(helper) && /appPageRoot\.isConnected/.test(helper),
        '认知页刷新必须逐标签判「开着」（同 refreshExternalToolsPaneIfVisible 先例）');
    assert.ok(/for \(const doc of (?:docSvc\.docs|deps\.getDocs\(\))\)/.test(helper),
        '必须遍历所有认知页标签：perWorkspace 页可以同时开多个工作区各一份');
});

test('页面模块：mount/unmount 对称、数据走 CognitionRead/CognitionStatus', () => {
    // 依赖倒置后签名带显式 Deps 类型（原 deps?: any）
    assert.ok(/export function createAICognitionPage\(deps\??: (?:any|AICognitionPageDeps)\)/.test(pageSrc), '必须是 factory + deps 注入形态');
    const mountBody = pageSrc.slice(pageSrc.indexOf('function mount(host'), pageSrc.indexOf('function refresh()'));
    assert.ok(/host\.classList\.add\('cog-root'\)/.test(mountBody), 'mount 必须给宿主加 .cog-root（纵向节奏）');
    assert.ok(/hostEl\.classList\.remove\('cog-root'\)/.test(pageSrc), '卸载必须移除 .cog-root（对称契约）');
    assert.ok(/return \(\) =>/.test(mountBody), 'mount 必须返回卸载函数');
    assert.ok(/CognitionRead\(/.test(pageSrc) && /CognitionStatus\(/.test(pageSrc),
        '数据必须走 backend.CognitionRead / CognitionStatus');
    assert.ok(/JSON\.stringify\(\{query: v\}\)/.test(pageSrc), 'FRAS 关键词搜索必须走后端 query 过滤');
    assert.ok(/JSON\.stringify\(\{paths: \[path\]\}\)/.test(pageSrc), '详情必须按单条 paths 取结构化条目');
    assert.ok(/seq !== searchSeq/.test(pageSrc), '搜索要有请求序号守卫（防竞态错序渲染）');
    assert.ok(/const seq = \+\+detailSeq;/.test(pageSrc) && /seq !== detailSeq \|\| !alive\(\)/.test(pageSrc),
        '详情抽屉要有独立序号守卫（快速连点不遗留孤儿抽屉/overlay 泄漏）');
    assert.ok(/loadStatus\(ws, seq\)/.test(pageSrc) && /seq !== loadSeq \|\| !alive\(\)/.test(pageSrc),
        '状态条加载要带序号守卫（快速重复 reload 不叠加徽标）');
    assert.ok(/res\.hitEntries\.length/.test(pageSrc) || /fetched < Number\(res\.hitCount\)/.test(pageSrc),
        '截断提示须按后端 hitEntries 数判，不能把 chips 本地过滤误算成后端截断');
    assert.ok(/refresh\(\)/.test(pageSrc.slice(pageSrc.indexOf('return {mount, refresh}'))) ||
        /return \{mount, refresh\}/.test(pageSrc), '必须暴露 refresh 供 settings-changed 翻转驱动');
});

test('页面模块硬规范：无裸原生控件、无全局 Esc 监听、抽屉走 ui-kit（overlay-stack）', () => {
    assert.ok(!/<input|<select|<textarea/i.test(pageSrc),
        '禁止裸 <input>/<select>/<textarea>——搜索框走 ui-kit 的 commandBar（form-controls 工厂）');
    assert.ok(/detailDrawer\(\{/.test(pageSrc), '详情抽屉必须走 ui-kit 的 detailDrawer（内部注册 overlay-stack，Esc 栈序）');
    assert.ok(!/window\.addEventListener\('keydown|document\.addEventListener\('keydown/.test(pageSrc),
        '不得自挂 window/document 级 Esc 监听（弹层硬规范，overlay-esc-guard 会扫）');
    assert.ok(/closest\('\.apppage-pane'\)/.test(pageSrc),
        '抽屉要挂到 .apppage-pane（定位与 z-index 生效，补丁库先例）');
    assert.ok(/stateBlock\('empty'/.test(pageSrc) && /去设置开启/.test(pageSrc),
        '卷未建立时要有空态；未启用时给「去设置开启」CTA');
});

test('页面模块：205 条列表要前端分页，不能一次铺开', () => {
    assert.ok(/const PAGE_SIZE = \d+/.test(pageSrc), '必须有前端分页常量（对齐补丁库）');
    assert.ok(/function paintPaged\(/.test(pageSrc), '列表/搜索结果必须走统一分页渲染');
    assert.ok(/const start = \(page - 1\) \* PAGE_SIZE/.test(pageSrc) && /\.slice\(start, start \+ PAGE_SIZE\)/.test(pageSrc),
        '必须按页切片渲染，不能整表铺开');
    assert.ok(/function pageFoot\(/.test(pageSrc) && /第 ' \+ page \+ '\/'/.test(pageSrc), '必须有分页页脚（共 N 条 · 第 x/y 页）');
    assert.ok(/function repaintCurrent\(/.test(pageSrc), '翻页要能按当前视图（概览/搜索）重绘');
    // 切换搜索 / chips / 刷新都要把页码归 1，否则翻到第 5 页后搜索显示空页
    assert.ok(/function onSearch\(v\?: any, resetPage: any = true\)/.test(pageSrc) && /if \(resetPage\) page = 1/.test(pageSrc),
        '新搜索必须归位页码，翻页重绘传 false 保留');
    assert.ok(/chipsValue = v; page = 1/.test(pageSrc), 'chips 切换必须归位页码');
    assert.ok(/const seq = \+\+loadSeq;\s*page = 1/.test(pageSrc), 'reload 必须归位页码');
});

test('style.css：认知页骨架与行样式就位', () => {
    assert.ok(/\.cog-root\s*\{[^}]*flex-direction:\s*column[^}]*gap:\s*\d+px/.test(cssSrc),
        '.cog-root 必须沿用 flex+gap 纵向节奏（.us-root 同款约定）');
    assert.ok(/\.cog-row\s*\{/.test(cssSrc) && /\.cog-row-path\s*\{/.test(cssSrc), '列表行与路径样式必须存在');
    assert.ok(/\.cog-field-label\s*\{/.test(cssSrc) && /\.cog-field-value\s*\{/.test(cssSrc), 'FRAS 字段块样式必须存在');
    assert.ok(/\.cog-page-foot\s*\{/.test(cssSrc), '分页页脚样式必须存在');
});

test('dev mock：认知卷给样例条目，dev 下页面有东西可看', () => {
    assert.ok(/hitEntries/.test(mockSrc), 'mock CognitionRead 过滤命中必须返回结构化 hitEntries');
    assert.ok(/mock dev 环境样例卷/.test(mockSrc), 'overview 文案要标明是样例卷（防误当真实数据）');
});
