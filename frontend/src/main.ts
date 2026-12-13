import {createEditorCollapse} from './editor/engine/editor-collapse.ts';
import {createAiPanelHost} from './shell/ai-panel-host.ts';
import {createAppPagesHost} from './shell/app-pages-host.ts';
import {buildAIPanelDeps} from './shell/ai-panel-deps.ts';
import 'katex/dist/katex.min.css';
import {DocService} from './state/doc-service.ts';
import {Container} from './core/ui/container.ts';
import {WorkspaceService} from './state/workspace-service.ts';
import {SettingsService} from './state/settings-service.ts';
import {NotifyService} from './state/notify-service.ts';
import {UiShellService} from './state/ui-shell-service.ts';
import {AIPromptCacheService} from './state/ai-prompt-cache-service.ts';
import {AIUserQuestionsService} from './state/ai-user-questions-service.ts';
import {createMenuItems} from './shell/titlebar/menu-items.ts';
import {createAppMiscActions} from './shell/actions/app-action-misc.ts';
import {createAppPluginAgentActions} from './shell/actions/app-action-plugin-agent.ts';
import {createAppSessionActivityActions} from './shell/actions/app-action-session-activity.ts';
import {createAppSettingsActions} from './shell/actions/app-action-settings.ts';
import {createAppBrowserMemoActions} from './shell/actions/app-action-browser-memo.ts';
import {createAppViewActions} from './shell/actions/app-action-view.ts';
import {createAppTabActions} from './shell/actions/app-action-tabs.ts';
import {createAppReadActions} from './shell/actions/app-action-read.ts';
import {createDevWindowModes} from './shell/windows/dev-window-modes.ts';
import {createStructureTreeActions} from './editor/structure/structure-tree-actions.ts';
import {installWindowCloseHandlers} from './shell/windows/window-close.ts';
import {createQuickSwitchEntries} from './shell/palette/quick-switch-entries.ts';
import {els} from './shell/windows/dom-refs.ts';
import {APP_SETTING_RULES} from './core/setting-rules.ts';
import './core/range-fill.ts'; // 滑杆自绘的填充比例同步（--slider-fill，见 core/range-fill.ts 头注）
// 全局样式按原 style.css 的行序拆成 8 个文件（2026-12 P4）。
// **顺序不能改**：CSS 靠后出现的同名规则优先级更高，顺序一变层叠就会变。
// 生产环境仍是单个 bundle（Vite 打包），拆分只影响源码定位，不影响运行时。
import './styles/base.css';         // @font-face + :root 变量（必须最先）
import './styles/tokens.css';       // L0 几何令牌（主题无关，紧跟 base 之后）
import './styles/app.css';          // 主应用布局
import './styles/ai.css';           // AI 助手面板全族
import './styles/terminal.css';     // 终端独立窗口
import './styles/writing.css';      // 写作模式
import './styles/settings.css';     // 设置页 + 表单控件 + 应用页面
import './styles/onboarding.css';    // 首次启动向导 + 首屏示意图
import './styles/overlay.css';      // 浮层动画 + AI 群聊 + 辅助独立窗
import './styles/theme-light.css';  // 浅色主题覆盖（必须最后）
import './reading.css';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import {detectFormat, formats, isSupportedFile, pluginFormats} from './core/formats.ts';
import {allFormatDefs, defaultFormatSettings, createDefaultSettings} from './core/format-settings.ts';
import {installTooltip, setTooltipActionHandler} from './core/ui/tooltip.ts';
import {createExplorer} from './explorer/explorer.ts';
import {createOnboardingView, installOnboardingInputLock} from './onboarding/onboarding-view.ts';
import {desktopNotifyTargets} from './ai/core/ai-notify-policy.ts';
import {createSidebarFilter} from './explorer/sidebar-filter.ts';
import {createStructurePanel, parseStructureWithOutline} from './editor/structure/structure.ts';
import {createDocSave} from './editor/doc-save.ts';
import {createDocCreate} from './editor/tools/doc-create.ts';
import {installEditorZoom} from './editor/tools/editor-zoom.ts';
import {installUndoGuard} from './editor/undo-guard.ts';
import {createDocOpen} from './shell/workspace/doc-open.ts';
import {createWorkspaceCrumbs, projectBadgeText} from './shell/workspace/workspace-crumbs.ts';
import {createWorkspaceOpen} from './shell/workspace/workspace-open.ts';
import {createContextMenu, inSubmenuCone, pointInRect, SUBMENU_CONE_CLOSE_DELAY_MS} from './core/ui/contextmenu.ts';
import {bindEditableContextMenuFallback} from './core/ui/edit-menu.ts';
import {copyImageBlobToClipboard} from './core/image-clipboard.ts';
import {copyTextToClipboard} from './core/clipboard.ts';
import {kvGetJson} from './core/kv-store.ts';
import {pathKey} from './core/event-scope.ts';
import {SETTINGS_KEY} from './core/storage-keys.ts';
import {prepareImagePayload} from './ai/tools/ai-image-encode.ts';
import {normalizeTermText} from './ai/tools/ai-terminal-tools.ts';
import {createAICognitionPage} from './ai/settings/ai-cognition-page.ts';
import {createAppPagesNav} from './shell/app-pages-nav.ts';
import {pickPreviewKind} from './editor/views/preview-window-view.ts';
import {createAuxWindowModes} from './shell/windows/aux-window-modes.ts';
import {CODE_SHOT_RADII, CODE_SHOT_SCALES} from './core/code-shot.ts';
import {createDebugConsole} from './terminal/debugconsole.ts';
import {createActivityLog} from './core/activity-log.ts';
import {createDbUi} from './db/db-ui.ts';
import {createMavenPanel} from './maven/maven-panel.ts';
import {createDbTableTabView, createDbConsoleTabView, createDbRedisKeyTabView} from './db/views/db-tab-views.ts';
import {devtoolsPageMounters} from './devtools/mounters.ts';
import {configureDbSessions} from './db/model/db-sessions.ts';
import {createDbAppActions} from './db/views/db-app-actions.ts';
import {iconSvg, renderMenuIcon} from './core/icons.ts';
import {mountStaticSelects} from './core/ui/controls/select-dropdown.ts';
import {createPalette} from './shell/palette/palette.ts';
import {createPaletteActions} from './shell/palette/palette-actions.ts';
import {createAIPanel} from './ai/ai-panel.ts';
import {createAIWipeguard, WIPEGUARD_NOTIFY_COOLDOWN_MS, WIPEGUARD_SNAPSHOT_INTERVAL_MS, normalizeWsKey} from './ai/security/ai-wipeguard.ts';
import {decideAutoCollapse, shouldExpandEditorOnTab} from './ai/chat/ai-auto-collapse.ts';
import {createReadingMode} from './reading/reading.ts';
import {repairJson} from './core/json/jsonrepair.ts';
import {fileIconSpec} from './core/fileicons.ts';
import {themeRegistry} from './core/theme/theme-registry.ts';
import {BUILTIN_FILE_TYPES, defaultNewFileMenu, fileTypeMenuItem, normalizeNewFileMenu, newFileTypeMenuItems, createRememberScratchExt} from './explorer/new-file-menu.ts';
import {queryJsonPath} from './core/json/jsonpath.ts';
import {unifiedDiff} from './core/diff.ts';
import {validateJsonSchema} from './core/json/jsonschema.ts';
import {getPluginCommands, getPluginCommandClassifiers, getPluginHookBus, getPluginLoadErrors, loadPlugins} from './plugin/plugins.ts';
import {commandAppliesTo, evalCommandWhen, matchCommandShortcut} from './plugin/commands/plugin-commands-model.ts';
import * as pluginToolsMod from './plugin/registries/plugin-tools.ts';
import {createServiceWriteAttribution, offlineVoiceEngine} from './plugin/registries/plugin-services.ts';
import {mountBuiltinVoiceInput} from './ai/voice/voice-input.ts';
import * as pluginHostWiring from './plugin/plugin-host-wiring.ts';
import {fileDecoratorsForPath} from './plugin/host/plugin-consumers.ts';
import {createPluginImporter} from './plugin/plugin-importer.ts';
import {createPluginCommandHost} from './plugin/commands/plugin-command-host.ts';
import {createPluginUpdateCheck} from './plugin/update/plugin-update-check.ts';
import {createMarkdownRenderer} from './core/render/markdown.ts';
import {
    showPatchView, hidePatchView, disposePatchView, refreshPatchView,
    patchViewSnapshot, setPatchTargetRoot, repreviewPatchView,
} from './editor/patch-view.ts';

import termsText from '../../docs/legal/terms.md?raw';
import privacyText from '../../docs/legal/privacy.md?raw';
import {createBridgeUI} from './bridge/bridge-ui.ts';
import {createOrchestrationHost} from './orchestration/orchestration-ui.ts';
import './orchestration/orchestration.css';
// 桌面控制标签页（段列表 + 操作流水，每会话一个）
import './ai/desktop/desktop-ops.css';
import {createAIGroupWiring} from './ai/group/ai-group-wiring.ts';
// app_control 代建智能体 / 群聊：数据层纯函数（模型清单/关键词解析/校验/群草稿）+ 唯一 id 生成
import {agentsUpsert, listModelOptions, resolveModelByKeyword} from './ai/agent/ai-agent-model.ts';
import {buildGroupDraft} from './ai/group/ai-group-model.ts';
import {isOfficialPluginSource, pluginInstallRoute, pluginUninstallRoute} from './ai/security/ai-app-approval.ts';
import {buildActionApprovalSpec} from './core/action-approval-spec.ts';
import {
    applySettingsValue, buildSettingsTree, coerceSettingsValue,
    describeSettingsInput, describeSettingsValue, findSettingsRow, settingsRowSnapshot,
} from './settings/runtime/settings-tree.ts';
import {aiNowId, AI_DEFAULT_SYSTEM_PROMPT} from './ai/core/ai-constants.ts';
import {createCursorThemes} from './shell/cursor-themes.ts';
import {createTerminalUI} from './terminal/terminal-ui.ts';
import {createFormatConvert} from './editor/tools/format-convert.ts';
import {createUpdateCheck} from './shell/update/update-check.ts';
import {createAppLinks} from './shell/workspace/app-links.ts';
import {createPropertiesUI} from './shell/properties-ui.ts';
import {createSessionRestore} from './shell/sessions/session-restore.ts';
import {createNamedSessionStore} from './shell/sessions/named-session-store.ts';
import {createNamedSessions} from './shell/sessions/named-sessions.ts';
import {createNamedSessionUI} from './shell/sessions/named-session-ui.ts';
import {createBrowserTabRestore} from './shell/sessions/browser-tab-restore.ts';
import {decideSessionOpen} from './ai/session/ai-session-scope.ts';
import {createAppActions} from './shell/actions/app-actions.ts';
import {createFileDropRouter} from './shell/drop/file-drop-router.ts';
import {installDropHighlightFallback} from './shell/drop/file-drop-highlight.ts';
import {installInternalDrop} from './shell/drop/internal-drop.ts';
import {createQuickSwitch} from './shell/palette/quick-switch.ts';
import {createSchemaPanel} from './editor/tools/schema-panel.ts';
import {createDiffDialog} from './editor/tools/diff-dialog.ts';
import {createJsonQuery} from './editor/tools/json-query.ts';
import {createGlobalSearch} from './explorer/global-search.ts';
import {createShiftDoubleTap} from './core/ui/shift-double-tap.ts';
import {keymap, comboSpecFromText} from './core/keymap.ts';
import {DOUBLE_SHIFT, getShortcut} from './core/keybindings.ts';
import {createEditorKeybindings} from './editor/engine/editor-keybindings.ts';
import {createContentLayer} from './editor/engine/content-layer.ts';
import {refreshCompletionSettings} from './editor/engine/editor-completion.ts';
import {createApplyCompletionSettingsToAllDocs} from './editor/tools/format-completion.ts';
import {createMessageCenter} from './shell/message-center.ts';
import {createFailureNotifier} from './shell/failure-notifier.ts';
import {createPluginTaskRuntime} from './plugin/host/plugin-task-runtime.ts';
import {createFindBar} from './editor/find-bar.ts';
import {createActivityPane} from './settings/panes/activity-pane.ts';
import {createSettingsPanePatches} from './settings/panes/settings-pane-patches.ts';
import {createSettingsPaneStorage} from './settings/panes/settings-pane-storage.ts';
import {createSettingsPaneUsageStats} from './settings/panes/settings-pane-usage-stats.ts';
import {mountOrchestrationSettings} from './settings/panes/settings-pane-orchestration.ts';
import {createSettingsPaneAppPages} from './settings/panes/settings-pane-app-pages.ts';
import {createSettingsPaneWipeguard} from './settings/panes/settings-pane-wipeguard.ts';
import {createSettingsPanePlanCleanup} from './settings/panes/settings-pane-plan-cleanup.ts';
import {createSettingsPaneNewFileMenu} from './settings/panes/settings-pane-new-file-menu.ts';
import {createSettingsPaneLifecycle} from './settings/panes/settings-pane-lifecycle.ts';
import {createLifecycleHooks} from './shell/lifecycle-hooks.ts';
import {analyzeDangerousCommand} from './ai/security/ai-command-rules.ts';
// 「计划文件」区块的纯函数（解析 / 分类 / 总量）从这里注入 settings 域：settings 不 import ai 域
import * as planCleanupCore from './ai/core/plan-cleanup.ts';
import {createStorageAutoClean} from './settings/runtime/storage-autoclean.ts';
import {createSettingsPaneExternalTools} from './settings/panes/settings-pane-external-tools.ts';
import {createMenuBar} from './shell/titlebar/menu-bar.ts';
import {installTitlebarWindowControls} from './shell/titlebar/window-controls.ts';
import {applySessionBadge, applyActivityBarOrder, buildMoreMenuItems, installActivityBarBindings, installActivityBarReorder} from './shell/titlebar/activity-bar.ts';
import {normalizeActivityBarOrder} from './core/ui/activity-bar-order.ts';
import {createRunButtonSync} from './shell/titlebar/run-button.ts';
import {createShortcutRouter} from './shell/palette/shortcut-router.ts';
import {createGlobalKeydown} from './shell/global-keydown.ts';
import {subscribeTerminalEvents} from './shell/terminal-events.ts';
import {subscribeBrowserEvents} from './shell/browser-events.ts';
import {createBrowserElementPickController} from './editor/views/browser-element-pick-controller.ts';
import {elementAttachmentOf, normalizeElementPayload} from './ai/chat/ai-element-attachment.ts';
import {subscribeAIPanelEvents} from './shell/ai-panel-events.ts';
import {createBookmarkUi} from './editor/bookmarks/bookmark-ui.ts';
import {createWindowModes} from './shell/windows/window-modes.ts';
import {createRootSwitch} from './shell/windows/root-switch.ts';
import {createModeSwitch} from './shell/mode-switch.ts';
import {createTitlebarPopovers} from './shell/titlebar/titlebar-popovers.ts';
import {createSettingsUI} from './settings/settings-ui.ts';
import {uiFonts, editorFonts, cjkFonts} from './settings/controls/settings-fonts.ts';
import {normalizeSettings} from './settings/runtime/settings-normalize.ts';
import {bindSettingsControls} from './settings/runtime/settings-bindings.ts';
import {CODE_STYLE_AUTO} from './settings/controls/code-styles.ts';
import {createWritingUI} from './editor/writing/writing-ui.ts';
import {registerAgentPreset, unregisterAgentPresetsByOwner, revokeAllPluginAgentPresets, countPresetGrantsByOwner, revokePresetGrantsByOwner} from './ai/agent/ai-agent-preset-registry.ts';
import {createStructurePanelController} from './editor/structure/structure-panel.ts';
import {createEditorMenus} from './editor/menus/editor-menus.ts';
import {createMarkdownLiveMenu} from './editor/menus/markdown-live-menu.ts';
import {dispatchMarkdownLiveKey} from './editor/views/markdown-live-keys.ts';
import {createJsonPathCopy} from './editor/tools/json-path-copy.ts';
import {createNavHistory, createNavCapture} from './editor/nav-history.ts';
import {createBatchConvert} from './editor/tools/batch-convert.ts';
import {createExplorerOps} from './explorer/explorer-ops.ts';
import {createEditorGroups} from './editor/editor-groups.ts';
import {bookmarkOverview, formatBookmarkListText} from './editor/bookmarks/bookmark-list.ts';
import {createBookmarkActions} from './editor/bookmarks/bookmark-actions.ts';
import {isDocReadOnly, isTabReadOnlyFixed, isTabReadOnlyLocked} from './core/readonly.ts';
import {listScratchDrafts, isScratchPath, scratchDir} from './core/scratch.ts';
import {tabKindOf, shouldStowBrowserDocOnClose} from './core/tab-kinds.ts';
import {APP_PAGES, appPageGroups, appPageOf, setPluginPageResolver} from './core/app-pages.ts';
import {overlayStack} from './core/ui/overlay-stack.ts';
import {createDialogDrag} from './core/ui/dialog-drag.ts';
import {loadWailsRuntime, createRuntimeAdapter, createBackendProxy} from './core/wails-runtime.ts';
import {createAppEventBridge, setAppEventBridge} from './core/app-events.ts';
import {isMultiWorkspace, configureMultiProbe} from './core/root-scope.ts';
import {createWorkspaceHiddenCtl} from './shell/workspace/workspace-hidden-ctl.ts';
import {createAiSessionFocus} from './shell/sessions/ai-session-focus.ts';
import {createViewRoot} from './shell/windows/view-root.ts';
import {createWipeguardRoots} from './shell/workspace/wipeguard-roots.ts';
import {createAppActionContext, APP_ACTIONS, createAppStateActions} from './shell/actions/app-action-context.ts';
import {createAIToolRegistry, forwardEntries} from './ai/tools/ai-tool-registry.ts';
import {createAccountGroupAppActions} from './ai/config/ai-account-group-bridge.ts';
import {createSessionAppActions} from './ai/session/ai-session-app-actions.ts';

// 「当前是否多工作区窗口」的唯一判定注入点（core/root-scope.js 消费）。
// 全应用只有这里读 window.__harnessWindow 的**值**（其余地方一律 isMultiWorkspace()）。
// 那个全局变量仍是写入点（bridge-ui 启动恢复 / switchWindowMode 都会置位），
// 但读取收口到这一行——将来换形态（多根窗口等）只改这里。
configureMultiProbe(() => !!window.__harnessWindow);

// 向导优先拦截应用快捷键，其余时候由弹层栈先处理 Esc。
const onboardingRoot = document.getElementById('onboarding-view')!;
installOnboardingInputLock(onboardingRoot, window);
overlayStack.install(window);
mountStaticSelects();

// 对话框头部拖动（从 writing-mode.js 抽出）：事件委托覆盖静态 .dialog 族与动态创建的 AI 弹窗。
// .dialog 靠 translate(-50%,-50%) 居中，按下时需清 transform；AI 弹窗卡片靠 flex 居中，无需清。
createDialogDrag([
    {handle: '.dialog-head', exclude: '.dialog-close', clearTransform: true},
    {handle: '.ai-dialog-head', exclude: 'button'},
]).install(window);

window.addEventListener('error', (e: any) => {
    window.__modErr = (e.message || '') + ' @ ' + (e.filename || '').split('/').pop() + ':' + e.lineno + ':' + e.colno;
});

// 只读锁（状态栏按钮）：解锁/锁定成对语义，走注册表（.status-lock svg 由 CSS 统一 14px）
const UNLOCK_ICON = iconSvg('unlock');
const LOCK_ICON = iconSvg('lock');
const plainTextExtensions = new Set(['txt', 'log', 'conf']);

// Wails v3：没有 window.go 全局，绑定改为 /wails/runtime.js 的 Call.ByName。
// 加载失败 = 浏览器直开（mock 调试），走下方 mock 分支。
const wailsRuntime = await loadWailsRuntime();
const hasWails = !!wailsRuntime;

const mockScenario = new URLSearchParams(location.search);

let backend: any;
let rt: any = null;
let orchestrationHost: any = null; // 早于事件订阅：host 必须可被懒创建引用
if (hasWails) {
    rt = createRuntimeAdapter(wailsRuntime);
    backend = createBackendProxy(wailsRuntime.Call);
} else if ((import.meta as any).env?.DEV) {
    // vite dev 浏览器调试：动态加载 mock 后端（生产构建里这个分支被静态求值为 false，
    // chunk 不会产出，也就不会被 go:embed 打进 exe——dist 曾是 66 KB 的 mock-backend-*.js）
    const mock = await import('./dev/mock-backend.ts');
    backend = mock.mockBackend;
    if (mockScenario.has('winctl')) rt = mock.mockRt;
}
// 兼容仍直接读 window.runtime / window.go 的旧模块（ai-panel / reading / 插件）。
if (rt) window.runtime = rt;
if (backend && hasWails) window.go = {main: {App: backend}};
// 事件桥：所有 EventsOn 统一经这里，按 sender / 工作区 / ID 归属过滤
// （多窗口语义见 docs/finished-plans/wails-v3-event-filtering.md）。
let wailsWindowName: any = null;
if (hasWails && wailsRuntime) {
    try { wailsWindowName = await wailsRuntime.Window.Name(); } catch (e) {}
}
const appEvents = createAppEventBridge({
    rt,
    windowName: wailsWindowName,
    logf: (msg: any) => console.debug('[app-events]', msg),
});
window.__appEvents = appEvents;
// 回放早于桥创建就排队的域模块订阅（run-ui 等在模块顶层 mount）。
setAppEventBridge(appEvents);
// 暴露给插件作者与调试：生产环境插件同样可以直接访问 window.go
window.__backend = backend;
// 「关闭工作区」隐藏集合的宿主接线（实现在 shell/workspace-hidden-ctl.js）。
const workspaceHiddenCtl = createWorkspaceHiddenCtl(() => ({
    get rt() { return rt; },
    get appEvents() { return appEvents; },
    get aiPanel() { return aiPanel; },
    get isMultiWorkspace() { return isMultiWorkspace; },
    get workspaceFolder() { return wsSvc.folder; },
    get closeFolder() { return closeFolder; },
    get flash() { return flash; },
    get baseNameOf() { return baseNameOf; },
}));

// ===== 文件地图（组合根，按职责分区）=====
// 精确行号刻意不写在这里——会随改动漂移。按下面的分区标题 grep 定位；
// main.map.md 是脚本时代留下的冻结快照（生成器 2026-12 已删），行号不可信，只当分区清单看。
// 分区顺序（自上而下）：
//   启动期桥与早期钩子 → 日志与开发者模式 → 辅助独立窗 → appAction* 动作分发 → runAppAction
//   书签 / 便签 / 格式设置 / 新建文件菜单域接线 → 资源管理器 / 右键菜单 / 结构面板域接线
//   打开路径与文档操作 → 工作区与会话（换根 / watcher / wipeguard）→ 活动栏与 AI 面板
//   文档生命周期（新建 / 保存 / 重载）→ 应用页面导航 / 窗口切换 → 插件命令 / 命令面板注册表
//   菜单栏构造 → 查找状态 / 快捷键 → 跨窗口事件接线 → 浏览器标签同步 → 全局收尾
// 域逻辑优先在 frontend/src/<域>/ 找对应模块，本文件只做组合与少量确实共享闭包的逻辑。

// ===== 快捷便签：启动期事件（focus / workspace-changed / pagehide / initAIPanel）
// 可能早于 bridgeUI 的解构（约 5100 行）执行，一律先经这些早期 let 间接层，
// 解构完成后再绑真钩子——直接引用解构出的 const 会 TDZ。
let memoFocusHook: any = null;          // 窗口聚焦 → 全局便签静默对账
let memoWorkspaceEventHook: any = null; // workspace-changed → 工作区便签重读
let memoResourceEventHook: any = null;  // resource-changed → 全局便签目录监听重读
let memoFlushHook: any = null;          // 关窗 / 页面隐藏 → 冲掉防抖保存
let dbSidebarRenderHook: any = null;    // 侧栏切到「数据库」面板 → 重绘工作区清单（dbUi 建得晚，先挂 null）
let mavenUi: any = null, mavenSidebarRenderHook: any = null; // Maven 工具窗口（下方创建）与侧栏渲染钩子（间接层，建得晚）
let memoJumpHook: any = null;           // --memo CLI / app-open-memo 事件 → 定位跳转
let memoPendingFlag = false;       // 有未落盘修改（writing-ui 的 anyDirty 经 getter 读它）

let developerMode = false;

function formatLogArg(value: any) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || value.message || String(value);
    try {
        const text = JSON.stringify(value);
        return text === undefined ? String(value) : text;
    } catch (e) {
        return String(value);
    }
}

// 独立调试控制台窗口探测（异步尽早开始；普通窗口为 false）
const consoleWindowMode = (async () => {
    try {
        if (!(backend && backend.IsDebugConsoleWindow)) return false;
        return !!(await backend.IsDebugConsoleWindow());
    } catch (e) {
        return false;
    }
})();
let consoleWindowResolved: any = null; // true=独立窗口 false=普通窗口 null=未定

// 终端独立窗口探测（异步尽早开始；普通窗口为 false）
const terminalWindowMode = (async () => {
    try {
        if (!(backend && backend.IsTerminalWindow)) return false;
        return !!(await backend.IsTerminalWindow());
    } catch (e) {
        return false;
    }
})();

// 悬浮调试控制台（F12）：先于 console 捕获补丁创建，保证所有日志都能进面板
const debugConsole = createDebugConsole({
    // 停靠到底部面板容器（与终端共用），显示/隐藏由底部面板控制
    mount: document.getElementById('debug-view'),
    // 日志区右键菜单（复制 / 全选 / 复制全部 / 清空）：走全局菜单实例（惰性）
    showContextMenu: openCtxMenu,
    // 面板关闭按钮：收起底部面板
    onClose: () => {
        try { toggleTerminalPanel(false); } catch (e) {}
    },
    // 主窗口把日志批量转给独立窗口（共享中继文件）；独立窗口自身不转发
    relay: (entries: any) => {
        if (consoleWindowResolved !== false) return;
        try { backend.DebugConsoleAppend?.(entries)?.catch?.(() => {}); } catch (e) {}
    },
    onDetach: () => {
        try {
            if (!backend.OpenDebugConsoleWindow) {
                flash('当前版本不支持独立窗口', true);
                return;
            }
            Promise.resolve(backend.OpenDebugConsoleWindow())
                .catch((e: any) => flash('打开调试控制台窗口失败：' + e, true));
        } catch (e) {}
    },
    onExport: (name: any, text: any) => exportDebugConsoleLog(name, text),
    // 工具栏最右侧「开发者工具」图标：openDevTools 在下方 appLinks 解构（约 2904 行），
    // 这里只包一层箭头延迟求值，点击时它早已初始化；失败提示由 app-links 内部处理。
    onDevTools: () => {
        // 忽略原因：openDevTools 内部已 flash + logFrontend，同步抛出只会是 TDZ 未初始化
        try { (openDevTools as any)(); } catch (e) { /* 忽略原因：见上 */ }
    },
});

// 导出调试控制台日志：弹出保存对话框并写文件；取消时静默
async function exportDebugConsoleLog(name: any, text: any) {
    try {
        if (!backend.ExportDebugConsoleLog) {
            flash('当前版本不支持导出日志', true);
            return;
        }
        const path = await backend.ExportDebugConsoleLog(name, text);
        if (!path) return;
        flash('日志已导出：' + path);
    } catch (e) {
        flash('导出日志失败：' + e, true);
    }
}

// 独立调试控制台 / 终端窗口启动编排（MB5）：shell/dev-window-modes.ts。
// 这个 deps 字面量在主文件顶部求值，而 applySettings（createSettingsUI 返回，约 1100 行）、
// terminalMod（约 4590 行）与从它解构的 toggleTerminalPanel（约 4655 行）都在后面才定义——
// 裸标识符会在这里立即求值 → 模块顶层 TDZ，整个应用启动即崩。
// 与同文件其它 deps（main.js:507 / 1222 / 1355）一致，晚绑定的能力一律走 getter 延迟求值。
const devWindowModes = createDevWindowModes({
  backend, createContextMenu, createDebugConsole, iconSvg,
  get applySettings() { return applySettings; },
  get terminalMod() { return terminalMod; },
  get toggleTerminalPanel() { return toggleTerminalPanel; },
});
const {startConsoleWindowMode, startTerminalWindowMode} = devWindowModes;
consoleWindowMode.then((v: any) => { consoleWindowResolved = v; });
window.__debugConsole = debugConsole;

// 诊断日志单一入口：应用日志文件 + 调试台。此前它只写文件，模块里直接调
// logFrontend('warn'/'error') 的失败（如「会话保存失败」）在调试台里是黑箱，
// 排障时什么都看不到。fromConsole 由 console 补丁传 true（原文已 push 过，防重复）。
function logFrontend(level: any, message: any, opts: any = undefined) {
    try {
        const text = String(message == null ? '' : message);
        if (!text) return;
        if (!(opts && opts.fromConsole)) debugConsole.push(level, [text]);
        if (!backend || !backend.LogFrontend) return;
        const capped = text.length > 16000 ? text.slice(0, 16000) + '…' : text;
        Promise.resolve(backend.LogFrontend(level, capped)).catch(() => {});
    } catch (e) {}
}

