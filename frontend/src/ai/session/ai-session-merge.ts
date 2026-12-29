// ai-session-merge.js：磁盘全量重读结果与内存会话的合并（纯函数）。
//
// 背景：打开面板 / 别的窗口写过东西时，面板会走「loadMetas → flush → loadAll → 整份替换
// sessions」这条重读链。loadAll 要整份重放所有会话正文（会话多时秒级），这段窗口里用户
// 对**任何**会话做的元数据改动（改名 / 置顶 / 归档 / 分组 / 未读 / 待办）只会写内存与
// 磁盘队列，等 next 到达时被磁盘版本整份覆盖——「刚置顶的又没了」。
//
// 判定依据是 store 在 writeMetaIfChanged 里打的 `_metaWrittenAt`（本窗口真正写 meta 的
// 时刻）：只有「本轮读盘开始之后」被本窗口写过的会话才保留内存 meta；更早的写入在
// flush 之后已经在磁盘上了，用磁盘版本结果相同。
//
// 只搬 meta 字段：正文相关（messageCount / archivedCount / turnTs / endTs，以及
// messages / archived / _mids / _fps / _logStat 等）一律以磁盘版本为准，避免把落后的
// 内存正文当成新版写回去。

import {BODY_DERIVED_KEYS} from './ai-session-hydration.ts';
import {sessionMetaMatches} from '../panel/pure-imports.ts';
import {normalizeAdvisorModelRef} from '../core/ai-advisor-model.ts';
import {normalizeSessionTags} from './ai-session-tags.ts';

export function hasPendingAdvisorMeta(session: Record<string, any>): boolean {
    return typeof session.advisorModelRef === 'string' &&
        normalizeAdvisorModelRef(session.advisorModelRef) !== normalizeAdvisorModelRef(session._metaDisk?.advisorModelRef);
}

function keepAdvisorMeta(session: Record<string, any>, readStartedAt: number) {
    return hasPendingAdvisorMeta(session) || Number(session._advisorWrittenAt) >= readStartedAt && !!session._advisorWrittenAt;
}

// 回退成占位（stub）后不该被磁盘 meta 覆盖的会话内部键：它们描述「已经水合的正文」，
// 而 overlayHydrated 的语义正是「保留内存正文、只同步 meta」。
const STUB_INTERNAL_KEYS = new Set([
    '_stub', '_metaDisk', '_metaSig', '_msgCount', '_archivedCount', '_turnTs', '_endTs',
    // 正文本身：stub 上是空数组，覆盖过来等于把已水合会话的正文抹平（测试抓到的真实回归）。
    'messages', 'archived',
]);

/**
 * 用「本轮读盘开始之后被本窗口写过的会话」的内存 meta 覆盖磁盘结果。
 * memory 当前内存里的 sessions
 * next loadAll 读回来的会话（会被就地修改并返回）
 * [opts]
 *   metaOf：把会话对象转成 meta.json 形态（传 buildSessionMeta）
 * next
 */
export function mergeLoadedSessions(memory: Array<Record<string, any>> | null, next: Array<Record<string, any>>, opts: { readStartedAt?: number; metaOf?: (session: Record<string, any>) => Record<string, any>; } = {}): Array<object> {
    if (!Array.isArray(next)) return Array.isArray(next) ? next : [];
    const metaOf = typeof opts.metaOf === 'function' ? opts.metaOf : null;
    if (!metaOf) return next;
    const readStartedAt = Number(opts.readStartedAt) || 0;
    const memoryById = new Map();
    for (const session of Array.isArray(memory) ? memory : []) {
        if (session && session.id) memoryById.set(session.id, session);
    }
    for (const disk of next) {
        if (!disk || !disk.id) continue;
        const live = memoryById.get(disk.id);
        if (!live) continue;
        if (keepAdvisorMeta(live, readStartedAt)) disk.advisorModelRef = normalizeAdvisorModelRef(live.advisorModelRef);
        if (!(Number(live._metaWrittenAt) > readStartedAt)) continue;
        const meta = metaOf(live);
        if (!meta || typeof meta !== 'object') continue;
        for (const key of Object.keys(meta)) {
            if (key === 'advisorModelRef' || BODY_DERIVED_KEYS.has(key)) continue;
            disk[key] = meta[key];
        }
        // 空 tags 不落 meta 键：内存本轮清空标签时也要同步成 []，不能让 disk.tags 旧数组留下
        disk.tags = normalizeSessionTags(meta.tags);
        // meta 中的 ask 是降级标志，合并到已解码的会话时保留运行态模式。
        if (live.sideChatMode !== undefined) disk.sideChatMode = live.sideChatMode;
    }
    return next;
}

