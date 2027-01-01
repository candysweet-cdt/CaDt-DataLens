// wordcloud-render.js：```wordcloud 词云 → 静态 SVG（方案阶段 6）。
// 首选 echarts-wordcloud（16 KiB）SSR——它的排布是 setTimeout 异步过程，必须轮询到产物含
// <text> 再取值（同步取只会得到空场景）；超时或环境缺 canvas 时退 d3-cloud（34 KiB）只算
// 布局、应用自拼 SVG，最后还有不依赖 canvas 的纯函数螺旋布局兜底。
// 三条路都不产生可执行代码、不放宽边界。

import {resolveChartColors} from './visual-spec.ts';
import {createLruCache} from './render-cache.ts';
import {createLogger} from '../logger.ts';

const log = createLogger('wordcloud');

export const WORDCLOUD_LIMITS = {maxWords: 120, minFont: 11, maxFont: 34};

const cache = createLruCache(30);

// ===== 词云规格校验与布局纯函数（validateWordCloudSpec / paletteFor / packWordCloudLayout） =====
// validateWordCloudSpec 校验 ```wordcloud 的 JSON（纯函数，供测试）。
// words 非空 ≤120；text 非空字符串；value 缺省 1、负值按 1 处理。
export function validateWordCloudSpec(text: any) {
    let spec;
    try {
        spec = JSON.parse(String(text || ''));
    } catch (e) {
        return {ok: false, error: 'wordcloud 不是合法 JSON：' + ((e as any)?.message || e)};
    }
    if (!spec || typeof spec !== 'object' || !Array.isArray(spec.words) || !spec.words.length) {
        return {ok: false, error: 'words 必须是非空数组'};
    }
    if (spec.words.length > WORDCLOUD_LIMITS.maxWords) {
        return {ok: false, error: '词超过上限（' + WORDCLOUD_LIMITS.maxWords + '）'};
    }
    const words: any[] = [];
    for (const raw of spec.words) {
        if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string' || !raw.text.trim()) {
            return {ok: false, error: '每个词都要有非空字符串 text'};
        }
        let value = 1;
        if (raw.value != null && Number.isFinite(Number(raw.value))) {
            value = Math.max(1, Number(raw.value));
        }
        words.push({text: raw.text, value});
    }
    return {ok: true, words};
}

// paletteFor 按权重排名给色：权重高靠前（accent 优先），主题注入具体色值。
export function paletteFor(sortedWords: any, colors: any) {
    const palette = [colors.accent, colors.series?.[1] || colors.green, colors.series?.[2] || colors.warn,
        colors.series?.[3] || colors.red, colors.muted];
    return new Map(sortedWords.map((w: any, i: any) => [
        w.text,
        palette[Math.min(palette.length - 1, Math.floor((i / Math.max(1, sortedWords.length)) * palette.length))],
    ]));
}

// estimateTextWidth 粗估单行词宽（px，纯函数）：CJK / 全角按 1em，其余按 0.55em。
// 用于无 canvas 环境下的布局碰撞与 viewBox 边界——宁可略宽，也不要压字或被裁掉。
export function estimateTextWidth(text: any, size: any) {
    let em = 0;
    for (const ch of String(text == null ? '' : text)) {
        em += (ch.codePointAt(0) || 0) > 0x2e7f ? 1 : 0.55;
    }
    return Math.max(1, em) * Math.max(1, size);
}

