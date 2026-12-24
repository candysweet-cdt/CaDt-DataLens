// browser-idle-reaper.ts：AI 会话浏览器的自动回收巡检（组合根每 30 秒调一次）。
//
// 规则：模型建的会话浏览器默认是「会话级」的——会话停了（state=idle）且没有计时器 /
// 定时任务（绑定该会话的启用任务）/ 排队消息 / 活跃后台作业时，自动回收它的浏览器实例
// （删标签页真关实例 + 清会话绑定）。模型显式 persist=true 建的浏览器不参与回收，也不占
// Go 侧可见标签的 4 个名额（见 internal/browser/browser_windows.go 的 browserVisibleCountLocked）。
//
// 只处理本窗口能看到的会话绑定：用户正在看的那张浏览器标签页本轮跳过（切走后再收）；
// 其它窗口的浏览器由各自窗口巡检，窗口关闭由 Go 侧 BrowserCloseByOwner 收口。
// 回收后会话的 browserTabId 被清空，AI 下次 browser_* 走 ensureBrowserTab 重建（登录态
// 仍在 profile 目录里，页面内容丢失是回收的既定代价）。

/** 巡检间隔：30 秒（会话停后最迟这么久回收）。 */
export const BROWSER_IDLE_REAP_INTERVAL_MS = 30000;

export type BrowserReapCandidate = {
    id: string;
    state: 'idle' | 'streaming' | 'compacting';
    browserTabId: string;
    persist: boolean;
    /** 用户交给 AI 的标签页（接管）：永远不回收（那是用户自己的标签）。 */
    adopted?: boolean;
    hasTimer: boolean;
    hasSchedule: boolean;
    hasQueue: boolean;
    hasBgJob: boolean;
};

export type BrowserIdleReaperDeps = {
    /** 后端 BrowserClose（无标签后台实例的真关入口）。 */
    BrowserClose?: (id: string) => Promise<unknown> | unknown;
    /** 本窗口带浏览器绑定的会话快照（ai-panel 的 bridgeBrowserReapSessions）。 */
    listSessions: () => BrowserReapCandidate[];
    /** 按 tab id 找本窗口的浏览器标签页 doc。 */
    findDoc: (tabId: string) => any;
    /** 这张浏览器标签页是否正显示在内容区（用户正看着 → 跳过本轮）。 */
    isDocActive: (doc: any) => boolean;
    /** 这个浏览器实例是否归本窗口管（本窗口的标签页 doc 或本窗口建的无标签后台实例）。 */
    ownsBrowser?: (tabId: string) => boolean;
    /** 真关闭一张浏览器标签页 doc（closeDocNow 的 closeBrowserInstance 形态）。 */
    closeBrowserDoc: (doc: any) => void;
    /** 清会话绑定（仅当会话仍指向这个 tabId 时清）。 */
    forgetSessionBrowser: (sessionId: string, tabId: string) => boolean | void;
    /** 清无标签后台实例的前端归属登记（session-browser-controller）。 */
    forgetBackgroundBrowser?: (tabId: string) => boolean | void;
    intervalMs?: number;
    setInterval?: (fn: () => void, ms: number) => any;
    clearInterval?: (id: any) => void;
};

/**
 * 判定一个会话的浏览器现在是否可回收（纯函数）：
 * 有绑定、非持久化、会话停了、没有计时器 / 定时任务 / 排队消息 / 活跃后台作业。
 */
export function shouldReapSessionBrowser(s: BrowserReapCandidate | null | undefined): boolean {
    if (!s || !s.browserTabId) return false;
    if (s.persist === true) return false;
    if (s.adopted === true) return false;
    if (s.state !== 'idle') return false;
    if (s.hasTimer || s.hasSchedule || s.hasQueue || s.hasBgJob) return false;
    return true;
}

export function startBrowserIdleReaper(deps: BrowserIdleReaperDeps) {
    let busy = false;

    async function reapOnce() {
        if (busy) return;
        busy = true;
        try {
            const list = deps.listSessions() || [];
            for (const s of list) {
                if (!shouldReapSessionBrowser(s)) continue;
                const tabId = String(s.browserTabId || '');
                // 别的窗口建的实例不归本窗口管：多窗口都加载同一批会话时，别把对方正在用的浏览器关掉
                if (typeof deps.ownsBrowser === 'function' && !deps.ownsBrowser(tabId)) continue;
                const doc = deps.findDoc(tabId);
                // 用户正看着这张浏览器标签页：等切走后的下一轮再回收，别突然关掉他眼前的页面
                if (doc && deps.isDocActive(doc)) continue;
                try {
                    if (doc) deps.closeBrowserDoc(doc);
                    else if (typeof deps.BrowserClose === 'function') await deps.BrowserClose(tabId);
                } catch (e) {
                    continue; // 关不掉（实例正忙 / 内核异常）：保留绑定，下一轮再试
                }
                if (typeof deps.forgetBackgroundBrowser === 'function') deps.forgetBackgroundBrowser(tabId);
                deps.forgetSessionBrowser(s.id, tabId);
            }
        } finally {
            busy = false;
        }
    }

    const setIntervalFn = deps.setInterval || ((fn: () => void, ms: number) => setInterval(fn, ms));
    const clearIntervalFn = deps.clearInterval || ((id: any) => clearInterval(id));
    const timer = setIntervalFn(() => { void reapOnce(); }, deps.intervalMs || BROWSER_IDLE_REAP_INTERVAL_MS);
    return {
        stop: () => clearIntervalFn(timer),
        reapOnce,
    };
}
