// model-catalog-summary.ts：模型配置表远端地址常量、来源选择与同步结果摘要（纯逻辑，core 唯一来源）。
// ai/core/model-catalog.ts 转出这些常量并保留完整合并/匹配实现；独立设置页只经
// 既有 AIModelCatalogSync / AIModelCatalogCached（v1）与 v2 三个窄绑定拉取并展示摘要，不引 ai/ 域。
export const CATALOG_URL_DEFAULT = 'https://gitee.com/cadt-datalens-data/model-catalog/raw/main/catalog.json';
export const CATALOG_URL_GITHUB = 'https://raw.githubusercontent.com/cadt-datalens-data/model-catalog/main/catalog.json';
export const CATALOG_V2_URL_DEFAULT = 'https://gitee.com/cadt-datalens-data/model-catalog/raw/main/catalog.v2.json';
export const CATALOG_V2_URL_GITHUB = 'https://raw.githubusercontent.com/cadt-datalens-data/model-catalog/main/catalog.v2.json';

// 内部 v2 读取开关（v2-switch 批次 F 打开：默认读 v2；v1 兼容路径保留作回退）。主 store 与独立设置页共用同一常量。
export const MODEL_CATALOG_V2_READ_ENABLED = true;

export type CatalogFormat = 'v1' | 'v2';
export type CatalogSourcePlan = {format: CatalogFormat; url: string; official: boolean; custom: boolean};

/**
 * 解析当前生效的同步源：
 *   - 合法 http(s) 自定义地址：按显式选择（`aiCatalogFormat`，默认 v1），不套默认地址的 v2 规则；
 *   - 无自定义地址：官方默认源；v2 读取启用后用 catalog.v2.json，否则维持 v1 catalog.json。
 */
export function resolveCatalogSourcePlan(input: {url?: unknown; format?: unknown; source?: unknown; v2Enabled?: boolean}): CatalogSourcePlan {
    const custom = typeof input?.url === 'string' ? input.url.trim() : '';
    const source = input?.source === 'github' ? 'github' : 'gitee';
    if (/^https?:\/\//i.test(custom)) {
        const format: CatalogFormat = input?.format === 'v2' ? 'v2' : 'v1';
        return {format, url: custom, official: false, custom: true};
    }
    if (input?.v2Enabled === true) {
        return {
            format: 'v2',
            url: source === 'github' ? CATALOG_V2_URL_GITHUB : CATALOG_V2_URL_DEFAULT,
            official: true,
            custom: false,
        };
    }
    return {
        format: 'v1',
        url: source === 'github' ? CATALOG_URL_GITHUB : CATALOG_URL_DEFAULT,
        official: true,
        custom: false,
    };
}

export type CatalogSummary = {version: string; count: number};

/** 从严校验远端配置表并抽出摘要：只接受带非空 models[] 且每条有非空 id 的对象。 */
export function catalogSummaryFromText(text: unknown): ({ok: true} & CatalogSummary) | {ok: false} {
    if (typeof text !== 'string' || !text.trim()) return {ok: false};
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return {ok: false};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {ok: false};
    const raw = parsed as {version?: unknown; models?: unknown};
    if (!Array.isArray(raw.models)) return {ok: false};
    let count = 0;
    for (const entry of raw.models) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const id = (entry as {id?: unknown}).id;
        if (typeof id === 'string' && id.trim()) count += 1;
    }
    if (count === 0) return {ok: false};
    return {ok: true, version: typeof raw.version === 'string' ? raw.version : '', count};
}

const CATALOG_V2_REVISION_MAX = 9007199254740991;

export type CatalogV2Summary = {revision: number; count: number};

/** 模型目录 v2 状态行文案（独立设置页与主 store 共用口径）。 */
export function formatCatalogV2Status(summary: CatalogV2Summary, fetchedAtMs: number, prefix: string): string {
    const when = fetchedAtMs > 0 ? ' · ' + new Date(fetchedAtMs).toLocaleString() : '';
    return '模型配置表 v2：revision ' + summary.revision + ' · ' + summary.count + ' 个模型 · ' + prefix + when;
}

/**
 * v2 目录的基本结构与版本摘要（完整校验在 core/ai-settings/model-catalog-sync.ts 的 validateCatalogV2Candidate；
 * 独立设置页只做这一级展示与提前拒绝明显垃圾）。接受带 schemaVersion=2、正整数 revision、
 * 非空 profiles 对象、每条带非空 id 的非空 models 数组的对象。
 */
export function catalogV2SummaryFromText(text: unknown): ({ok: true} & CatalogV2Summary) | {ok: false} {
    if (typeof text !== 'string' || !text.trim()) return {ok: false};
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return {ok: false};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {ok: false};
    const raw = parsed as {schemaVersion?: unknown; revision?: unknown; profiles?: unknown; models?: unknown};
    if (raw.schemaVersion !== 2) return {ok: false};
    const revision = raw.revision;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || revision > CATALOG_V2_REVISION_MAX) return {ok: false};
    if (!raw.profiles || typeof raw.profiles !== 'object' || Array.isArray(raw.profiles)) return {ok: false};
    if (!Array.isArray(raw.models) || raw.models.length === 0) return {ok: false};
    let count = 0;
    for (const entry of raw.models) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {ok: false};
        const id = (entry as {id?: unknown}).id;
        if (typeof id !== 'string' || !id.trim()) return {ok: false};
        count += 1;
    }
    return {ok: true, revision, count};
}
