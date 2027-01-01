import {createEditorCollapse} from './editor/engine/editor-collapse.ts';
import {createMemoPluginConverters} from './plugin/host/memo-plugin-converters.ts';
import {createAiPanelHost} from './shell/ai-panel-host.ts';
import {createAppPagesHost, createAppPageMounters} from './shell/app-pages-host.ts';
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
import {installWindowCloseHandlers, installWindowShutdown} from './shell/windows/window-close.ts';
import {settleSettingsForClose, settingsCloseFailureHint, attachSettingsCloseLedgerReporter} from './core/settings/close-settlement.ts';
import {installSettingsSaveReview, createInertFreeze} from './settings/runtime/settings-save-review.ts';
import {createWindowLifetime} from './shell/windows/window-lifetime.ts';
import {installWindowCommands, installWorkspaceEvents} from './shell/windows/window-events.ts';
import {captureShareHandlers} from './shell/windows/capture-share.ts';
import {createQuickSwitchEntries} from './shell/palette/quick-switch-entries.ts';
import {els} from './shell/windows/dom-refs.ts';
import {APP_SETTING_RULES} from './core/setting-rules.ts';
import './core/range-fill.ts'; // 滑杆自绘的填充比例同步（--slider-fill，见 core/range-fill.ts 头注）
// 全局样式按原 style.css 的行序拆成 8 个文件（2026-12 P4）。
// **顺序不能改**：CSS 靠后出现的同名规则优先级更高，顺序一变层叠就会变。
// 生产环境仍是单个 bundle（Vite 打包），拆分只影响源码定位，不影响运行时。
import './styles/base.css';         // @font-face + :root 变量（必须最先）
import './styles/tokens.css';       // L0 几何令牌（主题无关，紧跟 base 之后）
// 公共组件基础样式：主窗口与每个独立窗口共用的同一份（按钮 / 表单控件 / 下拉 /
// 弹窗 / 菜单与提示 / 状态原子）。业务 CSS 只保留自身特有的布局与视觉差异。
import './styles/components/buttons.css';   // 按钮族
import './styles/components/inputs.css';    // 输入与表单控件族
import './styles/components/select.css';    // 自绘下拉族
import './styles/components/dialogs.css';   // 模态对话框族
import './styles/components/overlays.css';  // 操作菜单与提示浮层族
import './styles/components/feedback.css';  // 进度条 / 空状态 / 徽标
import {openDlmapStudio} from './bridge/views/bridge-dlmap-studio.ts';
import './styles/app.css';          // 主应用布局
import './styles/ai.css';           // AI 助手面板全族
import './styles/terminal.css';     // 终端独立窗口
import './styles/writing.css';      // 写作模式
import './styles/settings/common.css'; // 设置页共用业务样式（模型账号 / 权限页 / 每日目标输入）
import './styles/settings/ai-unified-editor.css'; // 模型账号编辑器「大一统」动态弹层
import './styles/settings.css';     // 设置页 + 表单控件 + 应用页面
import './styles/onboarding.css';    // 首次启动向导 + 首屏示意图
import './styles/overlay.css';      // 浮层动画 + AI 群聊 + 辅助独立窗
import './shell/workspace/workspace-profile-dialog.css';
import './shell/workspace/workspace-repo-ownership.css';
import './explorer/workspace/workspace-member-tree.css';
import './styles/ai/summary.css';   // AI 摘要面板（排在 settings.css 之后、theme-light.css 之前）
import './styles/ai/privacy.css';   // AI 隐私模式提醒条 / 气泡脱敏提示 / 对照浮层
import './styles/theme-light.css';  // 浅色主题覆盖（必须最后）
import './reading.css';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import {detectFormat, formats, isSupportedFile, pluginFormats} from './core/formats.ts';
import {allFormatDefs, defaultFormatSettings, createDefaultSettings} from './core/format-settings.ts';
import {installTooltip, setTooltipActionHandler} from './core/ui/tooltip.ts';
import {createExplorer} from './explorer/explorer.ts';
import {createWorkspaceFilePreview} from './shell/workspace/workspace-file-preview.ts';
import {invalidateWorkspaceRepoOwnership} from './shell/workspace/workspace-repo-ownership.ts';
import {workspaceCandidateFromCanonicalPath, workspaceReferenceAbsolutePath} from './core/workspace/workspace-profile-path.ts';
import type {WorkspaceReference} from './core/workspace/workspace-profile-path.ts';
import {memberTabName} from './core/workspace/workspace-member-fs.ts';
import {createWorkspaceMemberUiOps} from './explorer/workspace/workspace-member-ops.ts';
import {browseWorkspaceFolder, observeWorkspaceProfiles, workspaceProfileForPath, watchWorkspaceMembers} from './shell/workspace/workspace-profile-view.ts';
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
import {getPluginCommands, getPluginCommandClassifiers, getSemanticReadiness, getPluginHookBus, getPluginLoadErrors, loadPlugins} from './plugin/plugins.ts';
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
import {autoStartRoute, isOfficialPluginSource, pluginInstallRoute, pluginUninstallRoute} from './ai/security/ai-app-approval.ts';
import {buildActionApprovalSpec} from './core/action-approval-spec.ts';
import {
    applySettingsValue, buildSettingsTree, coerceSettingsValue, SCOPE_ROUTED_SETTING_IDS,
    describeSettingsInput, describeSettingsValue, findSettingsRow, settingsRowSnapshot,
} from './settings/runtime/settings-tree.ts';
import {loadAutoStartRow, settleAutoStartRow} from './settings/runtime/autostart-control.ts';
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
import {createSessionBrowserController} from './shell/sessions/session-browser-controller.ts';
import {startBrowserIdleReaper} from './shell/sessions/browser-idle-reaper.ts';
import {createBrowserTabRestore} from './shell/sessions/browser-tab-restore.ts';
import {decideSessionOpen} from './ai/session/ai-session-scope.ts';
import {createAppActions} from './shell/actions/app-actions.ts';
import {installWindowDrop} from './shell/drop/window-drop.ts';
import {createQuickSwitch} from './shell/palette/quick-switch.ts';
import {createSchemaPanel} from './editor/tools/schema-panel.ts';
import {createDiffDialog} from './editor/tools/diff-dialog.ts';
import {createJsonQuery} from './editor/tools/json-query.ts';
import {createGlobalSearch} from './explorer/global-search.ts';
import './explorer/workspace/workspace-search.css';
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
import {createWindowPanes} from './settings/panes/settings-window-panes.ts';
import {createSettingsPanePatches} from './settings/panes/settings-pane-patches.ts';
import {createLifecycleHooks} from './shell/lifecycle-hooks.ts';
import {analyzeDangerousCommand} from './ai/security/ai-command-rules.ts';
// 「计划文件」区块的纯函数（解析 / 分类 / 总量）从这里注入 settings 域：settings 不 import ai 域
import * as planCleanupCore from './ai/core/plan-cleanup.ts';
import {createStorageAutoClean} from './settings/runtime/storage-autoclean.ts';
import {createMenuBar} from './shell/titlebar/menu-bar.ts';
import {installTitlebarWindowControls} from './shell/titlebar/window-controls.ts';
import {applySessionBadge, applyActivityBarOrder, buildMoreMenuItems, installActivityBarBindings, installActivityBarReorder} from './shell/titlebar/activity-bar.ts';
import {normalizeActivityBarOrder} from './core/ui/activity-bar-order.ts';
import {createRunButtonSync} from './shell/titlebar/run-button.ts';
import {createShortcutRouter} from './shell/palette/shortcut-router.ts';
import {createGlobalKeydown} from './shell/global-keydown.ts';
import {subscribeCommandEvents, subscribeTerminalEvents} from './shell/terminal-events.ts';
import {subscribeBrowserEvents} from './shell/browser-events.ts';
import {createBrowserElementPickController} from './editor/views/browser-element-pick-controller.ts';
import {elementAttachmentOf, normalizeElementPayload} from './ai/chat/ai-element-attachment.ts';
import {createWindowAI} from './shell/windows/window-ai.ts';
import {createBookmarkUi} from './editor/bookmarks/bookmark-ui.ts';
import {createWindowModes} from './shell/windows/window-modes.ts';
import {createRootSwitch} from './shell/windows/root-switch.ts';
import {createModeSwitch} from './shell/mode-switch.ts';
import {createTitlebarPopovers} from './shell/titlebar/titlebar-popovers.ts';
import {createSettingsUI} from './settings/settings-ui.ts';
import {uiFonts, editorFonts, cjkFonts} from './settings/controls/settings-fonts.ts';
import {normalizeSettings} from './settings/runtime/settings-normalize.ts';
import {startStandaloneSettings, inSettingsWindow} from './settings/runtime/standalone-host.ts';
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
import {tabKindOf} from './core/tab-kinds.ts';
import {APP_PAGES, appPageGroups, appPageOf, setPluginPageResolver} from './core/app-pages.ts';
import {awaitSettingsDirectoryHidden, presentSettingsDiagnostic, presentSettingsDirectoryPage, waitForOwnerPanel, settingsOwnerRequest, settingsOwnerView} from './settings/runtime/settings-owner-destination.ts';
import {forwardSettingsOwnerReceipt, presentSettingsOwnerAction, invalidateSettingsOwnerAction, settingsOwnerActionBlockedMessage} from './settings/runtime/settings-owner-action.ts';
import {presentSettingsOwnerInlinePage} from './settings/runtime/settings-owner-inline.ts';
import {requestPluginCenterMarket} from './settings/panes/settings-pane-plugins.ts';
import {requestExternalGenConfig, requestExternalVoiceConfig} from './settings/panes/settings-pane-external-tools.ts';
import {overlayStack} from './core/ui/overlay-stack.ts';
import {installDialogDrag} from './core/ui/public.ts';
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

