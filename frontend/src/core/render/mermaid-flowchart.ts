// @ts-check
// mermaid-flowchart.ts：给内置 Mermaid 的流程图分配层次与分支色，在原布局上收拢分叉线。
// 只处理净化后的图元，保留作者的形状、样式和文本。预览、AI 卡片与另存共用同一份 SVG。

import {applyMermaidDots, mermaidScopedRules, type MermaidDiagramColors} from './mermaid-theme.ts';

type Edge = {from: number; to: number};
type Plan = {edges: Edge[]; start: number; ends: number[]; arms: number[][]};
type Box = {x: number; y: number; width: number; height: number};

// flowchart-v2 的边 id 是 L_源_目标_序号。节点名本身可含下划线，只接受唯一的切分。
// 不解析 Mermaid 源码，也不把用户命名拼到 CSS 选择器里。
function readEdge(id: string, lookup: Map<string, number>): Edge | undefined {
    const pair = id.match(/^L_(.+)_\d+$/)?.[1];
    if (!pair || pair.length > 512) return;
    let edge: Edge | undefined;
    for (let i = pair.indexOf('_'); i !== -1; i = pair.indexOf('_', i + 1)) {
        const from = lookup.get(pair.slice(0, i));
        const to = lookup.get(pair.slice(i + 1));
        if (from == null || to == null) continue;
        if (edge) return;
        edge = {from, to};
    }
    return edge;
}

// 小图限一次分叉、2–3 条独立路径，允许共用前缀和一次完整汇合。环、断图和嵌套分支走单色。
export function planMermaidFlow(nodeIds: string[], edgeIds: string[]): Plan {
    const plain: Plan = {edges: [], start: -1, ends: [], arms: []};
    const ids = nodeIds.map(id => id.match(/^flowchart-(.+)-\d+$/)?.[1]);
    const lookup = new Map(ids.map((id, index) => [id || '', index]));
    if (lookup.has('') || lookup.size !== ids.length || !edgeIds.length) return plain;
    const edges: Edge[] = [];
    const next = ids.map((): number[] => []);
    const degree = ids.map(() => 0);
    for (const id of edgeIds) {
        const edge = readEdge(id, lookup);
        if (!edge) return plain;
        edges.push(edge);
        next[edge.from].push(edge.to);
        degree[edge.to]++;
    }
    const indices = ids.map((_, i) => i);
    const starts = indices.filter(i => degree[i] === 0);
    const ends = indices.filter(i => !next[i].length);
    const start = starts.length === 1 ? starts[0] : -1;
    const reading: Plan = {edges, start, ends, arms: []};
    if (ids.length > 12 || start < 0 || !ends.length) return reading;
    const forks = indices.filter(i => next[i].length > 1);
    const joins = indices.filter(i => degree[i] > 1);
    if (forks.length !== 1 || joins.length > 1) return reading;
    const heads = next[forks[0]];
    if (heads.length > 3 || (joins.length && degree[joins[0]] !== heads.length)) return reading;

    // 从唯一入口做拓扑遍历。到不了的独立环、回边、直达汇合点的空分支都不能着色。
    const queue = [start];
    const remaining = degree.slice();
    for (const i of queue) {
        for (const j of next[i]) if (--remaining[j] === 0) queue.push(j);
    }
    if (queue.length !== ids.length || heads.includes(joins[0])) return reading;
    const arms = heads.map(head => {
        const arm = [head];
        let tail = head;
        while (next[tail].length && next[tail][0] !== joins[0]) {
            tail = next[tail][0];
            arm.push(tail);
        }
        return arm;
    });
    return {...reading, arms};
}

// 只重画同一层、留有净空的矩形间连线。归一成纵向坐标后再转回，兼容 TD/BT/LR/RL。
// 末端预留 Mermaid 内置 pointEnd 的半个箭头（4px）。
export function mermaidForkPaths(center: Box, outer: Box[], join: boolean): string[] {
    if (outer.length < 2) return [];
    const horizontal = outer.every(b => Math.abs(b.x - outer[0].x) < 1);
    if (!horizontal && !outer.every(b => Math.abs(b.y - outer[0].y) < 1)) return [];
    const project = (b: Box) => horizontal ? {x: b.y, y: b.x, h: b.width / 2} : {x: b.x, y: b.y, h: b.height / 2};
    const point = (x: number, y: number) => horizontal ? y + ',' + x : x + ',' + y;
    const core = project(center);
    const targets = outer.map(project);
    const dir = Math.sign(targets[0].y - core.y);
    const stem = core.y + dir * (core.h + (join ? 4 : 0));
    const tip = (b: typeof core) => b.y - dir * (b.h + (join ? 0 : 4));
    const gap = Math.min(...targets.map(b => dir * (tip(b) - stem)));
    if (!(gap >= 18)) return [];
    const mid = stem + dir * gap * .46;
    return targets.map(b => {
        const dx = b.x - core.x;
        const radius = Math.min(11, gap * .38, Math.abs(dx) / 2);
        const offset = Math.sign(dx) * radius;
        const a = point(core.x, stem);
        const z = point(b.x, tip(b));
        if (Math.abs(dx) < 1) return join ? 'M' + z + 'L' + a : 'M' + a + 'L' + z;
        const corner = point(b.x, mid);
        const bend = point(b.x - offset, mid);
        const end = point(b.x, mid + dir * radius);
        const base = point(core.x, mid);
        return join ? `M${z}L${end}Q${corner} ${bend}L${base}L${a}` : `M${a}L${base}L${bend}Q${corner} ${end}L${z}`;
    });
}

