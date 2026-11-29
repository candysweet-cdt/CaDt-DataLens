// @ts-check
// workspace-hidden-ctl.js：「关闭工作区」隐藏集合的宿主接线（组合根只保留函数注入）。
// 把隐藏状态读写、跨窗广播、关闭/重新打开动作收在域模块，main.js 只做一行工厂创建 + 转发。
// getDeps 是返回宿主能力对象的函数（每次调用取最新值），避免组合根的声明顺序 TDZ 陷阱。

import {
    hideWorkspace, unhideWorkspace, getHiddenKeys, reloadFromDisk, isWorkspaceHidden,
} from '../ai/session/hidden-workspaces.js';
import {HIDDEN_WORKSPACES_KEY} from '../core/storage-keys.js';
import {workspaceKey} from '../ai/session/ai-session-scope.js';

/**
 * 宿主能力对象（main.js 以 thunk 惰性提供，每次调用取最新值；部分字段可能晚于本工厂就绪）。
 * @typedef {Object} WorkspaceHiddenCtlDeps
 * @property {{EventsEmit: (name: string, data?: unknown) => unknown} | null | undefined} rt v2 运行时适配（浏览器 mock 为空，广播降级单窗口语义）
 * @property {{refreshSessionList?: () => void, refreshSessionBadge?: () => void, bridgeEnsureVisibleSession?: () => void} | null | undefined} aiPanel AI 面板（可能未就绪）
 * @property {{onApp: (name: string, cb: () => void) => void} | null | undefined} appEvents 应用级事件桥
 * @property {() => boolean} isMultiWorkspace
 * @property {string} workspaceFolder 窗口绑定工作区（单工作区真源；多工作区恒空串）
 * @property {() => void} closeFolder 完整关闭（清文件树 / 绑定）
 * @property {(msg: string) => void} flash
 * @property {(path: string) => string} baseNameOf
 */
/** @param {() => WorkspaceHiddenCtlDeps} getDeps */
export function createWorkspaceHiddenCtl(getDeps) {
    // 广播最新隐藏集合；浏览器 mock（rt 为空）静默降级为单窗口语义。
    function broadcast() {
        const rt = getDeps().rt;
        if (rt && typeof rt.EventsEmit === 'function') {
            rt.EventsEmit('workspace-hidden-changed', [...getHiddenKeys()]);
        }
    }

    // 惰性取 aiPanel：组合根里 aiPanel 的 let 声明晚于本工厂创建，早期事件取值会 TDZ，
    // 用 try/catch 兜住（面板没就绪时只更新内存集合，不刷新）。
    function panelNow() {
        try { return getDeps().aiPanel; } catch (e) { return null; }
    }

    // 刷新会话列表 + 徽标。
    function refresh() {
        const panel = panelNow();
        if (panel && panel.refreshSessionList) panel.refreshSessionList();
        if (panel && panel.refreshSessionBadge) panel.refreshSessionBadge();
    }

    // 远端窗口集合变化后，除了刷新列表，还要把「正看着被隐藏工作区会话」的面板切到可见会话——
    // 否则列表里没了、主区却还在显示/发送，与「隐藏该工作区及其会话」不一致。
    /** @param {boolean} changed */
    function onRemoteChange(changed) {
        if (!changed) return;
        refresh();
        const panel = panelNow();
        if (panel && typeof panel.bridgeEnsureVisibleSession === 'function') panel.bridgeEnsureVisibleSession();
    }

    // 订阅跨窗广播 + 浏览器 storage 兜底。发送方自己也收，按值比较无变化即跳过（幂等）。
    // 真相源是共享 localStorage（写入串行、最后写入者胜），广播只当「有变化」的通知：
    // 接收方一律 reloadFromDisk() 重读，绝不信任 payload 里的全量快照——两窗口并发隐藏
    // 不同工作区时，各自广播的快照会互相覆盖，重读才能拿到合并后的最新集合。
    const events = getDeps().appEvents;
    if (events && typeof events.onApp === 'function') {
        events.onApp('workspace-hidden-changed', () => {
            onRemoteChange(reloadFromDisk());
        });
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('storage', (e) => {
            if (e && e.key === HIDDEN_WORKSPACES_KEY) onRemoteChange(reloadFromDisk());
        });
    }

    // 重新打开工作区 = 用户显式取消关闭：清隐藏标记并广播。
    /** @param {string} dir */
    function revealOnOpen(dir) {
        if (!dir) return;
        if (unhideWorkspace(dir)) {
            broadcast();
            refresh();
        }
    }

    // 「关闭此工作区」= 隐藏该工作区及其会话（全局、持久化、实时跨窗）；
    // 单工作区且关的正是本窗口工作区时，沿用宿主 closeFolder 的完整关闭（清文件树/绑定）。
    /** @param {string} path */
    function close(path) {
        if (!path) return;
        const d = getDeps();
        const wasHidden = hideWorkspace(path);
        if (wasHidden) broadcast();
        // 判定本窗口工作区必须与隐藏集合同源（workspaceKey），别用 sessionPathKey——
        // 后者不折叠 // 与 . / ..，同一目录两套归一可能算出不同 key，出现「隐藏了却没关文件夹」。
        if (!d.isMultiWorkspace() && d.workspaceFolder && workspaceKey(path) === workspaceKey(d.workspaceFolder)) {
            d.closeFolder();
        }
        // 当前会话若归属被隐藏工作区，切到可见会话（或新建），别停在隐藏会话上。
        if (d.aiPanel && typeof d.aiPanel.bridgeEnsureVisibleSession === 'function') d.aiPanel.bridgeEnsureVisibleSession();
        refresh();
        d.flash('已关闭工作区：' + (d.baseNameOf(path) || path) + '（其会话已隐藏）');
    }

    // 取消隐藏（供未来的隐藏区管理入口复用；正常恢复走重新打开清标记）。
    /** @param {string} path */
    function unhide(path) {
        if (!path) return;
        if (unhideWorkspace(path)) broadcast();
        refresh();
    }

    return {revealOnOpen, close, unhide, isWorkspaceHidden};
}