// 对话框头部拖动（从 writing-mode.js 抽出）：事件委托覆盖静态 .dialog 族与动态创建的 AI 弹窗，
// 拖动范围按当前窗口可视区夹紧（设置窗等加载 main.ts 的窗口同样生效）。
installDialogDrag(window);

window.addEventListener('error', (e) => {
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
const settingsEntry = inSettingsWindow();

const mockScenario = new URLSearchParams(location.search);

let backend: any;
let rt: any = null;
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
const windowLifetime = createWindowLifetime(window, appEvents);
// 本窗设置结算账本上报（真实窗口实例归属由 Go 校验）；设置窗候选入口走自己的接线。
windowLifetime.add(attachSettingsCloseLedgerReporter(backend));
if (!settingsEntry && typeof backend?.SettingsSaveVote === 'function') {
    installSettingsSaveReview({
        events: windowLifetime.appEvents,
        freeze: createInertFreeze(() => document.body),
        settle: () => settleSettingsForClose(),
        failureHint: () => settingsCloseFailureHint(),
        vote: (id: string, status: 'saved' | 'failed') => backend.SettingsSaveVote(id, status),
        notify: (text: string) => flash(text, true),
    });
}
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
        return !settingsEntry && !!(await backend?.IsDebugConsoleWindow?.());
    } catch (e) {
        return false;
    }
})();
let consoleWindowResolved: any = null; // true=独立窗口 false=普通窗口 null=未定

