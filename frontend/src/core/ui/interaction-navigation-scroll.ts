// core/ui/interaction-navigation-scroll.ts：仅绑定传入的滚动容器，不监听整个窗口。
// 组件不接管业务列表或路由；dispose 释放局部事件、ResizeObserver 和在途刷新。
import {el} from '../dom.ts';
import {createButton} from './button.ts';
import {createProgressBar} from './progress.ts';

type HeaderOptions = {scroller: HTMLElement; header: HTMLElement; threshold?: number};

function behavior(): ScrollBehavior {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}

function watch(scroller: HTMLElement, refresh: () => void, content: readonly HTMLElement[] = []) {
    let stopped = false;
    let frame = 0;
    const schedule = () => {
        if (!stopped && !frame) frame = requestAnimationFrame(() => {
            frame = 0;
            if (!stopped) refresh();
        });
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(scroller);
    for (const node of content) resize.observe(node);
    scroller.addEventListener('scroll', schedule, {passive: true});
    refresh();
    return () => {
        stopped = true;
        cancelAnimationFrame(frame);
        resize.disconnect();
        scroller.removeEventListener('scroll', schedule);
    };
}

/** 将给定滚动区内的标题随滚动压缩，顶部恢复。在临界点留出回差以避免来回跳变。 */
export function attachStickyHeader({scroller, header, threshold = 35}: HeaderOptions) {
    header.classList.add('ui-nav-sticky');
    const refresh = () => {
        if (!header.classList.contains('ui-nav-sticky')) return;
        const top = scroller.scrollTop;
        if (top <= Math.max(0, threshold * .3)) header.classList.remove('ui-nav-compact');
        else if (top > threshold) header.classList.add('ui-nav-compact');
    };
    const stop = watch(scroller, refresh);
    return {element: header, refresh, dispose() {
        stop();
        header.classList.remove('ui-nav-sticky', 'ui-nav-compact');
    }};
}

/** 向下滚动时给正文让位；键盘进入标题内部时立即恢复。 */
export function attachHideOnScroll({scroller, header, threshold = 70}: HeaderOptions) {
    header.classList.add('ui-nav-autohide');
    let last = scroller.scrollTop;
    const reveal = () => header.classList.remove('ui-nav-away');
    const refresh = () => {
        if (!header.classList.contains('ui-nav-autohide')) return;
        const top = Math.max(0, scroller.scrollTop);
        if (top <= threshold || header.contains(document.activeElement)) reveal();
        else if (Math.abs(top - last) <= 3) return;
        else header.classList.toggle('ui-nav-away', top > last);
        last = top;
    };
    const stop = watch(scroller, refresh);
    header.addEventListener('focusin', reveal);
    return {element: header, refresh, dispose() {
        stop();
        header.removeEventListener('focusin', reveal);
        header.classList.remove('ui-nav-autohide', 'ui-nav-away');
    }};
}

export function createReadingProgress(options: {
    scroller: HTMLElement; content?: HTMLElement; ariaLabel?: string; onChange?: (percent: number) => void;
}) {
    const {scroller} = options;
    const element = el('div', 'ui-nav-reading');
    const bar = createProgressBar();
    bar.element.setAttribute('aria-label', options.ariaLabel ?? '阅读进度');
    const output = el('span');
    output.setAttribute('aria-hidden', 'true');
    element.append(bar.element, output);
    let percent = -1;
    const refresh = () => {
        const max = scroller.scrollHeight - scroller.clientHeight;
        const value = !scroller.clientHeight ? 0 : max <= 0 ? 100 :
            Math.min(100, Math.round(Math.max(0, scroller.scrollTop) / max * 100));
        if (percent === value) return;
        const changed = percent !== -1;
        percent = value;
        bar.setPercent(percent);
        output.textContent = percent + '%';
        if (changed) options.onChange?.(percent);
    };
    const stop = watch(scroller, refresh, options.content ? [options.content] : []);
    return {element, refresh, getPercent: () => percent, dispose() {stop(); element.remove();}};
}

/** sections 按文档顺序传入。offset 取固定标题的占高，标题可变时传回调。 */
export function createScrollSpy(options: {
    scroller: HTMLElement;
    sections: readonly {label: string; target: HTMLElement}[];
    ariaLabel?: string;
    offset?: number | (() => number);
    onChange?: (index: number) => void;
}) {
    const {scroller, sections} = options;
    const element = el('nav', 'ui-nav-spy');
    element.setAttribute('aria-label', options.ariaLabel ?? '章节导航');
    const scope = new AbortController();
    const offset = () => typeof options.offset === 'function' ? options.offset() : options.offset ?? 0;
    const top = () => scroller.getBoundingClientRect().top + scroller.clientTop + offset();
    function goTo(index: number) {
        const section = sections[index];
        if (!section || scope.signal.aborted) return;
        const y = scroller.scrollTop + section.target.getBoundingClientRect().top - top();
        scroller.scrollTo({top: y, behavior: behavior()});
    }
    const buttons = sections.map(({label}, i) => {
        const button = createButton({label, className: 'ui-nav-jump', appearance: 'plain'});
        button.addEventListener('click', () => goTo(i), {signal: scope.signal});
        element.append(button);
        return button;
    });
    let active = -1;
    function refresh() {
        if (!sections.length) return;
        const max = scroller.scrollHeight - scroller.clientHeight;
        const threshold = top() + 6;
        let low = 0, high = sections.length - 1;
        if (max > 0 && scroller.scrollTop >= max - 1) low = high;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (sections[middle].target.getBoundingClientRect().top <= threshold) low = middle;
            else high = middle - 1;
        }
        if (low === active) return;
        const previous = active;
        buttons[previous]?.removeAttribute('aria-current');
        active = low;
        buttons[active].setAttribute('aria-current', 'location');
        if (previous !== -1) options.onChange?.(active);
    }
    const stop = watch(scroller, refresh, sections.map(s => s.target));
    return {element, goTo, refresh, getIndex: () => active, dispose() {scope.abort(); stop(); element.remove();}};
}

