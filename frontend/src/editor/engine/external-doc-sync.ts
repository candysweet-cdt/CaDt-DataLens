// External edits are signals, not edit commands. Only reread tabs still open in this window.
import {legacyPathKey} from '../../core/path-key.ts';

const DIR_LIMIT = 16;
const EVENT_DELAY = 220;
const MAX_DEBOUNCE = 750;
const FALLBACK_GAP = 1000;
const MAX_AUTO_READ_BYTES = 16 * 1024 * 1024;
const HEAVY_READ_GAP = 700; // Per tab; keep continuous writers from saturating the decoder.

export interface WatchedDocument {
    mapSourceSignal?: (root:string, paths:ReadonlySet<string>, overflow:boolean)=>void;
    path?: string;
    name: string;
    browser?: boolean;
    diskMtime?: string;
    diskVersion?: string;
    dirty?: boolean;
    composing?: boolean;
    csvPendingCell?: unknown;
    loading?: boolean;
    saveInFlight?: Promise<unknown> | null;
    staleOnDisk?: boolean;
    missingOnDisk?: boolean;
}
type Stat = {exists: boolean; mtime?: string; version?: string; size?: number};
type WatchDeps = {
    docs: () => readonly WatchedDocument[];
    active: () => WatchedDocument | null;
    visible: (doc: WatchedDocument) => boolean;
    backend: () => {
        GetFileStat?: (path: string) => Promise<unknown>;
        GetFileStatVersion?: (path: string) => Promise<unknown>;
        WatchEditorDirectories?: (dirs: string[]) => Promise<unknown>;
    };
    reload: (doc: WatchedDocument, retry: () => void, current: () => boolean) => Promise<boolean>;
    mark: (doc: WatchedDocument) => void;
    flash: (message: string) => void;
};
type Job = {first: number; due: number; strong: boolean; retry: boolean};

function watched(doc: WatchedDocument | null): doc is WatchedDocument & {path: string} {
    return !!doc?.path && !doc.browser && !!(doc.diskMtime || doc.diskVersion)
        && /^(?:[a-z]:[/\\]|[/\\])/i.test(doc.path);
}

function statOf(data: unknown): Stat | null {
    if (typeof data !== 'object' || data === null || !('exists' in data) || typeof data.exists !== 'boolean') return null;
    return {
        exists: data.exists,
        mtime: 'mtime' in data && typeof data.mtime === 'string' ? data.mtime : undefined,
        version: 'version' in data && typeof data.version === 'string' ? data.version : undefined,
        size: 'size' in data && typeof data.size === 'number' ? data.size : undefined,
    };
}

