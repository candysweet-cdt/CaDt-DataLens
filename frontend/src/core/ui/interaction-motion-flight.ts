// interaction-motion-flight.ts：只借用缩略图坐标，不搬走调用方的节点。
// 飞行层与终点舞台平级，避免飞行前半段被舞台裁掉。关闭可反向接续尚未结束的展开。
import {el} from '../dom.ts';
import {photoGeometry, photoTransform, photoMask, blendGeometry, type PhotoGeometry} from './interaction-motion-geometry.ts';

type FlightParts = {
    element: HTMLDialogElement;
    shade: HTMLElement;
    frame: HTMLElement;
    controls: HTMLElement;
    reducedMotion?: boolean;
};

export function createPhotoFlight({element, shade, frame, controls, reducedMotion}: FlightParts) {
    const layer = el('div', 'ui-flight-layer'), clone = document.createElement('img');
    layer.hidden = true;
    layer.setAttribute('aria-hidden', 'true');
    clone.alt = '';
    clone.draggable = false;
    layer.append(clone);
    element.append(layer);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let flight: {from: PhotoGeometry; to: PhotoGeometry; clock: Animation} | null = null;
    let original: HTMLImageElement | null = null;
    let timer = 0;
    const effects: Animation[] = [];
    let current: (() => void) | null = null;

    function clear() {
        current = null;
        clearTimeout(timer);
        for (const effect of effects) effect.cancel();
        effects.length = 0;
        flight = null;
        layer.hidden = true;
        clone.removeAttribute('src');
        frame.removeAttribute('data-flight-clone');
        original?.removeAttribute('data-ui-flight-origin');
        original = null;
    }
    function stamp() {
        const vv = window.visualViewport;
        return [innerWidth, innerHeight, vv?.offsetLeft, vv?.offsetTop, vv?.scale].join(':');
    }
    function observe(out: boolean, finish: () => void, signal: AbortSignal) {
        const size = stamp();
        const resize = () => { if (stamp() !== size) finish(); };
        window.addEventListener('resize', resize, {signal});
        window.visualViewport?.addEventListener('resize', resize, {signal});
        document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); }, {signal});
        motion.addEventListener('change', () => { if (motion.matches) finish(); }, {signal});
        // WebView2 may deliver scrollIntoView's old notification after an already measured open.
        document.addEventListener('scroll', event => {
            const target = event.target;
            if (!original || !flight || !(target === document || (target instanceof Element && target.contains(original)))) return;
            const now = photoGeometry(original)?.clip, end = (out ? flight.to : flight.from).clip;
            if (!now || Math.abs(now.left - end.left) > .5 || Math.abs(now.top - end.top) > .5 ||
                Math.abs(now.width - end.width) > .5 || Math.abs(now.height - end.height) > .5) finish();
        }, {signal, capture: true});
    }
    let watching: AbortController | undefined;
    function stop() {
        watching?.abort();
        watching = undefined;
        clear();
    }

    function play(image: HTMLImageElement, anchor: HTMLImageElement | null, out: boolean, done: () => void) {
        const origin = anchor && anchor.naturalWidth ? photoGeometry(anchor) : null;
        const stage = flight ? blendGeometry(flight.from, flight.to, flight.clock.effect?.getComputedTiming().progress ?? 0)
            : photoGeometry(image);
        const shadeFrom = out ? Number(getComputedStyle(shade).opacity) : 0;
        const controlsFrom = out ? Number(getComputedStyle(controls).opacity) : 0;
        stop();
        element.dataset.phase = out ? 'closing' : 'opening';
        if (reducedMotion || motion.matches || document.hidden || !clone.animate) {
            done();
            return;
        }
        const duration = out ? 330 : 420;
        const easing = out ? 'cubic-bezier(.38,.02,.47,.99)' : 'cubic-bezier(.16,.76,.25,1)';
        const opts: KeyframeAnimationOptions = {duration, easing, fill: 'both'};
        const from = out ? stage : origin, to = out ? origin ?? stage : stage;
        let clock: Animation;
        if (from && to && (image.naturalWidth || anchor?.naturalWidth)) {
            original = origin ? anchor : null;
            original?.setAttribute('data-ui-flight-origin', '');
            layer.hidden = false;
            frame.setAttribute('data-flight-clone', '');
            const bounds = layer.getBoundingClientRect();
            clone.src = image.naturalWidth ? image.src : anchor!.currentSrc || anchor!.src;
            const paths = [photoMask(from, bounds), photoMask(to, bounds)];
            const transforms = [photoTransform(from, bounds, clone), photoTransform(to, bounds, clone)];
            layer.style.clipPath = paths[0];
            clone.style.transform = transforms[0];
            clock = clone.animate(transforms.map((transform, i) => ({transform, opacity: !origin && i === 1 ? 0 : 1})), opts);
            effects.push(clock, layer.animate(paths.map(clipPath => ({clipPath})), opts));
            flight = {from, to, clock};
        } else {
            clock = frame.animate([{opacity: out ? 1 : 0}, {opacity: out ? 0 : 1}], opts);
            effects.push(clock);
        }
        effects.push(shade.animate([{opacity: shadeFrom}, {opacity: out ? 0 : 1}], opts));
        effects.push(controls.animate([{opacity: controlsFrom},
            {opacity: out ? 0 : controlsFrom, offset: out ? .38 : .24}, {opacity: out ? 0 : 1}], opts));
        const finish = () => {
            if (current !== finish) return;
            stop();
            done();
        };
        current = finish;
        watching = new AbortController();
        observe(out, finish, watching.signal);
        // Timers still run in a background Windows WebView whose compositor has paused.
        timer = window.setTimeout(finish, duration + 80);
        void clock.finished.then(finish, finish);
    }
    return {play, finish: () => current?.(), stop};
}
