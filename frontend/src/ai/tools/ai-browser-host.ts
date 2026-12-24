// ai-browser-host.ts：内置浏览器的**宿主侧**能力（AP-16b 自 ai-panel.js 的「浏览器使用」节抽出）——
// 页面交互闸 browserActGate、标签页惰性创建 ensureBrowserTab、脚本结果解包 browserEvalObject、
// 页面快照文本 browserSnapshotText。
//
// 与 tools/bundles/browser-bundle.ts 的分工：那边是**工具执行体**（16 个工具怎么编排），
// 这边是它们依赖的**宿主能力**（闸怎么判、标签页从哪来）。搬走后 browser-bundle 的 deps
// 来源从「ai-panel 闭包」变成「本模块导出 + ai-panel 薄转发」，依赖链少一跳。
//
// 语义逐字保留（改之前先读 docs/unfinished-plans/permission-policy-table.md §2.3b）：
//   ① 档位判定走能力表（read=deny / edit+auto=ask / full=allow），与执行侧兜底同源；
//   ② ask 档弹动作审批卡，勾「本会话允许操作该站点」后同 origin 免重复询问；
//   ③ 输入内容绝不回显（只给字数）——审批卡会随 toolMessage 落进会话 JSONL，
//      密码一旦回显就永久留档。
//
// 状态边界（arch-policy R7）：模块零写宿主闭包状态。会话上的 browserTabId /
// browserTabAdopted 是**传入参数**的字段（工具语义），落盘经 deps.persistSessions。

import {policyDenyText, resolveScopePolicy} from '../security/permission-policy.ts';
import {browserActSummary, browserOriginOf} from './ai-browser-act.ts';
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';

export type BrowserHostDeps = {
    /** 后端绑定（BrowserState 等）。 */
    backend: any;
    /** 宿主浏览器视图；为空时视为「浏览器宿主不可用」。 */
    view: any;
    /** 宿主 app_control 动作（open_browser_tab）。 */
    appActions: {
        run: (action: string, params: any) => Promise<any>;
    };
    /** 会话：落盘 + 当前权限档。 */
    session: {
        persist: () => void;
        scopeOf: (session: any) => any;
    };
    /** 动作审批卡。 */
    approval: {
        request: (session: any, toolMessage: any, spec: any) => Promise<any>;
    };
    /**
     * AI 标签页「首次创建是否切前台」判定（auto/edit/full 都适用）：
     * 内容区为空且 AI 面板正开着发起工具的会话才切前台，否则后台创建。
     * 只在标签页首次创建时调用一次；已存在的标签页永不重新判定（不抢焦点）。
     * `shouldShow(sessionId)` 由宿主提供（browser_* 与 app_control open_browser_tab 共用同一判定）。
     */
    autoShow?: {
        shouldShow: (sessionId: any) => boolean;
    } | null;
};

/**
 * deps：后端、宿主浏览器视图与审批通道。模块内零写宿主状态。
 */

// ---- 纯函数：提为模块级导出（依赖倒置 R1）----
// 原本定义在 createAiBrowserHost 工厂内部，靠 deps 传给 browser-bundle。
// 两者都不读闭包状态：一个解 JSON 包装，一个把快照渲染成给模型看的文本。
/** ExecuteScript 返回 {result:{value:"<json>"}}；把脚本结果对象解出来。 */

export function browserEvalObject(raw: any) {
    // WebView2 ExecuteScript 的返回就是「脚本结果值的 JSON 序列化」——不是 CDP
    // Runtime.evaluate 的 {result:{value}} 包装（CallCDP 通道已禁用，见
    // browser_windows.go BrowserEval 上方注释）。此前按 CDP 形态解包导致
    // 恒为 undefined：browser_evaluate 的 .slice、browser_click 的「点击失败」
    // browser_snapshot 的 reading 'title' 都是这一个根因。
    // 脚本若 return JSON.stringify(...) 会得到二次编码的字符串，这里再解一层。
    let outer;
    try {
        outer = JSON.parse(raw);
    } catch (e) {
        throw new Error('脚本结果解析失败（外层）');
    }
    if (typeof outer === 'string') {
        try {
            return JSON.parse(outer);
        } catch (e) {
            return outer;
        }
    }
    return outer;
}

