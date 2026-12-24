// browser-bundle.ts：内置浏览器族的工具执行体（AP-15c 自 ai-panel.js 的 executeToolInner switch 抽出）——
// navigate / back / forward / reload / snapshot / screenshot / click / type / press_key / wait /
// scroll / hover / select / evaluate / resize / close 共 16 个工具，外加后台隐藏式只读的
// hidden_browser_read（Go 侧 BrowserReadHidden，不建可见标签）。
//
// 为什么这一族能搬（实测）：按「case 区间内引用的闭包顶层标识符」量依赖面，本例
// 依赖 9 个宿主符号（确保标签页、动作闸、视口、落盘、读授权、审批、宿主动作与两个读取辅助），
// 且全部是**函数直传**；而 app_control（18）/ background_command（17）那类属密集共享执行体，
// 仍留主文件（AGENTS.md 的「case 仅用于存量工具」）。
//
// 状态边界（arch-policy R6/R7）：
//   · 本模块不持有跨调用状态，也不读写宿主闭包变量；
//   · 唯一"写"是改**调用方传入的 ctx.session**（会话标签页身份 / 追加截图消息），
//     那是工具的正常语义（ctx 是参数，不是宿主闭包），落盘经 deps.persistSessions 回调；
//   · 页面操作一律经 deps.browserActGate —— 站点授权与接管态判定不在本模块重写。
//
// 审批链保持原样：browser_evaluate 的「只读档拒绝 → 写档弹卡（全文 + 指纹）→ 完全权限直通」
// 与 browserActGate 的顺序、参数都未改动；改这里必须同步 docs/finished-plans 里的审批口径。

import {aiTextOf, aiNormalizeImage} from '../../core/ai-constants.ts';
// C 类纯函数：原本经 deps 从 browserHost 工厂实例传入，现直接 import（依赖倒置 R1）。
import {browserEvalObject, browserSnapshotText} from '../ai-browser-host.ts';
import {
    buildHoverScript,
    buildPressKeyScript,
    buildScrollScript,
    buildSelectScript,
    buildTextClickScript,
    buildWaitProbe,
    clampWaitTimeout,
    describeKeyCombo,
    describeWait,
    formatHiddenRead,
    WAIT_POLL_MS,
} from '../ai-browser-tools.ts';
import {browserPause,createBrowserSnapshots,isBrowserStopped,nativeBrowserOperation,pinnedPage,serialBrowserTools,waitOnPage} from '../browser-runtime.ts';
import {createBrowserBatch} from '../browser-batch.ts';
import {normalizeFileUrlTarget} from '../ai-file-tools.ts';
import {normalizeAppMessage} from '../../security/ai-app-message.ts';
import {
    browserScriptApprovalGuard,
    browserScriptFingerprint,
    browserScriptRoute,
} from '../../security/ai-app-approval.ts';
import {buildActionApprovalSpec} from '../../../core/action-approval-spec.ts';

