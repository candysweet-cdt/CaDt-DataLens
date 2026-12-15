import {iconSvg} from '../icons.ts';

type ButtonBase = {
    /** Additional layout hooks. They never replace the theme's button classes. */
    className?: string;
    /** Use the host layout styles instead of the standard dialog chrome. */
    appearance?: 'plain';
    tip?: string;
    disabled?: boolean;
    onClick?: (event: MouseEvent) => void;
};
export type ButtonOptions = ButtonBase & {
    label: string;
    icon?: string;
    iconSize?: number;
    variant?: 'default' | 'primary' | 'danger';
    size?: 'default' | 'sm';
};
export type IconButtonOptions = ButtonBase & {
    icon: string;
    accessibleName: string;
    variant?: 'ghost' | 'outlined';
    iconSize?: number;
    tone?: 'default' | 'danger';
};

function makeButton(options: ButtonBase, ...styles: string[]): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = [...styles, options.className].filter(Boolean).join(' ');
    button.disabled = !!options.disabled;
    if (options.tip) button.dataset.tip = options.tip;
    if (options.onClick) button.addEventListener('click', options.onClick);
    return button;
}

export function createButton(options: ButtonOptions): HTMLButtonElement {
    if (!options.label?.trim()) throw new TypeError('Button requires a visible label');
    const variant = options.variant === 'primary' || options.variant === 'danger' ? options.variant : '';
    const button = makeButton(options, ...(options.appearance === 'plain' ? [] : ['dlg-btn', variant, options.size === 'sm' ? 'sm' : '']));
    if (options.icon) {
        button.innerHTML = iconSvg(options.icon, options.iconSize ?? 14);
        const text = document.createElement('span');
        text.textContent = options.label;
        button.appendChild(text);
    } else {
        button.textContent = options.label;
    }
    return button;
}

export function createIconButton(options: IconButtonOptions): HTMLButtonElement {
    const name = options.accessibleName?.trim();
    if (!name) throw new TypeError('IconButton requires an accessibleName');
    const base = options.appearance === 'plain' ? '' : options.variant === 'outlined' ? 'dlg-btn sm' : 'dlg-icon-btn';
    const button = makeButton(options, base, options.tone === 'danger' ? 'ap-icon-btn-danger' : '');
    button.setAttribute('aria-label', name);
    button.dataset.tip = options.tip ?? name;
    button.innerHTML = iconSvg(options.icon, options.iconSize ?? 14);
    return button;
}
