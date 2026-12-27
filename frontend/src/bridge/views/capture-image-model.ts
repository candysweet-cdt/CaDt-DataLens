// capture-image-model.ts：图片标签页的纯逻辑——缩放 / 平移的几何、取色读数的落点、滚轮倍率，以及两件
// 有状态的小事：指针手势（点击还是拖、被打断就作废）和单击的延迟复制（要给双击留出判定时间）。
// 不碰 DOM；视图（bridge-capture-image-view.ts）只做事件换算与重画。行为测试在 test/bridge/capture-image-model.test.ts。

/** 画面变换：图先平移 (tx, ty) 再绕左上角缩放 scale 倍（都是舞台坐标，CSS 像素）。 */
export type Transform = {scale: number; tx: number; ty: number};

/** 缩放范围：半成到 32 倍（够看清单个像素）。 */
export const SCALE_MIN = 0.05;
export const SCALE_MAX = 32;
/** 拖动超过这么多 CSS 像素才算拖（不算点击取色）。 */
export const CLICK_SLOP = 4;
/** 单击复制延迟这么久再执行：要等过双击的判定时间窗，双击（切换缩放）时取消，免得复制两次。 */
export const COPY_DELAY_MS = 240;
/** 鼠标滚轮一格的缩放倍率。 */
export const WHEEL_STEP = 1.1;

export function clampScale(next: number): number {
    return Math.min(SCALE_MAX, Math.max(SCALE_MIN, next));
}

/** 让 w×h 的图整个落进 boxW×boxH 的舞台并居中；不放大的（小图保持 1:1）。量不到尺寸时返回 null。 */
export function fitTransform(w: number, h: number, boxW: number, boxH: number): Transform | null {
    if (!(w > 0 && h > 0 && boxW > 0 && boxH > 0)) return null;
    const scale = Math.min(1, boxW / w, boxH / h);
    return {scale, tx: (boxW - w * scale) / 2, ty: (boxH - h * scale) / 2};
}

/** 以舞台上的 (mx, my) 为锚缩放到 next（钳在范围内）：锚点底下的那个图像素缩放前后都留在原处。 */
export function zoomAt(t: Transform, next: number, mx: number, my: number): Transform {
    const scale = clampScale(next);
    const k = scale / t.scale;
    return {scale, tx: mx - (mx - t.tx) * k, ty: my - (my - t.ty) * k};
}

/** 舞台坐标 → 图上的像素下标；落在图外（或图还没量到尺寸）返回 null。 */
export function pixelAt(t: Transform, mx: number, my: number, imgW: number, imgH: number): {x: number; y: number} | null {
    const x = Math.floor((mx - t.tx) / t.scale), y = Math.floor((my - t.ty) / t.scale);
    if (x < 0 || y < 0 || x >= imgW || y >= imgH) return null;
    return {x, y};
}

/**
 * 取色读数的落点：默认挂在指针右上方（不挡住指着的地方），右边放不下就翻到左边、上边放不下就挪到下方，
 * 最后钳进舞台——舞台再窄也不会被 overflow 裁掉。(mx, my) 是指针的舞台坐标，w / h 是读数量出来的尺寸。
 */
export function placeReadout(mx: number, my: number, stageW: number, stageH: number, w: number, h: number): {x: number; y: number} {
    const gap = 4;
    let x = mx + 14;
    if (x + w > stageW - gap) x = mx - 14 - w;
    let y = my - h - 8;
    if (y < gap) y = my + 16;
    return {
        x: Math.max(0, Math.min(x, stageW - w - gap)),
        y: Math.max(0, Math.min(y, stageH - h - gap)),
    };
}

/**
 * 一次滚轮事件的缩放倍率（> 1 放大）：按 delta 连续算，触控板一次只滚几个像素才不会一格跳 10%。
 * 像素模式（鼠标一格约 100）按 100 算一格；行模式按 3 行一格；页模式一页算三格。
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
    const perStep = deltaMode === 1 ? 3 : deltaMode === 2 ? 1 / 3 : 100;
    return Math.pow(WHEEL_STEP, -deltaY / perStep);
}

/** 画面状态：变换 +「适应窗口」标记 + 加载失败标记（失败后不再让位给尺寸读数）。 */
export type ViewState = Transform & {fit: boolean; failed: boolean};

