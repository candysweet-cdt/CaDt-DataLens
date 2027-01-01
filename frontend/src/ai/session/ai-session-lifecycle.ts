import {conversationKind,conversationPolicy} from '../../core/conversation-policy.ts';
// ai-session-lifecycle.ts：会话生命周期动作——改名 / 置顶 / 归档 / 删除 / 分组内新建 / 分支
// （B33 自 ai-panel.js 迁出）。
//
// 六个动作共享同一批「删改之前必须问的事」：
//   · 忙判 —— 生成中 / 起轮登记 / 压缩准备中不许动会话（归档与删除的文案按压缩与否分叉）；
//   · 落盘 —— persistSessions 是唯一写盘口，配置另走 saveConfig；
//   · 删会话的连带清理有十项（审批规则 / 留痕 / 草稿 / 提示词 / 子代理 / 子代理记录 /
//     桌面控制 / 队列 / 信箱 / 后台浏览器），漏一项就是内存残留——收口成 cleanup 一个端口组。
//
// 候选池 / 排序 / 切换本体不在本模块：切换走 navigation（唯一写入口），本模块只决定
// 「要不要动这个会话」与「动完之后回到哪个会话」。

import {sideHistoryLength, promoteWorkSide, setSessionArchiveGroup} from './side-work.ts';
import {isChatSession, normalizePath as aiNormalizePath, workspaceKey as aiWorkspaceKey} from './ai-session-scope.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';

/**
 * 生命周期动作的依赖（改名 / 置顶 / 归档 / 删除 / 分组内新建 / 分支）。
 *
 * （S4 切片）把 18 个 `any` 收成精确形状：会话一律 `SessionLike`（结构真源是
 * `normalizeSession`），回调的返回值按「有没有人用」定——没用到的返回 `unknown`
 * 而不是 `any`，避免调用方以为拿到的是一份可读结构。
 *
 * 动作函数本身仍收 `target: any`：它们被列表右键 / 工具通道 / 按钮三处调用，
 * 传进来的是会话对象、也可能被省略（省略=当前会话），签名不在本切片改。
 */