for (const level of ['log', 'info', 'debug', 'warn', 'error']) {
    const original = (console as any)[level].bind(console);
    (console as any)[level] = (...args: any[]) => {
        original(...args);
        // 调试控制台不按开发者模式过滤：打开面板即回放缓冲（含历史）
        debugConsole.push(level, args);
        if ((level === 'log' || level === 'info' || level === 'debug') && !developerMode) return;
        logFrontend(level, args.map(formatLogArg).join(' '), {fromConsole: true});
    };
}

// ResizeObserver 循环通知是 Chromium 帧内良性提示（无 error 对象、无栈，下一帧自动重排），只认无 error + 消息命中的形态，静默丢弃防 E 级刷屏。
window.addEventListener('error', (event: any) => {
    if (!event.error && /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/.test(event.message)) return;
    const detail = (event.error && (event.error.stack || event.error.message)) || event.message || '未知错误';
    debugConsole.push('error', ['未捕获异常：' + detail]);
    logFrontend('error', '未捕获异常：' + detail, {fromConsole: true});
});
window.addEventListener('unhandledrejection', (event: any) => {
    const detail = (event.reason && (event.reason.stack || event.reason.message)) || String(event.reason);
    debugConsole.push('error', ['未处理的 Promise 拒绝：' + detail]);
    logFrontend('error', '未处理的 Promise 拒绝：' + detail, {fromConsole: true});
});

async function refreshDeveloperMode() {
    if (!backend.GetDeveloperMode) return;
    try {
        developerMode = !!(await backend.GetDeveloperMode());
        if (elsSettings.developerMode) elsSettings.developerMode.checked = developerMode;
    } catch (e) {}
    syncDevConsoleVisibility();
}

// 调试控制台入口跟随开发者模式：关闭时隐藏活动栏图标 / 视图菜单 / F12 / 设置按钮
function syncDevConsoleVisibility() {
    if (els.abDebug) els.abDebug.classList.toggle('hidden', !developerMode);
    const btn = document.getElementById('opt-debug-console');
    if (btn) (btn as any).disabled = !developerMode;
    // 关闭开发者模式时若正在看调试控制台，切回终端（没有终端会话则收起面板）
    if (!developerMode && terminalUI.open && getDockView() === 'debug') {
        if (terminalUI.sessions.size) {
            setDockView('terminal');
            applyDockView();
        } else {
            toggleTerminalPanel(false);
        }
    }
}

// ===== 标题栏 logo 加载竞态兜底 =====
// 多窗口/高负载下 /icon.png 偶发加载失败，<img> 失败不重试 → 图标就此永久缺失
// （任务栏图标走 exe 资源不受影响）。失败后重赋 src 重新
// 请求，最多 3 次 600ms 间隔；图片自然加载成功则一个字节都不多花。
(function patchAppLogoRetry() {
    const logo = document.getElementById('app-logo');
    if (!logo) return;
    let tries = 0;
    logo.addEventListener('error', () => {
        if (tries >= 3) return;
        tries++;
        setTimeout(() => {
            const src = logo.getAttribute('src') || '/icon.png';
            logo.removeAttribute('src');
            logo.setAttribute('src', src);
        }, 600);
    });
})();

// AI 浮窗探测（异步尽早开始，与 console/terminal/aux 三类窗口探测并行）：
// bridge-ui 摘除 app-booting 前必须知道本窗口是不是浮窗，原先在那里串行 await
// IsAIFloatWindow 多花一次 IPC 往返；提到顶层并行后四个窗口类型探测同时发出。
const aiFloatWindowMode = (async () => {
    try {
        if (!(backend && backend.IsAIFloatWindow)) return false;
        return !!(await backend.IsAIFloatWindow());
    } catch (e) {
        return false;
    }
})();

// ===== 辅助独立窗（便签 / 会话监控 / 文件对比）=====
// 与终端独立窗口同构（bridge-ui 启动编排按 auxWindowKind 分派到这里）：
// 跳过正常启动流程，全屏渲染单一视图。数据源磁盘/进程内共享——便签走租约（多窗口单写者）、
// 监控窗只读镜像（会话归属与回合租约留在原窗口）、对比窗读完即渲。
// 三类窗口都不注册工作区打开者（Go findByWorkspace 只认主窗口）。
const auxWindowKind = (async () => {
    try {
        if (!(backend && backend.GetAuxWindowKind)) return '';
        return String(await backend.GetAuxWindowKind() || '');
    } catch (e) {
        return '';
    }
})();

// 辅助独立窗（便签/监控/对比/查看/预览）的启动编排搬进 shell/aux-window-modes.js（phase4 M1）。
// backend/rt/appEvents/applySettings/baseNameOf 经 getter 活引用注入，避免拍 let 快照。
const auxWindowModes = createAuxWindowModes({
    get backend() { return backend; },
    get rt() { return rt; },
    get appEvents() { return appEvents; },
    get applySettings() { return applySettings; },
    get baseNameOf() { return baseNameOf; },
    // 便签辅助窗自带的宿主能力（都在本文件后半段定义/解构，getter 延迟求值避开 TDZ）
    get renderMarkdownHtml() { return renderMarkdownHtml; },
    get copyText() { return copyText; },
    get openConfirmDialog() { return openConfirmDialog; },
    get prepareImagePayload() { return prepareImagePayload; },
    get docs() { return docSvc.docs; },
});

async function refreshLogPath() {
    if (!backend.GetLogPath) return;
    try {
        const path = await backend.GetLogPath();
        if (elsSettings.logPath) {
            elsSettings.logPath.textContent = path ? '日志文件：' + path : '日志文件：—';
        }
    } catch (e) {}
}

// DOM 元素引用表（MB12）：shell/dom-refs.ts

// 服务容器（core/ui/container.ts）：状态的所有者按依赖顺序装配、反向销毁。
// 每完成一个域的服务化，就在这里注册一行；服务间依赖写在 deps 上。
// 服务 id → 实例类型：只有真正注册到容器的服务才能登记；settings / notify / ui 三个服务由
// createSettingsUI 手工装配、不经容器，登记它们会让 get('settings') 类型通过而运行时报「未注册」。
// 新增服务时这里加一行，下面的 get('xxx') 就自动拿到真实类型而非 any。
type AppServiceMap = {
    doc: DocService;
    workspace: WorkspaceService;
    'ai-user-questions': AIUserQuestionsService;
};
const services = new Container<AppServiceMap>();
services.register({id: 'doc', create: () => new DocService()});
const docSvc = services.get('doc');
let docSeq = 0;
let structurePanel: any = null;
let structureRefreshTimer = 0;
let structureWorker: any = null;
let structureWorkerSeq = 0;
let structureWorkerBroken = false;
const structureWorkerPending = new Map();
const structureCache = new Map();
const STRUCTURE_CACHE_LIMIT = 12;
services.register({id: 'workspace', create: () => new WorkspaceService()});
const wsSvc = services.get('workspace');
// 窗口级提问服务（拆分工作单 B21）：AI 向用户提问的在途请求 / resolve / 计时器 / 暂停剩余 /
// 未提交草稿 / 终态归它所有（state/ai-user-questions-service.ts）。懒创建，面板构造时经
// buildAIPanelDeps 注入**同一实例**；dispose 会把未结算请求按「窗口已关闭」归还（组合根暂未接退出路径）。
services.register({
    id: 'ai-user-questions',
    create: () => new AIUserQuestionsService(),
    dispose: (instance) => instance.dispose(),
});

// 文件树实例归 WorkspaceService 所有（bindExplorer 是唯一写入口），组合根不再留第二份 let。
// 具体工厂类型只有组合根知道，向下转型只在这一处发生；其余入口一律经 currentExplorer()
// 现取当前实例，不缓存快照——替换后旧入口必须指向新树，否则表现为「改了设置没反应」。
type ExplorerInstance = ReturnType<typeof createExplorer>;
function currentExplorer(): ExplorerInstance | null {
    return wsSvc.explorer as ExplorerInstance | null;
}

// 侧栏文件树过滤框（explorer 域）：显隐 / 聚焦 / 150ms 防抖 / Escape 清空都在 sidebar-filter.ts。
// 这里只创建控制器（无副作用）并在 initExplorer 的原位置 install()——拆出去之前监听就注册在那里。
const sidebarFilterUi = createSidebarFilter({
    row: els.sbFilterRow,
    input: els.sbFilter,
    button: els.sbFilterBtn,
    getTree: () => wsSvc.explorer,
});

// ── 当前根 / 视图跟随（shell/view-root.js）──────────────────────────────────
// 这域原先整个堆在 main.js（超线治理第 1 批拆分）。核心是两个根的区别：
// 「窗口绑定的工作区」（workspaceFolder，多工作区恒空）vs「当前在哪个目录」（currentRoot()）。
// 详见该模块文件头的纪律说明。
//
// deps **一律传箭头函数**（不是 getter 属性）：模块内部统一写 `deps.explorer()`，
// 契约是「调我，我给你当前值」。传 getter 属性会让 deps.explorer 直接是对象，
// 模块里 deps.explorer() 就变成 `对象()` → TypeError。
// 传函数的另一个好处：这些依赖（explorer / aiPanel / mavenUi / refreshGitStatus…）在本文件
// 之后才创建，延迟求值才不会踩 TDZ，也不会被拍成 null 快照。
const viewRootMod = createViewRoot({
    windowWorkspace: () => wsSvc.folder,
    explorer: () => currentExplorer(),
    aiPanel: () => aiPanel,
    mavenUi: () => mavenUi,
    syncWorkspaceWatcher: () => syncWorkspaceWatcher(),
    renderWorkspaceCrumbs: () => renderWorkspaceCrumbs(),
    updateWindowTitle: () => updateWindowTitle(),
    // 这两个是「可能尚未接线」的函数变量：返回当前值（可能是 undefined），
    // 由模块侧用 typeof 判断。**不要**写成 `() => () => xxx`（多包一层会让模块拿到
    // 一个恒真的函数工厂，导致真正的刷新从未执行——静默失效）。
    refreshGitStatus: () => refreshGitStatus,
    memoWorkspaceChanged: () => memoWorkspaceChanged,
    logFrontend: (...args: any[]) => (logFrontend as any)(...args),
    sessionPathKey: (path: any) => sessionPathKey(path),
    // 视图根真正变化时发插件 opened 事件（覆盖所有 applyViewRoot 路径，含多工作区分支）
    onRootChanged: (root: any) => pluginHostWiring.emitEvent(getPluginHookBus(), 'opened', root, null),
});
const {
    currentRoot, applyViewRoot, followSessionWorkspace, followActiveSession, installSessionFollow,
} = viewRootMod;

// 工作区破坏防护控制器（在 4k 行处构造）。这里先声明成 let：syncWorkspaceWatcher 会在
// init 早期被调用（恢复会话 / 打开文件夹），const 的 TDZ 会让它炸 ReferenceError。
let wipeguardCtrl: any = null;
// 多根监听 / 告警冷却域已拆到 shell/wipeguard-roots.js（超线治理第 2 批）：
// 那域要管「切走后旧根继续盯」「冷却按根计」「退订只走两个出口」三件事，
// 全是「坏了不报错、只是该报警时没报警」的类型，单独成模块才好写清纪律。
const wipeguardRootsMod = createWipeguardRoots({
    backend: () => backend,
    wipeguardCtrl: () => wipeguardCtrl,
    currentSessionScopeRoot: () => currentSessionScopeRoot(),
    explorer: () => currentExplorer(),
    currentRoot: () => currentRoot(),
    normalizeWsKey: (ws: any) => normalizeWsKey(ws),
});
const {
    syncWorkspaceWatcher, currentWatchRoot, watchWipeguardRoot, releaseWipeguardWatch,
    unwatchWipeguardRoot, tryMarkNotify,
} = wipeguardRootsMod;
wipeguardRootsMod.installPagehideCleanup();
let fileClipboard: any = null;
let ctxMenu: any = null;
// 主窗口全局菜单的惰性入口：ctxMenu 由 editor-menus 稍后创建（set ctxMenu 回填），
// 创建前的调用方（调试台 / 输入菜单兜底）先注册、右键时才真正 open。
function openCtxMenu(items: any, x: any, y: any, options: any) {
    if (ctxMenu) ctxMenu.open(items, x, y, options);
}
// 输入面的右键编辑菜单兜底（shell/edit-menu.js，注册一次）：右键落在没人接管的
// 输入框 / 文本域（文件树与 AI 会话的过滤框、设置页与弹窗里的输入面……）时给
// 应用编辑菜单，不再露出 WebView2 原生菜单。
bindEditableContextMenuFallback(openCtxMenu as any, {get backend() { return backend; }});
let palette: any = null;
let aiPanel: any = null;
// AI 群聊域（ai-group-*）：运行时 + 侧栏 + 面板群聊视图 + 成员详情视图；在 initAIPanel 内创建
// （依赖面板薄 API）。openGroupMemberTabHook 在 bridge 工厂解构后回填（TDZ 规避，memo 钩子同款）。
let aiGroupRuntime: any = null;
let aiGroupSidebar: any = null;
let aiGroupView: any = null;
let aiGroupMemberView: any = null;
let openGroupMemberTabHook: any = null;

// 应用操作桥：AI 面板 app_control 工具的执行端（仅当前窗口，语义化动作，不模拟 DOM 事件）。
// 设置项 schema 白名单（MB12）：core/setting-rules.ts

// APP_ACTIONS 动作清单已迁 shell/app-action-context.js 导出（tool-action-registry P2）：
// 加动作不再必碰 main.js 的清单区，三方对账守卫 ai-app-actions.test.ts 改读新位置。
// main.js 经顶部 import 引用（错误提示 hostAppActions 处零改动）。

const APP_SCREENSHOT_AREAS = {
    full: {selector: '', label: '整窗'},
    editor: {selector: '#main-pane', label: '编辑区'},
    sidebar: {selector: '#sidebar', label: '侧边栏'},
    ai: {selector: '#ai-panel', label: 'AI 面板'},
    terminal: {selector: '#terminal-panel', label: '终端'},
    patch: {selector: '.jsoneditor-pane.patch-active .patch-view', label: '补丁视图'},
    statusbar: {selector: '#statusbar', label: '状态栏'},
};

// ===== 应用动作分发（app_control 的文档/点击/键击/快照解析，runAppAction 的执行前置）=====
// app_control 动作前置（解析 / 整形）已拆到 shell/app-action-context.js（超线治理第 3 批）。
// 依赖一律传函数（不是 getter 属性）：docs / file / aiPanel 等是后面的 let，findDocByPath
// 定义在更下方，延迟求值才不踩 TDZ、不拍快照（见该模块文件头的踩坑说明）。
const appActionMod = createAppActionContext({
    docs: () => docSvc.docs,
    file: () => docSvc.file,
    findDocByPath: (path: any) => findDocByPath(path),
    currentRoot: () => currentRoot(),
    aiPanel: () => aiPanel,
    aiGroupRuntime: () => aiGroupRuntime,
    backend: () => backend,
});
const {
    appActionDocInfo, appActionFindBrowserDoc, APP_TAB_KIND_LABELS, appTabViewOf,
    appActionDocCaret, appActionResolveDoc, appActionDispatchClick, appActionDispatchKey,
    appActionDescribeNode, appActionEditableTarget, appActionDocText, appActionTermTail,
    appActionAIConfig, appActionAgentSnapshot, appActionWorkspacePath, appActionGroupBrief,
    appActionResolveGroup, appActionInstallUrlFromName, activateTabRefOf, activateTabMissingText, memoListFilterOf, memoListResultOf, assertAppPageId,
} = appActionMod;
async function runAppAction(action: any, params: any, scope: any, callerSessionId: any, requestActionApproval: any) {
    const actionScope = scope || 'full';
    const p = params || {};
    // 动作注册表查表（tool-action-registry P2）：注册表动作查表直达，查不到走原
    // switch/default 的「未知动作」报错——查表键与 switch 同口径归一（trim），顺序不许动（守卫钉死）。
    const regAction = appActionRegistry.get(String(action || '').trim());
    if (regAction) return regAction(p, {scope: actionScope, callerSessionId, requestActionApproval});
    switch (String(action || '').trim()) {
        // get_state / get_settings / get_editor / get_content / get_storage 五个只读快照动作
        // 已迁 shell/app-action-read.ts 的 createAppReadActions（MB7a），经构造区 appActionRegistry 查表直达。
        // open_file / open_folder / activate_tab / close_tab / reopen_closed_tab / move_tab /
        // split_open / split_editor / move_tab_to_group / focus_editor_group / merge_editor_groups
        // 十一个文件/标签动作已迁 shell/app-action-tabs.ts 的 createAppTabActions（MB7b）。
        // set_view / goto_line / 五个书签动作 / toggle_sidebar / set_sidebar_view /
        // toggle_terminal / set_dock_view 十一个视图导航动作已迁
        // shell/app-action-view.ts 的 createAppViewActions（MB7c）。
        // open_browser_tab / adopt_browser_tab / close_browser_tab + 五个快捷便签动作
        // 八个 case 已迁 shell/app-action-browser-memo.ts 的 createAppBrowserMemoActions（MB7d）。
        // toggle_ai_panel / toggle_fullscreen / toggle_always_on_top / set_theme / open_settings /
        // open_app_page / set_setting / get_settings_tree / set_setting_row / cognition_toggle /
        // request_desktop_control 十一个面板/设置动作已迁 shell/app-action-settings.ts（MB7e）。
        // get_session_stats / get_usage_stats / get_permissions / compact_session / get_health
        // + get_activity / get_patch / patch_set_root / patch_repreview 九个动作已迁
        // shell/app-action-session-activity.ts 的 createAppSessionActivityActions（MB7f）。
        // ai_* 会话管理四动作（ai_new_session / ai_set_session_group / ai_switch_session /
        // ai_rename_session）已迁 ai/session/ai-session-app-actions.js 的 createSessionAppActions
        // （tool-action-registry P3 批2），经构造区 appActionRegistry 查表直达。
        // —— 插件安装 / 卸载（第三方代码，按权限档与来源走审批；卸载永久删除恒审批）——
        // install_plugin / uninstall_plugin / get_agents / create_agent / create_group /
        // get_groups / send_group_message 七个动作已迁
        // shell/app-action-plugin-agent.ts 的 createAppPluginAgentActions（MB7g）。
        // flash / refresh_explorer / reveal_in_explorer / type_text / press_key / click /
        // screenshot 七个动作已迁 shell/app-action-misc.ts 的 createAppMiscActions（MB7h）；
        // 至此 runAppAction 的 switch 只剩 default（未知动作报错），执行体全部在域 bundle。
        default:
            throw new Error('未知动作「' + action + '」');
    }
}

window.__lens = {
    get editor() { return docSvc.editor; },
    get file() { return docSvc.file; },
    get docs() { return docSvc.docs; },
    get currentMode() { return docSvc.currentMode; },
    get explorer() { return currentExplorer(); },
    get structurePanel() { return structurePanel; },
    get terminalUI() { return terminalUI; },
    get closedTabs() { return docSvc.closedTabs; },
    // 这些函数拆分到域模块后经 const 解构引入（不再有函数声明提升），
    // 这里必须用 getter 延迟求值，否则顶层急切求值会 TDZ
    get openConfirmDialog() { return openConfirmDialog; },
    get openPaths() { return openPaths; },
    get openTargets() { return openTargets; },
    get openFolderWorkspace() { return openFolderWorkspace; },
    get reopenClosedTab() { return reopenClosedTab; },
    get setTheme() { return setTheme; },
    runAppAction,
};
let flashTimer = 0;
let readingMode: any = null;

const settingsKey = SETTINGS_KEY;
// 快捷键分发的目标判定层（shell/shortcut-router.ts）：8 个判定函数从组合根搬出。
// 依赖全部传 getter：本文件后面才声明的 findState / explorer / explorerOps 也能懒取。
const shortcutRouter = createShortcutRouter({
    findState: () => findState,
    findTarget: () => findTarget(),
    closeFindBar: (opts: any) => closeFindBar(opts),
    ensureFindBarHost: () => ensureFindBarHost(),
    runFind: (opts: any) => runFind(opts),
    elsDialogs: () => elsDialogs as any,
    explorer: () => currentExplorer(),
    explorerOps: () => explorerOps,
});
const {
    handleExplorerUndoKey, isDialogOpen, isExplorerUndoTarget, isPlainTextEntryTarget,
    isPlainTextUndoTarget, isTypingTarget, treeShortcutSelection, updateSearchState,
} = shortcutRouter;

// 书签 UI 入口（editor/bookmark-ui.ts）：总览 / 列表 / 清除 / 删除 / 跳转
const bookmarkUi = createBookmarkUi({
    getFile: () => docSvc.file,
    getDocs: () => docSvc.docs,
    findDocByPath: (path: any) => findDocByPath(path),
    openPaths: (paths: any) => openPaths(paths),
    selectLineInDoc: (doc: any, line: any) => selectLineInDoc(doc, line),
    openQuickSwitchAt: (pane: any) => openQuickSwitchAt(pane),
    clearDocBookmarks: (doc: any) => clearDocBookmarks(doc),
    removeBookmarkAt: (doc: any, row: any) => removeBookmarkAt(doc, row),
    rememberDocView: (doc: any) => rememberDocView(doc),
    flash: (msg: any, isErr: any) => flash(msg, isErr),
});
const {bookmarkOverviewForUI, clearDocBookmarksCurrent, jumpBookmarkEntry, openBookmarkList, removeBookmarkEntry} = bookmarkUi;

// 窗口模式（shell/window-modes.ts）：渲染 + 菜单 + 切换（含两条顺序约束）
const windowModes = createWindowModes({
    node: () => els.wsMode,
    nameEl: () => els.wsModeName,
    iconEl: () => els.wsModeIcon,
    isMultiWorkspace: () => isMultiWorkspace(),
    // 多工作区标记的唯一写入点（root-scope 白名单要求）：window-modes 只经此置位
    setHarnessWindow: (multi: any) => { window.__harnessWindow = multi; },
    ws: () => wsSvc,
    syncWindowRegRegistration: (root: any) => syncWindowRegRegistration(root),
    iconSvg: (icon: any, size: any) => iconSvg(icon, size),
    ctxMenu: () => ctxMenu,
    activeSessionIdNow: () => activeSessionIdNow(),
    closeFolder: () => closeFolder(),
    viewRootMod: () => viewRootMod,
    settings: () => settings,
    persistSettingsLight: () => persistSettingsLight(),
    aiPanel: () => aiPanel,
    followSessionWorkspace: (id: any) => followSessionWorkspace(id),
    renderWorkspaceCrumbs: () => renderWorkspaceCrumbs(),
    updateWindowTitle: () => updateWindowTitle(),
    syncWorkspaceWatcher: () => syncWorkspaceWatcher(),
    restoreActiveSessionAfterModeSwitch: (id: any) => restoreActiveSessionAfterModeSwitch(id),
    flash: (msg: any, isErr: any) => flash(msg, isErr),
    openFolderWorkspace: (dir: any) => openFolderWorkspace(dir),
    baseNameOf: (p: any) => baseNameOf(p),
    backend: () => backend,
    defaultFolderDir: () => defaultFolderDir(),
    saveSessionNow: (opts: any) => saveSessionNow(opts),
});
const {renderWindowMode, showWindowModeMenu, switchWindowMode} = windowModes;

// 轻量换根（shell/root-switch.ts）：会话切换引起的根变更只做「切根 + 轻刷」
const rootSwitch = createRootSwitch({
    isMultiWorkspace: () => isMultiWorkspace(),
    applyViewRoot: (dir: any) => applyViewRoot(dir),
    ws: () => wsSvc,
    sessionPathKey: (p: any) => sessionPathKey(p),
    saveSessionNow: (opts: any) => saveSessionNow(opts),
    syncWindowRegRegistration: (dir: any) => syncWindowRegRegistration(dir),
    mavenUi: () => mavenUi,
    memoWorkspaceChanged: () => memoWorkspaceChanged,
    rememberRecentOpen: (dir: any, name: any, flag: any) => rememberRecentOpen(dir, name, flag),
    baseNameOf: (p: any) => baseNameOf(p),
    scheduleSessionSave: () => scheduleSessionSave(),
    explorer: () => currentExplorer(),
    syncWorkspaceWatcher: () => syncWorkspaceWatcher(),
    applySidebarUI: () => applySidebarUI(),
    gitStateCache: () => gitStateCache,
    renderWorkspaceCrumbs: () => renderWorkspaceCrumbs(),
    updateWindowTitle: () => updateWindowTitle(),
    aiPanel: () => aiPanel,
    // 用 getter 不是箭头：root-switch.ts:81 直接调 deps.activityLog.log(...)
    // （它声明的是 {log: (...) => void}）。原先写成 () => activityLog 会让单工作区
    // 窗口切工作区时抛 "deps.activityLog.log is not a function"——多工作区分支在
    // :44 就 return 了，所以一直没被踩到。
    // 也不能直接写 activityLog（值）：它在 1162 行才从 settingsUI 解构出来，
    // 此处直接读会 TDZ；getter 到真正调用时才取，那时早已就绪。
    get activityLog() { return activityLog; },
});
const {switchRootLight} = rootSwitch;

// 编辑区收起 / 展开（editor/editor-collapse.ts）：三个状态随实现一起搬走。
// 依赖全用 getter / 箭头：本处靠前，而 docSvc.editor / terminalUI 等在后面才就绪。
// AI 面板宿主桥（shell/ai-panel-host.ts）：引用 / 附加 / 草稿 / 形态切换的转发层。
// 面板所有权仍在组合根（aiPanel 被 240+ 处引用），本模块只经 ensurePanel/getPanel 取。
const aiPanelHost = createAiPanelHost({
    ensurePanel: () => { if (!aiPanel) initAIPanel(); return aiPanel; },
    getPanel: () => aiPanel,
    flash: (msg: any, isErr: any) => flash(msg, isErr),
    getFile: () => docSvc.file,
    getSelectedText: () => selectedText(),
    docCaret: (doc: any) => appActionDocCaret(doc),
    // 页面元素拾取载荷 → 附件（白名单重建在 ai/chat/ai-element-attachment.ts，shell 不直接 import ai 域）
    toAttachment: (payload: any) => {
        const normalized = normalizeElementPayload(payload);
        return normalized ? elementAttachmentOf(normalized) : null;
    },
});
const {
    aiEditorReferenceMenuItems, aiReferenceFileMenuItems, aiReferencePath,
    attachPathsToAI, openAIPanelWithDraft, setAIPanelMode, toggleAIPanel,
    attachBrowserElement,
} = aiPanelHost;

// 内置浏览器元素拾取：editor 域的会话 controller → 宿主桥（attachBrowserElement）。
// controller 在编辑器初始化之后创建（见 subscribeBrowserEvents 前），这里先留好转发入口。
let browserElementPickCtl: any = null;
function pickBrowserElement(doc?: any) {
    const target = doc || docSvc.file;
    if (!browserElementPickCtl) {
        flash('页面元素拾取尚未就绪', true);
        return;
    }
    browserElementPickCtl.pickBrowserElement(target);
}

const editorCollapse = createEditorCollapse({
    ensurePanel: () => { if (!aiPanel) initAIPanel(); return aiPanel; },
    getPanel: () => aiPanel,
    flash: (msg: any, isErr: any) => flash(msg, isErr),
    strip: () => els.editorCollapseStrip,
    refreshTabStripSpacers: () => editorGroupsMod.refreshTabStripSpacers(),
    updateAiWidthWidget: () => updateAiWidthWidget(),
    getEditor: () => docSvc.editor,
    getDocs: () => docSvc.docs,
    isTerminalOpen: () => !!(terminalUI && terminalUI.open),
    fitActiveTerm: () => fitActiveTerm(),
    settings: () => settings,
    // 判定纯函数（ai/chat/ai-auto-collapse.ts）经组合根注入：编辑器域不能反向依赖 AI 域
    decideAutoCollapse: (input: any) => decideAutoCollapse(input),
    shouldExpandEditorOnTab: (input: any) => shouldExpandEditorOnTab(input),
});
const {
    applyAutoCollapse, isEditorCollapsed, revealEditorForContent,
    setEditorCollapsed, toggleEditorCollapsed,
} = editorCollapse;
editorCollapse.start();

const defaultSettings = createDefaultSettings({defaultNewFileMenu});
// 读取已存配置并交给 settings 域归一化：旧键迁移 / 白名单 / 夹取都在
// settings-normalize.ts（可独立测试）。这里只负责注入环境依赖：字体表、
// 跨区归一化、键位索引与视口宽度。
let storedSettings: any = {};
try { storedSettings = kvGetJson(settingsKey, {}) || {}; } catch (e) {}
let settings = normalizeSettings({
    defaults: defaultSettings,
    stored: storedSettings,
    uiFonts,
    editorFonts,
    cjkFonts,
    normalizeNewFileMenu,
    setKeyStyle: (id) => keymap.setStyle(id),
    viewportWidth: window.innerWidth,
});

