// 阅读渲染层（docs/finished-plans/reading-mode.md §10）：
// md 复用共享 markdown.js 与同一套 DOMPurify 规则；txt 转义直渲；
// docx 块 → HTML；epub 经 DOMParser 清洗后套用阅读排版。LRU 缓存。

import DOMPurify from 'dompurify';
import {createMarkdownRenderer, neutralizeLocalLinkTargets} from '../core/render/markdown.ts';
import {joinSoftLines, stripFrontMatter, unitIdOf} from './reading-model.ts';
import {escapeHtml} from '../core/escape.ts';

const CACHE_MAX_BYTES = 8 << 20;
const CACHE_MAX_UNITS = 12;

// deps 注入面。
interface ReadingRenderDeps {
    getSetting?: (key: string, dflt: unknown) => unknown;
    resolveImage?: (rel: string, src: string) => string;
}

// unit / heading / block / payload 是边界动态数据，按本模块读写字段收窄。
interface ReadingUnit {
    id?: string;
    rel: string;
    offset: number;
    endOffset?: number;
    title?: unknown;
    [key: string]: unknown;
}
interface Heading {offset: number; title: string; [key: string]: unknown}
interface DocxBlock {
    kind: string;
    rows?: Array<{cells?: string[]}>;
    text?: string;
    [key: string]: unknown;
}
export interface RenderPayload {
    kind: 'md' | 'txt' | 'docx' | 'epub' | string;
    content: string;
    headings?: Heading[];
    blocks?: DocxBlock[];
    mtime?: number;
    noCache?: boolean;
    rawSlice?: boolean;
}
// 缓存条目：unitId -> {html, headings, bytes, mtime}。
interface CacheEntry {html: string; headings: Heading[]; bytes: number; mtime: number}

