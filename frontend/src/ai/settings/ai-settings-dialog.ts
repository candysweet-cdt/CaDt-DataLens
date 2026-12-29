// ai-settings-dialog.ts：AI 设置页的壳——ctx 解包装、状态条与表单禁用、整页/聊天设置刷新、
// 以及 bindSettingsPane 事件绑定器；聊天显示/输入监听由独立绑定器管理。权限 / 偏好 / 模型 / 导入导出四个子域已拆到同目录兄弟模块，
// 它们与宿主共享同一个 ctx，宿主函数经 extras 注入（不反向 import 本文件）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// config 为重赋值 let（经 getConfig() 读）；modelEditorState 与
// settingsStatusTimer 为本域私有 let 随域迁入；skillsCache/permissionAudit 经访问器触达。

import {showStyleProfile} from '../../core/ai-settings/style-profile-dialog.ts';
import {clearSuggestionBehavior} from '../../core/ai-settings/suggestion-behavior.ts';
import {clearSuggestionStyle} from '../../core/ai-settings/suggestion-style.ts';
import {createAIAgentSettings} from '../agent/ai-agent-settings.ts';
import {createAIModelSettings} from './ai-model-settings.ts';
import {createAIPermissionSettings} from '../security/ai-permission-settings.ts';
import type {PermissionSettingsSessionReader} from '../security/ai-permission-settings.ts';
import {createAIUsageConfigDialog} from '../usage/ai-usage-config-dialog.ts';
import {createAIUnifiedEditor} from './ai-unified-editor.ts';
import {createAIPreferenceSettings} from '../../core/ai-settings/preference-pane.ts';
import {inheritHelperTaskModels, normalizeHelperTaskModels} from '../../core/ai-settings/helper-models.ts';
import {ensureHelperModelControls} from '../../core/ai-settings/helper-model-controls.ts';
import {ensureSuggestStyleControls} from '../../core/ai-settings/suggest-style-controls.ts';
import {ensureAccountPrivacyRowControls} from '../../core/ai-settings/account-editor-view.ts';
import {normalizeAccountPrivacy, normalizePrivacyLevel} from '../../core/ai-settings/privacy-policy.ts';
import {relativeTime} from '../../core/humanize.ts';
import {iconSvg} from '../../core/icons.ts';
import {isComposingKey} from '../../core/keymap.ts';
// 程序化改写原生 select 的值后同步自绘下拉触发器显示（refreshSelect 走批准入口 core/ui/public.ts）
import {createButton, createMultiSelect, createNumber, createSelect, createSwitch, refreshSelect, setSelectOptions} from '../../core/ui/public.ts';
import {
    createEffortControl, createPullModelsButton, mountKeyCopyButton,
} from '../../core/ai-settings/account-editor-view.ts';
import {createAISettingsIO} from './ai-settings-io.ts';
import {normalizePasteMode} from '../chat/ai-paste.ts';
import {CHAT_VISUAL_MODE_OPTIONS, installChatDisplayBindings} from './ai-chat-display-bindings.ts';
import {normalizeChatVisualMode} from '../../core/ai-settings/chat-visual-mode.ts';
import {clampBudgetKb} from '../core/ai-project-docs.ts';
import {createAIPersonalizationSettings} from '../core/ai-personalization-ui.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import {
    AI_INJECT_OPTION_MAP, AI_DEFAULT_SYSTEM_PROMPT, AI_PREF_LIMIT, AI_PREF_TEXT_LIMIT, AI_PRESETS,
    aiClamp, aiClampInt, aiNowId, aiTextOf,
} from '../core/ai-constants.ts';
import {
    CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN, OUTPUT_WINDOW_MAX, OUTPUT_WINDOW_MIN,
    accountModelsOf, configForModel, formatTokenAmount, modelEntryOf, modelRefLabel, reasoningLevelInfo,
    resolveModelRef, resolveModelRefTarget, subAgentModelChoicesFrom, windowValue,
} from '../core/ai-config-model.ts';
import {fillModelSelect} from '../core/ai-model-options.ts';
import {
    PERMISSION_VERSION, countPermissionRules, emptyPermissionRules, formatRuleLines,
    normalizeDefaultScope, normalizeLocalClassifierStrictness, normalizePermissionRules,
    parseRuleLines, webRuleSubject, writeRuleSubject,
} from '../security/ai-permissions.ts';
import {matchCommandRule, commandFamilySignature, commandText} from '../security/ai-command-rules.ts';
import {resolveToolFailureMax} from '../chat/ai-tool-failure-guard.ts';
import {
    clampToolParallelLimit, TOOL_PARALLEL_LIMIT_CONFIG_KEYS, TOOL_PARALLEL_LIMIT_MAX,
    TOOL_PARALLEL_LIMIT_MIN, TOOL_PARALLEL_TIERS,
} from '../tools/ai-tool-schedule.ts';
import type {ToolParallelTier} from '../tools/ai-tool-schedule.ts';
import {canAutoFill} from '../core/model-catalog.ts';
import {
    applyCatalogFill, autoFillEntryForAccount, catalogFillDiffs, catalogFillSummary, catalogHintFor,
    catalogLookupFor, catalogPlatformChoices, planCatalogFill, thinkingControlView,
} from './ai-catalog-context.ts';
import {
    normalizeReasoningEffortForMode, normalizeReasoningMode, parseReasoningCustom,
} from '../../core/reasoning/levels.ts';
// 纯函数改 import（依赖倒置 R1）。
import {aiJoinPath, aiPathDir, aiShortenPathForDisplay} from '../core/ai-path.ts';
import {normalizeProfile} from '../config/ai-config-normalize.ts';
import {accountGroupMembers, groupCurrentMember} from '../config/ai-account-groups.ts';
import type {AIAppConfig, AIAppPrompt, AIFlash, AIPathFn, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {
    AILocalClassifierHandle, AISettingsModelCatalogPort, AISettingsModelEntry, AISettingsProfile,
} from './ai-settings-shapes.ts';
import type {Backend} from '../../types/backend.d.ts';

// 本域共用的宿主对象投影在 ./ai-settings-shapes.ts（账号 / 模型条目 / 配置表 / 用量快照 /
// 端侧分类器句柄）——多个 settings 模块都要用，放各自文件里会变成三份漂移的投影。

/** 二次确认框的可选项（top = 盖在设置窗上）。 */
interface AISettingsConfirmOptions {
    top?: boolean;
    title?: string;
}

/**
 * 命名对话框的选项（宿主实现见 main.ts 的 nameDialog；`value` 是编辑既有名称时的初值）。
 * 与 session/ai-session-groups.ts 的同名契约同形——那边也是「可空 + 回落 window.prompt」。
 */
interface AIShowNameDialogOptions {
    title?: string;
    label?: string;
    value?: string;
    placeholder?: string;
    okLabel?: string;
    /** 多行模式（偏好正文这类长文本）：Enter 换行不提交，打开时不抢焦点。 */
    multiline?: boolean;
    onSubmit?: (name: string) => void;
}

// ===== 设置对话框构建 =====
/**
 * createAISettingsDialog 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。本轮（S1）把「路径 / 配置 /
 * 账号模型 / 会话集合」这一组收窄到真类型，弹窗与渲染回调那组见下一批。
 *
 * 横切概念（backend / el / flash / getConfig / 路径函数）一律套 core/ai-contract-types.ts
 * 的统一出口，不在本文件重写。
 */
import {type TurnReviewBridge} from '../chat/ai-turn-review.ts';
import {bindTurnReviewSettings} from './ai-turn-review-settings.ts';

export type AISettingsDialogDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    // ---- 路径（扁平注入：本模块每个只要 1–2 个，不整块传 AIPathHelpers）----
    /** 归一化分隔符 / 去尾斜杠（session/ai-session-scope.ts 的 normalizePath） */
    aiNormalizePath: AIPathFn<'aiNormalizePath'>;
    /** 路径去尾斜杠 + 转小写，作 Map 键 */
    aiPathKey: AIPathFn<'aiPathKey'>;
    /** 当前生效的会话根；无根 / 多工作区时 '' */
    aiProjectRoot: AIPathFn<'aiProjectRoot'>;
    /** 工作区键（Go 侧分桶哈希与会话归属判定用，空值行为与 aiPathKey 不同） */
    aiWorkspaceKey: AIPathFn<'aiWorkspaceKey'>;
    // ---- 后端与配置读写 ----
    /** Wails 绑定面（自动生成，464 方法）：本模块用 AITestConnection / AIListModels / AIAppDir 等。 */
    backend: Backend;
    /**
     * 全量 AI 配置（**不是** `AIConfig` 最小面）：本模块读写 20+ 个顶层键
     * （autoTitle / askTimeout / subAgentModelChoices / prompts …），必须用无索引签名的
     * `AIAppConfig` 才能让 `getConfig().autoTitel` 这类拼写错误当场报错。
     */
    getConfig: () => AIAppConfig;
    /** 落盘 AI 配置（config 对象是原地改的，本函数只负责写）。 */
    saveAIConfig: () => void;
    /** 落盘界面设置（非 AI 配置：字体 / 显示方式 / 注入开关都在 settings 对象里）。 */
    saveSettings: () => void;
    /** 读文本文件（allowLarge 仅供结构化摘要类调用放开 10 MB 闸，本模块不传）。 */
    readTextFile: (path: string, maxChars?: number | null) => Promise<{text: string; data: unknown}>;
    /**
     * 记忆目录解析：**不会 reject 出「没有目录」**——无会话根时返回 `{dir: '', mode: 'none'}`，
     * 只有定位应用数据目录失败才 throw。调用方（refreshMemoryPath）两种都要处理。
     */
    resolveMemoryDir: (sessionOverride?: unknown) => Promise<{dir: string; mode: string; project: string}>;
    /** 对话日志根目录（应用数据目录下 ai-logs）；定位失败会 reject。 */
    getAILogRoot: () => Promise<string>;
    /** 打开日志目录（内部已 catch 并 flash，不向调用方抛）。 */
    openAILogDir: () => Promise<void>;
    // ---- 会话集合（读 / 替换 / 落盘）----
    /** 当前会话列表（按工作区分组的展示顺序）。 */
    getSessions: () => SessionLike[];
    /** 落盘会话（内存模式 / 磁盘模式各自处理）。 */
    persistSessions: () => void;
    // ---- 账号 / 模型 / 提示词 ----
    /** 当前激活账号（无账号时 null）。 */
    activeProfile: () => AISettingsProfile | null;
    /** 窗口默认账号（新建会话的回落）。 */
    defaultProfile: () => AISettingsProfile | null;
    /** 窗口默认模型条目（默认账号下的激活条目）。 */
    defaultModelEntry: () => AISettingsModelEntry | null;
    /** 组装请求配置（连接字段取账号、模型字段取条目）；返回值直接给 backend 的 AI* 方法。 */
    configForProfile: (profile: AISettingsProfile | null, entry?: AISettingsModelEntry | null, session?: unknown) => unknown;
    /** 切到指定账号（id 为空 = 回落默认）。 */
    switchProfile: (id: string) => unknown;
    /**
     * 「获取列表」后的多选弹层：profile 用于回写，list 是模型 id 串数组。
     * opts.anchor 换锚点（分组弹窗里锚在弹窗按钮上）、opts.onAdded 条目落盘后回调。
     */
    showModelListPicker: (profile: AISettingsProfile | null, list: string[], opts?: any) => void;
    /** 账号用量查询（anchor 是用于定位卡片的 DOM 锚点）。 */
    queryUsageForAccount: (profile: unknown, anchor?: unknown) => Promise<unknown>;
    /** 提示词模板按 id 查（找不到返回 null）。 */
    promptById: (id: string) => AIAppPrompt | null;
    /** 模型配置表（内置 + 远端合并）：support / match / fill / status / sync / defaultUrl。 */
    modelCatalog: AISettingsModelCatalogPort;
    /** 技能扫描缓存槽（设置页拿它 `.at = 0` 就地失效）。 */
    getSkillsCache: () => {at: number; list?: unknown};
    /** 丢掉所有会话根的技能缓存（app_control 开关影响全桶）。 */
    invalidateSkillsCache: () => void;
    /** 权限审计记录（只读快照）。 */
    getPermissionAudit: () => unknown[];
    /** 插件注册的命令分类器列表。 */
    getPluginCommandClassifiers: () => unknown[];
    /** 插件加载错误（状态行区分「未安装」与「加载失败」）。 */
    getPluginLoadErrors: () => unknown[];
    /** 端侧命令分类器模块（未启用时 null）。 */
    localClassifier: () => AILocalClassifierHandle | null;
    /** app_control 是否开启（配置派生，不直接读 config 是为了与内核同口径）。 */
    appControlOn: () => boolean;
    // ---- 弹窗基建（三件套：开 / 关 / 按钮）----
    /** 居中弹窗（title + 节点数组 + 页脚按钮 + 选项）。`options.top` 让弹窗盖在设置窗之上。 */
    openAIDialog: (title: string, bodyNodes: unknown[], footerNodes?: unknown[], options?: Record<string, unknown>) => void;
    closeAIDialog: () => void;
    /** 弹窗按钮工厂（返回已绑 click 的 <button>）。 */
    dialogButton: (label: string, className?: string, onClick?: (...args: any[]) => void) => HTMLButtonElement;
    // ---- 二次确认 ----
    /** 通用确认框：action 只在用户确认后执行；okLabel / title 可定制。 */
    askConfirm: (message: string, action: () => void, okLabel?: string, title?: string) => void;
    /** 完全权限确认框（带 intro / note 正文段）。 */
    confirmFullPermission: (onConfirm: () => void, options?: AISettingsConfirmOptions & {intro?: string; note?: string}) => void;
    /** 桌面控制确认框。 */
    confirmDesktopControl: (onConfirm: () => void, options?: AISettingsConfirmOptions) => void;
    // ---- DOM 与界面设置对象 ----
    /** 面板 DOM 引用表（ai/panel/ai-dom-refs.ts 的 94 个 querySelector 结果）。 */
    el: AIDomRefs;
    /**
     * 设置页节点表（165 个 `document.getElementById` 结果）。
     *
     * **保持 any 是刻意的**：元素类型逐个不同（input / select / div），宿主表没有类型；
     * 而 `AI_INJECT_OPTION_MAP` 循环要用动态键 `opt[optKey]` 访问（需要索引签名）。
     * 写成 `AISettingsDomRefs` 会让 200 多处 `.value` / `.checked` 全部要断言，
     * 写成 `& Record<string, any>` 又会让已知键退化成 any——两头都不划算。
     */
    opt: any;
    /**
     * 界面设置对象（aiFloatMode / aiSendKey / aiChatFont … 约 60 个 ai* 键）。
     *
     * **保持 any 的理由同上**：本模块既按固定键读（`settings.aiShowUsage`），又按
     * `AI_INJECT_OPTION_MAP` 的动态键写（`settings[settingKey] = …`）。宿主侧没有这个
     * 对象的类型定义，给它造一份投影等于新增一份必然漂移的第二真相。
     */
    settings: any;
    /** 面板容器（滚轮缩放字号的事件挂点）。 */
    panel: HTMLElement;
    /** 设置页状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: AIFlash;
    /**
     * 自绘下拉增强器（settings/settings-select 的 enhanceSelect）。
     *
     * **保持 any 是刻意的**：宿主注入是可选的（ai-panel 传 null），但 gen / agent 两个
     * 兄弟模块的 deps 把它声明成非空函数（不在本片范围，不能一起改），可空类型会在这里
     * 直接撞上它们。本文件一律 `typeof enhanceSelect === 'function'` 守卫后再调，
     * 行为上安全；等那两个 deps 放开可空，这里再收成 `((node: unknown) => void) | null`。
     */
    enhanceSelect: any;
    /** 空态占位块（返回已构造好的元素）。 */
    emptyState: (kind?: string) => unknown;
    /** 应用界面设置（字体 / 注入开关等落盘后的统一出口）。 */
    applyPanelSettings: () => void;
    /** 任务清单默认展开切换后，让既有会话的收起态立即跟随。 */
    applyTodosCollapseDefault: () => void;
    /** 聊天字号（number）与字体族（string）的落盘 + 重绘；deferSave 用于滚轮连续调节。 */
    setAIChatFont: (value: string | number, options?: {deferSave?: boolean}) => void;
    /** 面板显示方式（dock / fullscreen / float）。 */
    setMode: (next: string) => unknown;
    /** 跳设置页指定标签（'models' / 'persona' …）。 */
    openSettings: (page?: string) => void;
    /** 顶部通知：额度查询完成后刷新 composer 胶囊。 */
    onUsageQuotaUpdated: () => void;
    /** 写对话日志（切「自动对话日志」开关后立刻补一次）。 */
    queueLogSave: (session: unknown) => void;
    // ---- 会话运行态（读 / 切 / 忙判定）----
    /** 当前会话（无会话时 null）。 */
    currentSession: PermissionSettingsSessionReader<SessionLike>;
    /** 诊断日志（可选）：注入预览组装失败时写一行，不打断用户。 */
    logFrontend?: (message: string) => void;
    /**
     * 工作区上下文注入预览（可选）：按当前会话与注入开关产出将注入的
     * <workspace_context> / <time_context> 原文（真实组装路径，见 ai-system-context 的
     * workspaceContextPreview）。返回 {text, sample}：sample 为真表示设置窗示例模式，
     * 设置页据此显示「示例」徽标。未注入（旧宿主 / 测试桩）时预览框不渲染内容。
     */
    workspaceContextPreview?: (session: unknown) => {text: string; sample?: boolean} | string;
    /**
     * 三张注入卡的预览（可选）：真实组装后按组抽取的块（见 ai-system-context 的
     * injectionPreview）。AGENTS.md 只回占位信息，设置页渲染成可点击打开的文件链接。
     * 返回体的 workspaceSample 标记工作区组是否示例。未注入时仅工作区预览框走上面的同步路径，
     * 其余三框不渲染。
     */
    injectionPreview?: (session: unknown) => Promise<any>;
    /** 在编辑区打开文件（预览框里 AGENTS.md 占位链接点击时用；宿主未注入则链接不可点）。 */
    openPath?: (path: string) => void;
    /** 面板是否打开。 */
    isOpen: () => boolean;
    /** 打开面板（force = 无视当前状态）。 */
    open: (force?: boolean) => void;
    /** 切到指定会话。 */
    switchSession: (id: string, origin?: unknown) => unknown;
    /** 新建会话并切过去。 */
    newSession: () => unknown;
    /** 会话标题（列表 / 弹层展示）。 */
    sessionTitleById: (sessionId: string) => string;
    /** 操作留痕（activity-log）：本模块只把它转给兄弟域。 */
    sessionActivity: (session: unknown) => unknown;
    /** 向会话投递应用侧消息。 */
    sendAppMessage: (options: unknown) => unknown;
    // ---- 兄弟域对话框（本域互引，工厂内惰性转发）----
    /** 记忆对话框（top = 盖在设置窗上）。 */
    showMemoryDialog: (options?: {top?: boolean}) => void;
    /** 技能对话框（top = 盖在设置窗上）。 */
    showSkillsDialog: (options?: {top?: boolean}) => void;
    /** 新建命名对话框；宿主未注入时为 null（调用方回落 window.prompt）。 */
    showNameDialog: ((options: AIShowNameDialogOptions) => void) | null;
    /** 定时任务编辑器（task 为 null = 新建）。 */
    openScheduleEditor: (task: unknown, options?: {top?: boolean}) => void;
    // ---- 安全判定 ----
    /** 桌面控制是否已安装（装了但 server 启动失败也算已安装）。 */
    desktopInstalled: () => boolean;
    /** 记忆模式切换的「回落已通知」闩（宿主已移除通知语义，注入的是 no-op）。 */
    setMemoryFallbackNotified: (notified: boolean) => void;
    /** 账号用量（E 类兄弟域收成窄端口）：取值是函数调用，返回值上只读 peek。 */
    usageQuota: () => {
        /** 取账号用量快照（可能为空）。 */
        peek: (accountId: string) => any;
        /** 探测该账号的额度是否可用。 */
        testConfig: (...args: any[]) => any;
        /** 强制重查某账号并写缓存（登录 / 保存后覆盖旧错误快照）。 */
        queryAccountUsage: (...args: any[]) => any;
    };
};

