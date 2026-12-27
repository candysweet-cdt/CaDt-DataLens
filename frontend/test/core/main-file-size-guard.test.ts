// main.ts 拆分守卫：已迁出的域不许回流 + 接线契约必须成立 + 内容行不超基线。
//
// 背景：main.js 一度 8255 行，而 AGENTS.md 规定硬上限 3000 行、
// 「存量超线文件只减不增」（点名了 main.js）。超线的后果不是性能，而是改动半径失控。
// 已完成 main.js → main.ts 的类型化，本文件随之改指向 main.ts；基线口径
// 与沿革见下方 MAIN_BASELINE_LINES 上方的长注释。
//
// ── 为什么这个守卫要有「运行时」那一半 ───────────────────────────────────
// 第一版只有静态文本断言，结果放过了一个阻断级 bug：main.js 用 **getter 属性**接线
// （`get explorer() { return explorer; }`），而模块契约是 **函数**
// （模块里写 `deps.explorer()`）→ 运行时 `deps.explorer is not a function`，
// `currentRoot()` 第一次调用就崩。而 npm test / typecheck / node --check 全绿——
// 因为它们谁都没有真正执行过这些模块。
//
// 教训：**「符号存在」不等于「调用能用」**。凡是拆分产出的模块，守卫必须真的跑一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createViewRoot} from '../../src/shell/windows/view-root.ts';
import {createWipeguardRoots} from '../../src/shell/workspace/wipeguard-roots.ts';
import {createAppActionContext} from '../../src/shell/actions/app-action-context.ts';
import {installActivityBarBindings} from '../../src/shell/titlebar/activity-bar.ts';
import {createSidebarFilter} from '../../src/explorer/sidebar-filter.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const main = readFileSync(here + '../../src/main.ts', 'utf8');

