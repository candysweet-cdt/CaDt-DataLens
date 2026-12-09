// shell/titlebar/activity-bar.ts：活动栏普通按钮接线（侧栏 / 底部面板 / 便签 / 编辑区折叠 /
// 应用页面 / 设置 / 关于），外加「更多」弹层的条目组装与 AI 会话状态点。
// 运行 / 运行配置 / 「更多」三个按钮的**点击绑定**仍归组合根。
// 与 window-controls.ts 同属窗口 chrome 的按钮装配，故同放 titlebar/。
import {appPageGroups} from '../../core/app-pages.ts';
import {ACTIVITY_BAR_DEFAULTS, normalizeActivityBarOrder, type ActivityBarGroupKind} from '../../core/ui/activity-bar-order.ts';

// 本地字面量而不是 import 那个常量：生产构建做了 code-split，rollup 把 core 里的
// `export const ACTIVITY_BAR_SEP = 'sep'` 内联到其它 chunk 后，本文件的引用点会留下
// 裸标识符 ACTIVITY_BAR_SEP → 启动即 ReferenceError（dist 构建实测）。值必须与
// core/ui/activity-bar-order.ts 保持一致。
const AB_SEP = 'sep';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';

/** 活动栏按钮元素。窗口形态不同时个别按钮可能缺失，一律按可选处理。 */
export type ActivityBarElements = {
    abFiles?: HTMLElement | null;
    abStructure?: HTMLElement | null;
    abGit?: HTMLElement | null;
    abChats?: HTMLElement | null;
    abDatabase?: HTMLElement | null;
    abMaven?: HTMLElement | null;
    abTerminal?: HTMLElement | null;
    abGitGraph?: HTMLElement | null;
    abDebug?: HTMLElement | null;
    abMemo?: HTMLElement | null;
    editorCollapseStrip?: HTMLElement | null;
    abAppPages?: HTMLElement | null;
    abSettings?: HTMLElement | null;
    abAbout?: HTMLElement | null;
};

/**
 * 点击时才取用的动作。宿主用箭头包一层（`toggleDockView: (view) => toggleDockView(view)`）
 * 即得到晚绑定语义：模块只持有动作对象，不在安装期拍快照。
 */
export type ActivityBarActions = {
    toggleSidebarView(view: string): void;
    toggleDockView(view: string): void;
    openMemoTab(): void;
    toggleEditorCollapsed(): void;
    toggleAppPagesPanel(): void;
    openSettings(pane: string): void;
};

export type ActivityBarDeps = {
    elements: ActivityBarElements;
    actions: ActivityBarActions;
};

// 行为一致的开关走映射表：按钮 → 目标视图。新增侧栏 / 底部面板入口只加一行。
const SIDEBAR_BUTTONS = [
    ['abFiles', 'files'],
    ['abStructure', 'structure'],
    ['abGit', 'git'],
    ['abChats', 'chats'],
    ['abDatabase', 'database'],
    ['abMaven', 'maven'],
] as const;

const DOCK_BUTTONS = [
    ['abTerminal', 'terminal'],
    ['abGitGraph', 'graph'],
    ['abDebug', 'debug'],
] as const;

/** 元素缺失（窗口形态不同）时静默跳过，不影响其余按钮。 */
function bindClick(element: HTMLElement | null | undefined, handler: () => void): void {
    if (element) element.addEventListener('click', handler);
}

export function installActivityBarBindings(deps: ActivityBarDeps): void {
    const {elements, actions} = deps;

    for (const [key, view] of SIDEBAR_BUTTONS) {
        bindClick(elements[key], () => actions.toggleSidebarView(view));
    }
    for (const [key, view] of DOCK_BUTTONS) {
        bindClick(elements[key], () => actions.toggleDockView(view));
    }

    // 一次性动作（开标签页 / 弹层 / 折叠）参数各不相同，用显式回调而不是把语义编码进字符串。
    bindClick(elements.abMemo, () => actions.openMemoTab());
    bindClick(elements.editorCollapseStrip, () => actions.toggleEditorCollapsed());
    bindClick(elements.abAppPages, () => actions.toggleAppPagesPanel());
    bindClick(elements.abSettings, () => actions.openSettings('general'));
    bindClick(elements.abAbout, () => actions.openSettings('about'));
}