export function browserSnapshotText(page: any) {
    const lines = [
        '页面：' + (page.title || '（无标题）') + ' — ' + (page.url || ''),
    ];
    // 正文压平空白后再截断：innerText 里大量换行会把上下文吃满，而模型需要的是内容
    // 不是排版。1500 字是实测的收支平衡点，超了要显式标注「已截断」——否则模型会
    // 以为读到的是全文，据此下错结论。
    const text = String(page.text || '').replace(/\s+/g, ' ').trim();
    if (text) {
        lines.push('文本摘要：' + (text.length > 1500 ? text.slice(0, 1500) + '…（已截断）' : text));
    }
    if (Array.isArray(page.inputs) && page.inputs.length) {
        lines.push('可交互元素：');
        for (const el of page.inputs.slice(0, 30)) {
            lines.push('- ' + el.tag + (el.type ? '[' + el.type + ']' : '') +
                (el.id ? '#' + el.id : '') + (el.name ? '[name=' + el.name + ']' : '') +
                (el.value ? ' 值=' + el.value : '') + (el.selector ? ' 选择器=' + el.selector : ''));
        }
    }
    if (Array.isArray(page.links) && page.links.length) {
        lines.push('链接（前 ' + Math.min(page.links.length, 30) + ' 个）：');
        for (const link of page.links.slice(0, 30)) {
            if (link.text || link.href) lines.push('- ' + (link.text || '(无文本)') + ' → ' + link.href);
        }
    }
    if (lines.length === 1) lines.push('（页面为空）');
    return lines.join(String.fromCharCode(10));
}