export type AISessionLifecycleDeps = {
    sessions: {
        sides?:{load:(s:any)=>Promise<unknown>; detach:(id:string)=>void;failed:(id:string)=>boolean;refresh?:(id:string)=>void};
        draftsOf?: (id:string)=>Array<{id:string;_sending?:boolean}>;
        list: () => SessionLike[];
        current: () => SessionLike | null;
        byId: (id: string) => SessionLike | null;
        activeId: () => string;
        /** 最近活动时间（归档兜底挑下一条用，与列表排序同源）。 */
        activityOf: (session: SessionLike) => number;
    };
    busy: {
        isBusy: (id: string, opts?: {includeCompactStarting?: boolean}) => boolean;
        turnStarting: (id: string) => boolean;
        compactPreparing: (id: string) => boolean;
        /** 正在压缩时的专属文案判定（压缩提示比「生成中」更具体）。 */
        /** 该会话在压缩时返回压缩上下文对象（宿主注入 compactOf），调用方只做真值判断，不是文案。 */
        compactLabel: (id: string) => unknown;
    };
    registry: {
        add: (session: SessionLike) => void;
        removeById: (id: string) => void;
    };
    store: {
        useDisk: () => boolean;
        remove: (id: string) => Promise<unknown>;
        onError: (error: unknown) => void;
        flush: () => unknown;
    };
    persist: {
        sessions: (target?: SessionLike) => void;
        saveConfig: () => void;
        queueLog: (session: SessionLike) => void;
    };
    /** 删会话的连带清理——十项窄动作口，一项都不能少。 */
    cleanup: {
        approvalRules: (id: string) => void;
        modelNotes: (id: string) => void;
        composerDraft: (id: string) => void;
        prompt: (id: string) => void;
        subAgents: (id: string) => void;
        subAgentRecords: (id: string) => void;
        desktop: (session: SessionLike) => void;
        queue: (id: string) => void;
        mailbox: (id: string) => void;
        /** 释放该会话的后台隐藏浏览器实例（进程组 + 会话 profile）。经 deps 注入，session 域不直接调浏览器；
         *  返回值可以是 Promise，拒绝由本模块兜住（不挡删除流程）。 */
        hiddenBrowser: (id: string) => unknown;
    };
    ui: {
        flash: AIFlash;
        renderList: () => void;
        syncActiveUi: () => void;
        updateComposer: () => void;
        /** 二次确认（删除）。 */
        confirm: (text: string, onOk: () => void, okLabel?: string, title?: string) => void;
        /** 命名弹层（可能未注入：回退 window.prompt）。形状与 ai-session-groups 的同名口一致。 */
        nameDialog?: (opts: {
            title: string;
            label: string;
            value: string;
            okLabel: string;
            onSubmit: (value: string) => void;
        }) => void;
        promptFallback: (title: string, value: string) => string;
    };
    create: {
        /** 新建会话（跟当前视图根）：返回登记进注册表的活对象。 */
        makeWithRoot: () => SessionLike;
        createData: (title: string, opts?: {group: string}) => SessionLike;
        /** 消息快照深拷贝：ok=false 表示快照失败（不抛，由调用方给文案）。 */
        forkMessages: (session: SessionLike, index: number) => {ok: boolean; messages: SessionLike['messages']};
        /** 分支要继承的设置（授权凭据 / 模型 / noWorkspace 等），由 Object.assign 并入。 */
        forkSettings: (session: SessionLike) => Record<string, unknown>;
        viewRoot: () => string;
    };
    pending: {
        clearEdit: () => void;
        invalidateSwitch: () => void;
    };
    /** 操作留痕（channel = 'ai.session'；event / opts 是各动作自己的形状）。 */
    log: (channel: string, id: string, event: unknown, opts: unknown) => void;
    goal?: {halt: (id: string) => void};
    workspace: {
        isMulti: () => boolean;
        windowPath: () => string;
        pathOf: (session: SessionLike) => string;
    };
    notices: {flush: (id: string) => void};
};

/** target && target.id 的兜底：列表 / 菜单传会话对象，按钮省略=当前会话。 */
function pick(deps: AISessionLifecycleDeps, target: any): any {
    return target && target.id ? target : deps.sessions.current();
}