// ===== 活动栏图标自定义顺序（拖拽排序 + 持久化） =====

/** 读出一组 DOM 顺序：分隔线记成 SEP 哨兵，按钮记成 id。 */
function readGroupOrder(group: HTMLElement): string[] {
    const out: string[] = [];
    for (const el of group.children) {
        if (el.classList.contains('ab-sep')) out.push(AB_SEP);
        else if (el.classList.contains('ab-btn') && (el as HTMLElement).id) out.push((el as HTMLElement).id);
    }
    return out;
}

function makeSepEl(): HTMLElement {
    const sep = document.createElement('div');
    sep.className = 'ab-sep';
    sep.setAttribute('aria-hidden', 'true');
    return sep;
}

/** 该按钮之后（同一分区内）还有没有别的按钮（分隔线不算）。 */
function hasButtonAfter(btn: Element): boolean {
    let node = btn.nextElementSibling;
    while (node) {
        if (node.classList.contains('ab-btn')) return true;
        node = node.nextElementSibling;
    }
    return false;
}

/**
 * 按保存的顺序重排一个分区。
 * 顺序里含 SEP 哨兵：每个 SEP 一个分隔线元素（复用已有的，不够就新建、多余的移除）。
 * 隐藏按钮（.hidden）也照常参与 DOM 顺序（它们只是看不见，位置由顺序决定）。
 */
function applyGroupOrder(group: HTMLElement, kind: ActivityBarGroupKind, order: unknown): void {
    const wanted = normalizeActivityBarOrder(kind, order);
    // 顺序一致就不动 DOM（applySettings 每次设置变更都会调到这里）
    const current = readGroupOrder(group);
    if (current.length === wanted.length && current.every((token, index) => token === wanted[index])) return;

    const buttons = new Map<string, HTMLElement>();
    for (const el of group.querySelectorAll(':scope > .ab-btn')) {
        if (el instanceof HTMLElement && el.id) buttons.set(el.id, el);
    }
    // 分隔线元素池：先全部摘下，按需复用；重建完剩下的移除（= 归并多余的线）
    const pool = [...group.querySelectorAll(':scope > .ab-sep')]
        .filter((el): el is HTMLElement => el instanceof HTMLElement);
    for (const sep of pool) sep.remove();
    const takeSep = () => pool.shift() || makeSepEl();

    for (const token of wanted) {
        if (token === AB_SEP) {
            group.appendChild(takeSep());
            continue;
        }
        const btn = buttons.get(token);
        if (btn) group.appendChild(btn);
    }
    for (const leftover of pool) leftover.remove();
}

/**
 * 把 settings 里的顺序应用到活动栏 DOM（启动时 + 设置变更 / 跨窗同步后都要调）。
 * 只排两个分区内部的图标，不跨区搬（底部区贴底，跨区会让 ab-spacer 语义含糊）。
 */
export function applyActivityBarOrder(root: HTMLElement | null | undefined, settings: Record<string, any> | undefined): void {
    if (!root) return;
    for (const kind of Object.keys(ACTIVITY_BAR_DEFAULTS) as ActivityBarGroupKind[]) {
        const group = root.querySelector('.ab-group.ab-' + kind);
        if (!(group instanceof HTMLElement)) continue;
        applyGroupOrder(group, kind, settings && settings[ORDER_KEYS[kind]]);
    }
}

/** 分区 → settings 键。 */
const ORDER_KEYS: Record<ActivityBarGroupKind, string> = {
    top: 'activityBarTop',
    bottom: 'activityBarBottom',
};

export type ActivityBarReorderDeps = {
    root: HTMLElement;
    /** 拖拽落定后的新顺序（含 SEP 哨兵；归一化与落盘交给宿主）。 */
    onOrderChange(kind: ActivityBarGroupKind, order: string[]): void;
};

