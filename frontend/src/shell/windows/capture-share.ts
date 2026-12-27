// shell/windows/capture-share.ts：主窗口接收截图的两个入口——发给 AI 输入区（作为图片附件，不自动发送）、
// 以图片标签页打开。Go 侧把图存在内存仓，这里按事件里的 URL 取；不在内存里留图。事件载荷当不可信数据：
// 形状不对就丢弃。订阅在同目录的 window-events.ts。
//
// 两个入口都是「取完就让 Go 释放」：发给 AI 的转成 dataURL 进输入区；图片标签页的取成页面自己的副本
// （blob: 地址）再交给标签页，所以 Go 那边的图不必为开着的标签页留着，标签页关闭时撤销副本
// （见 bridge/views/bridge-capture-image-view.ts）。

import type {Backend} from '../../types/backend.d.ts';
import {blobToDataURL} from '../../core/image-clipboard.ts';

/** 一张交给主窗口的截图（screencap.SharedImage 的 json 形状）。 */
export interface SharedImage {
    token: string;
    name: string;
    url: string;
    width: number;
    height: number;
}

/** 交给图片标签页的图：标识信息 + 页面自己的副本地址（blob:），url 只是取图用的、到此为止。 */
export type OpenedImage = Omit<SharedImage, 'url'> & {src: string};

/** 共享图的 token：`ai` 或 `img` 后跟十六进制（与 Go 侧 screencap 的 AITokenPrefix / ImageTokenPrefix 一致）。 */
const SHARED_TOKEN = /^(ai|img)[0-9a-f]+$/;

/** 解析 Go 投来的共享图；形状不对返回 null。token 与 URL 必须对得上——释放用的是 token、取图用的是 URL。 */
export function parseSharedImage(payload: unknown): SharedImage | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Record<string, unknown>;
    if (typeof p.token !== 'string' || !SHARED_TOKEN.test(p.token)) return null;
    if (p.url !== '/__capture/' + p.token + '.png') return null;
    const positive = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);
    return {
        token: p.token,
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : '截图',
        url: p.url,
        width: positive(p.width),
        height: positive(p.height),
    };
}

export interface CaptureShareDeps {
    backend: Backend;
    /** 把一张图作为附件放进 AI 输入区（不自动发送）；成功返回 null，否则返回给用户看的原因。 */
    attachToAI: (name: string, dataURL: string) => string | null;
    /** 以图片标签页打开；返回打开的 doc，没有内容区时返回 null。 */
    openImageTab: (image: OpenedImage) => unknown;
    flash: (message: string, isError?: boolean) => void;
}

function release(backend: Backend, token: string): void {
    backend.ScreenCaptureReleaseImage(token).catch((err: unknown) => console.warn('释放共享截图失败', err));
}

function reason(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** 截图发给 AI：取图 → 作为图片附件进输入区（不自动发送）。只认发给 AI 的那一种 token。 */
export async function receiveCaptureForAI(deps: CaptureShareDeps, payload: unknown): Promise<void> {
    const image = parseSharedImage(payload);
    if (!image || !image.token.startsWith('ai')) return;
    try {
        const resp = await fetch(image.url, {cache: 'no-store'});
        if (!resp.ok) throw new Error('取图路由返回 ' + resp.status);
        const dataURL = await blobToDataURL(await resp.blob());
        const problem = deps.attachToAI(image.name, dataURL);
        if (problem) throw new Error(problem);
    } catch (err) {
        deps.flash('截图没能发给 AI：' + reason(err), true);
    } finally {
        release(deps.backend, image.token);
    }
}

/** 截图在应用内以图片标签页打开。只认「应用内打开」的那一种 token。 */
export async function receiveCaptureImage(deps: CaptureShareDeps, payload: unknown): Promise<void> {
    const image = parseSharedImage(payload);
    if (!image || !image.token.startsWith('img')) return;
    let src = '';
    try {
        const resp = await fetch(image.url, {cache: 'no-store'});
        if (!resp.ok) throw new Error('取图路由返回 ' + resp.status);
        src = URL.createObjectURL(await resp.blob());
    } catch (err) {
        deps.flash('截图没能打开：' + reason(err), true);
        return;
    } finally {
        // 取到与否都让 Go 放掉这份：标签页用的是页面自己的副本，Go 那边不必再留 15 分钟。
        release(deps.backend, image.token);
    }
    const opened: OpenedImage = {token: image.token, name: image.name, width: image.width, height: image.height, src};
    try {
        if (deps.openImageTab(opened)) return;
        deps.flash('没有可用的内容区来打开截图', true);
    } catch (err) {
        deps.flash('截图没能打开：' + reason(err), true);
    }
    // 标签页没接住这份副本（开不了 / 开的时候出错）：撤销地址，别让这份字节一直占着。
    URL.revokeObjectURL(src);
}

/**
 * 两个事件入口的接线：组合根只传一行 `...captureShareHandlers({...})`，
 * 不必在 main.ts 里各写一条箭头函数（main.ts 有内容行守卫）。
 */
export function captureShareHandlers(deps: CaptureShareDeps): {
    receiveCaptureToAI: (payload: unknown) => void;
    receiveCaptureImage: (payload: unknown) => void;
} {
    return {
        receiveCaptureToAI: (payload: unknown) => void receiveCaptureForAI(deps, payload),
        receiveCaptureImage: (payload: unknown) => void receiveCaptureImage(deps, payload),
    };
}
