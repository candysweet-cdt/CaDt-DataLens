// core/ui/drag-reorder.ts：通用拖拽排序内核（HTML5 DnD）。
// 起拖时一次性快照各项几何，拖动中只按指针位置算落点、drop 消费记录的意图；
// 让位用 transform 平移、不参与判定——避免「让位动画把目标从指针下推开」造成的抖动与错位。

import {bindKeyboardReorder, nextKeyboardTarget, type KeyboardMove} from './drag-reorder-keyboard.ts';
import {bindPointerReorder} from './drag-reorder-pointer.ts';
import {captureSettleSnapshot, playSettle, type SettleRect} from './drag-reorder-settle.ts';

export type DragAxis = 'x' | 'y';

/** 一项在滚动内容坐标系里的区间（start = 起点，size = 尺寸；横轴按左/宽，纵轴按上/高）。 */
export interface DragAxisRect {
    id: string;
    start: number;
    size: number;
}

export interface DragDropTarget {
    targetId: string;
    before: boolean;
}

export interface DragShift {
    id: string;
    delta: number;
}

export interface DragReorderOptions {
    /** 列表容器：拖拽事件在这里委托，测量范围也限定在它内部。 */
    container: HTMLElement;
    /**
     * 项所在父节点；缺省 = 项的当前父节点（再退到 container）。
     * 用于「事件要收得比项的范围更大」的场景：例如活动栏把 container 设成整条 `#activity-bar`
     * （指针拖到底部分隔线以下也照样有 dragover/drop），但插入仍发生在 `.ab-group` 里。
     */
    itemParent?: HTMLElement;
    /** 列表项选择器（只作为落点的项）。 */
    itemSelector: string;
    /** 拖动手柄选择器；缺省 = 整项可拖。 */
    handleSelector?: string;
    /**
     * 拖动源排除选择器：事件目标命中它时不启动拖动。
     * 用于「父容器有一个内核、子项另有自己的内核」的嵌套列表（内层拖动不该被外层接管）。
     */
    ignoreSelector?: string;
    axis?: DragAxis;
    /**
     * 让位呈现：
     * - shift = 平移中间项腾出槽位（同尺寸列表）
     * - line = 只在目标位置画插入线（尺寸不一时更准）
     * - slot = 插入位渲染占位框：拖动项原位收起，落点插一个半透明的自身克隆（VS Code 式）
     */
    mode?: 'shift' | 'line' | 'slot';
    /** 从元素取稳定 id；缺省按 dataset.dragId / id / docId / queueId / profileId / nfmId 依次取。 */
    idOf?: (el: HTMLElement) => string;
    canDrag?: (el: HTMLElement, id: string) => boolean;
    /** 返回 false 的落点不显示让位、也不接受 drop（例如跨车道不允许排序）。 */
    canDrop?: (draggedId: string, targetId: string, before: boolean) => boolean;
    /**
     * 拖动项在让位计算里占的尺寸（px）；缺省 = 它自身的尺寸。
     * 用于「拖动一项代表一整块」（如拖分组节头 = 整组移动）的列表。
     */
    spanOf?: (draggedId: string) => number;
    onDrop: (draggedId: string, targetId: string, before: boolean) => void;
    /**
     * 外部拖动（由别的容器发起）落到本容器时的回调。
     * 宿主调用 acceptExternalDrag(id, span) 让本容器参与一条外部拖动会话；
     * drop 时若指针在本容器内且有落点，调用此回调（draggedId = 外部 id）。
     */
    onExternalDrop?: (externalId: string, targetId: string, before: boolean) => void;
    onDragStart?: (id: string, el: HTMLElement, event: DragEvent) => void;
    /** 每次 dragover（含自动滚动的重算）后回调；宿主可在这里 stopPropagation 挡住外层落区。 */
    onDragOver?: (event: DragEvent, target: DragDropTarget | null) => void;
    onDragEnd?: (id: string, dropped: boolean) => void;
    draggingClass?: string;
    shiftClass?: string;
    /** 拖到容器（或最近滚动容器）边缘时自动滚动，默认开启。 */
    autoScroll?: boolean;
    /** 边缘触发宽度（px），默认 28。 */
    scrollEdge?: number;
    /** dragstart 写入的 MIME，默认 application/x-cadt-reorder（不用 text/plain，避免拖到编辑器插入文本）。 */
    mime?: string;
    /**
     * 键盘排序（可选，默认关闭）：聚焦手柄后 Space/Enter 拾起、方向键 / Home / End 移动、
     * Space/Enter 放下、Esc / Tab / 失焦取消；开启时自动给非原生可聚焦的手柄补 tabindex。
     * labelOf 返回播报用的可读名，缺省取手柄的 aria-label / 文本。
     */
    keyboard?: boolean | {
        labelOf?: (id: string) => string;
        focusSelector?: string;
    };
    /**
     * Pointer Capture 驱动（可选，默认关闭）：从按下位置移动超过阈值后才开始排序并捕获指针；
     * 单击不受影响。Esc / pointercancel / 捕获丢失 / 窗口失焦取消。
     * 触屏（pointerType=touch）改为长按约 450ms 才起拖、按住期间滑动留给原生滚动
     * （手柄的 touch-action 按 axis 放开 pan，见 drag-reorder-pointer.ts）。
     * 仅用于单容器内排序——开启后容器内不再设 draggable，跨容器外部拖动仍用 HTML5（不要同时开）。
     */
    pointer?: boolean;
    /** 指针拖拽时随指针显示源控件的视觉克隆（可选）。 */
    pointerPreview?: boolean;
    /**
     * 松手后的 FLIP 落位过渡（可选，默认关闭）：清理拖动视觉前按 id 记录各项视觉位置，
     * 下一帧对新布局播放 145ms 平移动画；宿主整页重建后 id 不再对应时自然跳过。
     */
    settle?: boolean;
}

