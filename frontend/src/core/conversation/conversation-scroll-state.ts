// 每个消息区独享贴底、截图暂停、平滑动画和槽宽缓存。
// 视图被释放后，DOM 不会被状态表保活。
function createScrollState(){
    let stickBottom = true;
    /** 上次写下的滚动条槽宽（px）。-1 = 还没写过。 */
    let lastScrollbarGutter = -1;
    /** 平滑滚动宽限期的截止时刻（performance.now() 口径）。0 = 不在平滑期。 */
    let smoothScrollUntil = 0;
    /** 拼接截图期间为 true：消息区正被程序滚动着逐片截图，这时滚到顶不代表用户在翻历史。 */
    let scrollHold = false;

    /** 当前是否应保持贴底。 */
    function stickBottomOn(): boolean {
        return stickBottom;
    }

    /** 设定贴底意图（原样保存：调用方可能传 true/false，也可能传表达式结果）。 */
    function setStickBottom(value: any): void {
        stickBottom = value;
    }

    /**
     * 槽宽变了才返回 true（调用方据此决定是否写 CSS 变量）。
     * 相同值连写会在流式帧里反复触发样式重算，这是这里唯一要防的事。
     */
    function gutterIfChanged(sbw: number): boolean {
        if (sbw === lastScrollbarGutter) return false;
        lastScrollbarGutter = sbw;
        return true;
    }

    function syncConversationGutter(host: HTMLElement, panel: HTMLElement) {
        const occupied = Math.max(0, host.offsetWidth - host.clientWidth);
        if (!gutterIfChanged(occupied)) return;
        // 浮层滚动条也要给底栏留出拖动区域，但消息区只扣实际占宽。
        panel.style.setProperty('--ai-sbw', Math.max(12, occupied) + 'px');
        panel.style.setProperty('--ai-scrollbar-occupied', occupied + 'px');
    }

    /** 记录平滑滚动宽限期截止时刻；0 表示瞬时贴底，直接清零。 */
    function noteSmoothScroll(until: number): void {
        smoothScrollUntil = until;
    }

    /** 当前是否仍在平滑滚动宽限期内（动画中间帧不该被当成「被挤离底部」）。 */
    function smoothScrollActive(now: number): boolean {
        return now < smoothScrollUntil;
    }

    /** 拼接截图是否正在进行（转录滚动监听据此不触发「滚到顶加载更早消息」）。 */
    function scrollHeld(): boolean {
        return scrollHold;
    }

    function setScrollHeld(value: boolean): void {
        scrollHold = value;
    }
    return {
        syncConversationGutter,
        settle:undefined as (()=>void)|undefined,
        page:undefined as ((newer:boolean)=>void)|undefined,
        latest:undefined as (()=>void)|undefined,
        paging:false,restoring:false,lastTop:0,
        restored:undefined as ((top:number)=>void)|undefined,lifetime:new AbortController(),stickBottomOn,setStickBottom,scrollHeld,setScrollHeld,noteSmoothScroll,smoothScrollActive,gutterIfChanged};
}
const states=new WeakMap<object,ReturnType<typeof createScrollState>>();
export function conversationScrollState(host?:object|null){
    if(!host) return createScrollState();
    let state=states.get(host);
    if(!state || state.lifetime.signal.aborted) states.set(host,state=createScrollState());
    return state;
}
