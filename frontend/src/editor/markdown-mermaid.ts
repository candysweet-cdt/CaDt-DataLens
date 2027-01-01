// @ts-check
// Markdown 渲染管线：共享渲染器实例、Mermaid 占位块渲染、图片路径解析。
// 从 writing-ui.js 拆出（放 editor/ 与 markdown.js 同域）。

import {createMarkdownRenderer, decodeMermaidSource, encodeMermaidSource} from '../core/render/markdown.ts';
import {prepareDiagramView, type DiagramExport} from '../core/render/diagram-view.ts';
import {saveDiagramExport} from '../core/render/diagram-export.ts';
import {mermaidErrorDetail} from '../core/render/mermaid-input.ts';
import {buildWidgetActions, svgToDataUrl} from '../core/render/widget.ts';
import {createImageLightbox} from '../core/ui/public.ts';

// 活动文档的最小面（writing-ui 的 doc；本模块只用到预览容器与路径）。
type MarkdownMermaidDocLike = {
    path?: string;
    previewBody?: HTMLElement | null;
};
type MarkdownMermaidDeps = {
    settings: { mdLineNumbers?: unknown; };
    currentTheme: () => { id: string; };
    backend: import('../types/backend').Backend;
    flash?: (message: string, error?: boolean) => void;
};
/** @param  deps */
export function createMarkdownMermaid(deps: MarkdownMermaidDeps) {

const sharedMarkdown = createMarkdownRenderer({
    mdLineNumbers: () => deps.settings.mdLineNumbers,
    mermaidPlaceholder: (text: string) => renderMermaidPlaceholder(text),
});
const markdownRenderer = sharedMarkdown.markdownRenderer;
const renderMarkdownHtml = sharedMarkdown.renderMarkdownHtml;

// renderMermaidPlaceholder mermaid 图表占位：渲染后异步替换为 SVG。
// 源码存 base64（见 markdown.js 编解码注释），明文换行会被 DOMPurify 3.4.x 剥属性。
/** @param  text */
function renderMermaidPlaceholder(text: string) {
    return '<div class="md-mermaid" data-src="' + encodeMermaidSource(text) + '"></div>';
}

let themeObserver: MutationObserver | null = null;
let lightbox: ReturnType<typeof createImageLightbox> | undefined;

function showDiagram(block: HTMLElement, code: string, svg: string, failure?: string) {
    const open = !!failure || block.classList.contains('show-src');
    const body = document.createElement('div');
    body.className = 'md-diagram-body';
    if (failure) body.textContent = failure;
    else {
        body.innerHTML = svg;
        prepareDiagramView(body);
    }
    block.classList.toggle('md-mermaid-error', !!failure);
    block.replaceChildren(body);
    // 计划审批、工具卡等嵌入面沿用只读静态图。
    if (!block.closest('.md-preview')) return;
    const source = document.createElement('div');
    source.className = 'ai-widget-src';
    source.hidden = !open;
    const pre = document.createElement('pre');
    pre.textContent = code;
    source.append(pre);
    block.append(source);
    const flash = deps.flash || ((message: string) => { body.title = message; });
    const actions = buildWidgetActions(block, 'mermaid', 'diagram', code, {
        diagramSvg: () => svg,
        copyText: async () => {
            try {
                await deps.backend.CopyText(code);
                flash('已复制 Mermaid 源码');
            } catch (e) { flash('复制失败 · ' + String(e), true); }
        },
        openFullscreen: svg ? () => {
            lightbox ??= createImageLightbox(document.body);
            lightbox.open(null, svgToDataUrl(svg), 'Mermaid · 图示', {fitMaxScale: 8});
        } : undefined,
        saveAs: svg ? ({diagramExport}: {diagramExport: DiagramExport}) => saveDiagramExport(deps.backend, diagramExport, flash) : undefined,
    });
    block.append(actions);
}

// 已挂载的 Markdown 预览也响应主题变化，包括分屏和跨窗设置同步。
async function renderMermaidBlocks(root: HTMLElement | null | undefined): Promise<void> {
    const blocks = (root || document).querySelectorAll<HTMLElement>('.md-mermaid');
    if (!blocks.length) return;
    if (!themeObserver && typeof MutationObserver !== 'undefined') {
        themeObserver = new MutationObserver(() => { void renderMermaidBlocks(null); });
        themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
    }
    const themeId = deps.currentTheme().id;
    for (const block of blocks) {
        if (deps.currentTheme().id !== themeId) return;
        if (block.dataset.rendered === themeId) continue;
        block.dataset.rendered = themeId;
        let msrc = '';
        try {
            msrc = decodeMermaidSource(block.dataset.src || '');
        } catch (e) {
            block.classList.add('md-mermaid-error');
            block.textContent = 'mermaid 源码解码失败';
            continue;
        }
        if (!msrc.trim()) continue;
        try {
            const {renderMermaidToSvg} = await import('../core/render/mermaid-render.ts');
            if (block.dataset.rendered !== themeId || deps.currentTheme().id !== themeId) continue;
            const svg = await renderMermaidToSvg(msrc, themeId, false);
            if (block.dataset.rendered !== themeId) continue;
            showDiagram(block, msrc, svg);
        } catch (e) {
            if (block.dataset.rendered !== themeId) continue;
            showDiagram(block, msrc, '', mermaidErrorDetail(e, msrc));
        }
    }
}

// renderMarkdownCodeBlock / fence / link_open 规则已随渲染器抽到 markdown.js。

// resolveMarkdownImages 把 Markdown 预览里相对路径/本地绝对路径的图片换成后端读取的 data URL。
/** @param  doc */
function resolveMarkdownImages(doc: MarkdownMermaidDocLike | null | undefined) {
    if (!doc || !doc.previewBody) return;
    const BS = String.fromCharCode(92); // 反斜杠（避免注入层转义问题）
    const raw0 = doc.path || '';
    const cut = Math.max(raw0.lastIndexOf('/'), raw0.lastIndexOf(BS));
    const base = cut >= 0 ? raw0.slice(0, cut) : '';
    for (const img of doc.previewBody.querySelectorAll('img')) {
        const raw = img.getAttribute('data-ai-src') || img.getAttribute('src') || '';
        if (!raw || /^(https?:|data:|blob:)/i.test(raw)) continue;
        let p = raw;
        if (/^file:/i.test(p)) p = p.slice(7);
        p = p.replace(/^\/+/, '');
        try { p = decodeURIComponent(p); } catch (e) {}
        p = p.split('/').join(BS);
        let abs;
        if (/^[A-Za-z]:/.test(p)) abs = p;
        else if (base) abs = base + BS + p;
        else continue;
        const parts = [];
        for (const seg of abs.split(BS)) {
            if (seg === '.' || seg === '') continue;
            if (seg === '..') { parts.pop(); continue; }
            parts.push(seg);
        }
        abs = parts.join(BS);
        if (!deps.backend.ReadImageAsDataURL) continue;
        deps.backend.ReadImageAsDataURL(abs).then((url) => { if (url) img.src = url; }).catch(() => {});
    }
}


return {markdownRenderer, renderMarkdownHtml, renderMermaidBlocks, resolveMarkdownImages};
}
