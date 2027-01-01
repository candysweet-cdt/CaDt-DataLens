// ai-session-persistence.ts：一个窗口内的会话持久化控制器（B35）。
//
// 为什么要有它：会话「读盘 / 写盘 / 失败回退 / 新旧数据迁移」这四件事原先散在
// `ai-panel.js` 的启动、打开、pagehide 和 `compose/session-factory.ts` 的旧存储长尾函数里，
// 且共用五个闭包变量（storageFallback / pendingPersist / lastDiskLoadAt /
// sessionStoreErrorAt / storageFailAt）。结果是：
//   · 「什么时候允许写」有两份判断（宿主 persistSessions 与工厂 effectiveStorageMode）；
//   · 「首次加载期间的写请求」没有明确去处（pendingPersist 只在磁盘成功分支被消化，
//     失败分支永远悬着）；
//   · 打开面板的读盘链要自己拼 flush → 重读 meta → overlay → 合并 → 提交，
//     两道保护闸分别写在链头和链尾，中间仍可能被就地改写。
// 本模块把「何时读、何时写、失败怎么回退、哪些磁盘数据能合入内存」收成一处，
// 窗口仍决定「查看哪个会话」——活动 id、选择提交、UI 刷新都留在宿主经回调触发。
//
// 分工（与 AGENTS.md「依赖与状态」一致）：
//   · 列表容器与首次加载标记仍是 `ai-session-list-state.ts` 的唯一状态（loaded / ready），
//     本模块只负责启动与置位，不自持副本；
//   · 列表写口仍是 `sessionRegistry.replaceAll`（经 deps.registry 注入，不拿数组）；
//   · 正文、磁盘写队列、补水与淘汰、目录 watch、单会话重读仍由各自模块持有；
//   · 本模块新增的状态只有五个持久化策略位（见下方 state 声明），没有第二个读者。
//
// 五条判定口径（改动前先读）：
//   ① loaded 之前收到 persist() 只登记 pendingPersist，等真实列表与有效模式就绪后再消化；
//      三条 ready 分支（legacy 直通 / 磁盘成功 / 读盘失败回退）都必须给它一个去处。
//   ② 磁盘首次读取成功后才允许推进迁移；旧缓存清理按既有到期条件执行，且只在磁盘读成功之后。
//   ③ rewriteSession/flush 可能「正常返回而写入已失败」（队列把错误吞进 lastErrors），
//      迁移确认必须用 whenIdle(id) 的显式结果，失败 id 不许提前标记。
//   ④ 重读链每次 await 之后都要重校验：世代、有效模式、在途保护；overlayHydrated 会原地改
//      内存会话，必须在它之前校验，而不是在提交时。
//   ⑤ 磁盘返回空列表 ≠ 读取失败：首次启动空列表要建兜底会话，运行期空列表则不替换。

import {
    AI_FAILURE_NOTICE_COOLDOWN_MS,
    AI_LEGACY_KEEP_DAYS,
    AI_LEGACY_SESSION_LIMIT,
    AI_SESSIONS_KEY,
    AI_SESSION_MIGRATED_AT_KEY,
    AI_SESSION_MIGRATED_IDS_KEY,
    AI_STORAGE_MODE_KEY,
    aiTextOf,
} from '../core/ai-constants.ts';
import {normalizeSession} from './ai-session-normalize.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import {isNoWorkspaceSession} from './ai-session-scope.ts';
import {buildSessionMeta, sessionActivityTs} from './ai-session-store.ts';
import {mergeLoadedSessions, metasDiffer, overlayHydrated} from './ai-session-merge.ts';
import {inferSessionWorkspace} from '../panel/pure-imports.ts';
import {
    armSessionListReady,
    isSessionListLoaded,
    markSessionListLoaded,
    sessionList,
    sessionListReady,
} from './ai-session-list-state.ts';

/** 打开面板的读盘节流：同一窗口 2s 内重复打开只重画列表。 */
const DISK_RELOAD_THROTTLE_MS = 2000;

/**
 * 持久化域看到的会话：落盘结构（`SessionLike`）+ 运行态的 `_` 前缀字段。
 *
 * 列表里两种形态混着放：`toStubs` 造的 meta 占位（`_stub` / `_msgCount` / `_mids` /
 * `_metaDisk` …）与已水合的活对象。这些 `_` 字段**不进 SessionLike**——那个类型是
 * `normalizeSession` 的返回值，只描述落盘结构；让内存态反向污染它，两边就都不准了。
 * 所以这里做只读交叉扩展（全可选，`SessionLike` 可赋值给它，反之亦然）。
 */
