import {conversationScrollState} from './conversation-scroll-state.ts';
// ai-scroll-follow.js：AI 消息区「贴底跟随」判定的单一来源。
//
// 只有**用户手势**（滚轮 / 触摸 / 拖滚动条）引起的 scrollTop 变化才算用户接管滚动。布局变化同样会改 scrollTop 与「距底距离」：任务清单、审批卡、消息队列都挂在
// .ai-bottom-stack 这个 overlay 上，出现后消息区靠 padding-bottom 让位（scrollHeight 变大），
// 滚动条 thumb 被顶上去，视觉上就是「滚动条被往上拖」。此时若把「距底 > 80」当成用户上翻，
// 之后流式内容再多也不会再跟到底——用户看到的是「打开任务面板后就不跟随触底了」。
//
// 另一条更容易漏的路径：底部 overlay 收起 / 面板缩放 / 重绘会把 scrollTop 钳小，监听里
// 「scrollTop 比上一帧小 → 用户上滚」的判定同样会被骗。所以判定与手势状态都收在这里，
// 供 ai-panel 的滚动监听与留白刷新共用，并有 ai-scroll-follow.test.ts 作护栏。

import {createIconButton} from '../ui/public.ts';

// 距底多少像素以内算「在底部」（恢复贴底 / 判定贴底态）
export const BOTTOM_SLACK = 80;
// 严格贴底：真的停在最底（留白变化后据此自愈「被误判掉的贴底态」）
export const STRICT_BOTTOM_PX = 4;
// 用户手势结束后仍算「用户在滚」的宽限期：覆盖滚轮惯性、触摸惯性、拖拽松手余波
export const USER_SCROLL_GRACE_MS = 900;
// 兜底：连续这么多次 scrollTop 减小（且间隔在窗口内）就当用户拖动。
// 布局变化的一次钳位是「单发」的，攒不到这个次数；而真实拖动 Chromium 逐帧派发 scroll，
// 几乎没有不到 3 次的情况——这条只防「某环境不发 wheel / touch」时用户彻底无法上翻。
export const SHRINK_BURST = 3;
export const SHRINK_BURST_GAP_MS = 150;

