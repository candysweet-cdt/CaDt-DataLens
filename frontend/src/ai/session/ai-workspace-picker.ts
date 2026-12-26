// ai-workspace-picker.ts：空会话作用域行「工作区」胶囊的选择器（Codex 式项目选择器）。
//
// 触发点是输入区下方那行作用域（本地 · 工作区 · 分支）：空会话里点工作区胶囊，弹出
// 最近工作区列表（按最近使用倒序）+ 打开文件夹… + 不设工作区。它只解决一件事——
// 「这个空会话在哪个工作区里跑」，所以不放会话列表分组头的管理菜单（分组显示 / 关闭 /
// 在资源管理器显示等仍留在那个「⋯」菜单里）。
//
// 浮层经 core/overlay-stack 注册（Esc / 外点关闭走栈、z-index 由栈按档位分配），
// 定位走 core/ui/popover-position.ts。搜索框必须经 core/ui/form-controls.ts 的 createInput
// 创建（仓库硬规范：禁止裸原生输入框）。

import {attachDismissibleLayer, createButton, createInput} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {isComposingKey} from '../../core/keymap.ts';
import {normalizePath, workspaceKey} from './ai-session-scope.ts';

const PICKER_ID = 'ai-workspace-picker';
// 默认露出的最近工作区条数：这是选择器不是工作区管理器，多了要滚；其余靠搜索定位。
export const WORKSPACE_RECENT_VISIBLE = 6;

export type WorkspacePickOption = {
    path: string;
    name: string;
    /** 父目录名（灰字，用于区分同名工作区）。 */
    parent: string;
};

export type WorkspacePickerOptions = {
    anchor: HTMLElement;
    currentPath?: string;
    /** 当前会话是会话沙盒（noWorkspace）：不设工作区行打勾。 */
    sandbox?: boolean;
    recentPaths?: any[];
    sessionWorkspaces?: Array<{path?: any; updatedAt?: number}>;
    onPickWorkspace?: (path: string) => void;
    onOpenFolder?: () => void;
    onPickSandbox?: () => void;
};

let popEl: HTMLElement | null = null;
let popAbort: AbortController | null = null;

function closePicker(): void {
    const node = popEl;
    const abort = popAbort;
    popEl = null;
    popAbort = null;
    if (abort) abort.abort();
    if (node && node.parentNode) node.parentNode.removeChild(node);
}

function baseNameOfPath(path: string): string {
    const full = String(path || '').replace(/[\\/]+$/, '');
    const parts = full.split(/[\\/]/);
    return parts[parts.length - 1] || full;
}

function parentNameOfPath(path: string): string {
    const full = String(path || '').replace(/[\\/]+$/, '');
    const idx = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\'));
    if (idx <= 0) return '';
    return baseNameOfPath(full.slice(0, idx));
}

function normalizeCandidatePath(raw: any): string {
    return normalizePath(String(raw == null ? '' : raw).trim()).replace(/\/+$/, '');
}

/**
 * 合并候选：最近打开目录（readRecentOpen 已按最近使用倒序）+ 会话表出现过的
 * 工作区（按会话 updatedAt 倒序追加）+ 当前工作区（缺失时置顶补上）。
 * 去重按 workspaceKey（大小写 / 斜杠归一）。纯函数，配 ai-workspace-picker.test.ts。
 */
export function workspacePickCandidates(input: {
    recentPaths?: any[];
    sessionWorkspaces?: Array<{path?: any; updatedAt?: number}>;
    currentPath?: any;
} = {}): WorkspacePickOption[] {
    const out: WorkspacePickOption[] = [];
    const seen = new Set<string>();
    const push = (raw: any): void => {
        const path = normalizeCandidatePath(raw);
        const key = workspaceKey(path);
        if (!path || !key || seen.has(key)) return;
        seen.add(key);
        out.push({path, name: baseNameOfPath(path) || path, parent: parentNameOfPath(path)});
    };
    for (const entry of Array.isArray(input.recentPaths) ? input.recentPaths : []) {
        push(entry && typeof entry === 'object' ? entry.path : entry);
    }
    const sessions = (Array.isArray(input.sessionWorkspaces) ? input.sessionWorkspaces : [])
        .slice()
        .sort((a, b) => (Number(b && b.updatedAt) || 0) - (Number(a && a.updatedAt) || 0));
    for (const entry of sessions) push(entry && entry.path);
    const currentPath = normalizeCandidatePath(input.currentPath);
    const currentKey = workspaceKey(currentPath);
    if (currentPath && currentKey && !seen.has(currentKey)) {
        seen.add(currentKey);
        out.unshift({path: currentPath, name: baseNameOfPath(currentPath) || currentPath, parent: parentNameOfPath(currentPath)});
    }
    return out;
}

/** 搜索过滤：匹配工作区名 / 父目录名 / 完整路径（大小写不敏感）。 */
export function filterWorkspaceCandidates(list: WorkspacePickOption[], query: any): WorkspacePickOption[] {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return Array.isArray(list) ? list.slice() : [];
    return (Array.isArray(list) ? list : []).filter((item) => {
        if (!item) return false;
        return String(item.name || '').toLowerCase().includes(q)
            || String(item.parent || '').toLowerCase().includes(q)
            || String(item.path || '').toLowerCase().includes(q);
    });
}

