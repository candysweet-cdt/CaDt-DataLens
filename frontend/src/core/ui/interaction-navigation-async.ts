// core/ui/interaction-navigation-async.ts：只表达真实异步状态，进度、文案和分页数据由调用方注入。
// 每次加载都有独立的 AbortSignal；重置、卸载后，晚到的结果不会写回当前列表。
import {el} from '../dom.ts';
import {createButton} from './button.ts';
import {createProgressBar} from './progress.ts';

type Page = {nodes: readonly (string | HTMLElement)[]; cursor: string | null};

/**
 * cursor 从调用方初值开始，返回 null 表示到底。首次可手动调用 load()；
 * 到达阈值滚动预取，失败只接受手动重试。reset 仅重置游标，不清空宿主的列表。
 */
export function createLoadMore(options: {
    scroller: HTMLElement;
    load: (request: {cursor: string | null; signal: AbortSignal}) => Promise<Page>;
    cursor?: string | null;
    threshold?: number;
    onError?: (error: unknown) => void;
}) {
    const {scroller} = options;
    const element = createButton({label: '加载更多', className: 'ui-nav-jump ui-nav-more', appearance: 'plain'});
    element.setAttribute('aria-live', 'polite');
    const scope = new AbortController();
    let cursor = options.cursor ?? null;
    let pending: AbortController | null = null;
    let phase: 'ready' | 'loading' | 'error' | 'end' = 'ready';
    const priorBusy = scroller.getAttribute('aria-busy');
    function draw() {
        element.dataset.phase = phase;
        element.textContent = {ready: '加载更多', loading: '加载中…', error: '加载失败，重试', end: '全部加载完毕'}[phase];
        element.setAttribute('aria-disabled', String(phase === 'loading' || phase === 'end'));
        if (phase === 'loading') scroller.setAttribute('aria-busy', 'true');
        else if (priorBusy === null) scroller.removeAttribute('aria-busy');
        else scroller.setAttribute('aria-busy', priorBusy);
    }
    async function load() {
        if (scope.signal.aborted || pending || phase === 'end') return false;
        const request = new AbortController();
        pending = request;
        phase = 'loading';
        draw();
        try {
            const page = await options.load({cursor, signal: request.signal});
            if (pending !== request || scope.signal.aborted) return false;
            if (page.cursor !== null && page.cursor === cursor) {
                throw new RangeError('Pagination returned the same non-final cursor');
            }
            scroller.append(...page.nodes);
            cursor = page.cursor;
            phase = cursor === null ? 'end' : 'ready';
            return true;
        } catch (error) {
            if (pending !== request || scope.signal.aborted) return false;
            phase = 'error';
            options.onError?.(error);
            return false;
        } finally {
            if (pending === request) {
                pending = null;
                draw();
            }
        }
    }
    function reset(next: string | null = options.cursor ?? null) {
        if (scope.signal.aborted) return;
        const request = pending;
        pending = null;
        cursor = next;
        phase = 'ready';
        draw();
        request?.abort();
    }
    function dispose() {
        if (scope.signal.aborted) return;
        scope.abort();
        pending?.abort();
        pending = null;
        phase = 'ready';
        draw();
        element.remove();
    }
    element.addEventListener('click', () => {void load();}, {signal: scope.signal});
    scroller.addEventListener('scroll', () => {
        const left = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        if (phase === 'ready' && left <= (options.threshold ?? 62)) void load();
    }, {signal: scope.signal, passive: true});
    draw();
    return {element, load, reset, getPhase: () => phase, dispose};
}

/** null 表示总量未知，不虚报进度；已知时沿用唯一进度条实现并按分片显示。 */
export function createProgressHandoff(options: {
    percent?: number | null; ariaLabel?: string; segments?: number; paused?: boolean;
} = {}) {
    const element = el('div', 'ui-nav-handoff');
    const bar = createProgressBar({className: 'ui-nav-meter'});
    bar.element.setAttribute('aria-label', options.ariaLabel ?? '进度');
    const cells = Math.min(100, Math.max(1, Math.round(options.segments ?? 25) || 1));
    bar.element.style.setProperty('--ui-nav-step', 100 / cells + '%');
    const output = el('span');
    output.setAttribute('aria-hidden', 'true');
    element.append(bar.element, output);
    let paused = !!options.paused;
    let percent = options.percent ?? null;
    let disposed = false;
    function draw() {
        const unknown = percent === null || !Number.isFinite(percent);
        element.classList.toggle('ui-nav-paused', paused);
        bar.element.classList.toggle('ui-nav-estimating', unknown);
        if (unknown) {
            // 用原控件内部不可能出现的状态作为交接信号，重回 0% 时也要更新 aria-valuenow。
            bar.element.removeAttribute('aria-valuenow');
        } else {
            bar.setPercent(percent!);
            const p = Math.round(Math.max(0, Math.min(100, percent!)));
            bar.element.setAttribute('aria-valuenow', String(p));
        }
        const label = unknown ? '估算中' : bar.element.getAttribute('aria-valuenow') + '%';
        output.textContent = (paused ? '已暂停 · ' : '') + label;
        bar.element.setAttribute('aria-valuetext', output.textContent);
    }
    function setPercent(next: number | null) {
        if (!disposed) {percent = next; draw();}
    }
    function setPaused(next: boolean) {
        if (!disposed) {paused = next; draw();}
    }
    draw();
    return {element, setPercent, setPaused, dispose() {
        disposed = true;
        element.remove();
    }};
}

