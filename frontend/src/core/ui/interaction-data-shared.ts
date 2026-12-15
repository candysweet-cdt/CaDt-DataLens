// 数据视图共享的 FLIP 过渡：按节点识别，而不是用会变化的列表下标。
// 只取消本组件创建的动画；插槽内部（图片、进度等）的独立动效不受影响。
export function dataMovement() {
    const running = new Set<Animation>();

    function cancel() {
        for (const animation of running) animation.cancel();
        running.clear();
    }

    function reposition(nodes: readonly HTMLElement[], mutate: () => void, duration = 310) {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            cancel();
            mutate();
            return;
        }
        const before = new Map(nodes.map(node => [node, node.getBoundingClientRect()]));
        cancel();
        mutate();
        const after = nodes.map(node => node.getBoundingClientRect());
        nodes.forEach((node, index) => {
            const from = before.get(node)!;
            const to = after[index];
            if (!to.width || !node.animate) return;
            const dx = from.left - to.left;
            const dy = from.top - to.top;
            if (from.width && Math.abs(dx) < .5 && Math.abs(dy) < .5) return;
            const start = from.width
                ? {transform: 'translate(' + dx + 'px,' + dy + 'px)'}
                : {transform: 'translateY(6px)', opacity: 0};
            const animation = node.animate([start, {transform: 'none', opacity: 1}],
                {duration, easing: 'cubic-bezier(.2,.76,.2,1)'});
            running.add(animation);
            animation.oncancel = animation.onfinish = () => running.delete(animation);
        });
    }
    return {reposition, cancel};
}

export function checkDataKeys(keys: readonly string[]) {
    if (new Set(keys).size !== keys.length || keys.some(key => !key.trim())) {
        throw new TypeError('Data item keys must be non-empty and unique');
    }
}
