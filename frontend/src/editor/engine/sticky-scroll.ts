// editor/engine/sticky-scroll.ts：粘性上下文条的 DOM 壳（调研 #26）。
//
// 只做三件事：取「当前视口首行」、问 sticky-context 要标签、把标签贴到 Ace 容器顶部。
// 不做内容挤压（Ace 的行高 / 光标坐标都基于自己的滚动物理，插 DOM 撑高会全部错位），
// 所以条是覆盖层，滚动到没有上下文的位置就自己隐藏。
//
// 点击条 = 跳到上下文所在行（与 JetBrains 的 breadcrumb 点击一致）。
import {stickyContextFor, type StickyContext} from './sticky-context.ts';

export type StickyScrollHandle = {
    /** 重新求一次上下文（内容变化 / 切模式后调用） */
    refresh: () => void;
    /** 拆掉监听与 DOM */
    dispose: () => void;
};

// 往上回看的窗口行数：标签只可能在最近几百行内有意义，读整篇只是为了取一个标题不值。
const LOOKBACK_ROWS = 400;

export function installStickyScroll(ace: any, opts: { isMarkdown?: () => boolean } = {}): StickyScrollHandle | null {
    if (!ace || !ace.container || !ace.session) return null;
    if (ace._cadtStickyScroll) return ace._cadtStickyScroll as StickyScrollHandle;

    const bar = document.createElement('div');
    bar.className = 'editor-sticky-context hidden';
    bar.setAttribute('role', 'button');
    bar.setAttribute('aria-hidden', 'true');
    ace.container.appendChild(bar);

    let current: StickyContext | null = null;
    let frame = 0;
    let disposed = false;

    const firstVisibleRow = () => {
        // 忽略原因：Ace 版本间 renderer API 有差异，取不到就退化为按 scrollTop 估算
        try {
            const renderer = ace.renderer;
            if (renderer && typeof renderer.getFirstVisibleRow === 'function') return renderer.getFirstVisibleRow();
            const top = Number(ace.session.getScrollTop && ace.session.getScrollTop()) || 0;
            return Math.floor(top / Math.max(1, Number(renderer && renderer.lineHeight) || 1));
        } catch (e) {
            return 0;
        }
    };

    const paint = () => {
        frame = 0;
        if (disposed) return;
        const row = firstVisibleRow();
        const markdown = !!(opts.isMarkdown && opts.isMarkdown());
        // 忽略原因：session 在文档销毁瞬间可能已失效，此时隐藏条即可
        try {
            const from = Math.max(0, row - LOOKBACK_ROWS);
            const lines = ace.session.getLines(from, row);
            const found = stickyContextFor(lines, row - from, markdown);
            current = found ? {...found, line: found.line + from} : null;
        } catch (e) {
            current = null;
        }
        if (!current) {
            bar.classList.add('hidden');
            bar.textContent = '';
            return;
        }
        bar.textContent = current.label;
        bar.dataset.tip = '第 ' + (current.line + 1) + ' 行 · 点击跳转';
        bar.classList.remove('hidden');
        bar.setAttribute('aria-hidden', 'false');
        // 缩进层级用内边距表达，一眼看出「我在第几层」
        bar.style.paddingLeft = (8 + Math.min(current.depth, 4) * 10) + 'px';
    };

    const schedule = () => {
        if (disposed || frame) return;
        frame = requestAnimationFrame(paint);
    };

    const onClick = () => {
        if (!current) return;
        // 忽略原因：跳转失败（行已被编辑删掉）无需提示，用户看到的就是没动
        try {
            const line = current.line;
            ace.scrollToLine(line, true, true, () => {
                // 忽略原因：滚动回调里文档可能已关闭，定位失败即视为不跳
                try { ace.gotoLine(line + 1, 0, false); } catch (e) {}
            });
        } catch (e) { /* 忽略原因：跳转失败（该行已被删掉）无需提示，用户看到的就是没动 */ }
    };

    bar.addEventListener('mousedown', (e) => e.stopPropagation());
    bar.addEventListener('click', onClick);

    const session = ace.session;
    // 忽略原因：事件名在 Ace 版本间有差异，任何一个挂不上只是少一路刷新触发
    try {
        session.on('changeScrollTop', schedule);
        session.on('change', schedule);
        if (ace.renderer && typeof ace.renderer.on === 'function') ace.renderer.on('resize', schedule);
    } catch (e) { /* 忽略原因：事件名在 Ace 版本间有差异，挂不上只是少一路刷新触发 */ }

    const handle: StickyScrollHandle = {
        refresh: schedule,
        dispose: () => {
            disposed = true;
            if (frame) cancelAnimationFrame(frame);
            frame = 0;
            // 忽略原因：Ace 的 off 在已销毁的 session 上会抛，拆监听失败无副作用
            try {
                session.off && session.off('changeScrollTop', schedule);
                session.off && session.off('change', schedule);
            } catch (e) { /* 忽略原因：Ace 的 off 在已销毁 session 上会抛，拆监听失败无副作用 */ }
            bar.remove();
            ace._cadtStickyScroll = null;
        },
    };
    ace._cadtStickyScroll = handle;
    paint();
    return handle;
}
