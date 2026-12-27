// ai-scroll-runtime.ts：消息区滚动的两处运行时缓存。S0-5 自 ai-panel.js 闭包迁出。
//
// 两块都不是「配置」，是渲染过程中自洽的短命缓存：
//   · 上次写下的滚动条槽宽——值没变就不写，避免流式帧里反复触发样式重算；
//   · 平滑滚动宽限期的截止时刻——动画中间帧距底很远，不能被误判成「贴底态被挤离底部」。
//
// 为什么不塞进 ai-scroll-follow.ts：那个文件是 128 行零状态的纯函数库
// （createScrollGesture / shouldRefollowGrowth 等全靠入参），加模块级 let 会毁掉它的纯度，
// 也会让「纯判定」和「运行时缓存」混在一处。这里只做后者。
//
// 状态边界（arch-policy R7）：模块不碰 DOM，只回答「要不要写」「现在算不算平滑期」；
// 真正的样式写入与滚动由宿主做。

/** 贴底意图：用户没有主动上滑时保持贴底（流式输出/重绘后自动回到底部）。 */
let stickBottom = true;
/** 上次写下的滚动条槽宽（px）。-1 = 还没写过。 */
let lastScrollbarGutter = -1;
/** 平滑滚动宽限期的截止时刻（performance.now() 口径）。0 = 不在平滑期。 */
let smoothScrollUntil = 0;
/** 拼接截图期间为 true：消息区正被程序滚动着逐片截图，这时滚到顶不代表用户在翻历史。 */
let scrollHold = false;

/** 当前是否应保持贴底。 */
export function stickBottomOn(): boolean {
    return stickBottom;
}

/** 设定贴底意图（原样保存：调用方可能传 true/false，也可能传表达式结果）。 */
export function setStickBottom(value: any): void {
    stickBottom = value;
}

/**
 * 槽宽变了才返回 true（调用方据此决定是否写 CSS 变量）。
 * 相同值连写会在流式帧里反复触发样式重算，这是这里唯一要防的事。
 */
export function gutterIfChanged(sbw: number): boolean {
    if (sbw === lastScrollbarGutter) return false;
    lastScrollbarGutter = sbw;
    return true;
}

/** 记录平滑滚动宽限期截止时刻；0 表示瞬时贴底，直接清零。 */
export function noteSmoothScroll(until: number): void {
    smoothScrollUntil = until;
}

/** 当前是否仍在平滑滚动宽限期内（动画中间帧不该被当成「被挤离底部」）。 */
export function smoothScrollActive(now: number): boolean {
    return now < smoothScrollUntil;
}

/** 拼接截图是否正在进行（转录滚动监听据此不触发「滚到顶加载更早消息」）。 */
export function scrollHeld(): boolean {
    return scrollHold;
}

export function setScrollHeld(value: boolean): void {
    scrollHold = value;
}
