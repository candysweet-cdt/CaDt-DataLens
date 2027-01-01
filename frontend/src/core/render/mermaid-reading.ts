// @ts-check
// mermaid-reading.ts：时间轴、旅程图和版本分支图。阶段、参与者与分支各自保持稳定色序。
// 连线及评分位置来自原始 SVG，按实际图元增强，缺少标记时保留引擎原图。

import {mermaidScopedRules, type MermaidDiagramColors as Colors} from './mermaid-theme.ts';

function tone(colors: Colors, n: number) {
    return colors.arms[Math.abs(n) % colors.arms.length];
}

function timeline(svg: SVGSVGElement, colors: Colors) {
    const axis = svg.querySelector<SVGLineElement>('.lineWrapper line:not([stroke-dasharray])');
    for (const node of svg.querySelectorAll<SVGGElement>('.timeline-node')) {
        const base = node.querySelector('.node-bkg'), line = node.querySelector('line');
        if (!base || !line) continue;
        const w = line.x2.baseVal.value, h = line.y2.baseVal.value;
        if (!(w > 0 && h > 0)) continue;
        const index = Number(node.getAttribute('class')?.match(/section-(-?\d+)/)?.[1] || 0);
        const ink = tone(colors, index + 1);
        const event = node.parentElement?.classList.contains('eventWrapper');
        const date = node.parentElement?.classList.contains('taskWrapper');
        const rect = node.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('width', String(w));
        rect.setAttribute('height', String(h));
        rect.setAttribute('rx', date ? '25' : '11');
        rect.style.stroke = event ? colors.border : ink.stroke;
        rect.style.fill = event ? colors.background : date ? ink.fill : colors.plain;
        base.replaceWith(rect);
        line.remove();
        for (const text of node.querySelectorAll('text')) {
            text.style.fill = event ? colors.text : ink.text;
            if (!event) text.style.fontWeight = '600';
        }
        if (date) node.classList.add('dl-date');
    }
    for (const line of svg.querySelectorAll<SVGLineElement>('.lineWrapper line')) {
        line.style.stroke = line === axis ? colors.line : colors.border;
        line.style.strokeWidth = line === axis ? '2' : '1.4';
        if (!axis || line === axis) continue;
        const dot = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('cx', String(line.x1.baseVal.value));
        dot.setAttribute('cy', String(axis.y1.baseVal.value));
        dot.setAttribute('r', '6');
        dot.style.fill = colors.background;
        dot.style.stroke = colors.arms[0].text;
        dot.style.strokeWidth = '3';
        svg.append(dot);
    }
    mermaidScopedRules(svg, `& text[font-weight="bold"]{fill:${colors.text};font-size:21px}`,
        '& .timeline-node:hover rect{stroke-width:2.5}');
}

function journey(svg: SVGSVGElement, colors: Colors) {
    for (const rect of svg.querySelectorAll<SVGRectElement>('rect.journey-section, rect.task')) {
        const group = rect.parentElement;
        if (!group) continue;
        const ink = tone(colors, Number(rect.getAttribute('class')?.match(/type-(\d+)/)?.[1] || 0));
        const section = rect.classList.contains('journey-section');
        rect.style.fill = section ? ink.fill : colors.plain;
        rect.style.stroke = section ? ink.stroke : colors.border;
        rect.setAttribute('rx', '10');
        rect.setAttribute('ry', '10');
        for (const label of group.querySelectorAll<SVGElement | HTMLElement>('switch text, switch div')) {
            label.style.background = 'transparent';
            label.style.fill = label.style.color = section ? ink.text : colors.text;
            label.style.fontWeight = section ? '600' : '500';
        }
        const face = group.querySelector<SVGCircleElement>('circle.face');
        if (!face) continue;
        const mouth = group.querySelector('.mouth');
        const mood = mouth?.localName === 'line' ? colors.arms[2] :
            mouth?.getAttribute('d')?.startsWith('M-') ? colors.critical : colors.arms[1];
        face.style.fill = mood.fill;
        face.style.stroke = mood.line;
        for (const part of group.querySelectorAll<SVGElement>('g circle:not([class]), .mouth')) {
            part.style.fill = part.style.stroke = mood.text;
        }
    }
    for (const actor of svg.querySelectorAll<SVGCircleElement>('circle[class^="actor-"]')) {
        actor.style.fill = tone(colors, Number(actor.classList[0].slice(6))).text;
        actor.style.stroke = colors.background;
    }
    mermaidScopedRules(svg,
        `& .task-line{stroke:${colors.border}}& line[marker-end]{stroke:${colors.line};stroke-width:2}` +
        `& text.legend,& text[font-weight="bold"]{fill:${colors.text}}& text[font-weight="bold"]{font-size:21px}`,
        '& g:hover .task-line{stroke-width:2.5}& g:hover rect.task{stroke-width:2}');
}

function gitGraph(svg: SVGSVGElement, colors: Colors) {
    let css = '', hover = '';
    for (let i = 0; i < 8; i++) {
        const ink = tone(colors, i);
        css += `& .branch${i}{stroke:${ink.stroke}}& .arrow${i}{stroke:${ink.line};stroke-width:3.5}` +
            `& .branch-label${i} text,& .branch-label${i} tspan{fill:${ink.text};font-weight:600}` +
            `& .branchLabelBkg.label${i}{fill:${ink.fill};stroke:${ink.stroke};rx:12px;ry:12px}` +
            `& .commit${i}{fill:${ink.text};stroke:${colors.background};stroke-width:2}`;
        hover += `&:has(:is(.branch-label${i},.commit${i}):hover) .arrow:not(.arrow${i}){opacity:.25}`;
    }
    mermaidScopedRules(svg, css +
        `& .commit.commit-merge{fill:${colors.background};stroke-width:0}` +
        `& .commit-label-bkg,& .tag-label-bkg{rx:6px;ry:6px;fill:${colors.plain};opacity:1}` +
        `& .commit-label,& .tag-label{fill:${colors.text}}`, hover);
}

export const mermaidReadingStyles = {timeline, journey, gitGraph};
