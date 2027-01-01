// settings/settings-normalize.ts：设置初始化的「旧键迁移 + 归一化」纯逻辑。
//
// 从 main.ts 模块顶层（原 883–1073）搬出。搬出的理由不是行数，而是这段代码
// 只能整体跑、无法单测：它做的全是「把坏配置静默修好」，出错的唯一表现是
// 「某个设置莫名其妙回到默认」。抽成纯函数后可以断言幂等与迁移方向。
//
// 边界（改之前务必先读）：
// - **不修改入参**：stored 是调用方从 localStorage 解析出的对象，可能还有别的
//   持有者；这里统一深拷贝到新对象再改。
// - **只做配置形态归一**：不碰 DOM、不读 window、不直接调用 keymap。视口宽度
//   与键位索引切换经 deps 注入，副作用由调用方显式执行。
// - **跨区依赖注入**：normalizeNewFileMenu 来自 explorer 域，settings 与它同层，
//   arch-policy R2 禁止直接 import，只能由组合根注入。
import {formatDefs, defaultFormatSettings} from '../../core/format-settings.ts';
import {normalizeScratchExt} from '../../core/scratch.ts';
import {migrateLegacyTheme} from '../../core/theme/theme-model.ts';
import {normalizeMdPreviewWidth} from '../../core/md-preview-width.ts';
import {isValidKeyStyleId, DEFAULT_KEY_STYLE} from '../../core/keybindings.ts';
import {WRITING_FONTS, WRITING_PAPERS} from '../../core/writing.ts';
import {CODE_SHOT_RADII, CODE_SHOT_SCALES} from '../../core/code-shot.ts';
import {normalizeComposerDisplay} from '../../core/ai-settings/composer-display.ts';
import {normalizeChatVisualMode} from '../../core/ai-settings/chat-visual-mode.ts';

export interface UiFontFace {
    id: string;
    name?: string;
    family?: string;
}

export interface SettingsNormalizeDeps {
    /** 默认设置（含 newFileMenu 默认值；由组合根用 createDefaultSettings 生成）。 */
    defaults: any;
    /** localStorage 解析出的已存配置；损坏时传 {}。 */
    stored: any;
    uiFonts: ReadonlyArray<UiFontFace>;
    editorFonts: ReadonlyArray<UiFontFace>;
    cjkFonts: ReadonlyArray<UiFontFace>;
    /** explorer 域的归一化（同层跨区，经组合根注入）。 */
    normalizeNewFileMenu: (value: any) => any;
    /** 把键位索引切到生效风格（原 keymap.setStyle 的副作用）。 */
    setKeyStyle: (id: string) => void;
    /** 视口宽度（AI 面板宽度上限按它算）。 */
    viewportWidth: number;
}

/**
 * 归一化设置：合并默认值 → 旧键迁移 → 逐字段白名单/夹取 → 主题迁移。
 * 返回新对象，不改 deps.stored。
 */
