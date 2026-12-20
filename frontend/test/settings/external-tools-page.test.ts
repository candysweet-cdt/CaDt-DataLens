// external-tools-page.test.ts —— 「外部工具」迁为应用页面的接线守卫。
//
// 背景（用户需求）：设置 → AI → 外部工具 迁为「应用页面」内容区标签页
// （与使用统计 / 定时任务同族）。迁移形态：
// · DOM 常驻 index.html 的 #extcap-park 停靠区（隐藏），mount/unmount 搬进搬出标签页；
// · 搬运保持节点身份——ai-mcp-settings.ts 启动时按 id 捕获的引用与事件绑定始终有效；
// · 设置弹层不再有 external-tools 子页；设置目录页「应用页面」一行可直达。
//
// 漏接线的代价是**静默降级**——标签页开着却渲染到隐藏停靠区、关标签后 DOM 丢失、
// MCP 绑定失效、AI 指引用户去不存在的设置页。都不会报错，所以必须有守卫。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {APP_PAGES, appPageOf} from '../../src/core/app-pages.ts';
import {ICONS} from '../../src/core/icons.ts';
import {readAllStyles} from '../_helpers/css.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const htmlSrc = read('index.html');
const paneSrc = read('src/settings/panes/settings-pane-external-tools.ts');
// 应用页面宿主已搬 shell/app-pages-host.ts（P2）
const mainSrc = read('src/main.ts') + read('src/shell/app-pages-host.ts');
const uiSrc = read('src/settings/settings-ui.ts');
const cssSrc = readAllStyles();

test('APP_PAGES 注册 external-tools，图标已在注册表', () => {
    const page = appPageOf('external-tools');
    assert.ok(page, 'core/app-pages.js 必须注册 external-tools 应用页面');
    assert.equal(page.label, '外部工具');
    assert.ok(ICONS[page.icon], '页面图标 ' + page.icon + ' 必须先登记 core/icons.ts');
});

test('index.html：设置导航不再有 external-tools 子页，停靠区在设置弹层之外', () => {
    assert.ok(!htmlSrc.includes('data-pane="external-tools"'),
        '设置导航与 settings-pane 都不得再有 external-tools——它已是应用页面');
    const parkAt = htmlSrc.indexOf('id="extcap-park"');
    const dlgAt = htmlSrc.indexOf('id="dlg-settings"');
    assert.ok(parkAt >= 0, 'index.html 必须有 #extcap-park 停靠区（DOM 的常驻位置）');
    assert.ok(dlgAt >= 0 && parkAt > dlgAt,
        '停靠区必须在设置弹层之外（buildSettingsTree 只扫 .settings-pane，停进去会被误索引）');
    // 停靠区必须带着 MCP 服务器组：那些 id 被 ai-mcp-settings.ts 启动时按 id 捕获
    for (const id of ['extcap-list', 'extcap-bridges', 'extcap-desktop', 'ai-opt-mcp-enabled', 'ai-opt-mcp-add', 'ai-opt-mcp-list', 'ai-opt-mcp-samples', 'ai-opt-mcp-samples-list']) {
        const at = htmlSrc.indexOf('id="' + id + '"');
        assert.ok(at > parkAt, '停靠区必须包含 #' + id + '（ai-mcp-settings / 本模块按 id 捕获）');
    }
});

test('index.html：设置导航「应用页面」用 apps 图标（与侧栏活动栏同款四方格）', () => {
    const nav = /data-pane="app-pages"><span class="snav-ic" data-icon="([^"]+)"/.exec(htmlSrc);
    assert.ok(nav, '设置导航必须有 data-pane="app-pages" 项');
    assert.equal(nav[1], 'apps', '应用页面导航图标必须是 apps（用户要求与侧栏对齐，旧值 list 是难看的清单图标）');
    assert.ok(ICONS.apps, 'apps 图标必须登记在 core/icons.ts');
});

