// 模型选择器的纯逻辑与本地偏好存取：收藏 / 最近使用键列表、思考滑块档位映射、
// 行内思考徽标过滤（默认「自动」不外显）与分组头单行额度模型（进度条 vs 余额文案）。
// 不放 DOM 代码，方便在 Node 测试里直接跑；存储键一律从 core/storage-keys.ts 取。

import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {AI_MODEL_FAVORITES_KEY, AI_MODEL_RECENT_KEY} from '../../core/storage-keys.ts';
import {formatUsageCompactText, usageErrorLabel, usageTightSummary} from '../usage/ai-usage-quota.ts';

export const FAVORITE_LIMIT = 200;
export const RECENT_LIMIT = 12;

export type EffortStop = {value: string; label: string};

export type EffortBarModel = {
    /** 去掉 auto 哨兵后的可用强度档位（顺序即由低到高 / 配置表顺序）。 */
    stops: EffortStop[];
    /** 该模型是否存在「自动 / 不设」哨兵档。 */
    canAuto: boolean;
    /** 自动选项文案（通常为「自动」，OpenAI 预设为「不设」）。 */
    autoLabel: string;
    /** 当前是否处于自动档。 */
    isAuto: boolean;
    /** 滑块当前停住的档位下标（自动态落在记住的上次档位或中间档）。 */
    index: number;
    /** 重置按钮与缺省记忆使用的手动默认档（中间档）。 */
    defaultIndex: number;
    /** 当前展示的档位文案（自动 / 不设 / 档位中文名 / 不可用提示）。 */
    currentLabel: string;
    /** 选中不再支持的旧档位（本次自动，但不改持久值）。 */
    unavailable?: boolean;
};

export type QuotaMeterModel =
    | {kind: 'percent'; label: string; value: string; pct: number; tone: string; tip: string}
    | {kind: 'balance'; label: string; value: string; tone: string; tip: string}
    | {kind: 'text'; label: string; value: string; tone: string; tip: string}
    | {kind: 'error'; label: string; value: string; tone: string; tip: string};

/** 收藏与最近使用共用的复合键：`accountId|entryId`（与行内展开键同口径）。 */
export function modelRefKey(accountId: unknown, entryId: unknown): string {
    return String(accountId || '') + '|' + String(entryId || '');
}

/** 把持久化读回的值归一成去重、非空的字符串键数组，最多保留 max 条。 */
export function normalizeModelKeys(raw: unknown, max: number = FAVORITE_LIMIT): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string' || !item || item === '|') continue;
        if (out.includes(item)) continue;
        out.push(item);
        if (out.length >= max) break;
    }
    return out;
}

/** 切换一个收藏键：已存在则移除、不存在则插到最前，返回新数组（不改入参）。 */
export function toggleFavoriteKey(list: readonly string[], key: string, max: number = FAVORITE_LIMIT): string[] {
    if (!key || key === '|') return normalizeModelKeys(list, max);
    const base = normalizeModelKeys(list, max);
    if (base.includes(key)) return base.filter((item) => item !== key);
    return [key, ...base].slice(0, max);
}

/** 记录一次模型选用：提到最前并去重、截断到 max 条。 */
export function pushRecentKey(list: readonly string[], key: string, max: number = RECENT_LIMIT): string[] {
    if (!key || key === '|') return normalizeModelKeys(list, max);
    return [key, ...normalizeModelKeys(list, max).filter((item) => item !== key)].slice(0, max);
}

export function loadFavoriteKeys(): string[] {
    return normalizeModelKeys(kvGetJson(AI_MODEL_FAVORITES_KEY, []));
}

export function saveFavoriteKeys(keys: readonly string[]): void {
    kvSetJson(AI_MODEL_FAVORITES_KEY, normalizeModelKeys(keys));
}

export function loadRecentKeys(): string[] {
    return normalizeModelKeys(kvGetJson(AI_MODEL_RECENT_KEY, []), RECENT_LIMIT);
}

export function recordRecentKey(key: string): void {
    kvSetJson(AI_MODEL_RECENT_KEY, pushRecentKey(loadRecentKeys(), key));
}

/**
 * 底部思考强度控件模型：
 * - 滑块只排真实存在的强度档位（info.options 去掉 'auto' 后天然由低到高），模式由「自动 / 手动」分段控件切换；
 * - 方言开关（关/开）或 Anthropic 等本身无 auto 的模型不出模式分段控件；
 * - 自动态下参考位置停在 lastIndex（非法或缺省时取中间档）。
 */