export function normalizeSettings(deps: SettingsNormalizeDeps): any {
    // 深拷贝：后续大量就地改写，不能污染调用方的 stored
    let s: any = JSON.parse(JSON.stringify(deps.defaults));
    const stored = deps.stored || {};
    try {
        s = {...s, ...stored};
        s.formatSettings = {...defaultFormatSettings(), ...(stored.formatSettings || {})};
        for (const f of formatDefs) {
            s.formatSettings[f.id] = {...defaultFormatSettings()[f.id], ...(s.formatSettings[f.id] || {})};
        }
        const fineInjectKeys = ['aiInjectRoot', 'aiInjectActiveFile', 'aiInjectCaret', 'aiInjectViewport', 'aiInjectOpenFiles',
            'aiInjectMemory', 'aiInjectSkills', 'aiInjectPreferences'];
        if (stored.aiInjectContext === false && !fineInjectKeys.some((key) => Object.prototype.hasOwnProperty.call(stored, key))) {
            for (const key of fineInjectKeys) s[key] = false;
        }
    } catch (e) {}

    // 命名迁移：preCommands / preCommandsEnabled → lifecycleHooks / lifecycleHooksEnabled
    // （旧名 pre-command 只表达「前置命令」，与 10 个生命周期事件不符）。只在旧键存在时搬一次，
    // 已写新键的配置不被覆盖；旧键一律删除，避免两套字段长期并存。
    if (Object.prototype.hasOwnProperty.call(s, 'preCommands')) {
        if (!Array.isArray(s.lifecycleHooks) && Array.isArray(s.preCommands)) {
            s.lifecycleHooks = s.preCommands;
        }
        delete s.preCommands;
    }
    if (Object.prototype.hasOwnProperty.call(s, 'preCommandsEnabled')) {
        if (s.lifecycleHooksEnabled === undefined) s.lifecycleHooksEnabled = s.preCommandsEnabled;
        delete s.preCommandsEnabled;
    }
    // 新建菜单配置：损坏 / 旧版残留字段一律归一化，不让它把右键菜单搞成空白
    s.newFileMenu = deps.normalizeNewFileMenu(s.newFileMenu);
    // 临时草稿的默认扩展名：非法的旧值（含手工改坏的 localStorage）回落到 .md
    s.scratchExt = normalizeScratchExt(s.scratchExt);
    // 主题体系重构：旧版 9 套界面主题降级为代码主题 —— 迁移成 深色/浅色
    // UI 主题 + 对应代码主题（映射单一来源 code-styles.js，index.html 启动脚本有同表副本）；
    // 未知主题（可能是已卸载插件注册的）先保留，等插件加载后 CSS 生效
    const legacyThemeMigration = migrateLegacyTheme(s.theme, s.codeStyle);
    if (legacyThemeMigration) {
        s.theme = legacyThemeMigration.theme;
        s.codeStyle = legacyThemeMigration.codeStyle;
    }
    if (!deps.uiFonts.some((f) => f.id === s.uiFont)) s.uiFont = 'system';
    // 界面字体出厂默认调整（Inter → Segoe UI）：Inter 的拉丁字面与微软雅黑比例不搭（英文看着比中文
    // 大一号），出厂改为 Windows 原生「Segoe UI + 微软雅黑」。存量配置仍停在旧出厂值 inter 的跟一次，
    // 用户显式选过别的档不动；迁移只跑一次（flag 落进配置，之后不再干预）。
    if (s.uiFontSegoeDefaultMigrated !== true) {
        if (s.uiFont === 'inter') s.uiFont = 'system';
        s.uiFontSegoeDefaultMigrated = true;
    }
    // 设置窗口形态出厂默认从「主窗口内置弹窗（过渡期 false）」改为「独立设置窗口（true）」：
    // 存量配置里由旧默认落盘的 false 跟着迁一次；迁移只跑一次（flag 落进配置），之后用户在开关里显式关闭不再被干预。
    if (s.settingsWindowDefaultMigrated !== true) {
        if (s.useSeparateSettingsWindow === false) s.useSeparateSettingsWindow = true;
        s.settingsWindowDefaultMigrated = true;
    }
    // 快捷键风格：非法值回落默认，并把运行时索引切到生效风格（按键链查表用）。
    if (!isValidKeyStyleId(s.keyStyle)) s.keyStyle = DEFAULT_KEY_STYLE;
    deps.setKeyStyle(s.keyStyle);
    if (!deps.editorFonts.some((f) => f.id === s.editorFontFamily)) s.editorFontFamily = 'jetbrains';
    // 编辑器行高倍数：非法值回落 1.5，夹在 1.2–2（与设置滑块范围一致）
    s.editorLineHeight = Math.min(2, Math.max(1.2, Number(s.editorLineHeight) || 1.5));
    if (!deps.cjkFonts.some((f) => f.id === s.uiCjkFont)) s.uiCjkFont = 'auto';
    if (!deps.cjkFonts.some((f) => f.id === s.editorCjkFont)) s.editorCjkFont = 'auto';
    s.autoSave = !!s.autoSave;
    // openMode 仅支持 tab：「一个文件一个窗口」在 v3 一进程多窗口下会造成同工作区
    // 双开，轻量查看窗评估前禁用（用户裁定）；旧配置里的 window 值回落。
    s.openMode = 'tab';
    // 关闭行为（ask 每次询问 / exit 直接退出 / tray 最小化到托盘）：非法值回落退出——藏窗口是不可见的坑，
    // 宁可退出也不要让用户找不到程序。真相在后端 config.json（见 SetCloseAction）。
    if (s.closeAction !== 'tray' && s.closeAction !== 'ask' && s.closeAction !== 'exit') s.closeAction = 'exit';
    if (s.sidebarMode !== 'list') s.sidebarMode = 'tree';
    // sidebarView 白名单放行 'maven'：触发判定异步，识别失败时面板自动退回 files（兜底见方案 §5.3）
    if (!['files', 'git', 'structure', 'chats', 'maven'].includes(s.sidebarView)) s.sidebarView = 'files';
    s.showSidebar = !!s.showSidebar;
    s.treeGuides = !!s.treeGuides;
    s.treeCounts = !!s.treeCounts;
    s.showCadDir = s.showCadDir !== false;
    s.codeGuides = !!s.codeGuides;
    s.alwaysOnTop = !!s.alwaysOnTop;
    // 存储自动清理：取值白名单与设置页下拉一致，非法值回落默认
    s.storageAutoClean = s.storageAutoClean === true;
    if (![1, 3, 7, 30, 0].includes(Number(s.storageAutoCleanDays))) s.storageAutoCleanDays = 7;
    if (![100, 200, 500, 1024, 2048, 0].includes(Number(s.storageAutoCleanMB))) s.storageAutoCleanMB = 500;
    s.storageAutoCleanDays = Number(s.storageAutoCleanDays);
    s.storageAutoCleanMB = Number(s.storageAutoCleanMB);
    s.treeRefreshInterval = Number(s.treeRefreshInterval);
    if (![0, 1, 2, 3, 5, 10].includes(s.treeRefreshInterval)) s.treeRefreshInterval = 3;
    s.terminalHeight = Math.min(2000, Math.max(120, Number(s.terminalHeight) || 240));
    s.sidebarWidth = Math.min(500, Math.max(160, Number(s.sidebarWidth) || 264));
    s.codeWrap = !!s.codeWrap;
    s.codeShotTitle = !!s.codeShotTitle;
    s.codeShotLineNumbers = s.codeShotLineNumbers !== false;
    if (!CODE_SHOT_RADII.includes(s.codeShotRadius)) s.codeShotRadius = 10;
    if (!CODE_SHOT_SCALES.includes(s.codeShotScale)) s.codeShotScale = 2;
    s.mdLineNumbers = !!s.mdLineNumbers;
    s.mdImageLocation = s.mdImageLocation === 'appdata' ? 'appdata' : 'doc';
    s.mdImagePath = s.mdImagePath === 'absolute' ? 'absolute' : 'relative';
    s.mdImageDir = typeof s.mdImageDir === 'string' ? s.mdImageDir : 'assets';
    s.mdScrollSync = s.mdScrollSync !== false;
    s.writingMode = !!s.writingMode;
    if (!WRITING_FONTS.some((f) => f.id === s.writingFont)) s.writingFont = 'kaiti';
    s.writingFontSize = Math.min(22, Math.max(12, Number(s.writingFontSize) || 16));
    if (!WRITING_PAPERS.some((p) => p.id === s.writingPaper)) s.writingPaper = 'off';
    s.writingLineNumbers = !!s.writingLineNumbers;
    s.writingTypewriter = s.writingTypewriter !== false;
    s.writingFocus = s.writingFocus !== false;
    s.writingDailyGoal = Math.max(0, Number(s.writingDailyGoal) || 0);
    // Markdown 预览宽度：白名单归一 + 一次性迁移（旧默认「跟随」/ 920px → 自动档），逻辑在 core 模块内
    normalizeMdPreviewWidth(s);
    if (!['auto', '0', '720', '860', '920', '1100', '1300'].includes(String(s.aiFullscreenWidth))) s.aiFullscreenWidth = 'auto';
    if (s.aiWidthAutoDefaultMigrated !== true) {
        // 旧版默认是「跟随」；自动模式引入后，未显式选过固定宽度的用户迁到新默认
        if (String(s.aiFullscreenWidth) === '0') s.aiFullscreenWidth = 'auto';
        s.aiWidthAutoDefaultMigrated = true;
    }
    s.autoCheckUpdate = s.autoCheckUpdate !== false;
    s.structureExportLineNums = !!s.structureExportLineNums;
    if (!s.langEnv || typeof s.langEnv !== 'object') s.langEnv = {};
    s.runCwd = s.runCwd === 'workspace' ? 'workspace' : 'file';
    if (!['ask', 'save', 'temp'].includes(s.runDirtyMode)) s.runDirtyMode = 'ask';
    if (!s.runArgs || typeof s.runArgs !== 'object') s.runArgs = {};
    if (!s.runConfigs || typeof s.runConfigs !== 'object') s.runConfigs = {};
    if (!Array.isArray(s.runProfiles)) s.runProfiles = [];
    if (typeof s.runActiveProfile !== 'string') s.runActiveProfile = '';
    // 窗口模式只认两个值；历史配置缺字段 / 脏值一律回落单工作区（默认形态）
    if (s.windowMode !== 'multi') s.windowMode = 'single';
    if (!Array.isArray(s.runConfirmSeen)) s.runConfirmSeen = [];
    if (!s.mavenFlags || typeof s.mavenFlags !== 'object' || Array.isArray(s.mavenFlags)) s.mavenFlags = {};
    s.splitRatio = Number(s.splitRatio);
    if (!Number.isFinite(s.splitRatio)) s.splitRatio = 0.5;
    s.splitRatio = Math.min(0.85, Math.max(0.15, s.splitRatio));
    s.treeExpandDefault = s.treeExpandDefault === 'collapse' ? 'collapse' : 'expand';
    s.showBanners = s.showBanners !== false;
    s.readOnlyMode = !!s.readOnlyMode;
    if (!['always', 'hover', 'none'].includes(s.tabCloseMode)) s.tabCloseMode = 'hover';
    s.dblClickClose = !!s.dblClickClose;
    s.shiftClickClose = s.shiftClickClose !== false;
    s.sidebarFont = Number(s.sidebarFont);
    if (!Number.isFinite(s.sidebarFont)) s.sidebarFont = 12.5;
    s.sidebarFont = Math.min(20, Math.max(10, s.sidebarFont));
    s.aiPanelOpen = !!s.aiPanelOpen;
    // 上限不写死：大屏分屏用 AI 面板常要拖到半屏宽（视口 60%，至少 640）
    s.aiPanelWidth = Math.min(Math.max(640, Math.round(deps.viewportWidth * 0.6)), Math.max(280, Number(s.aiPanelWidth) || 380));
    s.aiSummaryOpen = !!s.aiSummaryOpen;
    s.aiSummaryWidth = Math.min(440, Math.max(250, Number(s.aiSummaryWidth) || 300));
    s.aiFloatMode = ['dock', 'fullscreen'].includes(s.aiFloatMode) ? s.aiFloatMode : 'dock';
    // AI 面板停靠侧（dock 分屏模式下与内容区互换左右）：出厂默认 右 → 左（2026-12-28）。
    // 停在旧出厂值 right 的存量配置跟一次，迁移 flag 只跑一次；之后用户手动选右侧不被覆盖。
    if (s.aiPanelSideLeftDefaultMigrated !== true) {
        if (s.aiPanelSide !== 'left') s.aiPanelSide = 'left';
        s.aiPanelSideLeftDefaultMigrated = true;
    }
    s.aiPanelSide = s.aiPanelSide === 'right' ? 'right' : 'left';
    s.aiSendKey = s.aiSendKey === 'ctrl-enter' ? 'ctrl-enter' : 'enter';
    Object.assign(s, normalizeComposerDisplay(s));
    // composer 历史输入召回：只保留启停开关，键位固定 ↑/↓（2026-12-28 移除键位自定义；强制归一回默认，清掉存量自定义值防残留）
    s.aiComposerHistory = s.aiComposerHistory !== false;
    s.aiComposerHistoryPrevKey = 'ArrowUp';
    s.aiComposerHistoryNextKey = 'ArrowDown';
    // 长文本粘贴模式（两档，非法值含存量 collapse 回落 attachment）
    s.aiLongPaste = s.aiLongPaste === 'off' ? 'off' : 'attachment';
    // 出厂字号调整（编辑器 13 → 15、聊天 13 → 14）：存量配置里仍停在旧出厂值的各跟一次，
    // 用户显式选过别的值不动；迁移只跑一次（flag 落进 localStorage，之后不再干预）。
    if (s.fontDefaults15Migrated !== true) {
        if (Number(s.editorFont) === 13) s.editorFont = 15;
        if (Number(s.aiChatFont) === 13) s.aiChatFont = 14;
        s.fontDefaults15Migrated = true;
    }
    s.aiChatFont = Math.min(32, Math.max(10, Number(s.aiChatFont) || 15));
    // AI 面板字号出厂默认 14 → 15：停在旧出厂值 14 的存量配置跟一次（与上面 fontDefaults15Migrated
    // 同一口径：用户显式选过别的值不动，flag 只跑一次）。
    if (s.aiChatFont15Migrated !== true) {
        if (Number(s.aiChatFont) === 14) s.aiChatFont = 15;
        s.aiChatFont15Migrated = true;
    }
    for (const key of ['aiChatFontEn', 'aiChatFontCjk', 'aiChatCodeFont']) {
        if (typeof s[key] !== 'string' || !s[key]) s[key] = 'follow';
    }
    s.aiShowThinking = s.aiShowThinking !== false;
    s.aiShowUsage = s.aiShowUsage !== false;
    s.aiShowQuotaPill = s.aiShowQuotaPill === true;
    s.aiAssistantCard = s.aiAssistantCard === true;
    // AI 回答里把 svg / html 围栏渲染成可视化卡片（默认开；关闭后按普通代码块显示）
    s.aiInlineWidgets = s.aiInlineWidgets !== false;
    s.aiWidgetModel = s.aiWidgetModel !== false;
    s.aiWidgetChart = s.aiWidgetChart !== false;
    s.aiWidgetHtml = s.aiWidgetHtml !== false;
    // 新聊天会话的默认配图档（较多 / 适中 / 较少 / 禁用）；非法或缺失回落「较多」
    s.aiChatVisualMode = normalizeChatVisualMode(s.aiChatVisualMode);
    // 任务清单默认展开（默认关 = 收起成一行进度摘要）
    s.aiTodosDefaultExpanded = s.aiTodosDefaultExpanded === true;
    // AI 工作时自动收起编辑区（默认关；存量配置缺该键即视为关，不会悄悄改布局）
    s.aiAutoCollapseEditor = s.aiAutoCollapseEditor === true;
    // AI 过程区始终折叠（默认关；存量配置缺该键即视为关，不改变既有展开习惯）
    s.aiAlwaysCollapse = s.aiAlwaysCollapse === true;
    // 过程步骤样式（默认 'quote' 引用块；白名单外的值一律回落，避免旧配置 / 手改写坏渲染分支）
    s.aiToolChainStyle = s.aiToolChainStyle === 'card' ? 'card' : 'quote';
    // 新标签页打开时自动展开编辑区（默认开；存量配置缺该键即视为开）
    s.editorExpandOnNewTab = s.editorExpandOnNewTab !== false;
    s.aiMaxSessions = Math.min(500, Math.max(2, Number(s.aiMaxSessions) || 50));
    s.aiAgentsBudgetKb = Math.min(512, Math.max(8, Math.round(Number(s.aiAgentsBudgetKb) || 64)));
    s.aiInjectContext = s.aiInjectContext !== false;
    for (const key of ['aiInjectRoot', 'aiInjectActiveFile', 'aiInjectCaret', 'aiInjectViewport', 'aiInjectOpenFiles',
        'aiInjectTimeContext',
        'aiInjectAgentsMd', 'aiInjectMemory', 'aiInjectSkills', 'aiInjectPreferences', 'aiInjectEnvVars',
        // 个性化总开关：名字是身份信息不是上下文注入，故意不进上面的 fineInjectKeys 迁移语义
        'aiInjectPersona']) {
        s[key] = s[key] !== false;
    }
    // 阅读模式设置归一化（§14.1）
    if (!['songti', 'kaiti', 'yahei', 'dengxian', 'system'].includes(s.readingFont)) s.readingFont = 'songti';
    s.readingFontSize = Math.min(28, Math.max(16, Number(s.readingFontSize) || 19));
    s.readingLineHeight = Math.min(2.2, Math.max(1.6, Number(s.readingLineHeight) || 1.9));
    s.readingPageWidth = Math.min(56, Math.max(32, Number(s.readingPageWidth) || 42));
    s.readingParagraphGap = Math.min(1.2, Math.max(0, Number(s.readingParagraphGap) || 0.6));
    s.readingIndent = !!s.readingIndent;
    if (!['auto', 'paper', 'sepia', 'light', 'dark'].includes(s.readingTheme)) s.readingTheme = 'auto';
    s.readingJoinSoftLines = s.readingJoinSoftLines !== false;
    s.readingContinuous = !!s.readingContinuous;
    s.readingPaged = !!s.readingPaged;
    s.readingTocDepth = Math.min(4, Math.max(1, Number(s.readingTocDepth) || 2));
    s.readingRestoreSession = s.readingRestoreSession !== false;
    s.readingTtsRate = Math.min(2, Math.max(0.5, Number(s.readingTtsRate) || 1));
    s.readingTtsAutoNext = s.readingTtsAutoNext !== false;
    if (!s.csvTableMigrated) {
        s.formatSettings.csv.view = 'table';
        s.csvTableMigrated = true;
    }
    if (!['table', 'tree', 'text'].includes(s.formatSettings.csv.view)) {
        s.formatSettings.csv.view = 'table';
    }
    if (!['split', 'preview', 'code', 'text'].includes(s.formatSettings.markdown.view)) {
        s.formatSettings.markdown.view = 'preview';
    }
    return s;
}
