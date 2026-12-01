// browser-bundle.ts：内置浏览器族的工具执行体（AP-15c 自 ai-panel.js 的 executeToolInner switch 抽出）——
// navigate / back / forward / reload / snapshot / screenshot / click / type / press_key / wait /
// scroll / hover / select / evaluate / resize / close 共 16 个工具。
//
// 为什么这一族能搬（2026-12 实测）：按「case 区间内引用的闭包顶层标识符」量依赖面，本例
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
    WAIT_POLL_MS,
} from '../ai-browser-tools.ts';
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
    /** 取（或惰性创建）本会话的浏览器标签页。 */
    ensureBrowserTab: (session: any) => Promise<{id: string}>;
    /** 页面动作闸：站点授权 + 接管态判定，返回拒绝文案或空。 */
    browserActGate: (ctx: any, toolName: string, input: any, tab: any) => Promise<string | null | undefined>;
    /** 宿主浏览器视图（调整视口用；可能为 null）。 */
    browserHost: any;
    /** 会话落盘（截图追加、标签页身份变更）。 */
    persistSessions: () => void;
    /** 工作区外读取授权链（file:// 导航走与 read_file 同口径）。 */
    resolveReadPathWithApproval: (ctx: any, toolName: string, path: string, opts?: any) => Promise<{ok: boolean; path?: string; message?: string}>;
    /** 当前会话权限档（browser_evaluate 的审批路由用）。 */
    currentScopeOf: (session: any) => any;
    /** 动作审批卡（browser_evaluate 展示脚本全文与指纹）。 */
    requestActionApproval: (session: any, toolMessage: any, spec: any) => Promise<any>;
    /** 宿主 app_control 动作（close 走 close_browser_tab，带宿主侧 protectedId 守卫）。 */
    runHostAppAction: ((action: string, params: any) => Promise<any>) | null;
    /** 把 BrowserEval 的原始返回解析成对象（宿主闭包里的纯工具）。 */
    browserEvalObject: (raw: any) => any;
    /** 把快照脚本的返回渲染成给模型看的文本。 */
    browserSnapshotText: (page: any) => string;
};

/**
 * deps：标签页生命周期、页面动作闸与审批链。模块内零写宿主闭包状态。
 */
