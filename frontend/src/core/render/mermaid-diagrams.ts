// @ts-check
// mermaid-diagrams.ts：按时序图、类图、状态图、ER 图和思维导图的 SVG 结构应用共用主题。
// 不重新布局或修改源码。只增强能识别的图元，保留原始文字、关系和特殊形状。

import {applyMermaidDots, mermaidScopedRules, type MermaidDiagramColors} from './mermaid-theme.ts';

type Colors = MermaidDiagramColors;
type Tone = Colors['root'];

function paint(shape: SVGElement, tone: Tone, radius = 0) {
    shape.style.fill = tone.fill;
    shape.style.stroke = tone.stroke;
    if (radius && shape.localName === 'rect') {
        shape.setAttribute('rx', String(radius));
        shape.setAttribute('ry', String(radius));
    }
}

// Mermaid 按反向绘制参与者，同一个人的上下两个图元以 name 对应，取生命线的横坐标决定色序。
function sequenceActors(svg: SVGSVGElement, colors: Colors) {
    const lines = [...svg.querySelectorAll<SVGLineElement>('line.actor-line[name]')];
    lines.sort((a, b) => a.x1.baseVal.value - b.x1.baseVal.value);
    const tones = new Map<string, Tone>();
    const order = [colors.arms[0], colors.arms[1], colors.root, colors.arms[2], colors.arms[3]];
    lines.forEach((line, i) => tones.set(line.getAttribute('name')!, lines.length <= order.length ? order[i] : order[0]));
    for (const actor of svg.querySelectorAll<SVGElement>('rect.actor, g.actor-man')) {
        const tone = tones.get(actor.getAttribute('name') || '') || order[0];
        const group = actor.localName === 'rect' ? actor.parentElement : actor;
        if (!group) continue;
        if (actor.localName === 'rect') paint(actor, tone, 11);
        for (const head of group.querySelectorAll<SVGElement>('circle')) paint(head, tone);
        for (const limb of group.querySelectorAll<SVGElement>('line:not(.actor-line)')) limb.style.stroke = tone.line;
        // 卡片抽取 style 时，Mermaid 的 text.actor 子选择器可能丢失。文字显式去描边。
        for (const label of group.querySelectorAll<SVGElement>('text.actor, text.actor tspan')) {
            label.style.fill = tone.text;
            label.style.stroke = 'none';
            label.style.fontWeight = '600';
        }
    }
}

// 时序图和 ER 图的 marker 默认使用固定 id。避免同一 Markdown 中的箭头、序号和基数引用到别的图。
function scopedMarkers(svg: SVGSVGElement, known: RegExp, paintMarker: (marker: SVGMarkerElement, name: string) => void) {
    const names = new Map<string, string>();
    for (const marker of svg.querySelectorAll<SVGMarkerElement>('marker[id]')) {
        const name = marker.id;
        if (!known.test(name)) continue;
        marker.id = svg.id + '-' + name;
        names.set('url(#' + name + ')', 'url(#' + marker.id + ')');
        paintMarker(marker, name);
    }
    for (const edge of svg.querySelectorAll('[marker-start], [marker-end]')) {
        for (const key of ['marker-start', 'marker-end']) {
            const value = names.get(edge.getAttribute(key) || '');
            if (value) edge.setAttribute(key, value);
        }
    }
}