/** 「实际大小」只在用户明确处于 1:1 时成立：「适应窗口」碰巧也等于 1（小图）时只算适应窗口。 */
export function isActualSize(state: ViewState): boolean {
    return !state.fit && Math.abs(state.scale - 1) < 0.005;
}

/** 工具条右侧的尺寸读数。 */
export function infoText(state: ViewState, width: number, height: number): string {
    return width + ' × ' + height + '   ' + Math.round(state.scale * 100) + '%';
}

/** 松开指针时这次手势的结局。 */
export type GestureOutcome = 'click' | 'drag' | 'none';

/**
 * 指针手势：按下之后，移动没超过 slop 就仍是「可能的点击」，超过了就是拖；松开时给出结局。
 * 手势会被系统打断（pointercancel、丢失指针捕获、没按键却在动）——打断就作废，之后的移动不再跟着平移。
 */
export type PointerGesture = {
    down(id: number, x: number, y: number, tx: number, ty: number): void;
    /** 手势进行中且已越过了 slop：返回平移后的位置；否则 null。buttons 为 0 说明按键已经不在了，手势作废。 */
    move(id: number, x: number, y: number, buttons: number): {tx: number; ty: number} | null;
    up(id: number): GestureOutcome;
    cancel(): void;
    /** 是否正处在拖动中（读数不该在拖动时因为指针掠出图片而消失）。 */
    dragging(): boolean;
};

export function createPointerGesture(slop: number = CLICK_SLOP): PointerGesture {
    let drag: {id: number; x: number; y: number; tx: number; ty: number; moved: boolean} | null = null;
    const active = (id: number) => (drag && drag.id === id ? drag : null);
    return {
        down(id, x, y, tx, ty) {
            // 已经有一根指针按着（多点触控）：继续跟第一根，后来的不抢。
            if (drag) return;
            drag = {id, x, y, tx, ty, moved: false};
        },
        move(id, x, y, buttons) {
            const d = active(id);
            if (!d) return null;
            if (buttons === 0) {
                drag = null;
                return null;
            }
            const dx = x - d.x, dy = y - d.y;
            if (!d.moved && Math.hypot(dx, dy) > slop) d.moved = true;
            return d.moved ? {tx: d.tx + dx, ty: d.ty + dy} : null;
        },
        up(id) {
            const d = active(id);
            if (!d) return 'none';
            drag = null;
            return d.moved ? 'drag' : 'click';
        },
        cancel() {
            drag = null;
        },
        dragging() {
            return !!drag && drag.moved;
        },
    };
}

/**
 * 延迟复制：request 之后过 delay 毫秒才真做；这期间再来一次 request 就以新的为准，cancel 把它撤掉。
 * 视图在单击（pointerup 判为点击）时 request、在双击时 cancel——双击的前两下不会各复制一次。
 */
export type DelayedCopy = {
    request(hex: string): void;
    cancel(): void;
    pending(): boolean;
    /** 卸载时调用：撤掉还没执行的那一次。 */
    dispose(): void;
};

/** 计时器接缝：视图用全局的 setTimeout / clearTimeout，测试给假计时器。 */
export type TimerPort = {
    set: (fn: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
};

const defaultTimers: TimerPort = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createDelayedCopy(run: (hex: string) => void, delay: number = COPY_DELAY_MS, timers: TimerPort = defaultTimers): DelayedCopy {
    // 用对象包住句柄：句柄本身可能是 0，不能拿它判「有没有在排队」。
    let pending: {handle: unknown} | null = null;
    let queued: string | null = null;
    const cancel = (): void => {
        if (pending) timers.clear(pending.handle);
        pending = null;
        queued = null;
    };
    return {
        request(hex) {
            cancel();
            queued = hex;
            const handle = timers.set(() => {
                const value = queued;
                pending = null;
                queued = null;
                if (value !== null) run(value);
            }, delay);
            pending = {handle};
        },
        cancel,
        pending() {
            return pending !== null;
        },
        dispose: cancel,
    };
}
