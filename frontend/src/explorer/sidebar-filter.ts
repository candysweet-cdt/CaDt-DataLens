// explorer/sidebar-filter.ts：侧栏文件树过滤框（显隐 / 聚焦 / 150ms 防抖 / Escape 清空）。
//
// 为什么在 explorer 域：过滤词只作用于文件树，显隐与 aria 状态也只服务这一处入口；
// 放在域里之后，组合根只剩下「把元素与当前树读取器接进来」。
//
// 读取当前树一律在**调用时**经 getTree() 现取：文件树实例归 WorkspaceService 所有，
// 工作区切换会重建实例，缓存快照会让过滤打到旧树上（表现为「输入没反应」）。
import type {ExplorerFilterTarget} from '../types/explorer-handle.d';

export type SidebarFilterDeps = {
    /** 过滤行（含 hidden 类表示收起）。 */
    row: HTMLElement | null;
    /** 过滤输入框。 */
    input: HTMLInputElement | null;
    /** 侧栏标题栏的过滤按钮（active 类 + aria-pressed）。 */
    button: HTMLElement | null;
    /** 当前文件树；未初始化时返回 null（启动早期合法）。 */
    getTree(): ExplorerFilterTarget | null;
    /** 输入防抖毫秒数；默认 150（与拆分前一致）。 */
    debounceMs?: number;
};

export type SidebarFilterUi = {
    /** 切换显隐；不传 force 时按当前 hidden 状态取反。 */
    toggle(force?: boolean): void;
    /** 注册 input / keydown；调用点保持拆分前的位置（bind 与树模式之后）。 */
    install(): void;
};

/** 默认防抖：输入停下来 150ms 才重画，避免每个字符都遍历一遍树。 */
const DEFAULT_DEBOUNCE_MS = 150;

export function createSidebarFilter(deps: SidebarFilterDeps): SidebarFilterUi {
    const {row, input, button, getTree, debounceMs = DEFAULT_DEBOUNCE_MS} = deps;
    let debounceTimer: ReturnType<typeof setTimeout> | 0 = 0;

    function toggle(force?: boolean): void {
        if (!row || !input) return;
        const show = typeof force === 'boolean' ? force : row.classList.contains('hidden');
        row.classList.toggle('hidden', !show);
        if (button) {
            button.classList.toggle('active', show);
            button.setAttribute('aria-pressed', String(show));
        }
        if (show) {
            input.focus();
            input.select();
            return;
        }
        // 收起即清空：输入框与树都不留残留过滤词（树未初始化时不动输入框，保持原行为）。
        const tree = getTree();
        if (tree) {
            input.value = '';
            tree.setFilter('');
        }
    }

    function install(): void {
        if (!input) return;
        input.addEventListener('input', () => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                const tree = getTree();
                if (tree) tree.setFilter(input.value);
            }, debounceMs);
        });
        input.addEventListener('keydown', (event: any) => {
            if (event.key !== 'Escape') return;
            // 局部 Escape：先停传播，避免被全局 Escape（关面板 / 关对话框）再吃一次。
            event.stopPropagation();
            toggle(false);
        });
    }

    return {toggle, install};
}