function rectsOverlap(a: any, b: any) {
    return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

// packWordCloudLayout 不依赖 canvas 的兜底布局（纯函数，供测试）。
// 按传入顺序（权重降序）做阿基米德螺旋放置 + 矩形碰撞检测；螺旋内找不到位置的词
// 堆到已放置区域下方，保证每个词都出现。返回 [{text, size, x, y}]，
// 坐标以画布中心为原点（与 d3-cloud 的 place() 一致）。
export function packWordCloudLayout(words: any, size?: any) {
    const width = (size && size[0]) || 640;
    const height = (size && size[1]) || 360;
    const pad = 3;
    const placed: any[] = [];
    let bottom = -Infinity;
    for (const w of words || []) {
        const boxW = estimateTextWidth(w.text, w.size) + pad * 2;
        const boxH = w.size * 1.15 + pad * 2;
        let hit: any = null;
        const maxR = Math.max(width, height);
        for (let step = 0; step < 4000; step++) {
            const t = step * 0.4;
            const r = 2.6 * t;
            if (r > maxR) break;
            // 词是横排的，横向拉宽以贴合 16:9 画布
            const x = Math.cos(t) * r * 1.6;
            const y = Math.sin(t) * r * 0.9;
            const rect = {x0: x - boxW / 2, y0: y - boxH / 2, x1: x + boxW / 2, y1: y + boxH / 2};
            if (!placed.some((p: any) => rectsOverlap(p.rect, rect))) {
                hit = {x, y, rect};
                break;
            }
        }
        if (!hit) {
            const y = bottom + boxH / 2 + pad;
            hit = {x: 0, y, rect: {x0: -boxW / 2, y0: y - boxH / 2, x1: boxW / 2, y1: y + boxH / 2}};
        }
        placed.push({
            text: w.text, size: w.size, x: Math.round(hit.x), y: Math.round(hit.y),
            rect: {
                x0: Math.round(hit.x) - boxW / 2, y0: Math.round(hit.y) - boxH / 2,
                x1: Math.round(hit.x) + boxW / 2, y1: Math.round(hit.y) + boxH / 2,
            },
        });
        bottom = Math.max(bottom, hit.rect.y1);
    }
    return placed.map((p: any) => ({text: p.text, size: p.size, x: p.x, y: p.y}));
}

// 用平方根压缩极端词频差，避免一个高频词把其余词都压到最小字号。
export function sizedWords(sorted: any) {
    const max = sorted[0] ? sorted[0].value : 1;
    const min = sorted.length > 1 ? sorted[sorted.length - 1].value : max;
    const span = Math.max(1e-9, max - min);
    return sorted.map((w: any) => ({
        text: w.text,
        size: WORDCLOUD_LIMITS.minFont +
            Math.round((min === max ? .72 : Math.sqrt((w.value - min) / span)) *
                (WORDCLOUD_LIMITS.maxFont - WORDCLOUD_LIMITS.minFont)),
    }));
}

// ===== SVG 组装（assembleWordCloudSvg / sizedWords / escapeText） =====
// assembleWordCloudSvg 用给定坐标拼静态 SVG（纯函数，供测试）。
// layout: [{text, size, x, y}]（x/y 为词中心点，rotate 恒 0——横向可读性优先）。
// viewBox 按实际词边界 + 内边距计算，避免 d3-cloud 溢出 640×360 时被裁掉。
export function assembleWordCloudSvg(layout: any, colors: any) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const w of layout) {
        const halfW = Math.max(12, estimateTextWidth(w.text, w.size) / 2);
        minX = Math.min(minX, w.x - halfW); maxX = Math.max(maxX, w.x + halfW);
        minY = Math.min(minY, w.y - w.size); maxY = Math.max(maxY, w.y + w.size);
    }
    const pad = 12;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    const sorted = layout.slice().sort((a: any, b: any) => b.size - a.size);
    const palette = paletteFor(sorted, colors);
    const parts: any[] = [];
    parts.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + Math.round(minX) + ' ' + Math.round(minY) + ' ' +
        Math.round(maxX - minX) + ' ' + Math.round(maxY - minY) +
        '" role="img" aria-label="词云：' + layout.length + ' 个词">');
    parts.push('<title>词云</title>');
    parts.push('<style>text{font-family:"Segoe UI","Microsoft YaHei UI",sans-serif}text:hover{text-decoration:underline}</style>');
    for (const w of layout) {
        const fill = palette.get(w.text) || colors.text;
        parts.push('<text x="' + Math.round(w.x) + '" y="' + Math.round(w.y) +
            '" font-size="' + Math.round(w.size) + '" text-anchor="middle" dominant-baseline="central"' +
            ' font-weight="' + (w.size >= 24 ? 600 : 400) + '" fill="' + fill + '">' + escapeText(w.text) + '</text>');
    }
    parts.push('</svg>');
    return parts.join('');
}

