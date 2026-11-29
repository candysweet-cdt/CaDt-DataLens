// @ts-check
// ai-backing-workspace.js：会话沙盒根（无工作区会话的 backing workspace）解析与缓存
// （phase5 C3 自 ai-panel.js 拆出）。取根是同步高频路径（每轮上下文、每个工具调用都要），
// 靠「成功值缓存 + inflight 防重 + 失败 5 秒重试」三条把 IPC 压到一次；
// 沙盒取不到就当无根，这一轮照旧能跑（只读 + 绝对路径），不打断对话。
// deps：backend（getter）。
import {aiTextOf} from '../core/ai-constants.js';
import {normalizePath as aiNormalizePath} from './ai-session-scope.js';

/**
 * @typedef {Object} AIBackingWorkspaceSession
 * @property {string} id
 * @property {boolean} [noWorkspace] 无工作区会话（会话沙盒）才取根
 */
/**
 * @typedef {Object} AIBackingWorkspaceDeps
 * @property {() => import('../../types/backend').Backend | null} backend 后端绑定（getter 活引用）
 */
/**
 * @param {AIBackingWorkspaceDeps} deps
 */
export function createAIBackingWorkspace(deps) {
    const cache = new Map();     // sessionId -> 根（只缓存成功值）
    const inflight = new Map();  // sessionId -> Promise（防重复 IPC）
    const retryAt = new Map();   // sessionId -> 最早重试时间戳
    const RETRY_MS = 5000;

    // **失败不永久缓存**：一次 IPC 失败就把 '' 缓存下来，会让该会话在本次运行内永远没有
    // 沙盒根（独立审查 🟡）。改为失败后 5 秒才允许重试，既不刷日志也能自愈。
    /**
     * @param {AIBackingWorkspaceSession | null} session
     * @returns {string} 沙盒根（同步路径：未命中缓存时返回 ''，根随 Promise 落缓存）
     */
    function sessionBackingWorkspace(session) {
        if (!session || session.noWorkspace !== true) return '';
        const id = aiTextOf(session.id).trim();
        if (!id) return '';
        if (cache.has(id)) return cache.get(id);
        const now = Date.now();
        if ((retryAt.get(id) || 0) > now) return '';
        const backend = deps.backend();
        if (!inflight.has(id) && backend && typeof backend.AIBackingWorkspace === 'function') {
            const pending = Promise.resolve(backend.AIBackingWorkspace(id))
                .then((dir) => {
                    const root = aiNormalizePath(aiTextOf(dir)).replace(/\/+$/, '');
                    if (root) {
                        cache.set(id, root);
                        retryAt.delete(id);
                    } else {
                        retryAt.set(id, Date.now() + RETRY_MS);
                    }
                    return root;
                })
                .catch((e) => {
                    // 沙盒取不到就当无根：这一轮照旧能跑（只读 + 绝对路径），不打断对话。
                    // 走 warn（stderr）而不是 debug（stdout）：node:test 的子进程把结果帧写在 stdout，
                    // 纯文本混进去会让父进程按帧头错位解析，整批测试报
                    // `Unable to deserialize cloned data`（上游 bug，纯文本走 stderr 才安全）。
                    console.warn('[会话沙盒] AIBackingWorkspace 失败（稍后重试）：' + ((e && (e.message || e)) || e));
                    retryAt.set(id, Date.now() + RETRY_MS);
                    return '';
                })
                .finally(() => { inflight.delete(id); });
            inflight.set(id, pending);
        }
        return '';
    }

    return {sessionBackingWorkspace};
}
