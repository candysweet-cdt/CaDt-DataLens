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
    const accent = hex('accent');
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
        fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif',
        themeVariables: {
            darkMode,
            background,
            textColor: text,
            primaryColor: node,
            primaryTextColor: text,
            primaryBorderColor: line,
            secondaryColor: highlight,
            secondaryTextColor: text,
            secondaryBorderColor: accent,
            tertiaryColor: group,
            tertiaryTextColor: text,
            tertiaryBorderColor: line,
            lineColor: line,
            defaultLinkColor: line,
            edgeLabelBackground: background,
            noteBkgColor: highlight,
            noteTextColor: text,
            noteBorderColor: accent,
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
            // —— gantt：任务条默认是浅灰蓝（#8a90b0），在深色卡片上几乎与背景同色。
            // 用 diagram-node / diagram-highlight 两个主题面，任务文字走正文色。
            sectionBkgColor: group,
            altSectionBkgColor: node,
            sectionBkgColor2: group,
            taskBkgColor: node,
            taskBorderColor: line,
            taskTextColor: text,
            taskTextOutsideColor: text,
            taskTextLightColor: text,
            taskTextDarkColor: text,
            activeTaskBkgColor: highlight,
            activeTaskBorderColor: accent,
            doneTaskBkgColor: group,
            doneTaskBorderColor: line,
            critBkgColor: hex('red'),
            critBorderColor: hex('red'),
            todayLineColor: accent,
            gridColor: line,
            // —— xychart-beta：默认画布铺白底（themeVariables.background 不作用于它），
            // 深色卡片上整块刺眼。xychart 的底色由 plotColorPalette 与坐标轴色决定，
            // 这里补 axis 相关色，并把 plotColorPalette 保持为系列色。
            xyChart: {
                plotColorPalette: series.join(','),
                backgroundColor: background,
                titleColor: text,
                xAxisLabelColor: text,
                xAxisTitleColor: text,
                xAxisTickColor: line,
                xAxisLineColor: line,
                yAxisLabelColor: text,
                yAxisTitleColor: text,
                yAxisTickColor: line,
                yAxisLineColor: line,
            },
            // —— mindmap：节点文字默认用「深色字」，压在浅色块上看不清。
            // mindmap 的节点底色来自 cScaleN（系列色），文字应走系列色上的字色。
            mindmapTextColor: onSeries,
        },
    };
}

// patchMermaidSvg 修补 mermaid 产物里「themeVariables 管不到」的硬编码颜色。
// 两类实测翻车（深色主题）：
// - gantt：日期刻度文字是内联 fill="#000"，在深色卡片上完全看不见；
// - mindmap：节点文字走 .section-N text{fill:#eee}（mermaid 默认浅灰字），
//   压在系列色块上偏亮/偏暗，统一换成系列色上的字色。
// 只改这两类明确的位置，其余颜色仍由 themeVariables 负责。
export function patchMermaidSvg(svg: string, colors: ReturnType<typeof resolveChartColors>): string {
    const text = colors.colors.text;
    const onSeries = colors.colors.chartOnSeries;
    let out = svg;
    // gantt 的日期刻度：<text ... fill="#000"> 落在 .grid .tick 里
    out = out.replace(/(<text[^>]*\bfill=")#000(?:000)?("[^>]*>)/gi, '$1' + text + '$2');
    // mindmap 的节点文字：.section-N text{fill:#161c25}（CSS 规则前有 #mmd-xxx 的 id 前缀）
    out = out.replace(/(\.section-{1,2}\d+\s+text\{fill:)#[0-9a-f]{3,8}/gi, '$1' + onSeries);
    return out;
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
        // patch 放在 sanitize 之后：sanitize 会把 #eee 之类的默认色替换成主题变量值
        // （mindmap 的 .section-N text 实测从 #eee 变成 #161c25），必须在最终产物上改。
        const patched = patchMermaidSvg(clean, resolveChartColors());
        if (cacheResult) cache.set(cacheKey, patched);
        return patched;
    });
    // Mermaid 的配置是全局的，初始化和渲染须一起排队。单图失败由调用方处理，后续图继续渲染。
    renderQueue = task.then(() => undefined, () => undefined);
    return task;
}