function defaultClock() {
    return typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

// 用户手势窗口：note() 刷新宽限期，begin()/end() 覆盖拖拽全程（拖滚动条可以持续几秒，
// 中间不产生 wheel，只靠时间窗会把后段的滚动误判成布局变化）。
export function createScrollGesture(clock?: () => number): { note: (ms?: number) => void; begin: () => void; end: (ms?: number) => void; active: () => boolean; reset: () => void; } {
    const now = typeof clock === 'function' ? clock : defaultClock;
    let until = -Infinity;
    let held = false;
    const note = (ms?: number | undefined) => {
        until = now() + (typeof ms === 'number' ? ms : USER_SCROLL_GRACE_MS);
    };
    return {
        // 滚轮 / 触摸移动：每次输入刷新宽限期
        note,
        // 手指按下 / 触摸开始 / 拖拽开始
        begin() {
            held = true;
        },
        // 松手：结束 hold，但保留一段宽限期吃掉惯性（未处于 hold 时是空操作，
        // 避免点击消息正文后也把「用户在滚」的宽限期续上）
        end(ms) {
            if (!held) return;
            held = false;
            note(ms);
        },
        active() {
            return held || now() <= until;
        },
        reset() {
            held = false;
            until = -Infinity;
        },
    };
}

// 连续减小计数器：给「没有手势事件、但滚得像个真人」的路径兜底
export function createShrinkBurst(clock?: () => number): { push: () => boolean; reset: () => void; } {
    const now = typeof clock === 'function' ? clock : defaultClock;
    let count = 0;
    let lastAt = -Infinity;
    return {
        // 记录一次 scrollTop 减小；返回是否已攒到「像用户拖动」
        push() {
            const at = now();
            count = at - lastAt <= SHRINK_BURST_GAP_MS ? count + 1 : 1;
            lastAt = at;
            return count >= SHRINK_BURST;
        },
        reset() {
            count = 0;
            lastAt = -Infinity;
        },
    };
}

// 内容异步长高后要不要补底：工具卡自动展开、截图/图片 onload、widget 出图都只在
// 「贴底态、且当前没有用户手势」时跟随；用户正在读历史就一个字都不动。
export function shouldRefollowGrowth(stickBottom: unknown, gap: unknown, byUser: unknown): boolean {
    if (stickBottom !== true || byUser === true) return false;
    const value = Number(gap);
    if (!Number.isFinite(value)) return false; // 量不到就别动
    return value > STRICT_BOTTOM_PX;
}

/**
 * 折叠开合后的滚动补偿：让被点击的折叠头停在原来的视口位置。
 * before / after 是同一元素在 DOM 变更前后相对视口的 top（getBoundingClientRect().top）。
 * 元素被上方内容推下（after > before）→ 增大 scrollTop 把它拉回；反之减小。
 * 量不到（NaN / undefined）就返回 0，宁可不补偿也不乱跳。
 *
 * 为什么要补偿：同一轮被提问卡隔开的多个段共享一个折叠状态，点头时上方续段会跟着
 * 一起开合，改变消息区高度、把视口内容顶走；CSS 的 overflow-anchor:none 只挡浏览器
 * 原生锚定，挡不住这种显式的 display 切换。以用户点的那条折叠头为锚最稳——点哪看哪。
 */
export function anchorScrollDelta(before: unknown, after: unknown): number {
    const b = Number(before);
    const a = Number(after);
    if (!Number.isFinite(b) || !Number.isFinite(a)) return 0;
    return a - b;
}

// 一次 scroll 事件之后该不该继续贴底。
// prev: {stickBottom, lastTop, byUser}；scroll: {top, distance}
// 返回 {stickBottom, refollow}：refollow=true 表示「贴底态被非用户原因挤离了底部」，调用方补一次贴底。
export function nextStickState(prev: { stickBottom?: unknown; lastTop?: unknown; byUser?: unknown; } | null | undefined, scroll: { top?: unknown; distance?: unknown; } | null | undefined): { stickBottom: boolean; refollow: boolean; } {
    const stick = !!(prev && prev.stickBottom);
    const lastTop = Number(prev && prev.lastTop) || 0;
    const byUser = !!(prev && prev.byUser);
    const top = Number(scroll && scroll.top) || 0;
    const distance = Number(scroll && scroll.distance);
    const nearBottom = !(distance > BOTTOM_SLACK); // NaN / 负数（顶部 overscroll）都按「在底部」处理
    if (byUser) {
        // 用户往上滚半像素也解除贴底：只按距底判定的话，轻微上翻后下方内容增长不产生
        // scroll 事件（scrollTop 没变），下一帧就会被整段拽回底部
        if (top < lastTop) return {stickBottom: false, refollow: false};
        return {stickBottom: nearBottom, refollow: false};
    }
    // 非用户手势：落在近底（内容变短 / 重排把位置带回来）就恢复贴底，其余一律不夺权
    if (nearBottom) return {stickBottom: true, refollow: false};
    return {stickBottom: stick, refollow: stick};
}

export type ConversationScrollPorts={
    scrollToBottom: (smooth: boolean) => void;
    updateScrollButton: () => void;
    loadEarlierMessages: (newer?: boolean) => void;
    scheduleOutlineSync: () => void;
    /** 消息区距底像素（滚动钮显隐与「长高是否还该跟随」共用同一口径）。 */
    messagesBottomGap: () => number;
    /** 用户滚动手势窗口（wheel / 触摸 / 滚动条拖拽共用一份）。 */
    scrollGesture?: {active: () => boolean; note: () => void; begin: () => void; end: () => void; reset: () => void};
    /** 非手势连续减小的小爆发判定（观测态）。 */
    shrinkBurst?: {push: () => boolean; reset: () => void};
    /** 上一次滚动位置（面板状态，别在模块里另存一份）。 */
    getScrollLastTop?: () => number;
    setScrollLastTop?: (top: number) => void;
};
export function bindConversationScroll(host:HTMLElement,deps:ConversationScrollPorts){
    const state=conversationScrollState(host);
    const {stickBottomOn,setStickBottom,scrollHeld,smoothScrollActive,lifetime}=state;
    const {scrollGesture=createScrollGesture(),shrinkBurst=createShrinkBurst(),
        getScrollLastTop=()=>state.lastTop,setScrollLastTop=(top:number)=>{state.lastTop=top;}}=deps;
    state.settle=()=>{
        if(lifetime.signal.aborted || scrollHeld() || state.restoring) return;
        if(stickBottomOn() && !scrollGesture.active() && !smoothScrollActive(performance.now())) deps.scrollToBottom(false);
        else deps.updateScrollButton();
        setScrollLastTop(host.scrollTop);
    };
    state.restored=top=>{
        scrollGesture.reset();
        shrinkBurst.reset();
        setScrollLastTop(top);
        deps.updateScrollButton();
    };
    const signal=lifetime.signal;
    let pending=0;
    signal.addEventListener('abort',()=>clearTimeout(pending),{once:true});
    host.addEventListener('scroll', () => {
        if(!host.clientHeight || scrollHeld()) return;
        const top = host.scrollTop;
        const distance = host.scrollHeight - top - host.clientHeight;
        // 判定收在 ai-scroll-follow.js：只有用户手势里的上滚才解除贴底。任务清单 / 审批卡出现后底部留白变高
        // （.ai-bottom-stack 是 overlay，消息区靠 padding-bottom 让位），滚动条 thumb 被顶上去；overlay 收起 / 面板缩放还会把
        // scrollTop 钳小。这些都不是用户在滚——照旧按「距底 > 80 或 scrollTop 变小」判上翻就再也不跟随触底了。
        // 贴底态被挤离底部时这里直接补回去。
        const delta = top - getScrollLastTop();
        const shrunk = delta < -0.5;
        const newer = !!host.querySelector?.('.ai-load-newer');
        let byUser = scrollGesture.active();
        // observing：非手势的单发减小——先观望再决定是不是补底，否则「补底」会立刻
        // 把 scrollTop 顶回去，连续减小的兜底永远攒不起来（无 wheel 的环境上翻失效）
        let observing = false;
        if (!byUser && shrunk) {
            byUser = shrinkBurst.push();
            observing = !byUser;
        } else {
            shrinkBurst.reset();
        }
        const next = nextStickState(
            {stickBottom: stickBottomOn(), lastTop: getScrollLastTop(), byUser},
            {top, distance},
        );
        setStickBottom(!newer && next.stickBottom);
        // 平滑滚动动画期间的中间帧、以及正在观望的减小都不算「被挤离底部」
        if (!newer && next.refollow && !observing && !smoothScrollActive(performance.now())) deps.scrollToBottom(false);
        setScrollLastTop(host.scrollTop);
        deps.updateScrollButton();
        // 拼接截图时滚到顶是程序滚动，不是用户翻历史：这时插入更早的消息会让后面的片整体错位
        // 回收旧轮后内容可能恰好不足一屏。程序贴底到 0 不能马上把刚移走的历史再加载回来。
        // 提前一小段续读。补偿后的 scrollTop 已同步到基线，不能反向触发另一次补页。
        const margin = Math.min(200, host.clientHeight / 3);
        if (!scrollHeld() && byUser && !host.dataset?.aiRailJump) {
            if (newer && delta > 0.5 && distance <= margin) deps.loadEarlierMessages(true);
            else if (shrunk && top <= margin) deps.loadEarlierMessages();
        }
        deps.scheduleOutlineSync();
    },{signal});
    // 用户滚动意图（判定的另一半）：滚轮 / 触摸移动按次刷新宽限期，
    // 滚动条与触屏拖拽用 begin/end 覆盖整段手势（拖拽期间不产生 wheel）。
    host.addEventListener('wheel', (event: WheelEvent) => {
        scrollGesture.note();
        // 短页或滑轨正好落到边界时，继续滚动不会再有 scroll 事件。
        if (scrollHeld() || event.ctrlKey) return;
        if (event.deltaY < 0 && host.scrollTop <= 0) deps.loadEarlierMessages();
        if (event.deltaY > 0 && host.scrollHeight - host.clientHeight <= host.scrollTop + 1 &&
            host.querySelector?.('.ai-load-newer')) deps.loadEarlierMessages(true);
    }, {passive:true,signal});
    host.addEventListener('keydown', (event: KeyboardEvent) => {
        if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) scrollGesture.note();
    },{signal});
    host.addEventListener('touchstart', () => scrollGesture.begin(), {passive:true,signal});
    host.addEventListener('touchmove', () => scrollGesture.note(), {passive:true,signal});
    host.addEventListener('touchend', () => scrollGesture.end(), {passive:true,signal});
    host.addEventListener('touchcancel', () => scrollGesture.end(), {passive:true,signal});
    // WebView2/Chromium 把滚动条上的指针事件派发到被滚动的元素本身：只有按在
    // 滚动条槽里才进入拖拽态，点消息正文不该开启「用户在滚」的窗口
    host.addEventListener('pointerdown', (e: MouseEvent) => {
        const rect = host.getBoundingClientRect();
        const x = e.clientX - rect.left - host.clientLeft;
        if (x >= host.clientWidth) scrollGesture.begin();
    },{signal});
    const endScrollGesture = () => scrollGesture.end();
    window.addEventListener('pointerup', endScrollGesture,{signal});
    window.addEventListener('pointercancel', endScrollGesture,{signal});
    // 内容异步长高（工具卡自动展开、截图/图片 onload、widget 出图）不产生 scroll 事件：
    // 贴底态只靠渲染帧跟随的话，帧走完之后的长高就再也补不回来——滚动条卡在半空、
    // 距底几百像素，也没有任何事件把它拉回去（用户看到的就是「定死」）。
    // 盯每个消息节点的高度，长高时若仍贴底就补一次；改 scrollTop 不改节点尺寸，
    // 不会自激。图片 load 再兜一路（少数宿主不派发 RO 回调）。
    const refollowAfterGrowth = () => {
        if(!host.clientHeight || scrollHeld() || host.querySelector?.('.ai-load-newer')) return;
        if(stickBottomOn() && (scrollGesture.active() || smoothScrollActive(performance.now()))){
            if(!pending && typeof window.setTimeout==='function') pending=window.setTimeout(()=>{
                pending=0;
                refollowAfterGrowth();
            },USER_SCROLL_GRACE_MS+1);
            return;
        }
        if (!shouldRefollowGrowth(stickBottomOn(), deps.messagesBottomGap(), scrollGesture.active())) return;
        deps.scrollToBottom(false);
    };
    if (typeof ResizeObserver === 'function') {
        const growthRO = new ResizeObserver(() => {
            if (host.parentElement) state.syncConversationGutter(host, host.parentElement);
            refollowAfterGrowth();
        });
        const watch = (node: any) => {
            if (node && node.nodeType === 1) growthRO.observe(node);
        };
        for (const child of host.children) watch(child);
        growthRO.observe(host);
        const mutations=new MutationObserver((records) => {
            for (const record of records) {
                for (const node of record.removedNodes) {
                    if ((node as any).nodeType === 1) growthRO.unobserve(node as any);
                }
                for (const node of record.addedNodes) watch(node);
            }
            refollowAfterGrowth();
        });
        mutations.observe(host, {childList:true});
        signal.addEventListener('abort',()=>{mutations.disconnect();growthRO.disconnect();},{once:true});
    }
    host.addEventListener('load', refollowAfterGrowth, {capture:true,signal});

}

