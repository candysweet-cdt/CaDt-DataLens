import {el} from '../dom.ts';
import {iconSvg, renderMenuIcon} from '../icons.ts';
import {kvGet, kvSet} from '../kv-store.ts';
import {menuDefaultSubKey} from '../storage-keys.ts';
import {displayAccel} from '../platform/accel.ts';
import {overlayStack} from './overlay-stack.ts';
import {createButton} from './button.ts';

// ===== 菜单定位计算 =====
// 菜单左上角定位（纯函数，便于单测）：anchorAbove 有值时菜单底边贴锚点顶边（留 gap），
// 否则用调用方给的 x / y；最后统一夹进视口（menus 比视口还大时靠 margin 兜底）。
export function computeMenuPosition(opts: any) {
    const {x, y, width, height, viewportWidth, viewportHeight, margin, anchorAbove, gap = 6} = opts;
    let left = anchorAbove ? anchorAbove.left : x;
    let top = anchorAbove ? anchorAbove.top - height - gap : y;
    left = Math.max(margin, Math.min(left, viewportWidth - width - margin));
    top = Math.max(margin, Math.min(top, viewportHeight - height - margin));
    return {left, top};
}

// —— 子菜单预测锥（hover-intent cone，Amazon 菜单同款）——
// 斜向移向子菜单必然扫过兄弟行，兄弟行的 mouseenter 原本会立即收起子菜单。
// 预测锥 = 「子菜单近边两端角 + 父项行对侧底角」的三角走廊 ∪ 父项行 ∪ 子菜单面板；
// 指针在锥内视为正走向子菜单，收起延迟一小段（继续移动会不断顺延）；
// 锥外（明确去点别的项）立即收起。菜单与子菜单水平紧贴，走廊三角必须以父项行的
// 对侧边为起点才能罩住菜单内部的斜向路径。
export const SUBMENU_CONE_CLOSE_DELAY_MS = 250;

export function pointInRect(px: any, py: any, rect: any) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    return px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom;
}

// 叉积同号法：点在三角形内（含边界）返回 true；退化（零面积）三角形一律 false。
function pointInTriangle(px: any, py: any, a: any, b: any, c: any) {
    const cross = (p: any, q: any) => (q.x - p.x) * (py - p.y) - (q.y - p.y) * (px - p.x);
    const s1 = cross(a, b), s2 = cross(b, c), s3 = cross(c, a);
    const hasNeg = s1 < 0 || s2 < 0 || s3 < 0;
    const hasPos = s1 > 0 || s2 > 0 || s3 > 0;
    return !(hasNeg && hasPos);
}

// ===== 子菜单锥形区判定 =====
// 预测锥判定（纯函数，rect 接受 DOMRect 或同字段普通对象）：
// 子菜单贴着父菜单哪一侧就取哪条近边，父项行取对侧底角作走廊起点（左右开均镜像成立）。
export function inSubmenuCone(px: any, py: any, anchorRect: any, subRect: any) {
    if (pointInRect(px, py, anchorRect) || pointInRect(px, py, subRect)) return true;
    if (!subRect || subRect.width <= 0 || subRect.height <= 0) return false;
    const rightSide = (subRect.left + subRect.width / 2) >= (anchorRect.left + anchorRect.width / 2);
    const nearX = rightSide ? subRect.left : subRect.right;
    const farX = rightSide ? anchorRect.left : anchorRect.right;
    return pointInTriangle(px, py,
        {x: nearX, y: subRect.top},
        {x: nearX, y: subRect.bottom},
        {x: farX, y: anchorRect.bottom});
}

