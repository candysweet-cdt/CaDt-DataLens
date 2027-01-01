// AI 会话磁盘存储适配：把事件日志与 meta.json 落到 backend 提供的会话接口上。
// 追加式 JSONL 为唯一真源；编码/重放/指纹等纯逻辑在 ai-session-store.js，本模块只做
// 排队、写入、图片落盘、meta 同步与错误上报（依赖注入 backend，不碰 DOM）。
import {archiveContinuity} from '../chat/ai-compact-continuity.ts';
import {normalizeAgentRuns} from '../agent/ai-agent-resume.ts';
import {setCompactIntent, takeCompactIntent} from './ai-compact-intent.ts';
import {collectArchiveEvents} from './ai-archive-events.ts';
import {
    addArchivedUsage, buildSessionMeta,
    dedupeMessageMids,
    encodeArchiveEvent,
    encodeMessageEvent,
    encodeMetaEvent,
    encodeSessionHeader,
    encodeSessionLines,
    encodeTurnEvent,
    encodeTruncateEvent,
    interruptedTurnIds,
    messageFingerprint,
    metaSignature,
    preserveSuspiciousMeta,
    replaySessionLog,
    safeImageName,
    safeVideoName,
    sessionEndTs,
    sessionTurnStartTs,
    textOf,
} from './ai-session-store.ts';
import {
    AI_ARCHIVE_LIMIT,
    aiFormatDuration,
    aiImageExt,
    aiImageSrc,
    aiNormalizeImage,
    aiNowId,
    aiSafeFileStem,
} from '../core/ai-constants.ts';
import {newId} from '../../core/id.ts';
// 纯函数改 import（依赖倒置 R1）。
import {archiveMediaReaders, registerArchiveMedia} from '../core/ai-archive-media.ts';
import {normalizeMessage} from '../chat/ai-message-normalize.ts';

// ---------- 磁盘适配 ----------

// 超限错误的稳定前缀契约（internal/sessionstore.Read）——前端据此分流「打开即自动
// 整理」（方案 §5.2 S2 上限语义反转），不做字符串模糊匹配。
export const SESSION_TOO_LARGE_PREFIX = 'session-too-large:';

const META_BYTES = 1 << 20;
const utf8 = new TextEncoder();

// 普通保存与归档前预检共用同一份 UTF-8 预算。新快照统一独立存储，
// 列表占位改名时也保留关联。槽号由 Go 在锁内决定，两个槽的编码等长。
function prepareSessionMeta(meta: any, external: boolean, compact = false) {
    const fits = (text: string) => text.length <= META_BYTES / 3 || utf8.encode(text).length <= META_BYTES;
    if (!external) {
        const json = JSON.stringify(meta);
        if (fits(json)) return {json, external: false};
    }
    if (external || meta.agentRuns?.length) {
        const {agentRuns, ...rest} = meta;
        const json = JSON.stringify({...rest, agentRunsSlot: 0});
        if (fits(json)) return {json, external: true};
    }
    throw new Error(compact ? '压缩后的会话元数据超过 1 MiB，未归档。' : '会话元数据超过 1 MiB，未覆盖原文件。');
}

// 超限/整理失败的错误携带的现场标志（宿主按这些字段分流提示，见 readBodyAutoTidy）。
type SessionTidyError = Error & {
    tooLarge?: boolean;
    tidyFailed?: boolean;
    liveDominant?: boolean;
    tidyResult?: unknown;
};
function tidyError(message: string, flags: Partial<Omit<SessionTidyError, 'message' | 'name'>>): SessionTidyError {
    return Object.assign(new Error(message), flags);
}

