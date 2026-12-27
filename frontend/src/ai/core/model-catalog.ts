// model-catalog.ts：模型配置表兼容门面 + 运行时 store + v2 解析 API。
// 内置一份 v1 快照（model-catalog-v1.ts，兼容数据冻结不反写）随 exe 走；远端
// （cadt-datalens-data/model-catalog 的 catalog.json）可在设置页手动同步，或超过
// CATALOG_STALE_MS 后启动静默同步。合并规则：远端同 ID 覆盖内置、远端多出的追加；
// 远端内容解析失败整份丢弃，绝不半份生效。
//
// v2（model-catalog.v2.json + validator + resolver）是新的正式真源：全量校验、仅 trim+小写
// 匹配、按平台与协议解析能力。**读取开关 MODEL_CATALOG_V2_READ_ENABLED 已打开**（v2-switch 批次 F），
// 默认源走 catalog.v2.json；关闭开关（回退）时 v1 路径的 get/match/support/fill/load/sync 行为完全不变；
// v2 路径不调用 looseModelId/mergeCatalogs，v1 兼容数据与读取器保留。
//
// v2 同步（§5）：票据流 = FetchV2(url) → 校验候选与当前版本 → CommitV2(ticket)；Go 持锁重读
// 同源磁盘槽比较 revision/原文字节后原子写 model-catalog.v2.json 单槽。来源键 + 请求代次
// 过滤迟到结果，切源立即失效旧任务；commit 前后各复核一次；缓存损坏或无缓存退回内置。

import {parseJson} from '../../core/json/json-safe.ts';
import {
    CATALOG_URL_DEFAULT,
    CATALOG_URL_GITHUB,
    CATALOG_V2_URL_DEFAULT,
    CATALOG_V2_URL_GITHUB,
} from '../../core/ai-settings/model-catalog-summary.ts';
import {
    BUILTIN_CATALOG,
    CATALOG_STALE_MS,
    applyCatalogFields,
    canAutoFill,
    catalogIndex,
    catalogSupport,
    fillEntryFromCatalog,
    matchCatalogModel,
    mergeCatalogs,
    normalizeCatalog,
    normalizeCatalogEntry,
    normalizeModelId,
} from './model-catalog-v1.ts';
import {assertValidModelCatalogV2, parseModelCatalogV2Text} from '../../core/ai-settings/model-catalog-validator.ts';
import type {ModelCatalogV2} from '../../core/ai-settings/model-catalog-validator.ts';
import {createModelCatalogResolver} from './model-catalog-resolver.ts';
import type {CatalogResolveQuery, ModelCatalogResolution} from './model-catalog-resolver.ts';
import {
    CATALOG_V2_BUILTIN_EXPORT_SHA256,
    MODEL_CATALOG_V2_READ_ENABLED,
    catalogSourceKey,
    formatCatalogV2Status,
    planCatalogSync,
    toCatalogMs,
    validateCatalogV2Candidate,
} from '../../core/ai-settings/model-catalog-sync.ts';
import rawCatalogV2 from './model-catalog.v2.json' with {type: 'json'};

export {CATALOG_URL_DEFAULT, CATALOG_URL_GITHUB, CATALOG_V2_URL_DEFAULT, CATALOG_V2_URL_GITHUB};
export {
    BUILTIN_CATALOG,
    CATALOG_STALE_MS,
    applyCatalogFields,
    canAutoFill,
    catalogIndex,
    catalogSupport,
    fillEntryFromCatalog,
    matchCatalogModel,
    mergeCatalogs,
    normalizeCatalog,
    normalizeCatalogEntry,
    normalizeModelId,
};