export function createAISettingsDialog(ctx: AISettingsDialogDeps) {
    const el = ctx.el;
    const panel = ctx.panel;
    const opt = ctx.opt;
    // 逐个配置开关与三个任务下拉由公共工厂挂载（index.html 只留槽位），control 回填 opt 供回填/绑定复用
    const helperControls = ensureHelperModelControls();
    if (helperControls.perTask) opt.helperPerTask = helperControls.perTask;
    if (helperControls.title) opt.helperModelTitle = helperControls.title;
    if (helperControls.summary) opt.helperModelSummary = helperControls.summary;
    if (helperControls.suggest) opt.helperModelSuggest = helperControls.suggest;
    // 表达习惯学习一组控件同理（宿主槽位在 index.html，异步挂载也能补上 opt.suggestStyle / suggestAdaptive）
    ensureSuggestStyleControls();
    if (!opt.suggestStyle) opt.suggestStyle = document.getElementById('ai-opt-suggest-style');
    if (!opt.suggestAdaptive) opt.suggestAdaptive = document.getElementById('ai-opt-suggest-adaptive');
    if (!opt.suggestBehavior) opt.suggestBehavior = document.getElementById('ai-opt-suggest-behavior');
    if (!opt.suggestBehaviorUse) opt.suggestBehaviorUse = document.getElementById('ai-opt-suggest-behavior-use');
    const accountPrivacyRow = ensureAccountPrivacyRowControls(() => {
        if (typeof (ctx.backend as any)?.OpenSettingsWindow === 'function') {
            void Promise.resolve((ctx.backend as any).OpenSettingsWindow('privacy', '')).catch((err: unknown) => { console.warn('打开隐私设置失败', err); });
        }
    });
    const privacySwitchEl: HTMLInputElement | null = accountPrivacyRow ? accountPrivacyRow.switchControl : null;
    const privacySelectEl: HTMLSelectElement | null = accountPrivacyRow ? accountPrivacyRow.levelControl : null;
    const settings = ctx.settings;
    // 主开关决定是否渲染围栏。三个子开关独立决定是否允许主回答提供交互。
    const dynamicControls = [
        ['widgetHtml', 'aiWidgetHtml', 'HTML 卡片交互', '允许 HTML 卡片运行沙箱脚本（按钮、输入可交互）；关闭后显示无脚本的静态卡片'],
        ['widgetModel', 'aiWidgetModel', '模型卡片交互', '允许带交互标记的模型卡片在卡内旋转；关闭后只显示静态封面，独立预览仍可用'],
        ['widgetChart', 'aiWidgetChart', '图表卡片交互', '允许带交互标记的图表切换图例、缩放区间与悬停提示；关闭后只显示静态图'],
    ] as const;
    let afterRow = opt.inlineWidgets?.closest?.('.set-row');
    for (const [name, key, title, description] of dynamicControls) {
        if (!afterRow || opt[name]) continue;
        const row = document.createElement('div'), label = document.createElement('div');
        const heading = document.createElement('div'), help = document.createElement('div');
        const control = document.createElement('div');
        row.className = 'set-row';
        label.className = 'set-main';
        heading.className = 'set-title'; heading.textContent = title;
        help.className = 'set-desc'; help.textContent = description;
        control.className = 'set-control';
        const field = createSwitch({checked:settings[key] !== false, attrs:{'aria-label':title}});
        opt[name] = field.control;
        control.append(field.element);
        label.append(heading,help);
        row.append(label,control);
        afterRow.after(row);
        afterRow = row;
    }
    // 新聊天默认配图（较多 / 适中 / 较少 / 禁用）：接在三个卡片开关之后。用下拉而不是开关——四档不是
    // 开 / 关能表达的。只影响之后新建的聊天；已有聊天在权限菜单的「聊天配图」里单独调整。
    let chatVisualSelect: ReturnType<typeof createSelect> | null = null;
    if (afterRow && !opt.chatVisualMode) {
        // 初值在创建时给足：下拉的触发器是在挂载时读一次选中值，之后再改要靠 enhanceSelect 同步（见下方回填处）
        chatVisualSelect = createSelect({id: 'ai-opt-chat-visual-mode', options: CHAT_VISUAL_MODE_OPTIONS,
            value: normalizeChatVisualMode(settings.aiChatVisualMode), attrs: {'aria-label': '新聊天默认配图'}});
        const row = document.createElement('div'), label = document.createElement('div');
        const heading = document.createElement('div'), help = document.createElement('div');
        const control = document.createElement('div');
        row.className = 'set-row';
        label.className = 'set-main';
        heading.className = 'set-title'; heading.textContent = '新聊天默认配图';
        help.className = 'set-desc'; help.textContent = '新聊天里 AI 多主动配图；禁用后不画图，回答里的图按代码显示';
        label.append(heading, help);
        // 必须包 .set-control：.opt-select 自带 flex:1，直接塞进 .set-row 会跟标签抢满整行宽度
        control.className = 'set-control';
        control.append(chatVisualSelect.element);
        row.append(label, control);
        afterRow.after(row);
        opt.chatVisualMode = chatVisualSelect.control;
    }
    // 面板显示方式（停靠/全屏/独立悬浮窗）：状态真源在 ai-panel 的 setMode，这里只接线
    const setMode = ctx.setMode;
    const saveSettings = ctx.saveSettings;
    const flash = ctx.flash;
    const askConfirm = ctx.askConfirm;
    const getReviewContext = () => {
        const session = currentSession();
        return {id: session?.id || '', root: session ? ctx.aiProjectRoot(session) : ''};
    };
    const reviewOptions = bindTurnReviewSettings({
        backend: ctx.backend as TurnReviewBridge,
        config: () => getConfig().turnReview,
        apply: next => { getConfig().turnReview = next; saveAIConfig(); },
        context: getReviewContext,
        confirm: (text, action) => askConfirm(text, action, '确认', '轮次差异保留'),
        status: text => setSettingsStatus(text),
    });

    const backend = ctx.backend;
    const readTextFile = ctx.readTextFile;
    const isOpen = ctx.isOpen;
    const currentSession = ctx.currentSession;
    const workspaceContextPreview = typeof ctx.workspaceContextPreview === 'function' ? ctx.workspaceContextPreview : null;
    const injectionPreview = typeof ctx.injectionPreview === 'function' ? ctx.injectionPreview : null;
    const openPath = typeof ctx.openPath === 'function' ? ctx.openPath : null;
    const persistSessions = ctx.persistSessions;
    const saveAIConfig = ctx.saveAIConfig;
    const queueLogSave = ctx.queueLogSave;
    const sessionActivity = ctx.sessionActivity;
    const sessionTitleById = ctx.sessionTitleById;
    const newSession = ctx.newSession;
    const open = ctx.open;
    const switchSession = ctx.switchSession;
    const sendAppMessage = ctx.sendAppMessage;
    const windowActiveProfile = ctx.activeProfile;
    // 模型账号编辑器打开时（modelEditorState 存在），设置页表单 / 字段绑定写的是「正在编辑的账号」，
    // 不是窗口当前账号：openModelEditor 不再把窗口当前账号切到被编辑账号（那会触发跨窗口写盘，
    // 别的窗口回写 activeProfileId 时编辑器会被重刷新成列表第一个账号）。modelMod 在构造期后段
    // 才创建，这里用槽位晚绑定（构造期内的调用 editorTargetOf 还是 null，按窗口当前账号走）。
    let editorOpenOf: (() => boolean) | null = null;
    let editorTargetOf: (() => AISettingsProfile | null) | null = null;
    function activeProfile(): AISettingsProfile | null {
        if (editorOpenOf && editorOpenOf()) return editorTargetOf ? editorTargetOf() : null;
        return windowActiveProfile();
    }
    const appControlOn = ctx.appControlOn;
    const defaultModelEntry = ctx.defaultModelEntry;
    const defaultProfile = ctx.defaultProfile;
    const configForProfile = ctx.configForProfile;
    const promptById = ctx.promptById;
    const emptyState = ctx.emptyState;
    const dialogButton = ctx.dialogButton;
    const openAIDialog = ctx.openAIDialog;
    const closeAIDialog = ctx.closeAIDialog;
    const confirmFullPermission = ctx.confirmFullPermission;
    // 桌面控制确认框与「是否可用」判定：都从面板注入（设置页的项要置灰与二次确认）
    const confirmDesktopControl = ctx.confirmDesktopControl;
    const desktopInstalled = ctx.desktopInstalled;
    const enhanceSelect = ctx.enhanceSelect;
    const invalidateSkillsCache = ctx.invalidateSkillsCache;
    const resolveMemoryDir = ctx.resolveMemoryDir;
    const getAILogRoot = ctx.getAILogRoot;
    const openAILogDir = ctx.openAILogDir;
    const aiNormalizePath = ctx.aiNormalizePath;
    const aiPathKey = ctx.aiPathKey;
    const aiProjectRoot = ctx.aiProjectRoot;
    const aiWorkspaceKey = ctx.aiWorkspaceKey;
    const queryUsageForAccount = ctx.queryUsageForAccount;
    const showModelListPicker = ctx.showModelListPicker;
    const switchProfile = ctx.switchProfile;
    const getConfig = ctx.getConfig;
    // 模型配置表：窗口/能力回填的来源，也是「推理强度 / 扩展思考」显示与否的判断依据
    const modelCatalog = ctx.modelCatalog;
    // 端侧命令分类器（ai-panel 构造，getter 惰性触达）与插件分类器列表
    const localClassifier = ctx.localClassifier;
    const openSettings = ctx.openSettings;
    const getPluginCommandClassifiers = ctx.getPluginCommandClassifiers;
    const getPluginLoadErrors = typeof ctx.getPluginLoadErrors === 'function' ? ctx.getPluginLoadErrors : null;
    // 插件注册表可能在异步加载中变化（启动加载 / 市场装完 / 刷新）：loadPlugins 完成时广播
    // cadt-plugins-loaded，端侧模型位与状态行原位刷新——避免「装了插件下拉里没有、要手动刷新」
    const getSkillsCache = ctx.getSkillsCache;
    const getPermissionAudit = ctx.getPermissionAudit;
    const setMemoryFallbackNotified = ctx.setMemoryFallbackNotified;
    // 惰性转发：三别名构造于本模块之后（对话框 / 定时任务互引）
    const showMemoryDialog = ctx.showMemoryDialog;
    const showSkillsDialog = ctx.showSkillsDialog;
    const openScheduleEditor = ctx.openScheduleEditor;
    const showNameDialog = ctx.showNameDialog;
    const setAIChatFont = ctx.setAIChatFont;
    const applyPanelSettings = ctx.applyPanelSettings;
    const getSessions = ctx.getSessions;
    // 任务清单默认收起/展开切换后，让面板里已有的收起态立即跟随（惰性转发，todos 模块在同层构造）
    const applyTodosCollapseDefault = ctx.applyTodosCollapseDefault;

    // —— 随域迁入的设置编辑器状态（原 ai-panel.js 闭包级）——
    // （modelEditorState 已随模型编辑器归 ai-model-settings.js，此处只剩状态条计时器）
    let settingsStatusTimer = 0;
    // 子代理自选模型多选控件（core/controls/multi-select）：懒建一次挂进 index.html 的挂载点，
    // 之后 renderSubAgentModelOptions 只同步候选与勾选；subAgentChoicesItems 是上次同步的
    // 候选快照，签名比对用来避免每次打开设置页都重建面板。
    let subAgentChoicesControl: ReturnType<typeof createMultiSelect> | null = null;
    let subAgentChoicesItems: {value: string; label: string; group: string}[] = [];

    // 工具并行上限（设置 → AI → 工具并行）：数字步进控件懒建一次，挂进 index.html 的
    // 语义挂载点（静态页不放裸 input，UI 门禁只放语义节点）。refresh 用 setValue 静默回填，
    // change 监听只在建控件时挂一次。
    const toolParallelControls: Partial<Record<ToolParallelTier, ReturnType<typeof createNumber>>> = {};
    const TOOL_PARALLEL_INPUT_IDS: Record<ToolParallelTier, string> = {
        'lite-read': 'ai-opt-parallel-lite-read',
        scan: 'ai-opt-parallel-scan',
        web: 'ai-opt-parallel-web',
        write: 'ai-opt-parallel-write',
        spawn: 'ai-opt-parallel-spawn',
    };
    const TOOL_PARALLEL_LABELS: Record<ToolParallelTier, string> = {
        'lite-read': '轻量本地读', scan: '重扫描', web: '网络只读', write: '路径写', spawn: '后台派单',
    };
    const toolParallelMounts: Record<ToolParallelTier, HTMLElement | null> = {
        'lite-read': opt.parallelLiteRead,
        scan: opt.parallelScan,
        web: opt.parallelWeb,
        write: opt.parallelWrite,
        spawn: opt.parallelSpawn,
    };
    function ensureToolParallelControls(): void {
        if (typeof document === 'undefined') return;
        for (const tier of TOOL_PARALLEL_TIERS) {
            if (toolParallelControls[tier]) continue;
            const mount = toolParallelMounts[tier];
            if (!mount) continue;
            const field = TOOL_PARALLEL_LIMIT_CONFIG_KEYS[tier];
            const cfg = getConfig();
            const ctl = createNumber({
                id: TOOL_PARALLEL_INPUT_IDS[tier],
                value: clampToolParallelLimit(cfg[field], tier),
                min: TOOL_PARALLEL_LIMIT_MIN,
                max: TOOL_PARALLEL_LIMIT_MAX,
                step: 1,
                attrs: {'aria-label': TOOL_PARALLEL_LABELS[tier] + '并行上限'},
            });
            ctl.control.addEventListener('change', () => {
                const next = clampToolParallelLimit(ctl.control.value, tier);
                ctl.setValue(next);
                getConfig()[field] = next;
                saveAIConfig();
                setSettingsStatus('工具并行上限 · ' + TOOL_PARALLEL_LABELS[tier] + '：' + next, 'ok');
            });
            mount.appendChild(ctl.element);
            toolParallelControls[tier] = ctl;
        }
    }
    function refreshToolParallelLimits(): void {
        ensureToolParallelControls();
        const cfg = getConfig();
        for (const tier of TOOL_PARALLEL_TIERS) {
            const ctl = toolParallelControls[tier];
            if (!ctl) continue;
            ctl.setValue(clampToolParallelLimit(cfg[TOOL_PARALLEL_LIMIT_CONFIG_KEYS[tier]], tier));
        }
        applyToolExecAvailability();
    }
    // 总开关关闭时下方分项禁用（值保留），重新开启恢复；熔断阈值下拉同步禁用。
    function applyToolExecAvailability(): void {
        const enabled = getConfig().toolExecEnabled !== false;
        for (const tier of TOOL_PARALLEL_TIERS) {
            const ctl = toolParallelControls[tier];
            if (!ctl) continue;
            ctl.control.disabled = !enabled;
            if (enabled) {
                // setValue 静默回填并重排 +/- 按钮禁用态（dec/inc 在极值处应禁用）。
                ctl.setValue(clampToolParallelLimit(getConfig()[TOOL_PARALLEL_LIMIT_CONFIG_KEYS[tier]], tier));
            } else if (typeof ctl.element.querySelectorAll === 'function') {
                ctl.element.querySelectorAll('.fc-number-btn').forEach((btn: any) => { btn.disabled = true; });
            }
        }
        if (opt.toolFailureMax) opt.toolFailureMax.disabled = !enabled;
    }

// ===== 状态与表单禁用 =====
    function setSettingsStatus(text: any, kind?: any) {
        if (!opt.status) return;
        opt.status.textContent = text || '—';
        opt.status.classList.toggle('ok', kind === 'ok');
        opt.status.classList.toggle('error', kind === 'error');
        clearTimeout(settingsStatusTimer);
        if (kind) {
            settingsStatusTimer = setTimeout(() => {
                opt.status.classList.remove('ok', 'error');
            }, 8000);
        }
    }

    let editorFormDisabled = false;
    let editorExtrasBound = false;
    let editorKeyCopy: {sync: () => void} | null = null;
    let editorEffortCtl: ReturnType<typeof createEffortControl> | null = null;
    let editorAcctModelsBtn: HTMLButtonElement | null = null;
    let appDirCache = '';

    function toggleEditorNode(node: HTMLElement | null, shown: boolean) {
        if (!node) return;
        node.hidden = !shown;
        node.classList.toggle('hidden', !shown);
    }

    // 账号「模型平台」下拉（模型目录 v2 的 catalogPlatform，可空串 = 通用）。
    // index.html 的静态模板不在本批改动面，这里在模型编辑器「接口协议」字段后动态挂一份
    // （与独立设置窗共用同款 #dlg-model-editor 模板）。只列当前表提供的键 + 通用；
    // 旧值不在表内时保留原值并提示，不静默清空。
    let catalogPlatformSelect: ReturnType<typeof createSelect> | null = null;
    let catalogPlatformHint: HTMLElement | null = null;

    function ensureCatalogPlatformField(): boolean {
        if (catalogPlatformSelect) return true;
        const provider = (opt.provider || null) as HTMLSelectElement | null;
        if (!provider || typeof document === 'undefined') return false;
        const field = document.createElement('div');
        field.className = 'me-field';
        field.id = 'ai-opt-catalog-platform-field';
        const labelRow = document.createElement('div');
        labelRow.className = 'me-f-label';
        const label = document.createElement('label');
        label.className = 'mcfg-label';
        label.setAttribute('for', 'ai-opt-catalog-platform');
        label.textContent = '模型平台';
        const hint = document.createElement('span');
        hint.className = 'me-f-hint';
        hint.id = 'ai-opt-catalog-platform-hint';
        labelRow.append(label, hint);
        const select = createSelect({
            id: 'ai-opt-catalog-platform',
            title: '模型平台',
            className: 'mcfg-select',
            options: [{value: '', label: '通用（按模型 ID 匹配）'}],
        });
        select.control.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            profile.catalogPlatform = String(select.control.value || '').trim();
            saveAIConfig();
            // 平台变化会改变 v2 解析结果：提示与控件一起刷新
            refreshCatalogPlatformField(profile);
            refreshThinkingVisibility();
            refreshThinkingHint();
            renderCatalogNote();
            modelMod.renderModelEntries();
            ctx.ui.renderModelChip();
        });
        field.append(labelRow, select.element);
        const anchor = typeof provider.closest === 'function' ? provider.closest('.me-field') : null;
        if (anchor && anchor.parentElement) anchor.after(field);
        else if (provider.parentElement) provider.parentElement.insertBefore(field, provider);
        catalogPlatformSelect = select;
        catalogPlatformHint = hint;
        if (typeof enhanceSelect === 'function') enhanceSelect(select.control);
        return true;
    }

    function refreshCatalogPlatformField(profile: AISettingsProfile | null) {
        if (!catalogPlatformSelect) return;
        const choices = catalogPlatformChoices(modelCatalog, profile ? profile.catalogPlatform : '');
        catalogPlatformSelect.setOptions(choices.options.map((item) => ({value: item.value, label: item.label})), choices.value);
        // 程序化改写值后同步自绘下拉触发器显示（createSelect 的值真源是原生 select）
        if (typeof enhanceSelect === 'function') enhanceSelect(catalogPlatformSelect.control);
        if (catalogPlatformHint) {
            catalogPlatformHint.textContent = choices.missing && profile ? '当前值不在配置表内，已保留原值' : '';
        }
    }

    function ensureEditorExtras() {
        ensureCatalogPlatformField();
        editorEffortCtl = editorEffortCtl || createEffortControl({
            select: opt.reasoning || null,
            segHost: document.getElementById('ai-opt-effort-seg-host'),
            selectWrap: document.getElementById('ai-opt-reasoning-select-wrap'),
        });
        if (editorExtrasBound) return;
        editorExtrasBound = true;
        editorKeyCopy = mountKeyCopyButton(
            document.getElementById('ai-key-copy-host'),
            opt.apiKey || null,
            (message, isError) => setSettingsStatus(message, isError ? 'error' : 'ok'),
            typeof backend.CopyText === 'function' ? async (text: string) => { await backend.CopyText(text); } : undefined,
        );
        const acctModelsHost = document.getElementById('ai-opt-models-acct-host');
        if (acctModelsHost) {
            editorAcctModelsBtn = createPullModelsButton('拉取模型列表', () => { void pullModelsForEditor(editorAcctModelsBtn); });
            editorAcctModelsBtn.id = 'ai-opt-models-acct';
            acctModelsHost.replaceChildren(editorAcctModelsBtn);
        }
        const dirHost = document.getElementById('ai-dir-open-host');
        if (dirHost) {
            const dirBtn = createButton({
                label: '应用数据目录', icon: 'folder', iconSize: 14, className: 'dlg-btn me-dir-btn',
                tip: '在文件资源管理器中打开应用数据目录',
                onClick: () => {
                    void (async () => {
                        try {
                            if (!appDirCache && typeof backend.AIAppDir === 'function') appDirCache = String(await backend.AIAppDir() || '');
                            if (appDirCache && typeof backend.ShowInFolder === 'function') await backend.ShowInFolder(appDirCache);
                            else setSettingsStatus('未获取到应用数据目录', 'error');
                        } catch (e) {
                            setSettingsStatus('打开目录失败：' + (((e as Error)?.message) || e), 'error');
                        }
                    })();
                },
            });
            dirHost.replaceChildren(dirBtn);
            if (typeof backend.AIAppDir === 'function') {
                Promise.resolve(backend.AIAppDir()).then((dir: any) => {
                    if (dir) {
                        appDirCache = String(dir);
                        dirBtn.dataset.tip = appDirCache;
                        if (opt.dir) opt.dir.textContent = '应用数据目录：' + appDirCache;
                    }
                }).catch(() => {});
            }
        }
    }

    function settingsFormDisabled(disabled: any) {
        editorFormDisabled = !!disabled;
        for (const node of [opt.name, opt.provider, opt.baseURL, opt.fullUrl, privacySwitchEl, privacySelectEl, opt.apiKey, opt.model, opt.temp, opt.maxTokens, opt.rpm, opt.reasoningMode, opt.reasoning, opt.reasoningCustom, opt.thinking, opt.budget, opt.contextWindow, opt.proxy, opt.proxyURL, opt.headers, opt.extraBody, opt.systemPromptInject, opt.test, opt.models, opt.entryAdd]) {
            if (node) node.disabled = !!disabled;
        }
        editorEffortCtl?.setDisabled(editorFormDisabled);
        if (catalogPlatformSelect) catalogPlatformSelect.control.disabled = !!disabled;
        if (editorAcctModelsBtn) editorAcctModelsBtn.disabled = editorFormDisabled;
        if (opt.modalities) {
            for (const node of opt.modalities.querySelectorAll('input[data-modality]')) {
                node.disabled = !!disabled;
            }
        }
    }

