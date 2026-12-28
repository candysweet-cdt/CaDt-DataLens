// core/format-settings.ts：格式默认值与默认设置数据（main.js 拆分 MB2）。
// 纯数据 + 纯函数，无 DOM、无宿主闭包；newFileMenu 由宿主经 deps 注入，避免 core→explorer 反向依赖。
import {pluginFormats} from './formats.ts';
import {CODE_STYLE_AUTO} from './theme/theme-model.ts';
import {DEFAULT_KEY_STYLE} from './keybindings.ts';

export const formatDefs = [
    {id: 'json', name: 'JSON'},
    {id: 'jsonl', name: 'JSONL'},
    {id: 'yaml', name: 'YAML'},
    {id: 'xml', name: 'XML'},
    {id: 'csv', name: 'CSV'},
    {id: 'toml', name: 'TOML'},
    {id: 'ini', name: 'INI/Properties'},
    {id: 'markdown', name: 'Markdown'},
    // 代码语言组（formats.js 里与 text 拆开）：indent/view 为该组默认值
    {id: 'python', name: 'Python', indent: '4', view: 'code'},
    {id: 'golang', name: 'Go', indent: 'tab', view: 'code'},
    {id: 'cadt', name: 'CaDt', indent: '4', view: 'code'},
    {id: 'web', name: 'Web 前端', indent: '2', view: 'code'},
    {id: 'clang', name: 'C/C++', indent: '4', view: 'code'},
    {id: 'jvm', name: 'Java/Kotlin/C#', indent: '4', view: 'code'},
    {id: 'shell', name: 'Shell/Batch', indent: '4', view: 'code'},
    {id: 'script', name: 'Ruby/PHP/Lua 等', indent: '4', view: 'code'},
    {id: 'sql', name: 'SQL', indent: '4', view: 'code'},
    {id: 'text', name: '纯文本', view: 'code'},
];

export function allFormatDefs(): Array<{id: string; name: string; indent?: string; view?: string}> {
    return formatDefs.concat(pluginFormats.map((f) => ({id: f.id as string, name: f.name as string})));
}

export function defaultFormatSettings() {
    return Object.fromEntries(formatDefs.map((f) => [f.id, {
        encoding: 'auto',
        indent: f.indent || '2',
        eol: 'follow',
        view: f.id === 'csv' ? 'table' : f.id === 'markdown' ? 'preview' : f.view || 'tree',
    }]));
}

