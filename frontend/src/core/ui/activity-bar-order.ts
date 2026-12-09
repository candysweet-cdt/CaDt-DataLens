// core/ui/activity-bar-order.ts：活动栏图标的自定义顺序（纯逻辑，无 DOM、无宿主闭包）。
// 顺序真源 = settings.activityBarTop / settings.activityBarBottom（id 数组，空 = 内置顺序）。
// 为什么只存 id 不存 DOM 索引：按钮集合会随插件 / 条件显隐变化（ab-maven、ab-debug），
// 归一化时按内置表补齐缺失项、丢弃未知项，旧配置不会因为新增一个按钮就变乱。
// 与 core/ui/drag-reorder.ts 同域：一个管顺序数据，一个管拖拽交互。

/** 两个分区的内置顺序（与 index.html 的 .ab-group.ab-top / .ab-group.ab-bottom 一致）。 */
export const ACTIVITY_BAR_DEFAULTS = {
    top: ['ab-files', 'ab-git', 'ab-structure', 'ab-app-pages', 'ab-database', 'ab-maven', 'ab-memo', 'ab-ai', 'ab-chats', 'ab-more'],
    bottom: ['ab-debug', 'ab-terminal', 'ab-git-graph', 'ab-settings', 'ab-about'],
} as const;

export type ActivityBarGroupKind = keyof typeof ACTIVITY_BAR_DEFAULTS;

/**
 * 归一化用户保存的顺序：只保留内置表里有的 id、去重、缺失项按内置顺序补在末尾。
 * 传入非数组 / 空数组都退回内置顺序。
 */
export function normalizeActivityBarOrder(kind: ActivityBarGroupKind, order: unknown): string[] {
    const def: readonly string[] = ACTIVITY_BAR_DEFAULTS[kind] || [];
    const seen = new Set<string>();
    const out: string[] = [];
    if (Array.isArray(order)) {
        for (const raw of order) {
            const id = String(raw || '');
            if (!def.includes(id) || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
        }
    }
    for (const id of def) if (!seen.has(id)) out.push(id);
    return out;
}

/** 是否还是内置顺序（用来判断配置里有没有用户自定义）。 */
export function isDefaultActivityBarOrder(kind: ActivityBarGroupKind, order: unknown): boolean {
    const def = ACTIVITY_BAR_DEFAULTS[kind] || [];
    const next = normalizeActivityBarOrder(kind, order);
    return def.length === next.length && def.every((id, index) => id === next[index]);
}
