// @ts-check
// named-session-store.js：命名标签会话的 localStorage 存储（方案 tab-session-save.md 阶段 0）。
// 单键内数组结构；配额/隐私模式失败返回 false 并记 warn，不静默。损坏 JSON 回退空列表不抛。
// 纯数据层，不碰 DOM；快照结构校验与字节估算在 shell/tab-session-codec.js。

import {kvGetJson, kvSetJson} from '../core/kv-store.ts';
import {NAMED_TAB_SESSIONS_KEY} from '../core/storage-keys.ts';
import {
    NAMED_SESSION_LIMIT,
    NAMED_SESSION_BYTES_MAX,
    estimateBytes,
    normalizeSnapshots,
    validateSnapshot,
} from './tab-session-codec.ts';

/** @param {(level: string, msg: string) => void} [log] */
export function createNamedSessionStore(log?: (level: string, msg: string) => void) {
    /** @param {string} msg */
    const warn = (msg: string) => { if (typeof log === 'function') log('warn', msg); };

    function readAll() {
        return normalizeSnapshots(kvGetJson(NAMED_TAB_SESSIONS_KEY, []));
    }

    // allowOverLimit：remove/rename 用——它们不会增大体积，即使存量已超限也必须允许写，
    // 否则「请先删除旧快照」的提示会把用户锁死（删除本身也被上限拒绝）。
    /** @param {Array<*>} list @param {boolean} [allowOverLimit] */
    function writeAll(list: Array<any>, allowOverLimit?: boolean) {
        if (!Array.isArray(list)) return false;
        if (!allowOverLimit && estimateBytes(list) > NAMED_SESSION_BYTES_MAX) {
            warn('命名会话总字节超限，请先删除旧快照');
            return false;
        }
        if (!kvSetJson(NAMED_TAB_SESSIONS_KEY, list)) {
            warn('命名会话写入失败：localStorage 不可用或配额已满');
            return false;
        }
        return true;
    }

    function list() {
        return readAll().slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    /** @param {string} id */
    function get(id: string) {
        return readAll().find((s) => s.id === id) || null;
    }

    // upsert：新增或整条替换。超限按 updatedAt 淘汰最旧；写失败返回 false（旧快照不被破坏）。
    /** @param {*} snap */
    function upsert(snap: any) {
        if (!validateSnapshot(snap)) { warn('命名会话结构校验失败，未写入'); return false; }
        const all = readAll();
        const at = all.findIndex((s) => s.id === snap.id);
        if (at >= 0) all[at] = snap;
        else all.push(snap);
        let out = all;
        if (out.length > NAMED_SESSION_LIMIT) {
            out = out.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, NAMED_SESSION_LIMIT);
        }
        return writeAll(out);
    }

    /** @param {string} id */
    function remove(id: string) {
        const all = readAll().filter((s) => s.id !== id);
        return writeAll(all, true); // 删除只会减小体积，存量超限时也必须能删来自救
    }

    /** @param {string} id @param {string} name */
    function rename(id: string, name: string) {
        const all = readAll();
        const snap = all.find((s) => s.id === id);
        if (!snap) return false;
        snap.name = String(name == null ? '' : name);
        snap.updatedAt = Date.now();
        return writeAll(all, true); // 重命名体积基本不变，不应被上限卡住
    }

    return {list, get, upsert, remove, rename};
}
