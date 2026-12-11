// editor-pdf-view.ts：PDF 只读视图。pdf.js 懒加载自 /vendor/pdfjs（Apache-2.0，6.5.438），
// 字节经 ReadPreviewFileBase64 取；MVP 不开文本层（无链接注入面），失败回退二进制视图。
// 渲染实例按文档持有，关标签调 releasePdf 释放（destroy + 摘 canvas）。

import {createNumber, createSelect} from '../../core/ui/form-controls.ts';

interface PdfViewDeps {
    backend: any;
    file?: any;
    flash: (msg: string, isError?: boolean) => void;
    currentMode: string;
    updateStatus: () => void;
    updateSearchState: () => void;
    showBanner: (doc: any, error: any) => void;
    switchMode: (mode: string) => void;
}

const PDFJS_URL = '/vendor/pdfjs/pdf.min.mjs';
// 兼容层：WebView2 的 Chromium 可能落后于 pdf.js 6.x（Map.prototype.getOrInsertComputed 等新 API）。
const PDFJS_COMPAT_URL = '/vendor/pdfjs/pdf-compat.mjs';
// worker 走包装入口：入口内先装兼容层再加载 worker 主模块（worker 是独立全局环境）。
const PDFJS_WORKER_URL = '/vendor/pdfjs/pdf.worker.entry.mjs';
const ZOOM_OPTIONS = ['适配宽度', '75%', '100%', '125%', '150%', '200%'].map((value) => ({value, label: value}));

let pdfjsPromise: Promise<any> | null = null;

// 懒加载兼容层与 pdf.js（ESM 构建）并固定 worker 路径；失败清缓存允许重试。
export function ensurePdfJs(): Promise<any> {
    if (!pdfjsPromise) {
        pdfjsPromise = import(/* @vite-ignore */ PDFJS_COMPAT_URL)
            .then(() => import(/* @vite-ignore */ PDFJS_URL))
            .then((mod: any) => {
                try {
                    mod.GlobalWorkerOptions.workerSrc = new URL(PDFJS_WORKER_URL, window.location.href).toString();
                } catch (e) { /* 忽略原因：workerSrc 设置失败时 pdf.js 会退回主线程渲染，功能可用只是慢。 */ }
                return mod;
            }).catch((err: any) => {
                pdfjsPromise = null;
                throw err;
            });
    }
    return pdfjsPromise;
}

// 页码钳制：越界回落到 1，供页码输入与翻页按钮共用（纯函数，单测覆盖）。
export function clampPdfPage(n: unknown, total: number): number {
    const page = Math.round(Number(n) || 1);
    return Math.max(1, Math.min(Math.max(1, Number(total) || 1), page));
}

// 「适配宽度」缩放：容器宽 / 页面原始宽，钳到 10%–400%（纯函数，单测覆盖）。
export function pdfFitScale(pageWidth: number, viewWidth: number, fallback = 1): number {
    const w = Number(pageWidth) || 0;
    const vw = Number(viewWidth) || 0;
    if (w <= 0 || vw <= 0) return fallback;
    return Math.max(0.1, Math.min(4, Math.round((vw / w) * 100) / 100));
}

