// 阅读状态持久化（docs/finished-plans/reading-mode.md §8.1）：
// localStorage key "datalens-reading-state"，版本化；进度/书签/统计不进设置。
// storage 可注入（Node --test 用内存 mock）。

import {normalizeBookKey} from './reading-model.ts';
import {newId} from '../core/id.ts';
import {parseJson} from '../core/json/json-safe.ts';
import {READING_STATE_KEY} from '../core/storage-keys.ts';

// 键名定义在 core/storage-keys.js（这里转出，保持既有 import 面不变）。
export {READING_STATE_KEY};
const STATE_VERSION = 1;
const RECENT_MAX = 10;
const DAILY_KEEP_DAYS = 365;
const WRITE_DEBOUNCE_MS = 500;

type Dict = Record<string, any>;
interface Bookmark {
    id: string; unitId: string; rel: string; title: string;
    ratio: number; excerpt: string; createdAt: number;
}
interface BookStats {
    totalSec: number; sessions: number; daily: Record<string, number>;
    streak: number; lastReadDate: string;
}
interface Book {
    root: string; title: string; profile: string; chapterLevel: number | null;
    lastUnitId: string; lastUnitTitle: string; lastUnitOrdinal: number; lastRel: string;
    scrollRatio: number; progress: number; updatedAt: number;
    bookmarks: Bookmark[]; stats: BookStats;
}
interface ReadingState {version: number; books: Record<string, Book>; recent: string[]}
interface ReadingStorage {getItem(key: string): string | null; setItem(key: string, value: string): void}
interface BookmarkResult {ok: boolean; existing?: Bookmark; bookmark?: Bookmark}

function emptyState(): ReadingState {
    return {version: STATE_VERSION, books: {}, recent: []};
}

function todayKey(now: unknown): string {
    const d = now instanceof Date ? now : new Date();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
}

function yesterdayKey(now: unknown): string {
    const d = now instanceof Date ? new Date(now.getTime()) : new Date();
    d.setDate(d.getDate() - 1);
    return todayKey(d);
}

