// @ts-check
// mermaid-render.ts：AI 可视化卡片和 Markdown 预览共用的 Mermaid 渲染。
// 按需加载引擎，按当前界面配色生成静态 SVG，经 strict 模式和 DOMPurify 净化。

import DOMPurify from 'dompurify';
import {newId} from '../id.ts';
import {resolveChartColors, svgSanitizeConfig} from './visual-spec.ts';
import {createLruCache} from './render-cache.ts';
import {decorateMermaidFlow} from './mermaid-flowchart.ts';
import {decorateMermaidClass, decorateMermaidEr, decorateMermaidMindmap, decorateMermaidSequence, decorateMermaidState} from './mermaid-diagrams.ts';
import {decorateMermaidGantt, decorateMermaidPie} from './mermaid-charts.ts';
import {mermaidAppearanceOverride, mermaidDiagramColors, prepareMermaidSvg, type MermaidDiagramColors} from './mermaid-theme.ts';
import {prepareMermaidInput} from './mermaid-input.ts';
import {mermaidModelStyles} from './mermaid-models.ts';
import {mermaidPlotStyles} from './mermaid-plots.ts';
import {mermaidReadingStyles} from './mermaid-reading.ts';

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

export function createMermaidConfig({colors, darkMode, series}: ReturnType<typeof resolveChartColors>, code = '') {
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
        // 报错由卡片回显源码和行号，避免引擎另在文档末尾挂一张错误图。
        suppressErrorRendering: true,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif',
        // 内置 Dagre 的类图也读 flowchart.rankSpacing。36px 恰好让继承箭头的起始线段退化为零，方向会横转。
        flowchart: {padding: 12, nodeSpacing: 48, rankSpacing: /^[ \t]*classDiagram(?:-v2)?\b/im.test(code) ? 56 : 36, diagramPadding: 18},
        sequence: {width: 124, height: 52, actorMargin: 44, diagramMarginX: 18, diagramMarginY: 16, boxMargin: 12},
        class: {hideEmptyMembersBox: true},
        mindmap: {padding: 14},
        // 甘特图原生取临时容器宽度，缓存和两处预览可能得到不同刻度。固定绘图宽度，显示按栏宽缩放。
        gantt: {useWidth: 760, barHeight: 28, barGap: 10, fontSize: 14, sectionFontSize: 14, leftPadding: 102, rightPadding: 80},
        state: {padding: 13, radius: 11},
        er: {fontSize: 16, minEntityWidth: 148, minEntityHeight: 56, entityPadding: 20},
        block: {padding: 20},
        packet: {bitWidth: 26, rowHeight: 38, paddingY: 9},
        journey: {leftMargin: 130, taskMargin: 32, width: 138, diagramMarginX: 28},
        c4: {diagramMarginX: 26, diagramMarginY: 10, c4ShapeMargin: 36},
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
            // 在引擎测量标签框前调字号，防止提交名被旋转后的色块裁掉。
            commitLabelFontSize: '13px',
            tagLabelFontSize: '12px',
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
            // 原生 mindmap 兜底。增强版按分支和深度单独设置文字色。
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

type Decorator = (svg: SVGSVGElement, colors: MermaidDiagramColors, source: string) => void;
const diagramStyles: Record<string, Decorator> = {
    flowchart: decorateMermaidFlow, sequence: decorateMermaidSequence, class: decorateMermaidClass,
    stateDiagram: decorateMermaidState, er: decorateMermaidEr, gantt: decorateMermaidGantt,
    pie: decorateMermaidPie, mindmap: decorateMermaidMindmap,
    ...mermaidModelStyles, ...mermaidPlotStyles, ...mermaidReadingStyles,
};

// 不同图型会重复使用 arrowhead 等固定 ID。仅重写当前 SVG 内实际存在的引用。
function scopeDefinitions(svg: SVGSVGElement, colors: MermaidDiagramColors) {
    const refs = new Map<string, string>();
    for (const def of svg.querySelectorAll<SVGElement>('marker[id],linearGradient[id]')) {
        if (!/^[\w-]+$/.test(def.id) || def.id.startsWith(svg.id)) continue;
        const prev = def.id;
        def.id = svg.id + '-' + prev;
        refs.set('url(#' + prev + ')', 'url(#' + def.id + ')');
        if (def.localName === 'marker') {
            for (const path of def.querySelectorAll('path')) {
                if (path.getAttribute('fill') !== 'none') path.style.fill = colors.line;
                if (path.hasAttribute('stroke')) path.style.stroke = colors.line;
            }
        }
    }
    if (!refs.size) return;
    for (const edge of svg.querySelectorAll('[marker-start],[marker-end],[stroke^="url("],[fill^="url("]')) {
        for (const key of ['marker-start','marker-end','stroke','fill']) {
            const ref = refs.get(edge.getAttribute(key) || '');
            if (ref) edge.setAttribute(key, ref);
        }
    }
}

// 只按引擎声明的图型分派。样式在净化后的 SVG 上一次完成，AI、Markdown 和离线导出均可直接使用。
function styleDiagram(svg: SVGSVGElement, code: string, config: ReturnType<typeof createMermaidConfig>, series: string[]) {
    svg.style.display = 'block';
    svg.style.marginInline = 'auto';
    const kind = svg.classList.contains('flowchart') ? 'flowchart' : svg.getAttribute('aria-roledescription');
    if (!kind || !Object.hasOwn(diagramStyles, kind)) return false;
    if (kind === 'mindmap' && !svg.querySelector('.mindmap-nodes')) return false;
    if (mermaidAppearanceOverride(code)) return true;
    prepareMermaidSvg(svg);
    const colors = mermaidDiagramColors(config.themeVariables, series);
    diagramStyles[kind](svg, colors, code);
    if (['timeline','journey','requirement','sankey','c4'].includes(kind)) scopeDefinitions(svg, colors);
    return true;
}

// 预览图内联在同一个文档中，每次生成独立 SVG id。卡片在独立的 Shadow DOM 中，可以复用缓存。
export async function renderMermaidToSvg(code: string, themeId: string, cacheResult = true): Promise<string> {
    // 排队期间可能切换主题，渲染、着色和缓存必须来自同一份主题快照。
    const palette = resolveChartColors();
    const config = createMermaidConfig(palette, code);
    const cacheKey = cacheResult ? themeId + ':' + JSON.stringify(config.themeVariables) + ':' + code : '';
    const cached = cacheResult ? cache.get(cacheKey) : undefined;
    if (cached !== undefined) return cached;
    const task = renderQueue.then(async () => {
        const hit = cacheResult ? cache.get(cacheKey) : undefined;
        if (hit !== undefined) return hit;
        const mermaid = await ensureMermaid();
        mermaid.initialize(config);
        const input = prepareMermaidInput(code);
        const {svg} = await mermaid.render(newId('mmd-'), input.code);
        // 字符串输入且未开启 WHOLE_DOCUMENT 时，RETURN_DOM 返回承载净化结果的 body。
        const clean = DOMPurify.sanitize(svg, {...svgSanitizeConfig(), RETURN_DOM: true}) as HTMLElement;
        const root = clean.querySelector('svg');
        if (root && input.names.size) {
            for (const label of root.querySelectorAll('.node-labels text')) {
                label.textContent = (label.textContent || '').replace(/DLNode\d+_\d+/g, id => input.names.get(id) ?? id);
            }
        }
        const styled = root && styleDiagram(root, code, config, palette.series);
        // 旧版图表保留硬编码色值的兜底补丁。
        const patched = styled ? clean.innerHTML : patchMermaidSvg(clean.innerHTML, palette);
        if (cacheResult) cache.set(cacheKey, patched);
        return patched;
    });
    // Mermaid 的配置是全局的，初始化和渲染须一起排队。单图失败由调用方处理，后续图继续渲染。
    renderQueue = task.then(() => undefined, () => undefined);
    return task;
}
