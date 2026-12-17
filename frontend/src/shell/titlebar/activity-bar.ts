// shell/titlebar/activity-bar.ts：活动栏普通按钮接线（侧栏 / 底部面板 / 便签 / 编辑区折叠 /
// 应用页面 / 设置 / 关于），外加「更多」弹层的条目组装与 AI 会话状态点。
// 运行 / 运行配置 / 「更多」三个按钮的**点击绑定**仍归组合根。
// 与 window-controls.ts 同属窗口 chrome 的按钮装配，故同放 titlebar/。
import {appPageGroups} from '../../core/app-pages.ts';
import {ACTIVITY_BAR_DEFAULTS, activityBarAcceptsSep, normalizeActivityBarOrder, type ActivityBarGroupKind} from '../../core/ui/activity-bar-order.ts';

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

/**
 * 给分区内的分隔线编号（`data-sep-index`）。
 * 拖拽内核靠 id 区分项，而分隔线的「id」只能是序号：同一分区可能有多条线（每组末尾一条），
 * 编号必须在每次重排后刷新，否则落点会串到别的线上。
 */
function indexSeps(group: HTMLElement): void {
    let index = 0;
    for (const sep of group.querySelectorAll(':scope > .ab-sep')) {
        if (sep instanceof HTMLElement) sep.dataset.sepIndex = String(index++);
    }
}

/**
 * 按保存的顺序重排一个分区。
 * 顺序里含 SEP 哨兵：每个 SEP 一个分隔线元素（复用已有的，不够就新建、多余的移除）。
 * 隐藏按钮（.hidden）也照常参与 DOM 顺序（它们只是看不见，位置由顺序决定）。
 */
function applyGroupOrder(group: HTMLElement, kind: ActivityBarGroupKind, order: unknown): void {
    const wanted = normalizeActivityBarOrder(kind, order);
    // 顺序一致就不动 DOM（applySettings 每次设置变更都会调到这里）；分隔线编号仍要刷新
    const current = readGroupOrder(group);
    if (current.length === wanted.length && current.every((token, index) => token === wanted[index])) {
        indexSeps(group);
        return;
    }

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
    indexSeps(group);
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
        // 分隔线也是「落点项」（不是拖动项）：把它拖到线下方才算进入下一组。
        // 底部区没有分隔线，选择器里不必带。
        const sepSelector = activityBarAcceptsSep(kind)
            ? ', .ab-group.ab-' + kind + ' > .ab-sep'
            : '';
        createDragReorder({
            // 容器用整条活动栏：指针拖到底部分隔线以下（含 ab-spacer 空白区）时
            // 分区本身收不到 dragover / drop，永远越不过那条线。
            container: deps.root,
            // 但占位框与按钮仍然插在分区里（项所在父节点）
            itemParent: group,
            // 隐藏按钮（ab-maven / ab-debug）不参与：display:none 的项 rect 全 0，会把落点判定带偏
            itemSelector: '.ab-group.ab-' + kind + ' > .ab-btn:not(.hidden)' + sepSelector,
            // 活动栏按钮用元素 id 属性（ab-files 等），不是 dataset 里的 *-id；内核缺省只读 dataset。
            // 分隔线没有 id，用序号区分（同一分区可能有多条线）。
            idOf: (el: HTMLElement) => (el.classList.contains('ab-sep')
                ? AB_SEP + ':' + (el.dataset.sepIndex || '0')
                : (el.id || '')),
            canDrag: (el: HTMLElement) => !el.classList.contains('ab-sep'),
            axis: 'y',
            mode: 'slot',
            keyboard: {
                labelOf: (id: string) => {
                    if (id.startsWith(AB_SEP + ':')) return '分隔线';
                    const btn = deps.root.querySelector('.ab-btn#' + CSS.escape(id));
                    if (btn instanceof HTMLElement) {
                        const label = btn.getAttribute('aria-label') || btn.dataset.tip || btn.getAttribute('title') || '';
                        if (label.trim()) return label.trim();
                    }
                    return id;
                },
            },
            pointer: true,
            pointerPreview: true,
            settle: true,
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                // 内核只移动占位框，按钮本身没动：这里按落点真正搬一次节点，
                // 微任务里做——内核的 cleanup（移除占位框）先跑完，读到的 DOM 顺序才是干净的。
                queueMicrotask(() => {
                    const src = group.querySelector(':scope > .ab-btn#' + CSS.escape(draggedId));
                    const dst = targetId.startsWith(AB_SEP + ':')
                        ? group.querySelector(':scope > .ab-sep[data-sep-index="' +
                            CSS.escape(targetId.slice(AB_SEP.length + 1)) + '"]')
                        : group.querySelector(':scope > .ab-btn#' + CSS.escape(targetId));
                    if (src && dst && src !== dst) {
                        // 落在分隔线之后 = 进入下一组（归一化会在新段末尾再补一条线）
                        group.insertBefore(src, before ? dst : dst.nextSibling);
                    }
                    deps.onOrderChange(kind, readGroupOrder(group));
                });
            },
        });
    }
}

/** 活动栏「更多」弹层取的分组（shell/titlebar/menu-items.ts 的 createMenuItems().viewMoreSections）。 */
export type MoreMenuViewSections = {
    /** 顶层直接展开的快捷项：快速切换… / 书签总览。 */
    quick: any[];
    /** 「面板 ▸」子菜单（含分隔线）。 */
    panels: any[];
    /** 「编辑器 ▸」子菜单（含分隔线）。 */
    editor: any[];
    /** 「窗口 ▸」子菜单。 */
    window: any[];
    /** 顶层平铺的 AI 项：AI 助手面板 / 指向网页元素…（不含 AI 面板显示方式）。 */
    ai: any[];
};

/**
 * 「更多」弹层的条目（分层版）：视图与工具窗口的鼠标快捷入口。
 * 顶层 = 快速切换… / 书签总览 +「面板 / 编辑器 / 窗口」三个子菜单 + AI 两项 +「应用页面」子菜单。
 * 「视图模式」与「AI 面板显示方式」不在这里（主菜单「视图」/ 快速切换里仍有）；
 * 应用页面是内容区标签页，按 APP_PAGES 的分组列出，分组之间加分隔线。
 */
export function buildMoreMenuItems(deps: {
    /** 视图菜单分组（shell/titlebar/menu-items.ts 的 viewMoreSections()）。 */
    viewSections: () => MoreMenuViewSections;
    /** 当前设置：条件可见页按它的 visibleWhen 过滤。 */
    settings: Record<string, any> | undefined;
    openAppPageTab: (pageId: string) => void;
}): any[] {
    const sections = deps.viewSections();
    return [
        ...sections.quick,
        {sep: true},
        {label: '面板', submenu: sections.panels},
        {label: '编辑器', submenu: sections.editor},
        {label: '窗口', submenu: sections.window},
        {sep: true},
        ...sections.ai,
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