function makeRow(icon: string, name: string, secondary: string, current: boolean): HTMLButtonElement {
    const row = createButton({
        label: name, appearance: 'plain',
        className: 'ai-workspace-picker-item' + (current ? ' is-current' : ''),
    });
    row.textContent = '';
    const ic = el('span', 'ai-workspace-picker-ic');
    ic.innerHTML = iconSvg(icon, 14);
    const label = el('span', 'ai-workspace-picker-name', name);
    row.append(ic, label);
    if (secondary) {
        const sub = el('span', 'ai-workspace-picker-parent', secondary);
        row.appendChild(sub);
    }
    if (current) {
        const chk = el('span', 'ai-workspace-picker-check');
        chk.innerHTML = iconSvg('check', 14);
        row.appendChild(chk);
    }
    return row;
}

/**
 * 弹出工作区选择器。已开着时先收起（连点不叠层）。
 */
export function showWorkspacePicker(opts: WorkspacePickerOptions): void {
    const o = opts || ({} as WorkspacePickerOptions);
    closePicker();
    if (!o.anchor || typeof document === 'undefined') return;

    const candidates = workspacePickCandidates({
        recentPaths: o.recentPaths,
        sessionWorkspaces: o.sessionWorkspaces,
        currentPath: o.currentPath,
    });
    const currentKey = workspaceKey(normalizeCandidatePath(o.currentPath));
    const isCurrentPath = (path: string): boolean => !!currentKey && workspaceKey(path) === currentKey;

    const menu = el('div', 'ai-workspace-picker') as HTMLElement;
    menu.id = PICKER_ID;
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', '选择工作区');

    // 常驻搜索框（Codex 式）：过滤最近工作区列表，不过滤底部两个固定入口。
    const search = el('div', 'ai-workspace-picker-search');
    const searchIcon = el('span', 'ai-workspace-picker-search-icon');
    searchIcon.innerHTML = iconSvg('search', 14);
    const inputCtl = createInput({
        className: 'ai-workspace-picker-input',
        placeholder: '搜索工作区',
        spellcheck: false,
        attrs: {'aria-label': '搜索工作区'},
    });
    const input = inputCtl.control as HTMLInputElement;
    search.append(searchIcon, inputCtl.element);
    menu.appendChild(search);

    const listEl = el('div', 'ai-workspace-picker-list');
    menu.appendChild(listEl);

    let listRows: HTMLButtonElement[] = [];
    let navRows: HTMLButtonElement[] = [];
    let activeIndex = -1;

    function paintActive(): void {
        for (let i = 0; i < navRows.length; i += 1) {
            navRows[i].classList.toggle('is-active', i === activeIndex);
        }
    }

    function rebuildNav(): void {
        navRows = listRows.concat(openBtn, sandboxBtn);
        if (activeIndex >= navRows.length) activeIndex = navRows.length - 1;
        paintActive();
    }

    function renderList(): void {
        listEl.textContent = '';
        listRows = [];
        const query = input.value;
        const filtered = filterWorkspaceCandidates(candidates, query);
        const shown = String(query || '').trim()
            ? filtered
            : candidates.slice(0, WORKSPACE_RECENT_VISIBLE);
        for (const item of shown) {
            const row = makeRow('folder', item.name, item.parent, isCurrentPath(item.path));
            row.dataset.path = item.path;
            row.addEventListener('click', () => {
                finish();
                if (typeof o.onPickWorkspace === 'function') o.onPickWorkspace(item.path);
            });
            listRows.push(row);
            listEl.appendChild(row);
        }
        if (!shown.length && String(query || '').trim()) {
            listEl.appendChild(el('div', 'ai-workspace-picker-empty', '没有匹配的工作区'));
        }
    }

    const sep = el('div', 'ai-workspace-picker-sep');

    const openBtn = makeRow('open-folder', '打开文件夹…', '', false);
    openBtn.addEventListener('click', () => {
        finish();
        if (typeof o.onOpenFolder === 'function') o.onOpenFolder();
    });

    const sandboxBtn = makeRow('circle', '不设工作区', '', !!o.sandbox);
    sandboxBtn.classList.add('ai-workspace-picker-sandbox');
    sandboxBtn.addEventListener('click', () => {
        finish();
        if (typeof o.onPickSandbox === 'function') o.onPickSandbox();
    });

    function finish(): void {
        closePicker();
    }

    function moveActive(delta: number): void {
        if (!navRows.length) return;
        if (activeIndex < 0) activeIndex = delta > 0 ? 0 : navRows.length - 1;
        else activeIndex = (activeIndex + delta + navRows.length) % navRows.length;
        paintActive();
    }

    input.addEventListener('input', () => {
        activeIndex = -1;
        renderList();
        rebuildNav();
    });
    input.addEventListener('keydown', (e: any) => {
        if (isComposingKey(e)) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            moveActive(1);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            moveActive(-1);
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const target = navRows[activeIndex >= 0 ? activeIndex : 0];
            if (target && typeof target.click === 'function') target.click();
        }
    });

    renderList();
    menu.appendChild(sep);
    menu.appendChild(openBtn);
    menu.appendChild(sandboxBtn);
    rebuildNav();

    document.body.appendChild(menu);
    const controller = new AbortController();
    popEl = menu;
    popAbort = controller;
    const rect = o.anchor.getBoundingClientRect();
    const width = menu.offsetWidth || 272;
    const height = menu.offsetHeight || 0;
    let left = Math.min(rect.left, (window.innerWidth || 0) - width - 8);
    left = Math.max(8, left);
    let top = rect.bottom + 6;
    if (top + height > (window.innerHeight || 0) - 8) top = Math.max(8, rect.top - height - 6);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    try {
        input.focus();
    } catch (e) {
        /* 焦点不可用时忽略：选择器仍可鼠标操作 */
    }
    attachDismissibleLayer({
        id: PICKER_ID, kind: 'popover', element: menu, anchor: o.anchor, outside: true,
        close: () => closePicker(),
    }, controller.signal);
}

export function closeWorkspacePicker(): void {
    closePicker();
}