test('settings-pane-external-tools.js：mount 搬运停靠区、卸载搬回', () => {
    assert.ok(/function mount\(root(?:: any)?\)/.test(paneSrc), '必须导出 mount(root) 供 appPageMounters 调用');
    const mountBody = paneSrc.slice(paneSrc.indexOf('function mount(root: any)'), paneSrc.indexOf('return {mount, renderExternalToolsPane}'));
    assert.ok(mountBody.includes("getElementById('extcap-park')"),
        'mount/unmount 必须以 #extcap-park 为搬运源（节点身份不变，id 引用与绑定才有效）');
    assert.ok(/return \(\) =>/.test(mountBody), 'mount 必须返回卸载函数（关标签把 DOM 搬回停靠区）');
    assert.ok(/return \{mount, renderExternalToolsPane\}/.test(paneSrc),
        '导出面必须同时保留 mount 与 renderExternalToolsPane（后者供 MCP 事件刷新）');
});

test('外部工具页打开时按 mcp.json 渲染 MCP 服务器组（开关 / 列表不停在静态初值）', () => {
    // 症状（用户实测）：页面里的总开关显示为关、服务器行与「工具」按钮全无，
    // 点开关像是打开了，重开页面又弹回。根因是该组已迁出设置弹层，refreshSettings()
    // （含 mcpSettingsMod.render()）只在设置页触发，本页 mount 谁都没按配置渲染一次。
    const mountBody = paneSrc.slice(paneSrc.indexOf('function mount(root: any)'), paneSrc.indexOf('return {mount, renderExternalToolsPane}'));
    assert.ok(/renderMcpSettings\(\)/.test(mountBody),
        'mount 必须触发 ai-panel 的 renderMcpSettings（漏了 = 开关停在 index.html 未勾态、服务器列表空白）');
    assert.ok(/ensureAiPanel/.test(paneSrc),
        '取面板必须经 ensureAiPanel（AI 面板惰性初始化时直接读 aiPanel 会拿到 null）');
    const panelSrc = stripTypes(read('src/ai/ai-panel.ts'));
    assert.ok(/renderMcpSettings:\s*\(\)\s*=>\s*mcpSettingsMod\.render\(\)/.test(panelSrc),
        'ai-panel 必须暴露 renderMcpSettings，且内部走 mcpSettingsMod.render（含 loadConfig，不是 renderAll）');
    assert.ok(/getAiPanel: \(\) => aiPanel, ensureAiPanel,/.test(mainSrc) && /\.\.\.ports\.tools/.test(read('src/settings/panes/settings-window-panes.ts')),
        'main.js 必须注入 ensureAiPanel（未建面板时初始化后再返回）');
});

test('main.js：挂载器登记 external-tools，事件刷新不再找设置 pane', () => {
    assert.ok(/'external-tools': \(root[^)]*\) => ports\.externalTools\.mount\(root\)/.test(mainSrc),
        'appPageMounters 必须登记 external-tools（漏了 = 标签页只显示「界面尚未就绪」）');
    assert.ok(!mainSrc.includes('.settings-pane[data-pane="external-tools"]'),
        'refreshExternalToolsPaneIfVisible 不得再查设置 pane（子页已删，永远查不到）');
    assert.ok(/d\.appPage === 'external-tools'/.test(mainSrc),
        '事件刷新应判应用页面标签是否开着');
});