// ===== 会话生命周期工厂与重命名 / 置顶（createAISessionLifecycle / renameSession / toggleSessionPin） =====
export function createAISessionLifecycle(deps: AISessionLifecycleDeps) {
    function renameSession(target?: any): void {
        const session = pick(deps, target);
        if (!session) return;
        const save = (next: string) => {
            session.title = next.trim().slice(0, 60);
            // 用户手动改名 = 钉住：自动标题（首条模式与「随对话更新」）此后不得覆盖它。
            // 随 meta 持久化，重开应用后仍生效。
            session.titleSource = 'user';
            deps.persist.sessions(session);
            deps.ui.renderList();
            deps.persist.queueLog(session);
        };
        if (!deps.ui.nameDialog) {
            const next = deps.ui.promptFallback('重命名会话', session.title);
            if (next && next.trim()) save(next);
            return;
        }
        deps.ui.nameDialog({
            title: '重命名会话',
            label: '会话名称',
            value: session.title,
            okLabel: '重命名',
            onSubmit: (value) => {
                const next = String(value || '').trim();
                if (!next) throw new Error('会话名称不能为空');
                save(next);
            },
        });
    }

    /** 置顶会话：固定显示在列表最上方，随会话 meta 持久化。已归档会话不允许置顶。 */
    function toggleSessionPin(target: any): void {
        const session = pick(deps, target);
        if (!session) return;
        if (session.archivedAt) {
            deps.ui.flash('已归档会话不能置顶，请先取消归档', true);
            return;
        }
        session.pinned = session.pinned !== true;
        deps.log('ai.session', session.id, {op: session.pinned ? 'pin' : 'unpin', title: session.title || ''}, {actor: 'user', source: 'user'});
        deps.persist.sessions(session);
        deps.ui.renderList();
        deps.ui.flash((session.pinned ? '已置顶会话：' : '已取消置顶：') + (session.title || '新会话'));
    }

// ===== 归档与删除（archiveSession / deleteSession） =====
    // 仅工作侧聊参与整组操作，旧问答支线不自动转成可执行的工作会话。
    function childrenOf(id:string) {
        return deps.sessions.list().filter((s:any) => s.sideOf === id && s.sideChatMode === 'work');
    }
    function busyReason(session:any): string {
        const id = session.id;
        if (deps.busy.compactPreparing(id)) return '该会话正在压缩上下文，请先停止';
        if (session._sending || deps.busy.isBusy(id) || deps.busy.turnStarting(id)) return '请先停止当前会话的生成';
        if (deps.sessions.draftsOf?.(id)?.some(d => d._sending) ||
            childrenOf(id).some((s:any) => s._sending || deps.busy.isBusy(s.id) || deps.busy.turnStarting(s.id) || deps.busy.compactPreparing(s.id))) {
            return '侧聊正在发送、生成或压缩，请稍后再试';
        }
        return '';
    }
    function archiveSession(target: any, archived: boolean): void {
        const session = pick(deps, target);
        if (!session) return;
        const reason = busyReason(session);
        if (reason) {
            deps.ui.flash(reason, true);
            return;
        }
        const changed = setSessionArchiveGroup(session, deps.sessions.list(), archived);
        if (!changed.length) {
            deps.ui.flash('请先取消主会话归档', true);
            return;
        }
        for (const item of changed) {
            if (archived) {
                deps.goal?.halt(item.id);
                deps.cleanup.queue(item.id);
                deps.cleanup.mailbox(item.id);
            } else {
                deps.notices.flush(item.id);
            }
            deps.sessions.sides?.refresh?.(item.id);
            deps.log('ai.session', item.id, {op: archived ? 'archive' : 'unarchive', title: item.title || ''}, {actor: 'user', source: 'user'});
        }
        for (const draft of deps.sessions.draftsOf?.(session.id) || []) deps.sessions.sides?.refresh?.(draft.id);
        // 读口取一次：原写法调了两次同一个 getter，收窄后两次调用之间没有类型关联（值本来就相同）
        const viewed = deps.sessions.current();
        const isCurrent = !!viewed && changed.some(item => item.id === viewed.id);
        if (archived && isCurrent) {
            const next = deps.sessions.list()
                .filter((item: any) => item.id !== session.id && !item.archivedAt && !item.sideOf && item.sideChatMode !== 'unsupported')
                .sort((a: any, b: any) => deps.sessions.activityOf(b) - deps.sessions.activityOf(a))[0];
            if (!next) {
                // 兜底新建要跟当前视图根：多工作区下 createSessionData 不猜根，不补的话这条兜底
                // 会话会落到「未关联工作区」，用户在一个会话都没剩下的当前仓库分组里看不到它。
                const fresh = deps.create.makeWithRoot();
                deps.registry.add(fresh);
                deps.persist.sessions();
                actionsSwitch(fresh.id, 'archive-fallback');
            } else {
                deps.persist.sessions();
                actionsSwitch(next.id, 'archive-fallback');
            }
            deps.ui.flash('已归档会话：' + (session.title || '新会话'));
            return;
        }
        deps.persist.sessions();
        deps.ui.renderList();
        deps.ui.updateComposer();
        deps.ui.flash((archived ? '已归档会话：' : '已取消归档：') + (session.title || '新会话'));
    }

    function removeSessionData(session:any) {
        deps.goal?.halt(session.id);
        deps.registry.removeById(session.id);
        deps.cleanup.approvalRules(session.id);
        deps.cleanup.modelNotes(session.id);
        deps.cleanup.composerDraft(session.id);
        deps.cleanup.prompt(session.id);
        deps.cleanup.subAgents(session.id);
        // 删会话必须释放桌面控制：否则控制模式状态残留在内存表，上游键盘钩子也没人解。
        deps.cleanup.desktop(session);
        // cleanup.queue 同时清该会话的排队消息与「插话待发」标记；信箱与子代理记录随会话删除丢弃。
        deps.cleanup.queue(session.id);
        deps.cleanup.mailbox(session.id);
        deps.cleanup.subAgentRecords(session.id);
        // 会话没了，它的后台浏览器实例（7 个 WebView2 进程）也没有保留的理由。
        // 尽力而为：释放失败不挡后面的落盘与重绘（Go 侧空闲 2 分钟回收兜底），只记一条日志。
        void Promise.resolve(deps.cleanup.hiddenBrowser(session.id)).catch((error: unknown) => {
            deps.log('ai.session', session.id, {op: 'delete', releaseHiddenError: String(error)}, {actor: 'user', source: 'user'});
        });
        deps.log('ai.session', session.id, {op: 'delete', title: session.title || ''}, {actor: 'user', source: 'user'});
    }

    function persistRemoval(session:any) {
        if (deps.store.useDisk()) {
            deps.store.remove(session.id).catch(deps.store.onError);
        }
        deps.persist.sessions();
        deps.ui.renderList();
    }

    function discardEmptySide(session:any) {
        if (!session?.sideOf || session.sideChatMode !== 'work' || session.archivedAt ||
            session._stub || session._loadError || session._archivedCount || session.archived?.length ||
            session._archivedMids?.length || session.archivedUsage || session.summary?.archiveKey ||
            !Array.isArray(session.messages) || sideHistoryLength(session.messages) !== session.messages.length) return;
        const id = session.id;
        const owner:any = deps.sessions.byId(session.sideOf);
        if (!owner || owner.archivedAt || owner._loadError || deps.sessions.byId(id) !== session ||
            deps.sessions.activeId() === id || busyReason(session) || deps.sessions.sides?.failed(id) ||
            childrenOf(id).length || deps.sessions.draftsOf?.(id)?.length) return;
        removeSessionData(session);
        persistRemoval(session);
    }

    function deleteSession(target?: any): void {
        const session = pick(deps, target);
        if (!session) return;
        const reason = busyReason(session);
        if (reason) {
            deps.ui.flash(reason, true);
            return;
        }
        const drafts = () => deps.sessions.draftsOf?.(session.id) || [];
        const pending = drafts().slice();
        const discard = pending.length ? ' 同时丢弃 ' + pending.length + ' 个未保存的侧聊草稿（含附件）。' : '';
        const children = childrenOf(session.id);
        const count = children.length;
        const stubs = children.filter((c:any)=>c._stub);
        const sides = deps.sessions.sides;
        if (stubs.length && sides) {
            void Promise.all(stubs.map(c=>sides.load(c))).then(()=>{
                if (deps.sessions.byId(session.id)!==session || stubs.some((c:any)=>c._stub || c._loadError))
                    return deps.ui.flash('部分侧聊载入失败，未删除主会话',true);
                deleteSession(session);
            }).catch(()=>deps.ui.flash('侧聊载入失败，未删除主会话',true));
            return;
        }
        const note = count ? ' 将保留 ' + count + ' 条侧聊及其历史，并自动转为独立会话。' +
            (children.some(s => s.archivedAt) ? '已归档的侧聊仍保留在「已归档」。' : '') : '';
        deps.ui.confirm('删除会话「' + (session.title || '新会话') + '」及其全部消息？' + note + discard, () => {
            // 确认框停留期间会话可能开始起轮 / 压缩，落地前必须重新校验。
            if (busyReason(session)) {
                deps.ui.flash('会话正在运行或准备发送，已取消删除', true);
                return;
            }
            const latest = drafts();
            if (latest.length !== pending.length || latest.some(d=>d._sending || !pending.includes(d)) || deps.sessions.byId(session.id)!==session) {
                deps.ui.flash('会话或侧聊草稿已变化，请重新确认删除',true);
                return;
            }
            const current = childrenOf(session.id);
            if (children.length!==current.length || current.some((s:any)=>!children.includes(s) ||
                s._stub || s._loadError || sides?.failed(s.id))) {
                deps.ui.flash('侧聊已变化或仍有失败稿，请处理后再删除',true);
                return;
            }
            for (const child of current) {
                sides?.detach(child.id);
                promoteWorkSide(child);
                deps.persist.queueLog(child);
            }
            for (const draft of latest) deps.cleanup.composerDraft(draft.id);
            removeSessionData(session);
            // 删除的是当前会话：跳到**新建的空白会话**——此前 fallback 到 sessions[0]（数组头 =
            // 最旧的会话，列表里看着像「跳到了最后一个对话」）；删对话的意图通常是「从这里开新的」。
            // 删别的会话时当前选中不变。
            if (!deps.sessions.list().some((s: any) => s.id === deps.sessions.activeId())) {
                // 删会话也会改指当前会话：作废在飞的切换 / 补水回调，避免它把视图切回一个刚被删掉的会话。
                deps.pending.invalidateSwitch();
                const fresh = deps.create.makeWithRoot();
                deps.registry.add(fresh);
                actionsSetActive(fresh.id);
            }
            persistRemoval(session);
            deps.ui.syncActiveUi();
        }, '删除', '删除会话');
    }

// ===== 新建 / 分支（newSessionInGroup / branchSessionAt） =====
    /**
     * 分组头「⋯」→ 在此分组新建会话：建在分组所属工作区，并直接归入该分组。跨工作区分组走
     * 软切换（对齐 newSessionInWorkspace）：落盘前不写 activeSessionId，免得把外区会话登记到
     * 本窗口当前工作区的 active 记录里。
     */
    function newSessionInGroup(name: any, group: any): void {
        const path = group && group.path ? aiNormalizePath(group.path) : '';
        // 用 viewRoot 而不是窗口绑定的工作区 key（activeSessionByWorkspace 的 key，
        // 多工作区下**恒空**，会让 crossWorkspace 对任何分组都成立 → 在「当前仓库的分组」里
        // 新建也被当成跨工作区，不走立即激活而去做软切换（实测：分组内新建会话跑到别的窗口）。
        const now = deps.create.viewRoot();
        const crossWorkspace = !!path && (!now || aiWorkspaceKey(path) !== aiWorkspaceKey(now));
        const current = deps.sessions.current();
        // 与 newSession 同款三件套：先存当前草稿、丢掉刚离开的空会话，避免草稿丢失与空会话堆积。
        if (saveDraft) saveDraft(current && current.id);
        if (discardVirgin) discardVirgin(current);
        const session = deps.create.createData('', {group: name});
        if (path) session.workspace = path;
        deps.pending.clearEdit();
        deps.pending.invalidateSwitch();
        deps.registry.add(session);
        // 同工作区 / 未关联：立即切过去并接回草稿（含工作区槽里的暂存）。跨工作区：不写 active，
        // 靠 switchSession 在目标工作区落地。
        if (!crossWorkspace) {
            actionsSetActive(session.id);
            deps.persist.saveConfig();
        }
        if (loadDraft) loadDraft(session.id, session);
        deps.persist.sessions();
        deps.log('ai.session', session.id, {op: 'create', title: '', group: session.group}, {actor: 'user', source: 'user'});
        deps.ui.renderList();
        if (crossWorkspace) {
            Promise.resolve(deps.store.flush())
                .catch(() => {})
                .then(() => actionsSwitch(session.id, 'new-session'));
        } else {
            deps.ui.syncActiveUi();
        }
    }

    /**
     * 在当前轮收尾处分叉出一条新对话：把 [0..index] 的历史复制过去，再切到新会话。
     * 原会话完全不动（和「回退」相反），适合「从这里换条路试试」。
     */
    function branchSessionAt(session: any, index: number): void {
        const source = session || deps.sessions.current();
        if (!source || !conversationPolicy[conversationKind(source)].branch || isChatSession(source)) return;
        // 生成中 / 压缩中都不许分支（历史快照与在飞的写入会打架）。口径同 isSessionBusy；
        // compactStarting 不算：分支不写原会话，只是读它当下的消息。
        if (deps.busy.isBusy(source.id)) {
            deps.ui.flash(deps.busy.compactLabel(source.id)
                ? '该会话正在压缩上下文，请先停止'
                : '请先停止当前会话的生成再分支', true);
            return;
        }
        const messages = source.messages || [];
        if (!Number.isInteger(index) || index < 0 || index >= messages.length) return;
        if (!messages[index] || messages[index].role !== 'assistant') return;
        // 快照与设置统一走 ai-session-fork（支线对话共用同一份）。顺带补上授权凭据：以前只拷
        // 消息与四个设置，approvedPaths / readRoots / modelId 全丢——分叉出来的会话第一次写文件
        // 要全部重新审批，模型也会回落到默认档。
        const forked = deps.create.forkMessages(source, index);
        if (!forked.ok) {
            deps.ui.flash('分支失败：消息快照无法深拷贝', true);
            return;
        }
        // 标题派生自母会话（与支线对话「支线 · X」同一思路），别留成「新会话」——列表里一眼
        // 看不出是哪条会话分出来的。母会话还没自动生成标题时退化为「分支」。
        const sourceTitle = source.title && source.title !== '新会话' && source.title !== '会话'
            ? source.title : '';
        const branch = deps.create.createData(sourceTitle ? '分支 · ' + sourceTitle : '分支');
        Object.assign(branch, deps.create.forkSettings(source));
        // 会话沙盒的分支仍是同类：别让它悄悄变成会注入 AGENTS.md / 记忆、绑定工作区
        // 的普通会话（forkSettings 已带 noWorkspace，这里清掉兜底绑上的工作区）。
        if (isUnbound(branch)) branch.workspace = '';
        // 母会话本就带 workspace（forkSettings 已拷）时用它；否则**多工作区下保持无根**：这里的
        // 回落会取「活动文件所在目录」，那文件完全可能属于别的仓库，分出来一条绑错仓库的分支
        // 会话比无根更难排查（工具根、记忆、AGENTS.md 全跟着错）。
        else branch.workspace = branch.workspace || (deps.workspace.isMulti() ? '' : deps.workspace.windowPath());
        branch.messages = forked.messages;
        branch.updatedAt = Date.now();
        // 同上：取一次再判空，避免两次调用拼出 `SessionLike | null | string` 的联合
        const leaving = deps.sessions.current();
        if (saveDraft) saveDraft(leaving && leaving.id);
        deps.pending.clearEdit();
        deps.registry.add(branch);
        actionsSetActive(branch.id);
        deps.persist.sessions();
        deps.log('ai.session', branch.id, {op: 'branch', title: branch.title, from: source.id}, {actor: 'user', source: 'user'});
        deps.ui.renderList();
        actionsSwitch(branch.id, 'fork');
        deps.ui.flash('已在新对话中分支（复制 ' + branch.messages.length + ' 条消息）');
    }

    // 三个窄写口（switch / setActive / isUnbound）经 late 绑定注入，避免 deps 里出现
    // 「构造期尚未存在的宿主 const」。
    let actionsSwitch: (id: string, reason: string) => void = () => {};
    let actionsSetActive: (id: string) => void = () => {};
    let isUnbound: (session: any) => boolean = () => false;
    let saveDraft: ((id: any) => void) | undefined;
    let loadDraft: ((id: string, session: any) => void) | undefined;
    let discardVirgin: ((session: any) => void) | undefined;

    return {
        renameSession, toggleSessionPin, archiveSession, deleteSession, discardEmptySide, newSessionInGroup, branchSessionAt,
        /** 装配期补齐的窄写口（宿主在构造后立即调用）。 */
        bind(ports: {switch: any; setActive: any; isUnbound: any; saveDraft?: any; loadDraft?: any; discardVirgin?: any}) {
            actionsSwitch = ports.switch;
            actionsSetActive = ports.setActive;
            isUnbound = ports.isUnbound;
            saveDraft = ports.saveDraft;
            loadDraft = ports.loadDraft;
            discardVirgin = ports.discardVirgin;
        },
    };
}
