// session-rail.js：AI 会话消息导航滑轨。
// 面板左缘一条可滚动的短横线列表，每项对应一轮用户消息（数据来自 session-outline 的 snapshot）。
// hover 立即出两段式气泡（标题=用户消息，描述=助手回复预览），点击/键盘定位到该消息。
// 数据筛选、当前位置判定、跳转全部复用 createSessionOutlineController，本模块只做呈现与交互。
// 显隐同时考虑设置开关、面板宽度和当前会话轮次。
import {el} from '../../core/dom.ts';
import {createMarkerButton} from '../../core/ui/public.ts';

// 正文理想宽度：低于这个宽度时，贴着左缘的滑轨会盖到正文上（滑轨是 absolute 浮层，
// 不会推挤内容，只能靠「面板够不够宽」决定要不要出现）。
export const RAIL_TEXT_WIDTH = 920;
// 正文之外的固定占位，全部从面板宽度里扣掉才轮到正文：
//   消息区左右 padding 22（.ai-messages 的 0 11px）
// + 消息区滚动条 8（--scrollbar-size）
// + 滑轨自身 20（.ai-session-rail 的 left 2 + width 18）
export const RAIL_RESERVED_WIDTH = 50;
// 面板宽度低于此值不显示滑轨：正文不足 RAIL_TEXT_WIDTH 时让位给正文。
export const RAIL_MIN_WIDTH = RAIL_TEXT_WIDTH + RAIL_RESERVED_WIDTH;
const TICK_GAP_PX = 8; // 短横线之间的固定间距；超出可视高度时由滑轨自身滚动浏览

// 单轮及轮内插话无需滑轨，保留多轮会话中可用的定位入口。
export function shouldShowRail(
    enabled: unknown,
    panelWidth: unknown,
    snapshot: {items?: ReadonlyArray<{round: number}>} | null,
    minWidth = RAIL_MIN_WIDTH,
) {
    const items = snapshot?.items ?? [];
    return enabled === true && Number(panelWidth) >= minWidth && items.length > 1
        && items.some((item) => item.round > 1);
}

// 把 snapshot.items 映射成要渲染的刻度：每轮一条短横线，不抽稀、不压缩。
// top 为相对滑轨内容顶部的像素位置；active 为是否当前轮。纯函数，可单测。
// centerY：刻度块中心在滑轨坐标系里的目标位置（默认轨道中点）。滑轨自身不占满面板高度
//（底部让开 composer），要按「整个面板」居中就由调用方传面板中心相对轨道顶的偏移。
export function railTicks(snapshot?: any, trackHeight?: any, maxTicks?: any, centerY?: any) {
    const items = (snapshot && snapshot.items) || [];
    const active = Number(snapshot && snapshot.activeIndex);
    const n = items.length;
    if (!n) return {ticks: [], contentHeight: 0, gap: TICK_GAP_PX};
    const height = Number(trackHeight) > 0 ? Number(trackHeight) : 400;
    const explicitCap = Number(maxTicks) > 0 ? Math.round(Number(maxTicks)) : 0;
    const gap = explicitCap > 0 ? Math.max(TICK_GAP_PX, (height - TICK_GAP_PX) / Math.max(1, explicitCap - 1)) : TICK_GAP_PX;
    const contentHeight = Math.max(height, TICK_GAP_PX * n);
    // 刻度块居中：默认轨道内居中；内容超过一屏时不居中，从顶部铺开滚动。
    const span = TICK_GAP_PX + gap * (n - 1);
    const wanted = Number(centerY);
    const center = Number.isFinite(wanted) && wanted > 0 ? wanted : height / 2;
    const maxOffset = Math.max(0, height - span);
    const offset = contentHeight > height ? 0 : Math.min(maxOffset, Math.max(0, center - span / 2));
    const ticks = items.map((item?: any, i?: any) => ({
        index: Number(item && item.index),
        round: Number(item && item.round) || i + 1,
        text: String(item && item.text || ''),
        summary: String(item && item.summary || ''),
        steer: item && item.steer === true,
        top: offset + TICK_GAP_PX / 2 + i * gap,
        active: Number(item && item.index) === active,
    }));
    return {ticks, contentHeight, gap};
}

// 像素滚轮保留触控板细步，行模式按一格，页模式按视口；不把每次 1px 移动强制取整成 8px。
export function nextRailScroll(top: number, delta: number, viewport: number, content: number, mode = 0) {
    const scale = mode === 1 ? TICK_GAP_PX : mode === 2 ? viewport : 1;
    return Math.max(0, Math.min(content - viewport, top + delta * scale));
}

type RailItem = {index: number; round: number; text: string; summary: string; steer: boolean};
type RailSnapshot = {sessionId: string; activeIndex: number; items: RailItem[]};
type RailTick = RailItem & {top: number; active: boolean};

