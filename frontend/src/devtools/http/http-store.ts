// @ts-check
// http-store.js：接口调试页对 Go 侧收藏集 / 环境存储（internal/httpclient/store.go）的访问包装。
// 值在传输与内存里都是明文（密封只发生在 Go 落盘边界——DPAPI，见 store.go）；本模块不做脱敏。
// 无模块级缓存：页面层持状态，这里只做信封解析与错误归一（坏数据不打死页面）。

import {parseJson} from '../../core/json-safe.ts';

type CollectionItem = { id: string; name: string; group?: string; method: string; url: string; headers: Array<{ name: string; value: string; }>; body?: { kind?: string; text?: string; parts?: Array<object>; filePath?: string; }; timeoutMs?: number; followRedirects?: boolean; verifyTls?: boolean; ts?: number; };
type EnvironmentItem = { id: string; name: string; vars: Array<{ key: string; value: string; }>; };

/**
 * 拉取收藏集 + 环境清单。失败返回 {error}（信封 ok:false 或信封本身坏）。
 * @param {{ListHttpCollections: () => Promise<string>}} backend
 * @returns {Promise<{collections: Array<CollectionItem>, environments: Array<EnvironmentItem>}|{error: string}>}
 */
export async function loadCollections(backend: { ListHttpCollections: () => Promise<string>; }): Promise<{ collections: Array<CollectionItem>; environments: Array<EnvironmentItem>; } | { error: string; }> {
    let raw = '';
    try {
        raw = await backend.ListHttpCollections();
    } catch (err) {
        return {error: `读取收藏集失败：${err instanceof Error ? err.message : String(err)}`};
    }
    const envelope = parseJson(raw ?? '', null);
    if (!envelope || !envelope.ok) return {error: envelope?.err || '收藏集信封无效'};
    return {
        collections: Array.isArray(envelope.collections) ? envelope.collections : [],
        environments: Array.isArray(envelope.environments) ? envelope.environments : [],
    };
}

/**
 * 保存 / 更新一条收藏或环境。kind 取 'collection' | 'environment'。
 * @param {{SaveHttpCollection: (payload: string) => Promise<string>}} backend
 * @param {'collection'|'environment'} kind
 * @param {object} item 明文条目（形状见 CollectionItem / EnvironmentItem）
 * @returns {Promise<{ok: true}|{ok: false, error: string}>}
 */
export async function saveStoreItem(backend: { SaveHttpCollection: (payload: string) => Promise<string>; }, kind: 'collection' | 'environment', item: object): Promise<{ ok: true; } | { ok: false; error: string; }> {
    let raw = '';
    try {
        raw = await backend.SaveHttpCollection(JSON.stringify({kind, item}));
    } catch (err) {
        return {ok: false, error: `保存失败：${err instanceof Error ? err.message : String(err)}`};
    }
    const envelope = parseJson(raw ?? '', null);
    if (!envelope || !envelope.ok) return {ok: false, error: envelope?.err || '保存信封无效'};
    return {ok: true};
}

/**
 * 按 id 删除一条收藏或环境（信封口径：{ok} / {ok:false, err}——「没有这条」与「存储坏了」可区分）。
 * @param {{DeleteHttpCollection: (id: string) => Promise<string>}} backend
 * @param {string} id
 * @returns {Promise<boolean>} true = 已删除
 */
export async function deleteStoreItem(backend: { DeleteHttpCollection: (id: string) => Promise<string>; }, id: string): Promise<boolean> {
    let raw = '';
    try {
        raw = await backend.DeleteHttpCollection(id);
    } catch {
        return false; // 绑定调用失败按未删除处理（列表刷新会还原真实状态）
    }
    const envelope = parseJson(raw ?? '', null);
    return !!(envelope && envelope.ok);
}
