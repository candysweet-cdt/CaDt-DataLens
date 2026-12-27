// session-list-structure.ts：会话列表的「结构键」纯函数（增量更新的判据）。
//
// 背景：renderSessionList 每次刷新都 `innerHTML = ''` 整树重建，运行期的任何刷新都会把转环
// 相位拨回起点、丢键盘焦点、让滚动条微抖。但绝大多数刷新只改变**条目内部的内容**（标题 /
// 条数 / running·pending·unread 状态 / 当前高亮），不改DOM的骨架。
//
// 于是把「骨架」算成一份可比较的键：节点序列（工作区头 / 分组头 / 子分组头 / 条目 / 分页 /
// 归档头 / 空态 …）。键相同 = 骨架相同 = 只需原地更新条目的可变部分（ai-session-list.ts 的
// refreshItemStates），不必重建；键不同才走原来的整树重建。
//
// 纪律（改渲染时必须同步这里）：
//   · 本模块只描述「会新增/删除/移动节点」的结构。条目内部随状态变化的**内容**
//     （running / pending / unread / 标题 / 条数 / 时间 / 高亮）不进结构键——它们由快路径更新。
//   · 会新增/删除节点的**条目徽标**（置顶针 / 支线 / 定时 / 编排 / 临时 / 超限）用
//     itemStructureToken 计入键：徽标增减必须重建（快路径只改文本与状态，不做徽标增删）。
//   · 新增一种分区 / 分组层 / 可折叠层时，必须在这里加节点，否则列表会「结构变了但不重建」
//     （症状：过滤后条目残留、折叠没收起）。test/ai/session/session-list-structure.test.ts
//     对每个输入各有一条敏感性用例。
import {
    buildWorkspaceSubgroups,
    compareWorkspaceGroups,
    sessionFilterHit,
    subgroupPageKey,
    workspaceGroupExpanded,
} from './session-list-model.ts';

/** 每个工作区分组一次渲染的会话条数（点分组底部的「···」再追加一页）。 */
export const AI_SESSION_GROUP_PAGE = 10;
export type SessionSection = 'pinned' | 'workspace' | 'tags' | 'recent';
export const RECENT_PAGE_KEY = 'section:recent';
export const TAGS_PAGE_KEY = 'section:tags';

