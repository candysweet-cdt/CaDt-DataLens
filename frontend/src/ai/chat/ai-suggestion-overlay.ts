// ai-suggestion-overlay.ts：预测下一句的覆盖层视图（纯 DOM，不持业务状态）。
//
// 只做三件事：把一句建议写进 `#ai-suggestion` 的文字节点、显示 / 隐藏、并在显示期间把原生
// placeholder 屏蔽掉（`.ai-input-wrap.suggestion-shown`）。
//
// 为什么用样式屏蔽而不是「清空 placeholder 再还原」：`setStreamingUI` / 归档横幅 / 压缩态
// 会随时重写 `el.input.placeholder` 属性，还原式写法必然被写回来，两层字叠在一起（实测截图）。
// 属性照常存在、只是颜色透明，谁写都不影响。
//
// 尺寸：覆盖层是 `inset:0` 的绝对定位，高度跟着输入区走。窄宽度下建议会折行超过输入区默认
// 两行的高度，被 `overflow:hidden` 截掉且滚不动（实测）。显示期间按建议文字的实际高度把输入区
// 撑高（同 `ai-composer.resizeInput` 口径：不低于原高度，最多 8 行），预览与 Tab 采纳后的输入框
// 长得一样；极端情况（超 8 行）给覆盖层挂 `is-overflow` 让它自己滚动看全。
//
// 谁该显示、什么时候清，全在 `ai/chat/ai-next-suggestion.ts` 的 `sync()`——这里不判任何状态。
import {composerControl} from '../../core/text/composer-editor.ts';
export function createAISuggestionOverlay(root: any) {
    const box = root && root.suggestion ? root.suggestion : null;
    const wrap = box && box.parentElement ? box.parentElement : null;
    const input = root && root.input ? root.input : null;
    // 布局回调（宿主刷新消息区留白 / 底部浮层位置）：输入区被撑高或收回后要重排一次。
    const onLayout = root && typeof root.onLayout === 'function' ? root.onLayout : null;
    /** 与 `.ai-input { min-height: 44px }`、composer 的 44 同口径（量不到样式时的兜底）。 */
    const MIN_HEIGHT = 44;
    /** 输入区上限 8 行（同 composer resizeInput 与 `.ai-input` 的 max-height）。 */
    const MAX_LINES = 8;

    // 显示前的输入区内联高度与实测高度：清除时原样还回去（只在输入框仍为空时）。
    let baseStyleHeight: string | null = null;
    let baseHeight = 0;

    // 溢出态（`is-overflow`）把鼠标事件从「透传给输入框」接回覆盖层，好让滚轮 / 滚动条生效；
    // 点击文字仍要把焦点交还输入框——Tab 采纳的 keydown 监听挂在输入框上。
    if (box && typeof box.addEventListener === 'function') {
        box.addEventListener('mousedown', (event: any) => {
            if (!input || !box.classList.contains('is-overflow')) return;
            // 落点在右侧原生滚动条槽上时放行：那一下是拖滚动条，不是点文字。
            const rect = typeof box.getBoundingClientRect === 'function' ? box.getBoundingClientRect() : null;
            if (rect && Number(event.clientX) >= rect.left + box.clientWidth) return;
            if (event.preventDefault) event.preventDefault();
            if (typeof input.focus === 'function') input.focus();
        });
    }

    // 覆盖层里还挂着「Tab」胶囊，整块 textContent 会把它一起抹掉，所以只写文字节点。
    function textNode() {
        return box ? box.querySelector('.ai-suggestion-text') : null;
    }

    function computedStyle(node: any): any {
        if (typeof getComputedStyle !== 'function') return null;
        try {
            return getComputedStyle(node);
        } catch (e) {
            // 忽略原因：取不到计算样式时由下面的兜底数值接管，最多差几像素。
            return null;
        }
    }

    function measureBaseHeight() {
        if (!input) return MIN_HEIGHT;
        const rect = typeof input.getBoundingClientRect === 'function' ? input.getBoundingClientRect() : null;
        const measured = rect && Number(rect.height) > 0 ? Number(rect.height) : 0;
        if (measured) return measured;
        const inline = parseFloat(input.style && input.style.height);
        return inline > 0 ? inline : MIN_HEIGHT;
    }

    /** 把输入区撑到能完整显示当前建议（上限 8 行）；超过上限时覆盖层转滚动。 */
    function fit() {
        if (!box || !input) return;
        if (!baseHeight) baseHeight = measureBaseHeight();
        // 先回到显示前的高度再量：覆盖层高度跟着输入区走，不先收回就量不出更短建议的真实高度。
        input.style.height = baseStyleHeight == null ? '' : baseStyleHeight;
        const cs = computedStyle(box);
        const line = parseFloat(cs && cs.lineHeight) || (parseFloat(cs && cs.fontSize) || 13) * 1.5;
        const padY = (parseFloat(cs && cs.paddingTop) || 0) + (parseFloat(cs && cs.paddingBottom) || 0);
        const max = Math.round(line * MAX_LINES + padY);
        // scrollHeight 含上下内边距，与 textarea 的 scrollHeight 口径一致。
        const content = Math.ceil(Number(box.scrollHeight) || 0);
        const height = Math.max(baseHeight, Math.min(max, content));
        input.style.height = Math.round(height) + 'px';
        const overflow = content > max + 1;
        if (typeof box.classList.toggle === 'function') box.classList.toggle('is-overflow', overflow);
        else if (overflow) box.classList.add('is-overflow');
        else box.classList.remove('is-overflow');
        if (!overflow) box.scrollTop = 0;
    }

    // 宽度变了（拖分屏 / 浮窗改尺寸）折行行数就变：可见时重新量一次，隐藏态只记宽度。
    let lastWidth = 0;
    if (wrap && typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => {
            const width = wrap.clientWidth;
            if (width === lastWidth) return;
            lastWidth = width;
            if (!box || box.classList.contains('hidden')) return;
            fit();
            if (onLayout) onLayout();
        });
        observer.observe(wrap);
    }

    function show(text: any) {
        if (!box) return;
        if (box.classList.contains('hidden') && input) {
            baseStyleHeight = input.style.height || '';
            baseHeight = measureBaseHeight();
        }
        const node = textNode();
        const value = String(text == null ? '' : text);
        if (node) node.textContent = value;
        else box.textContent = value;
        box.classList.remove('hidden');
        if (wrap) wrap.classList.add('suggestion-shown');
        box.scrollTop = 0;
        fit();
        if (onLayout) onLayout();
    }

    function clear() {
        if (!box) return;
        const node = textNode();
        if (node) node.textContent = '';
        else box.textContent = '';
        box.classList.add('hidden');
        box.classList.remove('is-overflow');
        box.scrollTop = 0;
        if (wrap) wrap.classList.remove('suggestion-shown');
        // 收回为预览撑开的高度：只在输入框仍为空时做——有字时 composer 的 resizeInput 刚按正文
        // 量过高度，这里再改会把刚算好的高度顶掉（input 事件里先 resizeInput 再 invalidateSuggestion）。
        if (input && baseStyleHeight != null && !String(composerControl(input).value || '').trim()) {
            input.style.height = baseStyleHeight;
            if (onLayout) onLayout();
        }
        baseStyleHeight = null;
        baseHeight = 0;
    }

    return {show, clear};
}
