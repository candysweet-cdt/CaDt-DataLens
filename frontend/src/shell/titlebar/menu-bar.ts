// menu-bar.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// IDEA 新 UI 式主菜单：平时隐藏，点三横把工具栏左侧换成横排菜单条；Alt+字母直接唤出对应菜单
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。

import {iconSvg, renderMenuIcon} from '../../core/icons.ts';
import {resolveDefaultSub} from '../../core/ui/contextmenu.ts';
import {createButton} from '../../core/ui/public.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {displayAccel} from '../../core/platform/accel.ts';

// Ace 编辑器实例的最小面（仅格式化整段替换用到）。
type MenuBarAceLike = {
    selectAll: () => void;
    getSelectionRange: () => unknown;
    session: {replace: (range: unknown, text: string) => unknown};
    selection: {moveTo: (row: number, column: number) => void};
    clearSelection: () => void;
};
// 编辑器门面的最小面（editor-groups 的 editor 门面）。
type MenuBarEditorLike = {
    getText: () => string;
    setText: (text: string) => void;
    aceEditor?: MenuBarAceLike;
};
// 当前格式引擎的最小面（formats.js 门面）。
type MenuBarFormat = {
    id: string;
    name: string;
    rawOnly?: boolean;
    parse: (text: string) => unknown;
    stringify: (value: unknown) => string;
};
// 活动文档的最小面（格式化与表格撤销栈）。
type MenuBarDocLike = {
    path?: string;
    large?: boolean;
    binary?: boolean;
    loading?: boolean;
    format?: MenuBarFormat | null;
    pane?: ParentNode; // 文档所在面板（点编辑器按钮用；缺省回落 els.tabsHost）
    tableUndo?: Array<{full: boolean, before: string, after: string}>;
    tableRedo?: Array<{full: boolean, before: string, after: string}>;
};
// 主菜单条的依赖面（main.js 传 getter 活引用；不在创建期解构）。
type MenuBarDeps = {
    /** 菜单项清单（shell/menu-items.ts 的 createMenuItems 实例）。 */
    menuItems: (kind: string) => any[];
    /** 子菜单用的右键菜单实例（core/contextmenu.ts）；未初始化时为空。 */
    ctxMenu: () => any;
    /** 子菜单预测锥：斜向走向子菜单时不立即收起。 */
    inSubmenuCone: (x: number, y: number, anchor: DOMRect, menu: DOMRect) => boolean;
    pointInRect: (x: number, y: number, rect: DOMRect) => boolean;
    /** 预测锥内延迟收起的毫秒数。 */
    submenuConeDelay: number;
    els: {tabsHost: HTMLElement};
    editor?: MenuBarEditorLike | null;
    file?: MenuBarDocLike | null;
    settings: {readOnlyMode?: boolean};
    flushCsvCellEditor: () => void;
    flash: (message: string, warn?: boolean) => void;
    currentMode: string;
    getFormatSettings: (kind: string) => {indent: string | number};
    textArea: () => HTMLTextAreaElement | null;
    markDocDirty: (doc: MenuBarDocLike) => void;
    updateStatus: () => void;
    activityLog: {log: (action: string, target?: string | null, meta?: Record<string, unknown>) => void};
    renderCsvTableView: (doc: MenuBarDocLike) => void;
};

/** @param {MenuBarDeps} deps */
export function createMenuBar(deps: MenuBarDeps) {

const tbMenu = document.getElementById('tb-menu') as HTMLElement;
const menuBar = document.getElementById('menubar') as HTMLElement;
const toolbarEl = document.getElementById('toolbar') as HTMLElement;
const menuKeyMap = {KeyF: 'file', KeyE: 'edit', KeyO: 'format', KeyV: 'view', KeyU: 'tools', KeyT: 'theme', KeyH: 'help'};
let openMenuEl: HTMLElement | null = null;

let menuBarHandle: ReturnType<typeof overlayStack.open> | null = null;

function showMenuBar() {
    if (menuBarHandle) return;
    toolbarEl.classList.add('menu-active');
    menuBar.classList.remove('hidden');
    // 仅注册逻辑层，沿用现有下拉/子菜单的 z 序。最后一次 Esc 还原标题栏。
    menuBarHandle = overlayStack.open({
        id: 'menubar', kind: 'menu',
        onClose: () => {
            hideMenuBar();
            tbMenu.focus({preventScroll: true});
            return true;
        },
    });
    menuBar.querySelector<HTMLElement>('.menu-label')?.focus({preventScroll: true});
}

function hideMenuBar() {
    closeAllMenus();
    menuBarHandle?.dispose();
    menuBarHandle = null;
    toolbarEl.classList.remove('menu-active');
    menuBar.classList.add('hidden');
}

/** @param {string} kind */
function openMenuByKind(kind: string) {
    const menuEl = menuBar.querySelector('.menu[data-menu="' + kind + '"]');
    if (menuEl) {
        menuEl.querySelector<HTMLElement>('.menu-label')?.focus({preventScroll: true});
        openMenu(menuEl);
    }
}

tbMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    showMenuBar();
});

