// 业务注入副作用；控件只负责交互与反馈。卸载时调用 dispose 断开监听、定时器与待处理结果。
import {el} from '../dom.ts';
import {iconSvg} from '../icons.ts';
import {createButton} from './button.ts';
import {checkDataKeys, dataMovement} from './interaction-data-shared.ts';
import {actionScope, pressGesture} from './interaction-actions-gesture.ts';
export {createSpringSwitch, createNumberStepper, createShortcutKeys} from './interaction-actions-input.ts';

function glyph(name: string) {
    const node = el('span', 'uia-glyph');
    node.setAttribute('aria-hidden', 'true');
    node.innerHTML = iconSvg(name, 16);
    return node;
}

type Result = boolean | void | Promise<boolean | void>;
type FeedbackOptions = {
    pendingLabel?: string;
    successLabel?: string;
    errorLabel?: string;
    resetMs?: number;
    disabled?: boolean;
    onError?: (err: unknown) => void;
    /** 仅显示图标：不渲染可见文字标签，label 作可访问名，状态变化经 aria-label 与隐藏 live 文本播报。 */
    iconOnly?: boolean;
    /** 悬停提示；iconOnly 缺省取 label（仅图标按钮没有可见文案）。 */
    tip?: string;
    /** 追加到按钮上的布局类（不覆盖基类）。 */
    className?: string;
    /** 不套用默认对话框按钮外观（业务自带样式时用）。 */
    appearance?: 'plain';
};
type LoadingOptions = FeedbackOptions & {label: string; run: (signal: AbortSignal) => Result};
type FeedbackPhase = 'idle' | 'pending' | 'success' | 'error';

function feedbackButton(o: LoadingOptions, copy: boolean) {
    const classes = ['uia-button', 'uia-feedback'];
    if (o.iconOnly) classes.push('uia-icon-only');
    if (o.className) classes.push(o.className);
    const element = createButton({
        label: o.label, className: classes.join(' '), disabled: o.disabled, appearance: o.appearance,
        tip: o.tip ?? (o.iconOnly ? o.label : undefined),
    });
    const {signal, animate, dispose} = actionScope(element);
    const labels = {
        idle: o.label, pending: o.pendingLabel ?? (copy ? '复制中' : '处理中'),
        success: o.successLabel ?? (copy ? '已复制' : '已完成'), error: o.errorLabel ?? (copy ? '复制失败' : '重试'),
    };
    // 同格叠放，长标签也不使周围工具栏来回跳；iconOnly 只放图标，文字收进视觉隐藏的 live 文本。
    const faces = new Map<FeedbackPhase, HTMLElement>();
    for (const phase of Object.keys(labels) as FeedbackPhase[]) {
        const face = el('span', 'uia-face');
        const icon = phase === 'success' ? 'check' : phase === 'error' ? 'close' :
            phase === 'idle' && copy ? 'copy' : 'refresh';
        if (o.iconOnly) face.append(glyph(icon), el('span', 'uia-live', labels[phase]));
        else face.append(glyph(icon), el('span', '', labels[phase]));
        faces.set(phase, face);
    }
    element.replaceChildren(...faces.values());
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('aria-atomic', 'true');
    let phase: FeedbackPhase = 'idle', timer = 0;
    function paint(next: FeedbackPhase) {
        phase = next;
        element.dataset.state = next;
        element.setAttribute('aria-busy', String(next === 'pending'));
        element.setAttribute('aria-disabled', String(next === 'pending' || element.disabled));
        // 仅图标模式没有可见文案：按钮可访问名跟随阶段，读屏才拿得到「已复制 / 复制失败」
        if (o.iconOnly) element.setAttribute('aria-label', labels[next]);
        for (const [key, face] of faces) {
            face.style.visibility = next === key ? 'visible' : 'hidden';
            face.setAttribute('aria-hidden', String(next !== key));
        }
        if (next !== 'idle') animate(faces.get(next)!, [{opacity: .45, transform: 'translateY(3px)'}, {opacity: 1, transform: 'none'}], 210);
    }
    element.addEventListener('click', async () => {
        if (phase === 'pending' || element.disabled) return;
        window.clearTimeout(timer);
        paint('pending');
        let ok = false;
        let failure: unknown;
        try { ok = (await o.run(signal)) !== false; }
        catch (error) { failure = error; }
        if (signal.aborted) return;
        paint(ok ? 'success' : 'error');
        const delay = o.resetMs ?? (ok || copy ? 2000 : 0);
        if (delay > 0) timer = window.setTimeout(() => paint('idle'), delay);
        if (!ok) o.onError?.(failure);
    }, {signal});
    signal.addEventListener('abort', () => { window.clearTimeout(timer); paint('idle'); }, {once: true});
    paint('idle');
    return {element, dispose, get state() { return phase; }};
}

