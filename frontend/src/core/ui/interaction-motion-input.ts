// interaction-motion-input.ts：刻度吸附只接管指针拖动，键盘仍可逐步微调。
// 卡片筛选在落定时发一次决策；切换数据和销毁会中止未完成的手势。
import {el} from '../dom.ts';
import {createButton} from './button.ts';
import {createSlider} from './form-controls.ts';

export type DetentSliderOptions = {
    label: string;
    min: number;
    max: number;
    stops: readonly number[];
    value?: number;
    step?: number;
    /** Radius in value units to enter / leave a stop. */
    snap?: number;
    release?: number;
    format?: (value: number) => string;
    disabled?: boolean;
    onInput?: (value: number) => void;
    onChange?: (value: number) => void;
};

export function createDetentSlider(options: DetentSliderOptions) {
    const {min, max, step, format = String} = options;
    if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max ||
        (step !== undefined && (!Number.isFinite(step) || step <= 0))) throw new RangeError('无效的滑杆区间或步长');
    const snap = options.snap ?? (max - min) / 50;
    const release = options.release ?? snap * 5 / 3;
    if (!Number.isFinite(snap) || !Number.isFinite(release) || snap < 0 || release < snap)
        throw new RangeError('释放距离不能小于吸附距离');
    const stops = [...new Set(options.stops)].sort((a, b) => a - b);
    if (stops.some(n => !Number.isFinite(n) || n < min || n > max ||
        (step && Math.abs((n - min) / step - Math.round((n - min) / step)) > 1e-7)))
        throw new RangeError('刻度必须在有效区间内且与步长对齐');

    const element = el('div', 'ui-detents'), keys = el('div', 'ui-detent-keys');
    const lifetime = new AbortController(), {signal} = lifetime;
    const slider = createSlider({min, max, step, value: options.value, disabled: options.disabled, showValue: false});
    const control = slider.control, output = el('output');
    if (step === undefined && stops.some(n => !Number.isInteger(n))) {
        control.step = 'any';
        slider.setValue(options.value ?? min);
    }
    control.setAttribute('aria-label', options.label);
    element.append(output, slider.element, keys);

    let pointer: number | null = null, lock: number | undefined;
    function releasePointer() {
        lock = undefined;
        pointer = null;
    }
    const buttons = stops.map(n => {
        const button = createButton({label: format(n), disabled: options.disabled, appearance: 'plain'});
        button.addEventListener('click', () => {
            if (control.disabled || slider.value === n) return;
            setValue(n);
            options.onInput?.(slider.value);
            if (!signal.aborted) options.onChange?.(slider.value);
        }, {signal});
        keys.append(button);
        return button;
    });
    function paint() {
        const n = slider.value;
        output.textContent = options.label + ' ' + format(n);
        control.setAttribute('aria-valuetext', format(n));
        buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(stops[i] === n)));
    }
    function setValue(value: number) {
        if (signal.aborted) return;
        releasePointer();
        slider.setValue(value);
        paint();
    }
    function snapNear(value: number) {
        if (lock !== undefined && Math.abs(value - lock) > release) lock = undefined;
        if (lock === undefined) {
            let best = snap;
            for (const stop of stops) {
                const distance = Math.abs(stop - value);
                if (distance <= best) { lock = stop; best = distance; }
            }
        }
        if (lock !== undefined) slider.setValue(lock);
    }
    control.addEventListener('pointerdown', e => {
        if (!control.disabled && e.isPrimary && e.button === 0) pointer = e.pointerId;
    }, {signal});
    const end = (e: PointerEvent) => { if (e.pointerId === pointer) releasePointer(); };
    window.addEventListener('pointerup', end, {signal, capture: true});
    window.addEventListener('pointercancel', end, {signal, capture: true});
    window.addEventListener('blur', releasePointer, {signal});
    control.addEventListener('keydown', releasePointer, {signal});
    control.addEventListener('blur', releasePointer, {signal});
    control.addEventListener('input', () => {
        if (pointer !== null) snapNear(slider.value);
        paint();
        options.onInput?.(slider.value);
    }, {signal});
    control.addEventListener('change', () => options.onChange?.(slider.value), {signal});
    paint();
    return {
        element, control, setValue, get value() { return slider.value; },
        setDisabled(value: boolean) {
            if (signal.aborted) return;
            releasePointer();
            control.disabled = value;
            for (const button of buttons) button.disabled = value;
        },
        dispose() { lifetime.abort(); element.remove(); },
    };
}

export type SwipeDeckOptions<T> = {
    items: readonly T[];
    /** Static card content. Buttons, focus and lifecycle belong to the deck. */
    render: (item: T, index: number) => Node | string;
    label?: string;
    threshold?: number;
    skipLabel?: string;
    keepLabel?: string;
    resetLabel?: string;
    reducedMotion?: boolean;
    onDecision?: (item: T, keep: boolean, index: number) => void;
    onComplete?: (kept: readonly T[]) => void;
};