/** @param {string} sel */
function clickEditorButton(sel: string) {
    if (!deps.editor) return;
    const pane = deps.file && deps.file.pane ? deps.file.pane : deps.els.tabsHost;
    const btn = pane.querySelector(sel);
    // 可点击按钮都是 HTMLElement（Element 接口没有 click）
    if (btn) (btn as HTMLElement).click();
}

function formatDocument() {
    if (!deps.editor || !deps.file) return;
    deps.flushCsvCellEditor();
    const doc = deps.file;
    if (deps.settings.readOnlyMode) {
        deps.flash('只读锁定中，解锁后才能格式化', true);
        return;
    }
    if (doc.large || doc.binary || (doc.format && doc.format.rawOnly)) {
        deps.flash('当前文件不支持格式化', true);
        return;
    }
    if (deps.currentMode === 'tree') {
        deps.flash('格式化请在代码视图或文本视图中使用');
        return;
    }
    const text = deps.editor.getText();
    // large/binary/rawOnly 已在上面拦截，可走到这里的文档都带 format（cast 仅过类型）
    const fmt = doc.format as MenuBarFormat;
    let value;
    try {
        value = fmt.parse(text);
    } catch (e) {
        const err = e as Error;
        deps.flash(fmt.name + ' 无效，无法格式化：' + err.message, true);
        return;
    }
    let formatted;
    if (fmt.id === 'json') {
        const indent = deps.getFormatSettings('json').indent;
        formatted = JSON.stringify(value, null, indent === 'tab' ? '\t' : Number(indent));
    } else {
        formatted = fmt.stringify(value);
    }
    if (formatted === text) return;
    if (deps.currentMode === 'table') {
        if (!doc.tableUndo) doc.tableUndo = [];
        if (!doc.tableRedo) doc.tableRedo = [];
        doc.tableUndo.push({full: true, before: text, after: formatted});
        if (doc.tableUndo.length > 100) doc.tableUndo.shift();
        doc.tableRedo.length = 0;
    }
    doc.loading = true;
    try {
        if (deps.currentMode === 'code' && deps.editor.aceEditor) {
            const ace = deps.editor.aceEditor;
            ace.selectAll();
            ace.session.replace(ace.getSelectionRange(), formatted);
            ace.selection.moveTo(0, 0);
            ace.clearSelection();
        } else if (deps.currentMode === 'text') {
            const ta = deps.textArea();
            if (ta) {
                ta.focus();
                ta.select();
                let inserted = false;
                try {
                    inserted = document.execCommand('insertText', false, formatted);
                } catch (e) {}
                if (!inserted) {
                    ta.value = formatted;
                    ta.dispatchEvent(new Event('input', {bubbles: true}));
                }
                ta.setSelectionRange(0, 0);
            } else {
                deps.editor.setText(formatted);
            }
        } else {
            deps.editor.setText(formatted);
        }
    } catch (e) {
        const err = e as Error;
        deps.flash('格式化失败：' + err.message, true);
        return;
    } finally {
        doc.loading = false;
    }
    deps.markDocDirty(doc);
    deps.updateStatus();
    deps.activityLog.log('file.format', doc.path, {kind: 'format'});
    if (deps.currentMode === 'table') deps.renderCsvTableView(doc);
}