test('外部工具页现代化：页头保存反馈 + 能力有效性徽标 + 工具面板无监听器累积', () => {
    // 页头：统一 pageHeader + 保存状态徽标，mount 时 prepend、unmount 时移除
    assert.ok(/pageHeader\(\{/.test(paneSrc), '外部工具页必须用 ui-kit 的 pageHeader 统一页头');
    assert.ok(/statusBadge\(/.test(paneSrc), '页头必须有保存状态徽标（保存中/已保存/失败）');
    assert.ok(/setSaveState\('保存中/.test(paneSrc), 'save 必须有「保存中」反馈，避免连续编辑无反馈');
    assert.ok(/setSaveState\('已保存/.test(paneSrc), 'save 成功后必须更新「已保存」状态');
    assert.ok(/headEl\.parentNode\.removeChild\(headEl\)/.test(paneSrc),
        'unmount 必须移除 mount 时新建的页头，避免残留到下次挂载');
    // 能力矩阵（v3）：每槽 = 有序服务列表 + autoFallback；徽标显示当前模式（1 个服务 / 自动切换 / 关闭）
    assert.ok(/function paintCapabilityCard\(/.test(paneSrc), '能力卡应由 paintCapabilityCard 渲染');
    assert.ok(/statusBadge\(slotModeText\(slot\)/.test(paneSrc), '能力卡必须渲染模式徽标（自动切换 / N 个服务 / 关闭）');
    assert.ok(/createDragReorder\(/.test(paneSrc), '后端列表必须支持拖拽排序');
    assert.ok(/配置第二个服务后才能自动切换/.test(paneSrc), '单服务时开关必须置灰并提示');
    // MCP 工具面板：每次重建 panel 节点，消除监听器累积
    const mcpSrc = read('src/ai/tools/ai-mcp-settings.ts');
    assert.ok(/if \(panel\) panel\.remove\(\);/.test(mcpSrc),
        'renderToolsPanel 必须先移除旧 panel 节点再新建，否则每次叠加一组监听器');
});

test('自有接口：提供「新建接口」入口（可建多个桥，不再只能编辑预设生成的那一个）', () => {
    assert.ok(/function openAddBridgeModal\(/.test(paneSrc),
        '自有接口页必须有新建接口弹层（缺了 = 页面只能编辑已存在的桥）');
    assert.ok(/backend\.ToolsConfigAddBridge\(/.test(paneSrc),
        '新建接口必须调用后端 ToolsConfigAddBridge（写 bridge-<来源>.json + 建来源）');
    assert.ok(/button\('新建接口'/.test(paneSrc),
        '自有接口页必须有「新建接口」按钮');
    assert.ok(/ToolsConfigAddBridge\(name: string\)/.test(read('src/types/backend.d.ts')),
        'backend.d.ts 必须登记 ToolsConfigAddBridge 绑定类型');
});

test('settings-ui.js：不再渲染 external-tools 子页', () => {
    // 只查 selectSettingsPane 函数体：configureVoiceSource 里 openAppPageTab('external-tools')
    // 是打开「应用页面」的合法跳转，不是设置子页分支，不能当作残留误判。
    const from = uiSrc.indexOf('function selectSettingsPane(');
    assert.ok(from >= 0, '找不到 selectSettingsPane 定义');
    const body = uiSrc.slice(from, uiSrc.indexOf('\n}', from) + 2);
    assert.ok(!body.includes("'external-tools'"),
        'selectSettingsPane 里的 external-tools 分支必须摘除（pane 已不存在）');
});

test('应用页面目录：整行与按钮都往实际页面导航一次，只有成功才关设置', async t => {
    // Run the renderer and its attached DOM handlers, not a particular spelling
    // of closeSettings. Simulated bubbling counts double navigation if stop is lost.
    class NodeFixture {
        readonly dataset: Record<string, string> = {};
        readonly children: NodeFixture[] = [];
        private clickHandler?: (event: Event) => void;
        readonly tag: string;
        private parent?: NodeFixture;
        constructor(tag: string) { this.tag = tag; }
        append(...nodes: NodeFixture[]) { for (const node of nodes) this.appendChild(node); }
        appendChild(node: NodeFixture) { node.parent = this; this.children.push(node); return node; }
        addEventListener(_name: string, handler: (event: Event) => void) { this.clickHandler = handler; }
        find(predicate: (node: NodeFixture) => boolean): NodeFixture | undefined {
            if (predicate(this)) return this;
            for (const child of this.children) { const found = child.find(predicate); if (found) return found; }
        }
        click() {
            let stopped = false;
            const event = {stopPropagation: () => { stopped = true; }} as Event;
            for (let node: NodeFixture | undefined = this; node && !stopped; node = node.parent) node.clickHandler?.(event);
        }
    }
    const {createSettingsPaneAppPages} = await import('../../src/settings/panes/settings-pane-app-pages.ts');
    for (const viaButton of [false, true]) {
        for (const result of ['sync', 'success', 'refused', 'uncertain', 'rejected'] as const) {
            await t.test((viaButton ? '按钮 ' : '整行 ') + result, async t => {
                const host = new NodeFixture('root');
                const hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
                Object.defineProperty(globalThis, 'document', {configurable: true, value: {
                    getElementById: (id: string) => id === 'app-pages-list' ? host : null,
                    createElement: (tag: string) => new NodeFixture(tag),
                }});
                t.after(() => {
                    if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument);
                    else Reflect.deleteProperty(globalThis, 'document');
                });
                const calls: string[] = [];
                let resolve!: (ok: boolean | undefined) => void;
                let reject!: (err: Error) => void;
                const pending = new Promise<boolean | undefined>((yes, no) => { resolve = yes; reject = no; });
                createSettingsPaneAppPages({
                    settings: {},
                    openAppPageTab: id => { calls.push(id); return result === 'sync' ? undefined : pending; },
                    closeSettings: () => calls.push('close'),
                }).renderAppPagesPane();
                const row = host.find(node => node.dataset.pageId === 'external-tools');
                const trigger = viaButton ? row?.find(node => node.tag === 'button') : row;
                assert.ok(trigger);
                trigger.click();
                if (result === 'sync') {
                    assert.deepEqual(calls, ['external-tools', 'close']);
                    return;
                }
                assert.deepEqual(calls, ['external-tools'], 'pending navigation must not hide the Settings window');
                if (result === 'rejected') reject(new Error('fixture receiver lost'));
                else resolve(result === 'uncertain' ? undefined : result === 'success');
                await new Promise(resolve => setImmediate(resolve));
                assert.deepEqual(calls, result === 'success' ? ['external-tools', 'close'] : ['external-tools']);
            });
        }
    }
});

test('外部工具页使用统一下拉，静态工具选择声明应用挂载', () => {
    // 插件中心的两个二选一控件（目录位置 / 市场数据源）已改成两段按钮，
    // 因此这里不再有 data-app-select 的静态声明——断言见 plugin-center-page.test.ts。
    // v3：后端下拉 / 预设下拉 / 桥编辑器的密钥输入都必须走 form-controls 工厂
    assert.ok(paneSrc.includes('const select = createSelect('), '后端 / 预设下拉必须用 createSelect');
    assert.ok(paneSrc.includes('select.element'), '下拉必须挂到 DOM');
    assert.ok(/createNumber\(/.test(paneSrc), '搜索条数必须用 createNumber');
    assert.ok(/createTextarea\(/.test(paneSrc), '桥配置编辑器必须用 createTextarea');
});

test('style.css：外部工具页纵向节奏 + 目录行 hover 圆角内收', () => {
    assert.ok(/\.apppage-root\.extcap-root\s*\{[^}]*flex-direction:\s*column[^}]*gap:\s*\d+px/.test(cssSrc),
        '.extcap-root 必须沿用设置 pane 的 flex+gap 节奏（搬运后卡片会紧贴）');
    assert.ok(/\.set-row\.app-pages-row\s*\{[^}]*border-radius/.test(cssSrc),
        '目录行 hover 必须带圆角（贴边直角色块是用户嫌弃的形态）');
    assert.ok(/\.set-row\.app-pages-row\s*\+\s*\.set-row\.app-pages-row\s*\{[^}]*border-top:\s*none/.test(cssSrc),
        '目录行之间要去掉分隔线（hover 色块压着分隔线同样难看）');
    assert.ok(/\.set-row\.app-pages-row:hover\s*\{[^}]*background:\s*var\(--hover\)/.test(cssSrc),
        'hover 底色必须保留（整行可点的可见反馈）');
    assert.ok(/#extcap-list\s*\{[^}]*grid-template-columns/.test(cssSrc),
        '能力矩阵必须改为响应式网格（自动适配列数），不再是单列堆叠');
});

test('桌面控制：内置执行器无需安装，卡片只有开关与工具逐项开关，MCP 列表不出现 windows 行', () => {
    assert.ok(/createSwitch\(\{/.test(paneSrc), '启用开关与工具开关都必须走 form-controls 的 createSwitch');
    // 执行器内置于应用（同一个 exe 起的子进程）：卡片上不再有安装、安装进度与「更新配置」。
    for (const gone of ['MCPDesktopInstall', 'mcp-desktop-install', 'startDesktopInstall', '更新配置',
        'mergeDesktopConfigRow', '卸载 Python', 'uninstall-python', 'uvx', 'Python']) {
        assert.ok(!paneSrc.includes(gone), '桌面卡片不应再出现 ' + gone);
    }
    assert.ok(/MCPDesktopPlan/.test(paneSrc), '工具清单来自 backend.MCPDesktopPlan');
    // 工具逐项开关：写回 enabledTools
    assert.ok(/setDesktopToolEnabled/.test(paneSrc), '工具开关必须走独立的 setDesktopToolEnabled');
    assert.ok(/desktopToolsNode/.test(paneSrc), '工具列表要按后端清单渲染');
    assert.match(paneSrc, /if \(tool\.risk === 'high'\) \{\s*label\.appendChild\(statusBadge\('可改系统', 'warn'\)\);/,
        '可改系统的高危项要有徽标');
    assert.ok(/setDesktopEnabled/.test(paneSrc), '开关走 setDesktopEnabled（只切 enabled）');
    // 控制反馈层（叠加层）：默认开启，可在「桌面操作」卡片关闭。
    assert.ok(/setDesktopOverlay/.test(paneSrc), '叠层开关必须走独立的 setDesktopOverlay');
    assert.ok(/desktopMcpConfig\?\.desktopOverlay !== false/.test(paneSrc), '叠层开关缺省（undefined / true）都算开启');
    assert.ok(paneSrc.includes('显示控制叠加层'), '桌面卡片必须渲染叠加层开关行');
    // 执行器状态变化只更新说明行；急停或异常断开后由用户显式重启（顶部只留 refresh 图标按钮）。
    assert.match(paneSrc, /onAppEvent\('mcp-status-changed', updateWorkerStatus\)/);
    assert.match(paneSrc, /onAppEvent\('mcp-tools-changed', updateWorkerStatus\)/);
    assert.match(paneSrc, /iconButton\(\{icon: 'refresh', tip: '重启执行器', onClick: \(\) => void restartWorker\(\)\}\)/,
        '重启执行器改为 refresh 图标按钮');
    // 顶部两个开关并排（.extcap-desktop-top），说明收进 ⓘ tooltip，工具说明同理。
    assert.ok(/extcap-desktop-top/.test(paneSrc) && /extcap-desktop-tile/.test(paneSrc),
        '启用桌面控制与显示控制叠加层必须并排成两块开关砖块');
    assert.match(cssSrc, /\.extcap-desktop-top\s*\{[^}]*grid-template-columns/,
        '顶部开关砖块必须自适应多列（窄容器堆叠）');
    assert.ok(/infoTip\(titleText, tipText\)/.test(paneSrc), '顶部说明必须走标题旁的 ⓘ tooltip');
    assert.match(paneSrc, /if \(tool\.note\) label\.appendChild\(infoTip\(name, tool\.note\)\);/,
        '工具说明必须走 ⓘ tooltip，不再行内截断');
    assert.ok(!/extcap-desktop-tool-note/.test(cssSrc + paneSrc), '工具行内说明样式必须随 tooltip 改造移除');
    const mcpSrc = read('src/ai/tools/ai-mcp-settings.ts');
    assert.ok(/name !== DESKTOP_MCP_SERVER/.test(mcpSrc),
        'MCP 服务器列表必须过滤 windows 行（桌面控制只在自己的卡片里出现）');
});

test('桌面控制：跑马灯是悬浮胶囊（不是横幅），且键盘钩子有两道护栏', () => {
    // 用户 ：要悬浮胶囊框，不是流内横幅；也不要那道流光动画
    const marqueeCss = cssSrc.slice(cssSrc.indexOf('.ai-marquee {'), cssSrc.indexOf('.ai-scroll-btn {'));
    assert.ok(/position:\s*absolute/.test(marqueeCss), '跑马灯必须是悬浮定位（上一版流内一行变成了横幅）');
    assert.ok(/top:\s*100%/.test(marqueeCss), '必须锚在标题栏下沿（top:100%），不写死偏移');
    assert.ok(/border-radius:\s*999px/.test(marqueeCss), '必须是胶囊圆角');
    assert.ok(/background:\s*var\(--panel2\)/.test(marqueeCss), '胶囊要有底色（用户说的是要框，不是要红字横幅）');
    assert.ok(/box-shadow:/.test(marqueeCss), '胶囊必须有阴影才浮得起来');
    assert.ok(!/\.ai-marquee::after/.test(marqueeCss), '不得有扫光伪元素');
    assert.ok(!/ai-marquee-sweep/.test(cssSrc), '扫光动画必须删除');
    assert.ok(/#ai-panel\.desktop-active \.ai-messages/.test(cssSrc), '悬浮时要给消息区让出顶部空间');
    // DOM 必须在 #ai-head 内（top:100% 才锚得住）
    const headAt = htmlSrc.indexOf('id="ai-head"');
    const marqueeAt = htmlSrc.indexOf('id="ai-desktop-marquee"');
    const changesPopAt = htmlSrc.indexOf('id="ai-changes-pop"');
    assert.ok(headAt >= 0 && marqueeAt > headAt && marqueeAt < changesPopAt,
        '跑马灯节点必须位于 #ai-head 内（头标签之后、#ai-changes-pop 之前）');
    // 键盘被吞的根因：上游 --control 的低级钩子只在 server 进程退出时释放。
    // B16：desktopInputGuard 的实现迁 compose/tools-functions-factory.ts（createDesktopInputGuard），
    // 护栏按字面量扫描会静默失效（guard-text-scan-vs-di 的教训）——扫描范围随之加上工厂文件。
    const panelSrc = stripTypes(read('src/ai/ai-panel.ts'));
    const guardSrc = panelSrc + read('src/ai/compose/tools-functions-factory.ts');
    assert.ok(/function desktopInputGuard/.test(guardSrc),
        '进入控制模式前必须校验 args 含 --no-control（缺失会吞掉用户键盘）');
    assert.ok(/args\.includes\('--no-control'\)/.test(guardSrc), '校验必须是 args 包含 --no-control');
    assert.ok(/function releaseDesktopControl/.test(panelSrc),
        '退出控制模式必须走 releaseDesktopControl（清状态 + 重启 server 释放钩子）');
    assert.match(panelSrc, /release: releaseDesktopControl/);
    assert.match(panelSrc, /releaseDesktop: .*releaseDesktopControl\(sessionById\(id\)/);
    assert.match(read('src/ai/compose/turn-factory.ts'), /if \(byUser === true\) \{\s*current\.pauseOnce = true;\s*ports\.stop\.releaseDesktop\(sessionId\)/);
    assert.ok(/MCPRestartServer\(DESKTOP_MCP_SERVER\)/.test(panelSrc),
        'releaseDesktopControl 必须重启桌面 server——只清前端状态救不回被吞的键盘');
    // T4 起 windows_control_mode 的执行分支在 tools/bundles/plan-bundle.ts；
    // E 类收口后桌面域收成 deps.desktop 端口（inputGuard 在端口内）
    const planBundleSrc = read('src/ai/tools/bundles/plan-bundle.ts');
    assert.ok(/await deps\.desktop\.inputGuard\(\)/.test(planBundleSrc), 'enter 分支必须真的调用守卫');
});

test('桌面控制：权限面板行 / 标题胶囊 / 跑马灯 / 控制模式工具接线', () => {
    // B10：权限菜单构造器搬进 settings/ai-settings-menus.ts，「桌面控制」行随它走（拼成一份扫）
    const panelSrc = stripTypes(read('src/ai/ai-panel.ts')) + '\n' + read('src/ai/settings/ai-settings-menus.ts');
    assert.ok(/label: '桌面控制'/.test(panelSrc), '权限面板必须有「桌面控制」行');
    assert.ok(/function confirmDesktopControl/.test(panelSrc), '用户手动开启必须二次确认（完全权限同款）');
    assert.match(panelSrc, /runRequestDesktopControl, runRequestBridgeMailbox\} = approvals\.actions;/);
    assert.match(read('src/ai/approval/approval-workflow.ts'), /const actions = createActionRequests\(/);
    assert.match(read('src/ai/approval/action-requests.ts'), /await requestActionApproval\(session, ctx\.toolMessage, buildActionApprovalSpec\('request_desktop_control'/, 'AI 申请必须通过审批工作流');
    assert.ok(/function syncDesktopControlUI/.test(panelSrc), '标题胶囊与跑马灯统一由 syncDesktopControlUI 驱动');
    assert.ok(/windows_control_mode: async \(input: any, ctx: any\) =>/.test(read('src/ai/tools/bundles/plan-bundle.ts')),
        '必须实现 windows_control_mode 执行分支（T4 起在 plan-bundle）');
    assert.ok(!/case 'windows_desktop'/.test(panelSrc), '揭示层执行分支必须删除');
    assert.ok(!htmlSrc.includes('id="ai-computer-use"'), 'composer 的「桌面」pill 必须删除');
    assert.ok(htmlSrc.includes('id="ai-chip-desktop"') && htmlSrc.includes('id="ai-desktop-marquee"'),
        '标题红胶囊与面板顶部跑马灯节点必须在 index.html');
    assert.ok(/ai-marquee/.test(cssSrc) && /ai-chip-desktop/.test(cssSrc), '两套样式必须存在');
    const defsSrc = read('src/ai/tools/ai-tool-defs.ts');
    assert.ok(/windows_control_mode: \{/.test(defsSrc), '工具定义必须改名为 windows_control_mode');
    assert.ok(!/windows_desktop: \{/.test(defsSrc), '旧揭示工具定义必须删除');
    assert.ok(/defaultDesktopControl/.test(read('src/ai/settings/ai-settings-dialog.ts')),
        '设置页「新会话默认桌面控制」必须接线');
});


test('外部工具页概览跟随能力分区，分屏按页面可用宽度折列', () => {
    assert.match(paneSrc, /tabHost\.appendChild\(els\.stats\)/);
    assert.match(paneSrc, /els\.stats\.hidden = activeSec !== 'caps'/);
    assert.match(cssSrc, /\.extcap-stats\[hidden\]\s*\{\s*display: none/);
    assert.match(cssSrc, /\.apppage-root\.extcap-root\s*\{[^}]*container: extcap \/ inline-size/);
    for (const grid of ['#extcap-list', '.extcap-off-grid']) {
        assert.ok(cssSrc.split('@container extcap').slice(1).some(block =>
            block.split('\n}')[0].includes(grid + ' { grid-template-columns: minmax(0, 1fr)')),
        grid + ' 在窄窗下应收为单列');
    }
});

// ---- 页面结构重排（2026-12-12）：四段收进分段条 + 未配置能力收成单行条目 ----
test('外部工具页结构重排：分段条与分区成对，未配置能力不再各占一张空卡', () => {
    // 分段与分区必须一一对应：漏一个 = 那段永远显示不出来（或点了没反应），两处都不会报错。
    const tabs = [...paneSrc.matchAll(/value:\s*'(caps|bridges|mcp|desktop)'/g)].map((m) => m[1]);
    const secs = [...htmlSrc.matchAll(/data-extcap-sec="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tabs, ['caps', 'bridges', 'mcp', 'desktop'], '分段条必须正好四段');
    assert.deepEqual(secs, tabs, 'data-extcap-sec 必须与 data-extcap-tab 逐个对应');
    // 切换只翻 hidden、不重绘内容（重绘会把滚动位置与正在编辑的高级区冲掉）。
    assert.ok(/function applySec\(/.test(paneSrc) && /function bindTabs\(/.test(paneSrc), '必须由 applySec / bindTabs 驱动分段');
    assert.ok(/sec\.hidden = sec\.dataset\.extcapSec !== activeSec/.test(paneSrc), '分区切换必须翻 hidden');
    // 未配置的能力：一张卡里的单行条目（名称 + 档位 + 添加），不再六张空卡各写一句「未配置后端 = 关闭」。
    assert.ok(/function paintOffCard\(/.test(paneSrc), '未配置能力必须收进一张卡的单行条目');
    assert.ok(!/未配置后端 = 关闭/.test(paneSrc), '空态卡那句重复文案必须删掉');
    assert.ok(/extcap-span/.test(paneSrc) && /\.extcap-span\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/.test(cssSrc),
        '未配置清单 / 预设卡 / 跨 harness 卡必须横跨网格全部列');
    // 桌面控制：工具列表多列，高危项用统一徽标（原先是橙色小字）。
    assert.ok(/\.extcap-desktop-tools\s*\{[^}]*grid-template-columns/.test(cssSrc), '桌面工具列表必须自适应多列');
    assert.ok(!/extcap-desktop-tool-risk/.test(cssSrc + paneSrc), '高危标注必须改用 statusBadge 徽标');
    // 列表空态统一走 core/ui/empty-state（原先是缩进 22px 的 hint，悬在半空不对齐）。
    const mcpSrc = read('src/ai/tools/ai-mcp-settings.ts');
    assert.ok(/renderEmptyState\(/.test(mcpSrc), 'MCP 列表空态必须用 core/ui/empty-state');
    assert.ok(/renderEmptyState\(/.test(paneSrc), 'HTTP 工具桥空态必须用 core/ui/empty-state（否则是空标题）');
});

// ---- 跨 harness 消息开关（2026-12-09）：真源在 Go 侧，页内必须走 BridgeSetEnabled ----
test('跨 harness 开关：走 BridgeSetEnabled，且补丁携带 bridgeMailboxEnabled', () => {
    assert.ok(paneSrc.includes("'跨 harness 消息'"), '页面必须有跨 harness 消息开关行');
    // 「实验性」是标题右侧的徽标，不写进标题文本（标题要可搜、可被设置树按名读取）。
    assert.ok(/跨 harness 消息[\s\S]{0,400}?statusBadge\('实验性',\s*'warn'\)/.test(paneSrc),
        '跨 harness 消息的「实验性」必须做成标题右侧的 warn 档徽标');
    assert.ok(paneSrc.includes('backend.BridgeSetEnabled('), '开关必须走 BridgeSetEnabled（落盘 + watcher 注册）');
    // v2：不再有整份 payload；bridgeMailboxEnabled 由 buildExternalToolsPatch 写进增量补丁，
    // 否则保存其它设置（空补丁之外的字段）时可能把它漏掉。
    const extSrc = read('src/ai/tools/ai-external-tools.ts');
    assert.ok(/patch\.bridgeMailboxEnabled\s*=\s*newCfg\.bridgeMailboxEnabled\s*===\s*true/.test(extSrc),
        'buildExternalToolsPatch 必须把 bridgeMailboxEnabled 变化写进补丁');
    const toggleFn = paneSrc.slice(paneSrc.indexOf('async function toggleBridge'), paneSrc.indexOf('function paintBridge'));
    assert.ok(!toggleFn.includes('ToolsConfigPatchV2'), '开关不能只写配置：那条链不注册监听，必须走 BridgeSetEnabled');
});
