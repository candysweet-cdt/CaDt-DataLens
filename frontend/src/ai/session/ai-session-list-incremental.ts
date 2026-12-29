// ai-session-list-incremental.ts：会话列表的「结构签名 + 原地刷新」（增量更新的执行面）。
//
// 从 ai-session-list.ts 搬出（该文件已接近 1500 行目标线）：会话列表每次刷新都整树重建，
// 运行期的任何刷新都会把转环相位拨回起点、丢键盘焦点、让滚动条微抖。这里把「骨架没变」的
// 刷新拦下来——结构相同就只原地刷新条目的可变内容（高亮 / 标题 / 条数时间 / 状态徽标）。
//
// 与渲染层的分工：
//   · 本模块只算结构（节点序列 + 结构键）与刷新条目内容，**不建 DOM 骨架**；
//   · 骨架的 DOM 构建仍在 ai-session-list.ts（结构不同时才走那条路）；
//   · 结构键的纯函数与护栏在 session-list-structure.ts——改渲染时必须同步它，否则列表会
//     「结构变了但不重建」（症状：过滤后条目残留、折叠没收起）。
//
// 依赖全走 deps 函数/对象直传（活引用），模块内零写宿主状态；调用点由
// test/core/ai-panel-deps-contract.test.ts 按类型对账，缺键/拼错即红。

import {isChatSession} from '../session/ai-session-scope.ts';
import {aiFormatSessionTime} from '../core/ai-constants.ts';
import {spinPhaseDelayMs} from '../core/ai-spin.ts';
import {iconSvg} from '../../core/icons.ts';
import {IconButton} from '../../core/ui/public.ts';
import {
    orderSessionsWithOrchestration,
    orderSessionsWithSides,
    sessionMetaText,
    sessionOverLimitOf,
    sessionOverLimitTip,
    sessionScheduleTasksOf,
    sessionScheduleTip,
} from './session-list-model.ts';
import {sessionRunTs, sessionActivityTs} from './ai-session-store.ts';
import {captureSessionListStructure, itemStructureToken, type SessionSection} from './session-list-structure.ts';
import {tagBadgePlan} from './ai-session-tags.ts';

/** 条目徽标里与编排相关的父会话汇总（渲染与结构键共用同一份判断）。 */
type OrchParentSummary = {
    done: number;
    total: number;
    failed: boolean;
    attention: boolean;
    openable: boolean;
};

export type SessionListIncrementalDeps = {
    /** 列表容器（活引用；面板重建后由宿主更新）。 */
    listEl: () => HTMLElement | null;
    /** 首次读盘未完成（渲染的是「正在读取会话…」占位）。 */
    pending: () => boolean;
    /** 会话集合（活引用，只读）。 */
    sessions: () => any[];
    currentSession: () => any;
    /** 展示状态与本行实际可停止的任务独立计算。 */
    entryStatus: (session: any, archived: boolean) => {kind: string; action: string};
    messageCount: (session: any) => number;
    sessionWorkspacePath: (session: any) => string;
    aiWorkspaceKey: (path: string) => string;
    /** 是否多工作区窗口（结构计算的分组高亮/排序缺省依赖它）。 */
    isMultiWorkspace: () => boolean;
    /** 当前窗口绑定工作区的键（已归一；多工作区下为空串）。 */
    windowWorkspaceKey: () => string;
    focusedWorkspaceKey: () => string;
    sortMode: () => string;
    /** 自定义顺序表（工作区归一 key 序列）读口；仅排序方式为 'custom' 时参与分组比较。 */
    workspaceOrder: () => readonly string[];
    filterText: () => string;
    archivedOpen: () => boolean;
    sectionFolded: (section: SessionSection) => boolean;
    /** 用户显式展开/折叠过的分组（读口：键 → true / false / undefined）。 */
    groupOverrideOf: (key: string) => unknown;
    /** 每个分页键已展开的条数（读口）。 */
    pageCountOf: (pageKey: string) => unknown;
    /** 子分组是否被用户显式折叠（读口）。 */
    subgroupFoldedOf: (pageKey: string) => boolean;
    /** 编排批次分组的显式展开态（读口）。 */
    orchExpandedOf: (id: string) => unknown;
    /** 该会话绑定且启用的定时任务（会话条目上的「定时」胶囊）。 */
    scheduleTasks: (sessionId: string) => unknown[];
    /** 宿主是否注入了「打开编排看板」（决定父会话条目上是否出现入口图标）。 */
    canOpenOrchestration: () => boolean;
};