export function createExternalDocSync(deps: WatchDeps) {
    const pending = new Map<WatchedDocument, Job>();
    const lastFallback = new WeakMap<WatchedDocument, number>();
    const lastRead = new WeakMap<WatchedDocument, number>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scopeTimer: ReturnType<typeof setTimeout> | undefined;
    let desired = {key: '', dirs: [] as string[]};
    let published = '';
    let syncing = false, reading = false, disposed = false;

    async function sync() {
        if (disposed || syncing || desired.key === published) return;
        syncing = true;
        const {key, dirs} = desired;
        published = key; // Busy metadata/re-render never retries an unavailable binding in a loop.
        try { await deps.backend().WatchEditorDirectories?.(dirs); }
        catch { /* Old backend: existing workspace events + focus/activation remain available. */ }
        finally { syncing = false; if (!disposed && key !== desired.key) scheduleScope(); }
    }
    function scheduleScope() {
        if (!disposed && !scopeTimer) scopeTimer = setTimeout(() => {
            scopeTimer = undefined;
            void sync();
        }, 80);
    }

    function syncDirectories() {
        if (disposed) return;
        const docs = deps.docs();
        const active = deps.active();
        const prioritized = [active && docs.includes(active) ? active : null, ...docs.filter(deps.visible), ...docs];
        const byKey = new Map<string, string>();
        for (const doc of prioritized) {
            if (!watched(doc)) continue;
            const path = doc.path.replace(/\\/g, '/');
            let parent = path.slice(0, path.lastIndexOf('/') + 1);
            if (parent.length > 3) parent = parent.replace(/\/+$/, '');
            if (parent && !byKey.has(legacyPathKey(parent))) byKey.set(legacyPathKey(parent), parent);
            if (byKey.size === DIR_LIMIT) break;
        }
        const key = JSON.stringify([...byKey.keys()].sort());
        if (key !== desired.key) {
            desired = {key, dirs: [...byKey.values()]};
            scheduleScope();
        }
        for (const doc of pending.keys()) if (!docs.includes(doc)) pending.delete(doc);
    }

    function arm() {
        if (timer) clearTimeout(timer);
        timer = undefined;
        if (disposed || reading || !pending.size) return;
        let first = Infinity;
        for (const job of pending.values()) first = Math.min(first, job.due);
        timer = setTimeout(() => { timer = undefined; void drain(); }, Math.max(0, first - Date.now()));
    }

    function enqueue(doc: WatchedDocument, strong: boolean, delay = EVENT_DELAY, retry = true, rearm = true) {
        if (disposed || !watched(doc)) return;
        const now = Date.now();
        const old = pending.get(doc);
        const first = old?.first ?? now;
        const due = Math.max(Math.min(now + delay, first + MAX_DEBOUNCE), (lastRead.get(doc) ?? -Infinity) + HEAVY_READ_GAP);
        pending.set(doc, {first, due, strong: strong || !!old?.strong, retry: retry || !!old?.retry});
        if (rearm) arm();
    }

    function handle(payload: unknown) {
        if (disposed || !payload || typeof payload !== 'object' || !('root' in payload) || typeof payload.root !== 'string') return;
        // An empty canonical root represents '/' only when the real root is '/'.
        const root = legacyPathKey(payload.root);
        if (!root && payload.root !== '/') return;
        const prefix = root + '/';
        const overflow = 'overflow' in payload && payload.overflow === true;
        const paths = 'paths' in payload && Array.isArray(payload.paths) ? payload.paths : [];
        const full = new Set(paths.slice(0, 4096).filter((p): p is string => typeof p === 'string')
            .map(p => prefix + legacyPathKey(p).replace(/^\/+/, '')));
        let changed = false;
        for (const doc of deps.docs()) {
            if (!watched(doc)) continue;
            doc.mapSourceSignal?.(prefix, full, overflow);
            const file = legacyPathKey(doc.path);
            if (!file.startsWith(prefix)) continue;
            let hit = full.has(file);
            // Directory rename/removal only names the directory, not open descendants.
            for (let i = file.lastIndexOf('/'); !hit && i >= prefix.length; i = file.lastIndexOf('/', i - 1)) {
                hit = full.has(file.slice(0, i));
            }
            if (hit || overflow) { enqueue(doc, hit, EVENT_DELAY, true, false); changed = true; }
        }
        if (changed) arm();
    }

    function mark(doc: WatchedDocument, missing: boolean, stale: boolean) {
        if (!!doc.missingOnDisk === missing && !!doc.staleOnDisk === stale) return;
        doc.missingOnDisk = missing;
        doc.staleOnDisk = stale;
        deps.mark(doc);
    }

    async function check(doc: WatchedDocument, job: Job) {
        if (!watched(doc) || disposed || !deps.docs().includes(doc)) return;
        if (doc.saveInFlight) {
            if (job.retry) enqueue(doc, job.strong, 380, false);
            return;
        }
        const {path, diskMtime, diskVersion} = doc;
        const current = () => !disposed && deps.docs().includes(doc) && doc.path === path
            && doc.diskMtime === diskMtime && doc.diskVersion === diskVersion;
        const retry = () => { if (job.retry && current()) enqueue(doc, job.strong, 380, false); };
        const blocked = () => (doc as any).mapReview || doc.dirty || doc.composing || doc.csvPendingCell || doc.loading || doc.saveInFlight;
        const backend = deps.backend();
        try {
            const stat = statOf(await backend.GetFileStat?.(path));
            if (!current() || !stat) return;
            if (!stat.exists) {
                if (job.retry) { retry(); return; }
                const firstMissing = !doc.missingOnDisk;
                mark(doc, true, true);
                if (firstMissing && deps.active() === doc) deps.flash('磁盘文件已移走或删除，编辑内容已保留：' + doc.name);
                return;
            }
            const difference = stat.mtime !== diskMtime;
            const strongRead = job.strong || doc.staleOnDisk || doc.missingOnDisk;
            if (!difference && !strongRead) return;
            if ((stat.size ?? 0) > MAX_AUTO_READ_BYTES) {
                mark(doc, false, true); // Large documents are marked, not repeatedly decoded in the background.
                return;
            }
            if (!deps.visible(doc) || blocked()) {
                if (!difference && diskVersion && backend.GetFileStatVersion) {
                    lastRead.set(doc, Date.now());
                    const versioned = statOf(await backend.GetFileStatVersion(path));
                    if (!current() || !versioned) return;
                    if (!versioned.exists && job.retry) { retry(); return; }
                    mark(doc, !versioned.exists, !versioned.exists || versioned.version !== diskVersion);
                } else mark(doc, false, true);
                return;
            }
            lastRead.set(doc, Date.now());
            if (await deps.reload(doc, retry, current) && !disposed && deps.active() === doc) {
                deps.flash('文件已在外部修改，已自动重新加载 ' + doc.name);
            }
        } catch {
            // Replacement can briefly invalidate a stat or snapshot. Retry once,
            // and only while this exact tab and baseline still exist.
            retry();
        }
    }

    async function drain() {
        if (disposed || reading) return;
        let item: [WatchedDocument, Job] | undefined;
        const now = Date.now();
        for (const entry of pending) {
            if (entry[1].due <= now && (!item || entry[1].due < item[1].due)) item = entry;
        }
        if (!item) { arm(); return; }
        pending.delete(item[0]);
        reading = true;
        try { await check(...item); }
        finally { reading = false; arm(); }
    }

    function refresh(doc: WatchedDocument | null) {
        if (disposed || !watched(doc)) return;
        const now = Date.now();
        const last = lastFallback.get(doc) ?? -Infinity;
        if (now - last < FALLBACK_GAP && !doc.staleOnDisk) return;
        lastFallback.set(doc, now);
        if (!pending.has(doc)) enqueue(doc, !!doc.staleOnDisk, 0);
    }

    function focus() {
        syncDirectories();
        for (const doc of deps.docs()) if (deps.visible(doc)) refresh(doc);
    }

    function dispose() {
        disposed = true;
        if (timer) clearTimeout(timer);
        if (scopeTimer) clearTimeout(scopeTimer);
        pending.clear();
        // Native window-owner teardown stops handles, even if an RPC is pending at pagehide.
    }

    return {handle, syncDirectories, refresh, focus, dispose};
}
