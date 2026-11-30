// @ts-check
// hidden-workspaces.js：「关闭工作区」的隐藏集合（会话列表层语义，不动会话数据与搜索索引）。
// 全局生效（所有窗口）、跨重启持久化（localStorage）、跨窗口实时同步（workspace-hidden-changed 广播）。
// 存储键与内存活引用都收口在本模块；业务侧只调 hide/unhide/isHidden/visibleSessions。

import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {HIDDEN_WORKSPACES_KEY} from '../../core/storage-keys.ts';
import {workspaceKey} from './ai-session-scope.ts';

// 内存活引用：模块内唯一一份 Set，业务侧经 getHiddenKeys() 取活引用。
// 启动时从 localStorage 读一次；写入经 setHiddenKeys 落盘 + 由调用方广播。
let hiddenKeys =  (loadFromDisk()) as (Set<string>);

/** @returns {Set<string>} */
function loadFromDisk() {
    const raw = kvGetJson(HIDDEN_WORKSPACES_KEY, []);
    
    const out: Set<string> = new Set();
    if (Array.isArray(raw)) {
        for (const item of raw) {
            const key = workspaceKey(item);
            if (key) out.add(key);
        }
    }
    return out;
}

/** 返回隐藏集合的活引用（不要改它，改动走 hide/unhide/setHiddenKeys）。 */
export function getHiddenKeys() {
    return hiddenKeys;
}

/** 某工作区是否已隐藏（入参为原始路径，内部归一）。 @param {string} workspace */
export function isWorkspaceHidden(workspace: string) {
    const key = workspaceKey(workspace);
    return !!key && hiddenKeys.has(key);
}

/**
 * 把新集合写入内存 + 落盘。返回是否真的变化（无变化则不广播）。
 * 广播由调用方负责（本模块不 import 事件桥，避免反向依赖 main.js）。
 * @param {string[]|Set<string>} next
 */
export function setHiddenKeys(next: string[] | Set<string>) {
    const incoming = Array.isArray(next) ? next : (next instanceof Set ? [...next] : []);
    
    const normalized: Set<string> = new Set();
    for (const item of incoming) {
        const key = workspaceKey(item);
        if (key) normalized.add(key);
    }
    if (normalized.size === hiddenKeys.size && [...normalized].every((k) => hiddenKeys.has(k))) return false;
    hiddenKeys = normalized;
    kvSetJson(HIDDEN_WORKSPACES_KEY, [...normalized]);
    return true;
}

/** 从 localStorage 重读并收敛内存副本（storage 事件兜底用），返回是否变化。 */
export function reloadFromDisk() {
    return setHiddenKeys([...loadFromDisk()]);
}

/** 隐藏一个工作区（返回是否变化）。 @param {string} workspace */
export function hideWorkspace(workspace: string) {
    const key = workspaceKey(workspace);
    if (!key || hiddenKeys.has(key)) return false;
    const next = new Set(hiddenKeys);
    next.add(key);
    return setHiddenKeys(next);
}

/** 取消隐藏一个工作区（返回是否变化）。 @param {string} workspace */
export function unhideWorkspace(workspace: string) {
    const key = workspaceKey(workspace);
    if (!key || !hiddenKeys.has(key)) return false;
    const next = new Set(hiddenKeys);
    next.delete(key);
    return setHiddenKeys(next);
}

/**
 * 按隐藏集合过滤会话列表（纯函数，便于单测）。
 * keyOf(session) 返回会话归属工作区的归一 key；空 key（未关联/临时/沙盒会话）恒可见。
 * @param {any[]} sessions
 * @param {Set<string>|string[]} hidden
 * @param {(session: any) => string} [keyOf]
 */
export function visibleSessions(sessions: any[], hidden: Set<string> | string[], keyOf?: (session: any) => string) {
    const list = Array.isArray(sessions) ? sessions : [];
    const keys = hidden instanceof Set ? hidden : new Set(Array.isArray(hidden) ? hidden : []);
    if (!keys.size) return list.slice();
    
    const keyFn: (session: any) => string = typeof keyOf === 'function' ? keyOf : (s) => workspaceKey(s && s.workspace);
    return list.filter((session) => {
        const key = keyFn(session);
        return !key || !keys.has(key);
    });
}
