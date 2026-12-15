import {Button} from '../../src/core/ui/public.ts';
export interface LabContext {
    signal: AbortSignal;
    registerOverlay?: (options: {
        kind: 'modal' | 'lightbox' | 'popover' | 'menu';
        element: HTMLElement;
        close: (restoreFocus?: boolean) => void;
        anchor?: HTMLElement;
        outside?: boolean;
        alive?: () => boolean;
    }) => () => void;
    copyExample?: (value: string) => Promise<boolean>;
    reduced(): boolean;
    announce(text: string): void;
}
export interface Demo {
    id: string;
    title: string;
    hint: string;
    gap?: string;
    mount(host: HTMLElement, ctx: LabContext): void;
}
export function btn(label: string, handler?: (e: MouseEvent) => void, cls = '') {
    return Button({label, onClick:handler, appearance:'plain', className:'lab-button ' + cls});
}
export function el<K extends keyof HTMLElementTagNameMap>(tag:K, cls='', txt='') {
    const node = document.createElement(tag);
    if (cls) node.className=cls;
    if (txt) node.textContent=txt;
    return node;
}
export function described<T extends HTMLElement>(node: T, label:string) {
    node.setAttribute('aria-label',label);
    return node;
}
