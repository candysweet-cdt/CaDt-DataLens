// ai-contract-types.ts：AI 域 deps 契约的横切基础类型。
//
// ## 为什么需要这个文件
// `src/ai/**` 下 157 个 `*Deps` 接口、2203 个字段，其中 1224 个是 `any`——接口在，但类型门
// 什么也保证不了（事故记录见 docs/finished-plans/frontend-any-debt.md §2：
// `deps.getConfig is not a function`）。
//
// 要按域收敛这些 any，但 `backend` / `el` / `flash` / `getConfig` 这类字段横跨所有域：
// 每个域各写一份类型，合并时必然冲突。所以横切概念必须先有**唯一一份**定义，五个并行切片
// 统一引用这里，而不是各自手写。
//
// ## 边界
// 只放类型，不放运行时代码；源头定义分散在各自模块，这里只做统一出口。
// 本文件**不改任何 `*Deps` 字段**——替换字段是各切片自己的事。
//
// ## 为什么 `SessionLike` / `AIConfig` 是 re-export 而不是在这里定义
// 它们各自的源头已经是真源（`normalizeSession` 的返回值 / 个性化模块的 interface），
// 在这里重写一份就是第二份真相，会随功能演进漂移。所以这里只转发。
//
// `import type` 只为 `ReturnType<typeof …>` 取形状，编译期擦除，无运行时依赖。

import type {ModelGroup, AIModelEntry, normalizeUsageConfig} from './ai-config-model.ts';
import type {normalizePersona} from './ai-persona.ts';
import type {normalizeAgents} from '../agent/ai-agent-model.ts';

/** 面板角标提示：第二参为 true 表示错误态（红色）。 */
export type AIFlash = (message: string, isError?: boolean) => void;

/**
 * 给模型看的路径口径。
 *
 * 注意这是**形状接口**，不是可以 import 的模块：`aiDisplayPath` / `aiDisplayRootLabel` /
 * `aiPathKey` / `aiProjectRoot` 是 ai-panel 闭包内的函数，宿主以 deps 注入；`aiNormalizePath`
 * （session/ai-session-scope.ts 的 normalizePath）、`aiWorkspaceKey`（同文件的 workspaceKey）
 * 与 `aiRelPath`（panel/pure-imports.ts）在源头是模块导出，但 deps 里同样以注入形态出现。
 * 所以这里统一描述签名，不要去 import 它们。
 *
 * 参数一律 `unknown`（调用点传进来的可能是会话对象字段、IPC 返回值、用户输入），
 * 但**返回值全部是 string**——这 7 个函数都做了空值归一，不会返回 undefined。
 */
export interface AIPathHelpers {
    /** 归一化分隔符 / 去尾斜杠，不解析 .. —— session/ai-session-scope.ts 的 normalizePath */
    aiNormalizePath: (path: unknown) => string;
    /** 工作区内给相对路径，区外只留文件名（避免泄露盘符与目录结构） */
    aiDisplayPath: (value: unknown, root: unknown) => string;
    /** 根目录的末段名，无根时为 '(no workspace open)' */
    aiDisplayRootLabel: (root: unknown) => string;
    /** 当前生效的会话根；无根 / noWorkspace / 多工作区时返回 ''（绝不回落窗口工作区） */
    aiProjectRoot: (sessionOverride?: unknown) => string;
    /** panel/pure-imports.ts 的 aiRelPath */
    aiRelPath: (root: unknown, path: unknown) => string;
    /** 路径去尾斜杠 + 转小写，用作 Map 键（参数必填） */
    aiPathKey: (path: unknown) => string;
    /**
     * 工作区键：与 `aiPathKey` 实现接近但**不等价**——参数可省（缺省当空串，归一成 ''），
     * 且先经 `aiTextOf(...).trim()` 去掉首尾空白。用于 Go 侧分桶哈希与会话归属判定，
     * 别拿 `aiPathKey` 顶替它（空值行为不同）。
     */
    aiWorkspaceKey: (value?: unknown) => string;
}