// ===== 默认子项解析与记忆 =====
// —— 主从菜单默认子项（split-button 式「点主项直达上次选择」）——
// 父项声明 defaultSubKey（稳定 id，如 'md-preview-copy'）并给子项标 subId 后：
// 点击父项直接执行默认子项（上次在子菜单里选过的那项，存 localStorage 跨重启）；
// 悬停仍照常展开子菜单换一项。
// defaultSub 可给声明时的初始默认子项 id：用户从没选过时点主项就执行它，
// 选过一次后以记住的为准（初始默认不再覆盖用户选择）。
//
// **只有显式声明了 defaultSubKey 的父项才有默认子项**（作者拍板）：
// 「更多」「新建」「临时文件」「结构化目录」这类收纳 / 动态容器是「展开看清单」的语义，
// 点主项必须展开子菜单，绝不能被兜底成「直达第一个子项」。因此本函数不再回退
// enabled[0]——没声明 defaultSubKey（或声明了但没匹配到子项）一律返回 null，点击只展开。
export function resolveDefaultSub(parent: any, store?: {get: (key: string) => string | null}) {
    const subs = parent && parent.submenu;
    if (!parent || !parent.defaultSubKey || !Array.isArray(subs) || !subs.length) return null;
    const enabled = subs.filter((s: any) => s && !s.sep && !s.heading && !s.disabled && typeof s.action === 'function');
    if (!enabled.length) return null;
    const byId = (id: any) => enabled.find((s: any) => s.subId != null && String(s.subId) === String(id)) || null;
    const read = store && typeof store.get === 'function' ? store.get : kvGet;
    const remembered = byId(read(menuDefaultSubKey(parent.defaultSubKey)));
    if (remembered) return remembered;
    return byId(parent.defaultSub);
}

// 在子菜单里选了哪项就记住哪项（仅当父项声明了 defaultSubKey 且子项标了 subId）。
// 写不进存储（配额/隐私模式）时静默放弃：本次会话仍按声明的初始默认走。
export function rememberDefaultSub(parent: any, child: any, store?: {set: (key: string, value: string) => unknown}) {
    if (!parent || !parent.defaultSubKey || !child || child.subId == null) return false;
    const write = store && typeof store.set === 'function' ? store.set : kvSet;
    try {
        write(menuDefaultSubKey(parent.defaultSubKey), String(child.subId));
        return true;
    } catch (e) {
        return false;
    }
}

