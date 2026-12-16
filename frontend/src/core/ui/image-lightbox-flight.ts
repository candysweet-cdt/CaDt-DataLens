// core/ui/image-lightbox-flight.ts：容器内图片灯箱的原位展开 / 缩回飞行。
// 复用 interaction-motion-geometry 的视口几何，飞行克隆层只借用缩略图坐标、不搬动调用方节点；
// 裁剪限定在灯箱 root 矩形内（不越出宿主面板），无法测量 / 减弱动效时安静跳过。

import {photoGeometry, photoMask, photoTransform, type PhotoGeometry} from './interaction-motion-geometry.ts';

export interface LightboxFlightRequest {
    /** 飞行结束（播完 / 跳过 / 被 stop 取消）后调用一次 */
    onDone: () => void;
    /** 灯箱里最终 / 当前显示的图片 */
    stageImg: HTMLImageElement;
    /** 来源缩略图；空或不可见时不播动画，直接 onDone */
    origin: HTMLImageElement | null;
    src: string;
    /** true = 关闭缩回来源；false = 打开从来源展开 */
    out: boolean;
}

type Box = {left: number; top: number; width: number; height: number};

export function createLightboxFlight(root: HTMLElement) {
    const layer = document.createElement('div');
    layer.className = 'img-lightbox-flight';
    layer.hidden = true;
    layer.setAttribute('aria-hidden', 'true');
    const clone = document.createElement('img');
    clone.className = 'img-lightbox-flight-clone';
    clone.alt = '';
    clone.draggable = false;
    layer.appendChild(clone);
    root.appendChild(layer);
    let generation = 0;
    let animations: Animation[] = [];
    let timer = 0;
    let hiddenImg: HTMLImageElement | null = null;

    function clear(): void {
        clearTimeout(timer);
        timer = 0;
        for (const animation of animations) animation.cancel();
        animations = [];
        layer.hidden = true;
        layer.style.clipPath = '';
        clone.removeAttribute('src');
        clone.style.transform = '';
        if (hiddenImg) hiddenImg.style.visibility = '';
        hiddenImg = null;
        root.removeAttribute('data-flight');
    }

    function geometryOf(rect: Box, view: Box): PhotoGeometry {
        const l = Math.max(view.left, rect.left);
        const t = Math.max(view.top, rect.top);
        const r = Math.min(view.left + view.width, rect.left + rect.width);
        const b = Math.min(view.top + view.height, rect.top + rect.height);
        return {
            image: rect,
            clip: {left: l, top: t, width: Math.max(0, r - l), height: Math.max(0, b - t)},
            radius: 0,
        };
    }

    function play(request: LightboxFlightRequest, durationIn = 420, durationOut = 330): void {
        const token = ++generation;
        clear();
        const done = (): void => {
            if (token !== generation) return;
            generation += 1;
            clear();
            request.onDone();
        };
        if (!root.isConnected || document.hidden || typeof clone.animate !== 'function') {
            done();
            return;
        }
        if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            done();
            return;
        }
        if (!request.origin || !request.origin.isConnected) {
            done();
            return;
        }
        const box = root.getBoundingClientRect();
        if (box.width < 2 || box.height < 2) {
            done();
            return;
        }
        const view: Box = {left: box.left, top: box.top, width: box.width, height: box.height};
        const originGeo = photoGeometry(request.origin, view);
        const stageBox = request.stageImg.getBoundingClientRect();
        if (!originGeo || stageBox.width < 2 || stageBox.height < 2) {
            done();
            return;
        }
        const src = request.src || request.stageImg.currentSrc || request.stageImg.src;
        if (!src) {
            done();
            return;
        }
        const stageGeo = geometryOf(
            {left: stageBox.left, top: stageBox.top, width: stageBox.width, height: stageBox.height}, view);
        const from = request.out ? stageGeo : originGeo;
        const to = request.out ? originGeo : stageGeo;
        const duration = request.out ? durationOut : durationIn;
        const easing = request.out ? 'cubic-bezier(.38,.02,.47,.99)' : 'cubic-bezier(.16,.76,.25,1)';
        layer.hidden = false;
        root.setAttribute('data-flight', '');
        clone.src = src;
        hiddenImg = request.stageImg;
        hiddenImg.style.visibility = 'hidden';
        const opts: KeyframeAnimationOptions = {duration, easing, fill: 'both'};
        const paths = [photoMask(from, box), photoMask(to, box)];
        const transforms = [photoTransform(from, box, clone), photoTransform(to, box, clone)];
        layer.style.clipPath = paths[0];
        clone.style.transform = transforms[0];
        animations = [
            clone.animate(transforms.map((transform) => ({transform})), opts),
            layer.animate(paths.map((clipPath) => ({clipPath})), opts),
        ];
        timer = window.setTimeout(done, duration + 80);
        void animations[0].finished.then(done, done);
    }

    function stop(): void {
        generation += 1;
        clear();
    }

    return {play, stop};
}