// createReadingState 创建状态存储实例。
export function createReadingState(storage?: ReadingStorage | null) {
    const maybeLs = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!maybeLs) throw new Error('reading-state 需要 storage');
    const ls: ReadingStorage = maybeLs;

    let state = loadState(ls);
    let saveTimer: ReturnType<typeof setTimeout> | 0 = 0;

    function loadState(store: ReadingStorage): ReadingState {
        try {
            const raw = store.getItem(READING_STATE_KEY);
            if (!raw) return emptyState();
            const parsed = parseJson(raw, null) as ReadingState | null;
            if (!parsed || typeof parsed !== 'object') return emptyState();
            if (parsed.version !== STATE_VERSION) return migrate(parsed);
            if (!parsed.books || typeof parsed.books !== 'object') parsed.books = {};
            if (!Array.isArray(parsed.recent)) parsed.recent = [];
            return parsed;
        } catch (e) {
            return emptyState();
        }
    }

    // migrate 旧版本 schema：v1 之前没有历史版本，损坏数据直接重建。
    function migrate(old: unknown): ReadingState {
        const next = emptyState();
        const src = old && typeof old === 'object' ? old as Dict : null;
        if (src && src.books && typeof src.books === 'object') next.books = src.books;
        if (src && Array.isArray(src.recent)) next.recent = src.recent;
        return next;
    }

    function persist(immediate: boolean): void {
        clearTimeout(saveTimer);
        const write = () => {
            saveTimer = 0;
            try {
                ls.setItem(READING_STATE_KEY, JSON.stringify(state));
            } catch (e) { /* 配额满：忽略，下次再写 */ }
        };
        if (immediate) write();
        else saveTimer = setTimeout(write, WRITE_DEBOUNCE_MS);
    }

    function book(key: unknown, create: boolean): Book | null {
        const k = normalizeBookKey(key);
        if (!k) return null;
        if (!state.books[k]) {
            if (!create) return null;
            state.books[k] = {
                root: '',
                title: '',
                profile: '',
                chapterLevel: null,
                lastUnitId: '',
                lastUnitTitle: '',
                lastUnitOrdinal: 0,
                lastRel: '',
                scrollRatio: 0,
                progress: 0,
                updatedAt: 0,
                bookmarks: [],
                stats: {totalSec: 0, sessions: 0, daily: {}, streak: 0, lastReadDate: ''},
            };
        }
        const b = state.books[k];
        if (!b.stats || typeof b.stats !== 'object') b.stats = {totalSec: 0, sessions: 0, daily: {}, streak: 0, lastReadDate: ''};
        if (!Array.isArray(b.bookmarks)) b.bookmarks = [];
        if (!b.stats.daily || typeof b.stats.daily !== 'object') b.stats.daily = {};
        return b;
    }

    return {
        // ---- 书进度 ----
        getBook(key: unknown): Book | null {
            const b = book(key, false);
            return b ? JSON.parse(JSON.stringify(b)) : null;
        },
        updateBook(key: unknown, fields: unknown): void {
            const b = book(key, true)!;
            Object.assign(b, fields);
            b.updatedAt = Date.now();
            persist(false);
        },
        setProgress(key: unknown, patch: unknown): void {
            // patch: {lastUnitId, lastUnitTitle, lastUnitOrdinal, lastRel, scrollRatio, progress}
            this.updateBook(key, patch);
        },

        // ---- 最近阅读 ----
        recent(): string[] {
            return state.recent.slice();
        },
        touchRecent(key: unknown): void {
            const k = normalizeBookKey(key);
            if (!k) return;
            state.recent = [k].concat(state.recent.filter((x: string) => x !== k)).slice(0, RECENT_MAX);
            persist(false);
        },
        forgetBook(key: unknown): void {
            const k = normalizeBookKey(key);
            delete state.books[k];
            state.recent = state.recent.filter((x: string) => x !== k);
            persist(true);
        },

        // ---- 书签（§8.4） ----
        addBookmark(key: unknown, entry: unknown): BookmarkResult {
            const b = book(key, true)!;
            const e = entry as Dict;
            const dup = b.bookmarks.find((x) => x.unitId === e.unitId &&
                Math.abs((x.ratio || 0) - (e.ratio || 0)) < 0.02);
            if (dup) return {ok: false, existing: dup};
            const bm: Bookmark = {
                id: newId('bm-', {sep: '-', suffixLength: 4}),
                unitId: e.unitId,
                rel: e.rel || '',
                title: e.title || '',
                ratio: e.ratio || 0,
                excerpt: String(e.excerpt || '').slice(0, 40),
                createdAt: Date.now(),
            };
            b.bookmarks.push(bm);
            persist(false);
            return {ok: true, bookmark: bm};
        },
        removeBookmark(key: unknown, id: unknown): boolean {
            const b = book(key, false);
            if (!b) return false;
            const before = b.bookmarks.length;
            b.bookmarks = b.bookmarks.filter((x) => x.id !== id);
            const changed = b.bookmarks.length !== before;
            if (changed) persist(false);
            return changed;
        },

        // ---- 阅读统计（§8.5） ----
        recordReading(key: unknown, seconds: unknown, now: unknown): void {
            if (!(Number(seconds) > 0)) return;
            const b = book(key, true)!;
            const today = todayKey(now);
            const sec = Math.round(Number(seconds));
            b.stats.totalSec += sec;
            b.stats.daily[today] = (b.stats.daily[today] || 0) + sec;
            pruneDaily(b.stats.daily, now);
            updateStreak(b.stats, now);
            persist(false);
        },
        startSession(key: unknown): void {
            const b = book(key, true)!;
            b.stats.sessions += 1;
            persist(false);
        },
        stats(key: unknown): BookStats | null {
            const b = book(key, false);
            if (!b) return null;
            return JSON.parse(JSON.stringify(b.stats));
        },

        flush(): void {
            persist(true);
        },
        _raw(): ReadingState {
            return state;
        },
    };
}

function pruneDaily(daily: Record<string, number>, now: unknown): void {
    const keys = Object.keys(daily).sort();
    if (keys.length <= DAILY_KEEP_DAYS) return;
    const cutoff = new Date(now instanceof Date ? now.getTime() : Date.now());
    cutoff.setDate(cutoff.getDate() - DAILY_KEEP_DAYS);
    const cutoffKey = todayKey(cutoff);
    for (const k of keys) {
        if (k < cutoffKey) delete daily[k];
    }
}

function updateStreak(stats: BookStats, now: unknown): void {
    const today = todayKey(now);
    if (stats.lastReadDate === today) return;
    stats.streak = stats.lastReadDate === yesterdayKey(now) ? (stats.streak || 0) + 1 : 1;
    stats.lastReadDate = today;
}