/** 支线徽标只在母会话仍存在时显示（母会话删除后回落为普通会话）。 */
export function sideBadgeOn(session: any, liveIds: Set<string>): boolean {
    const sideOf = String((session && session.sideOf) || '').trim();
    return !!sideOf && liveIds.has(sideOf);
}

/**
 * 编排父子关系（父会话必须仍存在；只认 work / review 两种角色）。
 * 传全部会话 id 而不是「父对象」：父会话占位/归档不影响挂靠，只要还在列表里。
 */
export function buildOrchMaps(ordered: any[], allSessions: any[]): {children: Map<string, any[]>; childOf: Map<string, string>} {
    const children = new Map<string, any[]>();
    const childOf = new Map<string, string>();
    const ids = new Set(allSessions.map((session: any) => session.id));
    for (const session of ordered) {
        const orc = session && session.orchestration;
        if (!orc || (orc.role !== 'work' && orc.role !== 'review')) continue;
        if (!ids.has(orc.parentSessionId)) continue;
        childOf.set(session.id, orc.parentSessionId);
        if (!children.has(orc.parentSessionId)) children.set(orc.parentSessionId, []);
        children.get(orc.parentSessionId)!.push(session);
    }
    return {children, childOf};
}

/** 编排批次分组是否展开：显式设置优先；有失败批次默认展开（与旧渲染同一口径）。 */
export function isOrchGroupExpanded(parent: any, children: any[], explicitOf: (id: string) => unknown): boolean {
    const id = (parent && parent.orchestration && parent.orchestration.id) || (parent && parent.id);
    const value = explicitOf(id);
    if (typeof value === 'boolean') return value;
    const summary = parent && parent._orchestrationSummary;
    if (summary && Number(summary.failedWork || 0) > 0) return true;
    return children.some((child: any) => {
        const st = child && child._orchestrationBatchStatus && child._orchestrationBatchStatus.status;
        return st === 'failed' || st === 'blocked' || st === 'awaiting_user';
    });
}

/** 某父会话的批次子项（事件委托里现查，不吃渲染时的闭包快照）。 */
export function orchChildrenOf(allSessions: any[], parentId: string): any[] {
    const ids = new Set(allSessions.map((session: any) => session.id));
    if (!ids.has(parentId)) return [];
    return allSessions.filter((session: any) => {
        const orc = session && session.orchestration;
        return !!orc && (orc.role === 'work' || orc.role === 'review') && orc.parentSessionId === parentId;
    });
}

/**
 * 条目类名（纯函数）：高亮 / 归档 / 支线缩进 / 批次缩进。
 *
 * 单一来源：首次渲染与原地刷新都用它——「高亮从 A 移到 B」时旧条目必须丢掉 active，
 * 只加新不移旧就是两个条目同时高亮（增量更新最容易漏的一步）。
 */
export function sessionItemClassList(session: any, currentId: string, liveIds: Set<string>, isOrchChild = false,
    section: 'canonical' | 'recent' | 'tags' = 'canonical', hasCanonicalCurrent = false): string[] {
    const classes = ['ai-session-item'];
    if (currentId && String((session && session.id) || '') === currentId) {
        // 最近 / 标签聚合区的平行入口在正本可见时用弱高亮 current-reference，避免一行正本 + 一行副本双亮
        classes.push(section !== 'canonical' && hasCanonicalCurrent ? 'current-reference' : 'active');
    }
    if (session && session.archivedAt) classes.push('archived');
    if (section === 'canonical') {
        if (sideBadgeOn(session, liveIds)) classes.push('ai-session-branch');
        // 父会话已删除的批次子项回落为普通条目（与渲染的 orchChildOf 同一口径）。
        if (isOrchChild) classes.push('ai-session-orch-batch');
    }
    return classes;
}

