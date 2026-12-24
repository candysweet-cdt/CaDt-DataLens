// 每个窗口独立管理 AI 会话的后台浏览器。实例的原生创建与探活走宿主端口，
// 文档归编辑器；这里只接管归属已知的会话实例。
import {shouldStowBrowserDocOnClose} from '../../core/tab-kinds.ts';
import type {Backend} from '../../types/backend.d.ts';

type BrowserInfo = {url?: string; title?: string; aiSessionId?: string; aiSessionTitle?: string};
export type SessionBrowserDoc = {
    id: string;
    browser?: boolean;
    aiSessionId?: string;
    browserProfile?: string;
    browserAITakenOver?: boolean;
    browserBgMaterialized?: boolean;
    browserViewport?: {mode: string; width: number; height: number};
    /** 持久化浏览器（工具参数 persist=true）：不占名额、不被自动回收。 */
    browserKeep?: boolean;
};
type ActivePanel = {
    isOpen: () => boolean;
    bridgeListSessions: () => Array<{id: string; active: boolean}>;
};
export type SessionBrowserDeps = {
    backend: Partial<Pick<Backend, 'BrowserOpen' | 'BrowserState' | 'BrowserStow' | 'BrowserClose'>>;
    isFloat: () => boolean;
    hasFile: () => boolean;
    isEditorCollapsed: () => boolean;
    getPanel: () => ActivePanel | null;
    findDoc: (id: string) => SessionBrowserDoc | undefined;
    activateDoc: (doc: SessionBrowserDoc) => void;
    reveal: (id: string) => void;
    materialize: (id: string, info?: BrowserInfo) => SessionBrowserDoc | null;
    closeDoc: (doc: SessionBrowserDoc) => void;
    flash: (text: string, isErr: boolean) => void;
};