// 校验器 / 解析器的公开出口（下游 C/E/F 直接经这里或对应模块引用）。
export {validateModelCatalogV2, parseModelCatalogV2Text, assertValidModelCatalogV2, findDuplicateJsonKeys} from '../../core/ai-settings/model-catalog-validator.ts';
export type {
    CatalogAnthropicControl,
    CatalogChatControl,
    CatalogInputV2,
    CatalogLimitsV2,
    CatalogModelV2,
    CatalogProfileV2,
    CatalogResponsesControl,
    CatalogValidationError,
    CatalogValidationResult,
    ModelCatalogV2,
} from '../../core/ai-settings/model-catalog-validator.ts';
export {createModelCatalogResolver, resolveModelCatalogV2, CATALOG_V2_PROTOCOLS} from './model-catalog-resolver.ts';
export type {
    CatalogProtocolControl,
    CatalogResolveQuery,
    CatalogV2Protocol,
    ModelCatalogResolution,
    ModelCatalogResolver,
} from './model-catalog-resolver.ts';
// v2 同步纯决策公开出口（测试与后续接线段共用）。
export {
    CATALOG_V2_BUILTIN_EXPORT_SHA256,
    MODEL_CATALOG_V2_READ_ENABLED,
    catalogSourceKey,
    formatCatalogV2Status,
    planCatalogSync,
    toCatalogMs,
    validateCatalogV2Candidate,
} from '../../core/ai-settings/model-catalog-sync.ts';
export {CATALOG_V2_BUILTIN_REVISION, sha256Hex} from '../../core/ai-settings/model-catalog-v2-digest.ts';

// 内部开关：v2 读取已启用（v2-switch 批次 F）；置回 false 可回退 v1 路径。
const V2_CATALOG_READ_ENABLED = MODEL_CATALOG_V2_READ_ENABLED;

/** 内置 v2 正式目录（模块加载时全量校验 fail-fast，产出只读快照）。 */
export const BUILTIN_CATALOG_V2 = assertValidModelCatalogV2(rawCatalogV2);
const builtinV2Resolver = createModelCatalogResolver(BUILTIN_CATALOG_V2);

/** v2 读取开关当前值（供下游 C/E/F 在运行时选择 v2 或 v1 兼容路径）。 */
export function isModelCatalogV2ReadEnabled(): boolean {
    return V2_CATALOG_READ_ENABLED;
}

/**
 * 按内置 v2 目录解析模型（{modelId, platform, protocol} → 命中类型 / 规范 ID / 原始 ID /
 * limits / input / 展示字段 / 当前协议 control / revision）。未命中也会返回 revision 与空 control。
 */
export function resolveBuiltinModelCatalogV2(query: CatalogResolveQuery): ModelCatalogResolution {
    return builtinV2Resolver.resolve(query);
}

/** 内置 v2 目录的解析器实例（按快照实例缓存索引）。 */
export function builtinModelCatalogV2Resolver() {
    return builtinV2Resolver;
}

// ---------- 运行时 store：内置 + 远端缓存合并，负责同步与过期判断 ----------

// 后端契约（见 internal/aicatalog）：
//   AIModelCatalogCached() → {text, fetchedAt}（无缓存时 text 为空）
//   AIModelCatalogSync(url) → {text, fetchedAt}（失败抛错）
//   v2：AIModelCatalogCachedV2(url) → {text, fetchedAt, revision}
//       AIModelCatalogFetchV2(url) → {ticket, text, sourceKey, revision}
//       AIModelCatalogCommitV2(ticket) → {text, fetchedAt, revision}
type CatalogSettings = {aiCatalogURL?: string; aiCatalogAutoSync?: boolean; aiCatalogFormat?: string};

type ModelCatalogDeps = {
    backend?: {
        GetDataSource?: () => Promise<unknown>;
        AIModelCatalogCached?: () => Promise<{text?: string; fetchedAt?: number} | null | undefined>;
        AIModelCatalogSync?: (url: string) => Promise<{text?: string; fetchedAt?: number} | null | undefined>;
        AIModelCatalogCachedV2?: (url: string) => Promise<{text?: string; fetchedAt?: number; revision?: number} | null | undefined>;
        AIModelCatalogFetchV2?: (url: string) => Promise<{ticket?: string; text?: string; sourceKey?: string; revision?: number} | null | undefined>;
        AIModelCatalogCommitV2?: (ticket: string) => Promise<{text?: string; fetchedAt?: number; revision?: number} | null | undefined>;
    } | null;
    getSettings?: () => CatalogSettings;
    now?: () => number;
    /** 测试 / 内部覆盖：缺省取 MODEL_CATALOG_V2_READ_ENABLED（已开），不是面向用户的设置。 */
    v2Read?: boolean;
};

type V2SnapshotState = {
    catalog: ModelCatalogV2;
    text: string;
    revision: number;
    sourceKey: string;
    fetchedAt: number;
    origin: 'builtin' | 'cache' | 'remote';
};

function errorMessageOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message || '');
    return String(error);
}

