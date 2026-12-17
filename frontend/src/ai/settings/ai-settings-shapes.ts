// ai-settings-shapes.ts：settings 域 deps 契约共用的宿主对象投影（2026-12，S1 类型化）。
//
// ## 为什么单独一个文件
// 账号 / 模型条目 / 模型配置表 / 用量快照这四个对象被本域**多个**模块当 deps 字段用
// （ai-settings-dialog / ai-settings-menus / ai-model-picker / ai-model-settings）。写在
// 各自文件里就是三份会漂移的投影，所以统一放这里，只此一份。
//
// ## 边界：这是投影，不是真源
// 账号与模型条目在宿主侧仍是 `any`（`normalizeProfile` / `normalizeModelEntry` 都返回 any），
// 这里**只声明本域实际读写的字段**。多写一个字段就等于多一份要维护的投影，所以刻意写窄；
// 等那两个归一化函数有了类型，这些接口应改为 `ReturnType<typeof …>` 并删掉手写部分。
//
// ## 为什么不全用 unknown
// 这些对象在消费侧是逐字段读写的（`profile.proxy = …`、`entry.thinkingBudget = …`），
// 写成 unknown 会让每处访问都要断言，类型门退化成噪音。值类型按调用点实读定，宁宽勿错：
// 例如 `provider` 是 string 而不是 `'openai' | 'anthropic' | 'responses'` 枚举——宿主允许
// 自定义 provider 串（预设账号表里就有非三选一的取值），写死枚举会造出「能跑但报错」的假错。
//
// 只放类型，不放运行时代码。

import type {createModelCatalogStore} from '../core/model-catalog.ts';

/** 账号（profile）在本域的读写面。 */
export interface AISettingsProfile {
    id: string;
    name: string;
    provider: string;
    baseURL: string;
    apiKey: string;
    temperature: number;
    /** 'system' | 'direct' | 自定义代理 URL（宿主允许任意串，见 refreshSettingsPane 的归一） */
    proxy: string;
    extraHeaders: Record<string, string>;
    /** 完整 URL：true 时把 baseURL 当完整端点原样使用，不再拼接协议路径 */
    fullUrl?: boolean;
    /** 请求体覆盖：用户手填的 JSON 对象，每轮合并进请求体（缺省 {} = 不覆盖） */
    extraBody?: Record<string, unknown>;
    models: AISettingsModelEntry[];
    /** 该账号上次选中的模型条目 id（切换账号时回到它；空串 = 用首个条目） */
    lastModelId: string;
    /** 额度外显配置（model-settings 的余额行只看 enabled） */
    usage?: {enabled?: boolean} & Record<string, unknown>;
    /** 账号分组 id（空串 = 散账号；成员卡按它归组，见 rotation 方案） */
    groupId?: string;
    /** 成员备注（建组/组内添加时的用途说明，账号卡上显示） */
    note?: string;
}

/** 模型条目（entry）在本域的读写面。 */
export interface AISettingsModelEntry {
    id: string;
    model: string;
    /** 推理模式：'default'（内置规则）/ 'openai'（原生档位）/ 'custom'（自定义 JSON）；缺省 = default */
    reasoningMode?: string;
    /** 推理强度档位 id（当前模式的档位 id），空串 = 不设 */
    reasoningEffort: string;
    /** 自定义 JSON 映射原文（仅 custom 模式使用；切模式保留） */
    reasoningCustom?: string;
    /** 扩展思考（仅 Anthropic 原生） */
    thinking: boolean;
    /** 思考预算（**token**，不是毫秒/秒；clampThinkingBudget 的上下界 1024–393215） */
    thinkingBudget: number;
    /** 上下文窗口（token） */
    contextWindow: number;
    /** 最大输出窗口（token） */
    outputWindow: number;
    /** 每分钟请求上限，0 = 不限 */
    rpm: number;
    /** 用户备注（模型选择器行内小字 / 设置编辑器末行）；纯偏好，不进 model-catalog */
    note: string;
    /** 模态开关（键 = input[data-modality] 的 data 值） */
    modalities: Record<string, boolean>;
    /** 窗口 / 能力是否仍由配置表托管（false = 用户手改过，不再自动回填） */
    autoFilled: boolean;
}

/** 模型配置表 store 的推导类型（成员逐个取，不手抄）。 */
export type AIModelCatalogStore = ReturnType<typeof createModelCatalogStore>;

/**
 * 模型配置表在本域的调用面。
 *
 * 为什么不直接写 `ReturnType<typeof createModelCatalogStore>`：store 的 `fill` / `sync`
 * 形参是**必填**（`(entry, modelId)` / `(options)`），而底层 `fillEntryFromCatalog` 的
 * modelId 与 `sync` 的 options 都是可选语义，宿主也确实是 `fill(entry)` / `sync()` 这样调
 * 的。那两处签名在 core/，所以这里只对这两个成员按实际调用面放宽，其余成员仍用
 * `AIModelCatalogStore['xxx']` 直接取型，避免手抄漂移。
 */
export interface AISettingsModelCatalogPort {
    status: AIModelCatalogStore['status'];
    defaultUrl: AIModelCatalogStore['defaultUrl'];
    support: AIModelCatalogStore['support'];
    match: AIModelCatalogStore['match'];
    /** 按配置表回填条目（modelId 省略 = 用 entry.model）。 */
    fill: (entry: unknown, modelId?: unknown) => {changed: boolean};
    /** 同步远端表；`{silent: true}` 时失败不抛、返回 `{ok: false, error}`。 */
    sync: (options?: {silent?: boolean}) => Promise<{ok: boolean; version?: string; count?: number; error?: string; skipped?: boolean}>;
}

/**
 * 账号用量快照在本域读到的字段（真源是 usage/ai-usage-quota 的 queryAccountUsage 返回值）。
 *
 * 结构上与 `paintUsageBody` 的入参（usage/ai-usage-render 里**未导出**的 UsageQuotaSnapshot）
 * 兼容，所以可以直接传给它——那边没有 `at`，而弹层底部「N 分钟前」要读它，故这里补上。
 */
export interface AIUsageSnapshotPort {
    /** 快照生成时间（毫秒）：弹层底部「N 分钟前」用它算年龄。 */
    at?: number;
    state?: string;
    error?: string;
    items?: Array<{isValid?: boolean; invalidMessage?: string}>;
}

/**
 * 端侧分类器模块在本域用到的三个动作（真源是 ai/local-classifier 的工厂返回值）。
 * 只列调用点用到的，其余成员不声明。
 */
export interface AILocalClassifierHandle {
    /** 丢弃个性化修正，回到出厂权重（学习样本保留）。 */
    resetToFactory: () => Promise<unknown>;
    /** 清空学习数据（样本 + 修正），不可撤销。 */
    clearLearningData: () => Promise<unknown>;
    /** 导出数据到用户选定位置，返回目标路径（取消时为 null/空）。 */
    exportData: () => Promise<string | null>;
}