export function createSnapCarousel(options: {
    slides: readonly (HTMLElement | string)[]; ariaLabel?: string;
    onChange?: (index: number) => void;
}) {
    const element = el('div', 'ui-nav-gallery');
    const reel = el('div', 'ui-nav-reel');
    const controls = el('div', 'ui-nav-paging');
    const output = el('output');
    const prev = createButton({label: '← 上一张', className: 'ui-nav-jump', appearance: 'plain'});
    const next = createButton({label: '下一张 →', className: 'ui-nav-jump', appearance: 'plain'});
    const count = options.slides.length;
    reel.tabIndex = 0;
    reel.setAttribute('role', 'region');
    reel.setAttribute('aria-roledescription', '轮播');
    reel.setAttribute('aria-label', options.ariaLabel ?? '内容轮播');
    options.slides.forEach((slide, i) => {
        const frame = el('div', 'ui-nav-slide');
        frame.setAttribute('role', 'group');
        frame.setAttribute('aria-label', (i + 1) + ' / ' + count);
        frame.append(slide);
        reel.append(frame);
    });
    controls.append(prev, output, next);
    element.append(reel, controls);
    const scope = new AbortController();
    const {signal} = scope;
    let index = -1;
    function refresh() {
        const current = count ? Math.min(count - 1, Math.round(Math.abs(reel.scrollLeft) / (reel.clientWidth || 1))) : -1;
        if (current === index && output.textContent) return;
        const changed = index !== -1;
        index = current;
        output.textContent = (index + 1) + ' / ' + count;
        prev.disabled = index <= 0;
        next.disabled = index >= count - 1;
        if (changed) options.onChange?.(index);
    }
    function goTo(i: number) {
        if (signal.aborted || i < 0 || i >= count || !Number.isInteger(i)) return;
        const direction = getComputedStyle(reel).direction === 'rtl' ? -1 : 1;
        reel.scrollTo({left: i * reel.clientWidth * direction, behavior: behavior()});
    }
    prev.addEventListener('click', () => goTo(index - 1), {signal});
    next.addEventListener('click', () => goTo(index + 1), {signal});
    reel.addEventListener('keydown', e => {
        if (e.target !== reel || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
        const direction = getComputedStyle(reel).direction === 'rtl' ? -1 : 1;
        if (e.key === 'ArrowRight') goTo(index + direction);
        else if (e.key === 'ArrowLeft') goTo(index - direction);
        else if (e.key === 'Home') goTo(0);
        else if (e.key === 'End') goTo(count - 1);
        else return;
        e.preventDefault();
    }, {signal});
    const stop = watch(reel, refresh);
    return {element, reel, goTo, refresh, getIndex: () => index, dispose() {scope.abort(); stop(); element.remove();}};
}

/** 挂在列表旁边而非覆盖最后一行。使用 append 自动跟随；外部自行渲染时在追加后 notify。 */
export function createNewItemsPill(options: {
    scroller: HTMLElement; threshold?: number; format?: (unread: number) => string;
}) {
    const {scroller} = options;
    const element = el('div', 'ui-nav-unread');
    element.setAttribute('aria-live', 'polite');
    const button = createButton({label: '新消息', className: 'ui-nav-pill', appearance: 'plain'});
    element.append(button);
    const scope = new AbortController();
    const {signal} = scope;
    let temporaryFocus = false;
    const end = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= (options.threshold ?? 3);
    let unread = 0;
    function draw() {
        button.hidden = !unread;
        button.textContent = unread ? options.format?.(unread) ?? '↓ ' + (unread > 99 ? '99+' : unread) + ' 条新消息' : '';
    }
    function refresh() {
        if (unread && end()) {
            unread = 0;
            draw();
        }
    }
    function notify(count = 1) {
        if (signal.aborted || !Number.isSafeInteger(count) || count <= 0) return;
        unread = end() ? 0 : unread + count;
        draw();
    }
    function append(nodes: readonly (string | HTMLElement)[], count = nodes.length) {
        if (signal.aborted) return;
        const follow = end();
        scroller.append(...nodes);
        if (follow) scroller.scrollTop = scroller.scrollHeight;
        notify(count);
    }
    function jump() {
        if (signal.aborted) return;
        if (!scroller.hasAttribute('tabindex') && scroller.tabIndex === -1) {
            scroller.tabIndex = -1;
            temporaryFocus = true;
        }
        scroller.focus({preventScroll: true});
        scroller.scrollTo({top: scroller.scrollHeight, behavior: behavior()});
        refresh();
    }
    button.addEventListener('click', jump, {signal});
    const stop = watch(scroller, refresh);
    draw();
    return {element, button, append, notify, jump, refresh, getUnread: () => unread, dispose() {
        scope.abort();
        stop();
        if (temporaryFocus && scroller.getAttribute('tabindex') === '-1') scroller.removeAttribute('tabindex');
        temporaryFocus = false;
        element.remove();
    }};
}