// 增量卡、完整正文和异步布局都按同一视图的手势状态收尾。
export function settleConversationScroll(body:HTMLElement){
    const state=conversationScrollState(body);
    if(state.settle) return state.settle();
    if(!state.scrollHeld() && !state.restoring && state.stickBottomOn()) body.scrollTop=body.scrollHeight;
}
export function conversationFollowing(body:HTMLElement){return conversationScrollState(body).stickBottomOn();}
export function conversationScrollPosition(body:HTMLElement | null | undefined, previous?:number) {
    if (!body || body.clientHeight===0) return previous;
    return conversationFollowing(body) ? undefined : body.scrollTop;
}
// 主动上翻后即使距底很近也给出返回入口，程序跟随时只在明显离开底部后显示。
export function conversationEndVisible(body:HTMLElement){
    if(body.querySelector?.('.ai-load-newer')) return true;
    const gap=body.scrollHeight-body.clientHeight-body.scrollTop;
    return gap>(conversationFollowing(body)?200:STRICT_BOTTOM_PX);
}
export function observeConversationScroll(body:HTMLElement) {
    const state=conversationScrollState(body);
    const {stickBottomOn:following,setStickBottom,scrollHeld,lifetime}=state;
    state.lastTop=body.scrollTop;
    const gesture=createScrollGesture();
    const anchor=document.createElement('div');
    anchor.className='conversation-scroll-anchor';
    const button=createIconButton({appearance:'plain',className:'ai-scroll-btn hidden',
        icon:'arrow-down',accessibleName:'回到底部'});
    anchor.append(button);
    body.after(anchor);
    const gap=()=>body.scrollHeight-body.scrollTop-body.clientHeight;
    function syncButton(){
        button.classList.toggle('hidden',!conversationEndVisible(body));
    }
    function update(){
        if(lifetime.signal.aborted || !body.clientHeight || scrollHeld()) return;
        if(following() && !gesture.active()) body.scrollTop=body.scrollHeight;
        state.lastTop=body.scrollTop;
        syncButton();
    }
    function end(){
        setStickBottom(true);
        gesture.reset();
        if(body.querySelector('.ai-load-newer')) state.latest?.();
        update();
    }
    button.addEventListener('click',end,{signal:lifetime.signal});
    bindConversationScroll(body,{
        scrollGesture:gesture,
        scrollToBottom:update,updateScrollButton:syncButton,messagesBottomGap:gap,
        scheduleOutlineSync:()=>{},loadEarlierMessages:newer=>state.page?.(!!newer),
    });
    return {following,update,end,
        dispose(){anchor.remove();lifetime.abort();},
    };
}
