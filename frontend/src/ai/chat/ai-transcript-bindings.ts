// ai-transcript-bindings.ts：消息区（el.messages）的事件绑定。
//
// 架构评估提交 9 第一步（原 ai-panel.js:12152-12238，86 行）。
//
// 为什么先拆这一段：它是 bindPanelInteractions 里**最重**的一组监听（8 个事件 + 一个 ResizeObserver + 一个 MutationObserver），
// 而且只服务一个节点。留在宿主里意味着「谁拥有消息区」永远说不清；搬出来后面板只剩一句 `bindTranscriptInteractions(el.messages, …)`。
//
// 三条事故级语义（都是这里独有的）：
//   ① 贴底跟随只在「用户手势里的上滚」时解除：任务清单 / 审批卡出现会让消息区变矮，overlay 收起又会把 scrollTop 钳小
//      ——这些都不是用户在滚，照旧判上翻就再也不跟随了；
//   ② 非手势的「单发减小」要先观望再决定补不补底，否则补底立刻把 scrollTop 顶回去、连续减小的兜底永远攒不起来
//      （无 wheel 环境上翻失效）；
//   ③ 内容异步长高（工具卡展开 / 图片 onload / widget 出图）不产生 scroll 事件，必须靠 ResizeObserver 补一次贴底，
//      否则滚动条卡在半空、「定死」。
import {nextStickState, shouldRefollowGrowth} from './ai-scroll-follow.ts';
import {setStickBottom, scrollHeld, smoothScrollActive, stickBottomOn} from './ai-scroll-runtime.ts';

type HostLike = any;

export type AITranscriptBindingsDeps = {
    handleMessageClick: (e: Event) => void;
    /** 打开文件引用芯片（带 :行:列 时同步跳行）；缺省 = 当前宿主不支持精确跳转。 */
    openTargets?: (targets: Array<{path: string; line: number; column: number}>) => void;
    showAIMessageContextMenu: (e: MouseEvent) => void;
    scrollToBottom: (smooth: boolean) => void;
    updateScrollButton: () => void;
    loadEarlierMessages: (newer?: boolean) => void;
    scheduleOutlineSync: () => void;
    /** 消息区距底像素（滚动钮显隐与「长高是否还该跟随」共用同一口径）。 */
    messagesBottomGap: () => number;
    /** 用户滚动手势窗口（wheel / 触摸 / 滚动条拖拽共用一份）。 */
    scrollGesture: {active: () => boolean; note: () => void; begin: () => void; end: () => void; reset: () => void};
    /** 非手势连续减小的小爆发判定（观测态）。 */
    shrinkBurst: {push: () => boolean; reset: () => void};
    /** 上一次滚动位置（面板状态，别在模块里另存一份）。 */
    getScrollLastTop: () => number;
    setScrollLastTop: (top: number) => void;
};

export type AITranscriptBindings = {bind: (host: HostLike) => void};

/**
 * 工厂形态（不是 `bind(host, deps)` 直调）：deps 契约守卫只核对
 * `createXxx(deps: XxxDeps)` 的调用点——单参数直调函数它看不见，等于这批改动没有守卫覆盖。
 */
export function createAITranscriptBindings(deps: AITranscriptBindingsDeps): AITranscriptBindings {
    return {bind: (host: HostLike) => bindInto(host, deps)};
}

