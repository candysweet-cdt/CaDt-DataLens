// model-catalog-resolver.ts：模型目录 v2 的索引与解析器（纯逻辑，无 DOM / 无网络）。
// 匹配口径只有 trim + 小写：先查指定平台表，再查通用表；无平台时只查通用。
// 同一作用域内 ID 与别名共享唯一键（冲突已在 validator 拒收，这里再防御性作废）。
// 平台已命中但缺少请求协议的控制项时，返回空 control，不借用通用条目的能力。
// 索引用 Map 构建并按快照实例（WeakMap）缓存。

import type {
    CatalogAnthropicControl,
    CatalogChatControl,
    CatalogInputV2,
    CatalogLimitsV2,
    CatalogProfileV2,
    CatalogResponsesControl,
    ModelCatalogV2,
} from '../../core/ai-settings/model-catalog-validator.ts';

export const CATALOG_V2_PROTOCOLS = ['openai', 'responses', 'anthropic'] as const;
export type CatalogV2Protocol = typeof CATALOG_V2_PROTOCOLS[number];
export type CatalogProtocolControl = CatalogChatControl | CatalogResponsesControl | CatalogAnthropicControl;

export type CatalogResolveQuery = {
    modelId?: unknown;
    platform?: unknown;
    protocol?: unknown;
};

export type ModelCatalogResolution = {
    /** 目录版本（未命中也会返回）。 */
    revision: number;
    /** id = 命中规范 ID；alias = 命中别名；none = 未命中。 */
    hit: 'id' | 'alias' | 'none';
    /** 规范 ID（条目自己的 id），未命中为 null。 */
    canonicalId: string | null;
    /** 请求原始 ID（仅 trim，保留大小写）。 */
    requestedId: string;
    /** 实际命中的键（ID 或别名，保留目录里的拼写），未命中为 null。 */
    matchedId: string | null;
    limits: CatalogLimitsV2 | null;
    input: CatalogInputV2 | null;
    label: string | null;
    preview: boolean;
    vendor: string | null;
    /** 条目声明的平台（通用条目为 null）。 */
    platform: string | null;
    profile: string | null;
    /** 请求的协议（规范小写）；非法 / 缺省为 null。 */
    protocol: string | null;
    /** 当前协议的控制项；未命中、无 profile、该协议未声明时为 null。 */
    control: CatalogProtocolControl | null;
    /** 是否命中平台专属表（false = 通用表）。 */
    platformHit: boolean;
};

export type ModelCatalogResolver = {
    readonly revision: number;
    resolve(query: CatalogResolveQuery): ModelCatalogResolution;
    /** 目录里声明过的平台键（规范小写，排序去重），供平台下拉与校验使用。 */
    listPlatforms(): string[];
    hasPlatform(platform: unknown): boolean;
};

type IndexedModel = {
    model: ModelCatalogV2['models'][number];
    kind: 'id' | 'alias';
    matchedId: string;
};

type Index = {
    generic: Map<string, IndexedModel>;
    platforms: Map<string, Map<string, IndexedModel>>;
    platformNames: string[];
};

const indexCache = new WeakMap<object, Index>();

function normalizeKey(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function buildIndex(catalog: ModelCatalogV2): Index {
    const cached = indexCache.get(catalog);
    if (cached) return cached;
    const generic = new Map<string, IndexedModel>();
    const platforms = new Map<string, Map<string, IndexedModel>>();
    const conflicts = new Map<Map<string, IndexedModel>, Set<string>>();
    const register = (scope: Map<string, IndexedModel>, key: string, entry: IndexedModel) => {
        if (!key) return;
        let blocked = conflicts.get(scope);
        const existing = scope.get(key);
        if (existing) {
            if (existing.model.id !== entry.model.id) {
                if (!blocked) {
                    blocked = new Set();
                    conflicts.set(scope, blocked);
                }
                blocked.add(key);
                scope.delete(key);
            }
            return;
        }
        if (blocked && blocked.has(key)) return;
        scope.set(key, entry);
    };
    for (const model of (catalog && catalog.models) || []) {
        if (!model || !model.id) continue;
        const platform = normalizeKey(model.platform);
        let scope = generic;
        if (platform) {
            let map = platforms.get(platform);
            if (!map) {
                map = new Map();
                platforms.set(platform, map);
            }
            scope = map;
        }
        register(scope, normalizeKey(model.id), {model, kind: 'id', matchedId: model.id});
        for (const alias of model.aliases || []) {
            register(scope, normalizeKey(alias), {model, kind: 'alias', matchedId: alias});
        }
    }
    const index: Index = {
        generic,
        platforms,
        platformNames: [...platforms.keys()].sort(),
    };
    indexCache.set(catalog, index);
    return index;
}

function controlOf(catalog: ModelCatalogV2, model: ModelCatalogV2['models'][number], protocol: string): CatalogProtocolControl | null {
    if (!protocol || !model.profile) return null;
    const profile: CatalogProfileV2 | undefined = catalog.profiles && catalog.profiles[model.profile];
    if (!profile) return null;
    if (protocol !== 'openai' && protocol !== 'responses' && protocol !== 'anthropic') return null;
    const block = profile[protocol];
    return (block as CatalogProtocolControl | undefined) || null;
}

export function createModelCatalogResolver(catalog: ModelCatalogV2): ModelCatalogResolver {
    const index = buildIndex(catalog);
    const resolver: ModelCatalogResolver = {
        revision: catalog.revision,
        resolve(query) {
            const requested = typeof query?.modelId === 'string' ? query.modelId.trim() : '';
            const requestedId = requested;
            const key = requested.toLowerCase();
            const protocol = normalizeKey(query?.protocol);
            const platform = normalizeKey(query?.platform);
            let hit: IndexedModel | undefined;
            let platformHit = false;
            if (key) {
                if (platform) {
                    const platformMap = index.platforms.get(platform);
                    if (platformMap) {
                        const candidate = platformMap.get(key);
                        if (candidate) {
                            hit = candidate;
                            platformHit = true;
                        }
                    }
                }
                if (!hit) hit = index.generic.get(key);
            }
            if (!hit) {
                return {
                    revision: catalog.revision,
                    hit: 'none',
                    canonicalId: null,
                    requestedId,
                    matchedId: null,
                    limits: null,
                    input: null,
                    label: null,
                    preview: false,
                    vendor: null,
                    platform: null,
                    profile: null,
                    protocol: protocol || null,
                    control: null,
                    platformHit: false,
                };
            }
            const model = hit.model;
            return {
                revision: catalog.revision,
                hit: hit.kind,
                canonicalId: model.id,
                requestedId,
                matchedId: hit.matchedId,
                limits: model.limits || null,
                input: model.input || null,
                label: model.label || null,
                preview: model.preview === true,
                vendor: model.vendor || null,
                platform: model.platform || null,
                profile: model.profile || null,
                protocol: protocol || null,
                control: controlOf(catalog, model, protocol),
                platformHit,
            };
        },
        listPlatforms() {
            return index.platformNames.slice();
        },
        hasPlatform(platform) {
            const key = normalizeKey(platform);
            return !!key && index.platforms.has(key);
        },
    };
    return resolver;
}

/** 便捷入口：按目录快照解析（内部按快照实例复用索引）。 */
export function resolveModelCatalogV2(catalog: ModelCatalogV2, query: CatalogResolveQuery): ModelCatalogResolution {
    return createModelCatalogResolver(catalog).resolve(query);
}
