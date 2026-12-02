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
    // browser_snapshot 的 reading 'title' 都是这一个根因（2026-11-14）。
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

    async function browserActGate(ctx: any, toolName: string, input: any, tab: any) {
        const session = ctx && ctx.session;
        if (!session || !tab) return '';
        const scope = sessionPort.scopeOf(session);
        const denied = policyDenyText(toolName, 'web_act', scope);
        if (denied) return denied;
        if (resolveScopePolicy('web_act', scope) !== 'ask') return '';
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

    async function ensureBrowserTab(session: any) {
        if (!view) throw new Error('浏览器宿主不可用');
        if (session.browserTabId) {
            try {
                const st = await backend.BrowserState(session.browserTabId);
                if (st && st.id) return {id: session.browserTabId, state: st};
            } catch (e) { /* 标签页可能已被用户手动关闭：下面重建 */ }
            session.browserTabId = '';
        }
        const opened = await appActions.run('open_browser_tab', {
            url: 'about:blank',
            profileKey: 'sess-' + session.id,
        });
        session.browserTabId = opened && opened.browserTab ? opened.browserTab.id : '';
        if (!session.browserTabId) throw new Error('浏览器标签页创建失败');
        // 惰性重建的标签是会话自建的，不再是用户接管的标签（用户可能已手动关掉旧标签）
        session.browserTabAdopted = false;
        sessionPort.persist();
        return {id: session.browserTabId, state: null};
    }


    return {browserActGate, ensureBrowserTab, browserEvalObject, browserSnapshotText};
}
