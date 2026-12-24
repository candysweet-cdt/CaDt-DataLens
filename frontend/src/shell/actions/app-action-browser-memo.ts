// shell/app-action-browser-memo.ts：app_control 浏览器标签 / 快捷便签动作（main.js 拆分 MB7d）。
// open_browser_tab / adopt_browser_tab / close_browser_tab / open_memo_panel / get_memo /
// add_memo / update_memo / remove_memo 八个 case 的执行体，从 runAppAction 的 switch 迁入。
// adopt_browser_tab 的审批通道走 ctx.requestActionApproval（runAppAction 透传），不另开路径。
type AnyFn = (...args: any[]) => any;
type AppBrowserMemoDeps = {
    openBrowserTab: AnyFn; appActionFindBrowserDoc: AnyFn; buildActionApprovalSpec: AnyFn;
    memoListResultOf: AnyFn; memoListFilterOf: AnyFn; closeDocNow: AnyFn;
    /** 会话标题查询（接管时写进【AI】胶囊 tooltip；查不到就留空，点击仍按 id 跳转）。 */
    sessionTitleOf: AnyFn;
    /**
     * AI 首次创建标签页是否切前台（main.ts 的 browserShouldAutoShow：内容区空 + 面板在本会话）。
     * browser_* 的 ensureBrowserTab 用同一判定；app_control 直接建标签也走它。
     */
    shouldAutoShowBrowser: AnyFn;
    /**
     * 打开一个**不占用内容区标签页**的后台浏览器实例（mode=background）。
     * 只创建 Go 侧常驻实例（离屏渲染），不建 doc、不进标签栏；终端胶囊按会话 browserTabId 显示。
     */
    openBackgroundBrowser: AnyFn;
    /** 会话改绑前回收同会话的无标签后台实例（main.ts 的 releaseBackgroundBrowserForSession）。 */
    releaseBackgroundBrowser: AnyFn;
    // getter 活引用（main.ts 传 `() => memoApi`）：写成对象直传时五个便签动作只在调用那一刻才炸
    memoApi: () => any; docs: () => any[];
};

