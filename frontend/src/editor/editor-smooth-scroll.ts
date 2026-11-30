// editor-smooth-scroll.ts：代码视图滚轮平滑滚动。
// 接管 jsoneditor 内嵌 Ace 的 mousewheel 默认处理器，把「一格滚轮瞬跳 3 行」改为平滑过渡；
// 提供三种手感（标准 / 迅捷 / 轻快）+ 关闭，风格表 SCROLL_STYLES 是单一来源。
// 与分屏同步共用 changeScrollTop 信号，互不冲突。
// 纯逻辑（逼近 / 缓动 / 风格解析 / 可滚动上限）导出供单测；运行时 hook 幂等且带能力探测，失败静默回退原生滚动。

type Dict = Record<string, any>;
interface ScrollStyle {
    value: string; label: string; mode: 'exp' | 'duration' | 'off';
    factor?: number; duration?: number; desc: string;
}
interface SmoothAnim {raf: number; last: number; start: number; from: number}
interface SmoothAce {
    session: Dict; renderer?: Dict;
    _smoothAnim?: SmoothAnim | null; _smoothTarget?: number;
    _smoothScrollHooked?: boolean;
    _smoothWheelHandler?: ((e: Dict) => void) | null;
    _smoothOnSession?: (() => void) | null;
    _smoothOnDestroy?: (() => void) | null;
    on(name: string, cb: (...args: any[]) => void): void;
    off(name: string, cb: (...args: any[]) => void): void;
}
interface ScrollDeps {
    getSettings(): Dict;
    getDocs?: () => unknown[];
}

// 风格表（单一来源）：value 落盘，label 给用户看，mode 决定算法。
// - exp：累积目标 + 指数逼近，factor 越大越快；连续滚动不断推高目标，跟手不拖尾。
// - duration：固定时长 easeOut，每格重启一段（VSCode 风格），干脆利落。
export const SCROLL_STYLES: ScrollStyle[] = [
    {value: 'standard', label: '标准', mode: 'exp', factor: 0.5, desc: '均衡跟手（默认）'},
    {value: 'swift', label: '迅捷', mode: 'exp', factor: 0.7, desc: '最快、最跟手'},
    {value: 'brisk', label: '轻快', mode: 'duration', duration: 80, desc: '短促的 VSCode 风格'},
    {value: 'off', label: '关闭', mode: 'off', desc: '恢复原生逐行硬切'},
];
export const DEFAULT_SCROLL_STYLE = 'standard';

const FRAME_MS = 1000 / 60;
// 吸附阈值：差值小于此值直接落位，消除指数逼近无限拖尾。
const SNAP_PX = 0.5;

// 风格解析：未设置 / 未知值 / 旧的布尔 true 一律回落到默认（标准）；旧布尔 false 视为关闭。
export function resolveScrollStyle(settings: unknown): string {
    const s = settings as Dict | null | undefined;
    if (!s) return DEFAULT_SCROLL_STYLE;
    const v = s.scrollStyle;
    if (v === undefined || v === null || v === '') {
        // 兼容旧版布尔开关 smoothScroll
        if (s.smoothScroll === false) return 'off';
        return DEFAULT_SCROLL_STYLE;
    }
    return SCROLL_STYLES.some((style) => style.value === v) ? v : DEFAULT_SCROLL_STYLE;
}

export function styleOf(settings: unknown): ScrollStyle {
    const v = resolveScrollStyle(settings);
    return SCROLL_STYLES.find((style) => style.value === v) || SCROLL_STYLES[0];
}

// 一帧指数逼近（帧率无关）：dt 越大逼近越多，60fps 单帧走 factor 比例。
export function expStep(current: number, target: number, elapsedMs: number, factor: number): number {
    const diff = target - current;
    if (Math.abs(diff) <= SNAP_PX) return target;
    const k = 1 - Math.pow(1 - factor, Math.max(0, elapsedMs) / FRAME_MS);
    return current + diff * k;
}

