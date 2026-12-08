// settings/settings-els.ts：设置页的 DOM 引用表（共享基础设施）。
//
// 从 settings-ui.ts 搬出（2026-12 P2）：它是各分节共同读的静态节点引用，属于基础设施
// 而不是某个分节的状态。单独成模块后，拆出去的分节（如下拉填充）可以直接 import，
// 不必再经 settings-ui 中转——这是「含顶层执行的分节」能否独立的前提。
//
// 存在即用（无守卫直接解引用的键）：按 index.html 静态节点断言非空；
// 可能缺席的键标成可空，调用方自行兜底。

export type SettingsUiEls = {
    fixed: HTMLInputElement;
    width: HTMLInputElement;
    widthVal: HTMLElement;
    font: HTMLInputElement;
    fontVal: HTMLElement;
    editorLineHeight: HTMLInputElement;
    editorLineHeightVal: HTMLElement | null;
    sidebarFont: HTMLInputElement;
    sidebarFontVal: HTMLElement;
    treeGuides: HTMLInputElement;
    treeCounts: HTMLInputElement;
    treeRefresh: HTMLSelectElement;
    showCadDir: HTMLInputElement;
    codeGuides: HTMLInputElement;
    alwaysOnTop: HTMLInputElement;
    codeWrap: HTMLInputElement;
    completionFiles: HTMLInputElement;
    completionSql: HTMLInputElement;
    completionLive: HTMLInputElement;
    scrollStyle: HTMLSelectElement;
    codeShotTitle: HTMLInputElement;
    codeShotLineNumbers: HTMLInputElement;
    codeShotRadius: HTMLSelectElement;
    codeShotScale: HTMLSelectElement;
    mdLineNumbers: HTMLInputElement;
    mdScrollSync: HTMLInputElement;
    settingsSearch: HTMLInputElement;
    settingsSearchResults: HTMLElement;
    mdPreviewWidth: HTMLSelectElement;
    mdImageLocation: HTMLSelectElement;
    mdImagePath: HTMLSelectElement;
    mdImageDir: HTMLInputElement;
    autoCheckUpdate: HTMLInputElement;
    treeExpand: HTMLSelectElement;
    showBanners: HTMLInputElement;
    autoSave: HTMLInputElement;
    openMode: HTMLSelectElement;
    closeAction: HTMLSelectElement;
    codeStyle: HTMLSelectElement;
    iconTheme: HTMLSelectElement;
    tabClose: HTMLSelectElement;
    dblClickClose: HTMLInputElement;
    shiftClickClose: HTMLInputElement;
    uiFont: HTMLSelectElement;
    uiCjkFont: HTMLSelectElement;
    editorFontFamily: HTMLSelectElement;
    editorCjkFont: HTMLSelectElement;
    memoFont: HTMLSelectElement;
    writingMode: HTMLInputElement;
    writingFont: HTMLSelectElement;
    writingFontSize: HTMLInputElement;
    writingFontSizeVal: HTMLElement;
    writingPaper: HTMLSelectElement;
    writingLineNumbers: HTMLInputElement;
    writingTypewriter: HTMLInputElement;
    writingFocus: HTMLInputElement;
    writingDailyGoal: HTMLInputElement;
    aiChatFontEn: HTMLSelectElement;
    aiChatFontCjk: HTMLSelectElement;
    aiChatCodeFont: HTMLSelectElement;
    fileAssoc: HTMLInputElement | null;
    contextMenu: HTMLInputElement;
    agentSkill: HTMLInputElement | null;
    skillDirs: HTMLElement | null;
    exePath: HTMLElement;
    refreshIntegration: HTMLElement | null;
    developerMode: HTMLInputElement;
    openLogs: HTMLElement | null;
    logPath: HTMLElement | null;
    activityLog: HTMLInputElement | null;
    activityRetention: HTMLInputElement | null;
    openActivity: HTMLElement | null;
    exportActivityJson: HTMLElement | null;
    exportActivityCsv: HTMLElement | null;
    clearActivity: HTMLElement | null;
};