// 内容行口径（起）：守卫的目的是「不让域逻辑回流组合根、强制拆子模块」，
// 不是管排版——同一份解构名单横排/竖排，原始行数能差 286 行，钉原始行数只会逼人拿
// 格式抵债（把名单折回单行「减行数」是表面工程）。所以剔除两类零信息行，让指标对
// 排版不敏感、对逻辑敏感：
// ① 纯标识符行：名单竖排时一行一个名字（可带尾逗号），横竖排信息量相同；
// ② 块的开闭括号行：`const {` / `} = xxx;` / `};` 只标记边界，逻辑不可能写在上面。
// 基线 = 50f77b61（app-action-context 拆出、原 7791 原始行口径最后一次守绿）的内容行数。
// **只许往下调**（拆得更多了就改小并说明）；上调必须在这里写明「新增接线 vs 同步下沉」的对账。
// 沿革：8110 → 7791（原始行）拆出 shell/app-action-context.ts（超线治理第 3 批）；
// 7791 → 7688（内容行）切换口径，同时第 4 批下沉会话复用 / AI 会话聚焦 / 插件写盘归因。
// 7688 → 7815（对账上调）：期间并行会话已落地「光标导航历史」（keybindings/
// nav-history 接线）等功能带来约 +120 行既有漂移；本次「命名标签会话」新增的全部域逻辑
// 都在 shell/tab-session-codec.js / named-session-store.js / named-sessions.js /
// named-session-ui.js 四个子模块，main.js 只增一处工厂接线（上下文工厂 + 纯标识符简写，
// 被本守卫的内容行口径过滤）与 3 条菜单入口。无域逻辑回流组合根，故按实上调基线。
// 7815 → 7829（批次 2 对账上调）：「批量转换队列」接线 +14——域逻辑全在
// editor/batch-convert.js（队列状态机 + 对话框；driver 收敛进 core/formats.js 与 CLI
// --convert 同源），main.js 只增 import / 工厂接线 / 工具菜单项；本批次其余三项
// （图片信息 / 取色器 / 脱敏导出）的 main.js 增量均为纯标识符简写或 deps getter 行。
// 无域逻辑回流组合根，故按实上调基线。
// 7829 → 7830（审查修复）：命名会话打开前补 isWorkspaceHidden 注入 1 行
// （工作区守卫，与 createSessionRestore 同款真值语义），无域逻辑回流。
// 7830 → 7835（get_session_stats 接线）：APP_ACTIONS 登记 1 行 + 面板外宿主
// 确定性拒绝的占位 case 4 行（照 request_desktop_control 先例）；统计装配与跨会话口径全在
// ai/session/ai-session-insight.js，无域逻辑回流组合根，故按实上调基线。
// 7835 → 7813（tool-action-registry P2）：APP_ACTIONS 迁 shell/app-action-context.ts
// （−25，main.js 留 3 行指引注释）、生命周期 8 标签 + 数据库 4 标签迁构造区 appActionRegistry
// （−21）；构造区 forwardEntries +16、插桩 +4、import +1；净 −22。
// 7813 → 7804（tool-action-registry P3 首批）：gen_models 三动作执行体迁
// ai/gen/ai-gen-model.js 的 createGenModelAppActions（−12）；构造区并入域 bundle +2、
// import +1。首个域 bundle 落地，守卫同步启用行为化取键。
// 7804 → 7777（tool-action-registry P3 批2）：ai_* 会话管理四动作执行体迁
// ai/session/ai-session-app-actions.js 的 createSessionAppActions（−34）；构造区并入 +2、
// import +1、迁出锚注释 +3。deps 仅 aiPanel getter 活引用，零切片。
// 7777 → 7722（tool-action-registry P3 批3）：get_git / get_ai / get_explorer /
// get_plugins / get_terminal 五个只读快照动作执行体迁 shell/app-action-context.ts 的
// createAppStateActions（−76）；构造区并入 +12、锚注释 +3、import ±0（并入既有行）。deps
// 全 getter 活引用（8 项），零切片。
// 7722 → 7726（get_health）：面板外占位 case（4 行内容）——自检文本与聚合
// 全在 ai/session/ai-health-report.js，main 只做「面板外确定性拒绝」。
// 7726 → 不变（应用页面搜索）：侧栏 renderAppPagesNav 的整段渲染 + 搜索逻辑
// 拆到 app-pages/app-pages-nav.js，main 只留工厂接线 + 薄转发（净减约 36 行），
// 故基线不动（只减不增，无需上调）。
// 7726 → 7423（MB1）：保存族 7 函数（requestReload/reloadActive/saveDoc/save/
// discardDocAndReload/saveAs/saveAll，276 行）拆到 editor/doc-save.ts，main 只留
// createDocSave 接线（16 行），守卫口径净降 303 行。
// 7423 → 7214（MB2）：格式默认值数据（formatDefs/allFormatDefs/
// defaultFormatSettings/defaultSettings，约 200 行）拆到 core/format-settings.ts；
// 补全应用（4 行）拆到 editor/format-completion.ts；新建菜单合成与草稿扩展名记忆
// （约 30 行）拆到 explorer/new-file-menu.ts；main 只留工厂接线，净降 209 行。
// 7214 → 6966（MB3）：文档打开族 9 函数（openPathsHere/openInNewWindows/
// openPaths/openPath/setDocReadOnly/waitUntil/selectLineInDoc/openTargets/baseNameOf，
// 264 行）拆到 shell/doc-open.ts；标题栏工作区面包屑 3 函数（displayRoot/
// focusedSessionWorkspace/renderWorkspaceCrumbs，48 行）拆到 shell/workspace-crumbs.ts；
// main 只留两处工厂接线，净降 248 行。
// 6966 → 6714（MB4）：工作区打开族 12 函数（defaultFolderDir/openFolderDialog/
// syncWindowRegRegistration/openFolderWorkspace/openFolderSmart/closeFolder/applySidebarUI/
// toggleSidebar/setSidebarMode/syncExplorerActive/currentSessionScopeRoot/workspaceMarkOpened，
// 259 行）拆到 shell/workspace-open.ts；main 只留一处工厂接线，净降 252 行。
// 6714 → 6557（MB12 部分）：DOM 元素引用表 els（133 行，含 1 处重复
// sidebar 定义去重）拆到 shell/dom-refs.ts；设置项 schema 白名单 APP_SETTING_RULES
// （30 行）拆到 core/setting-rules.ts。两者均为纯静态数据，main 只留 import。
// 6557 → 6551（MB6）：Ctrl+Z 捕获拦截（15 行）拆到 editor/undo-guard.ts，
// main 只留 installUndoGuard 接线（8 行）。
// 6551 → 6496（MB11 部分）：quick-switch 窗口/草稿层数据源（缓存状态 +
// refreshWindowSwitchEntries/windowSwitchEntries/refreshScratchEntries/scratchMtimeText/
// scratchSwitchEntries 共 5 函数）拆到 shell/quick-switch-entries.ts，main 只留工厂接线。
// 6496 → 6452（MB10）：关窗/退出确认（closeReasonsText + 三个
// onWindow 订阅：close-choice/confirm-close/app-quit-request）拆到 shell/window-close.ts，
// main 只留 installWindowCloseHandlers 接线。
// 6452 → 6376（MB11 另一半）：结构树复制/导出 + 文件剪贴板动作
// （copyText/copyStructureTree/exportStructureTree/showInFolder/copyStructuredDir/
// exportStructuredDir 共 6 函数）拆到 editor/structure-tree-actions.ts，main 只留工厂接线。
// 6376 → 6351（MB15 部分）：导航条目采集/跳转 2 函数（navCaptureCursor/
// navJumpToEntry）归入 editor/nav-history.ts 的 createNavCapture，main 只留工厂接线。
// 6351 → 6226（MB5 部分）：独立调试控制台 / 终端窗口启动编排
// （notifyConsoleWindow / startConsoleWindowMode / startTerminalWindowMode，127 行）
// 拆到 shell/dev-window-modes.ts；formatLogArg / exportDebugConsoleLog 留守
// （分别被 console 补丁与 debugConsole 工厂 onExport 直接引用）。
// 6226 → 6117（MB7a）：runAppAction 的 5 个只读快照 case
// （get_state/get_settings/get_editor/get_content/get_storage，129 行）拆到
// shell/app-action-read.ts 的 createAppReadActions，经 appActionRegistry 查表直达。
// 6117 → 6026（MB7b）：runAppAction 的 11 个文件/标签 case
// （open_file/open_folder/activate_tab/close_tab/reopen_closed_tab/move_tab/split_open/
// split_editor/move_tab_to_group/focus_editor_group/merge_editor_groups）拆到
// shell/app-action-tabs.ts 的 createAppTabActions，经 appActionRegistry 查表直达。
// 6026 → 5969（MB7c）：runAppAction 的 11 个视图/导航/书签 case
// （set_view/goto_line/五个书签/toggle_sidebar/set_sidebar_view/toggle_terminal/
// set_dock_view）拆到 shell/app-action-view.ts 的 createAppViewActions。
// 5969 → 5918（MB7d）：runAppAction 的 8 个浏览器/便签 case
// （open_browser_tab/adopt_browser_tab/close_browser_tab/open_memo_panel/get_memo/
// add_memo/update_memo/remove_memo）拆到 shell/app-action-browser-memo.ts。
// 6226 → 5426（MB7 全部完成）：runAppAction 的 69 个 case 全部迁出到
// 7 个域 bundle（app-action-read / tabs / view / browser-memo / settings /
// session-activity / plugin-agent / misc），switch 只剩 default 未知动作报错；
// runAppAction 从 929 行降到 38 行（查表 + default），查表顺序不变。
// 5426 → 5171（MB8）：菜单条 menuItems（289 行，7 个下拉的条目树）拆到
// shell/menu-items.ts 的 createMenuItems；main 只留 87 键 deps 接线（全部薄箭头，
// 避免创建点早于符号定义时在模块求值期 TDZ 崩溃）。renderDropdown 等交互逻辑留守。
// 5171 → 5173（合规改造）：按 AGENTS.md 新 deps 判据「模块内零写宿主状态」，
// set_setting / set_sidebar_view 两处对 settings 的直接写改成宿主 setter 注入
// （setSetting / setShowSidebar），组合根各 +1 行接线。无域逻辑回流。
// 5173 → 5178（容器接入）：DocService 改由 core/ui/container.ts 装配
// （register + get 各 1 行、import 1 行、说明注释 2 行）。这是接线不是域逻辑，
// 后续每完成一个域的服务化会在同一处 +1 行注册；到那时把注册表抽到
// shell/services-registry.ts，组合根回落。
// 5178 → 5181（workspace 服务化）：WorkspaceService 注册 + get 各 1 行、
// import 1 行。至此组合根已有 doc / workspace 两个服务的注册。
// 5181 → 5187（P0 服务层）：设置域三个状态服务（settings/notify/ui）的
// 构造 + createSettingsUI 的 9 个入口装配。原 60 个 getter 收成服务对象，
// 行数略增是因为服务构造是显式的；后续把服务创建挪进 bootstrap/ 后会回落。
// 5187 → 5038（P1）：菜单条下拉的渲染与开关（renderDropdown / openMenu /
// closeAllMenus / wrapMenuActions / openDropdownSubmenu + 5 个模块级状态 + 三处
// 事件绑定，共 154 行）搬进 shell/menu-bar.ts，顺带消除了该模块对 main.js 的
// 反向依赖（原先经 deps 拿 openMenu / closeAllMenus）。
// 5038 → 4838（P1 第二批）：4 个域逻辑块搬出组合根——
// shortcut-router（8 个快捷键判定）、bookmark-ui（5 个书签 UI 动作）、
// window-modes（渲染/菜单/切换 + 两条顺序约束）、root-switch（轻量换根）。
// 搬的都是域逻辑而非装配代码：main.js 的问题一直是「域的实现在组合根里」。
// 4838 → 4676（P2 回补）：两批域逻辑搬出组合根——
// 编辑区收起状态簇（editor/editor-collapse.ts，含 3 个状态与 MutationObserver）、
// AI 面板宿主桥（shell/ai-panel-host.ts，7 个转发函数）。
// 判据：编辑区收起是「状态簇」（3 状态只被 5 函数读写，外部无引用）→ 整体搬；
// AI 面板桥是「转发层」（面板所有权留组合根，模块只经 getter 取）。
// 4676 → 4617（P2）：应用页面宿主（shell/app-pages-host.ts）——
// perWorkspace 页工厂（补丁库 / 认知索引）+ 侧栏面板 + 条件可见页刷新。
// 判据：「转发层 + 一个 WeakMap 状态」，实例表跟着使用它的人走。
// 4617 → 4627（P4）：全局样式拆成 8 个文件后，main.js 的 import 从 1 行
// 变成 8 行 + 3 行顺序说明（+10）。这是接线成本不是域逻辑——拆分本身让
// style.css 从 16558 行的单文件变成 8 个可定位的文件。
// 4627 → 5000（main.js → main.ts）：**主动放宽，不是对账上调**。
//
// 为什么放宽：可拆空间已经耗尽，这一点是实测出来的，不是感觉——
// · 顶层 195 个声明里，28 个函数的顶层依赖 ≤3（可搬），但合计仅约 340 行，
// 且都是 formatLogArg / projectBadgeText 这类小工具，搬走不改变结构；
// · 真正的 5 个高频全局（settings 481 / aiPanel 206 / docSvc 194 / backend 164 /
// explorer 53 次引用）让全文**没有任何干净段**：按 250 行切 19 段，最干净的一段
// 也碰了它们 19 次。没有天然切口，就没有「整块搬走」的选项；
// · 剩下的大头是 70 个 createXxx 工厂调用块（1310 行 deps 装配）——它们本身就是
// 组合根的职责，搬走只是把 deps 面换个地方堆着，不解决任何问题。
//
// 所以 main.ts 的定位从「待拆的超线文件」正式变成「组合根装配文件」。这个文件今后
// 的增长只要保持「只长接线、不长域逻辑」就是健康的，不必再按 3000 行硬线逼拆分。
//
// ── 但基线仍是护栏，不是摆设 ─────────────────────────────────────────
// 4000（按用户裁定从 5000 下调）：组合根「只长接线、不长域逻辑」的纪律继续
// 成立。当时内容行 3511，留 489 行余量——够容纳若干轮接口 / 接线，且比 5000 更早报警。
// 3800（胶水尾巴）：组合根里最后一批域逻辑下沉到域模块——会话定位族
// （shell/sessions/ai-session-focus.ts）、命令面板动作清单（shell/palette/palette-actions.ts）、
// 新建未命名文档与 Ctrl+滚轮缩放（editor/tools/doc-create.ts、editor-zoom.ts）、运行按钮状态
// （shell/titlebar/run-button.ts）、「更多」菜单组装与 AI 会话状态点（activity-bar.ts）、新建窗口
// 两个入口（shell/actions/app-actions.ts）、项目徽标（workspace-crumbs.ts）、编辑器右键的插件
// 命令项（plugin-command-host.ts）。内容行 3511 → 3307，基线同幅下调 200，余量口径不变（约 490）。
// 超过 3800 仍会红：那时说明域逻辑又开始往组合根里堆了，应按下面的办法处理，而不是再上调。
//
// 若真要继续瘦身，唯一有效的路径是**服务化**那 5 个高频全局（先有 Service 接口，
// 再把 1045 处裸引用改成 svc.xxx），不是搬代码。那是独立工程，届时基线应随之回落。
// 3800 → 3600：窗口事件与 AI 启动迁出，内容行降至 3395；收紧额度，防止职责回流。
// 3600 → 3602：生命周期钩子新增软件启动事件（app-start）的组合根接线——createBridgeUI
// deps 注入 runAppStartHooks 一行 + 注释一行；进程级去重与执行全在 shell/lifecycle-hooks.ts
// （runForAppStartOnce），组合根只留薄转发，无域逻辑回流。
const MAIN_BASELINE_LINES = 3602;
const mainLines = main.split('\n')
    .filter((line) => !/^\s*[\p{L}\p{N}_$]+,?\s*$/u.test(line))
    .filter((line) => !/^\s*(?:const \{|\} = [\p{L}\p{N}_$]+;|\};)\s*$/u.test(line))
    .length;