type CtxOpenOptions = {
    onClose?: () => void;
    /** Opt in for native keyboard entry and focus restoration to a connected anchor. */
    focusFirst?: boolean;
    anchor?: Element | null;
    anchorAbove?: boolean;
    /** 仅选择外观，子菜单沿用公共悬停与默认子项逻辑。 */
    variant?: 'command' | 'compact';
    ignoreScrollWithin?: string;
    _origin?: Element | null;
};
// ===== 菜单工厂与关闭收口 =====
export function createContextMenu() {
    const root = el('div', 'ctx-menu hidden');
    document.body.appendChild(root);
    let panels = [root];
    let isOpen = false;
    let openOptions: CtxOpenOptions = {};
    // 实例的弹层栈条目与本次打开的菜单基准 z（子菜单在其上逐层 +1）
    let stackHandle: any = null;
    let menuBaseZ = 0;
    // 最近一次按下 / 右键的目标：open() 时作为菜单锚点，用来判断滚动是否与菜单有关。
    let lastPointerTarget: any = null;
    // 预测锥状态：(subOpen as Record<number, any>)[depth] 记住该层打开的子菜单（锚点行 + 面板）；
    // pendingCloses[depth] 是锥内触发的挂起收起；lastMouse 供到点复核用。
    const subOpen = {};
    const pendingCloses = new Map();
    const lastMouse = {x: null, y: null};

    document.addEventListener('mousemove', (e: any) => {
        lastMouse.x = e.clientX;
        lastMouse.y = e.clientY;
    }, true);

    function cancelPendingClose(depth: any) {
        const timer = pendingCloses.get(depth);
        if (timer !== undefined) {
            clearTimeout(timer);
            pendingCloses.delete(depth);
        }
    }

    function closeDeeper(depth: any) {
        for (const key of pendingCloses.keys()) {
            if (key >= depth) cancelPendingClose(key);
        }
        while (panels.length > depth + 1) {
            const level = panels.length - 2;
            const entry = (subOpen as Record<number, any>)[level];
            entry?.anchor.setAttribute('aria-expanded', 'false');
            delete (subOpen as Record<number, any>)[level];
            const panel = panels.pop();
            panel!.remove();
        }
    }

    function close() {
        const {onClose, anchor, focusFirst} = openOptions;
        const restore = focusFirst && panels.some(panel => panel.contains(document.activeElement));
        closeDeeper(0);
        if (stackHandle) {
            stackHandle.dispose();
            stackHandle = null;
        }
        root.classList.add('hidden');
        root.classList.remove('ctx-command', 'ctx-compact');
        root.textContent = '';
        isOpen = false;
        openOptions = {};
        if (restore && anchor instanceof HTMLElement && anchor.isConnected) anchor.focus({preventScroll: true});
        if (typeof onClose === 'function') {
            try { onClose(); } catch (e) {}
        }
    }

// ===== 主菜单与子菜单摆放 =====
    function place(panel: any, x: any, y: any, options: any) {
        panel.classList.remove('hidden');
        panel.style.left = '0px';
        panel.style.top = '0px';
        panel.style.maxHeight = '';
        panel.style.overflowY = '';
        let width = panel.offsetWidth;
        let height = panel.offsetHeight;
        const margin = 8;
        // 菜单比视口还高时限制高度并内部滚动，避免被窗口截断
        const maxH = window.innerHeight - margin * 2;
        if (height > maxH) {
            panel.style.maxHeight = maxH + 'px';
            panel.style.overflowY = 'auto';
            height = maxH;
            width = panel.offsetWidth;
        }
        // 上翻锚定（options.anchorAbove）：菜单底边贴锚点顶边。菜单高度随描述行数 / 缩放变化，
        // 调用方算不出偏移，必须等渲染完拿到实测高度再定（权限胶囊原先写死 top - 280，实测高度
        // 不同就会飘出一大截空档）。
        const anchorRect = options && options.anchorAbove && options.anchor && options.anchor.nodeType === 1
            ? options.anchor.getBoundingClientRect()
            : null;
        const pos = computeMenuPosition({
            x,
            y,
            width,
            height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            margin,
            anchorAbove: anchorRect,
        });
        panel.style.left = pos.left + 'px';
        panel.style.top = pos.top + 'px';
    }

    function placeSubmenu(panel: any, anchor: any) {
        panel.classList.remove('hidden');
        panel.style.left = '0px';
        panel.style.top = '0px';
        panel.style.maxHeight = '';
        panel.style.overflowY = '';
        const rect = anchor.getBoundingClientRect();
        let width = panel.offsetWidth;
        let height = panel.offsetHeight;
        const margin = 8;
        const maxH = window.innerHeight - margin * 2;
        if (height > maxH) {
            panel.style.maxHeight = maxH + 'px';
            panel.style.overflowY = 'auto';
            height = maxH;
            width = panel.offsetWidth;
        }
        let left = rect.right + 2;
        if (left + width > window.innerWidth - margin) left = rect.left - width - 2;
        left = Math.max(margin, left);
        let top = rect.top - 4;
        if (top + height > window.innerHeight - margin) top = window.innerHeight - height - margin;
        top = Math.max(margin, top);
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
    }

// ===== 子菜单展开与延时关闭 =====
    function openSubmenu(anchor: HTMLElement, items: any, depth: number, parentItem?: any, focus = false) {
        closeDeeper(depth);
        const panel = el('div', 'ctx-menu ctx-sub');
        // 子菜单压在本实例菜单之上逐层 +1（基准由弹层栈在 open 时分配）
        panel.style.zIndex = String(menuBaseZ + depth + 1);
        panels.push(panel);
        anchor.setAttribute('aria-expanded', 'true');
        (subOpen as Record<number, any>)[depth] = {anchor, panel};
        document.body.appendChild(panel);
        render(panel, items, depth + 1, parentItem);
        placeSubmenu(panel, anchor);
        if (focus) focusableRows(panel)[0]?.focus({preventScroll: true});
        // 进入子菜单面板：取消该层挂起的延迟收起
        panel.addEventListener('mouseenter', () => cancelPendingClose(depth));
    }

    // 兄弟行 mouseenter：该层有打开的子菜单且指针在其预测锥内时，改为延迟收起
    //（斜向走向子菜单的路上扫过兄弟行不至于把子菜单杀掉）；锥外立即收起。
    function maybeCloseDeeper(depth: any, e: any) {
        const open = (subOpen as Record<number, any>)[depth];
        const px = e && typeof e.clientX === 'number' ? e.clientX : lastMouse.x;
        const py = e && typeof e.clientY === 'number' ? e.clientY : lastMouse.y;
        if (!open || px == null || py == null ||
            !inSubmenuCone(px, py, open.anchor.getBoundingClientRect(), open.panel.getBoundingClientRect())) {
            closeDeeper(depth);
            return;
        }
        cancelPendingClose(depth);
        pendingCloses.set(depth, setTimeout(() => {
            pendingCloses.delete(depth);
            const cur = (subOpen as Record<number, any>)[depth];
            if (!cur) return;
            // 到点复核：指针已进子菜单面板或回到锚点行则放行，仍停在兄弟行上才收
            if (lastMouse.x != null && (pointInRect(lastMouse.x, lastMouse.y, cur.panel.getBoundingClientRect()) ||
                pointInRect(lastMouse.x, lastMouse.y, cur.anchor.getBoundingClientRect()))) return;
            closeDeeper(depth);
        }, SUBMENU_CONE_CLOSE_DELAY_MS));
    }

    // 胶囊徽标（如权限菜单「自动审批」旁的 AI 标识）：item.badge 为短文本，
    // item.badgeIcon 为纯图标徽标（无文字）；两者可并存并排渲染。
    function renderBadge(item: any) {
        if (!item.badge && !item.badgeIcon) return null;
        const badge = el('span', 'mi-badge');
        badge.innerHTML = iconSvg(item.badgeIcon || 'sparkles', 12);
        if (item.badge) badge.appendChild(el('span', 'mi-badge-text', String(item.badge)));
        return badge;
    }

    // parentItem：本层是某父项的子菜单时传父项（供子项点击时记住上次选择）；顶层为 null。
    function focusableRows(panel: HTMLElement) {
        return Array.from(panel.querySelectorAll<HTMLButtonElement>('button.menu-item:not(.disabled):not(:disabled)'));
    }

// ===== 菜单行渲染与键盘导航 =====
    function render(panel: HTMLElement, items: any, depth: number, parentItem?: any) {
        const command = openOptions.variant === 'command' || openOptions.variant === 'compact';
        if (command) panel.classList.add('ctx-command');
        if (openOptions.variant === 'compact') panel.classList.add('ctx-compact');
        panel.onkeydown = openOptions.focusFirst ? e => {
            if (e.isComposing || e.defaultPrevented) return;
            const rows = focusableRows(panel);
            const index = rows.findIndex(row => row === document.activeElement);
            if (e.key === 'ArrowLeft' && depth > 0) {
                const anchor = (subOpen as Record<number, any>)[depth - 1]?.anchor as HTMLElement | undefined;
                closeDeeper(depth - 1);
                anchor?.focus({preventScroll: true});
            } else if (command && rows[index]?.classList.contains('menu-btn') && ['ArrowRight', 'ArrowLeft'].includes(e.key)) {
                const buttons = rows.filter(b => b.parentElement === rows[index].parentElement);
                buttons[(buttons.indexOf(rows[index]) + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
            } else if (rows.length && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1
                    : (index + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
                rows[next]?.focus();
            } else return;
            e.preventDefault();
            e.stopPropagation();
        } : null;
        for (const item of items || []) {
            if (item.sep) {
                panel.appendChild(el('div', 'menu-sep'));
                continue;
            }
            if (item.heading) {
                // 分组标题：不可点击的静态标签（如「其他操作」），只做视觉分组不承载动作。
                panel.appendChild(el('div', 'menu-heading', item.heading));
                continue;
            }
            if (item.row) {
                // 紧凑按钮行（markdown-live-edit-handoff.md §3）：一行并排的高频操作小按钮。
                // 按钮是原生 button，可读标签 + 原生 Tab 焦点；键位提示进 title 悬停提示。
                const line = el('div', 'menu-btn-row');
                if (command) line.addEventListener('mouseenter', e => maybeCloseDeeper(depth, e));
                for (const btn of item.row) {
                    if (!btn || btn.sep) continue;
                    const b = createButton({label: String(btn.label || '').trim() || '操作', appearance: 'plain',
                        className: 'menu-item menu-btn' + (btn.disabled ? ' disabled' : ''), disabled: !!btn.disabled});
                    b.textContent = '';
                    const icon = el('span', 'mi-icon');
                    renderMenuIcon(icon, btn);
                    b.append(icon, el('span', 'mi-label', btn.shortLabel || btn.label));
                    if (btn.shortLabel) b.setAttribute('aria-label', btn.label);
                    if (btn.shortcut) b.appendChild(el('span', 'mi-key', displayAccel(btn.shortcut)));
                    b.title = btn.shortcut ? btn.label + '（' + displayAccel(btn.shortcut) + '）' : btn.label;
                    b.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (btn.disabled) return;
                        close();
                        btn.action();
                    });
                    line.appendChild(b);
                }
                if (line.childNodes.length) panel.appendChild(line);
                continue;
            }
            const rich = !!item.description;
            const badge = renderBadge(item);
            const row = createButton({label: String(item.label || '').trim() || '操作', appearance: 'plain',
                className: 'menu-item ctx-item' + (rich ? ' ctx-rich' : '') +
                    (item.disabled ? ' disabled' : '') + (item.danger ? ' danger' : ''), disabled: !!item.disabled});
            if (command && typeof item.title === 'string') row.title = item.title;
            row.textContent = '';
            const icon = el('span', 'mi-icon');
            renderMenuIcon(icon, rich ? {...item, checked: false} : item);
            if (command && item.icon) icon.dataset.menuIcon = item.icon;
            const label = el('span', 'mi-label', item.label);
            const key = el('span', 'mi-key', displayAccel(item.shortcut || ''));
            if (rich) {
                const text = el('span', 'mi-text');
                if (badge) {
                    const line = el('span', 'mi-line');
                    line.append(label, badge);
                    text.append(line, el('span', 'mi-desc', item.description));
                } else {
                    text.append(label, el('span', 'mi-desc', item.description));
                }
                row.append(icon, text, key);
                if (item.selected || item.checked) {
                    const check = el('span', 'mi-check');
                    check.innerHTML = iconSvg('check', 14);
                    row.appendChild(check);
                }
            } else {
                row.append(icon, label);
                if (badge) row.appendChild(badge);
                row.append(key);
            }
            if (item.submenu && item.submenu.length) {
                const arrow = el('span', 'ctx-arrow');
                arrow.innerHTML = iconSvg('chevron-right', 12);
                row.appendChild(arrow);
                // 默认子项提示：主项行上显示当前默认子项的标签（如「复制 · markdown文本」），
                // 让「点主项直达哪项」在点之前就看得见；无默认子项时只显示主标签。
                const defSub = resolveDefaultSub(item);
                if (defSub && defSub.label && String(defSub.label) !== String(item.label)) {
                    const hint = el('span', 'mi-default-hint', '· ' + defSub.label);
                    row.insertBefore(hint, key);
                }
                row.setAttribute('aria-haspopup', 'true');
                row.setAttribute('aria-expanded', 'false');
                row.addEventListener('mouseenter', () => {
                    if (!item.disabled) openSubmenu(row, item.submenu, depth, item);
                });
                if (openOptions.focusFirst) row.addEventListener('keydown', e => {
                    if (e.key !== 'ArrowRight' || e.isComposing || item.disabled) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openSubmenu(row, item.submenu, depth, item, true);
                });
                row.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    // 有默认子项：点击直达执行，不再展开子菜单；悬停展开换一项的路不变。
                    const target = resolveDefaultSub(item);
                    if (target) {
                        close();
                        target.action();
                        return;
                    }
                    openSubmenu(row, item.submenu, depth, item, openOptions.focusFirst && e.detail === 0);
                });
            } else if (item.toggleInPlace) {
                // 同步开关从 checked getter 回读，切换后可直接继续选操作。
                row.addEventListener('mouseenter', e => maybeCloseDeeper(depth, e));
                row.setAttribute('aria-pressed', String(!!item.checked));
                row.addEventListener('click', e => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    item.action();
                    renderMenuIcon(icon, item);
                    row.setAttribute('aria-pressed', String(!!item.checked));
                });
            } else {
                row.addEventListener('mouseenter', (e) => maybeCloseDeeper(depth, e));
                row.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    // 在子菜单里选了哪项就记成父项的默认子项（下次点主项直达它）
                    rememberDefaultSub(parentItem, item);
                    close();
                    item.action();
                });
            }
            panel.appendChild(row);
        }
    }