export type BrowserBundleDeps = {
    /** 后端绑定（导航 / 前进后退 / 求值 / 状态 / 截图）。 */
    backend: any;
    /** 标签页生命周期。 */
    tabs: {
        /** 取（或惰性创建）本会话的浏览器标签页；mode=background 时创建无标签页的后台实例；persist=true 建持久化浏览器。 */
        ensure: (session: any, options?: {mode?: 'tab' | 'background'; persist?: boolean}) => Promise<{id: string}>;
        /** 宿主浏览器视图（调整视口用；可能为 null）。 */
        host: any;
    };
    /** 页面动作闸：站点授权 + 接管态 + 当前权限档。 */
    gate: {
        /** 站点授权 + 接管态判定，返回拒绝文案或空。 */
        act: (ctx: any, toolName: string, input: any, tab: any) => Promise<string | null | undefined>;
        /**
         * 本会话「后台浏览器全部操作（含页面脚本）」授权卡：只在 AI 自己的标签页上弹，
         * 接管 / 用户标签页返回空串（由调用方继续走站点卡 / 逐脚本卡）。
         */
        backgroundAccess: (ctx: any, toolName: string) => Promise<string | null | undefined>;
        /** 当前会话权限档（browser_evaluate 的审批路由用）。 */
        scopeOf: (session: any) => any;
        /**
         * 项目域名规则闸门（browser_navigate 用）：deny 直接拒绝、ask 弹审批。
         * 与联网工具的 webTarget 分开——内嵌浏览器不依赖外部抓取服务，不受「网页抓取来源」开关影响。
         */
        webRule: (target: string, ctx: any, toolName: string) => Promise<string>;
        /**
         * 联网目标闸门（hidden_browser_read 用）：联网来源开关 + 项目域名规则（deny 直接拒绝、
         * ask 弹审批），与 web_fetch / read_image 的网图通道同源。返回非空文本即本次不读。
         */
        webTarget: (target: string, ctx: any, toolName: string) => Promise<string>;
    };
    /** 审批链。 */
    approval: {
        /** 动作审批卡（browser_evaluate 展示脚本全文与指纹）。 */
        request: (session: any, toolMessage: any, spec: any) => Promise<any>;
        /** 工作区外读取授权链（file:// 导航走与 read_file 同口径）。 */
        readPath: (ctx: any, toolName: string, path: string, opts?: any) => Promise<{ok: boolean; path?: string; message?: string}>;
    };
    /** 会话落盘（截图追加、标签页身份变更）。 */
    persistSessions: () => void;
    queueImage?: (session:any, message:any) => void;
    /** 宿主 app_control 动作（close 走 close_browser_tab，带宿主侧 protectedId 守卫）。 */
    runHostAppAction: ((action: string, params: any) => Promise<any>) | null;
    /**
     * 后台浏览器读取的起止通知（HUD「终端」弹层据此立刻显示 / 收掉「后台浏览器」行；
     * 真源仍是 Go 侧 BrowserHiddenStatus，这里只负责让界面不用等下一轮轮询）。
     */
    onHiddenBrowserActivity?: ((phase: 'start' | 'end') => void) | null;
};

// ===== 浏览器工具执行体（createBrowserToolHandlers：browser_navigate / snapshot / screenshot / click / type 等） =====
/**
 * deps：标签页生命周期、页面动作闸与审批链。模块内零写宿主闭包状态。
 */
