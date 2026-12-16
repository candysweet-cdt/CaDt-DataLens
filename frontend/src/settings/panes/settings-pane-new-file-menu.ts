// 设置 → 菜单管理：资源管理器右键「新建」子菜单的显隐 / 排序。
// 配置本体只有 settings.newFileMenu 一份（localStorage 随 applySettings 落盘）；
// 本模块只渲染与调用 new-file-menu.ts 的纯函数，不另存状态。
//
// 顶部一个菜单选择器（当前只有「新建文件」一个预定义菜单）+ 恢复默认；
// 下方按层级渲染：一级条目（order）+「更多」子菜单（moreOrder，可折叠）。
// 拖动排序区域感知：拖到哪个区域就加入哪个区域（一级 / 更多）。
//
// 控件一律经 core/form-controls.ts 工厂创建（表单硬规范），权限判定不在这里——
// readOnlyMode 由 explorer-ops 合成菜单时兜底，配置改了也绕不过去。

import {createSelect, createSwitch} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';
import {
    defaultNewFileMenu, normalizeNewFileMenu, reorderMenuItem,
    resolveNewFileMenu, setMenuItemHidden,
} from '../../explorer/new-file-menu.ts';

type NewFileMenuDeps = {
    settings: Record<string, any>;
    applySettings: () => void;
    flash: (msg: string, error?: boolean) => void;
};

// 预定义菜单注册表：新增菜单在这里加一项（id + 标题）。
// 当前只有「新建文件」；未来扩到其它右键菜单时在此登记。
const MENUS = [{id: 'new-file', label: '新建文件'}];

export function createSettingsPaneNewFileMenu(deps: NewFileMenuDeps) {

let currentMenuId = MENUS[0].id;
// 拖动排序：内核起拖时快照行几何，让位用 transform；每次重绘（行 DOM 全换）重建实例。
let paneReorder: ReturnType<typeof createDragReorder> | null = null;
// 「更多」子菜单折叠态：纯视图状态，不进配置。
let moreCollapsed = false;

function currentConfig() {
    return normalizeNewFileMenu(deps.settings && deps.settings.newFileMenu);
}

function save(next: any, message: any) {
    deps.settings.newFileMenu = next;
    if (typeof deps.applySettings === 'function') deps.applySettings();
    if (message && typeof deps.flash === 'function') deps.flash(message);
    renderNewFileMenuPane();
}

function span(className: any, text: any) {
    const el = document.createElement('span');
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
}

function btn(label: any, className?: any, onClick?: any) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className || 'dlg-btn';
    el.textContent = label;
    if (typeof onClick === 'function') el.addEventListener('click', onClick);
    return el;
}

// 一级条目行：结构项（文件…/临时文件/目录…）+ 一级文件类型。
function buildTopRow(entry: any, config: any) {
    const line = document.createElement('div');
    line.className = 'set-row nfm-row';
    line.dataset.nfmId = entry.id;

    const handle = document.createElement('span');
    handle.className = 'nfm-drag';
    handle.dataset.tip = '拖动排序：调整菜单条目顺序';
    handle.setAttribute('aria-label', '拖动排序');
    handle.innerHTML = iconSvg('grip', 12);

    const main = document.createElement('div');
    main.className = 'set-main';
    main.appendChild(span('set-title', entry.label));
    const note = entry.kind === 'special' ? '结构项' : (entry.name || '');
    main.appendChild(span('set-desc', note));

    const control = document.createElement('div');
    control.className = 'set-control';
    const toggle = createSwitch({
        checked: !config.hidden.includes(entry.id),
        title: config.hidden.includes(entry.id) ? '在菜单中显示' : '在菜单中隐藏',
        onChange: () => {
            const next = setMenuItemHidden(currentConfig(), entry.id, !toggle.control.checked);
            save(next, (toggle.control.checked ? '已显示：' : '已隐藏：') + entry.label);
        },
    });
    control.appendChild(toggle.element);
    line.append(handle, main, control);
    return line;
}

// 「更多」子菜单条目行：缩进 + 显隐开关，可拖动排序。
function buildMoreRow(entry: any, config: any) {
    const line = document.createElement('div');
    line.className = 'set-row nfm-row nfm-more-row';
    line.dataset.nfmId = entry.id;

    const handle = document.createElement('span');
    handle.className = 'nfm-drag';
    handle.dataset.tip = '拖动排序：调整「更多」条目顺序，或拖到一级';
    handle.setAttribute('aria-label', '拖动排序');
    handle.innerHTML = iconSvg('grip', 12);

    const main = document.createElement('div');
    main.className = 'set-main';
    main.appendChild(span('set-title', entry.label));
    main.appendChild(span('set-desc', entry.name || ''));

    const control = document.createElement('div');
    control.className = 'set-control';
    const toggle = createSwitch({
        checked: !config.hidden.includes(entry.id),
        title: config.hidden.includes(entry.id) ? '在菜单中显示' : '在菜单中隐藏',
        onChange: () => {
            const next = setMenuItemHidden(currentConfig(), entry.id, !toggle.control.checked);
            save(next, (toggle.control.checked ? '已显示：' : '已隐藏：') + entry.label);
        },
    });
    control.appendChild(toggle.element);
    line.append(handle, main, control);
    return line;
}