function bindInto(host: HostLike, deps: AITranscriptBindingsDeps): void {
    if (!host) return;
    host.addEventListener('click', deps.handleMessageClick);
    // 文件引用芯片：点击在编辑器打开（带 :行:列 时同步跳行）
    host.addEventListener('click', (e: any) => {
        const chip = e.target.closest && e.target.closest('.ai-file-ref[data-ai-ref-path]');
        if (!chip || typeof deps.openTargets !== 'function') return;
        deps.openTargets([{
            path: chip.dataset.aiRefPath,
            line: Number(chip.dataset.aiRefLine) || 0,
            column: Number(chip.dataset.aiRefCol) || 0,
        }]);
    });
    host.addEventListener('contextmenu', (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        deps.showAIMessageContextMenu(e as MouseEvent);
    });
    host.addEventListener('scroll', () => {
        const top = host.scrollTop;
        const distance = host.scrollHeight - top - host.clientHeight;
        // 判定收在 ai-scroll-follow.js：只有用户手势里的上滚才解除贴底。任务清单 / 审批卡出现后底部留白变高
        // （.ai-bottom-stack 是 overlay，消息区靠 padding-bottom 让位），滚动条 thumb 被顶上去；overlay 收起 / 面板缩放还会把
        // scrollTop 钳小。这些都不是用户在滚——照旧按「距底 > 80 或 scrollTop 变小」判上翻就再也不跟随触底了。
        // 贴底态被挤离底部时这里直接补回去。
        const delta = top - deps.getScrollLastTop();
        const shrunk = delta < -0.5;
        const newer = !!host.querySelector?.('.ai-load-newer');
        let byUser = deps.scrollGesture.active();
        // observing：非手势的单发减小——先观望再决定是不是补底，否则「补底」会立刻
        // 把 scrollTop 顶回去，连续减小的兜底永远攒不起来（无 wheel 的环境上翻失效）
        let observing = false;
        if (!byUser && shrunk) {
            byUser = deps.shrinkBurst.push();
            observing = !byUser;
        } else {
            deps.shrinkBurst.reset();
        }
        const next = nextStickState(
            {stickBottom: stickBottomOn(), lastTop: deps.getScrollLastTop(), byUser},
            {top, distance},
        );
        setStickBottom(!newer && next.stickBottom);
        // 平滑滚动动画期间的中间帧、以及正在观望的减小都不算「被挤离底部」
        if (!newer && next.refollow && !observing && !smoothScrollActive(performance.now())) deps.scrollToBottom(false);
        deps.setScrollLastTop(host.scrollTop);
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
    });
    // 用户滚动意图（判定的另一半）：滚轮 / 触摸移动按次刷新宽限期，
    // 滚动条与触屏拖拽用 begin/end 覆盖整段手势（拖拽期间不产生 wheel）。
    host.addEventListener('wheel', (event: WheelEvent) => {
        deps.scrollGesture.note();
        // 短页或滑轨正好落到边界时，继续滚动不会再有 scroll 事件。
        if (scrollHeld() || event.ctrlKey) return;
        if (event.deltaY < 0 && host.scrollTop <= 0) deps.loadEarlierMessages();
        if (event.deltaY > 0 && host.scrollHeight - host.clientHeight <= host.scrollTop + 1 &&
            host.querySelector?.('.ai-load-newer')) deps.loadEarlierMessages(true);
    }, {passive: true});
    host.addEventListener('keydown', (event: KeyboardEvent) => {
        if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) deps.scrollGesture.note();
    });
    host.addEventListener('touchstart', () => deps.scrollGesture.begin(), {passive: true});
    host.addEventListener('touchmove', () => deps.scrollGesture.note(), {passive: true});
    host.addEventListener('touchend', () => deps.scrollGesture.end(), {passive: true});
    host.addEventListener('touchcancel', () => deps.scrollGesture.end(), {passive: true});
    // WebView2/Chromium 把滚动条上的指针事件派发到被滚动的元素本身：只有按在
    // 滚动条槽里才进入拖拽态，点消息正文不该开启「用户在滚」的窗口
    host.addEventListener('pointerdown', (e: MouseEvent) => {
        const rect = host.getBoundingClientRect();
        const x = e.clientX - rect.left - host.clientLeft;
        if (x >= host.clientWidth) deps.scrollGesture.begin();
    });
    const endScrollGesture = () => deps.scrollGesture.end();
    window.addEventListener('pointerup', endScrollGesture);
    window.addEventListener('pointercancel', endScrollGesture);
    // 内容异步长高（工具卡自动展开、截图/图片 onload、widget 出图）不产生 scroll 事件：
    // 贴底态只靠渲染帧跟随的话，帧走完之后的长高就再也补不回来——滚动条卡在半空、
    // 距底几百像素，也没有任何事件把它拉回去（用户看到的就是「定死」）。
    // 盯每个消息节点的高度，长高时若仍贴底就补一次；改 scrollTop 不改节点尺寸，
    // 不会自激。图片 load 再兜一路（少数宿主不派发 RO 回调）。
    const refollowAfterGrowth = () => {
        if (!shouldRefollowGrowth(stickBottomOn(), deps.messagesBottomGap(), deps.scrollGesture.active())) return;
        deps.scrollToBottom(false);
    };
    if (typeof ResizeObserver === 'function') {
        const growthRO = new ResizeObserver(refollowAfterGrowth);
        const watch = (node: any) => {
            if (node && node.nodeType === 1) growthRO.observe(node);
        };
        for (const child of host.children) watch(child);
        new MutationObserver((records) => {
            for (const record of records) {
                for (const node of record.removedNodes) {
                    if ((node as any).nodeType === 1) growthRO.unobserve(node as any);
                }
                for (const node of record.addedNodes) watch(node);
            }
        }).observe(host, {childList: true});
    }
    host.addEventListener('load', refollowAfterGrowth, true);
}
