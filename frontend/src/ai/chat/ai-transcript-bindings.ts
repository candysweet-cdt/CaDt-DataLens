// 主面板的消息菜单与历史边界检测。手势、跟随和异步尺寸变化由所有会话共用的滚动控制器处理。
import {bindConversationMessages} from '../../core/conversation/conversation-lifecycle.ts';
import {bindConversationScroll,type ConversationScrollPorts} from '../../core/conversation/conversation-scroll.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';

// 每个消息宿主只绑一次。滑轨跳转、折叠和窗口放大都可能让内容不足一屏，
// 这时没有 scroll 事件可等。每帧至多补一页；新边界挂载后才重新测量。
export function watchTranscriptEdges(host: HTMLElement, load: (newer: boolean) => void) {
    const {scrollHeld,smoothScrollActive,lifetime}=conversationScrollState(host);
    const {signal}=lifetime;
    let pending = false;
    let lastTop = host.scrollTop;
    let filling = false;
    function check() {
        pending = false;
        if (signal.aborted || !host.isConnected || scrollHeld() || !host.clientHeight) return;
        const room = host.scrollHeight - host.clientHeight;
        const top = host.scrollTop;
        const up = top < lastTop;
        lastTop = top;
        const short = room <= 1;
        const filled = filling;
        filling = false;
        if (!short && host.dataset.aiRailJump && !filled) return;
        if (!short && smoothScrollActive(performance.now())) return;
        const newer = host.querySelector(':scope > .ai-load-newer');
        // 优先接下文，短页填满后再给上方留出滚动空间，避免触屏从 0 起步无法上翻。
        if (newer && room - top <= 1) {
            filling = short;
            return load(true);
        }
        const earlier = host.querySelector<HTMLElement>(':scope > .ai-load-earlier');
        if (!earlier) return;
        // 归档原文可能在窗口前面；只在交界处补，不要在阅读归档时加载全部正文。
        let edge = earlier.nextElementSibling;
        while (edge && !edge.getClientRects().length) edge = edge.nextElementSibling;
        const offset = edge ? edge.getBoundingClientRect().top - host.getBoundingClientRect().top : -top;
        const margin = Math.min(200, host.clientHeight / 3);
        if (short || (offset >= (up ? -margin : -1) && offset <= margin)) load(false);
    }
    function schedule() {
        if (signal.aborted || pending) return;
        pending = true;
        requestAnimationFrame(check);
    }
    if (typeof ResizeObserver === 'function') {
        const size=new ResizeObserver(schedule);
        size.observe(host);
        signal.addEventListener('abort',()=>size.disconnect(),{once:true});
    }
    // 折叠过程卡只改变子项尺寸，不一定改变宿主尺寸或触发滚动。
    host.addEventListener('transitionend', event => {
        if (event.propertyName === 'height' || event.propertyName === 'grid-template-rows') schedule();
    },{signal});
    host.addEventListener('scroll', () => {
        if (host.scrollTop < lastTop) schedule();
        else lastTop = host.scrollTop;
    }, {passive: true,signal});
    host.addEventListener('scrollend', schedule,{signal});
    return schedule;
}

export type AITranscriptBindingsDeps = {
    handleMessageClick: (e: MouseEvent) => void;
    /** 打开文件引用芯片（带 :行:列 时同步跳行）；缺省 = 当前宿主不支持精确跳转。 */
    openTargets?: Parameters<typeof bindConversationMessages>[2]['openTargets'];
    showAIMessageContextMenu: (e: MouseEvent) => void;
    scroll: ConversationScrollPorts;
};

export type AITranscriptBindings = {bind: (host: HTMLElement) => void};

/**
 * 工厂形态（不是 `bind(host, deps)` 直调）：deps 契约守卫只核对
 * `createXxx(deps: XxxDeps)` 的调用点——单参数直调函数它看不见，等于这批改动没有守卫覆盖。
 */
export function createAITranscriptBindings(deps: AITranscriptBindingsDeps): AITranscriptBindings {
    return {bind: host => bindInto(host, deps)};
}

function bindInto(host: HTMLElement, deps: AITranscriptBindingsDeps): void {
    if (!host) return;
    const {signal}=conversationScrollState(host).lifetime;
    bindConversationMessages(host,signal,deps);
    bindConversationScroll(host,deps.scroll);
}