export function effortBarModel(
    info: {value: string; label: string; unavailable?: boolean; options?: ReadonlyArray<readonly [string, string] | string[]>},
    lastIndex?: number,
): EffortBarModel {
    const rawOptions = info ? info.options : undefined;
    const options: ReadonlyArray<readonly [string, string] | string[]> = Array.isArray(rawOptions) ? rawOptions : [];
    const stops: EffortStop[] = [];
    let canAuto = false;
    let autoLabel = '自动';
    for (const pair of options) {
        if (!Array.isArray(pair)) continue;
        const value = String(pair[0] == null ? '' : pair[0]);
        const label = String(pair[1] == null ? value : pair[1]);
        if (value === 'auto') {
            canAuto = true;
            autoLabel = label || '自动';
            continue;
        }
        if (!value || stops.some((s) => s.value === value)) continue;
        stops.push({value, label});
    }
    const unavailable = info.unavailable === true && !!info.label;
    const isAuto = canAuto && info.value === 'auto';
    const matched = stops.findIndex((s) => s.value === info.value);
    const span = Math.max(0, stops.length - 1);
    const defaultIndex = Math.floor(span / 2);
    const remembered = Number(lastIndex);
    const fallback = Number.isFinite(remembered) && remembered >= 0
        ? Math.min(span, Math.round(remembered))
        : defaultIndex;
    const index = stops.length ? (matched >= 0 ? matched : fallback) : 0;
    const currentLabel = unavailable
        ? info.label
        : (isAuto ? autoLabel : (info.label || autoLabel));
    return {
        stops,
        canAuto,
        autoLabel,
        isAuto,
        index,
        defaultIndex,
        currentLabel,
        ...(unavailable ? {unavailable: true} : {}),
    };
}

/** 连续滑杆位置 → 松手后吸附的最近档位下标（越界与非数值安全钳制）。 */
export function nearestEffortIndex(position: number, stopCount: number): number {
    const count = Math.max(0, Math.floor(Number(stopCount) || 0));
    if (!count) return 0;
    const n = Number(position);
    if (!Number.isFinite(n)) return 0;
    return Math.min(count - 1, Math.max(0, Math.round(n)));
}

/** 档位值（允许小数表示拖动中的连续位置）→ 轨道上的 0..1 比例；单档居中。 */
export function effortPositionRatio(position: number, stopCount: number): number {
    const count = Math.max(0, Math.floor(Number(stopCount) || 0));
    if (count <= 1) return count === 1 ? 0.5 : 0;
    const n = Number(position);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n / (count - 1)));
}

/** 模型行右侧思考徽标：默认「自动 / 不设」（value === 'auto'）一律不外显，只留非自动覆盖项；
 *  选中不再支持的旧档位（unavailable）例外——展示「当前不可用，本次自动」提示（不改持久值）。 */
export function rowEffortBadge(info: {value: string; label: string; tone?: string; unavailable?: boolean} | null | undefined): {label: string; tone: string} | null {
    if (!info || !info.value || !info.label) return null;
    if (info.unavailable === true) return {label: info.label, tone: info.tone || 'auto'};
    if (info.value === 'auto') return null;
    return {label: info.label, tone: info.tone || 'auto'};
}

/** 分组头右侧的单行额度：百分比窗口带横向进度条，币种余额只给文字不硬画条。 */
export function quotaMeterModel(snapshot: any): QuotaMeterModel | null {
    if (!snapshot || (snapshot.state !== 'error' && !(snapshot.items || []).length)) return null;
    if (snapshot.state === 'error') {
        const text = usageErrorLabel(snapshot.error);
        return {kind: 'error', label: '', value: text, tone: 'danger', tip: String(snapshot.error || text)};
    }
    const full = formatUsageCompactText(snapshot);
    const tight = usageTightSummary(snapshot);
    if (!tight) return null;
    const label = String(tight.label || '').trim();
    const value = String(tight.value || '');
    const tone = String(tight.tone || '');
    const tip = full || (label ? label + ' ' + value : value);
    if (value.endsWith('%')) {
        const raw = parseFloat(value);
        const pct = Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
        return {kind: 'percent', label, value, pct, tone: tone || 'normal', tip};
    }
    // 剩余型窗口的数值也可能是金额（如 tokens 池），只有货币符号（¥/$）才归「余额」前缀，其余按原标签文案展示
    if (!label && (/^[¥$]/.test(value))) {
        return {kind: 'balance', label: '余额', value, tone: '', tip};
    }
    return {kind: 'text', label, value, tone, tip};
}
