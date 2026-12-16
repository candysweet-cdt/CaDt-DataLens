// interaction-motion.ts：长文折叠、渐进图片、标识带与逐段文字显现。
// 工厂只创建节点，调用方选择挂载位置。数据更新不复建宿主；dispose 负责异步失效和资源释放。
import {el} from '../dom.ts';
import {newId} from '../id.ts';
import {createButton} from './button.ts';
export {createFlightLightbox, type FlightImage, type FlightLightboxOptions} from './interaction-motion-lightbox.ts';
export {createDetentSlider, createSwipeDeck, type DetentSliderOptions, type SwipeDeckOptions} from './interaction-motion-input.ts';

type MotionSettings = {reducedMotion?: boolean};

export type ShowMoreOptions = MotionSettings & {
    /** Plain text or a host-created element. Rich markup is never parsed from strings. */
    content: string | HTMLElement;
    lines?: number;
    expanded?: boolean;
    expandLabel?: string;
    collapseLabel?: string;
    onChange?: (expanded: boolean) => void;
};

export function createShowMore(options: ShowMoreOptions) {
    const element = el('div', 'ui-more'), mask = el('div', 'ui-more-mask'), copy = el('div', 'ui-more-content');
    const lines = Number.isFinite(options.lines) ? Math.max(1, Math.trunc(options.lines!)) : 3;
    const lifetime = new AbortController();
    let expanded = !!options.expanded;
    mask.id = newId('ui-more-');
    if (options.reducedMotion) mask.style.transition = 'none';
    const button = createButton({label: options.expandLabel || '展开全文', appearance: 'plain'});
    button.setAttribute('aria-controls', mask.id);
    function reflow() {
        if (lifetime.signal.aborted) return;
        if (typeof copy.getClientRects !== 'function' || !copy.getClientRects().length) return;
        // 无样式 / 无布局环境（单测桩）：量不到行高就不强行收折，保持全文可见
        if (typeof getComputedStyle !== 'function') return;
        const computed = getComputedStyle(copy);
        const line = parseFloat(computed.lineHeight) || parseFloat(computed.fontSize) * 1.6;
        if (!(line > 0)) return;
        const limit = line * lines, total = copy.scrollHeight;
        button.hidden = total <= limit + 1;
        mask.toggleAttribute('data-collapsed', !expanded && !button.hidden);
        mask.style.height = (expanded || button.hidden ? total : limit) + 'px';
    }
    function paint() {
        button.setAttribute('aria-expanded', String(expanded));
        button.textContent = expanded ? options.collapseLabel || '收起全文' : options.expandLabel || '展开全文';
        reflow();
    }
    function setExpanded(value: boolean) {
        if (lifetime.signal.aborted || expanded === value) return;
        expanded = value;
        paint();
        options.onChange?.(value);
    }
    function setContent(value: string | HTMLElement) {
        if (lifetime.signal.aborted) return;
        copy.replaceChildren(value);
        reflow();
    }
    button.addEventListener('click', () => setExpanded(!expanded), {signal: lifetime.signal});
    // If rich content contains links, tabbing to one must never land in a clipped region.
    copy.addEventListener('focusin', () => {
        if (!button.hidden && !expanded) setExpanded(true);
        mask.scrollTop = 0;
    }, {signal: lifetime.signal});
    mask.append(copy);
    element.append(mask, button);
    setContent(options.content);
    paint();
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(reflow) : null;
    watch?.observe(copy);
    return {
        element, button, setExpanded, setContent, refresh: reflow, get expanded() { return expanded; },
        dispose() { lifetime.abort(); watch?.disconnect(); element.remove(); },
    };
}

export type ProgressiveSource = {src: string; alt: string; placeholder?: string};
export type ProgressiveImageOptions = ProgressiveSource & MotionSettings & {
    fit?: 'cover' | 'contain';
    aspectRatio?: number;
    errorLabel?: string;
    onStateChange?: (state: 'loading' | 'ready' | 'error') => void;
};

export function createProgressiveImage(options: ProgressiveImageOptions) {
    const element = el('div', 'ui-progressive');
    element.setAttribute('role', 'img');
    if (options.aspectRatio && Number.isFinite(options.aspectRatio) && options.aspectRatio > 0)
        element.style.aspectRatio = String(options.aspectRatio);
    if (options.fit === 'contain') element.dataset.fit = 'contain';
    let active: HTMLImageElement | undefined;
    let fade: Animation | undefined;
    let disposed = false;
    let state: 'loading' | 'ready' | 'error' = 'loading';
    function status(value: typeof state) {
        state = value;
        element.dataset.state = value;
        element.setAttribute('aria-busy', String(value === 'loading'));
        options.onStateChange?.(value);
    }
    function release() {
        fade?.cancel();
        fade = undefined;
        if (!active) return;
        active.onload = active.onerror = null;
        active.removeAttribute('src');
        active = undefined;
    }
    function setSource(source: ProgressiveSource) {
        if (disposed) return;
        release();
        element.replaceChildren();
        element.setAttribute('aria-label', source.alt);
        const next = document.createElement('img');
        next.alt = '';
        next.decoding = 'async';
        active = next;
        const low = document.createElement('img');
        if (source.placeholder) {
            low.alt = '';
            low.className = 'ui-progressive-low';
            low.src = source.placeholder;
            element.append(low);
        }
        status('loading');
        if (active !== next) return;
        function finish(ok: boolean) {
            if (next !== active || state !== 'loading') return;
            next.onload = next.onerror = null;
            if (!ok) {
                const message = options.errorLabel || '图片载入失败';
                element.setAttribute('aria-label', [source.alt, message].filter(Boolean).join(' · '));
                element.replaceChildren(el('span', '', message));
                status('error');
                return;
            }
            element.append(next);
            const show = () => { if (active === next) { low.remove(); fade = undefined; } };
            if (options.reducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !next.animate) show();
            else {
                fade = next.animate([{opacity: 0, filter: 'blur(8px)'}, {opacity: 1, filter: 'none'}],
                    {duration: 450, easing: 'ease-out'});
                void fade.finished.then(show, show);
            }
            status('ready');
        }
        if (!source.src.trim()) { finish(false); return; }
        next.onerror = () => finish(false);
        next.src = source.src;
        if (typeof next.decode === 'function') {
            void next.decode().then(() => finish(true), () => finish(next.complete && next.naturalWidth > 0));
        } else {
            next.onload = () => finish(true);
            if (next.complete) finish(next.naturalWidth > 0);
        }
    }
    setSource(options);
    return {
        element, setSource, get state() { return state; },
        dispose() { disposed = true; release(); element.replaceChildren(); element.remove(); },
    };
}

