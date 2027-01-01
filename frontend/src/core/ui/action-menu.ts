import {createButton, type ButtonOptions} from './button.ts';
import {overlayStack} from './overlay-stack.ts';

export type ActionMenuItem = {icon?: string; shortcut?: string; sep?: boolean; danger?: boolean; title?: string; label?: string; disabled?: boolean; action?: () => void};

/** 自定义分组布局的菜单。调用方按显示顺序创建菜单项，并负责挂载、定位和关闭。 */
export function createMenuSurface(className: string, label: string) {
    const element = document.createElement('div');
    element.className = className;
    element.setAttribute('role', 'menu');
    element.setAttribute('aria-label', label);
    const items: HTMLButtonElement[] = [];
    function item(options: ButtonOptions, checked?: boolean) {
        const button = createButton(options);
        button.tabIndex = -1;
        button.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
        if (checked !== undefined) button.setAttribute('aria-checked', String(checked));
        items.push(button);
        return button;
    }
    function focusInitial() {
        const enabled = items.filter(row => !row.disabled);
        const first = enabled.find(row => row.getAttribute('aria-checked') === 'true') || enabled[0];
        first?.focus({preventScroll: true});
        if (element.scrollHeight > element.clientHeight) first?.scrollIntoView({block: 'nearest'});
    }
    element.addEventListener('keydown', event => {
        if (event.isComposing || event.defaultPrevented) return;
        const rows = items.filter(row => !row.disabled);
        const index = rows.findIndex(row => row === document.activeElement);
        if (index < 0) return;
        let next: number;
        switch (event.key) {
            case 'Home': next = 0; break;
            case 'End': next = rows.length - 1; break;
            case 'ArrowDown': next = (index + 1) % rows.length; break;
            case 'ArrowUp': next = (index + rows.length - 1) % rows.length; break;
            default: return;
        }
        event.preventDefault();
        event.stopPropagation();
        rows[next].focus();
    });
    return {element, item, focusInitial};
}

/** Simple non-modal action list inside a positioned host; no feature services or global listeners. */
export function openActionMenu(host: HTMLElement, anchor: HTMLElement | {x: number; y: number}, items: ActionMenuItem[], options: {
    className: string; itemClass: string; separatorClass: string; onClose?: () => void;
}): {element: HTMLElement; close: () => void} {
    const menu = document.createElement('div');
    menu.className = options.className;
    const priorFocus = document.activeElement;
    let closed = false;
    const enabled = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    for (const item of items) {
        if (item.sep || (item.title && !item.action)) {
            const row = document.createElement('div');
            row.className = item.sep ? options.separatorClass : options.itemClass + ' title';
            if (item.sep) row.setAttribute('role', 'separator');
            else row.textContent = item.label || item.title || '';
            menu.appendChild(row);
            continue;
        }
        const label = item.label?.trim();
        if (!label) continue;
        const button = createButton({label, icon: item.icon, appearance: 'plain', disabled: item.disabled,
            className: options.itemClass + (item.danger ? ' danger' : ''), onClick: () => { close(); item.action?.(); }});
        if (item.shortcut) {
            const shortcut = document.createElement('span');
            shortcut.className = 'mi-key';
            shortcut.textContent = item.shortcut;
            button.appendChild(shortcut);
        }
        menu.appendChild(button);
    }
    menu.style.visibility = 'hidden';
    host.appendChild(menu);
    // 指针菜单没有触发按钮，不能把整个宿主当作外点白名单。
    const trigger = 'getBoundingClientRect' in anchor ? anchor : undefined;
    trigger?.setAttribute('aria-expanded', 'true');
    const layer = overlayStack.open({kind: 'menu', el: menu, anchor: trigger, closeOnOutsideClick: true,
        onClose: () => { close(); return true; }});
    function close() {
        if (closed) return;
        closed = true;
        layer.dispose();
        trigger?.setAttribute('aria-expanded', 'false');
        if (menu.contains(document.activeElement) && trigger?.isConnected) trigger.focus({preventScroll: true});
        menu.remove();
        options.onClose?.();
    }
    const shell = host.getBoundingClientRect();
    const fit = (position: number, space: number) => Math.max(6, Math.min(position, space - 6));
    let left: number;
    let top: number;
    if ('getBoundingClientRect' in anchor) {
        const rect = anchor.getBoundingClientRect();
        left = Math.max(6, rect.right - menu.offsetWidth - shell.left);
        top = rect.bottom + 4 - shell.top;
        if (top + menu.offsetHeight > shell.height - 6) top = Math.max(6, rect.top - shell.top - menu.offsetHeight - 4);
    } else {
        left = fit(anchor.x - shell.left, shell.width - menu.offsetWidth);
        top = fit(anchor.y - shell.top, shell.height - menu.offsetHeight);
    }
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    menu.style.visibility = '';
    if (document.activeElement === trigger || document.activeElement === priorFocus) enabled()[0]?.focus({preventScroll: true});
    menu.addEventListener('keydown', e => {
        if (e.isComposing || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const rows = enabled();
        if (!rows.length) return;
        const index = rows.findIndex(row => row === document.activeElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1
            : (index + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
        e.preventDefault();
        rows[next]?.focus();
    });
    menu.addEventListener('focusout', e => {
        if (e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) {
            queueMicrotask(() => { if (!menu.contains(document.activeElement)) close(); });
        }
    });
    return {element: menu, close};
}
