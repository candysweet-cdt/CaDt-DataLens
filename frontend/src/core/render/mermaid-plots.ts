// @ts-check
// mermaid-plots.ts：柱线、象限与桑基图的排版。保留引擎算出的坐标、流量与轴范围。
// 数值标注仅在数据和渲染图元能逐项对账时显示，不从像素位置反推数值。
import {mermaidScopedRules, type MermaidDiagramColors as Colors} from './mermaid-theme.ts';

export function mermaidPlotSeries(code: string) {
    return [...code.matchAll(/^[ \t]*(bar|line)[ \t]*\[([^\]\n]*)\]/gim)].map(m => {
        const values = m[2].split(',').map(s => s.trim());
        return {type: m[1].toLowerCase(), values: values.every(v => v && Number.isFinite(Number(v))) ? values : []};
    });
}

function plotLabel(group: Element, x: number, y: number, value: string, colors: Colors) {
    const t = group.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', String(x));
    t.setAttribute('y', String(y));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('class', 'dl-value');
    t.style.fill = colors.text;
    t.textContent = value;
    group.append(t);
}

function plotGrid(svg: SVGSVGElement, plot: SVGGElement, colors: Colors) {
    const grid = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'path');
    const width = svg.viewBox.baseVal.width;
    const lines: string[] = [];
    for (const tick of svg.querySelectorAll<SVGPathElement>('.left-axis .ticks path')) {
        const m = tick.getAttribute('d')?.match(/^M\s*([\d.]+),([\d.]+)/);
        if (m) lines.push('M' + m[1] + ',' + m[2] + 'H' + (width - 4));
    }
    if (!lines.length) return;
    grid.setAttribute('d', lines.join(' '));
    grid.setAttribute('stroke-dasharray', '3 5');
    grid.style.stroke = colors.border;
    grid.style.fill = 'none';
    plot.before(grid);
}

function xyChart(svg: SVGSVGElement, colors: Colors, code: string) {
    const plot = svg.querySelector<SVGGElement>('g.plot');
    if (!plot) return;
    const series = mermaidPlotSeries(code);
    const horizontal = /xychart-beta\s+horizontal/i.test(code);
    if (!horizontal) plotGrid(svg, plot, colors);
    const groups = [...plot.children];
    groups.forEach((group, i) => {
        const data = series[i];
        const bars = [...group.querySelectorAll('rect')];
        const annotate = !horizontal && data && series.length === groups.length && data.values.length <= 12;
        for (const [j, rect] of bars.entries()) {
            const w = rect.width.baseVal.value, h = rect.height.baseVal.value;
            rect.setAttribute('rx', String(Math.min(7, w / 3, h / 3)));
            if (groups.length > 1) rect.style.fillOpacity = '.65';
            if (!annotate || data.type !== 'bar' || bars.length !== data.values.length || w < 26) continue;
            const top = rect.y.baseVal.value;
            const y = Number(data.values[j]) < 0 ? top + h + 16 : top - 7;
            if (y > 44 && y < svg.viewBox.baseVal.height - 25) {
                plotLabel(group, rect.x.baseVal.value + w / 2, y, data.values[j], colors);
            }
        }
        const path = group.querySelector('path');
        if (!path || data?.type !== 'line') return;
        const d = path.getAttribute('d') || '';
        const points = [...d.matchAll(/[ML]\s*(-?[\d.]+),(-?[\d.]+)/g)];
        if (points.length !== data.values.length || points.length > 80 || /[CQ]/i.test(d)) return;
        points.forEach((p, j) => {
            const dot = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'circle');
            dot.setAttribute('cx', p[1]);
            dot.setAttribute('cy', p[2]);
            dot.setAttribute('r', '4');
            dot.style.fill = colors.background;
            dot.style.stroke = path.getAttribute('stroke') || colors.arms[0].text;
            dot.style.strokeWidth = '2.5';
            group.append(dot);
            if (annotate && groups.length === 1 && Number(p[2]) > 54) {
                plotLabel(group, Number(p[1]), Number(p[2]) - 11, data.values[j], colors);
            }
        });
    });
    mermaidScopedRules(svg,
        '& .background{fill:transparent}& .chart-title text{font-weight:600}' +
        '& .plot path{stroke-width:3;stroke-linecap:round;stroke-linejoin:round}' +
        '& :is(.left-axis,.bottom-axis) path{stroke-width:1}' +
        `& .dl-value{font-size:14px;font-weight:600;paint-order:stroke;stroke:${colors.background};stroke-width:3px}`,
        '& .plot rect:hover{fill-opacity:1!important}& .plot circle:hover{r:6px}');
}

