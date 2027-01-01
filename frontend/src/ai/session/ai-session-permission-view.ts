// ai-session-permission-view.ts：权限胶囊 / 计划开关 / 桌面控制提示的渲染（B38）。
//
// 为什么搬：这三个提示原先是 `ai-panel.js` 里的 `updateScopeUI` + `syncDesktopControlUI`，
// 被 15 个地方各调一次——写口已经在 B37 收成唯一入口，UI 还靠「记得刷」。搬出来之后
// 对外只有一个 `refresh()`（内部顺手同步桌面提示），调用点从「刷哪些」变成「刷新」。
//
// 边界：本模块只读会话事实 + 写 DOM，不落盘、不改会话。桌面控制进入/退出的**动作**
// （二次确认、重启 server、广播）仍在面板，等下一批再收；这里只负责「当前状态画成什么样」。
//
// 可测性：DOM 通过 `dom.el / dom.text` 注入（生产传 document 的两个工厂），节点表用
// `nodes()` 现取（不拍快照），所以整套渲染能在 node 里用假节点跑。
import {aiScopeOf} from '../core/ai-constants.ts';
import {iconSvg} from '../../core/icons.ts';
import {scopeDescription, scopeIcon, scopeLabel} from '../panel/pure-misc.ts';
import {isChatSession} from './ai-session-scope.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';
import {visualDisabled} from './ai-session-visual-mode.ts';

/**
 * 三个胶囊 / 跑马灯的 DOM 节点表。
 *
 * 允许 null：部分窗口形态（悬浮窗 / 窄档）没有这些节点，渲染器按缺失静默跳过——
 * 这正是 `if (nodes.permission)` 那几处判空存在的原因，类型上不能假装一定有。
 */
type AISessionPermissionNodes = {
    /** 权限档胶囊（选择器：带下拉箭头）。 */
    permission: HTMLElement | null;
    /** 「计划」开关。 */
    plan: HTMLElement | null;
    /** 标题栏桌面控制胶囊。 */
    chipDesktop: HTMLElement | null;
    /** 面板顶部「AI 正在控制你的电脑」跑马灯。 */
    desktopMarquee: HTMLElement | null;
    /** 面板根节点（控制模式时置 desktop-active 给消息区留顶部空间）。 */
    panel: HTMLElement | null;
};

/**
 * createAISessionPermissionView 的依赖（B38 建立，S4 收窄）。
 *
 * 本模块只读会话事实 + 写 DOM：会话参数一律 `SessionLike`，DOM 出口一律 `HTMLElement`
 * （返回 `any` 时 `.classList` / `.dataset` / `replaceChildren` 的拼写错误都查不出来）。
 */
export type AISessionPermissionViewDeps = {
    /** DOM 节点表（活引用：面板 el 对象构造后不再替换，但按调用时取，避免拍快照）。 */
    nodes: () => AISessionPermissionNodes;
    /** 最小 DOM 能力（生产传 document.createElement / createTextNode）。 */
    dom: {
        el: (tag: string) => HTMLElement;
        text: (value: string) => Node;
    };
    /** 只读查询：当前查看的会话（胶囊只反映它）。 */
    sessions: {
        current: () => SessionLike | null;
    };
    /**
     * 输入区「配图已禁用」提示节点（可缺省：悬浮窗 / 窄档没有）。单独成端口而不是并入上面的节点表：
     * 节点表是整包转发的 el，宿主侧节点表守卫靠 `el.<键>` 的字面引用来认一个键在不在用。
     */
    visualNotice?: () => HTMLElement | null;
    /** 桌面控制域的三个只读判定（动作不在这里）。 */
    desktop: {
        enabledOn: (session: SessionLike) => boolean;
        activeOn: (session: SessionLike) => boolean;
        /** 控制中的补充信息（reason 进跑马灯文案）；不在控制中返回 null。 */
        owner?:()=>SessionLike|null;
        activeInfo: (session: SessionLike) => {reason?: string} | null;
    };
};