/**
 * copy 可直接传宿主的 copyTextToClipboard；按点击时的值复制，不提前取值。
 * 传 iconOnly: true 时只显示状态图标（不渲染可见文字），label 作可访问名。
 */
export function createCopyButton(o: FeedbackOptions & {
    label?: string; text: string | (() => string); copy: (text: string) => boolean | Promise<boolean>;
}) {
    return feedbackButton({...o, label: o.label ?? '复制', run: () => {
        const text = typeof o.text === 'function' ? o.text() : o.text;
        return text ? o.copy(text) : false;
    }}, true);
}

/** run 返回 false 或抛错时显示可重试状态；执行期间不会重复派发。 */
export function createLoadingButton(o: LoadingOptions) {
    return feedbackButton(o, false);
}

/** 只表达长按意图，不宣称后端已成功。确认后锁定，宿主可显式 reset。 */
export function createHoldToConfirm(o: {
    label: string; onConfirm: () => void; durationMs?: number; confirmedLabel?: string; disabled?: boolean;
}) {
    const duration = o.durationMs ?? 1800;
    if (!Number.isFinite(duration) || duration < 1 || duration > 2147483647) throw new RangeError('Invalid hold duration');
    const element = createButton({label: o.label, className: 'uia-button uia-hold', disabled: o.disabled});
    const {signal, dispose} = actionScope(element);
    const fill = el('span', 'uia-fill'), face = el('span', 'uia-hold-label', o.label);
    element.replaceChildren(fill, face);
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('aria-description', '按住 ' + duration / 1000 + ' 秒确认，提前松开或按 Esc 取消');
    let confirmed = false, timer = 0;
    const clear = () => {
        window.clearTimeout(timer);
        fill.style.transitionDuration = '0s';
        fill.style.transform = 'scaleX(0)';
    };
    const cancel = pressGesture(element, signal, () => {
        if (confirmed) return;
        // 先提交初始位置，即使上次取消和下次按下在同一帧内。
        fill.getBoundingClientRect();
        fill.style.transitionDuration = duration + 'ms';
        fill.style.transform = 'scaleX(1)';
        timer = window.setTimeout(() => {
            if (!element.isConnected || element.disabled || signal.aborted || document.hidden) {
                clear();
                return;
            }
            confirmed = true;
            element.setAttribute('aria-disabled', 'true');
            face.textContent = o.confirmedLabel ?? '已确认';
            o.onConfirm();
        }, duration);
    }, () => { if (!confirmed) clear(); });
    function reset() {
        if (signal.aborted) return;
        cancel();
        clear();
        confirmed = false;
        element.removeAttribute('aria-disabled');
        face.textContent = o.label;
    }
    return {element, dispose, reset, get confirmed() { return confirmed; }};
}

