// bridge-capture-image-view.ts：内容区「截图」标签页——截图在应用内打开（缩放 / 拖动 / 取色 / 尺寸）。
//
// 每张图一个标签页（marker = token）。图来自 Go 的内存仓（与帧同一条 /__capture/ 路由，不落盘）：
// 视图里的 <img> 按事件带来的 URL 异步取图，标签页关闭时告诉 Go 释放——所以接收端不能提前释放。
// 对齐桌面控制 / 3D 预览的先例：本模块只负责「建标签页 + 画视图 + 关标签时卸载」，创建点与视图
// 工厂在一起，editor-groups 经 deps 调用（bridge/ 与 editor/ 互不 import）。
import {createVirtualTabDoc} from './virtual-tab-doc.ts';
import {createIconButton} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {formatColorHex, formatColorRgb} from '../../core/humanize.ts';
import './bridge-capture-image.css';

/** 交给标签页的一张截图（shell/capture-share.ts 解析后的形状）。 */
export interface CaptureImageSpec {
    token: string;
    name: string;
    url: string;
    width: number;
    height: number;
}

type CaptureImageDoc = {
    captureImage?: string;
    captureImageSpec?: CaptureImageSpec;
    name?: string;
    pane?: HTMLElement;
    tabUnmount?: (() => void) | null;
};

export type BridgeCaptureImageViewDeps = {
    docs: any[];
    activateDoc: (doc: any) => void;
    addDocToFocusedGroup: (doc: any) => void;
    els: {tabsHost: HTMLElement};
    backend?: {ScreenCaptureReleaseImage: (token: string) => Promise<void>} | null;
};

/** 缩放范围：一成到 32 倍（够看清单个像素）。 */
const SCALE_MIN = 0.05;
const SCALE_MAX = 32;
/** 拖动超过这么多 CSS 像素才算拖（不算点击取色）。 */
const CLICK_SLOP = 4;