// 去掉注释行后再匹配：否则 `// 旧写法：function currentRoot()` 这类说明会误报。
const mainCode = main.split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');

/** 构造一份「函数形状」的 deps——与 main.js 的接线契约一致。 */
function viewDeps(overrides = {}) {
    let workspace = 'D:/repo';
    return {
        windowWorkspace: () => workspace,
        explorer: () => ({getRoot: () => workspace, setRoot() {}, setMode() {}}),
        aiPanel: () => null,
        mavenUi: () => null,
        syncWorkspaceWatcher: () => {},
        renderWorkspaceCrumbs: () => {},
        updateWindowTitle: () => {},
        refreshGitStatus: () => null,
        memoWorkspaceChanged: () => null,
        logFrontend: () => {},
        sessionPathKey: (p) => String(p == null ? '' : p).toLowerCase(),
        ...overrides,
    };
}

test('已迁出的域不得回流到 main.js（按 function 声明锚定，排除注释）', () => {
    const movedOut = [
        ['currentRoot', 'shell/windows/view-root.ts'],
        ['applyViewRoot', 'shell/windows/view-root.ts'],
        ['followSessionWorkspace', 'shell/windows/view-root.ts'],
        ['followActiveSession', 'shell/windows/view-root.ts'],
        ['installSessionFollow', 'shell/windows/view-root.ts'],
        ['syncWorkspaceWatcher', 'shell/workspace/wipeguard-roots.ts'],
        ['currentWatchRoot', 'shell/workspace/wipeguard-roots.ts'],
        ['watchWipeguardRoot', 'shell/workspace/wipeguard-roots.ts'],
        ['releaseWipeguardWatch', 'shell/workspace/wipeguard-roots.ts'],
        ['unwatchWipeguardRoot', 'shell/workspace/wipeguard-roots.ts'],
        // app_control 动作前置（第 3 批）
        ['appActionDocInfo', 'shell/actions/app-action-context.ts'],
        ['appActionFindBrowserDoc', 'shell/actions/app-action-context.ts'],
        ['appTabViewOf', 'shell/actions/app-action-context.ts'],
        ['appActionDocCaret', 'shell/actions/app-action-context.ts'],
        ['appActionResolveDoc', 'shell/actions/app-action-context.ts'],
        ['appActionDispatchClick', 'shell/actions/app-action-context.ts'],
        ['appActionDispatchKey', 'shell/actions/app-action-context.ts'],
        ['appActionDescribeNode', 'shell/actions/app-action-context.ts'],
        ['appActionEditableTarget', 'shell/actions/app-action-context.ts'],
        ['appActionDocText', 'shell/actions/app-action-context.ts'],
        ['appActionTermTail', 'shell/actions/app-action-context.ts'],
        ['appActionAIConfig', 'shell/actions/app-action-context.ts'],
        ['appActionAgentSnapshot', 'shell/actions/app-action-context.ts'],
        ['appActionWorkspacePath', 'shell/actions/app-action-context.ts'],
        ['appActionGroupBrief', 'shell/actions/app-action-context.ts'],
        ['appActionResolveGroup', 'shell/actions/app-action-context.ts'],
        ['appActionInstallUrlFromName', 'shell/actions/app-action-context.ts'],
        // 第 4 批：跨窗口会话复用 / AI 会话聚焦 / 插件写盘归因
        ['handleReuseSessionRequest', 'shell/sessions/session-restore.ts'],
        ['focusAISession', 'shell/sessions/ai-session-focus.ts'],
        ['handleNotifyActivation', 'shell/sessions/ai-session-focus.ts'],
        // （胶水尾巴第 1 组）：会话定位族从组合根下沉
        ['openAISessionHit', 'shell/sessions/ai-session-focus.ts'],
        ['activeSessionIdNow', 'shell/sessions/ai-session-focus.ts'],
        ['revealActiveSessionInList', 'shell/sessions/ai-session-focus.ts'],
        ['restoreActiveSessionAfterModeSwitch', 'shell/sessions/ai-session-focus.ts'],
        // （胶水尾巴第 2 组）：命令面板动作清单
        ['paletteActions', 'shell/palette/palette-actions.ts'],
        // （胶水尾巴第 3 组）：新建未命名文档（未命名序号随工厂走）
        ['newDocumentWith', 'editor/tools/doc-create.ts'],
        ['newDocument', 'editor/tools/doc-create.ts'],
        // （胶水尾巴第 4 组）：shell 杂项
        ['syncRunButtonState', 'shell/titlebar/run-button.ts'],
        ['applySessionBadge', 'shell/titlebar/activity-bar.ts'],
        ['openNewWindow', 'shell/actions/app-actions.ts'],
        ['openHarnessWindow', 'shell/actions/app-actions.ts'],
        ['projectBadgeText', 'shell/workspace/workspace-crumbs.ts'],
        ['pluginEditorMenuItems', 'plugin/commands/plugin-command-host.ts'],
        ['attributePluginServiceWrites', 'plugin/registries/plugin-services.ts'],
        // MB1：保存族拆出到 editor/doc-save.ts
        ['requestReload', 'editor/doc-save.ts'],
        ['reloadActive', 'editor/doc-save.ts'],
        ['saveDoc', 'editor/doc-save.ts'],
        ['discardDocAndReload', 'editor/doc-save.ts'],
        ['saveAs', 'editor/doc-save.ts'],
        ['saveAll', 'editor/doc-save.ts'],
        // MB2：格式默认值 / 补全 / 新建菜单拆出
        ['allFormatDefs', 'core/format-settings.ts'],
        ['defaultFormatSettings', 'core/format-settings.ts'],
        ['newFileTypeMenuItems', 'explorer/new-file-menu.ts'],
        ['rememberScratchExt', 'explorer/new-file-menu.ts'],
        // MB3：文档打开族拆到 shell/doc-open.ts
        ['openPathsHere', 'shell/workspace/doc-open.ts'],
        ['openInNewWindows', 'shell/workspace/doc-open.ts'],
        ['openPaths', 'shell/workspace/doc-open.ts'],
        ['openPath', 'shell/workspace/doc-open.ts'],
        ['setDocReadOnly', 'shell/workspace/doc-open.ts'],
        ['waitUntil', 'shell/workspace/doc-open.ts'],
        ['selectLineInDoc', 'shell/workspace/doc-open.ts'],
        ['openTargets', 'shell/workspace/doc-open.ts'],
        ['baseNameOf', 'shell/workspace/doc-open.ts'],
        // MB3：标题栏工作区面包屑拆到 shell/workspace-crumbs.ts
        ['displayRoot', 'shell/workspace/workspace-crumbs.ts'],
        ['focusedSessionWorkspace', 'shell/workspace/workspace-crumbs.ts'],
        ['renderWorkspaceCrumbs', 'shell/workspace/workspace-crumbs.ts'],
        // MB4：工作区打开族拆到 shell/workspace-open.ts
        ['defaultFolderDir', 'shell/workspace/workspace-open.ts'],
        ['openFolderDialog', 'shell/workspace/workspace-open.ts'],
        ['syncWindowRegRegistration', 'shell/workspace/workspace-open.ts'],
        ['openFolderWorkspace', 'shell/workspace/workspace-open.ts'],
        ['openFolderSmart', 'shell/workspace/workspace-open.ts'],
        ['closeFolder', 'shell/workspace/workspace-open.ts'],
        ['applySidebarUI', 'shell/workspace/workspace-open.ts'],
        ['toggleSidebar', 'shell/workspace/workspace-open.ts'],
        ['setSidebarMode', 'shell/workspace/workspace-open.ts'],
        ['syncExplorerActive', 'shell/workspace/workspace-open.ts'],
        ['currentSessionScopeRoot', 'shell/workspace/workspace-open.ts'],
        ['workspaceMarkOpened', 'shell/workspace/workspace-open.ts'],
        // MB11 部分：quick-switch 窗口/草稿层数据源拆出
        ['refreshWindowSwitchEntries', 'shell/palette/quick-switch-entries.ts'],
        ['windowSwitchEntries', 'shell/palette/quick-switch-entries.ts'],
        ['refreshScratchEntries', 'shell/palette/quick-switch-entries.ts'],
        ['scratchMtimeText', 'shell/palette/quick-switch-entries.ts'],
        ['scratchSwitchEntries', 'shell/palette/quick-switch-entries.ts'],
        // MB10：关窗/退出确认拆出
        ['closeReasonsText', 'shell/windows/window-close.ts'],
        // MB11 另一半：结构树复制/导出 + 文件剪贴板动作拆出
        ['copyText', 'editor/structure/structure-tree-actions.ts'],
        ['copyStructureTree', 'editor/structure/structure-tree-actions.ts'],
        ['exportStructureTree', 'editor/structure/structure-tree-actions.ts'],
        ['showInFolder', 'editor/structure/structure-tree-actions.ts'],
        ['copyStructuredDir', 'editor/structure/structure-tree-actions.ts'],
        ['exportStructuredDir', 'editor/structure/structure-tree-actions.ts'],
        // MB15 部分：导航条目采集/跳转归入 nav-history
        ['navCaptureCursor', 'editor/nav-history.ts'],
        ['navJumpToEntry', 'editor/nav-history.ts'],
        // MB8：菜单条目树拆出
        ['menuItems', 'shell/titlebar/menu-items.ts'],
        // MB5 部分：独立调试控制台 / 终端窗口启动编排拆出
        ['notifyConsoleWindow', 'shell/windows/dev-window-modes.ts'],
        ['startConsoleWindowMode', 'shell/windows/dev-window-modes.ts'],
        ['startTerminalWindowMode', 'shell/windows/dev-window-modes.ts'],
        // （侧栏过滤框）：显隐 / 聚焦 / 防抖 / Escape 归文件树域
        ['toggleSidebarFilter', 'explorer/sidebar-filter.ts'],
    ];
    const offenders = movedOut
        .filter(([name]) => new RegExp('^\\s*(async\\s+)?function\\s+' + name + '\\s*\\(', 'm').test(mainCode))
        .map(([name, target]) => name + '  ← 应留在 ' + target);
    assert.deepEqual(offenders, [],
        '这些实现已迁到独立模块，不要再写回 main.js（组合根只做接线，不放域逻辑）：\n'
        + offenders.join('\n'));
});

