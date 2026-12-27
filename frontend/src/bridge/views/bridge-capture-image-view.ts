// bridge-capture-image-view.ts：内容区「截图」标签页——截图在应用内打开（缩放 / 拖动 / 取色 / 尺寸）。
//
// 每张图一个标签页（marker = token）。图是接收端（shell/windows/capture-share.ts）从 Go 的内存仓取出来后
// 交给标签页的、页面自己的副本（blob: 地址）：Go 那边取完就释放，标签页开多久都不受影响；标签页关闭时
// 撤销这个地址。纯逻辑（几何 / 指针手势 / 延迟复制）在 capture-image-model.ts，这里只有事件换算与重画。
// 对齐桌面控制 / 3D 预览的先例：本模块只负责「建标签页 + 画视图 + 关标签时卸载」，创建点与视图
// 工厂在一起，editor-groups 经 deps 调用（bridge/ 与 editor/ 互不 import）。
import {createVirtualTabDoc} from './virtual-tab-doc.ts';
import {createIconButton} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {formatColorHex, formatColorRgb} from '../../core/humanize.ts';
import {
    clampScale, createDelayedCopy, createPointerGesture, fitTransform, infoText, isActualSize, pixelAt,
    placeReadout, wheelZoomFactor, zoomAt, type ViewState,
} from './capture-image-model.ts';
import './bridge-capture-image.css';

/** 交给标签页的一张截图：token 是它在内存仓里的身份（去重用），src 是页面自己的 blob: 地址。 */
export interface CaptureImageSpec {
    token: string;
    name: string;
    src: string;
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
};

