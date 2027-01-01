// @ts-check
// mermaid-models.ts：架构图、块图、C4、需求与数据包。只改默认图元的材质和层级，
// 保留模型中的边界、字段位宽、接口标记以及作者显式指定的样式。
import {mermaidScopedRules, type MermaidDiagramColors as Colors} from './mermaid-theme.ts';

function architecture(svg: SVGSVGElement, colors: Colors) {
    for (const [i, node] of svg.querySelectorAll<SVGGElement>('.architecture-service').entries()) {
        const tone = colors.arms[i % colors.arms.length];
        // 只处理内置蓝底线框图标。外部图标有自己的颜色含义。
        for (const icon of node.querySelectorAll('svg')) {
            const base = icon.querySelector('rect');
            if (!base || !['#087ebf', 'rgb(8, 126, 191)'].includes(base.style.fill)) continue;
            const blue = base.style.fill;
            for (const shape of icon.querySelectorAll<SVGElement>('rect, path, circle, ellipse, line, polygon, polyline')) {
                if (shape.style.fill === blue) {
                    shape.style.fill = tone.fill;
                    if (shape.localName === 'rect') shape.setAttribute('rx', '14');
                } else if (['#fff', 'rgb(255, 255, 255)'].includes(shape.style.fill)) shape.style.fill = tone.text;
                if (['#fff', 'rgb(255, 255, 255)'].includes(shape.style.stroke)) shape.style.stroke = tone.text;
            }
        }
    }
    mermaidScopedRules(svg,
        `& .node-bkg{stroke:${colors.border};stroke-width:1.5;stroke-dasharray:6 4;rx:14px;ry:14px}` +
        `& .edge{stroke:${colors.line};stroke-width:2;stroke-linejoin:round}` +
        `& .architecture-service text,& .architecture-groups text{fill:${colors.text}}` +
        '& .text-inner-tspan{font-weight:500}',
        `& .architecture-service:hover text{fill:${colors.arms[0].text}}& .edge:hover{stroke:${colors.arms[0].text}}`);
}

function block(svg: SVGSVGElement, colors: Colors) {
    const rows = new Map<number, number>();
    for (const node of svg.querySelectorAll<SVGGElement>('.block .node.default')) {
        const box = node.querySelector<SVGRectElement>(':scope > rect.basic');
        if (!box || box.style.length || node.querySelector('.label[style]:not([style=""])') ||
            [...node.classList].some(k => !['node', 'default', 'flowchart-label'].includes(k))) continue;
        const y = node.transform.baseVal.numberOfItems ? node.transform.baseVal.getItem(0).matrix.f : 0;
        if (!rows.has(y)) rows.set(y, rows.size);
        const tone = colors.arms[rows.get(y)! % colors.arms.length];
        if (!box.rx.baseVal.value) {
            box.setAttribute('rx', '8');
            box.setAttribute('ry', '8');
        }
        box.style.stroke = tone.stroke;
        box.style.fill = tone.fill;
        for (const label of node.querySelectorAll<HTMLElement | SVGElement>('.nodeLabel, .label text')) {
            label.style.color = label.style.fill = tone.text;
        }
        node.classList.add('dl-block');
    }
    mermaidScopedRules(svg, '& .dl-block p{color:inherit}& .dl-block foreignObject{overflow:visible}' +
        '& .flowchart-link.edge-thickness-normal{stroke-width:1.5}', '& .dl-block:hover rect.basic{stroke-width:2}');
}

