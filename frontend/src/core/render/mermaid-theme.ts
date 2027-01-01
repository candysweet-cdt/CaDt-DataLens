// @ts-check
// mermaid-theme.ts：从当前主题派生静态图的色板，统一图级配置让位、显示尺寸和样式作用域。
// 不读渲染时的全局主题，保证排队期间切换主题也能得到与缓存键匹配的 SVG。

import {VISUAL_BUDGET} from './visual-spec.ts';

type Theme = {background: string; textColor: string; primaryColor: string; lineColor: string; darkMode: boolean; critBkgColor: string};

// 只看图级配置，避免正文里的 “theme:” 触发退让。节点级 style/classDef 留给图元逐个判断。
export function mermaidAppearanceOverride(code: string) {
    const header = code.match(/^\s*---\s*\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
    const directives = code.match(/%%\{[\s\S]*?\}%%/g) || [];
    return [header, ...directives].some(part => /\b(?:theme|themeCSS|themeVariables|look|curve)['"]?\s*:/i.test(part));
}

// 与图表主题共用同一组色槽。合成具体色值，使脱离宿主的 SVG 也保留原配色。
function mix(base: string, tint: string, fraction: number) {
    const expand = (hex: string) => hex.length === 4 ? hex.replace(/[\da-f]/gi, c => c + c) : hex;
    const a = expand(base), b = expand(tint);
    return '#' + [1, 3, 5].map(i => {
        const x = parseInt(a.slice(i, i + 2), 16), y = parseInt(b.slice(i, i + 2), 16);
        return Math.round(x + (y - x) * fraction).toString(16).padStart(2, '0');
    }).join('');
}

export function mermaidDiagramColors(theme: Theme, series: string[]) {
    const {background, textColor, primaryColor, lineColor, darkMode} = theme;
    const tint = (accent: string, textWeight = darkMode ? .78 : .68) => {
        return {
            fill: mix(background, accent, darkMode ? .15 : .09),
            stroke: mix(background, accent, darkMode ? .51 : .48),
            line: mix(background, accent, darkMode ? .68 : .62),
            text: mix(textColor, accent, textWeight),
        };
    };
    const tone = (index: number) => tint(series[index % series.length]);
    return {
        background, text: textColor,
        plain: mix(background, primaryColor, .5),
        border: mix(background, lineColor, darkMode ? .55 : .39),
        line: mix(lineColor, textColor, .22),
        dots: mix(background, lineColor, darkMode ? .24 : .20),
        root: tone(2),
        critical: tint(theme.critBkgColor, darkMode ? .64 : .68),
        // 留出第三个系列色给中心主题和公共节点。多分支按同一顺序轮换。
        arms: [0, 1, 3, 4, 5, 6, 7].map(tone),
    };
}

export type MermaidDiagramColors = ReturnType<typeof mermaidDiagramColors>;

export function applyMermaidDots(svg: SVGSVGElement, color: string) {
    svg.style.backgroundImage = `radial-gradient(${color} .9px, transparent 1px)`;
    svg.style.backgroundSize = '19px 19px';
    svg.style.backgroundPosition = 'center';
}

// Mermaid 的 width="100%" 让独立图片回退到 300×150 内。保留实际尺寸，窄栏由 CSS 等比缩小。
export function prepareMermaidSvg(svg: SVGSVGElement) {
    const {width, height} = svg.viewBox.baseVal;
    if (svg.getAttribute('width') !== '100%' || !(width > 0 && height > 0)) return;
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.style.maxWidth = '100%';
    svg.style.height = 'auto';
}

// Markdown 的多张图共用一个文档，样式须按图 id 隔离。AI 卡片抽取 CSS 有长度上限，先保静态效果。
export function mermaidScopedRules(svg: SVGSVGElement, rules: string, hover = '') {
    const style = svg.querySelector('style');
    if (!style || !/^mmd-[a-z0-9]+$/.test(svg.id)) return;
    const scoped = (css: string) => css.replaceAll('&', '#' + svg.id);
    const base = (style.textContent || '') + scoped(rules);
    const focus = hover ? '@media (hover:hover){' + scoped(hover) + '}' : '';
    if (base.length <= VISUAL_BUDGET.maxCssChars) {
        style.textContent = base + (base.length + focus.length <= VISUAL_BUDGET.maxCssChars ? focus : '');
    }
}