export type LogoMarqueeOptions = MotionSettings & {
    items: readonly string[];
    label: string;
    paused?: boolean;
    durationMs?: number;
};

export function createLogoMarquee(options: LogoMarqueeOptions) {
    const element = el('div', 'ui-marquee'), frame = el('div', 'ui-marquee-frame'), rail = el('div', 'ui-marquee-rail');
    const lifetime = new AbortController();
    const button = createButton({label: '暂停滚动', size: 'sm'});
    frame.setAttribute('role', 'group');
    frame.setAttribute('aria-label', options.label);
    frame.tabIndex = 0;
    frame.append(rail);
    element.append(frame, button);
    if (options.reducedMotion) element.dataset.reduced = 'true';
    if (Number.isFinite(options.durationMs)) rail.style.animationDuration = Math.max(1000, options.durationMs!) + 'ms';
    let paused = false;
    function setPaused(value: boolean) {
        if (lifetime.signal.aborted) return;
        paused = value;
        rail.toggleAttribute('data-paused', value);
        button.textContent = value ? '继续滚动' : '暂停滚动';
    }
    function setItems(items: readonly string[]) {
        if (lifetime.signal.aborted) return;
        const row = el('div', 'ui-marquee-row');
        for (const name of items) row.append(el('span', '', name));
        const repeat = row.cloneNode(true) as HTMLElement;
        repeat.setAttribute('aria-hidden', 'true');
        rail.replaceChildren(row, repeat);
        frame.scrollLeft = 0;
        button.hidden = !items.length;
    }
    button.addEventListener('click', () => setPaused(!paused), {signal: lifetime.signal});
    setPaused(!!options.paused);
    setItems(options.items);
    return {
        element, frame, button, setPaused, setItems, get paused() { return paused; },
        dispose() { lifetime.abort(); rail.style.animation = 'none'; element.remove(); },
    };
}

export type TextRevealOptions = MotionSettings & {
    /** Pass explicit runs to control punctuation and reading cadence; strings use graphemes. */
    text: string | readonly string[];
    intervalMs?: number;
    durationMs?: number;
};

export function createTextReveal(options: TextRevealOptions) {
    const element = el('span', 'ui-text-reveal'), visual = el('span', 'ui-text-reveal-visual');
    const accessible = el('span', 'ui-reveal-readable');
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const lifetime = new AbortController();
    visual.setAttribute('aria-hidden', 'true');
    element.append(accessible, visual);
    let effects: Animation[] = [];
    function cancel() {
        for (const effect of effects) effect.cancel();
        effects = [];
    }
    function replay() {
        cancel();
        if (lifetime.signal.aborted || options.reducedMotion || motion.matches || !visual.animate) return;
        const interval = Number.isFinite(options.intervalMs) ? Math.max(0, options.intervalMs!) : 78;
        const duration = Number.isFinite(options.durationMs) ? Math.max(0, options.durationMs!) : 390;
        effects = Array.from(visual.children, (child, i) => child.animate([
            {opacity: 0, transform: 'translateY(.45em)', filter: 'blur(3px)'},
            {opacity: 1, transform: 'none', filter: 'none'},
        ], {duration, delay: i * interval, easing: 'ease-out', fill: 'backwards'}));
    }
    function setText(text: string | readonly string[]) {
        if (lifetime.signal.aborted) return;
        cancel();
        const value = typeof text === 'string' ? text : text.join('');
        accessible.textContent = value;
        visual.replaceChildren();
        // Avoid manufacturing thousands of animation objects for arbitrary pasted text.
        if (value.length > 4096 || (typeof text === 'string' && !Intl.Segmenter)) {
            visual.textContent = value;
            return;
        }
        const runs = typeof text === 'string' ?
            Array.from(new Intl.Segmenter(undefined, {granularity: 'grapheme'}).segment(text), entry => entry.segment) : text;
        if (runs.length > 96) { visual.textContent = value; return; }
        for (const run of runs) visual.append(el('span', '', run));
        replay();
    }
    motion.addEventListener('change', () => { if (motion.matches) cancel(); }, {signal: lifetime.signal});
    setText(options.text);
    return {
        element, replay, setText,
        dispose() { lifetime.abort(); cancel(); element.remove(); },
    };
}
