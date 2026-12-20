// git-list-model.ts：Git 提交面板的扁平行模型与虚拟滚动窗口计算（纯函数，无 DOM）。
//
// 大量变更 / 未跟踪文件时，逐文件建 DOM 行会把主线程卡死：这里把分组、折叠、勾选状态
// 折成固定行高的扁平列表，由 terminal-ui 只渲染视口附近的行（事件委托 + 数据层勾选）。

/** 普通行高度（px），CSS 里 .git-group / .git-file-row / .git-truncate-note 必须一致。 */
export const GIT_ROW_HEIGHT = 22;
/** 组头前的留白行高度（px），CSS 里 .git-gap 必须一致。
 *  虚拟列表的行是紧贴排列的，组头不加留白就会顶在上一个文件行下面；不能用 margin 补，
 *  那会让行盒高度与这里算出的总高对不上、滚动条长度漂移。
 *  2026-12-20：10 → 4，留白叠加行内上下padding后观感相隔过远。 */
export const GIT_GROUP_GAP_HEIGHT = 4;
/** 视口上下各多渲染几行，滚动时不露白。 */
export const GIT_OVERSCAN_ROWS = 8;

export type GitPanelFileRow = {kind: 'file'; path: string; state: string; checked: boolean};
export type GitPanelGroupRow = {
    kind: 'group';
    key: string;
    title: string;
    count: number;
    collapsed: boolean;
    allChecked: boolean;
    someChecked: boolean;
};
export type GitPanelNoticeRow = {kind: 'notice'; text: string};
/** 组头前的留白行（只占高度，不渲染内容）。 */
export type GitPanelGapRow = {kind: 'gap'};
export type GitPanelRow = GitPanelGroupRow | GitPanelFileRow | GitPanelNoticeRow | GitPanelGapRow;

export type GitPanelBuildInput = {
    changes: ReadonlyArray<{path: string; state: string}>;
    untracked: ReadonlyArray<string>;
    changesTotal?: number;
    untrackedTotal?: number;
    truncated?: boolean;
    collapsed?: {changes?: boolean; untracked?: boolean};
    unchecked?: ReadonlySet<string>;
};

/** 把缓存里的变更拆成 changes / untracked 两组（顺序与 map 插入顺序一致）。 */
export function splitGitChanges(map: ReadonlyMap<string, string>): {
    changes: Array<{path: string; state: string}>;
    untracked: string[];
} {
    const changes: Array<{path: string; state: string}> = [];
    const untracked: string[] = [];
    for (const [path, state] of map) {
        if (state === 'ignored') continue;
        if (state === 'untracked') untracked.push(path);
        else changes.push({path, state});
    }
    return {changes, untracked};
}

/**
 * 构建扁平行模型：组头（可折叠）+ 组内文件行（折叠时省略）+ 截断提示行。
 * 组头勾选态由数据层 unchecked 集合算出，不再扫 DOM。
 */
export function buildGitPanelRows(input: GitPanelBuildInput): GitPanelRow[] {
    const unchecked = input.unchecked || new Set<string>();
    const collapsed = input.collapsed || {};
    const changes = input.changes || [];
    const untracked = input.untracked || [];
    const rows: GitPanelRow[] = [];
    const pushGroup = (key: 'changes' | 'untracked', title: string, paths: ReadonlyArray<string>, stateOf?: (path: string) => string): void => {
        if (!paths.length) return;
        let checkedCount = 0;
        for (const p of paths) if (!unchecked.has(p)) checkedCount++;
        const isCollapsed = !!collapsed[key];
        // 组头与上一行之间留一行空白（第一组上面是工具栏，自带间距，不再加）
        if (rows.length) rows.push({kind: 'gap'});
        rows.push({
            kind: 'group',
            key,
            title,
            count: paths.length,
            collapsed: isCollapsed,
            allChecked: checkedCount > 0 && checkedCount === paths.length,
            someChecked: checkedCount > 0 && checkedCount < paths.length,
        });
        if (isCollapsed) return;
        for (const p of paths) {
            rows.push({
                kind: 'file',
                path: p,
                state: stateOf ? stateOf(p) : 'untracked',
                checked: !unchecked.has(p),
            });
        }
    };
    const changesTotal = typeof input.changesTotal === 'number' ? input.changesTotal : changes.length;
    const untrackedTotal = typeof input.untrackedTotal === 'number' ? input.untrackedTotal : untracked.length;
    const stateByPath = new Map<string, string>();
    for (const item of changes) stateByPath.set(item.path, item.state);
    pushGroup('changes', '更改（' + changesTotal + ' 个文件）', changes.map((c) => c.path), (p) => stateByPath.get(p) || 'modified');
    pushGroup('untracked', '未进行版本管理的文件（' + untrackedTotal + ' 个文件）', untracked);
    if (input.truncated) {
        const shown = changes.length + untracked.length;
        const total = changesTotal + untrackedTotal;
        rows.push({
            kind: 'notice',
            text: '列表过大：已显示 ' + shown + ' / ' + total + ' 个文件（已截断）',
        });
    }
    return rows;
}

export type GitListWindow = {start: number; end: number; topPad: number; bottomPad: number; totalHeight: number};

/** 单行高度：留白行更高一点，其余行统一 GIT_ROW_HEIGHT（CSS 必须一致）。 */
export function gitRowHeight(row: GitPanelRow): number {
    return row.kind === 'gap' ? GIT_GROUP_GAP_HEIGHT : GIT_ROW_HEIGHT;
}

/** 给定滚动位置与视口高度，算出需要渲染的行区间以及上下占位高度。
 *  行高不再统一（组头前有留白行），按前缀和定位，避免滚动条长度与实际内容对不上。 */
export function gitListWindow(
    scrollTop: number,
    viewportHeight: number,
    rows: ReadonlyArray<GitPanelRow>,
    overscan: number = GIT_OVERSCAN_ROWS,
): GitListWindow {
    const rowCount = rows.length;
    if (rowCount <= 0) return {start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0};
    const offsets: number[] = new Array(rowCount + 1);
    offsets[0] = 0;
    for (let i = 0; i < rowCount; i++) offsets[i + 1] = offsets[i] + gitRowHeight(rows[i]);
    const totalHeight = offsets[rowCount];
    const top = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - 1)));
    // 二分找第一行「底部越过 top」的行
    let lo = 0;
    let hi = rowCount - 1;
    let firstVisible = rowCount - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid + 1] > top) {
            firstVisible = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    const start = Math.max(0, firstVisible - overscan);
    const bottomLimit = top + Math.max(0, viewportHeight);
    let last = firstVisible + 1;
    while (last < rowCount && offsets[last] < bottomLimit) last++;
    const end = Math.min(rowCount, last + overscan);
    return {
        start,
        end,
        topPad: offsets[start],
        bottomPad: totalHeight - offsets[end],
        totalHeight,
    };
}