export function createAppBrowserMemoActions(deps: AppBrowserMemoDeps): Record<string, (p: any, ctx: any) => any> {
    // 构造期 fail-fast：把对象当 getter 传进来时五个便签动作会同时静默失效（实机走查命中）
    if (typeof deps.memoApi !== 'function') {
        throw new Error('createAppBrowserMemoActions: deps.memoApi 必须是 getter（() => memoApi），不能直传对象');
    }
    // 一个会话只绑定一张标签：新标签 / 后台实例取代旧绑定后，旧标签的【AI】胶囊要撤掉，
    // 否则它仍显示「由 AI 会话使用」，点过去却发现 AI 已不在操作它。
    function clearOtherAIBindings(sessionId: any, keepId: any) {
        if (!sessionId) return;
        for (const other of deps.docs()) {
            if (!other || !other.browser || other.id === keepId) continue;
            if (String(other.aiSessionId || '') !== String(sessionId)) continue;
            other.aiSessionId = '';
            other.aiSessionTitle = '';
            // 旧标签不再属于 AI：连「用户交给 AI 的标签」标记一起撤掉（关标签语义回到真关）
            other.browserAITakenOver = false;
        }
    }
    return {
        open_browser_tab: async (p, ctx) => {
            // 调用方会话 id 有两个来源：app_control（ctx.callerSessionId）与
            // browser_* 的 ensureBrowserTab（params.aiSessionId；宿主转发不带 ctx 会话）。
            const callerSessionId = String(ctx.callerSessionId || p.aiSessionId || '');
            // mode=background：建一个不占标签页的后台实例（AI 多步自动化用，不打扰用户标签栏）。
            // 只由 browser_navigate 在首次创建时下发；用户仍可在「终端」胶囊看到它并从那里打开查看。
            const persist = p.persist === true;
            if (p.mode === 'background' && callerSessionId) {
                await deps.releaseBackgroundBrowser(callerSessionId);
                const opened = deps.openBackgroundBrowser(p.url || 'about:blank', p.profileKey || '', persist);
                if (opened && opened.browserOpenPromise) await opened.browserOpenPromise;
                clearOtherAIBindings(callerSessionId, opened && opened.id);
                return {browserTab: {id: opened.id, name: opened.name, url: opened.browserUrl}};
            }
            // activate=false：AI 默认在后台使用本会话的标签页，不抢内容区焦点。
            // 显式传 activate 时按它（browser_* 宿主已按「内容区空 + 面板在本会话」判定一次）；
            // AI 直接用 app_control 建标签时也走同一判定（与 browser_* 一致），非 AI 调用默认前台。
            const activate = typeof p.activate === 'boolean'
                ? p.activate
                : (callerSessionId ? !!deps.shouldAutoShowBrowser(callerSessionId) : true);
            // 切回标签页模式：先回收同会话的无标签后台实例，避免它变成看不见的孤儿
            if (callerSessionId) await deps.releaseBackgroundBrowser(callerSessionId);
            const doc = deps.openBrowserTab(p.url || 'about:blank', p.profileKey || '', {
                activate,
                aiSessionId: p.aiSessionId || callerSessionId,
                aiSessionTitle: p.aiSessionTitle || '',
                persist,
            });
            clearOtherAIBindings(callerSessionId, doc && doc.id);
            // 必须等 Go 侧 WebView2 创建完成再返回：否则 AI 拿到 id 立刻 BrowserNavigate，
            // 两个绑定调用在 Go 侧并发排队，导航先到就报「浏览器标签页不存在或未就绪」，
            // 模型只能重试一次，白烧一轮工具调用。失败会原样抛出。
            if (doc && doc.browserOpenPromise) await doc.browserOpenPromise;
            return {browserTab: {id: doc.id, name: doc.name, url: doc.browserUrl}};
        },
        adopt_browser_tab: async (p, ctx) => {
            // 把用户手动打开的浏览器标签交给当前 AI 会话：全档必弹高危审批卡（含完全权限），
            // 一次性授权、不写长期放行规则。批准后只回标签信息，会话身份由 ai-panel 落盘。
            const doc = deps.appActionFindBrowserDoc(p);
            if (typeof ctx.requestActionApproval !== 'function') {
                throw new Error('接管浏览器标签需要用户在界面审批；当前调用没有审批通道，拒绝执行');
            }
            const url = doc.browserUrl || '';
            const reason = typeof p.reason === 'string' ? p.reason.trim().slice(0, 300) : '';
            // 文案与风险在 ai/security/ai-action-specs.js 的注册表里（P4 第 2 步）
            const answer = await ctx.requestActionApproval(deps.buildActionApprovalSpec('adopt_browser_tab', {
                url, name: doc.name, id: doc.id, reason,
            }));
            if (answer.error) throw new Error('接管浏览器标签审批失败：' + answer.error);
            if (!answer.approved) {
                return {adopted: false, message: answer.cancelled ? '用户已停止生成，未接管浏览器标签。' : '用户拒绝了接管请求：未接管浏览器标签。'};
            }
            // 接管后标签页归属调用方会话：地址栏【AI】胶囊据此显示并支持点回会话。
            // 会话标题只是 tooltip 快照，查不到就留空（点击仍按 id 跳转）。
            if (ctx.callerSessionId) {
                // 接管新标签 = 会话改绑：同会话的无标签后台实例不再可达，先回收
                await deps.releaseBackgroundBrowser(ctx.callerSessionId);
                doc.aiSessionId = String(ctx.callerSessionId);
                // 显式标记「这是用户交给 AI 的标签」：关闭它 = 用户想关掉自己的标签页，
                // 必须真关实例（关标签退回后台只适用于 AI 自建的标签页，见 tab-kinds 判据）。
                doc.browserAITakenOver = true;
                let title = '';
                try { title = String(deps.sessionTitleOf(doc.aiSessionId) || ''); } catch (e) { title = ''; }
                doc.aiSessionTitle = title;
                // 会话只绑定一张标签：接管新标签后，旧标签 / 旧后台实例的胶囊一并撤掉
                clearOtherAIBindings(doc.aiSessionId, doc.id);
            }
            return {adopted: true, browserTab: {id: doc.id, name: doc.name, url}};
        },
        close_browser_tab: (p, ctx) => {
            if (p.protectedId != null && p.protectedId !== '') {
                const protectedDoc = deps.docs().find((d: any) => d.browser && d.id === p.protectedId);
                if (protectedDoc) throw new Error('这是你交给 AI 的浏览器标签页，AI 不能关闭，请手动关闭');
            }
            const target = deps.docs().find((d: any) => d.browser && (d.id === p.id || d.name === p.name || d.browserUrl === p.url));
            if (!target) throw new Error('未找到浏览器标签页');
            // AI 主动关闭 = 真释放 WebView2 实例：不能走「关标签页退回后台」的用户语义，
            // 否则它报告「已关闭」而实例还在后台继续跑。
            deps.closeDocNow(target, false, {closeBrowserInstance: true});
            return {closed: true};
        },
        // ===== 快捷便签（数据与变更通路在 bridge-memo-view 的 deps.memoApi()，AI 与界面同源）=====
        open_memo_panel: (p, ctx) => {
            return {opened: true, message: deps.memoApi().open(p.scope)};
        },
        get_memo: async (p, ctx) => {
            return deps.memoListResultOf(p.scope, await deps.memoApi().list(p.scope, deps.memoListFilterOf(p))); // 清单+贴图，整形在域模块
        },
        add_memo: async (p, ctx) => {
            const tags = Array.isArray(p.tags) ? p.tags.map((t: any) => String(t)) : undefined;
            return {result: await deps.memoApi().add(p.scope, p.kind, p.block_id, String(p.text == null ? '' : p.text), tags, p.title)};
        },
        update_memo: async (p, ctx) => {
            const patch: Record<string, any> = {};
            if (p.title != null) patch.title = String(p.title);
            if (p.text != null) patch.text = String(p.text);
            if (p.kind != null) patch.kind = String(p.kind);
            if (Array.isArray(p.tags)) patch.tags = p.tags.map((t: any) => String(t));
            if (p.index != null) patch.index = Number(p.index);
            return {result: await deps.memoApi().update(p.scope, String(p.id == null ? '' : p.id), patch)};
        },
        remove_memo: async (p, ctx) => {
            return {result: await deps.memoApi().remove(p.scope, String(p.id == null ? '' : p.id))};
        },
    };
}