// ===== 思考预算与可见性 =====
    // 推理强度下拉的候选项随「推理模式」与模型族变化：选项、选中值与标签都取自
    // reasoningLevelInfo（档位表 / 模式映射 / 自定义 JSON 在 core/reasoning/levels.ts），
    // 避免 HTML 里的静态列表与映射表漂移；映射后的非法档位也在这里被归一显示。
    function syncReasoningOptions(profile: any, entry: any) {
        if (!opt.reasoning) return;
        // 账号 + 条目一起查（v2 开启时带协议与 catalogPlatform）；与主请求共用同一个纯决策
        const info = reasoningLevelInfo(profile, entry, catalogLookupFor(modelCatalog, profile, entry));
        // 未设置 / 空串 = 自动；只有用户主动选档位才存对应 id（选「自动 / 不设」存 'auto'）。
        const items = info.options.map(([value, label]: any) => ({value: String(value), label: String(label)}));
        // 选中不再支持的旧档位：展示决策给出的提示（如「当前不可用，本次自动」），不改持久值
        const unavailable = info.unavailable === true && !!info.label;
        if (unavailable) {
            const index = items.findIndex((item: any) => item.value === String(info.value));
            if (index >= 0) items[index] = {value: items[index].value, label: String(info.label)};
        }
        const useSeg = editorEffortCtl
            ? editorEffortCtl.sync(items, String(info.value), editorFormDisabled)
            : false;
        const meta = document.getElementById('ai-opt-effort-meta');
        if (meta) meta.textContent = unavailable ? String(info.label) : (useSeg ? items.length + ' 档' : items.length + ' 档可选');
    }

    // 自定义 JSON 的实时提示：合法显示解析出的档位数，非法标红原因。
    function refreshReasoningCustomHint(entry: any) {
        const hint = opt.reasoningCustomHint as HTMLElement | null;
        if (!hint) return;
        const mode = normalizeReasoningMode(entry && entry.reasoningMode);
        if (mode !== 'custom') {
            hint.classList.remove('is-error');
            hint.textContent = 'JSON 需含 levels 数组，每档给出 id / label / body；body 会合并进请求体。';
            return;
        }
        const parsed = parseReasoningCustom(entry && entry.reasoningCustom);
        if (parsed.error) {
            hint.classList.add('is-error');
            hint.textContent = parsed.error;
            return;
        }
        hint.classList.remove('is-error');
        hint.textContent = 'JSON 合法：已解析 ' + parsed.levels.length + ' 个档位，可在上方「推理强度」选择。';
    }

    function refreshThinkingVisibility() {
        const profile = activeProfile();
        const entry = modelMod.editorEntryOf(profile);
        const anthropic = !!profile && profile.provider === 'anthropic';
        const mode = normalizeReasoningMode(entry && entry.reasoningMode);
        // 账号协议 + catalogPlatform + 条目 control 统一决定控件（v2：§2.2 控制语义；v1：旧收窄规则）
        const view = thinkingControlView(modelCatalog, profile, entry);
        toggleEditorNode(opt.thinkingGroup, !!profile && view.thinkingVisible);
        toggleEditorNode(opt.reasoningModeGroup, view.reasoningVisible);
        toggleEditorNode(opt.reasoningGroup, view.reasoningVisible);
        toggleEditorNode(opt.reasoningCustomGroup, view.reasoningVisible && mode === 'custom');
        if (opt.reasoningMode && entry) opt.reasoningMode.value = mode;
        if (opt.reasoningCustom && entry && document.activeElement !== opt.reasoningCustom) {
            const text = String(entry.reasoningCustom || '');
            if (opt.reasoningCustom.value !== text) opt.reasoningCustom.value = text;
        }
        refreshReasoningCustomHint(entry);
        if (opt.reasoning && entry) {
            if (anthropic) opt.reasoning.value = entry.reasoningEffort || '';
            else syncReasoningOptions(profile, entry);
        }
    }

    function clampThinkingBudget(account: any, entry: any, editedField: any) {
        if (!account || !entry || account.provider !== 'anthropic' || !entry.thinking) return;
        entry.thinkingBudget = aiClampInt(entry.thinkingBudget, 1024, 393215, 8000);
        if (entry.outputWindow > entry.thinkingBudget) return;
        if (editedField === 'outputWindow') {
            entry.thinkingBudget = Math.max(1024, entry.outputWindow - 1024);
            if (entry.outputWindow <= entry.thinkingBudget) {
                entry.outputWindow = 2048;
                entry.thinkingBudget = 1024;
            }
        } else {
            entry.outputWindow = Math.min(OUTPUT_WINDOW_MAX, entry.thinkingBudget + 4096);
        }
    }

    // 编辑器当前正在编辑的模型条目：编辑器内选中的条目优先，其次激活条目。
    // 个性化页的刷新入口：子域在本文件末尾才构造，这里用可变引用避开 TDZ，
    // 也让 refreshSettingsPane 在「无模型账号提前返回」之前就能刷新该页。
    let refreshPersonaPane: any = null;

    // 注入预览（设置 → AI → 上下文注入）：四张卡各一框，内容由真实组装路径产出
    // （workspaceContextPreview 同步产工作区组；injectionPreview 异步产其余三组）。
    // 无当前会话 / 宿主未注入预览函数 / 组装抛错时清空——预览是辅助信息，不该把设置页带崩；
    // 失败原因写进调试日志（logFrontend 可选注入），不弹提示打断用户。
    // AGENTS.md：真实预览只回占位块并渲染成「文件路径（字符数）」链接行（点击打开原文件）；
    // 示例预览直接给 <agents_md> 正文块，按纯文本渲染、不出链接。
    let injectPreviewSeq = 0;
    function renderInjectBlocks(node: any, blocks: any) {
        if (!node) return;
        node.textContent = '';
        if (!Array.isArray(blocks)) return;
        blocks.forEach((block: any, index: number) => {
            if (index > 0) node.appendChild(document.createTextNode('\n\n'));
            if (block && Array.isArray(block.agents) && block.agents.length) {
                const lines = String(block.text || '').split('\n');
                lines.forEach((line, lineIndex: number) => {
                    if (lineIndex > 0) node.appendChild(document.createTextNode('\n'));
                    const file = block.agents.find((f: any) => line.includes(f.path) || line.includes(f.file));
                    const label = line.replace(/^·\s*/, '');
                    if (file && openPath) {
                        const link = document.createElement('a');
                        link.href = '#';
                        link.className = 'inject-preview-file';
                        link.textContent = label;
                        link.addEventListener('click', (ev) => {
                            ev.preventDefault();
                            openPath(file.path);
                        });
                        node.appendChild(link);
                    } else {
                        node.appendChild(document.createTextNode(label));
                    }
                });
            } else if (block && block.text) {
                node.appendChild(document.createTextNode(String(block.text)));
            }
        });
    }
    // 没有会话宿主时的预览替身（独立设置窗不启动会话运行时）：空会话的作用域根经 scopeRootOf
    // 回退到窗口工作区，预览照常反映发起窗口的 AGENTS.md / 记忆 / 项目规则；id 为空，按 id 落盘
    // 与监听的路径都不会认领它。
    const SCOPE_ONLY_SESSION = Object.freeze({id: '', title: '', messages: [] as unknown[]});
    // 「示例」徽标：设置窗示例模式（独立设置窗没有会话、也不绑定工作区，真实预览必然残缺）下，
    // 预览框上方标一行，明确告诉用户这些内容是示例输入而不是当前状态。
    function renderInjectSampleBadge(node: any, sample: any) {
        if (!node) return;
        node.hidden = !sample;
    }
    function refreshInjectPreview() {
        const seq = ++injectPreviewSeq;
        const session = currentSession() || SCOPE_ONLY_SESSION;
        if (opt.injectPreview) {
            let text = '';
            let sample = false;
            try {
                if (workspaceContextPreview) {
                    const preview: any = workspaceContextPreview(session);
                    if (preview && typeof preview === 'object') {
                        text = String(preview.text || '');
                        sample = preview.sample === true;
                    } else {
                        text = preview || '';
                    }
                }
            } catch (e) {
                if (typeof ctx.logFrontend === 'function') {
                    // 忽略原因：日志通道自身失败时静默，预览已清空，不再叠加处理
                    try { ctx.logFrontend('[inject-preview] 预览组装失败：' + ((e as Error)?.message || e)); } catch (ignored) {}
                }
                text = '';
            }
            opt.injectPreview.textContent = text;
            renderInjectSampleBadge(opt.injectPreviewSample, sample);
        }
        if (!injectionPreview) return;
        Promise.resolve(injectionPreview(session)).then((preview: any) => {
            if (seq !== injectPreviewSeq) return;
            if (opt.injectPreview && preview && typeof preview.workspace === 'string') {
                opt.injectPreview.textContent = preview.workspace;
                renderInjectSampleBadge(opt.injectPreviewSample, preview.workspaceSample === true && !!preview.workspace);
            }
            const projectBlocks = preview && Array.isArray(preview.project) ? preview.project : [];
            const personaBlocks = preview && Array.isArray(preview.persona) ? preview.persona : [];
            const envBlocks = preview && Array.isArray(preview.env) ? preview.env : [];
            renderInjectBlocks(opt.injectPreviewProject, projectBlocks);
            renderInjectBlocks(opt.injectPreviewPersona, personaBlocks);
            renderInjectBlocks(opt.injectPreviewEnv, envBlocks);
            // 三张卡的「示例」徽标：跟随工作区组的示例标记（设置窗示例模式下四框同源），
            // 但本卡开关全关、预览为空时不显示——预览框 :empty 已隐藏，只剩徽标悬空会误导。
            const sample = !!(preview && preview.workspaceSample === true);
            renderInjectSampleBadge(opt.injectPreviewProjectSample, sample && projectBlocks.length > 0);
            renderInjectSampleBadge(opt.injectPreviewPersonaSample, sample && personaBlocks.length > 0);
            renderInjectSampleBadge(opt.injectPreviewEnvSample, sample && envBlocks.length > 0);
        }).catch((e: any) => {
            if (seq !== injectPreviewSeq) return;
            if (typeof ctx.logFrontend === 'function') {
                // 忽略原因：日志通道自身失败时静默，预览已清空，不再叠加处理
                try { ctx.logFrontend('[inject-preview] 预览组装失败：' + ((e as Error)?.message || e)); } catch (ignored) {}
            }
            renderInjectBlocks(opt.injectPreviewProject, []);
            renderInjectBlocks(opt.injectPreviewPersona, []);
            renderInjectBlocks(opt.injectPreviewEnv, []);
            renderInjectSampleBadge(opt.injectPreviewProjectSample, false);
            renderInjectSampleBadge(opt.injectPreviewPersonaSample, false);
            renderInjectSampleBadge(opt.injectPreviewEnvSample, false);
        });
    }

// ===== 窗口提示与目录状态 =====
    // 窗口字段的可读回显：输入框里是「256K」这类紧凑写法，右侧给出精确 token 数，
    // 免得 1M 到底是多少全靠猜（换算唯一来源仍是 ai-config-model 的 parseTokenAmount）。
    function renderWindowHints(entry: any) {
        const fmt = (node: any, value: any) => {
            if (!node) return;
            const n = Math.round(Number(value) || 0);
            node.textContent = n > 0 ? n.toLocaleString('en-US') + ' tokens' : '—';
        };
        fmt(opt.contextHuman, entry && entry.contextWindow);
        fmt(opt.maxTokensHuman, entry && entry.outputWindow);
    }