test('依赖必须传函数形状（传 getter 属性会在运行时炸）', () => {
    // 模块内部统一写 `deps.xxx()`。若 main.js 传 `get xxx() { return obj }`，
    // 那么 deps.xxx 是对象，deps.xxx() 就是「对象当作函数调用」→ TypeError。
    // 这个 bug 曾经 npm test 全绿却让应用启动即崩，所以必须有这条断言。
    //
    // 只在 createViewRoot / createWipeguardRoots 的实参块里检查——main.js 别处
    // 有大量合法的 getter 注入（bridgeUI / titlebarPopovers / contextMenu…），全局匹配会误伤。
    // 用花括号配对取块，不能用固定长度切片（会越界到下一个函数）。
    function factoryBlock(factory) {
        const at = mainCode.indexOf(factory + '({');
        assert.ok(at > 0, '找不到 ' + factory + ' 的接线');
        let depth = 0;
        for (let i = at + factory.length; i < mainCode.length; i++) {
            const ch = mainCode[i];
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) return mainCode.slice(at, i + 1);
            }
        }
        assert.fail(factory + ' 的接线块没闭合');
        return '';
    }
    const joined = factoryBlock('createViewRoot') + '\n' + factoryBlock('createWipeguardRoots') +
        '\n' + factoryBlock('createAppActionContext');
    assert.ok(!/\bget\s+\w+\s*\(\)\s*\{/.test(joined),
        '这三个模块的接线不能用 getter 属性：模块契约是「函数」形式（deps.xxx()）。'
        + '传 getter 会让 deps.xxx 直接是值，deps.xxx() 抛 TypeError —— '
        + '而这在 npm test / typecheck / node --check 里都看不出来。改用 `xxx: () => yyy`。');
    // 正向确认：关键依赖确实是函数形状
    for (const key of ['windowWorkspace', 'explorer', 'normalizeWsKey', 'refreshGitStatus']) {
        assert.match(joined, new RegExp('\\b' + key + ':\\s*(\\(\\)\\s*=>|\\()'),
            'deps.' + key + ' 必须以函数形式接线');
    }
    // refreshGitStatus / memoWorkspaceChanged 特别容易多包一层闭包：
    // `() => () => refreshGitStatus` 会让模块拿到恒真的函数工厂，真正的刷新从未执行。
    assert.ok(!/refreshGitStatus:\s*\(\)\s*=>\s*\(\)\s*=>/.test(joined),
        'refreshGitStatus 不要写成 `() => () => xxx`：模块拿到的是函数工厂而非函数，'
        + 'typeof === "function" 恒真，但真正的刷新从未执行（静默失效）');
});