export function createBrowserToolHandlers(deps: BrowserBundleDeps) {
    const {
        backend, ensureBrowserTab, browserActGate, browserHost, persistSessions,
        resolveReadPathWithApproval, currentScopeOf, requestActionApproval, runHostAppAction,
        browserEvalObject, browserSnapshotText,
    } = deps;

    return {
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
                const resolved = await resolveReadPathWithApproval(ctx, 'browser_navigate', local.path);
                if (!resolved.ok) throw new Error(resolved.message);
                url = local.url;
            } else if (!/^(https?|about|data):/i.test(url)) {
                throw new Error('URL 无效（需以 http/https/about/data 开头；本地文件用 file://）');
            }
            const tab = await ensureBrowserTab(ctx.session);
            await backend.BrowserNavigate(tab.id, url);
            await new Promise((resolve) => setTimeout(resolve, 400));
            let st = null;
            try { st = await backend.BrowserState(tab.id); } catch (e) {}
            return '已导航：' + url + (st ? (String.fromCharCode(10) + '当前页面：' + (st.title || '（加载中）') + ' — ' + (st.url || url)) : '');
        },

        browser_back: async (input: any, ctx: any) => {
            const tab = await ensureBrowserTab(ctx.session);
            await backend.BrowserGoBack(tab.id);
            return '已后退一页。';
        },

        browser_forward: async (input: any, ctx: any) => {
            const tab = await ensureBrowserTab(ctx.session);
            await backend.BrowserGoForward(tab.id);
            return '已前进一页。';
        },

        browser_reload: async (input: any, ctx: any) => {
            const tab = await ensureBrowserTab(ctx.session);
            await backend.BrowserReload(tab.id);
            return '已重新加载页面。';
        },

        browser_snapshot: async (input: any, ctx: any) => {
            const tab = await ensureBrowserTab(ctx.session);
            const script = [
                'JSON.stringify({',
                'title: document.title,',
                'url: location.href,',
                'text: document.body ? document.body.innerText.slice(0, 4000) : "",',
                'inputs: [...document.querySelectorAll("input,textarea,select,button,[role=button]")].slice(0, 30).map((el, i) => ({',
                'tag: el.tagName,',
                'type: el.type || "",',
                'name: el.name || "",',
                'id: el.id || "",',
                'value: el.tagName === "INPUT" && el.type === "password" ? "(password)" : String(el.value || "").slice(0, 40),',
                'selector: el.id ? ("#" + el.id) : (el.name ? ("[name=" + el.name + "]") : (el.tagName.toLowerCase() + ":nth-of-type(" + (i + 1) + ")"))',
                '})),',
                'links: [...document.querySelectorAll("a")].slice(0, 30).map((a) => ({text: a.innerText.trim().slice(0, 60), href: a.href}))',
                '})',
            ].join(' ');
            const raw = await backend.BrowserEval(tab.id, script);
            return browserSnapshotText(browserEvalObject(raw));
        },

        browser_screenshot: async (input: any, ctx: any) => {
            const tab = await ensureBrowserTab(ctx.session);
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
            ctx.session.messages.push(imageMessage);
            persistSessions();
            return '截图已捕获并作为图片附加到对话（下一轮请求模型可见）。';
        },

        browser_click: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const clickText = aiTextOf(input.text).trim();
            if (!selector && !clickText) throw new Error('selector 与 text 至少给一个');
            if (selector && clickText) throw new Error('selector 与 text 只能给一个');
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_click', input, tab);
            if (actGate) return actGate;
            // 文本模式走「最小可点击元素」查找（选择器难写时更稳），选择器模式保持原行为
            const script = clickText
                ? buildTextClickScript(clickText)
                : '(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return JSON.stringify({ok: false, message: "未找到元素"}); el.scrollIntoView({block: "center"}); el.click(); return JSON.stringify({ok: true, tag: el.tagName, text: String(el.innerText || "").slice(0, 60)}); })()';
            const raw = await backend.BrowserEval(tab.id, script);
            const result = browserEvalObject(raw);
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '点击失败');
            return '已点击：' + (result.tag || '元素') + (result.text ? '（' + result.text + '）' : '');
        },

        browser_type: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const text = aiTextOf(input.text);
            if (!selector) throw new Error('selector 为空');
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_type', input, tab);
            if (actGate) return actGate;
            const script = '(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return JSON.stringify({ok: false, message: "未找到元素"}); el.focus(); el.value = ' + JSON.stringify(text) + '; el.dispatchEvent(new Event("input", {bubbles: true})); el.dispatchEvent(new Event("change", {bubbles: true})); return JSON.stringify({ok: true, tag: el.tagName}); })()';
            const raw = await backend.BrowserEval(tab.id, script);
            const result = browserEvalObject(raw);
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '填入失败');
            return '已填入：' + (result.tag || '输入框');
        },

        browser_press_key: async (input: any, ctx: any) => {
            const key = aiTextOf(input.key).trim() || 'Enter';
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_press_key', input, tab);
            if (actGate) return actGate;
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
            const tab = await ensureBrowserTab(ctx.session);
            const startedAt = Date.now();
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
                await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
            }
        },

        browser_scroll: async (input: any, ctx: any) => {
            const script = buildScrollScript({selector: input.selector, byPx: input.byPx, position: input.position});
            const tab = await ensureBrowserTab(ctx.session);
            const result = browserEvalObject(await backend.BrowserEval(tab.id, script));
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '滚动失败');
            return '已滚动：纵向位置 ' + (result.scrollY || 0) + ' / 页面高 ' + (result.scrollHeight || 0) + '。';
        },

        browser_hover: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const script = buildHoverScript(selector);
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_hover', input, tab);
            if (actGate) return actGate;
            const result = browserEvalObject(await backend.BrowserEval(tab.id, script));
            if (!result || result.ok === false) throw new Error(result && result.message ? result.message : '悬停失败');
            return '已悬停：' + (result.tag || '元素') + (result.text ? '（' + result.text + '）' : '') +
                '。注意这是脚本派发事件，CSS :hover 样式不会因此生效；若浮层没出现请改用 browser_click 展开。';
        },

        browser_select: async (input: any, ctx: any) => {
            const selector = aiTextOf(input.selector).trim();
            const script = buildSelectScript(selector, {value: input.value, label: input.label});
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_select', input, tab);
            if (actGate) return actGate;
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
            // 页面脚本审批闸：完全权限直通；写权限档（edit / auto）弹动作审批卡展示脚本全文，
            // 用户勾「本会话允许相同脚本」后同指纹脚本在本会话免重复确认。
            const scope = currentScopeOf(ctx.session);
            // 先过一致性守卫：超长脚本无法逐字核对，直接拒绝（杜绝「看到前 2000 字符、
            // 执行全文」的越权面）；指纹对完整脚本计算，与展示的 scriptText 是同一段。
            const guard = browserScriptApprovalGuard(script);
            const fingerprint = guard.ok ? guard.fingerprint : browserScriptFingerprint(script);
            const alreadyAllowed = !!(ctx.session && Array.isArray(ctx.session.browserScriptAllow)
                && ctx.session.browserScriptAllow.includes(fingerprint));
            const route = browserScriptRoute(scope, alreadyAllowed);
            if (route === 'deny') throw new Error('只读档不允许执行页面脚本');
            if (route === 'approve') {
                if (!guard.ok) throw new Error('页面脚本未执行：' + guard.reason);
                const answer = await requestActionApproval(ctx.session, ctx.toolMessage, buildActionApprovalSpec('browser_evaluate', {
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
            const tab = await ensureBrowserTab(ctx.session);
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
            const tab = await ensureBrowserTab(ctx.session);
            const actGate = await browserActGate(ctx, 'browser_resize', input, tab);
            if (actGate) return actGate;
            const applied = browserHost && typeof browserHost.applyViewport === 'function'
                ? await browserHost.applyViewport(tab.id, {mode: 'fixed', width, height})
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
            if (runHostAppAction) {
                await runHostAppAction('close_browser_tab', {id: tabId});
            }
            ctx.session.browserTabId = '';
            ctx.session.browserTabAdopted = false;
            persistSessions();
            return '已关闭浏览器标签页。';
        },
    };
}
