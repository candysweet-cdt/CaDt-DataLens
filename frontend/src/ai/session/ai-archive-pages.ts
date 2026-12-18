// 归档侧车缓存独立于活跃正文，但生命周期必须跟随安全淘汰。结束 IPC 和失效结果是两件事：
// Wails 不保证已经发出的读能取消，释放归档后仍要等那个 IPC 真实结束才让出读槽。
import type {SessionTranscriptMessage} from '../chat/ai-message-normalize.ts';

type ArchiveSession = {id: string; _archiveSidecarTotal?: number; _stub?: boolean};
export type ArchiveRead = {
    messages: SessionTranscriptMessage[];
    total: number;
    /** 底层消费的事件游标，不是归档消息条数。旧适配器尚无索引时兼容旧口径。 */
    nextOffset?: number;
    complete?: boolean;
    generation?: string;
};
export type AIArchivePagesDeps = {
    readPage: (id: string, offset: number, limit: number) => Promise<ArchiveRead>;
    limits: { pageSize: number; cacheBytes?: number };
    canRead: () => boolean;
    /** 候选若仍被其他消费宿主、后台任务或写盘持有，字节预算不能抢占它。 */
    // 受保护的会话通过 sessions 暴露，不让字节预算抢占。
    sessions: {isOpen: () => boolean; currentId: () => string; canEvict?: (id: string) => boolean};
    ui: {renderMessages: (keepScroll?: boolean) => void};
    // 临时页预算在 limits 内与其它归档上限一起配置。
};
export type AIArchivePageState = {
    messages: SessionTranscriptMessage[];
    total: number;
    loading: boolean;
    complete: boolean;
    error: string;
};
type Entry = AIArchivePageState & {
    owner: ArchiveSession;
    offset: number;
    generation: string;
    declared: number;
    bytes: number;
    blocked: boolean;
    changed: boolean;
    pending: Promise<AIArchivePageState | null> | null;
    fill: Promise<AIArchivePageState | null> | null;
};

const AUTO_FILL_MAX_PAGES = 50;
const ARCHIVE_READ_SLOTS = 2;
const ARCHIVE_BUDGET = 16 * 1024 * 1024;

function estimateBytes(messages: SessionTranscriptMessage[]) {
    // 归档对象来自 JSON 重放，不 stringify 复制正文，更不读媒体。UTF-16 长度加结构开销。
    let bytes = 0;
    for (const message of messages) {
        const pending: unknown[] = [message];
        while (pending.length) {
            const item = pending.pop();
            if (typeof item === 'string') bytes += item.length * 2 + 32;
            else if (item && typeof item === 'object') {
                bytes += 64;
                for (const name in item) {
                    if (!Object.hasOwn(item, name)) continue;
                    bytes += name.length * 2 + 32;
                    pending.push((item as Record<string, unknown>)[name]);
                }
            } else bytes += 8;
        }
    }
    return bytes;
}