export function createSwipeDeck<T>(options: SwipeDeckOptions<T>) {
    const element = el('div', 'ui-swipe'), stack = el('div', 'ui-swipe-stack'), card = el('div', 'ui-swipe-card');
    const status = el('div', 'ui-swipe-status'), controls = el('div', 'ui-swipe-controls');
    const skip = createButton({label: options.skipLabel || '跳过', icon: 'chevron-left'});
    const keep = createButton({label: options.keepLabel || '保留', icon: 'chevron-right'});
    const again = createButton({label: options.resetLabel || '重新筛选'});
    const lifetime = new AbortController(), {signal} = lifetime;
    const threshold = Number.isFinite(options.threshold) ? Math.max(1, options.threshold!) : 60;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let items = options.items.slice();
    let index = 0, start = 0, pointer: number | null = null;
    let effect: Animation | null = null;
    const selected: T[] = [];
    let version = 0;
    if (options.reducedMotion) card.style.transition = 'none';
    card.tabIndex = 0;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', options.label || '左右滑动筛选');
    card.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
    status.setAttribute('role', 'status');
    stack.append(card);
    controls.append(skip, keep, again);
    element.append(stack, status, controls);
    function stopDrag() {
        const id = pointer;
        pointer = null;
        if (id !== null && card.hasPointerCapture(id)) card.releasePointerCapture(id);
        card.removeAttribute('data-dragging');
        card.style.transform = '';
    }
    function paint() {
        const finished = index >= items.length;
        const focused = element.contains(document.activeElement);
        stack.hidden = skip.hidden = keep.hidden = finished;
        again.hidden = !finished || !items.length;
        card.replaceChildren();
        if (!finished) card.append(options.render(items[index], index));
        const progress = finished ? items.length ? '筛选完成' : '暂无内容' : (index + 1) + ' / ' + items.length;
        status.textContent = progress + ' · 已保留 ' + selected.length;
        if (focused && finished) again.focus({preventScroll: true});
    }
    function reset(next: readonly T[] = items) {
        if (signal.aborted) return;
        ++version;
        effect?.cancel();
        effect = null;
        stopDrag();
        items = next.slice();
        selected.length = index = 0;
        paint();
    }
    function decide(accepted: boolean) {
        if (effect || signal.aborted || index >= items.length) return;
        const current = version;
        const initial = card.style.transform || 'none';
        stopDrag();
        const complete = () => {
            if (signal.aborted || current !== version) return;
            effect = null;
            const at = index++, item = items[at];
            if (accepted) selected.push(item);
            paint();
            options.onDecision?.(item, accepted, at);
            if (current === version && at + 1 === items.length) options.onComplete?.(selected.slice());
        };
        if (options.reducedMotion || motion.matches || !card.animate || document.hidden) { complete(); return; }
        effect = card.animate([{transform: initial}, {opacity: 0,
            transform: 'translateX(' + (accepted ? 65 : -65) + '%) rotate(' + (accepted ? 15 : -15) + 'deg)'}], {duration: 160});
        void effect.finished.then(complete, () => { if (current === version) effect = null; });
    }
    card.addEventListener('pointerdown', e => {
        if (effect || pointer !== null || !e.isPrimary || e.button !== 0 || index >= items.length) return;
        card.setPointerCapture(e.pointerId);
        pointer = e.pointerId;
        start = e.clientX;
        card.setAttribute('data-dragging', '');
    }, {signal});
    card.addEventListener('pointermove', e => {
        if (pointer !== e.pointerId) return;
        const dx = Math.max(-140, Math.min(140, e.clientX - start));
        card.style.transform = 'translateX(' + dx + 'px) rotate(' + dx / 13 + 'deg)';
    }, {signal});
    card.addEventListener('pointerup', e => {
        if (pointer !== e.pointerId) return;
        const dx = e.clientX - start;
        if (Math.abs(dx) >= threshold) decide(dx > 0);
        else stopDrag();
    }, {signal});
    const lost = (e: PointerEvent) => { if (pointer === e.pointerId) stopDrag(); };
    card.addEventListener('pointercancel', lost, {signal});
    card.addEventListener('lostpointercapture', lost, {signal});
    card.addEventListener('dragstart', e => e.preventDefault(), {signal});
    window.addEventListener('blur', stopDrag, {signal});
    motion.addEventListener('change', () => { if (motion.matches) effect?.finish(); }, {signal});
    card.addEventListener('keydown', e => {
        if (e.target !== card || e.isComposing || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        if (!e.repeat) decide(e.key === 'ArrowRight');
    }, {signal});
    skip.addEventListener('click', () => decide(false), {signal});
    keep.addEventListener('click', () => decide(true), {signal});
    again.addEventListener('click', () => { reset(); card.focus({preventScroll: true}); }, {signal});
    paint();
    return {
        element, card, decide, reset, get index() { return index; }, get kept() { return selected.slice(); },
        dispose() { ++version; lifetime.abort(); effect?.cancel(); stopDrag(); element.remove(); },
    };
}
