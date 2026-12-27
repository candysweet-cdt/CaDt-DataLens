// ai-settings-shapes.ts：settings 域 deps 契约共用的宿主对象投影（S1 类型化）。
//
// ## 为什么单独一个文件
// 账号 / 模型条目 / 模型配置表 / 用量快照这四个对象被本域**多个**模块当 deps 字段用
// （ai-settings-dialog / ai-settings-menus / ai-model-picker / ai-model-settings）。写在
// 各自文件里就是三份会漂移的投影，所以统一放这里，只此一份。
//
import type {AIAppModelEntry, AIAppProfile} from '../core/ai-contract-types.ts';
import type {createModelCatalogStore} from '../core/model-catalog.ts';

export type AISettingsProfile = AIAppProfile;
export type AISettingsModelEntry = AIAppModelEntry;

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
    /** 按配置表回填条目（modelId 省略 = 用 entry.model）。v1 兼容路径；v2 开启时走 ai-catalog-context。 */
    fill: (entry: unknown, modelId?: unknown) => {changed: boolean};
    /** 同步远端表；`{silent: true}` 时失败不抛、返回 `{ok: false, error}`。 */
    sync: (options?: {silent?: boolean}) => Promise<{ok: boolean; version?: string; count?: number; error?: string; skipped?: boolean}>;
    // ---- 模型目录 v2（可选：旧宿主 / 测试桩可能不提供；调用方一律经 ai-catalog-context）----
    /** v2 读取开关是否已打开。 */
    v2Enabled?: AIModelCatalogStore['v2Enabled'];
    /** 当前生效的 v2 目录快照（内置或经校验的远端）。 */
    v2?: AIModelCatalogStore['v2'];
    /** v2 解析入口：{modelId, platform, protocol} → 解析结果。 */
    resolve?: AIModelCatalogStore['resolve'];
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