export function createEditorPdfView(deps: PdfViewDeps) {
    function createPdfView(doc: any) {
        if (doc.pdfEl || !doc.pane) return;
        const wrap = document.createElement('div');
        wrap.className = 'pdf-view';
        const bar = document.createElement('div');
        bar.className = 'pdf-view-bar';
        const prev = document.createElement('button');
        prev.type = 'button';
        prev.className = 'pdf-btn';
        prev.textContent = '上一页';
        const pageInput = createNumber({value: 1, min: 1, max: 1, step: 1, attrs: {'aria-label': '页码'}});
        const pageTotal = document.createElement('span');
        pageTotal.className = 'pdf-view-total';
        pageTotal.textContent = '/ 0';
        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'pdf-btn';
        next.textContent = '下一页';
        const zoom = createSelect({options: ZOOM_OPTIONS, attrs: {'aria-label': '缩放'}});
        zoom.setValue('适配宽度');
        const meta = document.createElement('span');
        meta.className = 'pdf-view-meta';
        bar.append(prev, pageInput.element, pageTotal, next, zoom.element, meta);
        const scroll = document.createElement('div');
        scroll.className = 'pdf-view-scroll';
        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-view-canvas';
        canvas.hidden = true;
        scroll.appendChild(canvas);
        wrap.append(bar, scroll);
        doc.pane.appendChild(wrap);
        doc.pdfEl = wrap;
        doc.pdfBar = bar;
        doc.pdfScroll = scroll;
        doc.pdfCanvas = canvas;
        doc.pdfMeta = meta;
        doc.pdfPageInput = pageInput;
        doc.pdfPageTotal = pageTotal;
        doc.pdfZoomSel = zoom;
        doc.pdfZoomMode = '适配宽度';
        observePdfResize(doc);
        prev.addEventListener('click', () => goPdfPage(doc, (doc.pdfPage || 1) - 1));
        next.addEventListener('click', () => goPdfPage(doc, (doc.pdfPage || 1) + 1));
        pageInput.control.addEventListener('change', () => goPdfPage(doc, pageInput.value));
        zoom.control.addEventListener('change', () => {
            doc.pdfZoomMode = zoom.control.value;
            renderPdfPage(doc, doc.pdfPage || 1);
        });
    }

    function goPdfPage(doc: any, page: unknown) {
        const target = clampPdfPage(page, doc.pdfNumPages || 1);
        if (target === doc.pdfPage) return;
        renderPdfPage(doc, target);
    }

    function setMeta(doc: any, text: string) {
        if (doc.pdfMeta) doc.pdfMeta.textContent = text;
    }

    // 「适配宽度」要跟着容器宽度走：窗口/面板尺寸变化（含从 0 宽的隐藏态露出）时重画当前页。
    function observePdfResize(doc: any) {
        if (doc.pdfResizeObserver || typeof ResizeObserver !== 'function' || !doc.pdfScroll) return;
        doc.pdfResizeObserver = new ResizeObserver(() => {
            if (doc.pdfResizeRaf) return;
            doc.pdfResizeRaf = requestAnimationFrame(() => {
                doc.pdfResizeRaf = 0;
                if (!doc.pdfDoc || doc.pdfZoomMode !== '适配宽度') return;
                renderPdfPage(doc, doc.pdfPage || 1);
            });
        });
        doc.pdfResizeObserver.observe(doc.pdfScroll);
    }

    async function renderPdfPage(doc: any, pageNo: number) {
        if (!doc || !doc.pdfDoc || !doc.pdfCanvas) return;
        const seq = (doc._pdfRenderSeq = (doc._pdfRenderSeq || 0) + 1);
        try {
            const page = await doc.pdfDoc.getPage(pageNo);
            if (seq !== doc._pdfRenderSeq || !doc.pdfCanvas) return;
            // 先取消上一帧再改画布尺寸：反过来的话在飞的那一帧会画进已重设尺寸的画布。
            if (doc.pdfRenderTask) {
                try { doc.pdfRenderTask.cancel(); } catch (e) { /* 忽略原因：取消上一帧渲染是尽力而为，已完成的 renderTask 取消失败不影响新渲染。 */ }
            }
            const base = page.getViewport({scale: 1});
            const mode = String(doc.pdfZoomMode || '适配宽度');
            const scale = mode === '适配宽度'
                ? pdfFitScale(base.width, (doc.pdfScroll && doc.pdfScroll.clientWidth ? doc.pdfScroll.clientWidth - 24 : 0))
                : Math.max(0.1, (Number(mode.replace('%', '')) || 100) / 100);
            const viewport = page.getViewport({scale});
            const canvas = doc.pdfCanvas;
            const ratio = window.devicePixelRatio || 1;
            canvas.width = Math.floor(viewport.width * ratio);
            canvas.height = Math.floor(viewport.height * ratio);
            canvas.style.width = Math.floor(viewport.width) + 'px';
            canvas.style.height = Math.floor(viewport.height) + 'px';
            canvas.hidden = false;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('画布不可用');
            ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
            doc.pdfRenderTask = page.render({canvasContext: ctx, viewport});
            await doc.pdfRenderTask.promise;
            if (seq !== doc._pdfRenderSeq) return;
            doc.pdfPage = pageNo;
            if (doc.pdfPageInput) {
                doc.pdfPageInput.setRange({min: 1, max: doc.pdfNumPages || 1});
                doc.pdfPageInput.setValue(pageNo);
            }
            if (doc.pdfPageTotal) doc.pdfPageTotal.textContent = '/ ' + (doc.pdfNumPages || 0);
            setMeta(doc, Math.round(viewport.width) + ' × ' + Math.round(viewport.height) + ' · ' + Math.round(scale * 100) + '%');
        } catch (err: any) {
            if (seq !== doc._pdfRenderSeq) return;
            setMeta(doc, '本页渲染失败：' + ((err && err.message) || err));
        }
    }

    async function loadPdfView(doc: any) {
        if (!doc || doc.pdfDoc || doc.pdfLoading) return;
        doc.pdfLoading = true;
        const seq = (doc._pdfLoadSeq = (doc._pdfLoadSeq || 0) + 1);
        setMeta(doc, '正在加载 PDF…');
        try {
            const load = deps.backend && deps.backend.ReadPreviewFileBase64
                ? deps.backend.ReadPreviewFileBase64(doc.path)
                : Promise.reject(new Error('当前后端不支持 PDF 预览'));
            const encoded = await load;
            if (seq !== doc._pdfLoadSeq || !doc.pdfEl) return;
            const raw = atob(String(encoded || ''));
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
            if (!bytes.length) throw new Error('PDF 数据为空');
            const pdfjs = await ensurePdfJs();
            if (seq !== doc._pdfLoadSeq || !doc.pdfEl) return;
            const task = pdfjs.getDocument({data: bytes, isEvalSupported: false, isScriptingEnabled: false});
            const pdfDoc = await task.promise;
            if (seq !== doc._pdfLoadSeq || !doc.pdfEl) {
                try { pdfDoc.destroy(); } catch (e) { /* 忽略原因：迟到回包对应的文档已被关闭，销毁失败不影响已摘除的视图。 */ }
                return;
            }
            doc.pdfDoc = pdfDoc;
            doc.pdfNumPages = pdfDoc.numPages;
            if (doc.pdfPageInput) doc.pdfPageInput.setRange({min: 1, max: pdfDoc.numPages});
            if (doc.pdfPageTotal) doc.pdfPageTotal.textContent = '/ ' + pdfDoc.numPages;
            await renderPdfPage(doc, 1);
        } catch (err: any) {
            if (seq !== doc._pdfLoadSeq) return;
            setMeta(doc, '无法预览此 PDF：' + ((err && err.message) || err));
            if (doc === deps.file && deps.currentMode === 'pdf') {
                deps.flash('PDF 无法预览，已切换到二进制视图', true);
                deps.switchMode('binary');
            }
        } finally {
            doc.pdfLoading = false;
        }
    }

    function showPdfView(doc: any) {
        if (!doc || !doc.pdf) return;
        createPdfView(doc);
        if (doc.pane) doc.pane.classList.add('pdf-active');
        loadPdfView(doc);
    }

    function hidePdfView(doc: any) {
        if (!doc || !doc.pane) return;
        doc.pane.classList.remove('pdf-active');
    }

    function enterPdfView(doc: any) {
        if (!doc || !doc.pdf || !doc.editor) return;
        doc.loading = true;
        try {
            doc.editor.setMode('code');
            doc.mode = 'pdf';
            deps.currentMode = 'pdf';
            showPdfView(doc);
            deps.showBanner(doc, doc.parseError);
            deps.updateStatus();
            deps.updateSearchState();
        } catch (e) {
            deps.flash('切换 PDF 视图失败：' + ((e as Error).message || e), true);
        } finally {
            doc.loading = false;
        }
    }

    // 关标签：先取消渲染再销毁文档与画布，避免迟到帧写进已摘除的节点。
    function releasePdf(doc: any) {
        if (!doc) return;
        doc._pdfLoadSeq = (doc._pdfLoadSeq || 0) + 1;
        doc._pdfRenderSeq = (doc._pdfRenderSeq || 0) + 1;
        if (doc.pdfRenderTask) {
            try { doc.pdfRenderTask.cancel(); } catch (e) { /* 忽略原因：取消已结束的渲染任务会抛错，释放流程继续。 */ }
        }
        if (doc.pdfResizeObserver) {
            try { doc.pdfResizeObserver.disconnect(); } catch (e) { /* 忽略原因：节点已随视图摘除时 disconnect 失败不影响释放流程。 */ }
            doc.pdfResizeObserver = null;
        }
        if (doc.pdfResizeRaf) {
            cancelAnimationFrame(doc.pdfResizeRaf);
            doc.pdfResizeRaf = 0;
        }
        if (doc.pdfDoc) {
            try { doc.pdfDoc.destroy(); } catch (e) { /* 忽略原因：destroy 失败（已销毁/worker 已退出）不影响视图节点清理。 */ }
        }
        doc.pdfRenderTask = null;
        doc.pdfDoc = null;
        doc.pdfNumPages = 0;
        doc.pdfPage = 0;
        if (doc.pdfEl && typeof doc.pdfEl.remove === 'function') doc.pdfEl.remove();
        doc.pdfEl = null;
        doc.pdfBar = null;
        doc.pdfScroll = null;
        doc.pdfCanvas = null;
        doc.pdfMeta = null;
        doc.pdfPageInput = null;
        doc.pdfPageTotal = null;
        doc.pdfZoomSel = null;
        doc.pdfLoading = false;
    }

    return {createPdfView, showPdfView, hidePdfView, enterPdfView, releasePdf, renderPdfPage};
}
