// Pointer Capture is only used after a pointer gesture becomes a reorder.
// Before that the original handle is left alone so native clicks/focus work.
// 触屏（pointerType=touch）必须按住一会才进入拖动：按住期间手指滑动 = 用户想滚动列表，
// 直接放弃候选、把手势留给浏览器（手柄的 touch-action 在 styles/app.css 里沿主轴放开 pan）。
export interface PointerReorderHost {
    container: HTMLElement;
    selector: string;
    /** 拖动主轴：决定手柄 touch-action 的方向（竖列 pan-y / 横列 pan-x）。缺省 y。 */
    axis?: 'x' | 'y';
    isBusy: () => boolean;
    locate: (target: EventTarget | null) => {handle: HTMLElement; itemEl: HTMLElement; id: string} | null;
    acceptsHandle: (handle: HTMLElement) => boolean;
    start: (itemEl: HTMLElement, id: string, clientX: number, clientY: number) => boolean;
    move: (clientX: number, clientY: number) => void;
    /** commit=true 提交落点，false 取消（cleanup 不调 onDrop）。 */
    end: (commit: boolean) => void;
}

const START_DISTANCE_PX = 6;
/** 触屏长按多久才起拖（毫秒）；短于它的一律当作滚动。 */
const TOUCH_HOLD_MS = 450;
/** 长按等待期间手指移动超过它 = 用户想滚动，放弃候选（浏览器自己的手势阈值也在这一带）。 */
const TOUCH_SLOP_PX = 10;

