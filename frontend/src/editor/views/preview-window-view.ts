// preview-window-view.js：实时预览外置窗的视图（辅助独立窗第二批）。
// 只读镜像：源文件在主窗口编辑（保存落盘后），这里轮询磁盘 mtime 跟随重渲染。
// 支持 markdown（共享渲染链）/ HTML（DOMPurify 清洗）/ SVG（img 隔离，脚本不执行）。
// 纯函数拆出可单测。

import DOMPurifyModule from 'dompurify';
import {classifyMarkdownLink, createMarkdownRenderer, neutralizeLocalLinkTargets} from '../../core/render/markdown.ts';

// 轮询间隔：磁盘 mtime 探测（毫秒）。跟随保存的延迟感与负载的折中。
const PREVIEW_POLL_MS = 1500;

// 外置预览的清洗口径：原始 HTML 不执行是硬要求。配置留在本模块（安全决策与
// 功能同处），DOMPurify 实例可注入——浏览器里 dompurify 自初始化为实例；Node
// 测试环境给工厂函数，经 deps.sanitize 注入假实例断言配置传递。
export const PREVIEW_SANITIZE_CONFIG = Object.freeze({
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick'],
});
const dompurify = DOMPurifyModule && typeof DOMPurifyModule.sanitize === 'function' ? DOMPurifyModule : null;

// pickPreviewKind 源文件 → 预览形态；null = 不支持外置预览（纯函数）。
export function pickPreviewKind(path: any) {
    const ext = String(path || '').replace(/^.*[\\/]/, '').replace(/^.*\./, '').toLowerCase();
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown';
    if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html';
    if (ext === 'svg') return 'svg';
    if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'bmp' || ext === 'ico') return 'image';
    return null;
}

// sanitizePreviewHtml HTML 清洗（纯函数）：sanitize 可注入（统一携带 FORBID 口径），
// 缺省用浏览器实例。
export function sanitizePreviewHtml(html: any, sanitize?: any) {
    const src = String(html || '');
    const fn = typeof sanitize === 'function'
        ? (h: any) => sanitize(h, PREVIEW_SANITIZE_CONFIG)
        : (dompurify ? (h: any) => dompurify.sanitize(h, PREVIEW_SANITIZE_CONFIG) : null);
    return fn ? fn(src) : src;
}

// createPreviewWindowView 预览窗视图工厂：mount() 渲染并启动 mtime 轮询。
// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface PreviewWindowViewDeps {
    backend: any;
    container: any;
    kind: any;
    path: any;
    // 外链出口（宿主注入，预览窗没有内置浏览器标签页 → 系统浏览器）；缺省只阻止导航。
    openExternalUrl?: (url: string) => unknown;
}