export function decorateMermaidSequence(svg: SVGSVGElement, colors: Colors) {
    sequenceActors(svg, colors);
    scopedMarkers(svg, /^(arrowhead|crosshead|filled-head|sequencenumber)$/, (marker, name) => {
        const ink = name === 'sequencenumber' ? colors.arms[0].text : colors.line;
        for (const mark of marker.querySelectorAll<SVGElement>('path, circle')) {
            mark.style.fill = name === 'crosshead' ? 'none' : ink;
            mark.style.stroke = name === 'sequencenumber' ? 'none' : ink;
        }
    });
    const blue = colors.arms[0], note = colors.arms[2];
    for (const rect of svg.querySelectorAll<SVGElement>('rect.note')) paint(rect, note, 8);
    for (const rect of svg.querySelectorAll<SVGElement>('rect[class^="activation"]')) paint(rect, blue, 4);
    mermaidScopedRules(svg,
        `& .actor-line{stroke:${colors.border};stroke-width:1.25;stroke-dasharray:4 5}` +
        `& :is(.messageLine0,.messageLine1){stroke:${colors.line};stroke-width:1.5;stroke-linejoin:round}` +
        `& .sequenceNumber{fill:${colors.background};font-weight:600}` +
        `& .loopLine{stroke:${colors.border};stroke-width:1.2;stroke-dasharray:4 3}` +
        `& .labelBox{fill:${colors.root.fill};stroke:${colors.root.stroke}}` +
        `& :is(.labelText,.loopText,.loopText tspan){fill:${colors.root.text}}` +
        `& :is(.noteText,.noteText tspan){fill:${note.text}}`,
        `& .messageText:hover,& .messageText:has(+ :is(.messageLine0,.messageLine1):hover){fill:${blue.text}}` +
        `& .messageText:hover + :is(.messageLine0,.messageLine1){stroke:${blue.text}}`);
}

// 仅接受引擎生成的四角矩形路径。离屏净化后的节点没有布局，getBBox() 读不到可靠尺寸。
// 按第一条分隔线的位置绘制标题色块，兼容带 «interface» 等多行标题和无成员的类。
export function mermaidClassFrame(path: string, divider: string) {
    const parts = path.trim().split(/\s*L\s*/);
    if (parts.length !== 4 || !parts[0].startsWith('M')) return;
    const corners = parts.map(p => p.replace(/^M/, '').trim().split(/[\s,]+/).map(Number));
    if (corners.some(p => p.length !== 2 || !p.every(Number.isFinite))) return;
    const [[x, y], [right, y2], [x3, bottom], [x4, y4]] = corners;
    if (x !== x4 || y !== y2 || right !== x3 || bottom !== y4 || x >= right || y >= bottom) return;
    const bar = divider.match(/^M\s*[-.\d]+[\s,]+([-.\d]+)/);
    const cut = divider ? Number(bar?.[1]) : bottom;
    return cardFrame(x, y, right, bottom, cut);
}

function cardFrame(x: number, y: number, right: number, bottom: number, cut: number) {
    if (!(cut > y && cut <= bottom && right > x)) return;
    const r = Math.min(10, (right - x) / 2, (bottom - y) / 2, cut - y);
    const top = `M${x},${y + r}Q${x},${y} ${x + r},${y}H${right - r}Q${right},${y} ${right},${y + r}`;
    const body = top + `V${bottom - r}Q${right},${bottom} ${right - r},${bottom}H${x + r}Q${x},${bottom} ${x},${bottom - r}Z`;
    return {body, header: cut === bottom ? body : top + `V${cut}H${x}Z`};
}

function classCard(node: SVGGElement, colors: Colors) {
    const [body, header] = node.querySelectorAll<SVGPathElement>(':scope > .label-container > path');
    if (!body || !header || body.style.length || header.style.length ||
        [...node.classList].some(c => c !== 'node' && c !== 'default')) return;
    const divider = node.querySelector('.divider path')?.getAttribute('d') || '';
    const frame = mermaidClassFrame(body.getAttribute('d') || '', divider);
    if (!frame) return;
    const tone = node.querySelector('.annotation-group')?.textContent?.trim() ? colors.root : colors.arms[0];
    body.setAttribute('d', frame.body);
    body.style.fill = colors.background;
    body.style.stroke = colors.border;
    header.setAttribute('d', frame.header);
    paint(header, tone);
    for (const line of node.querySelectorAll<SVGElement>('.divider path')) {
        line.style.stroke = colors.border;
        line.style.fill = 'none';
    }
    for (const label of node.querySelectorAll<SVGElement | HTMLElement>(':is(.label-group,.annotation-group) :is(.nodeLabel,text)')) {
        label.style.fill = tone.text;
        label.style.color = tone.text;
    }
    node.classList.add('dl-class-card');
}

