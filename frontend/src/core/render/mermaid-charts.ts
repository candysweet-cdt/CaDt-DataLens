// @ts-check
// mermaid-charts.ts：甘特图和饼图的静态 SVG 排版。只调整引擎生成的图元和标签，
// 保留甘特任务的起止位置、里程碑旋转、饼图扇区角度及图例中的原始数值。

import {mermaidScopedRules, type MermaidDiagramColors} from './mermaid-theme.ts';

type Colors = MermaidDiagramColors;

// 净化后 SVG 尚未挂载。优先取 Mermaid 测得的宽度，缺失时按字号保守估计。
function textWidth(text: SVGTextElement, size: number) {
    const measured = text.getAttribute('class')?.match(/\bwidth-([\d.]+)/)?.[1];
    if (Number(measured) > 0) return Number(measured);
    let width = 0;
    for (const c of (text.textContent || '').trim()) width += c.charCodeAt(0) > 255 ? 1 : .62;
    return width * size;
}

export function mermaidGanttLabel(x: number, width: number, length: number, milestone: boolean, canvas: number) {
    if (!milestone && width >= length + 14) return {x: x + width / 2, anchor: 'middle'};
    // 里程碑是绕中心旋转的正方形。引擎把末尾的文字锚点放在菱形右边，向左书写时会盖住它。
    const gap = milestone ? 10 : 7;
    const right = x + width + gap;
    if (right + length + 12 <= canvas || x < length + gap) return {x: right, anchor: 'start'};
    return {x: x - gap, anchor: 'end'};
}

function ganttTasks(svg: SVGSVGElement, colors: Colors) {
    const labels = new Map([...svg.querySelectorAll<SVGTextElement>('text[id]')].map(t => [t.id, t]));
    const [active, done] = colors.arms;
    for (const bar of svg.querySelectorAll<SVGRectElement>('rect.task')) {
        const classes = bar.getAttribute('class') || '';
        const milestone = bar.classList.contains('milestone');
        const critical = /crit\d+/i.test(classes);
        const tone = /done/i.test(classes) ? done : /active/i.test(classes) ? active :
            critical ? colors.critical : milestone ? colors.root : null;
        bar.setAttribute('rx', milestone ? '4' : '7');
        bar.setAttribute('ry', milestone ? '4' : '7');
        bar.style.fill = tone?.fill || colors.plain;
        bar.style.stroke = critical ? colors.critical.line : tone?.line || colors.border;
        bar.style.strokeWidth = critical ? '1.8' : '1.3';
        const text = labels.get(bar.id + '-text');
        if (!text) continue;
        const label = mermaidGanttLabel(bar.x.baseVal.value, bar.width.baseVal.value,
            textWidth(text, Number(text.getAttribute('font-size')) || 14), milestone, svg.viewBox.baseVal.width);
        text.setAttribute('x', String(label.x));
        text.style.textAnchor = label.anchor;
        // 引擎对完成、进行中等状态写了 !important，需同步覆盖对应文字色。
        text.style.setProperty('fill', tone?.text || colors.text, 'important');
        text.style.fontWeight = '500';
    }
}

function ganttAxis(grid: SVGGElement, colors: Colors) {
    let end = -Infinity;
    for (const tick of grid.querySelectorAll<SVGGElement>('.tick')) {
        const text = tick.querySelector('text');
        if (!text) continue;
        text.setAttribute('fill', colors.text);
        text.setAttribute('font-size', '12');
        // 长日期挤在一起时仅稀疏刻度文字，保留网格、时间范围及任务位置。
        const pos = tick.transform.baseVal;
        if (pos.numberOfItems !== 1) continue;
        const x = pos.getItem(0).matrix.e;
        const half = textWidth(text, 12) / 2;
        if (x - half < end) text.style.visibility = 'hidden';
        else end = x + half + 6;
    }
}

export function decorateMermaidGantt(svg: SVGSVGElement, colors: Colors) {
    for (const grid of svg.querySelectorAll<SVGGElement>('g.grid')) ganttAxis(grid, colors);
    ganttTasks(svg, colors);
    mermaidScopedRules(svg,
        `& .grid .tick{opacity:1;stroke:${colors.border}}` +
        `& .grid .tick line{stroke:${colors.border};stroke-width:1;stroke-dasharray:3 4}` +
        `& .grid .tick text,& .sectionTitle,& .titleText{fill:${colors.text};stroke:none}` +
        '& .sectionTitle,& .titleText{font-weight:600}' +
        `& .section{fill:${colors.plain};opacity:.35}` +
        '& :is(.section1,.section3){opacity:0}' +
        '& .taskText{pointer-events:none}' +
        '& .milestoneText{font-style:normal}' +
        '& line.today{stroke-dasharray:5 3;stroke-width:1.5}',
        '& rect.task:hover{stroke-width:2.4!important}');
}