/** count 是含当前用户的总数。保存串行化，繁忙时只保留最后意图，失败回滚至最近一次成功。 */
export function createLikeBurst(o: {
    label: string; liked?: boolean; count?: number; save?: (liked: boolean, signal: AbortSignal) => Result;
    onError?: (err: unknown) => void;
}) {
    const element = createButton({label: o.label, className: 'uia-button uia-like'});
    const {signal, animate, dispose} = actionScope(element);
    const star = glyph('star'), count = el('span', 'uia-count');
    element.replaceChildren(star, el('span', '', o.label), count);
    element.setAttribute('aria-live', 'polite');
    let saved = !!o.liked, liked = saved, pending = false;
    const base = Math.max(0, (o.count ?? 0) - Number(saved));
    function sync() {
        element.setAttribute('aria-pressed', String(liked));
        count.textContent = String(base + Number(liked));
    }
    async function persist() {
        if (pending || !o.save) return;
        pending = true;
        element.dataset.state = 'pending';
        while (!signal.aborted && saved !== liked) {
            const intended = liked;
            let ok = false;
            let failure: unknown;
            try { ok = (await o.save(intended, signal)) !== false; }
            catch (error) { failure = error; }
            if (signal.aborted) return;
            if (!ok) {
                liked = saved;
                sync();
                pending = false;
                element.dataset.state = 'error';
                o.onError?.(failure);
                return;
            }
            saved = intended;
        }
        pending = false;
        element.dataset.state = 'success';
    }
    element.addEventListener('click', () => {
        liked = !liked;
        sync();
        if (liked && animate(star, [{transform: 'scale(.8)'}, {transform: 'scale(1.38)'}, {transform: 'none'}], 350)) {
            for (let k = 0; k < 8; k++) {
                const dot = el('i', 'uia-speck');
                star.append(dot);
                const a = k * Math.PI / 4;
                animate(dot, [{opacity: 1, transform: 'scale(1)'}, {opacity: 0,
                    transform: 'translate(' + Math.sin(a) * 26 + 'px,' + Math.cos(a) * 26 + 'px) scale(.25)'}], 410, () => dot.remove());
            }
        }
        void persist();
    }, {signal});
    sync();
    return {element, dispose, get liked() { return liked; }};
}

type ClickOptions = {label: string; icon?: string; disabled?: boolean; onClick?: () => void};

export function createRipple(o: ClickOptions) {
    const element = createButton({label: o.label, icon: o.icon, disabled: o.disabled, className: 'uia-button uia-ripple'});
    const {signal, animate, dispose} = actionScope(element);
    function add(x: number, y: number) {
        const size = 2 * Math.hypot(Math.max(x, element.clientWidth - x), Math.max(y, element.clientHeight - y));
        const ink = el('i', 'uia-ink');
        ink.setAttribute('aria-hidden', 'true');
        Object.assign(ink.style, {width: size + 'px', height: size + 'px', left: (x - size / 2) + 'px', top: (y - size / 2) + 'px'});
        const older = element.querySelectorAll('.uia-ink');
        if (older.length >= 3) older[0].remove();
        element.append(ink);
        animate(ink, [{transform: 'scale(0)', opacity: .36}, {transform: 'scale(1)', opacity: 0}], 550, () => ink.remove());
    }
    element.addEventListener('pointerdown', event => {
        if (event.button !== 0 || element.disabled) return;
        const r = element.getBoundingClientRect();
        add(event.clientX - r.left, event.clientY - r.top);
    }, {signal});
    element.addEventListener('click', event => {
        if (event.detail === 0) add(element.clientWidth / 2, element.clientHeight / 2);
        o.onClick?.();
    }, {signal});
    return {element, dispose};
}

export function createIconMorph(o: {
    label: string; kind: 'play' | 'menu'; pressed?: boolean; onChange?: (pressed: boolean) => void;
}) {
    const element = createButton({label: o.label, className: 'uia-button uia-morph'});
    const {signal, dispose} = actionScope(element);
    const shape = el('span', o.kind === 'play' ? 'uia-play' : 'uia-bars');
    shape.setAttribute('aria-hidden', 'true');
    shape.append(el('i'), el('i'), el('i'));
    element.prepend(shape);
    const setValue = (value: boolean) => element.setAttribute('aria-pressed', String(value));
    setValue(!!o.pressed);
    element.addEventListener('click', () => {
        const next = element.getAttribute('aria-pressed') !== 'true';
        setValue(next);
        o.onChange?.(next);
    }, {signal});
    return {element, setValue, dispose};
}