export const elsSettings: SettingsUiEls = {
    // 存在即用（无守卫直接解引用的键）：按 index.html 静态节点断言非空
    fixed:  (document.getElementById('opt-fixed-keys')) as (HTMLInputElement),
    width:  (document.getElementById('opt-key-width')) as (HTMLInputElement),
    widthVal:  (document.getElementById('opt-key-width-val')) as (HTMLElement),
    font:  (document.getElementById('opt-font-size')) as (HTMLInputElement),
    fontVal:  (document.getElementById('opt-font-size-val')) as (HTMLElement),
    editorLineHeight:  (document.getElementById('opt-editor-line-height')) as (HTMLInputElement),
    editorLineHeightVal: document.getElementById('opt-editor-line-height-val'),
    sidebarFont:  (document.getElementById('opt-sidebar-font')) as (HTMLInputElement),
    sidebarFontVal:  (document.getElementById('opt-sidebar-font-val')) as (HTMLElement),
    treeGuides:  (document.getElementById('opt-tree-guides')) as (HTMLInputElement),
    treeCounts:  (document.getElementById('opt-tree-counts')) as (HTMLInputElement),
    treeRefresh:  (document.getElementById('opt-tree-refresh')) as (HTMLSelectElement),
    showCadDir:  (document.getElementById('opt-show-cad-dir')) as (HTMLInputElement),
    codeGuides:  (document.getElementById('opt-code-guides')) as (HTMLInputElement),
    alwaysOnTop:  (document.getElementById('opt-always-on-top')) as (HTMLInputElement),
    codeWrap:  (document.getElementById('opt-code-wrap')) as (HTMLInputElement),
    completionFiles:  (document.getElementById('opt-completion-files')) as (HTMLInputElement),
    completionSql:  (document.getElementById('opt-completion-sql')) as (HTMLInputElement),
    completionLive:  (document.getElementById('opt-completion-live')) as (HTMLInputElement),
    scrollStyle:  (document.getElementById('opt-scroll-style')) as (HTMLSelectElement),
    codeShotTitle:  (document.getElementById('opt-code-shot-title')) as (HTMLInputElement),
    codeShotLineNumbers:  (document.getElementById('opt-code-shot-line-numbers')) as (HTMLInputElement),
    codeShotRadius:  (document.getElementById('opt-code-shot-radius')) as (HTMLSelectElement),
    codeShotScale:  (document.getElementById('opt-code-shot-scale')) as (HTMLSelectElement),
    mdLineNumbers:  (document.getElementById('opt-md-line-numbers')) as (HTMLInputElement),
    mdScrollSync:  (document.getElementById('opt-md-scroll-sync')) as (HTMLInputElement),
    settingsSearch:  (document.getElementById('settings-search')) as (HTMLInputElement),
    settingsSearchResults:  (document.getElementById('settings-search-results')) as (HTMLElement),
    mdPreviewWidth:  (document.getElementById('opt-md-preview-width')) as (HTMLSelectElement),
    mdImageLocation: (document.getElementById('opt-md-image-location')) as (HTMLSelectElement),
    mdImagePath:     (document.getElementById('opt-md-image-path')) as (HTMLSelectElement),
    mdImageDir:      (document.getElementById('opt-md-image-dir')) as (HTMLInputElement),
    autoCheckUpdate:  (document.getElementById('opt-auto-update')) as (HTMLInputElement),
    treeExpand:  (document.getElementById('opt-tree-expand')) as (HTMLSelectElement),
    showBanners:  (document.getElementById('opt-show-banners')) as (HTMLInputElement),
    autoSave:  (document.getElementById('opt-auto-save')) as (HTMLInputElement),
    openMode:  (document.getElementById('opt-open-mode')) as (HTMLSelectElement),
    closeAction:  (document.getElementById('opt-close-action')) as (HTMLSelectElement),
    // 字体类下拉在 change 回调闭包里二次解引用，非空注解免去闭包重窄化
    codeStyle:  (document.getElementById('opt-code-style')) as (HTMLSelectElement),
    iconTheme:  (document.getElementById('opt-icon-theme')) as (HTMLSelectElement),
    tabClose:  (document.getElementById('opt-tab-close')) as (HTMLSelectElement),
    dblClickClose:  (document.getElementById('opt-dblclick-close')) as (HTMLInputElement),
    shiftClickClose:  (document.getElementById('opt-shiftclick-close')) as (HTMLInputElement),
    uiFont:  (document.getElementById('opt-ui-font')) as (HTMLSelectElement),
    uiCjkFont:  (document.getElementById('opt-ui-cjk-font')) as (HTMLSelectElement),
    editorFontFamily:  (document.getElementById('opt-editor-font')) as (HTMLSelectElement),
    editorCjkFont:  (document.getElementById('opt-editor-cjk-font')) as (HTMLSelectElement),
    memoFont:  (document.getElementById('opt-memo-font')) as (HTMLSelectElement),
    writingMode:  (document.getElementById('opt-writing-mode')) as (HTMLInputElement),
    writingFont:  (document.getElementById('opt-writing-font')) as (HTMLSelectElement),
    writingFontSize:  (document.getElementById('opt-writing-size')) as (HTMLInputElement),
    writingFontSizeVal:  (document.getElementById('opt-writing-size-val')) as (HTMLElement),
    writingPaper:  (document.getElementById('opt-writing-paper')) as (HTMLSelectElement),
    writingLineNumbers:  (document.getElementById('opt-writing-line-numbers')) as (HTMLInputElement),
    writingTypewriter:  (document.getElementById('opt-writing-typewriter')) as (HTMLInputElement),
    writingFocus:  (document.getElementById('opt-writing-focus')) as (HTMLInputElement),
    writingDailyGoal:  (document.getElementById('opt-writing-goal')) as (HTMLInputElement),
    aiChatFontEn:  (document.getElementById('ai-opt-chatfont-en')) as (HTMLSelectElement),
    aiChatFontCjk:  (document.getElementById('ai-opt-chatfont-cjk')) as (HTMLSelectElement),
    aiChatCodeFont:  (document.getElementById('ai-opt-chatfont-code')) as (HTMLSelectElement),
    fileAssoc:  (document.getElementById('opt-file-assoc')) as (HTMLInputElement | null),
    contextMenu:  (document.getElementById('opt-context-menu')) as (HTMLInputElement),
    agentSkill:  (document.getElementById('opt-agent-skill')) as (HTMLInputElement | null),
    skillDirs: document.getElementById('opt-skill-dirs'),
    exePath:  (document.getElementById('opt-exe-path')) as (HTMLElement),
    refreshIntegration: document.getElementById('opt-refresh-integration'),
    developerMode:  (document.getElementById('opt-developer-mode')) as (HTMLInputElement),
    openLogs: document.getElementById('opt-open-logs'),
    logPath: document.getElementById('opt-log-path'),
    activityLog:  (document.getElementById('opt-activity-log')) as (HTMLInputElement | null),
    activityRetention:  (document.getElementById('opt-activity-retention')) as (HTMLInputElement | null),
    // 「操作记录」四键已迁应用页面标签页，index.html 无对应元素，恒为 null
    openActivity: document.getElementById('opt-open-activity'),
    exportActivityJson: document.getElementById('opt-export-activity-json'),
    exportActivityCsv: document.getElementById('opt-export-activity-csv'),
    clearActivity: document.getElementById('opt-clear-activity'),
};