function renderDropdown(menuEl: any) {
    const dd = menuEl.querySelector('.dropdown') as HTMLElement;
    dd.textContent = '';
    for (const it of deps.menuItems(menuEl.dataset.menu)) {
        if (it.sep) {
            const s = document.createElement('div');
            s.className = 'menu-sep';
            dd.appendChild(s);
            continue;
        }
        const row = createButton({
            label: it.label,
            appearance: 'plain',
            disabled: !!it.disabled,
            className: 'menu-item' + (it.disabled ? ' disabled' : ''),
        });
        // 菜单行把可见标签放回 .mi-label，便于图标、标签、快捷键分别布局。
        row.textContent = '';
        const icon = document.createElement('span');
        icon.className = 'mi-icon' + (it.iconClass ? ' ' + it.iconClass : '');
        renderMenuIcon(icon, it);
        const label = document.createElement('span');
        label.className = 'mi-label';
        label.textContent = it.label;
        const key = document.createElement('span');
        key.className = 'mi-key';
        key.textContent = displayAccel(it.shortcut || '');
        row.append(icon, label, key);
        if (it.submenu) {
            const arrow = document.createElement('span');
            arrow.className = 'ctx-arrow';
            arrow.innerHTML = iconSvg('chevron-right', 12);
            row.appendChild(arrow);
            // 默认子项提示（与右键菜单同口径）：显示当前默认子项标签，点主项直达它。
            const defSub = resolveDefaultSub(it);
            if (defSub && defSub.label && String(defSub.label) !== String(it.label)) {
                const hint = document.createElement('span');
                hint.className = 'mi-default-hint';
                hint.textContent = '· ' + defSub.label;
                row.insertBefore(hint, key);
            }
            row.setAttribute('aria-haspopup', 'true');
            row.addEventListener('mouseenter', () => {
                if (!it.disabled) openDropdownSubmenu(row, it.submenu);
            });
            row.addEventListener('keydown', e => {
                if (e.key !== 'ArrowRight' || e.isComposing || e.defaultPrevented || it.disabled ||
                    e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
                e.preventDefault();
                e.stopPropagation();
                openDropdownSubmenu(row, it.submenu, true);
            });
            row.addEventListener('click', (e) => {
                e.stopPropagation();
                if (it.disabled) return;
                // 有默认子项：点击直达执行（与 core/ui/contextmenu 同口径），悬停展开换一项不变。
                const target = resolveDefaultSub(it);
                if (target) {
                    hideMenuBar();
                    target.action();
                    return;
                }
                openDropdownSubmenu(row, it.submenu, e.detail === 0);
            });
        } else {
            row.addEventListener('mouseenter', (e) => {
                if (!deps.ctxMenu() || !deps.ctxMenu().isOpen()) return;
                // 菜单条下拉的子菜单是独立 deps.ctxMenu() 实例：指针在下拉项的预测锥内
                // （斜向走向子菜单）时延迟收起，锥外立即收起。复用 lastMouseX/Y 到点复核。
                const px = typeof e.clientX === 'number' ? e.clientX : lastMouseX;
                const py = typeof e.clientY === 'number' ? e.clientY : lastMouseY;
                if (dropdownSubAnchor && px != null && deps.inSubmenuCone(px, py,
                    dropdownSubAnchor.getBoundingClientRect(), deps.ctxMenu().rootEl().getBoundingClientRect())) {
                    clearTimeout(dropdownSubCloseTimer);
                    dropdownSubCloseTimer = setTimeout(() => {
                        dropdownSubCloseTimer = 0;
                        if (!deps.ctxMenu() || !deps.ctxMenu().isOpen()) return;
                        const r = deps.ctxMenu().rootEl().getBoundingClientRect();
                        if (lastMouseX >= 0 && deps.pointInRect(lastMouseX, lastMouseY, r)) return;
                        deps.ctxMenu().close();
                    }, deps.submenuConeDelay);
                    return;
                }
                clearTimeout(dropdownSubCloseTimer);
                deps.ctxMenu().close();
            });
            row.addEventListener('click', (e) => {
                e.stopPropagation();
                if (it.disabled) return;
                hideMenuBar();
                it.action();
            });
        }
        dd.appendChild(row);
    }
}

// 子菜单动作执行后也要把菜单条收回三横（IDEA 同款）
function wrapMenuActions(items: any[]): any[] {
    return items.map((it) => {
        if (it.submenu) return {...it, submenu: wrapMenuActions(it.submenu)};
        if (it.action) return {...it, action: (...args: any[]) => { hideMenuBar(); it.action(...args); }};
        return it;
    });
}

// 菜单条下拉子菜单的预测锥状态：锚点行 + 挂起收起计时器（onClose 复位锚点）
let dropdownSubAnchor: any = null;
let dropdownSubCloseTimer: any = 0;
// 下拉的弹层栈条目：Esc 由栈按层序退（closeAllMenus 的每条路径都要出栈）
let menubarPopHandle: any = null;

function openDropdownSubmenu(anchor: HTMLElement, items: any[] | null | undefined, focusFirst = false) {
    if (!deps.ctxMenu() || !items || !items.length) return;
    const rect = anchor.getBoundingClientRect();
    clearTimeout(dropdownSubCloseTimer);
    // open() 会先跑上一个菜单的 onClose（把 dropdownSubAnchor 清掉），锚点必须在 open 之后再记
    deps.ctxMenu().open(wrapMenuActions(items), rect.right + 2, rect.top - 4, {
        anchor, focusFirst,
        onClose: () => { dropdownSubAnchor = null; },
    });
    dropdownSubAnchor = anchor;
}

function closeAllMenus(): void {
    document.querySelectorAll('#menubar .menu').forEach((m) => {
        m.classList.remove('open');
        (m.querySelector('.dropdown') as HTMLElement).classList.add('hidden');
    });
    if (menubarPopHandle) {
        menubarPopHandle.dispose();
        menubarPopHandle = null;
    }
    if (deps.ctxMenu()) deps.ctxMenu().close();
    setOpenMenuEl(null);
}

function openMenu(menuEl: any): void {
    closeAllMenus();
    renderDropdown(menuEl);
    const dd = menuEl.querySelector('.dropdown') as HTMLElement;
    dd.classList.remove('hidden');
    // 高度改用视口单位：展开后继续拖小窗口，也能滚到末项。
    dd.style.maxHeight = 'calc(100vh - ' + (dd.getBoundingClientRect().top + 8) + 'px)';
    dd.style.overflowY = 'auto';
    menuEl.classList.add('open');
    setOpenMenuEl(menuEl);
    // 下拉进全局弹层栈：Esc 由栈按层序退；z-index 也由栈分配（menu 档）
    menubarPopHandle = overlayStack.open({
        id: 'menubar-dropdown', kind: 'menu', el: dd,
        onClose: () => {
            closeAllMenus();
            menuEl.querySelector('.menu-label')?.focus({preventScroll: true});
            return true;
        },
    });
}

// 限于主菜单内，不拦截编辑区和独立子菜单的快捷键。
menuBar.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const menu = (e.target as HTMLElement).closest<HTMLElement>('.menu');
    if (!menu) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (getOpenMenuEl() !== menu) openMenu(menu);
        const items = [...menu.querySelectorAll<HTMLElement>('.menu-item:not(.disabled):not(:disabled)')];
        if (!items.length) return;
        const current = items.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'ArrowDown' ? current + 1 : current <= 0 ? items.length - 1 : current - 1;
        items[next % items.length]?.focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const menus = [...menuBar.querySelectorAll<HTMLElement>('.menu')];
        const step = e.key === 'ArrowRight' ? 1 : -1;
        const next = menus[(menus.indexOf(menu) + step + menus.length) % menus.length];
        next.querySelector<HTMLElement>('.menu-label')?.focus({preventScroll: true});
        if (getOpenMenuEl()) openMenu(next);
    }
});