export interface DragReorderHandle {
    isDragging: () => boolean;
    /**
     * 接受一条由别的容器发起的拖动：id = 外部拖动项 id，span = 该项在让位里占的尺寸。
     * 调用后本容器会参与 dragover/drop 判定，并把插入点之后的项让位。
     */
    acceptExternalDrag: (id: string, span: number) => void;
    /** 清理外部拖动状态（dragend 时由源容器调用）。 */
    releaseExternalDrag: () => void;
    /** 重建 DOM 后补一次 draggable 属性（内核也有 MutationObserver，通常不需要手动调）。 */
    refresh: () => void;
    destroy: () => void;
}

function defaultIdOf(el: HTMLElement): string {
    const d = el.dataset;
    return d.dragId || d.id || d.docId || d.queueId || d.profileId || d.nfmId || d.genId || '';
}

function uniformGap(rects: readonly DragAxisRect[]): number {
    const gaps: number[] = [];
    for (let i = 0; i < rects.length - 1; i += 1) {
        const g = rects[i + 1].start - (rects[i].start + rects[i].size);
        if (g >= 0) gaps.push(g);
    }
    if (!gaps.length) return 0;
    // 取中位数：某项带额外 margin 时不被单个异常差值带偏（CSS gap 是常量）
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)];
}

/**
 * 指针落点 → 插到哪一项之前/之后。
 * rects 必须按 start 升序，且包含拖动项（函数内部会把它排除）。
 * 判定用起拖时的快照中线，与当前布局/动画无关；指针越过线才换目标，不会来回跳。
 */
export function computeDropTarget(
    rects: readonly DragAxisRect[],
    draggedId: string,
    pointer: number,
): DragDropTarget | null {
    const rest = rects.filter((rect) => rect.id !== draggedId);
    if (!rest.length) return null;
    for (const rect of rest) {
        if (pointer < rect.start + rect.size / 2) return {targetId: rect.id, before: true};
    }
    return {targetId: rest[rest.length - 1].id, before: false};
}

/**
 * 让位方案：把「拖动项移走后、插入点之前/之后」的那一段项各自平移到新位置。
 * 按新顺序逐项累积自身尺寸与统一间距求解（不是统一平移一格），因此列表里各项高度
 * 不一致（分组节头 + 账号卡这类）时也精确；等高列表的结果与「平移一个槽位」一致。
 * draggedSpan：拖动项在让位里占的尺寸（拖组节头时 = 整组高度）；缺省 = 它自身的尺寸。
 * 返回需要平移的项与位移（不含拖动项本身）；空数组 = 位置没变，不用动。
 */
export function computeShifts(
    rects: readonly DragAxisRect[],
    draggedId: string,
    target: DragDropTarget,
    draggedSpan?: number,
): DragShift[] {
    const from = rects.findIndex((rect) => rect.id === draggedId);
    if (from < 0 || target.targetId === draggedId) return [];
    const rest = rects.filter((_, index) => index !== from);
    let insert = rest.findIndex((rect) => rect.id === target.targetId);
    if (insert < 0) return [];
    if (!target.before) insert += 1;
    // 移除自身后，插入到 from 这个下标 = 原地不动。
    if (insert === from) return [];
    const gap = uniformGap(rects);
    const span = draggedSpan && draggedSpan > 0 ? draggedSpan : rects[from].size;
    const next: DragAxisRect[] = rest.slice();
    next.splice(insert, 0, {id: draggedId, start: rects[from].start, size: span});
    // 从原列表起点开始，按新顺序累积每项的新位置
    let cursor = rects[0].start;
    const posOf = new Map<string, number>();
    for (const item of next) {
        posOf.set(item.id, cursor);
        cursor += item.size + gap;
    }
    const out: DragShift[] = [];
    for (const rect of rest) {
        const at = posOf.get(rect.id);
        if (at === undefined) continue;
        const delta = at - rect.start;
        if (Math.abs(delta) > 0.01) out.push({id: rect.id, delta});
    }
    return out;
}

/**
 * 外部拖动的插入让位：容器内没有拖动项（本次拖动由别的容器发起），只需把插入点及其
 * 之后的项整体右移一个槽位（span + gap）。与 computeShifts 的让位视觉一致，但不涉及
 * 「拖动项原位」——它本来就不在本容器里。
 */
export function computeInsertShifts(
    rects: readonly DragAxisRect[],
    insertIndex: number,
    span: number,
): DragShift[] {
    if (!rects.length || insertIndex >= rects.length) return [];
    const gap = uniformGap(rects);
    const delta = span + gap;
    const out: DragShift[] = [];
    for (let i = insertIndex; i < rects.length; i += 1) out.push({id: rects[i].id, delta});
    return out;
}