/**
 * 活动栏图标拖动排序：两个分区各挂一个纵向内核（插入位占位框），drop 后按 DOM 顺序回报。
 * 整块按钮可拖（没有手柄）——活动栏按钮很窄，加手柄反而挤；普通点击不会触发 dragstart。
 */
export function installActivityBarReorder(deps: ActivityBarReorderDeps): void {
    for (const kind of Object.keys(ACTIVITY_BAR_DEFAULTS) as ActivityBarGroupKind[]) {
        const group = deps.root.querySelector('.ab-group.ab-' + kind);
        if (!(group instanceof HTMLElement)) continue;
        createDragReorder({
            container: group,
            // 隐藏按钮（ab-maven / ab-debug）不参与：display:none 的项 rect 全 0，会把落点判定带偏
            itemSelector: '.ab-btn:not(.hidden)',
            // 活动栏按钮用元素 id 属性（ab-files 等），不是 dataset 里的 *-id；内核缺省只读 dataset
            idOf: (el: HTMLElement) => el.id || '',
            axis: 'y',
            mode: 'slot',
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                // 内核只移动占位框，按钮本身没动：这里按落点真正搬一次节点，
                // 微任务里做——内核的 cleanup（移除占位框）先跑完，读到的 DOM 顺序才是干净的。
                queueMicrotask(() => {
                    const src = group.querySelector(':scope > .ab-btn#' + CSS.escape(draggedId));
                    const dst = group.querySelector(':scope > .ab-btn#' + CSS.escape(targetId));
                    if (src && dst && src !== dst) {
                        const seps = [...group.querySelectorAll(':scope > .ab-sep')];
                        const tailSep = seps.length ? seps[seps.length - 1] : null;
                        if (!before && tailSep && !hasButtonAfter(dst)) {
                            // 落在最后一个图标之后 = 拖进底部新组：越过末尾分隔线插到它下面，
                            // 归一化会在新段末尾再补一条线（用户规则：拖到底线下面就在底下再生一条）
                            group.insertBefore(src, tailSep.nextSibling);
                        } else {
                            group.insertBefore(src, before ? dst : dst.nextSibling);
                        }
                    }
                    deps.onOrderChange(kind, readGroupOrder(group));
                });
            },
        });
    }
}

/**
 * 「更多」弹层的条目：视图菜单 + 应用页面子菜单（给鼠标党的直达入口；菜单「工具」与命令面板另有入口）。
 * 应用页面是内容区标签页，按 APP_PAGES 的分组列出，分组之间加分隔线。
 */
export function buildMoreMenuItems(deps: {
    /** 视图菜单的条目树（shell/titlebar/menu-items.ts 的 menuItems('view')）。 */
    viewMenuItems: () => any[];
    /** 当前设置：条件可见页按它的 visibleWhen 过滤。 */
    settings: Record<string, any> | undefined;
    openAppPageTab: (pageId: string) => void;
}): any[] {
    return [
        ...deps.viewMenuItems(),
        {sep: true},
        {
            label: '应用页面',
            icon: 'list',
            submenu: appPageGroups(deps.settings).flatMap((group, index) => [
                ...(index ? [{sep: true}] : []),
                ...group.pages.map((page) => ({
                    label: page.label,
                    icon: page.icon,
                    action: () => deps.openAppPageTab(page.id),
                })),
            ]),
        },
    ];
}

/**
 * 活动栏「AI 会话」图标的状态点：由会话列表域算好后推送（error > pending > done），
 * 这里只把 kind 映射成按钮上的颜色 class，与 Git 图标的 .ab-dot 同一视觉语言。
 */
export function applySessionBadge(button: HTMLElement | null | undefined, kind: unknown): void {
    if (!button) return;
    button.classList.remove('dot-error', 'dot-pending', 'dot-done');
    if (kind === 'error' || kind === 'pending' || kind === 'done') button.classList.add('dot-' + kind);
}