// 扇区放不下百分比时整列移到图例。避免取整到 0% 的小项互相遮挡，保留零值项。
export function mermaidPieLayout(percentages: string[], radius: number) {
    const small = percentages.some(label => parseFloat(label) < 6);
    const step = Math.max(24, Math.min(34, 2 * radius / percentages.length));
    return {small, step, extra: small ? 68 : 0};
}

function pieCenter(circle: SVGCircleElement, radius: number, colors: Colors) {
    const title = circle.parentElement?.querySelector<SVGTextElement>('text.pieTitleText');
    // 复用外边圈，移至扇区上方。长标题沿用图顶位置，不缩小字号或截断。
    if (!title) return;
    const hole = radius * .51;
    circle.setAttribute('r', String(hole));
    circle.style.fill = colors.background;
    circle.style.stroke = 'none';
    title.before(circle);
    if (textWidth(title, 20) < 2 * hole - 18) title.setAttribute('y', '6');
}

export function decorateMermaidPie(svg: SVGSVGElement, colors: Colors) {
    const circle = svg.querySelector<SVGCircleElement>('circle.pieOuterCircle');
    const slices = [...svg.querySelectorAll<SVGPathElement>('path.pieCircle')];
    const labels = [...svg.querySelectorAll<SVGTextElement>('text.slice')];
    const legends = [...svg.querySelectorAll<SVGGElement>('g.legend')];
    if (!circle || !slices.length || slices.length !== labels.length || labels.length !== legends.length) return;
    const radius = circle.r.baseVal.value;
    if (!(radius > 0) || legends.some(g => g.transform.baseVal.numberOfItems !== 1)) return;
    const {small, step, extra} = mermaidPieLayout(labels.map(t => t.textContent || ''), radius);
    const box = svg.viewBox.baseVal;
    // 作者通过 textPosition 将标签向内移动时，中心需留给原始标签。
    if (labels.every(t => {
        if (t.transform.baseVal.numberOfItems !== 1) return false;
        const {e, f} = t.transform.baseVal.getItem(0).matrix;
        return Math.hypot(e, f) > radius * .65;
    })) pieCenter(circle, radius, colors);
    if (extra) {
        box.width += extra;
        svg.setAttribute('width', String(box.width));
    }
    const height = step * legends.length + 28;
    if (height > box.height) {
        box.y -= (height - box.height) / 2;
        box.height = height;
        svg.setAttribute('height', String(height));
    }
    let hover = '';
    legends.forEach((legend, i) => {
        const x = legend.transform.baseVal.getItem(0).matrix.e;
        const y = (i - (legends.length - 1) / 2) * step - 9;
        legend.setAttribute('transform', `translate(${x},${y})`);
        const label = labels[i], slice = slices[i];
        const key = 'dl-slice-' + i;
        for (const part of [legend, label, slice]) part.classList.add('dl-slice', key);
        if (small) {
            // Mermaid 以整百分比显示。只有实际存在圆弧的小份额才显示为 <1%，真正零值仍为 0%。
            if (label.textContent === '0%' && slice.getAttribute('d')?.includes('A')) label.textContent = '<1%';
            label.removeAttribute('transform');
            label.setAttribute('x', String(box.width - radius - 40 - x - 16));
            label.setAttribute('y', '14');
            label.style.textAnchor = 'end';
            label.style.fill = colors.text;
            legend.append(label);
        }
        if (legends.length <= 18) hover += `&:has(.${key}:hover) .dl-slice:not(.${key}){opacity:.5}`;
    });
    mermaidScopedRules(svg,
        `& .pieCircle{stroke:${colors.background};stroke-width:${small ? 1 : 3};stroke-linejoin:round}` +
        `& .pieTitleText{font-size:20px;font-weight:600;fill:${colors.text}}` +
        '& .slice{font-weight:600;font-variant-numeric:tabular-nums}' +
        '& .legend rect{rx:5px;ry:5px;width:15px;height:15px;y:2px}' +
        `& .legend text{font-size:16px;fill:${colors.text}}`, hover);
}