/** 图读不出来时工具条右侧的说明（之后缩放也不把它换回尺寸读数）。 */
const FAILED_TEXT = '这张截图读不出来（数据已失效）';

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
        const unmount = mountCaptureImageView(pane, spec);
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
function mountCaptureImageView(pane: HTMLElement, spec: CaptureImageSpec): () => void {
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

    let view: ViewState = {scale: 1, tx: 0, ty: 0, fit: true, failed: false};
    /** 指针当前位置的色值（HEX）；不在图上 / 读不到就是空串——点击时只有它非空才复制。 */
    let hex = '';
    const ac = new AbortController();
    const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void => {
        target.addEventListener(type, handler, {signal: ac.signal, ...options});
    };

    function apply(): void {
        image.style.transform = 'translate(' + view.tx + 'px, ' + view.ty + 'px) scale(' + view.scale + ')';
        image.classList.toggle('is-zoomed', view.scale >= 1);
        info.textContent = view.failed ? FAILED_TEXT : infoText(view, spec.width, spec.height);
        fitButton.classList.toggle('is-active', view.fit);
        actualButton.classList.toggle('is-active', isActualSize(view));
    }

    function update(next: Partial<ViewState>): void {
        view = {...view, ...next};
        apply();
    }

    function fitToStage(): void {
        const fitted = fitTransform(image.naturalWidth || spec.width, image.naturalHeight || spec.height,
            stage.clientWidth, stage.clientHeight);
        if (fitted) update({scale: fitted.scale, tx: fitted.tx, ty: fitted.ty, fit: true});
    }

    /** 以舞台上的 (mx, my) 为锚缩放到 next；从此脱离「适应窗口」。 */
    function zoomTo(next: number, mx: number, my: number): void {
        update({...zoomAt(view, next, mx, my), fit: false});
    }

    function zoomBy(factor: number): void {
        zoomTo(view.scale * factor, stage.clientWidth / 2, stage.clientHeight / 2);
    }

    const fitButton = createIconButton({icon: 'maximize', accessibleName: '适应窗口', tip: '适应窗口', appearance: 'plain', iconSize: 16,
        className: 'capture-image-btn', onClick: fitToStage});
    const actualButton = createIconButton({icon: 'size-actual', accessibleName: '实际大小', tip: '实际大小（1:1）', appearance: 'plain', iconSize: 16,
        className: 'capture-image-btn', onClick: () => zoomTo(1, stage.clientWidth / 2, stage.clientHeight / 2)});
    bar.append(
        fitButton,
        actualButton,
        createIconButton({icon: 'minus', accessibleName: '缩小', tip: '缩小', appearance: 'plain', iconSize: 16, className: 'capture-image-btn', onClick: () => zoomBy(1 / 1.25)}),
        createIconButton({icon: 'plus', accessibleName: '放大', tip: '放大', appearance: 'plain', iconSize: 16, className: 'capture-image-btn', onClick: () => zoomBy(1.25)}),
        info,
    );

    /** 取指针所在的舞台坐标；event 坐标相对视口，舞台可能被滚动或嵌在别处，所以每次都减去舞台的位置。 */
    function stagePoint(event: MouseEvent): {mx: number; my: number} {
        const box = stage.getBoundingClientRect();
        return {mx: event.clientX - box.left, my: event.clientY - box.top};
    }

    /** 在舞台坐标 (mx, my) 处取色并摆读数；落在图外或读不到就收起读数、清掉色值。 */
    function sample(mx: number, my: number): void {
        const at = pixelAt(view, mx, my, image.naturalWidth, image.naturalHeight);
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
        if (!color) {
            hex = '';
            readout.hidden = true;
            return;
        }
        hex = formatColorHex(color.r, color.g, color.b);
        swatch.style.background = hex;
        colorText.textContent = hex + '  ' + formatColorRgb(color.r, color.g, color.b);
        readout.hidden = false;
        const at2 = placeReadout(mx, my, stage.clientWidth, stage.clientHeight, readout.offsetWidth, readout.offsetHeight);
        readout.style.transform = 'translate(' + at2.x + 'px, ' + at2.y + 'px)';
    }

    // 单击的复制延迟到双击判定窗之后再做；双击（切换缩放）会把它撤掉。
    const copy = createDelayedCopy((value: string) => {
        copyTextToClipboard(value)
            .then((ok: boolean) => {
                colorText.textContent = ok ? '已复制 ' + value : '复制失败';
            })
            .catch((err: unknown) => console.warn('复制色值失败', err));
    });
    const gesture = createPointerGesture();

    listen(image, 'load', () => fitToStage());
    listen(image, 'error', () => {
        stage.classList.add('is-missing');
        update({failed: true});
    });
    listen(stage, 'wheel', (e) => {
        const event = e as WheelEvent;
        event.preventDefault();
        const next = clampScale(view.scale * wheelZoomFactor(event.deltaY, event.deltaMode));
        // 钳在边界上时这一下没有变化：什么都不动，别把「适应窗口」白白切出去。
        if (next === view.scale) return;
        const {mx, my} = stagePoint(event);
        zoomTo(next, mx, my);
    }, {passive: false});
    listen(stage, 'dblclick', (e) => {
        // 双击的前两下各是一次「点击」：撤掉它们排下的复制，这一下只切换缩放。
        copy.cancel();
        const {mx, my} = stagePoint(e as MouseEvent);
        if (view.fit) zoomTo(1, mx, my);
        else fitToStage();
    });

    listen(stage, 'pointerdown', (e) => {
        const event = e as PointerEvent;
        if (event.button !== 0) return;
        gesture.down(event.pointerId, event.clientX, event.clientY, view.tx, view.ty);
        try {
            stage.setPointerCapture(event.pointerId);
        } catch (err) {
            // 忽略原因：这根指针已经不在了才捕获不到；手势会在下一个事件里自行作废
        }
    });
    listen(stage, 'pointermove', (e) => {
        const event = e as PointerEvent;
        const p = gesture.move(event.pointerId, event.clientX, event.clientY, event.buttons);
        if (p) update({tx: p.tx, ty: p.ty, fit: false});
        const {mx, my} = stagePoint(event);
        sample(mx, my);
    });
    listen(stage, 'pointerup', (e) => {
        const event = e as PointerEvent;
        if (gesture.up(event.pointerId) !== 'click') return;
        // 只按松开那一刻的位置算：点在图外（棋盘底上）就什么都不复制，不会把上一次的色值带出去。
        const {mx, my} = stagePoint(event);
        sample(mx, my);
        if (hex) copy.request(hex);
    });
    // 手势被系统打断（弹窗抢走指针、触控被识别成滚动手势、捕获丢失）：作废，之后的移动不再跟着平移。
    listen(stage, 'pointercancel', () => gesture.cancel());
    listen(stage, 'lostpointercapture', () => gesture.cancel());
    listen(stage, 'pointerleave', () => {
        if (!gesture.dragging()) readout.hidden = true;
    });
    // 窗口大小变了：处于「适应窗口」就重新适应，否则不动。
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (view.fit) fitToStage(); }) : null;
    observer?.observe(stage);

    image.src = spec.src;
    apply();

    return () => {
        ac.abort();
        observer?.disconnect();
        copy.dispose();
        // 标签页关了：撤销这张图自己的地址，页面放掉这份字节。
        URL.revokeObjectURL(spec.src);
    };
}
