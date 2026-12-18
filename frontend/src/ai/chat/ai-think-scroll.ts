// ai-think-scroll.ts：思考链（.ai-think-body）的滚动跟随状态 + 全量重绘快照。S0-2 自 ai-panel.js 闭包迁出。
//
// 语义：默认贴底，流式输出时实时停在最新一行；用户手动上滑即暂停跟随，
// 滚回底部（或流式期间重新展开）时恢复。每个思考体元素一份状态，随元素回收。
//
// 为什么能整块搬（2026-12 实测）：宿主闭包里这个 WeakMap 只有 aiThinkScrollState 一处读写，没有第二个读者——连函数一起
// 搬走后，「谁拥有跟随状态」在构造点一眼可见，而不是埋在一万八千行的闭包里靠搜索找。
//
// 状态边界（arch-policy R7）：模块只持有 WeakMap 与纯数据，不碰 DOM 事件、不写宿主状态。滚动本身仍由宿主做
// （它要知道元素与可视区），这里只回答「这个思考体跟随到哪了」。
//
// 2026-12-08 补：全量重绘（renderMessagesInner 的 host.innerHTML=''）会换掉整棵消息树，元素身份一变 WeakMap 就
// 回到默认贴底、scrollTop 归零——用户正在读的历史思考链被弹回顶部。快照按 thinkKey（含会话 id，切会话天然不串）
// 记下位置与跟随态，重建后写回新节点。下面两个函数只读写本模块的 WeakMap 与元素自身的滚动属性，不碰宿主状态。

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

/** 单个思考体跨全量重绘要保留的滚动快照。 */
export type ThinkScrollSnapshot = {top: number; pinned: boolean};

/**
 * 全量重绘前调用：按 thinkKey 记下每个思考体的滚动位置与跟随态。
 * 用 thinkKey 而不是元素身份做键——重建后元素身份必然改变，WeakMap 状态随旧元素一起消失。
 */
export function snapshotThinkScrolls(host: any): Map<string, ThinkScrollSnapshot> {
    const snap = new Map<string, ThinkScrollSnapshot>();
    if (!host || typeof host.querySelectorAll !== 'function') return snap;
    const found = Array.from(host.querySelectorAll('.ai-think')); if (host.matches?.('.ai-think')) found.unshift(host); found.forEach((think: any) => {
        const key = think && think.dataset ? think.dataset.thinkKey : '';
        const body = think && think.querySelector ? think.querySelector('.ai-think-body') : null;
        if (!key || !body) return;
        const st = aiThinkScrollState(body);
        snap.set(key, {top: Number(body.scrollTop) || 0, pinned: !!st.pinned});
    });
    return snap;
}

/**
 * 全量重绘后调用：把快照写回重建出的新节点。
 * 流式卡片仍在跟随态时直接贴底（重绘期间内容又长了几行），其余按原位置还原——
 * 包括用户上滑暂停跟随的历史思考链，这正是被重置的那一种。
 * expectedTop 必须跟着同步，否则紧随其后的 scroll 事件会被当成「用户上滑」。
 */
export function restoreThinkScrolls(host: any, snap: Map<string, ThinkScrollSnapshot> | null | undefined): void {
    if (!host || !snap || snap.size === 0) return;
    if (typeof host.querySelectorAll !== 'function') return;
    const found = Array.from(host.querySelectorAll('.ai-think')); if (host.matches?.('.ai-think')) found.unshift(host); found.forEach((think: any) => {
        const key = think && think.dataset ? think.dataset.thinkKey : '';
        const body = think && think.querySelector ? think.querySelector('.ai-think-body') : null;
        const saved = key ? snap.get(key) : null;
        if (!body || !saved) return;
        const st = aiThinkScrollState(body);
        st.pinned = saved.pinned;
        const streaming = !!(think.classList && think.classList.contains('thinking'));
        body.scrollTop = saved.pinned && streaming ? body.scrollHeight : saved.top;
        st.expectedTop = body.scrollTop;
    });
}
