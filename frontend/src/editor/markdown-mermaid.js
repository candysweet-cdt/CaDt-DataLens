// @ts-check
// Markdown 渲染管线与 mermaid 出图：共享渲染器实例、mermaid 脚本按需注入与主题、块渲染、图片路径解析。
// 从 writing-ui.js 拆出（放 editor/ 与 markdown.js 同域）。

import DOMPurify from 'dompurify';
import {createMarkdownRenderer, decodeMermaidSource, encodeMermaidSource} from '../core/markdown.js';
import {svgSanitizeConfig} from '../core/visual-spec.js';

/**
 * 活动文档的最小面（writing-ui 的 doc；本模块只用到预览容器与路径）。
 * @typedef {Object} MarkdownMermaidDocLike
 * @property {string} [path]
 * @property {HTMLElement | null} [previewBody]
 */
/**
 * @typedef {Object} MarkdownMermaidDeps
 * @property {{mdLineNumbers?: unknown}} settings 全量设置（本模块只读 mdLineNumbers）
 * @property {MarkdownMermaidDocLike | null} [file] 当前活动文档
 * @property {string} currentMode 当前视图模式（'preview' 时 mermaid 就绪后重渲染）
 * @property {(doc: MarkdownMermaidDocLike | null | undefined) => void} renderMarkdownPreview
 * @property {() => {id: string}} currentTheme
 * @property {import('../types/backend').Backend} backend
 */
/**
 * mermaid 全局 API 的最小面（脚本按需注入，注入前不存在；形状同 core/mermaid-render.js）。
 * @typedef {{initialize: (config: Record<string, unknown>) => void, render: (id: string, code: string) => Promise<{svg: string}>}} MermaidNS
 */
/** @returns {MermaidNS | undefined} */
function mermaidGlobal() {
    return (/** @type {{mermaid?: MermaidNS}} */ (/** @type {unknown} */ (window))).mermaid;
}

/** @param {MarkdownMermaidDeps} deps */
export function createMarkdownMermaid(deps) {

const sharedMarkdown = createMarkdownRenderer({
    mdLineNumbers: () => deps.settings.mdLineNumbers,
    mermaidPlaceholder: (/** @type {string} */ text) => renderMermaidPlaceholder(text),
});
const markdownRenderer = sharedMarkdown.markdownRenderer;
const renderMarkdownHtml = sharedMarkdown.renderMarkdownHtml;

// renderMermaidPlaceholder mermaid 图表占位：渲染后异步替换为 SVG。
// 源码存 base64（见 markdown.js 编解码注释），明文换行会被 DOMPurify 3.4.x 剥属性。
/** @param {string} text */
function renderMermaidPlaceholder(text) {
    return '<div class="md-mermaid" data-src="' + encodeMermaidSource(text) + '"></div>';
}

let mermaidScriptLoading = false;

function ensureMermaidScript() {
    if (mermaidGlobal() || mermaidScriptLoading) return;
    mermaidScriptLoading = true;
    const script = document.createElement('script');
    script.src = '/vendor/mermaid/mermaid.min.js';
    script.onload = () => {
        mermaidScriptLoading = false;
        try {
            const mm = mermaidGlobal();
            if (mm) mm.initialize({startOnLoad: false, securityLevel: 'strict'});
        } catch (e) {}
        if (deps.file && deps.currentMode === 'preview') deps.renderMarkdownPreview(deps.file);
    };
    script.onerror = () => {
        mermaidScriptLoading = false;
        for (const el of document.querySelectorAll('.md-mermaid')) {
            el.textContent = 'mermaid 库加载失败';
        }
    };
    document.head.appendChild(script);
}

function mermaidThemeForCurrent() {
    const id = deps.currentTheme().id;
    // night 背景是深色（#16181f），必须落到 dark（功能验证报告 §1.4.1：误判 neutral 导致图表配色脱节）
    return /dark|darcula|night/.test(id) ? 'dark' : 'neutral';
}

/** @param {HTMLElement | null | undefined} root @returns {Promise<void>} */
async function renderMermaidBlocks(root) {
    const blocks = /** @type {NodeListOf<HTMLElement>} */ ((root || document).querySelectorAll('.md-mermaid:not([data-rendered])'));
    if (!blocks.length) return;
    let mm = mermaidGlobal();
    if (!mm) {
        ensureMermaidScript();
        mm = mermaidGlobal();
        if (!mm) return;
    }
    try {
        mm.initialize({startOnLoad: false, securityLevel: 'strict', theme: mermaidThemeForCurrent()});
    } catch (e) {}
    for (const block of blocks) {
        block.dataset.rendered = '1';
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
            const {svg} = await mm.render('mmd-' + Math.random().toString(36).slice(2), msrc);
            // mermaid strict 已自净化，这里再过一遍 DOMPurify 兜底；配置来自 visual-spec 的单一来源
            // （必须保留 foreignObject 与其 HTML 集成点，否则节点文字会被剥掉，只剩空框）。
            // DOMPurify 的返回类型带 TrustedHTML 联合，运行时该配置产出 string（同 core/mermaid-render.js）。
            block.innerHTML = /** @type {string} */ (/** @type {unknown} */ (DOMPurify.sanitize(svg, svgSanitizeConfig())));
        } catch (e) {
            const err = /** @type {{message?: unknown} | null | undefined} */ (e);
            block.classList.add('md-mermaid-error');
            block.textContent = 'mermaid 图表渲染失败：' + String(err && err.message || e);
        }
    }
}

// renderMarkdownCodeBlock / fence / link_open 规则已随渲染器抽到 markdown.js。

// resolveMarkdownImages 把 Markdown 预览里相对路径/本地绝对路径的图片换成后端读取的 data URL。
/** @param {MarkdownMermaidDocLike | null | undefined} doc */
function resolveMarkdownImages(doc) {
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
