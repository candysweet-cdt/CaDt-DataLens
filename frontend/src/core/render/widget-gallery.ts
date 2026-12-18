// widget-gallery.ts：多图围栏（```gallery）的解析与交互渲染。
// 围栏体每行一个 Markdown 图片项；所有 DOM 由本模块创建后放进 Shadow DOM，
// 本地图片路径交回宿主的 resolveImages（读根授权 / data URL / 灯箱放大）。
import {iconSvg} from '../icons.ts';
import {createIconButton, createMarkerButton} from '../ui/public.ts';
import {VISUAL_BUDGET} from './visual-spec.ts';

export const GALLERY_MODES = ['carousel', 'hero', 'strip', 'grid', 'justified', 'compare', 'cover'] as const;
export type GalleryMode = (typeof GALLERY_MODES)[number];
export type GalleryItem = {src: string; caption: string};
export type GallerySpec = {
    mode: GalleryMode;
    cols: number;
    rows: number | 'auto';
    ratio: string;
    items: readonly GalleryItem[];
};
export type GalleryMountOptions = {resolveImages?: (root: ShadowRoot) => void};

const MAX_COLS = 6;
const MAX_ROWS = 12;
const DEFAULT_MODE: GalleryMode = 'grid';
const DEFAULT_RATIO: Record<GalleryMode, string> = {
    carousel: '16 / 9', hero: '16 / 9', strip: '16 / 9', grid: '4 / 3',
    justified: '16 / 9', compare: '16 / 9', cover: '16 / 9',
};

function clampInt(value: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, Math.floor(value)));
}