export function createBridgeCaptureImageView(deps: BridgeCaptureImageViewDeps) {
    function openCaptureImageTab(image: CaptureImageSpec): CaptureImageDoc | null {
        const existing = deps.docs.find((d: any) => d && d.captureImage === image.token);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const name = image.name.replace(/\.png$/i, '');
        const doc = createVirtualTabDoc({
            id: 'captureimage-' + image.token,
            name,
            format: {id: 'captureImage', name: '截图', extensions: ['png'], aceMode: 'text', rawOnly: true},
            mode: 'captureImage',
            marker: 'captureImage',
            key: image.token,
            extra: {captureImageSpec: image},
        }) as CaptureImageDoc;
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    function createCaptureImageView(doc: CaptureImageDoc) {
        const spec = doc.captureImageSpec;
        const pane = el('div', 'jsoneditor-pane active capture-image-pane');
        deps.els.tabsHost.appendChild(pane);
        doc.pane = pane;
        if (!spec) {
            pane.appendChild(el('div', 'capture-image-empty')).textContent = '这张截图的信息不完整，没法打开。';
            return;
        }
        // 卸载契约：closeDocNow 只调 doc.tabUnmount 这一条；调完清空，避免重复释放。
        const unmount = mountCaptureImageView(pane, spec, deps.backend);
        doc.tabUnmount = () => {
            unmount();
            doc.tabUnmount = null;
        };
    }

    return {openCaptureImageTab, createCaptureImageView};
}

/**
 * 画视图：工具条（适应窗口 / 实际大小 / 缩放）+ 画面 + 取色读数。指针停在图上报色值，点一下把 HEX
 * 复制走；滚轮以指针为锚缩放，按住拖动平移，双击在「适应窗口」与「实际大小」之间切换。
 */
function mountCaptureImageView(pane: HTMLElement, spec: CaptureImageSpec, backend: BridgeCaptureImageViewDeps['backend']): () => void {
    const bar = el('div', 'capture-image-bar');
    const stage = el('div', 'capture-image-stage');
    const image = document.createElement('img');
    image.className = 'capture-image-img';
    image.alt = spec.name;
    image.draggable = false;
    const readout = el('div', 'capture-image-readout');
    const swatch = el('span', 'capture-image-swatch');
    const colorText = el('span', 'capture-image-color');
    readout.append(swatch, colorText);
    readout.hidden = true;
    const info = el('span', 'capture-image-info');
    stage.append(image, readout);
    pane.append(bar, stage);

    // 取色用的 1×1 暂存画布：直接从 <img> 上取像素，不读缩放后的画面。
    const picker = document.createElement('canvas');
    picker.width = 1;
    picker.height = 1;
    const pickerCtx = picker.getContext('2d');

    let scale = 1, tx = 0, ty = 0, fit = true;
    let hex = '';
    const ac = new AbortController();
    const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void => {
        target.addEventListener(type, handler, {signal: ac.signal, ...options});
    };

    function infoText(): string {
        return spec.width + ' × ' + spec.height + '   ' + Math.round(scale * 100) + '%';
    }

    function apply(): void {
        image.style.transform = 'translate(' + tx + 'px, ' + ty + 'px) scale(' + scale + ')';
        image.classList.toggle('is-zoomed', scale >= 1);
        info.textContent = infoText();
        fitButton.classList.toggle('is-active', fit);
        actualButton.classList.toggle('is-active', Math.abs(scale - 1) < 0.005);
    }

    function fitToStage(): void {
        const w = image.naturalWidth || spec.width, h = image.naturalHeight || spec.height;
        const box = stage.getBoundingClientRect();
        if (!(w > 0 && h > 0) || !(box.width > 0 && box.height > 0)) return;
        fit = true;
        scale = Math.min(1, box.width / w, box.height / h);
        tx = (box.width - w * scale) / 2;
        ty = (box.height - h * scale) / 2;
        apply();
    }

    /** 以舞台上的 (mx, my) 为锚缩放到 next。 */
    function zoomAt(next: number, mx: number, my: number): void {
        const clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, next));
        const k = clamped / scale;
        fit = false;
        tx = mx - (mx - tx) * k;
        ty = my - (my - ty) * k;
        scale = clamped;
        apply();
    }

    function zoomBy(factor: number): void {
        const box = stage.getBoundingClientRect();
        zoomAt(scale * factor, box.width / 2, box.height / 2);
    }

    const fitButton = createIconButton({icon: 'maximize', accessibleName: '适应窗口', tip: '适应窗口', appearance: 'plain', iconSize: 16,
        className: 'capture-image-btn', onClick: fitToStage});
    const actualButton = createIconButton({icon: 'size-actual', accessibleName: '实际大小', tip: '实际大小（1:1）', appearance: 'plain', iconSize: 16,
        className: 'capture-image-btn', onClick: () => zoomAt(1, stage.clientWidth / 2, stage.clientHeight / 2)});
    bar.append(
        fitButton,
        actualButton,
        createIconButton({icon: 'minus', accessibleName: '缩小', tip: '缩小', appearance: 'plain', iconSize: 16, className: 'capture-image-btn', onClick: () => zoomBy(1 / 1.25)}),
        createIconButton({icon: 'plus', accessibleName: '放大', tip: '放大', appearance: 'plain', iconSize: 16, className: 'capture-image-btn', onClick: () => zoomBy(1.25)}),
        info,
    );

    /** 把舞台坐标换算成图上的像素下标；落在图外返回 null。 */
    function pixelAt(mx: number, my: number): {x: number; y: number} | null {
        const px = Math.floor((mx - tx) / scale), py = Math.floor((my - ty) / scale);
        if (px < 0 || py < 0 || px >= image.naturalWidth || py >= image.naturalHeight) return null;
        return {x: px, y: py};
    }

    function sample(mx: number, my: number): void {
        const at = pixelAt(mx, my);
        let color: {r: number; g: number; b: number} | null = null;
        if (at && pickerCtx) {
            try {
                pickerCtx.clearRect(0, 0, 1, 1);
                pickerCtx.drawImage(image, at.x, at.y, 1, 1, 0, 0, 1, 1);
                const data = pickerCtx.getImageData(0, 0, 1, 1).data;
                if (data.length >= 3) color = {r: data[0], g: data[1], b: data[2]};
            } catch (err) {
                // 忽略原因：取色只是顺手的信息，读不到就不报色值，不影响看图
                color = null;
            }
        }
        readout.hidden = !color;
        if (!color) return;
        hex = formatColorHex(color.r, color.g, color.b);
        swatch.style.background = hex;
        colorText.textContent = hex + '  ' + formatColorRgb(color.r, color.g, color.b);
        readout.style.transform = 'translate(' + Math.min(mx + 14, stage.clientWidth - 150) + 'px, ' + Math.max(4, my - 30) + 'px)';
    }

    listen(image, 'load', () => fitToStage());
    listen(image, 'error', () => {
        stage.classList.add('is-missing');
        info.textContent = '截图已不在内存里（标签页开得太久，或应用重启过）';
    });
    listen(stage, 'wheel', (e) => {
        const event = e as WheelEvent;
        event.preventDefault();
        const box = stage.getBoundingClientRect();
        zoomAt(scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1), event.clientX - box.left, event.clientY - box.top);
    }, {passive: false});
    listen(stage, 'dblclick', (e) => {
        const event = e as MouseEvent;
        if (fit) {
            const box = stage.getBoundingClientRect();
            zoomAt(1, event.clientX - box.left, event.clientY - box.top);
        } else fitToStage();
    });

    let drag: {id: number; x: number; y: number; tx: number; ty: number; moved: boolean} | null = null;
    listen(stage, 'pointerdown', (e) => {
        const event = e as PointerEvent;
        if (event.button !== 0) return;
        drag = {id: event.pointerId, x: event.clientX, y: event.clientY, tx, ty, moved: false};
        stage.setPointerCapture(event.pointerId);
    });
    listen(stage, 'pointermove', (e) => {
        const event = e as PointerEvent;
        const box = stage.getBoundingClientRect();
        const mx = event.clientX - box.left, my = event.clientY - box.top;
        if (drag && drag.id === event.pointerId) {
            const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
            if (Math.hypot(dx, dy) > CLICK_SLOP) drag.moved = true;
            if (drag.moved) {
                fit = false;
                tx = drag.tx + dx;
                ty = drag.ty + dy;
                apply();
            }
        }
        sample(mx, my);
    });
    listen(stage, 'pointerup', (e) => {
        const event = e as PointerEvent;
        const wasClick = !!drag && !drag.moved;
        drag = null;
        if (!wasClick || !hex) return;
        copyTextToClipboard(hex)
            .then(() => {
                colorText.textContent = '已复制 ' + hex;
            })
            .catch((err: unknown) => console.warn('复制色值失败', err));
    });
    listen(stage, 'pointerleave', () => {
        if (!drag) readout.hidden = true;
    });
    // 窗口大小变了：处于「适应窗口」就重新适应，否则不动。
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (fit) fitToStage(); }) : null;
    observer?.observe(stage);

    image.src = spec.url;
    apply();

    return () => {
        ac.abort();
        observer?.disconnect();
        // 标签页关了：让 Go 把这张图从内存仓放掉（取不到就只是没有这张图，不影响别的）。
        backend?.ScreenCaptureReleaseImage(spec.token).catch((err: unknown) => console.warn('释放截图失败', err));
    };
}
