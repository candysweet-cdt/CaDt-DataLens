// shell/titlebar/activity-bar.ts：活动栏普通按钮接线（侧栏 / 底部面板 / 便签 / 编辑区折叠 /
// 应用页面 / 设置 / 关于），外加「更多」弹层的条目组装与 AI 会话状态点。
// 运行 / 运行配置 / 「更多」三个按钮的**点击绑定**仍归组合根。
// 与 window-controls.ts 同属窗口 chrome 的按钮装配，故同放 titlebar/。
import {appPageGroups} from '../../core/app-pages.ts';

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
