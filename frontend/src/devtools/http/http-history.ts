// @ts-check
// http-history.js：接口调试页的请求历史与收藏（docs/unfinished-plans/http-debug-client.md §3.6）。
//
// 存储通道只有 core/kv-store.js + storage-keys.js 登记的单一键（cadt.http.history.v1）；
// **敏感头不落明文**——写盘前经 maskEntry 把敏感值替换为占位符，真值只活在当前页面内存里。
// 所有写操作都是「纯函数返回新列表 + 显式 saveHistory」两步，页面层不直接碰 kv。

import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {HTTP_HISTORY_KEY} from '../../core/storage-keys.ts';
import {isSensitiveHeader} from './http-request.ts';

type HistoryEntry = { id: string; method: string; url: string; headers: Array<{ name: string; value: string; }>; body: { kind?: string; text?: string; parts?: Array<object>; filePath?: string; }; ts: number; pinned?: boolean; hasSecret?: boolean; };

export const HISTORY_LIMIT = 200;
export const SECRET_PLACEHOLDER = '•••';
// 历史条目里 body.text 的截断上限（方案 §6：条目文本字段 64 KB 截断）
export const BODY_TEXT_LIMIT = 64 * 1024;

/**
 * 读历史（坏数据一律回空数组，不让坏 JSON 打死页面）。
 * @returns {Array<HistoryEntry>}
 */
export function loadHistory() {
    const list: unknown = kvGetJson(HTTP_HISTORY_KEY, []);
    return Array.isArray(list) ? list : [];
}

/**
 * 落盘（钳到上限；kv 层自己兜配额 / 隐私模式错误）。
 * @param {Array<HistoryEntry>} list
 */
export function saveHistory(list: Array<HistoryEntry>) {
    kvSetJson(HTTP_HISTORY_KEY, (list || []).slice(0, HISTORY_LIMIT));
}

/**
 * 追加一条（内部先脱敏）。连续同 method+URL 覆盖不新增（原位替换，不挪到顶部）；
 * 超限从尾部丢未收藏条目，收藏条目豁免丢弃（直到手动取消收藏）。
 * @param {Array<HistoryEntry>} list 现有列表（不改原数组）
 * @param {{id: string, method: string, url: string,
 *          headers: Array<{name: string, value: string}>,
 *          body?: {kind?: string, text?: string, parts?: Array<object>, filePath?: string}}} config
 * @returns {Array<HistoryEntry>} 新列表
 */
export function appendHistory(list: Array<HistoryEntry>, config: { id: string; method: string; url: string; headers: Array<{ name: string; value: string; }>; body?: { kind?: string; text?: string; parts?: Array<object>; filePath?: string; }; }): Array<HistoryEntry> {
    
    const entry: HistoryEntry = maskEntry({
        id: config.id,
        method: config.method,
        url: config.url,
        headers: config.headers || [],
        body: config.body || {kind: 'none'},
        ts: Date.now(),
        pinned: false,
    });
    const rest = list || [];
    const existingIndex = rest.findIndex((e) => !e.pinned && e.method === entry.method && e.url === entry.url);
    const merged = existingIndex >= 0
        ? rest.map((e, i) => (i === existingIndex ? entry : e))
        : [entry, ...rest];
    const overflow = merged.length - HISTORY_LIMIT;
    if (overflow <= 0) return merged;
    const result = merged.slice();
    let removed = 0;
    for (let i = result.length - 1; i >= 0 && removed < overflow; i--) {
        if (!result[i].pinned) {
            result.splice(i, 1);
            removed++;
        }
    }
    return result;
}

/**
 * 脱敏克隆：敏感头值替换占位符；body.text 超限截断。不修改原对象。
 * @param {HistoryEntry} entry
 * @returns {HistoryEntry}
 */
export function maskEntry(entry: HistoryEntry): HistoryEntry {
    let hasSecret = false;
    const headers = (entry.headers || []).map((h) => {
        if (isSensitiveHeader(h.name) && h.value) {
            hasSecret = true;
            return {name: h.name, value: SECRET_PLACEHOLDER};
        }
        return {name: h.name, value: h.value ?? ''};
    });
    const body = {...entry.body};
    if (typeof body.text === 'string' && body.text.length > BODY_TEXT_LIMIT) {
        body.text = body.text.slice(0, BODY_TEXT_LIMIT);
    }
    return {...entry, headers, body, hasSecret};
}

/**
 * 当前值是否是脱敏占位符（页面层据此显示「需重填」提示）。
 * @param {string} value
 * @returns {boolean}
 */
export function isMaskedValue(value: string): boolean {
    return value === SECRET_PLACEHOLDER;
}

/**
 * 切换收藏标记（返回新数组，不改原数组）。
 * @param {Array<HistoryEntry>} list @param {string} id
 * @returns {Array<HistoryEntry>}
 */
export function togglePinned(list: Array<HistoryEntry>, id: string): Array<HistoryEntry> {
    return (list || []).map((e) => (e.id === id ? {...e, pinned: !e.pinned} : e));
}

/**
 * 删除一条（返回新数组）。
 * @param {Array<HistoryEntry>} list @param {string} id
 * @returns {Array<HistoryEntry>}
 */
export function removeEntry(list: Array<HistoryEntry>, id: string): Array<HistoryEntry> {
    return (list || []).filter((e) => e.id !== id);
}

/**
 * 清空并落盘。
 * @returns {Array<HistoryEntry>}
 */
export function clearHistory() {
    saveHistory([]);
    return [];
}