/**
 * 单个路径函数的类型。`AIPathFn<'aiRelPath'>` === `AIPathHelpers['aiRelPath']`。
 *
 * ## 统一取型口径（五个切片共同遵守）
 * 实际 deps 里这 7 个函数**是扁平注入的**（字段名就是函数名，宿主用 getter 逐个给），
 * 不是塞在一个 `paths` 对象里。所以两种用法都合法，但同一域内只能挑一种：
 *
 *   1. **扁平（默认）**：deps 保留原字段名，类型写 `AIPathFn<'aiRelPath'>`
 *      —— 不动 deps 形状，只把 `(...args: any[]) => any` 换掉，切片成本最低。
 *   2. **整块**：子模块一次需要 3 个以上路径函数（典型是渲染层要 displayPath +
 *      displayRootLabel + relPath）时，整块传 `paths: AIPathHelpers`，别在子模块里
 *      再拆成 7 个参数。
 *
 * 判据是「消费方要几个」：只要 1 个就扁平传；要 3 个以上就整块传。同一个域里不要
 * 一半扁平一半整块。
 */
export type AIPathFn<K extends keyof AIPathHelpers> = AIPathHelpers[K];

export interface AIAppProfile {
    id: string;
    name: string;
    provider: string;
    baseURL: string;
    apiKey: string;
    temperature: number;
    /** 'system' | 'direct' | 自定义代理 URL（宿主允许任意串，见 refreshSettingsPane 的归一） */
    proxy: string;
    extraHeaders: Record<string, unknown>;
    /** 完整 URL：true 时把 baseURL 当完整端点原样使用，不再拼接协议路径 */
    fullUrl?: boolean;
    /** 账号级传输偏好；仅兼容端点且显式为 true 时开启。 */
    preferWebSocket?: boolean;
    /** 平台键（模型目录 v2 的 catalogPlatform，可空串 = 通用）：不按 vendor / 显示名 / URL 猜 */
    catalogPlatform?: string;
    /** 请求体覆盖：用户手填的 JSON 对象，每轮合并进请求体（缺省 {} = 不覆盖） */
    extraBody?: Record<string, unknown>;
    /** 系统提示词注入：非空时每轮拼在系统提示词最前面（Go 侧 aiApplySystemInject；缺省 '' = 不注入） */
    systemPromptInject?: string;
    models: AIAppModelEntry[];
    /** 该账号上次选中的模型条目 id（切换账号时回到它；空串 = 用首个条目） */
    lastModelId: string;
    /** 额度外显配置（model-settings 的余额行只看 enabled） */
    usage?: Partial<ReturnType<typeof normalizeUsageConfig>>;
    /** 账号分组 id（空串 = 散账号；成员卡按它归组，见 rotation 方案） */
    groupId?: string;
    /** 成员备注（建组/组内添加时的用途说明，账号卡上显示） */
    note?: string;
    /** 账号级隐私底线：开启后即使会话设 off 也保持出站脱敏；关闭时不写该键 */
    privacy?: import('../../core/ai-settings/privacy-policy.ts').AccountPrivacyConfig;
    pluginAI?: boolean;
    model?: string;
    maxTokens?: number;
    contextWindow?: number;
    thinking?: boolean;
    thinkingBudget?: number;
    reasoningMode?: string;
    reasoningEffort?: string;
    reasoningCustom?: string;
}

// 插件账号可省去本地偏好，其余字段跟随归一化函数，避免设置页再维护一份模型结构。
export type AIAppModelEntry = Omit<AIModelEntry, 'reasoningMode' | 'reasoningCustom' | 'note' | 'rpm'> & {
    reasoningMode?: string;
    reasoningCustom?: string;
    note?: string;
    rpm?: number;
};

export type AIProfileGroup = ModelGroup<AIAppModelEntry> & {
    name: string;
    rotation?: boolean;
    currentMemberId?: string;
    lastModelId?: string;
};