export function decorateMermaidClass(svg: SVGSVGElement, colors: Colors) {
    for (const node of svg.querySelectorAll<SVGGElement>('.nodes > g.node.default')) classCard(node, colors);
    // 关系的虚实线、空心/实心标记与端点基数由 UML 语义决定，调线宽时锁住箭头原尺寸。
    for (const marker of svg.querySelectorAll('marker.class')) marker.setAttribute('markerUnits', 'userSpaceOnUse');
    mermaidScopedRules(svg,
        `& .relation.edge-thickness-normal{stroke:${colors.line};stroke-width:1.4}` +
        `& .edgeLabel .label :is(.labelBkg,span){background:${colors.plain};border-radius:4px}` +
        '& .edgeTerminals foreignObject{overflow:visible}' +
        '& .dl-class-card .label-group .label{font-weight:600}' +
        '& .dl-class-card .label p{color:inherit}' +
        '& .cluster rect{rx:12px;ry:12px}',
        // 悬停只覆盖上面为默认类写入的行内描边，作者自定义的类没有 dl-class-card 标记。
        `& .dl-class-card:hover .label-container path{stroke:${colors.arms[0].line}!important}`);
}

// ER 的表名与字段共用一个大矩形。沿首行字段上缘画标题，行间保留分隔线，不改列宽和字段顺序。
function entityCard(box: SVGRectElement, colors: Colors) {
    const group = box.parentElement;
    if (!group || box.style.length) return;
    const cells = group.querySelectorAll<SVGRectElement>('rect.attributeBoxOdd, rect.attributeBoxEven');
    const width = box.width.baseVal.value, height = box.height.baseVal.value;
    const frame = cardFrame(0, 0, width, height, cells[0]?.y.baseVal.value ?? height);
    if (!frame) return;
    const blue = colors.arms[0];
    paint(box, blue, 10);
    group.classList.add('dl-entity');
    if (cells.length) {
        box.style.fill = colors.background;
        box.style.stroke = colors.border;
        const header = box.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'path');
        header.setAttribute('d', frame.header);
        paint(header, blue);
        box.after(header);
        const rows = new Set<number>();
        for (const cell of cells) {
            rows.add(cell.y.baseVal.value);
            cell.style.fill = 'none';
            cell.style.stroke = 'none';
        }
        const lines = header.cloneNode(false) as SVGPathElement;
        lines.setAttribute('d', [...rows].slice(1).map(y => `M0,${y}H${width}`).join(' '));
        lines.style.fill = 'none';
        lines.style.stroke = colors.border;
        header.after(lines);
    }
    for (const label of group.querySelectorAll<SVGTextElement>('text.entityLabel')) {
        const field = label.id.match(/-attr-\d+-(\w+)$/)?.[1];
        const key = field === 'key';
        const tone = key ? (label.textContent?.includes('PK') ? colors.root : colors.arms[1]) : blue;
        label.style.fill = key || !field ? tone.text : colors.text;
        if (key || !field) label.style.fontWeight = '600';
    }
}