export function createSessionListIncremental(deps: SessionListIncrementalDeps) {
    // 上次渲染的结构键。只在本模块内维护：宿主只需要问「结构变没变」。
    let lastStructureKey = '';

    const SESSION_STATUS_TITLE: Record<string, string> = {
        running: '会话运行中',
        approval: '等待权限审批', question: '等待回答', environment: '等待环境确认',
        plan: '等待批准计划', job: '后台命令运行中', stopping: '已请求停止生成',
        done: '会话已完成，尚未查看',
        error: '会话出错，尚未查看',
    };


    /** 条目徽标的结构键输入（结构计算与渲染共用，避免两处判断漂移）。 */
    function itemTokenInputOf(session: any, archived: boolean, env: {liveIds: Set<string>; orchChildren: Map<string, any[]>; listWidth: number}) {
        const schedTasks = deps.scheduleTasks(session.id) || [];
        const children = env.orchChildren.get(session.id) || null;
        let orchParent: OrchParentSummary | null = null;
        if (children) {
            const summary = session._orchestrationSummary || {};
            const childOrch = children.find((child: any) => child.orchestration && child.orchestration.id);
            const openable = deps.canOpenOrchestration() && !!((session.orchestration && session.orchestration.id)
                || summary.id
                || (childOrch && childOrch.orchestration && childOrch.orchestration.id));
            orchParent = {
                done: Number(summary.doneWork || 0),
                total: Number(summary.totalWork || children.length),
                failed: Number(summary.failedWork || 0) > 0,
                attention: !!summary.hasAttention,
                openable,
            };
        }
        const orc = session.orchestration;
        const orchChild = orc && (orc.role === 'work' || orc.role === 'review')
            ? {
                batchId: String(orc.batchId || '批次'),
                status: String((session._orchestrationBatchStatus && session._orchestrationBatchStatus.status) || ''),
            }
            : null;
        const overLimit = sessionOverLimitOf(session);
        const activeSchedCount = (sessionScheduleTasksOf(schedTasks, session.id) as any[]).length;
        return {
            pinned: !!(session.pinned && !archived),
            archived: !!archived,
            sideBadge: sideBadgeOn(session, env.liveIds),
            overLimit,
            schedIds: (sessionScheduleTasksOf(schedTasks, session.id) as any[]).map((task: any) => String((task && task.id) || '')),
            orchParent,
            orchChild,
            tagsToken: tagBadgePlan(session.tags, env.listWidth, {
                pinned: !!(session.pinned && !archived),
                schedCount: activeSchedCount,
                hasOrchBadges: !!(children || orchChild),
                overLimit,
            }).token,
        };
    }

    /** 当前应渲染的结构（节点序列 + 键）：不建 DOM，只决定骨架。 */
    function computeStructure(listWidth: number) {
        const all = deps.sessions();
        // 仅本次渲染的快照，不保留正文；磁盘占位只读索引时间，不触发补水。
        const byId = new Map(all.map(session => [String(session.id), session]));
        const run = new Map<string, number>();
        const activity = new Map<string, number>();
        for (const session of all) {
            const at = sessionRunTs(session);
            run.set(session.id, at);
            activity.set(session.id, at || Number(session.updatedAt) || Number(session.createdAt) || 0);
        }
        const at = (session: {id: string}) => activity.get(session.id) || 0;
        const ordered = orderSessionsWithOrchestration(orderSessionsWithSides(all.filter(session => !isChatSession(session) &&
            !(session.sideChatMode === 'work' && session.sideOf && byId.has(session.sideOf) && !byId.get(session.sideOf)?.sideOf)).sort((a, b) => at(b) - at(a))));
        const orch = buildOrchMaps(ordered, all);
        const liveIds = new Set(all.map((session: any) => session.id));
        const tokenEnv = {liveIds, orchChildren: orch.children, listWidth};
        const sessions = ordered.map((session: any) => ({
            id: String(session.id || ''),
            title: String(session.title || ''),
            pinned: !!session.pinned,
            archived: !!session.archivedAt,
            wsKey: deps.aiWorkspaceKey(deps.sessionWorkspacePath(session)) || '',
            wsPath: deps.sessionWorkspacePath(session) || '',
            group: String(session.group || ''),
            activity: at(session),
            runAt: run.get(session.id),
            token: itemStructureToken(itemTokenInputOf(session, !!session.archivedAt, tokenEnv)),
        }));
        const currentId = String(deps.currentSession()?.id || '');
        const structure = captureSessionListStructure({
            pending: deps.pending(),
            filterText: deps.filterText(),
            archivedOpen: deps.archivedOpen(),
            sectionFolded: deps.sectionFolded,
            currentId,
            multiWorkspace: deps.isMultiWorkspace(),
            windowWorkspaceKey: deps.windowWorkspaceKey() || '',
            focusedKey: deps.focusedWorkspaceKey(),
            sortMode: deps.sortMode(),
            workspaceOrder: deps.workspaceOrder(),
            ordered: sessions,
            groupOverrideOf: deps.groupOverrideOf,
            pageCountOf: deps.pageCountOf,
            subgroupFoldedOf: deps.subgroupFoldedOf,
            orchParentOf: (id: string) => orch.childOf.get(id) || '',
            isOrchChild: (id: string) => orch.childOf.has(id),
            orchGroupExpanded: (parentId: string) => {
                const parent = byId.get(parentId);
                return parent ? isOrchGroupExpanded(parent, orch.children.get(parentId) || [], deps.orchExpandedOf) : true;
            },
        });
        // 只在正本不可见时让最近快捷项接手主选中态；首次渲染和增量刷新共用。
        const hasCanonicalCurrent = !!currentId && structure.nodes.some(node => node.kind === 'item' && node.id === currentId);
        return {...structure, ordered, activity, byId, currentId, hasCanonicalCurrent};
    }

    /** 状态徽标（运行中转环 / 待确认 / 未查看点）；首次渲染与原地刷新共用。 */
    function buildStatusBadge(statusKind: string): HTMLElement {
        const badge = document.createElement('span');
        badge.className = 'ai-session-status ' + statusKind;
        if (statusKind === 'running') {
            const spinner = document.createElement('span');
            spinner.className = 'ai-session-status-spin';
            // 相位按全局时钟对齐，重建后的转环接续原相位（见 ai/core/ai-spin.ts）。
            spinner.style.animationDelay = spinPhaseDelayMs(performance.now()) + 'ms';
            badge.appendChild(spinner);
        } else if (statusKind !== 'done' && statusKind !== 'error') {
            const icons: Record<string, string> = {approval: 'shield', question: 'question',
                environment: 'env', plan: 'checklist', job: 'terminal', stopping: 'clock'};
            badge.innerHTML = iconSvg(icons[statusKind] || 'info', 14);
        } else {
            const dot = document.createElement('span');
            dot.className = 'ai-session-status-dot';
            badge.appendChild(dot);
        }
        badge.dataset.tip = SESSION_STATUS_TITLE[statusKind] || '';
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', badge.dataset.tip || '');
        return badge;
    }

    /** 后台轮次的停止按钮（hover 才显形；点击由宿主的容器级委托处理）。 */
    function buildStopButton(action: string): HTMLElement {
        const labels: Record<string, string> = {generate: '停止生成', starting: '取消发送',
            compact: '取消压缩', preparing: '取消准备中的压缩'};
        const stopBtn = IconButton({icon: 'stop', iconSize: 12, accessibleName: labels[action],
            tip: labels[action], appearance: 'plain', className: 'ai-session-stop'});
        stopBtn.dataset.aiListFocus = 'stop';
        stopBtn.dataset.stopAction = action;
        return stopBtn;
    }

    /** 原地刷新一条会话的状态徽标与停止按钮（结构未变，只有 statusKind 变了）。 */
    function refreshItemSide(itemEl: HTMLElement, session: any, archived: boolean) {
        const side = itemEl.querySelector('.ai-session-side');
        if (!side) return;
        const {kind: statusKind, action} = deps.entryStatus(session, archived);
        const existing = side.querySelector('.ai-session-status');
        const keepBadge = existing && statusKind && existing.className === 'ai-session-status ' + statusKind;
        if (existing && !keepBadge) existing.remove();
        if (statusKind && !keepBadge) {
            const badge = buildStatusBadge(statusKind);
            const more = side.querySelector('.ai-session-more');
            if (more) side.insertBefore(badge, more);
            else side.appendChild(badge);
        }
        const stop = itemEl.querySelector('.ai-session-stop');
        if (action && !stop) itemEl.insertBefore(buildStopButton(action), side);
        else if (action && stop && stop.getAttribute('data-stop-action') !== action) {
            const next = buildStopButton(action);
            const focused = document.activeElement === stop;
            stop.replaceWith(next);
            if (focused) next.focus({preventScroll: true});
        } else if (!action && stop) {
            if (document.activeElement === stop) itemEl.querySelector<HTMLElement>('.ai-session-open')?.focus({preventScroll: true});
            stop.remove();
        }
    }

    // 单聊行按已排序的结构键复用。只在行状态变化时写 DOM，保持焦点和转环。
    let chatKey = '';
    function refreshChats(host: HTMLElement, active: any[], archived: any[],
            {folded, expanded, width}: {folded: boolean; expanded: boolean; width: number}) {
        const visible = folded ? [] : expanded ? active.concat(archived) : active;
        const key = JSON.stringify([folded, expanded, archived.length, visible.map(s => [
            s.id, !!s.pinned, !!s.archivedAt, s.tags || [],
            tagBadgePlan(s.tags, width, {pinned: !!s.pinned && !s.archivedAt}).token,
        ])]);
        const same = chatKey === key;
        chatKey = key;
        if (!same || !host.childElementCount) return false;
        const rows = host.querySelectorAll<HTMLElement>('.ai-session-item');
        if (rows.length !== visible.length) return false;
        const current = deps.currentSession()?.id;
        for (const [index, session] of visible.entries()) {
            const row = rows[index];
            if (row.dataset.aiSessionId !== session.id) return false;
            const selected = current === session.id;
            const title = row.querySelector('.ai-session-title');
            const meta = row.querySelector('.ai-session-meta');
            if (!title || !meta) return false;
            if (row.classList.contains('active') !== selected) {
                row.classList.toggle('active', selected);
                if (selected) title.setAttribute('aria-current', 'true');
                else title.removeAttribute('aria-current');
            }
            const name = String(session.title || '').trim() || '新会话';
            if (title.textContent !== name) title.textContent = name;
            const text = sessionMetaText(deps.messageCount(session), !!session.archivedAt, aiFormatSessionTime(sessionActivityTs(session) || 0));
            if (meta.textContent !== text) meta.textContent = text;
            refreshItemSide(row, session, !!session.archivedAt);
        }
        return true;
    }

    /**
     * 结构未变时的原地刷新：只改条目的可变内容（高亮 / 标题 / 条数时间 / 状态徽标 / 说明）。
     * 徽标的增删已在结构键里（会走重建），这里不碰 titleRow 的结构。
     */
    function refreshItemStates({activity, byId, currentId, hasCanonicalCurrent}: ReturnType<typeof computeStructure>) {
        const listEl = deps.listEl();
        if (!listEl) return;
        const all = deps.sessions();
        const liveIds = new Set(all.map((session: any) => session.id));
        const orchChildOf = buildOrchMaps(all, all).childOf;
        for (const node of Array.from(listEl.querySelectorAll('.ai-session-item'))) {
            const itemEl = node as HTMLElement;
            const id = String(itemEl.dataset.aiSessionId || '');
            const session = byId.get(id);
            if (!session) continue;
            const archived = !!session.archivedAt;
            const rawSection = itemEl.dataset.aiListSection;
            const section: 'canonical' | 'recent' | 'tags' = rawSection === 'recent' || rawSection === 'tags' ? rawSection : 'canonical';
            const classes = sessionItemClassList(session, currentId, liveIds, orchChildOf.has(session.id), section, hasCanonicalCurrent);
            if (itemEl.className !== classes.join(' ')) itemEl.className = classes.join(' ');
            const titleEl = itemEl.querySelector('.ai-session-title');
            const titleText = session.title || '新会话';
            if (titleEl) {
                if (titleEl.textContent !== titleText) titleEl.textContent = titleText;
                if (classes.includes('active')) titleEl.setAttribute('aria-current', 'true');
                else titleEl.removeAttribute('aria-current');
            }
            const metaEl = itemEl.querySelector('.ai-session-meta');
            const originPrefix = itemEl.dataset.aiTagOrigin ? itemEl.dataset.aiTagOrigin + ' · ' : '';
            const metaText = originPrefix + sessionMetaText(deps.messageCount(session), archived, aiFormatSessionTime(activity.get(id) || 0));
            if (metaEl && metaEl.textContent !== metaText) metaEl.textContent = metaText;
            // 说明类 tooltip 也要跟着刷：它们不进结构键（只改文本），悬停中看到旧说明同样是陈旧状态。
            const overBadge = itemEl.querySelector('.ai-session-badge.over-limit') as HTMLElement | null;
            if (overBadge) overBadge.dataset.tip = sessionOverLimitTip(session);
            const schedBadge = itemEl.querySelector('.ai-session-badge.sched') as HTMLElement | null;
            if (schedBadge) {
                const tasks = sessionScheduleTasksOf(deps.scheduleTasks(session.id) || [], session.id);
                if (tasks.length) {
                    const tip = sessionScheduleTip(tasks);
                    schedBadge.dataset.tip = tip;
                    schedBadge.setAttribute('aria-label', tip.replace(/\n/g, '，'));
                }
            }
            refreshItemSide(itemEl, session, archived);
        }
    }

    /** 键盘焦点按会话和动作恢复；工作区、子组、归档头同样稳定。 */
    function activeItemId() {
        const list = deps.listEl();
        const active = document.activeElement as HTMLElement | null;
        if (!list || !active || !list.contains(active)) return null;
        const key = active.dataset.aiListFocus;
        if (!key) return null;
        const item = active.closest<HTMLElement>('.ai-session-item');
        return {id: item?.dataset.aiSessionId || '', section: item?.dataset.aiListSection || '', key};
    }

    function restoreItemFocus(focus: ReturnType<typeof activeItemId>): void {
        const list = deps.listEl();
        if (!list || !focus || (document.activeElement && document.activeElement !== document.body)) return;
        const host = focus.id ? Array.from(list.querySelectorAll<HTMLElement>('.ai-session-item'))
            .find(item => item.dataset.aiSessionId === focus.id && (item.dataset.aiListSection || '') === focus.section) : list;
        const node = Array.from(host?.querySelectorAll<HTMLButtonElement>('[data-ai-list-focus]') || [])
            .find(button => button.dataset.aiListFocus === focus.key && !button.disabled
                && (!!focus.id || !button.closest('.ai-session-item')));
        (node || (focus.id ? host?.querySelector<HTMLElement>('.ai-session-open') : null))?.focus({preventScroll: true});
    }

    /**
     * 结构未变 → 原地刷新条目内容并返回 true（调用方不必重建 DOM）；
     * 结构变了 → 记下新键并返回 false（调用方走整树重建）。
     */
    function refreshIfStructureUnchanged(structure: ReturnType<typeof computeStructure>): boolean {
        const listEl = deps.listEl();
        if (!listEl) return false;
        if (lastStructureKey && structure.key === lastStructureKey && listEl.childElementCount) {
            refreshItemStates(structure);
            return true;
        }
        lastStructureKey = structure.key;
        return false;
    }

    return {
        computeStructure,
        refreshIfStructureUnchanged,
        buildStatusBadge,
        buildStopButton,
        refreshItemSide, refreshChats,
        activeItemId,
        restoreItemFocus,
    };
}
