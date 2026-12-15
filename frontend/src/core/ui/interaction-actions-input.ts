import {el} from '../dom.ts';
import {comboSpecFromText} from '../keymap.ts';
import {createButton, createIconButton} from './button.ts';
import {createSwitch, stepNumber} from './form-controls.ts';
import {abandon, actionScope, pressGesture} from './interaction-actions-gesture.ts';

/** 原生复选框是真源：轻点、甩动、空格只产生一次变更；拖动只预览，失焦不提交。 */
export function createSpringSwitch(o: {
    label: string; checked?: boolean; disabled?: boolean; onChange?: (checked: boolean) => void;
}) {
    const {element, control} = createSwitch({
        checked: o.checked, disabled: o.disabled, attrs: {role: 'switch', 'aria-label': o.label},
    });
    element.classList.add('uia-switch');
    const {signal, dispose} = actionScope(element);
    let pointer: number | undefined, start = false, moved = false;
    let origin = 0, last = 0, time = 0, speed = 0, travel = 0;
    function cancel() {
        const id = pointer;
        pointer = undefined;
        if (id != null && element.hasPointerCapture?.(id)) element.releasePointerCapture(id);
        delete element.dataset.drag;
        element.style.removeProperty('--uia-travel');
    }
    element.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary || pointer != null || control.disabled) return;
        control.focus({preventScroll: true});
        if (signal.aborted || !element.isConnected) return;
        try { element.setPointerCapture(event.pointerId); }
        catch { return; } // 无效指针不进入拖动态。
        pointer = event.pointerId;
        start = control.checked;
        origin = last = event.clientX;
        time = event.timeStamp;
        speed = 0;
        moved = false;
        const rect = element.getBoundingClientRect();
        travel = rect.width - rect.height;
    }, {signal});
    element.addEventListener('pointermove', event => {
        if (pointer !== event.pointerId) return;
        const dx = event.clientX - origin;
        if (!moved && Math.abs(dx) < 3) return;
        moved = true;
        element.dataset.drag = 'true';
        if (event.timeStamp > time) speed = (event.clientX - last) / (event.timeStamp - time);
        time = event.timeStamp;
        last = event.clientX;
        const x = Math.max(0, Math.min(travel, (start ? travel : 0) + dx));
        element.style.setProperty('--uia-travel', x + 'px');
    }, {signal});
    element.addEventListener('pointerup', event => {
        if (pointer !== event.pointerId) return;
        const flick = event.timeStamp - time < 80 && Math.abs(speed) > .35;
        const next = !moved ? !start : flick ? speed > 0 : (start ? travel : 0) + event.clientX - origin >= travel / 2;
        cancel();
        if (control.disabled || control.checked !== start || start === next) return;
        control.checked = next;
        control.dispatchEvent(new Event('input', {bubbles: true}));
        control.dispatchEvent(new Event('change', {bubbles: true}));
    }, {signal});
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
        element.addEventListener(type, e => { if (pointer === e.pointerId) cancel(); }, {signal});
    }
    // 阻止 pointerup 之后 label 的默认转发，再点一次；保留键盘/辅助工具的原生 click。
    element.addEventListener('click', e => { if (e.detail > 0) e.preventDefault(); }, {signal});
    control.addEventListener('keydown', e => {
        if (pointer != null && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancel();
        }
    }, {signal});
    control.addEventListener('change', () => {
        cancel();
        o.onChange?.(control.checked);
    }, {signal});
    control.addEventListener('blur', cancel, {signal});
    abandon(signal, cancel);
    function setValue(value: boolean) {
        cancel();
        control.checked = !!value;
    }
    return {element, control, setValue, dispose};
}

