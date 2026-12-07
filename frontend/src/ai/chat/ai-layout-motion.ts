// ai-layout-motion.js：AI 面板「布局高度变化」动效的纯判定层。
//
// 消息区（.ai-messages）靠 padding-bottom 给底部堆叠区（队列 / 任务卡 / 审批卡）让位，
// 堆叠区变矮时 padding 跟着缩小、贴底态要补底。直接硬切会看到面板瞬间「缩一截」。
// 这里只放可单测的判定：要不要补一段收缩动画、用多长、从多高收到多高。DOM/动画在调用方做。
//
// 约定（时长与缓动的真源是 styles/tokens.css 的 --dur-2 / --ease-out，见 LAYOUT_MOTION_OPTIONS）：
// 只动 opacity / height 这类可合成或局部布局属性；尊重系统 prefers-reduced-motion，减少动画时一律不播；
// 高度差太小（≤1px）不播——避免噪声动画与无谓的逐帧补底。

// 读不到令牌时的回落值（Node 测试环境没有 document，也走这条），与 tokens.css 当前取值同量级。
export const DUR2_FALLBACK_MS = 180;
export const EASE_OUT_FALLBACK = 'cubic-bezier(.2, .7, .3, 1)';
// 高度差不超过这个像素数就跳过动画：1px 的收缩肉眼不可见，只带来逐帧补底开销。
export const MIN_MOTION_DELTA_PX = 1;

// 是否要为一次「旧高度 → 新高度」的变化补收缩/展开动画。
// reduceMotion: boolean（来自 matchMedia('(prefers-reduced-motion: reduce)')）
// animateAvailable: boolean（运行时是否支持 Element.animate）
export function shouldAnimateLayout(oldHeight: unknown, newHeight: unknown, reduceMotion: boolean, animateAvailable: boolean): boolean {
    if (reduceMotion || !animateAvailable) return false;
    const from = Number(oldHeight);
    const to = Number(newHeight);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
    return Math.abs(from - to) > MIN_MOTION_DELTA_PX;
}

// 生成 Web Animations 的高度补间关键帧。overflow:hidden 让收缩过程中溢出的子行不闪出容器。
export function heightKeyframes(oldHeight: number, newHeight: number): Array<{ height: string; overflow: string; }> {
    return [
        {height: Math.round(oldHeight) + 'px', overflow: 'hidden'},
        {height: Math.round(newHeight) + 'px', overflow: 'hidden'},
    ];
}

// 纯解析：把 CSS 时长值（"180ms" / "0.18s" / 空串 / 垃圾值）转成整数毫秒，拿不准就回落。
export function parseMotionMs(raw: unknown, fallback: number): number {
    if (typeof raw !== 'string') return fallback;
    const m = raw.trim().match(/^(\d*\.?\d+)(ms|s)$/i);
    if (!m) return fallback;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.round(m[2].toLowerCase() === 's' ? n * 1000 : n);
}

// 读 :root 上的动效令牌。几何令牌与主题无关（见 tokens.css 头注），运行期不会变，故结果照属性名缓存。
const tokenCache = new Map<string, string>();
export function readMotionToken(name: string, fallback: string): string {
    if (tokenCache.has(name)) return tokenCache.get(name) as string;
    let value = fallback;
    // 无 document（Node 测试）或令牌尚未生效时回落，不把空串当成合法值缓存出去。
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
        const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        if (raw) value = raw;
    }
    tokenCache.set(name, value);
    return value;
}

// WAAPI 选项。**用 getter 而不是常量**：模块求值可能早于样式表生效（Vite 的 CSS 注入顺序不保证），
// 在导入期读令牌会稳定读到空串、把回退值缓存死；改成 animate() 取字典属性时才求值就对了。
// 对象仍然冻结，调用方误改不了（原测试就是钉这一条）。
export const LAYOUT_MOTION_OPTIONS = Object.freeze({
    get duration() { return parseMotionMs(readMotionToken('--dur-2', DUR2_FALLBACK_MS + 'ms'), DUR2_FALLBACK_MS); },
    get easing() { return readMotionToken('--ease-out', EASE_OUT_FALLBACK); },
});
