// model-catalog-summary.ts：模型配置表远端地址常量与同步结果摘要（纯逻辑，core 唯一来源）。
// ai/core/model-catalog.ts 转出这些常量并保留完整合并/匹配实现；独立设置候选只经
// 既有 AIModelCatalogSync / AIModelCatalogCached 窄绑定拉取并展示摘要，不引 ai/ 域。
export const CATALOG_URL_DEFAULT = 'https://gitee.com/cadt-datalens-data/model-catalog/raw/main/catalog.json';
export const CATALOG_URL_GITHUB = 'https://raw.githubusercontent.com/cadt-datalens-data/model-catalog/main/catalog.json';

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