// ===== 模型字段同步 =====
    // 窗口/能力三个字段的界面回写：整页刷新与「配置表回填」共用，避免两处各写一份
    function syncModelFieldsFromEntry(entry: any) {
        if (!entry) return;
        if (opt.contextWindow) opt.contextWindow.value = formatTokenAmount(entry.contextWindow);
        if (opt.maxTokens) opt.maxTokens.value = formatTokenAmount(entry.outputWindow);
        if (opt.rpm) opt.rpm.value = Number(entry.rpm) > 0 ? String(entry.rpm) : '';
        if (opt.note) opt.note.value = String(entry.note || '');
        if (opt.modalities) {
            for (const node of opt.modalities.querySelectorAll('input[data-modality]')) {
                node.checked = entry.modalities[node.dataset.modality] !== false;
            }
        }
        renderWindowHints(entry);
    }



    // 模型 ID 行最右侧的「按配置表填充」出口：只有配置表命中、且窗口/能力已被手动调整
    // （autoFilled 被清掉）时才显示，其余情况不打扰。账号 + 条目一起查：v2 开启时跨平台同 ID 命中各自的条目。
    function renderCatalogNote() {
        if (!opt.catalogFill) return;
        const profile = activeProfile();
        const entry = modelMod.editorEntryOf(profile);
        const hit = catalogHintFor(modelCatalog, profile, entry);
        const show = !!hit && !canAutoFill(entry);
        opt.catalogFill.classList.toggle('hidden', !show);
    }

    // 设置页「模型配置表」状态行
    function refreshCatalogStatus() {
        if (!opt.catalogStatus) return;
        const status = modelCatalog.status();
        const parts = [(status.remote ? '远端' : '内置') + ' ' + status.count + ' 个模型', '版本 ' + status.version];
        parts.push(status.fetchedAt ? '同步于 ' + relativeTime(status.fetchedAt) : '尚未同步远端');
        opt.catalogStatus.textContent = parts.join(' · ');
        if (opt.catalogAuto) opt.catalogAuto.checked = status.autoSync;
        if (opt.catalogUrl && document.activeElement !== opt.catalogUrl) {
            opt.catalogUrl.value = String(settings.aiCatalogURL || '');
        }
    }

    // 新家族 Claude（Opus 4.6 起 / 5.x）只接受自适应思考，传固定预算会 400：
    // 预算输入留着只会误导，禁用并换一句说明。判定来源是模型配置表的 thinkingBudget 标记。
    // 非 Anthropic 走配置表 thinkingToggle 的方言开关时，同一行改作普通「思考」开关（隐藏预算）。
    // v2：提示改读账号上下文的 control（off=forbidden 强制思考、可关在档位菜单选「关」）。
    function refreshThinkingHint() {
        const profile = activeProfile();
        const entry = modelMod.editorEntryOf(profile);
        const anthropic = !!profile && profile.provider === 'anthropic';
        const mode = normalizeReasoningMode(entry && entry.reasoningMode);
        const view = thinkingControlView(modelCatalog, profile, entry);
        const toggleMode = view.toggleMode;
        const adaptive = view.adaptive;
        for (const node of [opt.budgetNote, opt.budgetUnit]) {
            if (node) node.classList.toggle('hidden', !anthropic);
        }
        if (opt.budget) {
            opt.budget.classList.toggle('hidden', !anthropic);
            opt.budget.disabled = adaptive;
            opt.budget.dataset.tip = adaptive ? '该模型使用自适应思考，不接受固定思考预算' : '';
        }
        if (opt.thinkingLabel) opt.thinkingLabel.textContent = anthropic ? '扩展思考' : '思考';
        if (opt.thinkingHint) {
            if (view.v2 && anthropic) {
                opt.thinkingHint.textContent = view.thinkingUnsupported
                    ? '该模型不支持扩展思考。'
                    : (adaptive
                        ? '该模型使用自适应思考（深度由服务端决定），思考预算不生效；开启后请求省略 temperature。'
                        : '开启后请求省略 temperature，预算须小于最大输出，调整时会自动修正。');
            } else if (view.v2) {
                if (toggleMode === 'forced') {
                    opt.thinkingHint.textContent = '该模型始终开启思考，无法关闭。';
                } else if (mode === 'default') {
                    opt.thinkingHint.textContent = view.offDeclared
                        ? '可在「推理强度」选「关」显式关闭思考；自动不注入参数。'
                        : '模型未声明关闭方式：自动不注入参数，选档位才发强度。';
                } else {
                    opt.thinkingHint.textContent = '';
                }
            } else if (!anthropic && toggleMode === 'forced') {
                opt.thinkingHint.textContent = '该模型始终开启思考，无法关闭。';
            } else if (!anthropic && toggleMode === 'toggle') {
                opt.thinkingHint.textContent = '关闭后按厂商协议下发关闭字段（thinking.type / enable_thinking）；开启后按服务商默认思考。';
            } else {
                opt.thinkingHint.textContent = adaptive
                    ? '该模型使用自适应思考（深度由服务端决定），思考预算不生效；开启后请求省略 temperature。'
                    : '仅 Anthropic 原生可用；开启后请求省略 temperature，预算须小于最大输出，调整时会自动修正。';
            }
        }
        if (opt.thinking) {
            if (toggleMode === 'forced' || view.thinkingUnsupported) opt.thinking.disabled = true;
            else if (profile) opt.thinking.disabled = false;
        }
    }

// ===== 面板刷新 =====
    function refreshTempAvailability(profile: any, entry: any) {
        const tempOff = !!profile && profile.provider === 'anthropic' && entry && entry.thinking === true;
        if (opt.temp) opt.temp.disabled = !profile || !!tempOff;
        toggleEditorNode(document.getElementById('ai-opt-temp-na'), !!tempOff);
        const badge = document.getElementById('ai-opt-adv-badge');
        if (badge) {
            let count = 0;
            if (profile) {
                const proxy = String(profile.proxy || '');
                if (proxy && proxy !== 'system' && proxy !== 'direct') count += 1;
                if (profile.extraHeaders && Object.keys(profile.extraHeaders).length) count += 1;
                if (profile.extraBody && Object.keys(profile.extraBody).length) count += 1;
                if (typeof profile.systemPromptInject === 'string' && profile.systemPromptInject.trim()) count += 1;
            }
            badge.textContent = count > 0 ? count + ' 项已配' : '';
            toggleEditorNode(badge, count > 0);
        }
    }

    function refreshSettingsPane() {
        if (refreshPersonaPane) refreshPersonaPane();
        // 智能体 pane 已迁为应用页面标签页（core/app-pages.js）：列表真源渲染由标签页 mount /
        // bridgeRefreshAgents 驱动；这里留着幂等兜底（pane 在停靠区时渲染不可见）
        if (agentsMod) agentsMod.renderAgentsPane();
        ensureEditorExtras();
        const profile = activeProfile();
        const entry = modelMod.editorEntryOf(profile);
        ctx.ui.renderProfileSelect();
        refreshThinkingVisibility();
        settingsFormDisabled(!profile);
        refreshThinkingHint();
        refreshTempAvailability(profile, entry);
        editorKeyCopy?.sync();
        if (modelMod.editorOpen && modelMod.editorOpen()) modelMod.renderSupplierRows?.();
        if (!profile || !entry) {
            if (opt.name) opt.name.value = '';
            if (opt.baseURL) opt.baseURL.value = '';
            if (opt.fullUrl) opt.fullUrl.checked = false;
            if (privacySwitchEl) privacySwitchEl.checked = false;
            if (privacySelectEl) { privacySelectEl.value = 'l2'; refreshSelect(privacySelectEl); }
            if (opt.extraBody) opt.extraBody.value = '';
            if (opt.systemPromptInject) opt.systemPromptInject.value = '';
            if (opt.apiKey) opt.apiKey.value = '';
            if (opt.model) opt.model.value = '';
            if (opt.temp) opt.temp.value = '0.7';
            if (opt.tempVal) opt.tempVal.textContent = '0.7';
            if (opt.maxTokens) opt.maxTokens.value = '';
            if (opt.rpm) opt.rpm.value = '';
            if (opt.reasoningMode) opt.reasoningMode.value = 'default';
            if (opt.reasoning) opt.reasoning.value = '';
            if (opt.reasoningCustom) opt.reasoningCustom.value = '';
            if (opt.thinking) opt.thinking.checked = false;
            if (opt.budget) opt.budget.value = '8000';
            if (opt.contextWindow) opt.contextWindow.value = '';
            if (opt.provider) opt.provider.value = 'openai';
            if (opt.proxy) opt.proxy.value = 'system';
            if (opt.proxyURL) { opt.proxyURL.value = ''; opt.proxyURL.disabled = true; }
            if (opt.headers) opt.headers.value = '';
            renderWindowHints(null);
            refreshCatalogPlatformField(null);
            renderCatalogNote();
            refreshCatalogStatus();
            modelMod.renderModelEntries();
            return;
        }
        if (opt.name) opt.name.value = profile.name;
        if (opt.provider) opt.provider.value = profile.provider;
        refreshCatalogPlatformField(profile);
        if (opt.baseURL) opt.baseURL.value = profile.baseURL;
        if (opt.baseURLTip) {
            opt.baseURLTip.dataset.tip = profile.provider === 'anthropic'
                ? '填写兼容 Claude API 的服务端点地址，不要以斜杠结尾'
                : '填写兼容 OpenAI Chat Completions 的服务端点地址，不要以斜杠结尾';
        }
        if (opt.fullUrl) opt.fullUrl.checked = profile.fullUrl === true;
        const acctPrivacy = normalizeAccountPrivacy(profile.privacy);
        if (privacySwitchEl) privacySwitchEl.checked = acctPrivacy.enabled;
        if (privacySelectEl) { privacySelectEl.value = acctPrivacy.level; refreshSelect(privacySelectEl); }
        if (opt.extraBody) {
            const bodyText = Object.keys(profile.extraBody || {}).length
                ? JSON.stringify(profile.extraBody, null, 2) : '';
            if (document.activeElement !== opt.extraBody) opt.extraBody.value = bodyText;
        }
        if (opt.systemPromptInject && document.activeElement !== opt.systemPromptInject) {
            opt.systemPromptInject.value = typeof profile.systemPromptInject === 'string' ? profile.systemPromptInject : '';
        }
        if (opt.apiKey) opt.apiKey.value = profile.apiKey;
        if (opt.model) opt.model.value = entry.model;
        if (opt.temp) opt.temp.value = String(profile.temperature);
        if (opt.tempVal) opt.tempVal.textContent = String(profile.temperature);
        if (opt.reasoningMode) opt.reasoningMode.value = normalizeReasoningMode(entry.reasoningMode);
        if (opt.reasoningCustom && document.activeElement !== opt.reasoningCustom) {
            opt.reasoningCustom.value = String(entry.reasoningCustom || '');
        }
        if (opt.reasoning && entry) {
            if (profile.provider === 'anthropic') opt.reasoning.value = entry.reasoningEffort || '';
            else syncReasoningOptions(profile, entry);
        }
        refreshReasoningCustomHint(entry);
        if (opt.thinking) {
            const view = thinkingControlView(modelCatalog, profile, entry);
            opt.thinking.checked = view.toggleMode === 'forced' || entry.thinking === true;
        }
        if (opt.budget) opt.budget.value = String(entry.thinkingBudget);
        syncModelFieldsFromEntry(entry);
        if (opt.proxy) {
            const proxy = aiTextOf(profile.proxy);
            const mode = proxy === 'direct' ? 'direct' : (proxy && proxy !== 'system' ? 'custom' : 'system');
            opt.proxy.value = mode;
            if (opt.proxyURL) {
                opt.proxyURL.value = mode === 'custom' ? proxy : '';
                opt.proxyURL.disabled = mode !== 'custom';
            }
        }
        if (opt.headers) {
            opt.headers.value = Object.entries(profile.extraHeaders || {})
                .map(([name, value]) => name + '=' + value).join('\n');
        }
        renderWindowHints(entry);
        renderCatalogNote();
        refreshCatalogStatus();
        modelMod.renderModelEntries();
    }

// ===== 子代理模型选项 =====
    // 子代理模型下拉：跟随当前模型（默认）+ 所有账号下的模型条目；自选模型是同一份条目的
    // 多选弹层（core/controls/multi-select）。同一份条目也填「辅助任务模型」下拉。
    // refreshChatSettings 打开设置时就会跑，用签名比对避免重建下拉打断交互。
    function renderSubAgentModelOptions() {
        const cfg = getConfig();
        const groups = cfg.profileGroups;
        const profiles = cfg.profiles || [];
        // 模型归分组：签名与选项都按「账号的实际模型清单」走（组内成员看分组清单）
        const signature = profiles.map((account) =>
            account.id + ':' + accountModelsOf(account, groups).map((entry) =>
                entry.id + ':' + (modelRefLabel(account, entry) || '')).join(',')).join('|');
        const fill = (select: any, followLabel: any) => {
            if (!select) return;
            if (select.dataset.optionsSig === signature) return;
            select.dataset.optionsSig = signature;
            fillModelSelect(select, followLabel, profiles, groups);
        };
        if (opt.subAgentModel) {
            fill(opt.subAgentModel, '跟随当前模型（默认）');
            const wanted = resolveModelRef(getConfig().subAgentModel, profiles, getConfig().profileGroups);
            if (opt.subAgentModel.value !== wanted) opt.subAgentModel.value = wanted;
        }
        // 辅助任务模型（标题 / 摘要等后台小任务）：同一份账号条目，首项 = 跟随当前会话模型；
        // 引用失效时归一化已经把配置清空，这里跟着回到首项（失效回退默认）
        if (opt.helperModel) {
            fill(opt.helperModel, '跟随当前会话模型（默认）');
            const wanted = resolveModelRef(getConfig().helperModel, profiles, getConfig().profileGroups);
            if (opt.helperModel.value !== wanted) opt.helperModel.value = wanted;
        }
        // 逐个配置开关：关时只露统一模型行；开时露出各辅助任务自己的下拉（值取自 helperTaskModels）
        const perTask = getConfig().helperPerTask === true;
        if (opt.helperPerTask) opt.helperPerTask.checked = perTask;
        if (opt.helperUnifiedRow) opt.helperUnifiedRow.classList.toggle('hidden', perTask);
        for (const [row, select, kind] of [
            [opt.helperRowTitle, opt.helperModelTitle, 'title'],
            [opt.helperRowSummary, opt.helperModelSummary, 'summary'],
            [opt.helperRowSuggest, opt.helperModelSuggest, 'suggest'],
        ] as const) {
            if (row) row.classList.toggle('hidden', !perTask);
            if (select) {
                fill(select, '跟随当前会话模型（默认）');
                const wanted = resolveModelRef(getConfig().helperTaskModels?.[kind] || '', profiles, getConfig().profileGroups);
                if (select.value !== wanted) select.value = wanted;
            }
        }
        // 自选模型多选：候选 = 全部账号条目（按账号分组），已勾选 = 配置里的白名单引用。
        // 控件只建一次（挂载点在 index.html），这里只同步候选与勾选——签名没变就跳过，
        // 避免打开设置页时重建面板打断正在勾选的交互（与 fill 的签名比对同口径）。
        if (opt.subAgentChoices && typeof document !== 'undefined') {
            if (!subAgentChoicesControl) {
                subAgentChoicesControl = createMultiSelect({
                    id: 'ai-opt-subagent-choices-btn',
                    emptyLabel: '未启用',
                    countLabel: (count: number) => '已勾选 ' + count + ' 个',
                    emptyText: '无匹配模型',
                    onChange: (values: string[]) => {
                        getConfig().subAgentModelChoices = values.slice();
                        saveAIConfig();
                        setSettingsStatus(values.length
                            ? '子代理自选模型：' + values.length + ' 个候选（主代理可在 spawn_agent 里点名）'
                            : '子代理自选模型：关闭（请求里不带 model 参数）', 'ok');
                    },
                });
                opt.subAgentChoices.appendChild(subAgentChoicesControl.element);
            }
            const items = profiles.flatMap((account) =>
                accountModelsOf(account, groups).map((entry) => ({
                    value: account.id + '|' + entry.id,
                    label: (entry && entry.model ? String(entry.model).trim() : '')
                        || modelRefLabel(account, entry) || (account.id + '|' + entry.id),
                    group: account.name || account.id,
                })));
            const wanted = subAgentModelChoicesFrom(getConfig().subAgentModelChoices, profiles, groups)
                .map((choice: any) => choice.ref);
            const current = subAgentChoicesControl.value;
            const sameItems = JSON.stringify(items) === JSON.stringify(subAgentChoicesItems);
            const sameValues = current.length === wanted.length && current.every((v: string, i: number) => v === wanted[i]);
            if (!sameItems) {
                subAgentChoicesItems = items;
                subAgentChoicesControl.setItems(items);
            }
            if (!sameValues) subAgentChoicesControl.setSelected(wanted);
        }
    }