// defaultSettings 工厂：newFileMenu 经 deps 注入（explorer 域），其余为纯默认值。
export function createDefaultSettings(deps: {defaultNewFileMenu: () => any}) {
    return {
        fixedKeys: true,
        autoSave: false,
        openMode: 'tab',
        // 点窗口 X 的行为：ask 每次询问（默认）/ exit 直接退出 / tray 最小化到托盘（后端 config.json 为真源）
        closeAction: 'ask',
        sidebarMode: 'tree',
        sidebarView: 'files',
        // 活动栏图标自定义顺序（core/activity-bar-order.ts）：空数组 = 内置顺序。
        // 只存 id，新增 / 隐藏的按钮在归一化时自动补齐或忽略。
        activityBarTop: [],
        activityBarBottom: [],
        showSidebar: false,
        csvTableMigrated: false,
        keyWidth: 160,
        sidebarFont: 12.5,
        treeGuides: false,
        treeCounts: false,
        treeRefreshInterval: 3,
        // 文件树/列表是否显示应用状态目录 .cadt（默认显示；关掉只在根层隐藏）
        showCadDir: true,
        terminalHeight: 240,
        sidebarWidth: 264,
        gitCommitAreaHeight: 0,
        codeGuides: false,
        alwaysOnTop: false,
        editorFont: 15,
        // 代码编辑器行高倍数（默认 1.5，对齐 JetBrains 观感；比 Ace 默认 1.3 松）
        editorLineHeight: 1.5,
        codeWrap: false,
        // 编辑器补全（docs/finished-plans/editor-completion.md §8/§15.2；偏好键，默认跨窗同步）。
        // live「输入时自动弹出」默认关：vendored bundle 的 live afterExec 路径实测不可靠
        // （最小 completer 也复现冻结 + 真实键入后 completer 未创建），待升级 vendored Ace 后再评估
        completion: {files: true, sql: true, live: false},
        scrollStyle: 'standard',
        // 代码截图样式（档位单一来源 core/code-shot.js）
        codeShotTitle: false,
        codeShotLineNumbers: true,
        codeShotRadius: 10,
        codeShotScale: 2,
        mdLineNumbers: false,
        mdScrollSync: true,
        mdPreviewWidth: 'auto',
        aiFullscreenWidth: 'auto',
        autoCheckUpdate: true,
        // 默认使用独立设置窗口；设置 → 通用 → 常规「使用独立设置窗口」可关掉（显式 false 走主窗口内置弹窗）。
        useSeparateSettingsWindow: true,
        structureExportLineNums: false,
        langEnv: {},
        // 运行代码（docs/finished-plans/run-code.md）
        runCwd: 'file',
        runDirtyMode: 'ask',
        runArgs: {},
        runConfigs: {},
        runProfiles: [],
        runActiveProfile: '',
        // 窗口模式（'single' | 'multi'）：默认多工作区（作者裁定）；关闭时是单工作区，
        // 下次启动就恢复成单工作区。
        // 窗口自身形态（进 PER_WINDOW_LAYOUT_KEYS，不跨窗同步）；命令行 --harness 仍优先
        // （显式指定的形态不该被上次的记忆覆盖）。
        windowMode: 'multi',
        runConfirmSeen: [],
        mavenFlags: {}, // Maven 工具窗口执行开关（离线 / 跳过测试 / 更新快照 / 精简进度）
        treeExpandDefault: 'expand',
        showBanners: true,
        readOnlyMode: false,
        theme: 'dark',
        codeStyle: CODE_STYLE_AUTO,
        iconTheme: 'opensource',
        // 快捷键风格（candysweet / jetbrains / vscode）：键位单一来源在 core/keybindings.ts，
        // 运行时索引在 core/keymap.js；切换立即生效。
        keyStyle: DEFAULT_KEY_STYLE,
        // 界面字体默认 Windows 原生 Segoe UI（与微软雅黑成对，见 settings-fonts.ts 注释）。
        uiFont: 'system',
        uiCjkFont: 'auto',
        editorFontFamily: 'jetbrains',
        editorCjkFont: 'auto',
        splitRatio: 0.5,
        aiPanelOpen: false,
        aiPanelWidth: 380,
        aiSummaryOpen: false,
        aiSummaryWidth: 300,
        aiFloatMode: 'dock',
        // AI 面板停靠位置（dock 分屏左右互换）：出厂默认左侧（2026-12-28 由右侧改左侧）
        aiPanelSide: 'left',
        // 会话消息导航滑轨：面板够宽时显示用户消息刻度（默认开启，用户可在设置 → AI → 界面关闭）
        aiSessionRail: true,
        aiSendKey: 'enter',
        // composer 历史输入召回：只召回文本到输入框，不删会话消息；默认裸 ↑↓（空输入或浏览中触发）
        aiComposerHistory: true,
        aiComposerHistoryPrevKey: 'ArrowUp',
        aiComposerHistoryNextKey: 'ArrowDown',
        // 长文本粘贴模式：off 优先原样键入 / attachment 转附件（默认）
        aiLongPaste: 'attachment',
        // AI 面板正文字号：14 → 15（作者要求「比现在再大一号」）。
        // 存量迁移见 settings-normalize.ts 的 aiChatFont15Migrated。
        aiChatFont: 15,
        aiChatFontEn: 'follow',
        aiChatFontCjk: 'follow',
        aiChatCodeFont: 'follow',
        aiShowThinking: true,
        aiShowEveryTurnMeta: false,
        aiContextSlim: true,
        // 认知索引（可选启用，默认关）：显式播种让 get_settings 能看到键——技能表教模型
        // 用 get_settings 查当前状态，缺省不存在会被误读成「版本不支持」。
        aiCognition: false,
        // 多会话编排默认策略（审批卡可逐次覆盖；模型白名单是单次授权，不做全局设置）。
        orchMaxParallel: 2,
        orchMaxAttempts: 2,
        orchBatchTimeoutSec: 1200,
        orchAuditIdleSec: 7200,
        orchFinalReview: false,
        orchBudgetTokens: 0,
        aiShowUsage: true,
        // composer 状态栏额度胶囊（全局外显开关，默认关；需账号启用用量查询才有数据）
        aiShowQuotaPill: false,
        aiAssistantCard: false,
        aiInlineWidgets: true,
        aiWidgetModel: true, aiWidgetChart: true,
        // html 围栏活卡：脚本在沙箱 iframe 里运行（默认开；关闭后退回静态卡片）
        aiWidgetHtml: true,
        // 新聊天会话的默认配图档（较多 / 适中 / 较少 / 禁用）；单个会话可在权限菜单里改
        aiChatVisualMode: 'rich',
        // 任务清单默认展开（默认收起：只占一行进度摘要，设置页可改）
        aiTodosDefaultExpanded: false,
        // AI 回合开始时自动收起编辑区，把内容区位置让给对话（默认关：会改变布局，须主动开启）
        aiAutoCollapseEditor: false,
        // AI 过程区（思考链 / 工具卡 / 中间回复）从流式开始就默认收起，只显示最终结果（默认关）
        aiAlwaysCollapse: false,
        // 过程步骤（工具调用链）的呈现样式：'quote' 引用块一行一步（默认）/ 'card' 胶囊卡片
        aiToolChainStyle: 'quote',
        // 编辑区被收起时，任何新标签页打开都自动展开（默认开；仅停靠分屏生效）
        editorExpandOnNewTab: true,
        aiMaxSessions: 50,
        aiInjectContext: true,
        aiInjectRoot: true,
        aiInjectActiveFile: true,
        aiInjectCaret: true,
        aiInjectViewport: true,
        aiInjectOpenFiles: true,
        // 起轮时间快照（<time_context>）：此前无条件注入、设置页也没有开关（用户反馈漏项）
        aiInjectTimeContext: true,
        aiInjectAgentsMd: true,
        aiAgentsBudgetKb: 64,
        aiInjectMemory: true,
        aiInjectSkills: true,
        aiInjectPreferences: true,
        aiInjectEnvVars: true,
        // 个性化（称呼 / 名字 / 风格 / 人设 / 长期指令）总开关；不进下方 fineInjectKeys 迁移列表
        aiInjectPersona: true,
        writingMode: false,
        memoFont: 'default', // 便签正文字体档位：default / large / mono（档位表在 bridge/memo-model.js）
        writingFont: 'kaiti',
        writingFontSize: 16,
        writingPaper: 'off',
        writingLineNumbers: false,
        writingTypewriter: true,
        writingFocus: true,
        writingDailyGoal: 0,
        formatSettings: defaultFormatSettings(),
        // 阅读模式（docs/finished-plans/reading-mode.md §14.1）
        readingFont: 'songti',
        readingFontSize: 19,
        readingLineHeight: 1.9,
        readingPageWidth: 42,
        readingParagraphGap: 0.6,
        readingIndent: false,
        readingTheme: 'auto',
        readingJoinSoftLines: true,
        readingContinuous: false,
        readingPaged: false,
        readingTocDepth: 2,
        readingRestoreSession: true,
        readingTtsRate: 1,
        readingTtsAutoNext: true,
        // 操作留痕（docs/unfinished-plans/operation-audit-log.md）
        activityLog: true,
        activityRetentionMonths: 12,
        // 存储自动清理（docs/finished-plans/auto-cache-cleanup.md）：天数 0 = 仅按大小，MB 0 = 仅按时间
        storageAutoClean: false,
        storageAutoCleanDays: 7,
        storageAutoCleanMB: 500,
        // 右键「新建」菜单定制（docs/finished-plans/feature-evaluations-2026-11-18.md §1）
        newFileMenu: deps.defaultNewFileMenu(),
        // 临时草稿上次用过的扩展名（docs/finished-plans/scratch-file.md §6）：一键建草稿的默认语言
        scratchExt: '.md',
    };
}