// 对话框族的 DOM 引用表（settings-dialogs / 设置页共用）。
// 值类型用 any：与 shell/dom-refs.ts 的 els 同理——表里混着 input / button / div，
// 各有的属性不同，没有单一 HTMLElement 类型能覆盖。元素存在性由 index.html 保证
// （这些 id 都静态存在），原先标 | null 让每个消费方都要兜底，反而淹没了真问题。
export const elsDialogs: Record<string, any> = {
    mask: document.getElementById('dialog-mask'),
    settings: document.getElementById('dlg-settings'),
    confirm: document.getElementById('dlg-confirm'),
    confirmText: document.getElementById('dlg-confirm-text'),
    confirmOk: document.getElementById('btn-discard'),
    closeConfirm: document.getElementById('dlg-close-confirm'),
    closeConfirmText: document.getElementById('dlg-close-confirm-text'),
    closeConfirmDetail: document.getElementById('dlg-close-confirm-detail'),
    closeConfirmRemember: document.getElementById('close-confirm-remember'),
    closeExit: document.getElementById('btn-close-exit'),
    closeTray: document.getElementById('btn-close-tray'),
    closeCancel: document.getElementById('btn-close-cancel'),
    conflict: document.getElementById('dlg-save-conflict'),
    runDirty: document.getElementById('dlg-run-dirty'),
    runDirtyText: document.getElementById('dlg-run-dirty-text'),
    runDirtySave: document.getElementById('btn-run-dirty-save'),
    runDirtyTemp: document.getElementById('btn-run-dirty-temp'),
    runDirtyCancel: document.getElementById('btn-run-dirty-cancel'),
    runDirtyRemember: document.getElementById('run-dirty-remember'),
    runConfirm: document.getElementById('dlg-run-confirm'),
    runConfirmText: document.getElementById('dlg-run-confirm-text'),
    runConfirmOk: document.getElementById('btn-run-confirm-ok'),
    runConfirmCancel: document.getElementById('btn-run-confirm-cancel'),
    conflictText: document.getElementById('dlg-save-conflict-text'),
    conflictReload: document.getElementById('btn-conflict-reload'),
    conflictOverwrite: document.getElementById('btn-conflict-overwrite'),
    conflictCancel: document.getElementById('btn-conflict-cancel'),
    name: document.getElementById('dlg-name'),
    nameTitle: document.getElementById('dlg-name-title'),
    nameLabel: document.getElementById('dlg-name-label'),
    nameInput: document.getElementById('dlg-name-input'),
    nameError: document.getElementById('dlg-name-error'),
    nameOk: document.getElementById('btn-name-ok'),
    goto: document.getElementById('dlg-goto'),
    gotoInput: document.getElementById('dlg-goto-input'),
    gotoError: document.getElementById('dlg-goto-error'),
    props: document.getElementById('dlg-props'),
    propsGrid: document.getElementById('dlg-props-grid'),
    update: document.getElementById('dlg-update'),
    updateStatus: document.getElementById('dlg-update-status'),
    updateProgress: document.getElementById('dlg-update-progress'),
    updateProgressBar: document.getElementById('dlg-update-progress-bar'),
    updateProgressText: document.getElementById('dlg-update-progress-text'),
    updateNotes: document.getElementById('dlg-update-notes'),
    updateDownload: document.getElementById('btn-update-download'),
    updatePage: document.getElementById('btn-update-page'),
    updatePageText: document.getElementById('btn-update-page-text'),
    writing: document.getElementById('dlg-writing'),
    writingToday: document.getElementById('dlg-writing-today'),
    writingSession: document.getElementById('dlg-writing-session'),
    writingSpeed: document.getElementById('dlg-writing-speed'),
    writingTotal: document.getElementById('dlg-writing-total'),
    writingGoalBar: document.getElementById('dlg-writing-goalbar'),
    writingGoalFill: document.getElementById('dlg-writing-goalfill'),
    writingGoalInput: document.getElementById('dlg-writing-goal-input'),
    writingName: document.getElementById('dlg-writing-name'),
    writingNameText: document.getElementById('dlg-writing-name-text'),
    writingNameGender: document.getElementById('opt-writing-name-gender'),
};