test('createAppPagesNav 接线也是函数形状（应用页面搜索面板）', () => {
    // 同上：新拆出的 app-pages-nav 模块契约同样是 deps.xxx()。它不在上面 joined 的
    // 三工厂之列，单独钉死，避免误写成 getter 后启动即崩却测试全绿。
    const at = mainCode.indexOf('createAppPagesNav({');
    assert.ok(at > 0, '找不到 createAppPagesNav 的接线');
    let depth = 0;
    let block = '';
    for (let i = at + 'createAppPagesNav'.length; i < mainCode.length; i++) {
        const ch = mainCode[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) { block = mainCode.slice(at, i + 1); break; }
        }
    }
    assert.ok(block, 'createAppPagesNav 的接线块没闭合');
    assert.ok(!/\bget\s+\w+\s*\(\)\s*\{/.test(block), 'createAppPagesNav 的 deps 不能用 getter 属性');
    for (const key of ['settings', 'actions', 'openPage']) {
        assert.match(block, new RegExp('\\b' + key + ':\\s*(\\(\\)\\s*=>|\\([^)]*\\)\\s*=>)'),
            'deps.' + key + ' 必须以函数形式接线');
    }
});

test('活动栏普通按钮绑定留在 shell/titlebar/activity-bar.ts（组合根只留接线）', () => {
    assert.match(mainCode, /installActivityBarBindings\(\{/,
        'main.ts 应通过 installActivityBarBindings 装配活动栏普通按钮');
    // 运行按钮 / 运行配置菜单 / 「更多」菜单的**点击绑定**是组合根职责，仍应留在这里
    //（运行按钮状态的判定在 run-button.ts，「更多」的条目组装在 activity-bar.ts）。
    for (const id of ['tbRun', 'tbRunConfig', 'abMore']) {
        assert.match(mainCode, new RegExp('els\\.' + id + '\\.addEventListener'),
            'els.' + id + ' 的绑定应留在组合根（运行按钮状态 / 运行配置 / 更多菜单不属于迁移范围）');
    }
    const migrated = ['abFiles', 'abStructure', 'abGit', 'abChats', 'abDatabase', 'abMaven',
        'abTerminal', 'abGitGraph', 'abDebug', 'abMemo', 'editorCollapseStrip', 'abAppPages',
        'abSettings', 'abAbout'];
    const regressed = migrated.filter((id) => new RegExp('els\\.' + id + '\\.addEventListener').test(mainCode));
    assert.deepEqual(regressed, [],
        '这些按钮的点击绑定已迁到 activity-bar.ts，不要再写回组合根（新增入口改映射表）');
});

test('activity-bar 模块能用函数形状 deps 跑通（运行时契约）', () => {
    const handlers = new Map();
    // 轻量 DOM 桩：只实现 addEventListener（被测代码也只绑 click），
    // 形状对不上完整 HTMLElement → 返回 any
    const element = (id): any => ({
        addEventListener: (type, handler) => {
            assert.equal(type, 'click');
            handlers.set(id, handler);
        },
    });
    const clicked = [];
    installActivityBarBindings({
        elements: {abFiles: element('abFiles'), abTerminal: element('abTerminal'), abAbout: element('abAbout')},
        actions: {
            toggleSidebarView: (view) => clicked.push('sidebar:' + view),
            toggleDockView: (view) => clicked.push('dock:' + view),
            openMemoTab: () => clicked.push('memo'),
            toggleEditorCollapsed: () => clicked.push('collapse'),
            toggleAppPagesPanel: () => clicked.push('appPages'),
            openSettings: (pane) => clicked.push('settings:' + pane),
        },
    });
    handlers.get('abFiles')();
    handlers.get('abTerminal')();
    handlers.get('abAbout')();
    assert.deepEqual(clicked, ['sidebar:files', 'dock:terminal', 'settings:about'],
        '动作必须是函数形状（deps.actions.xxx 可直接调用），且按钮映射到目标视图 / 设置 pane');
});

test('侧栏过滤框接线：控制器在 explorer 域，组合根只创建 + 原位置 install', () => {
    assert.match(mainCode, /createSidebarFilter\(\{/, 'main.ts 应通过 createSidebarFilter 接线');
    assert.match(mainCode, /sidebarFilterUi\.install\(\)/, 'install() 的调用点要保留（监听注册时点与拆分前一致）');
    assert.match(mainCode, /onToggleFilter:\s*sidebarFilterUi\.toggle/,
        'createExplorer 的 onToggleFilter 应指向控制器');
    for (const pattern of [/els\.sbFilter\s*\.addEventListener\('input'/, /els\.sbFilter\s*\.addEventListener\('keydown'/]) {
        assert.ok(!pattern.test(mainCode), '过滤框的 input/keydown（含防抖与 Escape）已迁到 sidebar-filter.ts，不要再写回组合根');
    }
});

test('sidebar-filter 模块能用函数形状 deps 跑通（运行时契约）', () => {
    const calls = [];
    // 轻量 DOM 桩：只实现 sidebar-filter 读的 value / classList / 焦点与选中，
    // 形状对不上完整 HTMLInputElement → 返回 any
    const el = (): any => ({
        value: '',
        classList: {contains: () => true, toggle() {}},
        setAttribute() {}, focus() {}, select() {}, addEventListener() {},
    });
    const ui = createSidebarFilter({
        row: el(), input: el(), button: el(),
        getTree: () => ({setFilter: (text) => calls.push(text)}),
    });
    ui.toggle(false);
    assert.deepEqual(calls, [''], '收起应把当前树上的过滤词清掉（deps.getTree 是函数形状）');
});

test('view-root 模块能用函数形状 deps 跑通（运行时契约）', () => {
    const vr = createViewRoot(viewDeps());
    // 四个入口都要真的调一遍——这正是第一版守卫缺的那一步。
    assert.doesNotThrow(() => vr.currentRoot(), 'currentRoot 必须可调用');
    assert.equal(vr.currentRoot(), 'D:/repo', '单工作区下 currentRoot = 窗口绑定根');
    assert.doesNotThrow(() => vr.followActiveSession(), 'followActiveSession 必须可调用（面板为 null 时安全返回）');
    assert.doesNotThrow(() => vr.installSessionFollow(), 'installSessionFollow 必须可调用（面板为 null 时安全返回）');
    // 首次换根：lastFocusedRoot 初始为空，所以不短路
    assert.equal(vr.applyViewRoot('D:/other'), true, '首次换根应当返回 true');
    assert.equal(vr.lastFocusedRoot, 'D:/other', '换根后视图跟随根更新');
    // 同根再调：短路返回 false（这条曾被写反，正是「同根短路」的语义核心）
    assert.equal(vr.applyViewRoot('D:/other'), false, '同根应当短路返回 false');
    // 空根 = 保持树不动 + 标「借来的根」
    assert.equal(vr.applyViewRoot(''), false, '空根不换树，返回 false');
    assert.equal(vr.viewRootOrphan, true, '空根且已有跟随根 → 标记为借来的根');
});

test('wipeguard-roots 模块能用函数形状 deps 跑通（运行时契约）', () => {
    const vr = createViewRoot(viewDeps());
    const wg = createWipeguardRoots({
        backend: () => null,
        wipeguardCtrl: () => null,
        currentSessionScopeRoot: () => '',
        explorer: () => null,
        currentRoot: () => vr.currentRoot(),
        normalizeWsKey: (ws) => String(ws == null ? '' : ws).toLowerCase(),
    });
    assert.doesNotThrow(() => wg.currentWatchRoot(), 'currentWatchRoot 必须可调用');
    assert.doesNotThrow(() => wg.syncWorkspaceWatcher(), 'syncWorkspaceWatcher 必须可调用（backend 为 null 时安全返回）');
    assert.doesNotThrow(() => wg.watchWipeguardRoot(''), '空根不该炸');
    assert.doesNotThrow(() => wg.releaseWipeguardWatch('D:/repo'), '未登记的根不该炸');
    assert.doesNotThrow(() => wg.unwatchWipeguardRoot('D:/repo'), '未登记的根不该炸');
    // 冷却语义：首次放行（返回 false 并记账），冷却期内拦截（true），过期后放行
    assert.equal(wg.tryMarkNotify('k', 1000, 100), false, '首次不在冷却期 → 放行');
    assert.equal(wg.tryMarkNotify('k', 1050, 100), true, '冷却期内 → 拦截');
    assert.equal(wg.tryMarkNotify('k', 1200, 100), false, '过期后 → 放行');
});

test('app-action-context 模块能用函数形状 deps 跑通（运行时契约）', () => {
    const docs = [{id: 'd1', name: 'a.json', path: 'D:/repo/a.json', mode: 'code'}];
    const mod = createAppActionContext({
        docs: () => docs,
        file: () => docs[0],
        findDocByPath: (p) => docs.find((d) => d.path === p) || null,
        currentRoot: () => 'D:/repo',
        aiPanel: () => null,
        aiGroupRuntime: () => null,
        backend: () => null,
    });
    // 关键入口真跑一遍——静态文本匹配抓不到 deps 契约错
    assert.equal(mod.appActionDocInfo(docs[0]).path, 'D:/repo/a.json');
    assert.equal(mod.appActionDocInfo(null), null);
    assert.equal(mod.appActionResolveDoc('active').path, 'D:/repo/a.json', 'active 应解析到 file');
    assert.equal(mod.appActionResolveDoc('D:/repo/a.json').path, 'D:/repo/a.json', '路径应走 findDocByPath');
    assert.equal(mod.appActionWorkspacePath('sub/b.json'), 'D:/repo\\sub/b.json', '相对路径按当前根解析');
    assert.equal(mod.appActionWorkspacePath('D:/abs.json'), 'D:/abs.json', '绝对路径原样返回');
    assert.equal(mod.appTabViewOf(docs[0]), null, '文件标签不是虚拟视图');
    assert.deepEqual(mod.appTabViewOf({name: '计划', viewKind: 'plan', path: null}),
        {kind: 'plan', label: '计划文档', name: '计划'});
    assert.throws(() => mod.appActionAIConfig(), /AI 面板未初始化/, '面板未初始化应明确报错');
    assert.throws(() => mod.appActionResolveGroup('x'), /群聊运行时未初始化/);
});

test('函数形契约的接线不能用 getter 属性（胶水尾巴四组的新模块）', () => {
    // 实测：给 run-button 的 button、editor-zoom 的 editorEl 写成 `get button() {…}`
    // → deps.button 是元素而不是函数，启动即 TypeError。typecheck 拦不住（els 的成员是 any），
    // 单元测试也拦不住（测试里写的是函数形），只有真实起窗的冒烟抓住了前一处，后一处是复查发现的。
    // 凡是模块契约声明为函数的键，组合根必须以箭头 / 简写函数接线，这里逐键钉死。
    const contracts = {
        createAiSessionFocus: ['aiPanel', 'getPanel', 'flash'],
        createPaletteActions: ['menuItems', 'getAiPanel', 'toggleAIPanel', 'toggleBookmark', 'getReadingMode',
            'jumpBookmark', 'clearCurrentDocBookmarks', 'openJsonQuery', 'openDiffDialog', 'openSchemaValidation',
            'setMdPreviewWidth', 'getPluginCommands', 'pluginCommandEnv', 'runPluginCommand'],
        createDocCreate: ['docs', 'createDoc', 'activateDoc'],
        createRunButtonSync: ['button', 'getSettings', 'getFile', 'syncRunConfigWidget'],
        installEditorZoom: ['editorEl', 'getMode', 'getFile', 'isSvgDoc', 'zoomCsvTable', 'zoomImageBy',
            'zoomSvgRenderBy', 'getEditorFont', 'setEditorFont', 'onZoomSettled'],
    };
    function blockOf(factory) {
        const at = mainCode.indexOf(factory + '({');
        assert.ok(at > 0, '找不到 ' + factory + ' 的接线');
        let depth = 0;
        for (let i = at + factory.length; i < mainCode.length; i++) {
            const ch = mainCode[i];
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) return mainCode.slice(at, i + 1);
            }
        }
        assert.fail(factory + ' 的接线块没闭合');
        return '';
    }
    for (const [factory, keys] of Object.entries(contracts)) {
        const block = blockOf(factory);
        for (const key of keys) {
            assert.ok(!new RegExp('(^|\\n)\\s*get\\s+' + key + '\\s*\\(').test(block),
                factory + ' 的 ' + key + ' 是函数形契约：不能写成 `get ' + key + '() {…}`'
                + '（deps.' + key + ' 会是值而不是函数，调用时抛 TypeError）');
            assert.ok(new RegExp('(^|\\n)\\s*' + key + '\\s*[:(,]').test(block),
                factory + ' 的接线里找不到 ' + key);
        }
    }
});

test('main.ts 内容行只减不增', () => {
    assert.ok(mainLines <= MAIN_BASELINE_LINES,
        'main.ts 内容行现有 ' + mainLines + ' 行，超过基线 ' + MAIN_BASELINE_LINES + ' 行。\n'
        + '守卫的目的是防止域逻辑写进组合根：新增逻辑请放进对应域模块（拆子模块），'
        + '组合根只保留接线（函数注入 / 事件订阅 / 初始化顺序）。');
});

test('窗口生命周期与 AI 启动不回流，组合根只接线', () => {
    assert.match(mainCode, /createWindowLifetime\(window, appEvents\)/);
    assert.match(mainCode, /installWindowCommands\(\{\s*appEvents: scopedEvents/);
    assert.match(mainCode, /installWorkspaceEvents\(\{\s*appEvents: scopedEvents/);
    assert.match(mainCode, /installWindowShutdown\(\{\s*lifetime: windowLifetime/);
    assert.match(mainCode, /windowLifetime\.add\(subscribeBrowserEvents\(/);
    assert.match(mainCode, /if \(!window\.__aiFloatWindow\) aiStartup\.startOrchestration\(\)/);
    assert.match(mainCode, /installSessionFollow\(windowLifetime\.add\)/);
    assert.doesNotMatch(mainCode, /appEvents\.(?:onWindow|onApp|onWorkspace)\('(?:app-open-ai-session|app-graceful-quit|workspace-changed)'/);
    assert.doesNotMatch(mainCode, /function (?:ensureOrchestrationHost|ensureAiPanel)\(|subscribeAIPanelEvents\(|\.settleForShutdown\(/);
});

test('视图跟随：晚建面板只订阅一次，窗口析构时退订，可重装', () => {
    const callbacks = new Set<unknown>();
    const cleanups: Array<() => void> = [];
    const register = (off: () => void) => cleanups.push(off);
    let panel: any = null;
    const view = createViewRoot(viewDeps({aiPanel: () => panel}));
    assert.equal(view.installSessionFollow(register), false);
    panel = {bridgeOnSessionSwitch(listener: unknown) {
        callbacks.add(listener);
        return () => { callbacks.delete(listener); };
    }};
    assert.equal(view.installSessionFollow(register), true);
    assert.equal(view.installSessionFollow(register), true);
    assert.equal(callbacks.size, 1);
    assert.equal(cleanups.length, 1);
    cleanups.pop()!();
    assert.equal(callbacks.size, 0);
    assert.equal(view.installSessionFollow(register), true);
    assert.equal(callbacks.size, 1);
    cleanups.pop()!();
});
