// shared.ts：AI 设置页与主组合根共用的最小常量 / 纯规则（core 域唯一来源）。
//
// 只收「页面读写白名单字段」必需的取值：偏好上限与校验、短 id 生成。
// ai/core/ai-constants.ts 转出这些名字，既有 AI 域 import 面不变；本文件不 import 任何业务域。
import {newId} from '../id.ts';

export const AI_FAILURE_NOTICE_COOLDOWN_MS = 30000;
export const AI_PREF_LIMIT = 100;
export const AI_PREF_TEXT_LIMIT = 500;

export type AIPreferenceItem = {
    id: string;
    text: string;
    source: 'ai' | 'user';
    createdAt: number;
    updatedAt: number;
};

/** 带前缀的短 id（形状固定 5 位随机后缀，落盘数据里已有大量历史值，别改位数）。 */
export function aiNowId(prefix: string): string {
    return newId(prefix, {suffixLength: 5});
}

/**
 * 用户偏好清单的归一化（从 ai-config-normalize 抽出的单一实现）。
 * 只读 preferences 字段：去空、截断、去重 id、限条数；不碰 profiles / 密钥。
 */
export function normalizePreferenceList(
    raw: unknown,
    runtime: {now?: () => number; id?: (prefix: string) => string} = {},
): AIPreferenceItem[] {
    const now = runtime.now || (() => Date.now());
    const makeId = runtime.id || aiNowId;
    const out: AIPreferenceItem[] = [];
    if (!Array.isArray(raw)) return out;
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const src = item as Record<string, unknown>;
        const text = String(src.text == null ? '' : src.text).trim().slice(0, AI_PREF_TEXT_LIMIT);
        if (!text) continue;
        let id = String(src.id == null ? '' : src.id).trim().slice(0, 64) || makeId('pref-');
        while (seen.has(id)) id = makeId('pref-');
        seen.add(id);
        const createdAt = Number(src.createdAt) || now();
        out.push({
            id,
            text,
            source: src.source === 'ai' ? 'ai' : 'user',
            createdAt,
            updatedAt: Number(src.updatedAt) || Number(src.createdAt) || now(),
        });
        if (out.length >= AI_PREF_LIMIT) break;
    }
    return out;
}
