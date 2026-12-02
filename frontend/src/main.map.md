# frontend/src/main.js · 符号地图

> **冻结快照（2026-12）**：生成脚本 `scripts/gen-file-maps.mjs` 已删除（它 import 的
> `core/file-outline.js` 在 TS 化时改名，早已跑不起来）。下面的行号停在源文件 8,105 行时代，
> **不要照抄行号**；只用「分节导航 / 符号索引」当名字清单——定位一律按符号名 grep。
> 源文件共 8105 行。定位顺序：先看「分节导航」找大区 → 再看「符号索引」找具体函数 → 最后 `read_file` 对应行段。
> 分节的「至」是下一个分节起始行 - 1；符号只标起始行，读到下一个符号或函数体结束即可。

## 分节导航（21 个）

| 起始行 | 至 | 分节标题 |
|---:|---:|---|
| 235 | 244 | 文件地图（组合根，按职责分区） |
| 245 | 532 | 快捷便签：启动期事件（focus / workspace-changed / pagehide / initAIPanel） |
| 533 | 563 | 标题栏 logo 加载竞态兜底 |
| 564 | 868 | 辅助独立窗（便签 / 会话监控 / 文件对比） |
| 869 | 1153 | 应用动作分发（app_control 的文档/点击/键击/快照解析，runAppAction 的执行前置） |
| 1154 | 1234 | 书签（跨文件行书签；执行体拆到 editor/bookmark-actions.js，phase4 M2） |
| 1235 | 2779 | 快捷便签（数据与变更通路在 bridge-memo-view 的 memoApi，AI 与界面同源） |
| 2780 | 2780 | 资源管理器域操作（explorer-ops.js） |
| 2781 | 2781 | 编辑器右键菜单域（editor-menus.js） |
| 2782 | 3485 | 结构面板域（structure-panel.js） |
| 3486 | 3732 | 跨窗口会话复用（方案 docs/finished-plans/multi-window-session-reuse.md） |
| 3733 | 4953 | 轻量换根（方案 §4.6 / §4.9.7 F6） |
| 4954 | 6462 | 窗口模式（工作区 / 多工作区） |
| 6463 | 6528 | 命令面板动作注册表 |
| 6529 | 6973 | 菜单栏构造（menuItems 各分类 + renderDropdown + 下拉浮层开关） |
| 6974 | 7041 | 查找状态 / 输入目标判定 / 关闭浮层（快捷键分发的前置判定） |
| 7042 | 7415 | 资源管理器快捷键（复制 / 剪切 / 粘贴 / 撤销 / 全局 keydown） |
| 7416 | 7523 | 跨窗口事件接线（appEvents.onWindow：设置 / 打开目标 / 通知 / 便签 / 会话 / 文件投递 / 关窗 / 退出） |
| 7524 | 7631 | 关窗 / 退出确认（confirm-close / app-quit-request） |
| 7632 | 7703 | 浏览器标签显隐同步（resize + 定时兜底，防 WebView2 HWND 永久盖住其他视图） |
| 7704 | 8105 | Ctrl+Z 捕获拦截（ace 空栈静默时回退已保存状态）+ 全局收尾 |

## 符号索引（177 个函数/箭头 + 81 个 case 分支，按行号）
> case 分支：`ai-panel.js` 是 `executeToolInner` 的工具分发（case 名即工具名）；`main.js` 是 `menuItems` 的菜单分类。