/** 主聊和侧聊共用权限图标、档位颜色及读屏名称，始终以传入的会话为准。 */
export function renderSessionPermissionChip(
    permission: HTMLElement, session: SessionLike | null,
    createElement: AISessionPermissionViewDeps['dom']['el'] = tag => document.createElement(tag),
) {
    const scope = aiScopeOf(session);
    permission.classList.add('ai-permission-pill');
    // 权限档图标必须外显：菜单里认得出的四档，胶囊上也一眼可见
    const icon = createElement('span');
    icon.className = 'ai-permission-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = iconSvg(scopeIcon(scope), 12);
    const label = createElement('span');
    label.className = 'ai-permission-label';
    label.textContent = scopeLabel(scope);
    // 这是「选择器」而不是开关：文字后带下拉箭头，避免被当成和「计划」一样的点亮态开关
    const chev = createElement('span');
    chev.className = 'ai-chip-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = iconSvg('chevron-down', 12);
    permission.replaceChildren(icon, label, chev);
    permission.setAttribute('aria-label', '权限：' + scopeLabel(scope));
    if (isChatSession(session)) {
        permission.dataset.tip = scopeLabel(scope) + ' · ' + scopeDescription(scope);
        permission.dataset.scope = scope;
    } else {
        delete permission.dataset.tip;
        delete permission.dataset.scope;
    }
    permission.classList.toggle('active', scope === 'auto' || scope === 'full');
    // 完全权限是高危档：胶囊用警告红（而非 accent 蓝），与权限菜单里的 danger 项一致
    permission.classList.toggle('danger', scope === 'full');
}

export function createAISessionPermissionView(deps: AISessionPermissionViewDeps) {
    /** 桌面控制提示：标题胶囊 + 面板顶部跑马灯（控制模式是易失态，退出即消失）。 */
    function syncDesktop(): void {
        const nodes = deps.nodes();
        const owner = deps.desktop.owner?.();
        const session = owner || deps.sessions.current();
        const enabled = !!(session && deps.desktop.enabledOn(session));
        const active = !!(session && deps.desktop.activeOn(session));
        if (nodes.chipDesktop) {
            // 图标只注入一次：compact 档隐藏 label 后，没有图标就只剩一个空红圈
            // （querySelector 的泛型给的是元素类型：dataset 只在 HTMLElement 上，Element 没有）
            const desktopIconEl = nodes.chipDesktop.querySelector<HTMLElement>('.ai-chip-icon');
            if (desktopIconEl && !desktopIconEl.dataset.ready) {
                desktopIconEl.dataset.ready = '1';
                desktopIconEl.innerHTML = iconSvg('cursor', 12);
            }
            nodes.chipDesktop.classList.toggle('hidden', !enabled);
            nodes.chipDesktop.classList.toggle('active', active);
            const tip = owner && owner !== deps.sessions.current() ? '定位正在控制电脑的会话 · '+owner.title : active
                ? 'AI 正在控制你的电脑 · 点此关闭桌面控制并立即收回'
                : '本会话已启用桌面控制（AI 尚未进入控制模式）· 点此关闭';
            nodes.chipDesktop.dataset.tip = tip;
            nodes.chipDesktop.setAttribute('aria-label', tip);
            const label = nodes.chipDesktop.querySelector('.ai-chip-label');
            if (label) label.textContent = active ? '桌面控制中' : '桌面控制';
        }
        if (nodes.desktopMarquee) {
            nodes.desktopMarquee.classList.toggle('hidden', !active);
            // 悬浮胶囊压在消息区上沿：给消息区留出顶部空间，避免遮住第一条消息的头一行
            if (nodes.panel) nodes.panel.classList.toggle('desktop-active', active);
            if (active) {
                const info = deps.desktop.activeInfo(session);
                const text = nodes.desktopMarquee.querySelector('.ai-marquee-text');
                if (text) {
                    const reason = info && info.reason ? '：' + info.reason : '';
                    text.textContent = (owner?.title ? owner.title+' · ' : '') + 'AI 正在控制你的电脑' + reason + ' · 点此立即收回';
                }
            }
        }
    }

    /**
     * 统一刷新：权限胶囊 → 计划开关 → 桌面提示。
     * 幂等；节点缺失时静默跳过（部分窗口形态没有这些胶囊）。
     */
    function refresh(): void {
        const nodes = deps.nodes();
        const session = deps.sessions.current();
        if (nodes.permission) renderSessionPermissionChip(nodes.permission, session, deps.dom.el);
        if (nodes.plan) {
            const plan = !!(session && session.planMode);
            nodes.plan.classList.toggle('active', plan);
            nodes.plan.setAttribute('aria-pressed', String(plan));
            nodes.plan.dataset.tip = plan
                ? '计划模式已开启：AI 只读探索并给出计划，批准后再执行'
                : '计划模式：先只读探索并给出计划，批准后执行';
        }
        // 「配图已禁用」只在聊天会话的禁用档出现，其它档不出声：免得用户忘了是自己关的
        const visualNotice = deps.visualNotice ? deps.visualNotice() : null;
        if (visualNotice) {
            const off = visualDisabled(session);
            visualNotice.hidden = !off;
            visualNotice.textContent = off ? '配图已禁用' : '';
        }
        // 桌面控制没有 composer 胶囊：入口收进权限面板，运行态提示改由标题胶囊 + 跑马灯承担
        syncDesktop();
    }

    return {refresh, syncDesktop};
}