function normalizeRatio(raw: string): string {
    const m = String(raw || '').trim().match(/^(\d+(?:\.\d+)?)\s*[/:]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return '';
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (!(w > 0 && h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return '';
    const value = w / h;
    if (value < 0.2 || value > 8) return '';
    return w + ' / ' + h;
}

export function galleryRatioValue(ratio: string): number {
    const parts = String(ratio || '').split('/').map(part => Number(part.trim()));
    return parts.length === 2 && parts[0] > 0 && parts[1] > 0 ? parts[0] / parts[1] : 16 / 9;
}

function cleanSource(raw: string): string {
    let src = String(raw || '').trim();
    if (src.startsWith('<') && src.endsWith('>')) src = src.slice(1, -1).trim();
    if (!src) return '';
    if (/^(javascript|vbscript|file):/i.test(src)) throw new Error('gallery 不接受该图片地址');
    if (/^data:/i.test(src) && !/^data:image\//i.test(src)) throw new Error('gallery 只接受图片 data URL');
    return src;
}

function markdownImage(line: string): {src: string; caption: string} | null {
    const m = line.match(/^!\[([^\]]*)\]\(\s*(.+?)\s*\)\s*$/);
    if (!m) return null;
    const caption = m[1].trim();
    const inner = m[2].trim();
    if (inner.startsWith('<')) {
        const close = inner.indexOf('>');
        if (close > 1) {
            const title = inner.slice(close + 1).trim().replace(/^["']|["']$/g, '');
            return {src: inner.slice(1, close).trim(), caption: caption || title};
        }
    }
    const titled = inner.match(/^(.+?)\s+["']([^"']*)["']$/);
    if (titled) return {src: titled[1].trim(), caption: caption || titled[2].trim()};
    if (/^(".*"|'.*')$/.test(inner)) return {src: inner.slice(1, -1).trim(), caption};
    return {src: inner, caption};
}

function parseImageLines(text: string): GalleryItem[] {
    const out: GalleryItem[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const md = markdownImage(line);
        if (md) {
            const src = cleanSource(md.src);
            if (src) out.push({src, caption: md.caption});
        } else if (/^!\[/.test(line)) {
            throw new Error('gallery 的图片行格式不正确：' + line.slice(0, 40));
        } else {
            const src = cleanSource(line);
            if (src) out.push({src, caption: ''});
        }
        if (out.length > VISUAL_BUDGET.galleryMaxItems) {
            throw new Error('gallery 图片数量超过上限（' + VISUAL_BUDGET.galleryMaxItems + '）');
        }
    }
    return out;
}

function itemFromJson(value: unknown): GalleryItem | null {
    if (typeof value === 'string') {
        const src = cleanSource(value);
        return src ? {src, caption: ''} : null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('gallery 的 items 项必须是路径字符串或 {src, caption}');
    }
    const obj = value as Record<string, unknown>;
    const src = cleanSource(typeof obj.src === 'string' ? obj.src : '');
    if (!src) return null;
    const text = typeof obj.caption === 'string' ? obj.caption
        : typeof obj.title === 'string' ? obj.title
            : typeof obj.alt === 'string' ? obj.alt : '';
    return {src, caption: text.trim()};
}

type BodyConfig = {items: GalleryItem[]; mode?: GalleryMode; cols?: number; rows?: number | 'auto'; ratio?: string};

function parseJsonBody(text: string): BodyConfig {
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error('gallery 的 JSON 体不是合法 JSON');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('gallery 的 JSON 体必须是对象');
    const obj = data as Record<string, unknown>;
    if (!Array.isArray(obj.items)) throw new Error('gallery 的 JSON 体缺少 items 数组');
    const out: BodyConfig = {items: obj.items.map(itemFromJson).filter((item): item is GalleryItem => !!item)};
    const mode = typeof obj.mode === 'string' ? obj.mode.toLowerCase() : '';
    if ((GALLERY_MODES as readonly string[]).includes(mode)) out.mode = mode as GalleryMode;
    if (typeof obj.cols === 'number' && Number.isInteger(obj.cols)) out.cols = clampInt(obj.cols, 1, MAX_COLS);
    if (obj.rows === 'auto') out.rows = 'auto';
    else if (typeof obj.rows === 'number' && Number.isInteger(obj.rows)) out.rows = clampInt(obj.rows, 1, MAX_ROWS);
    if (typeof obj.ratio === 'string') {
        const ratio = normalizeRatio(obj.ratio);
        if (ratio) out.ratio = ratio;
    }
    return out;
}

function defaultCols(count: number): number {
    if (count <= 2) return Math.max(1, count);
    if (count <= 4) return 2;
    return 3;
}

export function parseGalleryFence(info: string, code: string): GallerySpec {
    const body = String(code || '').trim();
    if (!body) throw new Error('gallery 围栏为空');
    const parsed: BodyConfig = body.startsWith('{') ? parseJsonBody(body) : {items: parseImageLines(body)};
    let mode: GalleryMode = parsed.mode || DEFAULT_MODE;
    let cols = parsed.cols || 0;
    let rows: number | 'auto' = parsed.rows ?? 'auto';
    let ratio = parsed.ratio || '';
    const tokens = String(info || '').trim().split(/\s+/).slice(1);
    for (const raw of tokens) {
        const token = raw.toLowerCase();
        if ((GALLERY_MODES as readonly string[]).includes(token)) {
            mode = token as GalleryMode;
            continue;
        }
        const m = token.match(/^(cols|rows|ratio)=(.+)$/);
        if (!m) continue;
        if (m[1] === 'cols') {
            const n = Number(m[2]);
            if (Number.isInteger(n)) cols = clampInt(n, 1, MAX_COLS);
        } else if (m[1] === 'rows') {
            if (m[2] === 'auto') rows = 'auto';
            else {
                const n = Number(m[2]);
                if (Number.isInteger(n)) rows = clampInt(n, 1, MAX_ROWS);
            }
        } else {
            const normalized = normalizeRatio(m[2]);
            if (normalized) ratio = normalized;
        }
    }
    const items = parsed.items;
    if (!items.length) throw new Error('gallery 围栏里没有可显示的图片');
    if (items.length > VISUAL_BUDGET.galleryMaxItems) {
        throw new Error('gallery 图片数量超过上限（' + VISUAL_BUDGET.galleryMaxItems + '）');
    }
    if (mode === 'compare' && items.length !== 2) throw new Error('compare 模式需要恰好两张图片');
    if (!cols) cols = defaultCols(items.length);
    return Object.freeze({
        mode, cols, rows, ratio: ratio || DEFAULT_RATIO[mode],
        items: Object.freeze(items.map(item => Object.freeze(item))),
    });
}

export function galleryGridLayout(shape: {cols: number; rows: number | 'auto'; count: number}) {
    const cols = Math.max(1, Math.floor(shape.cols));
    const count = Math.max(0, Math.floor(shape.count));
    const auto = shape.rows === 'auto';
    const rowCount = auto ? Math.max(1, Math.ceil(count / cols)) : Math.max(1, Math.floor(Number(shape.rows) || 1));
    const total = auto ? count : rowCount * cols;
    const visible = Math.min(count, total);
    return {cols, rowCount, total, visible, overflow: count - visible};
}

export function justifiedRows(ratios: readonly number[], width: number, targetH = 168, gap = 8) {
    const rows: {indices: number[]; height: number; last: boolean}[] = [];
    if (!(width > 0) || !ratios.length) return rows;
    let current: number[] = [];
    let sum = 0;
    ratios.forEach((value, index) => {
        const ratio = Number.isFinite(value) && value > 0 ? value : 16 / 9;
        current.push(index);
        sum += ratio;
        const height = Math.max(24, (width - gap * (current.length - 1)) / sum);
        if (height <= targetH) {
            rows.push({indices: current, height, last: false});
            current = [];
            sum = 0;
        }
    });
    if (current.length) rows.push({indices: current, height: targetH, last: true});
    return rows;
}

export const GALLERY_STYLE = [
    '.gal{display:block;color:var(--text,#1f2328);font:13px/1.6 var(--font-sans,system-ui,"Segoe UI",sans-serif);min-width:0}',
    '.gal [hidden]{display:none!important}',
    '.gal img{display:block;max-width:100%}',
    '.gal button{font:inherit;color:inherit}',
    // carousel
    '.gal-track{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:thin;outline:none;border-radius:12px}',
    '.gal-track:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,var(--accent,#4f8cff) 50%,transparent)}',
    '.gal-slide{flex:0 0 100%;min-width:100%;margin:0;display:flex;flex-direction:column;gap:8px;scroll-snap-align:center}',
    '.gal-slide img{width:100%;object-fit:cover;border-radius:12px;cursor:zoom-in;background:var(--panel,#f4f6f8)}',
    '.gal-slide figcaption{font-size:13px;color:var(--text,#1f2328);padding:0 2px;min-height:1.2em}',
    '.gal-bar{display:flex;align-items:center;gap:10px;margin-top:8px}',
    '.gal-nav{width:28px;height:28px;border-radius:50%;border:1px solid var(--border,rgba(0,0,0,.14));background:var(--panel2,#fff);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;color:var(--text,#1f2328)}',
    '.gal-nav:hover:not(:disabled){border-color:var(--accent,#4f8cff);color:var(--accent,#4f8cff)}',
    '.gal-nav:disabled{opacity:.4;cursor:default}',
    '.gal-nav svg{width:16px;height:16px;display:block}',
    '.gal-count{font-size:12px;color:var(--muted,#6b7280);min-width:42px;text-align:center;font-variant-numeric:tabular-nums}',
    // hero
    '.gal-hero{display:grid;grid-template-columns:minmax(0,2.05fr) minmax(0,1fr);gap:10px}',
    '.gal-hero-main{min-width:0}',
    '.gal-hero-stage{position:relative;aspect-ratio:var(--gal-ratio,16 / 9);border-radius:12px;overflow:hidden;background:var(--panel,#f4f6f8)}',
    '.gal-hero-stage img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:none;cursor:zoom-in}',
    '.gal-hero-stage img.on{display:block}',
    '.gal-hero-cap{font-size:12px;color:var(--muted,#6b7280);margin-top:6px;min-height:1.5em}',
    '.gal-hero-thumbs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;align-content:start}',
    '.gal-thumb{padding:0;border:2px solid transparent;border-radius:9px;background:var(--panel,#f4f6f8);cursor:pointer;overflow:hidden;line-height:0;aspect-ratio:4/3}',
    '.gal-thumb img{width:100%;height:100%;object-fit:cover;opacity:.78;pointer-events:none}',
    '.gal-thumb:hover img,.gal-thumb.on img{opacity:1}',
    '.gal-thumb.on{border-color:var(--accent,#4f8cff)}',
    '@media (max-width:640px){.gal-hero{grid-template-columns:1fr}.gal-hero-thumbs{display:flex;overflow-x:auto;padding-bottom:4px}.gal-thumb{flex:0 0 92px}}',
    // strip
    '.gal-strip{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x proximity;padding:2px 2px 8px;scrollbar-width:thin}',
    '.gal-strip img{height:148px;width:auto;max-width:none;min-width:72px;flex:none;border-radius:10px;object-fit:cover;cursor:zoom-in;scroll-snap-align:start;background:var(--panel,#f4f6f8)}',
    // grid
    '.gal-grid{display:grid;gap:8px}',
    '.gal-cell{position:relative;display:block;width:100%;padding:0;border:0;font:inherit;aspect-ratio:var(--gal-ratio,4 / 3);border-radius:9px;overflow:hidden;background:var(--panel,#f4f6f8)}',
    '.gal-cell img{width:100%;height:100%;object-fit:cover;cursor:zoom-in}',
    '.gal-cell.gal-empty{border:1px dashed var(--border,rgba(0,0,0,.14));background:transparent}',
    '.gal-cell.gal-more{cursor:pointer}',
    '.gal-cell.gal-more img{opacity:.4;pointer-events:none}',
    '.gal-more-badge{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:600;color:#fff;background:rgba(0,0,0,.35);text-shadow:0 1px 4px rgba(0,0,0,.5)}',
    // justified
    '.gal-just{display:flex;flex-direction:column;gap:8px}',
    '.gal-jrow{display:flex;gap:8px}',
    '.gal-jrow img{display:block;max-width:none;border-radius:9px;object-fit:cover;cursor:zoom-in;flex:none;background:var(--panel,#f4f6f8)}',
    // compare
    '.gal-cmp{position:relative;width:100%;border-radius:12px;overflow:hidden;background:var(--panel,#f4f6f8);touch-action:none;user-select:none;cursor:ew-resize;outline:none;--gal-x:50%}',
    '.gal-cmp:focus-visible{box-shadow:0 0 0 2px var(--accent,#4f8cff)}',
    '.gal-cmp img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none}',
    '.gal-cmp .gal-cmp-after{clip-path:inset(0 0 0 var(--gal-x))}',
    '.gal-cmp-line{position:absolute;left:var(--gal-x);top:0;bottom:0;width:2px;margin-left:-1px;background:var(--panel2,#fff);box-shadow:0 0 0 1px rgba(0,0,0,.25);pointer-events:none}',
    '.gal-cmp-knob{position:absolute;left:var(--gal-x);top:50%;width:32px;height:32px;margin:-16px 0 0 -16px;border-radius:50%;background:var(--panel2,#fff);color:var(--text,#1f2328);border:1px solid var(--border,rgba(0,0,0,.14));display:flex;align-items:center;justify-content:center;box-shadow:0 2px 10px rgba(0,0,0,.22);pointer-events:none}',
    '.gal-cmp-knob span{display:inline-flex}',
    '.gal-cmp-knob svg{width:12px;height:12px;display:block}',
    '.gal-cmp-tag{position:absolute;top:8px;padding:1px 8px;border-radius:999px;font-size:12px;background:rgba(0,0,0,.45);color:#fff;pointer-events:none}',
    '.gal-cmp-tag.before{left:8px}',
    '.gal-cmp-tag.after{right:8px}',
    // cover
    '.gal-cover{display:flex;flex-direction:column;gap:10px;align-items:flex-start}',
    '.gal-cover-btn{position:relative;padding:0;border:0;background:none;cursor:pointer;width:min(300px,100%);border-radius:12px;overflow:hidden;line-height:0;display:block}',
    '.gal-cover-btn img{display:block;width:100%;aspect-ratio:16 / 9;object-fit:cover;border-radius:12px;pointer-events:none}',
    '.gal-cover-badge{position:absolute;right:8px;bottom:8px;font-size:12px;line-height:1.7;padding:1px 9px;border-radius:999px;background:rgba(0,0,0,.55);color:#fff;display:inline-flex;align-items:center;gap:3px}',
    '.gal-cover-badge > span{display:inline-flex;align-items:center}',
    '.gal-cover-chev{transition:transform .18s}',
    '.gal-cover-badge.open .gal-cover-chev{transform:rotate(180deg)}',
    '.gal-cover-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px;width:100%}',
    '.gal-cover-grid img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:9px;cursor:zoom-in}',
].join('');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
}

function iconHtml(name: string, size: number): string {
    return iconSvg(name, size);
}

function createImage(item: GalleryItem): HTMLImageElement {
    const img = el('img');
    img.alt = item.caption || '';
    img.draggable = false;
    if (/^(https?:|data:image\/|blob:)/i.test(item.src)) img.src = item.src;
    else img.setAttribute('data-ai-src', item.src);
    return img;
}

function mountCarousel(root: HTMLElement, spec: GallerySpec): void {
    const items = spec.items;
    const track = el('div', 'gal-track');
    track.tabIndex = 0;
    track.setAttribute('role', 'group');
    track.setAttribute('aria-label', '图片轮播');
    for (const item of items) {
        const fig = el('figure', 'gal-slide');
        const img = createImage(item);
        img.style.aspectRatio = spec.ratio;
        const cap = el('figcaption');
        cap.textContent = item.caption;
        fig.append(img, cap);
        track.appendChild(fig);
    }
    const bar = el('div', 'gal-bar');
    const prev = createIconButton({icon: 'chevron-left', accessibleName: '上一张', appearance: 'plain', iconSize: 16, className: 'gal-nav gal-prev'});
    const count = el('span', 'gal-count');
    count.setAttribute('aria-live', 'polite');
    const next = createIconButton({icon: 'chevron-right', accessibleName: '下一张', appearance: 'plain', iconSize: 16, className: 'gal-nav gal-next'});
    bar.append(prev, count, next);
    root.append(track, bar);
    const clamp = (value: number) => Math.max(0, Math.min(items.length - 1, value));
    const current = () => track.clientWidth > 0 ? clamp(Math.round(track.scrollLeft / track.clientWidth)) : 0;
    const sync = () => {
        const i = current();
        count.textContent = (i + 1) + ' / ' + items.length;
        prev.disabled = i === 0;
        next.disabled = i === items.length - 1;
    };
    const go = (delta: number) => {
        if (track.clientWidth <= 0) return;
        const target = clamp(current() + delta);
        const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        track.scrollTo({left: target * track.clientWidth, behavior: reduce ? 'auto' : 'smooth'});
    };
    prev.addEventListener('click', () => go(-1));
    next.addEventListener('click', () => go(1));
    track.addEventListener('scroll', () => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sync);
        else sync();
    }, {passive: true});
    track.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); }
        else if (event.key === 'ArrowRight') { event.preventDefault(); go(1); }
    });
    sync();
}