export function createModelCatalogStore(deps: ModelCatalogDeps) {
    const backend = deps.backend || {};
    const getSettings: () => CatalogSettings =
        typeof deps.getSettings === 'function' ? deps.getSettings : () => ({});
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    // 显式布尔覆盖优先（测试 / 回退演练传 false），缺省跟随内部开关常量。
    const v2ReadOption: boolean | null = typeof deps.v2Read === 'boolean' ? deps.v2Read : null;

    let remote: any = null;      // 归一化后的远端表（v1）
    let fetchedAt = 0;      // 远端表的落盘时间（毫秒）
    let loaded = false;
    let loadedKey = '';
    let loadedFormat: 'v1' | 'v2' | '' = '';
    let autoTried = false;  // 自动同步每次启动只尝试一次，失败也不反复打网络
    let syncing: any = null;
    let mergedCache: any = null; // 合并结果缓存：match/support 每次按键都会调，别每次重建数组
    let source = 'gitee';   // 数据源（gitee/github），随「设置 → 插件 → 数据源」刷新

    // v2 运行态：内置快照兜底；远端经校验且提交成功后一次替换。
    let v2Remote: V2SnapshotState | null = null;
    let sourceGeneration = 0;

    function v2Enabled(): boolean {
        return v2ReadOption === null ? V2_CATALOG_READ_ENABLED : v2ReadOption;
    }

    function plan() {
        return planCatalogSync(getSettings(), source, v2Enabled());
    }

    async function refreshSource() {
        if (typeof backend.GetDataSource !== 'function') return;
        try {
            source = (await backend.GetDataSource()) === 'github' ? 'github' : 'gitee';
        } catch {
            // 忽略原因：数据源查询失败按默认 gitee 兜底
            source = 'gitee';
        }
    }

    function merged() {
        if (mergedCache) return mergedCache;
        mergedCache = remote ? mergeCatalogs(BUILTIN_CATALOG, remote) : BUILTIN_CATALOG;
        return mergedCache;
    }

    function url() {
        return plan().url;
    }

    function autoSyncOn() {
        return getSettings().aiCatalogAutoSync !== false;
    }

    function stale() {
        const p = plan();
        const at = p.format === 'v2' ? (v2Remote ? v2Remote.fetchedAt : 0) : fetchedAt;
        return !at || now() - at > CATALOG_STALE_MS;
    }

    function adopt(text: any, at: any) {
        if (!text) return false;
        const parsed = parseJson(text, null);
        const normalized = normalizeCatalog(parsed);
        if (!normalized) return false;
        remote = normalized;
        mergedCache = null;
        fetchedAt = Number(at) > 0 ? Number(at) * (Number(at) < 1e12 ? 1000 : 1) : now();
        return true;
    }

    // v2 快照：远端 v2 生效时用它，否则用内置 v2。解析器按快照实例缓存索引。
    function v2Snapshot() {
        return v2Remote ? v2Remote.catalog : BUILTIN_CATALOG_V2;
    }

    function v2FetchedAt(): number {
        return v2Remote ? v2Remote.fetchedAt : 0;
    }

    function adoptV2(catalog: ModelCatalogV2, text: string, sourceKey: string, revision: number, fetchedAtMs: number, origin: 'cache' | 'remote') {
        v2Remote = {catalog, text, revision, sourceKey, fetchedAt: fetchedAtMs, origin};
    }

    // 启动时读一次磁盘缓存；失败静默（远端表只是增益，读不到就用内置）。
    async function load() {
        await refreshSource();
        const p = plan();
        const sameSource = loaded && loadedKey === p.sourceKey && loadedFormat === p.format;
        if (sameSource) {
            // 多窗口重新加载：v2 复核当前源缓存（只接受更新的 revision）；v1 保持原语义。
            if (p.format === 'v2') await loadCachedV2(p, true, sourceGeneration);
            return merged();
        }
        sourceGeneration += 1;
        const gen = sourceGeneration;
        loaded = true;
        loadedKey = p.sourceKey;
        loadedFormat = p.format;
        if (p.format === 'v2') {
            await loadCachedV2(p, false, gen);
            return merged();
        }
        if (typeof backend.AIModelCatalogCached !== 'function') return merged();
        try {
            const cached = await backend.AIModelCatalogCached();
            if (gen !== sourceGeneration || plan().sourceKey !== p.sourceKey) return merged();
            if (cached && cached.text) adopt(cached.text, cached.fetchedAt);
        } catch {
            // 忽略原因：磁盘缓存只是增益，读不到就用内置表
        }
        return merged();
    }

    async function loadCachedV2(p: ReturnType<typeof plan>, keepNewer: boolean, gen: number) {
        const readV2 = backend.AIModelCatalogCachedV2;
        if (typeof readV2 !== 'function') return;
        try {
            const cached = await readV2.call(backend, p.url);
            if (gen !== sourceGeneration || plan().sourceKey !== p.sourceKey) return;
            if (!cached || !cached.text) return;
            const checked = validateCatalogV2Candidate({
                text: String(cached.text),
                official: p.official,
                sourceKey: p.sourceKey,
                returnedRevision: typeof cached.revision === 'number' ? cached.revision : undefined,
                builtinRevision: BUILTIN_CATALOG_V2.revision,
                builtinDigest: CATALOG_V2_BUILTIN_EXPORT_SHA256,
                currentRemote: null,
            });
            if (!checked.ok) return; // 无缓存 / 缓存损坏：退回内置，且损坏槽不作为版本下限
            if (keepNewer && v2Remote && v2Remote.sourceKey === p.sourceKey && checked.revision <= v2Remote.revision) return;
            adoptV2(checked.catalog, String(cached.text), p.sourceKey, checked.revision, toCatalogMs(cached.fetchedAt, 0), 'cache');
        } catch {
            // 忽略原因：v2 缓存读取失败退回内置目录（远端表只是增益）
        }
    }

    async function syncV1(p: ReturnType<typeof plan>) {
        const doSync = backend.AIModelCatalogSync;
        if (typeof doSync !== 'function') {
            return {ok: false, error: '当前版本不支持同步'};
        }
        const result = await doSync.call(backend, p.url);
        if (!result || !result.text) throw new Error('返回内容为空');
        if (!adopt(result.text, result.fetchedAt)) throw new Error('返回内容不是合法的模型配置表');
        loaded = true;
        loadedKey = p.sourceKey;
        loadedFormat = 'v1';
        return {ok: true, version: remote.version, count: merged().models.length};
    }

    async function syncV2(p: ReturnType<typeof plan>) {
        const fetchV2 = backend.AIModelCatalogFetchV2;
        const commitV2 = backend.AIModelCatalogCommitV2;
        if (typeof fetchV2 !== 'function' || typeof commitV2 !== 'function') {
            throw new Error('当前版本不支持 v2 目录同步');
        }
        const gen = ++sourceGeneration;
        const currentRemote = v2Remote && v2Remote.sourceKey === p.sourceKey
            ? {revision: v2Remote.revision, text: v2Remote.text}
            : null;
        const fetched = await fetchV2.call(backend, p.url);
        // fetch 后复核来源与代次：切源立即失效旧任务（不校验、不提交、不采纳）。
        if (gen !== sourceGeneration || plan().sourceKey !== p.sourceKey) {
            return {ok: false, stale: true, error: '同步源已切换，丢弃迟到结果'};
        }
        if (!fetched || !fetched.text || !fetched.ticket) throw new Error('返回内容为空');
        const checked = validateCatalogV2Candidate({
            text: String(fetched.text),
            official: p.official,
            sourceKey: p.sourceKey,
            returnedRevision: typeof fetched.revision === 'number' ? fetched.revision : undefined,
            returnedSourceKey: typeof fetched.sourceKey === 'string' ? fetched.sourceKey : undefined,
            currentRemote,
            builtinRevision: BUILTIN_CATALOG_V2.revision,
            builtinDigest: CATALOG_V2_BUILTIN_EXPORT_SHA256,
        });
        if (!checked.ok) throw new Error(checked.error);
        // commit 前复核一次。
        if (gen !== sourceGeneration || plan().sourceKey !== p.sourceKey) {
            return {ok: false, stale: true, error: '同步源已切换，取消提交'};
        }
        const committed = await commitV2.call(backend, String(fetched.ticket));
        if (!committed || !committed.text) throw new Error('提交缓存返回为空');
        if (typeof committed.revision === 'number' && committed.revision !== checked.revision) {
            throw new Error('提交结果 revision 与候选不一致');
        }
        if (String(committed.text) !== String(fetched.text)) throw new Error('提交结果内容与候选不一致');
        // commit 后复核一次：若期间切源，磁盘写入留给当前来源的后续同步，本次不替换内存快照。
        if (gen !== sourceGeneration || plan().sourceKey !== p.sourceKey) {
            return {ok: false, stale: true, error: '同步源已切换，丢弃迟到结果'};
        }
        adoptV2(checked.catalog, String(committed.text), p.sourceKey, checked.revision, toCatalogMs(committed.fetchedAt, now()), 'remote');
        loaded = true;
        loadedKey = p.sourceKey;
        loadedFormat = 'v2';
        return {ok: true, version: String(checked.revision), revision: checked.revision, count: checked.catalog.models.length};
    }

    // 同步：同一时刻只允许一个在飞；silent 时不抛错、只返回结果，供启动静默调用。
    async function sync(options?: any) {
        const silent = !!(options && options.silent);
        if (syncing) return syncing;
        syncing = (async () => {
            try {
                await refreshSource();
                const p = plan();
                const result = p.format === 'v2' ? await syncV2(p) : await syncV1(p);
                return result;
            } catch (e) {
                if (!silent) throw e;
                return {ok: false, error: errorMessageOf(e)};
            } finally {
                syncing = null;
            }
        })();
        return syncing;
    }

    // 启动钩子：只有缓存过期才静默拉一次；同一进程内只尝试一次。
    async function autoSync() {
        await load();
        if (autoTried) return {ok: false, skipped: true};
        autoTried = true;
        if (!autoSyncOn() || !stale()) return {ok: false, skipped: true};
        return sync({silent: true});
    }

    // 切换同步源 / 格式时清内存态并让在飞任务失效（下一次 load / sync 重读）。
    function resetMemory() {
        sourceGeneration += 1;
        remote = null;
        mergedCache = null;
        fetchedAt = 0;
        v2Remote = null;
        loaded = false;
        loadedKey = '';
        loadedFormat = '';
    }

    function status() {
        const p = plan();
        if (p.format === 'v2') {
            const snapshot = v2Snapshot();
            return {
                url: p.url,
                format: 'v2' as const,
                version: String(snapshot.revision),
                revision: snapshot.revision,
                builtinRevision: BUILTIN_CATALOG_V2.revision,
                count: snapshot.models.length,
                builtinCount: BUILTIN_CATALOG_V2.models.length,
                remote: !!v2Remote && v2Remote.origin === 'remote',
                origin: v2Remote ? v2Remote.origin : 'builtin',
                fetchedAt: v2FetchedAt(),
                autoSync: autoSyncOn(),
            };
        }
        return {
            url: p.url,
            format: 'v1' as const,
            version: merged().version,
            count: merged().models.length,
            builtinCount: BUILTIN_CATALOG.models.length,
            remote: !!remote,
            fetchedAt,
            autoSync: autoSyncOn(),
        };
    }

    return {
        get: merged,
        status,
        load,
        sync,
        autoSync,
        defaultUrl: url,
        resetMemory,
        match: (modelId: any) => matchCatalogModel(merged(), modelId),
        support: (modelId: any, field: any) => catalogSupport(merged(), modelId, field),
        fill: (entry: any, modelId: any) => fillEntryFromCatalog(merged(), entry, modelId),
        /** v2 读取开关是否已打开（默认关闭）。 */
        v2Enabled: () => v2Enabled(),
        /** 当前生效的 v2 目录快照（内置或经校验的远端快照）。 */
        v2: v2Snapshot,
        /** v2 解析入口：{modelId, platform, protocol} → 解析结果。 */
        resolve: (query: CatalogResolveQuery): ModelCatalogResolution =>
            createModelCatalogResolver(v2Snapshot()).resolve(query),
        /** 状态行摘要文案（v2 格式用；v1 保持原样由调用方拼装）。 */
        v2StatusText: () => {
            const p = plan();
            const snapshot = v2Snapshot();
            const label = v2Remote && v2Remote.origin === 'remote' ? '已同步' : (v2Remote ? '来自本地缓存' : '内置');
            return formatCatalogV2Status({revision: snapshot.revision, count: snapshot.models.length}, p.format === 'v2' ? v2FetchedAt() : 0, label);
        },
    };
}