// ===== 聊天设置与记忆路径 =====
    function refreshChatSettings() {
        if (opt.displayMode) opt.displayMode.value = settings.aiFloatMode === 'fullscreen' ? 'fullscreen' : 'dock';
        if (opt.sendKey) opt.sendKey.value = settings.aiSendKey === 'ctrl-enter' ? 'ctrl-enter' : 'enter';
        if (opt.longPaste) opt.longPaste.value = normalizePasteMode(settings.aiLongPaste);
        if (opt.outputLang) opt.outputLang.value = ['zh', 'en', 'auto'].includes(getConfig().outputLanguage) ? getConfig().outputLanguage : 'zh';
        const chatFont = aiClampInt(settings.aiChatFont, 10, 32, 14);
        if (opt.chatFont) opt.chatFont.value = String(chatFont);
        if (opt.chatFontVal) opt.chatFontVal.value = String(chatFont);
        if (opt.chatFontEn) {
            opt.chatFontEn.value = settings.aiChatFontEn || 'follow';
            if (!opt.chatFontEn.value) opt.chatFontEn.value = 'follow';
        }
        if (opt.chatFontCjk) {
            opt.chatFontCjk.value = settings.aiChatFontCjk || 'follow';
            if (!opt.chatFontCjk.value) opt.chatFontCjk.value = 'follow';
        }
        if (opt.chatFontCode) {
            opt.chatFontCode.value = settings.aiChatCodeFont || 'follow';
            if (!opt.chatFontCode.value) opt.chatFontCode.value = 'follow';
        }
        if (opt.showThinking) opt.showThinking.checked = settings.aiShowThinking !== false;
        if (opt.alwaysCollapse) opt.alwaysCollapse.checked = settings.aiAlwaysCollapse === true;
        if (opt.toolChainStyle) opt.toolChainStyle.value = settings.aiToolChainStyle === 'quote' ? 'quote' : 'card';
        if (opt.showUsage) opt.showUsage.checked = settings.aiShowUsage === true;
        if (opt.sessionRail) opt.sessionRail.checked = settings.aiSessionRail !== false; // 默认开启
        if (opt.historyRecall) opt.historyRecall.checked = settings.aiComposerHistory !== false;
        if (opt.showQuotaPill) opt.showQuotaPill.checked = settings.aiShowQuotaPill === true;
        if (opt.turnMetaAll) opt.turnMetaAll.checked = settings.aiShowEveryTurnMeta === true;
        if (opt.contextSlim) opt.contextSlim.checked = settings.aiContextSlim !== false;
        // 认知索引：可选启用，默认关（§5.3）；AI 侧启停走 app_control 的 cognition_toggle 审批卡
        if (opt.cognition) opt.cognition.checked = settings.aiCognition === true;
        if (opt.assistantCard) opt.assistantCard.checked = settings.aiAssistantCard === true;
        if (opt.inlineWidgets) opt.inlineWidgets.checked = settings.aiInlineWidgets !== false;
        for (const [name, key] of dynamicControls) if (opt[name]) opt[name].checked = settings[key] !== false;
        if (chatVisualSelect) {
            // 程序化改 value 不触发 change，enhanceSelect 同步触发器文本（与目录平台下拉同一写法）
            chatVisualSelect.setValue(normalizeChatVisualMode(settings.aiChatVisualMode));
            if (typeof enhanceSelect === 'function') enhanceSelect(chatVisualSelect.control);
        }
        if (opt.todosExpanded) opt.todosExpanded.checked = settings.aiTodosDefaultExpanded === true;
        if (opt.autoCollapseEditor) opt.autoCollapseEditor.checked = settings.aiAutoCollapseEditor === true;
        if (opt.expandEditorOnTab) opt.expandEditorOnTab.checked = settings.editorExpandOnNewTab !== false;
        if (opt.autoTitle) opt.autoTitle.checked = getConfig().autoTitle !== false;
        if (opt.autoTitleRefresh) opt.autoTitleRefresh.checked = getConfig().autoTitleRefresh === true;
        if (opt.suggestNext) opt.suggestNext.checked = getConfig().suggestNext !== false;
        if (opt.suggestStyle) opt.suggestStyle.checked = getConfig().suggestStyle === true;
        if (opt.suggestAdaptive) opt.suggestAdaptive.checked = getConfig().suggestAdaptive === true;
        if (opt.suggestBehavior) opt.suggestBehavior.checked = getConfig().suggestBehavior === true;
        if (opt.suggestBehaviorUse) opt.suggestBehaviorUse.checked = getConfig().suggestBehaviorUse === true;
        reviewOptions.refresh();
        if (opt.defaultScope) opt.defaultScope.value = normalizeDefaultScope(getConfig().defaultScope);
        // 新会话默认桌面控制：未安装（MCP 快照里没有 windows 工具）时该项不可选
        if (opt.defaultDesktop) {
            opt.defaultDesktop.checked = getConfig().defaultDesktopControl === true;
            opt.defaultDesktop.disabled = typeof desktopInstalled === 'function' ? !desktopInstalled() : false;
            // 「去安装…」按钮走 UI 工厂生成，data-open-app-page 交给 settings-ui 点击委托。
            // replaceChildren 保证重复打开设置不叠加按钮。
            const slot = opt.defaultDesktopInstall;
            if (slot) {
                const installBtn = createButton({label: '去安装…', size: 'sm'});
                installBtn.setAttribute('data-open-app-page', 'external-tools');
                slot.replaceChildren(installBtn);
            }
        }
        if (opt.logEnabled) opt.logEnabled.checked = getConfig().logEnabled !== false;
        if (opt.worklog) opt.worklog.checked = getConfig().worklogEnabled !== false;
        if (opt.appControl) opt.appControl.checked = appControlOn();
        if (opt.notifyInApp) opt.notifyInApp.checked = getConfig().notifyInApp === true;
        if (opt.notifySystem) opt.notifySystem.checked = getConfig().notifySystem === true;
        if (opt.notifyFinish) opt.notifyFinish.checked = getConfig().notifyFinish !== false;
        if (opt.retryMax) opt.retryMax.value = String(getConfig().retryMax);
        if (opt.toolExecEnabled) opt.toolExecEnabled.checked = getConfig().toolExecEnabled !== false;
        if (opt.toolFailureMax) opt.toolFailureMax.value = String(resolveToolFailureMax(getConfig().toolFailureMax));
        if (opt.subAgentMax) opt.subAgentMax.value = String(getConfig().subAgentMax);
        if (opt.subAgentMaxDepth) opt.subAgentMaxDepth.value = String(getConfig().subAgentMaxDepth);
        if (opt.subAgentRounds) opt.subAgentRounds.value = String(aiClampInt(getConfig().subAgentRounds, 3, 200, 200));
        renderSubAgentModelOptions();
        if (opt.skillIndexMax) opt.skillIndexMax.value = String(aiClampInt(getConfig().skillIndexMaxUser, 1, 100, 100));
        if (opt.notifyError) opt.notifyError.checked = getConfig().notifyError !== false;
        if (opt.notifyAsk) opt.notifyAsk.checked = getConfig().notifyAsk !== false;
        if (opt.notifyApprove) opt.notifyApprove.checked = getConfig().notifyApprove !== false;
        if (opt.notifySound) opt.notifySound.checked = getConfig().notifySound !== false;
        if (opt.askTimeout) opt.askTimeout.value = String(aiClampInt(getConfig().askTimeout, 0, 3600, 300));
        if (opt.askTimeoutAction) opt.askTimeoutAction.value = getConfig().askTimeoutAction || 'recommended';
        if (opt.idleTimeout) opt.idleTimeout.value = String(aiClampInt(getConfig().idleTimeoutSec, 30, 3600, 300));
        refreshToolParallelLimits();
        if (opt.logPath) {
            opt.logPath.textContent = '统计中…';
            opt.logPath.title = '';
            getAILogRoot().then((dir: any) => {
                if (opt.logPath) {
                    opt.logPath.textContent = aiShortenPathForDisplay(dir);
                    opt.logPath.title = dir;
                }
            }).catch(() => {
                if (opt.logPath) {
                    opt.logPath.textContent = '不可用';
                    opt.logPath.title = '';
                }
            });
        }
        if (opt.memoryMode) opt.memoryMode.value = getConfig().memoryMode === 'app' ? 'app' : 'workspace';
        for (const [optKey, settingKey] of Object.entries(AI_INJECT_OPTION_MAP)) {
            if (opt[optKey]) opt[optKey].checked = settings[settingKey] !== false;
        }
        refreshInjectPreview();
        if (opt.agentsBudget) opt.agentsBudget.value = String(clampBudgetKb(settings.aiAgentsBudgetKb));
        if (opt.threshold) opt.threshold.value = String(aiClamp(Number(getConfig().autoCompactThreshold) || 0.8, 0.5, 0.95));
        if (opt.autoCompact) opt.autoCompact.checked = getConfig().autoCompact !== false;
        permMod.renderApprovedSettings();
        permMod.renderPluginToolSettings();
        prefMod.renderPreferenceSettings();
        permMod.renderPermissionSettings();
        permMod.refreshPermissionEditors().catch(() => {});
    }

    function refreshMemoryPath() {
        if (!opt.memoryPath) return;
        opt.memoryPath.textContent = '记忆目录：统计中…';
        resolveMemoryDir().then((mem: any) => {
            // 无根（workspace 模式 + harness 未绑定会话 / 会话沙盒未就绪）：明确说明不可用，
            // 不再显示「（none）：」后面跟空串（独立审查 🟢）。
            if (!mem || !mem.dir) {
                opt.memoryPath.textContent = '记忆目录：不可用（当前会话未绑定工作区）';
                return;
            }
            opt.memoryPath.textContent = '记忆目录（' + mem.mode + '）：' + mem.dir;
        }).catch((e: any) => {
            opt.memoryPath.textContent = '记忆目录：' + (((e as Error)?.message) || e);
        });
    }

    async function pullModelsForEditor(anchor: HTMLElement | null) {
        const profile = activeProfile();
        if (!profile) return;
        setSettingsStatus('获取中…');
        try {
            const gid = String((profile as any).groupId || '');
            const candidates = gid
                ? [groupCurrentMember(getConfig(), gid),
                    ...accountGroupMembers(getConfig(), gid)]
                    .filter((m: any, i: number, arr: any[]) => m && arr.findIndex((x: any) => x.id === m.id) === i)
                : [profile];
            let list: string[] = [];
            let lastError: any = null;
            let usedProfile: any = null;
            for (const member of candidates) {
                try {
                    const models = await backend.AIListModels(configForProfile(member));
                    list = (Array.isArray(models) ? models : [])
                        .map((item: any) => String(typeof item === 'string' ? item : (item && item.id) || '').trim())
                        .filter(Boolean);
                    if (list.length) { usedProfile = member; break; }
                } catch (e) {
                    lastError = e;
                }
            }
            if (!list.length) {
                setSettingsStatus(lastError ? '失败：' + (((lastError as Error)?.message) || lastError) : '未返回模型',
                    lastError ? 'error' : undefined);
                return;
            }
            setSettingsStatus('可用模型 ' + list.length + ' 个，勾选后添加', 'ok');
            showModelListPicker(usedProfile || profile, list, {
                anchor: anchor || opt.models,
                onAdded: () => { modelMod.renderModelEntries(); refreshSettingsPane(); },
            });
        } catch (e) {
            setSettingsStatus('失败：' + (((e as Error)?.message) || e), 'error');
        }
    }

    function updateProfileField<K extends keyof AISettingsProfile>(field: K, value: AISettingsProfile[K]) {
        const profile = activeProfile();
        if (!profile) return;
        profile[field] = value;
        saveAIConfig();
        if (field === 'name' || field === 'provider') ctx.ui.renderProfileSelect();
        if (field === 'provider') refreshThinkingVisibility();
        if ((field === 'name' || field === 'apiKey') && modelMod.editorOpen && modelMod.editorOpen()) modelMod.renderSupplierRows?.();
        if (['name', 'provider', 'baseURL', 'apiKey'].includes(field) && opt.modelList) modelMod.renderModelList();
        ctx.ui.updateComposerState();
    }

