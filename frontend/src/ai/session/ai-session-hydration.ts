// ai-session-hydration.ts：已水合会话的 LRU 淘汰挑选（纯逻辑，不持有状态）。
// 背景：session.messages 一旦水合就永久驻留——点开过 / 被后台唤醒过 / 子代理或编排会话
// 跑过的会话正文全留在内存里，磁盘 638 MB 的数据能驻留成 3 GB JS 对象（WebView2 renderer）。
// 这里只回答「该淘汰哪几个」：受保护集合（当前查看 / 流式 / 审批 / 支线宿主 / 后台作业…）
// 由宿主收集后传入，本模块不碰任何闭包状态。
// 取舍：候选不够时宁可不淘汰（内存停在当前水位），也绝不为了凑数去动受保护会话。

// 正文派生的 meta 键：会话回退成 stub 时这些值必须来自「清空正文前的现算」，不能被
// 磁盘 meta 覆盖。ai-session-merge 的 mergeLoadedSessions 也用同一份清单（单一来源）。
export const BODY_DERIVED_KEYS = new Set(['v', 'messageCount', 'archivedCount', 'turnTs', 'endTs']);

// 每窗口正文软预算。磁盘日志含截断前事件，不能用文件大小代替驻留量。
// 只读长度，不复制正文、不 stringify。按 UTF-16 估文本，Base64 按单字节计，
// 每条另估消息对象、索引、指纹等开销；未读媒体与独立的侧车页缓存不重复计入。
const BODY_BUDGET = 96 * 1024 * 1024;

function retainedMessageBytes(message: any): number {
    if (!message) return 0;
    let bytes = 512;
    for (const text of [message.content, message.reasoning, message.arguments, message.error]) {
        if (typeof text === 'string') bytes += text.length * 2;
    }
    if (Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) bytes += 2 * (call?.arguments?.length || 0);
    }
    if (Array.isArray(message.attachments)) {
        for (const item of message.attachments) bytes += 2 * (item?.content?.length || 0);
    }
    for (const media of [message.images, message.videos]) {
        if (Array.isArray(media)) for (const item of media) bytes += item?.data?.length || 0;
    }
    return bytes;
}

function sessionBodyBytes(session: Record<string, any>): number {
    let bytes = 0;
    for (const list of [session.messages, session.archived]) {
        if (Array.isArray(list)) for (const message of list) bytes += retainedMessageBytes(message);
    }
    return bytes;
}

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
    const weights = new Map<Record<string, any>, number>();
    let bytes = 0;
    for (const session of hydrated) {
        const weight = sessionBodyBytes(session);
        weights.set(session, weight);
        bytes += weight;
    }
    if (hydrated.length <= max && bytes <= BODY_BUDGET) return [];
    const candidates = hydrated.filter(session => !protectedIds.has(String(session.id)));

    // 最冷在前：没有访问记录时回落 updatedAt，再退回 0（老会话先走）。
    const rank = (session: Record<string, any>) => {
        const touched = Number(accessOf(String(session.id))) || 0;
        if (touched > 0) return touched;
        return Number(session.updatedAt) || 0;
    };
    candidates.sort((a, b) => rank(a) - rank(b));

    // 按需核验落盘状态，达到预算后无需再查后续会话的消息指纹。
    const victims: Record<string, any>[] = [];
    for (const session of candidates) {
        if (hydrated.length - victims.length <= max && bytes <= BODY_BUDGET) break;
        if (canEvict(session) !== true) continue;
        bytes -= weights.get(session) ?? 0;
        victims.push(session);
    }
    return victims;
}