function escapeText(text: any) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// renderWordCloudToSvg：校验 → d3-cloud 布局自拼 SVG（主路径）→ 纯函数兜底。
//
// 为什么不再用 echarts-wordcloud 的 SSR：它的逐词排布依赖 canvas 测量文字宽度，
// 而 SSR 环境（init(null, null, {ssr:true})）没有真实 canvas，排布算法退化成「全堆中心」——
// 实测 3 个词在 60ms 首帧就画完，坐标 (320,180)/(314,152)/(330,206) 全挤在画布中心，
// 且此后 20 帧字节完全不变（不是「还没排开」，是「排不开」）。
// 旧代码等「连续两帧字节相同」就取图，正好拿到这张叠字图。词云的核心价值就是「不叠」，
// 所以主路径改为 d3-cloud（有真实的矩形碰撞检测），它不可用时退纯函数螺旋布局。
export async function renderWordCloudToSvg(code: any, themeId: any) {
    const {ok, words, error} = validateWordCloudSpec(code);
    if (!ok) throw new Error(error);
    const {colors, series} = resolveChartColors();
    const cacheKey = (themeId || '') + ':' + JSON.stringify({colors, series}) + ':' + code;
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;
    const sorted = (words || []).slice().sort((a: any, b: any) => b.value - a.value);
    const layout = await layoutWithD3Cloud(sorted);
    const svg = assembleWordCloudSvg(layout, {...colors, series});
    cache.set(cacheKey, svg);
    return svg;
}

// layoutWithD3Cloud 用 d3-cloud 算 {text, size, x, y} 布局；库不可用或放不全时退纯函数兜底。
// 注意：public/vendor/wordcloud/d3-cloud.js 是新版 CloudLayout（命令式 API：
// canvas/size/random/getSprite/place），没有 v1 的 words()/fontSize()/on('end')/start()；
// 按 v1 调用会直接抛 TypeError。
//
// 加载方式同 three-loader：d3-cloud 是 public/ 下的 ES module，Vite 在 dev 模式下会把
// import('/vendor/wordcloud/…') 当源码模块解析并报错，所以改用 <script type="module">
// 注入 + 全局变量，浏览器原生加载。
const D3CLOUD_URL = '/vendor/wordcloud/d3-cloud.js';
const D3CLOUD_GLOBAL = '__CADT_D3_CLOUD__';
let d3CloudPromise: Promise<any> | null = null;

function ensureD3Cloud(): Promise<any> {
    if (d3CloudPromise) return d3CloudPromise;
    const existing = (window as any)[D3CLOUD_GLOBAL];
    if (existing) return Promise.resolve(existing);
    d3CloudPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.type = 'module';
        script.textContent = 'import * as mod from ' + JSON.stringify(D3CLOUD_URL) + ';' +
            'window[' + JSON.stringify(D3CLOUD_GLOBAL) + '] = mod;';
        document.head.appendChild(script);
        // 轮询全局变量：<script type="module"> 的 onload 在 Vite dev 下不可靠
        // （模块脚本执行时序与 onload 触发顺序不一致，实测 onload 不触发、全局却已就绪）。
        const deadline = Date.now() + 5000;
        const tick = () => {
            const mod = (window as any)[D3CLOUD_GLOBAL];
            if (mod) { resolve(mod); return; }
            if (Date.now() > deadline) { d3CloudPromise = null; reject(new Error('d3-cloud 加载超时')); return; }
            setTimeout(tick, 30);
        };
        tick();
    });
    return d3CloudPromise;
}

async function layoutWithD3Cloud(sorted: any) {
    const words = sizedWords(sorted);
    let CloudLayout: any = null;
    try {
        const mod = await ensureD3Cloud();
        CloudLayout = mod.CloudLayout || mod.default || null;
    } catch (e) {
        CloudLayout = null; // 尽力而为：库加载失败就走纯函数兜底
    }
    if (CloudLayout) {
        try {
            // 固定随机序列：同输入得到同布局，卡片缓存与视觉都稳定
            let seed = 20241113;
            const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
            const layout = new CloudLayout().size([640, 360]).random(random);
            const placed: any[] = [];
            for (const w of words) {
                const sprite = layout.getSprite(w.text, {size: w.size, padding: 4, rotate: 0,
                    font: '"Segoe UI","Microsoft YaHei UI",sans-serif', weight: w.size >= 24 ? 600 : 400});
                const hit = sprite ? layout.place(sprite) : null;
                if (!hit) break;
                // place() 坐标以画布中心为原点，平移到 640×360 画布内
                placed.push({text: w.text, size: w.size, x: Math.round(320 + hit.x), y: Math.round(180 + hit.y)});
            }
            if (placed.length === words.length) return placed;
        } catch (e) {
            // canvas 取不到 2d context 等环境限制：走纯函数兜底
        }
    }
    return packWordCloudLayout(words);
}