export function bindPointerReorder(host: PointerReorderHost) {
    const {container} = host;
    type Press = NonNullable<ReturnType<PointerReorderHost['locate']>> & {
        pointerId: number;
        x: number;
        y: number;
        lastX: number;
        lastY: number;
        pointerType: string;
        holdTimer: number;
        dragging: boolean;
    };
    let press: Press | null = null;
    let clearClickGuard: (() => void) | undefined;
    const marked = new Map<HTMLElement, string | null>();
    // 手柄标记值即拖动主轴（CSS 按它决定 touch-action：y → pan-y，x → pan-x），
    // 触屏在起拖前要靠原生 pan 滚动列表，所以这里不能再写死 none。
    const axisMark = host.axis === 'x' ? 'x' : 'y';

    function syncHandles(): void {
        for (const [node, prev] of marked) {
            if (!container.contains(node)) {
                restoreHandle(node, prev);
                marked.delete(node);
            }
        }
        for (const node of container.querySelectorAll(host.selector)) {
            if (!(node instanceof HTMLElement) || marked.has(node) || !host.acceptsHandle(node)) continue;
            marked.set(node, node.getAttribute('data-drag-pointer'));
            node.setAttribute('data-drag-pointer', axisMark);
        }
    }

    function restoreHandle(node: HTMLElement, prev: string | null): void {
        if (prev === null) node.removeAttribute('data-drag-pointer');
        else node.setAttribute('data-drag-pointer', prev);
    }

    function guardReleaseClick(pointerId: number): void {
        clearClickGuard?.();
        // Some WebViews dispatch a click after releasing capture. Swallow only
        // the pointer click produced by this drag, not Tab/Enter/click().
        let timeout = 0;
        const cleanup = () => {
            clearTimeout(timeout);
            window.removeEventListener('click', onClick, true);
            window.removeEventListener('pointerdown', onNewPress, true);
            window.removeEventListener('pointerup', onRelease, true);
            window.removeEventListener('pointercancel', onRelease, true);
            clearClickGuard = undefined;
        };
        const onClick = (event: MouseEvent) => {
            if (event.detail === 0 ||
                (event instanceof PointerEvent && event.pointerId > 0 && event.pointerId !== pointerId)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            cleanup();
        };
        const onNewPress = (event: PointerEvent) => { if (event.isPrimary) cleanup(); };
        const onRelease = (event: PointerEvent) => {
            if (event.pointerId === pointerId) timeout = window.setTimeout(cleanup, 500);
        };
        clearClickGuard = cleanup;
        window.addEventListener('click', onClick, true);
        window.addEventListener('pointerdown', onNewPress, true);
        window.addEventListener('pointerup', onRelease, true);
        window.addEventListener('pointercancel', onRelease, true);
    }

    function clearHold(current: Press): void {
        if (!current.holdTimer) return;
        clearTimeout(current.holdTimer);
        current.holdTimer = 0;
    }

    /** 候选 → 真正拖动：捕获指针、通知宿主、吞掉随后释放产生的 click。失败即取消候选。 */
    function tryStart(current: Press): boolean {
        if (press !== current || current.dragging) return false;
        if (host.isBusy() || !container.contains(current.handle) || !container.contains(current.itemEl)) {
            finish(false);
            return false;
        }
        try {
            // Capture on the stable container: slot mode hides/moves the
            // source button, which must not invalidate pointer capture.
            container.setPointerCapture(current.pointerId);
        } catch (err) {
            finish(false);
            return false;
        }
        if (!host.start(current.itemEl, current.id, current.x, current.y)) {
            finish(false);
            return false;
        }
        current.dragging = true;
        clearHold(current);
        guardReleaseClick(current.pointerId);
        return true;
    }

    function onPointerMove(event: PointerEvent): void {
        const current = press;
        if (!current || current.pointerId !== event.pointerId) return;
        if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
            finish(false);
            return;
        }
        current.lastX = event.clientX;
        current.lastY = event.clientY;
        if (!current.dragging) {
            if (current.pointerType === 'touch') {
                // 触屏：等长按时钟，手指一滑就认定「想滚动」——放弃候选，不 preventDefault，
                // 后续原生滚动由浏览器接管（它会再发 pointercancel，这里已经无候选可取消）。
                if (Math.hypot(event.clientX - current.x, event.clientY - current.y) >= TOUCH_SLOP_PX) {
                    finish(false);
                }
                return;
            }
            if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < START_DISTANCE_PX) return;
            if (!tryStart(current)) return;
        }
        event.preventDefault();
        host.move(event.clientX, event.clientY);
    }

    function onPointerUp(event: PointerEvent): void {
        if (!press || event.pointerId !== press.pointerId) return;
        const bounds = container.getBoundingClientRect();
        const inside = event.clientX >= bounds.left && event.clientX < bounds.right &&
            event.clientY >= bounds.top && event.clientY < bounds.bottom;
        if (press.dragging && inside) host.move(event.clientX, event.clientY);
        finish(inside);
    }

    function onPointerCancel(event: PointerEvent): void {
        if (press?.pointerId === event.pointerId) finish(false);
    }

    function onLostCapture(event: PointerEvent): void {
        if (press?.dragging && press.pointerId === event.pointerId && event.target === container) finish(false);
    }

    function cancelFromOutside(): void {
        if (press) finish(false);
    }

    function onKeyDown(event: KeyboardEvent): void {
        if (event.key !== 'Escape' || !press) return;
        if (press.dragging) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
        finish(false);
    }

    function finish(commit: boolean): void {
        const previous = press;
        press = null;
        if (previous) clearHold(previous);
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('pointerup', onPointerUp, true);
        window.removeEventListener('pointercancel', onPointerCancel, true);
        window.removeEventListener('keydown', onKeyDown, true);
        container.removeEventListener('lostpointercapture', onLostCapture);
        if (!previous) return;
        if (container.hasPointerCapture(previous.pointerId)) {
            try {
                container.releasePointerCapture(previous.pointerId);
            } catch (err) {
                // Capture may already have been released by the browser.
            }
        }
        if (previous.dragging) host.end(commit);
    }

    function onPointerDown(event: PointerEvent): void {
        if (!event.isPrimary || event.button !== 0) return;
        if (press || host.isBusy()) return;
        const hit = host.locate(event.target);
        if (!hit) return;
        // No capture, preventDefault or visual mutation until the threshold.
        const pointerType = event.pointerType || 'mouse';
        const current: Press = {
            ...hit, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
            lastX: event.clientX, lastY: event.clientY,
            pointerType, holdTimer: 0, dragging: false,
        };
        press = current;
        if (pointerType === 'touch') {
            // 触屏：按住 TOUCH_HOLD_MS 才起拖。期间滑动由 onPointerMove 放弃候选（= 滚动）；
            // 长按到点且手指还压在原地，才捕获指针进入拖动。
            current.holdTimer = window.setTimeout(() => {
                current.holdTimer = 0;
                if (press !== current || current.dragging) return;
                if (!tryStart(current)) return;
                host.move(current.lastX, current.lastY);
            }, TOUCH_HOLD_MS);
        }
        window.addEventListener('pointermove', onPointerMove, {capture: true, passive: false});
        window.addEventListener('pointerup', onPointerUp, {capture: true, passive: true});
        window.addEventListener('pointercancel', onPointerCancel, {capture: true, passive: true});
        window.addEventListener('keydown', onKeyDown, true);
        container.addEventListener('lostpointercapture', onLostCapture, {passive: true});
    }

    // 触屏起拖后拦住原生滚动：pointermove 的 preventDefault 拦不住滚动，只有非被动的
    // touchmove preventDefault 能让浏览器放弃这次手势；监听要在 touchstart 之前就位。
    function onTouchMove(event: TouchEvent): void {
        if (!press?.dragging) return;
        if (event.cancelable) event.preventDefault();
    }

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('touchmove', onTouchMove, {passive: false});
    window.addEventListener('blur', cancelFromOutside);

    return {
        syncHandles,
        isActive: () => !!press?.dragging,
        destroy(): void {
            finish(false);
            clearClickGuard?.();
            container.removeEventListener('pointerdown', onPointerDown);
            container.removeEventListener('touchmove', onTouchMove);
            window.removeEventListener('blur', cancelFromOutside);
            for (const [node, prev] of marked) restoreHandle(node, prev);
            marked.clear();
        },
    };
}