// 菜单条在静止鼠标下唤出时会补发 mouseenter，坐标与上次真实移动相同则不算悬停切换
let lastMouseX = -1, lastMouseY = -1;
document.addEventListener('mousemove', (e: MouseEvent) => { lastMouseX = e.clientX; lastMouseY = e.clientY; }, true);
document.querySelectorAll('#menubar .menu').forEach((menuEl) => {
    (menuEl.querySelector('.menu-label') as HTMLElement).addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        if (getOpenMenuEl() === menuEl) {
            closeAllMenus();
            return;
        }
        openMenu(menuEl);
    });
    (menuEl.querySelector('.menu-label') as HTMLElement).addEventListener('mouseenter', (e: MouseEvent) => {
        if (e.clientX === lastMouseX && e.clientY === lastMouseY) return;
        if (getOpenMenuEl() && getOpenMenuEl() !== menuEl) openMenu(menuEl);
    });
});
window.addEventListener('blur', () => hideMenuBar());
document.addEventListener('click', (e: MouseEvent) => {
    if (menuBar.classList.contains('hidden')) return;
    const t = e.target as HTMLElement | null;
    if (t && t.closest && (t.closest('#menubar') || t.closest('.ctx-menu'))) return;
    hideMenuBar();
}, true);
    function getOpenMenuEl() { return openMenuEl; }
    function setOpenMenuEl(v: HTMLElement | null) { openMenuEl = v; }

    // closeAllMenus / openMenu / renderDropdown 自本批起由本模块实现（原先反向依赖 main.js）
    return {clickEditorButton, closeAllMenus, formatDocument, getOpenMenuEl, hideMenuBar, menuBar, menuKeyMap, openMenu, openMenuByKind, renderDropdown, setOpenMenuEl, showMenuBar};
}