function c4(svg: SVGSVGElement, colors: Colors, source: string) {
    if (/^[ \t]*Update(?:Element|Rel|Container)Style\s*\(/im.test(source)) return;
    const title = svg.querySelector<SVGTextElement>(':scope > text');
    if (title) {
        const view = svg.viewBox.baseVal;
        title.setAttribute('x', String(view.x + view.width / 2));
        title.style.textAnchor = 'middle';
        title.style.fontWeight = '600';
        title.style.fontSize = '20px';
    }
    for (const node of svg.querySelectorAll<SVGGElement>('g.person-man')) {
        const kind = node.querySelector('text')?.textContent || '';
        const tone = /person/i.test(kind) ? colors.root : /_db|_queue/i.test(kind) ? colors.arms[2] :
            /container|component/i.test(kind) ? colors.arms[1] : colors.arms[0];
        const avatar = node.querySelector('image');
        if (/person/i.test(kind) && avatar && avatar.width.baseVal.value === 48) {
            const profile = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'path');
            profile.setAttribute('transform', 'translate(' + avatar.x.baseVal.value + ',' + avatar.y.baseVal.value + ')');
            profile.setAttribute('d', 'M24 4a9 9 0 1 0 0 18a9 9 0 1 0 0 -18M7 42Q7 27 24 27Q41 27 41 42Z');
            profile.style.fill = tone.text;
            avatar.replaceWith(profile);
        }
        // 数据库与队列都由主体和一条不填色的弧线组成。人物头像没有 stroke 属性。
        for (const box of node.querySelectorAll<SVGElement>('rect, ellipse, polygon, path[stroke]')) {
            if (box.getAttribute('fill') !== 'none') box.style.fill = tone.fill;
            box.style.stroke = tone.stroke;
            box.style.strokeWidth = '1.3';
            if (box.localName === 'rect') {
                box.setAttribute('rx', '12');
                box.setAttribute('ry', '12');
            }
        }
        for (const label of node.querySelectorAll('text')) {
            if (label.hasAttribute('textLength') && label.hasAttribute('font-style')) {
                label.setAttribute('x', String(Number(label.getAttribute('x')) + Number(label.getAttribute('textLength')) / 2));
                label.removeAttribute('textLength');
                label.style.textAnchor = 'middle';
                label.style.fontStyle = 'normal';
            }
            label.style.fill = label.style.fontWeight === 'bold' || label.hasAttribute('font-style') ? tone.text : colors.text;
        }
    }
    mermaidScopedRules(svg, `& text{fill:${colors.text}}` +
        `& :is(line,path):is([marker-end],[marker-start]){stroke:${colors.line};stroke-width:1.5}` +
        `& rect[stroke-dasharray]{stroke:${colors.line};rx:12px;ry:12px}` +
        `& :is(line,path[marker-end],path[marker-start]) + text{stroke:${colors.background};paint-order:stroke;stroke-width:4px}`,
        '& .person-man:hover :is(rect,path[stroke]){stroke-width:2!important}');
}

function requirement(svg: SVGSVGElement, colors: Colors) {
    for (const box of svg.querySelectorAll<SVGRectElement>('rect.reqBox')) {
        const group = box.parentElement, title = group?.querySelector<SVGTextElement>('.reqTitle');
        const line = group?.querySelector<SVGLineElement>('.req-title-line');
        if (!group || !title || !line || box.style.length) continue;
        const tone = /element/i.test(title.firstElementChild?.textContent || '') ? colors.root : colors.arms[0];
        const header = box.cloneNode(false) as SVGRectElement;
        header.removeAttribute('id');
        header.setAttribute('height', String(line.y1.baseVal.value));
        header.style.fill = tone.fill;
        header.style.stroke = tone.stroke;
        box.after(header);
        title.style.fill = tone.text;
        for (const span of group.querySelectorAll('tspan')) {
            const risk = span.textContent?.match(/^Risk:\s*(High|Medium|Low)/i)?.[1].toLowerCase();
            if (!risk) continue;
            span.style.fill = (risk === 'high' ? colors.critical : risk === 'medium' ? colors.arms[2] : colors.arms[1]).text;
            span.style.fontWeight = '600';
        }
    }
    mermaidScopedRules(svg,
        `& .reqBox{fill:${colors.background};stroke:${colors.border};rx:10px;ry:10px}` +
        `& .req-title-line{stroke:${colors.border}}& .reqTitle{font-weight:600}` +
        `& .reqLabelBox{fill:${colors.plain};rx:5px;ry:5px}& .relationshipLine{stroke:${colors.line};stroke-width:1.5}`,
        '& g:hover .reqBox{stroke-width:2}');
}

function packet(svg: SVGSVGElement, colors: Colors) {
    const labels = svg.querySelectorAll<SVGTextElement>('.packetLabel');
    const fields = new Map<string, number>();
    for (const [i, box] of svg.querySelectorAll<SVGRectElement>('rect.packetBlock').entries()) {
        const label = labels[i], key = label?.textContent || String(i);
        if (!fields.has(key)) fields.set(key, fields.size);
        const ink = colors.arms[fields.get(key)! % colors.arms.length];
        box.style.fill = ink.fill;
        box.style.stroke = ink.stroke;
        if (label) label.style.fill = ink.text;
    }
    mermaidScopedRules(svg, '& .packetBlock{rx:6px;ry:6px}' +
        `& .packetByte.start,& .packetByte.end,& .packetTitle{fill:${colors.text}}` +
        '& .packetLabel{font-size:13px;font-weight:600;pointer-events:none}',
        '& .packetBlock:hover{stroke-width:2}');
}

export const mermaidModelStyles = {architecture, block, c4, requirement, packet};
