// interaction-motion-lightbox.ts：可选的全窗口飞行画廊；与只覆盖宿主的 createImageLightbox 分工。
// 缩略图归调用方；画廊只持有独立图片和对话框，所有关闭路径释放弹层、监听与动画。
import {el} from '../dom.ts';
import {createIconButton} from './button.ts';
import {overlayStack} from './overlay-stack.ts';
import {createPhotoFlight} from './interaction-motion-flight.ts';

export type FlightImage = {src: string; alt: string; thumbnail?: HTMLImageElement};
export type FlightLightboxOptions = {
    images: readonly FlightImage[];
    label?: string;
    reducedMotion?: boolean;
    onChange?: (index: number) => void;
    onClose?: () => void;
};

function createFlightView(labels: FlightLightboxOptions) {
    const element = document.createElement('dialog');
    element.className = 'ui-flight';
    element.setAttribute('aria-label', labels.label || '图片查看');
    const shade = el('div', 'ui-flight-shade'), frame = el('div', 'ui-flight-stage');
    shade.setAttribute('aria-hidden', 'true');
    frame.tabIndex = 0;
    frame.setAttribute('role', 'group');
    frame.setAttribute('aria-label', '图片缩放区域');
    const controls = el('div', 'ui-flight-controls'), meter = el('output'), caption = el('span', 'ui-flight-caption');
    const button = (icon: string, accessibleName: string) => createIconButton({icon, accessibleName, appearance: 'plain'});
    const prev = button('chevron-left', '上一张'), next = button('chevron-right', '下一张');
    prev.hidden = next.hidden = labels.images.length < 2;
    const zoomOut = button('minus', '缩小'), zoomIn = button('plus', '放大'), quit = button('close', '关闭');
    controls.append(prev, zoomOut, meter, zoomIn, next, quit);
    caption.setAttribute('role', 'status');
    element.append(shade, frame, caption, controls);
    const flight = createPhotoFlight({element, shade, frame, controls, reducedMotion: labels.reducedMotion});
    return {element, shade, frame, meter, controls, caption, prev, next, zoomOut, zoomIn, quit, flight};
}

function bindFlightView(view: ReturnType<typeof createFlightView>, ops: {
    change: (delta: number) => void; zoomBy: (delta: number, absolute?: boolean) => void; close: () => void;
}, signal: AbortSignal) {
    const {element, frame, controls, shade, prev, next, zoomIn, zoomOut, quit} = view;
    const {change, zoomBy, close} = ops;
    prev.addEventListener('click', () => change(-1), {signal});
    next.addEventListener('click', () => change(1), {signal});
    zoomIn.addEventListener('click', () => zoomBy(.5), {signal});
    zoomOut.addEventListener('click', () => zoomBy(-.5), {signal});
    quit.addEventListener('click', close, {signal});
    element.addEventListener('cancel', e => { e.preventDefault(); close(); }, {signal});
    let blank = false;
    const background = (t: EventTarget | null) => t === element || t === shade || t === frame;
    element.addEventListener('pointerdown', e => { blank = background(e.target); }, {signal});
    element.addEventListener('click', e => {
        if (blank && background(e.target)) close();
        blank = false;
    }, {signal});
    element.addEventListener('keydown', e => {
        if (e.isComposing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === 'Tab') {
            const items = [frame, ...controls.querySelectorAll<HTMLButtonElement>('button:not([hidden]):enabled')];
            const at = items.findIndex(item => item === document.activeElement);
            if (at === -1 || (e.shiftKey ? at === 0 : at === items.length - 1)) {
                e.preventDefault();
                (e.shiftKey ? items.at(-1) : items[0])?.focus({preventScroll: true});
            }
            return;
        }
        if (e.key === 'ArrowLeft') change(-1);
        else if (e.key === 'ArrowRight') change(1);
        else if (e.key === '+' || e.key === '=') zoomBy(.5);
        else if (e.key === '-') zoomBy(-.5);
        else if (e.key === '0') zoomBy(1, true);
        else return;
        e.preventDefault();
    }, {signal});
    frame.addEventListener('wheel', e => {
        e.preventDefault();
        if (e.deltaY) zoomBy(e.deltaY < 0 ? .25 : -.25);
    }, {passive: false, signal});
}

