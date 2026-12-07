// browser-element-pick.ts：内置浏览器「指向网页元素」的会话状态机（宿主侧，编辑器域）。
//
// 与 browser-element-pick-script.ts 的分工：那边只生产注入脚本；这边负责
// BrowserStartPick → 实时/轮询双通道 → 收尾（必定 BrowserStopPick），以及元素截图裁剪。
//
// 通道优先级：实时（Go 的 MessageCallback → browser-pick 事件，由 shell/browser-events 分发到
// deliverLive）优先；启动后 LIVE_GRACE_MS 内没等到实时消息就启用轮询兜底（老运行时 / 消息丢失），
// 两条路拿到的是同一个 payload 结构，上层不感知。
//
// 页面刷新：注入脚本由 AddScriptToExecuteOnDocumentCreated 注册，新文档会自动重装，
// 因此轮询偶发 null 是瞬态；连续 null 超过 NULL_GIVEUP_MS 才认定脚本丢失并退出。

import {buildPickScript, buildPollScript} from './browser-element-pick-script.ts';

const POLL_INTERVAL_MS = 500;
const LIVE_GRACE_MS = 1200;
const NULL_GIVEUP_MS = 4000;
const DEFAULT_TIMEOUT_MS = 120000;
const SHOT_PADDING = 8;

export type PickRect = {x: number; y: number; w: number; h: number};

export type PickSessionDeps = {
    /** 浏览器实例 id（doc.id）。 */
    docId: string;
    /** 后端绑定集合（BrowserStartPick / BrowserStopPick / BrowserEval / BrowserCaptureScreenshot）。 */
    backend: any;
    /** 实时消息到达（由 shell/browser-events 调用 deliverLive）。 */
    onPicked: (payload: any) => void | Promise<void>;
    /** 取消 / 超时 / 脚本丢失。 */
    onCancelled: (reason: 'cancelled' | 'timeout' | 'lost' | 'error') => void;
    /** 状态变化（工具栏胶囊用）。 */
    onState?: (state: 'arming' | 'armed' | 'done', detail?: string) => void;
    timeoutMs?: number;
    /** 以下是测试用的可调窗口（生产走默认值）。 */
    pollIntervalMs?: number;
    liveGraceMs?: number;
    nullGiveupMs?: number;
    /** 定时器（测试注入假实现以便同步推进；缺省用全局 setTimeout/clearTimeout）。 */
    timers?: {setTimeout: (fn: () => void, ms: number) => any; clearTimeout: (id: any) => void};
};

export type PickSession = {
    docId: string;
    /** 实时通道投递；返回 true 表示该消息属于本会话且已消费。 */
    deliverLive: (payload: any) => boolean;
    stop: () => void;
};

type PollState = {picks?: unknown[]; cancelled?: boolean; done?: boolean};

/**
 * 开始一次拾取。返回的会话对象在收尾前可重复调用 stop（幂等）。
 */