export function decorateMermaidEr(svg: SVGSVGElement, colors: Colors) {
    for (const box of svg.querySelectorAll<SVGRectElement>('rect.entityBox')) entityCard(box, colors);
    const cardinality = /^(MD_PARENT|ONLY_ONE|ZERO_OR_ONE|ONE_OR_MORE|ZERO_OR_MORE)_(START|END)$/;
    scopedMarkers(svg, cardinality, (marker, name) => {
        marker.setAttribute('markerUnits', 'userSpaceOnUse');
        for (const part of marker.querySelectorAll<SVGElement>('path,circle')) {
            part.style.stroke = colors.line;
            part.style.strokeWidth = '1.4';
            part.style.fill = part.localName === 'circle' ? colors.background : name.startsWith('MD_PARENT') ? colors.line : 'none';
        }
    });
    for (const edge of svg.querySelectorAll<SVGPathElement>('path.relationshipLine')) {
        edge.style.stroke = colors.line;
        edge.style.strokeWidth = '1.4';
    }
    for (const box of svg.querySelectorAll<SVGRectElement>('rect.relationshipLabelBox')) {
        if (!box.width.baseVal.value) continue;
        box.x.baseVal.value -= 6;
        box.y.baseVal.value -= 3;
        box.width.baseVal.value += 12;
        box.height.baseVal.value += 6;
        box.setAttribute('rx', '6');
    }
    mermaidScopedRules(svg,
        `& .relationshipLabelBox{fill:${colors.plain};opacity:1}` +
        `& .relationshipLabel,& .entityTitleText{fill:${colors.text}}`,
        `& .dl-entity:hover .entityBox{stroke:${colors.arms[0].line}!important}` +
        `& .relationshipLine:hover{stroke:${colors.arms[0].text}!important}`);
}

// 内置状态图的选择、分叉、注释和终态分别由填充路径、轮廓路径组成。保留引擎绘制的形状及双圈。
function stateNode(node: SVGGElement, colors: Colors) {
    if ([...node.classList].some(c => !['node', 'default', 'statediagram-state', 'statediagram-note'].includes(c))) return;
    const box = node.querySelector<SVGRectElement>('rect.label-container, rect.title-state');
    const paths = [...node.querySelectorAll<SVGPathElement>(':scope > g > path')];
    if (box?.style.length || paths.some(p => p.style.length)) return;
    const end = /_end-\d+$/.test(node.id);
    const fork = !node.classList.contains('statediagram-note') && paths[0]?.getAttribute('d')?.includes('L');
    const tone = box ? colors.arms[0] : end ? colors.arms[1] : fork ? colors.root : colors.arms[2];
    if (box) paint(box, tone, 11);
    if (paths.length === 2) {
        paths[0].style.fill = end ? colors.background : fork ? tone.text : tone.fill;
        paths[1].style.stroke = end || fork ? tone.text : tone.line;
        if (end) {
            for (const p of node.querySelectorAll<SVGPathElement>(':scope > g > g > path')) {
                if (p.getAttribute('fill') !== 'none') p.style.fill = tone.text;
                if (p.getAttribute('stroke') !== 'none') p.style.stroke = tone.text;
            }
        }
    }
    if (!box && !paths.length) return;
    node.classList.add('dl-state');
    for (const label of node.querySelectorAll<SVGElement | HTMLElement>('.nodeLabel, .label text')) {
        label.style.color = tone.text;
        label.style.fill = tone.text;
    }
}

export function decorateMermaidState(svg: SVGSVGElement, colors: Colors) {
    for (const node of svg.querySelectorAll<SVGGElement>('.nodes > g.node')) stateNode(node, colors);
    mermaidScopedRules(svg,
        `& .node circle.state-start{fill:${colors.root.text};stroke:${colors.root.line};stroke-width:1.5}` +
        `& .transition{stroke:${colors.line};stroke-width:1.5;stroke-linecap:round}` +
        `& marker path{fill:${colors.line}}` +
        `& .statediagram-cluster rect.outer{fill:${colors.root.fill};stroke:${colors.root.stroke};rx:11px;ry:11px}` +
        `& .statediagram-cluster rect.inner{stroke:${colors.border};rx:8px;ry:8px}` +
        `& .cluster-label .nodeLabel{color:${colors.root.text};font-weight:600}` +
        '& .dl-state rect.basic,& .dl-state rect.title-state{rx:10px;ry:10px}' +
        '& .dl-state .nodeLabel p{color:inherit;font-weight:500}' +
        '& .dl-state foreignObject,& .edgeLabel foreignObject{overflow:visible}' +
        `& .edgeLabel .labelBkg,& .edgeLabel span,& .edgeLabel p{background:${colors.plain};color:${colors.text};border-radius:5px}` +
        `& .edgeLabel p{box-shadow:0 0 0 3px ${colors.plain}}`,
        `& .transition:hover{stroke:${colors.arms[0].text}}` +
        '& .dl-state:hover rect.label-container{stroke-width:2}');
}