export function createFlightLightbox(options: FlightLightboxOptions) {
    const images = options.images.slice();
    if (!images.length || images.some(item => !item.src.trim())) throw new TypeError('灯箱需要有效的图片地址');
    const view = createFlightView(options);
    const {element, frame, meter, caption, flight} = view;
    const lifetime = new AbortController();
    let session: AbortController | undefined, stack: ReturnType<typeof overlayStack.open> | undefined;
    let opener: HTMLElement | null = null, origin: HTMLImageElement | null = null;
    let image = document.createElement('img');
    let index = 0, initial = 0, zoom = 1, x = 0, y = 0;
    let drag: {id: number; x: number; y: number} | null = null;

    function scale(value: number) {
        zoom = Math.max(1, Math.min(value, 4));
        const bx = image.clientWidth * (zoom - 1) / 2, by = image.clientHeight * (zoom - 1) / 2;
        x = Math.max(-bx, Math.min(x, bx));
        y = Math.max(-by, Math.min(y, by));
        image.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')';
        frame.dataset.zoomed = String(zoom > 1);
        meter.textContent = Math.round(zoom * 100) + '%';
    }
    function zoomBy(by: number, absolute = false) {
        if (!stack || element.dataset.phase === 'closing') return;
        flight.finish();
        scale(absolute ? by : zoom + by);
    }
    function releaseImage() {
        image.onload = image.onerror = image.ondblclick = null;
        image.onpointerdown = image.onpointermove = image.onpointercancel = image.onlostpointercapture = null;
        image.removeAttribute('src');
        drag = null;
    }
    function fit(target?: HTMLImageElement | null) {
        const ratio = target?.naturalWidth && target.naturalHeight ? target.naturalWidth / target.naturalHeight : 1;
        frame.style.aspectRatio = String(ratio);
        frame.style.width = 'min(95%, 1200px, calc((100dvh - 7rem) * ' + ratio + '))';
    }
    function choose(i: number) {
        releaseImage();
        index = i;
        const item = images[index];
        const current = document.createElement('img');
        image = current;
        image.alt = item.alt;
        image.draggable = false;
        frame.replaceChildren(image);
        const title = [item.alt, (index + 1) + ' / ' + images.length].filter(Boolean).join(' · ');
        caption.textContent = title;
        image.onload = () => {
            if (image !== current || element.dataset.phase === 'closing') return;
            fit(current);
            scale(zoom);
        };
        image.onerror = () => {
            if (image !== current || element.dataset.phase === 'closing') return;
            caption.textContent = '无法显示 · ' + title;
            flight.finish();
        };
        image.src = item.src;
        fit(image.naturalWidth ? image : index === initial ? origin : item.thumbnail);
        image.ondblclick = () => zoomBy(zoom === 1 ? 2 : 1, true);
        image.onpointerdown = e => {
            if (element.dataset.phase !== 'open' || e.button !== 0 || zoom === 1 || !e.isPrimary) return;
            image.setPointerCapture(e.pointerId);
            drag = {id: e.pointerId, x: e.clientX - x, y: e.clientY - y};
        };
        image.onpointermove = e => {
            if (drag?.id !== e.pointerId) return;
            x = e.clientX - drag.x;
            y = e.clientY - drag.y;
            scale(zoom);
        };
        image.onpointercancel = image.onlostpointercapture = () => { drag = null; };
        scale(1);
    }
    function select(i: number) {
        if (!stack || element.dataset.phase === 'closing' || !Number.isInteger(i)) return;
        const next = ((i % images.length) + images.length) % images.length;
        if (next === index) return;
        flight.finish();
        choose(next);
        options.onChange?.(index);
    }
    function settleClosed(restore: boolean) {
        const wasOpen = !!stack;
        stack?.dispose();
        stack = undefined;
        session?.abort();
        session = undefined;
        flight.stop();
        element.dataset.phase = 'closed';
        if (element.open) element.close();
        releaseImage();
        if (restore && opener?.isConnected) opener.focus({preventScroll: true});
        origin = opener = null;
        if (wasOpen && restore) options.onClose?.();
    }
    function close() {
        if (!stack || element.dataset.phase === 'closing') return;
        drag = null;
        const anchor = index === initial && origin?.isConnected ? origin : images[index].thumbnail ?? null;
        flight.play(image, anchor, true, () => settleClosed(true));
    }
    function open(i = 0, trigger?: HTMLElement) {
        if (lifetime.signal.aborted || !Number.isInteger(i) || !images[i]) return;
        if (stack && element.dataset.phase !== 'closing') { select(i); return; }
        if (stack) settleClosed(false);
        if (!element.isConnected) document.body.append(element);
        initial = i;
        opener = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        origin = trigger instanceof HTMLImageElement ? trigger : trigger?.querySelector('img') ?? images[i].thumbnail ?? null;
        choose(i);
        element.showModal();
        stack = overlayStack.open({id: 'flight-lightbox', kind: 'lightbox', el: element,
            onClose: () => { close(); return true; }});
        session = new AbortController();
        window.addEventListener('resize', () => scale(zoom), {signal: session.signal});
        frame.focus({preventScroll: true});
        flight.play(image, origin, false, () => { element.dataset.phase = 'open'; });
        options.onChange?.(index);
    }
    // A queued native close event from an earlier lifetime must not close a just reopened gallery.
    element.addEventListener('close', () => { if (!element.open && stack) settleClosed(true); }, {signal: lifetime.signal});
    bindFlightView(view, {change: delta => select(index + delta), zoomBy, close}, lifetime.signal);
    return {
        element, open, close, select, isOpen: () => !!stack, get index() { return index; },
        dispose() { lifetime.abort(); settleClosed(false); element.remove(); },
    };
}
