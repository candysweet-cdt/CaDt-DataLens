// 空会话的生命周期（B42）：判定 / 存量去重 / 切走即删。
//
// 「空会话」= 没发过消息、没有待办/变更/提醒/摘要、标题还是默认的会话。它有三处规则：
//   ① 判定（isVirgin）——懒加载占位不算空（正文只是没读）；
//   ② 存量去重（dedupe）——主窗口与悬浮窗各自启动都会落一个占位，磁盘上会攒出多个
//      「新会话 · 0 条」，按工作区分组每组只留最新一个（当前正在看的优先保留）；
//   ③ 切走即删（discard）——新建后没发消息就去了别处，先把输入区草稿转存到工作区槽，
//      再按「删会话的连带清理」清单收尾。
//
// 三者共享同一个判定与同一份清理清单，所以放在一个模块里；宿主只提供能力，不复制规则。

import {normalizeAdvisorModelRef} from '../core/ai-advisor-model.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {isNoWorkspaceSession, workspaceKey} from './ai-session-scope.ts';

export type AISessionVirginDeps = {
    sessions: {
        hasSideDraft?:(id:string)=>boolean;
        list: () => any[];
        current: () => any;
        activeId: () => string;
        setActiveId: (id: string) => void;
    };
    registry: {
        remove: (session: any) => void;
        removeWhere: (predicate: (session: any) => boolean) => void;
    };
    busy: {
        isBusy: (id: string) => boolean;
        turnStarting: (id: string) => boolean;
        compactPreparing: (id: string) => boolean;
    };
    /** 草稿：切走时转存到工作区槽，删会话时丢掉它自己的槽。 */
    drafts: {
        stash: (session: any) => void;
        drop: (id: string) => void;
    };
    /** 删会话的连带清理（空会话只需这七项：没有桌面态与子代理）。 */
    cleanup: {
        approvalRules: (id: string) => void;
        modelNotes: (id: string) => void;
        prompt: (id: string) => void;
        queue: (id: string) => void;
        mailbox: (id: string) => void;
        subAgentRecords: (id: string) => void;
        composerDraft: (id: string) => void;
    };
    store: {
        useDisk: () => boolean;
        remove: (id: string) => Promise<any>;
        onError: (error: any) => void;
    };
    persist: {sessions: () => void};
    ui: {renderList: () => void};
    workspace: {
        pathOf: (session: any) => string;
        keyOf: (path: string) => string;
    };
};

export type AISessionVirgin = {
    isVirgin: (session: any) => boolean;
    dedupe: () => void;
    discardIfVirgin: (session: any) => boolean;
};

export function createAISessionVirgin(deps: AISessionVirginDeps): AISessionVirgin {
    // 「完全没动过的空会话」：无消息、无任务/变更/提醒/摘要，标题还是默认。
    // 用于新建会话前的复用判定与加载后的存量去重。
    function isVirgin(session: any): boolean {
        if (!session || session.sideOf || session.archivedAt) return false;
        // 懒加载占位不能当「没动过」判：它的 messages 是空的只是因为正文还没读
        if (session._stub) return false;
        if (normalizeAdvisorModelRef(session.advisorModelRef)) return false;
        if ((session.messages || []).length) return false;
        if ((session.todos || []).length || (session.changes || []).length || (session.reminders || []).length) return false;
        if (session.summary) return false;
        const title = aiTextOf(session.title).trim();
        if (title && title !== '新会话') return false;
        return !deps.sessions.hasSideDraft?.(session.id) && !deps.sessions.list().some(s=>s.sideOf===session.id);
    }

    // 存量去重：主窗口与悬浮窗是两个进程，各自启动都会落一个占位空会话，磁盘上可能攒下多个
    // 「新会话 · 0 条消息」。按工作区分组，每组只留最新的一个（当前正在看的会话优先保留），
    // 其余静默剔除——空会话没有任何用户数据。
    function dedupe(): void {
        const spare = deps.sessions.list().filter(isVirgin);
        if (spare.length < 2) return;
        const current = deps.sessions.current();
        const groups = new Map<string, any[]>();
        for (const session of spare) {
            // 无工作区会话用独立哨兵 key：否则所有窗口新建的空无工作区会话都落进 '' 组，
            // 去重会把别的窗口刚建的会话从内存表里剔掉。
            // 哨兵含 \u0000（工作区 key 不可能含它），避免与名为 __no_workspace__ 的真实工作区撞名。
            const key = isNoWorkspaceSession(session)
                ? '\u0000no-workspace'
                : workspaceKey(deps.workspace.pathOf(session));
            const list = groups.get(key) || [];
            list.push(session);
            groups.set(key, list);
        }
        const survivors = new Set<any>();
        for (const list of groups.values()) {
            const sorted = list.slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            survivors.add(current && sorted.includes(current) ? current : sorted[0]);
        }
        const dropped = spare.filter((session) => !survivors.has(session));
        if (!dropped.length) return;
        deps.registry.removeWhere((session) => dropped.includes(session));
        const activeId = deps.sessions.activeId();
        if (activeId && !deps.sessions.list().some((session) => session.id === activeId)) {
            const first = deps.sessions.list()[0];
            deps.sessions.setActiveId(first ? first.id : '');
        }
        deps.persist.sessions();
        deps.ui.renderList();
    }

    // 空会话「切走即删」：新建后没发过消息就去了别的会话，它不该留在列表里占位——带着创建时间
    // 参与排序，会把刚用过的活跃会话一路挤到下面。离开前先把输入框里的草稿（文字 + 附件）转存到
    // 所属工作区的草稿槽，下次在该工作区新建会话时回填。返回是否真的删了；渲染与 activeId 由调用方收尾。
    function discardIfVirgin(session: any): boolean {
        // 对象身份守卫：磁盘重读会整体替换 sessions 数组，手头这个空会话可能已被换成同 id 的新对象
        // （另一窗口刚往它写过内容 / 本窗口刚发出消息）。按旧对象判「没动过」再去删磁盘，会把刚写下的
        // 历史删掉——不在内存表里的对象一律不碰。
        if (!session || !deps.sessions.list().includes(session)) return false;
        if (!isVirgin(session)) return false;
        // 只处理「正在看的那个会话被切走」：activeId 还没改，对不上就不是离开
        if (session.id !== deps.sessions.activeId()) return false;
        // 支线有独立标签页承载：静默删掉会让那个标签页指向不存在的会话
        if (aiTextOf(session.sideOf)) return false;
        if (deps.busy.isBusy(session.id) || deps.busy.turnStarting(session.id) || deps.busy.compactPreparing(session.id)) return false;
        deps.drafts.stash(session);
        deps.registry.remove(session);
        deps.cleanup.approvalRules(session.id);
        deps.cleanup.modelNotes(session.id);
        deps.cleanup.prompt(session.id);
        deps.cleanup.queue(session.id);
        deps.cleanup.mailbox(session.id);
        deps.cleanup.subAgentRecords(session.id);
        deps.cleanup.composerDraft(session.id);
        if (deps.store.useDisk()) {
            deps.store.remove(session.id).catch((error) => deps.store.onError(error));
        } else {
            // legacy 模式的「列表」就是 localStorage 全量快照：删完得重写一次才真的消失
            deps.persist.sessions();
        }
        return true;
    }

    return {isVirgin, dedupe, discardIfVirgin};
}
