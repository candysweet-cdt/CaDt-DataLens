// ai-session-workspace-nav.ts：工作区导航桥（B32 自 ai-panel.js 迁出）。
//
// 六个入口都是「外部 / 应用页面要把面板带到某个会话」的路由：
//   · locateMessage          全局搜索跳转（mid 优先 / liveIndex 兜底）
//   · setDraft               只把文本放进输入框（运行面板「发给 AI 分析」）
//   · switchToWorkspace      「切换到此工作区」后把面板会话也对齐
//   · ensureVisible          关闭工作区后保证当前会话可见
//   · restoreActive          把「当前会话」带到切换模式后的槽位
//   · revealActive           让当前会话在列表里可见（切模式后排序变了）
//
// 两条跨入口共用的语义在这里收口：
//   ① 候选池谓词 `eligible`（isWorkspaceEligibleSession：**排归档、排支线、排无工作区/沙盒**）——
//     switchToWorkspace 与 restoreActive 曾各写一套条件，各漏一截（一处漏归档与支线、
//     一处漏无工作区/沙盒）。同一语义两套条件，漏的那一侧就是静默错误。
//   ② 排序口径：都取「最近活动」（updatedAt 降序），与列表排序同源。
//
// 切换本体仍走 session/ai-session-navigation.ts 的 switchTo（切会话的唯一写入口），
// 本模块只决定「切到谁」。

import {composerControl} from '../../core/text/composer-editor.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {
    isArchived,
    isNoWorkspaceSession,
    isSideChat,
    isWorkspaceEligibleSession,
    normalizePath,
    virginRetargetRootOf,
    workspaceKey as aiWorkspaceKey,
} from './ai-session-scope.ts';

export type AISessionWorkspaceNavDeps = {
    el: any;
    /** 打开面板（setDraft 用：外部塞草稿时面板要可见）。 */
    open: (force?: boolean) => void;
    sessions: {
        list: () => any[];
        activeId: () => string;
        current: () => any;
        /** 过滤器后的可见会话（工作区 / 收起状态已应用）。 */
        visible: () => any[];
        /** 该会话是否有回合在跑 / 正在压缩（空会话改绑时的守卫）。 */
        isBusy: (id: string) => boolean;
        /** 「完全没动过的空会话」判定（与「切走即删」同一份，见 session/ai-session-virgin.ts）。 */
        isVirgin: (session: any) => boolean;
    };
    /** 会话归属的工作区路径（无归属空串）。 */
    workspacePath: (session: any) => string;
    windowWorkspace: () => string;
    isMultiWorkspace: () => boolean;
    actions: {
        /** 全局搜索定位：滚动到该下标并高亮；false = 没定位到。 */
        jumpToMessage: (index: number) => boolean;
        sideHost?: (id:string) => HTMLElement | null;
        /** 切会话的唯一写入口（navigation 模块）。 */
        switchTo: (id: string, reason: string) => void;
        reveal: (id: string, session: any) => void;
        /** 选择提交口（宿主统一在这里作废旧切换意图）。 */
        setActive: (id: string) => void;
        saveConfig: () => void;
        renderList: () => void;
        syncActiveUi: () => void;
        newNoWorkspace: () => void;
        /** 落盘会话正文（改绑 workspace 属于会话 meta，不是配置）。 */
        persist: () => void;
        /** 改绑沙盒后预取沙盒根（沙盒根解析属会话作用域域）；可选，测试桩可不给。 */
        prefetchBacking?: (session: any) => void;
    };
};

/** 最近活动在前（与列表排序同源）。 */
function byRecent(a: any, b: any): number {
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
}