// ctx: {panel, snapshot(), onJump(index)}
// 返回 {render(snapshot), syncActive(activeIndex), syncVisibility(enabled, panelWidth), dispose()}
/**
 * createSessionRail 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type SessionRailDeps = {
    onJump: (...args: any[]) => any;
    panel: HTMLElement;
};

export function createSessionRail(ctx: SessionRailDeps) {
    const panel = ctx.panel;
    if (!panel) return {render() {}, syncActive() {}, syncVisibility() {}, dispose() {}};

    const root = el('div', 'ai-session-rail hidden');
    root.setAttribute('role', 'navigation');
    root.setAttribute('aria-label', '会话消息导航');
    const track = el('div', 'ai-rail-track');
    track.tabIndex = 0;
    track.setAttribute('aria-label', '滚轮浏览会话消息，方向键选择，回车定位');
    root.appendChild(track);
    panel.appendChild(root);

    let currentSnapshot: RailSnapshot | null = null;
    let ticks: RailTick[] = [];
    const nodes = new Map<number, HTMLButtonElement>();
    let contentHeight = 0;
    let activeIndex = -1;
    let disposed = false;
    let lastHeight = -1;
    let lastCenter = -1;
    let wheelFrame = 0;
    let wheelTarget: number | null = null;
    let remainder = 0;

    function tickNode(tick: RailTick) {
        const index = tick.index;
        const node = createMarkerButton({
            className: 'ai-rail-tick', accessibleName: '第 ' + tick.round + ' 轮',
            onClick: () => ctx.onJump(index),
        });
        node.dataset.index = String(tick.index);
        node.setAttribute('data-tip-delay', '0');
        node.setAttribute('data-tip-placement', 'right');
        node.setAttribute('data-tip-scrub', '');
        return node;
    }

    function updateNode(node: HTMLButtonElement, tick: RailTick, old?: RailTick) {
        if (old?.top !== tick.top) node.style.top = tick.top + 'px';
        if (old?.steer !== tick.steer) node.classList.toggle('ai-rail-tick-steer', tick.steer);
        if (old?.active !== tick.active) node.classList.toggle('ai-rail-tick-active', tick.active);
        if (old?.text === tick.text && old.summary === tick.summary && old.round === tick.round) return;
        node.setAttribute('data-tip-title', tick.text);
        node.setAttribute('data-tip', tick.summary || tick.text);
        node.setAttribute('aria-label', '第 ' + tick.round + ' 轮：' + tick.text + (tick.summary ? '，' + tick.summary : ''));
    }

    function measureBottom() {
        // 底部堆叠区（输入/统计/任务卡）浮在消息区上，滑轨底边要避开它。
        // 与 ai-panel 的 syncMessagesUnderflow 同口径：量 .ai-bottom-stack 实测高度。
        const stack = panel.querySelector('.ai-bottom-stack');
        const h = stack ? Math.round(stack.getBoundingClientRect().height) : 0;
        root.style.setProperty('--ai-rail-bottom', Math.max(0, h) + 'px');
    }

    // 刻度块的垂直居中基准是「整个面板」（含底部 composer 区），而不是滑轨自己的可视区：
    // 滑轨底边让开了输入区，按轨道居中会整体偏上。
    function railCenterY() {
        if (typeof panel.getBoundingClientRect !== 'function') return 0;
        const panelRect = panel.getBoundingClientRect();
        const trackRect = track.getBoundingClientRect();
        return Math.max(0, panel.clientHeight / 2 - (trackRect.top - panelRect.top));
    }

    // 同一会话按消息索引原地更新，避免流式刷新抢走焦点、预览和滚轮浏览位置。
    function render(snapshot: RailSnapshot) {
        if (disposed) return;
        const changed = currentSnapshot?.sessionId !== snapshot.sessionId;
        if (changed) {
            stopWheel();
            track.replaceChildren();
            nodes.clear();
            ticks = [];
        }
        currentSnapshot = snapshot;
        activeIndex = snapshot.activeIndex;
        measureBottom();
        lastHeight = track.clientHeight;
        lastCenter = railCenterY();
        const layout = railTicks(snapshot, lastHeight, 0, lastCenter);
        const previous = new Map(ticks.map(tick => [tick.index, tick]));
        ticks = layout.ticks;
        if (contentHeight !== layout.contentHeight) {
            contentHeight = layout.contentHeight;
            track.style.setProperty('--ai-rail-content-height', contentHeight + 'px');
        }
        // 到达 400 条上限时先移除出窗的旧刻度，否则第一项移位会连带搬动后面所有 DOM。
        const keep = new Set(ticks.map(tick => tick.index));
        for (const [index, node] of nodes) {
            if (keep.has(index)) continue;
            node.remove();
            nodes.delete(index);
        }
        let reference = track.firstElementChild;
        for (const tick of ticks) {
            const old = previous.get(tick.index);
            const node = nodes.get(tick.index) ?? tickNode(tick);
            updateNode(node, tick, old);
            if (!old) nodes.set(tick.index, node);
            if (node !== reference) track.insertBefore(node, reference);
            reference = node.nextElementSibling;
        }
        if (changed) {
            track.scrollTop = 0;
            followActive();
        }
    }

    function reflow() {
        if (disposed || !currentSnapshot || !ticks.length) return;
        measureBottom();
        const height = track.clientHeight;
        if (!height) return;
        const center = railCenterY();
        if (height === lastHeight && center === lastCenter) return;
        lastHeight = height;
        lastCenter = center;
        const layout = railTicks(currentSnapshot, height, 0, center);
        for (let i = 0; i < ticks.length; i++) {
            const top = layout.ticks[i].top;
            if (ticks[i].top === top) continue;
            ticks[i].top = top;
            const node = nodes.get(ticks[i].index);
            if (node) node.style.top = top + 'px';
        }
        contentHeight = layout.contentHeight;
        track.style.setProperty('--ai-rail-content-height', contentHeight + 'px');
        followActive();
    }

    const resizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => reflow())
        : null;
    if (resizeObserver) resizeObserver.observe(track);

    function reveal(node: HTMLElement) {
        const half = TICK_GAP_PX / 2;
        const top = Number.parseFloat(node.style.top);
        const viewport = track.clientHeight;
        const scroll = track.scrollTop;
        if (top - half < scroll) track.scrollTop = top - half;
        else if (top + half > scroll + viewport) track.scrollTop = top + half - viewport;
    }

    function focusNode(node?: HTMLElement) {
        if (!node) return;
        stopWheel();
        reveal(node);
        node.focus({preventScroll: true});
    }

    function followActive() {
        const node = nodes.get(activeIndex);
        if (!node || root.classList.contains('hidden') || wheelFrame || track.matches(':hover') ||
            (track.contains(document.activeElement) && document.activeElement?.matches(':focus-visible'))) return;
        // 正文已逐帧滚动，不再为每个中间刻度发起一段会被下一帧打断的平滑追滚。
        reveal(node);
    }

    function syncActive(index: number) {
        if (disposed || !currentSnapshot || index === activeIndex) return;
        nodes.get(activeIndex)?.classList.remove('ai-rail-tick-active');
        activeIndex = index;
        nodes.get(activeIndex)?.classList.add('ai-rail-tick-active');
        followActive();
    }

    function stopWheel() {
        if (wheelFrame) cancelAnimationFrame(wheelFrame);
        wheelFrame = 0;
        wheelTarget = null;
        remainder = 0;
    }

    function onWheel(e: WheelEvent) {
        if (!ticks.length || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        const viewport = track.clientHeight;
        if (contentHeight <= viewport || !e.deltaY) return;
        e.preventDefault();
        e.stopPropagation();
        wheelTarget = nextRailScroll(wheelTarget ?? track.scrollTop + remainder,
            e.deltaY, viewport, contentHeight, e.deltaMode);
        if (wheelFrame) return;
        wheelFrame = requestAnimationFrame(() => {
            wheelFrame = 0;
            if (disposed || wheelTarget == null) return;
            track.scrollTop = wheelTarget;
            remainder = wheelTarget - track.scrollTop;
            wheelTarget = null;
        });
    }

    function onKeyDown(e: KeyboardEvent) {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(e.key)) return;
        const nodes = Array.from(track.children) as HTMLElement[];
        if (!nodes.length) return;
        const current = nodes.indexOf(document.activeElement as HTMLElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = e.key === 'ArrowDown' ? Math.min(nodes.length - 1, current + 1) : Math.max(0, current - 1);
            focusNode(nodes[next]);
        } else if (e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            focusNode(e.key === 'Home' ? nodes[0] : nodes[nodes.length - 1]);
        } else if ((e.key === 'Enter' || e.key === ' ') && current < 0) {
            e.preventDefault();
            const active = nodes.find((node?: any) => Number(node.dataset.index) === activeIndex) || nodes[0];
            focusNode(active);
        }
    }

    track.addEventListener('wheel', onWheel, {passive: false});
    track.addEventListener('keydown', onKeyDown);

    function syncVisibility(enabled?: any, panelWidth?: any) {
        if (disposed) return;
        const hidden = !shouldShowRail(enabled, panelWidth, currentSnapshot);
        const wasHidden = root.classList.contains('hidden');
        root.classList.toggle('hidden', hidden);
        if (hidden) {
            stopWheel();
            return;
        }
        if (wasHidden) {
            reflow();
            followActive();
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        stopWheel();
        nodes.clear();
        track.removeEventListener('wheel', onWheel);
        track.removeEventListener('keydown', onKeyDown);
        if (resizeObserver) resizeObserver.disconnect();
        root.remove();
        ticks = [];
        currentSnapshot = null;
    }

    return {render, syncActive, syncVisibility, dispose, root};
}