function mountHero(root: HTMLElement, spec: GallerySpec): void {
    const items = spec.items;
    const wrap = el('div', 'gal-hero');
    const main = el('div', 'gal-hero-main');
    const stage = el('div', 'gal-hero-stage');
    const cap = el('div', 'gal-hero-cap');
    const imgs: HTMLImageElement[] = [];
    for (const item of items) {
        const img = createImage(item);
        img.className = 'gal-hero-img';
        stage.appendChild(img);
        imgs.push(img);
    }
    main.append(stage, cap);
    const thumbs = el('div', 'gal-hero-thumbs');
    const buttons: HTMLButtonElement[] = [];
    const select = (index: number) => {
        const item = items[index];
        imgs.forEach((img, j) => img.classList.toggle('on', j === index));
        buttons.forEach((button, j) => {
            const on = j === index;
            button.classList.toggle('on', on);
            button.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        cap.textContent = (item.caption ? item.caption + ' · ' : '') + (index + 1) + ' / ' + items.length;
    };
    items.forEach((item, index) => {
        const button = createMarkerButton({
            className: 'gal-thumb',
            accessibleName: '查看 ' + (item.caption || '第 ' + (index + 1) + ' 张'),
            onClick: () => select(index),
        });
        const img = createImage(item);
        img.alt = '';
        button.appendChild(img);
        buttons.push(button);
        thumbs.appendChild(button);
    });
    wrap.append(main, thumbs);
    root.style.setProperty('--gal-ratio', spec.ratio);
    root.appendChild(wrap);
    select(0);
}

function mountStrip(root: HTMLElement, spec: GallerySpec): void {
    const strip = el('div', 'gal-strip');
    for (const item of spec.items) strip.appendChild(createImage(item));
    root.appendChild(strip);
}

function mountGrid(root: HTMLElement, spec: GallerySpec, resolve: () => void): void {
    const grid = el('div', 'gal-grid');
    grid.style.gridTemplateColumns = 'repeat(' + spec.cols + ', minmax(0, 1fr))';
    root.style.setProperty('--gal-ratio', spec.ratio);
    root.appendChild(grid);
    const cache: (HTMLImageElement | undefined)[] = [];
    const imgAt = (index: number) => {
        if (!cache[index]) cache[index] = createImage(spec.items[index]);
        return cache[index] as HTMLImageElement;
    };
    let rowsCap: number | 'auto' = spec.rows;
    const render = () => {
        const shape = galleryGridLayout({cols: spec.cols, rows: rowsCap, count: spec.items.length});
        grid.replaceChildren();
        for (let index = 0; index < shape.total; index++) {
            if (index >= shape.visible) {
                grid.appendChild(el('div', 'gal-cell gal-empty'));
                continue;
            }
            const overflowCell = shape.overflow > 0 && index === shape.visible - 1;
            if (overflowCell) {
                const cell = createMarkerButton({
                    className: 'gal-cell gal-more',
                    accessibleName: '再显示其余 ' + shape.overflow + ' 张',
                    tip: '还有 ' + shape.overflow + ' 张未显示，点击展开全部',
                    onClick: () => {
                        rowsCap = 'auto';
                        render();
                        resolve();
                    },
                });
                cell.appendChild(imgAt(index));
                const badge = el('span', 'gal-more-badge');
                badge.textContent = '+' + shape.overflow;
                cell.appendChild(badge);
                grid.appendChild(cell);
            } else {
                const cell = el('div', 'gal-cell');
                cell.appendChild(imgAt(index));
                grid.appendChild(cell);
            }
        }
    };
    render();
}

function mountJustified(root: HTMLElement, spec: GallerySpec, resolve: () => void): void {
    const wrap = el('div', 'gal-just');
    root.appendChild(wrap);
    const base = galleryRatioValue(spec.ratio);
    const ratios = spec.items.map(() => base);
    const imgs = spec.items.map((item, index) => {
        const img = createImage(item);
        img.addEventListener('load', () => {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) ratios[index] = img.naturalWidth / img.naturalHeight;
            relayout();
        });
        return img;
    });
    function relayout(): void {
        // 卡片尚未布局（宽度 0）时也要先把图片放进行里：resolveImages 只会解析已在 Shadow DOM 里的 img，
        // 首帧空容器会让图片永远不被读取（表现为破图 + 默认比例占位）。先用兜底宽度占位，等 ResizeObserver 重排。
        const measured = wrap.clientWidth;
        const width = measured > 0 ? measured : 680;
        const rows = justifiedRows(ratios, width, 168, 8);
        wrap.replaceChildren();
        for (const row of rows) {
            const rowEl = el('div', 'gal-jrow');
            for (const index of row.indices) {
                const img = imgs[index];
                img.style.height = row.height.toFixed(1) + 'px';
                img.style.width = Math.max(24, ratios[index] * row.height).toFixed(1) + 'px';
                rowEl.appendChild(img);
            }
            wrap.appendChild(rowEl);
        }
    }
    relayout();
    resolve();
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => relayout()).observe(wrap);
    else if (typeof window !== 'undefined') window.addEventListener('resize', relayout);
}