/** 立即走一步，随后加速连发；上/下限、键盘、点击都走同一钳制入口。 */
export function createNumberStepper(o: {
    label: string; min: number; max: number; value: number; step?: number;
    onChange?: (value: number) => void;
}) {
    const {min, max, step = 1} = o;
    // stepNumber 用 toFixed；指数加尾数小数位不能超过 100。
    if (![min, max, step, o.value].every(Number.isFinite) || min > max || step <= 0 || step < 1e-83) {
        throw new RangeError('Invalid number stepper bounds');
    }
    const element = el('span', 'uia-stepper');
    const {signal, animate, dispose} = actionScope(element);
    const control = el('span', 'uia-value');
    control.tabIndex = 0;
    control.setAttribute('role', 'spinbutton');
    control.setAttribute('aria-label', o.label);
    control.setAttribute('aria-valuemin', String(min));
    control.setAttribute('aria-valuemax', String(max));
    const buttons = [-1, 1].map(dir => createIconButton({
        accessibleName: (dir > 0 ? '增加' : '减少') + o.label, icon: dir > 0 ? 'plus' : 'minus',
        appearance: 'plain', className: 'uia-step',
    }));
    element.append(buttons[0], control, buttons[1]);
    let value = min, timer = 0;
    const stop = () => window.clearTimeout(timer);
    function update(next: number, fire: boolean) {
        if (!Number.isFinite(next) || signal.aborted) return;
        const before = value;
        value = Math.min(max, Math.max(min, next));
        control.textContent = String(value);
        control.setAttribute('aria-valuenow', String(value));
        const suffix = min === max ? '固定值' : value === max ? '已达上限' : value === min ? '已达下限' : '';
        control.setAttribute('aria-valuetext', suffix ? value + '，' + suffix : String(value));
        buttons[0].setAttribute('aria-disabled', String(value === min));
        buttons[1].setAttribute('aria-disabled', String(value === max));
        if (!fire) return;
        if (before === value) {
            animate(control, [{transform: 'none'}, {transform: 'translateX(' + (value === min ? -4 : 4) + 'px)'}, {transform: 'none'}], 190);
        } else {
            animate(control, [{opacity: .25, transform: 'translateY(' + (before < value ? 4 : -4) + 'px)'}, {opacity: 1, transform: 'none'}], 180);
            o.onChange?.(value);
        }
    }
    function move(dir: number) {
        // 非整数起点配整数步长（如 0.5 + 1）时保留原偏移，而非进位到 2。
        const raw = Math.min(max, Math.max(min, value + dir * step));
        const rounded = stepNumber(value, dir, step, min, max);
        const tolerance = Math.max(Math.abs(value), step) * Number.EPSILON * 4;
        update(Math.abs(raw - rounded) > tolerance ? Number(raw.toPrecision(15)) : rounded, true);
    }
    let active: HTMLButtonElement | undefined;
    buttons.forEach((button, i) => {
        const dir = i ? 1 : -1;
        let steps = 0;
        function advance() {
            if (!button.isConnected || button.disabled || signal.aborted || active !== button) return;
            const before = value;
            move(dir);
            if (before !== value && value !== (dir > 0 ? max : min) && !signal.aborted && active === button) {
                timer = window.setTimeout(advance, steps++ === 0 ? 410 : Math.max(70, 190 - steps * 17));
            }
        }
        pressGesture(button, signal, () => {
            if (active) return;
            active = button;
            steps = 0;
            advance();
        }, () => {
            if (active !== button) return;
            active = undefined;
            stop();
        });
        button.addEventListener('click', event => { if (!event.detail && !active) move(dir); }, {signal});
    });
    control.addEventListener('keydown', event => {
        if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        switch (event.key) {
            case 'ArrowUp': case 'ArrowRight': move(1); break;
            case 'ArrowDown': case 'ArrowLeft': move(-1); break;
            case 'Home': update(min, true); break;
            case 'End': update(max, true); break;
            default: return;
        }
        event.preventDefault();
    }, {signal});
    const setValue = (next: number) => { stop(); update(next, false); };
    setValue(o.value);
    return {element, control, setValue, dispose, get value() { return value; }};
}

/** 只响应本按钮的按键，不向窗口注册快捷键。组合串和软件的 keymap 使用相同的译名。 */
export function createShortcutKeys(o: {
    keys: readonly string[]; label?: string; onActivate?: () => void;
}) {
    const spec = comboSpecFromText(o.keys.join('+'));
    if (!spec.ok || !spec.modifiers || !spec.key) throw new TypeError(spec.error ?? 'Invalid shortcut');
    const mods = spec.modifiers;
    const labels = [
        ...(mods.ctrl ? ['Ctrl'] : []), ...(mods.alt ? ['Alt'] : []),
        ...(mods.shift ? ['Shift'] : []), ...(mods.meta ? ['Meta'] : []),
        spec.key === ' ' ? 'Space' : spec.key.length === 1 ? spec.key.toUpperCase() : spec.key,
    ];
    const name = o.label ?? labels.join(' + ');
    const element = createButton({label: name, className: 'uia-button uia-shortcut'});
    element.setAttribute('aria-label', name);
    element.setAttribute('aria-keyshortcuts', labels.map(k => k === 'Ctrl' ? 'Control' : k === '+' ? 'Plus' : k).join('+'));
    element.replaceChildren();
    const {signal, dispose} = actionScope(element);
    const caps = labels.map((label, i) => {
        if (i) element.append(el('span', 'uia-key-plus', '+'));
        const key = el('kbd', '', label);
        element.append(key);
        return key;
    });
    let timer = 0, main = false;
    const reset = () => {
        window.clearTimeout(timer);
        main = false;
        caps.forEach(k => { k.dataset.down = 'false'; });
    };
    const isMain = (e: KeyboardEvent) => spec.code && e.code ? spec.code === e.code : e.key.toLowerCase() === spec.key!.toLowerCase();
    function paint(event: KeyboardEvent) {
        const down: Record<string, boolean> = {Ctrl: event.ctrlKey, Alt: event.altKey, Meta: event.metaKey, Shift: event.shiftKey};
        caps.forEach((cap, i) => { cap.dataset.down = String(i === caps.length - 1 ? main : down[labels[i]]); });
    }
    element.addEventListener('keydown', event => {
        if (event.isComposing) return;
        window.clearTimeout(timer);
        const match = isMain(event);
        if (match) main = true;
        paint(event);
        if (match && mods.alt === event.altKey && mods.ctrl === event.ctrlKey && mods.meta === event.metaKey && mods.shift === event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) o.onActivate?.();
        }
    }, {signal});
    element.addEventListener('keyup', event => {
        if (isMain(event)) main = false;
        paint(event);
    }, {signal});
    element.addEventListener('click', () => {
        reset();
        caps.forEach(k => { k.dataset.down = 'true'; });
        timer = window.setTimeout(reset, 230);
        o.onActivate?.();
    }, {signal});
    element.addEventListener('blur', reset, {signal});
    abandon(signal, reset);
    return {element, dispose};
}