/** 配置里的提示词模板（normalizeAIConfig 的 prompts[] 元素）。 */
export interface AIAppPrompt {
    id: string;
    name: string;
    content: string;
    builtin: boolean;
}

/** 配置里的长期偏好（normalizeAIConfig 的 preferences[] 元素）。 */
export interface AIAppPreference {
    id: string;
    text: string;
    source: 'ai' | 'user';
    createdAt: number;
    updatedAt: number;
}

/**
 * AI 配置（ai-config.json 读回归一后的**全量**形状）。
 *
 * ## 与 `AIConfig` 的分工（别混用）
 * - `AIConfig`（re-export 自 core/ai-personalization-ui.ts）是**最小面**：只声明
 *   `outputLanguage` + `persona`，其余靠索引签名兜 `unknown`。用途是「本模块只读这两个键」
 *   的窄契约，给个性化设置那种只关心局部的地方用。
 * - `AIAppConfig` 是**全量形状**：52 个顶层键逐个声明，**没有索引签名**——写错键名
 *   （`autoTitel`）会当场报错。`getConfig: () => AIAppConfig` 这类跨域字段应该用这个。
 *
 * 为什么另立而不是扩 `AIConfig`：`getConfig` 有 22 处调用，把 52 个键塞进那个「只读
 * outputLanguage / persona」的最小面里，等于让每个读者都要面对全量字段，而且索引签名
 * 会把拼写错误吞掉。两者用途不同，就分成两个类型。
 *
 * ## 形状的真源与守卫
 * 真源是 `config/ai-config-normalize.ts` 的 `normalizeAIConfig`（逐字段归一）。这里是
 * 一份**手写投影**——手写必然漂移，所以配了机器守卫：
 * `test/ai/core/ai-config-shape.test.ts` 双向核对「本接口的键集合 == normalizeAIConfig
 * 返回字面量的键集合」，多一个少一个都红。加字段时两边一起改，不要只改一边。
 *
 */