/** 最近是平行入口，不搬动工作区/置顶正本。只认轮次时间，不把改名、浏览、空会话计作运行。 */
function recentRunPage(ordered: readonly StructureSession[], requested: unknown) {
    const matches = ordered.filter(s => !s.archived && Number(s.runAt) > 0);
    matches.sort((a, b) => Number(b.runAt) - Number(a.runAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const limit = Math.max(AI_SESSION_GROUP_PAGE, Math.floor(Number(requested) || 0));
    return {rows: matches.slice(0, limit), total: matches.length};
}

/** 结构计算用的会话快照（只取结构相关字段，避免把整个会话对象带进纯函数）。 */
export type StructureSession = {
    id: string;
    title: string;
    pinned: boolean;
    archived: boolean;
    /** 归一后的工作区键（`aiWorkspaceKey` 的产物，'' = 未关联工作区）。 */
    wsKey: string;
    /** 原始工作区路径（分组头显示用）。 */
    wsPath: string;
    /** 自定义分组名（'' = 未分组）。 */
    group: string;
    /** 排序用：会话活动时间（与渲染排序同源）。 */
    activity: number;
    runAt?: number;
    /** 条目徽标的结构键（`itemStructureToken` 的产物）。 */
    token: string;
};

/** 结构节点：`kind` 对应渲染层的每一类节点，其余字段是「决定是否同一节点」的身份。 */
export type StructureNode =
    | {kind: 'loading'}
    | {kind: 'empty'; variant: 'sessions' | 'filter'}
    | {kind: 'wsHead' | 'pinHead' | 'recentHead'; folded?: boolean}
    | {kind: 'recentEmpty'}
    | {kind: 'groupHead'; key: string; collapsed: boolean; current: boolean}
    | {kind: 'subHead'; pageKey: string; folded: boolean}
    | {kind: 'item' | 'recentItem'; id: string; token: string}
    | {kind: 'tagHead'; folded?: boolean}
    | {kind: 'tagBar'; filterKey: string}
    | {kind: 'tagEmpty'}
    | {kind: 'tagItem'; id: string; token: string; origin: string}
    | {kind: 'pageMore'; pageKey: string}
    | {kind: 'restEmpty'}
    | {kind: 'archHead'; open: boolean; count: number};

/** 条目徽标的结构键：这些徽标**增删**会改变节点的形状，必须计入结构键。 */
export type ItemTokenInput = {
    pinned: boolean;
    archived: boolean;
    /** 支线且母会话仍存在（`.ai-session-branch` + 「支线」徽标）。 */
    sideBadge: boolean;
    /** 超限会话（「超限」徽标）。 */
    overLimit: boolean;
    /** 绑定该会话的定时任务 id（数量与「定时 N」文案同源）。 */
    schedIds: string[];
    /** 编排父会话的汇总（无则为 null）：有汇总即渲染「编排 x/y」+ 打开按钮 + 折叠箭头。 */
    orchParent: {done: number; total: number; failed: boolean; attention: boolean; openable: boolean} | null;
    /** 编排批次子项的徽标（无则为 null）：批次 id + 状态文案。 */
    orchChild: {batchId: string; status: string} | null;
    /** 自定义标签徽标的布局 + 有序 tags 指纹（`tagBadgePlan().token` 产物；不含颜色序号）。 */
    tagsToken?: string;
};

/** 结构键的序列化：逐节点拼接，不依赖对象属性顺序。 */
export function structureKeyOf(nodes: readonly StructureNode[]): string {
    return nodes.map((node) => {
        switch (node.kind) {
            case 'loading':
            case 'recentEmpty':
            case 'restEmpty':
                return node.kind;
            case 'wsHead':
            case 'pinHead':
            case 'recentHead':
                return node.kind + (node.folded ? ':closed' : ':open');
            case 'empty':
                return 'empty:' + node.variant;
            case 'groupHead':
                return 'group:' + node.key + ':' + (node.collapsed ? 'c' : 'e') + (node.current ? ':cur' : '');
            case 'subHead':
                return 'sub:' + node.pageKey + ':' + (node.folded ? 'f' : 'o');
            case 'recentItem':
            case 'item':
                return node.kind + ':' + node.id + ':' + node.token;
            case 'tagHead':
                return 'tagHead' + (node.folded ? ':closed' : ':open');
            case 'tagBar':
                return 'tagBar:' + node.filterKey;
            case 'tagEmpty':
                return 'tagEmpty';
            case 'tagItem':
                return 'tagItem:' + node.id + ':' + node.token + ':' + node.origin;
            case 'pageMore':
                return 'more:' + node.pageKey;
            case 'archHead':
                return 'arch:' + (node.open ? 'o' : 'c') + ':' + node.count;
            default:
                return '';
        }
    }).join('\n');
}

/** 条目徽标结构键（纯函数）。文本也计入：徽标文案变化（如编排进度、批次状态）走重建。 */
export function itemStructureToken(input: ItemTokenInput): string {
    const parts: string[] = [];
    if (input.pinned) parts.push('pin');
    if (input.archived) parts.push('arch');
    if (input.sideBadge) parts.push('side');
    if (input.overLimit) parts.push('over');
    if (input.schedIds.length) parts.push('sched' + input.schedIds.length);
    if (input.orchParent) {
        const p = input.orchParent;
        parts.push('orch' + p.done + '/' + p.total + (p.failed ? '!' : '') + (p.attention ? '?' : '') + (p.openable ? '+' : ''));
    }
    if (input.orchChild) parts.push('batch:' + input.orchChild.batchId + ':' + input.orchChild.status);
    if (input.tagsToken) parts.push('tags=' + input.tagsToken);
    return parts.join(',');
}

/**
 * 「标签 ›」聚合分区的骨架节点（供 renderSessionList 拼进结构键后缀）。
 * 分区显隐只由 visible（是否存在未归档带标签会话）决定；chip 选中 / 匹配模式 / 行集或分页变化
 * 都必须改变返回节点的序列化键，从而触发 DOM 重建而不是只刷新条目文本。
 */
export function tagSectionStructureNodes(input: {
    visible: boolean;
    folded: boolean;
    filterKey: string;
    hasFilterBar: boolean;
    items: Array<{id: string; token: string; origin: string}>;
    hasMore: boolean;
}): StructureNode[] {
    if (!input.visible) return [];
    const nodes: StructureNode[] = [{kind: 'tagHead', folded: input.folded}];
    if (input.folded) return nodes;
    nodes.push({kind: 'tagBar', filterKey: input.filterKey + (input.hasFilterBar ? ':bar' : ':nobar')});
    for (const row of input.items) {
        nodes.push({kind: 'tagItem', id: row.id, token: row.token, origin: row.origin});
    }
    if (!input.items.length) nodes.push({kind: 'tagEmpty'});
    if (input.hasMore) nodes.push({kind: 'pageMore', pageKey: TAGS_PAGE_KEY});
    return nodes;
}

export type CaptureStructureInput = {
    /** 首次读盘未完成：渲染的是「正在读取会话…」占位。 */
    pending: boolean;
    filterText: string;
    archivedOpen: boolean;
    sectionFolded?: (section: SessionSection) => boolean;
    currentId: string;
    multiWorkspace: boolean;
    /** 当前窗口绑定工作区的键（已归一；多工作区下为空串）。 */
    windowWorkspaceKey: string;
    /** 聚焦会话所在工作区键（多工作区下决定默认展开哪一组）。 */
    focusedKey: string;
    sortMode: string;
    /** 自定义顺序表（工作区归一 key 序列）；仅 sortMode 为 'custom' 时参与分组比较。 */
    workspaceOrder: readonly string[];
    /** 已按活跃度 + 支线 + 编排排序的全集（含归档）。 */
    ordered: StructureSession[];
    /** 用户显式展开/折叠过的分组（读口：键 → true / false / undefined）。 */
    groupOverrideOf: (key: string) => unknown;
    /** 每个分页键已展开的条数（读口）。 */
    pageCountOf: (pageKey: string) => unknown;
    /** 子分组是否被用户显式折叠（读口）。 */
    subgroupFoldedOf: (pageKey: string) => boolean;
    /** 编排批次父会话 id（仅当该会话是「父会话存在」的批次子项时非空）。 */
    orchParentOf: (sessionId: string) => string;
    /** 该会话是否属于某个批次（父会话存在）。 */
    isOrchChild: (sessionId: string) => boolean;
    /** 编排批次分组是否展开（含默认规则）。 */
    orchGroupExpanded: (parentId: string) => boolean;
};

type WorkspaceGroup = {
    key: string;
    path: string;
    sessions: StructureSession[];
    latest: number;
    current: boolean;
};

/**
 * 计算当前应渲染的节点序列与结构键。
 *
 * 这是 renderSessionList 的「骨架视图」：不建 DOM，只决定「有哪些节点、什么顺序、哪些折叠」。
 * 与渲染代码的对应关系逐段注释，改渲染时按注释逐条对齐。
 */
export function captureSessionListStructure(input: CaptureStructureInput): {nodes: StructureNode[]; key: string} {
    const nodes: StructureNode[] = [];
    const push = (node: StructureNode) => { nodes.push(node); };

    if (input.pending) {
        push({kind: 'loading'});
        return {nodes, key: structureKeyOf(nodes)};
    }
    if (!input.ordered.length) {
        push({kind: 'empty', variant: 'sessions'});
        return {nodes, key: structureKeyOf(nodes)};
    }
    const hasSession = (id: string) => input.ordered.some((session) => session.id === id);

    // 过滤 + 编排批次折叠（与渲染代码的 filtered 同一口径）：
    // 有过滤词时命中集全部展开（不藏批次子项）；无过滤词时批次子项跟随父会话的展开态。
    const filtered = input.ordered.filter((session) => {
        if (input.filterText && !sessionFilterHit({id: session.id, title: session.title}, input.filterText)) return false;
        if (input.filterText) return true;
        const parentId = input.orchParentOf(session.id);
        if (!parentId) return true;
        // 当前正在看的批次会话不能被折叠藏掉。
        if (input.currentId && input.currentId === session.id) return true;
        return !hasSession(parentId) || input.orchGroupExpanded(parentId);
    });
    if (!filtered.length) {
        push({kind: 'empty', variant: 'filter'});
        return {nodes, key: structureKeyOf(nodes)};
    }

    const activeList = filtered.filter((session) => !session.archived);
    const archivedList = filtered.filter((session) => session.archived);

    const folded = (section: SessionSection) => !input.filterText && !!input.sectionFolded?.(section);
    // 置顶区（不受工作区分组与时间排序影响）。
    const pinnedList = activeList.filter((session) => session.pinned);
    if (pinnedList.length) {
        push({kind: 'pinHead', folded: folded('pinned')});
        if (!folded('pinned')) for (const session of pinnedList) push(itemNode(session));
    }

    const restActive = activeList.filter((session) => !session.pinned);
    if (!restActive.length) {
        if (!input.filterText && !pinnedList.length) push({kind: 'restEmpty'});
    } else {
        pushWorkspaceGroups(restActive, false, true);
    }

    const recentFolded = folded('recent');
    // 筛选态由正本呈现唯一的命中；清空后恢复最近列表原分页与收起状态。
    if (!input.filterText) {
        push({kind: 'recentHead', folded: recentFolded});
        if (!recentFolded) {
            const page = recentRunPage(input.ordered, input.pageCountOf(RECENT_PAGE_KEY));
            for (const s of page.rows) push({kind: 'recentItem', id: s.id, token: s.token});
            if (page.total > page.rows.length) push({kind: 'pageMore', pageKey: RECENT_PAGE_KEY});
            if (!page.total) push({kind: 'recentEmpty'});
        }
    }
    if (archivedList.length) {
        const archivedOpen = input.archivedOpen || !!input.filterText;
        push({kind: 'archHead', open: archivedOpen, count: archivedList.length});
        if (archivedOpen) pushWorkspaceGroups(archivedList, true, false);
    }

    return {nodes, key: structureKeyOf(nodes)};

    function itemNode(session: StructureSession): StructureNode {
        return {kind: 'item', id: session.id, token: session.token};
    }

    function buildGroups(list: StructureSession[]): WorkspaceGroup[] {
        const groups: WorkspaceGroup[] = [];
        const byKey = new Map<string, WorkspaceGroup>();
        // 多工作区不置顶任何分组（窗口不属于某个工作区）。
        const currentKey = input.multiWorkspace ? '' : input.windowWorkspaceKey;
        for (const session of list) {
            const key = session.wsKey || '';
            let group = byKey.get(key);
            if (!group) {
                group = {key, path: session.wsPath, sessions: [], latest: 0, current: !!key && key === currentKey};
                byKey.set(key, group);
                groups.push(group);
            }
            group.sessions.push(session);
            group.latest = Math.max(group.latest, session.activity);
        }
        groups.sort((a, b) => compareWorkspaceGroups(a, b, input.sortMode, input.workspaceOrder));
        return groups;
    }

    function pushWorkspaceGroups(list: StructureSession[], archived: boolean, collapsible: boolean): void {
        const groups = buildGroups(list);
        const showHeaders = groups.length > 1 || !!(groups[0] && groups[0].path);
        const groupEnv = {
            override: {get: (key: string) => input.groupOverrideOf(key)},
            currentKey: () => (input.multiWorkspace ? '' : input.windowWorkspaceKey),
            focusedKey: () => input.focusedKey,
            firstKey: groups.length ? groups[0].key : '',
        };
        if (!archived) {
            push({kind: 'wsHead', folded: folded('workspace')});
            if (folded('workspace')) return;
        }
        for (const group of groups) {
            if (showHeaders) {
                // 过滤时命中分组一律展开（否则收起的非当前工作区会吞掉匹配的会话）。
                const expanded = !!input.filterText || workspaceGroupExpanded(group.key, group, groupEnv);
                const collapsed = collapsible && !expanded;
                push({kind: 'groupHead', key: group.key, collapsed, current: group.current});
                if (collapsed) continue;
            }
            const subgroups = buildWorkspaceSubgroups(group.sessions);
            const showSubHeaders = subgroups.length > 1;
            if (showSubHeaders) {
                for (const sub of subgroups) {
                    const pageKey = subgroupPageKey(archived, group.key, sub.name);
                    const folded = !input.filterText && input.subgroupFoldedOf(pageKey);
                    push({kind: 'subHead', pageKey, folded});
                    if (!folded) pushBucket(sub, pageKey);
                }
            } else {
                pushBucket(subgroups[0] || {sessions: []}, subgroupPageKey(archived, group.key, ''));
            }
        }
    }

    function pushBucket(sub: {sessions: StructureSession[]}, pageKey: string): void {
        const bucketList = sub.sessions;
        // 分页只数「顶层会话」：编排批次是父会话的子项，折叠/展开不能挤掉其他顶层会话。
        const topLevel = bucketList.filter((session) => !input.isOrchChild(session.id));
        const topIndex = new Map(topLevel.map((session, index) => [session.id, index]));
        // 过滤时分页失效（命中集本来就小，再藏一批反而像丢结果）。
        let visibleTop = input.filterText
            ? topLevel.length
            : Math.min(Number(input.pageCountOf(pageKey)) || AI_SESSION_GROUP_PAGE, topLevel.length);
        // 当前会话即使排在分页之外也保持可见（若当前是批次子项，保留其父行）。
        if (input.currentId) {
            const topId = input.orchParentOf(input.currentId) || input.currentId;
            const activeIndex = topIndex.get(topId);
            if (activeIndex != null && activeIndex >= visibleTop) visibleTop = Math.min(topLevel.length, activeIndex + 1);
        }
        let shownTop = 0;
        for (const session of bucketList) {
            if (input.isOrchChild(session.id)) {
                const parentIndex = topIndex.get(input.orchParentOf(session.id));
                // 父行还不在当前页时，子项也不渲染；没有父行（过滤/异常）时保留子项。
                if (parentIndex != null && parentIndex >= visibleTop) continue;
                push(itemNode(session));
                continue;
            }
            if (shownTop >= visibleTop) break;
            push(itemNode(session));
            shownTop += 1;
        }
        if (visibleTop < topLevel.length) push({kind: 'pageMore', pageKey});
    }
}

/** 会话条目点击归属（事件委托的判定，纯函数可测）。 */
export type ListClickTarget = 'stop' | 'sched' | 'orch-open' | 'orch-toggle' | 'tag' | 'tag-edit' | 'more' | 'item' | 'none';

export function resolveListClickTarget(closest: (selector: string) => Element | null | undefined): ListClickTarget {
    // 顺序即优先级：条目内的按钮先于「点整条切会话」判定。
    if (closest('.ai-session-stop')) return 'stop';
    if (closest('.ai-session-badge.sched')) return 'sched';
    if (closest('.ai-session-orch-open')) return 'orch-open';
    if (closest('.ai-session-orch-toggle')) return 'orch-toggle';
    if (closest('.ai-session-tag-edit')) return 'tag-edit';
    if (closest('.ai-session-tag-badge')) return 'tag';
    if (closest('.ai-session-more')) return 'more';
    if (closest('.ai-session-item')) return 'item';
    return 'none';
}