// 「更多」子菜单整块：标题行（折叠箭头 + 整组显隐）+ 子条目列表。
function buildMoreSection(config: any) {
    const {more} = resolveNewFileMenu(config);
    const section = document.createElement('div');
    section.className = 'nfm-more-section';

    // 标题行：折叠箭头 + 「更多」标签 + 整组显隐开关
    const head = document.createElement('div');
    head.className = 'set-row nfm-more-head';
    const chev = document.createElement('button');
    chev.type = 'button';
    chev.className = 'nfm-chev' + (moreCollapsed ? ' collapsed' : '');
    chev.dataset.tip = moreCollapsed ? '展开「更多」子菜单' : '折叠「更多」子菜单';
    chev.setAttribute('aria-label', chev.dataset.tip);
    chev.innerHTML = iconSvg('chevron-down', 12);
    chev.addEventListener('click', () => {
        moreCollapsed = !moreCollapsed;
        renderNewFileMenuPane();
    });

    const main = document.createElement('div');
    main.className = 'set-main';
    main.appendChild(span('set-title', '更多'));
    const visibleCount = more.length;
    main.appendChild(span('set-desc', visibleCount ? visibleCount + ' 项' : '空'));

    const control = document.createElement('div');
    control.className = 'set-control';
    // 整组显隐：开关状态 = 是否有任一「更多」条目可见
    const anyVisible = more.some((entry: any) => !config.hidden.includes(entry.id));
    const groupToggle = createSwitch({
        checked: anyVisible,
        title: anyVisible ? '隐藏整个「更多」子菜单' : '显示整个「更多」子菜单',
        onChange: () => {
            const next = normalizeNewFileMenu(currentConfig());
            const wantHidden = !groupToggle.control.checked;
            for (const entry of more) {
                if (wantHidden) {
                    next.hidden = [...new Set([...next.hidden, entry.id])];
                } else {
                    next.hidden = next.hidden.filter((id: any) => id !== entry.id);
                }
            }
            save(next, wantHidden ? '已隐藏「更多」子菜单' : '已显示「更多」子菜单');
        },
    });
    control.appendChild(groupToggle.element);
    head.append(chev, main, control);
    section.appendChild(head);

    // 子条目列表（折叠时不销毁 DOM，只隐藏，保住拖动状态与焦点）
    const list = document.createElement('div');
    list.className = 'nfm-more-list' + (moreCollapsed ? ' hidden' : '');
    for (const entry of more) list.appendChild(buildMoreRow(entry, config));
    section.appendChild(list);

    return section;
}

// 挂载拖动排序：外层 block 一个内核，itemSelector 命中一级行与「更多」行；
// 落点在哪个区域就加入哪个区域（reorderMenuItem 区域感知）。
function mountReorder(card: HTMLElement) {
    if (paneReorder) { paneReorder.destroy(); paneReorder = null; }
    paneReorder = createDragReorder({
        container: card,
        itemSelector: '.nfm-row[data-nfm-id]',
        handleSelector: '.nfm-drag',
        axis: 'y',
        mode: 'slot',
        keyboard: {
            labelOf: (id: string) => {
                const title = card.querySelector('.nfm-row[data-nfm-id="' + CSS.escape(id) + '"] .set-title');
                return ((title && title.textContent) || '').trim() || '菜单项';
            },
        },
        pointer: true,
        pointerPreview: true,
        onDrop: (draggedId: string, targetId: string, before: boolean) => {
            const next = reorderMenuItem(currentConfig(), draggedId, targetId, !before);
            // 内核先收尾再重绘：save 会整页重建行 DOM（含销毁本实例）
            queueMicrotask(() => save(next, '已调整顺序'));
        },
    });
}

function renderNewFileMenuPane() {
    const root = document.getElementById('new-file-menu-settings');
    if (!root) return;
    // 重绘会换掉全部行 DOM：先销毁旧内核，末尾按新列表重建
    if (paneReorder) {
        paneReorder.destroy();
        paneReorder = null;
    }
    root.textContent = '';
    const config = currentConfig();

    root.appendChild(span('set-group-title', '右键菜单'));

    // 顶部：菜单选择器 + 恢复默认
    const bar = document.createElement('div');
    bar.className = 'nfm-bar';
    const menuSelect = createSelect({
        options: MENUS.map((m) => ({value: m.id, label: m.label, selected: m.id === currentMenuId})),
        onChange: () => {
            currentMenuId = menuSelect.control.value;
            renderNewFileMenuPane();
        },
    });
    menuSelect.element.style.flex = '1';
    const reset = btn('恢复默认', 'dlg-btn', () => {
        if (reset.dataset.confirm !== '1') {
            reset.dataset.confirm = '1';
            reset.textContent = '确认恢复？';
            return;
        }
        save(defaultNewFileMenu(), '新建菜单已恢复默认');
    });
    reset.dataset.tip = '把当前选中的菜单恢复到默认配置';
    bar.append(menuSelect.element, reset);
    root.appendChild(bar);

    // 层级渲染：一级条目 + 「更多」子菜单，整块一个容器（拖动排序的落区）
    const card = document.createElement('div');
    card.className = 'set-card nfm-list';
    const {top} = resolveNewFileMenu(config);
    for (const entry of top) card.appendChild(buildTopRow(entry, config));
    card.appendChild(buildMoreSection(config));
    root.appendChild(card);
    mountReorder(card);
}

return {renderNewFileMenuPane};
}