export function createAISessionWorkspaceNav(deps: AISessionWorkspaceNavDeps) {
    /**
     * 全局搜索跳转：按 mid（优先）/ liveIndex 兜底定位当前会话里的消息并滚动高亮。
     * `expectedId` 是搜索命中的会话 id：切换被抢占 / 交给外窗 / 支线重定向到母会话时，
     * 当前会话已经不是命中对象，必须直接返回 false，不能拿 same-index 在别的会话里高亮。
     * 返回 false 表示没定位到（索引滞后、消息已变或目标已不在本窗口），调用方自行提示。
     */
    function locateMessage(mid: any, liveIndex: any, expectedId?: any): boolean {
        const current = deps.sessions.current();
        const wanted = String(expectedId || '');
        const side = wanted.startsWith('side-v1-') && wanted !== current?.id;
        const session = side ? deps.sessions.list().find(s=>s.id===wanted && s.sideOf===current?.id && s.sideChatMode==='work') : current;
        if (wanted && (!session || session.id !== wanted)) return false;
        if (!session || !Array.isArray(session.messages)) return false;
        let index = -1;
        const midText = String(mid || '');
        if (midText) {
            index = session.messages.findIndex((message: any) => message && message._mid === midText);
        }
        if (index < 0) {
            const fallback = Math.round(Number(liveIndex));
            if (Number.isFinite(fallback) && fallback >= 0 && fallback < session.messages.length &&
                (!session.messages[fallback] || !session.messages[fallback]._mid || session.messages[fallback]._mid === midText)) {
                index = fallback;
            }
        }
        if (index < 0) return false;
        if (side) {
            const host = deps.actions.sideHost?.(wanted);
            const node = host?.querySelector<HTMLElement>('.ai-msg[data-ai-idx="'+index+'"]');
            if (!node || !node.isConnected) return false;
            node.scrollIntoView({block:'center'});
            node.classList.add('ai-msg-jump');
            setTimeout(()=>node.classList.remove('ai-msg-jump'),1600);
            return true;
        }
        return deps.actions.jumpToMessage(index);
    }

    /** 只把文本放进输入框，不自动发送；触发原生 input 事件让自动高度 / 提示跟着更新。 */
    function setDraft(text: any): boolean {
        if (!deps.el.input) return false;
        deps.open(true);
        const editor = composerControl(deps.el.input);
        editor.value = String(text || '');
        deps.el.input.dispatchEvent(new Event('input', {bubbles: true}));
        try {
            deps.el.input.focus();
            const end = editor.value.length;
            editor.setSelectionRange?.(end, end);
        } catch (e) {
            // 焦点不可用时草稿仍已填入。
        }
        return true;
    }

    /** 「切换到此工作区」：主区显示的仓库与树/面包屑必须一致。只在该工作区确有会话时才切。 */
    function switchToWorkspace(path: any): boolean {
        const key = aiWorkspaceKey(aiTextOf(path));
        if (!key) return false;
        // 用统一的候选池谓词：**排归档、排支线、排无工作区/沙盒**。早先这里只排了
        // noWorkspace（且因为 workspace 恒空，那句本来就是冗余的），漏了归档与支线——可能切到一条已归档的
        // 会话，或切到支线（支线有独立标签页承载，不该当主会话）。
        const pool = (deps.sessions.list() || []).filter((s: any) =>
            isWorkspaceEligibleSession(s) && aiWorkspaceKey(deps.workspacePath(s)) === key);
        if (!pool.length) return false;
        pool.sort(byRecent);
        const target = pool[0];
        if (target.id !== deps.sessions.activeId()) deps.actions.switchTo(target.id, 'workspace-menu');
        // 切过去的会话可能在那组的很下面、或整组收着：展开分组并滚进视野，否则用户点了
        // 「切换到此工作区」却在列表里找不到它（主区已经换了，列表没跟）。
        deps.actions.reveal(target.id, target);
        return true;
    }

    /**
     * 关闭工作区后：若当前会话归属被隐藏的工作区，切到第一条可见会话；一条可见会话都没有
     * 就新建一条「无工作区沙盒」——绝不 newSession()，否则它的根可能仍是刚隐藏的目录，
     * 建出来立刻又被过滤掉。
     */
    function ensureVisible(): boolean {
        const visible = deps.sessions.visible();
        const current = deps.sessions.current();
        if (current && visible.some((s: any) => s.id === current.id)) return false;
        const pool = visible.filter((s: any) => isWorkspaceEligibleSession(s)).sort(byRecent);
        if (pool.length) {
            deps.actions.switchTo(pool[0].id, 'ensure-visible');
            return true;
        }
        deps.actions.newNoWorkspace();
        return true;
    }

    /**
     * 把「当前会话」带到切换后的槽位。切模式会换 activeSession 的 key（多工作区用全局回退
     * config.activeSessionId，单工作区用 map[工作区hash]），不搬运的话两边各读各的历史值：
     * 多→单 会跳回「上次单工作区的会话」，再切回多又跳回多工作区那条。校验：单工作区下只恢复
     * 属于本工作区的会话，避免面板停在别的仓库的对话上。
     */
    function restoreActive(id: any): boolean {
        const sid = String(id || '');
        if (!sid) return false;
        const sess = (deps.sessions.list() || []).find((s: any) => s.id === sid);
        // 与「切换到此工作区」共用同一个候选池谓词。早先这里排了归档与支线、漏了无工作区/沙盒，
        // 两处条件各缺一截（同一语义两套条件正是「判定散落」的典型——漏的那一侧就是静默错误）。
        if (!sess || !isWorkspaceEligibleSession(sess)) return false;
        if (!deps.isMultiWorkspace()) {
            const own = aiWorkspaceKey(deps.windowWorkspace());
            const sw = aiWorkspaceKey(deps.workspacePath(sess));
            if (own && sw && own !== sw) return false;
        }
        if (sess.id === deps.sessions.activeId()) {
            deps.actions.renderList();
            deps.actions.syncActiveUi();
            return true;
        }
        deps.actions.setActive(sess.id); // 选择提交口同时作废按旧工作区算的在飞意图
        deps.actions.saveConfig();
        deps.actions.renderList();
        deps.actions.syncActiveUi();
        return true;
    }

    /**
     * 多工作区「打开 / 切换到新工作区」后把**空会话**改绑到该根，返回是否改绑。
     *
     * 会话的 workspace 在创建那一刻固化，而多工作区换根只经 applyViewRoot 换视图、不碰会话
     * （adoptWorkspaceSession 在多工作区早退）。不改绑的话，「新建后没发消息就打开另一个工作区」
     * 会让这张空对话仍绑老仓库——在它里面发第一条消息，工具根 / AGENTS.md / 记忆全落在老仓库上。
     * 判据见 ai-session-scope.ts 的 virginRetargetRootOf（只认没动过的空会话，有内容的不迁）。
     */
    function adoptEmptySessionToRoot(root: any): boolean {
        if (!deps.isMultiWorkspace()) return false;
        const current = deps.sessions.current();
        const next = virginRetargetRootOf(current, root, {
            busy: !!current && deps.sessions.isBusy(current.id),
            isVirgin: (session: any) => deps.sessions.isVirgin(session),
        });
        if (!next) return false;
        current.workspace = next;
        deps.actions.persist();
        // 列表按工作区分组，归属变了要重排；范围芯片 / 标题跟着刷新
        deps.actions.renderList();
        deps.actions.syncActiveUi();
        return true;
    }

    /**
     * 作用域行工作区选择器：把**当前空会话**改绑到指定工作区（不新建会话、保留 id 与草稿）。
     * 与 adoptEmptySessionToRoot 的区别：不限多工作区（单工作区切根同样要改绑），且允许从
     * 会话沙盒改绑回工作区；仍只认没动过的空会话（isVirgin 同一份判定），忙 / 占位 / 归档 /
     * 支线一律不动。返回是否真的改了（同一根返回 false）。
     */
    function rebindEmptySessionToRoot(root: any,current=deps.sessions.current()): boolean {
        const next = normalizePath(aiTextOf(root).trim()).replace(/\/+$/, '');
        if (!next) return false;
        if (!current || current._stub) return false;
        if (isArchived(current) || isSideChat(current)) return false;
        if (deps.sessions.isBusy(current.id)) return false;
        if (!deps.sessions.isVirgin(current)) return false;
        const sameWorkspace = !isNoWorkspaceSession(current)
            && aiWorkspaceKey(aiTextOf(current.workspace).trim()) === aiWorkspaceKey(next);
        if (sameWorkspace) return false;
        current.workspace = next;
        if (current.noWorkspace) current.noWorkspace = false;
        deps.actions.persist();
        deps.actions.renderList();
        deps.actions.syncActiveUi();
        return true;
    }

    /**
     * 作用域行工作区选择器「不设工作区」：把**当前空会话**改绑为会话沙盒（直接改绑，不新建、
     * 保留 id 与草稿）。已是沙盒时返回 false（只收起菜单）。判据与 rebindEmptySessionToRoot 同一份。
     */
    function rebindEmptySessionToSandbox(current=deps.sessions.current()): boolean {
        if (!current || current._stub) return false;
        if (isArchived(current) || isSideChat(current)) return false;
        if (deps.sessions.isBusy(current.id)) return false;
        if (!deps.sessions.isVirgin(current)) return false;
        if (isNoWorkspaceSession(current)) return false;
        current.workspace = '';
        current.noWorkspace = true;
        if (typeof deps.actions.prefetchBacking === 'function') deps.actions.prefetchBacking(current);
        deps.actions.persist();
        deps.actions.renderList();
        deps.actions.syncActiveUi();
        return true;
    }

    /** 让**当前会话**在列表里可见（切模式后排序规则变了，当前会话可能被排出滚动区）。 */
    function revealActive(): boolean {
        const id = deps.sessions.activeId();
        if (!id) return false;
        const sess = (deps.sessions.list() || []).find((s: any) => s.id === id);
        if (!sess) return false;
        deps.actions.reveal(sess.id, sess);
        return true;
    }

    return {
        locateMessage, setDraft, switchToWorkspace, ensureVisible, restoreActive, revealActive,
        adoptEmptySessionToRoot, rebindEmptySessionToRoot, rebindEmptySessionToSandbox,
    };
}