export function createBrowserHost(deps: BrowserHostDeps) {
    // 端口名必须避开 `session`：本模块每个工具函数都有同名的 `session` 局部量（ctx.session），
    // 直接解构会让 `session.scopeOf(...)` 变成「在 ctx.session 上找 scopeOf」——运行时 TypeError。
    // （契约名词撞业务局部变量是依赖倒置的老坑，见 ai-module-dependency-inversion.md §9.3。）
    const {backend, view, appActions, approval, session: sessionPort} = deps;

    // AI 自己的标签页 = 会话绑定的标签且不是用户接管来的。浏览器工具都只作用于这张标签，
    // 所以「自己的标签」等价于「没被接管」；接管标签永远走用户的站点/脚本审批卡。
    function isOwnBrowserTab(session: any, tab: any) {
        if (!session || !tab || session.browserTabAdopted) return false;
        const tabId = String(tab.id || '');
        const bound = String(session.browserTabId || '');
        return !!bound && tabId === bound;
    }

    // 「本会话允许后台浏览器全部操作（含页面脚本）」授权卡：只在 AI 自己的标签页上弹，
    // 授权后本会话的浏览器操作全部直接执行。接管 / 用户标签页不适用——返回明确的拒绝文案，
    // 防止将来调用方简化判断时把授权错发到接管标签上（调用方仍应继续走站点卡 / 逐脚本卡）。
    async function browserBackgroundAccess(ctx: any, toolName: string, tab?: any) {
        const session = ctx && ctx.session;
        if (!session) return '';
        if (session.browserTabAdopted) {
            return '这是用户接管的浏览器标签页，不能使用会话级后台授权；请按站点 / 脚本审批逐次确认。';
        }
        if (session.browserBackgroundGrant === true) return '';
        const targetTab = tab || (session.browserTabId ? {id: session.browserTabId} : null);
        const origin = targetTab
            ? await browserOriginOf(targetTab, backend.BrowserState ? (id: string) => backend.BrowserState(id) : null)
            : '';
        const answer = await approval.request(session, ctx.toolMessage, buildActionApprovalSpec('browser_background_access', {
            sessionTitle: session.title || '',
            target: origin || '',
            toolName,
        }));
        if (answer.error) return '后台浏览器授权失败：' + answer.error;
        if (answer.approved) return '';
        return answer.cancelled ? '用户已停止生成，页面操作未执行。' : '用户拒绝了本会话的后台浏览器操作授权，未执行。';
    }

    async function browserActGate(ctx: any, toolName: string, input: any, tab: any) {
        const session = ctx && ctx.session;
        if (!session || !tab) return '';
        // 计划模式：页面交互是执行阶段的副作用，即使旧轮的工具表还攥在模型手里也要拒绝
        if (session.planMode) {
            return '计划模式不允许操作浏览器页面（' + toolName + '），请先提交计划并等用户批准。';
        }
        const scope = sessionPort.scopeOf(session);
        const denied = policyDenyText(toolName, 'web_act', scope);
        if (denied) return denied;
        if (resolveScopePolicy('web_act', scope) !== 'ask') return '';
        // AI 自己的标签页：auto/edit 首次操作弹一次「本会话后台浏览器全部操作」授权卡
        // （覆盖导航/点击/输入/页面脚本/截图）。勾选记住后本会话不再逐次询问；
        // 接管 / 用户标签页不享受这个授权，继续走下面的同站点卡。
        if (isOwnBrowserTab(session, tab)) {
            return browserBackgroundAccess(ctx, toolName, tab);
        }
        const origin = await browserOriginOf(tab, backend.BrowserState ? (id: string) => backend.BrowserState(id) : null);
        const allowed = Array.isArray(session.browserActAllowOrigins) ? session.browserActAllowOrigins : [];
        if (origin && allowed.includes(origin)) return '';
        const answer = await approval.request(session, ctx.toolMessage, buildActionApprovalSpec('browser_act', {
            origin,
            toolName,
            summary: browserActSummary(toolName, input),
        }));
        if (answer.error) return '页面操作审批失败：' + answer.error;
        if (answer.approved) return '';
        return answer.cancelled ? '用户已停止生成，页面操作未执行。' : '用户拒绝了本次页面操作，未执行。';
    }

    async function ensureBrowserTab(session: any, options?: {mode?: 'tab' | 'background'; persist?: boolean}) {
        if (!view) throw new Error('浏览器宿主不可用');
        if (session.browserTabId) {
            const boundId=session.browserTabId;
            const adopted=!!session.browserTabAdopted;
            try {
                const st = await backend.BrowserState(boundId);
                if (st && st.id===boundId && session.browserTabId===boundId && !!session.browserTabAdopted===adopted) {
                    return {id: boundId, state: st};
                }
            } catch (e) { /* 标签页可能已被用户手动关闭：下面重建 */ }
            if (session.browserTabId!==boundId || !!session.browserTabAdopted!==adopted) throw new Error('浏览器绑定已变化');
            session.browserTabId = '';
        }
        // 仅普通会话可惰性新建。
        // 判定失败一律按后台处理（宁可少抢一次焦点，也不要在用户正看文件时突然跳走）。
        let activate = false;
        try {
            activate = !!(deps.autoShow && deps.autoShow.shouldShow(session.id));
        } catch (e) { activate = false; }
        const mode = options && options.mode === 'background' ? 'background' : 'tab';
        // persist：模型显式要求的持久化浏览器（不占名额、不被自动回收）。只在首次创建生效；
        // 已有会话浏览器时不会被「升级」，沿用创建时的选择。
        const persist = !!(options && options.persist === true);
        const opened = await appActions.run('open_browser_tab', {
            url: 'about:blank',
            profileKey: 'sess-' + session.id,
            // 普通 AI 标签页或离屏实例。
            activate,
            // background 不进入标签栏。
            mode,
            aiSessionId: session.id,
            aiSessionTitle: session.title || '',
            persist,
        });
        session.browserTabId = opened && opened.browserTab ? opened.browserTab.id : '';
        if (!session.browserTabId) throw new Error('浏览器标签页创建失败');
        // 惰性重建的标签是会话自建的，不再是用户接管的标签（用户可能已手动关掉旧标签）
        session.browserTabAdopted = false;
        session.browserTabPersist = persist;
        sessionPort.persist();
        return {id: session.browserTabId, state: null};
    }


    return {browserActGate, browserBackgroundAccess, ensureBrowserTab, browserEvalObject, browserSnapshotText};
}