// 终端独立窗口探测（异步尽早开始；普通窗口为 false）
const terminalWindowMode = (async () => {
    try {
        return !settingsEntry && !!(await backend?.IsTerminalWindow?.());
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
window.addEventListener('error', (event) => {
    if (!event.error && /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/.test(event.message)) return;
    const detail = (event.error && (event.error.stack || event.error.message)) || event.message || '未知错误';
    debugConsole.push('error', ['未捕获异常：' + detail]);
    logFrontend('error', '未捕获异常：' + detail, {fromConsole: true});
});
window.addEventListener('unhandledrejection', (event) => {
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
        return !settingsEntry && !!(await backend?.IsAIFloatWindow?.());
    } catch (e) {
        return false;
    }
})();

// ===== 辅助独立窗（便签 / 会话监控 / 文件对比）=====
// 与终端独立窗口同构（bridge-ui 启动编排按 auxWindowKind 分派到这里）：
// 跳过正常启动流程，全屏渲染单一视图。数据源磁盘/进程内共享——便签走租约（多窗口单写者）、
// 监控窗只读镜像（会话归属与回合租约留在原窗口）、对比窗读完即渲。
// 三类窗口都不注册工作区打开者（Go findByWorkspace 只认主窗口）。
// 独立入口在首帧就确定身份，避免探测失败后进入普通编辑窗口的恢复流程。
const auxWindowKind = (async () => {
    if (settingsEntry) return 'settings';
    try {
        return String(await backend?.GetAuxWindowKind?.() || '');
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
    get memoConverters() { return createMemoPluginConverters({backend, flash}); },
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
let notifySearchRootChanged: (() => void) | undefined;
function setWindowWorkspaceFolderForSearch(path: string | null) {
    const changed = wsSvc.folder !== path;
    wsSvc.folder = path;
    notifySearchRootChanged?.();
    if (changed) invalidateWorkspaceRepoOwnership();
}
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
    sessionPathKey: (path) => sessionPathKey(path),
    // 视图根真正变化时发插件 opened 事件（覆盖所有 applyViewRoot 路径，含多工作区分支）
    onRootChanged: (root: any) => {
        notifySearchRootChanged?.();
        invalidateWorkspaceRepoOwnership();
        // 多工作区窗口也随视图根登记当前工作区：宿主票据（GitPrepareRepoExec）、文件投递路由
        // 与快速切换都按「调用窗口当前登记的工作区」核对；不登记会让受控 Git 执行永远报
        // 「窗口未登记工作区」。
        try { syncWindowRegRegistration(root); } catch (e) { /* 登记失败不阻断切根 */ }
        pluginHostWiring.emitEvent(getPluginHookBus(), 'opened', root, null);
    },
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
    normalizeWsKey: (ws) => normalizeWsKey(ws),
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
let aiPanel: ReturnType<typeof createAIPanel> | null = null;
// 单窗口、单面板。启动器仅保存工厂与晚绑定出口；编排宿主可在面板之前创建。
const aiStartup = createWindowAI<
    ReturnType<typeof createAIPanel>, ReturnType<typeof createAIGroupWiring>, ReturnType<typeof createOrchestrationHost>
>({
    get panel() { return aiPanel; },
    set panel(panel) { aiPanel = panel; },
    createPanel: createWindowPanel,
    createHost: (getAI, ensureAI) => createOrchestrationHost({
        backend, getAI, ensureAI, getSettings: () => settings, getWorkspace: () => currentRoot() || '',
        flash, openAppPageTab: (...args) => (openAppPageTab as any)(...args),
        openOrchestrationTab: (...args) => (openOrchestrationTab as any)(...args),
        confirmAction: openConfirmDialog,
    }),
    installSessionFollow: () => installSessionFollow(windowLifetime.add),
    connectPanel: panel => {
        window.__lens.aiPanel = panel;
        mountBuiltinVoiceInput({
            backend, getPanel: () => aiPanel, offline: offlineVoiceEngine,
            toast: (body, kind) => messageCenter.add({kind, title: '语音输入', body}, {toastOnly: true}),
            configureSource: settingsUI.configureVoiceSource,
            openMicrophoneSettings: () => rt.BrowserOpenURL('ms-settings:privacy-microphone'),
        });
    },
    createGroup: bootstrapSessionProjections => createAIGroupWiring({
        backend, getAiPanel: () => aiPanel, currentRoot, flash,
        openConfirmDialog: (message, action, okLabel, title, variant, options) =>
            openConfirmDialog(message, action, okLabel, title, variant, options),
        notifyFailure: (...args) => (failureNotifier.notifyFailure as any)(...args),
        openAppPageTab: (...args) => (openAppPageTab as any)(...args),
        openMemberTab: spec => {
            if (openGroupMemberTabHook) openGroupMemberTabHook(spec);
            else flash('成员详情视图不可用：界面尚未就绪');
        },
        bootstrapSessionProjections,
    }),
    exposeGroup: (group, emit) => {
        window.__lens.aiGroupRuntime = group.runtime;
        window.__mockAiEmit = emit;
        windowLifetime.add(() => { if (window.__mockAiEmit === emit) delete window.__mockAiEmit; });
    },
    events: {
        appEvents: windowLifetime.appEvents, rt, windowName: wailsWindowName, getDocs: () => docSvc.docs,
        applyRemoteSettings: values => applyRemoteSettings(values),
        refreshAppPagesNavIfVisible: () => refreshAppPagesNavIfVisible(),
        refreshCognitionPageIfVisible: () => refreshCognitionPageIfVisible(),
        refreshExternalToolsPaneIfVisible: () => refreshExternalToolsPaneIfVisible(),
        getMavenUi: () => mavenUi, querySelector: sel => document.querySelector(sel),
    },
    // 独立设置窗：AI 面板只启动设置域，不启动会话运行时（不参与定时任务抢占、不留会话监听）。
    settingsOnly: () => settingsEntry,
});
const {ensureAiPanel, ensureOrchestrationHost} = aiStartup;
// 成员页签出口在 bridgeUI 装配后回填。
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
    findDocByPath: (path) => findDocByPath(path),
    currentRoot: () => currentRoot(),
    aiPanel: () => aiPanel,
    aiGroupRuntime: () => aiStartup.group?.runtime,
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
    findDocByPath: (path) => findDocByPath(path),
    openPaths: (paths) => openPaths(paths),
    selectLineInDoc: (doc: any, line) => selectLineInDoc(doc, line),
    openQuickSwitchAt: (pane) => openQuickSwitchAt(pane),
    clearDocBookmarks: (doc: any) => clearDocBookmarks(doc),
    removeBookmarkAt: (doc: any, row) => removeBookmarkAt(doc, row),
    rememberDocView: (doc: any) => rememberDocView(doc),
    flash: (msg, isErr) => flash(msg, isErr),
});
const {bookmarkOverviewForUI, clearDocBookmarksCurrent, jumpBookmarkEntry, openBookmarkList, removeBookmarkEntry} = bookmarkUi;

// 窗口模式（shell/window-modes.ts）：渲染 + 菜单 + 切换（含两条顺序约束）
const windowModes = createWindowModes({
    node: () => els.wsMode,
    nameEl: () => els.wsModeName,
    iconEl: () => els.wsModeIcon,
    isMultiWorkspace: () => isMultiWorkspace(),
    // 多工作区标记的唯一写入点（root-scope 白名单要求）：window-modes 只经此置位
    setHarnessWindow: (multi) => { window.__harnessWindow = multi; },
    ws: () => wsSvc,
    syncWindowRegRegistration: (root) => syncWindowRegRegistration(root),
    iconSvg: (icon, size) => iconSvg(icon, size),
    ctxMenu: () => ctxMenu,
    activeSessionIdNow: () => activeSessionIdNow(),
    closeFolder: () => closeFolder(),
    viewRootMod: () => viewRootMod,
    settings: () => settings,
    persistSettingsLight: () => persistSettingsLight(),
    aiPanel: () => aiPanel,
    followSessionWorkspace: (id) => followSessionWorkspace(id),
    renderWorkspaceCrumbs: () => renderWorkspaceCrumbs(),
    updateWindowTitle: () => updateWindowTitle(),
    syncWorkspaceWatcher: () => syncWorkspaceWatcher(),
    restoreActiveSessionAfterModeSwitch: (id) => restoreActiveSessionAfterModeSwitch(id),
    flash: (msg, isErr) => flash(msg, isErr),
    openFolderWorkspace: (dir) => openFolderWorkspace(dir),
    baseNameOf: (p) => baseNameOf(p),
    backend: () => backend,
    defaultFolderDir: () => defaultFolderDir(),
    saveSessionNow: (opts: any) => saveSessionNow(opts),
});
const {renderWindowMode, showWindowModeMenu, switchWindowMode} = windowModes;

// 轻量换根（shell/root-switch.ts）：会话切换引起的根变更只做「切根 + 轻刷」
const rootSwitch = createRootSwitch({
    isMultiWorkspace: () => isMultiWorkspace(),
    applyViewRoot: (dir) => applyViewRoot(dir),
    ws: () => wsSvc,
    sessionPathKey: (p) => sessionPathKey(p),
    saveSessionNow: (opts: any) => saveSessionNow(opts),
    syncWindowRegRegistration: (dir) => syncWindowRegRegistration(dir),
    mavenUi: () => mavenUi,
    memoWorkspaceChanged: () => memoWorkspaceChanged,
    rememberRecentOpen: (dir, name, flag) => rememberRecentOpen(dir, name, flag),
    baseNameOf: (p) => baseNameOf(p),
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
    ensurePanel: ensureAiPanel,
    getPanel: () => aiPanel,
    flash: (msg, isErr) => flash(msg, isErr),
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
    attachBrowserElement, attachCaptureToAI,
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
    ensurePanel: ensureAiPanel,
    getPanel: () => aiPanel,
    flash: (msg, isErr) => flash(msg, isErr),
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
const notifySvc = new NotifyService({flash: (msg, isErr) => flash(msg, isErr)});
const uiSvc = new UiShellService({
    get els() { return els; },
    get rt() { return rt; },
    get uiFonts() { return uiFonts; },
    get cjkFonts() { return cjkFonts; },
    get editorFonts() { return editorFonts; },
    iconSvg: (icon, size) => iconSvg(icon, size),
    get lockIcon() { return LOCK_ICON; },
    get unlockIcon() { return UNLOCK_ICON; },
});

// AI 提示词缓存（state/ai-prompt-cache-service.ts）：每会话的系统提示词与在飞估算任务。
// 组合根独占创建权（arch-policy R6-2）；AI 面板只收实例，不再在闭包里自建两个 Map。
// 兜底提示词由这里注入——服务是 state/ 层的纯状态所有者，不认识 AI 文案。
const aiPromptCacheSvc = new AIPromptCacheService({defaultPrompt: AI_DEFAULT_SYSTEM_PROMPT});

let settingsOwnerGeneration: string | undefined;
async function openSettingsOwnerDestination(destination: string, directory = false): Promise<boolean> {
    const generation = settingsOwnerGeneration;
    try {
        await backend.OpenSettingsOwnerPage((directory ? 'directory/' : '') + settingsOwnerRequest(destination, generation));
        return generation === settingsOwnerGeneration;
    } catch (error) {
        if (generation === settingsOwnerGeneration) flash(String(error), true);
        return false;
    }
}
function settingsPageInOwner(page: string) {
    return inSettingsWindow() ? openSettingsOwnerDestination(page) : openAppPageTab(page);
}
const settingsUI = createSettingsUI({
    nativeWindow: hasWails,
    doc: docSvc,
    workspace: wsSvc,
    settings: settingsSvc,
    notify: notifySvc,
    ui: uiSvc,
    backend,
    // 设置页自己的各 pane：同域兄弟模块，这里只做汇总（不再逐个经组合根转发）
    panes: {
        activity: () => windowPanes.activity.renderActivityPane(),
        appPages: () => windowPanes.appPages.renderAppPagesPane(),
        envVars: () => renderEnvVarsPane(),
        fmtTable: () => renderFmtTable(),
        formatPane: (id) => renderFormatPane(id),
        langPane: (id) => renderLangPane(id),
        // 原 plugins: 已删——插件中心迁为应用页面（appPageMounters 的 'plugins'），
        // 设置侧不再有该 pane，selectSettingsPane 也不会再调到它
        pluginSettingsPane: (pane: any) => (writingUI && writingUI.renderPluginSettingsPane
            ? writingUI.renderPluginSettingsPane(pane) : undefined),
        run: () => renderRunPane(),
        lifecycle: () => windowPanes.lifecycle.renderLifecyclePane(),
        usageStats: () => windowPanes.usageStats.renderUsageStatsPane(),
        storage: () => windowPanes.renderStorage(),
    },
    // 跨域动作与目录数据：不属于设置域，只能由组合根注入
    host: {
        get readingMode() { return readingMode; },
        get newFileMenuPane() { return windowPanes.newFileMenu; },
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
        openAppPageTab: (pageId: string) => settingsPageInOwner(pageId),
        openOwnerDestination: openSettingsOwnerDestination,
    },
    ai: {
        refreshPane: () => {
            const panel = ensureAiPanel();
            if (!panel || typeof panel.refreshSettings !== 'function') return;
            const apply = () => {
                try { panel.refreshSettings(); } catch (e) { flash('刷新 AI 设置失败：' + String(e), true); }
            };
            // 独立设置窗冷启动：AI 面板由设置页首次导航创建，bootSettings 的读盘是异步的；
            // 立刻 refreshSettings 会拿尚未载完的脱敏镜像（apiKey 为空）画设置页，模型列表的
            // sweep 随即把「API Key 未配置 / HTTP 401」错误快照写进跨窗口共享的用量缓存。
            // 等配置就绪（whenReady 在设置窗只等 AI 配置，不等会话）再刷新。
            if (typeof panel.whenReady === 'function') Promise.resolve(panel.whenReady()).then(apply, () => apply());
            else apply();
        },
        applyDisplaySettings: () => aiPanel?.applySettings(),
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
    // The settings window doesn't own the editor's run quotas or its output dock.
    requestDiagnostic: settingsEntry ? (ext: string) => openSettingsOwnerDestination('run-selftest-' + ext) : undefined,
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
            resumeOnboardingWhenSettingsClosed(openSettings('models'));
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
let cancelOnboardingSettingsWatch: (() => void) | undefined;
function resumeOnboardingWhenSettingsClosed(opening: Promise<unknown> | void): void {
    cancelOnboardingSettingsWatch?.();
    const mask = document.getElementById('dialog-mask');
    if (!mask || typeof MutationObserver === 'undefined') {
        onboardingView.resume();
        return;
    }
    let stopped = false;
    let off: (() => void) | undefined, offDirectory: (() => void) | undefined;
    cancelOnboardingSettingsWatch = () => { stopped = true; observer.disconnect(); off?.(); offDirectory?.(); };
    const done = () => {
        if (stopped) return;
        cancelOnboardingSettingsWatch?.();
        onboardingView.resume();
    };
    const observer = new MutationObserver(() => {
        if (mask.classList.contains('hidden')) done();
    });
    if (hasWails) {
        off = appEvents.onApp('settings-window-closed', done);
        offDirectory = appEvents.onWindow('settings-directory-hidden', (id: unknown) => {
            void awaitSettingsDirectoryHidden(id, opening, {
                verify: ticket => backend.SettingsDirectoryReceipt(ticket, 'hidden'),
                active: () => !stopped && mask.classList.contains('hidden'),
                resume: done,
            });
        });
    }
    observer.observe(mask, {attributes: true, attributeFilter: ['class']});
}

// 设置 → 关于 → 「重新查看引导」，先关闭已完成操作的设置页。
const aboutOnboardingBtn = document.getElementById('about-onboarding');
if (aboutOnboardingBtn) {
    aboutOnboardingBtn.addEventListener('click', () => {
        if (inSettingsWindow()) {
            void openSettingsOwnerDestination('onboarding').then(ok => { if (ok) closeDialogs(); });
            return;
        }
        closeDialogs();
        onboardingView.open();
    });
}

// 只注入惰性访问器：编辑器和 bridge 比会话浏览器控制器晚完成装配。
const sessionBrowser = createSessionBrowserController({
    backend,
    isFloat: () => !!window.__aiFloatWindow,
    hasFile: () => !!docSvc.file,
    isEditorCollapsed: () => isEditorCollapsed(),
    findDoc: (id) => docSvc.docs.find((doc: any) => doc.browser && doc.id === id),
    activateDoc: (doc) => activateDoc(doc),
    reveal: (id) => editorGroupsMod?.revealTabById?.(id),
    materialize: (id, info) => materializeBrowserTab(id, info),
    closeDoc: (doc) => closeDocNow(doc, false),
    flash: (text, isErr) => flash(text, isErr),
});

// AI 会话浏览器的自动回收巡检（30 秒）：会话停了（idle）且没有计时器 / 定时任务 /
// 排队消息 / 活跃后台作业时，回收它的非持久浏览器实例（persist=true 的不回收、不占名额）。
// 判定快照与清理钩子都在 ai-panel 的桥里，这里只接线（见 shell/sessions/browser-idle-reaper.ts）。
startBrowserIdleReaper({
    BrowserClose: (id) => (backend.BrowserClose ? backend.BrowserClose(id) : undefined),
    listSessions: () => (aiPanel && typeof aiPanel.bridgeBrowserReapSessions === 'function'
        ? aiPanel.bridgeBrowserReapSessions() : []),
    findDoc: (tabId) => docSvc.docs.find((doc: any) => doc.browser && doc.id === tabId),
    // 用户正看着这张浏览器标签页 → 本轮不回收（切走后的下一轮再收）
    isDocActive: (doc) => docSvc.file === doc,
    // 只回收本窗口的浏览器实例（多窗口都加载同一批会话时，别关掉别的窗口正在用的浏览器）
    ownsBrowser: (tabId) => docSvc.docs.some((doc: any) => doc.browser && doc.id === tabId)
        || sessionBrowser.isBackgroundBrowser(tabId),
    closeBrowserDoc: (doc) => closeDocNow(doc, false, {closeBrowserInstance: true}),
    forgetSessionBrowser: (sessionId, tabId) => (aiPanel && typeof aiPanel.bridgeForgetSessionBrowser === 'function'
        ? aiPanel.bridgeForgetSessionBrowser(sessionId, tabId) : false),
    forgetBackgroundBrowser: (tabId) => sessionBrowser.forgetBackgroundBrowser(tabId),
});

const editorGroupsMod = createEditorGroups({
    // 浏览器工具栏的准星按钮（editor 域）→ 组合根的拾取入口
    pickBrowserElement: (doc: any) => pickBrowserElement(doc),
    // mode=background 实例被点开成标签页后关闭时退回后台（实例离屏保留，AI 不断链）
    get stowAIBrowserTab() { return sessionBrowser.stowAIBrowserTab; },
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
    mapOrigin: () => navHistory.captureOrigin(), mapOpen: p => openPathsHere([p]), mapPreview: (...args) => previewWorkspaceFile(...args), mapSelect: (d,line,origin,text) => selectLineInDoc(d,line,1,{navFrom:origin,expectedLineText:text}),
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
    get createCaptureImageView() { return createCaptureImageView; },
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
  openPaths: (...a: any[]) => (openPaths as any)(...a), openMap: p=>openPathsHere([p]), selectLineInDoc: (...a: any[]) => (selectLineInDoc as any)(...a),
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
    set workspaceFolder(v) { setWindowWorkspaceFolderForSearch(v); },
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
  displayNameFor: memberDocDisplayName,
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
  set workspaceFolder(v) { setWindowWorkspaceFolderForSearch(v); },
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
        onOrderChange: (kind, order: string[]) => {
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
    // 「更多」= 分层视图快捷入口（快速切换/书签总览 + 面板/编辑器/窗口/AI + 应用页面）：
    // 条目组装在 activity-bar.ts 的 buildMoreMenuItems，分组来自 menu-items.ts 的 viewMoreSections；
    // 视图模式与 AI 面板显示方式只在主菜单「视图」/ 快速切换里。点击绑定留组合根。
    if (els.abMore) els.abMore.addEventListener('click', () => {
        if (!ctxMenu) return;
        const rect = els.abMore.getBoundingClientRect();
        ctxMenu.open(buildMoreMenuItems({viewSections: () => viewMoreSections(), settings, openAppPageTab}), rect.right + 6, rect.top - 4);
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
    aiPanel: ensureAiPanel,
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
window.__lens.wipeguard = wipeguardCtrl;
if (!settingsEntry) {
    wipeguardCtrl.syncConfig();
    // 工作区恢复可能早于控制器构造，这里补登记 trackRoot，不重订阅。
    syncWorkspaceWatcher();
    const wipeguardSnapshotTimer = setInterval(() => wipeguardCtrl.snapshotTick(), WIPEGUARD_SNAPSHOT_INTERVAL_MS);
    windowLifetime.add(() => clearInterval(wipeguardSnapshotTimer));
}

// 活动栏「AI 会话」图标状态点的映射在 shell/titlebar/activity-bar.ts 的 applySessionBadge。

// 旧桥接收 void 初始化回调；需要取得面板的调用者统一经 ensureAiPanel。
function initAIPanel() {
    ensureAiPanel();
}

// 只在首次请求时组装。静态能力按域传值；可变槽位与晚于本段创建的模块保留惰性 getter。
function createWindowPanel() {
    const deps = buildAIPanelDeps({
        els, docSvc, wsSvc, hasWails, mockScenario, logFrontend, uiFonts, cjkFonts, editorFonts,
        settingsEntry, windowName: wailsWindowName,
        get backend() { return backend; },
        get rt() { return rt; },
        get settings() { return settings; },
        get ctxMenu() { return ctxMenu; },
        get wipeguardCtrl() { return wipeguardCtrl; },
        settingsUI, applySettings, openSettings, openConfirmDialog, openNameDialog,
        activityLog, messageCenter, failureNotifier, aiPromptCacheService: aiPromptCacheSvc,
        get userQuestions() { return services.get('ai-user-questions'); },

        // 面板创建后才装配群聊；侧栏和群聊视图始终与运行时成组读取。
        getPanel: () => aiPanel, ensureOrchestrationHost,
        get aiGroupRuntime() { return aiStartup.group?.runtime; },
        get aiGroupSidebar() { return aiStartup.group?.sidebar; },
        get aiGroupView() { return aiStartup.group?.view; },
        applySessionBadge: (kind: any) => applySessionBadge(els.abChats, kind),
        isEditorCollapsed, setEditorCollapsed, applyAutoCollapse,
        browserViewportLabel, setBrowserViewport, updateAiWidthWidget,
        get browserShouldAutoShow() { return sessionBrowser.browserShouldAutoShow; },
        get showBrowserTab() { return sessionBrowser.showBrowserTab; },
        get closeBrowserTab() { return sessionBrowser.closeBrowserTabById; },

        // 编辑器、工作区与插件。
        selectedText, findDocByPath, closeDocNow, handleAIWorkspaceFileChanged,
        renderMarkdownHtml, renderMermaidBlocks, flash, baseNameOf, showBranchMenu,
        currentRoot, currentSessionScopeRoot, applyViewRoot, viewRootMod, switchRootLight,
        decideSessionOpen, isMultiWorkspace, workspaceHiddenCtl, openTargets, openPath,
        openFolderDialog, openFolderSmart, openFolderWorkspace, closeFolder,
        APP_ACTIONS, appActionDocCaret, appTabViewOf, runAppAction, getPluginHookBus, loadPlugins,
        pluginHostWiring, pluginToolsMod, getPluginCommandClassifiers, getSemanticReadiness, getPluginLoadErrors,
        get copyText() { return copyText; },
        get openExternalUrl() { return openExternalUrl; },
        get openGlobalSearch() { return openGlobalSearch; },
        get lifecycleHooksCtl() { return lifecycleHooksCtl; },
        get parentDirOf() { return parentDirOf; },
        get readRecentOpen() { return readRecentOpen; },
        get rememberRecentOpen() { return rememberRecentOpen; },
        get saveSessionNow() { return saveSessionNow; },
        get sessionPathKey() { return sessionPathKey; },
        get setDragCursor() { return setDragCursor; },

        // terminalUI 和 bridgeUI 比面板入口晚装配；不能在这里解构或展开这些能力。
        get cmdExitHandlers() { return cmdExitHandlers; },
        get cmdOutHandlers() { return cmdOutHandlers; },
        get fitActiveTerm() { return fitActiveTerm; },
        get terminalHostApi() { return terminalHostApi; },
        get terminalUI() { return terminalUI; },
        get gitRollbackPaths() { return gitRollbackPaths; },
        get gitStateCache() { return gitStateCache; },
        get openAgentTab() { return openAgentTab; },
        get openAgentTeamTab() { return openAgentTeamTab; },
        get openDesktopOpsTab() { return openDesktopOpsTab; },
        get openModelPreview() { return openModelPreviewTab; },
        get openAppPageTab() { return openAppPageTab; },
        get openBgTermTab() { return openBgTermTab; },
        get openBrowserTab() { return openBrowserTab; },
        get openOrchestrationTab() { return openOrchestrationTab; },
        get openSideChatTab() { return openSideChatTab; },
        get openComposerExpandTab() { return openComposerExpandTab; },
        get openVirtualDoc() { return openVirtualDoc; }, hasBlockingOverlay: () => overlayStack.hasOpenExcept(['bar']),
    });
    return deps ? createAIPanel(deps) : null;
}

// ===== 附加目录（成员）的文件管理 =====
// 判定与文件操作在 core/workspace/workspace-member-ops.ts，界面编排在
// explorer/workspace/workspace-member-ops.ts；这里只做接线与「成员引用 → 真实路径」的解析。
// 成员根（relativePath 为空）是顶层项：可以往里新建，不能被重命名 / 删除 / 移动。
function memberAbsolutePath(ref: WorkspaceReference, purpose: 'file' | 'directory'): string {
    const profile = workspaceProfileForPath(currentRoot());
    if (!profile) return '';
    return workspaceReferenceAbsolutePath(profile, ref, purpose);
}

/** 同名标签区分：附加目录里的文件在标签标题上带来源短名（api · config.json）。 */
function memberDocDisplayName(path: string): string | undefined {
    const profile = workspaceProfileForPath(currentRoot());
    if (!profile) return undefined;
    const result = workspaceCandidateFromCanonicalPath(profile, path, 'file');
    if (result.code !== 'OK' || result.target.isMajor) return undefined;
    const alias = result.target.displayPath.split('::')[0] || '';
    return memberTabName(alias, baseNameOf(path));
}

/** 重命名 / 移动后：打开的标签指向新路径，未保存的编辑跟着走（不丢脏状态）。 */
function remapMemberDocPaths(oldPath: string, newPath: string): void {
    let changed = false;
    for (const doc of docSvc.docs) {
        if (!doc.path) continue;
        const next = explorerOps.remapPathValue(doc.path, oldPath, newPath);
        if (next === doc.path) continue;
        doc.path = next;
        doc.name = memberDocDisplayName(next) || baseNameOf(next);
        changed = true;
    }
    if (changed) renderTabs();
}

const workspaceMemberOps = createWorkspaceMemberUiOps({
    get backend() { return backend; },
    absolutePath: memberAbsolutePath,
    openDocs: () => docSvc.docs,
    remapPath: remapMemberDocPaths,
    openNameDialog,
    openConfirmDialog,
    flash,
    openPath: (path: string) => { void openPath(path, {}); },
    copyText: (text: string, label: string) => copyText(text, label),
    readOnlyMode: () => !!settings.readOnlyMode,
});

function initExplorer() {
    if (!els.sbBody) return;
    const explorer = createExplorer({
        body: els.sbBody,
        titleEl: els.sbTitle,
        workspaceMembers: {
            profileFor: workspaceProfileForPath, observe: observeWorkspaceProfiles,
            browse: (request: Parameters<typeof browseWorkspaceFolder>[1]) => browseWorkspaceFolder(backend, request),
            watch: typeof backend.WorkspaceWatchMembers === 'function' ?
                (epoch: number, requests: Parameters<typeof watchWorkspaceMembers>[2]) => watchWorkspaceMembers(backend, epoch, requests) : undefined,
            copyPath: (path: string) => { void copyText(path, '工作区路径'); },
            preview: previewWorkspaceFile,
            // 文件管理：新建 / 重命名 / 删除 / 复制剪切粘贴 / 拖放都走成员操作口。
            ops: workspaceMemberOps,
            openMenu: (items: any, x: number, y: number) => { openCtxMenu(items, x, y, {variant: 'command'}); },
            readOnly: () => !!settings.readOnlyMode,
            // 正常打开：按宿主发布的工作区配置把成员引用解析成真实绝对路径，再走常规编辑器。
            open: (ref: any, revision: number, path: string) => {
                const profile = workspaceProfileForPath(currentRoot());
                const absolute = profile ? workspaceReferenceAbsolutePath(profile, ref, 'file') : '';
                if (!absolute) {
                    flash('该附加文件夹已失效或路径不可用。', true);
                    return;
                }
                openPath(absolute, {});
            },
        },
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
        scratchRoot: () => scratchDir(currentRoot()), backend, readOnly: () => settings.readOnlyMode, findMapDoc: findDocByPath,
        openStudio: (workspace:string,refresh:()=>void) => openDlmapStudio({workspace,refresh,docs:docSvc.docs,source:docSvc.file,addDocToFocusedGroup,activateDoc}), openMap: (p:string)=>openPathsHere([p]),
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
    document.querySelectorAll('.sb-collapse').forEach((btn) => {
        btn.addEventListener('click', () => toggleSidebar(false));
    });
    if (els.lock) els.lock.addEventListener('click', () => {
        settings.readOnlyMode = !settings.readOnlyMode;
        applySettings();
        if (settings.readOnlyMode) {
            const hasDirty = docSvc.docs.some((doc: any) => doc.dirty || doc.mapReview);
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
    flash: (msg, isErr?: boolean) => flash(msg, isErr),
    syncDevConsoleVisibility: () => syncDevConsoleVisibility(),
    logFrontend: (level, msg) => logFrontend(level, msg),
    setDeveloperMode: (v: boolean) => { developerMode = v; },
    backend,
    getExplorer: () => currentExplorer(),
    getFile: () => docSvc.file,
    getCurrentMode: () => docSvc.currentMode,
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

// 给设置和应用页复用同一批窗口实例。根、设置和后建的桥必须在使用时读取。
const windowPanes = createWindowPanes({
    get settings() { return settings; }, backend, flash, applySettings,
    currentRoot: () => currentRoot() || '',
    confirmAction: openConfirmDialog,
    enhanceSetSelects: () => settingsUI.enhanceSetSelects(),
    activity: {
        get activityLog() { return activityLog; },
        get elsSettings() { return elsSettings; },
        openActivitySettings: () => settingsUI.openSettingsAtRow('general', elsSettings.activityLog),
    },
    directory: {
        openAppPageTab: id => inSettingsWindow() ? openSettingsOwnerDestination(id, true) : openAppPageTab(id),
        closeSettings: () => { if (!inSettingsWindow()) closeDialogs(); },
        iconSvg,
    },
    hooks: {
        analyzeDangerousCommand, sessionPathKey: ws => sessionPathKey(ws),
        runOnce: () => lifecycleHooksCtl.runForWorkspace(currentRoot() || ''),
        runOnceEntry: entry => lifecycleHooksCtl.runOnceForEntry(entry, currentRoot() || ''),
    },
    syncConfig: () => wipeguardCtrl.syncConfig(),
    cleanup: {planCleanup: planCleanupCore},
    tools: {
        getMcpToolDefs: () => aiPanel?.getMcpToolDefs?.() ?? [],
        getAiPanel: () => aiPanel, ensureAiPanel,
        openExternalUrl: url => openExternalUrl(url),
    },
});
windowPanes.start();
windowLifetime.add(windowPanes.dispose);

pluginHostWiring.initPluginPages(setPluginPageResolver as any);
const appPagesNav = createAppPagesNav({
    settings: () => settings,
    actions: () => [{id: 'browser', label: '新建浏览器标签页', icon: 'browser', hint: 'Ctrl+Alt+B', run: () => openBrowserTab('about:blank')}],
    openPage: (id) => openAppPageTab(id),
});
const appPagesHost = createAppPagesHost({
    nav: () => appPagesNav, getDocs: () => docSvc.docs,
    elSidebar: () => els.sidebar, toggleSidebarView: view => toggleSidebarView(view),
    currentRoot: () => currentRoot(), backend: () => backend, settings: () => settings,
    flash, openConfirmDialog, openPath: p => openPath(p, {}),
    openSettingsAtRow: (pane, row) => openSettingsAtRow(pane, row),
    createPatchesPane: d => createSettingsPanePatches(d),
    createCognitionPage: d => createAICognitionPage(d),
    externalToolsPane: () => windowPanes.externalTools,
});
const {
    refreshAppPagesNavIfVisible, refreshCognitionPageIfVisible, refreshExternalToolsPaneIfVisible,
    renderAppPagesNav, toggleAppPagesPanel,
} = appPagesHost;
const appPageMounters = createAppPageMounters(appPagesHost, {
    activity: windowPanes.activity, usageStats: windowPanes.usageStats, externalTools: windowPanes.externalTools,
    ensureAiPanel,
    mountBoard: (root, ws) => ensureOrchestrationHost().mountBoard(root, ws || currentRoot() || '', undefined),
    mountPlugins: root => writingUI?.mountCenter?.(root) ?? undefined,
    plugins: pluginHostWiring.pluginPageMounters(),
    devtools: devtoolsPageMounters({
        backend, flash, get openVirtualDoc() { return openVirtualDoc; }, get openPath() { return openPath; },
    }),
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
    menuItems: (kind) => menuItems(kind),
    ctxMenu: () => ctxMenu,
    inSubmenuCone: (x, y, anchor, menu) => inSubmenuCone(x, y, anchor, menu),
    pointInRect: (x, y, rect) => pointInRect(x, y, rect),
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
const previewWorkspaceFile = createWorkspaceFilePreview(backend, path => { void copyText(path, '工作区路径'); });
const globalSearch = createGlobalSearch({
    memberFiles: settingsEntry ? undefined : {
        profile: workspaceProfileForPath,
        observe: observeWorkspaceProfiles,
        search: request => backend.WorkspaceSearchLiteral(request),
        preview: (hit,isCurrent) => previewWorkspaceFile(hit.ref,hit.revision,hit.qualifiedPath,{line:hit.line,isCurrent}),
    },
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
notifySearchRootChanged = globalSearch.onSearchWorkspaceChanged;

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
    openNewWindow, openHarnessWindow, startScreenCapture, startScreenCaptureDelayed,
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
    get editorGroups() { return editorGroupsMod.editorGroups; }, get sideLayout(){return editorGroupsMod.sideLayout;},
    get file() { return docSvc.file; }, get openSideChatTab(){return openSideChatTab;},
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

// bridgeUI 的 openXxxTab 在文件更下方才解构，工厂在首次调用时才读，避开 TDZ 且不拍快照。
const namedSessionStore = createNamedSessionStore((level: any, msg: any) => logFrontend(level, msg));
const namedSessions = createNamedSessions(() => ({
    store: namedSessionStore,
    aiPanel,
    backend,
    docs: docSvc.docs,
    file: docSvc.file,
    editorGroups: editorGroupsMod.editorGroups, sideLayout:editorGroupsMod.sideLayout,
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
    menuItems: (kind) => menuItems(kind),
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
    setMdPreviewWidth: (value) => { settings.mdPreviewWidth = value; applySettings(); updateStatus(); },
    getPluginCommands,
    pluginCommandEnv,
    runPluginCommand,
});

// ===== 菜单栏构造（menuItems 各分类 + renderDropdown + 下拉浮层开关）=====
// 菜单条各下拉的菜单项清单（MB8）：shell/menu-items.ts。
// 全部 deps 延迟求值：本文件的创建点早于多数被调用符号的定义，裸引用会在模块求值期 TDZ 崩溃。
const {menuItems, viewMoreSections} = createMenuItems({
    pickBrowserElement: () => pickBrowserElement(),
    currentMode: () => docSvc.currentMode, file: () => docSvc.file, docs: () => docSvc.docs, workspaceFolder: () => wsSvc.folder,
    closedTabs: () => docSvc.closedTabs, settings: () => settings, terminalUI: () => terminalUI, developerMode: () => developerMode,
    rtFullscreen: () => rtFullscreen, aiPanel: () => aiPanel, editor: () => docSvc.editor, palette: () => palette,
    keymap: () => keymap, themeRegistry: () => themeRegistry, runController: () => runController, batchConvert: () => batchConvert,
    readingMode: () => readingMode, namedSessionUI: () => namedSessionUI, CODE_STYLE_AUTO: () => CODE_STYLE_AUTO, appFeedbackUrl: () => appFeedbackUrl,
    parentDirOf: (...a: any[]) => (parentDirOf as any)(...a), newDocumentMenuItems: (...a: any[]) => (newDocumentMenuItems as any)(...a), openNewWindow: (...a: any[]) => (openNewWindow as any)(...a), openHarnessWindow: (...a: any[]) => (openHarnessWindow as any)(...a), appActions: () => appActions,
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
document.addEventListener('copy', (e) => {
    const selected = treeShortcutSelection();
    if (!selected) return;
    e.preventDefault();
    e.stopPropagation();
    setFileClipboard(selected, false);
}, true);

document.addEventListener('cut', (e) => {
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
    flash: (msg, isErr?: boolean) => flash(msg, isErr),
    getRuntime: () => (window as any).runtime,
    isTerminalWindowMode: () => !!(window as any).__terminalWindowMode,
});
// 独立设置窗不是编辑器：编辑器全局快捷键会打开的面板（菜单栏 / 命令面板 / 全局搜索 /
// 快速切换）都挂在被隐藏的 #app 下，装了只会开出看不见、却占着 Esc 的弹层。
// 设置窗自己的 Esc 仍由弹层栈的监听处理（overlayStack.install）。
if (!settingsEntry) {
    window.addEventListener('keydown', handleGlobalKeydown, {capture: true});

    // 全局搜索：双击 Shift 的第二次「抬起」在此结算。keydown 只登记，keyup 才触发，
    // 以保证两次都是完整轻按、且中间没有被别的按键打断（防线见 core/shift-double-tap.js）。
    window.addEventListener('keyup', (e) => {
        if (isGlobalSearchOpen()) return;
        const tapped = shiftDoubleTap.onKeyUp(e);
        if (!tapped || quickSwitch.open) return;
        // 双击 Shift 只在「当前风格把它列为全局搜索触发方式」时才生效
        // （VS Code 风格改用 Ctrl+P / Ctrl+Shift+F 组合键）。
        if (!keymap.hasSpecial('edit.globalSearch', DOUBLE_SHIFT)) return;
        e.preventDefault();
        openGlobalSearch();
    }, {capture: true});
}

// ===== 窗口接线：按归属过滤，非缓存 pagehide 时只摘除本窗口登记的处理器 =====
installWindowDrop({
    lifetime: windowLifetime, window, document, runtime: !!rt,
    onboardingOpen: () => onboardingView.isOpen(), flash, openPaths, copyIntoDir: copyExternalIntoDir,
    currentRoot, aiAttach: attachPathsToAI, dbDrop: paths => dbUi?.handleDropPaths?.(paths),
});
if (rt) {
    const scopedEvents = windowLifetime.appEvents;
    scopedEvents.onApp('settings-changed', (payload: {values?: unknown}) => {
        if (!aiPanel) applyRemoteSettings(payload?.values);
    });
    installWindowCommands({
        appEvents: scopedEvents, openTargets, handleNotifyActivation, handleReuseSessionRequest,
        openSettingsDirectoryPage: payload => void presentSettingsDirectoryPage(payload, {
            open: openAppPageTabAndWait, boundWorkspace: () => wsSvc.folder,
            receipt: (id, stage) => backend.SettingsDirectoryReceipt(id, stage),
            error: message => flash(message, true),
        }),
        openSettingsOwnerPage: payload => {
            const request = payload && typeof payload === 'object'
                ? {id: String((payload as any).id || ''), page: (payload as any).page}
                : {id: '', page: payload};
            const receipt = (status: string) => {
                if (!request.id) return;
                const call = (backend as any).SettingsOwnerPageReceipt;
                if (typeof call !== 'function') return;
                void Promise.resolve(call(request.id, status)).catch((error: unknown) => {
                    console.warn('设置来源页面回执失败', error);
                });
            };
            const view = settingsOwnerView(request.page);
            if (!view) { receipt('failed'); return; }
            if (view.diagnostic) {
                presentSettingsDiagnostic(view.diagnostic, {scope: () => wsSvc.folder || '', confirm: openConfirmDialog,
                    run: lang => {
                        if (typeof runController.selfTest !== 'function') throw new Error('当前编辑窗口无法运行自检');
                        return runController.selfTest(lang);
                    }, error: text => flash(text, true)});
                receipt('opened');
                return;
            }
            if (view.page === 'classifier-manager' || view.page === 'inject-preview' || view.page === 'project-rules-editor' || view.page.startsWith('control-')) {
                presentSettingsOwnerInlinePage(view.page, {showLocalSettings: settingsUI.showLocalSettings, flash, receipt});
                return;
            }
            if (view.page === 'onboarding') {
                onboardingView.open();
                onboardingView.resume();
                const target = document.getElementById('onboarding-view')?.querySelector('#ob-title');
                receipt(target?.getClientRects().length ? 'opened' : 'failed');
                return;
            }
            if (view.page === 'memory-manager') {
                try {
                    const panel = ensureAiPanel() as any;
                    const openPanel = panel?.open;
                    const memoryDialog = panel?.showMemoryDialog;
                    if (!panel || typeof openPanel !== 'function' || typeof memoryDialog !== 'function') {
                        flash('来源编辑窗口暂时无法打开记忆管理', true);
                        receipt('failed');
                        return;
                    }
                    openPanel.call(panel, true);
                    void Promise.resolve(memoryDialog.call(panel)).then(opened => receipt(opened === true ? 'opened' : 'failed')).catch((error: unknown) => {
                        console.warn('打开记忆管理失败', error);
                        flash('打开记忆管理失败：' + String((error as any)?.message || error), true);
                        receipt('failed');
                    });
                } catch (error) {
                    console.warn('打开记忆管理失败', error);
                    flash('打开记忆管理失败：' + String((error as any)?.message || error), true);
                    receipt('failed');
                }
                return;
            }
            if (view.market !== undefined) requestPluginCenterMarket(view.market);
            if (view.voice) requestExternalVoiceConfig(view.voice);
            if (view.gen) requestExternalGenConfig();
            void Promise.resolve(openAppPageTabAndWait(view.page)).then(async doc => {
                const root = doc?.appPageRoot;
                const current = () => !!doc && doc.appPage === view.page && doc.appPageRoot === root && typeof doc.tabUnmount === 'function';
                const opened = !!root && await waitForOwnerPanel(view, root, current);
                if (!opened) flash('来源窗口未能打开目标页面：' + view.page, true);
                receipt(opened ? 'opened' : 'failed');
            }).catch((error: unknown) => {
                console.warn('打开来源页面失败', error);
                flash('打开来源页面失败：' + String((error as any)?.message || error), true);
                receipt('failed');
            });
        },
        settingsOwnerAction: payload => {
            presentSettingsOwnerAction(payload as any, {
                session: () => {
                    const panel: any = ensureAiPanel();
                    return panel && typeof panel.settingsOwnerSession === 'function' ? panel.settingsOwnerSession() : null;
                },
                claim: (ticket, sessionId, root) => {
                    const call = (backend as any).SettingsOwnerActionClaim;
                    if (typeof call !== 'function') return {status: 'failed', message: '当前版本不支持确认会话操作许可'};
                    return call(ticket, sessionId, root);
                },
                clearGrants: (id, root) => {
                    const panel: any = ensureAiPanel();
                    if (!panel || typeof panel.settingsOwnerClearGrants !== 'function') {
                        return {status: 'failed', message: '当前编辑窗口不支持清除会话授权'};
                    }
                    return panel.settingsOwnerClearGrants(id, root);
                },
                clearTurnReview: async (id, root) => {
                    const panel: any = ensureAiPanel();
                    if (!panel || typeof panel.settingsOwnerClearTurnReview !== 'function') {
                        return {status: 'failed', message: '当前编辑窗口不支持清理差异正文'};
                    }
                    return await panel.settingsOwnerClearTurnReview(id, root);
                },
                receipt: (ticket, status, message) => forwardSettingsOwnerReceipt((backend as any).SettingsOwnerActionResult, ticket, status, message),
                notify: (message, isError) => flash(message, isError),
            });
        },
        settingsOwnerActionInvalidated: payload => {
            invalidateSettingsOwnerAction(payload);
        },
        settingsOwnerActionBlocked: payload => {
            flash(settingsOwnerActionBlockedMessage(payload), true);
        },
        openMemo: locator => memoJumpHook?.(locator),
        ...captureShareHandlers({backend, flash, attachToAI: attachCaptureToAI, get openImageTab() { return openCaptureImageTab; }}),
        openTerminal: () => toggleDockView('terminal'),
        reply: (id, status) => backend.WindowReuseResult?.(id, status),
    });
    installWorkspaceEvents({
        appEvents: scopedEvents, currentRoot, currentExplorer, handleExternalDocChanges,
        memberOwner: () => typeof wailsWindowName === 'string' ? wailsWindowName : '',
        attributePluginServiceWrites: createServiceWriteAttribution({backend, flash}),
        onMemoChange: payload => memoWorkspaceEventHook?.(payload),
        onMemoResource: payload => memoResourceEventHook?.(payload),
        emitPluginChange: (root, payload) => pluginHostWiring.emitEvent(getPluginHookBus(), 'changed', root, payload),
        panel: () => aiPanel, guard: () => wipeguardCtrl,
        currentWatchRoot, normalizeWsKey, hasRoot: key => wipeguardRootsMod.hasRoot(key),
    });
    installWindowCloseHandlers({
        appEvents: scopedEvents, backend, flushCsvCellEditor, openCloseConfirmDialog, openConfirmDialog, applySettings,
        beforeConfirm: onboardingView.close,
        get memoFlushHook() { return memoFlushHook; },
        get settings() { return settings; },
    });
    installWindowShutdown({
        lifetime: windowLifetime, backend, flushCsvCellEditor, clock: window,
        flushMemo: async () => (await auxWindowKind) === 'memo' ? auxWindowModes.prepareMemoShutdown() : memoApi?.flushAll?.(), panel: () => aiPanel,
        settleSettings: () => settleSettingsForClose(),
        memoReview: {
            port: async () => (await auxWindowKind) === 'memo' ? auxWindowModes.requireMemoPort() : memoApi,
            vote: (id, status) => backend.MemoCloseVote(id, status),
            notify: (message, discard) => discard
                ? openConfirmDialog(message, discard, '舍弃未保存便签并关闭', '便签未保存', 'danger')
                : (window.__auxWindowMode === 'memo' ? auxWindowModes.notifyMemoCloseFailure(message) : flash(message, true)),
        },
    });
    if (!settingsEntry) void backend.WindowRoutesReady?.().catch((e: Error) => console.warn('启动路由回执失败',e));
    browserElementPickCtl = createBrowserElementPickController({
        backend, flash, onPicked: (_doc, payload, shot) => attachBrowserElement(payload, shot),
    });
    // 浏览器事件已有独立清理器（含 resize 与轮询），直接登记，不重复收集其解绑函数。
    windowLifetime.add(subscribeBrowserEvents({
        appEvents, window, getDocs: () => docSvc.docs, getBrowserTabRestore: () => browserTabRestore,
        updateBrowserTitle: (doc, title) => updateBrowserTitle(doc, title), flash,
        syncAllBrowserTabs: () => syncAllBrowserTabs(), getActiveElement: () => document.activeElement,
        onBrowserPick: (doc, payload) => browserElementPickCtl?.deliverLive(doc.id, payload),
        // Go 侧满额淘汰后台实例（browser-closed）：收掉本窗口那张已失效的标签页
        onBrowserClosed: (doc) => closeDocNow(doc, false, {closeBrowserInstance: true}),
    }));
    subscribeTerminalEvents({
        appEvents: scopedEvents, getTerminalMod: () => terminalMod, getTerminalUI: () => terminalUI,
        getAiPanel: () => aiPanel, logFrontend, getWindowName: () => wailsWindowName,
        toggleTerminalPanel: open => toggleTerminalPanel(open as any),
    });
    subscribeCommandEvents(scopedEvents, {
        get output() { return cmdOutHandlers; },
        get exit() { return cmdExitHandlers; },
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
if (!settingsEntry) applySettings(); // 设置窗在取得工作区和目标页后应用一次
installTooltip();
// 气泡动作链接分发（data-tip-actions，见 core/tooltip.js）：未知动作忽略。
// ai:context-slim → 设置 → AI 助手，定位「上下文实时瘦身」开关
setTooltipActionHandler((action: any) => {
    if (action === 'ai:context-slim') openSettingsAtRow('context', document.getElementById('ai-opt-context-slim'));
});
initContextMenus();
if (!settingsEntry) {
    initExplorer();
    initStructurePanel();
    initActivityBar();
}

const bridgeUI = createBridgeUI({
    // 软件启动钩子（app-start，全局一次）：进程级去重与执行都在控制器里（Go AppStartMarked）。
    get runAppStartHooks() { return () => lifecycleHooksCtl.runForAppStartOnce(); },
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
    get aiGroupRuntime() { return () => aiStartup.group?.runtime; },
    get aiGroupView() { return () => aiStartup.group?.view; },
    // 成员详情视图（bridge-group-member-view）：同款惰性 getter
    get aiGroupMemberView() { return () => aiStartup.group?.memberView; },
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
    get memoConverters() { return createMemoPluginConverters({backend, flash}); },
    get consoleWindowMode() { return consoleWindowMode; },
    get terminalWindowMode() { return terminalWindowMode; },
    get aiFloatWindowMode() { return aiFloatWindowMode; },
    settingsEntry, auxWindowKind,
    get startSettingsWindowMode() { return () => startStandaloneSettings({
        getRoute: () => backend.GetSettingsWindowRoute(),
        closeReview: hasWails ? {events: windowLifetime.appEvents, vote: (id, status) => backend.SettingsSaveVote(id, status)} : undefined,
        ownerGeneration: generation => { settingsOwnerGeneration = generation; },
        workspace: path => { setWindowWorkspaceFolderForSearch(path); windowPanes.syncPlanWorkspace(); },
        onNavigate: fn => {
            windowLifetime.appEvents.onWindow('settings-window-navigate', () => {
                windowPanes.suspendPlanWorkspace();
                fn();
            });
        },
        apply: applySettings, open: openSettings, locate: openSettingsAtRow, reveal: () => backend.SettingsWindowFirstPaint(),
        minimize: () => rt?.WindowMinimise?.(),
        maximize: () => rt?.WindowToggleMaximise?.(),
        isMaximised: () => rt?.WindowIsMaximised?.() ?? Promise.resolve(false),
        // 状态栏提示在设置窗不可见（#app 被整体隐藏）：镜像成右下角 toast。
        toast: (text: string, isError: boolean) => messageCenter.add(
            {kind: isError ? 'error' : 'info', title: isError ? '错误' : '提示', body: text}, {toastOnly: true}),
    }); },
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
    createDesktopOpsView, createCaptureImageView, openCaptureImageTab,
    createGroupMemberView,
    openGroupMemberTab,
    createOrchestrationView,
    openOrchestrationTab,
    createBgTermView,
    createAppPageView,
    openAppPageTab,
    openAppPageTabAndWait,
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
        (action, p: any, actx: any) => lifecycleHooksCtl.handleAppAction(action, p, actx.requestActionApproval),
    ),
    forwardEntries(
        ['db_list_connections', 'db_save_connection', 'db_delete_connection', 'db_test_connection'],
        (action, p: any, actx: any) => dbAppActions(action, p, actx.requestActionApproval),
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
        setShowSidebar: (v) => { settings.showSidebar = v; },
    }),
    // 浏览器标签 + 快捷便签八动作（MB7d）：bundle 落 shell/app-action-browser-memo.ts
    createAppBrowserMemoActions({
        openBrowserTab, appActionFindBrowserDoc, buildActionApprovalSpec,
        memoListResultOf, memoListFilterOf, closeDocNow,
        memoApi: () => memoApi, docs: () => docSvc.docs,
        // AI 直接经 app_control 建标签时与 browser_* 共用「首次创建是否切前台」判定
        shouldAutoShowBrowser: (sessionId: any) => sessionBrowser.browserShouldAutoShow(sessionId),
        openBackgroundBrowser: (url: any, profileKey: any) => sessionBrowser.openBackgroundBrowserTab(url, profileKey),
        // 会话改绑新标签 / 接管新标签前，先回收同会话的无标签后台实例（避免看不见的孤儿）
        releaseBackgroundBrowser: (sessionId: any) => sessionBrowser.releaseBackgroundBrowserForSession(sessionId),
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
        setSetting: (key, value: any) => { settings[key] = value; },
        // 开机自启等按权限档路由的行（full 直通 / edit·auto 审批 / read 拒绝）；其余行沿用「非低风险即审批」
        settingRowRoute: (id: string, scope: any) => (SCOPE_ROUTED_SETTING_IDS[id] ? autoStartRoute(scope) : null),
        lazySettingRows: {load: () => loadAutoStartRow(document), settled: () => settleAutoStartRow(document)},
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
        backend: () => backend, aiPanel: () => aiPanel, aiGroupRuntime: () => aiStartup.group?.runtime, docs: () => docSvc.docs,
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
// 保留保存 Promise：外部退出需等待便签写入；失败不阻断其余清理。
memoFlushHook = () => memoApi?.flushAll?.().catch((e: unknown) => console.warn('保存便签失败', e));

// 便签 pending 翻转回调（bridge-memo-view 经 deps 注入取用）：记下标志位并刷新应用关窗脏标记，
// 让 Go 侧 beforeClose 在防抖窗口内也走 confirm-close 流程而不是静默关窗。
function memoPendingChanged() {
    memoPendingFlag = !!memoApi.hasPending();
    updateBackendDirty();
}

// 编排常驻订阅放到组合根末尾：冷启动恢复可能在 AI 面板未打开时派发，但此时各域常量必须已就绪。
// 设置辅助窗复用编辑器壳，但不拥有编排订阅或首次引导；引导会遮住独立设置。
if (await auxWindowKind !== 'settings') {
    if (!window.__aiFloatWindow) aiStartup.startOrchestration(); // 编排派发由主窗口承载（浮窗同跑 main.ts 但没有主窗口作用域）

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
}