type AISessionPersistenceRecord = SessionLike & {
    _stub?: boolean;
    _msgCount?: number;
    _archivedCount?: number;
    /** 已落盘消息的 mid（与 messages 同长同序；截断重写靠它定位）。 */
    _mids?: string[];
    _archivedMids?: string[];
    /** 内存正文领先磁盘：下一次持久化整份重写。 */
    _needsRewrite?: boolean;
    _metaWrittenAt?: number;
    _loadError?: unknown;
    _logStat?: unknown;
};

/**
 * createAISessionPersistence 的依赖。
 *
 * （S4 切片）把 18 个 `any` 收成精确形状。
 *
 * ## 本模块的类型口径（改动前先读）
 * 「落盘失败是静默的」在这里有两层意思，两层都影响取型：
 *   ① store 的方法返回值**不能**当结构读：`persistSession` / `rewriteSession` 正常返回
 *      ≠ 写成功（写队列把错误吞进 lastErrors），成功与否只能看 `whenIdle(id).ok`。
 *      所以这两个收成 `Promise<unknown>`——写成 `Promise<void>` 会让人误以为「没抛就是成了」。
 *   ② `kv` 是旧缓存路径（legacy），`getJson` 的返回是**来路不明的 JSON**：给 `unknown`
 *      而不是 `any`，调用方必须先 `Array.isArray` 再往下走（本文件已经是这么写的）。
 */
export type AISessionPersistenceDeps = {
    /** 本窗口唯一的磁盘 store（正文 / 写队列 / 迁移重写都在它手里）。 */
    store: {
        /** 只读 meta 列表（includeTemp 默认 false：历史临时会话档案不读回来）。meta 是 JSON 对象，形状未验。 */
        loadMetas: (opts?: {includeTemp?: boolean}) => Promise<Record<string, unknown>[]>;
        /** meta → 占位会话（normalize 由调用方给，保证与启动读盘同一套字段归一）。 */
        toStubs: (
            metas: unknown[],
            normalize: (raw: unknown, index: number) => SessionLike | null,
        ) => AISessionPersistenceRecord[];
        /** 整份重写；返回值不表示成功（见上方 ①）。 */
        rewriteSession: (session: AISessionPersistenceRecord) => Promise<unknown>;
        flush: () => Promise<unknown>;
        /** 等该会话的写队列真正排空，带回最后一次写盘错误——**唯一**可信的写盘结果。 */
        whenIdle: (id: string) => Promise<{ok: boolean; error?: string}>;
        /** 排队写一条；返回值不表示成功（失败进 lastErrors，由 whenIdle / 提示出口兜）。 */
        persistSession: (session: AISessionPersistenceRecord) => Promise<unknown>;
        invalidateMessage: (session: AISessionPersistenceRecord, message: unknown) => void;
    };
    /** 列表唯一写口；读返回活引用（调用方不得修改）。 */
    registry: {
        list: () => AISessionPersistenceRecord[];
        replaceAll: (next: AISessionPersistenceRecord[]) => void;
    };
    /** 旧缓存走现有 KV 接口（键名与格式在常量化模块里，不由调用方拼）。 */
    kv: {
        get: (key: string) => string | null;
        /** 旧缓存里的 JSON：来路不明（旧版本 / 手工改过 / 写到一半崩了），先验形再用。 */
        getJson: (key: string, fallback: unknown) => unknown;
        set: (key: string, text: string) => boolean;
        setJson: (key: string, value: unknown) => void;
        remove: (key: string) => void;
    };
    /** 只读查询：活动 id / 按 id 取 / 当前会话 / 面板是否打开。 */
    sessions: {
        activeId: () => string;
        byId: (id: string) => AISessionPersistenceRecord | null;
        current: () => AISessionPersistenceRecord | null;
        isOpen: () => boolean;
    };
    /** 在途保护（只读判定）：读盘前置闸、整份替换硬闸、会话是否正在起轮。 */
    guard: {
        blockReload: () => boolean;
        blockReplace: () => boolean;
        isStartingTurn: (id: string) => boolean;
    };
    /** 宿主收尾：空会话兜底、选择提交、启动/重读提交后的动作次序。 */
    host: {
        makeSession: () => AISessionPersistenceRecord;
        commitSelection: (id: string) => void;
        /** 启动数据就绪：outcome.source 区分 disk / legacy / fallback，宿主据此排 UI 次序。 */
        onBootLoaded: (outcome: {source: 'disk' | 'legacy' | 'fallback'; migrated: number}) => void;
        /** 重读已提交：result.status === 'replaced' 时才需要重画与收尾。 */
        onReloadApplied: (result: AISessionLoadOutcome) => void;
    };
    /** 现有用户反馈出口（会话保存失败 / 磁盘不可用 / 旧缓存写失败）。 */
    ui: {
        flash: AIFlash;
        /** 消息中心条目：opts 带去重键与级别（key / kind）。 */
        failure: (title: string, detail: string, opts: Record<string, unknown>) => void;
        showNote: (text: string, isError?: boolean) => void;
    };
    /** 旧缓存整包快照写完后的配置写入钩子（沿用原 persistLegacySessions 的次序）。 */
    config: {
        save: () => void;
    };
    /**
     * 可选：列表状态（loaded / ready / 数组）。
     * 生产不传——默认直连 `ai-session-list-state.ts` 的唯一状态，保证「一个 JS 上下文只有一份」；
     * 测试注入隔离实例，否则同一进程里多次 bootstrap 会共用 loaded / ready 与数组。
     */
    listState?: {
        isLoaded: () => boolean;
        markLoaded: () => void;
        ready: () => Promise<unknown> | null;
        armReady: (promise: Promise<unknown>) => Promise<unknown>;
        list: () => AISessionPersistenceRecord[];
    };
};