function mountCompare(root: HTMLElement, spec: GallerySpec): void {
    const box = el('div', 'gal-cmp');
    box.tabIndex = 0;
    box.setAttribute('role', 'slider');
    box.setAttribute('aria-label', '前后对比分割线');
    box.setAttribute('aria-valuemin', '0');
    box.setAttribute('aria-valuemax', '100');
    box.setAttribute('aria-valuenow', '50');
    box.style.aspectRatio = spec.ratio;
    const first = spec.items[0];
    const second = spec.items[1];
    const before = createImage(first);
    before.classList.add('gal-cmp-before');
    const after = createImage(second);
    after.classList.add('gal-cmp-after');
    const tagBefore = el('span', 'gal-cmp-tag before');
    tagBefore.textContent = first.caption || '前';
    const tagAfter = el('span', 'gal-cmp-tag after');
    tagAfter.textContent = second.caption || '后';
    const line = el('div', 'gal-cmp-line');
    const knob = el('div', 'gal-cmp-knob');
    const leftIcon = el('span');
    leftIcon.innerHTML = iconHtml('chevron-left', 12);
    const rightIcon = el('span');
    rightIcon.innerHTML = iconHtml('chevron-right', 12);
    knob.append(leftIcon, rightIcon);
    box.append(before, after, tagBefore, tagAfter, line, knob);
    root.appendChild(box);
    let pos = 0.5;
    const apply = () => {
        box.style.setProperty('--gal-x', (pos * 100).toFixed(2) + '%');
        box.setAttribute('aria-valuenow', String(Math.round(pos * 100)));
    };
    const setFromX = (clientX: number) => {
        const rect = box.getBoundingClientRect();
        pos = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : pos;
        apply();
    };
    let dragging = false;
    box.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        dragging = true;
        try {
            box.setPointerCapture(event.pointerId);
        } catch {
            // 忽略原因：合成事件没有可捕获的指针，拖动仍由普通 pointermove 驱动
        }
        setFromX(event.clientX);
    });
    box.addEventListener('pointermove', (event) => { if (dragging) setFromX(event.clientX); });
    box.addEventListener('pointerup', () => { dragging = false; });
    box.addEventListener('pointercancel', () => { dragging = false; });
    box.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowLeft') { event.preventDefault(); pos = Math.max(0, pos - 0.05); apply(); }
        else if (event.key === 'ArrowRight') { event.preventDefault(); pos = Math.min(1, pos + 0.05); apply(); }
    });
    apply();
}

