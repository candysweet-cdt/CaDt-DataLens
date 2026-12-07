// @ts-check
// mermaid-render.ts：AI 可视化卡片和 Markdown 预览共用的 Mermaid 渲染。
// 按需加载引擎，按当前界面配色生成静态 SVG，经 strict 模式和 DOMPurify 净化。

import DOMPurify from 'dompurify';
import {newId} from '../id.ts';
import {resolveChartColors, svgSanitizeConfig} from './visual-spec.ts';
import {createLruCache} from './render-cache.ts';

const cache = createLruCache(30);
let renderQueue = Promise.resolve();

// mermaid 全局（/vendor/mermaid 懒加载脚本注入 window；d.ts 无此全局，本地收窄）。
type MermaidNS = { initialize: (config: Record<string, unknown>) => void; render: (id: string, code: string) => Promise<{ svg: string; }>; };
function mermaidGlobal() {
    return (window as Window & {mermaid?: MermaidNS}).mermaid;
}

let loadPromise: Promise<MermaidNS> | null = null;

/**
 * 确保 mermaid 脚本已加载（懒加载，单飞：并发调用共用一个 Promise）。
 * 加载失败会把单飞句柄清空，下次调用可重试。
 * @returns {Promise<MermaidNS>} window.mermaid 实例
 */
function ensureMermaid() {
    const existing = mermaidGlobal();
    if (existing) return Promise.resolve(existing);
    if (loadPromise) return loadPromise;
    loadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/vendor/mermaid/mermaid.min.js';
        script.onload = () => {
            const mermaid = mermaidGlobal();
            if (!mermaid) {
                loadPromise = null;
                reject(new Error('mermaid 库加载失败'));
                return;
            }
            resolve(mermaid);
        };
        script.onerror = () => {
            loadPromise = null;
            reject(new Error('mermaid 库加载失败'));
        };
        document.head.appendChild(script);
    });
    return loadPromise;
}

export function createMermaidConfig({colors, darkMode, series}: ReturnType<typeof resolveChartColors>) {
    // Mermaid 会从主题色推导深浅，要求输入具体的十六进制颜色。
    const fallback = resolveChartColors(null, darkMode).colors;
    const hex = (key: string) => /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(colors[key]) ? colors[key] : fallback[key];
    const background = hex('panel2');
    const text = hex('text');
    const node = hex('diagramNode');
    const group = hex('diagramGroup');
    const highlight = hex('diagramHighlight');
    const line = hex('chartAxis');
    const onSeries = hex('chartOnSeries');
    const seriesSlots: Record<string, string> = {};
    for (let i = 0; i < 12; i++) {
        const color = series[i % series.length];
        seriesSlots['pie' + (i + 1)] = color;
        seriesSlots['cScale' + i] = color;
    }
    return {
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: 'Inter, "Microsoft YaHei UI", sans-serif',
        themeVariables: {
            darkMode,
            background,
            textColor: text,
            primaryColor: node,
            primaryTextColor: text,
            primaryBorderColor: line,
            secondaryColor: highlight,
            secondaryTextColor: text,
            secondaryBorderColor: hex('accent'),
            tertiaryColor: group,
            tertiaryTextColor: text,
            tertiaryBorderColor: line,
            lineColor: line,
            defaultLinkColor: line,
            edgeLabelBackground: background,
            noteBkgColor: highlight,
            noteTextColor: text,
            noteBorderColor: hex('accent'),
            signalColor: line,
            signalTextColor: text,
            pieStrokeColor: background,
            pieStrokeWidth: '1px',
            pieOuterStrokeColor: line,
            pieOuterStrokeWidth: '1px',
            pieOpacity: '1',
            pieSectionTextColor: onSeries,
            pieLegendTextColor: text,
            scaleLabelColor: onSeries,
            archEdgeColor: line,
            archEdgeArrowColor: line,
            archGroupBorderColor: line,
            ...seriesSlots,
            xyChart: {plotColorPalette: series.join(',')},
        },
    };
}

// 预览图内联在同一个文档中，每次生成独立 SVG id。卡片在独立的 Shadow DOM 中，可以复用缓存。
export async function renderMermaidToSvg(code: string, themeId: string, cacheResult = true): Promise<string> {
    const config = createMermaidConfig(resolveChartColors());
    const cacheKey = cacheResult ? themeId + ':' + JSON.stringify(config.themeVariables) + ':' + code : '';
    const cached = cacheResult ? cache.get(cacheKey) : undefined;
    if (cached !== undefined) return cached;
    const task = renderQueue.then(async () => {
        const hit = cacheResult ? cache.get(cacheKey) : undefined;
        if (hit !== undefined) return hit;
        const mermaid = await ensureMermaid();
        mermaid.initialize(config);
        const {svg} = await mermaid.render(newId('mmd-'), code);
        const clean = DOMPurify.sanitize(svg, svgSanitizeConfig()) as unknown as string;
        if (cacheResult) cache.set(cacheKey, clean);
        return clean;
    });
    // Mermaid 的配置是全局的，初始化和渲染须一起排队。单图失败由调用方处理，后续图继续渲染。
    renderQueue = task.then(() => undefined, () => undefined);
    return task;
}