// 默认思维导图节点是上方圆角的路径和底部横线。横线已给出宽高，不用重新测量中文。
function mindmapShape(node: SVGGElement) {
    const shape = node.querySelector<SVGElement>('.node-bkg, :scope > g > polygon');
    if (!shape || shape.style.length) return;
    if (shape.classList.contains('node-no-border')) {
        const line = shape.parentElement?.querySelector<SVGLineElement>('line');
        if (!line) return;
        const w = line.x2.baseVal.value, h = line.y2.baseVal.value;
        if (!(w > 0 && h > 0)) return;
        const rect = node.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.id = shape.id;
        rect.setAttribute('class', 'node-bkg');
        rect.setAttribute('width', String(w));
        rect.setAttribute('height', String(h));
        rect.setAttribute('rx', '10');
        shape.replaceWith(rect);
        line.remove();
        return rect;
    }
    if (shape.matches('rect.node-rect:not([rx])')) shape.setAttribute('rx', '6');
    return shape;
}

function mindmapTone(element: SVGElement, colors: Colors) {
    const section = element.getAttribute('class')?.match(/\bsection-(?:edge-)?(\d+)\b/)?.[1];
    return section ? colors.arms[Number(section) % colors.arms.length] : colors.root;
}

export function decorateMermaidMindmap(svg: SVGSVGElement, colors: Colors) {
    const nodes = svg.querySelectorAll<SVGGElement>('.mindmap-nodes > .mindmap-node');
    if (!nodes.length) return;
    applyMermaidDots(svg, colors.dots);
    const edges = svg.querySelectorAll<SVGPathElement>('.mindmap-edges > path.edge');
    let heads = 0;
    for (const edge of edges) {
        const first = edge.classList.contains('edge-depth-0');
        if (first) heads++;
        const tone = mindmapTone(edge, colors);
        edge.style.stroke = first ? tone.line : tone.stroke;
        edge.style.strokeWidth = first ? '2.8' : '1.8';
        edge.style.strokeLinecap = 'round';
    }
    // 内置布局按层输出，根后紧跟所有一级节点。同一分支用相同色相，深层文字使用正文色。
    nodes.forEach((node, i) => {
        if (node.classList.contains('disabled')) return;
        const shape = mindmapShape(node);
        if (!shape) return;
        const root = node.classList.contains('section-root');
        const tone = mindmapTone(node, colors);
        const key = root || i <= heads;
        paint(shape, tone);
        if (!key) shape.style.fill = colors.background;
        shape.style.strokeWidth = root ? '1.6' : '1.2';
        for (const text of node.querySelectorAll('text')) text.style.fill = key ? tone.text : colors.text;
        if (key) {
            for (const span of node.querySelectorAll('tspan[font-weight="normal"]')) span.setAttribute('font-weight', '600');
        }
    });
    // 按分支编号聚焦，避免复用同一色槽的分支一起高亮。内置 Mermaid 超过 11 个分支后会复用编号。
    const hover = heads > 11 ? '' : Array.from({length: heads}, (_, i) => {
        const branch = `.section-${i},.section-edge-${i}`;
        return `&:has(:is(${branch}):hover) :is(.mindmap-node,.edge):not(.section-root,${branch}){opacity:.5}`;
    }).join('');
    mermaidScopedRules(svg, '', hover);
}
