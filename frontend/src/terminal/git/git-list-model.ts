// git-list-model.ts：Git 提交面板的扁平行模型与虚拟滚动窗口计算（纯函数，无 DOM）。
//
// 大量变更 / 未跟踪文件时，逐文件建 DOM 行会把主线程卡死：这里把分组、折叠、勾选状态
// 折成固定行高的扁平列表，由 terminal-ui 只渲染视口附近的行（事件委托 + 数据层勾选）。

/** 每行固定高度（px），CSS 里 .git-group / .git-file-row / .git-truncate-note 必须一致。 */
export const GIT_ROW_HEIGHT = 22;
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
export type GitPanelRow = GitPanelGroupRow | GitPanelFileRow | GitPanelNoticeRow;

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

/** 给定滚动位置与视口高度，算出需要渲染的行区间以及上下占位高度。 */
export function gitListWindow(
    scrollTop: number,
    viewportHeight: number,
    rowCount: number,
    rowHeight: number = GIT_ROW_HEIGHT,
    overscan: number = GIT_OVERSCAN_ROWS,
): GitListWindow {
    const totalHeight = Math.max(0, rowCount * rowHeight);
    if (rowCount <= 0) return {start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0};
    const top = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - 1)));
    const firstVisible = Math.floor(top / rowHeight);
    const visibleCount = Math.max(1, Math.ceil(Math.max(0, viewportHeight) / rowHeight));
    const start = Math.max(0, firstVisible - overscan);
    const end = Math.min(rowCount, firstVisible + visibleCount + overscan);
    return {
        start,
        end,
        topPad: start * rowHeight,
        bottomPad: Math.max(0, rowCount - end) * rowHeight,
        totalHeight,
    };
}