export function createAIArchivePages(deps: AIArchivePagesDeps) {
    const pages = new Map<string, Entry>();
    type Waiter = {entry: Entry; run: () => void; skip: () => void; background: boolean};
    const waiters: Waiter[] = [];
    let reading = 0;
    let retained = 0;
    let disposed = false;
    const isCurrent = (entry: Entry) => !disposed && pages.get(entry.owner.id) === entry;
    function drop(id: string) {
        const entry = pages.get(id);
        if (!entry) return;
        pages.delete(id);
        retained -= entry.bytes;
        entry.bytes = 0;
        // 释放缓存引用，不改正在由对话框 / 调用者消费的已返回页。
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].entry !== entry) continue;
            const [waiter] = waiters.splice(i, 1);
            waiter.skip();
        }
    }
    function trim() {
        if (!deps.sessions.canEvict) return;
        const budget = deps.limits.cacheBytes ?? ARCHIVE_BUDGET;
        if (retained <= budget) return;
        for (const [id, entry] of pages) {
            if (id === deps.sessions.currentId() || entry.pending || entry.fill || !deps.sessions.canEvict(id)) continue;
            drop(id);
            if (retained <= budget) break;
        }
    }
    function pump() {
        while (reading < ARCHIVE_READ_SLOTS && waiters.length) {
            const front = waiters.findIndex(waiter => !waiter.background || waiter.entry.owner.id === deps.sessions.currentId());
            const [waiter] = waiters.splice(Math.max(0, front), 1);
            if (isCurrent(waiter.entry)) waiter.run();
            else waiter.skip();
        }
    }
    function paintIfVisible(entry: Entry) {
        if (!isCurrent(entry) || !deps.sessions.isOpen() || deps.sessions.currentId() !== entry.owner.id) return;
        try { deps.ui.renderMessages(true); } catch (error) { console.warn('归档视图刷新失败：', error); }
    }
    function getEntry(session: ArchiveSession) {
        if (!session || !session.id || session._stub || disposed || !deps.canRead()) return null;
        const declared = Math.max(0, Number(session._archiveSidecarTotal) || 0);
        let entry = pages.get(session.id);
        if (entry && entry.owner !== session) {
            drop(session.id);
            entry = undefined;
        }
        if (entry) {
            pages.delete(session.id);
            if (entry.declared < declared) {
                entry.blocked = false;
                entry.complete = false;
                entry.declared = declared;
            }
        } else {
            entry = {owner: session, offset: 0, generation: '', declared, bytes: 0,
                messages: [], total: declared, loading: false, complete: false,
                blocked: false, changed: false, error: '', pending: null, fill: null};
        }
        pages.set(session.id, entry);
        return entry;
    }
    function read(entry: Entry, quiet: boolean) {
        if (!isCurrent(entry)) return Promise.resolve(null);
        if (entry.pending) return entry.pending;
        if (entry.complete && !entry.error) return Promise.resolve(entry);
        const offset = entry.offset;
        entry.loading = true;
        entry.pending = new Promise<AIArchivePageState | null>(resolve => {
            waiters.push({entry, background: quiet, skip: () => resolve(null), run: () => {
                reading++;
                // 在这个微任务开始前 pending 已挂好。同步 throw 也经过同一收口，不占死 IPC 槽。
                void Promise.resolve().then(async () => {
                    if (!isCurrent(entry)) return null;
                    const page = await deps.readPage(entry.owner.id, offset, deps.limits.pageSize);
                    if (!isCurrent(entry)) return null;
                    if (entry.generation && page.generation !== entry.generation) {
                        // 旧代与新代从不混读。当前这页数据是旧游标请求，不采用，下一次从 0 开始。
                        retained -= entry.bytes;
                        entry.bytes = 0;
                        entry.messages = [];
                        entry.offset = 0;
                        entry.generation = '';
                        entry.complete = false;
                        entry.changed = true;
                        entry.error = '归档已更新，正在从头核对';
                        return entry;
                    }
                    entry.generation = page.generation || '';
                    entry.changed = false;
                    const next = page.nextOffset ?? offset + page.messages.length;
                    if (!Number.isSafeInteger(next) || next < offset || (next === offset && page.complete === false)) {
                        throw new Error('归档读取未前进，请重试');
                    }
                    for (const message of page.messages) entry.messages.push(message);
                    const bytes = estimateBytes(page.messages);
                    entry.bytes += bytes;
                    retained += bytes;
                    entry.offset = next;
                    entry.total = Math.max(entry.messages.length, Number(page.total) || 0);
                    entry.complete = page.complete ?? next >= entry.total;
                    entry.error = '';
                    return entry;
                }).catch((error: unknown) => {
                    if (!isCurrent(entry)) return null;
                    entry.error = error instanceof Error ? error.message : String(error);
                    return entry;
                }).then(state => {
                    reading--;
                    if (isCurrent(entry)) {
                        entry.loading = false;
                        entry.pending = null;
                        if (!quiet) paintIfVisible(entry);
                    }
                    resolve(state);
                    pump();
                    trim();
                });
            }});
        });
        pump();
        return entry.pending;
    }
    function ensure(session: ArchiveSession, options?: {quiet?: boolean}) {
        const entry = getEntry(session);
        return entry ? read(entry, !!options?.quiet) : Promise.resolve(null);
    }
    function fillAll(session: ArchiveSession): Promise<AIArchivePageState | null> {
        const entry = getEntry(session);
        if (!entry) return Promise.resolve(null);
        if (entry.fill) return entry.fill;
        if (entry.complete || entry.blocked) return Promise.resolve(entry);
        const prev = entry.messages.length;
        const startedInPanel = deps.sessions.isOpen() && deps.sessions.currentId() === entry.owner.id;
        let retriedChange = false;
        entry.fill = (async () => {
            for (let i = 0; ; i++) {
                const before = entry.offset;
                if (!await read(entry, true) || !isCurrent(entry)) return null;
                if (entry.changed && !retriedChange) {
                    retriedChange = true;
                    continue;
                }
                if (entry.error || entry.complete || entry.offset <= before) break;
                if (startedInPanel && (!deps.sessions.isOpen() || deps.sessions.currentId() !== entry.owner.id)) return entry;
                if ((i + 1) % AUTO_FILL_MAX_PAGES === 0) {
                    if (!entry.generation || deps.sessions.currentId() !== entry.owner.id || !deps.sessions.isOpen()) break;
                    await new Promise<void>(resolve => setTimeout(resolve, 0));
                    if (!isCurrent(entry)) return null;
                    if (deps.sessions.currentId() !== entry.owner.id || !deps.sessions.isOpen()) {
                        // 页面已不在前台：重新进入时继续，而非永久把尚未读取的部分标作完成。
                        return entry;
                    }
                }
            }
            // 新后端可按事件 cursor 到同一代 EOF，而不是按显示条数猜。
            entry.blocked = !entry.complete;
            if (entry.messages.length !== prev || entry.error || retriedChange) paintIfVisible(entry);
            return entry;
        })().finally(() => {
            if (isCurrent(entry)) entry.fill = null;
            trim();
        });
        return entry.fill;
    }
    return {
        ensure, fillAll, trim, drop,
        stateOf(session: ArchiveSession | string | null | undefined): AIArchivePageState | undefined {
            if (!session) return undefined;
            const entry = pages.get(typeof session === 'string' ? session : session.id);
            return typeof session === 'string' || entry?.owner === session ? entry : undefined;
        },
        retry(session: ArchiveSession) {
            const entry = getEntry(session);
            if (entry) entry.blocked = false;
            return fillAll(session);
        },
        dispose() {
            disposed = true;
            for (const id of pages.keys()) drop(id);
        },
    };
}

export type AIArchivePages = ReturnType<typeof createAIArchivePages>;
