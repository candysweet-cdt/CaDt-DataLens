// ai-session-hydration.ts：已水合会话的 LRU 淘汰挑选（纯逻辑，不持有状态）。
// 背景：session.messages 一旦水合就永久驻留——点开过 / 被后台唤醒过 / 子代理或编排会话
// 跑过的会话正文全留在内存里，磁盘 638 MB 的数据能驻留成 3 GB JS 对象（WebView2 renderer）。
// 这里只回答「该淘汰哪几个」：受保护集合（当前查看 / 流式 / 审批 / 支线宿主 / 后台作业…）
// 由宿主收集后传入，本模块不碰任何闭包状态。
// 取舍：候选不够时宁可不淘汰（内存停在当前水位），也绝不为了凑数去动受保护会话。

// 正文派生的 meta 键：会话回退成 stub 时这些值必须来自「清空正文前的现算」，不能被
// 磁盘 meta 覆盖。ai-session-merge 的 mergeLoadedSessions 也用同一份清单（单一来源）。
export const BODY_DERIVED_KEYS = new Set(['v', 'messageCount', 'archivedCount', 'turnTs', 'endTs']);

export type EvictableInput = {
    // 全量会话表（含占位）
    sessions: Array<Record<string, any>>;
    // 允许保留的已水合会话上限
    max: number;
    // 不可淘汰的会话 id（当前查看 / 流式 / 审批 / 支线宿主 / 后台作业…）
    protectedIds: Set<string>;
    // 最近访问时间（毫秒时间戳，缺失按 0 处理）
    accessOf: (id: string) => number;
    // 回退安全闸（store.canStub：写盘在途 / 读取失败 / 未落盘等一律 false）
    canEvict: (session: Record<string, any>) => boolean;
};

/**
 * 挑出本轮该回退成占位的会话（最久未访问优先）。
 * sessions 全量会话表
 * input.max 已水合上限
 * input.protectedIds 不可淘汰 id 集合
 * input.accessOf 最近访问时间查询
 * input.canEvict 回退安全闸
 * 需要回退的会话数组（可能少于「超额条数」，表示候选不足）
 */
export function pickEvictable(input: EvictableInput): Array<Record<string, any>> {
    const sessions = Array.isArray(input.sessions) ? input.sessions : [];
    const max = Math.max(0, Number(input.max) || 0);
    const protectedIds = input.protectedIds instanceof Set ? input.protectedIds : new Set<string>();
    const accessOf = typeof input.accessOf === 'function' ? input.accessOf : () => 0;
    const canEvict = typeof input.canEvict === 'function' ? input.canEvict : () => false;

    const hydrated = sessions.filter((session) => session && session.id && !session._stub);
    if (hydrated.length <= max) return [];

    const candidates = hydrated.filter((session) => {
        if (protectedIds.has(String(session.id))) return false;
        return canEvict(session) === true;
    });
    if (!candidates.length) return [];

    // 最冷在前：没有访问记录时回落 updatedAt，再退回 0（老会话先走）。
    const rank = (session: Record<string, any>) => {
        const touched = Number(accessOf(String(session.id))) || 0;
        if (touched > 0) return touched;
        return Number(session.updatedAt) || 0;
    };
    candidates.sort((a, b) => rank(a) - rank(b));

    // 超额条数按「已水合总数 - 上限」算；受保护会话占掉的名额不转嫁给候选（候选不足就不淘汰）。
    const overflow = hydrated.length - max;
    return candidates.slice(0, Math.min(overflow, candidates.length));
}