// 编辑器内键位（复制行 / 删除行 / 多选…）随快捷键风格联动：与全局 keymap 共用 settings.keyStyle。
// 纯运行时，deps 全 getter 延迟求值；创建后注入 settingsUI（切风格时 applyToAll）与 editorGroups（建编辑器时 applyTo）。
const editorKeybindings = createEditorKeybindings({
    get settings() { return settings; },
    get docs() { return docSvc.docs; },
});

// 补全设置热生效：settings 变更（含跨窗广播）后对已开编辑器即时更新 live / 补挂
// （镜像 editorKeybindings.applyToAll 的接线方式；启动时 docs 为空，无副作用）
const applyCompletionSettingsToAllDocs = createApplyCompletionSettingsToAllDocs({
  getDocs: () => docSvc.docs, getSettings: () => settings,
});

// 设置域三个状态服务（state/）：把原先 60 个 getter 转发收成有接口的实例。
// 全部字段用 getter / 箭头：创建期不求值，避免拍 let 快照与 TDZ（applySettings 由
// createSettingsUI 返回，此时尚未定义，只在真正 apply() 时读）。
const settingsSvc = new SettingsService({
    get value() { return settings; },
    get key() { return settingsKey; },
    apply: () => applySettings(),
    defaultFormatSettings: () => defaultFormatSettings(),
    listThemes: () => themeRegistry.listUiThemes(),
    get developerMode() { return developerMode; },
    refreshDeveloperMode: () => refreshDeveloperMode(),
    refreshLogPath: () => refreshLogPath(),
    applySidebarUI: () => applySidebarUI(),
});
const notifySvc = new NotifyService({flash: (msg: any, isErr: any) => flash(msg, isErr)});
const uiSvc = new UiShellService({
    get els() { return els; },
    get rt() { return rt; },
    get uiFonts() { return uiFonts; },
    get cjkFonts() { return cjkFonts; },
    get editorFonts() { return editorFonts; },
    iconSvg: (icon: any, size: any) => iconSvg(icon, size),
    get lockIcon() { return LOCK_ICON; },
    get unlockIcon() { return UNLOCK_ICON; },
});

// AI 提示词缓存（state/ai-prompt-cache-service.ts）：每会话的系统提示词与在飞估算任务。
// 组合根独占创建权（arch-policy R6-2）；AI 面板只收实例，不再在闭包里自建两个 Map。
// 兜底提示词由这里注入——服务是 state/ 层的纯状态所有者，不认识 AI 文案。
const aiPromptCacheSvc = new AIPromptCacheService({defaultPrompt: AI_DEFAULT_SYSTEM_PROMPT});

const settingsUI = createSettingsUI({
    doc: docSvc,
    workspace: wsSvc,
    settings: settingsSvc,
    notify: notifySvc,
    ui: uiSvc,
    backend,
    // 设置页自己的各 pane：同域兄弟模块，这里只做汇总（不再逐个经组合根转发）
    panes: {
        activity: () => renderActivityPane(),
        appPages: () => settingsPaneAppPages.renderAppPagesPane(),
        envVars: () => renderEnvVarsPane(),
        fmtTable: () => renderFmtTable(),
        formatPane: (id: any) => renderFormatPane(id),
        langPane: (id: any) => renderLangPane(id),
        // 原 plugins: 已删——插件中心迁为应用页面（appPageMounters 的 'plugins'），
        // 设置侧不再有该 pane，selectSettingsPane 也不会再调到它
        pluginSettingsPane: (pane: any) => (writingUI && writingUI.renderPluginSettingsPane
            ? writingUI.renderPluginSettingsPane(pane) : undefined),
        run: () => renderRunPane(),
        lifecycle: () => settingsPaneLifecycle.renderLifecyclePane(),
        usageStats: () => settingsPaneUsageStats.renderUsageStatsPane(),
        storage: async () => {
            // storage 条目渲染完追加「工作区防护」区与「计划文件」区（组合根接线，两 pane 不互相 import）
            await settingsPaneStorage.renderStoragePane();
            if (settingsPaneWipeguard && typeof settingsPaneWipeguard.renderSection === 'function') {
                await settingsPaneWipeguard.renderSection();
            }
            if (typeof settingsPanePlanCleanup.renderSection === 'function') {
                await settingsPanePlanCleanup.renderSection();
            }
        },
    },
    // 跨域动作与目录数据：不属于设置域，只能由组合根注入
    host: {
        get readingMode() { return readingMode; },
        get newFileMenuPane() { return settingsPaneNewFileMenu; },
        get allFormatDefs(): any { return allFormatDefs; },
        get appPages(): any { return APP_PAGES; },
        get langDefs() { return LANG_DEFS; },
        applyWritingMode: () => applyWritingMode(),
        applyEditorKeybindingsToAll: () => editorKeybindings.applyToAll(),
        applyCompletionSettingsToAll: () => applyCompletionSettingsToAllDocs(),
        repaintMemoFont: () => { if (bridgeUI && bridgeUI.repaintMemoFont) bridgeUI.repaintMemoFont(); },
        renderCsvTableView: (doc: any) => renderCsvTableView(doc),
        renderMarkdownPreview: (doc: any) => renderMarkdownPreview(doc),
        syncAllBrowserTabs: () => syncAllBrowserTabs(),
        syncRunButtonState: () => syncRunButtonState(),
        syncTerminalTheme: () => syncTerminalTheme(),
        updateAiWidthWidget: () => updateAiWidthWidget(),
        // 活动栏图标自定义顺序：设置变更 / 跨窗同步后由 applySettings 调回来
        applyActivityBarOrder: () => applyActivityBarOrder(els.activityBar, settings),
        updateStatus: () => updateStatus(),
        updateWritingStats: () => updateWritingStats(),
        openAppPageTab: (pageId: any) => openAppPageTab(pageId),
    },
    ai: {
        get panel() { return aiPanel; },
        init: () => initAIPanel(),
    },
});
const {
    actRel,
    activityLog,
    applyIntegration,
    applyReadOnlyToDoc,
    applyRemoteSettings,
    applySettings,
    closeDialogs,
    closeTopDialog,
    getConfirmAction,
    setConfirmAction,
    countWords,
    currentTheme,
    cursorPositionForDoc,
    elsDialogs,
    elsSettings,
    getFormatSettings,
    installReadOnlyGuards,
    openDialogEl,
    openNameDialog,
    openSaveConflictDialog,
    openSettings,
    openSettingsAtRow,
    persistSettingsLight,
    reconcileThemes,
    refreshThemes,
    rtFullscreen,
    scheduleWordCount,
    selectSettingsPane,
    setCodeStyle,
    setIconTheme,
    setKeyStyle,
    setTheme,
    syncIntegrationStatus,
    setSyncedOpenMode,
    toggleAlwaysOnTop,
    toggleCodeWrap,
    toggleFullscreen,
    updateLockButton,
    updateWordCount,
} = settingsUI;
const writingUI = createWritingUI({
    set flashTimer(v) { flashTimer = v; },
    set dirty(v) { docSvc.dirty = v; },
    get nextCmdSeq() { return nextCmdSeq; },
    get activityLog() { return activityLog; },
    get syncRunConfigWidget() { return syncRunConfigWidget; },
    get addMessage() { return (...args: any[]) => (messageCenter.add as any)(...args); },
    // 设置页插件面板拿到市场列表时同步给插件更新检查（角标 + 已提示记录；创建期 TDZ 由 getter 避开）
    get onPluginMarket() { return (items: any) => pluginUpdateCheck.syncFromMarket(items); },
    get allFormatDefs() { return allFormatDefs; },
    get applyCsvTableZoom() { return applyCsvTableZoom; },
    get applyImageZoom() { return applyImageZoom; },
    get applyIntegration() { return applyIntegration; },
    // Agent preset 注册表（能力快照方案 §4/§10.4）：shell/plugins.js 经 initPluginRuntime 钩子拿注册函数（shell 不直接 import ai/ 域）；
    // agentPresetGrantCount / agentPresetRevokeGrants 是插件行「撤销写入确认」入口（§6.3）
    get agentPresetRegister() { return (owner: any, spec: any) => registerAgentPreset(spec, owner); },
    get agentPresetRevokeOwner() { return unregisterAgentPresetsByOwner; },
    get agentPresetRevokeAll() { return revokeAllPluginAgentPresets; },
    get agentPresetGrantCount() { return countPresetGrantsByOwner; },
    get agentPresetRevokeGrants() { return revokePresetGrantsByOwner; },
    get applySettings() { return applySettings; },
    get reconcileThemes() { return reconcileThemes; },
    get refreshThemes() { return refreshThemes; },
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get cjkFonts() { return cjkFonts; },
    get closeDialogs() { return closeDialogs; },
    get closeTopDialog() { return closeTopDialog; },
    get cmdExitHandlers() { return cmdExitHandlers; },
    get cmdOutHandlers() { return cmdOutHandlers; },
    get copyText() { return copyText; },
    get countWords() { return countWords; },
    get currentMode() { return docSvc.currentMode; },
    get currentTheme() { return currentTheme; },
    get cursorPositionForDoc() { return cursorPositionForDoc; },
    // 状态栏 行:列 后追加光标处 JSONPath（JSON/JSONL；编排全在 editor/json-path-copy.js，wmDeps 经原型委托拿到）
    get cursorPathForDoc() { return jsonPathCopy.statusPathForDoc; },
    // 导航历史（editor/nav-history.js）：写作模式 jumpToPosition 也进栈（wmDeps 经原型委托拿到）
    get navCaptureOrigin() { return navHistory.captureOrigin; },
    get navRecordJump() { return navHistory.recordJump; },
    get dirty() { return docSvc.dirty; },
    get docs() { return docSvc.docs; },
    get editor() { return docSvc.editor; },
    get editorFonts() { return editorFonts; },
    get els() { return els; },
    get elsDialogs() { return elsDialogs; },
    get elsSettings() { return elsSettings; },
    // 插件中心「插件配置」段的授权卡片开局要按当前配置画一次（面板惰性初始化，见 ensureAiPanel）
    get ensureAiPanel() { return ensureAiPanel; },
    get file() { return docSvc.file; },
    get flashTimer() { return flashTimer; },
    get getConfirmAction() { return getConfirmAction; },
    get getFormatSettings() { return getFormatSettings; },
    get logFrontend() { return logFrontend; },
    get markDocDirty() { return markDocDirty; },
    get openDialogEl() { return openDialogEl; },
    get openNameDialog() { return openNameDialog; },
    get openPath() { return openPath; },
    get openPaths() { return openPaths; },
    get openSettings() { return openSettings; },
    get openVirtualDoc() { return openVirtualDoc; },
    get propsTimeText() { return propsTimeText; },
    // 状态栏编码菜单的「重新读取」：传一次性编码重读，不改该格式的打开编码偏好
    get reloadActive() { return reloadActive; },
    get requestReload() { return requestReload; },
    get renderMarkdownPreview() { return renderMarkdownPreview; },
    get rt() { return rt; },
    get runArgsText() { return runArgsText; },
    get runController() { return runController; },
    get saveDoc() { return saveDoc; },
    get scheduleWordCount() { return scheduleWordCount; },
    get selectSettingsPane() { return selectSettingsPane; },
    get setConfirmAction() { return setConfirmAction; },
    get settings() { return settings; },
    get structurePanel() { return structurePanel; },
    get switchMode() { return switchMode; },
    get syncIntegrationStatus() { return syncIntegrationStatus; },
    get termCwd() { return termCwd; },
    get textArea() { return textArea; },
    get themes() { return themeRegistry.listUiThemes(); },
    get updateStatus() { return updateStatus; },
    get updateWindowTitle() { return updateWindowTitle; },
    get workspaceFolder() { return currentRoot(); },
    // 关窗脏标记把便签的防抖窗口算进去（anyDirty 可能在 bridgeUI 解构前被调用，读早期 flag 防 TDZ）
    get memoHasPending() { return () => memoPendingFlag; },
});
const {
    CSV_COL_MIN_WIDTH,
    CSV_ROW_NUM_WIDTH,
    INDENTS,
    LANG_DEFS,
    TREE_MAX_CHILDREN,
    applyRunProfile,
    applyWritingFormat,
    applyWritingMode,
    canSplitDoc,
    cancelAutoSave,
    closeFootPopover,
    editorLocale,
    effectiveToolEnv,
    flash,
    fmtSize,
    formatDisplayName,
    insertSceneSeparator,
    isHtmlDoc,
    isSqlSupportedDoc,
    isSvgDoc,
    jumpToPosition,
    markdownRenderer,
    mdPreviewWidthLabel,
    normalizeLegacySqlMode,
    openCloseConfirmDialog,
    openConfirmDialog,
    openGotoDialog,
    openWritingNameDialog,
    renderEnvVarsPane,
    renderFmtTable,
    renderFormatPane,
    renderLangPane,
    renderMarkdownHtml,
    renderMermaidBlocks,
    renderPluginsPane,
    renderRunPane,
    resolveMarkdownImages,
    scheduleAutoSave,
    scheduleCursorPosition,
    scheduleCursorStat,
    scheduleWritingCaret,
    setDirty,
    splitKindFor,
    toggleWritingMode,
    toolEnvFor,
    updateAiWidthWidget,
    updateBackendDirty,
    updateCursorPosition,
    updateTabDirty,
    updateWindowTitle,
    updateWritingStats,
    viewDisabled,
    viewLabel,
    viewOptionsFor,
    writingFormatable,
} = writingUI;
// 自动保存的唯一调度实现来自 writing-ui（它闭包着 dirty/file/editor/settings），
// 注入给 DocService 让设置页经同一份实现生效——缺这一行，设置里开自动保存对
// 「已有未保存修改」的文档不触发保存（两条路径接到不同实现）。
docSvc.bindAutoSave(scheduleAutoSave, cancelAutoSave);

// 内容区层主人：#tabs-host（标签页宿主）/ #welcome / #reading-view / #home-view 的互斥切换
// 唯一入口。放组合根而不是各域：三层各自被不同域驱动（文档状态、阅读模式、将来的引导页），
// 谁也不该直接改别人的 hidden。
const contentLayer = createContentLayer({
    tabs: els.tabsHost,
    welcome: els.welcome,
    reading: document.getElementById('reading-view'),
    home: document.getElementById('home-view'),
    onboarding: onboardingRoot,
});
const setContentLayer = contentLayer.set;

// 首次启动向导。草稿确认后走设置页同一套应用与落盘流程。
const onboardingView = createOnboardingView({
    root: onboardingRoot,
    getSettings: () => settings,
    harness: aiPanelHost.harnessPreferences,
    notificationTargets: desktopNotifyTargets,
    fonts: {ui: uiFonts, cjk: cjkFonts},
    // 「前往模型配置」：向导先让出画面开 设置 → 模型，设置窗整体关掉后回到原步骤继续。
    openModelSettings: () => {
        onboardingView.pause();
        try {
            openSettings('models');
            resumeOnboardingWhenSettingsClosed();
        } catch (e) {
            console.warn('[onboarding] 打开模型设置失败', e);
            onboardingView.resume();
        }
    },
    commitSettings: (changes) => {
        Object.assign(settings, changes);
        if ('keyStyle' in changes) setKeyStyle(settings.keyStyle);
        else applySettings();
        if (typeof changes.aiFloatMode === 'string') setAIPanelMode(changes.aiFloatMode);
    },
    // 完成标记落 AppData/onboarding.json，失败只记日志：关掉向导本身不该被 IO 卡住。
    markDone: (mode) => {
        try {
            const p = (backend as any).SetOnboarding?.(mode || '');
            if (p && typeof p.catch === 'function') p.catch((e: any) => console.warn('[onboarding] 写入失败', e));
        } catch (e) { console.warn('[onboarding] 写入失败', e); }
    },
    setVisible: (open) => { contentLayer.setOnboarding(open); syncAllBrowserTabs(); },
    openAIPanel: () => toggleAIPanel(true),
});

// 等设置窗（含 dialog-mask 遮罩）整体关掉后回调一次。观察遮罩而不是设置窗本身：
// 设置页里再开子弹窗（确认框等）会临时藏起设置窗，但遮罩只在整体关闭（closeDialogs）时才隐藏。
function resumeOnboardingWhenSettingsClosed(): void {
    const mask = document.getElementById('dialog-mask');
    if (!mask || typeof MutationObserver === 'undefined') {
        onboardingView.resume();
        return;
    }
    const observer = new MutationObserver(() => {
        if (!mask.classList.contains('hidden')) return;
        observer.disconnect();
        onboardingView.resume();
    });
    observer.observe(mask, {attributes: true, attributeFilter: ['class']});
}

// 设置 → 关于 → 「重新查看引导」，先关闭已完成操作的设置页。
const aboutOnboardingBtn = document.getElementById('about-onboarding');
if (aboutOnboardingBtn) {
    aboutOnboardingBtn.addEventListener('click', () => {
        closeDialogs();
        onboardingView.open();
    });
}

const editorGroupsMod = createEditorGroups({
    // 浏览器工具栏的准星按钮（editor 域）→ 组合根的拾取入口
    pickBrowserElement: (doc: any) => pickBrowserElement(doc),
    // mode=background 实例被点开成标签页后关闭时退回后台（实例离屏保留，AI 不断链）
    get stowAIBrowserTab() { return stowAIBrowserTab; },
    get setContentLayer() { return setContentLayer; },
    set currentMode(v) { docSvc.currentMode = v; },
    set dirty(v) { docSvc.dirty = v; },
    set file(v) { docSvc.file = v; },
    set editor(v) { docSvc.editor = v; },
    set docSeq(v) { docSeq = v; },
    get activityLog() { return activityLog; },
    get aiPanel() { return aiPanel; },
    // 失败 / 后台事件通知（消息中心 + toast + 节流）：文件被外部改动未重载等
    get notifyFailure() { return (...args: any[]) => (failureNotifier.notifyFailure as any)(...args); },
    // 内容区有文档被打开/切到前台：解开编辑区收起态（见 revealEditorForContent）
    get onDocVisible() { return revealEditorForContent; },
    get aiReferenceFileMenuItems() { return aiReferenceFileMenuItems; },
    get applyReadOnlyToDoc() { return applyReadOnlyToDoc; },
    get applyEditorKeybindings() { return (aceEditor: any) => editorKeybindings.applyTo(aceEditor); },
    get applySettings() { return applySettings; },
    get applyWritingMode() { return applyWritingMode; },
    // 导航历史 dwell 锚点（editor/nav-history.js）：光标停留 ≥2s 记一个可返回锚点
    get noteNavCursorActivity() { return navHistory.noteCursorActivity; },
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    // 个人浏览器标签关闭时从恢复列表移除（shell/browser-tab-restore.js）
    get browserTabRestore() { return browserTabRestore; },
    get cancelAutoSave() { return cancelAutoSave; },
    get canSplitDoc() { return canSplitDoc; },
    get closeDialogs() { return closeDialogs; },
    get closedTabs() { return docSvc.closedTabs; },
    get closeFootPopover() { return closeFootPopover; },
    get copyText() { return copyText; },
    get createAgentView() { return createAgentView; },
    get createAgentTeamView() { return createAgentTeamView; },
    get createSideChatView() { return createSideChatView; },
    get createComposerExpandView() { return createComposerExpandView; },
    // 桌面控制标签页（段列表 + 操作流水，每会话一个）
    get createDesktopOpsView() { return createDesktopOpsView; },
    get createGroupMemberView() { return createGroupMemberView; },
    get createOrchestrationView() { return createOrchestrationView; },
    get createBgTermView() { return createBgTermView; },
    get createAppPageView() { return createAppPageView; },
    get createDbTabView() { return createDatabaseTabView; },
    get createMemoView() { return createMemoView; },
    get CSV_COL_MIN_WIDTH() { return CSV_COL_MIN_WIDTH; },
    get CSV_ROW_NUM_WIDTH() { return CSV_ROW_NUM_WIDTH; },
    get ctxMenu() { return ctxMenu; },
    get currentMode() { return docSvc.currentMode; },
    get dirty() { return docSvc.dirty; },
    get docs() { return docSvc.docs; },
    get docSeq() { return docSeq; },
    get editor() { return docSvc.editor; },
    get editorLocale() { return editorLocale; },
    get els() { return els; },
    get explorer() { return currentExplorer(); },
    get file() { return docSvc.file; },
    get findDocByPath() { return findDocByPath; },
    get flash() { return flash; },
    get fmtSize() { return fmtSize; },
    get formatDisplayName() { return formatDisplayName; },
    get getFormatSettings() { return getFormatSettings; },
    get gitStateCache() { return gitStateCache; },
    get installReadOnlyGuards() { return installReadOnlyGuards; },
    get isHtmlDoc() { return isHtmlDoc; },
    get isSqlSupportedDoc() { return isSqlSupportedDoc; },
    get isSvgDoc() { return isSvgDoc; },
    get jumpToPosition() { return jumpToPosition; },
    get knownDocViews() { return knownDocViews; },
    get markdownRenderer() { return markdownRenderer; },
    get mdPreviewWidthLabel() { return mdPreviewWidthLabel; },
    get normalizeLegacySqlMode() { return normalizeLegacySqlMode; },
    get openBrowserTab() { return openBrowserTab; },
    // 浏览器标签页地址栏【AI】胶囊：点击跳回绑定会话（定义在本文件后段，getter 惰性求值避开 TDZ）
    get focusAISession() { return focusAISession; },
    // AI 浏览器「首次创建是否切前台」判定用的内容区状态（编辑稿收起也算内容区为空）
    get isEditorCollapsed() { return isEditorCollapsed; },
    get openConfirmDialog() { return openConfirmDialog; },
    get openDiffDialog() { return openDiffDialog; },
    get openInNewWindows() { return openInNewWindows; },
    get openNameDialog() { return openNameDialog; },
    get openPath() { return openPath; },
    get openSettings() { return openSettings; },
    get parentFolderOf() { return parentFolderOf; },
    get pathWithinValue() { return pathWithinValue; },
    get pendingDocViews() { return pendingDocViews; },
    get plainTextExtensions() { return plainTextExtensions; },
    get reloadActive() { return reloadActive; },
    get renderMarkdownHtml() { return renderMarkdownHtml; },
    get renderMermaidBlocks() { return renderMermaidBlocks; },
    get resolveMarkdownImages() { return resolveMarkdownImages; },
    get rt() { return rt; },
    get save() { return save; },
    get saveSessionNow() { return saveSessionNow; },
    get scheduleCursorPosition() { return scheduleCursorPosition; },
    get scheduleAutoSave() { return scheduleAutoSave; },
    get scheduleCursorStat() { return scheduleCursorStat; },
    get scheduleSessionSave() { return scheduleSessionSave; },
    get scheduleStructureRefresh() { return scheduleStructureRefresh; },
    get scheduleWordCount() { return scheduleWordCount; },
    get scheduleWritingCaret() { return scheduleWritingCaret; },
    get sessionPathKey() { return sessionPathKey; },
    get setDirty() { return setDirty; },
    get setDocReadOnly() { return setDocReadOnly; },
    get setDragCursor() { return setDragCursor; },
    get settings() { return settings; },
    get settingsKey() { return settingsKey; },
    get persistSettingsLight() { return persistSettingsLight; },
    get splitKindFor() { return splitKindFor; },
    get structurePanel() { return structurePanel; },
    get switchMode() { return switchMode; },
    get syncExplorerActive() { return syncExplorerActive; },
    get syncRunButtonState() { return syncRunButtonState; },
    get TREE_MAX_CHILDREN() { return TREE_MAX_CHILDREN; },
    get updateBackendDirty() { return updateBackendDirty; },
    get updateCursorPosition() { return updateCursorPosition; },
    get updateSearchState() { return updateSearchState; },
    get updateTabDirty() { return updateTabDirty; },
    get updateWindowTitle() { return updateWindowTitle; },
    get updateWordCount() { return updateWordCount; },
    get updateWritingStats() { return updateWritingStats; },
    get viewLabel() { return viewLabel; },
    get viewOptionsFor() { return viewOptionsFor; },
    get workspaceFolder() { return currentRoot(); },
});
const {
    activateDoc,
    addDocToFocusedGroup,
    applyAceMode,
    applyCsvTableZoom,
    applyImageZoom,
    browserViewportLabel,
    closeDocNow,
    closeDocsWithConfirm,
    closeSqlView,
    createDoc,
    createDocEditor,
    createGroup,
    dismissBanner,
    doRedo,
    doUndo,
    enterAudioView,
    enterBinaryView,
    enterCsvTable,
    enterDocumentView,
    enterModelView,
    enterPdfView,
    enterHtmlPreview,
    enterImageView,
    enterMarkdownPreview,
    enterPluginView,
    enterSplitView,
    enterSqlView,
    enterSvgRender,
    enterTextView,
    enterVideoView,
    exitSplitView,
    expandAllWithGuard,
    flushCsvCellEditor,
    groupDocs,
    setFocusedGroupId,
    setSplitRoot,
    groupOfDoc,
    handleAIWorkspaceFileChanged,
    handleExternalDocChanges,
    hideAudioView,
    hideBanner,
    hideDocumentView,
    hideModelView,
    hidePdfView,
    hideHtmlPreview,
    hidePluginView,
    hideSvgRender,
    hideVideoView,
    hookCodeFoldRanges,
    hookMultiCursor,
    humanizeCounts,
    initCodeFoldHover,
    jumpBookmark,
    addBookmarkAt,
    removeBookmarkAt,
    clearDocBookmarks,
    leaveCsvTable,
    leaveHtmlPreview,
    leaveMarkdownPreview,
    markDocDirty,
    mdSyncScrollFromAce,
    moveTabInGroup,
    openWithDefaultApp,
    patchViewContext,
    refreshPatchMarkers,
    rememberDocView,
    captureDocView,
    applyDocView,
    renderBookmarks,
    renderBreadcrumb,
    renderCsvTableView,
    renderEditorLayout,
    renderMarkdownPreview,
    renderTabs,
    reopenClosedTab,
    releaseAudio,
    releaseDocument,
    releaseModel,
    releasePdf,
    releaseVideo,
    requestCloseDoc,
    revertDocToSaved,
    scheduleGitGutter,
    setBrowserViewport,
    setFilename,
    showBanner,
    showHtmlPreview,
    showImageMenu,
    showMdPreviewMenu,
    toggleImageInfo,
    showPathInFolder,
    showSvgMenu,
    syncAllBrowserTabs,
    syncBrowserTab,
    syncTabReadOnly,
    syncSavedTab,
    textArea,
    toggleBookmark,
    toggleFocusedNode,
    updateBrowserTitle,
    updateDocChrome,
    updateStatus,
    zoomCsvTable,
    zoomImageBy,
    zoomSvgRenderBy,
} = editorGroupsMod;
// app_control 书签动作执行体（phase4 M2）：编辑器域函数经 getter 活引用注入。
const bookmarkActions = createBookmarkActions({
    getDocs: () => docSvc.docs,
    getFile: () => docSvc.file,
    findDocByPath,
    // openPaths / selectLineInDoc 在下方 docOpen 工厂才接线（TDZ 规避）：薄箭头延迟求值。
    openPaths: (...a: any[]) => (openPaths as any)(...a),
    selectLineInDoc: (...a: any[]) => (selectLineInDoc as any)(...a),
    addBookmarkAt,
    removeBookmarkAt,
    clearDocBookmarks,
    rememberDocView,
});
// 内置类型表由 new-file-menu.js 单一来源派生；属性面板的「新建文档」菜单保持既有行为，
// 资源管理器右键的「新建」子菜单则按 settings.newFileMenu 合成（见 explorer-ops.js）。
// 新建文件类型菜单项（MB2）：NEW_FILE_TYPES 派生与合成已移入 explorer/new-file-menu.ts。

// 临时草稿扩展名记忆（MB2）：域逻辑在 explorer/new-file-menu.ts。
const rememberScratchExt = createRememberScratchExt({getSettings: () => settings, persistSettingsLight});

