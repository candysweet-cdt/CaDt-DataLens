// permissions.ts：AI 权限 / 端侧分类器 / 轮次审阅策略的共享纯函数（下沉到 core）。
// 主 AI 域与独立设置候选共用同一份归一化口径；不 import 业务域、不读写文件。
const AI_SCOPE_VALUES = ['read', 'edit', 'auto', 'full'];

export const LOCAL_CLASSIFIER_THRESHOLDS_KEYS = ['loose', 'standard', 'strict'] as const;
export type LocalClassifierStrictness = 'loose' | 'standard' | 'strict';

export function normalizeLocalClassifierStrictness(raw: unknown): LocalClassifierStrictness {
    const value = String(raw == null ? '' : raw).trim();
    return (LOCAL_CLASSIFIER_THRESHOLDS_KEYS as readonly string[]).includes(value)
        ? value as LocalClassifierStrictness
        : 'standard';
}

export function normalizeDefaultScope(raw: unknown): string {
    const value = String(raw == null ? '' : raw).trim();
    return AI_SCOPE_VALUES.includes(value) ? value : 'auto';
}

export function resolveStoredDefaultScope(raw: unknown, explicit: boolean | null | undefined): string {
    const value = String(raw == null ? '' : raw).trim();
    if (explicit !== true && value === 'read') return normalizeDefaultScope('');
    return normalizeDefaultScope(value);
}

export type ReviewPolicy = { capture: boolean; history: boolean; maxTurns: number; days: number };

export function normalizeTurnReviewPolicy(raw: unknown): ReviewPolicy {
    const rec = raw && typeof raw === 'object' ? raw as Partial<ReviewPolicy> : {};
    const history = rec.history === true;
    const quota = (v: unknown, lo: number, hi: number, fallback: number) =>
        typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.floor(v))) : fallback;
    return {
        // 轮次改动审阅默认开启（作者 2026-12-23）：缺省 / 旧配置都按开处理，只有显式关闭才停采集
        capture: rec.capture !== false,
        history,
        maxTurns: quota(rec.maxTurns, 1, 500, 100),
        days: quota(rec.days, 1, 365, history ? 30 : 7),
    };
}
