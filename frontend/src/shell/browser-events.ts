// shell/browser-events.ts：内嵌浏览器标签的导航 / 标题 / 异常事件与显隐同步。
//
// 从 main.ts 的 `if (rt) {…}` 大块里拆出的内聚一组。搬出的直接理由：这组里有
// 两个定时器（250ms 显隐兜底 + resize），必须能被卸载——留在组合根里只能永远挂着，
// 也没法单测。返回值是清理函数。
//
// 显隐兜底的成因（别删）：菜单 / 命令面板 / AI 全屏等浮层没有统一的开关事件，
// 内嵌 WebView2 的 HWND 会永久盖在其他视图上，只有关标签才消失。必须同步「所有」
// 浏览器标签而非仅当前 file，否则那次隐藏被全局锁吞掉后就再无重试路径。
export interface BrowserEventsDeps {
    appEvents: any;
    getDocs: () => any[];
    getBrowserTabRestore: () => any;
    updateBrowserTitle: (doc: any, title: string) => void;
    flash: (msg: string, isErr?: boolean) => void;
    syncAllBrowserTabs: () => void;
    getActiveElement: () => any;
    window: any;
    /** 页面元素拾取回传（browser-pick）：doc 是本窗口的浏览器标签，payload 是页面载荷。 */
    onBrowserPick?: (doc: any, payload: any) => void;
    /** 定时器默认走全局；测试注入假实现以断言注册/清理。 */
    setInterval?: (fn: () => void, ms: number) => any;
    clearInterval?: (id: any) => void;
}

/** 订阅浏览器事件，返回卸载函数（解绑本次的事件处理器、移除 resize 监听并清定时器）。 */
export function subscribeBrowserEvents(deps: BrowserEventsDeps): () => void {
    const findDoc = (data: any) => deps.getDocs().find((d: any) => d.id === (data && data.id));

    const offNav = deps.appEvents.onWindowOrBroadcast('browser-nav', (data: any) => {
        const doc = findDoc(data);
        if (!doc) return;
        if (data.loading !== undefined) doc.loading = !!data.loading;
        if (doc.browserEmpty) {
            doc.browserEmpty.remove();
            doc.browserEmpty = null;
        }
        if (data.url) doc.browserUrl = data.url;
        // 个人浏览器地址变化：通知恢复模块防抖落盘。事件先按 doc 归属过滤过
        // （本窗口没有这个 doc 时上面已 return），不会收到别的窗口的导航。
        const restore = deps.getBrowserTabRestore();
        if (doc.browserPersist && restore) restore.notePersonalNav(data.url);
        if (doc.browserAddr && deps.getActiveElement() !== doc.browserAddr) {
            doc.browserAddr.value = data.url && data.url !== 'about:blank' ? data.url : '';
        }
        if (doc.browserBackBtn && data.canGoBack !== undefined) doc.browserBackBtn.disabled = !data.canGoBack;
        if (doc.browserFwdBtn && data.canGoForward !== undefined) doc.browserFwdBtn.disabled = !data.canGoForward;
        if (data.title) deps.updateBrowserTitle(doc, data.title);
    });

    // browser-title：**Go 侧目前不发射这个事件**。WebView2 的 DocumentTitleChanged 尚未接，
    // 标题当前由 `browser-nav` 的 title 字段承载（见上方的 updateBrowserTitle）。
    // 保留这个订阅是为了将来接 DocumentTitleChanged（SPA 内改 document.title 不触发
    // 导航事件，只能走独立通道）。不要因为「看着像死代码」就删——删了将来要重新找。
    // 也别把它当成标题的常规来源。
    const offTitle = deps.appEvents.onWindowOrBroadcast('browser-title', (data: any) => {
        const doc = findDoc(data);
        if (doc && data && data.title) deps.updateBrowserTitle(doc, data.title);
    });

    const offError = deps.appEvents.onWindowOrBroadcast('browser-error', (data: any) => {
        const doc = findDoc(data);
        if (doc) deps.flash('浏览器进程异常，标签页可能需要重新打开', true);
    });

    // 页面元素拾取回传（Go 的 MessageCallback → browser-pick）：只把本窗口标签页的载荷交给会话。
    const offPick = deps.appEvents.onWindowOrBroadcast('browser-pick', (data: any) => {
        const doc = findDoc(data);
        if (!doc) return;
        if (typeof deps.onBrowserPick === 'function') deps.onBrowserPick(doc, data && data.payload);
    });

    // ===== 浏览器标签显隐同步（resize + 定时兜底，防 WebView2 HWND 永久盖住其他视图）=====
    deps.window.addEventListener('resize', deps.syncAllBrowserTabs);
    const setIntervalFn = deps.setInterval || ((fn: () => void, ms: number) => setInterval(fn, ms));
    const clearIntervalFn = deps.clearInterval || ((id: any) => clearInterval(id));
    const timer = setIntervalFn(() => {
        deps.syncAllBrowserTabs();
    }, 250);

    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        // 同名事件还可能有别的消费者，只移除本次注册的处理器。
        for (const off of [offNav, offTitle, offError, offPick]) {
            if (typeof off === 'function') off();
        }
        clearIntervalFn(timer);
        deps.window.removeEventListener('resize', deps.syncAllBrowserTabs);
    };
}