// 固定时长 easeOut（VSCode 风格）：到时长即终值。
export function easeOutStep(from: number, to: number, elapsedMs: number, duration: number): number {
    if (elapsedMs >= duration || from === to) return to;
    const t = Math.max(0, elapsedMs) / duration;
    return from + (to - from) * (1 - Math.pow(1 - t, 3));
}

// 把「基准位置 + 增量」钳制到 [0, max]，避免滚过界。
export function clampScrollTarget(from: unknown, delta: unknown, max: unknown): number {
    const limit = Math.max(0, Number(max) || 0);
    const to = (Number(from) || 0) + (Number(delta) || 0);
    return Math.min(limit, Math.max(0, to));
}

// 可滚动上限必须与渲染器自己的钳制口径一致，否则底部会来回跳：
// Ace 算 max 用 $size.scrollerHeight（横滚条出现时已扣掉 scrollBarH 的高度），
// 而 scroller.clientHeight 是 DOM 高度，横滚条出现后仍含那一条（实测差 8px）。
// 目标越过 Ace 的上限 → setScrollTop 被钳回 → 下一格滚轮又把目标推上去，
// 于是滚到底时视图每轮上下抖一次（且看起来「能一直往下滚」）。
export function scrollLimit(session: unknown, renderer: unknown): number {
    const s = session as Dict | null | undefined;
    const r = renderer as Dict | null | undefined;
    const lineHeight = (r && Number(r.lineHeight)) || 16;
    const screenLength = (s && typeof s.getScreenLength === 'function')
        ? (Number(s.getScreenLength()) || 0) : 0;
    const content = screenLength * lineHeight;
    const size = r && r.$size;
    const scrollerHeight = size && Number(size.scrollerHeight);
    const domHeight = r && r.scroller ? Number(r.scroller.clientHeight) : 0;
    // 首选 Ace 记账的视口高（横滚条、extraHeight 都已扣），没算出来时才退回 DOM 高度
    const view = scrollerHeight > 0 ? scrollerHeight : (domHeight || 0);
    const bottomMargin = (r && r.scrollMargin && Number(r.scrollMargin.bottom)) || 0;
    return Math.max(0, content - view + bottomMargin);
}