export function createReadingRender(deps: ReadingRenderDeps) {
    const getSetting = (k: string, dflt: unknown) => (deps && deps.getSetting ? deps.getSetting(k, dflt) : dflt);
    const resolveImage = (rel: string, src: string) => (deps && deps.resolveImage ? deps.resolveImage(rel, src) : '');

    // 不传 mermaidPlaceholder：createMarkdownRenderer 内部 typeof 守卫会退回 null（阅读模式不渲染 mermaid 占位）。
    const shared = createMarkdownRenderer({mdLineNumbers: () => false});
    const {renderMarkdownHtml} = shared;

    // ---- LRU 缓存 ----
    const cache = new Map<string, CacheEntry>(); // unitId -> {html, headings, bytes, mtime}
    let cacheBytes = 0;

    function cacheGet(id: string, mtime: number | undefined): CacheEntry | null {
        const hit = cache.get(id);
        if (!hit) return null;
        if (mtime && hit.mtime && hit.mtime !== mtime) {
            cache.delete(id);
            cacheBytes -= hit.bytes;
            return null;
        }
        // 触碰移到尾部（最新）
        cache.delete(id);
        cache.set(id, hit);
        return hit;
    }

    function cachePut(id: string, value: CacheEntry): void {
        if (cache.has(id)) {
            const old = cache.get(id)!;
            cacheBytes -= old.bytes;
            cache.delete(id);
        }
        cache.set(id, value);
        cacheBytes += value.bytes;
        while ((cacheBytes > CACHE_MAX_BYTES || cache.size > CACHE_MAX_UNITS) && cache.size > 1) {
            const firstKey = cache.keys().next().value!;
            const first = cache.get(firstKey)!;
            cacheBytes -= first.bytes;
            cache.delete(firstKey);
        }
    }

    function cacheInvalidateRel(rel: string): void {
        for (const [id, v] of cache) {
            if (id.startsWith(rel + '#')) {
                cacheBytes -= v.bytes;
                cache.delete(id);
            }
        }
    }

    // ---- HTML 后处理：锚点 + 图片 ----

    function postProcess(container: DocumentFragment | Element, rel: string | undefined, unit: ReadingUnit | undefined): void {
        let idx = 0;
        for (const h of container.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
            if (!h.textContent!.trim()) continue;
            h.id = 'rh-' + idx;
            h.dataset.rh = String(idx);
            idx++;
        }
        // 章首标题与章名一致时标记为章标题（居中、紧凑上边距），替代默认 h1/h2 排版
        const firstEl = container.firstElementChild;
        if (firstEl && /^H[1-6]$/.test(firstEl.tagName) && unit && unit.title &&
            firstEl.textContent!.trim() === String(unit.title).trim()) {
            firstEl.classList.add('rd-chapter-title');
        }
        for (const img of container.querySelectorAll('img')) {
            const raw = img.getAttribute('data-ai-src') || img.getAttribute('src') || '';
            const resolved = raw ? resolveImage(rel || '', raw) : '';
            if (resolved) {
                img.src = resolved;
                img.loading = 'lazy';
            } else if (raw && !/^(https?:|data:|blob:|\/__local\/)/i.test(raw)) {
                // 书根外图片：alt 占位
                const ph = document.createElement('span');
                ph.className = 'rd-img-placeholder';
                ph.textContent = '〔图片：' + (img.getAttribute('alt') || '不可解析') + '〕';
                img.replaceWith(ph);
            }
        }
        for (const table of container.querySelectorAll('table')) {
            if (table.parentElement && table.parentElement.classList.contains('rd-table-wrap')) continue;
            const wrap = document.createElement('div');
            wrap.className = 'rd-table-wrap';
            table.replaceWith(wrap);
            wrap.appendChild(table);
        }
        // 本地文件链接去掉 href（否则 WebView2 会把它解析成 http://wails.localhost/…，
        // 悬停状态栏 / 右键复制 / 中键都当成网页地址）；点击语义交给 data-md-href。
        neutralizeLocalLinkTargets(container);
        for (const a of container.querySelectorAll<HTMLAnchorElement>('a[href]')) {
            const href = a.getAttribute('href') || '';
            if (/^https?:/i.test(href)) {
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.classList.add('rd-ext-link');
            }
        }
    }

    // ---- Markdown ----

    function renderMarkdownUnit(text: string, rel: string | undefined, unit: ReadingUnit): string {
        // 阅读模式下用户在看自己的文档：与编辑器预览同口径放行原始 HTML（仍过 DOMPurify）。
        const html = renderMarkdownHtml(text, {allowHtml: true});
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        postProcess(tpl.content, rel, unit);
        return tpl.innerHTML;
    }

    function prepareMarkdownText(content: string, unit: ReadingUnit, opts: {joinSoftLines: unknown}): string {
        let text = content;
        if (unit.offset <= 1 && !Number.isFinite(unit.endOffset)) {
            const stripped = stripFrontMatter(content);
            text = stripped.text;
        } else {
            const lines = String(content).replace(/\r\n/g, '\n').split('\n');
            const start = Math.max(0, unit.offset - 1);
            const end = Number.isFinite(unit.endOffset) ? unit.endOffset! - 1 : lines.length;
            text = lines.slice(start, end).join('\n');
        }
        if (opts.joinSoftLines) text = joinSoftLines(text);
        return text;
    }

    // ---- TXT ----

    function renderTxtUnit(content: string, unit: ReadingUnit, headings: Heading[] | undefined): string {
        const lines = String(content).replace(/\r\n/g, '\n').split('\n');
        const start = Math.max(0, unit.offset - 1);
        const end = Number.isFinite(unit.endOffset) ? unit.endOffset! - 1 : lines.length;
        const seg = lines.slice(start, end);
        const headingOffsets = new Map((headings || []).map((h) => [h.offset, h]));
        const keepBreaks = getSetting('readingKeepTxtBreaks', false);
        if (getSetting('readingJoinSoftLines', true)) {
            // 标题行保持独立后再合并正文
            const merged: Array<string | {heading: Heading}> = [];
            let buf: string[] = [];
            for (let i = 0; i < seg.length; i++) {
                const lineNo = start + i + 1;
                const h = headingOffsets.get(lineNo);
                if (h) {
                    if (buf.length) merged.push(joinSoftLines(buf.join('\n')));
                    buf = [];
                    merged.push({heading: h});
                } else {
                    buf.push(seg[i]);
                }
            }
            if (buf.length) merged.push(joinSoftLines(buf.join('\n')));
            const parts: string[] = [];
            for (const m of merged) {
                if (m && typeof m !== 'string' && m.heading) {
                    parts.push('<h2 class="rd-txt-title">' + escapeHtml(m.heading.title) + '</h2>');
                } else {
                    parts.push(txtParagraphs(typeof m === 'string' ? m : '', keepBreaks));
                }
            }
            return parts.join('\n');
        }
        // 标题行独立成 h2，其余按空行分段
        const parts: string[] = [];
        let para: string[] = [];
        const flushPara = () => {
            if (para.length) {
                parts.push(txtParagraphs(para.join(keepBreaks ? '\n' : ''), keepBreaks));
                para = [];
            }
        };
        for (let i = 0; i < seg.length; i++) {
            const h = headingOffsets.get(start + i + 1);
            if (h) {
                flushPara();
                parts.push('<h2 class="rd-txt-title">' + escapeHtml(h.title) + '</h2>');
                continue;
            }
            if (seg[i].trim() === '') {
                flushPara();
            } else {
                para.push(seg[i]);
            }
        }
        flushPara();
        return parts.join('\n');
    }

    function txtParagraphs(text: string, keepBreaks: unknown): string {
        const blocks = String(text).split(/\n{2,}/);
        return blocks.map((b) => {
            if (!b.trim()) return '';
            const body = escapeHtml(b).replace(/\n/g, keepBreaks ? '<br>' : ' ');
            return '<p>' + body + '</p>';
        }).join('\n');
    }

    // ---- DOCX ----

    function renderDocxBlocks(blocks: DocxBlock[] | undefined, unit: ReadingUnit): string {
        const start = Math.max(0, unit.offset - 1);
        const end = Number.isFinite(unit.endOffset) ? unit.endOffset! - 1 : (blocks || []).length;
        const seg = (blocks || []).slice(start, end);
        const out: string[] = [];
        for (const b of seg) {
            if (b.kind === 'table') {
                const rows = (b.rows || []).map((row) => '<tr>' +
                    (row.cells || []).map((c) => '<td>' + escapeHtml(c).replace(/\n/g, '<br>') + '</td>').join('') +
                    '</tr>').join('');
                out.push('<div class="rd-table-wrap"><table>' + rows + '</table></div>');
            } else if (b.kind === 'image') {
                out.push('<p class="rd-img-placeholder">' + escapeHtml(b.text || '〔图片〕') + '</p>');
            } else if (/^h[1-6]$/.test(b.kind)) {
                out.push('<' + b.kind + '>' + escapeHtml(b.text || '') + '</' + b.kind + '>');
            } else {
                out.push('<p>' + escapeHtml(b.text || '').replace(/\n/g, '<br>') + '</p>');
            }
        }
        const html = out.join('\n');
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        postProcess(tpl.content, unit.rel, unit);
        return tpl.innerHTML;
    }

    // ---- EPUB ----

    const EPUB_DROP = 'script,style,iframe,object,embed,link,meta';
    const EPUB_EVENT_ATTR = /^on/i;

    function renderEpubHtml(rawHtml: string, unit: ReadingUnit): string {
        let doc: Document;
        try {
            doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
        } catch {
            return '<p class="rd-img-placeholder">章节解析失败</p>';
        }
        for (const el of doc.querySelectorAll(EPUB_DROP)) el.remove();
        for (const el of Array.from(doc.querySelectorAll('*'))) {
            for (const attr of Array.from(el.attributes)) {
                if (EPUB_EVENT_ATTR.test(attr.name)) el.removeAttribute(attr.name);
                else if ((attr.name === 'href' || attr.name === 'src') && /^\s*javascript:/i.test(attr.value)) {
                    el.removeAttribute(attr.name);
                }
            }
        }
        const inner = doc.body ? doc.body.innerHTML : String(rawHtml || '');
        const html = DOMPurify.sanitize(inner, {
            USE_PROFILES: {html: true, svg: true},
            FORBID_TAGS: ['style', 'script'],
            ADD_ATTR: ['data-epub-href'],
        });
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        postProcess(tpl.content, unit.rel, unit);
        // EPUB 内部锚链接标记（控制器处理跳转）
        for (const a of tpl.content.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
            a.dataset.epubAnchor = (a.getAttribute('href') || '').slice(1);
        }
        return tpl.innerHTML;
    }

    // ---- 统一入口 ----

    // renderUnit(unit, payload) → {html}
    // payload: {kind: 'md'|'txt'|'docx'|'epub', content, headings, blocks, mtime}
    async function renderUnit(unit: ReadingUnit, payload: RenderPayload): Promise<{html: string, headings: Heading[], cached: boolean}> {
        const id = unit.id || unitIdOf(unit.rel, unit.offset, payload.kind === 'docx' || payload.kind === 'epub');
        // noCache：同一 unit 的不同分块共用 unit.id，若走缓存，第 2/3 块会命中首块的
        // 缓存把首块 HTML 再插一遍（"继续阅读"永远读不到后续内容）。分块是一次性的，
        // 不缓存即可。
        const cached = payload.noCache ? null : cacheGet(id, payload.mtime);
        if (cached) return {html: cached.html, headings: cached.headings, cached: true};
        let html = '';
        const kind = payload.kind;
        if (kind === 'md') {
            let text: string;
            if (payload.rawSlice) {
                // 内容已按单元区间切好（renderChapter/分块），这里只做段内换行合并，
                // 不再二次切片——offset>1 的章二次切片会得到空串（引言空白 bug）
                text = getSetting('readingJoinSoftLines', true) ? joinSoftLines(payload.content) : payload.content;
            } else {
                text = prepareMarkdownText(payload.content, unit, {
                    joinSoftLines: getSetting('readingJoinSoftLines', true),
                });
            }
            html = renderMarkdownUnit(text, unit.rel, unit);
        } else if (kind === 'txt') {
            if (payload.rawSlice) {
                // 已切好的内容：把标题偏移平移到切片坐标系，避免二次切片
                const shifted = (payload.headings || [])
                    .filter((h) => h.offset >= unit.offset &&
                        (Number.isFinite(unit.endOffset) ? h.offset < unit.endOffset! : true))
                    .map((h) => Object.assign({}, h, {offset: h.offset - unit.offset + 1}));
                html = renderTxtUnit(payload.content, {offset: 1, endOffset: Infinity, rel: unit.rel}, shifted);
            } else {
                html = renderTxtUnit(payload.content, unit, payload.headings);
            }
        } else if (kind === 'docx') {
            html = renderDocxBlocks(payload.blocks, unit);
        } else if (kind === 'epub') {
            html = renderEpubHtml(payload.content, unit);
        } else {
            html = '<p>' + escapeHtml(String(payload.content || '')) + '</p>';
        }
        const entry: CacheEntry = {html, headings: payload.headings || [], bytes: html.length * 2, mtime: payload.mtime || 0};
        if (!payload.noCache) cachePut(id, entry);
        return {html, headings: entry.headings, cached: false};
    }

    return {
        renderUnit,
        cacheInvalidateRel,
        cacheClear() {
            cache.clear();
            cacheBytes = 0;
        },
    };
}
