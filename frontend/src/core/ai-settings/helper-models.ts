// @ts-check
// helper-models.ts：辅助任务模型（统一模型 / 按任务逐个配置）的共享纯逻辑。
// 放在 core/ai-settings：主 AI 面板与独立设置页（page-fields）共用，不 import ai/ 或 DOM。
//
// 配置口径：
// - helperModel：统一辅助模型（'账号id|模型id'，'' = 跟随当前会话模型）。
// - helperPerTask：关（默认）时仅标题和输入建议用 helperModel；开时各任务读 helperTaskModels[kind]。
// - helperTaskModels：固定三键（title 生成标题 / summary 会话摘要 / suggest 输入建议），'' = 跟随当前会话模型。

export const AUX_TASK_KINDS = ['title', 'summary', 'suggest'] as const;
export type AuxTaskKind = typeof AUX_TASK_KINDS[number];
export type HelperTaskModels = {title: string; summary: string; suggest: string};

export function isAuxTaskKind(kind: unknown): kind is AuxTaskKind {
    return kind === 'title' || kind === 'summary' || kind === 'suggest';
}

/** 归一为固定三键新对象（非字符串 / 脏值归空串），不修改入参。 */
export function normalizeHelperTaskModels(raw: unknown): HelperTaskModels {
    const src = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const pick = (key: AuxTaskKind) => typeof src[key] === 'string' ? String(src[key]).trim() : '';
    return {title: pick('title'), summary: pick('summary'), suggest: pick('suggest')};
}

/** 打开「逐个配置」时沿用统一模式的路由，摘要继续跟随会话模型。 */
export function inheritHelperTaskModels(helperModel: unknown): HelperTaskModels {
    const ref = typeof helperModel === 'string' ? helperModel.trim() : '';
    return {title: ref, summary: '', suggest: ref};
}

/** 摘要只有在逐个配置中单独指定时才使用辅助模型。 */
export function helperModelRefFor(config: any, kind: string): string {
    if (isAuxTaskKind(kind) && config?.helperPerTask === true) {
        return normalizeHelperTaskModels(config.helperTaskModels)[kind];
    }
    if (kind === 'summary') return '';
    return typeof config?.helperModel === 'string' ? config.helperModel.trim() : '';
}