// ===== 打开菜单 =====
    function open(items: any, x: any, y: any, options?: CtxOpenOptions) {
        close();
        isOpen = true;
        openOptions = options || {};
        // 锚点：显式传了 anchor 就用它，否则退回「刚刚按下的元素」。
        openOptions._origin = openOptions.anchor || lastPointerTarget;
        lastPointerTarget = null;
        render(root, items, 0);
        place(root, x == null ? 24 : x, y == null ? 24 : y, openOptions);
        // 进全局弹层栈：菜单可出现在任何层之上（dialog/modal/popover 皆然），Esc 先退菜单
        stackHandle = overlayStack.open({
            id: 'ctx-menu', kind: 'menu', el: root,
            onClose: () => { close(); return true; },
        });
        menuBaseZ = Number(root.style.getPropertyValue('z-index')) || overlayStack.tierZ('menu') + 1;
        if (openOptions.focusFirst) focusableRows(root)[0]?.focus({preventScroll: true});
    }

    document.addEventListener('pointerdown', (e: any) => {
        lastPointerTarget = e.target;
        if (!isOpen) return;
        if (e.target.closest && e.target.closest('.ctx-menu')) return;
        close();
    }, true);
    document.addEventListener('contextmenu', (e) => {
        lastPointerTarget = e.target;
    }, true);
    // 菜单的 Esc 已归全局弹层栈（open 注册，menu 档在栈顶时先退菜单）
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', (e: any) => {
        if (!isOpen) return;
        const target = e.target;
        if (target && target.closest && target.closest('.ctx-menu')) return;
        // AI 流式输出会自动滚动消息区；面板内菜单不应因此被关闭
        if (openOptions.ignoreScrollWithin && target && target.closest && target.closest(openOptions.ignoreScrollWithin)) return;
        // 只有「滚动到菜单锚点所在的那个容器」才关菜单：别处的滚动（AI 面板输出、
        // 侧边栏、另一个编辑器分组……）跟这个菜单没关系，不该把它关掉。
        const origin = openOptions._origin;
        if (origin && origin.nodeType === 1 && target && target.nodeType === 1) {
            if (target === origin || (target.contains && target.contains(origin))) close();
            return;
        }
        close();
    }, true);

    // 菜单条下拉的子菜单复用本实例打开（openDropdownSubmenu），预测锥判定需要
    // 读它的开关状态与根元素矩形；实例内嵌套子菜单的锥逻辑在 maybeCloseDeeper。
    return {open, close, isOpen: () => isOpen, rootEl: () => root};
}
