// model-catalog-sync.ts：模型目录 v2 同步的纯决策（来源计划、来源键、候选与版本/字节口径）。
// 不做 I/O、不碰 DOM：主 store（model-catalog.ts）与测试共用同一套判定。
// 落 core/ai-settings 是因为独立设置窗（settings/runtime）与主 store（ai/core）都要用它
// 校验候选，core 是两者唯一允许共同依赖的层（§分层规则）。
// 口径（docs/finished-plans/model-catalog-v2.md §5）：
//   - sourceKey = 去首尾空白后的完整 URL 的 SHA-256（区分查询串，磁盘与日志不写原 URL）；
//   - 官方源以「内置 revision」为最低可用版本；同 revision 时必须与官方内置导出字节串一致
//     （摘要由构建期保存，见 model-catalog-v2-digest.ts）；
//   - 同来源当前生效快照：旧 revision 拒绝、同 revision 不同原文拒绝、同 revision 同内容视为成功；
//   - 自定义源单独计版本，不与内置序号比较，只与同一来源当前快照比较。

import {formatCatalogV2Status, MODEL_CATALOG_V2_READ_ENABLED, resolveCatalogSourcePlan} from './model-catalog-summary.ts';
import {parseModelCatalogV2Text} from './model-catalog-validator.ts';
import type {ModelCatalogV2} from './model-catalog-validator.ts';
import {CATALOG_V2_BUILTIN_EXPORT_SHA256, CATALOG_V2_BUILTIN_REVISION, sha256Hex} from './model-catalog-v2-digest.ts';

export {CATALOG_V2_BUILTIN_EXPORT_SHA256, CATALOG_V2_BUILTIN_REVISION, MODEL_CATALOG_V2_READ_ENABLED, formatCatalogV2Status, sha256Hex};

/** 候选原文上限（与 Go 侧 2 MiB 一致，按 UTF-8 字节计）。 */
export const CATALOG_V2_MAX_BYTES = 2 * 1024 * 1024;

export type CatalogSyncPlan = {
    format: 'v1' | 'v2';
    url: string;
    official: boolean;
    custom: boolean;
    sourceKey: string;
};

/** 来源键：去首尾空白后的完整 URL（含查询串）的 SHA-256 小写 hex。 */
export function catalogSourceKey(url: unknown): string {
    return sha256Hex(typeof url === 'string' ? url.trim() : '');
}

/** 当前设置 + 数据源 + v2 开关 → 生效的同步源计划（带 sourceKey）。 */
export function planCatalogSync(
    settings: {aiCatalogURL?: string; aiCatalogFormat?: string} | null | undefined,
    source: unknown,
    v2Enabled?: boolean,
): CatalogSyncPlan {
    const plan = resolveCatalogSourcePlan({
        url: settings?.aiCatalogURL,
        format: settings?.aiCatalogFormat,
        source: source === 'github' ? 'github' : 'gitee',
        // 显式布尔覆盖优先（测试 / 回退演练传 false），缺省跟随内部开关常量。
        v2Enabled: v2Enabled === undefined ? MODEL_CATALOG_V2_READ_ENABLED : v2Enabled === true,
    });
    return {...plan, sourceKey: catalogSourceKey(plan.url)};
}

export type CatalogV2RemoteRef = {revision: number; text: string};

export type CatalogV2CandidateInput = {
    text: string;
    /** 官方（默认 Gitee / GitHub 源）vs 自定义源。 */
    official: boolean;
    /** 当前同步源的来源键（票据/缓存返回的 sourceKey 必须与它一致）。 */
    sourceKey: string;
    /** Go 票据/缓存信封里带的 revision（有则必须与原文解析一致）。 */
    returnedRevision?: number;
    /** Go 票据返回的 sourceKey（有则必须与当前来源键一致）。 */
    returnedSourceKey?: string;
    /** 同一来源当前生效的远端快照（无则视为内置）。 */
    currentRemote?: CatalogV2RemoteRef | null;
    builtinRevision: number;
    builtinDigest: string;
};

export type CatalogV2CandidateResult =
    | {ok: true; catalog: ModelCatalogV2; revision: number; sourceKey: string}
    | {ok: false; error: string};

function firstValidationError(errors: readonly {path: string; reason: string; id?: string}[]): string {
    const first = errors[0];
    if (!first) return '未知校验错误';
    return (first.id ? first.id + ' ' : '') + (first.path || '$') + '：' + first.reason;
}