// createSessionDiskStore 的 options 约定：
//   onTidy(id, result)    超限自动整理成功后的宿主回调（toast / 列表刷新），可缺省。
//   normalizeMessage(...) 消息归一（与 loadAll/hydrate 共用），可缺省。
/**
 * createSessionDiskStore 的依赖。
 *
 * **类型由本模块内实际的 `options.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type SessionDiskStoreDeps = {
    backend: any;
    genId: (...args: any[]) => any;
    onError: (...args: any[]) => any;
    onTidy: (...args: any[]) => any;
};

// 日志和顾问续聊只按需读取归档尾部，不加载媒体。归档缺失或并发整理时沿用内存记录。
async function loadSidecarArchived(backend: any, id: string, cap: number) {
    if (!backend.AISessionReadArchive || !id || cap <= 0) return {messages: [], total: 0};
    try {
        const head = await backend.AISessionReadArchive(id, 0, 0);
        const total = Math.max(0, Number(head && head.total) || 0);
        if (!total) return {messages: [], total: 0};
        const limit = Math.min(total, cap);
        const events = await collectArchiveEvents((at, count) => backend.AISessionReadArchive(id, at, count),
            head, total - limit, total, limit);
        return {messages: replaySessionLog(events.join('\n') + '\n').archived || [], total};
    } catch {
        return {messages: [], total: 0};
    }
}

export function createSessionDiskStore(options: SessionDiskStoreDeps) {
    const backend = options.backend || {};
    const onTidy = typeof options.onTidy === 'function' ? options.onTidy : null;
    // genId 保留为可注入覆盖点（测试与真实存储校验假 id），默认形状见 core/id.js。
    const genId = options.genId || ((prefix: any) => newId(prefix));
    const onError = typeof options.onError === 'function' ? options.onError : () => {};
    const queues = new Map();
    const pending = new Set();
    // 每个会话最后一次写盘错误：enqueue 的 catch 会把错误吞成 resolved promise，
    // whenIdle 只能靠这张表判断“队列排空但实际失败”。下一次任务开始即清除。
    const lastErrors = new Map();
    // 追加回执和随后的读回都失败时，后续写任务必须先重新核对同一检查点。
    const unresolved = new Map<string, () => Promise<void>>();

    function requireBackend() {
        for (const name of ['AISessionList', 'AISessionRead', 'AISessionAppend', 'AISessionRewrite', 'AISessionWriteMeta', 'AISessionDelete']) {
            if (!backend[name]) throw new Error('当前版本缺少会话存储接口：' + name);
        }
    }

    function enqueue(id: any, task: any, acknowledged = false) {
        const key = textOf(id);
        const prev = queues.get(key) || Promise.resolve();
        const run = () => {
            lastErrors.delete(key);
            const reconcile = unresolved.get(key);
            if (!reconcile) return task();
            return reconcile().then(task, error => {
                pendingPersists.delete(key);
                throw error;
            });
        };
        const receipt = prev.then(run, run);
        const next = receipt.catch((err: any) => {
            lastErrors.set(key, err);
            onError(err,key);
        });
        queues.set(key, next);
        pending.add(next);
        writeInflight.set(key, (writeInflight.get(key) || 0) + 1);
        next.finally(() => {
            pending.delete(next);
            const left = (writeInflight.get(key) || 1) - 1;
            if (left > 0) writeInflight.set(key, left);
            else writeInflight.delete(key);
        });
        return acknowledged ? receipt : next;
    }

    // 每个会话「排队中 / 执行中」的写盘任务数：LRU 淘汰（stubSession）前必须为 0。
    // 清空正文时若还有写盘任务在队里，任务执行时会读到空 messages，把历史抹平。
    const writeInflight = new Map();
    // 历史与主日志并行写入。窗口退出、LRU 淘汰和租约交接也要等到终态回执，
    // 同一根会话可以有多名子代理，互不覆盖彼此的等待项。
    const historyWrites = new Map<string,Set<Promise<void>>>();
    function trackAgentHistory(id:string,write:Promise<void>) {
        const writes=historyWrites.get(id) || new Set<Promise<void>>();
        historyWrites.set(id,writes);
        writes.add(write);
        pending.add(write);
        const finish=()=>{
            pending.delete(write);
            writes.delete(write);
            if (!writes.size) historyWrites.delete(id);
        };
        write.then(finish,finish);
    }

    function hasPendingWrite(id: any) {
        return historyWrites.has(textOf(id)) || (writeInflight.get(textOf(id)) || 0) > 0;
    }

    async function flush() {
        while (pending.size) {
            await Promise.all(Array.from(pending));
        }
    }

    // whenIdle 等某个会话的写队列真正排空，并带回最后一次写盘错误。
    // 交接协议（释放回合租约前）必须用它，不能只看 persistSession 的返回值：
    // pending 时 persistSession 直接 resolve，flush 又感知不到被 catch 的错误。
    async function whenIdle(id: any) {
        const key = textOf(id);
        for (;;) {
            const writes=historyWrites.get(key);
            if (writes?.size) {
                await Promise.allSettled([...writes]);
                continue;
            }
            const tail = queues.get(key);
            if (!tail) break;
            await tail;
            if (queues.get(key) === tail) {
                queues.delete(key);
                if (!historyWrites.has(key)) break;
            }
        }
        const err = lastErrors.get(key);
        return err ? {ok: false, error: String((err && err.message) || err)} : {ok: true};
    }

    function newMid() {
        return genId('m-');
    }

    // 已落盘消息的指纹表。**按下标存，不按 mid**：两条消息共用一个
    // mid 时，mid 键 Map 里永远只剩后一条的指纹，前缀比对在第一条上永假 → 每次落盘都
    // truncate + 整段重追加，日志无界膨胀（实测一个会话涨到 300 MB）。按下标存不会错位：
    // 前缀循环在 mid 或指纹的第一处失配就断，错位只可能发生在断点之后，而断点之后会
    // 整段重建指纹。前缀通过后两者必然对齐。
    function fingerprintsOf(session: any) {
        if (!(session._fps instanceof Map)) session._fps = new Map();
        return session._fps;
    }

    function resetFingerprints(session: any, list: any) {
        const fps = new Map();
        const messages = list || [];
        for (let i = 0; i < messages.length; i++) fps.set(i, messageFingerprint(messages[i]));
        session._fps = fps;
        return fps;
    }

    // 写盘失败时把日志记账恢复到写前状态，保证下一次持久化会重试这批消息。
    function snapshotLogState(session: any) {
        return {
            mids: Array.isArray(session._mids) ? session._mids.slice() : [],
            archivedMids: Array.isArray(session._archivedMids) ? session._archivedMids.slice() : [],
            logCreated: !!session._logCreated,
            logMeta: session._logMeta ? Object.assign({}, session._logMeta) : session._logMeta,
            needsRewrite: !!session._needsRewrite,
            fps: session._fps instanceof Map ? new Map(session._fps) : null,
        };
    }

    function restoreLogState(session: any, state: any) {
        session._mids = state.mids;
        session._archivedMids = state.archivedMids;
        session._logCreated = state.logCreated;
        session._logMeta = state.logMeta;
        session._needsRewrite = state.needsRewrite;
        session._fps = state.fps;
    }

    // 追加式日志不会自动覆盖已落盘的消息。消息首次落盘后被就地修改（审批对象的
    // pending → approved/denied/failed、自动放行来源等）时调用这里：把该消息从
    // 「已持久化前缀」里摘出，下一次 persistSession 会在它的位置断开公共前缀，
    // 发 truncate 截掉旧事件后按当前状态重追加，避免 JSONL 永远留着旧状态
    // （如分类器放行来源、用户裁定结果丢失，或残留「pending」）。
    function invalidateMessage(session: any, message: any) {
        if (!session || session._loadError) return;
        if (!message || typeof message !== 'object' || message.status === 'streaming') return;
        if (!Array.isArray(session.messages) || !Array.isArray(session._mids)) return;
        const index = session.messages.indexOf(message);
        if (index < 0 || index >= session._mids.length) return; // 从未落盘的消息无需失效
        const mid = textOf(message._mid);
        if (mid && session._mids[index] === mid) session._mids[index] = '';
    }

    // 附件落盘带 workspace：新会话带附件时图片/视频先于正文 header 落盘，
    // 桶归属（Go 侧按工作区短哈希分桶）只能由调用方传入。
    async function saveImageFile(sessionId: any, workspace: any, image: any) {
        if (!image || typeof image !== 'object') return;
        if (!image.data || image.file) return;
        if (!backend.AISessionSaveImage) return; // 旧后端：保留内嵌 base64，不丢图
        const rel = await backend.AISessionSaveImage(
            sessionId,
            safeImageName(image),
            'data:' + (image.mime || 'image/png') + ';base64,' + image.data,
            textOf(workspace),
        );
        if (rel) image.file = rel;
    }

    // 会话视频落盘（<id>/videos/）：与图片同构，只是换 Go 绑定与安全名。
    async function saveVideoFile(sessionId: any, workspace: any, video: any) {
        if (!video || typeof video !== 'object') return;
        if (!video.data || video.file) return;
        if (!backend.AISessionSaveVideo) return; // 旧后端：保留内嵌 base64，不丢视频
        const rel = await backend.AISessionSaveVideo(
            sessionId,
            safeVideoName(video),
            'data:' + (video.mime || 'video/mp4') + ';base64,' + video.data,
            textOf(workspace),
        );
        if (rel) video.file = rel;
    }

    async function prepareImages(session: any, messages: any) {
        for (const message of messages || []) {
            if (!message) continue;
            if (Array.isArray(message.images)) {
                for (const image of message.images) {
                    try {
                        await saveImageFile(session.id, session.workspace, image);
                    } catch (e) {
                        // 落盘失败时保留 base64，事件里继续内嵌，保证图片不丢。
                    }
                }
            }
            if (Array.isArray(message.videos)) {
                for (const video of message.videos) {
                    try {
                        await saveVideoFile(session.id, session.workspace, video);
                    } catch (e) {
                        // 落盘失败时保留 base64，事件里继续内嵌，保证视频不丢。
                    }
                }
            }
        }
    }

    function syncMids(session: any, list: any, archivedList: any) {
        const mids = Array.isArray(session._mids) ? session._mids : [];
        // mid 占用检查：同一条 mid 只许一个位置持有（重复 mid 会卡死前缀比对，见
        // fingerprintsOf 注释）。消息自带 mid 被前面占过、或旧账本 mids[index] 已被占
        // 时，分配新 mid，不继承。
        const used = new Set();
        const next = list.map((message: any, index: any) => {
            let mid = textOf(message && message._mid);
            if (!mid || used.has(mid)) {
                const legacy = mids[index];
                mid = legacy && !used.has(legacy) ? legacy : newMid();
                if (message && typeof message === 'object') message._mid = mid;
            }
            used.add(mid);
            return mid;
        });
        session._mids = next;
        const archivedUsed = new Set(next);
        const archivedMids: any[] = [];
        for (const message of archivedList || []) {
            let mid = textOf(message && message._mid);
            if (!mid || archivedUsed.has(mid)) {
                mid = newMid();
                if (message && typeof message === 'object') message._mid = mid;
            }
            archivedUsed.add(mid);
            archivedMids.push(mid);
        }
        session._archivedMids = archivedMids;
    }

    // 整份重写的事件装配：header + meta + summary + 归档（a:1）+ live。
    // 归档必须随载荷落盘——其中「已落盘为归档态」的部分（_archivedMids 登记过的前缀）
    // 在重写前已由 ensureArchivedSpilled + adoptVacuumSpill 搬进 sidecar 并清出内存，
    // 这里编码的只剩「尚未落盘为归档态」的尾部（本次压缩刚切进来、vacuum 看不见的）；
    // 若 vacuum 失败（spill=null，未 adopt），内存归档原样全量编码——与旧路径等价，数据不丢。
    // 任何情况下都不得把内存归档从载荷里排除：排除 = 把 vacuum 看不见的消息从磁盘抹掉
    // （审查发现的 P0，曾在此处用 excludeArchived 丢过刚压缩的消息）。
    function buildRewriteEvents(session: any) {
        const messages = Array.isArray(session.messages) ? session.messages : [];
        const archived = Array.isArray(session.archived) ? session.archived : [];
        syncMids(session, messages, archived);
        const events: any[] = [encodeSessionHeader(session)];
        session._logCreated = true;
        session._needsRewrite = false;
        session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
        if (session.summary) events.push(encodeMetaEvent({summary: session.summary}));
        // 审计事件（S5）：整份重写是「按内存快照重建」，不显式搬过来的话历史会被物理删除
        // （压缩 / 归档对齐 / 迁移都会走这里，与 Go vacuum 保留 extLines 必须同口径）。
        // 顺序对齐 vacuum：header / meta 之后、消息之前。
        if (session._audit) {
            for (const kind of ['turns', 'tools', 'approvals', 'agents']) {
                for (const event of session._audit[kind] || []) events.push(event);
            }
        }
        archived.forEach((message: any, index: any) => {
            // mids 条目可能被 invalidateMessage 清空：回退到消息自带的 _mid，整份重写时不能丢消息。
            const event = encodeMessageEvent(message, session._archivedMids[index] || textOf(message && message._mid), true);
            if (event) events.push(event);
        });
        messages.forEach((message: any, index: any) => {
            const event = encodeMessageEvent(message, session._mids[index] || textOf(message && message._mid), false);
            if (event) events.push(event);
        });
        // 整份重写后磁盘内容与内存一致：指纹表按当前消息重建。
        resetFingerprints(session, messages);
        return events;
    }

    // ---------- 归档出栈（S3 重写收窄的前提，复用 Go vacuum） ----------

    // 重写之前把主文件里「已落盘为归档态」的消息搬进 sidecar（Go AISessionVacuum 幂等：
    // 已整理过的会话只搬增量）。失败（另一窗口占用 / 磁盘错误 / 旧后端缺绑定）返回 null，
    // 调用方不 adopt，重写按旧路径全量编码内存归档——数据不丢，只是不瘦身。
    async function ensureArchivedSpilled(session: any) {
        if (!(session.archived || []).length || !backend.AISessionVacuum) return null;
        try {
            return await backend.AISessionVacuum(session.id, true) || null;
        } catch (e) {
            return null;
        }
    }

    // vacuum 成功后的内存对账。关键不变量：_archivedMids 登记的条目 = 「磁盘上已是归档态」
    // 的消息（loadOne/hydrate/reload 从重放建立；commitCompact 在 append 成功后登记；
    // buildRewriteEvents 的 syncMids 在重写落盘后重建）。vacuum 搬走的正是磁盘归档态全集，
    // 因此只清登记过的前缀；未登记的尾部是刚切进归档、尚未落盘的消息——清掉就是丢消息
    // （vacuum 只搬磁盘归档态，看不见这些尾部）。主文件已被 Go 重写，stat 基线必须刷新，
    // 否则本窗口误判「另一窗口写过」触发多余重读。
    async function adoptVacuumSpill(session: any, result: any) {
        if (!session || !result) return;
        const archived = Array.isArray(session.archived) ? session.archived : [];
        const registered = Math.min(archived.length, Math.max(0, (session._archivedMids || []).length));
        session.archived = archived.slice(registered);
        session._archivedMids = [];
        const sidecarLines = Math.max(0, Number(result.sidecarLines) || 0);
        if (sidecarLines || !session._archiveSidecarTotal) session._archiveSidecarTotal = sidecarLines;
        await refreshStat(session);
    }

    // 新会话的第一条事件必须是 header；之后只追加事件行。
    function ensureHeaderEvent(session: any, events: any) {
        if (session._logCreated || !events.length) return events;
        events.unshift(encodeSessionHeader(session));
        session._logCreated = true;
        session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
        return events;
    }

    function metaForWrite(session: any) {
        // 缺省兜底值不许覆盖磁盘旧值：会话对象可能来自残缺副本（占位 / 读盘失败 / 重读替换），
        // 而 buildSessionMeta 对每个字段都兜底，直接写会把 scope/profileId/modelId/worktree/
        // archivedUsage 一起写成"合法缺省值"并永久固化（四个字段同时丢）。
        return preserveSuspiciousMeta(buildSessionMeta(session), session._metaDisk, {
            session,
            worktreeCleared: session._worktreeCleared === true,
            archivedUsageCleared: session._archivedUsageCleared === true,
        });
    }

    // 跟随对象生命周期，避免仅主会话有进展时反复传输和重写整份续跑快照。
    const savedRuns = new WeakMap<object, string>();
    function separateAgentRuns(session:any,meta:any) {
        return session._metaDisk?.agentRunsSlot != null || !!(meta.agentRuns?.length && backend.AISessionWriteMetaWithRuns);
    }

    async function hydrateAgentRuns(session: any) {
        // 只读根会话的轻量目录。正文在用户打开具体子代理时再分页取。
        if (backend.AISessionListAgentHistory) {
            try {
                const entries = await backend.AISessionListAgentHistory(session.id);
                const rows = [];
                for (const raw of entries || []) {
                    try {
                        const row = JSON.parse(raw);
                        if (row?.rootSessionId===session.id && typeof row.id==='string' && row.id.startsWith('sub-')) rows.push(row);
                    } catch { continue; } // 单条索引损坏不妨碍其余任务
                }
                session._agentHistory = rows;
            } catch (error) {
                onError(new Error('子代理执行记录目录读取失败。' + String(error)),session.id);
            }
        }
        if (session._metaDisk?.agentRunsSlot == null || session.agentRuns?.length) return;
        try {
            const raw = JSON.parse(await backend.AISessionReadAgentRuns(session.id));
            if (!Array.isArray(raw)) throw new Error('快照格式无效');
            session.agentRuns = normalizeAgentRuns(raw);
            savedRuns.set(session, JSON.stringify(session.agentRuns));
        } catch (error) {
            // 快照损坏不应锁死主会话；仅更新主会话时仍保留磁盘引用。
            onError(new Error('子代理续跑快照读取失败：' + String(error)),session.id);
        }
    }

    async function writeMetaIfChanged(session: any, force: any) {
        if (session.sideChatMode === 'unsupported') return;
        const meta = metaForWrite(session);
        const signature = metaSignature(meta);
        if (!force && !session._agentRunsCleared && signature === session._metaSig) return;
        session.updatedAt = Date.now();
        meta.updatedAt = session.updatedAt;
        const {json, external} = prepareSessionMeta(meta,separateAgentRuns(session,meta));
        if (external) {
            const runs = meta.agentRuns ? JSON.stringify(meta.agentRuns) : session._agentRunsCleared ? '[]' : '';
            // 只有成功回执中的槽号才是磁盘现状。保留会话内存中的完整快照。
            meta.agentRunsSlot = await backend.AISessionWriteMetaWithRuns(session.id, json, savedRuns.get(session) === runs ? '' : runs);
            delete meta.agentRuns;
            if (runs) savedRuns.set(session, runs);
        } else {
            await backend.AISessionWriteMeta(session.id, json);
        }
        if (!meta.agentRuns && !session.agentRuns?.length && (!external || savedRuns.get(session)==='[]')) {
            delete session._agentRunsCleared;
        }
        session._metaSig = signature;
        if (meta.advisorModelRef !== (session._metaDisk?.advisorModelRef || '') ||
            meta.advisorReasoningLevel !== (session._metaDisk?.advisorReasoningLevel || '')) {
            session._advisorWrittenAt = Date.now();
        }
        // 本次写下去的就是磁盘现状：后续兜底以它为旧值（避免二次读盘，也避免读到并发写入）
        session._metaDisk = meta;
        // 本窗口真正写 meta 的时刻：磁盘全量重读（applyLoadedSessions）据此判断
        // 「这个会话的 meta 是本轮读盘开始之后我改的」，从而保留内存版本而不是被更早
        // 的磁盘快照回滚。只是内存字段，不进 meta.json。
        session._metaWrittenAt = Date.now();
        // 落过盘了：面板打开时的 meta 对账靠它区分「新建还没写完」和「别处删了」
        session._unsaved = false;
    }

    function canSkipStubPersist(session: any) {
        // 写入未结束时，内存里的签名可能还是旧值。把本次状态交给串行队列复核。
        if (hasPendingWrite(session.id) || lastErrors.has(textOf(session.id))) return false;
        try {
            return metaSignature(metaForWrite(session)) === session._metaSig;
        } catch {
            // 元数据异常交给原有写队列记录，避免预检中断其他会话的保存。
            return false;
        }
    }

    // 增量持久化：按 _mid 找共同前缀，截断后追加新消息。
    const pendingPersists = new Set();

    // 同一会话已有排队中的持久化任务时直接复用：任务执行时才读最新状态，
    // 高频 persistSessions（每个工具轮）不会把队列堆长。
    function persistSession(session: any) {
        if (!session || !session.id) return Promise.resolve();
        // 首发预检会暂时登记会话。其他会话触发的全表保存不能把失败稿变成空历史。
        if (session.sideChatMode === 'unsupported' || (session._sending && session.sideChatMode === 'work' &&
            !session.messages?.some((m:any)=>m.role==='user' && !m.sideInherited && m.kind!=='sidechat-context'))) return Promise.resolve();
        if (session._loadError) return Promise.resolve(); // 正文没读出来时禁止写，避免覆盖磁盘历史
        try {
            requireBackend();
        } catch (e) {
            return Promise.reject(e);
        }
        // 懒加载占位会话（正文还没读上来）：内存里的 messages 是空的，走日志重写会把历史抹平。
        // 只允许写 meta（标题 / 未读 / 置顶 / 待办 / 归档态都在里面）。
        if (session._stub) {
            if (canSkipStubPersist(session)) return Promise.resolve();
            return enqueue(session.id, async () => {
                // 基线由 toStubs 按读盘时的 meta 记好：没真改过就不写（否则每次 persistSessions
                // 都会给几十个占位各写一次 meta.json）
                await writeMetaIfChanged(session, false);
            });
        }
        // 对账本身可能失败，不能让从未进入任务体的写入永久占用合并标记。
        if (unresolved.has(session.id)) return enqueue(session.id, () => runPersistSession(session));
        if (pendingPersists.has(session.id)) return Promise.resolve();
        pendingPersists.add(session.id);
        return enqueue(session.id, async () => {
            pendingPersists.delete(session.id);
            await runPersistSession(session);
        });
    }

    async function runPersistSession(session: any) {
        if (!session || !session.id || session.sideChatMode === 'unsupported') return;
        if (session._loadError) return;
        const state = snapshotLogState(session);
        const messages = Array.isArray(session.messages) ? session.messages : [];
        const archived = Array.isArray(session.archived) ? session.archived : [];
        const mids = Array.isArray(session._mids) ? session._mids : [];
        const archivedMids = Array.isArray(session._archivedMids) ? session._archivedMids : [];
        if (session._needsRewrite || archived.length !== archivedMids.length) {
            // 归一化丢过消息 / 归档在不经过 archive() 的情况下被改动：整份重写，保证日志与内存一致。
            await prepareImages(session, archived.concat(messages));
            // S3 重写收窄：先把磁盘归档出栈到 sidecar，再只写 live；出栈失败回退旧路径。
            const spill = await ensureArchivedSpilled(session);
            await adoptVacuumSpill(session, spill);
            try {
                const events = buildRewriteEvents(session);
                await backend.AISessionRewrite(session.id, encodeSessionLines(events));
            } catch (e) {
                restoreLogState(session, state);
                throw e;
            }
            await writeMetaIfChanged(session, true);
            await refreshStat(session);
            return;
        }
        await prepareImages(session, messages);
        const events: any[] = [];
        if (!session._logCreated) {
            // 新会话的正文以 header 开头；先落 header 再算标题补丁，避免重复的 meta 事件。
            events.push(encodeSessionHeader(session));
            session._logCreated = true;
            session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
        }
        const logMeta: {title?: unknown; workspace?: unknown} = session._logMeta && typeof session._logMeta === 'object' ? session._logMeta : {};
        const patch: Record<string, any> = {};
        if (textOf(session.title) !== textOf(logMeta.title)) patch.title = textOf(session.title);
        if (textOf(session.workspace) !== textOf(logMeta.workspace)) patch.workspace = textOf(session.workspace);
        if (Object.keys(patch).length) {
            events.push(encodeMetaEvent(patch));
            session._logMeta = Object.assign({}, logMeta, patch);
        }
        let common = 0;
        const fps = fingerprintsOf(session);
        // 前缀要 mid 与指纹都对上才算「已落盘」：就地改过状态的消息会让前缀在这里断开，
        // 下面 truncate 后按当前内容重追加（见 messageFingerprint 的说明）。指纹按位置取
        // （fps.get(common)），重复 mid 不能像 mid 键表那样把前缀永久卡在一条上。
        while (common < mids.length && common < messages.length &&
               textOf(messages[common] && messages[common]._mid) === mids[common] &&
               fps.get(common) === messageFingerprint(messages[common])) {
            common++;
        }
        if (common < mids.length) {
            events.push(encodeTruncateEvent(common));
            for (let i = common; i < mids.length; i++) fps.delete(i);
            mids.length = common;
        }
        // 追加段的 mid 占用检查：前缀段已持有的 mid 不许再被后面的消息继承
        // （重复 mid 会同时污染重放对账与前缀比对，见 fingerprintsOf 注释）。
        const usedMids = new Set(mids.slice(0, common).filter(Boolean));
        for (let i = common; i < messages.length; i++) {
            const message = messages[i];
            if (!message || typeof message !== 'object') continue;
            if (message.status === 'streaming') break;
            let mid = textOf(message._mid);
            if (!mid || usedMids.has(mid)) {
                mid = newMid();
                message._mid = mid;
            }
            usedMids.add(mid);
            mids[i] = mid;
            fps.set(i, messageFingerprint(message));
            const event = encodeMessageEvent(message, mid, false);
            if (event) events.push(event);
        }
        try {
            session._mids = mids;
            session._fps = fps;
            if (events.length) {
                ensureHeaderEvent(session, events);
                // allowCreate 用进门时的快照：新会话首落盘此处 _logCreated 已被上面的
                // header unshift 置 true，再用它取反会把首落盘也当成扇出写（allowCreate
                // =false），目录缺失 → session-gone 死循环（ed23473 引入，02:17 实测炸）。
                await backend.AISessionAppend(session.id, encodeSessionLines(events), !state.logCreated);
            }
        } catch (e) {
            restoreLogState(session, state);
            throw e;
        }
        const wrote = events.length > 0;
        await writeMetaIfChanged(session, wrote);
        // 只有真的写了日志才刷新 _logStat；meta-only 的扇出写不额外打一次 Wails 往返。
        if (wrote) await refreshStat(session);
    }

    // 归档必须先于调用方裁剪 messages 执行：这里捕获裁剪前的快照，
    // 保证被移动的消息先落进日志，再追加 archive 事件。
    // 三个「整份重写日志」的入口（归档 / 清空 / 重写）绝不能作用在懒加载占位上：占位的
    // messages 是空的，重写等于把历史抹平。对应 dsh 那条「根本没有 save 整个会话的 API」——
    // 我们这边 rewrite 能力还在，所以把护栏钉在入口。调用方一律先 hydrateSession 再进来。
    function requireBody(session: any) {
        if (session?.sideChatMode === 'unsupported') throw new Error('侧聊格式不受支持，禁止重写');
        if (session && session._stub) {
            throw new Error('会话正文尚未加载，禁止改写磁盘历史（' + session.id + '）');
        }
        // 正文读取失败（超限拒载 / IO 失败）的会话同理：_stub 已被清掉，但 messages 与
        // 磁盘历史不是一个东西——拿它整份重写 = 用残缺内容覆盖真源。
        if (session && session._loadError) {
            throw new Error('会话正文读取失败，禁止改写磁盘历史（' + session.id + '）');
        }
    }

    // 压缩专用。写队列只在收到本次追加回执后发布裁剪，保留普通保存的错误通知。
    function commitCompact(session: any, selection: number | any[], summary: any, valid: () => boolean, publish: () => void) {
        requireBackend();
        requireBody(session);
        return enqueue(session.id, async () => {
            requireBody(session);
            if (!valid()) throw new Error('压缩目标已变化');
            await runPersistSession(session);
            const count = typeof selection === 'number' ? selection : selection.length;
            const originalMids = session._mids.slice();
            const persisted: any[] = session.messages.slice(0, originalMids.length);
            const selected = Array.isArray(selection) ? new Set(selection) : null;
            const messages = selected ? [...selected, ...persisted.filter((m: any) => !selected.has(m))] : persisted;
            const mids = selected ? messages.map(m => m._mid) : originalMids;
            if (selected && (selected.size !== count || messages.length !== persisted.length ||
                persisted.some((m: any, i: number) => m._mid !== originalMids[i])))
                throw new Error('归档消息与落盘记录不一致');
            const sourceOnly = count === 0 && session.sideSource && !session.summary?.sideSourceCovered &&
                summary?.sideSourceCovered === true && summary.text?.trim();
            if (!valid() || (count < 1 && !sourceOnly) || count >= mids.length || session._needsRewrite)
                throw new Error('历史尚未完整保存，已取消压缩');
            const origin = summary.turnOrigin;
            if (origin && !origin.mid) {
                for (let index = count - 1; index >= 0; index--) {
                    const m = messages[index];
                    if (m.role !== 'user' || m.steer || m.app || m.notice || m.systemNote ||
                        Number(m.turnStartedAt || m.ts) !== origin.startedAt) continue;
                    summary.turnOrigin = {...origin, mid: mids[index]};
                    break;
                }
            }
            summary.checkpointId = newMid();
            if (summary.continuity) {
                // runPersistSession 已为同一前缀的消息分配最终 mid，重建引用并随归档单次提交。
                summary.continuity = archiveContinuity({...session, messages},count,summary.checkpointId);
                if (summary.continuity?.unsafe) throw new Error('未决操作无法安全归档，原记录未变更。');
            }
            const prior = session.archivedUsage ? [] : (session.archived || []);
            summary.archivedUsage = addArchivedUsage(session.archivedUsage, prior.concat(messages.slice(0, count)));
            summary.retainedThrough = mids.at(-1);
            // 与 Go aiSessionMetaLimit 一致，按实际 UTF-8 字节数判断，不能先追加再发现 meta 必然失败。
            const preview = metaForWrite({...session, summary, archivedUsage: summary.archivedUsage,
                archived: (session.archived || []).concat(messages.slice(0, count)).slice(-AI_ARCHIVE_LIMIT),
                messages: messages.slice(count).concat(session.messages.slice(persisted.length)), updatedAt: Date.now()});
            const {external} = prepareSessionMeta(preview,separateAgentRuns(session,preview),true);
            if (external && !backend.AISessionWriteMetaWithRuns)
                throw new Error('当前版本缺少子代理快照存储接口，未归档。');
            // 跨活动组时将选中消息排在前面，与 archive 事件一次原子替换。
            // 仅编码已落盘段，流式占位不写入；旧协议重放和 vacuum 无需理解新事件。
            const events = selected ? buildRewriteEvents({...session, messages, _mids: mids}) : [];
            events.push(encodeArchiveEvent(count, summary));
            const line = encodeSessionLines(events);
            // 使用发起写盘时的指纹，避免把等待回执期间的子代理回写误判为已保存。
            const saved = new Map<number, string>();
            messages.slice(count).forEach((m: any, i: number) => saved.set(i,
                selected ? messageFingerprint(m) : session._fps.get(i + count)));
            const apply = () => {
                session._archivedMids = (session._archivedMids || []).concat(mids.slice(0, count));
                session._mids = mids.slice(count);
                publish();
                session._fps = saved;
            };
            const key = textOf(session.id);
            const original = selected ? persisted : persisted.slice(0, count);
            const reconcile = async () => {
                const log = await backend.AISessionRead(session.id);
                const replay = replaySessionLog(log);
                if (replay.summary?.checkpointId !== summary.checkpointId) {
                    if (replay.messages.length !== mids.length ||
                        replay.messages.some((m: any, i: number) => m._mid !== originalMids[i]))
                        throw new Error('归档结果不明，请重新加载会话');
                    unresolved.delete(key);
                    return;
                }
                if (original.some((m: any, i: number) => session.messages[i] !== m))
                    throw new Error('归档前缀已变化，请重新加载会话');
                apply();
                unresolved.delete(key);
            };
            try {
                if (selected) await backend.AISessionRewrite(session.id, line);
                else await backend.AISessionAppend(session.id, line, false);
            } catch (error) {
                unresolved.set(key, reconcile);
                try {
                    await reconcile();
                } catch (cause) {
                    throw Object.assign(new Error('压缩提交待核对，请重新加载会话。' + String(cause)), {pendingCompactCommit:true});
                }
                if (session.summary !== summary) throw error;
                await writeMetaIfChanged(session, true);
                await refreshStat(session);
                return;
            }
            apply();
            await writeMetaIfChanged(session, true);
            await refreshStat(session);
        }, true);
    }

    function resetSession(session: any) {
        if (!session || !session.id) return;
        requireBackend();
        requireBody(session);
        return enqueue(session.id, async () => {
            const state = snapshotLogState(session);
            try {
                session._mids = [];
                session._archivedMids = [];
                session._fps = new Map();
                const events: any[] = [encodeSessionHeader(session)];
                if (session.summary) events.push(encodeMetaEvent({summary: session.summary}));
                await backend.AISessionRewrite(session.id, encodeSessionLines(events));
                session._logCreated = true;
                session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
                // 清空的语义是「抹掉全部消息」：归档 sidecar 若保留，重启后归档卡会凭
                // 侧车探测复活。用户显式发起的销毁，与 Remove 同级（旧后端尽力而为）；
                // 侧车计数只在删除成功后才归零（失败保留旧值，避免 UI 短暂矛盾）。
                if (backend.AIArtifactClear) await backend.AIArtifactClear(session.id);
                if (backend.AISessionArchiveClear) {
                    try {
                        await backend.AISessionArchiveClear(session.id);
                        session._archiveSidecarTotal = 0;
                    } catch (e) {}
                }
            } catch (e) {
                restoreLogState(session, state);
                throw e;
            }
            session.agentRuns = [];
            session._agentHistory = [];
            savedRuns.delete(session);
            if (session._metaDisk) delete session._metaDisk.agentRunsSlot;
            await writeMetaIfChanged(session, true);
            if (backend.AISessionClearAgentHistory) await backend.AISessionClearAgentHistory(session.id);
            await refreshStat(session);
        });
    }

    function rewriteSession(session: any) {
        if (!session || !session.id) return;
        requireBackend();
        requireBody(session);
        return enqueue(session.id, async () => {
            const state = snapshotLogState(session);
            try {
                await prepareImages(session, (session.archived || []).concat(session.messages || []));
                // S3 重写收窄：迁移/归一化场景同样先出栈归档再只写 live。
                const spill = await ensureArchivedSpilled(session);
                await adoptVacuumSpill(session, spill);
                const events = buildRewriteEvents(session);
                await backend.AISessionRewrite(session.id, encodeSessionLines(events));
            } catch (e) {
                restoreLogState(session, state);
                throw e;
            }
            await writeMetaIfChanged(session, true);
            await refreshStat(session);
        });
    }

    // 启动读盘并发度：每个会话都要整份重放 JSONL（几十个会话、单个几 MB 时串行 await
    // 叠加 Wails 往返能把面板空白拖到好几秒）。6 路足够摊平 IO，也不至于让 WebView
    // 同时持有过多大字符串；结果按下标回填，顺序与原串行实现一致。
    const LOAD_CONCURRENCY = 6;

    // ---------- 超限自动整理（方案 §5.2 S2：256 MB 从「拒绝服务」改为「打开即自动整理」） ----------

    // 读正文；撞上 session-too-large: 时自动 AISessionVacuum（唯一自动写盘路径，理由链
    // 见方案 §5.2）后重读。错误对象带三类标记供拒载卡片分流：
    //   tooLarge    —— 稳定前缀命中（超限家族）
    //   tidyFailed  —— 自动整理执行失败（磁盘错误 / 另一窗口占用）→ 卡片「重试整理」
    //   liveDominant —— 整理后 live 段自身仍超限（真空角落）→ 卡片「临时加载」
    async function readBodyAutoTidy(id: any) {
        let text = '';
        try {
            text = await backend.AISessionRead(id);
            return {text, tidy: null};
        } catch (e) {
            const msg = String(((e as Error)?.message) || e);
            const tooLarge = tidyError(msg, {tooLarge: msg.startsWith(SESSION_TOO_LARGE_PREFIX)});
            if (!tooLarge.tooLarge || !backend.AISessionVacuum) throw tooLarge;
            let tidy: any = null;
            try {
                tidy = await backend.AISessionVacuum(id, false);
            } catch (vacuumErr) {
                throw tidyError('自动整理失败：' + String(((vacuumErr as Error)?.message) || vacuumErr),
                    {tooLarge: true, tidyFailed: true});
            }
            if (tidy && tidy.liveDominant) {
                tooLarge.liveDominant = true;
                tooLarge.tidyResult = tidy;
                throw tooLarge;
            }
            try {
                text = await backend.AISessionRead(id);
            } catch (retryErr) {
                const retryMsg = String(((retryErr as Error)?.message) || retryErr);
                const isTooLarge = retryMsg.startsWith(SESSION_TOO_LARGE_PREFIX);
                throw tidyError(retryMsg, {
                    tooLarge: isTooLarge,
                    liveDominant: isTooLarge, // 已整理过仍超限 = live 主导
                    tidyResult: tidy,
                });
            }
            return {text, tidy};
        }
    }

    // 归档侧车记账：自动整理成功时用 vacuum 统计；否则在 stat 报告 sidecar 存在时探测一次
    // 总数。混合态（vacuum 过又压缩过）下内存归档非空也要探测——侧车历史与内存归档互不
    // 重叠，消费点按「侧车 + 内存」合并展示，少探测会把侧车历史藏没（审查发现的 P1）。
    async function syncArchiveSidecarMeta(session: any, tidy: any) {
        if (!session || !session.id) return;
        if (tidy && typeof tidy.sidecarLines === 'number') {
            session._archiveSidecarTotal = Math.max(0, Number(tidy.sidecarLines) || 0);
            return;
        }
        const stat = session._logStat;
        if (!stat) return;
        if (!stat.archiveExists) {
            session._archiveSidecarTotal = 0;
            return;
        }
        if (!backend.AISessionReadArchive) return;
        try {
            const page = await backend.AISessionReadArchive(session.id, 0, 0);
            session._archiveSidecarTotal = Math.max(0, Number(page && page.total) || 0);
        } catch (e) {
            // 探测失败不阻塞加载：卡片与对话框按需再试。
        }
    }

    // 分页读回 sidecar 归档（消费点共用）：返回消息数组与总数；offset 语义与
    // Go AISessionReadArchive 一致（非空事件行）。
    async function readArchivedPage(id: any, offset: any, limit: any) {
        if (!backend.AISessionReadArchive) return {messages: [], total: 0};
        const page = await backend.AISessionReadArchive(id, Math.max(0, offset || 0), Math.max(0, limit || 0));
        const events = Array.isArray(page && page.events) ? page.events : [];
        const replay = events.length ? replaySessionLog(events.join('\n') + '\n') : replaySessionLog('');
        await hydrateImages({id, archived: replay.archived});
        return {
            messages: replay.archived || [],
            nextOffset: Number.isSafeInteger(page?.nextOffset) ? Number(page.nextOffset) : offset + events.length,
            complete: typeof page?.complete === 'boolean' ? page.complete : offset + events.length >= Number(page?.total || 0),
            generation: typeof page?.generation === 'string' ? page.generation : undefined,
            total: Math.max(0, Number(page && page.total) || 0),
        };
    }

    async function loadOne(meta: any, normalizeSession: any) {
        let replay = replaySessionLog('');
        let loadError = '';
        let loadErrorFlags: any = null;
        let bodyText = '';
        let tidy: any = null;
        try {
            const read = await readBodyAutoTidy(meta.id);
            bodyText = read.text;
            tidy = read.tidy;
            replay = replaySessionLog(bodyText);
        } catch (e) {
            loadError = ((e as Error)?.message) || String(e);
            loadErrorFlags = e;
        }
        const combined = Object.assign({}, meta, {
            messages: replay.messages,
            archived: replay.archived,
            archivedUsage: replay.summary?.archivedUsage ?? meta.archivedUsage,
            summary: replay.summary?.checkpointId ? replay.summary : meta.summary ?? replay.summary,
        });
        const session = normalizeSession ? normalizeSession(combined) : combined;
        if (!session) return null;
        // 磁盘 meta 快照：写盘兜底用（缺省兜底值不许覆盖它，见 writeMetaIfChanged）
        session._metaDisk = meta;
        if (!loadError) await hydrateAgentRuns(session);
        // 载入自愈：重复 mid 改配新 mid（历史脏数据就地收敛），并标记整份重写把磁盘上的
        // 冗余复印行物理清掉——不标记的话日志永远瘦不回来（事故，300 MB 会话）。
        const midDupes = dedupeMessageMids(session.messages, newMid);
        // 归一化可能丢掉无效消息，_mids 必须按归一化后的消息顺序重建，否则索引错位会触发重复追加。
        session._mids = (session.messages || []).map((message: any) => textOf(message && message._mid));
        session._archivedMids = (session.archived || []).map((message: any) => textOf(message && message._mid));
        // 刚读出来的消息就是磁盘状态，指纹按当前内容建立基线。
        resetFingerprints(session, session.messages);
        session._logMeta = {title: textOf(meta.title), workspace: textOf(meta.workspace)};
        session._logCreated = !!replay.header;
        // 重放折叠掉的同类 dedupeKey 旧注入（droppedTransient>0）也要整份重写：
        // 内存已不含这些条目，不重写的话磁盘 JSONL 里的冗余行永远清不掉。
        session._needsRewrite = !!session._recovered || midDupes > 0 || (session.messages || []).length !== replay.messages.length || replay.droppedTransient > 0;
        session.updatedAt = Number(meta.updatedAt) || Number(meta.createdAt) || 0;
        session._loadError = loadError;
        session._tidyFailed = !!(loadErrorFlags && loadErrorFlags.tidyFailed);
        session._liveDominant = !!(loadErrorFlags && loadErrorFlags.liveDominant);
        session._metaSig = metaSignature(buildSessionMeta(session));
        await hydrateImages(session);
        await refreshStat(session);
        await syncArchiveSidecarMeta(session, tidy);
        if (tidy && onTidy) {
            try {
                onTidy(meta.id, tidy);
            } catch (e) {}
        }
        return session;
    }

    // 历史临时会话档案（meta.temp，功能已移除）：落盘只作留档，列表里不该出现——启动加载与
    // 磁盘重读一律滤掉，否则旧档案会在升级后重新冒出来。仍保留 includeTemp 诊断出口（测试用）。
    function keepMeta(meta: any, includeTemp: any) {
        if (!meta || !meta.id) return false;
        if (!includeTemp && meta.temp === true) return false;
        return true;
    }

    async function loadAll(normalizeSession: any, opts: any) {
        requireBackend();
        const includeTemp = !!(opts && opts.includeTemp);
        let metas: any[] = [];
        try {
            metas = await backend.AISessionList();
        } catch (e) {
            throw e;
        }
        const parsed: any[] = [];
        for (const item of metas || []) {
            let meta: any = null;
            try {
                meta = JSON.parse(item);
            } catch (e) {
                continue;
            }
            if (keepMeta(meta, includeTemp)) parsed.push(meta);
        }
        const loaded = new Array(parsed.length).fill(null);
        let cursor = 0;
        async function worker() {
            while (cursor < parsed.length) {
                const index = cursor++;
                const meta = parsed[index];
                // 单个会话读坏不影响整轮加载：与串行的 loadError 语义一致
                try {
                    loaded[index] = await loadOne(meta, normalizeSession);
                } catch (e) {
                    loaded[index] = null;
                }
            }
        }
        const workers: any[] = [];
        const lanes = Math.min(LOAD_CONCURRENCY, parsed.length);
        for (let i = 0; i < lanes; i++) workers.push(worker());
        await Promise.all(workers);
        return loaded.filter(Boolean);
    }

    // ---------- 懒加载：先只要 meta，正文按需补 ----------
    // 列表页只用到 meta（标题/时间/条数/未读/置顶/工作区/待办/摘要…），正文整份重放是启动
    // 几十个会话时的主要开销。启动先 loadMetas 画列表，正文交给 hydrateSession 按需补。

    async function loadMetas(opts: any) {
        requireBackend();
        const includeTemp = !!(opts && opts.includeTemp);
        const raw = await backend.AISessionList();
        const metas: any[] = [];
        for (const item of raw || []) {
            let meta: any = null;
            try {
                meta = JSON.parse(item);
            } catch (e) {
                continue;
            }
            if (keepMeta(meta, includeTemp)) metas.push(meta);
        }
        return metas;
    }

    // 把单个占位会话的正文就地补上：对象引用不变（列表、桥、通知里拿的都是同一个对象）。
    // 失败时退化成「正文不可用」：清掉占位标记 + 打 _loadError（等于禁止写盘），由既有错误 UI 兜住。
    // 把 meta 列表变成「占位会话」：只有列表字段，正文待 hydrateSession 补。
    // normalizeSession 由调用方给（与启动读盘同一套字段归一），保证两条路径形状一致。
    function toStubs(metas: any, normalizeSession: any) {
        const out: any[] = [];
        for (const meta of metas || []) {
            const session = normalizeSession ? normalizeSession(meta, out.length) : Object.assign({}, meta);
            if (!session) continue;
            session._stub = true;
            // 占位会话只有 meta：它就是磁盘现状，写盘兜底以它为准（见 writeMetaIfChanged）
            // 日志尺寸来自本次列表 stat，不属于持久化 meta。
            const {_historyBytes, _hasMedia, ...diskMeta} = meta;
            session._hasMedia = _hasMedia === true;
            session._metaDisk = diskMeta;
            session._historyBytes = Math.max(0,Number(_historyBytes) || 0);
            session._msgCount = Math.max(0, Number(meta.messageCount) || 0);
            session._archivedCount = Math.max(0, Number(meta.archivedCount) || 0);
            // 排序键缓存：占位没有正文，列表的时间与顺序只能读 meta 里的结束时间 / 轮次起点
            session._turnTs = Math.max(0, Number(meta.turnTs) || 0);
            session._endTs = Math.max(0, Number(meta.endTs) || 0);
            session._metaSig = metaSignature(buildSessionMeta(session));
            out.push(session);
        }
        return out;
    }

    // toStubs 的逆操作：把已水合会话退回占位形态，只留 meta，正文回落到「点开再读」。
    // 用于 LRU 淘汰（见 ai-panel.js 的 evictColdSessions）——内存里已水合的会话数超过上限时，
    // 最久没看的几个退回 stub，避免「点开过就永久驻留」（638 MB 磁盘数据驻留成 3 GB JS 对象）。
    // 与 toStubs 同口径：条数与排序键先算好写进缓存字段，列表渲染（sessionMessageCount /
    // sessionActivityTs）才不会跳位；正文相关索引全部丢弃，图片 base64 随 messages 一起释放。
    // 幂等：已是占位 / 安全闸不过一律返回 false，调用方据此决定是否真的淘汰掉。
    function stubSession(session: any) {
        if (!canStub(session)) return false;
        // 排序键必须在清空 messages **之前**现算：sessionTurnStartTs / sessionEndTs 都要遍历正文。
        const msgCount = Math.max(0, Array.isArray(session.messages) ? session.messages.length : 0);
        const archivedCount = Math.max(0, Array.isArray(session.archived) ? session.archived.length : 0);
        const turnTs = Math.max(0, sessionTurnStartTs(session) || 0);
        const endTs = Math.max(0, sessionEndTs(session) || 0);
        session.messages = [];
        session.archived = [];
        // 正文派生索引：重放时按当前消息重建，回退后没有意义，一并释放（_fps 是每会话一个 Map）。
        delete session._mids;
        delete session._archivedMids;
        delete session._fps;
        delete session._audit;
        delete session._recovered;
        delete session._logMeta;
        delete session._logCreated;
        session._historyBytes = (Number(session._logStat?.size) || 0) + (Number(session._logStat?.archiveSize) || 0);
        delete session._logStat;
        delete session._needsRewrite;
        delete session._loadError;
        delete session._tidyFailed;
        delete session._liveDominant;
        // 占位形态的列表缓存（与 toStubs 同名同义）
        session._msgCount = msgCount;
        session._archivedCount = archivedCount;
        session._turnTs = turnTs;
        session._endTs = endTs;
        session._stub = true;
        // 仅释放已保存的快照。若其他字段尚未落盘，不能把它们记成新基线。
        if (session._metaDisk?.agentRunsSlot != null && savedRuns.has(session) &&
            session._metaSig === metaSignature(buildSessionMeta(session))) {
            delete session.agentRuns;
            savedRuns.delete(session);
            session._metaSig = metaSignature(buildSessionMeta(session));
        }
        return true;
    }

    // 回退成占位的安全闸：任一条命中即拒绝。宁可内存停在当前水位，也不冒丢数据的风险。
    function canStub(session: any) {
        if (!session || !session.id) return false;
        if (session._stub) return false;              // 已经是占位
        if (session._loadError) return false;         // 正文残缺：重读仍会失败，且回退等于把「读取失败」伪装成「没读过」
        if (session._needsRewrite) return false;      // 内存与磁盘不一致，回退会丢还没落盘的改动
        if (session.turnInFlight || lastErrors.has(textOf(session.id))) return false;
        if (session._unsaved) return false;           // 新会话从未落盘，回退等于丢数据
        if (hasPendingWrite(session.id)) return false;    // 有排队/执行中的写盘任务
        if (replayInflight.has(session.id)) return false; // 整份重读尚未完成，不能清空正文
        // 空正文没什么可省的，但回退会让 isVirginSession 判不出「没动过」（它见 _stub 直接 false），
        // 空会话「切走即删」的清理因此失效——空会话一律不碰。
        const live = Array.isArray(session.messages) ? session.messages.length : 0;
        const archived = Array.isArray(session.archived) ? session.archived.length : 0;
        if (!live && !archived) return false;
        // 写队列空闲不代表正文已落盘。与增量保存共用 mid 和指纹，覆盖尚未入队的追加、
        // 截断及就地审批。归档若还在搬迁中也不释放。
        if ((session._mids?.length ?? 0) !== live || (session._archivedMids?.length ?? 0) !== archived) return false;
        if (live && !(session._fps instanceof Map)) return false;
        for (let i = 0; i < live; i++) {
            const message = session.messages[i];
            if (message?.status === 'streaming' || textOf(message?._mid) !== session._mids[i] ||
                session._fps.get(i) !== messageFingerprint(message)) return false;
        }
        for (let i = 0; i < archived; i++) {
            if (textOf(session.archived[i]?._mid) !== session._archivedMids[i]) return false;
        }
        return true;
    }

    // 单会话整份重放 in-flight 去重（补水与整份重读共用）：启动批量补水
    // （hydrateSessions）、面板按需补水（ensureSessionLoaded）、另一窗口写入触发的
    // reloadSession / reloadSessionForce 都可能同时盯上同一个会话。两份整份 JSONL
    // 重放对大文件是成倍 IO，后完成的那份还会覆盖先完成的内存状态与写入基线。
    // 存的是 {session, promise}：同一 id 但**换了对象**（applyLoadedSessions 整体替换
    // 数组）时不能复用别人那份 promise——那会让「我这次补水」返回 true 而自己仍是占位。
    // 这种情况排到它后面单独补自己（串行，不并发）。
    const replayInflight = new Map(); // id -> {session, promise}

    function withReplaySlot(session: any, kind: any, task: any) {
        const running = replayInflight.get(session.id);
        // 只有「同一对象 + 同一意图」才复用彼此的结果：hydrate 的 promise 不能当 reload 用
        //（reload 语义是「磁盘已经变了，重读一次」，复用补水结果会读到旧内容）。
        if (running && running.session === session && running.kind === kind) return running.promise;
        const base = running ? running.promise.catch(() => false) : Promise.resolve(false);
        const promise = base.then(task);
        const entry = {session, kind, promise};
        replayInflight.set(session.id, entry);
        const clear = () => {
            if (replayInflight.get(session.id) === entry) replayInflight.delete(session.id);
        };
        promise.then(clear, clear);
        return promise;
    }

    function hydrateSession(session: any) {
        if (!session || !session.id) return Promise.resolve(false);
        if (!session._stub) return Promise.resolve(true);
        return withReplaySlot(session, 'hydrate', () => hydrateStubSession(session));
    }

    async function hydrateStubSession(session: any) {
        // 排队期间可能已被别人补水（同一对象的上一个 job 成功），或已被淘汰
        if (!session._stub) return true;
        requireBackend();
        // 读前先记一次基线：读完之后再取的 stat 会把「读的过程中别人写入的内容」算进
        // 我方基线，后续的交接检查就会误判「一致」，一次就地改写（truncate）会把对方
        // 那几条从重放序列里裁掉。用读前的 stat 作基线，让下一次握手必然发现差异。
        const statBefore = await statOf(session.id);
        let replay = replaySessionLog('');
        let tidy: any = null;
        try {
            const read = await readBodyAutoTidy(session.id);
            tidy = read.tidy;
            replay = replaySessionLog(read.text);
        } catch (e) {
            delete session._stub;
            delete session._msgCount;
            delete session._archivedCount;
            session._loadError = ((e as Error)?.message) || String(e);
            session._tidyFailed = !!(e && (e as SessionTidyError).tidyFailed);
            session._liveDominant = !!(e && (e as SessionTidyError).liveDominant);
            return false;
        }
        const messages = replay.messages.map(normalizeMessage).filter(Boolean);
        // 附件也属于正文。预读、重复点击和发送共用重放任务，不能提前暴露半成品。
        const archived = replay.archived || [];
        await hydrateImages({id: session.id, messages, archived});
        await hydrateAgentRuns(session);
        session.messages = messages;
        session.archived = archived;
        if (replay.summary?.archivedUsage) session.archivedUsage = replay.summary.archivedUsage;
        if ((!session.summary || replay.summary?.checkpointId) && replay.summary) session.summary = replay.summary;
        if (session.pendingCompact && !takeCompactIntent(session, session.pendingCompact)) setCompactIntent(session, null);
        session._recovered = messages.some((message: any) => message && message._recovered);
        // 崩溃尾部闭合（S5）：有 turn/start 没有 turn/close，说明上次没走完收尾（进程被杀 /
        // 关窗 / 断电）。补一条 reason=crash 的 close，让日志自洽——「这一轮为什么没有结束
        // 标记」不用再靠猜，回放侧也能直接统计崩溃次数。写失败只记诊断，下次载入会再补。
        // 两条载入路径（reload / hydrate）都要补，重复补同一条是幂等的（close 覆盖 close）。
        // 载入时记下审计事件，供下一次整份重写原样搬回去（否则重写即丢历史）。
        session._audit = replay.audit || null;
        if (replay.header) {
            for (const turnId of interruptedTurnIds(replay)) {
                appendAuditEvent(session.id, encodeTurnEvent(turnId, 'close', 'crash')).catch(() => {});
            }
        }
        // 载入自愈：重复 mid 改配新 mid 并标记重写（同 loadOne，事故收敛）。
        const midDupes = dedupeMessageMids(messages, newMid);
        // 归一化可能丢掉无效消息，_mids 必须按归一化后的顺序重建，否则索引错位会重复追加。
        session._mids = messages.map((message: any) => textOf(message && message._mid));
        session._archivedMids = session.archived.map((message: any) => textOf(message && message._mid));
        resetFingerprints(session, messages);
        session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
        session._logCreated = !!replay.header;
        // 重放折叠掉的同类 dedupeKey 旧注入也要整份重写（与 loadOne 同理，清磁盘冗余）。
        session._needsRewrite = !!session._recovered || midDupes > 0 || messages.length !== replay.messages.length || replay.droppedTransient > 0;
        session._metaSig = metaSignature(buildSessionMeta(session));
        await refreshStat(session);
        // 读前读后不一致 = 读的过程中有人写过：基线退回读前，让下一次交接检查
        // （startSessionTurn 的 sameLogStat）必然发现差异并先重读，而不是把对方那几条
        // 吸收进我方基线（后续 truncate 会把它们裁掉）。
        // 例外：本次若发生了自动整理（tidy），文件变小是本进程 vacuum 造成的，不是别的
        // 窗口写的——refreshStat 后的小 stat 才是正确基线。退回会把整理结果误判成并发写，
        // 徽标继续显示「超限」，交接协议反复 reload，最终把内存旧历史整份写回磁盘。
        if (!tidy && statBefore && session._logStat && !sameLogStat(statBefore, session._logStat)) {
            session._logStat = statBefore;
        }
        await syncArchiveSidecarMeta(session, tidy);
        delete session._stub;
        delete session._msgCount;
        delete session._archivedCount;
        if (tidy && onTidy) {
            try {
                onTidy(session.id, tidy);
            } catch (e) {}
        }
        return true;
    }

    // 多个会话并发补水（启动的热会话用）。返回补成功的条数。
    async function hydrateSessions(list: any) {
        const targets = (list || []).filter((session: any) => session && session._stub);
        let cursor = 0;
        let done = 0;
        async function worker() {
            while (cursor < targets.length) {
                const index = cursor++;
                try {
                    if (await hydrateSession(targets[index])) done++;
                } catch (e) {}
            }
        }
        const lanes = Math.min(LOAD_CONCURRENCY, targets.length);
        const workers: any[] = [];
        for (let i = 0; i < lanes; i++) workers.push(worker());
        await Promise.all(workers);
        return done;
    }

    // refreshStat 刷新会话正文的磁盘基线；交接协议比较它判断“另一个窗口写过”。
    async function refreshStat(session: any) {
        if (!session || !session.id || !backend.AISessionStat) return null;
        try {
            session._logStat = await backend.AISessionStat(session.id) || null;
        } catch (e) {
            session._logStat = null;
        }
        return session._logStat;
    }

    // 只取 stat、不写基线（读前的基线快照用）：接口缺失或失败一律 null。
    async function statOf(id: any) {
        if (!id || !backend.AISessionStat) return null;
        try {
            return await backend.AISessionStat(id) || null;
        } catch (e) {
            return null;
        }
    }

    // reloadSession 在拿到回合租约、发现日志 stat 与内存基线不一致时整份重放。
    // 不能只追加：retry/edit 的 truncate 依赖 _mids 与磁盘一致，旧前缀会截掉
    // 另一个窗口已经提交的消息。
    // 与补水共用同一把按会话的整份重放锁（hydrate / reload / reloadForce 三者互斥）：
    // 两条入口并行读同一会话，后完成的那份会用旧快照覆盖新内容与写入基线。
    function reloadSession(session: any) {
        if (!session || !session.id) return Promise.resolve(false);
        return withReplaySlot(session, 'reload', () => reloadSessionInner(session));
    }

    async function reloadSessionInner(session: any) {
        requireBackend();
        // 读前基线：读完后取的 stat 会把「读的过程中别人写入的内容」算进我方基线，
        // 后续交接检查就会误判「一致」。用读前的 stat 作基线，让下一次握手必然发现差异。
        const statBefore = await statOf(session.id);
        let tidy: any = null;
        let bodyText = '';
        try {
            const read = await readBodyAutoTidy(session.id);
            tidy = read.tidy;
            bodyText = read.text;
        } catch (e) {
            // 重读撞上超限（另一窗口写入把正文推过了上限）：标记后交给拒载卡片，
            // 不把错误吞成「重读成功」。
            session._loadError = ((e as Error)?.message) || String(e);
            session._tidyFailed = !!(e && (e as SessionTidyError).tidyFailed);
            session._liveDominant = !!(e && (e as SessionTidyError).liveDominant);
            throw e;
        }
        // 已有会话读到空日志 = 已被另一窗口删除；不能当成“新会话”重放，
        // 否则 _logCreated 被清掉，下一次 Append 会把目录重建出来。
        if (!bodyText && session._logCreated) {
            throw Object.assign(new Error('session-gone: 会话已被删除'), {code: 'session-gone'});
        }
        await applySessionReplay(session, replaySessionLog(bodyText));
        session._loadError = '';
        session._tidyFailed = false;
        session._liveDominant = false;
        await hydrateImages(session);
        await refreshStat(session);
        // 与 hydrateStubSession 同口径：vacuum 自身改小文件不是并发写，保留整理后的新基线。
        if (!tidy && statBefore && session._logStat && !sameLogStat(statBefore, session._logStat)) {
            session._logStat = statBefore;
        }
        await syncArchiveSidecarMeta(session, tidy);
        if (tidy && onTidy) {
            try {
                onTidy(session.id, tidy);
            } catch (e) {}
        }
        return true;
    }

    // 真空角落的「临时加载」（方案 §5.4）：live 段自身超限时用户显式要求整份读入，
    // 载入后可正常对话，压缩一次即回归常态。与 reloadSession 共用装配。
    function reloadSessionForce(session: any) {
        if (!session || !session.id) return Promise.resolve(false);
        return withReplaySlot(session, 'reload-force', () => reloadSessionForceInner(session));
    }

    async function reloadSessionForceInner(session: any) {
        requireBackend();
        const statBefore = await statOf(session.id);
        const bodyText = await backend.AISessionReadForce(session.id);
        if (!bodyText && session._logCreated) {
            throw Object.assign(new Error('session-gone: 会话已被删除'), {code: 'session-gone'});
        }
        await applySessionReplay(session, replaySessionLog(bodyText));
        session._loadError = '';
        session._tidyFailed = false;
        session._liveDominant = false;
        await hydrateImages(session);
        await refreshStat(session);
        if (statBefore && session._logStat && !sameLogStat(statBefore, session._logStat)) {
            session._logStat = statBefore;
        }
        await syncArchiveSidecarMeta(session, null);
        return true;
    }

    // 重放结果装配（reloadSession / reloadSessionForce / hydrate 的公共尾部）。
    async function applySessionReplay(session: any, replay: any) {
        await hydrateAgentRuns(session);
        const messages = replay.messages.map(normalizeMessage).filter(Boolean);
        session.messages = messages;
        session.archived = replay.archived || [];
        if (replay.summary?.archivedUsage) session.archivedUsage = replay.summary.archivedUsage;
        if (replay.summary) session.summary = replay.summary;
        if (session.pendingCompact && !takeCompactIntent(session, session.pendingCompact)) setCompactIntent(session, null);
        session._recovered = messages.some((message: any) => message && message._recovered);
        // 崩溃尾部闭合（S5）：有 turn/start 没有 turn/close，说明上次没走完收尾（进程被杀 /
        // 关窗 / 断电）。补一条 reason=crash 的 close，让日志自洽——「这一轮为什么没有结束
        // 标记」不用再靠猜，回放侧也能直接统计崩溃次数。写失败只记诊断，下次载入会再补。
        // 两条载入路径（reload / hydrate）都要补，重复补同一条是幂等的（close 覆盖 close）。
        // 载入时记下审计事件，供下一次整份重写原样搬回去（否则重写即丢历史）。
        session._audit = replay.audit || null;
        if (replay.header) {
            for (const turnId of interruptedTurnIds(replay)) {
                appendAuditEvent(session.id, encodeTurnEvent(turnId, 'close', 'crash')).catch(() => {});
            }
        }
        // 载入自愈：重复 mid 改配新 mid 并标记重写（同 loadOne，事故收敛）。
        const midDupes = dedupeMessageMids(messages, newMid);
        // 归一化可能丢掉无效消息，_mids 必须按归一化后的顺序重建。
        session._mids = messages.map((message: any) => textOf(message && message._mid));
        session._archivedMids = session.archived.map((message: any) => textOf(message && message._mid));
        resetFingerprints(session, messages);
        session._logMeta = {title: textOf(session.title), workspace: textOf(session.workspace)};
        session._logCreated = !!replay.header;
        // 重放折叠掉的同类 dedupeKey 旧注入也要整份重写（与 loadOne 同理，清磁盘冗余）。
        session._needsRewrite = !!session._recovered || midDupes > 0 || messages.length !== replay.messages.length || replay.droppedTransient > 0;
        session._metaSig = metaSignature(buildSessionMeta(session));
        delete session._stub;
        delete session._msgCount;
        delete session._archivedCount;
    }

    // sameLogStat 供交接协议比较 AISessionStat 与内存基线。
    function sameLogStat(a: any, b: any) {
        // 任一为 null 表示「基线未知」：不当成「相同」，强制走一次重读（fail-safe）。
        if (!a || !b) return false;
        if (!!a.exists !== !!b.exists) return false;
        if (!a.exists) return true;
        if (Number(a.size) !== Number(b.size)) return false;
        // 纳秒优先：毫秒精度下「同一毫秒内、同尺寸」的两次写入会被判成没变，
        // 交接协议于是跳过重读，后续 truncate 就按旧前缀裁掉别人的新增。
        // 老后端只给 mtimeMs 时退回毫秒比较（不会更糟）。
        const leftNs = Number(a.mtimeNs);
        const rightNs = Number(b.mtimeNs);
        if (leftNs > 0 && rightNs > 0) return leftNs === rightNs;
        return Number(a.mtimeMs) === Number(b.mtimeMs);
    }

    // 活动消息参与请求、编辑与分支复制，发布正文前必须读齐。压缩历史仅在展示或导出时读取。
    const mediaWaiters: Array<() => void> = [];
    let mediaSlots = 3;
    async function readMedia(id: string, item: any, name: string, video: boolean) {
        if (mediaSlots) mediaSlots--;
        else await new Promise<void>(resolve => mediaWaiters.push(resolve));
        try {
            const url = video ? await backend.AISessionReadVideo(id, name) : await backend.AISessionReadImage(id, name);
            const index = textOf(url).indexOf('base64,');
            if (index >= 0) item.data = textOf(url).slice(index + 7);
        } catch {
            // 单个附件丢失不阻塞其他消息，保留 file 供重试。
        } finally {
            const next = mediaWaiters.shift();
            if (next) next();
            else mediaSlots++;
        }
    }

    async function hydrateImages(session: any) {
        const jobs: Promise<void>[] = [];
        const id = session.id;
        function schedule(items: any[], video: boolean, defer: boolean) {
            if (!Array.isArray(items) || !(video ? backend.AISessionReadVideo : backend.AISessionReadImage)) return;
            for (const item of items) {
                if (!item?.file || item.data) continue;
                const name = textOf(item.file).replace(video ? /^videos[\\/]/ : /^images[\\/]/, '');
                if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue;
                const read = () => readMedia(id, item, name, video);
                if (defer) registerArchiveMedia(item, read);
                else jobs.push(read());
            }
        }
        for (const message of session.messages || []) {
            schedule(message?.images, false, false);
            schedule(message?.videos, true, false);
        }
        for (const message of session.archived || []) {
            // 元素卡在构造时按名称认领截图。
            schedule(message?.images, false, !message?.attachments?.length);
            schedule(message?.videos, true, true);
        }
        await Promise.all(jobs);
    }

    async function removeSession(id: any) {
        requireBackend();
        await flush();
        const result = await backend.AISessionDelete(id);
        // 会话级产物随会话一起删（ai-artifacts/<会话 id>/）：正文都没了，指针必然失效，
        // 留着只是磁盘垃圾。清理失败不影响删除本身。
        if (backend.AIArtifactClear) {
            try {
                await backend.AIArtifactClear(id);
            } catch (e) {}
        }
        return result;
    }

    async function removeAll() {
        requireBackend();
        await flush();
        if (!backend.AISessionDeleteAll) throw new Error('当前版本缺少批量删除接口');
        const result = await backend.AISessionDeleteAll();
        if (backend.AIArtifactClearAll) {
            try {
                await backend.AIArtifactClearAll();
            } catch (e) {}
        }
        return result;
    }

    // 手动「瘦身归档」（右键入口，≥16 MB 显示）：force vacuum + 内存对账 + 整份重读。
    // 调用方必须先确认该会话没有在跑的回合（流式消息不落盘，重放会把它从内存里甩掉）。
    function vacuumSessionArchive(session: any) {
        if (!session || !session.id) return Promise.resolve(null);
        requireBackend();
        if (!backend.AISessionVacuum) return Promise.reject(new Error('当前版本缺少会话整理接口：AISessionVacuum'));
        return enqueue(session.id, async () => {
            const result = await backend.AISessionVacuum(session.id, true);
            await adoptVacuumSpill(session, result);
            if (result && result.changed) await reloadSession(session);
            return result;
        });
    }

    // 归档侧车分页读回（归档卡 / 对话框 / 导出的消费通道）。
    function readArchivePage(id: any, offset: any, limit: any) {
        return readArchivedPage(id, offset, limit);
    }

    // appendAuditEvent：单条审计事件直接追加（S5）。
    //
    // 与 persistSession 的区别：那条路走「整份快照对比 + 批量事件」，重且会带出消息改写；
    // 审计事件是纯追加，不参与快照对比，所以单独一条通道，代价是一次 enqueue。
    // 必须留在本作用域：它依赖这里的 enqueue（写队列串行化——否则审计行可能落在整份
    // 重写之前被覆盖）与 onError（诊断出口）。
    // allowCreate=false 只保证「不改桶归属」，不保证「不建文件」；调用方需自行确认会话
    // 日志已存在（面板侧按 session._logCreated 判），否则可能出现没有 header 的日志文件。
    function appendAuditEvent(sessionId: any, event: any) {
        const id = textOf(sessionId);
        if (!id || !event) return Promise.resolve();
        const lines = encodeSessionLines([event]);
        if (!lines) return Promise.resolve();
        return enqueue(id, async () => {
            try {
                await backend.AISessionAppend(id, lines, false);
            } catch (e) {
                // 审计事件是尽力而为：写不进去不影响对话主流程，只记诊断。
                onError(e,id);
            }
        });
    }

    return {
        loadAll,
        loadMetas,
        toStubs,
        stubSession,
        canStub,
        hydrateSession,
        hydrateSessions,
        persistSession,
        invalidateMessage,
        commitCompact,
        resetSession,
        rewriteSession,
        removeSession,
        removeAll,
        flush,
        whenIdle,
        refreshStat,
        reloadSession,
        reloadSessionForce,
        vacuumSessionArchive,
        readArchivePage,
        readArchiveTail: async (id: string, cap: number) => (await loadSidecarArchived(backend, id, cap)).messages,
        sameLogStat,
        hydrateImages,
        newMid,
        appendAuditEvent,
        trackAgentHistory,
    };
}

// ---------- 对话日志自动落盘（方案 M3 从 ai-panel.js 搬入） ----------
// Markdown 构建（含工具 / ask / 图片附件）+ 图片归档 + 400ms 防抖后按会话串行排队。
// 目录定位（应用数据 ai-logs）、配置开关与审批文案（askStateLabel / askResultText）
// 由宿主注入——本模块不碰面板闭包。
/**
 * createAIConversationLog 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AIConversationLogDeps = {
    onIdle?: () => void;
    askResultText: (...args: any[]) => any;
    askStateLabel: (...args: any[]) => any;
    backend: any;
    ensureLogDir: (...args: any[]) => any;
    flash: (...args: any[]) => any;
    getConfig: (...args: any[]) => any;
    joinPath: (...args: any[]) => any;
    notifyFailure: (...args: any[]) => any;
    persistSessions: (...args: any[]) => any;
};

// 压缩记录明细：只进对话日志（溯源用），界面与模型上下文都不展示这些数字。
function compactDetailLines(summary: any): string[] {
    const s = summary && typeof summary === 'object' ? summary : null;
    const t = s && s.trigger && typeof s.trigger === 'object' ? s.trigger : null;
    if (!t) return [];
    const n = (v: any) => Number(v) || 0;
    const kindLabels: Record<string, string> = {auto: '自动触发', manual: '手动触发', ai: 'AI 请求'};
    const causeLabels: Record<string, string> = {manual: '手动', ai: 'AI 请求', auto: '自动', overflow: '超窗恢复', threshold: '达到阈值'};
    const causes = Array.isArray(t.causes) ? t.causes.map((k: string) => causeLabels[k] || k).filter(Boolean) : [];
    const out: string[] = ['### 压缩记录', ''];
    const head: string[] = [];
    if (n(s.createdAt)) head.push('时间：' + new Date(n(s.createdAt)).toLocaleString());
    head.push('触发：' + (kindLabels[t.kind] || t.kind || '未知'));
    if (causes.length) head.push('原因：' + causes.join('、'));
    if (t.model) head.push('模型：' + t.model + (t.profileName ? '（' + t.profileName + '）' : ''));
    if (t.instruction) head.push('用户指令：' + t.instruction);
    out.push('- ' + head.join(' · '));
    out.push('- 归档 ' + n(t.archived ?? s.before?.archived) + ' 条' +
        (n(s.before?.messages) ? '（压缩前共 ' + n(s.before?.messages) + ' 条）' : '') +
        ' · 保留 ' + n(t.retained) + ' 条');
    const meta: string[] = [];
    if (n(t.windowSize)) meta.push('窗口 ' + n(t.windowSize));
    if (n(t.threshold)) meta.push('阈值 ' + Math.round(n(t.threshold) * 100) + '%');
    if (t.limits && typeof t.limits === 'object') {
        meta.push('软线 ' + n(t.limits.soft) + ' / 硬线 ' + n(t.limits.hard) + ' / 目标 ' + n(t.limits.target));
    }
    out.push('- 上下文：压前约 ' + n(t.estimate) + ' tokens → 压后约 ' + n(t.after) + ' tokens（释放 ' +
        Math.max(0, n(t.estimate) - n(t.after)) + '）' + (meta.length ? ' · ' + meta.join(' · ') : ''));
    const sum: string[] = [];
    if (n(t.maxTokens)) sum.push('上限 ' + n(t.maxTokens) + ' tokens');
    if (n(t.retainBudget)) sum.push('保留预算 ' + n(t.retainBudget) + ' tokens');
    sum.push('请求 ' + n(t.requests) + ' 次');
    sum.push(t.auxiliaryTokens ? '摘要用量 ' + n(t.auxiliaryTokens) + ' tokens' : '摘要用量未返回');
    if (n(t.elapsedMs)) sum.push('耗时 ' + (n(t.elapsedMs) / 1000).toFixed(1) + ' 秒');
    out.push('- 摘要：' + sum.join(' · '));
    const tail: string[] = [];
    if (t.degraded || s.coverage?.degraded) tail.push('摘要已降级（保留前一份）');
    if (s.cutKind) tail.push('切分=' + (s.cutKind === 'tool-group' ? '工具组' : '用户回合'));
    if (s.coverage?.truncated) tail.push('转录已截断（' + n(s.coverage.chars) + ' 字符）');
    if (s.archiveKey) {
        tail.push('归档副本 ' + s.archiveKey + (s.archiveTruncated
            ? '（保存头尾；全文 ' + n(s.archiveBytes) + ' 字节）' : '（全文 ' + n(s.archiveBytes) + ' 字节）'));
    } else {
        tail.push('无独立归档副本');
    }
    out.push('- ' + tail.join(' · '));
    return out;
}

export function createAIConversationLog(ctx: AIConversationLogDeps) {
    const backend = ctx.backend || {};
    const getConfig = ctx.getConfig;
    const ensureLogDir = ctx.ensureLogDir;
    const persistSessions = ctx.persistSessions;
    const flash = ctx.flash;
    const notifyFailure = typeof ctx.notifyFailure === 'function' ? ctx.notifyFailure : () => {};
    const askStateLabel = ctx.askStateLabel;
    const askResultText = ctx.askResultText;
    const joinPath = ctx.joinPath;

    let logSaveErrorShown = false;
    const logTimers = new Map();
    const logWriters = new Map<string, {pending: any}>();

    function logTimestamp(ts: any) {
        return new Date(Number(ts) || Date.now()).toLocaleString();
    }

    function logTruncate(text: any, max: any) {
        const value = textOf(text);
        if (value.length <= max) return value;
        return value.slice(0, max) + '\n…（已截断 ' + (value.length - max) + ' 字符）';
    }

    function appendAskMarkdown(lines: any, ask: any) {
        if (!ask) return;
        (ask.questions || []).forEach((question: any, index: any) => {
            lines.push('问题 ' + (index + 1) + '：' + question.question, '');
            for (const option of question.options || []) {
                lines.push('- ' + option.label + (option.recommended ? '（推荐）' : '') +
                    (option.description ? ' — ' + option.description : ''));
            }
            const answer = (ask.answers || []).find((item: any) => item.id === question.id) || {};
            const selected = Array.isArray(answer.selected) ? answer.selected : [];
            if (selected.length) lines.push('回答：' + selected.join('、'));
            if (answer.custom) lines.push('补充：' + answer.custom);
            if (!selected.length && !answer.custom) lines.push('回答：（未回答）');
            lines.push('');
        });
        const result = askResultText(ask);
        if (result) lines.push('状态：' + askStateLabel(ask) + ' · ' + result, '');
    }

    function appendLogMessage(lines: any, message: any, level: any) {
        if (!message || !message.role) return;
        if (message.role === 'user') {
            if (message.kind === 'model-switch') {
                if (message.content) lines.push('> ' + message.content, '');
                return;
            }
            const images = (message.images || []).map(aiNormalizeImage).filter(Boolean);
            const videos = (message.videos || []).filter((video: any) => video && (video.data || video.file));
            if (!message.content && !images.length && !videos.length) return;
            lines.push(level + ' 用户 · ' + logTimestamp(message.ts), '');
            if (message.content) lines.push(message.content, '');
            for (const image of images) {
                if (image.logFile) lines.push('![图片](<' + image.logFile + '>)', '');
            }
            for (const video of videos) {
                lines.push('（视频附件：' + (video.file || video.name || 'video') + '）', '');
            }
            return;
        }
        if (message.role === 'tool') {
            lines.push(level + ' 工具：' + (message.name || 'tool') + ' · ' + (message.status || 'done'), '');
            if (message.arguments) lines.push('参数：`' + logTruncate(message.arguments, 4000) + '`', '');
            if (message.ask) appendAskMarkdown(lines, message.ask);
            lines.push('```text', logTruncate(message.content || '（无输出）', 50000), '```', '');
            return;
        }
        if (!message.content && !message.reasoning && !(message.toolCalls || []).length && !message.error) return;
        lines.push(level + ' AI' + (message.model ? '（' + message.model + '）' : '') + ' · ' + logTimestamp(message.ts), '');
        if (message.turnMs) lines.push('用时：' + aiFormatDuration(message.turnMs), '');
        if (message.reasoning) {
            lines.push('<details>', '<summary>思考过程</summary>', '', message.reasoning, '', '</details>', '');
        }
        if (message.content) lines.push(message.content, '');
        if (Array.isArray(message.toolCalls) && message.toolCalls.length) {
            lines.push('工具调用：' + message.toolCalls.map((call: any) => call.name).filter(Boolean).join('、'), '');
        }
        if (message.usage && message.usage.totalTokens) {
            lines.push('tokens：输入 ' + (message.usage.promptTokens || 0) + ' · 输出 ' + (message.usage.completionTokens || 0) +
                ' · 合计 ' + message.usage.totalTokens, '');
        }
        if (message.status === 'error' && message.error) lines.push('> 错误：' + message.error, '');
    }

    // 对话日志的归档侧车预算：vacuum 后归档正文只存 sidecar（可能几十万条），自动落盘
    // 每轮都会跑，全量读回会把日志拖成巨文档。取最近的 ARCHIVE cap 条（时间序尾部，
    // 紧邻内存归档），更早的留给「导出 Markdown」（导出全量读回）。
    const LOG_SIDECAR_ARCHIVED_CAP = 200;

    function buildConversationLogMarkdown(session: any, archivedOverride: any, omittedArchived: any) {
        const config = getConfig();
        const lines = ['# ' + (session.title || 'AI 会话'), ''];
        lines.push('- 会话 ID：`' + session.id + '`');
        lines.push('- 创建时间：' + new Date(Number(session.createdAt) || Date.now()).toLocaleString());
        lines.push('- 最近更新：' + new Date().toLocaleString());
        const profile = config.profiles.find((item: any) => item.id === session.profileId);
        if (profile) lines.push('- 最后配置：' + profile.name + (profile.model ? '（' + profile.model + '）' : ''));
        lines.push('');
        if (session.summary && session.summary.text) {
            lines.push('## 会话摘要', '', session.summary.text, '');
            const details = compactDetailLines(session.summary);
            if (details.length) lines.push(...details, '');
        }
        // 归档 = sidecar 尾部（vacuum 前的历史）+ 内存归档（vacuum 后新增的压缩）。
        const archived = Array.isArray(archivedOverride)
            ? archivedOverride
            : (Array.isArray(session.archived) ? session.archived : []);
        if (archived.length) {
            lines.push('## 已归档消息（压缩前，不进入当前上下文）', '');
            const omitted = Math.max(0, Number(omittedArchived) || 0);
            if (omitted) {
                lines.push('> 另有 ' + omitted + ' 条更早的归档在会话侧车中，此处省略；完整历史用「导出 Markdown」。', '');
            }
            for (const message of archived) appendLogMessage(lines, message, '###');
            lines.push('');
        }
        lines.push('## 当前对话', '');
        for (const message of session.messages) appendLogMessage(lines, message, '###');
        if (Array.isArray(session.changes) && session.changes.length) {
            lines.push('', '## 变更记录', '');
            for (const change of session.changes) {
                lines.push('- `' + (change.relPath || change.path) + '` +' + change.added + ' −' + change.removed +
                    ' · ' + new Date(change.time).toLocaleString());
            }
        }
        return lines.join('\n');
    }

    async function saveConversationLog(session: any) {
        const config = getConfig();
        if (!config.logEnabled || !session) return;
        // 懒加载占位 / 正文读取失败的会话不能写 md 日志：正文取自内存 messages，
        // 此时它是空的或残缺的，而 SaveFile 是整份覆盖——同一路径（logFile 存在 meta 里）
        // 会被一份「只有标题」的文档盖掉。与 requireBody 同一套口径。
        if (session._stub || session._loadError || session.sideChatMode === 'unsupported') return;
        if (!backend.SaveFile || !backend.SaveDataURL) return;
        try {
            const dir = await ensureLogDir();
            if (!session.logFile) {
                session.logFile = aiSafeFileStem(session.title || 'AI 会话') + '-' + String(session.id).slice(-8) + '.md';
            }
            // S1 消费点接线：归档 = 内存 + sidecar 尾部（超过 cap 的部分注明省略）。
            const sidecar = await loadSidecarArchived(backend, session.id, LOG_SIDECAR_ARCHIVED_CAP);
            const memoryArchived = Array.isArray(session.archived) ? session.archived : [];
            const archived = sidecar.messages.concat(memoryArchived);
            const omitted = Math.max(0, sidecar.total - sidecar.messages.length);
            const messages = archived.concat(session.messages);
            const imagesDir = joinPath(dir, 'images');
            let imagesSaved = false;
            let imagesDirReady = false;
            for (const message of messages as Array<{role?: string; images?: unknown[]}>) {
                if (!message || message.role !== 'user' || !Array.isArray(message.images)) continue;
                for (let i = 0; i < message.images.length; i++) {
                    const original = message.images[i] as any;
                    if (!original?.logFile && !original?.data) await archiveMediaReaders.get(original)?.();
                    const image = aiNormalizeImage(original);
                    if (!image) continue;
                    if (image.data || !original?.file) message.images[i] = image;
                    if (!image.logFile && image.data) {
                        if (!imagesDirReady) {
                            if (backend.AIEnsureDir) await backend.AIEnsureDir(imagesDir);
                            imagesDirReady = true;
                        }
                        const name = aiSafeFileStem(String(session.id).slice(-16) + '-' + (image.id || aiNowId('img-')))
                            .replace(/\s+/g, '_').slice(0, 100) + '.' + aiImageExt(image.mime);
                        const rel = 'images/' + name;
                        await backend.SaveDataURL(joinPath(imagesDir, name), aiImageSrc(image));
                        image.logFile = rel;
                        imagesSaved = true;
                    }
                }
            }
            if (imagesSaved) persistSessions();
            const markdown = buildConversationLogMarkdown(session, archived, omitted);
            await backend.SaveFile(joinPath(dir, session.logFile), markdown, 'lf', false, 'utf-8');
            session.logSavedAt = Date.now();
            // 成功一次就复位：否则生命周期内第一次失败后，此后所有失败都静默，
            // 用户会以为日志一直在写。
            logSaveErrorShown = false;
            persistSessions();
        } catch (e) {
            if (!logSaveErrorShown) {
                logSaveErrorShown = true;
                const detail = String(((e as Error)?.message) || e);
                flash('对话日志保存失败：' + detail, true);
                // A 级：日志落盘失败意味着会话 Markdown 留存没写出去，需用户回来处理。
                notifyFailure('对话日志保存失败', detail, {key: 'log-save', kind: 'error'});
            }
        }
    }

    async function writeQueuedConversationLog(session: any) {
        if (session._stub || session._loadError || session.sideChatMode === 'unsupported') return;
        const sessionId = session.id;
        const writer = {pending: session};
        logWriters.set(sessionId, writer);
        try {
            while (writer.pending) {
                const next = writer.pending;
                writer.pending = null;
                await saveConversationLog(next).catch((error) => {
                    console.warn('对话日志写入任务异常', error);
                });
            }
        } finally {
            logWriters.delete(sessionId);
            ctx.onIdle?.();
        }
    }

    function queueLogSave(session: any) {
        if (!getConfig().logEnabled || !session || session._stub || session._loadError) return;
        const sessionId = session.id;
        const active = logWriters.get(sessionId);
        if (active) {
            // 每次保存都会重建整份日志，写入期间只保留最新一次待写请求。
            active.pending = session;
            return;
        }
        const existing = logTimers.get(sessionId);
        if (existing) clearTimeout(existing);
        logTimers.set(sessionId, setTimeout(() => {
            logTimers.delete(sessionId);
            void writeQueuedConversationLog(session);
        }, 400));
    }

    const hasPendingLog = (id: string) => logTimers.has(id) || logWriters.has(id);
    return {queueLogSave, saveConversationLog, buildConversationLogMarkdown, appendAskMarkdown, hasPendingLog};
}
