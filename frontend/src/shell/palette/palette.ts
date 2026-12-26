// palette.js：命令面板（Ctrl+Shift+P）。分组动作注册表 + 模糊过滤 + 键盘导航。
// 纯逻辑（分组/评分/标签拆分）在 palette-model.js，这里只管 DOM 渲染与交互。
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {iconSvg, resolveIconName} from '../../core/icons.ts';
import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {isComposingKey} from '../../core/keymap.ts';
import {PALETTE_RECENT_KEY} from '../../core/storage-keys.ts';
import {groupActions, parsePaletteLabel} from './palette-model.ts';

// 「最近使用」置顶（对齐 Zed 命令面板）：空查询时先给最近执行的几条，
// 高频命令不必每次靠打字找。身份用完整 label（含分组前缀），与菜单文案同源。
const RECENT_LIMIT = 8;

export function createPalette(options: any) {
    const mask = options.mask;
    const input = options.input;
    const list = options.list;
    const footKeys = options.footKeys || null;
    let openState = false;
    let rows: any[] = [];
    let index = 0;
    let recent: string[] = [];
    let recentLoaded = false;

    function loadRecent() {
        if (recentLoaded) return;
        recentLoaded = true;
        const stored = kvGetJson(PALETTE_RECENT_KEY, []);
        if (Array.isArray(stored)) recent = stored.filter((item: any) => typeof item === 'string' && item).slice(0, RECENT_LIMIT);
    }

    function rememberCommand(label: string) {
        const text = String(label || '');
        if (!text) return;
        loadRecent();
        if (recent[0] === text) return;
        recent = [text, ...recent.filter((item) => item !== text)].slice(0, RECENT_LIMIT);
        kvSetJson(PALETTE_RECENT_KEY, recent);
    }
    // 弹层栈条目：Esc 归栈分发（input 上的键仍由 handleKey 自理）
    let stackHandle: ReturnType<typeof overlayStack.open> | null = null;

    // 项的图标槽：文件类型项带 iconHtml/iconClass（fileIconSpec 域），
    // 普通菜单项带命名 icon（经 resolveIconName 校验后走 iconSvg）。
    function renderItemIcon(el: any, item: any) {
        if (item.iconHtml) {
            const span = document.createElement('span');
            span.className = 'palette-item-icon' + (item.iconClass ? ' ' + item.iconClass : '');
            span.innerHTML = item.iconHtml; // iconHtml-exception: 文件类型图标来自 fileIconSpec/core/icons.js，非手写字面量
            el.appendChild(span);
            return;
        }
        const name = resolveIconName(item.icon);
        if (name) {
            const span = document.createElement('span');
            span.className = 'palette-item-icon';
            span.innerHTML = iconSvg(name, 14);
            el.appendChild(span);
        }
    }

    function updateSelection() {
        for (let i = 0; i < rows.length; i++) {
            rows[i].el.classList.toggle('selected', i === index);
        }
        const cur = rows[index];
        if (cur && cur.el.scrollIntoView) cur.el.scrollIntoView({block: 'nearest'});
    }

    // 空查询时把「最近使用」插到最前，并从原分组里摘掉重复项——同一条命令
    // 在同一份列表出现两次会让人以为有两条不同的命令。
    function prependRecentGroup(groups: any[], actions: any[]) {
        loadRecent();
        if (!recent.length) return;
        const byLabel = new Map<string, any>();
        for (const action of actions) {
            if (!action || action.sep || action.disabled || typeof action.action !== 'function') continue;
            byLabel.set(String(action.label), action);
        }
        const items: Array<{action: any, text: string}> = [];
        for (const label of recent) {
            const action = byLabel.get(label);
            if (!action) continue;
            items.push({action, text: parsePaletteLabel(label).text});
        }
        // 菜单会变：已消失的命令从最近表里清掉，别留一条点了没反应的死条目
        if (items.length !== recent.length) {
            recent = items.map((item) => String(item.action.label));
        }
        if (!items.length) return;
        groups.unshift({group: '最近使用', icon: 'history', items});
        const shown = new Set(items.map((item) => String(item.action.label)));
        for (const group of groups.slice(1)) {
            group.items = group.items.filter((entry: any) => !shown.has(String(entry.action.label)));
        }
        for (let i = groups.length - 1; i >= 1; i--) {
            if (!groups[i].items.length) groups.splice(i, 1);
        }
    }

    function render() {
        const query = input.value.trim();
        const actions = options.getActions() || [];
        const groups = groupActions(actions, query) as Array<{group: string, icon: string, items: Array<{action: any, text: string}>}>;
        if (!query) prependRecentGroup(groups, actions);
        rows = [];
        list.textContent = '';
        let number = 0;
        for (const group of groups) {
            if (group.group) {
                const head = document.createElement('div');
                head.className = 'palette-group-head';
                head.innerHTML = iconSvg(group.icon, 14);
                const title = document.createElement('span');
                title.textContent = group.group;
                head.appendChild(title);
                list.appendChild(head);
            }
            for (const {action, text} of group.items as Array<{action: any, text: string}>) {
                const idx = number++;
                const el = document.createElement('button');
                el.type = 'button';
                el.className = 'quick-switch-item palette-item' + (idx === index ? ' selected' : '');
                renderItemIcon(el, action);
                const labelEl = document.createElement('span');
                labelEl.className = 'quick-switch-label';
                labelEl.textContent = text;
                el.appendChild(labelEl);
                if (action.shortcut) {
                    const sc = document.createElement('span');
                    sc.className = 'quick-switch-value';
                    sc.textContent = action.shortcut;
                    el.appendChild(sc);
                }
                el.addEventListener('click', () => run(idx));
                list.appendChild(el);
                rows.push({item: action, el});
            }
        }
        if (index >= rows.length) index = Math.max(0, rows.length - 1);
        updateSelection();
        if (!rows.length) {
            const empty = document.createElement('div');
            empty.className = 'quick-switch-item disabled';
            empty.textContent = '没有匹配的命令';
            list.appendChild(empty);
        }
    }

    function run(idx: any) {
        const row = rows[idx];
        if (!row || !row.item || typeof row.item.action !== 'function') return;
        rememberCommand(String(row.item.label || ''));
        close();
        try {
            row.item.action();
        } catch (e) {}
    }

    function openPalette() {
        openState = true;
        mask.classList.remove('hidden');
        if (stackHandle) stackHandle.dispose();
        stackHandle = overlayStack.open({
            id: 'palette', kind: 'modal', el: mask,
            onClose: () => { close(); return true; },
        });
        input.value = '';
        index = 0;
        loadRecent();
        render();
        setTimeout(() => input.focus(), 0);
    }

    function close() {
        openState = false;
        if (stackHandle) {
            stackHandle.dispose();
            stackHandle = null;
        }
        mask.classList.add('hidden');
    }

    function toggle() {
        if (openState) close();
        else openPalette();
    }

    function handleKey(e: any) {
        if (isComposingKey(e)) return false; // 组字态 Enter 上屏 / ↑↓ 选词不执行命令
        if (e.key === 'ArrowDown') {
            index = Math.min(rows.length - 1, index + 1);
            updateSelection();
            return true;
        }
        if (e.key === 'ArrowUp') {
            index = Math.max(0, index - 1);
            updateSelection();
            return true;
        }
        if (e.key === 'PageDown') {
            index = Math.min(rows.length - 1, index + 8);
            updateSelection();
            return true;
        }
        if (e.key === 'PageUp') {
            index = Math.max(0, index - 8);
            updateSelection();
            return true;
        }
        if (e.key === 'Enter') {
            run(index);
            return true;
        }
        // Esc 不在这里处理：面板已进全局弹层栈，栈按层序关（input 上的键到不了这里）
        return false;
    }

    input.addEventListener('input', () => {
        index = 0;
        render();
    });
    input.addEventListener('keydown', (e: any) => {
        if (handleKey(e)) {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    mask.addEventListener('mousedown', (e: any) => {
        if (e.target === mask) close();
    });
    // 面板底部的「快捷键…」：命令找不到时最常见的下一步是「它到底绑了什么键 /
    // 能不能自己绑一个」，直接把人送到键位设置，不必先去菜单里翻。
    if (footKeys) {
        footKeys.addEventListener('click', (e: any) => {
            e.stopPropagation();
            close();
            if (typeof options.onOpenKeymap === 'function') options.onOpenKeymap();
        });
    }

    return {toggle, close, isOpen: () => openState};
}