/** 连续到达的文本用 append 追加，不重播已有内容。play 可显式重播或更换整段。 */
export function createStreamingText(options: {
    text?: string; interval?: number; onComplete?: (text: string) => void;
} = {}) {
    const element = el('div', 'ui-nav-stream');
    const display = el('span');
    const visible = document.createTextNode('');
    display.append(visible);
    const reserve = el('span', 'ui-nav-reserve');
    reserve.setAttribute('aria-hidden', 'true');
    element.append(reserve, display);
    const interval = Number.isFinite(options.interval) ? Math.max(0, options.interval!) : 53;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;
    let source = '';
    let pending = '';
    let timer = 0;
    let last = 0;
    let disposed = false;
    function finish() {
        if (disposed || !pending) return;
        window.clearTimeout(timer);
        timer = 0;
        pending = '';
        visible.data = source;
        display.classList.remove('ui-nav-writing');
        element.setAttribute('aria-busy', 'false');
        options.onComplete?.(source);
    }
    function tick() {
        if (disposed || !pending) return;
        if (reduced.matches || !interval) return finish();
        const now = performance.now();
        const count = Math.floor((now - last) / interval);
        if (count > 0) {
            let offset = 0, remaining = count;
            // 只取本帧需要的字素，避免对超长文本每帧重新切分全部字符。
            if (segmenter) {
                for (const part of segmenter.segment(pending)) {
                    offset += part.segment.length;
                    if (--remaining === 0) break;
                }
            } else {
                for (const point of pending) {
                    offset += point.length;
                    if (--remaining === 0) break;
                }
            }
            if (offset >= pending.length) return finish();
            visible.appendData(pending.slice(0, offset));
            pending = pending.slice(offset);
            last += count * interval;
        }
        timer = window.setTimeout(tick, Math.max(1, interval - (now - last)));
    }
    function append(chunk: string) {
        if (!chunk || disposed) return;
        const idle = !pending;
        source += chunk;
        pending += chunk;
        reserve.textContent = source;
        if (!idle) return;
        last = performance.now() - interval;
        element.setAttribute('aria-busy', 'true');
        display.classList.add('ui-nav-writing');
        tick();
    }
    function play(text = source) {
        if (disposed) return;
        window.clearTimeout(timer);
        timer = 0;
        visible.data = source = pending = reserve.textContent = '';
        display.classList.remove('ui-nav-writing');
        element.setAttribute('aria-busy', 'false');
        append(text);
    }
    const onMotion = () => {if (reduced.matches) finish();};
    reduced.addEventListener('change', onMotion);
    play(options.text ?? '');
    return {element, play, append, finish, dispose() {
        disposed = true;
        window.clearTimeout(timer);
        reduced.removeEventListener('change', onMotion);
        element.remove();
        display.classList.remove('ui-nav-writing');
        element.setAttribute('aria-busy', 'false');
    }};
}

/** 占位与正文共用网格，快速命中不闪骨架，加载态的正文不可聚焦或点击。 */
export function createSkeletonSwap(options: {
    content: HTMLElement | string; loading?: boolean; delay?: number; lines?: number; ariaLabel?: string;
}) {
    const element = el('div', 'ui-nav-swap');
    const content = el('div', 'ui-nav-content');
    const skeleton = el('div', 'ui-nav-skeleton');
    element.setAttribute('role', 'group');
    if (options.ariaLabel) element.setAttribute('aria-label', options.ariaLabel);
    skeleton.setAttribute('aria-hidden', 'true');
    const lines = Math.max(1, Math.min(24, Math.round(options.lines ?? 3) || 1));
    for (let i = 0; i < lines; i++) skeleton.append(el('i'));
    content.append(options.content);
    element.append(content, skeleton);
    let timer = 0;
    let disposed = false;
    function setLoading(loading: boolean) {
        if (disposed || (element.dataset.phase && content.inert === loading)) return;
        window.clearTimeout(timer);
        content.inert = loading;
        element.setAttribute('aria-busy', String(loading));
        element.dataset.phase = loading ? 'pending' : 'shown';
        if (loading) timer = window.setTimeout(() => {element.dataset.phase = 'skeleton';}, options.delay ?? 145);
    }
    setLoading(options.loading ?? true);
    return {element, content, setLoading, dispose() {
        setLoading(false);
        disposed = true;
        element.remove();
    }};
}