// ===== 事件绑定 =====
    let disposeDisplayBindings: (() => void) | undefined;
    function bindSettingsPane() {
        disposeDisplayBindings?.();
        disposeDisplayBindings = undefined;
        if (!opt.name && !opt.modelList) return;
        if (opt.name) opt.name.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            const next = String(opt.name.value || '').trim();
            if (!next) {
                opt.name.value = profile.name;
                return;
            }
            const sliced = next.slice(0, 60);
            if (sliced === profile.name) {
                opt.name.value = sliced;
                return;
            }
            updateProfileField('name', sliced);
            refreshSettingsPane();
        });
        if (opt.provider) opt.provider.addEventListener('change', () => {
            updateProfileField('provider', ['anthropic', 'responses'].includes(opt.provider.value) ? opt.provider.value : 'openai');
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (profile && entry && profile.provider === 'anthropic' && entry.thinking) {
                clampThinkingBudget(profile, entry, 'thinking');
                saveAIConfig();
            }
            refreshTempAvailability(profile, entry);
            // 协议变化会改变 v2 解析结果：提示与档位控件一起刷新
            refreshThinkingVisibility();
            refreshThinkingHint();
            renderCatalogNote();
            modelMod.renderModelEntries();
            if (profile) modelMod.renderSupplierRows?.();
        });
        for (const [node, field] of [[opt.baseURL, 'baseURL'], [opt.apiKey, 'apiKey']] as const) {
            if (!node) continue;
            node.addEventListener('input', () => {
                updateProfileField(field, String(node.value || '').trim());
                editorKeyCopy?.sync();
                if (opt.status && (opt.status.classList.contains('ok') || opt.status.classList.contains('error'))) {
                    opt.status.textContent = '未测试';
                    opt.status.classList.remove('ok', 'error');
                }
            });
        }
        // 完整 URL：打开后 baseURL 原样当端点，不再拼接协议路径（下一轮生效）
        if (opt.fullUrl) opt.fullUrl.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            profile.fullUrl = opt.fullUrl.checked === true;
            saveAIConfig();
            setSettingsStatus(profile.fullUrl ? '完整 URL 已开启（下一轮生效）' : '完整 URL 已关闭（下一轮生效）', 'ok');
        });
        if (privacySwitchEl) privacySwitchEl.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            if (privacySwitchEl.checked) profile.privacy = {enabled: true, level: normalizePrivacyLevel(privacySelectEl?.value)};
            else delete profile.privacy;
            saveAIConfig();
            setSettingsStatus(profile.privacy ? '隐私模式已开启（发往该模型的内容自动脱敏，界面保留原文）' : '隐私模式已关闭', 'ok');
        });
        if (privacySelectEl) privacySelectEl.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile || !profile.privacy?.enabled) return;
            profile.privacy = {enabled: true, level: normalizePrivacyLevel(privacySelectEl.value)};
            saveAIConfig();
            setSettingsStatus('隐私保护等级已更新（下一轮生效）', 'ok');
        });
        // 请求体覆盖：JSON 对象，每轮合并进请求体；失焦解析并回填（格式化）
        if (opt.extraBody) opt.extraBody.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            const text = String(opt.extraBody.value || '').trim();
            if (!text) {
                profile.extraBody = {};
                saveAIConfig();
                setSettingsStatus('请求体覆盖已清空', 'ok');
                return;
            }
            let parsed: any;
            try {
                parsed = JSON.parse(text);
            } catch (e) {
                setSettingsStatus('请求体覆盖格式错误：需为合法 JSON 对象', 'error');
                return;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                setSettingsStatus('请求体覆盖格式错误：需为 JSON 对象（{...}）', 'error');
                return;
            }
            const keys = Object.keys(parsed);
            if (keys.length > 32) {
                setSettingsStatus('请求体覆盖最多 32 个键', 'error');
                return;
            }
            if (JSON.stringify(parsed).length > 64 * 1024) {
                setSettingsStatus('请求体覆盖过大（上限 64KB）', 'error');
                return;
            }
            profile.extraBody = parsed;
            saveAIConfig();
            setSettingsStatus('请求体覆盖已保存（' + keys.length + ' 个键）', 'ok');
            if (document.activeElement !== opt.extraBody) opt.extraBody.value = JSON.stringify(parsed, null, 2);
        });
        // 系统提示词注入：非空时每轮拼在系统提示词最前面（下一轮生效）
        if (opt.systemPromptInject) opt.systemPromptInject.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            const text = String(opt.systemPromptInject.value || '').trim();
            if (text.length > 16384) {
                setSettingsStatus('系统提示词注入过长（上限 16KB）', 'error');
                return;
            }
            profile.systemPromptInject = text;
            saveAIConfig();
            setSettingsStatus(text ? '系统提示词注入已保存（下一轮生效）' : '系统提示词注入已清空', 'ok');
            refreshTempAvailability(profile, modelMod.editorEntryOf(profile));
        });
        // 模型 ID 输入：写当前编辑条目；激活条目同步旧字段镜像（saveAIConfig 内统一处理）
        if (opt.model) opt.model.addEventListener('input', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.model = String(opt.model.value || '').trim();
            // 没被手改过的条目（autoFilled === true；存量无标记按手填）跟着配置表走：换 ID 就重新识别
            // 窗口与能力。按账号上下文查（协议 + catalogPlatform），只填目录里明确的字段，未知不覆盖。
            // 只回写这些控件，不做整页刷新——整页刷新会把光标从 ID 输入框里踢出去。
            autoFillEntryForAccount(modelCatalog, profile, entry);
            saveAIConfig();
            syncModelFieldsFromEntry(entry);
            if (opt.modelEntries) modelMod.renderModelEntries();
            refreshThinkingVisibility();
            refreshThinkingHint();
            renderCatalogNote();
            ctx.ui.updateComposerState();
        });
        if (opt.temp) {
            const apply = () => {
                const value = aiClamp(Number(opt.temp.value) || 0, 0, 2);
                if (opt.tempVal) opt.tempVal.textContent = String(value);
                updateProfileField('temperature', value);
            };
            opt.temp.addEventListener('input', apply);
        }
        // 输出窗口 / 上下文窗口：支持 K/M 单位（256K、1M、131K），失焦解析并格式化回填
        if (opt.maxTokens) opt.maxTokens.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.outputWindow = windowValue(opt.maxTokens.value, OUTPUT_WINDOW_MIN, OUTPUT_WINDOW_MAX, entry.outputWindow);
            entry.autoFilled = false;
            clampThinkingBudget(profile, entry, 'outputWindow');
            opt.maxTokens.value = formatTokenAmount(entry.outputWindow);
            saveAIConfig();
            refreshSettingsPane();
        });
        // 频率上限：超出的请求由 Go 侧排队（Config.RPMLimit），留空 = 不限。
        // 这是本地限流不是服务端配额，所以不做 K/M 之类单位解析。
        if (opt.rpm) opt.rpm.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            const raw = Number(String(opt.rpm.value || '').trim());
            entry.rpm = Number.isFinite(raw) && raw > 0 ? Math.min(6000, Math.round(raw)) : 0;
            entry.autoFilled = false;
            opt.rpm.value = entry.rpm > 0 ? String(entry.rpm) : '';
            saveAIConfig();
            setSettingsStatus(entry.rpm > 0 ? '频率上限：' + entry.rpm + ' 次 / 分钟' : '频率上限：不限', 'ok');
        });
        // 备注：纯偏好，写当前编辑条目；不碰 autoFilled（备注不是窗口/能力，不影响配置表托管）
        if (opt.note) opt.note.addEventListener('input', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.note = String(opt.note.value || '').trim();
            saveAIConfig();
            ctx.ui.renderModelChip();
        });
        if (opt.reasoningMode) opt.reasoningMode.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.reasoningMode = normalizeReasoningMode(opt.reasoningMode.value);
            // 切模式后旧档位 id 在新模式里不保证存在，统一回到「自动/不设」避免跨模式残留；
            // 同步写意图 'auto'，防止旧意图（如 off）盖住「自动」。
            entry.reasoningEffort = '';
            entry.thinkingIntent = 'auto';
            saveAIConfig();
            refreshThinkingVisibility();
            ctx.ui.renderModelChip();
        });
        if (opt.reasoningCustom) {
            opt.reasoningCustom.addEventListener('input', () => {
                const profile = activeProfile();
                const entry = modelMod.editorEntryOf(profile);
                if (!profile || !entry) return;
                entry.reasoningCustom = String(opt.reasoningCustom.value || '');
                saveAIConfig();
                refreshThinkingVisibility();
                ctx.ui.renderModelChip();
            });
        }
        if (opt.reasoning) opt.reasoning.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            if (profile.provider === 'anthropic') {
                entry.reasoningEffort = opt.reasoning.value || '';
            } else {
                entry.reasoningEffort = normalizeReasoningEffortForMode(
                    entry.reasoningMode, opt.reasoning.value || '', entry.reasoningCustom);
            }
            // 同步显式意图（关 → off，档位 → on，自动/不设 → auto），旧意图不再盖住本次选择。
            const selected = String(opt.reasoning.value || '').trim().toLowerCase();
            entry.thinkingIntent = selected === 'none' || selected === 'off' ? 'off'
                : (!selected || selected === 'auto') ? 'auto' : 'on';
            saveAIConfig();
            ctx.ui.renderModelChip();
        });
        if (opt.thinking) opt.thinking.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.thinking = !!opt.thinking.checked;
            entry.thinkingIntent = entry.thinking ? 'on' : 'off';
            const anthropic = profile.provider === 'anthropic';
            if (anthropic) clampThinkingBudget(profile, entry, 'thinking');
            saveAIConfig();
            refreshSettingsPane();
            if (anthropic) {
                if (entry.thinking) setSettingsStatus('扩展思考已开启：请求省略 temperature，预算 ' + entry.thinkingBudget, 'ok');
            } else {
                setSettingsStatus(entry.thinking ? '思考已开启' : '思考已关闭：请求将下发厂商方言关闭字段', 'ok');
            }
        });
        if (opt.budget) opt.budget.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.thinkingBudget = aiClampInt(opt.budget.value, 1024, 393215, 8000);
            clampThinkingBudget(profile, entry, 'thinkingBudget');
            saveAIConfig();
            refreshSettingsPane();
            setSettingsStatus('思考预算已设为 ' + entry.thinkingBudget + ' tokens', 'ok');
        });
        if (opt.contextWindow) opt.contextWindow.addEventListener('change', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!profile || !entry) return;
            entry.contextWindow = windowValue(opt.contextWindow.value, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX, entry.contextWindow);
            entry.autoFilled = false;
            opt.contextWindow.value = formatTokenAmount(entry.contextWindow);
            renderWindowHints(entry);
            saveAIConfig();
            modelMod.renderModelEntries();
            ctx.ui.updateContextCount();
        });
        if (opt.modalities) {
            opt.modalities.addEventListener('change', () => {
                const profile = activeProfile();
                const entry = modelMod.editorEntryOf(profile);
                if (!profile || !entry) return;
                for (const node of opt.modalities.querySelectorAll('input[data-modality]')) {
                    entry.modalities[node.dataset.modality] = !!node.checked;
                }
                entry.autoFilled = false;
                saveAIConfig();
                renderCatalogNote();
                ctx.ui.updateComposerState();
            });
        }
        if (opt.entryAdd) opt.entryAdd.addEventListener('click', modelMod.addEditorEntry);
        // 配置表命中时的手动回填（用户改过窗口后想拿回表里的口径）：先展示差异，确认后才写入。
        if (opt.catalogFill) opt.catalogFill.addEventListener('click', () => {
            const profile = activeProfile();
            const entry = modelMod.editorEntryOf(profile);
            if (!entry) return;
            const plan = planCatalogFill(modelCatalog, profile, entry);
            if (!plan.hit) {
                setSettingsStatus('配置表里没有这个模型的窗口数据', 'error');
                return;
            }
            const diffs = catalogFillDiffs(entry, plan);
            if (!diffs.length) {
                setSettingsStatus('当前窗口与能力已与配置表一致，无需回填', 'ok');
                return;
            }
            askConfirm('按配置表回填？将修改：\n' + catalogFillSummary(diffs), () => {
                const changed = applyCatalogFill(entry, plan);
                if (changed) entry.autoFilled = true;
                saveAIConfig();
                syncModelFieldsFromEntry(entry);
                renderCatalogNote();
                refreshThinkingVisibility();
                refreshThinkingHint();
                ctx.ui.updateContextCount();
                setSettingsStatus(changed ? '已按配置表回填：' + (entry.model || '当前模型') : '当前窗口与能力已与配置表一致', changed ? 'ok' : undefined);
            }, '按配置表填充', '回填');
        });
        if (opt.catalogSync) opt.catalogSync.addEventListener('click', async () => {
            opt.catalogSync.disabled = true;
            opt.catalogSync.textContent = '同步中…';
            try {
                const result = await modelCatalog.sync();
                setSettingsStatus('配置表已同步：' + result.count + ' 个模型（' + result.version + '）', 'ok');
            } catch (e) {
                setSettingsStatus('同步失败：' + (((e as Error)?.message) || e), 'error');
            } finally {
                opt.catalogSync.disabled = false;
                opt.catalogSync.textContent = '立即同步';
                refreshCatalogStatus();
                refreshSettingsPane();
            }
        });
        if (opt.catalogAuto) opt.catalogAuto.addEventListener('change', () => {
            settings.aiCatalogAutoSync = !!opt.catalogAuto.checked;
            saveSettings();
            refreshCatalogStatus();
        });
        if (opt.catalogUrl) {
            opt.catalogUrl.placeholder = modelCatalog.defaultUrl();
            opt.catalogUrl.addEventListener('change', () => {
                const next = String(opt.catalogUrl.value || '').trim();
                if (next && !/^https?:\/\//i.test(next)) {
                    setSettingsStatus('同步地址必须是 http 或 https', 'error');
                    opt.catalogUrl.value = String(settings.aiCatalogURL || '');
                    return;
                }
                settings.aiCatalogURL = next;
                saveSettings();
                refreshCatalogStatus();
            });
        }
        if (opt.keyToggle) opt.keyToggle.addEventListener('click', () => {
            if (!opt.apiKey) return;
            const show = opt.apiKey.type === 'password';
            opt.apiKey.type = show ? 'text' : 'password';
            const label = show ? '隐藏密钥' : '显示密钥';
            opt.keyToggle.setAttribute('aria-pressed', show ? 'true' : 'false');
            opt.keyToggle.setAttribute('aria-label', label);
            opt.keyToggle.dataset.tip = label;
        });
        if (opt.test) opt.test.addEventListener('click', async () => {
            const profile = activeProfile();
            if (!profile) return;
            setSettingsStatus('测试中…');
            try {
                const message = await backend.AITestConnection(configForProfile(profile));
                setSettingsStatus(message || '连接成功', 'ok');
            } catch (e) {
                setSettingsStatus('失败：' + (((e as Error)?.message) || e), 'error');
            }
        });
        // 获取列表：拉取可用模型，弹多选层勾选后批量添加为模型条目。
        // 账号页与模型页共用 pullModelsForEditor；模型归分组：组内成员编辑器里拉取走分组清单——
        // 用组内当前成员的连接拉，当前成员失败（401 等）按组内顺序试下一个可用成员，全失败才报错。
        if (opt.models) opt.models.addEventListener('click', () => { void pullModelsForEditor(opt.models); });
        if (opt.memoryMode) opt.memoryMode.addEventListener('change', () => {
            getConfig().memoryMode = opt.memoryMode.value === 'app' ? 'app' : 'workspace';
            setMemoryFallbackNotified(false);
            saveAIConfig();
            refreshMemoryPath();
            ctx.ui.updateContextCount();
        });
        for (const [optKey, settingKey] of Object.entries(AI_INJECT_OPTION_MAP)) {
            const node = opt[optKey];
            if (!node) continue;
            node.addEventListener('change', () => {
                settings[settingKey] = !!node.checked;
                saveSettings();
                ctx.ui.updateContextCount();
                // 任一注入开关都直接决定对应卡预览框的内容，改完立即刷新（四框统一走 refreshInjectPreview）。
                refreshInjectPreview();
            });
        }
        // 注入预算是数值项：写回前先钳制再把钳后值回填进输入框（避免用户看到 9999 却按 512 生效）。
        if (opt.agentsBudget) opt.agentsBudget.addEventListener('change', () => {
            settings.aiAgentsBudgetKb = clampBudgetKb(opt.agentsBudget.value);
            opt.agentsBudget.value = String(settings.aiAgentsBudgetKb);
            saveSettings();
            ctx.ui.updateContextCount();
            refreshInjectPreview();
            setSettingsStatus('AGENTS.md 注入预算：' + settings.aiAgentsBudgetKb + ' KiB（下一轮生效）', 'ok');
        });
        if (opt.prefAdd) opt.prefAdd.addEventListener('click', () => prefMod.addPreference());
        if (opt.scheduleAdd) opt.scheduleAdd.addEventListener('click', () => openScheduleEditor(null, {top: true}));
        if (opt.prefFilter) opt.prefFilter.addEventListener('input', () => prefMod.renderPreferenceSettings());
        if (opt.outputLang) opt.outputLang.addEventListener('change', () => {
            getConfig().outputLanguage = ['zh', 'en', 'auto'].includes(opt.outputLang.value) ? opt.outputLang.value : 'zh';
            saveAIConfig();
            ctx.ui.updateContextCount();
            setSettingsStatus('默认输出语言已更新（下一轮生效）', 'ok');
        });
        // 历史召回开关由 createSwitch 动态挂载（避免 index.html 原生 input 触发 UI 守卫），句柄挂到 opt 供刷新读取。
        if (opt.historyRecallHost && !opt.historyRecall) {
            const sw = createSwitch({id: 'ai-opt-history-recall', checked: settings.aiComposerHistory !== false});
            opt.historyRecallHost.appendChild(sw.element);
            opt.historyRecall = sw.control;
        }
        disposeDisplayBindings = installChatDisplayBindings({
            controls: {...opt},
            panel,
            save: (key, value) => {
                settings[key] = value;
                saveSettings();
            },
            status: setSettingsStatus,
            // float 是打开独立窗口的动作，随后回填真实档位。
            chooseMode: (mode) => { setMode(mode); refreshChatSettings(); },
            fontSize: () => settings.aiChatFont,
            changeFont: setAIChatFont,
            apply: applyPanelSettings,
            redrawIfVisible: () => { if (isOpen() && currentSession()) ctx.ui.renderMessages(true); },
            refreshContext: () => ctx.ui.updateContextCount(),
            refreshSend: () => ctx.ui.updateSendState(),
            refreshTodos: () => { if (applyTodosCollapseDefault) applyTodosCollapseDefault(); },
        });
        if (opt.autoTitle) opt.autoTitle.addEventListener('change', () => {
            getConfig().autoTitle = !!opt.autoTitle.checked;
            saveAIConfig();
        });
        if (opt.autoTitleRefresh) opt.autoTitleRefresh.addEventListener('change', () => {
            getConfig().autoTitleRefresh = !!opt.autoTitleRefresh.checked;
            saveAIConfig();
            setSettingsStatus('随对话更新标题：' + (getConfig().autoTitleRefresh ? '已开启（每 5 条有信息量的消息评估一次）' : '已关闭'), 'ok');
        });
        if (opt.suggestNext) opt.suggestNext.addEventListener('change', () => {
            getConfig().suggestNext = !!opt.suggestNext.checked;
            saveAIConfig();
            setSettingsStatus('预测下一句：' + (opt.suggestNext.checked ? '已开启' : '已关闭'), 'ok');
        });
        document.getElementById('ai-opt-view-style')?.addEventListener('click', showStyleProfile);
        document.getElementById('ai-opt-clear-behavior')?.addEventListener('click', async () => {
            const ok = await clearSuggestionBehavior();
            setSettingsStatus(ok ? '已清除本机行为统计' : '行为统计清除失败', ok ? 'ok' : 'error');
        });
        document.getElementById('ai-opt-clear-style')?.addEventListener('click', async () => {
            const ok = await clearSuggestionStyle();
            setSettingsStatus(ok ? '已清除本机所有会话的表达习惯' : '表达习惯清除失败', ok ? 'ok' : 'error');
        });
        for (const key of ['suggestStyle', 'suggestAdaptive', 'suggestBehavior', 'suggestBehaviorUse'] as const) {
            opt[key]?.addEventListener('change', () => {
                getConfig()[key] = !!opt[key].checked;
                saveAIConfig();
            });
        }
        if (opt.logEnabled) opt.logEnabled.addEventListener('change', () => {
            getConfig().logEnabled = !!opt.logEnabled.checked;
            saveAIConfig();
            setSettingsStatus(getConfig().logEnabled ? '已开启自动对话日志' : '已关闭自动对话日志', 'ok');
            if (getConfig().logEnabled) queueLogSave(currentSession());
        });
        if (opt.worklog) opt.worklog.addEventListener('change', () => {
            getConfig().worklogEnabled = !!opt.worklog.checked;
            saveAIConfig();
            setSettingsStatus('AI 工作日志：' + (opt.worklog.checked ? '已开启' : '已关闭（write_worklog 工具停用）'), 'ok');
        });
        if (opt.defaultScope) opt.defaultScope.addEventListener('change', () => {
            const next = normalizeDefaultScope(opt.defaultScope.value);
            const before = getConfig().defaultScope;
            if (next === before) return;
            const apply = () => {
                getConfig().defaultScope = next;
                // 用户显式选过（含选回只读）后，后续升级不再把 read 当成旧默认迁移。
                getConfig().defaultScopeExplicit = true;
                opt.defaultScope.value = next;
                if (typeof enhanceSelect === 'function') enhanceSelect(opt.defaultScope);
                saveAIConfig();
                const labels = {read: '只读访问', edit: '每次询问', auto: '自动审批', full: '完全权限'};
                setSettingsStatus('新会话默认权限档：' + ((labels as Record<string, string>)[next] || next), 'ok');
            };
            if (next === 'full' && typeof confirmFullPermission === 'function') {
                // 完全权限影响之后所有新会话，复用会话级切换的同款确认框（top 盖在设置窗上）。
                // 先把下拉回退到原档位（程序化改 value 不触发 change，enhanceSelect 同步触发器文本）；
                // 确认后 apply 才落到 full——这样取消 / Esc / 点遮罩关闭都无需额外回调，显示天然保持旧值。
                opt.defaultScope.value = before;
                if (typeof enhanceSelect === 'function') enhanceSelect(opt.defaultScope);
                confirmFullPermission(apply, {
                    top: true,
                    title: '允许新会话默认使用完全权限？',
                    intro: '开启后，之后新建的 AI 会话将默认获得完全权限，可直接在当前设备上执行高权限操作，包括文件处理、命令执行和联网访问。主要范围包括：',
                    note: '该设置只影响之后新建的会话，已有会话保持各自档位。请只在信任当前设备和上下文时开启；该权限可能增加敏感数据暴露、误操作或提示注入风险，可随时关闭。',
                });
            } else {
                apply();
            }
        });
        if (opt.defaultDesktop) opt.defaultDesktop.addEventListener('change', () => {
            const want = !!opt.defaultDesktop.checked;
            const apply = () => {
                getConfig().defaultDesktopControl = want;
                saveAIConfig();
                setSettingsStatus('新会话默认桌面控制：' + (want ? '开启' : '关闭'), 'ok');
            };
            if (!want) {
                apply();
                return;
            }
            // 开启要二次确认（与完全权限同款通道）：先回退勾选，确认后才落盘——
            // 取消 / Esc / 点遮罩都无需额外回调，显示天然保持旧值。
            opt.defaultDesktop.checked = false;
            if (typeof confirmDesktopControl === 'function') {
                confirmDesktopControl(apply, {
                    top: true,
                    title: '允许新会话默认开启桌面控制？',
                });
                return;
            }
            apply();
        });
        const bindNotifyToggle = (node: HTMLInputElement | null, key: Extract<keyof AIAppConfig, `notify${string}`>, label: string) => {
            if (!node) return;
            node.addEventListener('change', () => {
                getConfig()[key] = !!node.checked;
                saveAIConfig();
                setSettingsStatus(label + (node.checked ? '：已开启' : '：已关闭'), 'ok');
            });
        };
        bindNotifyToggle(opt.notifyInApp, 'notifyInApp', '应用内通知');
        bindNotifyToggle(opt.notifySystem, 'notifySystem', 'Windows 系统通知');
        bindNotifyToggle(opt.notifyFinish, 'notifyFinish', '任务完成通知');
        bindNotifyToggle(opt.notifyError, 'notifyError', '任务失败通知');
        bindNotifyToggle(opt.notifyAsk, 'notifyAsk', 'AI 提问通知');
        bindNotifyToggle(opt.notifyApprove, 'notifyApprove', '待审批通知');
        bindNotifyToggle(opt.notifySound, 'notifySound', '失焦提醒（闪烁/提示音）');
        // 「测试」按钮：系统通知的失败态是静默的（没登记应用标识时系统连错误都不给），
        // 留一个当场验证的入口，失败原因直接打到状态栏。
        if (opt.notifyTest) opt.notifyTest.addEventListener('click', () => {
            if (!backend.NotifySystemToast) return;
            opt.notifyTest.disabled = true;
            Promise.resolve(backend.NotifySystemToast('CaDt-DataLens · 测试通知', '能看到这条，说明系统通知已通。', '', false))
                .then(() => setSettingsStatus('已发送测试通知；没弹出请检查 Windows 设置 → 系统 → 通知里的 CaDt-DataLens', 'ok'))
                .catch((e: any) => setSettingsStatus('测试通知发送失败：' + (((e as Error)?.message) || e), 'error'))
                .then(() => { opt.notifyTest.disabled = false; });
        });
        // app_control 开关：切换后立即刷新技能列表缓存（app-operations 技能随开关显隐）
        if (opt.appControl) opt.appControl.addEventListener('change', () => {
            getConfig().appControlEnabled = !!opt.appControl.checked;
            saveAIConfig();
            // app_control 的显隐影响**所有**会话的技能列表（app-operations 技能随开关出现/消失），
            // 必须清全桶。此前是 getSkillsCache().at = 0 —— 那个只失效「当前会话根」的槽，
            // 别的会话根仍命中旧表（独立审查 🟡）。
            if (typeof invalidateSkillsCache === 'function') invalidateSkillsCache();
            else getSkillsCache().at = 0;
            setSettingsStatus('应用操作（app_control）：' + (opt.appControl.checked ? '已开启' : '已关闭'), 'ok');
        });
        if (opt.retryMax) opt.retryMax.addEventListener('change', () => {
            getConfig().retryMax = aiClampInt(opt.retryMax.value, 0, 10, 5);
            opt.retryMax.value = String(getConfig().retryMax);
            saveAIConfig();
            setSettingsStatus(getConfig().retryMax > 0 ? '失败重试：' + getConfig().retryMax + ' 次（指数退避）' : '失败重试：关闭', 'ok');
        });
        if (opt.toolFailureMax) opt.toolFailureMax.addEventListener('change', () => {
            getConfig().toolFailureMax = resolveToolFailureMax(opt.toolFailureMax.value);
            opt.toolFailureMax.value = String(getConfig().toolFailureMax);
            saveAIConfig();
            setSettingsStatus(getConfig().toolFailureMax > 0
                ? '工具熔断：连续同类失败 ' + getConfig().toolFailureMax + ' 次即拦截'
                : '工具熔断：已关闭', 'ok');
        });
        if (opt.toolExecEnabled) opt.toolExecEnabled.addEventListener('change', () => {
            getConfig().toolExecEnabled = !!opt.toolExecEnabled.checked;
            saveAIConfig();
            applyToolExecAvailability();
            setSettingsStatus(getConfig().toolExecEnabled
                ? '工具并行与熔断：已开启'
                : '工具并行与熔断：已关闭（逐条串行、不熔断）', 'ok');
        });
        if (opt.subAgentMax) opt.subAgentMax.addEventListener('change', () => {
            getConfig().subAgentMax = aiClampInt(opt.subAgentMax.value, 1, 20, 20);
            opt.subAgentMax.value = String(getConfig().subAgentMax);
            saveAIConfig();
            setSettingsStatus('子代理并发上限：' + getConfig().subAgentMax + '（同时运行中，含各层级，不含主代理）', 'ok');
        });
        if (opt.subAgentMaxDepth) opt.subAgentMaxDepth.addEventListener('change', () => {
            getConfig().subAgentMaxDepth = aiClampInt(opt.subAgentMaxDepth.value, 0, 20, 3);
            opt.subAgentMaxDepth.value = String(getConfig().subAgentMaxDepth);
            saveAIConfig();
            setSettingsStatus(getConfig().subAgentMaxDepth > 0
                ? '子代理层级上限：最多 ' + getConfig().subAgentMaxDepth + ' 层（含主代理）'
                : '子代理层级上限：不设限', 'ok');
        });
        if (opt.subAgentRounds) opt.subAgentRounds.addEventListener('change', () => {
            getConfig().subAgentRounds = aiClampInt(opt.subAgentRounds.value, 3, 200, 200);
            opt.subAgentRounds.value = String(getConfig().subAgentRounds);
            saveAIConfig();
            setSettingsStatus('子代理默认轮次：' + getConfig().subAgentRounds + ' 轮' +
                '（spawn_agent 未指定 maxRounds 时使用）', 'ok');
        });
        if (opt.subAgentModel) opt.subAgentModel.addEventListener('change', () => {
            const wanted = resolveModelRef(opt.subAgentModel.value, getConfig().profiles, getConfig().profileGroups);
            opt.subAgentModel.value = wanted;
            getConfig().subAgentModel = wanted;
            saveAIConfig();
            const target = resolveModelRefTarget(wanted, getConfig().profiles, getConfig().profileGroups);
            const label = target ? (modelRefLabel(target.account, target.entry) || wanted) : '当前模型';
            setSettingsStatus('子代理模型：' + label, 'ok');
        });
        if (opt.helperModel) opt.helperModel.addEventListener('change', () => {
            const wanted = resolveModelRef(opt.helperModel.value, getConfig().profiles, getConfig().profileGroups);
            opt.helperModel.value = wanted;
            getConfig().helperModel = wanted;
            saveAIConfig();
            const target = resolveModelRefTarget(wanted, getConfig().profiles, getConfig().profileGroups);
            const label = target ? (modelRefLabel(target.account, target.entry) || wanted) : '跟随当前会话模型';
            setSettingsStatus('辅助任务模型：' + label, 'ok');
        });
        if (opt.helperPerTask) opt.helperPerTask.addEventListener('change', () => {
            const cfg = getConfig();
            const nextOn = !!opt.helperPerTask.checked;
            if (nextOn && cfg.helperPerTask !== true) cfg.helperTaskModels = inheritHelperTaskModels(cfg.helperModel);
            cfg.helperPerTask = nextOn;
            saveAIConfig();
            renderSubAgentModelOptions();
            setSettingsStatus('辅助任务逐个配置：' + (nextOn ? '已开启' : '已关闭（统一模型）'), 'ok');
        });
        for (const [select, kind, name] of [
            [opt.helperModelTitle, 'title', '生成标题'],
            [opt.helperModelSummary, 'summary', '会话摘要'],
            [opt.helperModelSuggest, 'suggest', '输入建议'],
        ] as const) {
            if (!select) continue;
            select.addEventListener('change', () => {
                const cfg = getConfig();
                const wanted = resolveModelRef(select.value, cfg.profiles, cfg.profileGroups);
                select.value = wanted;
                cfg.helperTaskModels = {...normalizeHelperTaskModels(cfg.helperTaskModels), [kind]: wanted};
                saveAIConfig();
                const target = resolveModelRefTarget(wanted, cfg.profiles, cfg.profileGroups);
                const label = target ? (modelRefLabel(target.account, target.entry) || wanted) : '跟随当前会话模型';
                setSettingsStatus(name + '模型：' + label, 'ok');
            });
        }
        // 自选模型候选的勾选变化在控件 onChange 里落盘（见 renderSubAgentModelOptions 建控件处）：
        // 勾了就允许主代理在 spawn_agent 里点名，一个不勾 = 关闭。个数不限。
        if (opt.skillIndexMax) opt.skillIndexMax.addEventListener('change', () => {
            getConfig().skillIndexMaxUser = aiClampInt(opt.skillIndexMax.value, 1, 100, 100);
            opt.skillIndexMax.value = String(getConfig().skillIndexMaxUser);
            saveAIConfig();
            ctx.ui.updateContextCount();
            refreshInjectPreview();
            setSettingsStatus('技能索引 · 用户技能上限：' + getConfig().skillIndexMaxUser + '（内置技能单独计入字符预算，下一轮生效）', 'ok');
        });
        if (opt.askTimeout) opt.askTimeout.addEventListener('change', () => {
            getConfig().askTimeout = aiClampInt(opt.askTimeout.value, 0, 3600, 300);
            opt.askTimeout.value = String(getConfig().askTimeout);
            saveAIConfig();
            setSettingsStatus(getConfig().askTimeout > 0 ? 'AskQuestion 超时：' + getConfig().askTimeout + ' 秒' : 'AskQuestion 不超时', 'ok');
        });
        if (opt.askTimeoutAction) opt.askTimeoutAction.addEventListener('change', () => {
            getConfig().askTimeoutAction = ['recommended', 'wait', 'abort', 'ai_decide'].includes(opt.askTimeoutAction.value)
                ? opt.askTimeoutAction.value
                : 'recommended';
            opt.askTimeoutAction.value = getConfig().askTimeoutAction;
            saveAIConfig();
            const labels = {recommended: '按 AI 推荐项继续', wait: '继续阻塞等待', abort: '直接停止本轮', ai_decide: '交给 AI 决定'};
            setSettingsStatus('AskQuestion 超时处理：' + (labels as Record<string, string>)[getConfig().askTimeoutAction], 'ok');
        });
        if (opt.idleTimeout) opt.idleTimeout.addEventListener('change', () => {
            getConfig().idleTimeoutSec = aiClampInt(opt.idleTimeout.value, 30, 3600, 300);
            opt.idleTimeout.value = String(getConfig().idleTimeoutSec);
            saveAIConfig();
            const sec = getConfig().idleTimeoutSec;
            setSettingsStatus('响应空闲超时：' + (sec >= 60 ? (sec / 60) + ' 分钟' : sec + ' 秒'), 'ok');
        });
        ensureToolParallelControls();
        applyToolExecAvailability();
        if (opt.openLogs) {
            // 目录条右端的图标按钮：沿用原静态 <button> 节点（UI 守卫按静态形态记账），
            // 在这里换成图标样式并补无障碍名——不新增静态按钮债。
            opt.openLogs.classList.remove('dlg-btn');
            opt.openLogs.classList.add('plc-dir-open');
            opt.openLogs.setAttribute('data-tip', '打开日志目录');
            opt.openLogs.setAttribute('aria-label', '打开日志目录');
            opt.openLogs.innerHTML = iconSvg('open-folder', 14);
            opt.openLogs.addEventListener('click', openAILogDir);
        }
        if (opt.approvedClear) opt.approvedClear.addEventListener('click', () => {
            // 「总是允许」有四个作用域：全局写路径 / 全局读根（工作区外读）/ 会话级压缩授权 /
            // 会话级后台浏览器授权。判据与清空都走 pane 的同一组纯函数——读根曾经只写不撤，
            // 别让新增一类授权再漏一处。
            if (!permMod.hasApprovedGrants(getConfig(), getSessions())) return;
            askConfirm('清除全部「总是允许」的授权（文件写操作 / 工作区外读取 / AI 主动压缩 / AI 后台浏览器）？清除后恢复逐次审批。', () => {
                const cleared = permMod.clearApprovedGrants(getConfig(), getSessions());
                saveAIConfig();
                if (cleared.compact || cleared.browser) persistSessions();
                permMod.renderApprovedSettings();
                const parts = [];
                if (cleared.writePaths) parts.push('写路径 ' + cleared.writePaths);
                if (cleared.readRoots) parts.push('读根 ' + cleared.readRoots);
                if (cleared.compact) parts.push('压缩授权 ' + cleared.compact + ' 个会话');
                if (cleared.browser) parts.push('浏览器后台授权 ' + cleared.browser + ' 个会话');
                flash('已清除授权：' + parts.join('、'));
            }, '清除', '清除授权');
        });
        if (opt.permissionClassifier) opt.permissionClassifier.addEventListener('change', () => {
            getConfig().autoClassifier = !!opt.permissionClassifier.checked;
            saveAIConfig();
            setSettingsStatus(getConfig().autoClassifier
                ? '自动审批分类器：已开启（规则无法判定时额外请求一次模型）'
                : '自动审批分类器：已关闭', 'ok');
        });
        if (opt.permissionClassifierModel) opt.permissionClassifierModel.addEventListener('change', () => {
            const wanted = resolveModelRef(opt.permissionClassifierModel.value, getConfig().profiles, getConfig().profileGroups);
            opt.permissionClassifierModel.value = wanted;
            getConfig().autoClassifierModel = wanted;
            saveAIConfig();
            const sep = wanted.indexOf('|');
            const selected = sep >= 0
                ? getConfig().profiles.find((profile) => profile.id === wanted.slice(0, sep))
                : null;
            const entry = selected ? modelEntryOf(selected, wanted.slice(sep + 1)) : null;
            const label = selected && entry ? (modelRefLabel(selected, entry) || wanted) : '当前模型';
            setSettingsStatus('自动审批分类器模型：' + label, 'ok');
        });
        if (opt.localLinear) opt.localLinear.addEventListener('change', () => {
            getConfig().localClassifierLinear = opt.localLinear.value === 'off' ? 'off' : 'builtin';
            saveAIConfig();
            permMod.renderLocalClassifierStatus();
            setSettingsStatus(getConfig().localClassifierLinear === 'off' ? '线性模型：已关闭' : '线性模型：内置线性模型', 'ok');
        });
        if (opt.localSemantic) opt.localSemantic.addEventListener('change', () => {
            getConfig().localClassifierSemantic = opt.localSemantic.value;
            saveAIConfig();
            permMod.renderLocalClassifierStatus();
            const picked = opt.localSemantic.options[opt.localSemantic.selectedIndex];
            setSettingsStatus('语义模型：' + ((picked && picked.textContent) || opt.localSemantic.value), 'ok');
        });
        if (opt.localRefresh) opt.localRefresh.addEventListener('click', async () => {
            if (!ctx.ui.refreshPlugins) return;
            try {
                await ctx.ui.refreshPlugins();
            } catch (e) {
                // loadPlugins 自己收集错误到状态行，这里不中断刷新后的重渲染
            }
            permMod.renderLocalClassifierSettings();
            setSettingsStatus('已重新扫描插件与模型注册状态', 'ok');
        });
        if (opt.localClassifierStrictness) opt.localClassifierStrictness.addEventListener('change', () => {
            getConfig().localClassifierStrictness = normalizeLocalClassifierStrictness(opt.localClassifierStrictness.value);
            saveAIConfig();
            setSettingsStatus('端侧分类器严格度：' + (permMod.LOCAL_CLASSIFIER_STRICTNESS_NAMES as Record<string, string>)[getConfig().localClassifierStrictness], 'ok');
        });
        if (opt.localClassifierPersonalize) opt.localClassifierPersonalize.addEventListener('change', () => {
            getConfig().localClassifierPersonalize = !!opt.localClassifierPersonalize.checked;
            saveAIConfig();
            permMod.renderLocalClassifierStatus();
            setSettingsStatus(getConfig().localClassifierPersonalize
                ? '个性化学习：已开启（学习用户在端侧审批卡上的裁定）'
                : '个性化学习：已关闭', 'ok');
        });
        if (opt.localClassifierTest) opt.localClassifierTest.addEventListener('input', () => {
            permMod.scheduleLocalClassifierTest();
        });
        if (opt.localClassifierReset) opt.localClassifierReset.addEventListener('click', () => {
            const mod = typeof localClassifier === 'function' ? localClassifier() : null;
            if (!mod) return;
            askConfirm('重置端侧分类器？丢弃个性化修正，回到出厂权重。学习样本保留并会自动重训——若样本已被污染，权重会回弹到接近重置前；彻底清除请用「清空学习数据」。', () => {
                mod.resetToFactory().then(() => {
                    permMod.renderLocalClassifierStatus();
                    setSettingsStatus('端侧分类器已重置回出厂权重', 'ok');
                }).catch((e: any) => setSettingsStatus('重置失败：' + (((e as Error)?.message) || e), 'error'));
            }, '重置', '重置分类器');
        });
        if (opt.localClassifierClear) opt.localClassifierClear.addEventListener('click', () => {
            const mod = typeof localClassifier === 'function' ? localClassifier() : null;
            if (!mod) return;
            askConfirm('清空端侧分类器的全部学习数据（样本 + 个性化修正）？该操作不可撤销。', () => {
                mod.clearLearningData().then(() => {
                    permMod.renderLocalClassifierStatus();
                    setSettingsStatus('已清空端侧分类器学习数据', 'ok');
                }).catch((e: any) => setSettingsStatus('清空失败：' + (((e as Error)?.message) || e), 'error'));
            }, '清空', '清空学习数据');
        });
        if (opt.localClassifierExport) opt.localClassifierExport.addEventListener('click', () => {
            const mod = typeof localClassifier === 'function' ? localClassifier() : null;
            if (!mod) return;
            mod.exportData().then((dest: any) => {
                if (dest) {
                    setSettingsStatus('已导出：' + dest, 'ok');
                    flash('分类器数据已导出到 ' + dest);
                }
            }).catch((e: any) => setSettingsStatus('导出失败：' + (((e as Error)?.message) || e), 'error'));
        });
        if (opt.permissionsSave) opt.permissionsSave.addEventListener('click', () => {
            const allow = parseRuleLines(opt.permissionsAllow ? opt.permissionsAllow.value : '', 'allow');
            const ask = parseRuleLines(opt.permissionsAsk ? opt.permissionsAsk.value : '', 'ask');
            const deny = parseRuleLines(opt.permissionsDeny ? opt.permissionsDeny.value : '', 'deny');
            const errors = [...allow.errors, ...ask.errors, ...deny.errors];
            if (errors.length) {
                setSettingsStatus('规则有误：' + errors[0] + (errors.length > 1 ? '（共 ' + errors.length + ' 处）' : ''), 'error');
                return;
            }
            const rules = emptyPermissionRules();
            for (const kind of Object.keys(rules) as Array<keyof typeof rules>) {
                rules[kind].allow = allow.rules[kind].allow;
                rules[kind].ask = ask.rules[kind].ask;
                rules[kind].deny = deny.rules[kind].deny;
            }
            permMod.enqueueProjectRulesMutation(() => permMod.saveProjectRules(rules)).then(() => {
                setSettingsStatus('项目权限规则已保存（' + countPermissionRules(rules) + ' 条）', 'ok');
                permMod.renderPermissionSettings();
                permMod.refreshPermissionEditors(true).catch(() => {});
            }).catch((e: any) => {
                setSettingsStatus('保存失败：' + (((e as Error)?.message) || e), 'error');
            });
        });
        if (opt.permissionsReload) opt.permissionsReload.addEventListener('click', () => {
            permMod.refreshPermissionEditors(true).then(() => {
                setSettingsStatus('已重新加载项目权限规则', 'ok');
            }).catch((e: any) => setSettingsStatus('加载失败：' + (((e as Error)?.message) || e), 'error'));
        });
        const addPermissionRuleFromForm = () => {
            const kind = opt.permissionAddKind ? opt.permissionAddKind.value : 'command';
            const behavior = opt.permissionAddBehavior ? opt.permissionAddBehavior.value : 'allow';
            const pattern = opt.permissionAddPattern ? opt.permissionAddPattern.value.trim() : '';
            if (!pattern) {
                setSettingsStatus('规则内容不能为空', 'error');
                return;
            }
            permMod.addProjectRule(kind, behavior, pattern).then((added: any) => {
                if (added && opt.permissionAddPattern) opt.permissionAddPattern.value = '';
                setSettingsStatus(added
                    ? '已添加规则：' + pattern + ' → ' + behavior
                    : '规则已存在：' + pattern, added ? 'ok' : 'error');
            }).catch((e: any) => setSettingsStatus('保存失败：' + (((e as Error)?.message) || e), 'error'));
        };
        if (opt.permissionAddBtn) opt.permissionAddBtn.addEventListener('click', addPermissionRuleFromForm);
        if (opt.permissionAddPattern) {
            opt.permissionAddPattern.addEventListener('keydown', (e: any) => {
                if (isComposingKey(e)) return;
                if (e.key === 'Enter') {
                    e.preventDefault();
                    addPermissionRuleFromForm();
                }
            });
        }
        permMod.bindSessionGrantClear(() => setSettingsStatus('已清除本会话命令授权', 'ok'));
        if (opt.modelCreate) opt.modelCreate.addEventListener('click', () => modelMod.openModelEditor(null));
        if (opt.modelCreateGroup) opt.modelCreateGroup.addEventListener('click', () => modelMod.openGroupDialog());
        if (opt.modelEditorClose) opt.modelEditorClose.addEventListener('click', () => modelMod.closeModelEditor(false));
        // 点遮罩关闭已整体关闭（方案 D19）：外壳不再绑监听，这里也不手挂
        if (opt.modelEditorCancel) opt.modelEditorCancel.addEventListener('click', () => modelMod.closeModelEditor(false));
        if (opt.modelEditorSave) opt.modelEditorSave.addEventListener('click', () => modelMod.closeModelEditor(true));
        // 模型编辑器的 Esc 已归全局弹层栈（openModelEditor 注册，onClose = 取消关闭），
        // 不再需要 document capture 抢跑监听。
        if (opt.openMemory) opt.openMemory.addEventListener('click', () => {
            // 设置窗保持打开：对话框临时挂到 body 顶层显示
            showMemoryDialog({top: true});
        });
        if (opt.openSkills) opt.openSkills.addEventListener('click', () => {
            showSkillsDialog({top: true});
        });
        if (opt.proxy) opt.proxy.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            const mode = opt.proxy.value;
            if (opt.proxyURL) opt.proxyURL.disabled = mode !== 'custom';
            if (mode === 'system') profile.proxy = 'system';
            else if (mode === 'direct') profile.proxy = 'direct';
            else {
                profile.proxy = String((opt.proxyURL && opt.proxyURL.value) || '').trim() || 'http://';
                if (opt.proxyURL) opt.proxyURL.value = profile.proxy;
            }
            saveAIConfig();
            setSettingsStatus('代理已更新（下一轮生效）', 'ok');
        });
        if (opt.proxyURL) opt.proxyURL.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile || !opt.proxy || opt.proxy.value !== 'custom') return;
            profile.proxy = String(opt.proxyURL.value || '').trim();
            saveAIConfig();
            setSettingsStatus('代理地址已保存', 'ok');
        });
        if (opt.headers) opt.headers.addEventListener('change', () => {
            const profile = activeProfile();
            if (!profile) return;
            const currentText = Object.entries(profile.extraHeaders || {})
                .map(([name, value]) => name + '=' + value).join('\n');
            if (String(opt.headers.value || '').trim() === currentText.trim()) {
                opt.headers.value = currentText;
                return;
            }
            const lines = String(opt.headers.value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
            if (lines.length > 8) {
                setSettingsStatus('自定义请求头最多 8 条', 'error');
                refreshSettingsPane();
                return;
            }
            const headers = {};
            for (const line of lines) {
                const eq = line.indexOf('=');
                const colon = line.indexOf(':');
                const index = eq >= 0 ? eq : colon;
                if (index <= 0) {
                    setSettingsStatus('请求头格式：Header=value', 'error');
                    refreshSettingsPane();
                    return;
                }
                const name = line.slice(0, index).trim();
                const value = line.slice(index + 1).trim();
                if (name) (headers as Record<string, string>)[name] = value;
            }
            profile.extraHeaders = headers;
            saveAIConfig();
            setSettingsStatus('自定义请求头已保存（' + Object.keys(headers).length + ' 条）', 'ok');
            refreshSettingsPane();
        });
        if (opt.threshold) opt.threshold.addEventListener('change', () => {
            getConfig().autoCompactThreshold = aiClamp(Number(opt.threshold.value) || 0.8, 0.5, 0.95);
            opt.threshold.value = String(getConfig().autoCompactThreshold);
            saveAIConfig();
            ctx.ui.updateCtxBanner();
        });
        if (opt.autoCompact) opt.autoCompact.addEventListener('change', () => {
            getConfig().autoCompact = !!opt.autoCompact.checked;
            saveAIConfig();
            setSettingsStatus(getConfig().autoCompact ? '已开启自动压缩上下文' : '已关闭自动压缩上下文', 'ok');
            ctx.ui.updateCtxBanner();
        });
        if (opt.prompt) opt.prompt.addEventListener('change', () => {
            const selected = promptById(opt.prompt.value);
            if (opt.promptText) opt.promptText.value = selected ? selected.content : '';
            if (opt.promptDel) opt.promptDel.disabled = !selected || !!selected.builtin;
        });
        if (opt.promptSave) opt.promptSave.addEventListener('click', () => {
            const selected = promptById(opt.prompt && opt.prompt.value);
            if (!selected) return;
            const content = String((opt.promptText && opt.promptText.value) || '').trim();
            if (!content) {
                setSettingsStatus('模板内容不能为空', 'error');
                return;
            }
            selected.content = content;
            saveAIConfig();
            prefMod.refreshPromptSettings();
            ctx.ui.updateContextCount();
            setSettingsStatus('模板已保存：' + selected.name, 'ok');
        });
        if (opt.promptNew) opt.promptNew.addEventListener('click', () => {
            const content = String((opt.promptText && opt.promptText.value) || '').trim() || AI_DEFAULT_SYSTEM_PROMPT;
            const create = (name: any) => {
                const prompt = {id: aiNowId('prompt-'), name: String(name || '').trim().slice(0, 40) || '新模板', content, builtin: false};
                getConfig().prompts.push(prompt);
                saveAIConfig();
                prefMod.refreshPromptSettings();
                if (opt.prompt) opt.prompt.value = prompt.id;
                if (opt.promptText) opt.promptText.value = prompt.content;
                setSettingsStatus('已新建模板：' + prompt.name, 'ok');
            };
            if (showNameDialog) {
                showNameDialog({title: '新建提示词模板', label: '模板名称', placeholder: '例如：数据解释（精简）', okLabel: '创建', onSubmit: create});
            } else {
                const name = window.prompt('模板名称', '新模板');
                if (name) create(name);
            }
        });
        if (opt.promptDel) opt.promptDel.addEventListener('click', () => {
            const selected = promptById(opt.prompt && opt.prompt.value);
            if (!selected) return;
            if (selected.builtin) {
                setSettingsStatus('内置模板不可删除', 'error');
                return;
            }
            askConfirm('删除模板「' + selected.name + '」？', () => {
                getConfig().prompts = getConfig().prompts.filter((prompt) => prompt.id !== selected.id);
                if (getConfig().activePromptId === selected.id) {
                    getConfig().activePromptId = getConfig().prompts[0] ? getConfig().prompts[0].id : '';
                }
                saveAIConfig();
                prefMod.refreshPromptSettings();
                ctx.ui.updateContextCount();
                setSettingsStatus('已删除模板：' + selected.name, 'ok');
            }, '删除', '删除模板');
        });
        if (opt.promptDefault) opt.promptDefault.addEventListener('click', () => {
            const selected = promptById(opt.prompt && opt.prompt.value);
            if (!selected) return;
            getConfig().activePromptId = selected.id;
            saveAIConfig();
            prefMod.refreshPromptSettings();
            ctx.ui.updateContextCount();
            setSettingsStatus('默认提示词模板：' + selected.name, 'ok');
        });
        if (opt.exportBtn) opt.exportBtn.addEventListener('click', ioMod.exportAIConfig);
        if (opt.importBtn) opt.importBtn.addEventListener('click', ioMod.importAIConfig);
        if (opt.modelExportBtn) opt.modelExportBtn.addEventListener('click', ioMod.exportAccountModels);
        if (opt.modelImportBtn) opt.modelImportBtn.addEventListener('click', ioMod.importAccountModels);
        if (backend.AIAppDir) {
            Promise.resolve(backend.AIAppDir()).then((dir: any) => {
                if (dir) appDirCache = String(dir);
                if (opt.dir && dir) opt.dir.textContent = '应用数据目录：' + dir;
            }).catch(() => {});
        }
        refreshChatSettings();
        refreshSettingsPane();
        prefMod.refreshPromptSettings();
        agentsMod.bindAgentsPane(); // 幂等；标签页 mount 时也会调（pane 已迁为应用页面，按钮绑定不再依赖设置窗打开）
    }

    // —— 四个子域：顺序 model → pref（要 openModelEditor/renderModelList）
    //    → io（要 renderModelList/refreshPromptSettings/aiAddUnique）→ perm（无外部依赖，自注册插件广播监听）
    // 额度查询配置弹窗在 model 之前建：卡片入口按钮要它的 openUsageConfigDialog；
    // 查询管线（testUsageConfig / sweep）在 ai-panel 构造，经 ctx.usageQuota 惰性触达。
    //
    // 断言说明：usage / personalization 两个兄弟模块的 deps 把 getConfig 声明成各自的最小面
    // （UsageConfig 的 profiles 是 UsageProfile[]、AIConfig 带索引签名），而 AIAppConfig 是
    // interface（profiles 是 unknown[]、无索引签名），结构上赋不过去。这两处此前也没有任何
    // 检查（ctx 字段全是 any），断言不降低实际安全性；要真正对齐得改那两个模块的 deps
    // （不属本片范围），留给后续批次。
    let unifiedEditor: ReturnType<typeof createAIUnifiedEditor> | null = null;
    const usageMod = createAIUsageConfigDialog(ctx as unknown as Parameters<typeof createAIUsageConfigDialog>[0], {
        refreshSettingsPane,
        renderModelList: () => modelMod.renderModelList(),
        onUsageQuotaUpdated: ctx.onUsageQuotaUpdated,
        testUsageConfig: (profile, draft) => ctx.usageQuota().testConfig(profile, draft),
        // 登录 / 保存后强制重查该账号额度快照（旧错误不能继续占着缓存）
        refreshUsage: (profileId) => {
            const profile = (getConfig().profiles || []).find((item: any) => item && item.id === profileId);
            if (!profile) return Promise.resolve(null);
            return Promise.resolve(ctx.usageQuota().queryAccountUsage(profile, {force: true}));
        },
        // OAuth 额度模板的登录/状态/登出绑定（通用引擎，provider 参数化）
        oauth: {
            login: (id: unknown, accountId: unknown, user: string, pass: string, remember: boolean) => backend.AIOAuthQuotaLogin(String(id), String(accountId), user, pass, remember) as Promise<{ok?: boolean; username?: string; error?: string}>,
            status: (id: unknown, accountId: unknown) => backend.AIOAuthQuotaStatus(String(id), String(accountId)) as Promise<{error?: string; loggedIn?: boolean; username?: string; canRenew?: boolean; expiresAt?: number; useProxy?: boolean; rememberPassword?: boolean; autoLoginFailures?: number; autoLoginBlocked?: boolean}>,
            logout: (id: unknown, accountId: unknown) => backend.AIOAuthQuotaLogout(String(id), String(accountId)),
            setProxy: (id: unknown, accountId: unknown, useProxy: boolean) => backend.AIOAuthQuotaSetProxy(String(id), String(accountId), useProxy),
        },
    });
    const modelMod = createAIModelSettings(ctx, {
        setSettingsStatus,
        refreshSettingsPane,
        openUsageConfigDialog: (profileId: any) => {
            if (unifiedEditor) { unifiedEditor.openAccount(String(profileId), {tab: 'usage'}); return; }
            usageMod.openUsageConfigDialog(profileId);
        },
        openUnifiedEditor: (id: string | null, opts: any) => {
            if (unifiedEditor) unifiedEditor.openAccount(id, opts || {});
        },
        openUnifiedGroup: (options: any) => {
            if (!unifiedEditor) return;
            if (options && options.group && options.group.id) unifiedEditor.openGroup(String(options.group.id));
            else unifiedEditor.openGroup(null, {templateAccountId: options && options.template ? String(options.template.id) : undefined});
        },
        usageQuota: () => ctx.usageQuota(),
        onUsageQuotaUpdated: ctx.onUsageQuotaUpdated,
        // 账号卡「更多」菜单里的「测试连接」：复用设置页同一条 AITestConnection 通道
        testConnection: (profile: any) => {
            setSettingsStatus('测试中…');
            Promise.resolve(backend.AITestConnection(configForProfile(profile)))
                .then((message: any) => setSettingsStatus(message || '连接成功', 'ok'))
                .catch((e: any) => setSettingsStatus('失败：' + (((e as Error)?.message) || e), 'error'));
        },
        // 组头菜单「拉取模型列表」：分组级拉取（当前成员优先，失败按组内顺序试下一个），
        // 结果只增不删地写进分组清单（多选层回显分组已有模型）。
        // 可选第二参 opts.intoGroup=true：分组弹窗里拉取——走**同一条多选层**（勾选后才落盘，
        // 不再一次全塞进清单），锚点换成弹窗里的按钮（opts.anchor），加完由 opts.onAdded 重画 chip。
        fetchGroupModels: async (groupMeta: any, opts?: any) => {
            const gid = String((groupMeta && groupMeta.id) || '');
            if (!gid) return null;
            const members = accountGroupMembers(getConfig(), gid);
            if (!members.length) {
                setSettingsStatus('分组还没有成员，先加一个子账号再拉取', 'error');
                return null;
            }
            const current = groupCurrentMember(getConfig(), gid);
            const candidates = [current, ...members]
                .filter((m: any, i: number, arr: any[]) => m && arr.findIndex((x: any) => x.id === m.id) === i);
            setSettingsStatus('获取中…');
            let list: string[] = [];
            let lastError: any = null;
            let usedProfile: any = null;
            for (const member of candidates) {
                try {
                    const models = await backend.AIListModels(configForProfile(member));
                    list = (Array.isArray(models) ? models : [])
                        .map((item: any) => String(typeof item === 'string' ? item : (item && item.id) || '').trim())
                        .filter(Boolean);
                    if (list.length) { usedProfile = member; break; }
                } catch (e) {
                    lastError = e;
                }
            }
            if (!list.length) {
                setSettingsStatus(lastError ? '失败：' + (((lastError as Error)?.message) || lastError) : '未返回模型',
                    lastError ? 'error' : undefined);
                return null;
            }
            if (opts && opts.intoGroup) {
                // 与账号编辑器「获取列表」同一条多选层：伪 profile 只带 groupId，
                // 回显与落点都走分组清单（effectiveModelsOf / addBtn 的落点判定都看 groupId）。
                showModelListPicker({groupId: gid} as any, list, {anchor: opts.anchor, onAdded: opts.onAdded});
                return {list, usedProfile};
            }
            setSettingsStatus('可用模型 ' + list.length + ' 个，勾选后添加', 'ok');
            showModelListPicker(usedProfile, list);
            return {list, usedProfile};
        },
    });
    editorOpenOf = () => modelMod.editorOpen();
    editorTargetOf = () => modelMod.editorTarget();
    // 智能体管理页（群聊成员）：数据层在 ai-agent-model.js；已迁为应用页面标签页
    // （core/app-pages.js 的 agents），这里只转发 mount / 刷新给 ai-panel 的桥
    const agentsMod = createAIAgentSettings(ctx);
    const prefMod = createAIPreferenceSettings(ctx, {
        openModelEditor: modelMod.openModelEditor,
        renderModelList: modelMod.renderModelList,
        setSettingsStatus,
        presets: AI_PRESETS,
    });
    const ioMod = createAISettingsIO(ctx, {
        setSettingsStatus, refreshSettingsPane, refreshChatSettings,
        renderModelList: modelMod.renderModelList,
        refreshPromptSettings: prefMod.refreshPromptSettings,
        aiAddUnique: prefMod.aiAddUnique,
        editorEntryOf: modelMod.editorEntryOf,
    });
    // TODO(依赖倒置 P1)：createAIPermissionSettings 需要的 getScopeRoot
    // 不在本模块的 Deps 里——permission-settings 用 getScopeRoot 时**有兜底**（回落到空串），所以是权限面板里 scopeRoot 恒为空 → 功能退化，不是崩溃。
    // 这里显式断言是为了让 typecheck 过；**运行时行为未改**，待专门一批修。
    // 统一账号/分组/模型/用量编辑器（草稿式；保存才写入并关窗）
    unifiedEditor = createAIUnifiedEditor({
        getConfig: () => getConfig(),
        saveAIConfig: () => saveAIConfig(),
        flash: (message: string, isError?: boolean) => flash(message, isError),
        modelCatalog,
        configForProfile: (profile: any) => configForProfile(profile),
        backend: backend as any,
        enhanceSelect: typeof enhanceSelect === 'function' ? (sel: HTMLSelectElement) => enhanceSelect(sel) : undefined,
        testUsageConfig: (profile: any, draft: any) => ctx.usageQuota().testConfig(profile, draft),
        peekUsage: (id: string) => {
            try { return ctx.usageQuota().peek(id); } catch { return null; }
        },
        refreshUsage: (profileId: string) => {
            const profile = (getConfig().profiles || []).find((item: any) => item && item.id === profileId);
            if (!profile) return Promise.resolve(null);
            return Promise.resolve(ctx.usageQuota().queryAccountUsage(profile, {force: true}));
        },
        oauth: {
            login: (id: string, accountId: string, user: string, pass: string, remember: boolean) => backend.AIOAuthQuotaLogin(String(id), String(accountId), user, pass, remember) as any,
            status: (id: string, accountId: string) => backend.AIOAuthQuotaStatus(String(id), String(accountId)) as any,
            logout: (id: string, accountId: string) => backend.AIOAuthQuotaLogout(String(id), String(accountId)) as any,
            setProxy: (id: string, accountId: string, useProxy: boolean) => backend.AIOAuthQuotaSetProxy(String(id), String(accountId), useProxy) as any,
        },
        openPrivacySettings: () => {
            if (typeof (ctx.backend as any)?.OpenSettingsWindow === 'function') {
                return (ctx.backend as any).OpenSettingsWindow('privacy', '');
            }
        },
        openDir: async () => {
            try {
                if (!appDirCache && typeof backend.AIAppDir === 'function') appDirCache = String(await backend.AIAppDir() || '');
                if (appDirCache && typeof backend.ShowInFolder === 'function') await backend.ShowInFolder(appDirCache);
                else setSettingsStatus('未获取到应用数据目录', 'error');
            } catch (e) {
                setSettingsStatus('打开目录失败：' + (((e as Error)?.message) || e), 'error');
            }
        },
        copyText: typeof backend.CopyText === 'function' ? async (text: string) => { await backend.CopyText(text); } : undefined,
        onApplied: () => {
            refreshSettingsPane();
            modelMod.renderModelList();
            ctx.ui.renderProfileSelect?.();
            ctx.ui.renderModelChip?.();
            ctx.ui.updateComposerState?.();
        },
    });

    const permMod = createAIPermissionSettings(ctx as any, {});
    // 个性化（称呼 / 名字 / 风格 / 人设 / 长期指令）：自管 DOM 与绑定，
    // 首次 render 时幂等 bind，之后由 refreshSettingsPane / 导航点击驱动
    const personaMod = createAIPersonalizationSettings(ctx as unknown as Parameters<typeof createAIPersonalizationSettings>[0], {setSettingsStatus});
    refreshPersonaPane = personaMod.refreshPersonalizationPane;

    return {
        ...permMod, ...prefMod, ...modelMod, ...ioMod, ...personaMod,
        mountAgentsPane: agentsMod.mountAgentsPane, refreshAgentsPane: agentsMod.renderAgentsPane,
        setSettingsStatus, settingsFormDisabled, refreshThinkingVisibility, clampThinkingBudget, refreshSettingsPane, bindSettingsPane, refreshChatSettings, refreshMemoryPath,
    };
}
