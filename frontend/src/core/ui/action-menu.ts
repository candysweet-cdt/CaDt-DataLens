import {createButton} from './button.ts';
import {overlayStack} from './overlay-stack.ts';

export type ActionMenuItem = {sep?: boolean; danger?: boolean; title?: string; label?: string; disabled?: boolean; action?: () => void};

/** Simple non-modal action list inside a positioned host; no feature services or global listeners. */
export function openActionMenu(host: HTMLElement, anchor: HTMLElement, items: ActionMenuItem[], options: {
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
        menu.appendChild(createButton({label, appearance: 'plain', disabled: item.disabled,
            className: options.itemClass + (item.danger ? ' danger' : ''), onClick: () => { close(); item.action?.(); }}));
    }
    menu.style.visibility = 'hidden';
    host.appendChild(menu);
    anchor.setAttribute('aria-expanded', 'true');
    const layer = overlayStack.open({kind: 'menu', el: menu, anchor, closeOnOutsideClick: true,
        onClose: () => { close(); return true; }});
    function close() {
        if (closed) return;
        closed = true;
        layer.dispose();
        anchor.setAttribute('aria-expanded', 'false');
        if (menu.contains(document.activeElement) && anchor.isConnected) anchor.focus({preventScroll: true});
        menu.remove();
        options.onClose?.();
    }
    const rect = anchor.getBoundingClientRect();
    const shell = host.getBoundingClientRect();
    const left = Math.max(6, rect.right - menu.offsetWidth - shell.left);
    let top = rect.bottom + 4 - shell.top;
    if (top + menu.offsetHeight > shell.height - 6) top = Math.max(6, rect.top - shell.top - menu.offsetHeight - 4);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    menu.style.visibility = '';
    if (document.activeElement === anchor || document.activeElement === priorFocus) enabled()[0]?.focus({preventScroll: true});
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