export function createSessionBrowserController(deps: SessionBrowserDeps) {
    const {backend} = deps;
    // AI 浏览器标签页「首次创建是否切前台」的唯一判定：内容区为空（没有当前文档 / 编辑区收起）
    // 且 AI 面板正开着发起工具的会话。browser_*（ensureBrowserTab）与 app_control open_browser_tab
    // 共用它；只在新建标签页时调用一次，之后 AI 操作不再抢焦点。
    function browserShouldAutoShow(sessionId: string): boolean {
        if (deps.isFloat()) return false;
        try {
            if (deps.hasFile() && !deps.isEditorCollapsed()) return false;
            const panel = deps.getPanel();
            if (!panel || typeof panel.isOpen !== 'function' || !panel.isOpen()) return false;
            const list = typeof panel.bridgeListSessions === 'function' ? panel.bridgeListSessions() : [];
            const active = Array.isArray(list) ? list.find((s) => s && s.active) : null;
            return !!active && String(active.id) === String(sessionId);
        } catch (e) {
            return false;
        }
    }

    // ---- mode=background：不占标签页的会话浏览器实例 ----
    // 只创建 Go 侧常驻实例（离屏渲染），不建 doc、不进标签栏；会话 browserTabId 指向它，
    // 终端胶囊据此显示；用户点胶囊行再 materializeBrowserTab 把它挂成可见标签页。
    let backgroundBrowserSeq = 0;
    // 无标签后台实例的归属（instance id → session id）：用于会话改绑 / 关闭时回收，
    // 否则一个会话先后建多个 mode=background 实例会留下看不见的孤儿实例。
    // 同一实例可快速收起、重新挂出、再次收起。每次登记都是独立凭据，
    // 异步探活只能操作发起探活时的那次登记，不能把刚挂出的标签又停靠掉。
    const backgroundBrowserSessions = new Map<string, {sessionId: string; persist: boolean}>();
    function releaseBackgroundBrowserForSession(sessionId: string) {
        const sid = String(sessionId || '');
        if (!sid) return Promise.resolve();
        const targets: string[] = [];
        for (const [id, owner] of backgroundBrowserSessions) {
            if (owner.sessionId === sid) targets.push(id);
        }
        for (const id of targets) {
            backgroundBrowserSessions.delete(id);
            // 忽略原因：实例可能已被用户关闭 / 内核错误隔离，回收失败不影响新绑定
            if (backend.BrowserClose) Promise.resolve(backend.BrowserClose(id)).catch(() => {});
        }
        return Promise.resolve();
    }
    // 自动回收（browser-idle-reaper）收走无标签的后台实例后清掉归属登记。
    function forgetBackgroundBrowser(id: string) {
        return backgroundBrowserSessions.delete(String(id || ''));
    }
    function isBackgroundBrowser(id: string) {
        return backgroundBrowserSessions.has(String(id || ''));
    }
    function openBackgroundBrowserTab(url: string, profileKey: string, persist = false) {
        if (!backend.BrowserOpen) {
            deps.flash('当前环境不支持内嵌浏览器', true);
            throw new Error('当前环境不支持内嵌浏览器');
        }
        backgroundBrowserSeq += 1;
        const id = 'browser-bg-' + Date.now().toString(36) + '-' + backgroundBrowserSeq;
        const target = String(url || '').trim() || 'about:blank';
        const profile = String(profileKey || '').trim() || ('tab-' + id);
        const sessionMatch = /^sess-(.+)$/.exec(profile);
        if (sessionMatch) backgroundBrowserSessions.set(id, {sessionId: sessionMatch[1], persist: !!persist});
        const promise = backend.BrowserOpen(id, target, profile, !!persist).then((info) => ({
            id,
            url: (info && info.url) || target,
            title: (info && info.title) || '',
            name: (info && info.title) || (target !== 'about:blank' ? target : '后台浏览器'),
        })).catch((e: any) => {
            backgroundBrowserSessions.delete(id);
            deps.flash('后台浏览器打开失败：' + ((e && e.message) || e), true);
            throw e;
        });
        // 忽略原因：上方 catch 已清理后台登记并 flash 提示；这里只消费 rethrow 的 rejection，避免未处理的 Promise 告警。
        promise.catch(() => {});
        return {id, name: target, browserUrl: target, browserOpenPromise: promise};
    }

    // 用户关闭「AI 会话自建的浏览器标签页」= 退回后台：实例离屏保留 + 重新登记后台归属，
    // 会话 browserTabId 不动，AI 下一次 browser_* 继续在同一个实例上操作。
    // 同步返回 true = 已接管收尾（closeDocNow 不再 BrowserClose）；实例探活失败时按真关收尾。
    function stowAIBrowserTab(doc: SessionBrowserDoc): boolean {
        const id = String((doc && doc.id) || '').trim();
        const sid = String((doc && doc.aiSessionId) || '').trim();
        if (!id || !sid) return false;
        const registration = {sessionId: sid, persist: !!(doc && doc.browserKeep)};
        backgroundBrowserSessions.set(id, registration);
        // 停靠带 doc 的固定视口（与 editor-browser-tab 的 browserStowViewport 同口径）：
        // 只发 0x0 会让固定视口标签页的 media query 跟物理尺寸漂
        const vp = doc && doc.browserViewport;
        const fixed = !!(vp && vp.mode === 'fixed' && vp.width > 0 && vp.height > 0);
        const stow = () => (backend.BrowserStow
            // 忽略原因：停靠失败不影响关闭成功（实例仍在，下次激活标签会重新挂载）
            ? Promise.resolve(backend.BrowserStow(id, fixed && vp ? Math.round(vp.width) : 0, fixed && vp ? Math.round(vp.height) : 0)).catch(() => undefined)
            : Promise.resolve());
        // 实例可能已不存在（打开失败回滚 / 内核错误隔离）：先探活，不在就照原样真关并撤登记
        const probe = backend.BrowserState ? Promise.resolve(backend.BrowserState(id)).catch(() => null) : Promise.resolve(null);
        Promise.resolve(probe).then((st) => {
            if (backgroundBrowserSessions.get(id) !== registration) return;
            if (st && st.id) return stow();
            backgroundBrowserSessions.delete(id);
            // 忽略原因：实例本就不在，关闭失败不影响用户关标签
            if (backend.BrowserClose) return Promise.resolve(backend.BrowserClose(id)).catch(() => {});
            return undefined;
        });
        return true;
    }

    // 终端胶囊点击：有 doc 就切过去；没有（mode=background 创建的无标签实例）就把它挂成标签页。
    function showBrowserTab(tabId: string, info?: BrowserInfo) {
        const id = String(tabId || '').trim();
        if (!id) return null;
        const existing = deps.findDoc(id);
        if (existing) {
            deps.activateDoc(existing);
            deps.reveal(id);
            return existing;
        }
        const doc = deps.materialize(id, info);
        // 会话归属兜底：HUD 传来的 info 可能没有会话 id（浮窗 / 会话刚切走），用后台实例登记补上，
        // 否则关闭该标签页时 stowAIBrowserTab 拿不到归属、后台登记也回填不了
        if (doc && !doc.aiSessionId) {
            const owner = backgroundBrowserSessions.get(id);
            if (owner) doc.aiSessionId = owner.sessionId;
        }
        // 挂成标签页后不再是无标签实例，后续会话改绑时不能把它当孤儿关掉
        if (doc) backgroundBrowserSessions.delete(id);
        return doc;
    }

    // 终端胶囊关闭：有 doc 走统一关闭（AI 会话实例按归属退回后台，其余含 browser tabUnmount 的
    // BrowserClose）；无 doc 的后台实例直接调 Go 绑定关闭。会话绑定按返回值决定是否清。
    async function closeBrowserTabById(tabId: string) {
        const id = String(tabId || '').trim();
        if (!id) return {closed: false, stowed: false};
        const doc = deps.findDoc(id);
        if (doc) {
            // 关闭语义由 closeDocNow 内按 doc 归属判定（这里只回报结果，判据保持单一来源）
            const stowed = shouldStowBrowserDocOnClose(doc);
            deps.closeDoc(doc);
            return {closed: true, stowed};
        }
        backgroundBrowserSessions.delete(id);
        if (backend.BrowserClose) await backend.BrowserClose(id);
        return {closed: true, stowed: false};
    }

    return {
        browserShouldAutoShow, openBackgroundBrowserTab, releaseBackgroundBrowserForSession,
        stowAIBrowserTab, showBrowserTab, closeBrowserTabById, forgetBackgroundBrowser, isBackgroundBrowser,
    };
}

export type SessionBrowserController = ReturnType<typeof createSessionBrowserController>;