export function createDragReorder(options: DragReorderOptions): DragReorderHandle {
    const {
        container,
        itemSelector,
        handleSelector = '',
        axis = 'y',
        mode = 'shift',
        onDrop,
        onDragStart,
        onDragOver,
        onDragEnd,
        autoScroll = true,
        scrollEdge = 28,
    } = options;
    const idOf = options.idOf || defaultIdOf;
    const ignoreSelector = options.ignoreSelector || '';
    const draggingClass = options.draggingClass || 'drag-reorder-src';
    const shiftClass = options.shiftClass || 'drag-reorder-shift';
    const mime = options.mime || 'application/x-cadt-reorder';

    let draggingId = '';
    let draggedEl: HTMLElement | null = null;
    let draggedSpan = 0;
    let draggedSize = 0;
    // 主轴之外的尺寸（纵向 = 宽、横向 = 高）：纵向容器常是 align-items:center，
    // 空占位框不给宽度会塌成 0，表现成「占位框存在但看不见」。
    let draggedCross = 0;
    // slot 模式：落点上的半透明占位框 + 源位置的 display 备份（拖动期间收起）
    let slotEl: HTMLElement | null = null;
    let sourcePrevDisplay = '';
    let ghostEl: HTMLElement | null = null;
    let ghostGrabX = 0;
    let ghostGrabY = 0;
    let rects: DragAxisRect[] = [];
    let target: DragDropTarget | null = null;
    let dropped = false;
    let lastX = 0;
    let lastY = 0;
    let scrollDir = 0;
    let scrollRaf = 0;
    let scroller: HTMLElement = container;
    const shifted = new Set<HTMLElement>();
    let indicatedEl: HTMLElement | null = null;
    let destroyed = false;
    // 键盘拾起中（与 HTML5 拖动互斥，共用 draggingId 状态机）
    let keyboardDragging = false;
    let keyboard: ReturnType<typeof bindKeyboardReorder> | null = null;
    // Pointer Capture 拖动中（同上，共用 draggingId 状态机）
    let pointerDragging = false;
    let pointer: ReturnType<typeof bindPointerReorder> | null = null;
    // 外部拖动：本次拖动由别的容器发起，本容器只作为落点参与判定
    let externalId = '';
    let externalSpan = 0;

    function itemOf(node: EventTarget | null): HTMLElement | null {
        if (!(node instanceof Element)) return null;
        const item = node.closest(itemSelector);
        return item && item instanceof HTMLElement && container.contains(item) ? item : null;
    }

    function handleOf(node: EventTarget | null): Element | null {
        if (!handleSelector) return null;
        return node instanceof Element ? node.closest(handleSelector) : null;
    }

    // 焦点 / 指针目标 → 可拖项（嵌套列表由 ignoreSelector 拦截，不可拖项由 canDrag 拦截）
    function locateDragTarget(node: HTMLElement): {itemEl: HTMLElement; id: string} | null {
        if (ignoreSelector && node.closest(ignoreSelector)) return null;
        const item = itemOf(node);
        if (!item) return null;
        const id = idOf(item);
        if (!id) return null;
        if (options.canDrag && !options.canDrag(item, id)) return null;
        return {itemEl: item, id};
    }

    function collectItems(): Array<[HTMLElement, string]> {
        const out: Array<[HTMLElement, string]> = [];
        for (const node of container.querySelectorAll(itemSelector)) {
            if (!(node instanceof HTMLElement)) continue;
            const id = idOf(node);
            if (id) out.push([node, id]);
        }
        return out;
    }

    function resolveScroller(): HTMLElement {
        let node: HTMLElement | null = container;
        while (node && node !== document.body) {
            const style = getComputedStyle(node);
            const overflow = axis === 'x' ? style.overflowX : style.overflowY;
            const scrollable = axis === 'x' ? node.scrollWidth > node.clientWidth : node.scrollHeight > node.clientHeight;
            if ((overflow === 'auto' || overflow === 'scroll') && scrollable) return node;
            node = node.parentElement;
        }
        return container;
    }

    function contentPointer(clientX: number, clientY: number): number {
        const box = scroller.getBoundingClientRect();
        const scroll = axis === 'x' ? scroller.scrollLeft : scroller.scrollTop;
        return (axis === 'x' ? clientX - box.left : clientY - box.top) + scroll;
    }

    function measure(): void {
        scroller = resolveScroller();
        const box = scroller.getBoundingClientRect();
        const scroll = axis === 'x' ? scroller.scrollLeft : scroller.scrollTop;
        const base = axis === 'x' ? box.left : box.top;
        rects = collectItems().map(([el, id]) => {
            const rect = el.getBoundingClientRect();
            return {
                id,
                start: (axis === 'x' ? rect.left : rect.top) - base + scroll,
                size: axis === 'x' ? rect.width : rect.height,
            };
        }).sort((a, b) => a.start - b.start);
    }

    // ---- slot 模式：落点占位框 ----
    // 空内容占位框：只按拖动项尺寸（spanOf / 自身尺寸）画一个半透明框，不复制内容。
    // 源元素在拖动期间收起（rAF 后 display:none，避免 dragstart 当场取消拖动）。
    function ensureSlot(size: number): HTMLElement {
        if (!slotEl) {
            const box = document.createElement('div');
            box.className = 'drag-reorder-slot';
            box.style.pointerEvents = 'none';
            slotEl = box;
        }
        const px = Math.max(1, Math.round(size || 0)) + 'px';
        if (axis === 'x') {
            slotEl.style.width = px;
            if (draggedCross > 0) slotEl.style.height = Math.round(draggedCross) + 'px';
        } else {
            slotEl.style.height = px;
            // 纵向容器多半 align-items:center（活动栏 / 队列）：宽度必须显式给，否则塌成 0。
            // 外部拖动没有源节点可量，退回占满容器宽度。
            slotEl.style.width = draggedCross > 0 ? Math.round(draggedCross) + 'px' : '100%';
        }
        return slotEl;
    }

    function removeSlot(): void {
        if (slotEl) {
            slotEl.remove();
            slotEl = null;
        }
    }

    // 占位框该插到哪个父节点：项所在父节点（嵌套列表时与 container 不同），
    // 缺省依次退到拖动项父节点 / container。
    function slotParent(): HTMLElement {
        if (draggedEl && draggedEl.parentElement) return draggedEl.parentElement;
        if (options.itemParent) return options.itemParent;
        return container;
    }

    function placeSlot(hit: DragDropTarget): void {
        const size = draggingId ? (draggedSpan || draggedSize) : externalSpan;
        const el = ensureSlot(size);
        const parent = slotParent();
        // 目标项在「去掉拖动项之后的当前顺序」里的下标；DOM 顺序与快照一致（只插入了占位框）
        const items = collectItems().filter(([, id]) => id !== draggingId);
        const at = items.findIndex(([, id]) => id === hit.targetId);
        const ref = at < 0 ? undefined : items[hit.before ? at : at + 1];
        if (ref) {
            parent.insertBefore(el, ref[0]);
        } else if (items.length) {
            // 落在最后一项之后：紧跟最后一个 item，不能 appendChild 到容器末尾——
            // 标签条末尾有工具区的 .tb-spacer，追加到它后面会被工具区压住 / 挤出可视区。
            parent.insertBefore(el, items[items.length - 1][0].nextSibling);
        } else {
            parent.appendChild(el);
        }
        revealSlot();
    }

    // 占位框不在可视区时把它滚进来（手工改 scrollLeft/scrollTop：
    // scrollIntoView 会连带滚动祖先容器，标签条上会连带把整个编辑区弹动）
    function revealSlot(): void {
        if (!slotEl) return;
        const box = scroller.getBoundingClientRect();
        const rect = slotEl.getBoundingClientRect();
        const pad = 8;
        if (axis === 'x') {
            if (rect.left < box.left + pad) scroller.scrollLeft -= (box.left + pad - rect.left);
            else if (rect.right > box.right - pad) scroller.scrollLeft += rect.right - (box.right - pad);
            return;
        }
        if (rect.top < box.top + pad) scroller.scrollTop -= (box.top + pad - rect.top);
        else if (rect.bottom > box.bottom - pad) scroller.scrollTop += rect.bottom - (box.bottom - pad);
    }

    // 占位框回到「源所在的位置」：拖动项收起后由它顶上，布局保持不动。
    // 指针一开始就在自己身上（target 为空）或用户把指针拖回自己时都走这里——
    // 直接 removeSlot 会让后面的项往前补一格，肉眼就是一次闪烁。
    function placeSlotAtSource(): void {
        if (!draggedEl) return;
        // 拖动源被 DOM 重建摘掉（parentElement 为 null）时不能再以它作参照：
        // insertBefore 会抛 NotFoundError。这里交给 resyncAfterRebuild 去重新绑定。
        const parent = draggedEl.parentElement || slotParent();
        if (draggedEl.parentElement !== parent) {
            removeSlot();
            return;
        }
        const el = ensureSlot(draggedSpan || draggedSize);
        if (el.parentElement === parent && el.nextSibling === draggedEl) return;
        parent.insertBefore(el, draggedEl);
    }

    // DOM 重建自愈：拖动中列表被整体重绘（`innerHTML = ''`、换父节点、标签条重排……）时，
    // 拖动源与占位框会一起被摘出文档——slotEl 变量还指着已摘掉的旧节点、落点 target 又没变，
    // setTarget 的「没变化」短路不会重画，占位框就再也回不来（肉眼：占位框消失、源行复位）。
    // 这里按 id 把两样东西重新绑到当前 DOM 上并强制重画一次；只在检测到脱离时动作，
    // 所以 dragover 高频调用也只是一两次 contains 判定。
    function resyncAfterRebuild(): boolean {
        if (destroyed || (!draggingId && !externalId)) return false;
        let changed = false;
        // 拖动源被换成了新的同 id 行：继续按住它收起（新节点不继承旧节点的类与内联样式）
        if (draggedEl && (!draggedEl.isConnected || !container.contains(draggedEl))) {
            const hit = collectItems().find(([, id]) => id === draggingId);
            if (!hit) {
                // 行真的没了（消息被消费 / 删除）：没有源位置可顶，占位框一并撤掉
                draggedEl = null;
                removeSlot();
                return true;
            }
            const next = hit[0];
            const box = next.getBoundingClientRect();
            if (axis === 'x') {
                draggedSize = box.width;
                draggedCross = box.height;
            } else {
                draggedSize = box.height;
                draggedCross = box.width;
            }
            next.classList.add(draggingClass);
            // 与起拖同语义：占位框顶住原位，源行本身收起
            sourcePrevDisplay = next.style.display;
            if (pointerDragging) next.classList.add('drag-reorder-pointer-slot-source');
            else next.style.display = 'none';
            draggedEl = next;
            changed = true;
        }
        // 占位框被重建掉：丢掉旧引用，让 ensureSlot 重新造一个插回正确位置
        if (slotEl && (!slotEl.isConnected || !container.contains(slotEl))) {
            slotEl = null;
            changed = true;
        }
        if (changed) renderShifts();
        return changed;
    }

    function clearShifts(): void {
        for (const el of shifted) {
            el.style.transform = '';
            el.classList.remove(shiftClass);
        }
        shifted.clear();
        if (indicatedEl) {
            indicatedEl.classList.remove('drag-reorder-before', 'drag-reorder-after');
            indicatedEl = null;
        }
    }

    function renderShifts(): void {
        if (mode === 'slot') {
            // 占位框自身占位，浏览器负责把后续项排开；判定仍用起拖快照，不会因重排抖动
            if (target) placeSlot(target);
            else if (draggingId && draggedEl) placeSlotAtSource();
            else removeSlot();
            return;
        }
        if (mode === 'line') {
            const wanted = target ? target.targetId : '';
            const hit = wanted ? collectItems().find(([, id]) => id === wanted) : undefined;
            const el = hit ? hit[0] : null;
            if (indicatedEl && indicatedEl !== el) {
                indicatedEl.classList.remove('drag-reorder-before', 'drag-reorder-after');
                indicatedEl = null;
            }
            if (el && target) {
                el.classList.toggle('drag-reorder-before', target.before);
                el.classList.toggle('drag-reorder-after', !target.before);
                indicatedEl = el;
            }
            return;
        }
        const desired = target ? (draggingId
            ? computeShifts(rects, draggingId, target, draggedSpan)
            : computeInsertShifts(rects, externalInsertIndex(target), externalSpan)) : [];
        const byId = new Map(desired.map((item) => [item.id, item.delta]));
        for (const [el, id] of collectItems()) {
            const delta = byId.get(id);
            if (delta) {
                if (!shifted.has(el)) {
                    el.classList.add(shiftClass);
                    shifted.add(el);
                }
                el.style.transform = axis === 'x' ? `translateX(${delta}px)` : `translateY(${delta}px)`;
            } else if (shifted.has(el)) {
                el.style.transform = '';
                el.classList.remove(shiftClass);
                shifted.delete(el);
            }
        }
    }

    function setTarget(next: DragDropTarget | null): void {
        if (next && draggingId && next.targetId === draggingId) next = null;
        const same = (!next && !target) || (!!next && !!target &&
            next.targetId === target.targetId && next.before === target.before);
        if (same) return;
        target = next;
        renderShifts();
    }

    // 外部拖动：落点 → 本容器内应插入的下标（0..rects.length）
    function externalInsertIndex(hit: DragDropTarget): number {
        const idx = rects.findIndex((rect) => rect.id === hit.targetId);
        if (idx < 0) return rects.length;
        return hit.before ? idx : idx + 1;
    }

    function updateTarget(clientX: number, clientY: number): void {
        lastX = clientX;
        lastY = clientY;
        const next = computeDropTarget(rects, draggingId, contentPointer(clientX, clientY));
        if (next && options.canDrop && !options.canDrop(draggingId, next.targetId, next.before)) {
            setTarget(null);
            return;
        }
        setTarget(next);
    }

    function edgeSpeed(client: number): number {
        const box = scroller.getBoundingClientRect();
        const lead = (axis === 'x' ? client - box.left : client - box.top);
        const trail = (axis === 'x' ? box.right - client : box.bottom - client);
        if (lead < scrollEdge) return -Math.min(18, Math.ceil((scrollEdge - lead) / 2));
        if (trail < scrollEdge) return Math.min(18, Math.ceil((scrollEdge - trail) / 2));
        return 0;
    }

    function cancelScroll(): void {
        if (scrollRaf) {
            cancelAnimationFrame(scrollRaf);
            scrollRaf = 0;
        }
        scrollDir = 0;
    }

    function scrollTick(): void {
        scrollRaf = 0;
        if (destroyed || !draggingId || !scrollDir) return;
        const before = axis === 'x' ? scroller.scrollLeft : scroller.scrollTop;
        if (axis === 'x') scroller.scrollLeft = before + scrollDir;
        else scroller.scrollTop = before + scrollDir;
        const after = axis === 'x' ? scroller.scrollLeft : scroller.scrollTop;
        if (after !== before) updateTarget(lastX, lastY);
        if (scrollDir) scrollRaf = requestAnimationFrame(scrollTick);
    }

    function ensureScroll(): void {
        if (!scrollRaf && scrollDir) scrollRaf = requestAnimationFrame(scrollTick);
    }

    function cleanup(): void {
        const id = draggingId;
        const wasDropped = dropped;
        // FLIP 落位：在清掉让位 transform / 占位框之前记录当前视觉位置
        const before: Map<string, SettleRect> | null = options.settle && id
            ? captureSettleSnapshot(container, itemSelector, idOf, id, slotEl)
            : null;
        draggingId = '';
        dropped = false;
        keyboardDragging = false;
        pointerDragging = false;
        cancelScroll();
        clearShifts();
        removeSlot();
        if (draggedEl) {
            draggedEl.classList.remove(draggingClass, 'drag-reorder-pointer-slot-source');
            if (sourcePrevDisplay !== undefined && sourcePrevDisplay !== '') {
                draggedEl.style.display = sourcePrevDisplay;
            } else if (draggedEl.style.display === 'none') {
                draggedEl.style.display = '';
            }
            draggedEl = null;
        }
        sourcePrevDisplay = '';
        if (ghostEl) {
            ghostEl.remove();
            ghostEl = null;
        }
        target = null;
        rects = [];
        draggedSpan = 0;
        draggedSize = 0;
        draggedCross = 0;
        container.removeAttribute('data-drag-axis');
        container.removeAttribute('data-drag-mode');
        if (id) onDragEnd?.(id, wasDropped);
        if (before) playSettle(container, itemSelector, idOf, before);
    }

    // ---- 键盘排序（keyboard 选项控制） ----
    // 与指针拖动共用 draggingId / target / renderShifts / cleanup 状态机：
    // isDragging()、onDrop、onDragEnd 与宿主「拖动中延迟渲染」逻辑对两种通道完全一致。

    function keyboardLabel(id: string): string {
        const kb = options.keyboard && typeof options.keyboard === 'object' ? options.keyboard : {};
        const custom = kb.labelOf ? kb.labelOf(id) : '';
        if (custom) return custom;
        const item = draggedEl || collectItems().find(([, itemId]) => itemId === id)?.[0];
        const text = item ? (item.getAttribute('aria-label') || item.textContent || '') : '';
        return text.trim() || id;
    }

    function revealItem(el: HTMLElement): void {
        if (mode === 'slot') {
            revealSlot();
            return;
        }
        const box = scroller.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        const pad = 8;
        if (axis === 'x') {
            if (rect.left < box.left + pad) scroller.scrollLeft -= (box.left + pad - rect.left);
            else if (rect.right > box.right - pad) scroller.scrollLeft += rect.right - (box.right - pad);
            return;
        }
        if (rect.top < box.top + pad) scroller.scrollTop -= (box.top + pad - rect.top);
        else if (rect.bottom > box.bottom - pad) scroller.scrollTop += rect.bottom - (box.bottom - pad);
    }

    function beginKeyboardDrag(item: HTMLElement, id: string): {index: number; total: number} | null {
        if (destroyed || draggingId) return null;
        draggingId = id;
        draggedEl = item;
        dropped = false;
        keyboardDragging = true;
        clearShifts();
        container.setAttribute('data-drag-axis', axis);
        container.setAttribute('data-drag-mode', mode);
        measure();
        draggedSpan = options.spanOf ? Number(options.spanOf(id)) || 0 : 0;
        const selfRect = rects.find((rect) => rect.id === id);
        draggedSize = selfRect ? selfRect.size : 0;
        const selfBox = item.getBoundingClientRect();
        draggedCross = axis === 'x' ? selfBox.height : selfBox.width;
        if (!selfRect) {
            draggingId = '';
            draggedEl = null;
            keyboardDragging = false;
            draggedSpan = 0;
            draggedSize = 0;
            draggedCross = 0;
            container.removeAttribute('data-drag-axis');
            container.removeAttribute('data-drag-mode');
            return null;
        }
        item.classList.add(draggingClass);
        if (mode === 'slot') {
            // 与 handleDragStart 同口径：占位框顶上原位与源收起在同一帧完成
            const sourceEl = item;
            sourcePrevDisplay = sourceEl.style.display;
            requestAnimationFrame(() => {
                if (draggedEl !== sourceEl) return;
                if (!slotEl) placeSlotAtSource();
                sourceEl.style.display = 'none';
            });
        }
        return {index: rects.findIndex((rect) => rect.id === id) + 1, total: rects.length};
    }

    function handleKeyboardMove(move: KeyboardMove): {index: number; total: number} | null {
        if (!keyboardDragging || !draggingId) return null;
        const next = nextKeyboardTarget(rects, draggingId, target, move, options.canDrop);
        if (!next) return null;
        setTarget(next);
        const rest = rects.filter((rect) => rect.id !== draggingId);
        const at = rest.findIndex((rect) => rect.id === next.targetId);
        const slot = at < 0 ? rest.length : at + (next.before ? 0 : 1);
        const hitEl = collectItems().find(([, id]) => id === next.targetId)?.[0];
        if (hitEl) revealItem(hitEl);
        else revealSlot();
        return {index: slot + 1, total: rects.length};
    }

    function handleKeyboardDrop(): {index: number; total: number; label: string; changed: boolean} | null {
        if (!keyboardDragging || !draggingId) return null;
        const id = draggingId;
        const label = keyboardLabel(id);
        const total = rects.length;
        const rest = rects.filter((rect) => rect.id !== id);
        const originalSlot = Math.max(0, rects.findIndex((rect) => rect.id === id));
        let hit = target;
        if (hit && options.canDrop && !options.canDrop(id, hit.targetId, hit.before)) hit = null;
        let slot = originalSlot;
        if (hit && hit.targetId !== id) {
            const at = rest.findIndex((rect) => rect.id === hit.targetId);
            if (at >= 0) slot = at + (hit.before ? 0 : 1);
        }
        const changed = !!hit && slot !== originalSlot;
        if (changed && hit) {
            dropped = true;
            try {
                onDrop(id, hit.targetId, hit.before);
            } catch (err) {
                console.warn('drag-reorder: onDrop 回调失败', err);
            }
        }
        cleanup();
        return {index: slot + 1, total, label, changed};
    }

    function handleKeyboardCancel(): {index: number; label: string} | null {
        if (!keyboardDragging || !draggingId) return null;
        const id = draggingId;
        const label = keyboardLabel(id);
        const index = Math.max(0, rects.findIndex((rect) => rect.id === id)) + 1;
        cleanup();
        return {index, label};
    }

    // ---- Pointer Capture 排序（pointer 选项控制） ----
    function movePointerPreview(x: number, y: number): void {
        if (ghostEl) ghostEl.style.transform = `translate3d(${x - ghostGrabX}px, ${y - ghostGrabY}px, 0)`;
    }

    // 拖影克隆带着原项的类（.ab-btn / .ai-model-card / .tab …），原项样式里的 position / margin /
    // transition 可能在层叠上压掉 .drag-reorder-ghost 的规则（例：.ab-btn { position: relative } 写在
    // 拖影规则之后、同优先级即胜出），拖影就掉回文档流底部（视口外）、看着像「手上没有拖影」。
    // 定位与去动画必须内联写死：内联样式压过一切类规则。
    function pinGhost(ghost: HTMLElement, left: string): void {
        ghost.style.position = 'fixed';
        ghost.style.left = left;
        ghost.style.top = '0';
        ghost.style.margin = '0';
        ghost.style.transition = 'none';
    }

    function showPointerPreview(item: HTMLElement, box: DOMRect, x: number, y: number): void {
        const ghost = item.cloneNode(true) as HTMLElement;
        ghost.classList.remove(draggingClass);
        ghost.classList.add('drag-reorder-ghost', 'drag-reorder-pointer-ghost');
        // 只留同一视觉，不加入命中测试、Tab 顺序、工具提示或业务选择器。
        for (const node of [ghost, ...ghost.querySelectorAll('[id], [tabindex], [data-tip], [data-drag-pointer]')]) {
            for (const attr of ['id', 'tabindex', 'data-tip', 'data-drag-pointer']) node.removeAttribute(attr);
        }
        ghost.inert = true;
        ghost.setAttribute('aria-hidden', 'true');
        ghost.style.width = box.width + 'px';
        ghost.style.height = box.height + 'px';
        pinGhost(ghost, '0');
        ghostGrabX = Math.max(0, Math.min(box.width, x - box.left));
        ghostGrabY = Math.max(0, Math.min(box.height, y - box.top));
        ghostEl = ghost;
        movePointerPreview(x, y);
        document.body.appendChild(ghost);
    }
    function beginPointerDrag(item: HTMLElement, id: string, clientX: number, clientY: number): boolean {
        if (destroyed || draggingId) return false;
        draggingId = id;
        draggedEl = item;
        dropped = false;
        pointerDragging = true;
        clearShifts();
        container.setAttribute('data-drag-axis', axis);
        container.setAttribute('data-drag-mode', mode);
        measure();
        draggedSpan = options.spanOf ? Number(options.spanOf(id)) || 0 : 0;
        const selfRect = rects.find((rect) => rect.id === id);
        draggedSize = selfRect ? selfRect.size : 0;
        const selfBox = item.getBoundingClientRect();
        draggedCross = axis === 'x' ? selfBox.height : selfBox.width;
        if (!selfRect) {
            draggingId = '';
            draggedEl = null;
            pointerDragging = false;
            draggedSpan = 0;
            draggedSize = 0;
            draggedCross = 0;
            container.removeAttribute('data-drag-axis');
            container.removeAttribute('data-drag-mode');
            return false;
        }
        if (options.pointerPreview) showPointerPreview(item, selfBox, clientX, clientY);
        item.classList.add(draggingClass);
        if (mode === 'slot') {
            // 与 handleDragStart 同口径：占位框顶上原位与源收起在同一帧完成
            const sourceEl = item;
            sourcePrevDisplay = sourceEl.style.display;
            requestAnimationFrame(() => {
                if (draggedEl !== sourceEl) return;
                if (!slotEl) placeSlotAtSource();
                // 脱离布局但不 display:none：保持鼠标按下时聚焦的控件和后续指针捕获。
                sourceEl.classList.add('drag-reorder-pointer-slot-source');
            });
        }
        updateTarget(clientX, clientY);
        return true;
    }

    function handlePointerMove(clientX: number, clientY: number): void {
        if (!pointerDragging || !draggingId) return;
        movePointerPreview(clientX, clientY);
        updateTarget(clientX, clientY);
        if (autoScroll) {
            scrollDir = edgeSpeed(axis === 'x' ? clientX : clientY);
            if (scrollDir) ensureScroll();
            else cancelScroll();
        }
    }

    function handlePointerEnd(commit: boolean): void {
        if (!pointerDragging) return;
        if (!commit) {
            cleanup();
            return;
        }
        const id = draggingId;
        let hit = target;
        if (hit && options.canDrop && !options.canDrop(id, hit.targetId, hit.before)) hit = null;
        const from = rects.findIndex(rect => rect.id === id);
        const to = hit ? rects.filter(rect => rect.id !== id).findIndex(rect => rect.id === hit?.targetId) : -1;
        if (hit && to >= 0 && to + (hit.before ? 0 : 1) !== from) {
            dropped = true;
            try {
                onDrop(id, hit.targetId, hit.before);
            } catch (err) {
                console.warn('drag-reorder: onDrop 回调失败', err);
            }
        }
        cleanup();
    }

    function releaseExternalDrag(): void {
        if (!externalId) return;
        externalId = '';
        externalSpan = 0;
        cancelScroll();
        clearShifts();
        removeSlot();
        target = null;
        rects = [];
    }

    function handleDragStart(event: DragEvent): void {
        if (destroyed || draggingId) return;
        if (ignoreSelector && event.target instanceof Element && event.target.closest(ignoreSelector)) return;
        const item = itemOf(event.target);
        if (!item) return;
        if (handleSelector && !handleOf(event.target)) return;
        const id = idOf(item);
        if (!id) return;
        if (options.canDrag && !options.canDrag(item, id)) return;
        draggingId = id;
        draggedEl = item;
        dropped = false;
        clearShifts();
        container.setAttribute('data-drag-axis', axis);
        container.setAttribute('data-drag-mode', mode);
        measure();
        draggedSpan = options.spanOf ? Number(options.spanOf(id)) || 0 : 0;
        const selfRect = rects.find((rect) => rect.id === id);
        draggedSize = selfRect ? selfRect.size : 0;
        const selfBox = item.getBoundingClientRect();
        draggedCross = axis === 'x' ? selfBox.height : selfBox.width;
        if (!selfRect) {
            draggingId = '';
            draggedEl = null;
            draggedSpan = 0;
            draggedCross = 0;
            container.removeAttribute('data-drag-axis');
            container.removeAttribute('data-drag-mode');
            return;
        }
        if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            try {
                event.dataTransfer.setData(mime, id);
            } catch (err) {
                // 浏览器拒绝自定义 MIME 时仍可拖（拖拽靠内存里的 draggingId），不阻断排序
            }
            // 拖影用克隆节点，不能用被拖元素本身：它随后要设成 opacity: 0（让位模式），
            // 浏览器截取的拖影会跟着变透明，手上就什么都看不见了。
            // 克隆留在文档里直到 dragend：移除太早浏览器可能还没取到快照。
            const box = item.getBoundingClientRect();
            const ghost = item.cloneNode(true) as HTMLElement;
            ghost.classList.remove(draggingClass);
            ghost.classList.add('drag-reorder-ghost');
            ghost.style.width = box.width + 'px';
            ghost.style.height = box.height + 'px';
            pinGhost(ghost, '-10000px');
            document.body.appendChild(ghost);
            ghostEl = ghost;
            try {
                event.dataTransfer.setDragImage(
                    ghost,
                    Math.max(0, Math.min(box.width, event.clientX - box.left)),
                    Math.max(0, Math.min(box.height, event.clientY - box.top)),
                );
            } catch (err) {
                // 拖动预览不是排序必需：生成失败时退回浏览器默认拖影
            }
        }
        item.classList.add(draggingClass);
        if (mode === 'slot') {
            // 源位置收起：必须和「占位框顶上原位」在同一帧完成——先插框再隐藏源，
            // 否则中间会有一帧没有占位物，后面的项往前补一格，肉眼就是一次闪烁。
            // rAF 而不是当场 display:none：dragstart 当场隐藏源在部分 WebView 里会取消拖动；
            // 而 rAF 在下次绘制前执行，两者仍然同帧。
            const sourceEl = item;
            sourcePrevDisplay = sourceEl.style.display;
            requestAnimationFrame(() => {
                if (draggedEl !== sourceEl) return;
                if (!slotEl) placeSlotAtSource();
                sourceEl.style.display = 'none';
            });
        }
        onDragStart?.(id, item, event);
    }

    function handleDragOver(event: DragEvent): void {
        if (destroyed) return;
        const external = !draggingId && !!externalId;
        if (!draggingId && !externalId) return;
        // 列表被重建过（行 DOM 换了一批）时先绑回当前节点，落点判定与占位显示才能继续
        resyncAfterRebuild();
        const next = computeDropTarget(rects, draggingId, contentPointer(event.clientX, event.clientY));
        const rejected = !!(next && draggingId && options.canDrop && !options.canDrop(draggingId, next.targetId, next.before));
        if (rejected) {
            // 明确不允许的落点（如跨车道）：保留禁止光标，这是有意义的反馈
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
        } else {
            // 有落点、或容器空白 / 单项列表（没有落点）：都保持 move，
            // 否则光标会在「无落点」处闪成禁止 / 默认，拖动体验抖动。
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        }
        if (external) {
            // 外部拖动：computeDropTarget 不排除外部 id（它不在 rects 里），直接用
            const hit = next;
            const same = (!hit && !target) || (!!hit && !!target &&
                hit.targetId === target.targetId && hit.before === target.before);
            if (!same) {
                target = hit;
                renderShifts();
            }
        } else {
            updateTarget(event.clientX, event.clientY);
        }
        if (autoScroll) {
            scrollDir = edgeSpeed(axis === 'x' ? event.clientX : event.clientY);
            if (scrollDir) ensureScroll();
            else cancelScroll();
        }
        onDragOver?.(event, target);
    }

    // 拖动期间指针离开容器时也保持 move 光标：HTML5 DnD 的 cursor 由 dropEffect 决定，
    // 不兜底就会按下方元素在 move / 默认 / 禁止之间闪变。
    function handleDocumentDragOver(event: DragEvent): void {
        if (destroyed || !draggingId) return;
        if (event.target instanceof Node && container.contains(event.target)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    }

    function handleDrop(event: DragEvent): void {
        if (destroyed) return;
        if (!draggingId && externalId) {
            // 外部拖动落到本容器
            const hit = target || computeDropTarget(rects, '', contentPointer(event.clientX, event.clientY));
            if (hit) {
                event.preventDefault();
                try {
                    options.onExternalDrop?.(externalId, hit.targetId, hit.before);
                } catch (err) {
                    console.warn('drag-reorder: onExternalDrop 回调失败', err);
                }
            }
            releaseExternalDrag();
            return;
        }
        if (!draggingId) return;
        const id = draggingId;
        let hit = target;
        if (!hit) {
            // 没经过 dragover 的兜底：仍用起拖快照算，不读当前（可能已被动画推开的）布局
            hit = computeDropTarget(rects, id, contentPointer(event.clientX, event.clientY));
            if (hit && options.canDrop && !options.canDrop(id, hit.targetId, hit.before)) hit = null;
        }
        if (hit && hit.targetId !== id) {
            event.preventDefault();
            dropped = true;
            try {
                onDrop(id, hit.targetId, hit.before);
            } catch (err) {
                console.warn('drag-reorder: onDrop 回调失败', err);
            }
        }
        cleanup();
    }

    function handleDragLeave(event: DragEvent): void {
        if (!draggingId) return;
        if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) return;
        cancelScroll();
    }

    const handleDocumentDragEnd = (): void => {
        // dragstart 的源被重绘换掉时容器上的 dragend 会丢：document 兜底清理，避免状态卡死
        if (!destroyed && draggingId) cleanup();
    };

    function syncDraggable(): void {
        if (destroyed) return;
        if (!options.pointer) {
            const selector = handleSelector || itemSelector;
            for (const node of container.querySelectorAll(selector)) {
                if (node instanceof HTMLElement && !node.draggable) node.draggable = true;
            }
        }
        keyboard?.syncFocusTargets();
        pointer?.syncHandles();
    }

    const keyboardOption = options.keyboard;
    if (keyboardOption) {
        const kbOpts = keyboardOption && typeof keyboardOption === 'object' ? keyboardOption : {};
        const focusSelector = kbOpts.focusSelector || handleSelector || itemSelector;
        keyboard = bindKeyboardReorder({
            container,
            axis,
            focusSelector,
            isGrabbed: () => keyboardDragging,
            isPointerDragging: () => !!draggingId && !keyboardDragging,
            locate: (focusEl) => locateDragTarget(focusEl),
            acceptsFocus: (focusEl) => !!locateDragTarget(focusEl),
            labelOf: (id, itemEl) => {
                const custom = kbOpts.labelOf ? kbOpts.labelOf(id) : '';
                if (custom) return custom;
                return ((itemEl.getAttribute('aria-label') || itemEl.textContent || '').trim()) || id;
            },
            pick: (itemEl, id) => beginKeyboardDrag(itemEl, id),
            move: handleKeyboardMove,
            drop: handleKeyboardDrop,
            cancel: handleKeyboardCancel,
        });
    }

    if (options.pointer) {
        pointer = bindPointerReorder({
            container,
            selector: handleSelector || itemSelector,
            axis,
            isBusy: () => !!draggingId || !!externalId,
            locate: (target) => {
                if (!(target instanceof Element)) return null;
                // 排除选择器按**原始事件目标**判（与选项注释「事件目标命中它时不启动拖动」一致）。
                // 不能等归一成手柄再判：没有手柄（整项可拖）时 target 已被换成项本身，项内部的
                // 按钮就永远拦不住——在「新建 / 更多」按钮上按下拖动会变成拖整项。
                if (ignoreSelector && target.closest(ignoreSelector)) return null;
                const handle = target.closest(handleSelector || itemSelector);
                if (!(handle instanceof HTMLElement) || !container.contains(handle)) return null;
                const hit = locateDragTarget(handle);
                return hit ? {handle, itemEl: hit.itemEl, id: hit.id} : null;
            },
            acceptsHandle: (handle) => !!locateDragTarget(handle),
            start: beginPointerDrag,
            move: handlePointerMove,
            end: handlePointerEnd,
        });
    }

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(() => {
            syncDraggable();
            // 重建把拖动源 / 占位框一起摘掉时立刻自愈：不等下一次 dragover
            //（指针不动的话就永远看不到落点，用户只看到占位框凭空消失）
            resyncAfterRebuild();
        });
        observer.observe(container, {childList: true, subtree: true});
    }
    syncDraggable();

    container.addEventListener('dragstart', handleDragStart);
    container.addEventListener('dragover', handleDragOver);
    container.addEventListener('drop', handleDrop);
    container.addEventListener('dragleave', handleDragLeave);
    document.addEventListener('dragover', handleDocumentDragOver, true);
    document.addEventListener('dragend', handleDocumentDragEnd, true);

    return {
        isDragging: () => !!draggingId,
        acceptExternalDrag(id: string, span: number) {
            if (destroyed || draggingId) return;
            if (!id) return;
            externalId = id;
            externalSpan = Number(span) || 0;
            clearShifts();
            measure();
            // 外部项不在本容器里：computeDropTarget 不排除它，天然按指针位置判定
        },
        releaseExternalDrag,
        refresh: syncDraggable,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            cleanup();
            keyboard?.destroy();
            keyboard = null;
            pointer?.destroy();
            pointer = null;
            if (observer) observer.disconnect();
            container.removeEventListener('dragstart', handleDragStart);
            container.removeEventListener('dragover', handleDragOver);
            container.removeEventListener('drop', handleDrop);
            container.removeEventListener('dragleave', handleDragLeave);
            document.removeEventListener('dragover', handleDocumentDragOver, true);
            document.removeEventListener('dragend', handleDocumentDragEnd, true);
        },
    };
}
