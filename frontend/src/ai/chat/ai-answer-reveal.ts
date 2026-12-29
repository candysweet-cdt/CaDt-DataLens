// AI 主回答的增量渐显。只处理排版后的正文文本，保留原有 Markdown 节点和换行。
// 每次重建 DOM 后按原开始时间续播，避免高频推送把同一批字反复变淡。
type Run = {start: number; end: number; at: number};
type Frame = {text: string; runs: Run[]};
const frames = new WeakMap<HTMLElement, Frame>();
const duration = 190;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

// 只复用完整且逐字一致的普通块。增强节点、动画中的 span、属性和实体序列化
// 差异都会使匹配提前停止，剩余部分仍由浏览器在原容器上下文解析。
export function replaceAnswerTail(md: HTMLElement, html: string): void {
    let offset = 0;
    let last: Element | null = null;
    for (let block = md.firstElementChild; block; block = block.nextElementSibling) {
        // 代码卡外壳和复制按钮是渲染后附加的，只比对其原始 pre（含高亮）。
        const pre = block.classList.contains('ai-code-card')
            ? block.querySelector(':scope > .ai-code-body > pre:only-child') : null;
        if (!pre && !/^(P|H[1-6]|UL|OL|BLOCKQUOTE|HR)$/.test(block.tagName)) break;
        const gap = block.previousSibling;
        const space = gap && gap.nodeType === 3 ? gap.textContent || '' : '';
        if (gap !== last && (!gap || gap.nodeType !== 3 || gap.previousSibling !== last || /\S/.test(space))) break;
        const markup = (pre || block).outerHTML;
        // 标题锚点也参与完整比对，重复标题导致编号变化时必须重画。
        if (!pre && /<(?!h[1-6] id="[^"]*">|\/?(?:p|h[1-6]|ul|ol|li|blockquote|hr|strong|em|s|code|br)>)/.test(markup)) break;
        if (!html.startsWith(space + markup, offset)) break;
        offset += space.length + markup.length;
        last = block;
    }
    if (!last) {
        md.innerHTML = html;
        return;
    }
    while (last.nextSibling) last.nextSibling.remove();
    md.insertAdjacentHTML('beforeend', html.slice(offset));
}

function planRuns(text: string, previous: Frame, now: number, added: number): Run[] {
    // 围栏、加粗或链接闭合可能改写前文，不对已显示的段落重放动画。
    const stable = text.startsWith(previous.text);
    const runs = stable ? previous.runs.filter(run => run.at + duration > now) : [];
    const start = stable ? previous.text.length : Math.max(previous.text.length, text.length - added);
    if (start >= text.length || text.length - start > 512 || !segmenter) return runs;
    const tail = text.slice(start);
    const chars = Array.from(segmenter.segment(tail));
    const size = Math.max(2, Math.ceil(chars.length / 16));
    const first = Math.max(now, (runs.at(-1)?.at ?? -Infinity) + 12);
    const step = Math.min(36, Math.max(0, now + 240 - first) / Math.ceil(chars.length / size));
    for (let i = 0; i < chars.length; i += size) {
        runs.push({start: start + chars[i].index, end: start + (chars[i + size]?.index ?? tail.length),
            at: Math.min(now + 240, first + i / size * step)});
    }
    return runs.slice(-48);
}

function fade(node: Text, delay: number) {
    const span = document.createElement('span');
    node.replaceWith(span);
    span.append(node);
    const effect = span.animate([{opacity: 0}, {opacity: 1}],
        {delay, duration, easing: 'ease-out', fill: 'backwards'});
    effect.onfinish = () => span.replaceWith(node);
}

export function revealAnswerTail(md: HTMLElement, streaming: boolean, added: number) {
    const previous = frames.get(md);
    frames.delete(md);
    if ((!streaming && !previous) || !segmenter || !md.animate ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const nodes: {node: Text; offset: number}[] = [];
    const walker = document.createTreeWalker(md, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
            return (node as Element).matches('pre,code,table,svg,button,.katex,.ai-widget,.ai-typing,[aria-hidden="true"]')
                ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        },
    });
    let text = '';
    for (let node = walker.nextNode() as Text; node; node = walker.nextNode() as Text) {
        nodes.push({node, offset: text.length});
        text += node.data;
    }
    // 切回正在输出的会话时只建立基线。首个增量由空白等待帧接入。
    const now = performance.now();
    const runs = previous && added >= 0 && md.isConnected && !document.hidden
        ? planRuns(text, previous, now, added) : [];
    if (streaming) frames.set(md, {text, runs});
    // 从尾部切分，前面尚未处理的偏移保持有效。一个短语可以跨多个行内节点。
    for (let i = nodes.length - 1; i >= 0 && runs.length; i--) {
        const {node, offset} = nodes[i];
        if (offset + node.length <= runs[0].start) break;
        for (let j = runs.length - 1; j >= 0; j--) {
            const run = runs[j];
            if (run.end <= offset) break;
            const from = Math.max(0, run.start - offset);
            const to = Math.min(node.length, run.end - offset);
            if (from >= to || !node.data.slice(from, to).trim()) continue;
            if (to < node.length) node.splitText(to);
            fade(from ? node.splitText(from) : node, run.at - now);
        }
    }
}
