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
//   · 会新增/删除节点的**条目徽标**（置顶针 / 支线 / 定时 / 临时 / 超限）用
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

/** 条目徽标结构键（纯函数）。文本也计入：徽标文案变化走重建。 */
export function itemStructureToken(input: ItemTokenInput): string {
    const parts: string[] = [];
    if (input.pinned) parts.push('pin');
    if (input.archived) parts.push('arch');
    if (input.sideBadge) parts.push('side');
    if (input.overLimit) parts.push('over');
    if (input.schedIds.length) parts.push('sched' + input.schedIds.length);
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
    /** 宿主提供完整命中集（含工作区名称和侧聊），缺省时只匹配标题和 ID。 */
    filterHits?: ReadonlySet<string>;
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
    /** 已按活跃度 + 支线排序的全集（含归档）。 */
    ordered: StructureSession[];
    /** 用户显式展开/折叠过的分组（读口：键 → true / false / undefined）。 */
    groupOverrideOf: (key: string) => unknown;
    /** 每个分页键已展开的条数（读口）。 */
    pageCountOf: (pageKey: string) => unknown;
    /** 子分组是否被用户显式折叠（读口）。 */
    subgroupFoldedOf: (pageKey: string) => boolean;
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
    const filtered = input.ordered.filter((session) => {
        if (input.filterText) return input.filterHits?.has(session.id) ?? sessionFilterHit(session, input.filterText);
        return true;
    });
    if (!filtered.length) {
        push({kind: 'empty', variant: 'filter'});
        return {nodes, key: structureKeyOf(nodes)};
    }

    const activeList = filtered.filter((session) => !session.archived);
    const archivedList = filtered.filter((session) => session.archived);

    // 宿主已为筛选结果提供独立的折叠状态。这里与渲染层读取同一份选择。
    const folded = (section: SessionSection) => !!input.sectionFolded?.(section);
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
        const archivedOpen = input.archivedOpen;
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
                const expanded = workspaceGroupExpanded(group.key, group, groupEnv);
                const collapsed = collapsible && !expanded;
                push({kind: 'groupHead', key: group.key, collapsed, current: group.current});
                if (collapsed) continue;
            }
            const subgroups = buildWorkspaceSubgroups(group.sessions);
            const showSubHeaders = subgroups.length > 1;
            if (showSubHeaders) {
                for (const sub of subgroups) {
                    const pageKey = subgroupPageKey(archived, group.key, sub.name);
                    const folded = input.subgroupFoldedOf(pageKey);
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
        const topIndex = new Map(bucketList.map((session, index) => [session.id, index]));
        // 过滤时分页失效（命中集本来就小，再藏一批反而像丢结果）。
        let visibleTop = input.filterText
            ? bucketList.length
            : Math.min(Number(input.pageCountOf(pageKey)) || AI_SESSION_GROUP_PAGE, bucketList.length);
        if (input.currentId) {
            const activeIndex = topIndex.get(input.currentId);
            if (activeIndex != null && activeIndex >= visibleTop) visibleTop = Math.min(bucketList.length, activeIndex + 1);
        }
        let shownTop = 0;
        for (const session of bucketList) {
            if (shownTop >= visibleTop) break;
            push(itemNode(session));
            shownTop += 1;
        }
        if (visibleTop < bucketList.length) push({kind: 'pageMore', pageKey});
    }
}

/** 会话条目点击归属（事件委托的判定，纯函数可测）。 */
export type ListClickTarget = 'stop' | 'sched' | 'tag' | 'more' | 'item' | 'none';

export function resolveListClickTarget(closest: (selector: string) => Element | null | undefined): ListClickTarget {
    // 顺序即优先级：条目内的按钮先于「点整条切会话」判定。
    if (closest('.ai-session-stop')) return 'stop';
    if (closest('.ai-session-badge.sched')) return 'sched';
    if (closest('.ai-session-tag-badge')) return 'tag';
    if (closest('.ai-session-more')) return 'more';
    if (closest('.ai-session-item')) return 'item';
    return 'none';
}