// ---- 资源管理器域操作（explorer-ops.js） ----
// ---- 编辑器右键菜单域（editor-menus.js） ----
// ---- 结构面板域（structure-panel.js） ----
const structurePanelCtrl = createStructurePanelController({
    get STRUCTURE_CACHE_LIMIT() { return STRUCTURE_CACHE_LIMIT; },
    get aiPanel() { return aiPanel; },
    get applySidebarUI() { return applySidebarUI; },
    get copyStructureTree() { return copyStructureTree; },
    get createStructurePanel() { return createStructurePanel; },
    get ctxMenu() { return ctxMenu; },
    get currentMode() { return docSvc.currentMode; },
    get currentSidebarView() { return currentSidebarView; },
    get els() { return els; },
    get exportStructureTree() { return exportStructureTree; },
    get file() { return docSvc.file; },
    get iconSvg() { return iconSvg; },
    get parseStructure() { return parseStructureWithOutline; },
    get selectLineInDoc() { return selectLineInDoc; },
    get settings() { return settings; },
    set settings(v) { settings = v; },
    get settingsKey() { return settingsKey; },
    get persistSettingsLight() { return persistSettingsLight; },
    get structureCache() { return structureCache; },
    get structurePanel() { return structurePanel; },
    set structurePanel(v) { structurePanel = v; },
    get structureRefreshTimer() { return structureRefreshTimer; },
    set structureRefreshTimer(v) { structureRefreshTimer = v; },
    get structureWorker() { return structureWorker; },
    set structureWorker(v) { structureWorker = v; },
    get structureWorkerBroken() { return structureWorkerBroken; },
    set structureWorkerBroken(v) { structureWorkerBroken = v; },
    get structureWorkerPending() { return structureWorkerPending; },
    get structureWorkerSeq() { return structureWorkerSeq; },
            set structureWorkerSeq(v) { structureWorkerSeq = v; },
});
const structureTextForDoc = (...a: any[]) => (structurePanelCtrl.structureTextForDoc as any)(...a);
const scheduleStructureRefresh = (...a: any[]) => (structurePanelCtrl.scheduleStructureRefresh as any)(...a);
const initStructurePanel = (...a: any[]) => (structurePanelCtrl.initStructurePanel as any)(...a);
const structureTreeText = (...a: any[]) => (structurePanelCtrl.structureTreeText as any)(...a);

// —— 光标路径复制 + 导航历史（docs/unfinished-plans/json-cursor-path-copy.md / cursor-nav-history.md）——
// 域逻辑全在 editor/ 兄弟模块（超线增量纪律），这里只接 deps 与两个宿主能力：取当前光标、执行跳转。
const jsonPathCopy = createJsonPathCopy({
    get file() { return docSvc.file; },
    get currentMode() { return docSvc.currentMode; },
    get editor() { return docSvc.editor; },
    get textArea() { return textArea; },
    get structureTextForDoc() { return structureTextForDoc; },
    get copyText() { return copyText; },
    get flash() { return flash; },
});

// 导航条目采集/跳转（MB15）：editor/nav-history.ts 的 createNavCapture。
const navCapture = createNavCapture({
  getFile: () => docSvc.file, getDocs: () => docSvc.docs, findDocByPath,
  // openPaths/selectLineInDoc 来自 createDocOpen（在其后才解构），薄箭头延迟到调用时解析，避免 TDZ
  openPaths: (...a: any[]) => (openPaths as any)(...a), selectLineInDoc: (...a: any[]) => (selectLineInDoc as any)(...a),
});
const {navCaptureCursor, navJumpToEntry} = navCapture;

const navHistory = createNavHistory({
    get getCurrent() { return navCaptureCursor; },
    get jumpTo() { return navJumpToEntry; },
});

