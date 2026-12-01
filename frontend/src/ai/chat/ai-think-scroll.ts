// ai-think-scroll.ts：思考链（.ai-think-body）的滚动跟随状态。S0-2 自 ai-panel.js 闭包迁出。
//
// 语义：默认贴底，流式输出时实时停在最新一行；用户手动上滑即暂停跟随，
// 滚回底部（或流式期间重新展开）时恢复。每个思考体元素一份状态，随元素回收。
//
// 为什么能整块搬（2026-12 实测）：宿主闭包里这个 WeakMap 只有 aiThinkScrollState 一处读写，
// 没有第二个读者——连函数一起搬走后，「谁拥有跟随状态」在构造点一眼可见，而不是埋在
// 一万八千行的闭包里靠搜索找。
//
// 状态边界（arch-policy R7）：模块只持有 WeakMap 与纯数据，不碰 DOM 事件、不写宿主状态。
// 滚动本身仍由宿主做（它要知道元素与可视区），这里只回答「这个思考体跟随到哪了」。

/** 单个思考体的滚动跟随状态。pinned=跟随中，expectedTop=动画期预期落点，bound=已挂监听。 */
export type ThinkScrollState = {pinned: boolean; expectedTop: number; bound: boolean};

const thinkScrollFollow = new WeakMap<object, ThinkScrollState>();

/** 取（必要时创建）某个思考体元素的跟随状态。 */
export function aiThinkScrollState(body: any): ThinkScrollState {
    let st = thinkScrollFollow.get(body);
    if (!st) {
        st = {pinned: true, expectedTop: 0, bound: false};
        thinkScrollFollow.set(body, st);
    }
    return st;
}
