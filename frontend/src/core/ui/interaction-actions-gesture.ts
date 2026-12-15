// 按住类交互共用一套终止语义。页面失焦、隐藏、指针捕捉丢失均不能算确认。
// 所有监听由实例持有；不在模块加载时访问 DOM。
export function actionScope<T extends HTMLElement>(element: T) {
    const life = new AbortController();
    const running = new Set<Animation>();
    function animate(node: HTMLElement, frames: Keyframe[], duration: number, cleanup?: () => void) {
        if (life.signal.aborted || !node.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            cleanup?.();
            return;
        }
        const animation = node.animate(frames, {duration, easing: 'cubic-bezier(.2,.7,.25,1)'});
        running.add(animation);
        const finish = () => {
            running.delete(animation);
            cleanup?.();
        };
        animation.finished.then(finish, finish);
        return animation;
    }
    function dispose() {
        if (life.signal.aborted) return;
        life.abort();
        for (const animation of running) animation.cancel();
        running.clear();
        element.remove();
    }
    return {element, signal: life.signal, animate, dispose};
}

export function abandon(signal: AbortSignal, stop: () => void) {
    window.addEventListener('blur', stop, {signal});
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stop();
    }, {signal});
    signal.addEventListener('abort', stop, {once: true});
}

export function pressGesture(button: HTMLButtonElement, signal: AbortSignal, start: () => void,
    stop: (released: boolean) => void) {
    let pointer: number | undefined;
    let key = '';
    const active = () => pointer != null || !!key;
    const finish = (released: boolean) => {
        if (!active()) return;
        const id = pointer;
        pointer = undefined;
        key = '';
        if (id != null && button.hasPointerCapture?.(id)) button.releasePointerCapture(id);
        stop(released && button.isConnected && !button.disabled && !signal.aborted);
    };
    const cancel = () => finish(false);
    const inside = (event: PointerEvent) => {
        const r = button.getBoundingClientRect();
        return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
    };
    button.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary || active() || button.disabled) return;
        button.focus({preventScroll: true});
        if (signal.aborted || !button.isConnected) return;
        // 导致捕捉失败的合成/已终止事件不能发起一次长按。
        try { button.setPointerCapture(event.pointerId); }
        catch { return; }
        pointer = event.pointerId;
        start();
    }, {signal});
    button.addEventListener('pointermove', e => {
        if (pointer === e.pointerId && !inside(e)) cancel();
    }, {signal});
    button.addEventListener('pointerup', e => {
        if (pointer === e.pointerId) finish(inside(e));
    }, {signal});
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
        button.addEventListener(type, e => {
            if (pointer === e.pointerId) cancel();
        }, {signal});
    }
    button.addEventListener('keydown', e => {
        if (e.isComposing || button.disabled) return;
        if (e.key === 'Escape' && active()) {
            e.preventDefault();
            e.stopPropagation();
            cancel();
        }
        if (e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();
        if (active() || e.repeat) return;
        key = e.key;
        start();
    }, {signal});
    button.addEventListener('keyup', e => {
        if (key && e.key === key) {
            e.preventDefault();
            finish(true);
        }
    }, {signal});
    button.addEventListener('blur', cancel, {signal});
    abandon(signal, cancel);
    return cancel;
}
