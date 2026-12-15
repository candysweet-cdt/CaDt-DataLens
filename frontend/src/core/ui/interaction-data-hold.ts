// 长按预览的结果显示在原控件下方，不创建页面浮层。
// 键盘和指针共用一条计时路径；页面失焦、滚动、松开和卸载撤销待执行操作。
import {el} from '../dom.ts';
import {createButton} from './button.ts';
import {pressGesture} from './interaction-actions-gesture.ts';

export type LongPressPreviewOptions = {
    label: string;
    /** 字符串只当文本。传工厂时，到达长按时限才计算内容。 */
    preview: string | (() => Node | string);
    delayMs?: number;
    tolerance?: number;
    onPreview?: () => void;
};

export function createLongPressPreview(options: LongPressPreviewOptions) {
    const element = el('div', 'ui-dx ui-dx-hold');
    const button = createButton({label: options.label, className: 'ui-dx-trigger'});
    const fill = el('span', 'ui-dx-fill');
    const result = el('div', 'ui-dx-preview');
    const delay = Number.isFinite(options.delayMs) ? Math.max(1, options.delayMs!) : 650;
    const tolerance = Number.isFinite(options.tolerance) ? Math.max(0, options.tolerance!) : 12;
    let preview = options.preview;
    let pending: AbortController | undefined;
    let timer = 0;
    let pointer: {id: number; x: number; y: number} | undefined;
    const lifetime = new AbortController();
    const {signal} = lifetime;
    result.setAttribute('role', 'status');
    fill.style.setProperty('--ui-dx-delay', delay + 'ms');
    fill.setAttribute('aria-hidden', 'true');
    button.setAttribute('aria-keyshortcuts', 'Space Enter');
    button.append(fill);
    element.append(button, result);

    function clear() {
        pending?.abort();
        pending = undefined;
        window.clearTimeout(timer);
        pointer = undefined;
        fill.classList.remove('is-filling');
        button.removeAttribute('aria-busy');
    }

    function show() {
        cancel();
        if (signal.aborted || button.disabled || !element.isConnected) return;
        const content = typeof preview === 'string' ? preview : preview();
        if (signal.aborted) return;
        result.replaceChildren(content);
        options.onPreview?.();
    }

    function begin() {
        pending = new AbortController();
        document.addEventListener('scroll', cancel, {signal: pending.signal, capture: true});
        button.setAttribute('aria-busy', 'true');
        fill.classList.add('is-filling');
        timer = window.setTimeout(show, delay);
    }

    // 与长按确认、长按步进共享多指、取消和键盘语义。预览另设位移门限。
    const cancel = pressGesture(button, signal, begin, clear);
    button.addEventListener('pointerdown', e => {
        if (pending && !pointer && e.isPrimary && e.button === 0) {
            pointer = {id: e.pointerId, x: e.clientX, y: e.clientY};
        }
    }, {signal});
    button.addEventListener('pointermove', e => {
        if (pointer && pointer.id === e.pointerId && Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) > tolerance) cancel();
    }, {signal});
    button.addEventListener('pointerleave', e => { if (pointer?.id === e.pointerId) cancel(); }, {signal});
    button.addEventListener('contextmenu', e => e.preventDefault(), {signal});
    // 辅助技术发出的无按键 / 指针源的激活也能访问预览。
    button.addEventListener('click', e => { if (e.detail === 0 && !pending) show(); }, {signal});
    return {
        element, button, cancel,
        update(next: LongPressPreviewOptions['preview']) {
            if (signal.aborted) return;
            cancel();
            preview = next;
            result.replaceChildren();
        },
        dispose() {
            cancel();
            lifetime.abort();
            element.remove();
        },
    };
}