function mountCover(root: HTMLElement, spec: GallerySpec): void {
    const wrap = el('div', 'gal-cover');
    const button = createMarkerButton({
        className: 'gal-cover-btn',
        accessibleName: '展开全部图片',
        onClick: () => {
            const open = grid.hidden;
            grid.hidden = !open;
            button.setAttribute('aria-expanded', open ? 'true' : 'false');
            badge.classList.toggle('open', open);
        },
    });
    button.setAttribute('aria-expanded', 'false');
    const cover = createImage(spec.items[0]);
    cover.style.aspectRatio = spec.ratio;
    const badge = el('span', 'gal-cover-badge');
    const label = el('span');
    label.textContent = '共 ' + spec.items.length + ' 张';
    const chev = el('span', 'gal-cover-chev');
    chev.innerHTML = iconHtml('chevron-down', 12);
    badge.append(label, chev);
    button.append(cover, badge);
    const grid = el('div', 'gal-cover-grid');
    grid.hidden = true;
    for (const item of spec.items) grid.appendChild(createImage(item));
    wrap.append(button, grid);
    root.appendChild(wrap);
}

export function mountGallery(shadow: ShadowRoot, spec: GallerySpec, opts: GalleryMountOptions = {}): void {
    const root = el('div', 'gal');
    shadow.appendChild(root);
    const resolve = () => { opts.resolveImages?.(shadow); };
    if (spec.mode === 'carousel') mountCarousel(root, spec);
    else if (spec.mode === 'hero') mountHero(root, spec);
    else if (spec.mode === 'strip') mountStrip(root, spec);
    else if (spec.mode === 'grid') mountGrid(root, spec, resolve);
    else if (spec.mode === 'justified') mountJustified(root, spec, resolve);
    else if (spec.mode === 'compare') mountCompare(root, spec);
    else mountCover(root, spec);
    resolve();
}