const editorMenus = createEditorMenus({
    get aiEditorReferenceMenuItems() { return aiEditorReferenceMenuItems; },
    get applySettings() { return applySettings; },
    get backend() { return backend; },
    get closeFolder() { return closeFolder; },
    get closeReadingForEditor() { return closeReadingForEditor; },
    get copyText() { return copyText; },
    get createContextMenu() { return createContextMenu; },
    get createPalette() { return createPalette; },
    get createReadingMode() { return createReadingMode; },
    get setContentLayer() { return setContentLayer; },
    // 编辑器选区「存为临时草稿」：编排在 explorer-ops，这里只传选区文本与当前文档扩展名
    get createScratchFile() { return createScratchFile; },
    get ctxMenu() { return ctxMenu; },
    set ctxMenu(v) { ctxMenu = v; },
    get currentMode() { return docSvc.currentMode; },
    get defaultFolderDir() { return defaultFolderDir; },
    get doRedo() { return doRedo; },
    get doUndo() { return doUndo; },
    get docs() { return docSvc.docs; },
    get editor() { return docSvc.editor; },
    get els() { return els; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get formatDocument() { return formatDocument; },
    get isDialogOpen() { return isDialogOpen; },
    get jumpToPosition() { return jumpToPosition; },
    get newDocument() { return newDocument; },
    get openDialog() { return openDialog; },
    get openBrowserTab() { return openBrowserTab; },
    get openFindBar() { return openFindBar; },
    get openFolderDialog() { return openFolderDialog; },
    get openPath() { return openPath; },
    get openSettings() { return openSettings; },
    get palette() { return palette; },
    set palette(v) { palette = v; },
    get paletteActions() { return paletteActions; },
    get pluginEditorMenuItems() { return pluginEditorMenuItems; },
    get readingMode() { return readingMode; },
    set readingMode(v) { readingMode = v; },
    get requestReload() { return requestReload; },
    get runController() { return runController; },
    get settings() { return settings; },
    get showImageMenu() { return showImageMenu; },
    get toggleImageInfo() { return toggleImageInfo; },
    get showInFolder() { return showInFolder; },
    get pickPreviewKind() { return pickPreviewKind; },
    get openLivePreview() {
        return () => {
            if (!docSvc.file || !docSvc.file.path) return;
            backend.OpenLivePreview(docSvc.file.path).catch((e: any) => flash('打开实时预览窗失败：' + ((e && e.message) || e), true));
        };
    },
    get showMdPreviewMenu() { return showMdPreviewMenu; },
    get showMdLiveMenu() { return showMdLiveMenu; },
    get showSvgMenu() { return showSvgMenu; },
    get toggleBookmark() { return toggleBookmark; },
    get openBookmarkList() { return openBookmarkList; },
    get clearCurrentDocBookmarks() { return clearDocBookmarksCurrent; },
    get textArea() { return textArea; },
    get workspaceFolder() { return currentRoot(); },
    // 光标 → JSONPath（editor/json-path-copy.js）：右键菜单「复制 JSON 路径」的可用判定与动作
    get canCopyJsonPath() { return jsonPathCopy.canCopyJsonPath; },
    get copyJsonPath() { return jsonPathCopy.copyJsonPath; },
    // 窗口**绑定**的工作区（多工作区恒空）：「关闭文件夹」这类「关掉窗口绑定的目录」的动作
    // 必须看它，不能看 currentRoot——后者在多工作区下是聚焦会话的仓库，关不掉。
    get boundWorkspaceFolder() { return () => wsSvc.folder || ''; },
});
const selectedText = (...a: any[]) => (editorMenus.selectedText as any)(...a);
const initContextMenus = (...a: any[]) => (editorMenus.initContextMenus as any)(...a);

// Markdown 即时编辑右键菜单（docs/unfinished-plans/markdown-live-edit-handoff.md §3）：
// 复用 editorMenus 的 ctxMenu 实例与弹层栈；快捷键与菜单共用 markdown-live-commands 的动作。
const markdownLiveMenu = createMarkdownLiveMenu({
    getCtxMenu: () => editorMenus.getCtxMenu(),
    get backend() { return backend; },
    get copyText() { return copyText; },
    get flash() { return flash; },
});
const showMdLiveMenu = (doc: any, x: number, y: number) => markdownLiveMenu.open(doc, x, y);

const explorerOps = createExplorerOps({
    get actRel() { return actRel; },
    get activityLog() { return activityLog; },
    get aiReferenceFileMenuItems() { return aiReferenceFileMenuItems; },
    // 插件文件树右键动作（按路径/扩展名命中）
    get pluginFileActionsFor() {
        return (path: any) => pluginHostWiring.actionsWithCtx(path, currentRoot() || '');
    },
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get closeDocNow() { return closeDocNow; },
    get closedTabs() { return docSvc.closedTabs; },
    set closedTabs(v) { docSvc.closedTabs = v; },
    get copyStructuredDir() { return copyStructuredDir; },
    get copyText() { return copyText; },
    get ctxMenu() { return ctxMenu; },
    get docs() { return docSvc.docs; },
    get explorer() { return currentExplorer(); },
    get exportStructuredDir() { return exportStructuredDir; },
    get file() { return docSvc.file; },
    get fileClipboard() { return fileClipboard; },
    set fileClipboard(v) { fileClipboard = v; },
    get flash() { return flash; },
    get gitStateCache() { return gitStateCache; },
    get newFileTypeMenuItems() { return newFileTypeMenuItems; },
    get openSettings() { return openSettings; },
    get openConfirmDialog() { return openConfirmDialog; },
    get openDiffDialog() { return openDiffDialog; },
    get openFolderWorkspace() { return openFolderWorkspace; },
    get openInNewWindows() { return openInNewWindows; },
    get openNameDialog() { return openNameDialog; },
    get openPath() { return openPath; },
    get openWithDefaultApp() { return openWithDefaultApp; },
    get readingMode() { return readingMode; },
    get rememberScratchExt() { return rememberScratchExt; },
    get renderBreadcrumb() { return renderBreadcrumb; },
    get renderTabs() { return renderTabs; },
    get renderWorkspaceCrumbs() { return renderWorkspaceCrumbs; },
    get setFilename() { return setFilename; },
    get settings() { return settings; },
    get showFileProperties() { return showFileProperties; },
    get showGitDiff() { return showGitDiff; },
    get showPathInFolder() { return showPathInFolder; },
    // 空草稿建好后切到可写的视图（预览型格式首屏是预览，见 createScratchFile）
    get switchMode() { return switchMode; },
    get updateWindowTitle() { return updateWindowTitle; },
    get workspaceFolder() { return wsSvc.folder; },
    set workspaceFolder(v) { wsSvc.folder = v; },
    // 「当前根」：单工作区=窗口工作区，多工作区=聚焦会话的工作区。
    // 本模块只有 workspaceFolder 用于**写回窗口绑定**（重命名/移动后改根），
    // 那必须是真值；「临时文件落哪 / 是否可用 / 复制相对路径」读这个。
    get currentRootOf() { return () => currentRoot(); },
    // 重命名/移动把当前根自己也搬走时，视图根要同步（否则 currentRoot 仍指向旧路径）。
    get setCurrentRoot() {
        return (next: any) => {
            if (!isMultiWorkspace()) return;
            viewRootMod.lastFocusedRoot = next || '';
            renderWorkspaceCrumbs();
            updateWindowTitle();
        };
    },
});
const parentFolderOf = (...a: any[]) => (explorerOps.parentFolderOf as any)(...a);
const samePathValue = (...a: any[]) => (explorerOps.samePathValue as any)(...a);
const pathWithinValue = (...a: any[]) => (explorerOps.pathWithinValue as any)(...a);
const setFileClipboard = (...a: any[]) => (explorerOps.setFileClipboard as any)(...a);
const moveEntriesByDrag = (...a: any[]) => (explorerOps.moveEntriesByDrag as any)(...a);
const pasteFileClipboard = (...a: any[]) => (explorerOps.pasteFileClipboard as any)(...a);
const openCreateEntryDialog = (...a: any[]) => (explorerOps.openCreateEntryDialog as any)(...a);
// 临时草稿：编排在 explorer-ops（唯一实现），文件菜单 / 编辑器右键只经这两个别名复用
const createScratchFile = (...a: any[]) => (explorerOps.createScratchFile as any)(...a);
const scratchMenuItems = (...a: any[]) => (explorerOps.scratchMenuItems as any)(...a);
const deleteExplorerEntries = (...a: any[]) => (explorerOps.deleteExplorerEntries as any)(...a);
const showExplorerMenu = (...a: any[]) => (explorerOps.showExplorerMenu as any)(...a);

// closeReadingForEditor 退出阅读模式再打开编辑器（阅读模式不进标签页）
function closeReadingForEditor() {
    if (readingMode && readingMode.isActive()) readingMode.close();
}

function findDocByPath(path: any) {
    const key = String(path || '').replace(/\\/g, '/').toLowerCase();
    return docSvc.docs.find((d: any) => String(d.path || '').replace(/\\/g, '/').toLowerCase() === key) || null;
}

// 运行配置的目标文件在某个标签里有未保存修改（磁盘目标运行前提示用）
function openDocDirtyByPath(path: any) {
    const doc = findDocByPath(path);
    return !!doc && !!doc.dirty;
}

// 配置编辑器选目标文件：只选路径不打开

// 插件文档导入器编排拆到 plugin/plugin-importer.js（phase4 M3）；UI/后端能力经 deps 注入。
const pluginImporter = createPluginImporter({
    elsDialogs,
    openConfirmDialog,
    flash: (...args: any[]) => (flash as any)(...args),
    get backend() { return backend; },
    // 导入器 ctx 的 workspace：与命令 / 视图同口径取「当前根」（多工作区下是聚焦会话的仓库）
    get workspaceFolder() { return currentRoot(); },
    openVirtualDoc: (...args: any[]) => (openVirtualDoc as any)(...args),
    activityLog,
});
const {openWithPluginImporter} = pluginImporter;

// 文档打开族（MB3）：域逻辑在 shell/doc-open.ts，宿主状态经 getter 延迟求值。
const docOpen = createDocOpen({
  get file() { return docSvc.file; },
  get docs() { return docSvc.docs; },
  get backend() { return backend; },
  get settings() { return settings; },
  get currentMode() { return docSvc.currentMode; },
  findDocByPath, flash, detectFormat, getFormatSettings,
  get openFolderSmart() { return openFolderSmart; },
  openWithPluginImporter, createDoc, isScratchPath, currentRoot,
  addDocToFocusedGroup,
  get rememberRecentOpen() { return rememberRecentOpen; },
  activityLog, activateDoc, applyReadOnlyToDoc, syncTabReadOnly,
  refreshPatchView, patchViewContext, updateStatus,
  get syncRunButtonState() { return syncRunButtonState; },
  get switchMode() { return switchMode; },
  navHistory,
});
const {
  openPathsHere, openInNewWindows, openPaths, openPath, setDocReadOnly,
  waitUntil, selectLineInDoc, openTargets, baseNameOf,
} = docOpen;

async function openDialog() {
    try {
        const paths = await backend.OpenFilesDialog();
        const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
        if (list.length) await openPaths(list);
    } catch (e) {
        flash('打开失败：' + e, true);
    }
}

// 项目徽标 projectBadgeText 在 shell/workspace/workspace-crumbs.ts（纯函数，面包屑与标题栏弹层共用）。

// 标题栏工作区面包屑（MB3）：域逻辑在 shell/workspace-crumbs.ts，宿主状态经 getter 延迟求值。
const workspaceCrumbs = createWorkspaceCrumbs({
  get aiPanel() { return aiPanel; },
  get els() { return els; },
  get gitStateCache() { return gitStateCache; },
  currentRoot, baseNameOf, projectBadgeText, isMultiWorkspace,
  get viewRootMod() { return viewRootMod; },
});
const {displayRoot, focusedSessionWorkspace, renderWorkspaceCrumbs} = workspaceCrumbs;

const titlebarPopovers = createTitlebarPopovers({
    get applyRunProfile() { return applyRunProfile; },
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get els() { return els; },
    get elsDialogs() { return elsDialogs; },
    get file() { return docSvc.file; },
    get fileIconSpec() { return fileIconSpec; },
    get flash() { return flash; },
    get gitRootDir() { return gitRootDir; },
    get openFolderDialog() { return openFolderDialog; },
    get openFolderSmart() { return openFolderSmart; },
    get openNameDialog() { return openNameDialog; },
    get openSettings() { return openSettings; },
    get openVirtualDoc() { return openVirtualDoc; },
    get projectBadgeText() { return projectBadgeText; },
    get readRecentOpen() { return readRecentOpen; },
    get refreshGitStatus() { return refreshGitStatus; },
    get reloadAllFromDisk() { return reloadAllFromDisk; },
    get samePathValue() { return samePathValue; },
    get settings() { return settings; },
    get switchSidebarView() { return switchSidebarView; },
    get workspaceFolder() { return currentRoot(); },
});
const {
    closeGitBranchPopover,
    closeRunConfigPopover,
    gitPopNewBranch,
    gitPopOpenCommit,
    gitPopPush,
    gitPopUpdateProject,
    showBranchMenu,
    showProjectMenu,
    showRunConfigMenu,
    syncRunConfigWidget,
    touchRunProfileRecency,
} = titlebarPopovers;

// 工作区打开族（MB4）：域逻辑在 shell/workspace-open.ts，宿主状态经 getter/setter 延迟求值。
const workspaceOpen = createWorkspaceOpen({
  get workspaceFolder() { return wsSvc.folder; },
  set workspaceFolder(v) { wsSvc.folder = v; },
  get file() { return docSvc.file; },
  get backend() { return backend; },
  get settings() { return settings; },
  get els() { return els; },
  get explorer() { return currentExplorer(); },
  get editor() { return docSvc.editor; },
  get structurePanel() { return structurePanel; },
  get aiPanel() { return aiPanel; },
  get mavenUi() { return mavenUi; },
  get dbSidebarRenderHook() { return dbSidebarRenderHook; },
  get mavenSidebarRenderHook() { return mavenSidebarRenderHook; },
  get wipeguardCtrl() { return wipeguardCtrl; },
  get gitStateCache() { return gitStateCache; },
  get memoWorkspaceChanged() { return memoWorkspaceChanged; },
  get notifyAIGitEntry() { return notifyAIGitEntry; },
  get refreshGitStatus() { return refreshGitStatus; },
  applyViewRoot, syncWorkspaceWatcher, unwatchWipeguardRoot,
  renderWorkspaceCrumbs, updateWindowTitle, flash, applySettings, activityLog,
  baseNameOf, isMultiWorkspace, pathKey, normalizeWsKey,
  pluginHostWiring, getPluginHookBus, workspaceHiddenCtl,
  get runWorkspaceInitializers() { return (dir: string) => pluginTaskRuntime.runWorkspaceInitializers(dir); },
  get toggleSidebarFilter() { return sidebarFilterUi.toggle; },
  get renderAppPagesNav() { return renderAppPagesNav; },
  get currentSidebarView() { return currentSidebarView; },
  get rememberRecentOpen() { return rememberRecentOpen; },
  get saveSessionNow() { return saveSessionNow; },
  get scheduleSessionSave() { return scheduleSessionSave; },
  get sessionPathKey() { return sessionPathKey; },
  get lifecycleHooksCtl() { return lifecycleHooksCtl; },
});
const {
  defaultFolderDir, openFolderDialog, syncWindowRegRegistration, openFolderWorkspace,
  openFolderSmart, closeFolder, applySidebarUI, toggleSidebar, setSidebarMode,
  syncExplorerActive, currentSessionScopeRoot, workspaceMarkOpened,
} = workspaceOpen;

// 运行按钮可用状态（shell/titlebar/run-button.ts）：绑定了配置看配方，否则看当前文件与只读
const syncRunButtonState = createRunButtonSync({
    button: () => els.tbRun,
    getSettings: () => settings,
    getFile: () => docSvc.file,
    // syncRunConfigWidget 由 titlebarPopovers 解构、晚于这里定义：薄箭头延迟到同步时取
    syncRunConfigWidget: () => syncRunConfigWidget(),
});

function initActivityBar() {
    syncRunButtonState();
    if (!els.activityBar) return;
    // 普通按钮（侧栏 / 底部面板 / 便签 / 折叠 / 应用页面 / 设置 / 关于）的绑定在
    // shell/titlebar/activity-bar.ts；运行按钮、运行配置菜单与「更多」菜单的点击绑定留在组合根。
    // 不同元素上的监听注册先后不影响行为，故统一在活动栏就绪后一次装配。
    installActivityBarBindings({
        elements: els,
        actions: {
            toggleSidebarView: (view: string) => toggleSidebarView(view),
            toggleDockView: (view: string) => toggleDockView(view),
            openMemoTab: () => openMemoTab(),
            toggleEditorCollapsed: () => toggleEditorCollapsed(),
            toggleAppPagesPanel: () => toggleAppPagesPanel(),
            openSettings: (pane: string) => openSettings(pane),
        },
    });
    // 活动栏图标自定义顺序：启动先按 settings 应用一次，再挂拖动排序。
    // 顺序是用户偏好（跨窗同步），drop 后走 persistSettingsLight（只落盘 + 广播，不重绘设置页）。
    applyActivityBarOrder(els.activityBar, settings);
    installActivityBarReorder({
        root: els.activityBar,
        onOrderChange: (kind: any, order: string[]) => {
            // order 里可能含分隔线哨兵 'sep'：落盘前归一化（相邻合并、末尾补一条、丢掉未知项）
            const next = normalizeActivityBarOrder(kind, order);
            if (kind === 'top') settings.activityBarTop = next;
            else settings.activityBarBottom = next;
            // 再应用一次：拖拽只动了按钮，分隔线元素要按新顺序重建 / 归并
            applyActivityBarOrder(els.activityBar, settings);
            persistSettingsLight();
        },
    });
    // 搜索入口已从活动栏移除（Ctrl+F / Ctrl+Shift+F 与菜单「编辑」两项兜底）：
    // 活动栏只留面板开关。
    if (els.tbRun) els.tbRun.addEventListener('click', () => (runController as any).run());
    if (els.tbRunConfig) els.tbRunConfig.addEventListener('click', () => showRunConfigMenu(els.tbRunConfig));
    // 浏览器入口已从活动栏移到「应用页面」侧栏面板与文件菜单：
    // 活动栏只留面板开关，一次性动作不该和开关抢位置。
    // 「更多」= 视图菜单 + 应用页面（条目组装在 activity-bar.ts 的 buildMoreMenuItems；点击绑定留组合根）
    if (els.abMore) els.abMore.addEventListener('click', () => {
        if (!ctxMenu) return;
        const rect = els.abMore.getBoundingClientRect();
        ctxMenu.open(buildMoreMenuItems({viewMenuItems: () => menuItems('view'), settings, openAppPageTab}), rect.right + 6, rect.top - 4);
    });
    applySidebarUI();
    updateLockButton();
}

// 消息中心：状态栏【消息】入口 + 浮层面板 + 持久化队列（AI notify_send / 失败·提问·审批 / 版本更新进这里；
// 例行「任务完成」不进——会刷屏，见 ai/core/ai-notify-policy.js）。
// toast 点击与消息行点击：带 actionId 的分派动作（如打开更新对话框），否则跳转到对应 AI 会话。
// 跳转逻辑被 focusAISession 收口：系统通知点击（ai-notify-activate 事件）走同一条路。
// 两者与会话定位族（openAISessionHit / 窗口模式切换前后的会话保留）都在
// shell/sessions/ai-session-focus.ts；面板未初始化时经 hook 创建（惰性求值避开 TDZ）。
const {
    focusAISession, handleNotifyActivation, openAISessionHit,
    activeSessionIdNow, restoreActiveSessionAfterModeSwitch,
} = createAiSessionFocus({
    aiPanel: () => { if (!aiPanel) initAIPanel(); return aiPanel; },
    getPanel: () => aiPanel,
    flash,
});

const messageCenter = createMessageCenter({
    focusSession: focusAISession,
    runAction: (actionId: any) => {
        if (actionId === 'open-update-dialog') {
            // 重新检查并打开更新对话框（结果比消息里的快照新鲜）
            if (updateCheck) updateCheck.checkForUpdates();
        }
        if (actionId === 'open-plugin-market') {
            // 直达 设置 → 插件（市场列表在页面下半部，滚过去让「更新」按钮直接可见）
            openSettings('plugins');
            setTimeout(() => {
                const list = document.getElementById('plugin-market-list');
                if (list) list.scrollIntoView({behavior: 'smooth', block: 'center'});
            }, 150);
        }
        if (actionId === 'open-wipeguard-settings') {
            // 直达 设置 → 存储与清理 → 工作区防护：openSettings 内部会 selectSettingsPane('storage')
            // 触发 renderStoragePane（含工作区防护区），渲染完滚到区块并短暂高亮
            openSettings('storage');
            setTimeout(() => {
                const host = document.getElementById('wipe-guard-section');
                if (!host) return;
                host.scrollIntoView({behavior: 'smooth', block: 'start'});
                host.classList.add('wg-flash');
                setTimeout(() => host.classList.remove('wg-flash'), 1600);
            }, 150);
        }
    },
});
window.__lens.messageCenter = messageCenter;

// 失败 / 后台事件统一通知出口：静默失败送消息中心 + 右下角 toast，按 key 节流防刷屏。
// 只给 A/B 级清单用（落盘失败、多实例冲突、定时任务、子代理等）；即时反馈仍走 flash。
// 创建晚于 editorGroups / explorerOps（它们在 2356 / 2589 行），故那些域经 getter 延迟取用。
const failureNotifier = createFailureNotifier({
    addMessage: (msg: any, opts: any) => messageCenter.add(msg, opts),
});
window.__lens.failureNotifier = failureNotifier;

// 插件任务运行时（P2）：任务/进度/后台作业/工作区初始化器/工作流的宿主调度器。
// 工作区打开触发初始化器、插件加载后调度后台作业；定时器随运行时实例持有，退出时 dispose。
const pluginTaskRuntime = createPluginTaskRuntime({
    flash: (msg: any, err?: any) => flash(msg, err),
    notify: (msg: any) => messageCenter.add(msg, {}),
    workspace: () => currentRoot() || '',
});
window.__lens.pluginTaskRuntime = pluginTaskRuntime;
// 订阅插件重载事件：每次 loadPlugins 完成后重排后台作业（首次也排一次）
pluginTaskRuntime.install();

// 存储自动清理驱动器（设置 → 存储与清理）：启动后 2 分钟 + 每 6 小时各检查一次，
// 开关关闭或浮窗/调试控制台窗口内不做任何事。判定与范围纯函数在 settings-pane-storage.js。
const storageAutoClean = createStorageAutoClean({
    get backend() { return backend; },
    get settings() { return settings; },
    get notify() { return (...args: any[]) => (messageCenter.add as any)(...args); },
    get activity() { return activityLog; },
    get logFrontend() { return logFrontend; },
});
storageAutoClean.start();

// 工作区破坏防护控制器（ai/security/ai-wipeguard.ts，方案 docs/finished-plans/workspace-wipe-guard.md）：
// 两信号检测（watcher 滚动净消失计数为主 + 指纹兜底）→ critical 时**不停会话**，只出状态栏红条
// 并向活跃会话插队投递应用消息。写前备份与恢复出口不在本处（ai-panel 写路径 + 设置页）。
// 状态一律按根分组（方案 §4.9.7 F1/F5）：窗口在同一进程里可能先后服务多个工作区，
// 单值状态机换根就清零会把「切走期间的破坏」整批漏掉。
wipeguardCtrl = createAIWipeguard({
    getBackend: () => backend,
    getWsRoot: () => currentWatchRoot(),
    getSettings: () => settings,
    // L3 快照失败 / 跳过文件升级进消息中心（snapshotTick 内部 30 分钟节流，见 ai-wipeguard.ts）
    notify: (msg: any, opts: any) => messageCenter.add(msg, opts),
    isAIActive: (root: any) => !!(aiPanel && typeof aiPanel.wipeguardIsAIActive === 'function' && aiPanel.wipeguardIsAIActive(root || currentWatchRoot())),
    // LRU 淘汰 / 显式退订一个根：后端 watcher 跟着一起收（条目没了还开着监听，事件会立刻把
    // 条目建回来，淘汰永远压不下去）
    onRootEvicted: (root: any) => releaseWipeguardWatch(root),
    onCritical: (info: any) => {
        // 不停会话、不熔断写命令：合法批量删除（插件更新、切分支、
        // 装依赖）与真破坏在 watcher 眼里同形，误判一次就把正在干活的会话打断。改为把
        // 告警**插队投递**给挂在本工作区、正在运行的会话，由模型自己判断「跟我有没有关系」；
        // 用户侧只留状态栏红条 + 消息中心，中止与否由用户决定。
        // 投递与红条共用 2 分钟冷却**按根计**：真事故里删除会持续十几秒、fireAlarm 每 3 秒
        // 就能报一次，不节流会把几十条告警堆进会话上下文、把消息中心刷满（每次告警的运行
        // 日志仍由 Go 侧 WipeGuardAlarm 逐条写，留痕不受影响）。按根计是本轮修正：A 根报过警
        // 不该让 B 根的真破坏在冷却期里静默（方案 §4.9.7 F5）。
        const root = info.root || currentWatchRoot();
        const key = normalizeWsKey(root);
        const now = Date.now();
        if (tryMarkNotify(key, now, WIPEGUARD_NOTIFY_COOLDOWN_MS)) return;
        if (info.aiActive && aiPanel && typeof aiPanel.wipeguardNotifyForWorkspace === 'function') {
            try {
                const pending = aiPanel.wipeguardNotifyForWorkspace(root || '', info);
                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch (e) { /* 投递尽力而为，不影响红条 */ }
        }
        messageCenter.add({
            kind: 'error',
            title: '工作区防护：疑似大范围文件消失',
            body: info.reason + (info.aiActive ? '。已通知相关会话核实；' : '。') +
                '点击本条直达 设置 → 存储与清理 → 工作区防护 查看与还原被改文件。',
            actionId: 'open-wipeguard-settings',
        }, {toast: true});
    },
    onWarn: (info: any) => {
        messageCenter.add({kind: 'info', title: '工作区防护提示', body: info.reason}, {toast: true});
    },
});
wipeguardCtrl.syncConfig();
// 控制器就绪后补一次监听同步：启动期（恢复上次工作区）的 syncWorkspaceWatcher 早于这里，
// 那时 wipeguardCtrl 还没构造，当前根漏了 trackRoot——根不在防护表里，LRU 与事件分流
// 都少一层保护。此刻 watchedWorkspaceRoot 已与当前根一致，这次调用只补登记，不重订阅。
syncWorkspaceWatcher();
// L3 定期状态快照：10 分钟一拍（开关关闭时 tick 内部直接返回）。节拍常量在 ai-wipeguard.ts，
// 与 Go 侧 internal/wipeguard 的 snapshotInterval 同值（护栏 test/core/backend-constants-parity）。
const wipeguardSnapshotTimer = setInterval(() => wipeguardCtrl.snapshotTick(), WIPEGUARD_SNAPSHOT_INTERVAL_MS);
window.__lens.wipeguard = wipeguardCtrl;
void wipeguardSnapshotTimer;

// 活动栏「AI 会话」图标状态点的映射在 shell/titlebar/activity-bar.ts 的 applySessionBadge。

// 编排域唯一创建点（域实现与 AI 适配器都在 orchestration/）。
function ensureOrchestrationHost() {
    if (!orchestrationHost) orchestrationHost = createOrchestrationHost({
        get backend() { return backend; }, getAI: () => aiPanel, getSettings: () => settings,
        ensureAI: () => { if (!aiPanel) initAIPanel(); return aiPanel; },
        getWorkspace: () => currentRoot() || '', flash: (...args: any[]) => (flash as any)(...args),
        openAppPageTab: (...args: any[]) => (openAppPageTab as any)(...args), openOrchestrationTab: (...args: any[]) => (openOrchestrationTab as any)(...args),
        confirmAction: ((m: any, a: any, ok: any, t: any, v: any, o: any) => openConfirmDialog(m, a, ok, t, v, o)) as any,
    });
    return orchestrationHost;
}

// AI 浏览器标签页「首次创建是否切前台」的唯一判定：内容区为空（没有当前文档 / 编辑区收起）
// 且 AI 面板正开着发起工具的会话。browser_*（ensureBrowserTab）与 app_control open_browser_tab
// 共用它；只在新建标签页时调用一次，之后 AI 操作不再抢焦点。
function browserShouldAutoShow(sessionId: any): boolean {
    if (window.__aiFloatWindow) return false;
    try {
        if (docSvc.file && !isEditorCollapsed()) return false;
        const panel = aiPanel;
        if (!panel || typeof panel.isOpen !== 'function' || !panel.isOpen()) return false;
        const list = typeof panel.bridgeListSessions === 'function' ? panel.bridgeListSessions() : [];
        const active = Array.isArray(list) ? list.find((s: any) => s && s.active) : null;
        return !!active && String(active.id) === String(sessionId);
    } catch (e) {
        return false;
    }
}

// 取 AI 面板并在未建时初始化：应用页面（插件中心 / 外部工具）开局要按配置重绘某些组，
// 而面板是惰性初始化的，直接读 aiPanel 可能拿到 null（用户没开过面板就点开该页）。
// initAIPanel 自带 if (aiPanel) return 幂等，重复调用不重建面板。
function ensureAiPanel() {
    if (!aiPanel) initAIPanel();
    return aiPanel;
}

function initAIPanel() {
    if (aiPanel) return;
    const panelEl = els.aiPanel || document.getElementById('ai-panel');
    if (!panelEl) return;
    const deps = buildAIPanelDeps({
        get els() { return els; },
        get pickBrowserElement() { return pickBrowserElement; },
        getPanel: () => aiPanel,
        get isEditorCollapsed() { return isEditorCollapsed; },
        get setEditorCollapsed() { return setEditorCollapsed; },
        // AI 浏览器首次创建是否切前台（browser_* 与 app_control 共用同一判定）
        get browserShouldAutoShow() { return browserShouldAutoShow; },
        get aiGroupRuntime() { return aiGroupRuntime; },
        get aiGroupSidebar() { return aiGroupSidebar; },
        get aiGroupView() { return aiGroupView; },
        get applySessionBadge() { return (kind: any) => applySessionBadge(els.abChats, kind); },
        get backend() { return backend; },
        get cjkFonts() { return cjkFonts; },
        get copyText() { return copyText; },
        get ctxMenu() { return ctxMenu; },
        get docSvc() { return docSvc; },
        get editorFonts() { return editorFonts; },
        get ensureOrchestrationHost() { return ensureOrchestrationHost; },
        get failureNotifier() { return failureNotifier; },
        get findDocByPath() { return findDocByPath; },
        get hasWails() { return hasWails; },
        get lifecycleHooksCtl() { return lifecycleHooksCtl; },
        get logFrontend() { return logFrontend; },
        get messageCenter() { return messageCenter; },
        get mockScenario() { return mockScenario; },
        get openExternalUrl() { return openExternalUrl; },
        get openGlobalSearch() { return openGlobalSearch; },

        get parentDirOf() { return parentDirOf; },
        get readRecentOpen() { return readRecentOpen; },
        get rt() { return rt; },
        get runAppAction() { return runAppAction; },
        get selectedText() { return selectedText; },
        get setDragCursor() { return setDragCursor; },
        get settings() { return settings; },
        get settingsUI() { return settingsUI; },
        get switchRootLight() { return switchRootLight; },
        get uiFonts() { return uiFonts; },
        get viewRootMod() { return viewRootMod; },
        get wipeguardCtrl() { return wipeguardCtrl; },
        get workspaceHiddenCtl() { return workspaceHiddenCtl; },
        get wsSvc() { return wsSvc; },
        get APP_ACTIONS() { return APP_ACTIONS; },
        get activityLog() { return activityLog; },
        get appActionDocCaret() { return appActionDocCaret; },
        get appTabViewOf() { return appTabViewOf; },
        get applyAutoCollapse() { return applyAutoCollapse; },
        get applySettings() { return applySettings; },
        get applyViewRoot() { return applyViewRoot; },
        get baseNameOf() { return baseNameOf; },
        get browserViewportLabel() { return browserViewportLabel; },
        get closeDocNow() { return closeDocNow; },
        get closeFolder() { return closeFolder; },
        get cmdExitHandlers() { return cmdExitHandlers; },
        get cmdOutHandlers() { return cmdOutHandlers; },
        get currentRoot() { return currentRoot; },
        get currentSessionScopeRoot() { return currentSessionScopeRoot; },
        get decideSessionOpen() { return decideSessionOpen; },
        get fitActiveTerm() { return fitActiveTerm; },
        get flash() { return flash; },
        get getPluginHookBus() { return getPluginHookBus; },
        get gitRollbackPaths() { return gitRollbackPaths; },
        get gitStateCache() { return gitStateCache; },
        get handleAIWorkspaceFileChanged() { return handleAIWorkspaceFileChanged; },
        get isMultiWorkspace() { return isMultiWorkspace; },
        get loadPlugins() { return loadPlugins; },
        get openAgentTab() { return openAgentTab; },
        get openAgentTeamTab() { return openAgentTeamTab; },
        // 桌面控制标签页（胶囊点击 → 内容区看本次操作流水；悬浮窗没有内容区时为 null）
        get openDesktopOpsTab() { return openDesktopOpsTab; },
        // ```model 围栏卡片的「预览」：在内容区标签页打开可旋转缩放的只读 3D 视图
        get openModelPreview() { return openModelPreviewTab; },
        get openAppPageTab() { return openAppPageTab; },
        get openBgTermTab() { return openBgTermTab; },
        get openBrowserTab() { return openBrowserTab; },
        // 终端胶囊：有 doc 切过去 / 无 doc 的 mode=background 实例挂成标签页；关闭时兼容无 doc
        get showBrowserTab() { return showBrowserTab; },
        get closeBrowserTab() { return closeBrowserTabById; },
        // 空会话作用域行点「分支」：打开标题栏的分支弹层，目录由调用方传（会话根）
        get showBranchMenu() { return showBranchMenu; },
        get openConfirmDialog() { return openConfirmDialog; },
        get openFolderDialog() { return openFolderDialog; },
        get openFolderSmart() { return openFolderSmart; },
        get openFolderWorkspace() { return openFolderWorkspace; },
        get openNameDialog() { return openNameDialog; },
        get openOrchestrationTab() { return openOrchestrationTab; },
        get openPath() { return openPath; },
        get openSettings() { return openSettings; },
        get openSideChatTab() { return openSideChatTab; },
        get openComposerExpandTab() { return openComposerExpandTab; },
        get openVirtualDoc() { return openVirtualDoc; },
        get pluginHostWiring() { return pluginHostWiring; },
        get pluginToolsMod() { return pluginToolsMod; },
        get renderMarkdownHtml() { return renderMarkdownHtml; },
        get saveSessionNow() { return saveSessionNow; },
        get sessionPathKey() { return sessionPathKey; },
        get setBrowserViewport() { return setBrowserViewport; },
        get terminalHostApi() { return terminalHostApi; },
        get terminalUI() { return terminalUI; },
        get updateAiWidthWidget() { return updateAiWidthWidget; },
        get openTargets() { return openTargets; },
        get aiPromptCacheService() { return aiPromptCacheSvc; },
        // 窗口提问服务（B21）：get 在组合根这一处发生，域模块只收实例（R6）。
        get userQuestions() { return services.get('ai-user-questions'); },
        get getPluginCommandClassifiers() { return getPluginCommandClassifiers; },
        get getPluginLoadErrors() { return getPluginLoadErrors; },
        get renderMermaidBlocks() { return renderMermaidBlocks; },
    });
    if (!deps) return;
    aiPanel = createAIPanel(deps);
    // 第二段启动：构造期不渲染、不读盘、不订阅。
    // initAIPanel 只在启动序列或用户交互路径触发，此组合根已装配完毕，可安全驱动。
    aiPanel.boot();
    // 播种一次：面板刚建好时会话可能已读完盘，别等下一次列表刷新才出点
    if (aiPanel && aiPanel.refreshSessionBadge) aiPanel.refreshSessionBadge();
    // 多工作区模式：订阅会话切换，让文件树 / 监听跟随聚焦会话的工作区
    // （视图跟随，不写 workspaceFolder——窗口级工作区在多工作区模式恒为空）。
    installSessionFollow();
    window.__lens.aiPanel = aiPanel;
    mountBuiltinVoiceInput({
        backend, getPanel: () => aiPanel, offline: offlineVoiceEngine,
        toast: (body, kind) => messageCenter.add({kind, title: '语音输入', body}, {toastOnly: true}),
        configureSource: settingsUI.configureVoiceSource,
        openMicrophoneSettings: () => rt.BrowserOpenURL('ms-settings:privacy-microphone'),
    });
    // AI 群聊域：运行时 + 侧栏（面板薄 API aiGroupApi 提供配置/渲染链/弹窗三件套；
    // ai-* 流事件经下方 EventsOn 循环同时转发给面板与本运行时）
    // AI 群聊四件套（ai/group/ai-group-wiring.ts）：运行时 / 侧栏 / 群视图 / 成员视图。
    // 装配顺序与面板 API 的动态取值见该模块文件头。
    const groupWiring = createAIGroupWiring({
        backend,
        getAiPanel: () => aiPanel,
        flash: (...args: any[]) => (flash as any)(...args),
        currentRoot: () => currentRoot(),
        notifyFailure: (...args: any[]) => (failureNotifier.notifyFailure as any)(...args),
        openConfirmDialog: (message: any, action: any, okLabel: any, title: any, variant: any, options: any) =>
            openConfirmDialog(message, action, okLabel, title, variant, options),
        openAppPageTab: (...args: any[]) => (openAppPageTab as any)(...args),
        openMemberTab: (spec: any) => {
            if (openGroupMemberTabHook) openGroupMemberTabHook(spec);
            else flash('成员详情视图不可用：界面尚未就绪');
        },
        bootstrapSessionProjections: () => { ensureOrchestrationHost().bootstrapSessionProjections().catch(() => {}); },
    });
    aiGroupRuntime = groupWiring.runtime;
    aiGroupSidebar = groupWiring.sidebar;
    aiGroupView = groupWiring.view;
    aiGroupMemberView = groupWiring.memberView;
    window.__lens.aiGroupRuntime = aiGroupRuntime;
    window.__mockAiEmit = (name: any, payload: any) => {
        // dev mock 的 ai-* 事件与真实 Wails EventsOn 同语义：面板与群聊运行时都要认领
        if (aiPanel) aiPanel.handleEvent(name, payload);
        if (aiGroupRuntime) aiGroupRuntime.handleEvent(name, payload);
    };
    // AI 面板 / 群聊共享的 app 事件订阅（shell/ai-panel-events.ts）：
    // 8 个 ai-* 流事件必须同时投给面板与群聊运行时，漏投一边只会表现为「群聊不动」。
    subscribeAIPanelEvents({
        appEvents,
        rt,
        getAiPanel: () => aiPanel,
        getAiGroupRuntime: () => aiGroupRuntime,
        getDocs: () => docSvc.docs,
        applyRemoteSettings: (values: any) => applyRemoteSettings(values),
        refreshAppPagesNavIfVisible: () => refreshAppPagesNavIfVisible(),
        refreshCognitionPageIfVisible: () => refreshCognitionPageIfVisible(),
        refreshExternalToolsPaneIfVisible: () => refreshExternalToolsPaneIfVisible(),
        getMavenUi: () => mavenUi,
        querySelector: (sel: string) => document.querySelector(sel),
    });
}

function initExplorer() {
    if (!els.sbBody) return;
    const explorer = createExplorer({
        body: els.sbBody,
        titleEl: els.sbTitle,
        refreshBtn: els.sbRefresh,
        revealBtn: els.sbReveal,
        filterBtn: els.sbFilterBtn,
        listBtn: els.sbModeList,
        treeBtn: els.sbModeTree,
        readDir: (path: any, limit: any) => backend.ReadDir(path, limit),
        dirMtime: (path: any) => (typeof backend.DirMtime === 'function' ? backend.DirMtime(path) : Promise.resolve(0)),
        // 插件文件树装饰（registerFileDecorator）：徽标按路径求值，宿主只渲染非空徽标
        decoratorsFor: (path: any) => fileDecoratorsForPath(path, currentRoot() || ''),
        // 文件树的「临时草稿」固定节点（JetBrains Scratches 同款）：.cadt 从树里隐藏，
        // 草稿单独挂一个根级节点，路径就是 <ws>/.cadt/scratch
        scratchRoot: () => scratchDir(currentRoot()),
        openPath: (path: any) => openPath(path, {}),
        openFolder: () => openFolderDialog(),
        openFileDialog: () => openDialog(),
        isSupported: isSupportedFile,
        onContextMenu: (info: any, x: any, y: any) => showExplorerMenu(info, x, y),
        onMove: (items: any, destDir: any) => moveEntriesByDrag(items, destDir),
        onToggleFilter: sidebarFilterUi.toggle,
        canDrag: () => !settings.readOnlyMode,
        onModeChange: (mode: any) => {
            settings.sidebarMode = mode;
            applySettings();
            // 列表/树根不同，文件监听根要跟着切（列表模式根=工作区或单文件目录）
            syncWorkspaceWatcher();
        },
    });
    // 注入服务：文件树实例的唯一所有者是 WorkspaceService，bindExplorer 是唯一写入口。
    // 之后所有入口（设置页 / 过滤框 / 外部变更 / app_control）都经服务现取，
    // 重建实例时只需再 bind 一次，旧入口自然指向新树。
    wsSvc.bindExplorer(explorer);
    explorer.setMode(settings.sidebarMode, false);
    explorer.setAutoRefresh(settings.treeRefreshInterval);
    // 过滤框的 input（150ms 防抖）与局部 Escape 在 explorer/sidebar-filter.ts；
    // 注册位置与拆分前一致：树创建、绑定、模式与刷新间隔之后，applySidebarUI 之前。
    sidebarFilterUi.install();
    applySidebarUI();
    if (els.btnSidebar) els.btnSidebar.addEventListener('click', () => toggleSidebar());
    // 各左侧面板标题栏的「−」收起按钮：统一收起侧边栏（含文件树 / 结构 / git / AI 会话）
    document.querySelectorAll('.sb-collapse').forEach((btn: any) => {
        btn.addEventListener('click', () => toggleSidebar(false));
    });
    if (els.lock) els.lock.addEventListener('click', () => {
        settings.readOnlyMode = !settings.readOnlyMode;
        applySettings();
        if (settings.readOnlyMode) {
            const hasDirty = docSvc.docs.some((doc: any) => doc.dirty);
            flash(hasDirty ? '已切换为只读；有未保存修改，解锁后可保存' : '已切换为只读');
        } else {
            flash('已解除只读锁定');
        }
    });
    if (els.bannerClose) els.bannerClose.addEventListener('click', (e: any) => {
        e.stopPropagation();
        dismissBanner();
    });
}

// 结构树复制/导出 + 文件剪贴板动作（MB11）：editor/structure-tree-actions.ts。
const structureTreeActions = createStructureTreeActions({
  backend, flash, structureTreeText, copyTextToClipboard, baseNameOf,
  get file() { return docSvc.file; },
});
const {copyText, copyStructureTree, exportStructureTree, showInFolder, copyStructuredDir, exportStructuredDir} = structureTreeActions;

// 新建未命名文档（editor/tools/doc-create.ts）：未命名序号随工厂走
const {newDocumentWith, newDocument} = createDocCreate({
    docs: () => docSvc.docs,
    createDoc,
    activityLog,
    activateDoc,
});

// 新建普通窗口 / 多工作区（harness）窗口的两个入口在 shell/actions/app-actions.ts。

// ---- 窗口模式（工作区 / 多工作区）----
// 单一真相是 isMultiWorkspace()（bridge-ui 启动时按 --harness 置位，这里运行时改写）。
// 它同时决定：scopeRootOf 第 3 步（无根）、session-restore 的快照槽（cadt.session.harness.v1）、
// decideSessionOpen 的 openMode（in-place 换手而不是开新窗）。所以切换必须集中在这里。
//
// 语义（面向用户的两个名字）：
//   工作区   —— 本窗口绑定一个目录：树 / 搜索 / Git / AI 工具都用它。
//   多工作区 —— 不绑目录：AI 面板里每个会话各自带着自己的工作区（未绑定的用会话沙盒）。
//
// 取舍：切换不迁移标签页、不重建窗口（编辑器按路径寻址，跨目录标签本来就能留）。
// 只切「标记 + 工作区绑定 + 快照槽」。重启后回到命令行参数决定的形态（不在设置里持久化）。

// 切模式前后的会话保留（activeSessionIdNow / restoreActiveSessionAfterModeSwitch）
// 在 shell/sessions/ai-session-focus.ts，与通知聚焦同属会话定位族。

// 保存族（MB1）：域逻辑在 editor/doc-save.ts，宿主状态经 getter/setter 延迟求值。
const docSave = createDocSave({
  get file() { return docSvc.file; },
  get editor() { return docSvc.editor; }, set editor(v) { docSvc.editor = v; },
  get docs() { return docSvc.docs; },
  get settings() { return settings; },
  get backend() { return backend; },
  get els() { return els; },
  get currentMode() { return docSvc.currentMode; }, set currentMode(v) { docSvc.currentMode = v; },
  flash, createDoc, createDocEditor, renderBookmarks, updateDocChrome, setDirty, applyAceMode,
  canSplitDoc, enterSplitView, humanizeCounts, releaseVideo, releaseAudio, flushCsvCellEditor,
  getFormatSettings, openConfirmDialog, openSaveConflictDialog, isScratchPath, currentRoot,
  activityLog, actRel, updateStatus, setFilename, renderBreadcrumb, scheduleAutoSave,
  scheduleSessionSave: () => scheduleSessionSave(), syncSavedTab, updateBackendDirty,
  parentFolderOf, syncExplorerActive, isDocReadOnly, isTabReadOnlyLocked,
  captureDocView, applyDocView,
});
const {requestReload, reloadActive, saveDoc, save, discardDocAndReload, saveAs, saveAll} = docSave;

els.btnWelcomeOpen.addEventListener('click', openDialog);
els.btnWelcomeFolder.addEventListener('click', openFolderDialog);

// 欢迎页「常用入口」：与活动栏 / 菜单共用同一批底层入口；闭包在点击时求值，
// aiPanel / readingMode / memoApi 等此刻必已初始化，未就绪的域静默跳过
const welcomeEntries = {
    ai: () => aiPanel && aiPanel.open(true),
    memo: () => memoApi.open(),
    browser: () => openBrowserTab('about:blank'),
    terminal: () => toggleDockView('terminal'),
    graph: () => toggleDockView('graph'),
    reading: () => readingMode && readingMode.openBookshelf(),
    search: () => openGlobalSearch(),
    settings: () => openSettings('general'),
};
els.welcome.querySelectorAll('.wb-item[data-wentry]').forEach((btn: any) => {
    btn.addEventListener('click', () => {
        const run = (welcomeEntries as any)[btn.dataset.wentry];
        if (run) run();
    });
});

// 41 处设置控件监听：统一由 settings/settings-bindings.ts 注册（原先散在两段，
// 中间夹着别的工厂，搬动时容易漏掉一段且不报错）。副作用经 deps 显式注入。
bindSettingsControls({
    els: elsSettings,
    getSettings: () => settings,
    applySettings: () => applySettings(),
    renderMarkdownPreview: (file: any) => renderMarkdownPreview(file),
    mdSyncScrollFromAce: (file: any) => mdSyncScrollFromAce(file),
    updateStatus: () => updateStatus(),
    showBanner: (file: any, err: any) => showBanner(file, err),
    hideBanner: () => hideBanner(),
    humanizeCounts: () => humanizeCounts(),
    renderTabs: () => renderTabs(),
    flash: (msg: any, isErr?: boolean) => flash(msg, isErr),
    syncDevConsoleVisibility: () => syncDevConsoleVisibility(),
    logFrontend: (level: any, msg: any) => logFrontend(level, msg),
    setDeveloperMode: (v: boolean) => { developerMode = v; },
    backend,
    getExplorer: () => currentExplorer(),
    getFile: () => docSvc.file,
    getCurrentMode: () => docSvc.currentMode,
});

const activityPane = createActivityPane({
    get activityLog() { return activityLog; },
    get applySettings() { return applySettings; },
    get backend() { return backend; },
    get elsSettings() { return elsSettings; },
    get flash() { return flash; },
    get openConfirmDialog() { return openConfirmDialog; },
    get settings() { return settings; },
    // 页内「去设置」：定位到仍留在设置页的启用开关（settings-tree 反射契约不破）
    get openActivitySettings() {
        return () => settingsUI.openSettingsAtRow('general', elsSettings.activityLog);
    },
});
const {renderActivityPane} = activityPane;
// 设置 → AI → 使用统计：只查 Go 派生库；刷新按钮触发增量回填
const settingsPaneUsageStats = createSettingsPaneUsageStats({
    get backend() { return backend; },
    get flash() { return flash; },
});

// 应用页面标签页的挂载器（键 = core/app-pages.js 的 id，值 = mount(root) → 卸载函数）。
// 经 deps 注入 bridge 域：bridge/ 不 import settings/ 与 ai/（同级域互相不 import）。
// 定时任务 / 智能体在面板闭包里（CRUD 后要刷新头部胶囊 / 列表），经 aiPanel 的桥转发。
// AI 面板是惰性初始化的（initAIPanel 只在面板交互路径触发）：用户没开过面板就点开这两页
// 时必须先兜底建面板（initAIPanel 自带 if (aiPanel) return 幂等），否则挂载器返回 null、
// 标签页空白且再激活不自愈（doc.pane 守卫挡住重挂）——兜底与设置页 AI 子页、外部工具页同款。
pluginHostWiring.initPluginPages(setPluginPageResolver as any);
const appPageMounters = {
    ...pluginHostWiring.pluginPageMounters(),
    'usage-stats': (root: any) => settingsPaneUsageStats.mount(root),
    // 编排看板：应用页面与独立标签页共用挂载器；域实例惰性创建。
    'orchestration': (root: any, workspace: any) => ensureOrchestrationHost().mountBoard(root, workspace || currentRoot() || ''),
    // perWorkspace 页：第二个参数是标签页绑定的固定根（认知索引 / 补丁库）。
    // 每个标签页新建独立实例——页面模块有模块级状态，共用会让两个标签互相覆盖。
    'patches': (root: any, ws: any) => appPagesHost.makePatchesPane(ws).mount(root, ws),
    'activity': (root: any) => activityPane.mount(root),
    'schedules': (root: any) => {
        if (!aiPanel) initAIPanel();
        return aiPanel && aiPanel.bridgeMountSchedules ? aiPanel.bridgeMountSchedules(root) : null;
    },
    // 智能体的 DOM 停靠在 #agents-park，mount 搬进 / 卸载搬出（ai/agent/ai-agent-settings.js）
    'agents': (root: any) => {
        if (!aiPanel) initAIPanel();
        return aiPanel && aiPanel.bridgeMountAgents ? aiPanel.bridgeMountAgents(root) : null;
    },
    // 外部工具的 DOM 停靠在 #extcap-park，mount 搬进 / 卸载搬出（settings-pane-external-tools.js）
    'external-tools': (root: any) => settingsPaneExternalTools.mount(root),
    // 插件中心：DOM 停靠在 #plugin-park，mount 搬进 / 卸载搬出（settings-pane-plugins.ts）。
    // 页面实例在 writingUI 闭包里（插件 pane 从 writing-ui 拆出时留下的历史归属），这里直取。
    'plugins': (root: any) => (writingUI && typeof writingUI.mountCenter === 'function'
        ? writingUI.mountCenter(root) : null),
    // 认知索引：纯组件重建型（不依赖 aiPanel 闭包，无需兜底初始化）；入口条件可见（visibleWhen=aiCognition）
    // 每个标签页一个独立实例，交给 WeakMap 记录以便按标签刷新。
    'cognition': (root: any, ws: any) => {
        const inst = appPagesHost.makeCognitionPage(ws);
        appPagesHost.registerCognitionInstance(root, inst);
        return inst.mount(root, ws);
    },
    // 接口调试 / 工具箱（devtools 域）：挂载器与页面实现都在 devtools/，组合根只传 deps getter
    ...devtoolsPageMounters({
        get backend() { return backend; },
        get flash() { return flash; },
        get openVirtualDoc() { return openVirtualDoc; },
        get openPath() { return openPath; },
    }),
};

// 设置 → 页面 → 应用页面：目录页，一行一个页面，点开在内容区打开对应标签页（顺带关设置弹层）
const settingsPaneAppPages = createSettingsPaneAppPages({
    get openAppPageTab() { return openAppPageTab; },
    get closeSettings() { return closeDialogs; },
    get iconSvg() { return iconSvg; },
    // 条件可见页（visibleWhen）按当前设置过滤——设置目录是四个入口之一
    get settings() { return settings; },
});

// 侧栏「应用页面」面板：一列页面入口，点行直接在内容区打开标签页。
// 与设置页目录同源（core/app-pages.js），只是宿主不同——侧栏是常用入口，设置页是发现入口。
// 侧栏「应用页面」面板底部的一次性动作：不属 APP_PAGES（那是单例功能页，
// 有身份、会去重），但同属"开个东西看看"的意图，放一起比塞回活动栏更合适。
// 浏览器多开、带 URL 与 profile，语义上更接近"文件"而不是"功能页"，所以只作动作行。
const APP_PAGE_ACTIONS = [
    {id: 'browser', label: '新建浏览器标签页', icon: 'browser', hint: 'Ctrl+Alt+B', run: () => openBrowserTab('about:blank')},
];

// 渲染 + 关键词搜索拆到 app-pages/app-pages-nav.js（组合根只留接线）；
// deps 全走函数/闭包惰性求值，避开 openAppPageTab / openBrowserTab 的定义顺序。
// 应用页面宿主（shell/app-pages-host.ts）：perWorkspace 页工厂 + 侧栏面板 + 条件可见页刷新
const appPagesHost = createAppPagesHost({
    nav: () => appPagesNav, // 延迟取：实例在本行之后创建
    getDocs: () => docSvc.docs,
    elSidebar: () => els.sidebar,
    toggleSidebarView: (view: any) => toggleSidebarView(view),
    currentRoot: () => currentRoot(),
    backend: () => backend,
    settings: () => settings,
    flash: (msg: any, isErr: any) => flash(msg, isErr),
    openConfirmDialog: (...a: any[]) => (openConfirmDialog as any)(...a),
    openPath: (p: any) => openPath(p, {}),
    openSettingsAtRow: (pane: any, row: any) => openSettingsAtRow(pane, row),
    createPatchesPane: (d: any) => createSettingsPanePatches(d),
    createCognitionPage: (d: any) => createAICognitionPage(d),
    externalToolsPane: () => settingsPaneExternalTools,
});
// 解构出各入口（调用点按原名使用；registry 方法由 main.js 的 getter 转发）
const {
    refreshAppPagesNavIfVisible, refreshCognitionPageIfVisible, refreshExternalToolsPaneIfVisible,
    renderAppPagesNav, toggleAppPagesPanel,
} = appPagesHost;

const appPagesNav = createAppPagesNav({
    settings: () => settings,
    actions: () => APP_PAGE_ACTIONS,
    openPage: (id: any) => openAppPageTab(id),
});
// 设置 → 存储与清理 → 「工作区防护」区：开关组 / 备份时间线 / 快照清单
//（ai-wipeguard.ts 的恢复出口；storage pane 渲染完后由 renderStoragePane 包装追加渲染）
const settingsPaneWipeguard = createSettingsPaneWipeguard({
    get backend() { return backend; },
    get root() { return currentRoot() || ''; },
    get settings() { return settings; },
    get applySettings() { return applySettings; },
    get flash() { return flash; },
    get syncConfig() { return () => wipeguardCtrl.syncConfig(); },
    get confirmAction() {
        return (message: any, action: any, okLabel: any, title: any, variant: any, options: any) => openConfirmDialog(message, action, okLabel, title, variant, options);
    },
});
// 设置 → 存储与清理 → 「计划文件（.cadt/plan）」区：扫描 / 预览 / 逐项删除（过期计划清除方案）
const settingsPanePlanCleanup = createSettingsPanePlanCleanup({
    get backend() { return backend; },
    get root() { return currentRoot() || ''; },
    get aiPanel() { return aiPanel; },
    get flash() { return flash; },
    get openVirtualDoc() { return openVirtualDoc; },
    get planCleanup() { return planCleanupCore; },
    get confirmAction() {
        return (message: any, action: any, okLabel: any, title: any, variant: any) => openConfirmDialog(message, action, okLabel, title, variant);
    },
});
// 工作区预指令：打开工作区自动执行（shell/lifecycle-hooks.js 控制器）；写动作无条件动作审批
const lifecycleHooksCtl = createLifecycleHooks({
    get settings() { return settings; },
    get applySettings() { return applySettings; },
    get backend() { return backend; },
    get sessionPathKey() { return sessionPathKey; },
    get getWorkspace() { return () => currentRoot() || ''; },
    get addMessage() { return (...args: any[]) => (messageCenter.add as any)(...args); },
    get activityLog() { return activityLog; },
});
// 设置 → 生命周期：条目列表 + 编辑器（总开关行在 index.html 静态结构，id lifecycle-enabled）
const settingsPaneLifecycle = createSettingsPaneLifecycle({
    get settings() { return settings; },
    get applySettings() { return applySettings; },
    get flash() { return flash; },
    get confirmAction() {
        return (message: any, action: any, okLabel: any, title: any, variant: any, options: any) => openConfirmDialog(message, action, okLabel, title, variant, options);
    },
    get analyzeDangerousCommand() { return analyzeDangerousCommand; },
    get sessionPathKey() { return sessionPathKey; },
    get getWorkspace() { return () => currentRoot() || ''; },
    get runOnce() { return () => lifecycleHooksCtl.runForWorkspace(currentRoot() || ''); },
    get runOnceEntry() { return (entryId: any) => lifecycleHooksCtl.runOnceForEntry(entryId, currentRoot() || ''); },
});
// 设置 → 数据（缓存 / 数据条目）：设置页里最重的一个 pane，单独成模块。
// 2026-12 补：工厂 import 了但创建语句漏了，导致 settings 页的「数据」pane
// 一点开就 ReferenceError（settingsPaneStorage is not defined）。typecheck 之前
// 看不见——main.js 还是 .js，不参与类型检查。
const settingsPaneStorage = createSettingsPaneStorage({
    get settings() { return settings; },
    get applySettings() { return applySettings; },
    get backend() { return backend; },
    get flash() { return flash; },
    get root() { return () => currentRoot() || ''; },
    get enhanceSetSelects() { return () => settingsUI.enhanceSetSelects(); },
    get openConfirmDialog() {
        return (message: any, action: any, okLabel: any, title: any, variant: any) => openConfirmDialog(message, action, okLabel, title, variant);
    },
});
// 设置 → 菜单管理：显隐 / 排序 / 模板，配置只在 settings.newFileMenu 一份
const settingsPaneNewFileMenu = createSettingsPaneNewFileMenu({
    get settings() { return settings; },
    get applySettings() { return applySettings; },
    get flash() { return flash; },
});
// 先渲染一次，让设置搜索能索引到动态行（之后进「菜单管理」时由 selectSettingsPane 重建）
settingsPaneNewFileMenu.renderNewFileMenuPane();
// 设置 → Agent Harness → 编排：跨编排的默认策略（并发 / 尝试上限 / 超时 / 预算 / 终审）。
// 2026-12 补：24f8bf7c「应用页面宿主搬入 shell/app-pages-host.ts」把这个调用连同相邻的
// settingsPaneStorage 创建一起误删了（import 还在，调用没了），于是「编排」页只剩一个空的
// #settings-orchestration-root。与存储页同一类问题：漏的是调用语句，typecheck / 构建都不报。
// 在这里挂一次即可——搜索索引每次查询都扫实时 DOM，行在启动时就位才能被检索到。
mountOrchestrationSettings(document.getElementById('settings-orchestration-root'), {
    getSettings: () => settings,
    applySettings: () => applySettings(),
});
// 外部工具应用页面：能力来源矩阵 + 服务提供商配置（DOM 停靠 index.html 的 #extcap-park，
// mount/unmount 搬进搬出标签页；MCP 组绑定仍归 ai-panel）
const settingsPaneExternalTools = createSettingsPaneExternalTools({
    get backend() { return backend; },
    get flash() { return flash; },
    get enhanceSetSelects() { return settingsUI.enhanceSetSelects; },
    get getMcpToolDefs() {
        return () => (aiPanel && typeof aiPanel.getMcpToolDefs === 'function' ? aiPanel.getMcpToolDefs() : []);
    },
    get getAiPanel() { return () => aiPanel; },
    // 外部工具页 / 插件中心要按配置渲染某些组：面板惰性初始化，直接读 aiPanel 可能拿到 null，
    // 与设置页 AI 子页一致地在此兜底初始化（ensureAiPanel 幂等）。
    get ensureAiPanel() { return ensureAiPanel; },
    get confirmAction() {
        return (message: any, action: any, okLabel: any, title: any, variant: any, options: any) => openConfirmDialog(message, action, okLabel, title, variant, options);
    },
    // 该工厂创建时会立即读取 deps.openExternalUrl；用包装函数把真正的 openExternalUrl 读取推迟到点击时
    get openExternalUrl() { return (url: any) => openExternalUrl(url); },
});
const debugConsoleBtn = document.getElementById('opt-debug-console');
if (debugConsoleBtn) debugConsoleBtn.addEventListener('click', () => toggleDockView('debug'));

// 编辑区 Ctrl+滚轮缩放（editor/tools/editor-zoom.ts）：表格 / 图片 / SVG / 字号依次分派
installEditorZoom({
    editorEl: () => els.tabsHost,
    getMode: () => docSvc.currentMode,
    getFile: () => docSvc.file,
    isSvgDoc,
    zoomCsvTable,
    zoomImageBy,
    zoomSvgRenderBy,
    getEditorFont: () => settings.editorFont,
    // 宿主轻量写入口：滚轮期间只改内存值并即时生效（CSS 变量 + 各文档 Ace 字号），
    // 不落盘不广播——高频滚轮下全量 applySettings 的广播回声会把新字号冲回旧值（抖动根因）；
    // 停手后 onZoomSettled 再全量同步一次（落盘 + 广播 + 设置页回填）。
    setEditorFont: (size: number) => { settings.editorFont = size; applyWritingMode(); flash('编辑器字号 ' + size); },
    onZoomSettled: () => { applySettings(); },
});

installTitlebarWindowControls({rt, window, document});

const menuBarMod = createMenuBar({
    get activityLog() { return activityLog; },
    // 下拉渲染需要的四项：菜单项清单 + 子菜单用的右键菜单实例 + 预测锥判定
    menuItems: (kind: any) => menuItems(kind),
    ctxMenu: () => ctxMenu,
    inSubmenuCone: (x: any, y: any, anchor: any, menu: any) => inSubmenuCone(x, y, anchor, menu),
    pointInRect: (x: any, y: any, rect: any) => pointInRect(x, y, rect),
    submenuConeDelay: SUBMENU_CONE_CLOSE_DELAY_MS,
    get currentMode() { return docSvc.currentMode; },
    get editor() { return docSvc.editor; },
    get els(): any { return els; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get flushCsvCellEditor() { return flushCsvCellEditor; },
    get getFormatSettings(): any { return getFormatSettings; },
    get markDocDirty() { return markDocDirty; },
    get renderCsvTableView() { return renderCsvTableView; },
    get settings() { return settings; },
    get textArea() { return textArea; },
    get updateStatus() { return updateStatus; },
});
// 下拉的渲染与开关自本批起由 shell/menu-bar.ts 实现（原先反向依赖本文件）
const {clickEditorButton, closeAllMenus, formatDocument, getOpenMenuEl, hideMenuBar, menuBar, menuKeyMap, openMenu, openMenuByKind, setOpenMenuEl, showMenuBar} = menuBarMod;
// switchMode 外壳负责操作留痕（view.switch）；实际切换在 applySwitchMode。
const modeSwitch = createModeSwitch({
    set currentMode(v) { docSvc.currentMode = v; },
    get activityLog() { return activityLog; },
    get applyAceMode() { return applyAceMode; },
    get applyReadOnlyToDoc() { return applyReadOnlyToDoc; },
    get closeSqlView() { return closeSqlView; },
    get currentMode() { return docSvc.currentMode; },
    get dirty() { return docSvc.dirty; },
    get editor() { return docSvc.editor; },
    get enterAudioView() { return enterAudioView; },
    get enterBinaryView() { return enterBinaryView; },
    get enterCsvTable() { return enterCsvTable; },
    get enterDocumentView() { return enterDocumentView; },
    get enterModelView() { return enterModelView; },
    get enterPdfView() { return enterPdfView; },
    get enterHtmlPreview() { return enterHtmlPreview; },
    get enterImageView() { return enterImageView; },
    get enterMarkdownPreview() { return enterMarkdownPreview; },
    get enterPluginView() { return enterPluginView; },
    get enterSplitView() { return enterSplitView; },
    get enterSqlView() { return enterSqlView; },
    get enterSvgRender() { return enterSvgRender; },
    get enterTextView() { return enterTextView; },
    get enterVideoView() { return enterVideoView; },
    get exitSplitView() { return exitSplitView; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get hideAudioView() { return hideAudioView; },
    get hideDocumentView() { return hideDocumentView; },
    get hideModelView() { return hideModelView; },
    get hidePdfView() { return hidePdfView; },
    get hidePluginView() { return hidePluginView; },
    get hideSvgRender() { return hideSvgRender; },
    get hideVideoView() { return hideVideoView; },
    get hookCodeFoldRanges() { return hookCodeFoldRanges; },
    get hookMultiCursor() { return hookMultiCursor; },
    get isHtmlDoc() { return isHtmlDoc; },
    get isSvgDoc() { return isSvgDoc; },
    get leaveCsvTable() { return leaveCsvTable; },
    get leaveHtmlPreview() { return leaveHtmlPreview; },
    get leaveMarkdownPreview() { return leaveMarkdownPreview; },
    get patchViewContext() { return patchViewContext; },
    get refreshPatchMarkers() { return refreshPatchMarkers; },
    get scheduleGitGutter() { return scheduleGitGutter; },
    get updateSearchState() { return updateSearchState; },
    get updateStatus() { return updateStatus; },
});
const {switchMode} = modeSwitch;

const findBar = createFindBar({
    get currentMode() { return docSvc.currentMode; },
    get editor() { return docSvc.editor; },
    get els() { return els; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get groupOfDoc() { return groupOfDoc; },
});
const {closeFindBar, ensureFindBarHost, findState, findTarget, focusFindEditor, openFindBar, runFind} = findBar;
const globalSearch = createGlobalSearch({
    get backend() { return backend; },
    get els(): any { return els; },
    // 命中定位转调主漏斗（nav-history 埋点随之生效），不再自带近重复实现；
    // activateDoc/currentMode/editor/switchMode/waitUntil 随收敛移除（审查 P2 死接线）
    get selectLineInDoc() { return selectLineInDoc; },
    get file() { return docSvc.file; },
    get findDocByPath() { return findDocByPath; },
    get flash() { return flash; },
    get focusFindEditor() { return focusFindEditor; },
    get openPaths() { return openPaths; },
    get openAISessionHit() { return openAISessionHit; },
    get workspaceFolder() { return currentRoot(); },
});
const {isGlobalSearchOpen, openGlobalSearch} = globalSearch;

// 全局搜索的「双击 Shift」触发判定（JetBrains 式）：两次干净轻按 + 中间无其它键 + 输入法隔离。
// 触发在 keyup 结算，见下方 keydown / keyup 两个捕获监听。
const shiftDoubleTap = createShiftDoubleTap();

// 全局搜索「搜索 AI 会话」命中跳转的入口 openAISessionHit 在
// shell/sessions/ai-session-focus.ts（搜索命中 → 切会话 → 按 mid 定位消息）。
const jsonQuery = createJsonQuery({
    get copyText() { return copyText; },
    get docs() { return docSvc.docs; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get selectLineInDoc() { return selectLineInDoc; },
    get structureTextForDoc() { return structureTextForDoc; },
});
const {jsonQuerySupported, openJsonQuery} = jsonQuery;
const diffDialog = createDiffDialog({
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get copyText() { return copyText; },
    get docs() { return docSvc.docs; },
    get editor() { return docSvc.editor; },
    get findDocByPath() { return findDocByPath; },
    get flash() { return flash; },
    get samePathValue() { return samePathValue; },
});
const {openDiffDialog} = diffDialog;
const schemaPanel = createSchemaPanel({
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get copyText() { return copyText; },
    get docs() { return docSvc.docs; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get selectLineInDoc() { return selectLineInDoc; },
    get structureTextForDoc() { return structureTextForDoc; },
});
const {openSchemaValidation} = schemaPanel;
// quick-switch 窗口/草稿层数据源（MB11）：shell/quick-switch-entries.ts。
const quickSwitchEntries = createQuickSwitchEntries({
  backend, currentRoot, baseNameOf, isScratchPath, openPath,
});
const {refreshWindowSwitchEntries, windowSwitchEntries, refreshScratchEntries, scratchMtimeText, scratchSwitchEntries} = quickSwitchEntries;

const quickSwitchMod = createQuickSwitch({
    get applyAceMode() { return applyAceMode; },
    get applySettings() { return applySettings; },
    get closeAllMenus() { return closeAllMenus; },
    get CODE_STYLES() { return themeRegistry.listCodeThemes(); },
    get CODE_STYLE_AUTO() { return CODE_STYLE_AUTO; },
    get setCodeStyle() { return setCodeStyle; },
    get currentMode() { return docSvc.currentMode; },
    get currentSidebarView() { return currentSidebarView; },
    get currentTheme() { return currentTheme; },
    get editor() { return docSvc.editor; },
    get editorFonts() { return editorFonts; },
    get els() { return els; },
    get file() { return docSvc.file; },
    get focusFindEditor() { return focusFindEditor; },
    get getFormatSettings() { return getFormatSettings; },
    get INDENTS() { return INDENTS; },
    get isDialogOpen() { return isDialogOpen; },
    get setSidebarMode() { return setSidebarMode; },
    get setTheme() { return setTheme; },
    get settings() { return settings; },
    get switchMode() { return switchMode; },
    get terminalUI() { return terminalUI; },
    get themes() { return themeRegistry.listUiThemes(); },
    get toggleAlwaysOnTop() { return toggleAlwaysOnTop; },
    get toggleCodeWrap() { return toggleCodeWrap; },
    get windowSwitchEntries() { return windowSwitchEntries; },
    get refreshWindowSwitchEntries() { return refreshWindowSwitchEntries; },
    // 临时草稿架（quick-switch scratch 层级）：只读 <ws>/.cadt/scratch，选中即 openPath
    get scratchEntries() { return scratchSwitchEntries; },
    get refreshScratchEntries() { return refreshScratchEntries; },
    get toggleSidebar() { return toggleSidebar; },
    get toggleSidebarView() { return toggleSidebarView; },
    get toggleTerminalPanel(): any { return toggleTerminalPanel; },
    get viewDisabled() { return viewDisabled; },
    get viewLabel() { return viewLabel; },
    get viewOptionsFor() { return viewOptionsFor; },
    get workspaceFolder() { return currentRoot(); },
    // 书签总览（quick-switch bookmarks 层级）：聚合打开中的文档，删除/跳转回调见上方书签桥
    get bookmarkOverview() { return bookmarkOverviewForUI; },
    get removeBookmarkEntry() { return removeBookmarkEntry; },
    get jumpBookmarkEntry() { return jumpBookmarkEntry; },
});
const {handleQuickSwitchKey, openQuickSwitch, openQuickSwitchAt, quickSwitch, toggleQuickSwitch} = quickSwitchMod;
const appActions = createAppActions({
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get explorer() { return currentExplorer(); },
    get flash() { return flash; },
    get openFolderSmart() { return openFolderSmart; },
    get openPath() { return openPath; },
    get rt() { return rt; },
});
const {
    copyExternalIntoDir, exitApp, parentDirOf, readRecentOpen, recentOpenMenuItems, rememberRecentOpen,
    openNewWindow, openHarnessWindow,
} = appActions;
const sessionRestore = createSessionRestore({
    get backend() { return backend; },   // IsWorkspaceOpen / WindowActivate（同一工作区禁止双开 + 切会话后置前）
    get setFocusedGroupId() { return setFocusedGroupId; },
    get setSplitRoot() { return setSplitRoot; },
    get activateDoc() { return activateDoc; },
    get activityLog() { return activityLog; },
    get aiPanel() { return aiPanel; },
    get createGroup() { return createGroup; },
    get currentMode() { return docSvc.currentMode; },
    get docs() { return docSvc.docs; },
    get editorGroups() { return editorGroupsMod.editorGroups; },
    get file() { return docSvc.file; },
    get findDocByPath() { return findDocByPath; },
    get flash() { return flash; },
    get focusedGroupId() { return editorGroupsMod.focusedGroupId; },
    get groupDocs() { return groupDocs; },
    get groupOfDoc() { return groupOfDoc; },
    get isWorkspaceHidden() { return workspaceHiddenCtl.isWorkspaceHidden; },
    get logFrontend() { return logFrontend; },
    get openFolderWorkspace() { return openFolderWorkspace; },
    get openPathsHere() { return openPathsHere; },
    get rememberDocView() { return rememberDocView; },
    get renderEditorLayout() { return renderEditorLayout; },
    get splitRoot() { return editorGroupsMod.splitRoot; },
    get switchMode() { return switchMode; },
    get workspaceFolder() { return wsSvc.folder; },
});
const {
    handleReuseSessionRequest,
    knownDocViews,
    pendingDocViews,
    readSession,
    readWorkspaceSession,
    restoreSession,
    saveSessionNow,
    scheduleSessionSave,
    sessionPathKey,
} = sessionRestore;

// 命名标签会话（多快照，与单槽自动恢复并存、互不覆盖）。传上下文工厂函数延迟求值：
// bridgeUI 的 openXxxTab 在文件更下方才解构，工厂在首次调用时才读，避开 TDZ 且不拍快照。
const namedSessionStore = createNamedSessionStore((level: any, msg: any) => logFrontend(level, msg));
const namedSessions = createNamedSessions(() => ({
    store: namedSessionStore,
    backend,
    docs: docSvc.docs,
    file: docSvc.file,
    editorGroups: editorGroupsMod.editorGroups,
    groupDocs,
    splitRoot: editorGroupsMod.splitRoot,
    folder: wsSvc.folder,
    currentMode: docSvc.currentMode,
    isWorkspaceHidden: workspaceHiddenCtl.isWorkspaceHidden,
    knownDocViews,
    pendingDocViews,
    rememberDocView,
    closeDocNow,
    openConfirmDialog,
    createGroup,
    setFocusedGroupId,
    setSplitRoot,
    openPathsHere,
    findDocByPath,
    activateDoc,
    groupOfDoc,
    switchMode,
    renderEditorLayout,
    openFolderWorkspace,
    scheduleSessionSave,
    flash,
    logFrontend,
    tabOpeners: {
        openVirtualDoc,
        openBrowserTab,
        openMemoTab,
        openBgTermTab,
        openAppPageTab,
        openAgentTab,
        openAgentTeamTab,
        openModelPreviewTab,
        openSideChatTab,
        openComposerExpandTab,
        openGroupMemberTab,
        openOrchestrationTab,
        openDbTableTab,
        openDbConsoleTab,
        openDbRedisKeyTab,
    },
}));
const {saveNamedSession, openNamedSession, deleteNamedSession, listNamedSessions} = namedSessions;
const namedSessionUI = createNamedSessionUI(() => ({
    store: namedSessionStore,
    openNameDialog,
    openConfirmDialog,
    saveNamedSession,
    openNamedSession,
    deleteNamedSession,
    listNamedSessions,
}));
// 个人浏览器标签的保存与启动恢复（shell/browser-tab-restore.js）：openBrowserTab getter
// 指向下方 bridgeUI 解构出的函数——getter 延迟求值，创建期尚处 TDZ 也没关系。
const browserTabRestore = createBrowserTabRestore({
    get backend() { return backend; },
    get logFrontend() { return logFrontend; },
    get openBrowserTab() { return openBrowserTab; },
});
const propertiesUI = createPropertiesUI({
    get activateDoc() { return activateDoc; },
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get dirty() { return docSvc.dirty; },
    get docs() { return docSvc.docs; },
    get elsDialogs(): any { return elsDialogs; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get fmtSize() { return fmtSize; },
    get newDocumentWith() { return newDocumentWith; },
    get newFileTypeMenuItems() { return newFileTypeMenuItems; },
    get openConfirmDialog() { return openConfirmDialog; },
    get openCreateEntryDialog() { return openCreateEntryDialog; },
    get openDialogEl() { return openDialogEl; },
    get reloadActive() { return reloadActive; },
    // 临时草稿子菜单与资源管理器「新建 → 临时文件」同一份（explorer-ops.scratchMenuItems）
    get scratchMenuItems() { return scratchMenuItems; },
    get settings() { return settings; },
    get structureTextForDoc() { return structureTextForDoc; },
    get workspaceFolder() { return currentRoot(); },
});
const {newDocumentMenuItems, propsTimeText, reloadAllFromDisk, showFileProperties} = propertiesUI;
const appLinks = createAppLinks({
    get activateDoc() { return activateDoc; },
    get backend() { return backend; },
    get docs() { return docSvc.docs; },
    get flash() { return flash; },
    get logFrontend() { return logFrontend; },
    get openBrowserTab() { return openBrowserTab; },
    get openVirtualDoc() { return openVirtualDoc; },
    get rt() { return rt; },
});
const {appFeedbackUrl, appReleasesUrl, openBundledDoc, openDevTools, openExternalUrl, showChangelog, showPrivacy, showTerms, showTutorial} = appLinks;
const updateCheck = createUpdateCheck({
    get appReleasesUrl() { return appReleasesUrl; },
    get backend() { return backend; },
    get closeDialogs() { return closeDialogs; },
    get elsDialogs(): any { return elsDialogs; },
    get flash() { return flash; },
    get logFrontend() { return logFrontend; },
    get openDialogEl() { return openDialogEl; },
    get openExternalUrl() { return openExternalUrl; },
    get renderMarkdownHtml(): any { return renderMarkdownHtml; },
    get settings() { return settings; },
    get updateStatus() { return updateStatus; },
    // 发现新版本进消息中心（message-center.js）
    get addMessage() { return (...args: any[]) => (messageCenter.add as any)(...args); },
});
const {autoCheckUpdateOnStart, checkForUpdates} = updateCheck;
// 插件更新的主动提示（plugin/update/plugin-update-check.ts）：启动时最多 24h 检查一次市场，
// 有可更新插件时设置入口亮橙点并进消息中心；设置页插件面板拉到市场列表时经
// onPluginMarket（下方 writingUI deps）同步同一份结果，避免重复请求。
const pluginUpdateCheck = createPluginUpdateCheck({
    get backend() { return backend; },
    get settings() { return settings; },
    get addMessage() { return (...args: any[]) => (messageCenter.add as any)(...args); },
    logFrontend,
});
const {maybeCheckOnStartup: autoCheckPluginUpdatesOnStart} = pluginUpdateCheck;
const formatConvert = createFormatConvert({
    get backend() { return backend; },
    get baseNameOf() { return baseNameOf; },
    get editor() { return docSvc.editor; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get openPath(): any { return openPath; },
});
const {convertMenuItems, repairJsonAction} = formatConvert;
// 批量转换队列（docs/unfinished-plans/batch-convert-queue.md）：队列状态机与对话框全在
// editor/batch-convert.js（复用 convertTargetDriver，与 CLI --convert 同源）；组合根只留工厂与菜单项
const batchConvert = createBatchConvert({
    get backend() { return backend; },
    get flash() { return flash; },
    get baseNameOf() { return baseNameOf; },
});
// 插件命令 ctx + 执行/写回（执行体在 plugin/plugin-command-*.js，组合根只留接线）
const cmdHostDeps = {
    currentMode: () => docSvc.currentMode,
    editor: () => docSvc.editor,
    textArea: () => textArea,
    file: () => docSvc.file,
    settings: () => settings,
    workspace: () => currentRoot() || '',
    isDocReadOnly,
    flash: (...a: any[]) => (flash as any)(...a),
    openVirtualDoc: (...a: any[]) => (openVirtualDoc as any)(...a),
    markDocDirty: (d: any) => markDocDirty(d),
    updateStatus: () => updateStatus(),
};
const {pluginCommandEnv, runPluginCommand, pluginEditorMenuItems} = createPluginCommandHost(cmdHostDeps as any);
// 编辑器右键菜单里的插件命令项 pluginEditorMenuItems 也在上面这个宿主里组装，交给 editor-menus 展开
// （编辑器域不依赖插件域；分隔线只在确有命令时插入）。

// ---- 命令面板动作注册表（shell/palette/palette-actions.ts）：菜单展平 + 菜单外高频动作 + 插件命令 ----
const paletteActions = createPaletteActions({
    // menuItems 在下方 createMenuItems 才解构：薄箭头延迟到面板打开时解析
    menuItems: (kind: any) => menuItems(kind),
    getAiPanel: () => aiPanel,
    toggleAIPanel,
    toggleBookmark,
    getReadingMode: () => readingMode,
    jumpBookmark,
    clearCurrentDocBookmarks: clearDocBookmarksCurrent,
    openJsonQuery,
    // 面板无参调用 action：比较对话框签名带两个可选路径（不传则让用户选），保持原来的无参调用
    openDiffDialog: () => (openDiffDialog as any)(),
    openSchemaValidation,
    // 宿主写入口：改设置 + 重绘 + 刷状态栏（模块不直接改 settings）
    setMdPreviewWidth: (value: any) => { settings.mdPreviewWidth = value; applySettings(); updateStatus(); },
    getPluginCommands,
    pluginCommandEnv,
    runPluginCommand,
});

// ===== 菜单栏构造（menuItems 各分类 + renderDropdown + 下拉浮层开关）=====
// 菜单条各下拉的菜单项清单（MB8）：shell/menu-items.ts。
// 全部 deps 延迟求值：本文件的创建点早于多数被调用符号的定义，裸引用会在模块求值期 TDZ 崩溃。
const menuItems = createMenuItems({
    pickBrowserElement: () => pickBrowserElement(),
    currentMode: () => docSvc.currentMode, file: () => docSvc.file, docs: () => docSvc.docs, workspaceFolder: () => wsSvc.folder,
    closedTabs: () => docSvc.closedTabs, settings: () => settings, terminalUI: () => terminalUI, developerMode: () => developerMode,
    rtFullscreen: () => rtFullscreen, aiPanel: () => aiPanel, editor: () => docSvc.editor, palette: () => palette,
    keymap: () => keymap, themeRegistry: () => themeRegistry, runController: () => runController, batchConvert: () => batchConvert,
    readingMode: () => readingMode, namedSessionUI: () => namedSessionUI, CODE_STYLE_AUTO: () => CODE_STYLE_AUTO, appFeedbackUrl: () => appFeedbackUrl,
    parentDirOf: (...a: any[]) => (parentDirOf as any)(...a), newDocumentMenuItems: (...a: any[]) => (newDocumentMenuItems as any)(...a), openNewWindow: (...a: any[]) => (openNewWindow as any)(...a), openHarnessWindow: (...a: any[]) => (openHarnessWindow as any)(...a),
    openBrowserTab: (...a: any[]) => (openBrowserTab as any)(...a), openMemoTab: (...a: any[]) => (openMemoTab as any)(...a), openDialog: (...a: any[]) => (openDialog as any)(...a), openFolderDialog: (...a: any[]) => (openFolderDialog as any)(...a),
    recentOpenMenuItems: (...a: any[]) => (recentOpenMenuItems as any)(...a), save: (...a: any[]) => (save as any)(...a), closeFolder: (...a: any[]) => (closeFolder as any)(...a), saveAs: (...a: any[]) => (saveAs as any)(...a),
    saveAll: (...a: any[]) => (saveAll as any)(...a), requestReload: (...a: any[]) => (requestReload as any)(...a), reloadAllFromDisk: (...a: any[]) => (reloadAllFromDisk as any)(...a), showInFolder: (...a: any[]) => (showInFolder as any)(...a),
    copyText: (...a: any[]) => (copyText as any)(...a), showFileProperties: (...a: any[]) => (showFileProperties as any)(...a), copyStructuredDir: (...a: any[]) => (copyStructuredDir as any)(...a), exportStructuredDir: (...a: any[]) => (exportStructuredDir as any)(...a),
    requestCloseDoc: (...a: any[]) => (requestCloseDoc as any)(...a), closeDocsWithConfirm: (...a: any[]) => (closeDocsWithConfirm as any)(...a), reopenClosedTab: (...a: any[]) => (reopenClosedTab as any)(...a), openSettings: (...a: any[]) => (openSettings as any)(...a),
    exitApp: (...a: any[]) => (exitApp as any)(...a), doUndo: (...a: any[]) => (doUndo as any)(...a), doRedo: (...a: any[]) => (doRedo as any)(...a), findTarget: (...a: any[]) => (findTarget as any)(...a),
    openFindBar: (...a: any[]) => (openFindBar as any)(...a), getShortcut: (...a: any[]) => (getShortcut as any)(...a), openGlobalSearch: (...a: any[]) => (openGlobalSearch as any)(...a), formatDocument: (...a: any[]) => (formatDocument as any)(...a),
    clickEditorButton: (...a: any[]) => (clickEditorButton as any)(...a), repairJsonAction: (...a: any[]) => (repairJsonAction as any)(...a), convertMenuItems: (...a: any[]) => (convertMenuItems as any)(...a), writingFormatable: (...a: any[]) => (writingFormatable as any)(...a),
    applyWritingFormat: (...a: any[]) => (applyWritingFormat as any)(...a), openQuickSwitch: (...a: any[]) => (openQuickSwitch as any)(...a), openBookmarkList: (...a: any[]) => (openBookmarkList as any)(...a), viewOptionsFor: (...a: any[]) => (viewOptionsFor as any)(...a),
    viewDisabled: (...a: any[]) => (viewDisabled as any)(...a), switchMode: (...a: any[]) => (switchMode as any)(...a), getDockView: (...a: any[]) => (getDockView as any)(...a), toggleDockView: (...a: any[]) => (toggleDockView as any)(...a),
    toggleSidebar: (...a: any[]) => (toggleSidebar as any)(...a), setSidebarMode: (...a: any[]) => (setSidebarMode as any)(...a), currentSidebarView: (...a: any[]) => (currentSidebarView as any)(...a), toggleSidebarView: (...a: any[]) => (toggleSidebarView as any)(...a),
    toggleCodeWrap: (...a: any[]) => (toggleCodeWrap as any)(...a), toggleWritingMode: (...a: any[]) => (toggleWritingMode as any)(...a), expandAllWithGuard: (...a: any[]) => (expandAllWithGuard as any)(...a), toggleFullscreen: (...a: any[]) => (toggleFullscreen as any)(...a),
    toggleAlwaysOnTop: (...a: any[]) => (toggleAlwaysOnTop as any)(...a), toggleAIPanel: (...a: any[]) => (toggleAIPanel as any)(...a), setAIPanelMode: (...a: any[]) => (setAIPanelMode as any)(...a), isEditorCollapsed: (...a: any[]) => (isEditorCollapsed as any)(...a),
    toggleEditorCollapsed: (...a: any[]) => (toggleEditorCollapsed as any)(...a), setTheme: (...a: any[]) => (setTheme as any)(...a), setCodeStyle: (...a: any[]) => (setCodeStyle as any)(...a), isDocReadOnly: (...a: any[]) => (isDocReadOnly as any)(...a),
    startRunProject: (...a: any[]) => (startRunProject as any)(...a), jsonQuerySupported: (...a: any[]) => (jsonQuerySupported as any)(...a), openJsonQuery: (...a: any[]) => (openJsonQuery as any)(...a), openDiffDialog: (...a: any[]) => (openDiffDialog as any)(...a),
    openSchemaValidation: (...a: any[]) => (openSchemaValidation as any)(...a), openWritingNameDialog: (...a: any[]) => (openWritingNameDialog as any)(...a), insertSceneSeparator: (...a: any[]) => (insertSceneSeparator as any)(...a), appPageGroups: (...a: any[]) => (appPageGroups as any)(...a),
    openAppPageTab: (...a: any[]) => (openAppPageTab as any)(...a), getPluginCommands: (...a: any[]) => (getPluginCommands as any)(...a), commandAppliesTo: (...a: any[]) => (commandAppliesTo as any)(...a), pluginCommandEnv: (...a: any[]) => (pluginCommandEnv as any)(...a),
    evalCommandWhen: (...a: any[]) => (evalCommandWhen as any)(...a), runPluginCommand: (...a: any[]) => (runPluginCommand as any)(...a), checkForUpdates: (...a: any[]) => (checkForUpdates as any)(...a), showChangelog: (...a: any[]) => (showChangelog as any)(...a),
    showTutorial: (...a: any[]) => (showTutorial as any)(...a),
    // 帮助菜单 / 设置页共用同一个入口：重新走一遍向导，不改 onboarding.json（看一遍≠重置）
    showOnboarding: () => onboardingView.open(), openExternalUrl: (...a: any[]) => (openExternalUrl as any)(...a), showTerms: (...a: any[]) => (showTerms as any)(...a), showPrivacy: (...a: any[]) => (showPrivacy as any)(...a),
});

// ===== 资源管理器快捷键（复制 / 剪切 / 粘贴 / 撤销 / 全局 keydown）=====
document.addEventListener('copy', (e: any) => {
    const selected = treeShortcutSelection();
    if (!selected) return;
    e.preventDefault();
    e.stopPropagation();
    setFileClipboard(selected, false);
}, true);

document.addEventListener('cut', (e: any) => {
    const selected = treeShortcutSelection();
    if (!selected) return;
    e.preventDefault();
    e.stopPropagation();
    if (settings.readOnlyMode) flash('只读模式下不能剪切', true);
    else setFileClipboard(selected, true);
}, true);

// 全局快捷键分发：实现搬 shell/global-keydown.ts（原 333 行内联回调，超单函数红线）。
// 这里只做依赖装配；动作链顺序与三态语义（consumed / matched / none）见该模块文件头。
const handleGlobalKeydown = createGlobalKeydown({
    pickBrowserElement: () => pickBrowserElement(),
    isGlobalSearchOpen: () => isGlobalSearchOpen(),
    // Markdown 即时编辑局部命令：焦点在 .md-live 内时 Ctrl+B / Ctrl+0–6 等先于侧栏 / Git 结算
    markdownLiveCommand: {dispatch: (e: any) => dispatchMarkdownLiveKey(e, docSvc.docs)},
    shiftDoubleTap: {onKeyDown: (e: any) => shiftDoubleTap.onKeyDown(e)},
    keymap,
    isDialogOpen: () => isDialogOpen(),
    isTypingTarget: () => isTypingTarget(),
    isPlainTextEntryTarget: () => isPlainTextEntryTarget(),
    isPlainTextUndoTarget: () => isPlainTextUndoTarget(),
    quickSwitch: {get open() { return quickSwitch.open; }},
    handleQuickSwitchKey: (e: any) => handleQuickSwitchKey(e),
    toggleQuickSwitch: () => toggleQuickSwitch(),
    palette: {isOpen: () => palette.isOpen(), toggle: () => palette.toggle()},
    menuKeyMap: menuKeyMap as any,
    showMenuBar: () => showMenuBar(),
    openMenuByKind: (kind: string) => openMenuByKind(kind as any),
    openGlobalSearch: () => openGlobalSearch(),
    toggleSidebar: () => toggleSidebar(),
    // gitStateCache 在模块底部才从 bridgeUI 解构绑定；早期到达的按键读它会 TDZ——按无仓库处理
    isGitAvailable: () => { try { return !!gitStateCache.available; } catch (e) { return false; } },
    gitPopOpenCommit: () => gitPopOpenCommit(),
    gitPopUpdateProject: () => gitPopUpdateProject(),
    gitPopPush: () => gitPopPush(),
    gitPopNewBranch: () => gitPopNewBranch(),
    runController: {run: () => (runController as any).run(), stop: () => (runController as any).stop()},
    startRunProject: () => startRunProject(),
    toggleDockView: (view: string) => toggleDockView(view as any),
    toggleSidebarView: (view: string) => toggleSidebarView(view as any),
    toggleAIPanel: () => toggleAIPanel(),
    openInNewWindows: (paths: string[]) => openInNewWindows(paths),
    jumpBookmark: (delta: number) => jumpBookmark(delta),
    openBookmarkList: () => openBookmarkList(),
    toggleBookmark: () => toggleBookmark(),
    treeShortcutSelection: () => treeShortcutSelection(),
    deleteExplorerEntries: (items: string[]) => deleteExplorerEntries(items),
    setFileClipboard: (items: string[], cut: boolean) => setFileClipboard(items, cut),
    pasteFileClipboard: (dest: string) => pasteFileClipboard(dest),
    openGotoDialog: () => openGotoDialog(),
    jsonPathCopy,
    navHistory,
    formatDocument: () => formatDocument(),
    openBrowserTab: (url: string) => openBrowserTab(url),
    openMemoTab: () => openMemoTab(),
    saveAs: () => saveAs(),
    save: () => save(),
    openNewWindow: () => openNewWindow(),
    reopenClosedTab: () => reopenClosedTab(),
    openJsonQuery: () => openJsonQuery(),
    newDocument: () => newDocument(),
    requestCloseDoc: (doc: any) => requestCloseDoc(doc),
    openSettings: (pane: string) => openSettings(pane as any),
    // terminalUI 声明在本块之后（TDZ），用 getter 延迟到按键发生时读
    terminalUI: {get open() { return terminalUI.open; }},
    toggleTerminalPanel: (open?: boolean) => toggleTerminalPanel(open as any),
    isDeveloperMode: () => !!developerMode,
    openDialog: () => openDialog(),
    handleExplorerUndoKey: (e: any) => handleExplorerUndoKey(e),
    doUndo: () => doUndo(),
    doRedo: () => doRedo(),
    getActiveElement: () => document.activeElement,
    els: {findInput: els.findInput},
    openFindBar: () => openFindBar(),
    zoomImageBy: (file: any, dir: number) => zoomImageBy(file, dir),
    zoomCsvTable: (file: any, dir: number) => zoomCsvTable(file, dir),
    zoomSvgRenderBy: (file: any, dir: number) => zoomSvgRenderBy(file, dir),
    isSvgDoc: (doc: any) => isSvgDoc(doc),
    expandAllWithGuard: (file: any) => expandAllWithGuard(file),
    collapseAllEditor: () => docSvc.editor.collapseAll(),
    toggleFocusedNode: (dir: string) => toggleFocusedNode(dir as any),
    hasEditor: () => !!docSvc.editor,
    overlayStack,
    closeTopDialog: () => closeTopDialog(),
    pluginCommandEnv: () => pluginCommandEnv(),
    matchCommandShortcut: (cmds: any[], kb: any, env: any) => matchCommandShortcut(cmds, kb, env),
    getPluginCommands: () => getPluginCommands(),
    runPluginCommand: (cmd: any) => runPluginCommand(cmd),
    getFile: () => docSvc.file,
    getMode: () => docSvc.currentMode,
    getSettings: () => settings,
    getExplorer: () => currentExplorer(),
    flash: (msg: any, isErr?: boolean) => flash(msg, isErr),
    getRuntime: () => (window as any).runtime,
    isTerminalWindowMode: () => !!(window as any).__terminalWindowMode,
});
window.addEventListener('keydown', handleGlobalKeydown, {capture: true});

// 全局搜索：双击 Shift 的第二次「抬起」在此结算。keydown 只登记，keyup 才触发，
// 以保证两次都是完整轻按、且中间没有被别的按键打断（防线见 core/shift-double-tap.js）。
window.addEventListener('keyup', (e: any) => {
    if (isGlobalSearchOpen()) return;
    const tapped = shiftDoubleTap.onKeyUp(e);
    if (!tapped || quickSwitch.open) return;
    // 双击 Shift 只在「当前风格把它列为全局搜索触发方式」时才生效
    // （VS Code 风格改用 Ctrl+P / Ctrl+Shift+F 组合键）。
    if (!keymap.hasSpecial('edit.globalSearch', DOUBLE_SHIFT)) return;
    e.preventDefault();
    openGlobalSearch();
}, {capture: true});

for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    window.addEventListener(type, (e: any) => {
        // dragover 高频：indexOf 避免 Array.from 每次分配临时数组
        if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.indexOf('Files') >= 0) {
            e.preventDefault();
        }
    }, true);
}

// ===== 跨窗口事件接线（appEvents.onWindow：设置 / 打开目标 / 通知 / 便签 / 会话 / 文件投递 / 关窗 / 退出）=====
if (rt) {
    appEvents.onWindow('app-open-settings', (pane: any) => {
        openSettings(String(pane || 'models'));
    });
    appEvents.onWindow('open-targets', (targets: any) => openTargets(targets));
    // 系统通知被点击：Go 侧已把窗口拉回前台，这里按激活参数跳到对应 AI 会话
    appEvents.onWindow('ai-notify-activate', (payload: any) => handleNotifyActivation(payload));
    // 事件按「当前根」过滤：多工作区下窗口没有绑定，用裸 workspaceFolder 会永远不匹配，
    // 文件被外部修改后文件树 / 文档 / 便签完全无感知。
    appEvents.onWorkspace('workspace-changed', () => currentRoot(), (payload: any) => {
        const tree = currentExplorer();
        if (tree && typeof tree.handleExternalChanges === 'function') tree.handleExternalChanges(payload);
        handleExternalDocChanges(payload);
        // 写盘归因：补一句「插件 X 的后台服务改的」，不改变任何刷新行为
        attributePluginServiceWrites(payload);
        // 快捷便签：其他窗口/外部改了 .cadt/memo/memo.json 时重读（面板开着才生效）
        if (memoWorkspaceEventHook) memoWorkspaceEventHook(payload);
        // 插件工作区事件转发进钩子总线（onWorkspaceEvent）
        pluginHostWiring.emitEvent(getPluginHookBus(), 'changed', currentRoot(), payload);
    });
    // 插件后台服务写盘归因（实现下沉 plugin/plugin-services.js）：把「文件已在外部修改」
    // 补成「插件 X 的服务改的」，归因是尽力而为的提示，不改任何刷新行为
    const attributePluginServiceWrites = createServiceWriteAttribution({
        get backend() { return backend; },
        get flash() { return flash; },
    });
    // 工作区破坏防护的事件入口：**不能走 onWorkspace**——那按「payload.root === 本窗口
    // 工作区」过滤，多根 watcher 里旧根（切走后仍在防护）的事件会被桥直接丢掉，正好是
    // §4.9.7 F6 的失明场景。改走 app 级订阅 + 自己的「已防护根」白名单：本窗口挂过的根
    // （当前根 + 切走后还在跑的旧根）全收，别的窗口的根不收。
    appEvents.onApp('workspace-changed', (payload: any) => {
        if (!wipeguardCtrl || !payload || !payload.root) return;
        const key = normalizeWsKey(payload.root);
        if (!key) return;
        if (key !== normalizeWsKey(currentWatchRoot()) && !wipeguardRootsMod.hasRoot(key)) return;
        // watcher 是检测主信号——内核级：AI 工具 / run_command 子进程 / 工具返回后存活的
        // 进程 / 用户的删除全部可见
        wipeguardCtrl.handleWorkspaceEvent(payload);
    });
    // 多实例资源目录监听（全局便签 / 当前 AI 会话）：只做重读，不做合并。
    appEvents.onApp('resource-changed', (payload: any) => {
        if (memoResourceEventHook) memoResourceEventHook(payload);
        if (aiPanel && typeof aiPanel.handleResourceChange === 'function') aiPanel.handleResourceChange(payload);
        // 跨 harness 消息信箱：Go 侧 watcher 与周期扫描唤醒都走 kind='bridge-mailbox'，与上一条各按 kind 过滤。
        if (aiPanel && typeof aiPanel.handleBridgeResourceChange === 'function') aiPanel.handleBridgeResourceChange(payload);
        // 破坏防护多根监听若由 Go 侧实现成 ResourceWatcher（kind='wipeguard'），事件走这条。
        // 兼容两种形状：带 removed / present 分组就照用，只带 paths 时主信号（删除计数）
        // 拿不到——`paths` 无法区分删除与新增，所以首选通道仍是 workspace-changed。
        if (wipeguardCtrl && payload && payload.kind === 'wipeguard' && payload.key) {
            wipeguardCtrl.handleWorkspaceEvent({
                root: payload.key,
                paths: payload.paths,
                removed: payload.removed,
                present: payload.present,
                overflow: payload.overflow,
            });
        }
    });
    // 快捷便签定位点跳转：CLI --memo（已在运行时 secondInstance 转发到这里）
    appEvents.onWindow('app-open-memo', (locator: any) => {
        if (memoJumpHook) memoJumpHook(locator);
    });
    // P2 进程内复用：别的窗口把「打开这个工作区的会话」直接投给本窗口；
    // 处理完必须回执 reqId，投递方才好区分「已切过去」与「会话已删 → 退化开新窗口」。
    appEvents.onWindow('app-open-ai-session', (req: any) => {
        Promise.resolve(handleReuseSessionRequest(req))
            .then((status: any) => {
                if (req && req.reqId && backend.WindowReuseResult) {
                    Promise.resolve(backend.WindowReuseResult(req.reqId, status)).catch(() => {});
                }
            })
            .catch((e: any) => {
                console.error('app-open-ai-session: 切换会话失败', e);
                if (req && req.reqId && backend.WindowReuseResult) {
                    Promise.resolve(backend.WindowReuseResult(req.reqId, 'mismatch')).catch(() => {});
                }
            });
    });
    // 外部文件拖放：Go 侧把落点信息（data-file-drop-target / data-drop-dir）随事件带回
    //（window_factory.go + window_drop.go），这里统一按落点分流——
    // 编辑区打开文件 / 文件树复制进目录 / 数据库面板导入 / AI 面板附加，未标注区域无效果。
    const dropRouter = createFileDropRouter({
        get flash() { return flash; },
        get openPaths() { return openPaths; },
        get copyIntoDir() { return copyExternalIntoDir; },
        get workspaceFolder() { return currentRoot(); },
        get dbDrop() { return (dbPaths: any) => (dbUi && typeof dbUi.handleDropPaths === 'function' ? dbUi.handleDropPaths(dbPaths) : Promise.resolve()); },
        get aiAttach() { return attachPathsToAI; },
    });
    // 兜底清理高亮：Wails runtime 的 dragleave 在「离开窗口」时故意不处理、也没有 dragend，
    // 拖出窗口/取消时 file-drop-target-active 会永久残留（遮罩一直挂着）。心跳 + 边界事件补一刀。
    installDropHighlightFallback(window, document);
    // 应用内拖拽（文件树行 → 编辑区 / AI 面板 / 数据库面板）：走与 OS 外部拖放相同的落点遮罩与路由。
    // 落点 route 直接喂给 dropRouter（它按 editor/files/db/ai 分派），复用同一套处理器。
    installInternalDrop(window, document, {
        onDrop: (paths: any, route: any) => {
            if (!route) return;
            dropRouter.handle({filenames: paths, target: route});
        },
    });
    appEvents.onWindow('app-file-drop', (data: any) => {
        // 真正的 drop 已到，遮罩该立即消失（不等兜底心跳），与路由并行清一次。
        const routerResult = onboardingView.isOpen() ? undefined : dropRouter.handle(data);
        try {
            document.querySelectorAll('.file-drop-target-active').forEach((el: any) => el.classList.remove('file-drop-target-active'));
        } catch (e) {}
        return routerResult;
    });
// 关窗/退出确认（MB10）：shell/window-close.ts，安装三个窗口事件订阅。
installWindowCloseHandlers({
  appEvents, backend, flushCsvCellEditor, openCloseConfirmDialog, openConfirmDialog, applySettings,
  beforeConfirm: onboardingView.close,
  get memoFlushHook() { return memoFlushHook; },   // 活引用：赋值在 3694 行（装配之后），裸传会拍到 null
  get settings() { return settings; },
});
    // 外部优雅退出（--quit 经单实例转发，重建脚本在替换 exe 前调用）：每个窗口结算
    // 自己的 AI 回合（标中断、落盘、释放租约）后 ack；Go 收齐全部窗口 ack（或 6s
    // 超时）才 ForceQuitAll。onApp 而非 onWindow：广播不带 sender。
    appEvents.onApp('app-graceful-quit', async () => {
        flushCsvCellEditor();
        if (memoFlushHook) memoFlushHook();
        try {
            if (aiPanel && aiPanel.settleForShutdown) await aiPanel.settleForShutdown();
        } catch (e) {}
        if (backend.AppGracefulQuitAck) {
            try { backend.AppGracefulQuitAck(); } catch (e) {}
        }
    });
    // 全局热键 Ctrl+Alt+T：主窗口前置 + 打开终端面板（Go 侧发来）
    appEvents.onWindow('app-open-terminal', () => {
        try { toggleDockView('terminal'); } catch (e) {}
    });
    // AI 回合状态同步给后端（Go 侧 beforeClose 据此决定是否弹关窗确认）
    let aiRunningLast = false;
    setInterval(() => {
        try {
            const running = !!(aiPanel && aiPanel.hasActiveTurn && aiPanel.hasActiveTurn());
            if (running === aiRunningLast) return;
            aiRunningLast = running;
            if (backend.SetAIRunning) backend.SetAIRunning(running);
        } catch (e) {}
    }, 800);
    // 浏览器标签事件与显隐兜底（shell/browser-events.ts）：返回值是卸载函数，
    // 卸载会移除 resize 监听并清 250ms 定时器（组合根当前不主动卸载）。
    browserElementPickCtl = createBrowserElementPickController({
        backend,
        flash: (msg: any, isErr?: boolean) => flash(msg, isErr),
        onPicked: (doc: any, payload: any, shot: string | null) => {
            attachBrowserElement(payload, shot);
        },
    });
    subscribeBrowserEvents({
        appEvents,
        getDocs: () => docSvc.docs,
        getBrowserTabRestore: () => browserTabRestore,
        updateBrowserTitle: (doc: any, title: string) => updateBrowserTitle(doc, title),
        flash: (msg: any, isErr?: boolean) => flash(msg, isErr),
        syncAllBrowserTabs: () => syncAllBrowserTabs(),
        getActiveElement: () => document.activeElement,
        window,
        onBrowserPick: (doc: any, payload: any) => {
            if (browserElementPickCtl) browserElementPickCtl.deliverLive(doc.id, payload);
        },
    });
    // 终端事件（shell/terminal-events.ts）：输出缓冲/回放、退出标记、独立窗口交还。
    subscribeTerminalEvents({
        appEvents,
        getTerminalMod: () => terminalMod,
        getTerminalUI: () => terminalUI,
        getAiPanel: () => aiPanel,
        logFrontend: (level: any, msg: any) => logFrontend(level, msg),
        getWindowName: () => wailsWindowName,
        toggleTerminalPanel: (open?: boolean) => toggleTerminalPanel(open as any),
    });
    appEvents.onWindowOrBroadcast('cmd-out', (payload: any) => {
        const h = cmdOutHandlers.get(payload.id);
        if (h) h(payload.stream, payload.data);
    });
    appEvents.onWindowOrBroadcast('cmd-exit', (payload: any) => {
        const h = cmdExitHandlers.get(payload.id);
        if (h) {
            cmdExitHandlers.delete(payload.id);
            h(Number(payload.code));
        }
    });
}

document.querySelectorAll('.about-link').forEach((a: any) => {
    a.addEventListener('click', (e: any) => {
        e.preventDefault();
        const url = a.dataset.url;
        if (!url) return;
        if (rt && rt.BrowserOpenURL) rt.BrowserOpenURL(url);
        else window.open(url, '_blank', 'noopener');
    });
});

els.tabsHost.addEventListener('wheel', (e: any) => {
    const strip = e.target && e.target.closest ? e.target.closest('.etabs') : null;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!delta) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? strip.clientWidth : 1;
    e.preventDefault();
    strip.scrollLeft += delta * unit;
}, {passive: false});

// Ctrl+Z 捕获拦截（ace 空栈静默回退）：MB6 拆到 editor/undo-guard.ts，此处安装一次。
installUndoGuard({
    isPlainTextUndoTarget, handleExplorerUndoKey, revertDocToSaved, isDocReadOnly,
    get currentMode() { return docSvc.currentMode; },
    get editor() { return docSvc.editor; },
    get file() { return docSvc.file; },
    get settings() { return settings; },
});

els.wsProject.addEventListener('click', (e: any) => {
    e.stopPropagation();
    showProjectMenu(els.wsProject);
});
els.wsBranch.addEventListener('click', (e: any) => {
    e.stopPropagation();
    showBranchMenu(els.wsBranch);
});
if (els.wsMode) {
    els.wsMode.addEventListener('click', (e: any) => {
        e.stopPropagation();
        showWindowModeMenu(els.wsMode);
    });
    // 初始渲染：启动时 __harnessWindow 由 bridge-ui 按 --harness 置位（那一步早于这里）
    renderWindowMode();
}

const cursorThemes = createCursorThemes({
    get backend() { return backend; },
});
const {setDragCursor} = cursorThemes;

const terminalMod = createTerminalUI({
    get renderAppPagesNav() { return renderAppPagesNav; },
    get renderDatabaseNav() { return dbUi.renderSidebar; },
    get renderMavenTree() { return mavenUi ? mavenUi.renderTree : null; },
    get showGitFileHistory() { return showGitFileHistory; },
    get touchRunProfileRecency() { return touchRunProfileRecency; },
    get openDocDirtyByPath() { return openDocDirtyByPath; },
    get samePathValue() { return samePathValue; },
    get gitRollbackPaths() { return gitRollbackPaths; },
    get gitGroupCollapsed() { return gitGroupCollapsed; },
    get gitUncheckedFiles() { return gitUncheckedFiles; },
    get showGitRecentLog() { return showGitRecentLog; },
    get nextCmdSeq() { return nextCmdSeq; },
    get activityLog() { return activityLog; },
    get applySettings() { return applySettings; },
    get backend() { return backend; },
    get closeTopDialog() { return closeTopDialog; },
    get copyText(): any { return copyText; },
    get ctxMenu() { return ctxMenu; },
    get currentMode() { return docSvc.currentMode; },
    get dirty() { return docSvc.dirty; },
    get editor() { return docSvc.editor; },
    get effectiveToolEnv() { return effectiveToolEnv; },
    get els() { return els; },
    get elsDialogs() { return elsDialogs; },
    get file() { return docSvc.file; },
    get findDocByPath() { return findDocByPath; },
    get flash() { return flash; },
    get gitStateCache() { return gitStateCache; },
    get openAIPanelWithDraft() { return openAIPanelWithDraft; },
    get openBrowserTab() { return openBrowserTab; },
    get openConfirmDialog() { return openConfirmDialog; },
    get openDialogEl() { return openDialogEl; },
    get openNameDialog() { return openNameDialog; },
    get openPathsHere() { return openPathsHere; },
    get openVirtualDoc() { return openVirtualDoc; },
    get refreshGitStatus() { return refreshGitStatus; },
    get rt() { return rt; },
    get saveDoc() { return saveDoc; },
    get selectLineInDoc() { return selectLineInDoc; },
    get setDragCursor() { return setDragCursor; },
    get settings() { return settings; },
    get showGitDiff() { return showGitDiff; },
    get structurePanel() { return structurePanel; },
    get textArea() { return textArea; },
    get toolEnvFor() { return toolEnvFor; },
    get workspaceFolder() { return currentRoot(); },
});
const {
    applyDockView,
    renderGitPanel,
    cmdExitHandlers,
    cmdOutHandlers,
    currentSidebarView,
    fitActiveTerm,
    runArgsText,
    runController,
    switchSidebarView,
    syncTerminalTheme,
    termCwd,
    terminalHostApi,
    terminalUI,
    toggleDockView,
    toggleSidebarView,
    toggleTerminalPanel,
    getDockView,
    setDockView,
    nextCmdSeq,
    nextMockBgSeq,
    nextMockSchedSeq,
    startRunProject,
} = terminalMod;
// —— 启动初始化：必须在 terminalMod 解构之后（applySettings 经 deps 触达
//    terminal-ui 导出），也必须在 bridgeUI 工厂之前（保持原始执行顺序）——
applySettings();
installTooltip();
// 气泡动作链接分发（data-tip-actions，见 core/tooltip.js）：未知动作忽略。
// ai:context-slim → 设置 → AI 助手，定位「上下文实时瘦身」开关
setTooltipActionHandler((action: any) => {
    if (action === 'ai:context-slim') openSettingsAtRow('ai', document.getElementById('ai-opt-context-slim'));
});
initContextMenus();
initExplorer();
initStructurePanel();
initActivityBar();

const bridgeUI = createBridgeUI({
    // 应用页面标签页按工作区开多份（认知索引 / 补丁库）要用到当前根（getter：根会随会话切换变化）。
    // 「是否多工作区」不再单独注入：bridge 域直接用 core/root-scope 的唯一实现。
    get currentRoot() { return currentRoot; },
    // 编排看板：独立标签页与应用页面共用同一个挂载器（域实例惰性创建）
    get orchestrationMount() {
        return (root: any, workspace: any, options: any) => ensureOrchestrationHost().mountBoard(root, workspace, options && options.selected);
    },
    // 标题栏窗口模式 chip：bridge-ui 置位 __harnessWindow 之后回调一次（顶层那次早于置位）
    get renderWindowMode() { return renderWindowMode; },
    // 启动恢复 / 模式切换后：把文件树跟到当前会话（切换回调只覆盖「换会话」，测不到这条）
    get followActiveSession() { return followActiveSession; },
    // 启动时恢复上次的窗口模式（命令行 --harness 优先，那里会先置位）
    get restoreWindowMode() {
        return () => {
            if (isMultiWorkspace()) return false;
            if (settings.windowMode !== 'multi') return false;
            window.__harnessWindow = true;
            return true;
        };
    },
    // 窗口**绑定**的工作区（多工作区恒空）：会话归属判据一类「本窗口绑了哪个目录」要用它。
    get boundWorkspaceFolder() { return () => wsSvc.folder || ''; },
    // 应用页面标签页：pageId → mount(root)，各页内容渲染仍归原域
    get appPageMounters() { return appPageMounters; },
    get pluginPageMountOf() { return pluginHostWiring.pluginPageMountOf; },
    // 数据库虚拟标签页（数据表 / 查询控制台 / Redis 键查看器）：doc → db 域视图根元素（bridge 挂载 pane 与卸载契约）
    get dbTabMounter() {
        return (doc: any) => {
            const depsObj = {
                get backend() { return backend; },
                get flash() { return flash; },
                get settings() { return settings; },
                get logActivity() { return activityLog.log; },
                get ctxMenu() { return ctxMenu; },
                get copyText() { return copyText; },
                get openConfirmDialog() { return openConfirmDialog; },
                get overlayStack() { return overlayStack; },
                get onRedisKeyDeleted() { return () => { if (dbSidebarRenderHook) dbSidebarRenderHook(); }; },
            };
            if (doc.dbRedisKeySpec) return createDbRedisKeyTabView(depsObj, doc);
            return doc.dbTableSpec ? createDbTableTabView(depsObj, doc) : createDbConsoleTabView(depsObj, doc);
        };
    },
    // 应用页面标签页里的原生 select 用设置页同款浮层增强，去掉浏览器原生外观
    get enhanceSetSelects() { return settingsUI.enhanceSetSelects; },
    // 便签终端条目：run 事件订阅（mock/winctl 场景也走这里）与输出清洗（ai 域纯函数经组合根注入）
    get rt() { return rt; },
    get normalizeTermText() { return normalizeTermText; },
    setSyncedOpenMode,
    get activateDoc() { return activateDoc; },
    get activityLog() { return activityLog; },
    get addDocToFocusedGroup() { return addDocToFocusedGroup; },
    get aiPanel() { return aiPanel; },
    // 群聊域惰性引用：运行时 / 面板群聊视图 / 成员详情视图（创建期 TDZ 规避）
    get aiGroupRuntime() { return () => aiGroupRuntime; },
    get aiGroupView() { return () => aiGroupView; },
    // 成员详情视图（bridge-group-member-view）：同款惰性 getter
    get aiGroupMemberView() { return () => aiGroupMemberView; },
    get getAIConfig() { return () => (aiPanel && aiPanel.aiGroupApi ? aiPanel.aiGroupApi.getConfig() : null); },
    get applySettings() { return applySettings; },
    get autoCheckUpdateOnStart() { return autoCheckUpdateOnStart; },
    // 插件更新提示：启动时 24h 一次检查市场（bridge-ui 在启动编排末尾延迟调用）
    get autoCheckPluginUpdatesOnStart() { return autoCheckPluginUpdatesOnStart; },
    // 个人浏览器标签保存与启动恢复（shell/browser-tab-restore.js）：openBrowserTab 建个人标签
    // 时通知、启动编排末尾调 restoreOnStartup
    get browserTabRestore() { return browserTabRestore; },
    get backend() { return backend; },
    get closeDocNow() { return closeDocNow; },
    // 快捷便签面板（bridge-memo-view）需要的跨界依赖：右键菜单、贴图压缩、md 渲染、pending 翻转刷关窗脏标记
    get ctxMenu() { return ctxMenu; },
    get prepareImagePayload() { return prepareImagePayload; },
    get renderMarkdownHtml() { return renderMarkdownHtml; },
    get openConfirmDialog() { return openConfirmDialog; },
    get onPendingChange() { return memoPendingChanged; },
    get consoleWindowMode() { return consoleWindowMode; },
    get terminalWindowMode() { return terminalWindowMode; },
    get aiFloatWindowMode() { return aiFloatWindowMode; },
    get auxWindowKind() { return auxWindowKind; },
    get startMemoWindowMode() { return auxWindowModes.startMemoWindowMode; },
    get startMonitorWindowMode() { return auxWindowModes.startMonitorWindowMode; },
    get startDiffWindowMode() { return auxWindowModes.startDiffWindowMode; },
    get startLightWindowMode() { return auxWindowModes.startLightWindowMode; },
    get startPreviewWindowMode() { return auxWindowModes.startPreviewWindowMode; },
    // 便签面板顶栏「弹出」：把当前作用域弹成置顶便签窗（便签窗自身不传这个键，不显示按钮）
    get popOutMemo() {
        return (scope: any, workspace: any) => {
            backend.PopOutMemo(scope, workspace).catch((e: any) => flash('弹出便签窗失败：' + ((e && e.message) || e), true));
        };
    },
    get notifyFailure() { return (...args: any[]) => (failureNotifier.notifyFailure as any)(...args); },
    get copyText() { return copyText; },
    get createDoc() { return createDoc; },
    get currentSidebarView() { return currentSidebarView; },
    get dirty() { return docSvc.dirty; },
    get docs() { return docSvc.docs; },
    get editor() { return docSvc.editor; },
    get els() { return els; },
    get file() { return docSvc.file; },
    get flash() { return flash; },
    get hasWails() { return hasWails; },
    get initAIPanel() { return initAIPanel; },
    get initCodeFoldHover() { return initCodeFoldHover; },
    get logFrontend() { return logFrontend; },
    get mockScenario() { return mockScenario; },
    get openPaths() { return openPaths; },
    get openSettings() { return openSettings; },
    get openTargets() { return openTargets; },
    get readSession() { return readSession; },
    get readWorkspaceSession() { return readWorkspaceSession; },
    get refreshDeveloperMode() { return refreshDeveloperMode; },
    get refreshLogPath() { return refreshLogPath; },
    get renderGitPanel() { return renderGitPanel; },
    get renderTabs() { return renderTabs; },
    get renderWorkspaceCrumbs() { return renderWorkspaceCrumbs; },
    get restoreSession() { return restoreSession; },
    get scheduleGitGutter() { return scheduleGitGutter; },
    get sessionPathKey() { return sessionPathKey; },
    get settings() { return settings; },
    get startConsoleWindowMode() { return startConsoleWindowMode; },
    get startTerminalWindowMode() { return startTerminalWindowMode; },
    get switchSidebarView() { return switchSidebarView; },
    get syncBrowserTab() { return syncBrowserTab; },
    get updateBrowserTitle() { return updateBrowserTitle; },
    get workspaceFolder() { return currentRoot(); },
});
const {
    createAgentView,
    createAgentTeamView,
    createSideChatView,
    createComposerExpandView,
    createDesktopOpsView,
    createGroupMemberView,
    openGroupMemberTab,
    createOrchestrationView,
    openOrchestrationTab,
    createBgTermView,
    createAppPageView,
    openAppPageTab,
    gitGroupCollapsed,
    gitRootDir,
    gitStateCache,
    gitUncheckedFiles,
    notifyAIGitEntry,
    openAgentTab,
    openAgentTeamTab,
    openDesktopOpsTab,
    openModelPreviewTab,
    openSideChatTab,
    openComposerExpandTab,
    openBgTermTab,
    openBrowserTab,
    materializeBrowserTab,
    openVirtualDoc,
    refreshGitStatus,
    showGitDiff,
    showGitFileHistory,
    showGitRecentLog,
    gitRollbackPaths,
    openMemoTab,
    createMemoView,
    memoApi,
    memoOnWorkspaceEvent,
    memoOnWindowFocus,
    memoOnResourceEvent,
    memoWorkspaceChanged,
    createDatabaseTabView,
    openDbTableTab,
    openDbConsoleTab,
    openDbRedisKeyTab,
} = bridgeUI;
// 成员详情标签页出口回填（aiGroupView 的 openMemberTab 闭包在创建期引用本 hook，避免 TDZ）
openGroupMemberTabHook = openGroupMemberTab;

// ---- mode=background：不占标签页的会话浏览器实例 ----
// 只创建 Go 侧常驻实例（离屏渲染），不建 doc、不进标签栏；会话 browserTabId 指向它，
// 终端胶囊据此显示；用户点胶囊行再 materializeBrowserTab 把它挂成可见标签页。
let backgroundBrowserSeq = 0;
// 无标签后台实例的归属（instance id → session id）：用于会话改绑 / 关闭时回收，
// 否则一个会话先后建多个 mode=background 实例会留下看不见的孤儿实例。
const backgroundBrowserSessions = new Map<string, string>();
function releaseBackgroundBrowserForSession(sessionId: any) {
    const sid = String(sessionId || '');
    if (!sid) return Promise.resolve();
    const targets: string[] = [];
    for (const [id, owner] of backgroundBrowserSessions) {
        if (owner === sid) targets.push(id);
    }
    for (const id of targets) {
        backgroundBrowserSessions.delete(id);
        // 忽略原因：实例可能已被用户关闭 / 内核错误隔离，回收失败不影响新绑定
        if (backend.BrowserClose) Promise.resolve(backend.BrowserClose(id)).catch(() => {});
    }
    return Promise.resolve();
}
function openBackgroundBrowserTab(url: any, profileKey: any) {
    if (!backend.BrowserOpen) {
        flash('当前环境不支持内嵌浏览器', true);
        throw new Error('当前环境不支持内嵌浏览器');
    }
    backgroundBrowserSeq += 1;
    const id = 'browser-bg-' + Date.now().toString(36) + '-' + backgroundBrowserSeq;
    const target = String(url || '').trim() || 'about:blank';
    const profile = String(profileKey || '').trim() || ('tab-' + id);
    const sessionMatch = /^sess-(.+)$/.exec(profile);
    if (sessionMatch) backgroundBrowserSessions.set(id, sessionMatch[1]);
    const promise = backend.BrowserOpen(id, target, profile).then((info: any) => ({
        id,
        url: (info && info.url) || target,
        title: (info && info.title) || '',
        name: (info && info.title) || (target !== 'about:blank' ? target : '后台浏览器'),
    })).catch((e: any) => {
        backgroundBrowserSessions.delete(id);
        flash('后台浏览器打开失败：' + ((e && e.message) || e), true);
        throw e;
    });
    promise.catch(() => {});
    return {id, name: target, browserUrl: target, browserOpenPromise: promise};
}

// 用户关闭「AI 会话自建的浏览器标签页」= 退回后台：实例离屏保留 + 重新登记后台归属，
// 会话 browserTabId 不动，AI 下一次 browser_* 继续在同一个实例上操作。
// 同步返回 true = 已接管收尾（closeDocNow 不再 BrowserClose）；实例探活失败时按真关收尾。
function stowAIBrowserTab(doc: any): boolean {
    const id = String((doc && doc.id) || '').trim();
    const sid = String((doc && doc.aiSessionId) || '').trim();
    if (!id || !sid) return false;
    backgroundBrowserSessions.set(id, sid);
    // 停靠带 doc 的固定视口（与 editor-browser-tab 的 browserStowViewport 同口径）：
    // 只发 0x0 会让固定视口标签页的 media query 跟物理尺寸漂
    const vp = doc && doc.browserViewport;
    const fixed = !!(vp && vp.mode === 'fixed' && vp.width > 0 && vp.height > 0);
    const stow = () => (backend.BrowserStow
        // 忽略原因：停靠失败不影响关闭成功（实例仍在，下次激活标签会重新挂载）
        ? Promise.resolve(backend.BrowserStow(id, fixed ? Math.round(vp.width) : 0, fixed ? Math.round(vp.height) : 0)).catch(() => undefined)
        : Promise.resolve());
    // 实例可能已不存在（打开失败回滚 / 内核错误隔离）：先探活，不在就照原样真关并撤登记
    const probe = backend.BrowserState ? Promise.resolve(backend.BrowserState(id)).catch(() => null) : Promise.resolve(null);
    Promise.resolve(probe).then((st: any) => {
        if (st && st.id) return stow();
        backgroundBrowserSessions.delete(id);
        // 忽略原因：实例本就不在，关闭失败不影响用户关标签
        if (backend.BrowserClose) return Promise.resolve(backend.BrowserClose(id)).catch(() => {});
        return undefined;
    });
    return true;
}

// 终端胶囊点击：有 doc 就切过去；没有（mode=background 创建的无标签实例）就把它挂成标签页。
function showBrowserTab(tabId: any, info: any = undefined) {
    const id = String(tabId || '').trim();
    if (!id) return null;
    const existing = docSvc.docs.find((d: any) => d.browser && d.id === id);
    if (existing) {
        activateDoc(existing);
        if (editorGroupsMod && typeof editorGroupsMod.revealTabById === 'function') editorGroupsMod.revealTabById(id);
        return existing;
    }
    const doc = materializeBrowserTab(id, info);
    // 会话归属兜底：HUD 传来的 info 可能没有会话 id（浮窗 / 会话刚切走），用后台实例登记补上，
    // 否则关闭该标签页时 stowAIBrowserTab 拿不到归属、后台登记也回填不了
    if (doc && !doc.aiSessionId) {
        const owner = backgroundBrowserSessions.get(id);
        if (owner) doc.aiSessionId = owner;
    }
    // 挂成标签页后不再是无标签实例，后续会话改绑时不能把它当孤儿关掉
    backgroundBrowserSessions.delete(id);
    return doc;
}

// 终端胶囊关闭：有 doc 走统一关闭（AI 会话实例按归属退回后台，其余含 browser tabUnmount 的
// BrowserClose）；无 doc 的后台实例直接调 Go 绑定关闭。会话绑定按返回值决定是否清。
async function closeBrowserTabById(tabId: any) {
    const id = String(tabId || '').trim();
    if (!id) return {closed: false, stowed: false};
    const doc = docSvc.docs.find((d: any) => d.browser && d.id === id);
    if (doc) {
        // 关闭语义由 closeDocNow 内按 doc 归属判定（这里只回报结果，判据保持单一来源）
        const stowed = shouldStowBrowserDocOnClose(doc);
        closeDocNow(doc, false);
        return {closed: true, stowed};
    }
    backgroundBrowserSessions.delete(id);
    if (backend.BrowserClose) await backend.BrowserClose(id);
    return {closed: true, stowed: false};
}

// 数据库虚拟标签页入口（editor-groups 的 deps getter 指到 bridge 的挂载函数；
// db 域工厂的分派在 bridgeUI 的 dbTabMounter 内）
configureDbSessions({
    get backend() { return backend; },
});

// 数据库（侧栏「数据库」面板 = 会话树 + 内容区表/控制台标签页）：internal/dbclient 引擎
// （SQLite / MySQL / 受控写入），方案 docs/unfinished-plans/db-connection-tools.md；
// 工作区清单存 settings.dbWorkspaceDatabases，总开关 settings.dbToolsEnabled 默认关。
const dbUi = createDbUi({
    get backend() { return backend; },
    get flash() { return flash; },
    get settings() { return settings; },
    get persistSettingsLight() { return persistSettingsLight; },
    get logActivity() { return activityLog.log; },
    get workspaceFolder() { return currentRoot(); },
    get ctxMenu() { return ctxMenu; },
    get openConfirmDialog() { return openConfirmDialog; },
    get openDbTableTab(): any { return openDbTableTab; },
    get openDbConsoleTab(): any { return openDbConsoleTab; },
    get openDbRedisKeyTab(): any { return openDbRedisKeyTab; },
    get copyText(): any { return copyText; },
    get openSettings() { return openSettings; },
});
dbSidebarRenderHook = () => dbUi.renderSidebar();

// Maven 工具窗口（maven-panel.js）：触发判定（工作区 pom + 本机 mvn 惰性扫描）→ ab-maven 显隐；
// 树渲染 / goal 弹窗 / 执行开关都在面板内，执行走运行通道 runCommand（有完整门禁）。
mavenSidebarRenderHook = () => { if (mavenUi) mavenUi.renderTree(); };
mavenUi = createMavenPanel({
    get backend() { return backend; },
    get settings() { return settings; },
    get persistSettingsLight() { return persistSettingsLight; },
    get ensureToolchainForRun() { return terminalMod.ensureToolchainForRun; },
    get runCommand() { return terminalMod.runController.runCommand; },
    get flash() { return flash; },
    get workspaceFolder() { return currentRoot(); },
    get currentSidebarView() { return terminalMod.currentSidebarView; },
    get exitMavenView() { return () => { if (terminalMod.currentSidebarView() === 'maven') terminalMod.switchSidebarView('files'); }; },
    get openPath() { return openPath; },
    get copyText() { return copyText; },
    get abButton() { return els.abMaven; },
    get treeEl() { return els.mavenTree; },
    get flagsEl() { return els.mavenFlags; },
    get refreshBtn() { return els.mavenRefresh; },
    get goalBtn() { return els.mavenGoal; },
});
mavenUi.mount();

// app_control 数据库动作（db_list/save/delete/test_connection）：AI 代配数据库连接，
// 审批卡与工作区清单语义见 db-app-actions.js（密码 DPAPI 落库后不回传对话）
const dbAppActions = createDbAppActions({
    get backend() { return backend; },
    get settings() { return settings; },
    get persistSettingsLight() { return persistSettingsLight; },
    get workspaceFolder() { return currentRoot(); },
});

// 动作执行注册表（tool-action-registry P2）：薄分发动作查表直达，case 热区停止生长。
// 新动作默认落域模块 bundle 后并入此处数组；switch case 仅用于存量动作。
// 原 switch 尾部两组薄分发（生命周期 8 标签 → lifecycleHooksCtl、数据库 4 标签 → dbAppActions）
// 迁出于此；bundle 签名统一 (p, actx)，actx 含 scope / callerSessionId / requestActionApproval。
const appActionRegistry = createAIToolRegistry([
    forwardEntries(
        ['get_lifecycle_hooks', 'add_lifecycle_hook', 'update_lifecycle_hook', 'remove_lifecycle_hook',
            'get_pre_commands', 'add_pre_command', 'update_pre_command', 'remove_pre_command'],
        (action: any, p: any, actx: any) => lifecycleHooksCtl.handleAppAction(action, p, actx.requestActionApproval),
    ),
    forwardEntries(
        ['db_list_connections', 'db_save_connection', 'db_delete_connection', 'db_test_connection'],
        (action: any, p: any, actx: any) => dbAppActions(action, p, actx.requestActionApproval),
    ),
    // deps 一律传**函数**（不是 getter 属性）：bundle 内部写 `deps.aiPanel()`，传 getter
    // 会让 deps.aiPanel 直接是面板对象，「对象当函数调」→ TypeError（见 app-action-context.js 文件头踩坑）。
    // AI 账号分组管理（自动轮换域，与群聊分组无关）：bundle 工厂落 ai/config 域模块
    createAccountGroupAppActions({aiPanel: () => aiPanel}),
    // AI 会话管理四动作（tool-action-registry P3 批2）：bundle 工厂落 ai/session 域模块
    createSessionAppActions({aiPanel: () => aiPanel}),
    // 应用状态只读快照五动作（tool-action-registry P3 批3）：bundle 落 shell/app-action-context.js
    createAppStateActions({
        aiPanel: () => aiPanel,
        backend: () => backend,
        explorer: () => currentExplorer(),
        settings: () => settings,
        gitStateCache: () => gitStateCache,
        file: () => docSvc.file,
        terminalUI: () => terminalUI,
        currentSidebarView: () => currentSidebarView(),
    }),
    // 只读快照五动作（MB7a）：bundle 落 shell/app-action-read.ts
    createAppReadActions({
        aiPanel: () => aiPanel, backend: () => backend, docs: () => docSvc.docs, file: () => docSvc.file,
        settings: () => settings, workspaceFolder: () => wsSvc.folder, closedTabs: () => docSvc.closedTabs,
        editorGroupsMod: () => editorGroupsMod, terminalUI: () => terminalUI,
        currentSidebarView: () => currentSidebarView(), getDockView: () => getDockView(),
        rtFullscreen: () => rtFullscreen, CODE_STYLE_AUTO, APP_SETTING_RULES,
        appActionDocInfo, appActionDocCaret, appActionResolveDoc, appActionDocText,
        isDocReadOnly, isTabReadOnlyLocked, isTabReadOnlyFixed,
    }),
    // 文件/标签十一动作（MB7b）：bundle 落 shell/app-action-tabs.ts
    createAppTabActions({
        openPathsHere, findDocByPath, appActionDocInfo, openFolderWorkspace, appActionResolveDoc,
        activateTabRefOf, activateTabMissingText, activateDoc, closeDocsWithConfirm, requestCloseDoc,
        reopenClosedTab, groupOfDoc, moveTabInGroup, groupDocs, appActionWorkspacePath,
        workspaceFolder: () => wsSvc.folder, docs: () => docSvc.docs, file: () => docSvc.file,
        currentRoot: () => currentRoot(), editorGroupsMod: () => editorGroupsMod,
    }),
    // 视图/导航/书签十一动作（MB7c）：bundle 落 shell/app-action-view.ts
    createAppViewActions({
        switchMode, appActionDocInfo, selectLineInDoc, toggleSidebarView, currentSidebarView,
        switchSidebarView, applySettings, toggleDockView, getDockView, setDockView, applyDockView,
        toggleTerminalPanel, bookmarkActions: () => bookmarkActions,
        file: () => docSvc.file, editor: () => docSvc.editor, settings: () => settings,
        terminalUI: () => terminalUI, currentMode: () => docSvc.currentMode,
        setShowSidebar: (v: any) => { settings.showSidebar = v; },
    }),
    // 浏览器标签 + 快捷便签八动作（MB7d）：bundle 落 shell/app-action-browser-memo.ts
    createAppBrowserMemoActions({
        openBrowserTab, appActionFindBrowserDoc, buildActionApprovalSpec,
        memoListResultOf, memoListFilterOf, closeDocNow,
        memoApi: () => memoApi, docs: () => docSvc.docs,
        // AI 直接经 app_control 建标签时与 browser_* 共用「首次创建是否切前台」判定
        shouldAutoShowBrowser: (sessionId: any) => browserShouldAutoShow(sessionId),
        openBackgroundBrowser: (url: any, profileKey: any) => openBackgroundBrowserTab(url, profileKey),
        // 会话改绑新标签 / 接管新标签前，先回收同会话的无标签后台实例（避免看不见的孤儿）
        releaseBackgroundBrowser: (sessionId: any) => releaseBackgroundBrowserForSession(sessionId),
        // 接管标签时写【AI】胶囊的会话标题快照（面板列表是唯一真源；面板未建 / 会话已删返回空串）
        sessionTitleOf: (id: any) => {
            try {
                const list = aiPanel && aiPanel.bridgeListSessions ? aiPanel.bridgeListSessions() : [];
                const hit = Array.isArray(list) ? list.find((s: any) => s && String(s.id) === String(id)) : null;
                return hit ? String(hit.title || '') : '';
            } catch (e) { return ''; }
        },
    }),
    // 面板/主题/设置十一动作（MB7e）：bundle 落 shell/app-action-settings.ts
    createAppSettingsActions({
        buildSettingsTree, settingsRowSnapshot, coerceSettingsValue, describeSettingsValue,
        describeSettingsInput, applySettingsValue, findSettingsRow, openSettingsAtRow, openSettings,
        setIconTheme, setTheme, toggleFullscreen, toggleAlwaysOnTop, openAppPageTab, assertAppPageId,
        applySettings,
        aiPanel: () => aiPanel, settings: () => settings, rtFullscreen: () => rtFullscreen,
        // 宿主写入口：模块不得直接改 settings（deps 面判据「零写宿主状态」），只经 setter。
        setSetting: (key: any, value: any) => { settings[key] = value; },
    }),
    // 会话统计 + 活动/补丁九动作（MB7f）：bundle 落 shell/app-action-session-activity.ts
    createAppSessionActivityActions({
        appActionResolveDoc, refreshPatchView, patchViewContext, patchViewSnapshot,
        setPatchTargetRoot, repreviewPatchView,
        backend: () => backend,
    }),
    // 插件 + 智能体/群聊七动作（MB7g）：bundle 落 shell/app-action-plugin-agent.ts
    createAppPluginAgentActions({
        appActionInstallUrlFromName, isOfficialPluginSource, pluginInstallRoute, pluginUninstallRoute,
        loadPlugins, activityLog, buildActionApprovalSpec, appActionAgentSnapshot, appActionAIConfig,
        resolveModelByKeyword, listModelOptions, agentsUpsert, aiNowId, buildGroupDraft,
        appActionGroupBrief, appActionResolveGroup,
        backend: () => backend, aiPanel: () => aiPanel, aiGroupRuntime: () => aiGroupRuntime, docs: () => docSvc.docs,
    }),
    // 杂项输入/截图七动作（MB7h）：bundle 落 shell/app-action-misc.ts
    createAppMiscActions({
        flash, currentRoot: () => currentRoot(), appActionWorkspacePath, toggleSidebar, switchSidebarView,
        appActionEditableTarget, comboSpecFromText, appActionDispatchKey, appActionDispatchClick,
        appActionDescribeNode, APP_SCREENSHOT_AREAS,
        explorer: () => currentExplorer(), file: () => docSvc.file, settings: () => settings, backend: () => backend,
    }),
]);

// 绑定便签真钩子（顶部早期 let 间接层的落点）：启动期事件先到也只摸到 null，不摸未初始化的 const
memoFocusHook = () => { if (memoOnWindowFocus) memoOnWindowFocus(); };
memoJumpHook = (locator: any) => { if (memoApi && memoApi.jumpToLocator) memoApi.jumpToLocator(locator); };
memoWorkspaceEventHook = (payload: any) => { if (memoOnWorkspaceEvent) memoOnWorkspaceEvent(payload); };
memoResourceEventHook = (payload: any) => { if (memoOnResourceEvent) memoOnResourceEvent(payload); };
// 忽略原因：关窗冲刷便签尽力而为，失败不阻断关窗流程
memoFlushHook = () => { if (memoApi && memoApi.flushAll) memoApi.flushAll().catch(() => {}); };

// 便签 pending 翻转回调（bridge-memo-view 经 deps 注入取用）：记下标志位并刷新应用关窗脏标记，
// 让 Go 侧 beforeClose 在防抖窗口内也走 confirm-close 流程而不是静默关窗。
function memoPendingChanged() {
    memoPendingFlag = !!memoApi.hasPending();
    updateBackendDirty();
}

// 编排常驻订阅放到组合根末尾：冷启动恢复可能在 AI 面板未打开时派发，但此时各域常量必须已就绪。
ensureOrchestrationHost().subscribe(appEvents, () => currentRoot());

// 首次启动：AppData/onboarding.json 不存在或 done=false 就弹（判定在后端，前端只读）。
try {
    const obState = backend && typeof (backend as any).GetOnboarding === 'function'
        ? await (backend as any).GetOnboarding()
        : null;
    // 版本升级会让 done 变假，但 mode 会被带出来——重走时上次选的模式预选着。
    if (!obState || !obState.done) onboardingView.open(obState && obState.mode);
} catch (e) {
    // 读不到 = 当作没走过。宁可见一次引导，也别让首次用户对着空白发愣。
    onboardingView.open();
}