export type AISessionLoadOutcome = {
    /** ready：可交付；replaced：读盘结果已提交；unchanged：无需替换；skipped/stale/failed：未替换。 */
    status: 'ready' | 'replaced' | 'unchanged' | 'skipped' | 'stale' | 'failed';
    /** 启动来源（仅 ready 有）：disk / legacy / fallback。 */
    source?: string;
    /** 本次合并后需要补写的会话（内存正文领先磁盘）。 */
    needsRewrite?: boolean;
    /** 跳过/过期的原因，只用于诊断与测试。 */
    reason?: string;
};

export function createAISessionPersistence(deps: AISessionPersistenceDeps) {
    if (!deps || !deps.store || !deps.registry || !deps.kv) {
        // fail-fast：漏传会让「读/写/回退」静默退化成空操作，比直接报错难查得多
        throw new TypeError('createAISessionPersistence 需要 store / registry / kv 三组依赖');
    }

    // ---------- 列表状态（生产：list-state 的唯一状态；测试可注入隔离实例） ----------
    const listState = deps.listState || {
        isLoaded: isSessionListLoaded,
        markLoaded: markSessionListLoaded,
        ready: sessionListReady,
        armReady: armSessionListReady,
        list: sessionList,
    };

    // ---------- 持久化策略位（原先散在 ai-panel.js 与 session-factory.ts） ----------
    /** 磁盘读失败后的有效模式回退（本窗口生命周期内不再回到 disk 写路径）。 */
    let storageFallback = false;
    /** loaded 之前被接受的写请求。 */
    let pendingPersist = false;
    /** 上次磁盘列表读取时刻（打开面板的节流依据）。 */
    let lastDiskLoadAt = 0;
    /** 会话写盘失败提示的节流（另一个节流位 storageFailAt 给旧缓存写失败）。 */
    const sessionStoreErrorAt = new Map<string,number>();
    let storageFailAt = 0;
    /** 读盘世代：两次打开重叠时，旧结果不得回盖新提交。 */
    let reloadSeq = 0;

    // ---------- 旧存储适配（私有：只服务 legacy 路径，不对宿主暴露） ----------

    /** 存储模式键：只有显式 'legacy' 才回退，其余一律按磁盘。 */
    function storageMode(): string {
        return deps.kv.get(AI_STORAGE_MODE_KEY) === 'legacy' ? 'legacy' : 'disk';
    }

    /** 有效模式：磁盘失败后固定 legacy（旧缓存仍可用）。 */
    function effectiveMode(): string {
        return storageFallback ? 'legacy' : storageMode();
    }

    function legacySessionsRaw(): any[] {
        const raw = deps.kv.getJson(AI_SESSIONS_KEY, []);
        return Array.isArray(raw) ? raw : [];
    }

    /**
     * 旧缓存的裁剪规则（仅 legacy 有效）：优先丢已归档里最久没动的，其次最久没动的
     * 非归档会话，当前活动会话受保护。`AI_LEGACY_SESSION_LIMIT` 是整包容量上限。
     */
    function pickSessionToDrop(list: any[], protectedId: string): number {
        if (!list || !list.length) return -1;
        const oldest = (pool: any[]): number => {
            let best = -1;
            let bestAt = Infinity;
            pool.forEach((session, index) => {
                const at = sessionActivityTs(session) || Number(session && session.createdAt) || 0;
                if (at < bestAt) {
                    bestAt = at;
                    best = index;
                }
            });
            return best;
        };
        const archivedIndexes: number[] = [];
        const liveIndexes: number[] = [];
        list.forEach((session, index) => {
            (session && session.archivedAt ? archivedIndexes : liveIndexes).push(index);
        });
        const archivedPick = oldest(archivedIndexes.map((index) => list[index]));
        if (archivedPick >= 0) return archivedIndexes[archivedPick];
        const safeLive = liveIndexes.filter((index) => !protectedId || list[index].id !== protectedId);
        const pick = oldest(safeLive.map((index) => list[index]));
        if (pick >= 0) return safeLive[pick];
        return safeLive.length ? safeLive[0] : (liveIndexes[0] ?? 0);
    }

    /**
     * 旧缓存归一化：保留正文与归档，历史临时会话档案过滤、重复 id 去重、超限裁剪、
     * 老会话无工作区时温和回填（无工作区会话不被收养）。
     */
    function loadLegacySessions(rawList?: any): any[] {
        const raw: any[] = Array.isArray(rawList) ? rawList : legacySessionsRaw();
        const out: any[] = [];
        const seen = new Set<string>();
        raw.forEach((item, index) => {
            // 历史临时会话档案（temp，功能已移除）读盘/旧缓存一律隐藏：磁盘侧由 keepMeta 滤掉，
            // legacy / 回退模式同样不能把它们带回来，否则旧档案会在升级后复活。
            if (item && typeof item === 'object' && item.temp === true) return;
            const session = normalizeSession(item, index);
            if (!session) return;
            let id = session.id;
            let suffix = 2;
            while (seen.has(id)) id = session.id + '-' + suffix++;
            session.id = id;
            seen.add(id);
            out.push(session);
        });
        while (out.length > AI_LEGACY_SESSION_LIMIT) {
            out.splice(pickSessionToDrop(out, deps.sessions.activeId()), 1);
        }
        // 老会话没有 workspace：用其他会话已知的工作区 + 本会话的变更路径做一次温和回填。
        const knownWorkspaces: string[] = [];
        for (const session of out) {
            if (session.workspace && !knownWorkspaces.includes(session.workspace)) knownWorkspaces.push(session.workspace);
        }
        for (const session of out) {
            // 无工作区会话要持久保留，但不能在 legacy 回填里被收养进工作区（历史临时会话已在上面滤掉）
            if (!session.workspace && !isNoWorkspaceSession(session)) {
                session.workspace = inferSessionWorkspace(session, knownWorkspaces);
            }
        }
        return out;
    }

    function migratedSessionIDs(): Set<string> {
        const raw = deps.kv.getJson(AI_SESSION_MIGRATED_IDS_KEY, []);
        return new Set(Array.isArray(raw) ? raw.map((id) => aiTextOf(id)).filter(Boolean) : []);
    }

    function markMigratedSessionIDs(ids: any[]): void {
        const set = migratedSessionIDs();
        for (const id of ids || []) if (id) set.add(aiTextOf(id));
        // 只留最近 2000 条：迁移标记是尽力而为的去重辅助，写不进不影响迁移本身
        deps.kv.setJson(AI_SESSION_MIGRATED_IDS_KEY, Array.from(set).slice(-2000));
    }

    /** 旧缓存到期清理：只在磁盘模式且迁移时间超过保留期时执行（回退开关置 legacy 时不清理）。 */
    function cleanupLegacySessions(): void {
        if (storageMode() === 'legacy') return;
        const at = Number(deps.kv.get(AI_SESSION_MIGRATED_AT_KEY)) || 0;
        if (!at || Date.now() - at < AI_LEGACY_KEEP_DAYS * 86400000) return;
        deps.kv.remove(AI_SESSIONS_KEY);
        deps.kv.remove(AI_SESSION_MIGRATED_IDS_KEY);
    }

    /** 旧缓存整包快照写盘（legacy 模式与磁盘失败回退共用）。 */
    function persistLegacySessions(): void {
        let payload: any;
        try {
            // 下划线开头的字段是内存态的临时字段，不进整包快照（replacer 不能丢，kvSetJson 不支持）
            payload = JSON.stringify(deps.registry.list(), (key, value) => (
                key && key.startsWith('_') ? undefined : value
            ));
        } catch (e) {
            notifyStorageFailed(); // 序列化失败：退化为只留内存态，并提示用户
            deps.config.save();
            return;
        }
        if (!deps.kv.set(AI_SESSIONS_KEY, payload)) notifyStorageFailed(); // 配额满 / 隐私模式
        deps.config.save();
    }

    // ---------- 用户反馈（沿用原有出口与节流） ----------

    /**
     * 会话写盘失败：session-busy / session-gone 是预期的跳过（另一窗口持有回合锁 /
     * 会话已删），不提示；其余按 30s 节流送 flash + 消息中心。
     */
    /**
     * 拒因 → 文本。写盘失败不一定抛 Error：Go 侧返回的是字符串（`session-busy` 这类），
     * 队列里存的也可能是裸值。所以按「先取 message，取不到退回整个拒因」的口径归一，
     * 与收窄前 `String((error && error.message) || error || '')` 逐字等价。
     */
    function errorTextOf(error: unknown): string {
        const message = error && typeof error === 'object' && 'message' in error
            ? (error as {message: unknown}).message
            : '';
        return String(message || error || '');
    }

    /**
     * 会话写盘失败：session-busy / session-gone 是预期的跳过（另一窗口持有回合锁 /
     * 会话已删），不提示；其余按 30s 节流送 flash + 消息中心。
     */
    function notifyStoreError(error: unknown, sessionId=''): void {
        const text = errorTextOf(error);
        if (text.includes('session-busy') || text.includes('session-gone')) return;
        const now = Date.now();
        if (now - (sessionStoreErrorAt.get(sessionId) || 0) < AI_FAILURE_NOTICE_COOLDOWN_MS) return;
        for (const [id,at] of sessionStoreErrorAt) if (now-at>=AI_FAILURE_NOTICE_COOLDOWN_MS) sessionStoreErrorAt.delete(id);
        sessionStoreErrorAt.set(sessionId,now);
        try {
            const owner = sessionId && deps.sessions.byId(sessionId);
            const detail = (sessionId ? '「' + (owner && owner.title || sessionId) + '」' : '') + (text || '未知错误');
            if (!sessionId || deps.sessions.activeId()===sessionId) deps.ui.flash('会话保存失败：' + detail, true);
            // A 级：会话保存失败是数据风险，用户可能没盯着状态栏——送消息中心 + toast。
            deps.ui.failure('会话保存失败', detail, {kind:'error',...(sessionId ? {key:'session-save:'+sessionId,sessionId} : {key:'session-save'})});
        } catch (e) {}
    }

    /** 旧缓存写失败（配额满 / 隐私模式）：同样按 30s 节流，文案与原先一致。 */
    function notifyStorageFailed(): void {
        const now = Date.now();
        if (now - storageFailAt < AI_FAILURE_NOTICE_COOLDOWN_MS) return;
        storageFailAt = now;
        try {
            deps.ui.showNote('会话保存失败。请检查应用数据目录是否可写，或导出 Markdown 留存当前会话；'
                + '未写盘的消息仅存在于内存中。', true);
        } catch (e) {}
    }

    // ---------- 写路径 ----------

    function isLoaded(): boolean {
        return listState.isLoaded();
    }

    /** 有效模式与就绪态：磁盘模式下才算「会走磁盘写」。 */
    function useDisk(): boolean {
        return isLoaded() && effectiveMode() === 'disk';
    }

    /**
     * 按就绪状态写入或登记待写。loaded 之前一律登记 pendingPersist——启动期的写请求
     * （去重、审批裁定、工具结果）不能因为读盘还没完成就丢掉。
     */
    function persist(target?: AISessionPersistenceRecord): void {
        if (!isLoaded()) {
            pendingPersist = true;
            return;
        }
        if (effectiveMode() === 'legacy') {
            persistLegacySessions();
            return;
        }
        // 单会话写入只接受注册表中的原对象。批量修改、启动补写和退出仍核对全部。
        const targets = target ? [deps.sessions.byId(target.id)] : deps.registry.list();
        for (const session of targets) {
            if (!session || !session.id || (target && session !== target)) continue;
            deps.store.persistSession(session).catch(error=>notifyStoreError(error,session.id));
        }
        deps.config.save();
    }

    /**
     * 审批正文变更：日志是追加式的，就地改审批对象不会被覆盖，所以先标记该消息待
     * 截断重写（store.invalidateMessage）再触发持久化。顺序不许换。
     */
    function persistApproval(session: any, toolMessage: any): void {
        if (session && toolMessage) {
            try {
                deps.store.invalidateMessage(session, toolMessage);
            } catch (e) {}
        }
        persist(session);
    }

    /** 关窗 / 重载：磁盘模式的尽力冲刷（失败不能拦住退出）。 */
    function flushOnPageHide(): void {
        if (!isLoaded() || effectiveMode() !== 'disk') return;
        try {
            persist();
            deps.store.flush();
        } catch (e) { /* 关窗路径尽力而为 */ }
    }

    // ---------- 读路径 ----------

    /** 同步准备启动列表：旧缓存（磁盘模式下随后会被 meta 列表替换）。 */
    function loadInitialSessions(): any[] {
        const out = loadLegacySessions();
        if (!out.length) out.push(deps.host.makeSession());
        return out;
    }

    /**
     * 旧缓存 → 磁盘迁移。只处理「磁盘没有、迁移记录也没有」的 id，逐个确认写入结果：
     * `rewriteSession` 正常返回不代表写成功（写队列把错误吞进 lastErrors），必须以
     * `whenIdle(id)` 的结果为准；失败 id 不标记，下次启动还能从旧缓存补。
     * 返回迁移后的 meta 列表（未发生迁移时原样返回）。
     */
    async function migrateLegacySessions(metas: any[]): Promise<{metas: any[]; migrated: number}> {
        const legacy = legacySessionsRaw();
        if (!legacy.length) return {metas, migrated: 0};
        const known = new Set(metas.map((meta) => meta && meta.id));
        const migratedIds = migratedSessionIDs();
        const pending: any[] = [];
        for (const raw of legacy) {
            const session = normalizeSession(raw, pending.length);
            if (!session || known.has(session.id) || migratedIds.has(session.id)) continue;
            pending.push(session);
        }
        const confirmed: string[] = [];
        for (const session of pending) {
            try {
                await deps.store.rewriteSession(session);
                const idle = await deps.store.whenIdle(session.id);
                // 显式写入结果：正常返回但 lastErrors 有值说明这一条没落盘，留给下次启动重试
                if (idle && idle.ok) confirmed.push(session.id);
            } catch (e) {
                // 中断也要保留旧数据与重试依据（不标记、不清理旧缓存）
            }
        }
        let nextMetas = metas;
        if (confirmed.length) {
            // 迁移后按磁盘重新读一遍 meta：多窗口同时迁移时以落盘结果为准，避免 mids 各写各的。
            const fresh = await deps.store.loadMetas();
            const onDisk = new Set(fresh.map((meta) => meta && meta.id));
            markMigratedSessionIDs(confirmed.filter((id) => onDisk.has(id)));
            nextMetas = fresh;
        }
        if (!deps.kv.get(AI_SESSION_MIGRATED_AT_KEY)) {
            deps.kv.set(AI_SESSION_MIGRATED_AT_KEY, String(Date.now()));
        }
        return {metas: nextMetas, migrated: confirmed.length};
    }

    /** 消化启动期登记的写请求（三条 ready 分支共用）。 */
    function flushPendingPersist(): void {
        if (!pendingPersist) return;
        pendingPersist = false;
        persist();
    }

    /**
     * 首次加载。三条分支都必须：置位 loaded、给 pendingPersist 一个去处、
     * 再交宿主排 UI 次序（宿主用 outcome.source 区分启动来源）。
     */
    async function bootstrap(): Promise<any[]> {
        if (storageMode() === 'legacy') {
            // legacy 直通：列表就是启动时灌入的旧缓存，不需要迁移
            listState.markLoaded();
            flushPendingPersist();
            deps.host.onBootLoaded({source: 'legacy', migrated: 0});
            return listState.list();
        }
        try {
            // 列表只要 meta：正文留到「真的要看这个会话」时再读（见 hydration controller）。
            let metas = await deps.store.loadMetas();
            // 只有磁盘读取成功后才允许清理旧缓存；磁盘不可用时保留 localStorage 作为最后一份数据。
            cleanupLegacySessions();
            const migration = await migrateLegacySessions(metas);
            metas = migration.metas;
            if (metas.length) {
                deps.registry.replaceAll(deps.store.toStubs(metas, normalizeSession));
            } else {
                // 磁盘为空就是真的空（包括用户删光）：不能把启动时用于占位的 legacy 会话再写回去。
                deps.registry.replaceAll([deps.host.makeSession()]);
            }
            if (!deps.registry.list().some((session) => session.id === deps.sessions.activeId())) {
                deps.host.commitSelection(deps.registry.list()[0] ? deps.registry.list()[0].id : '');
            }
            listState.markLoaded();
            lastDiskLoadAt = Date.now();
            // 真实列表与有效模式都已就绪：现在才消化启动期被接受的写请求
            flushPendingPersist();
            deps.host.onBootLoaded({source: 'disk', migrated: migration.migrated});
        } catch (e) {
            // 读盘失败：有效模式转为 legacy（旧缓存仍可用），但绝不清理旧缓存
            storageFallback = true;
            listState.markLoaded();
            notifyStoreError(e);
            try {
                deps.ui.flash('会话磁盘存储不可用，已回退到本地缓存', true);
                // A 级：磁盘存储整体不可用，后续会话可能都存不住——必须让用户知道。
                deps.ui.failure('会话磁盘存储不可用',
                    '已回退到本地缓存，新消息可能无法持久保存，请检查应用数据目录是否可写',
                    {key: 'storage-fallback', kind: 'error'});
            } catch (e2) {}
            // 启动期已接受的写请求此时按有效模式（legacy）落旧缓存，不能悬着
            flushPendingPersist();
            deps.host.onBootLoaded({source: 'fallback', migrated: 0});
        }
        return listState.list();
    }

    /** 共用首次加载 Promise（唯一状态在 ai-session-list-state）。 */
    function whenReady(): Promise<any> {
        const armed = listState.ready();
        if (armed) return armed;
        return listState.armReady(bootstrap());
    }

    /**
     * 合并磁盘结果并同步提交（数据部分）。调用方负责在此之前校验世代/模式/保护闸。
     * 保住四类内存事实：
     *   · 读盘期间写过的 meta（mergeLoadedSessions 按 _metaWrittenAt 保留）；
     *   · 起轮中的同一对象（流还没注册，anyStreaming 看不见它）；
     *   · 当前会话内存领先的正文、消息 mid 与待重写标记。
     */
    function applyLoaded(next: any[], readStartedAt: number): AISessionLoadOutcome {
        if (!next || !next.length) return {status: 'unchanged', reason: 'empty'};
        if (deps.guard.blockReplace()) return {status: 'skipped', reason: 'busy'};
        const memory = deps.registry.list();
        // 读盘期间用户改过的元数据不能被更早的磁盘快照回滚：只搬 meta 字段，正文基线用磁盘的。
        mergeLoadedSessions(memory, next, {readStartedAt, metaOf: buildSessionMeta});
        // 起轮中（已进 startSessionTurn，流还没注册）的会话：next 里同 id 的项换成内存对象；
        // next 里没有（磁盘已无此会话）也补回来——否则这一轮写进被淘汰的对象，等于丢一轮。
        for (const session of memory) {
            if (!deps.guard.isStartingTurn(session.id)) continue;
            const index = next.findIndex((item) => item.id === session.id);
            if (index >= 0) next[index] = session;
            else next.push(session);
        }
        // 磁盘可能落后于内存（上一轮收尾追加的消息还在写盘队列里）：只对当前会话做保护，
        // 且仅在内存消息更全时保留内存版本，并标记重写把差异补回磁盘。
        const active = deps.sessions.current();
        const diskActive = active ? next.find((session) => session.id === active.id) : null;
        let needsRewrite = false;
        // active 单独判一次：diskActive 非空是由 active 推出来的，但收窄不跨两个变量（S4 收窄后类型可见）。
        if (diskActive && active && Array.isArray(active.messages) && active.messages.length > diskActive.messages.length) {
            diskActive.messages = active.messages;
            diskActive.archived = active.archived;
            diskActive._mids = active._mids;
            diskActive._archivedMids = active._archivedMids;
            diskActive.changes = active.changes;
            diskActive.todos = active.todos;
            diskActive.summary = active.summary;
            // 让下一次持久化整份重写，把内存里领先磁盘的消息补齐。
            diskActive._needsRewrite = true;
            needsRewrite = true;
        }
        deps.registry.replaceAll(next);
        if (!deps.registry.list().some((session) => session.id === deps.sessions.activeId())) {
            // 兜底改指（原会话已不在磁盘列表）：走第二批的选择提交（作废在飞切换）
            deps.host.commitSelection(deps.registry.list()[0] ? deps.registry.list()[0].id : '');
        }
        // 上一步保留了内存里更全的会话时，立刻补写磁盘，避免下次读盘又回到旧内容。
        if (needsRewrite) persist();
        return {status: 'replaced', needsRewrite};
    }

    /**
     * 打开面板时按当前模式核对列表。
     * 磁盘链：节流 → 保护闸 → 读 meta（快速比较）→ 有变化才 flush 并重读 → overlay + 合并 + 提交。
     * 每次 await 之后都重校验世代与模式；overlayHydrated 会原地改内存会话，必须在它之前校验。
     * 运行期读盘失败保留现有内存列表（不提示、不替换）；磁盘返回空列表同样不替换。
     */
    async function reloadOnOpen(): Promise<AISessionLoadOutcome> {
        if (effectiveMode() === 'legacy') {
            // legacy 的「列表」就是旧缓存全量快照：重读一次并按原规则合并提交
            const result = applyLoaded(loadLegacySessions(), 0);
            // 两种存储模式都由控制器在提交时通知一次；面板不再二次消费 replaced。
            if (result.status === 'replaced') deps.host.onReloadApplied(result);
            return result;
        }
        if (!isLoaded()) return {status: 'skipped', reason: 'not-loaded'}; // bootstrap 结束后会自行刷新
        if (Date.now() - lastDiskLoadAt < DISK_RELOAD_THROTTLE_MS) return {status: 'unchanged', reason: 'throttled'};
        if (deps.guard.blockReload()) return {status: 'skipped', reason: 'busy'};
        const seq = ++reloadSeq;
        // 记下读盘起点：这段时间里用户对任何会话做的 meta 改动，合并时按「本窗口写得更晚」保留内存版本。
        const readStartedAt = Date.now();
        try {
            const metas = await deps.store.loadMetas();
            if (seq !== reloadSeq) return {status: 'stale', reason: 'superseded'};
            if (effectiveMode() !== 'disk') return {status: 'stale', reason: 'mode-changed'};
            lastDiskLoadAt = Date.now();
            if (!metasDiffer(metas, deps.registry.list())) return {status: 'unchanged'};
            await deps.store.flush();
            if (seq !== reloadSeq) return {status: 'stale', reason: 'superseded'};
            if (effectiveMode() !== 'disk') return {status: 'stale', reason: 'mode-changed'};
            // flush 之后重读一次 meta：本窗口排队的 meta 写盘此刻已落盘，
            // 避免用「自己还没写完」的旧快照判差。
            const fresh = await deps.store.loadMetas();
            if (seq !== reloadSeq) return {status: 'stale', reason: 'superseded'};
            if (effectiveMode() !== 'disk') return {status: 'stale', reason: 'mode-changed'};
            if (deps.guard.blockReplace()) return {status: 'skipped', reason: 'busy'};
            const stubs = deps.store.toStubs(fresh, normalizeSession);
            // 磁盘空列表 ≠ 读取失败：运行期不替换内存列表（首次启动的空列表由 bootstrap 建兜底会话）
            if (!stubs.length) return {status: 'unchanged', reason: 'empty'};
            // 只读 meta + 保留已水合会话的正文（overlayHydrated）。它原地改内存会话，
            // 所以保护闸必须在调用之前（上面刚校验），不能拖到提交时。
            const merged = overlayHydrated(deps.registry.list(), stubs, {readStartedAt});
            const result = applyLoaded(merged, readStartedAt);
            if (result.status === 'replaced') deps.host.onReloadApplied(result);
            return result;
        } catch (e) {
            // 运行期重读失败：继续用现有内存列表；错误出口由 store 的 onError 负责
            return {status: 'failed', reason: 'read-failed'};
        }
    }

    return {
        loadInitialSessions,
        whenReady,
        reloadOnOpen,
        persist,
        persistApproval,
        useDisk,
        flushOnPageHide,
        notifyStoreError,
        effectiveMode,
        isLoaded,
        /** 仅供测试与诊断：当前登记的待写标记。 */
        hasPendingPersist: () => pendingPersist,
        /** 仅供测试与诊断：是否已回退到 legacy。 */
        isFallback: () => storageFallback,
        applyLoaded,
    };
}