export function createPreviewWindowView(deps: PreviewWindowViewDeps) {
    let bodyEl: HTMLElement | null = null;
    let metaEl: HTMLElement | null = null;
    let disposed = false;
    let lastMtime = -1;
    let pollTimer: ReturnType<typeof setTimeout> | 0 = 0;
    const markdownRenderer = createMarkdownRenderer().renderMarkdownHtml;

    async function readSource() {
        if (deps.kind === 'image') {
            return {kind: 'image', dataUrl: await deps.backend.ReadImageAsDataURL(deps.path)};
        }
        const data = await deps.backend.OpenFile(deps.path, 'auto');
        if (!data) throw new Error('文件不存在或无法读取');
        if (data.binary) throw new Error('二进制文件不支持预览');
        return {kind: deps.kind, text: String(data.content == null ? '' : data.content), mtime: data.mtime || ''};
    }

    // 预览窗的渲染内容直接进本窗口主文档（不是 srcdoc iframe）：链接点一下不拦，
    // 相对 href 会被 WebView2 解析成 http://wails.localhost/… 并导航，整个预览页被带走
    // （`#锚点` 也会改主文档 hash）。所以悬停前先剥本地 href（防假 URL），
    // 点击一律 preventDefault：锚点在预览滚动容器内定位，外链交宿主打开，
    // 本地引用只读窗无法打开编辑器 → 仅阻止导航。
    function scrollToAnchor(id: string) {
        let hit: Element | null = null;
        for (const el of Array.from(bodyEl!.querySelectorAll('[id]'))) {
            if (el.id === id) { hit = el; break; }
        }
        if (!hit && id) {
            for (const el of Array.from(bodyEl!.querySelectorAll('[name]'))) {
                if (el.getAttribute('name') === id) { hit = el; break; }
            }
        }
        if (hit && typeof (hit as any).scrollIntoView === 'function') (hit as any).scrollIntoView({block: 'start'});
        else bodyEl!.scrollTop = 0;
    }

    function onLinkClick(e: any) {
        if (e.type === 'auxclick' && e.button !== 1) return;
        const a = e.target && typeof e.target.closest === 'function' ? e.target.closest('a') : null;
        if (!a) return;
        const href = String(a.getAttribute('data-md-href') || a.getAttribute('href') || '').trim();
        if (!href) return;
        e.preventDefault();
        const target = classifyMarkdownLink(href);
        if (target.kind === 'anchor') {
            scrollToAnchor(target.value);
            return;
        }
        if ((target.kind === 'external' || target.kind === 'mailto') && typeof deps.openExternalUrl === 'function') {
            try { deps.openExternalUrl(target.value); } catch (err) { console.warn('预览窗打开外链失败', err); }
        }
    }

    function renderInto(result: any) {
        bodyEl!.textContent = '';
        if (result.kind === 'image') {
            const img = document.createElement('img');
            img.className = 'preview-view-img';
            img.src = result.dataUrl;
            img.alt = deps.path;
            bodyEl!.appendChild(img);
            return;
        }
        if (result.kind === 'markdown') {
            const wrap = document.createElement('div');
            wrap.className = 'preview-view-md';
            // 预览窗显示的是用户自己的文档：与编辑器预览同口径放行原始 HTML（仍过 DOMPurify）。
            try { wrap.innerHTML = markdownRenderer(result.text, {allowHtml: true}); } catch (e) { wrap.textContent = result.text; }
            neutralizeLocalLinkTargets(wrap);
            bodyEl!.appendChild(wrap);
            return;
        }
        if (result.kind === 'html') {
            const wrap = document.createElement('div');
            wrap.className = 'preview-view-html';
            wrap.innerHTML = sanitizePreviewHtml(result.text);
            bodyEl!.appendChild(wrap);
            return;
        }
        // svg：img 隔离渲染（SVG 内脚本/事件不执行）
        const img = document.createElement('img');
        img.className = 'preview-view-svg';
        img.alt = deps.path;
        // 解码失败不能静默留白：.svg 由浏览器的 XML 解析器读，一个未闭合标签（如把 `<br/>`
        // 写成 `<br>`）或 `&nbsp;` 这类 HTML 实体就能让整份文档加载失败——这时与直接用浏览器
        // 打开同一文件的表现一致，问题在文件本身，提示要指到源头而不是让人盯着空白页。
        img.onerror = () => {
            img.remove();
            if (disposed) return;
            const note = document.createElement('div');
            note.className = 'preview-view-error';
            note.textContent = 'SVG 无法显示：浏览器无法解码该文件。'
                + 'SVG 按 XML 解析，常见原因是标签没有闭合（例如把 <br/> 写成 <br>）'
                + '或用了 &nbsp; 这类 HTML 实体；用浏览器直接打开该文件也是同样结果。';
            bodyEl!.appendChild(note);
        };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.text);
        bodyEl!.appendChild(img);
    }

    async function refresh() {
        let result = null;
        let error = '';
        try {
            result = await readSource();
        } catch (e) {
            error = (e as Error)?.message || String(e);
        }
        if (disposed) return;
        if (error) {
            metaEl!.textContent = '预览失败：' + error;
            return;
        }
        renderInto(result);
        metaEl!.textContent = '跟随中 · ' + new Date().toLocaleTimeString('zh-CN', {hour12: false});
    }

    async function poll() {
        if (disposed) return;
        try {
            const info = deps.backend.GetPathInfo ? await deps.backend.GetPathInfo(deps.path) : null;
            const mtime = info && info.modified != null ? Number(info.modified) : -1;
            if (mtime !== lastMtime) {
                lastMtime = mtime;
                await refresh();
            }
        } catch (e) {
            // 文件被临时移动/占用：下一轮再试，不打断预览
        }
        if (!disposed) pollTimer = setTimeout(poll, PREVIEW_POLL_MS);
    }

    function mount() {
        const root = document.createElement('div');
        root.className = 'preview-view-root';
        metaEl = document.createElement('div');
        metaEl.className = 'light-view-meta';
        metaEl.textContent = '正在读取…';
        bodyEl = document.createElement('div');
        bodyEl.className = 'preview-view-body aux-window-body';
        bodyEl.addEventListener('click', onLinkClick);
        bodyEl.addEventListener('auxclick', onLinkClick);
        root.append(metaEl, bodyEl);
        deps.container.textContent = '';
        deps.container.appendChild(root);
        lastMtime = -1;
        refresh();
        pollTimer = setTimeout(poll, PREVIEW_POLL_MS);
    }

    function dispose() {
        disposed = true;
        clearTimeout(pollTimer);
    }

    return {mount, dispose, refreshForTest: refresh};
}
