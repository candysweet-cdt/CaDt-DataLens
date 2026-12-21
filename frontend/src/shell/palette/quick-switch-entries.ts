// shell/quick-switch-entries.ts：quick-switch「窗口 / 临时草稿」两层的数据源（main.js 拆分 MB11）。
// 缓存状态（windowSwitchRows / scratchSwitchRows）随函数整包搬入；宿主能力经 deps 延迟求值。
import {listScratchDrafts} from '../../core/scratch.ts';

type AnyFn = (...args: any[]) => any;
type QuickSwitchDeps = {
    backend: any;
    currentRoot: AnyFn;
    baseNameOf: AnyFn;
    isScratchPath: AnyFn;
    openPath: AnyFn;
};

export function createQuickSwitchEntries(deps: QuickSwitchDeps) {
    // 窗口切换器缓存：打开该层时刷新一轮。列表来自 Go 的窗口注册表。
    let windowSwitchRows: any[] = [];
    const WINDOW_MODE_LABELS: Record<string, string> = {main: '主窗口', float: 'AI 浮窗', debug: '调试控制台', terminal: '终端', memo: '便签', monitor: '会话监控', diff: '文件对比', light: '轻量查看', preview: '实时预览'};

    async function refreshWindowSwitchEntries() {
        if (!deps.backend.WindowList) {
            windowSwitchRows = [];
            return;
        }
        try {
            const rows = await deps.backend.WindowList();
            windowSwitchRows = (rows || []).filter((w: any) => w && w.name);
        } catch (e) {
            windowSwitchRows = []; // 尽力而为路径：失败沿用空列表
        }
    }
    function windowSwitchEntries() {
        if (!windowSwitchRows.length) return [{label: '（没有其他窗口）', disabled: true}];
        return windowSwitchRows.map((w) => ({
            label: (WINDOW_MODE_LABELS[w.mode] || '窗口') +
                (w.workspace ? ' · ' + deps.baseNameOf(w.workspace) : '') +
                (w.self ? '（当前）' : ''),
            checked: !!w.self,
            action: () => {
                if (w.self) return;
                if (deps.backend.WindowFocusByName) deps.backend.WindowFocusByName(w.name);
            },
        }));
    }

    // 临时草稿架缓存：进层时重读一遍，按 mtime 倒序。
    let scratchSwitchRows: any[] = [];
    async function refreshScratchEntries() {
        scratchSwitchRows = await listScratchDrafts(
            {readDir: (path: string, limit: number) => deps.backend.ReadDir(path, limit)}, deps.currentRoot(), 200, deps.backend);
        return scratchSwitchRows;
    }
    function scratchMtimeText(ms: any) {
        const n = Number(ms) || 0;
        if (!n) return '';
        try {
            return new Date(n).toLocaleString('zh-CN', {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
            });
        } catch (e) {
            return '';
        }
    }
    function scratchSwitchEntries() {
        if (!deps.currentRoot()) return [{label: '（未打开工作区）', disabled: true}];
        const rows = scratchSwitchRows.filter((row) => deps.isScratchPath(deps.currentRoot(), row.path));
        if (!rows.length) return [{label: '（还没有临时文件）', disabled: true}];
        return rows.map((row) => ({
            label: row.name,
            value: scratchMtimeText(row.mtime),
            action: () => deps.openPath(row.path),
        }));
    }

    return {refreshWindowSwitchEntries, windowSwitchEntries, refreshScratchEntries, scratchMtimeText, scratchSwitchEntries};
}
