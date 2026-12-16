// Pointer Capture is only used after a pointer gesture becomes a reorder.
// Before that the original handle is left alone so native clicks/focus work.
export interface PointerReorderHost {
    container: HTMLElement;
    selector: string;
    isBusy: () => boolean;
    locate: (target: EventTarget | null) => {handle: HTMLElement; itemEl: HTMLElement; id: string} | null;
    acceptsHandle: (handle: HTMLElement) => boolean;
    start: (itemEl: HTMLElement, id: string, clientX: number, clientY: number) => boolean;
    move: (clientX: number, clientY: number) => void;
    /** commit=true 提交落点，false 取消（cleanup 不调 onDrop）。 */
    end: (commit: boolean) => void;
}

const START_DISTANCE_PX = 6;

export function bindPointerReorder(host: PointerReorderHost) {
    const {container} = host;
    type Press = NonNullable<ReturnType<PointerReorderHost['locate']>> & {
        pointerId: number;
        x: number;
        y: number;
        dragging: boolean;
    };
    let press: Press | null = null;
    let clearClickGuard: (() => void) | undefined;
    const marked = new Map<HTMLElement, string | null>();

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
            node.setAttribute('data-drag-pointer', '1');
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

    function onPointerMove(event: PointerEvent): void {
        const current = press;
        if (!current || current.pointerId !== event.pointerId) return;
        if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
            finish(false);
            return;
        }
        if (!current.dragging) {
            if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < START_DISTANCE_PX) return;
            if (host.isBusy() || !container.contains(current.handle) || !container.contains(current.itemEl)) {
                finish(false);
                return;
            }
            try {
                // Capture on the stable container: slot mode hides/moves the
                // source button, which must not invalidate pointer capture.
                container.setPointerCapture(event.pointerId);
            } catch (err) {
                finish(false);
                return;
            }
            if (!host.start(current.itemEl, current.id, current.x, current.y)) {
                finish(false);
                return;
            }
            current.dragging = true;
            guardReleaseClick(event.pointerId);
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
        press = {...hit, pointerId: event.pointerId, x: event.clientX, y: event.clientY, dragging: false};
        window.addEventListener('pointermove', onPointerMove, {capture: true, passive: false});
        window.addEventListener('pointerup', onPointerUp, {capture: true, passive: true});
        window.addEventListener('pointercancel', onPointerCancel, {capture: true, passive: true});
        window.addEventListener('keydown', onKeyDown, true);
        container.addEventListener('lostpointercapture', onLostCapture, {passive: true});
    }

    container.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('blur', cancelFromOutside);

    return {
        syncHandles,
        isActive: () => !!press?.dragging,
        destroy(): void {
            finish(false);
            clearClickGuard?.();
            container.removeEventListener('pointerdown', onPointerDown);
            window.removeEventListener('blur', cancelFromOutside);
            for (const [node, prev] of marked) restoreHandle(node, prev);
            marked.clear();
        },
    };
}