export interface AIAppConfig {
    profiles: AIAppProfile[];
    activeProfileId: string;
    /** 窗口默认「外部选中」的组 id（'' = 散账号 / 未选组）；与 activeProfileId 解耦 */
    activeGroupId: string;
    activeModelId: string;
    activeSessionId: string;
    /** 工作区键 → 上次打开的会话 id（normalizeActiveSessionMap：只留非空字符串对） */
    activeSessionByWorkspace: Record<string, string>;
    memoryMode: 'app' | 'workspace';
    /** resolveStoredDefaultScope 的产物（权限档 id，当前归一为 string） */
    defaultScope: string;
    turnReview?: {capture: boolean; history: boolean; maxTurns: number; days: number};
    defaultScopeExplicit: boolean;
    defaultDesktopControl: boolean;
    /** 未逐项过滤（归一化只兜 Array.isArray），存量数据可能含非字符串 */
    approvedPaths: unknown[];
    approvedReadRoots: string[];
    /** 同上：未逐项过滤 */
    disabledSkills: unknown[];
    /** 同上：未逐项过滤 */
    hiddenSkills: unknown[];
    skillIndexMaxUser: number;
    prompts: AIAppPrompt[];
    preferences: AIAppPreference[];
    activePromptId: string;
    autoCompactThreshold: number;
    autoCompact: boolean;
    autoTitle: boolean;
    /** 随对话更新标题（实验性，默认关）：按所有用户消息定期重算，只在主要任务变化时改动 */
    autoTitleRefresh: boolean;
    /** 预测下一句：空闲输入框给出可编辑建议（符合条件时会多发一次模型请求）；默认开 */
    suggestNext: boolean;
    suggestStyle: boolean;
    suggestAdaptive: boolean;
    suggestBehavior: boolean;
    suggestBehaviorUse: boolean;
    /** 隐私识别逐类别开关（只存与默认不同的覆盖项） */
    privacyKinds?: Partial<Record<import('../../core/ai-settings/privacy-policy.ts').PrivacyKind, boolean>>;
    privacyCustomWords?: string[];
    privacyStyle?: import('../../core/ai-settings/privacy-policy.ts').PrivacyStyle;
    privacyMediaMode?: import('../../core/ai-settings/privacy-policy.ts').PrivacyMediaMode;
    /** 辅助任务模型（统一模型）：'账号id|模型id'；空串 = 跟随当前会话模型 */
    helperModel: string;
    /** 辅助任务模型是否逐个配置（关 = 全部辅助任务用 helperModel） */
    helperPerTask: boolean;
    /** 逐个配置下各辅助任务的模型引用（'' = 跟随当前会话模型） */
    helperTaskModels: {title: string; summary: string; suggest: string};
    outputLanguage: 'zh' | 'en' | 'auto';
    logEnabled: boolean;
    worklogEnabled: boolean;
    appControlEnabled: boolean;
    retryMax: number;
    toolFailureMax: number;
    subAgentMax: number;
    subAgentMaxDepth: number;
    subAgentRounds: number;
    /** '账号id|模型id'；空串 = 跟随派出它的会话 */
    subAgentModel: string;
    subAgentModelChoices: string[];
    autoClassifier: boolean;
    autoClassifierModel: string;
    localClassifierEnabled: boolean;
    localClassifierLinear: 'off' | 'builtin';
    localClassifierSemantic: string;
    localClassifierStrictness: 'loose' | 'standard' | 'strict';
    localClassifierPersonalize: boolean;
    notifyInApp: boolean;
    notifySystem: boolean;
    notifyFinish: boolean;
    notifyError: boolean;
    notifyAsk: boolean;
    notifyApprove: boolean;
    notifySound: boolean;
    askTimeout: number;
    askTimeoutAction: 'recommended' | 'wait' | 'abort' | 'ai_decide';
    idleTimeoutSec: number;
    /** 工具并行与熔断总开关（默认开）：关 = 全部逐条串行，且不熔断、不做重复调用拦截 */
    toolExecEnabled: boolean;
    /** 工具并行上限：轻量本地读（read_file / list_dir / code_outline read），默认 12，范围 1–32 */
    toolParallelLiteRead: number;
    /** 工具并行上限：工作区重扫描（search_text / glob），默认 2 */
    toolParallelScan: number;
    /** 工具并行上限：网络只读（web_search / web_fetch），默认 6 */
    toolParallelWeb: number;
    /** 工具并行上限：路径写（write_file / edit_file / delete_path），默认 4 */
    toolParallelWrite: number;
    /** 工具并行上限：后台派单（spawn_agent host preset），默认 4 */
    toolParallelSpawn: number;
    /** 派生自 core/ai-persona.ts 的 normalizePersona（形状随功能演进，不手写） */
    persona: ReturnType<typeof normalizePersona>;
    /** 派生自 agent/ai-agent-model.ts 的 normalizeAgents（AgentModelLike 是私有类型，用推导） */
    agents: ReturnType<typeof normalizeAgents>;
    /** 子代理运行态快照（normalizeAgentRuns 返回 any[]，元素形状待收紧） */
    agentRuns: unknown[];
    /** 账号分组注册表（docs/unfinished-plans/ai-api-key-rotation.md）：[{id, name}] 轻量结构 */
    profileGroups: AIProfileGroup[];
}

// 会话的最小形状：源头是 normalizeSession 的返回值（不手写，避免第二份真相）。
// 注意它定住的是**结构**（有哪些键），不是每个键的类型——normalizeSession 内部仍有 any
// （如 changes 的元素）。字段级收紧留给各域自己，不要回头改 SessionLike。
export type {SessionLike} from '../session/ai-session-normalize.ts';
// AI 配置的最小面：源头是个性化设置模块的 interface（已提升为 export）。
export type {AIConfig} from './ai-personalization-ui.ts';