export function startBrowserElementPick(deps: PickSessionDeps): PickSession {
    const docId = String(deps.docId || '');
    const timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const pollIntervalMs = Number(deps.pollIntervalMs) > 0 ? Number(deps.pollIntervalMs) : POLL_INTERVAL_MS;
    const liveGraceMs = Number(deps.liveGraceMs) >= 0 ? Number(deps.liveGraceMs) : LIVE_GRACE_MS;
    const nullGiveupMs = Number(deps.nullGiveupMs) > 0 ? Number(deps.nullGiveupMs) : NULL_GIVEUP_MS;
    const timers = deps.timers || {
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clearTimeout: (id: any) => clearTimeout(id),
    };
    let closed = false;
    let finishing = false;
    let nullSince = 0;
    let pollTimer: any = null;
    let timeoutTimer: any = null;
    let pollBusy = false;

    function clearTimers(): void {
        if (pollTimer) {
            timers.clearTimeout(pollTimer);
            pollTimer = null;
        }
        if (timeoutTimer) {
            timers.clearTimeout(timeoutTimer);
            timeoutTimer = null;
        }
    }

    function stop(): void {
        if (closed) return;
        closed = true;
        clearTimers();
        try {
            const pending = deps.backend && deps.backend.BrowserStopPick
                ? deps.backend.BrowserStopPick(docId)
                : null;
            if (pending && typeof pending.catch === 'function') {
                pending.catch((e: any) => console.warn('[pick] 结束拾取失败', e));
            }
        } catch (e) {
            console.warn('[pick] 结束拾取失败', e);
        }
    }

    function finish(payload: any): void {
        if (closed || finishing) return;
        finishing = true;
        clearTimers();
        deps.onState && deps.onState('done');
        // 先让调用方截图（高亮框还在页面上），完成后再 BrowserStopPick 清理；
        // 否则清理脚本会先把框摘掉，截出来的图里看不到用户指的元素。
        Promise.resolve()
            .then(() => deps.onPicked(payload))
            .catch((e: any) => console.warn('[pick] 处理拾取结果失败', e))
            .finally(() => stop());
    }

    function cancel(reason: 'cancelled' | 'timeout' | 'lost' | 'error'): void {
        if (closed || finishing) return;
        finishing = true;
        stop();
        deps.onCancelled(reason);
    }

    function applyState(state: any): void {
        if (closed || !state) return;
        if (state.cancelled) {
            cancel('cancelled');
            return;
        }
        if (Array.isArray(state.picks) && state.picks.length) {
            finish(state);
        }
    }

    function schedulePoll(delay: number): void {
        if (closed) return;
        pollTimer = timers.setTimeout(runPoll, delay);
    }

    async function runPoll(): Promise<void> {
        if (closed || pollBusy) return;
        pollBusy = true;
        try {
            const raw = await deps.backend.BrowserEval(docId, buildPollScript());
            if (closed) return;
            const state = decodePoll(raw);
            if (state === null) {
                // 脚本这一刻不存在：页面可能正在导航，新文档会重新注入。连续为空才放弃。
                if (!nullSince) nullSince = Date.now();
                else if (Date.now() - nullSince > nullGiveupMs) {
                    cancel('lost');
                    return;
                }
            } else {
                nullSince = 0;
                applyState(state);
                if (closed) return;
            }
        } catch (e: any) {
            // 标签页关闭 / 实例隔离：直接收尾，别让定时器空转
            cancel('lost');
            return;
        } finally {
            pollBusy = false;
        }
        if (!closed) schedulePoll(pollIntervalMs);
    }

    async function arm(): Promise<void> {
        try {
            if (!deps.backend || typeof deps.backend.BrowserStartPick !== 'function') {
                throw new Error('当前版本不支持页面元素拾取');
            }
            await deps.backend.BrowserStartPick(docId, buildPickScript());
            if (closed) return;
            deps.onState && deps.onState('armed');
            // 实时宽限：先给 MessageCallback 一点时间；宽限过后再开轮询兜底
            pollTimer = timers.setTimeout(() => schedulePoll(0), liveGraceMs);
            timeoutTimer = timers.setTimeout(() => cancel('timeout'), timeoutMs);
        } catch (e: any) {
            cancel('error');
        }
    }

    deps.onState && deps.onState('arming');
    void arm();
    return {
        docId,
        deliverLive(payload: any): boolean {
            if (closed || !payload) return false;
            // 实时到了就撤掉轮询兜底（还在宽限期时定时器未启动，clearTimeout 无害）
            if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            applyState(payload);
            return true;
        },
        stop,
    };
}

/** 轮询结果解码：null 表示脚本不存在；其余统一成 {picks, cancelled, done}。 */
export function decodePoll(raw: any): PollState | null {
    if (raw == null || raw === '') return null;
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (e) {
            return null;
        }
    }
    // ExecuteScript 的返回值本身是「脚本结果值的 JSON 序列化」，脚本 return JSON.stringify(...)
    // 会再包一层（browser_evaluate 同样处理，见 ai-browser-host.ts 的 browserEvalObject）。
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (e) {
            return null;
        }
    }
    if (!value || typeof value !== 'object') return null;
    const obj = value as Record<string, unknown>;
    return {
        picks: Array.isArray(obj.picks) ? (obj.picks as unknown[]) : [],
        cancelled: !!obj.cancelled,
        done: !!obj.done,
    };
}

/** 把截图统一成 dataURL（Go 侧返回纯 base64；mock / 新路径可能带 data: 前缀）。 */
export function normalizeShotDataUrl(image: any): string {
    const text = String(image == null ? '' : image);
    if (!text) return '';
    if (text.startsWith('data:')) return text;
    return 'data:image/png;base64,' + text;
}

/**
 * 按元素矩形裁剪整幅截图（CSS 像素 rect + 视口语义）。返回 dataURL，失败返回 null。
 *
 * 像素比不靠 devicePixelRatio 猜：用 bitmap.width / viewport.w 反推——WebView2 的
 * CapturePreview 在固定视口 / 缩放模式下两者并不总是 1:1。
 */
export async function cropPickShot(
    image: any,
    rect: PickRect | null,
    viewport: {w: number; h: number} | null,
    padding: number = SHOT_PADDING,
): Promise<string | null> {
    const dataUrl = normalizeShotDataUrl(image);
    if (!dataUrl) return null;
    if (!rect || !viewport || !(rect.w > 0) || !(rect.h > 0) || !(viewport.w > 0) || !(viewport.h > 0)) {
        return null;
    }
    try {
        const blob = await (await fetch(dataUrl)).blob();
        const bitmap = await createImageBitmap(blob);
        const scaleX = bitmap.width / viewport.w;
        const scaleY = bitmap.height / viewport.h;
        const padX = padding * scaleX;
        const padY = padding * scaleY;
        const sx = Math.max(0, Math.round(rect.x * scaleX - padX));
        const sy = Math.max(0, Math.round(rect.y * scaleY - padY));
        const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(rect.w * scaleX + padX * 2)));
        const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(rect.h * scaleY + padY * 2)));
        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
        return canvas.toDataURL('image/png');
    } catch (e) {
        console.warn('[pick] 元素截图裁剪失败', e);
        return null;
    }
}

/** 收尾脚本（页面已无实例时也安全）。 */