| 行号 | 类型 | 名称 |
|---:|---|---|
| 259 | function | `formatLogArg` |
| 271 | arrow | `consoleWindowMode` |
| 282 | arrow | `terminalWindowMode` |
| 320 | function | `exportDebugConsoleLog` |
| 335 | function | `notifyConsoleWindow` |
| 346 | function | `startConsoleWindowMode` |
| 386 | function | `startTerminalWindowMode` |
| 473 | function | `logFrontend` |
| 508 | function | `refreshDeveloperMode` |
| 518 | function | `syncDevConsoleVisibility` |
| 555 | arrow | `aiFloatWindowMode` |
| 569 | arrow | `auxWindowKind` |
| 588 | function | `refreshLogPath` |
| 805 | function | `openCtxMenu` |
| 889 | function | `runAppAction` |
| 897 | case | `get_state` |
| 923 | case | `get_settings` |
| 935 | case | `get_editor` |
| 967 | case | `get_content` |
| 997 | case | `get_storage` |
| 1026 | case | `open_file` |
| 1034 | case | `open_folder` |
| 1040 | case | `activate_tab` |
| 1046 | case | `close_tab` |
| 1063 | case | `reopen_closed_tab` |
| 1067 | case | `move_tab` |
| 1078 | case | `split_open` |
| 1103 | case | `split_editor` |
| 1110 | case | `move_tab_to_group` |
| 1118 | case | `focus_editor_group` |
| 1124 | case | `merge_editor_groups` |
| 1129 | case | `set_view` |
| 1136 | case | `goto_line` |
| 1155 | case | `list_bookmarks` |
| 1158 | case | `add_bookmark` |
| 1161 | case | `remove_bookmark` |
| 1164 | case | `clear_bookmarks` |
| 1167 | case | `goto_bookmark` |
| 1170 | case | `toggle_sidebar` |
| 1174 | case | `set_sidebar_view` |
| 1183 | case | `toggle_terminal` |
| 1187 | case | `set_dock_view` |
| 1198 | case | `open_browser_tab` |
| 1206 | case | `adopt_browser_tab` |
| 1225 | case | `close_browser_tab` |
| 1236 | case | `open_memo_panel` |
| 1239 | case | `get_memo` |
| 1242 | case | `add_memo` |
| 1246 | case | `update_memo` |
| 1255 | case | `remove_memo` |
| 1258 | case | `toggle_ai_panel` |
| 1264 | case | `toggle_fullscreen` |
| 1268 | case | `toggle_always_on_top` |
| 1272 | case | `set_theme` |
| 1277 | case | `open_settings` |
| 1289 | case | `open_app_page` |
| 1295 | case | `set_setting` |
| 1343 | case | `get_settings_tree` |
| 1367 | case | `set_setting_row` |
| 1396 | case | `cognition_toggle` |
| 1415 | case | `request_desktop_control` |
| 1421 | case | `get_session_stats` |
| 1426 | case | `get_usage_stats` |
| 1431 | case | `get_permissions` |
| 1436 | case | `compact_session` |
| 1441 | case | `get_health` |
| 1446 | case | `get_activity` |
| 1476 | case | `get_patch` |
| 1489 | case | `patch_set_root` |
| 1496 | case | `patch_repreview` |
| 1507 | case | `install_plugin` |
| 1547 | case | `uninstall_plugin` |
| 1572 | case | `get_agents` |
| 1575 | case | `create_agent` |
| 1626 | case | `create_group` |
| 1648 | case | `get_groups` |
| 1661 | case | `send_group_message` |
| 1673 | case | `flash` |
| 1679 | case | `refresh_explorer` |
| 1683 | case | `reveal_in_explorer` |
| 1699 | case | `type_text` |
| 1721 | case | `press_key` |
| 1739 | case | `click` |
| 1783 | case | `screenshot` |
| 1894 | function | `allFormatDefs` |
| 1898 | function | `defaultFormatSettings` |
| 2268 | arrow | `applyCompletionSettingsToAllDocs` |
| 2757 | function | `newFileTypeMenuItems` |
| 2772 | function | `rememberScratchExt` |
| 2815 | arrow | `structureTextForDoc` |
| 2816 | arrow | `jumpToStructureNode` |
| 2817 | arrow | `getStructureWorker` |
| 2818 | arrow | `rememberStructureResult` |
| 2819 | arrow | `parseStructureCached` |
| 2820 | arrow | `scheduleStructureRefresh` |
| 2821 | arrow | `initStructurePanel` |
| 2822 | arrow | `structureTreeText` |
| 2823 | arrow | `showStructureExportMenu` |
| 2824 | arrow | `toggleStructureExportLineNums` |
| 2838 | function | `navCaptureCursor` |
| 2857 | function | `navJumpToEntry` |
| 2941 | arrow | `selectedText` |
| 2942 | arrow | `ctxCopy` |
| 2943 | arrow | `ctxCut` |
| 2944 | arrow | `ctxPaste` |
| 2945 | arrow | `ctxSelectAll` |
| 2946 | arrow | `ctxFind` |
| 2947 | arrow | `ctxFold` |
| 2948 | arrow | `showEditorMenu` |
| 2949 | arrow | `showBlankMenu` |
| 2950 | arrow | `initContextMenus` |
| 3014 | arrow | `remapPathValue` |
| 3015 | arrow | `parentFolderOf` |
| 3016 | arrow | `samePathValue` |
| 3017 | arrow | `pathWithinValue` |
| 3018 | arrow | `clipboardItems` |
| 3019 | arrow | `setFileClipboard` |
| 3020 | arrow | `applyMovedPath` |
| 3021 | arrow | `runPasteItems` |
| 3022 | arrow | `moveEntriesByDrag` |
| 3023 | arrow | `pasteFileClipboard` |
| 3024 | arrow | `openCreateEntryDialog` |
| 3025 | arrow | `newFileMenuItems` |
| 3027 | arrow | `createScratchFile` |
| 3028 | arrow | `scratchMenuItems` |
| 3029 | arrow | `applyRenamedPath` |
| 3030 | arrow | `deleteExplorerEntries` |
| 3031 | arrow | `openRenameEntryDialog` |
| 3032 | arrow | `relativePathFrom` |
| 3033 | arrow | `copyPathMenuItems` |
| 3034 | arrow | `showExplorerMenu` |
| 3038 | function | `closeReadingForEditor` |
| 3043 | function | `findDocByPath` |
| 3049 | function | `openDocDirtyByPath` |
| 3055 | function | `pickRunFile` |
| 3077 | function | `openPathsHere` |
| 3134 | function | `openInNewWindows` |
| 3143 | function | `openPaths` |
| 3164 | function | `openPath` |
| 3172 | function | `setDocReadOnly` |
| 3197 | function | `waitUntil` |
| 3211 | function | `selectLineInDoc` |
| 3292 | function | `openTargets` |
| 3306 | function | `bookmarkOverviewForUI` |
| 3310 | function | `openBookmarkList` |
| 3314 | function | `clearDocBookmarksCurrent` |
| 3328 | function | `removeBookmarkEntry` |
| 3336 | function | `jumpBookmarkEntry` |
| 3344 | function | `openDialog` |
| 3354 | function | `baseNameOf` |
| 3361 | function | `projectBadgeText` |
| 3374 | function | `displayRoot` |
| 3381 | function | `focusedSessionWorkspace` |
| 3393 | function | `renderWorkspaceCrumbs` |
| 3467 | function | `defaultFolderDir` |
| 3477 | function | `openFolderDialog` |
| 3492 | function | `syncWindowRegRegistration` |
| 3500 | function | `openFolderWorkspace` |
| 3562 | function | `openFolderSmart` |
| 3596 | function | `closeFolder` |
| 3628 | function | `applySidebarUI` |
| 3696 | function | `toggleSidebar` |
| 3702 | function | `setSidebarMode` |
| 3715 | function | `syncExplorerActive` |
| 3722 | function | `currentSessionScopeRoot` |
| 3738 | function | `switchRootLight` |
| 3786 | function | `workspaceMarkOpened` |
| 3806 | function | `syncRunButtonState` |
| 3827 | function | `initActivityBar` |
| 3877 | function | `toggleAIPanel` |
| 3893 | function | `isEditorCollapsed` |
| 3895 | function | `setEditorCollapsed` |
| 3926 | function | `toggleEditorCollapsed` |
| 3940 | function | `revealEditorForContent` |
| 3952 | function | `applyAutoCollapse` |
| 3987 | function | `aiReferencePath` |
| 4001 | function | `attachPathsToAI` |
| 4021 | function | `openAIPanelWithDraft` |
| 4033 | function | `aiReferenceFileMenuItems` |
| 4042 | function | `aiEditorReferenceMenuItems` |
| 4070 | function | `setAIPanelMode` |
| 4186 | function | `applySessionBadge` |
| 4194 | function | `ensureOrchestrationHost` |
| 4205 | function | `initAIPanel` |
| 4474 | case | `same` |
| 4476 | case | `current` |
| 4479 | case | `switchInPlace` |
| 4483 | case | `reused` |
| 4486 | case | `window` |
| 4784 | function | `toggleSidebarFilter` |
| 4799 | function | `initExplorer` |
| 4869 | function | `copyStructureTree` |
| 4878 | function | `exportStructureTree` |
| 4904 | function | `newDocumentWith` |
| 4928 | function | `newDocument` |
| 4932 | function | `openNewWindow` |
| 4942 | function | `openHarnessWindow` |
| 4965 | arrow | `WINDOW_MODE_NODE` |
| 4966 | arrow | `WINDOW_MODE_NAME` |
| 4967 | arrow | `WINDOW_MODE_ICON` |
| 4969 | function | `renderWindowMode` |
| 4991 | function | `showWindowModeMenu` |
| 5015 | function | `switchWindowMode` |
| 5106 | function | `revealActiveSessionInList` |
| 5116 | function | `activeSessionIdNow` |
| 5125 | function | `restoreActiveSessionAfterModeSwitch` |
| 5134 | function | `showInFolder` |
| 5143 | function | `copyText` |
| 5155 | function | `copyStructuredDir` |
| 5169 | function | `exportStructuredDir` |
| 5186 | function | `requestReload` |
| 5196 | function | `reloadActive` |
| 5284 | function | `saveDoc` |
| 5431 | function | `save` |
| 5436 | function | `discardDocAndReload` |
| 5447 | function | `saveAs` |
| 5453 | function | `saveAll` |
| 5612 | function | `makePatchesPane` |
| 5649 | function | `makeCognitionPage` |
| 5732 | function | `renderAppPagesNav` |
| 5736 | function | `toggleAppPagesPanel` |
| 5823 | function | `refreshExternalToolsPaneIfVisible` |
| 5835 | function | `refreshAppPagesNavIfVisible` |
| 5840 | function | `refreshCognitionPageIfVisible` |
| 5978 | arrow | `syncMaxIcon` |
| 6103 | function | `openAISessionHit` |
| 6147 | function | `refreshWindowSwitchEntries` |
| 6159 | function | `windowSwitchEntries` |
| 6177 | function | `refreshScratchEntries` |
| 6182 | function | `scratchMtimeText` |
| 6193 | function | `scratchSwitchEntries` |
| 6445 | function | `pluginEditorMenuItems` |
| 6464 | function | `flattenPaletteItems` |
| 6476 | function | `paletteActions` |
| 6530 | function | `menuItems` |
| 6536 | case | `file` |
| 6600 | case | `edit` |
| 6608 | case | `format` |
| 6628 | case | `view` |
| 6680 | case | `theme` |
| 6714 | case | `tools` |
| 6797 | case | `help` |
| 6819 | function | `renderDropdown` |
| 6888 | function | `wrapMenuActions` |
| 6902 | function | `openDropdownSubmenu` |
| 6913 | function | `closeAllMenus` |
| 6926 | function | `openMenu` |
| 6975 | function | `updateSearchState` |
| 6985 | function | `isDialogOpen` |
| 6989 | function | `isTypingTarget` |
| 7000 | function | `isPlainTextUndoTarget` |
| 7011 | function | `isExplorerUndoTarget` |
| 7015 | function | `handleExplorerUndoKey` |
| 7028 | function | `isPlainTextEntryTarget` |
| 7036 | function | `treeShortcutSelection` |
| 7525 | function | `closeReasonsText` |
| 7539 | arrow | `rememberClose` |
| 8098 | function | `memoPendingChanged` |