/** 松开才执行；取消手势不补发 click，保留辅助技术的独立激活。 */
export function createPressDepth(o: ClickOptions) {
    const element = createButton({label: o.label, icon: o.icon, disabled: o.disabled, className: 'uia-button uia-depth'});
    const {signal, dispose} = actionScope(element);
    pressGesture(element, signal, () => { element.dataset.down = 'true'; }, released => {
        delete element.dataset.down;
        if (released) o.onClick?.();
    });
    element.addEventListener('click', e => { if (!e.detail) o.onClick?.(); }, {signal});
    return {element, dispose};
}

/** count 含当前用户；并列保持输入顺序，键盘焦点跟随同一回应。 */
export function createReactionBar(o: {
    label: string; selected?: string | null;
    items: readonly {id: string; label: string; emoji: string; count: number}[];
    onChange?: (selected: string | null) => void;
}) {
    const element = el('div', 'uia-reactions');
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', o.label);
    const {signal, animate, dispose} = actionScope(element);
    const keys = o.items.map(item => item.id);
    checkDataKeys(keys);
    const ids = new Set(keys);
    if (o.selected != null && !ids.has(o.selected)) {
        throw new TypeError('Invalid reaction IDs');
    }
    let selected = o.selected ?? null;
    const rows = o.items.map(({id, label, emoji, count}, index) => {
        const button = createButton({label, className: 'uia-button uia-react'});
        const score = el('span', 'uia-count');
        button.replaceChildren(el('span', '', emoji), score);
        button.addEventListener('click', () => {
            setValue(selected === id ? null : id);
            o.onChange?.(selected);
        }, {signal});
        return {button, score, id, label, index, base: Math.max(0, count - Number(selected === id))};
    });
    const votes = (row: typeof rows[number]) => row.base + Number(row.id === selected);
    const moves = dataMovement();
    signal.addEventListener('abort', moves.cancel, {once: true});
    function paint(moving: boolean) {
        const focused = rows.find(row => row.button === document.activeElement);
        const order = [...rows].sort((a, b) => votes(b) - votes(a) || a.index - b.index);
        for (const row of order) {
            const {button, score, id, label} = row;
            const current = String(votes(row));
            if (score.textContent !== current && moving) {
                animate(score, [{transform: 'translateY(6px)', opacity: 0}, {transform: 'none', opacity: 1}], 210);
            }
            score.textContent = current;
            button.setAttribute('aria-label', label + ' · ' + current);
            button.setAttribute('aria-pressed', String(selected === id));
        }
        order.forEach(({button}, i) => {
            const at = element.children[i];
            if (at !== button) element.insertBefore(button, at ?? null);
        });
        if (focused && focused.button !== document.activeElement) focused.button.focus({preventScroll: true});
    }
    function setValue(value: string | null) {
        if (signal.aborted || selected === value || (value != null && !ids.has(value))) return;
        selected = value;
        moves.reposition(rows.map(row => row.button), () => paint(true), 280);
    }
    paint(false);
    return {element, setValue, dispose, get value() { return selected; }};
}

type Status = {kind: 'idle' | 'busy' | 'done' | 'error'; label: string};

/** 视觉状态立即响应，辅助播报只读稳定后的最新状态。 */
export function createStatusTag(o: Status) {
    const element = el('span', 'uia-status');
    const face = el('span', 'uia-face'), live = el('span', 'uia-live', o.label);
    face.setAttribute('aria-hidden', 'true');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-atomic', 'true');
    element.append(face, live);
    const {signal, animate, dispose} = actionScope(element);
    const icons = {idle: 'minus', busy: 'refresh', done: 'check', error: 'close'};
    let timer = 0;
    function update({kind, label}: Status) {
        if (signal.aborted) return;
        element.dataset.kind = kind;
        face.replaceChildren(glyph(icons[kind]), el('span', '', label));
        animate(face, [{opacity: .3, transform: 'scale(.94)'}, {opacity: 1, transform: 'none'}], 210);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { live.textContent = label; }, 350);
    }
    signal.addEventListener('abort', () => window.clearTimeout(timer), {once: true});
    update(o);
    return {element, update, dispose};
}