function rectBox(node: SVGGElement): Box | undefined {
    const shape = node.querySelector(':scope > rect.basic.label-container');
    const xy = node.getAttribute('transform')?.match(/^translate\(([-.\d]+),\s*([-.\d]+)\)$/);
    if (!shape || !xy || shape.hasAttribute('transform')) return;
    const width = Number(shape.getAttribute('width'));
    const height = Number(shape.getAttribute('height'));
    const x = Number(xy[1]), y = Number(xy[2]);
    if (!(width > 0 && height > 0) || ![x, y, width, height].every(Number.isFinite)) return;
    return {x, y, width, height};
}

function routeFork(plan: Plan, nodes: SVGGElement[], paths: SVGPathElement[], join: boolean) {
    const tips = plan.arms.map(arm => join ? arm[arm.length - 1] : arm[0]);
    const indices = tips.map(tip => plan.edges.findIndex(e => (join ? e.from : e.to) === tip));
    if (indices.includes(-1)) return;
    const shared = indices.map(i => join ? plan.edges[i].to : plan.edges[i].from);
    if (!shared.every(n => n === shared[0])) return;
    const center = rectBox(nodes[shared[0]]);
    const outer = tips.map(tip => rectBox(nodes[tip])).filter((b): b is Box => !!b);
    if (!center || outer.length !== tips.length) return;
    const lines = mermaidForkPaths(center, outer, join);
    lines.forEach((d, i) => paths[indices[i]].setAttribute('d', d));
}

// :has 只跟踪图内生成的序号。小图沿分支高亮，大图聚焦相邻节点；样式预算不足时只保留静态层次。
function focusRules(plan: Plan, nodes: SVGGElement[], paths: SVGPathElement[]) {
    if (!plan.edges.length || nodes.length > 64) return '';
    const groups = plan.arms.length ? plan.arms : nodes.map((_, i) => [i]);
    let rules = '';
    groups.forEach((group, i) => {
        const hot = 'dl-hot-' + i, near = 'dl-near-' + i;
        for (const n of group) nodes[n].classList.add(hot, near, 'dl-track');
        plan.edges.forEach(({from, to}, k) => {
            if (!group.includes(from) && !group.includes(to)) return;
            paths[k].classList.add(near, 'dl-track');
            if (plan.arms.length) paths[k].classList.add(hot);
            else {
                nodes[from].classList.add(near);
                nodes[to].classList.add(near);
            }
        });
        rules += `&:has(.${hot}:hover) .dl-track:not(.${near}){opacity:.55}`;
    });
    return rules;
}

export function decorateMermaidFlow(svg: SVGSVGElement, palette: MermaidDiagramColors) {
    const nodes = [...svg.querySelectorAll<SVGGElement>('.nodes > g.node')];
    if (!nodes.length) return;
    const paths = [...svg.querySelectorAll<SVGPathElement>('.edgePaths > path.flowchart-link')];
    const directed = !svg.querySelector('.cluster') && paths.every(p =>
        !p.hasAttribute('marker-start') && p.getAttribute('marker-end')?.endsWith('-pointEnd)'));
    const plan = planMermaidFlow(nodes.map(n => n.id), directed ? paths.map(p => p.id) : []);
    const compare = plan.arms.length > 0;
    svg.dataset.flowStyle = compare ? 'branches' : 'reading';
    if (compare) applyMermaidDots(svg, palette.dots);
    const tones = new Map<number, typeof palette.root>();
    const shared = compare ? palette.root : palette.arms[0];
    if (plan.start >= 0) tones.set(plan.start, shared);
    for (const end of plan.ends) tones.set(end, shared);
    plan.arms.forEach((arm, i) => {
        tones.set(arm[0], palette.arms[i]);
        tones.set(arm[arm.length - 1], palette.arms[i]);
    });
    nodes.forEach((node, i) => {
        const shape = node.querySelector<SVGElement>(':scope > .label-container');
        // classDef / style 会写入形状或标签的内联样式。保留整套作者配色，避免只换了底色。
        if (!shape || shape.style.length || node.querySelector(':scope > .label[style]:not([style=""])') ||
            [...node.classList].some(c => c !== 'node' && c !== 'default')) return;
        if (shape.matches('rect.basic:not([rx]):not([ry])')) shape.setAttribute('rx', compare ? '11' : '9');
        const tone = tones.get(i);
        shape.style.fill = tone?.fill ?? (compare ? palette.background : palette.plain);
        shape.style.stroke = tone?.stroke ?? palette.border;
        if (compare) shape.style.filter = 'drop-shadow(0 1px 1.5px rgb(0 0 0 / 5%))';
        if (!tone) return;
        for (const label of node.querySelectorAll<SVGElement | HTMLElement>('.label .nodeLabel, .label text')) {
            label.style.color = tone.text;
            label.style.fill = tone.text;
            label.style.fontWeight = compare || i === plan.start ? '600' : '500';
        }
    });
    // 不移动有标签、虚线或作者自定义样式的边；复杂图完全沿用原生布线。
    if (compare && !svg.querySelector('.edgeLabels')?.textContent?.trim() &&
        paths.every(p => p.classList.contains('edge-pattern-solid') && p.classList.contains('edge-thickness-normal') && !p.style.length)) {
        routeFork(plan, nodes, paths, false);
        routeFork(plan, nodes, paths, true);
    }
    const rules = '& .flowchart-link.edge-thickness-normal{stroke-width:1.5px;stroke-linejoin:round}' +
        '& .node .label foreignObject{overflow:visible}' +
        '& .node .label p{color:inherit;font-weight:inherit}';
    mermaidScopedRules(svg, rules, focusRules(plan, nodes, paths));
}
