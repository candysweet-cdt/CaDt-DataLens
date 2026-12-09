// core/ui/activity-bar-order.ts：活动栏图标的自定义顺序（纯逻辑，无 DOM、无宿主闭包）。
// 顺序真源 = settings.activityBarTop / settings.activityBarBottom：
//   · 元素是图标 id（ab-files 等），或哨兵 SEP（分隔线位置）；
//   · 底部区（bottom）只有 id，没有分隔线。
// 分隔线规则（用户裁定）：「最底下永远有一条；把图标拖到这条线下面，就在它下面再生成一条」。
// 等价于「每段末尾一条线」——所以归一化时末尾强制补 SEP、相邻 SEP 合并、开头不画线。
// 只存 id 不存 DOM 索引：按钮集合会随插件 / 条件显隐变化（ab-maven、ab-debug），
// 归一化按内置表补齐缺失项、丢弃未知项，旧配置不会因为新增一个按钮就变乱。

/** 分隔线在顺序数组里的哨兵值。 */
export const ACTIVITY_BAR_SEP = 'sep';

/** 两个分区的内置顺序（与 index.html 的两个 .ab-group 一致；top 默认末尾一条分隔线）。 */
export const ACTIVITY_BAR_DEFAULTS = {
    top: ['ab-files', 'ab-git', 'ab-structure', 'ab-app-pages', 'ab-database', 'ab-maven', 'ab-memo', 'ab-ai', 'ab-chats', 'ab-more'],
    bottom: ['ab-debug', 'ab-terminal', 'ab-git-graph', 'ab-settings', 'ab-about'],
} as const;

export type ActivityBarGroupKind = keyof typeof ACTIVITY_BAR_DEFAULTS;

/** 该分区是否支持分隔线（只有顶部区支持；底部区已经贴底，不需要分组线）。 */
export function activityBarAcceptsSep(kind: ActivityBarGroupKind): boolean {
    return kind === 'top';
}

/**
 * 归一化用户保存的顺序。
 * - 丢弃未知 id 与重复 id；补回缺失图标（插在末尾分隔线之前，即最后一组末尾）。
 * - SEP：仅 top 区接受；相邻 SEP 合并成一个；开头 SEP 去掉（第一组之前没有分界意义）；
 *   末尾一律补一条（「最底下永远有一条」）。
 * 传入非数组 / 空数组都退回内置顺序 + 末尾一条分隔线。
 */
export function normalizeActivityBarOrder(kind: ActivityBarGroupKind, order: unknown): string[] {
    const def: readonly string[] = ACTIVITY_BAR_DEFAULTS[kind] || [];
    const allowSep = activityBarAcceptsSep(kind);
    const seen = new Set<string>();
    const out: string[] = [];
    if (Array.isArray(order)) {
        for (const raw of order) {
            const token = String(raw || '');
            if (token === ACTIVITY_BAR_SEP) {
                if (!allowSep) continue;
                if (!out.length) continue; // 开头不画线
                if (out[out.length - 1] === ACTIVITY_BAR_SEP) continue; // 相邻合并成一个
                out.push(ACTIVITY_BAR_SEP);
                continue;
            }
            if (!def.includes(token) || seen.has(token)) continue;
            seen.add(token);
            out.push(token);
        }
    }
    // 补缺失图标：末尾是分隔线时插在它前面（新按钮进最后一组，不凭空开新组）
    const missing = def.filter((id) => !seen.has(id));
    if (missing.length) {
        if (out[out.length - 1] === ACTIVITY_BAR_SEP) out.splice(out.length - 1, 0, ...missing);
        else out.push(...missing);
    }
    if (allowSep && out[out.length - 1] !== ACTIVITY_BAR_SEP) out.push(ACTIVITY_BAR_SEP);
    return out;
}

/** 顺序里的图标数量（分隔线不计）。 */
export function activityBarIconCount(order: readonly string[]): number {
    return order.filter((token) => token !== ACTIVITY_BAR_SEP).length;
}

/** 是否还是内置顺序（用来判断配置里有没有用户自定义；分隔线位置不计入比较）。 */
export function isDefaultActivityBarOrder(kind: ActivityBarGroupKind, order: unknown): boolean {
    const def = ACTIVITY_BAR_DEFAULTS[kind] || [];
    const next = normalizeActivityBarOrder(kind, order).filter((token) => token !== ACTIVITY_BAR_SEP);
    return def.length === next.length && def.every((id, index) => id === next[index]);
}