export function createEditorSmoothScroll(deps: ScrollDeps) {
    // 持续逼近循环：wheel 只推高 _smoothTarget（累积目标），这里每帧向它靠近。
    // duration 风格则用 anim.from + anim.start 每帧算 easeOut。
    function ensureAnim(ace: SmoothAce): void {
        if (ace._smoothAnim) return; // 已在跑，wheel 只需更新 target
        const session = ace.session;
        const anim: SmoothAnim = {raf: 0, last: 0, start: 0, from: session.getScrollTop()};
        ace._smoothAnim = anim;
        const frame = (now: number) => {
            if (ace._smoothAnim !== anim || session !== ace.session) {
                clearAnim(ace);
                return;
            }
            const style = styleOf(deps.getSettings());
            let next: number;
            if (style.mode === 'duration') {
                if (!anim.start) anim.start = now;
                next = easeOutStep(anim.from, ace._smoothTarget as number, now - anim.start, style.duration!);
            } else {
                const dt = anim.last ? now - anim.last : FRAME_MS;
                anim.last = now;
                next = expStep(session.getScrollTop(), ace._smoothTarget as number, dt, style.factor!);
            }
            try {
                session.setScrollTop(next);
            } catch (e) {
                clearAnim(ace);
                return;
            }
            if (next === ace._smoothTarget || session.getScrollTop() !== next) {
                clearAnim(ace); // 到位，或被外部（Ace/分屏同步）改写了位置
            } else {
                anim.raf = requestAnimationFrame(frame);
            }
        };
        anim.raf = requestAnimationFrame(frame);
    }

    function clearAnim(ace: SmoothAce): void {
        const anim = ace && ace._smoothAnim;
        if (!anim) return;
        if (anim.raf) cancelAnimationFrame(anim.raf);
        ace._smoothAnim = null;
        ace._smoothTarget = undefined;
    }

    // 用公开 on('mousewheel') 注册监听器（在 Ace 默认处理器之前执行）。
    // e.preventDefault() 会让 _dispatchEvent 跳过默认处理器（原生 scrollBy 的离散跳行）——
    // vendored Ace: `return n && !t.defaultPrevented ? n(t, this) : void 0`。
    function makeHandler(ace: SmoothAce): (e: Dict) => void {
        return function onSmoothWheel(e: Dict) {
            // ctrl+wheel（缩放）与纯横向滚动不接管，保留原生行为
            try {
                if (e.getAccelKey && e.getAccelKey()) return;
            } catch (err) {}
            if (e.wheelX && !e.wheelY) return;
            const style = styleOf(deps.getSettings());
            if (style.mode === 'off') return; // 关闭：什么都不做，原生滚动照常
            const session = ace.session;
            const renderer = ace.renderer;
            if (!session || !renderer) return;
            const delta = (e.wheelY || 0) * (e.speed || 4);
            if (!delta) return;
            let max = 0;
            try {
                max = scrollLimit(session, renderer);
            } catch (err) {}
            const from = session.getScrollTop();
            // 累积目标：动画进行中以 target 为基准，连续 wheel 不断推高，速度不被锁死
            const base = Number.isFinite(ace._smoothTarget) ? ace._smoothTarget as number : from;
            const to = clampScrollTarget(base, delta, max);
            if (to === from && !ace._smoothAnim) return; // 已到边界且无动画：交回原生让滚动链继续
            ace._smoothTarget = to;
            e.preventDefault(); // 阻止 Ace 原生离散滚动，改由动画驱动
            ensureAnim(ace);
        };
    }

    function hookAce(ace: unknown): void {
        const a = ace as SmoothAce | null | undefined;
        if (!a || a._smoothScrollHooked) return;
        if (typeof a.on !== 'function' || typeof a.off !== 'function') return; // 能力探测：接口变了就回退原生
        const handler = makeHandler(a);
        try { a.on('mousewheel', handler); } catch (e) { return; }
        a._smoothScrollHooked = true;
        a._smoothWheelHandler = handler;
        // session 切换（setMode / 分屏退出）时取消进行中的动画，避免写到旧 session
        const onSession = () => clearAnim(a);
        a._smoothOnSession = onSession;
        try { a.on('changeSession', onSession); } catch (e) {}
        // Ace 销毁（关标签 / reload 重建）时自动清 rAF——两条销毁路径都覆盖，无需改调用方
        const onDestroy = () => clearAnim(a);
        a._smoothOnDestroy = onDestroy;
        try { a.on('destroy', onDestroy); } catch (e) {}
    }

    function unhookAce(ace: unknown): void {
        const a = ace as SmoothAce | null | undefined;
        if (!a || !a._smoothScrollHooked) return;
        clearAnim(a);
        try { if (a._smoothWheelHandler) a.off('mousewheel', a._smoothWheelHandler); } catch (e) {}
        try { if (a._smoothOnSession) a.off('changeSession', a._smoothOnSession); } catch (e) {}
        try { if (a._smoothOnDestroy) a.off('destroy', a._smoothOnDestroy); } catch (e) {}
        a._smoothScrollHooked = false;
        a._smoothWheelHandler = null;
        a._smoothOnSession = null;
        a._smoothOnDestroy = null;
    }

    function applyToAll(): void {
        const docs = (deps.getDocs && deps.getDocs()) || [];
        for (const doc of docs) {
            const d = doc as Dict | null | undefined;
            const ace = d && d.editor && d.editor.aceEditor;
            if (ace) hookAce(ace);
        }
    }

    return {hookAce, unhookAce, applyToAll, clearAnim};
}
