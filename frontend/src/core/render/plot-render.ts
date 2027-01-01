// plot-render.ts：从已编译的算式和数值视口绘制 SVG。图例文字只进 textContent。
// 屏幕读数单独放在最后一层，导出时去掉读数并附上当前曲线与参数。
import type {PlotSpec} from './plot-expression.ts';
import {plotGridTicks, plotSeriesPath, plotValueLabel, type PlotView} from './plot-geometry.ts';
import {resolveChartColors} from './visual-spec.ts';
import {widgetPalette} from './widget-host.ts';

function shape<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, text?: string) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    if (text != null) node.textContent = text;
    return node;
}

function grid(view: PlotView, width: number, height: number) {
    const yTicks = plotGridTicks(view.y, Math.floor((height - 40) / 42));
    const left = Math.min(width / 3, Math.max(...yTicks.map(t => t.label.length * 7 + 10), 34));
    const top = 16, w = width - left - 20, h = height - top - 27;
    const labels = (count: number) => plotGridTicks(view.x, count);
    const longest = Math.max(...labels(6).map(t => t.label.length), 4);
    const xTicks = labels(Math.floor(w / (longest * 7 + 18)));
    return {left, top, w, h, xTicks, yTicks};
}
type Grid = ReturnType<typeof grid>;

function drawGrid(chart: SVGSVGElement, box: Grid, palette: ReturnType<typeof widgetPalette>) {
    const {left, top, w, h, xTicks, yTicks} = box;
    const lines = shape('g', {stroke: palette.mute, 'stroke-width': 1});
    const labels = shape('g', {fill: palette.mute, 'font-size': 11, stroke: 'none'});
    for (const tick of xTicks) {
        const x = left + tick.offset * w;
        lines.append(shape('line', {x1: x, x2: x, y1: top, y2: top + h, opacity: tick.value === 0 ? 0.82 : 0.19}));
        const maxX = left + w + 18 - tick.label.length * 3.5;
        labels.append(shape('text', {x: Math.min(x, maxX), y: top + h + 17, 'text-anchor': 'middle'}, tick.label));
    }
    for (const tick of yTicks) {
        const y = top + (1 - tick.offset) * h;
        lines.append(shape('line', {x1: left, x2: left + w, y1: y, y2: y, opacity: tick.value === 0 ? 0.82 : 0.19}));
        labels.append(shape('text', {x: left - 8, y: y + 4, 'text-anchor': 'end'}, tick.label));
    }
    labels.append(shape('text', {x: left + w + 8, y: top + h - 4, 'font-style': 'italic'}, 'x'),
        shape('text', {x: left + 3, y: 10, 'font-style': 'italic'}, 'y'));
    chart.append(lines, labels);
}

function probeLayer(box: Grid, palette: ReturnType<typeof widgetPalette>, spec: PlotSpec, view: PlotView, colors: string[]) {
    const layer = shape('g', {'pointer-events': 'none'});
    const {left, top, w, h} = box;
    const [lo, hi] = view.y;
    function probe(u?: number) {
        layer.replaceChildren();
        if (u == null || u < 0 || u > 1) return;
        const x = view.x[0] + (view.x[1] - view.x[0]) * u;
        const px = left + w * u;
        const rows = [{label: 'x = ' + plotValueLabel(x, 8), color: palette.ink}];
        layer.append(shape('line', {x1: px, x2: px, y1: top, y2: top + h, stroke: palette.mute, 'stroke-dasharray': '3 3'}));
        spec.curves.forEach((curve, i) => {
            if (!view.shown[i]) return;
            const y = curve.at(x, view.values);
            rows.push({label: 'y = ' + plotValueLabel(y, 8), color: colors[i]});
            if (y < lo || y > hi || !Number.isFinite(y)) return;
            layer.append(shape('circle', {cx: px, cy: top + h * (1 - (y - lo) / (hi - lo)),
                r: 4, fill: colors[i], stroke: palette.bg, 'stroke-width': 1.5}));
        });
        const width = Math.max(...rows.map(r => r.label.length * 7.5 + 20), 92);
        const start = u > 0.5 ? Math.max(0, px - width - 12) : Math.min(px + 12, left + w - width);
        layer.append(shape('rect', {x: start, y: top + 2, width, height: rows.length * 19 + 12,
            rx: 6, fill: palette.bg, 'fill-opacity': 0.96, stroke: palette.mute, 'stroke-opacity': 0.35}));
        rows.forEach(({label, color}, i) => layer.append(shape('text', {
            x: start + 10, y: top + 21 + i * 19, fill: color, 'font-size': 12,
        }, label)));
    }
    return {layer, probe};
}

function snapshotLines(spec: PlotSpec, state: PlotView, colors: string[], ink: string, width: number) {
    const lines: {text: string; fill: string}[] = [];
    const columns = Math.floor((width - 28) / 7.5);
    function wrap(label: string, fill: string) {
        for (let i = 0; i < label.length; i += columns) lines.push({text: label.slice(i, i + columns), fill});
    }
    spec.curves.forEach((curve, i) => { if (state.shown[i]) wrap(curve.label, colors[i]); });
    wrap(spec.sliders.map((p, i) => p.name + ' = ' + plotValueLabel(state.values[i], 10)).join('    '), ink);
    return lines;
}

export function drawPlot(spec: PlotSpec, state: PlotView, width: number, height: number) {
    const palette = widgetPalette();
    const {series} = resolveChartColors();
    const colors = spec.curves.map((_, i) => series[i % series.length]);
    const box = grid(state, width, height);
    const {left, top, w, h} = box;
    const svg = shape('svg', {width, height, viewBox: '0 0 ' + width + ' ' + height, role: 'img',
        'font-family': 'Consolas, monospace', 'font-size': 12});
    svg.append(shape('title', {}, spec.curves.filter((_, i) => state.shown[i]).map(c => c.label).join('，')));
    drawGrid(svg, box, palette);
    const paths = shape('g', {transform: 'translate(' + left + ' ' + top + ')', fill: 'none',
        'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'});
    spec.curves.forEach((curve, i) => {
        if (!state.shown[i]) return;
        const d = plotSeriesPath(curve, state, w, h);
        if (d) paths.append(shape('path', {stroke: colors[i], d}));
    });
    if (!paths.childElementCount) {
        paths.append(shape('text', {x: w / 2, y: h / 2, fill: palette.ink, 'text-anchor': 'middle'}, '当前范围内没有可见曲线'));
    }
    const {layer, probe} = probeLayer(box, palette, spec, state, colors);
    svg.append(paths, layer);
    function snapshot(transparent = false) {
        const copy = svg.cloneNode(true) as SVGSVGElement;
        copy.lastElementChild?.remove();
        const lines = snapshotLines(spec, state, colors, palette.ink, width);
        const total = height + 10 + lines.length * 18;
        copy.setAttribute('height', String(total));
        copy.setAttribute('viewBox', '0 0 ' + width + ' ' + total);
        if (!transparent) copy.prepend(shape('rect', {width, height: total, fill: palette.bg}));
        lines.forEach(({text, fill}, i) => copy.append(shape('text', {x: 14, y: height + i * 18 + 13, fill}, text)));
        return new XMLSerializer().serializeToString(copy);
    }
    return {svg, box, colors, probe, snapshot};
}