/** 校验 v2 候选原文 + 版本/字节口径；错误信息不含原文或 URL。 */
export function validateCatalogV2Candidate(input: CatalogV2CandidateInput): CatalogV2CandidateResult {
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text) return {ok: false, error: '返回内容为空'};
    // 粗判字符数避免对超限原文做整段解析/摘要；最终上限按 UTF-8 字节再确认一次。
    if (text.length > CATALOG_V2_MAX_BYTES * 3) return {ok: false, error: '目录超过 2 MiB 上限'};
    const parsed = parseModelCatalogV2Text(text);
    if (!parsed.ok) return {ok: false, error: '目录校验失败：' + firstValidationError(parsed.errors)};
    if (new TextEncoder().encode(text).length > CATALOG_V2_MAX_BYTES) return {ok: false, error: '目录超过 2 MiB 上限'};
    const catalog = parsed.catalog;
    const revision = catalog.revision;
    const expectedKey = String(input.sourceKey || '');
    if (typeof input.returnedSourceKey === 'string' && input.returnedSourceKey && input.returnedSourceKey !== expectedKey) {
        return {ok: false, error: '票据来源与当前同步源不一致'};
    }
    if (typeof input.returnedRevision === 'number' && input.returnedRevision !== revision) {
        return {ok: false, error: '票据 revision 与目录原文不一致'};
    }
    if (input.official) {
        if (revision < input.builtinRevision) {
            return {ok: false, error: '目录 revision 低于内置版本（' + revision + ' < ' + input.builtinRevision + '）'};
        }
        if (revision === input.builtinRevision && sha256Hex(text) !== input.builtinDigest) {
            return {ok: false, error: '与内置同 revision 的目录原文与官方导出字节不一致'};
        }
    }
    const current = input.currentRemote;
    if (current && typeof current.revision === 'number') {
        if (revision < current.revision) {
            return {ok: false, error: '目录 revision 回退（' + revision + ' < 当前 ' + current.revision + '）'};
        }
        if (revision === current.revision && text !== current.text) {
            return {ok: false, error: '相同 revision 的目录原文与当前生效内容不一致'};
        }
    }
    return {ok: true, catalog, revision, sourceKey: expectedKey};
}

/** Unix 秒 → 毫秒（已为毫秒则原样）；非法值返回 fallback。 */
export function toCatalogMs(at: unknown, fallback: number): number {
    const n = Number(at);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return n < 1e12 ? n * 1000 : n;
}

export type CatalogV2SyncBackend = {
    AIModelCatalogCachedV2?: (url: string) => unknown;
    AIModelCatalogFetchV2?: (url: string) => unknown;
    AIModelCatalogCommitV2?: (ticket: string) => unknown;
};

export type CatalogV2SyncOutcome = {
    revision: number;
    count: number;
    text: string;
    fetchedAt: number;
};

/**
 * 票据式 v2 同步的公共编排（独立设置窗与主 store 同一套候选校验口径）：
 * 读同源当前缓存作 currentRemote → FetchV2 拿票据 → validateCatalogV2Candidate 全量校验
 * （2MiB / 官方最低 revision + 导出字节摘要 / 当前快照 revision 与原文比对）→ 通过才 CommitV2 →
 * 提交后确认 revision 与文本与候选一致。任何一步失败都不提交、不写缓存。
 */
export async function syncCatalogV2WithValidation(
    backend: CatalogV2SyncBackend,
    plan: {url: string; official: boolean; sourceKey: string},
    options?: {builtinRevision?: number; builtinDigest?: string},
): Promise<CatalogV2SyncOutcome> {
    if (typeof backend.AIModelCatalogFetchV2 !== 'function' || typeof backend.AIModelCatalogCommitV2 !== 'function') {
        throw new Error('当前版本不支持同步模型配置表 v2');
    }
    let currentRemote: CatalogV2RemoteRef | null = null;
    if (typeof backend.AIModelCatalogCachedV2 === 'function') {
        try {
            const cached: any = await backend.AIModelCatalogCachedV2(plan.url);
            const text = typeof cached?.text === 'string' ? cached.text : '';
            const revision = Number(cached?.revision);
            if (text && Number.isFinite(revision) && revision >= 1) currentRemote = {revision, text};
        } catch {
            // 忽略原因：读不到当前缓存时按内置版本校验（候选本身仍须全量校验 + 官方摘要比对）
        }
    }
    const fetched: any = await backend.AIModelCatalogFetchV2(plan.url);
    const fetchedText = typeof fetched?.text === 'string' ? fetched.text : '';
    const checked = validateCatalogV2Candidate({
        text: fetchedText,
        official: plan.official === true,
        sourceKey: plan.sourceKey,
        returnedRevision: typeof fetched?.revision === 'number' ? fetched.revision : undefined,
        returnedSourceKey: typeof fetched?.sourceKey === 'string' ? fetched.sourceKey : undefined,
        currentRemote,
        builtinRevision: options?.builtinRevision ?? CATALOG_V2_BUILTIN_REVISION,
        builtinDigest: options?.builtinDigest ?? CATALOG_V2_BUILTIN_EXPORT_SHA256,
    });
    if (!checked.ok) throw new Error(checked.error);
    const committed: any = await backend.AIModelCatalogCommitV2(String(fetched?.ticket || ''));
    if (!committed || typeof committed.text !== 'string') throw new Error('提交缓存返回内容不合法');
    const committedRevision = Number(committed.revision);
    if (Number.isFinite(committedRevision) && committedRevision !== checked.revision) {
        throw new Error('提交结果 revision 与候选不一致');
    }
    if (committed.text !== fetchedText) throw new Error('提交结果内容与候选不一致');
    return {
        revision: checked.revision,
        count: checked.catalog.models.length,
        text: committed.text,
        fetchedAt: Number(committed.fetchedAt) || 0,
    };
}