/**
 * 把磁盘 stub 列表与内存会话对齐：**已水合的会话保留内存对象（正文不动）**，
 * 只把磁盘 meta 同步进来；内存里是占位或没有的，直接用磁盘 stub。
 *
 * 为什么需要它：`reloadStoredAIState` 原本 `loadAll` 把 550 个会话正文全读进内存
 * （638 MB 磁盘 → 约 3 GB JS 对象，WebView2 renderer 吃满）。改成「只读 meta + 本函数
 * 对齐」后，打开面板不会再把所有正文水合；正文同步仍由 handleResourceChange →
 * reloadSession 单会话负责，语义不变。
 *
 * memory 当前内存里的 sessions
 * stubs 磁盘 meta 合成出的占位会话（sessionStore.toStubs 的产物）
 * [opts]
 *   readStartedAt：本轮读盘起点（这段时间内本窗口写过的 meta 保留内存版本）
 * 对齐后的新列表（顺序以 stubs 为准）
 */
/**
 * 判断磁盘 meta 列表与内存表是否已经分叉（决定要不要走全量读 + 合并的重路）。
 * B32 自 ai-panel.js 迁出：内存里正文可能领先磁盘，那不算「变了」。
 */
export function metasDiffer(metas: Array<any>, sessions: Array<any>): boolean {
    const diskIds = new Set<string>();
    for (const meta of metas || []) {
        diskIds.add(meta.id);
        const session = sessions.find((item) => item.id === meta.id);
        // 两边都有：只看列表看得见的字段（内存里正文可能领先磁盘，那不是「变了」）
        if (session && !sessionMetaMatches(meta, session)) return true;
        if (session && normalizeAdvisorModelRef(meta.advisorModelRef) !== normalizeAdvisorModelRef(session.advisorModelRef)) return true;
    }
    for (const session of sessions) {
        if (diskIds.has(session.id)) continue;
        // 磁盘上没有：还没落过盘的新会话不算差异；其余说明别处删了它，得重读
        if (!session._unsaved) return true;
    }
    return false;
}

export function overlayHydrated(memory: Array<Record<string, any>> | null, stubs: Array<Record<string, any>>, opts: { readStartedAt?: number } = {}): Array<Record<string, any>> {
    const next = Array.isArray(stubs) ? stubs : [];
    const memoryById = new Map<string, Record<string, any>>();
    for (const session of Array.isArray(memory) ? memory : []) {
        if (session && session.id) memoryById.set(session.id, session);
    }
    const readStartedAt = Number(opts.readStartedAt) || 0;
    return next.map((disk) => {
        if (!disk || !disk.id) return disk;
        const live = memoryById.get(disk.id);
        // 内存里没有 / 内存里也是占位：直接用磁盘版本（首次加载的常见路径）。
        if (!live || live._stub) return disk;
        // 已水合：保留内存对象（正文与索引都在），只把磁盘 meta 字段搬进来。
        // 正文派生键跳过——它们的真值取自内存正文，不能被磁盘 meta 的旧值覆盖。
        const keepMemoryMeta = Number(live._metaWrittenAt) > readStartedAt;
        if (!keepAdvisorMeta(live, readStartedAt)) live.advisorModelRef = normalizeAdvisorModelRef(disk.advisorModelRef);
        for (const key of Object.keys(disk)) {
            if (key === 'advisorModelRef' || STUB_INTERNAL_KEYS.has(key) || BODY_DERIVED_KEYS.has(key)) continue;
            if (keepMemoryMeta) continue;
            live[key] = disk[key];
        }
        // 磁盘基线永远跟磁盘走：下一次 writeMetaIfChanged / preserveSuspiciousMeta 用它做旧值。
        live._metaDisk = disk._metaDisk;
        // meta 签名同理：它描述「磁盘上那份 meta」，与内存正文领先无关。
        live._metaSig = disk._metaSig;
        return live;
    });
}
