// 滚动与布局几何（B48）：贴底滚动 / 滚动条槽宽 / 消息区留白补底 / 底部浮层定位。
// 六个函数原先散在面板闭包里，共用 el 表与 panel 两个活引用、两个帧句柄状态
//（scrollLastTop / underflowResyncRaf）与同一套贴底口径。贴底意图、平滑滚动宽限期与
// 槽宽去重的运行时状态在 ai-scroll-runtime.ts，这里直接 import。
import {gutterIfChanged, noteSmoothScroll, setStickBottom, stickBottomOn} from './ai-scroll-runtime.ts';
import {STRICT_BOTTOM_PX} from './ai-scroll-follow.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';

export type AIScrollLayoutDeps = {
    /** el 表与面板根元素：活引用，每次调用现取（渲染会重建节点）。 */
    nodes: () => {el: AIDomRefs; panel: HTMLElement};
    /** 统计弹层在 settings 域：positionOverlays 要让弹层跟着底部浮层一起定位。 */
    overlay: {
        statsPopKind: () => string;
        positionStatsPop: (kind: string) => void;
    };
};

export function createAIScrollLayout(deps: AIScrollLayoutDeps) {
    // 消息区上一次滚动位置：滚动监听靠它区分「向上滚」（解除贴底）与「向下滚 / 内容增长」。
    // chat-factory 经宿主的 getScrollLastTop / setScrollLastTop 端口读写同一份。
    let scrollLastTop = 0;
    // 留白二次校准的帧句柄：底部浮层一次性长高（展开任务清单、审批卡首帧）时，这一帧量到的
    // 盒高可能还没定型，下一帧再校一次。校完没变化就不再排。
    let disposed = false;
    let underflowResyncRaf = 0;

    // 消息区滚动条槽宽交给 CSS：.ai-bottom-stack::before 用它让位。堆叠区 z-index 高于消息区，若铺底整块铺满就会把滚动条
    // 下半截一起盖住——看不见也拖不动。滚动条有两种形态：经典（占布局宽度，实测 >0）与 Edge Fluent 式浮层（不占宽度，实测 0），
    // 两种都得让位，所以取实测值与浮层宽度（12px）的较大者——多让出的几像素只是同色 --bg，看不出来。
    // 值没变就不写。
    function syncScrollbarGutter() {
        const {el, panel} = deps.nodes();
        if (!el.messages) return;
        const measured = Math.round(el.messages.offsetWidth - el.messages.clientWidth);
        const sbw = Math.max(12, measured);
        if (!gutterIfChanged(sbw)) return;
        panel.style.setProperty('--ai-sbw', sbw + 'px');
    }

    function scrollToBottom(smooth: any) {
        const {el} = deps.nodes();
        if (!el.messages) return;
        const top = Math.max(0, el.messages.scrollHeight - el.messages.clientHeight);
        // 平滑滚动的宽限期：动画中间的帧距底还很远，不能被当成「贴底态被布局挤离底部」 再补一次瞬时跳底（那动画就没了）
        noteSmoothScroll(smooth ? performance.now() + 800 : 0);
        if (smooth && el.messages.scrollTo) el.messages.scrollTo({top, behavior: 'smooth'});
        else el.messages.scrollTop = top;
        setStickBottom(true);
        // 同步基准位置：scroll 事件是异步派发的，等它派发前若来了下一次判定（流式帧、补底），旧的基准会把这次程序贴底当成
        // 「scrollTop 变大」，反过来把用户紧跟着的一次上滚吞掉。
        scrollLastTop = el.messages.scrollTop;
        updateScrollButton();
    }

    // 距底距离（小于 0 的 overscroll 归零）：滚动跟随的所有判定共用这一个口径
    function messagesBottomGap(): number {
        const {el} = deps.nodes();
        if (!el.messages) return 0;
        const gap = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight;
        return gap > 0 ? gap : 0;
    }

    function updateScrollButton() {
        // 滚动条随内容增长才出现/消失：贴在这里同步槽宽，流式增长与重排都不会漏。
        syncScrollbarGutter();
        const {el} = deps.nodes();
        if (!el.scrollBtn || !el.messages) return;
        el.scrollBtn.classList.toggle('hidden', messagesBottomGap() <= 200 && !el.messages.querySelector?.('.ai-load-newer'));
    }

    function positionOverlays() {
        syncMessagesUnderflow();
        const {el, panel} = deps.nodes();
        if (!el.composer) return;
        const panelRect = panel.getBoundingClientRect();
        const composerRect = el.composer.getBoundingClientRect();
        if (!panelRect.height) return;
        // composer 下面还有统计行：以 composer 上方最靠上的可见覆盖物为基准
        // （上下文警告条 → 任务清单 → composer），避免按钮/菜单压在它们上面。
        const overlay = [el.ctxBanner, el.todos, el.composer].find((node: any) =>
            node && !node.classList.contains('hidden') && node.getBoundingClientRect().height > 0);
        const refRect = overlay ? overlay.getBoundingClientRect() : composerRect;
        const bottom = Math.max(8, panelRect.bottom - refRect.top + 8);
        if (el.slash) {
            el.slash.style.bottom = bottom + 'px';
            el.slash.style.left = Math.max(9, composerRect.left - panelRect.left) + 'px';
            el.slash.style.right = Math.max(9, panelRect.right - composerRect.right) + 'px';
        }
        if (el.scrollBtn) {
            el.scrollBtn.style.bottom = bottom + 'px';
            // 居中挂在覆盖物正上方（CSS 里用 translateX(-50%) 对齐中心）。
            // composer 量到非正宽度（挤压段面板被压到近 0 / 面板隐藏）时跳过水平定位：
            // 那一帧的中心是脏几何，写下去会在面板恢复后一直偏着（收起展开后按钮不在中间）。
            if (composerRect.width > 0) {
                const center = composerRect.left - panelRect.left + composerRect.width / 2;
                el.scrollBtn.style.left = center + 'px';
                el.scrollBtn.style.right = 'auto';
            }
        }
        const kind = deps.overlay.statsPopKind();
        if (kind) deps.overlay.positionStatsPop(kind);
    }

    // 消息区占满面板全高（滚动条轨道随之占满），底部堆叠区浮在其上： 消息内容 padding-bottom 跟随堆叠区实际高度。
    // 刷新统一走 positionOverlays （todos/警告条渲染、会话切换、窗口缩放都会调它），打字增行走 input 事件。
    // 不用 ResizeObserver：部分宿主（IAB 节流渲染帧）不派发 RO 回调。
    function syncMessagesUnderflow() {
        if (disposed) return;
        const {el, panel} = deps.nodes();
        // 头部实测高度写给面板：底部堆叠区的 max-height 以「头部工具行以下」为界，
        // 面板极矮时堆叠区（输入区 + 铺底）不再压住头部（会话标题 / 智能体团队 / 终端）
        if (el.head) {
            const headH = Math.round(el.head.getBoundingClientRect().height);
            panel.style.setProperty('--ai-head-h', headH + 'px');
        }
        if (!el.bottomStack || !el.messages) return;
        const h = Math.round(el.bottomStack.getBoundingClientRect().height);
        const pad = h > 0 ? (h + 12) + 'px' : '';
        if (el.messages.style.paddingBottom !== pad) {
            // 补底判定要在写留白之前取：写完 padding 就「不贴底」了
            const gap = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight;
            el.messages.style.paddingBottom = pad;
            // 留白变化直接改「距底距离」（scrollHeight 变大），但 scrollTop 不动、也不派发 scroll 事件——贴底态就地补回去。
            // 否则任务清单 / 审批卡出现后要等下一个流式帧 才跟到底，流已结束（正在等审批）时就永远停在被顶上去的位置。
            // 严格贴底（gap ≈ 0）也算贴底并顺手把 stickBottom 修回来：旧版本被布局误判掉 的贴底态不必等用户手动再滚一次才恢复
            if ((stickBottomOn() || gap <= STRICT_BOTTOM_PX) && !el.messages.querySelector?.('.ai-load-newer')) {
                setStickBottom(true);
                scrollToBottom(false);
            }
            // 展开任务清单 / 审批卡首帧这类一次性长高，量到的可能还是展开前的盒高（子树这帧才建立、字体行高还没定型）：下一帧再校一次，
            // 别让留白差一截、末条消息被浮层压住。
            if (!underflowResyncRaf) {
                underflowResyncRaf = requestAnimationFrame(() => {
                    underflowResyncRaf = 0;
                    syncMessagesUnderflow();
                });
            }
        }
        syncScrollbarGutter();
    }

    function dispose() {
        disposed = true;
        if (underflowResyncRaf) cancelAnimationFrame(underflowResyncRaf);
        underflowResyncRaf = 0;
    }

    return {
        dispose,
        syncScrollbarGutter,
        scrollToBottom,
        messagesBottomGap,
        updateScrollButton,
        positionOverlays,
        syncMessagesUnderflow,
        lastTop: () => scrollLastTop,
        setLastTop: (top: number) => { scrollLastTop = top; },
    };
}