function quadrant(svg: SVGSVGElement, colors: Colors) {
    const tones = [colors.arms[0], colors.root, colors.arms[2], colors.arms[1]];
    const panels = [...svg.querySelectorAll<SVGRectElement>('.quadrant rect')];
    panels.forEach((rect, i) => {
        const tone = tones[i % tones.length];
        rect.style.fill = tone.fill;
        const label = rect.parentElement?.querySelector('text');
        if (label) label.style.fill = tone.text;
    });
    const dots = [...svg.querySelectorAll<SVGCircleElement>('.data-point circle')];
    if (dots.length <= 100 && panels.length === 4) placePointLabels(panels, dots);
    for (const dot of dots) {
        const x = dot.cx.baseVal.value, y = dot.cy.baseVal.value;
        const index = panels.findIndex(p => x >= p.x.baseVal.value && x <= p.x.baseVal.value + p.width.baseVal.value &&
            y >= p.y.baseVal.value && y <= p.y.baseVal.value + p.height.baseVal.value);
        // 引擎的默认点色可能含 NaN。显式 classDef / 行内点色保留。
        if (!dot.hasAttribute('class') && !dot.style.fill && /NaN|^hsl/i.test(dot.getAttribute('fill') || '')) {
            dot.style.fill = tones[index]?.text || colors.text;
            dot.style.stroke = colors.background;
            dot.style.strokeWidth = '1.5';
        }
    }
    for (const line of svg.querySelectorAll<SVGLineElement>('.border line')) {
        line.style.stroke = colors.border;
        line.style.strokeWidth = '1';
    }
    mermaidScopedRules(svg, '& .title text,& .quadrant text{font-weight:600}& .data-point text{font-size:13px}',
        '& .data-point:hover text{font-weight:700}& .data-point:hover circle{r:7px}');
}

// 仅移动文字。依次试点下方、上方和两侧，避开象限名、其他点和先放好的标签。
function placePointLabels(panels: SVGRectElement[], dots: SVGCircleElement[]) {
    const left = Math.min(...panels.map(p => p.x.baseVal.value));
    const right = Math.max(...panels.map(p => p.x.baseVal.value + p.width.baseVal.value));
    const top = Math.min(...panels.map(p => p.y.baseVal.value));
    const bottom = Math.max(...panels.map(p => p.y.baseVal.value + p.height.baseVal.value));
    const occupied = dots.map(dot => ({x: dot.cx.baseVal.value, y: dot.cy.baseVal.value, w: 6, h: 6}));
    const half = (text: string, size: number) => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? .5 : .32) * size, 2);
    for (const panel of panels) {
        const title = panel.parentElement?.querySelector('text');
        if (!title?.textContent || !title.transform.baseVal.numberOfItems) continue;
        const {e, f} = title.transform.baseVal.getItem(0).matrix;
        occupied.push({x: e, y: f + 8, w: half(title.textContent, 16), h: 10});
    }
    for (const dot of dots) {
        const label = dot.parentElement?.querySelector('text');
        if (!label?.textContent) continue;
        const x = dot.cx.baseVal.value, y = dot.cy.baseVal.value, w = half(label.textContent, 13);
        for (const [cx, cy] of [[x,y+16],[x,y-16],[x+w+10,y],[x-w-10,y]]) {
            if (cx - w < left || cx + w > right || cy - 8 < top || cy + 8 > bottom) continue;
            if (occupied.some(b => Math.abs(b.x - cx) < w + b.w && Math.abs(b.y - cy) < 8 + b.h)) continue;
            occupied.push({x: cx, y: cy, w, h: 8});
            label.setAttribute('transform', 'translate(' + cx + ',' + (cy - 6.5) + ')');
            break;
        }
    }
}

function sankey(svg: SVGSVGElement, colors: Colors) {
    const palette = new Map<string, string>();
    const labels = svg.querySelectorAll<SVGTextElement>('.node-labels text');
    const groups = [...svg.querySelectorAll<SVGGElement>('.nodes .node')];
    const links = [...svg.querySelectorAll<SVGGElement>('.links .link')];
    let hover = '';
    groups.forEach((node, i) => {
        const rect = node.querySelector('rect');
        if (!rect) return;
        const color = rect.getAttribute('fill') || '';
        const tone = colors.arms[i % colors.arms.length];
        palette.set(color, tone.line);
        rect.style.fill = tone.text;
        rect.setAttribute('rx', '3');
        if (groups.length > 32) return;
        const key = 'dl-flow-' + i;
        node.classList.add(key);
        labels[i]?.classList.add(key);
        for (const link of links) {
            if ([...link.querySelectorAll('stop')].some(stop => stop.getAttribute('stop-color') === color)) link.classList.add(key);
        }
        hover += `&:has(:is(.node,text).${key}:hover) .link:not(.${key}){opacity:.16}`;
    });
    for (const link of links) {
        link.style.mixBlendMode = 'normal';
        for (const stop of link.querySelectorAll('stop')) {
            stop.setAttribute('stop-color', palette.get(stop.getAttribute('stop-color') || '') || colors.line);
        }
    }
    const names = svg.querySelector('.node-labels');
    if (names) svg.append(names);
    mermaidScopedRules(svg, '& .links{stroke-opacity:.62}' +
        `& .node-labels text{fill:${colors.text};font-weight:500;stroke:${colors.background};stroke-width:4;paint-order:stroke;stroke-linejoin:round}`,
        hover + '& .link:hover{stroke-opacity:1}');
}

export const mermaidPlotStyles = {xychart: xyChart, quadrantChart: quadrant, sankey};