export function createBrowserToolHandlers(deps: BrowserBundleDeps) {
    const {backend, tabs, gate, approval, persistSessions, runHostAppAction} = deps;
    const onHiddenBrowserActivity = typeof deps.onHiddenBrowserActivity === 'function'
        ? deps.onHiddenBrowserActivity
        : null;

    const snapshot=createBrowserSnapshots(deps);
    const batch=createBrowserBatch(deps,snapshot);
    // The cursor is deliberately optional. Only an explicit opt-in in this
    // tab's toolbar can enable it. A grant never follows a page change.
    async function recheck(ctx:any,tab:any,selector='') {
        if (isBrowserStopped(ctx) || ctx.session.planMode) throw new Error('已停止，页面动作未发送');
        if (!tab.state?.pageEpoch) return;
        const now=await pinnedPage(deps,ctx,{id:tab.id});
        if(now.pageEpoch!==tab.state.pageEpoch || now.url!==tab.state.url || deps.gate.scopeOf(ctx.session)==='read')
            throw new Error('页面或权限已变化，操作未发送');
        if (!selector || !tab.state.actionCursor || ctx.session.browserTabAdopted) return;
        await nativeBrowserOperation(deps,ctx,now,'cursor',{selector},650);
        const after=await pinnedPage(deps,ctx,{id:tab.id});
        if(after.pageEpoch!==now.pageEpoch || after.url!==now.url || ctx.session.planMode || deps.gate.scopeOf(ctx.session)==='read')
            throw new Error('页面或权限已变化，操作未发送');
    }
    return serialBrowserTools(deps, {
        browser_batch: async (input:any,ctx:any) => batch(input,ctx),
        browser_navigate: async (input: any, ctx: any) => {
            let url = aiTextOf(input.url).trim();
            if (/^file:/i.test(url)) {
                // 本地文件走读权限链（与 read_file 同口径）：工作区内直开；工作区外
                // 点名/已批准读根/auto·full 直开，read/edit 弹审批，应用数据目录硬拒。
                // 否则 browser_snapshot/evaluate 能读页面内容，等于绕开工作区外读取审批。
                // normalizeFileUrlTarget 的返回是宽 union（ok 被推成 boolean），这里按字面量
                // 收窄一次，让下面三行能直接取 path/url——不改函数自己的签名（它被多处共用）。
                const local = normalizeFileUrlTarget(url) as
                    {ok: true; path: string; url: string} | {ok: false; reason: string};
                if (!local.ok) throw new Error(local.reason);
                const resolved = await approval.readPath(ctx, 'browser_navigate', local.path);
                if (!resolved.ok) throw new Error(resolved.message);
                url = local.url;
            } else if (!/^(https?|about|data):/i.test(url)) {
                throw new Error('URL 无效（需以 http/https/about/data 开头；本地文件用 file://）');
            }
            // 项目域名规则对 AI 导航同样生效（与 web_fetch / hidden_browser_read 同源）：
            // Web(deny) 直接拒绝、Web(ask) 弹审批。后台浏览器授权卡里「项目规则仍生效」就靠这里。
            // 注意只用 webRule：内嵌浏览器不依赖外部抓取服务，不应被「网页抓取来源」开关停用。
            if (/^https?:/i.test(url)) {
                const blocked = await gate.webRule(url, ctx, 'browser_navigate');
                if (blocked) return blocked;
            }
            const tab = await tabs.ensure(ctx.session, {
                mode: aiTextOf(input.mode).trim().toLowerCase() === 'background' ? 'background' : 'tab',
                persist: input.persist === true,
            });
            await backend.BrowserNavigate(tab.id, url);
            // BrowserNavigate already waits for NavigationCompleted (up to 3 s).
            if (isBrowserStopped(ctx)) throw new Error('导航已发送，后续操作已停止');
            let st = null;
            try { st = await backend.BrowserState(tab.id); } catch (e) {}
            return '已导航：' + url + (st ? (String.fromCharCode(10) + '当前页面：' + (st.title || '（加载中）') + ' — ' + (st.url || url)) : '');
        },

        browser_back: async (input: any, ctx: any) => {
            const tab = await tabs.ensure(ctx.session);
            await backend.BrowserGoBack(tab.id);
            return '已后退一页。';
        },

        browser_forward: async (input: any, ctx: any) => {
            const tab = await tabs.ensure(ctx.session);
            await backend.BrowserGoForward(tab.id);
            return '已前进一页。';
        },

        browser_reload: async (input: any, ctx: any) => {
            const tab = await tabs.ensure(ctx.session);
            await backend.BrowserReload(tab.id);
            return '已重新加载页面。';
        },

        browser_snapshot: async (input: any, ctx: any) => {
            const tab = await tabs.ensure(ctx.session);
            if (backend.BrowserAction && (tab as any).state?.pageEpoch) {
                return snapshot(ctx,await pinnedPage(deps,ctx,tab),input);
            }
            if (Object.keys(input).length) throw new Error('当前内核不支持增量快照');
            const script = [
                'JSON.stringify({',
                'title: document.title,',
                'url: location.origin + location.pathname,',
                'text: document.body ? document.body.innerText.slice(0, 4000) : "",',
                'inputs: [...document.querySelectorAll("input,textarea,select,button,[role=button]")].slice(0, 30).map((el, i) => ({',
                'tag: el.tagName,',
                'type: el.type || "",',
                'name: el.name || "",',
                'id: el.id || "",',
                'value: "",',
                'selector: el.id ? ("#" + el.id) : (el.name ? ("[name=" + el.name + "]") : "")',
                '})),',
                'links: [...document.querySelectorAll("a")].slice(0, 30).map((a) => ({text: a.innerText.trim().slice(0, 60), href: a.origin+a.pathname}))',
                '})',
            ].join(' ');
            const raw = await backend.BrowserEval(tab.id, script);
            return browserSnapshotText(browserEvalObject(raw));
        },

        browser_screenshot: async (input: any, ctx: any) => {
            const tab = await tabs.ensure(ctx.session);
            if (!backend.BrowserCaptureScreenshot) throw new Error('截图通道不可用');
            const base64 = await backend.BrowserCaptureScreenshot(tab.id);
            if (!base64 || base64.length < 50) throw new Error('截图数据为空');
            const normalized = aiNormalizeImage({mime: 'image/png', data: base64, name: '浏览器截图'});
            if (!normalized) throw new Error('截图数据无法解析');
            const imageMessage = {
                role: 'user',
                content: '[浏览器截图（browser_screenshot 工具自动附加）]',
                images: [normalized],
                app: normalizeAppMessage({kind: 'browser', label: '浏览器截图', icon: 'camera'}),
                ts: Date.now(),
            };
            if (isBrowserStopped(ctx) || (ctx.session.browserTabId && ctx.session.browserTabId!==tab.id))
                throw new Error('已停止或页面切换，未附加截图');
            if (deps.queueImage) deps.queueImage(ctx.session, {...imageMessage, sourceToolCallId:ctx.toolMessage?.toolCallId});
            else {ctx.session.messages.push(imageMessage); persistSessions();}
            return '截图已捕获并作为图片附加到对话（下一轮请求模型可见）。';
        },

        browser_click: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const clickText = aiTextOf(input.text).trim();
            if (!selector && !clickText) throw new Error('selector 与 text 至少给一个');
            if (selector && clickText) throw new Error('selector 与 text 只能给一个');
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_click', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab,selector);
            // 文本模式走「最小可点击元素」查找（选择器难写时更稳），选择器模式保持原行为
            const script = clickText
                ? buildTextClickScript(clickText)
                : '(() => { const targets = document.querySelectorAll(' + JSON.stringify(selector) + '); const el=targets[0]; if (targets.length!==1 || !el.getClientRects().length || el.matches(":disabled,[aria-disabled=true]")) return JSON.stringify({ok:false,message:"需要唯一可见且可用的目标"}); el.scrollIntoView({block: "center"}); el.click(); return JSON.stringify({ok: true, tag: el.tagName, text: String(el.innerText || "").slice(0, 60)}); })()';
            const raw = await backend.BrowserEval(tab.id, script);
            const result = browserEvalObject(raw);
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '点击失败');
            return '已点击：' + (result.tag || '元素') + (result.text ? '（' + result.text + '）' : '');
        },

        browser_type: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const text = aiTextOf(input.text);
            if (!selector) throw new Error('selector 为空');
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_type', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab,selector);
            const script = '(() => { const targets = document.querySelectorAll(' + JSON.stringify(selector) + '); const el=targets[0]; if (targets.length!==1 || !el.getClientRects().length || el.matches(":disabled,[aria-disabled=true]") || el.readOnly || el.type==="file") return JSON.stringify({ok:false,message:"需要唯一可见且可写的输入框"}); const wanted=' + JSON.stringify(text) + '; el.focus(); el.value=wanted; el.dispatchEvent(new Event("input", {bubbles: true})); el.dispatchEvent(new Event("change", {bubbles: true})); if (!el.isConnected || el.value!==wanted) return JSON.stringify({ok:false,message:"已派发，值未保留，先检查页面再决定"}); return JSON.stringify({ok: true, tag: el.tagName}); })()';
            const raw = await backend.BrowserEval(tab.id, script);
            const result = browserEvalObject(raw);
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '填入失败');
            return '已填入：' + (result.tag || '输入框');
        },

        browser_press_key: async (input: any, ctx: any) => {
            const key = aiTextOf(input.key).trim() || 'Enter';
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_press_key', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab);
            const raw = await backend.BrowserEval(tab.id, buildPressKeyScript(key, input.modifiers));
            browserEvalObject(raw);
            return '已派发按键：' + describeKeyCombo(key, input.modifiers);
        },

        browser_wait: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const waitText = aiTextOf(input.text).trim();
            const urlPart = aiTextOf(input.url).trim();
            const cond = {selector, text: waitText, url: urlPart};
            const what = describeWait(cond);
            if (!what) throw new Error('至少给出 selector / text / url 之一');
            const timeoutMs = clampWaitTimeout(input.timeoutMs);
            const probe = buildWaitProbe(cond);
            const tab = await tabs.ensure(ctx.session);
            const startedAt = Date.now();
            if (input.state && (!selector || !['present','visible','hidden','enabled'].includes(input.state)))
                throw new Error('等待状态需要 selector 和有效的 state');
            if (backend.BrowserAction && (tab as any).state?.pageEpoch && !(tab as any).state.loading && !urlPart) {
                const ok=await waitOnPage(deps,ctx,await pinnedPage(deps,ctx,tab),{...cond,state:input.state},timeoutMs);
                if (!ok) throw new Error('等待条件未满足、已取消或页面已切换，请重新读取');
                return '已满足等待条件（'+(Date.now()-startedAt)+'ms）。';
            }
            if (input.state && input.state!=='present') throw new Error('带状态等待需要稳定页面，请先等待导航结束');
            let lastError = '';
            while (true) {
                let ok = false;
                try {
                    const result = browserEvalObject(await backend.BrowserEval(tab.id, probe));
                    ok = !!(result && result.ok);
                } catch (e) {
                    // 页面正在导航时脚本上下文会短暂失效，记下原因继续等（到点再报）
                    lastError = String((e && (e as any).message) || e);
                }
                if (ok) {
                    return '已满足等待条件（' + (Date.now() - startedAt) + 'ms）：' + what + '。';
                }
                if (Date.now() - startedAt >= timeoutMs) {
                    throw new Error('等待超时（' + timeoutMs + 'ms）未满足：' + what +
                        (lastError ? '；期间脚本报错：' + lastError : '') +
                        '。可先用 browser_snapshot 看当前页面状态，或加大 timeoutMs。');
                }
                await browserPause(ctx, WAIT_POLL_MS);
            }
        },

        browser_scroll: async (input: any, ctx: any) => {
            const script = buildScrollScript({selector: input.selector, byPx: input.byPx, position: input.position});
            const tab = await tabs.ensure(ctx.session);
            const result = browserEvalObject(await backend.BrowserEval(tab.id, script));
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '滚动失败');
            return '已滚动：纵向位置 ' + (result.scrollY || 0) + ' / 页面高 ' + (result.scrollHeight || 0) + '。';
        },

        browser_hover: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const script = buildHoverScript(selector);
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_hover', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab,selector);
            const result = browserEvalObject(await backend.BrowserEval(tab.id, script));
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '悬停失败');
            return '已悬停：' + (result.tag || '元素') + (result.text ? '（' + result.text + '）' : '') +
                '。注意这是脚本派发事件，CSS :hover 样式不会因此生效；若浮层没出现请改用 browser_click 展开。';
        },

        browser_select: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const script = buildSelectScript(selector, {value: input.value, label: input.label});
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_select', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab,selector);
            const result = browserEvalObject(await backend.BrowserEval(tab.id, script));
            if (!result || result.ok === false) {
                const options = Array.isArray(result && result.options)
                    ? '可选值：' + result.options.map((o: any) => (o.value === o.label ? o.value : o.value + '（' + o.label + '）')).join(' / ')
                    : '';
                throw new Error(((result && result.message) || '选择失败') + (options ? '；' + options : ''));
            }
            return '已选择：' + (result.label || result.value || '') + '（value=' + result.value + '）' +
                (result.count ? '；该下拉共 ' + result.count + ' 项' : '') + '。';
        },

        browser_evaluate: async (input: any, ctx: any) => {
            const script = aiTextOf(input.script);
            if (!script.trim()) throw new Error('script 为空');
            // 页面脚本审批闸：完全权限直通；AI 自己的标签页在「本会话后台浏览器授权」生效后
            // 也直通（授权卡已覆盖脚本）；接管 / 用户标签页保持逐脚本确认。
            const scope = gate.scopeOf(ctx.session);
            // 先过一致性守卫：超长脚本无法逐字核对，直接拒绝（杜绝「看到前 2000 字符、
            // 执行全文」的越权面）；指纹对完整脚本计算，与展示的 scriptText 是同一段。
            const guard = browserScriptApprovalGuard(script);
            const fingerprint = guard.ok ? guard.fingerprint : browserScriptFingerprint(script);
            const alreadyAllowed = !!(ctx.session && Array.isArray(ctx.session.browserScriptAllow)
                && ctx.session.browserScriptAllow.includes(fingerprint));
            const route = browserScriptRoute(scope, alreadyAllowed);
            if (route === 'deny') throw new Error('只读档不允许执行页面脚本');
            if (route === 'approve') {
                const adopted = !!(ctx.session && ctx.session.browserTabAdopted);
                if (!adopted && !(ctx.session && ctx.session.browserBackgroundGrant === true)) {
                    // 首次在 AI 自己的标签页上执行脚本：弹一次会话级后台浏览器授权卡（含脚本），
                    // 勾选「本会话允许」后后续脚本不再逐段询问。
                    const denied = await gate.backgroundAccess(ctx, 'browser_evaluate');
                    if (denied) return denied;
                } else if (adopted) {
                    // 接管 / 用户标签页：展示脚本全文 + 指纹，勾选后同指纹免重复确认
                    if (!guard.ok) throw new Error('页面脚本未执行：' + guard.reason);
                    const answer = await approval.request(ctx.session, ctx.toolMessage, buildActionApprovalSpec('browser_evaluate', {
                        scriptLength: script.length,
                        // 全文与指纹经 passThrough 原样透传（不经 target 截断）
                        scriptHash: fingerprint,
                        scriptText: guard.text,
                    }));
                    if (answer.error) throw new Error('页面脚本审批失败：' + answer.error);
                    if (!answer.approved) {
                        return answer.cancelled ? '用户已停止生成，页面脚本未执行。' : '用户拒绝了页面脚本：未执行。';
                    }
                }
            }
            const tab = await tabs.ensure(ctx.session);
            const raw = await backend.BrowserEval(tab.id, script);
            const result = browserEvalObject(raw);
            return '脚本结果：' + (typeof result === 'string' ? result : JSON.stringify(result)).slice(0, 4000);
        },

        browser_resize: async (input: any, ctx: any) => {
            const width = Math.round(Number(input.width));
            const height = Math.round(Number(input.height));
            if (!Number.isFinite(width) || !Number.isFinite(height)) throw new Error('width / height 必须是数字');
            if (width < 200 || width > 8000 || height < 200 || height > 8000) {
                throw new Error('宽高需在 200–8000 像素之间');
            }
            const tab = await tabs.ensure(ctx.session);
            const actGate = await gate.act(ctx, 'browser_resize', input, tab);
            if (actGate) return actGate;
            await recheck(ctx,tab);
            const applied = tabs.host && typeof tabs.host.applyViewport === 'function'
                ? await tabs.host.applyViewport(tab.id, {mode: 'fixed', width, height})
                : null;
            if (!applied || !applied.applied) throw new Error('浏览器标签页不在当前窗口，无法调整视口');
            return '浏览器视口已调整为 ' + width + '×' + height +
                '（页面按该分辨率等比缩放到标签页内，媒体查询与 innerWidth 都是该尺寸；可通过工具条按钮恢复自适应）。';
        },

        browser_close: async (input: any, ctx: any) => {
            const tabId = ctx.session.browserTabId;
            if (!tabId) return '本会话没有绑定的浏览器标签页。';
            // 用户交给 AI 的标签禁止 AI 关闭（宿主侧 close_browser_tab 也有 protectedId 守卫，
            // 双保险）；只由用户手动关闭。
            if (ctx.session.browserTabAdopted) {
                return '这是你手动打开并交给我的浏览器标签页，我不能关闭它，请手动关闭。';
            }
            // 有 doc 的标签页走 app_control 统一关闭；mode=background 创建的无标签实例
            // 在 docs 里找不到，回退到 Go 绑定直接关闭。
            let closedByHost = false;
            if (runHostAppAction) {
                try {
                    await runHostAppAction('close_browser_tab', {id: tabId});
                    closedByHost = true;
                } catch (e) {
                    if (!backend.BrowserClose) throw e;
                }
            }
            if (!closedByHost && backend.BrowserClose) await backend.BrowserClose(tabId);
            ctx.session.browserTabId = '';
            ctx.session.browserTabAdopted = false;
            ctx.session.browserTabPersist = false;
            persistSessions();
            return '已关闭浏览器标签页。';
        },

        hidden_browser_read: async (input: any, ctx: any) => {
            // 后台隐藏式只读浏览器（Go 侧 BrowserReadHidden）：实例与 profile 名由会话 id 在 Go 侧推导。
            // 不走 tabs.ensure——那是本会话的可见标签，profile 与登录态都不相通。
            if (typeof backend.BrowserReadHidden !== 'function') {
                // 先于审批判可用性（纯读、无副作用）：别让用户批准完才被告知用不了
                throw new Error('后台浏览器不可用（当前后端没有 BrowserReadHidden 绑定，请重新构建或更新应用）');
            }
            let url = aiTextOf(input.url).trim();
            if (/^file:/i.test(url)) {
                // 本地文件与 browser_navigate 逐字同口径（与 read_file 同一条读授权链）：
                // 工作区内直开；工作区外与按档分流的应用数据目录都交给授权链裁决。Go 侧信任这条链、
                // 不做二次路径判断，但读取期间把顶层文档锁在这个文件上（页面自跳转到别的本地文件会被拦截）。
                const local = normalizeFileUrlTarget(url) as
                    {ok: true; path: string; url: string} | {ok: false; reason: string};
                if (!local.ok) throw new Error(local.reason);
                // 网络共享（file://主机/共享）会走 SMB 去连别的机器：Go 侧会拒，这里提前拒掉，不让它先进审批链
                if (local.path.startsWith('//')) {
                    throw new Error('file:// 只接受本机路径（不接受网络共享地址）');
                }
                const resolved = await approval.readPath(ctx, 'hidden_browser_read', local.path);
                if (!resolved.ok) throw new Error(resolved.message);
                url = local.url;
            } else if (!/^https?:/i.test(url)) {
                throw new Error('URL 无效（需以 http:// 或 https:// 开头；本地文件用 file://）');
            }
            // 目标域名闸与 web_fetch 同源：项目规则 deny 直接拒绝、ask 弹审批
            if (/^https?:/i.test(url)) {
                const blocked = await gate.webTarget(url, ctx, 'hidden_browser_read');
                if (blocked) return blocked;
            }
            const sessionId = aiTextOf(ctx.session && ctx.session.id).trim();
            if (!sessionId) throw new Error('会话未就绪，无法使用后台浏览器');
            // 0 = 让 Go 侧取默认值；上限与夹取也在 Go 侧（绑定是唯一真源）
            const waitMs = Math.round(Number(input.waitMs));
            const maxChars = Math.round(Number(input.maxChars));
            const askWait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
            const askChars = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 0;
            // 通知 HUD 立刻催一次状态查询（实例可能还在排队 / 创建，HUD 会按节奏跟踪到出现）
            if(isBrowserStopped(ctx) || ctx.session.id!==sessionId) throw new Error('隐藏读取已停止');
            if (onHiddenBrowserActivity) onHiddenBrowserActivity('start');
            let page;
            try {
                page = await backend.BrowserReadHidden(sessionId, url, askWait, askChars);
            } finally {
                if (onHiddenBrowserActivity) onHiddenBrowserActivity('end');
            }
            if(isBrowserStopped(ctx) || ctx.session.id!==sessionId) throw new Error('隐藏读取已停止，结果已丢弃');
            return formatHiddenRead(page, url, {waitMs: askWait, maxChars: askChars});
        },
    });
}
