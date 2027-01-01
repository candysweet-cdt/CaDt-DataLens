// plot-geometry.ts：函数图的数值视口、刻度和像素空间采样。所有计算独立于 DOM。
// 遇定义域空洞或无法收敛的跳变断笔；图窗之外的线段不进入 SVG。
import type {PlotSpec} from './plot-expression.ts';
import type {WidgetState} from './widget-host.ts';

export type PlotView = Extract<WidgetState, {mode: 'plot'}>;
type Range = PlotView['x'];

function valid(range: Range) {
    const [lo, hi] = range;
    return Math.max(Math.abs(lo), Math.abs(hi)) <= 1e12 && hi - lo >= Math.max(1e-9, Math.abs(lo) * 1e-11);
}

export function fitPlotY(spec: PlotSpec, state: PlotView): Range {
    const {x: [left, right], values, shown} = state;
    let lo = Infinity, hi = -Infinity;
    spec.curves.forEach(({at}, i) => {
        if (!shown[i]) return;
        const ys: number[] = [];
        for (let n = 0; n <= 256; n++) {
            const v = at(left + (right - left) * (n / 256), values);
            if (Math.abs(v) <= 1e12) ys.push(v);
        }
        if (!ys.length) return;
        // 对每条曲线独立估计。只裁极端离群值，避免渐近线把其它部分压平。
        ys.sort((a, b) => a - b);
        const cut = Math.floor(ys.length / 32);
        const a = ys[cut], b = ys[ys.length - 1 - cut];
        const span = b - a;
        lo = Math.min(lo, span && a - ys[0] > span ? a : ys[0]);
        hi = Math.max(hi, span && ys[ys.length - 1] - b > span ? b : ys[ys.length - 1]);
    });
    if (hi < lo) return [-5, 5];
    const pad = Math.max((hi - lo) * 0.12, hi === lo ? Math.max(1, Math.abs(lo) * 0.15) : 1e-8,
        Math.max(Math.abs(lo), Math.abs(hi)) * 1e-9);
    return [Math.max(-1e12, lo - pad), Math.min(1e12, hi + pad)];
}

export function newPlotView(spec: PlotSpec): PlotView {
    const state: PlotView = {
        version: 1, mode: 'plot', x: spec.x, y: spec.y ?? [-5, 5],
        values: spec.sliders.map(s => s.value), shown: spec.curves.map(() => true),
    };
    return spec.y ? state : {...state, y: fitPlotY(spec, state)};
}

// 缩放锚点以左下角为原点，平移按视口宽高的比例给出，尺寸变化不影响数学坐标。
export function movePlot(view: PlotView, {scale = 1, u = 0.5, v = 0.5, dx = 0, dy = 0}) {
    function axis([a, b]: Range, anchor: number, shift: number): Range {
        const start = a + (b - a) * (shift + anchor * (1 - scale));
        return [start, start + (b - a) * scale];
    }
    const x = axis(view.x, u, dx), y = axis(view.y, v, dy);
    return valid(x) && valid(y) ? {...view, x, y} : view;
}

export function plotValueLabel(value: number, precision = 6) {
    if (!Number.isFinite(value)) return '未定义';
    return String(Number(value.toPrecision(precision)));
}

export function plotGridTicks([lo, hi]: Range, count: number) {
    const ideal = (hi - lo) / Math.max(2, count);
    const power = 10 ** Math.floor(Math.log10(ideal));
    const step = ([1, 2, 2.5, 5, 10].find(n => n * power >= ideal) ?? 10) * power;
    const first = Math.ceil(lo / step - 1e-7);
    const ticks = [];
    for (let i = 0; i <= count + 1; i++) {
        const value = (first + i) * step;
        if (value > hi + step * 1e-7) break;
        ticks.push({offset: (value - lo) / (hi - lo), value, label: plotValueLabel(value, 13)});
    }
    return ticks;
}

type Sample = {px: number; py: number};

export function plotSeriesPath(curve: PlotSpec['curves'][number], state: PlotView, width: number, height: number) {
    const {x: [x0, x1], y: [y0, y1], values} = state;
    const parts: string[] = [];
    let connected = false;
    function sample(px: number): Sample {
        const y = curve.at(x0 + (x1 - x0) * (px / width), values);
        return {px, py: (y1 - y) / (y1 - y0) * height};
    }
    function append(a: Sample, b: Sample) {
        const point = (p: Sample) => {
            const y = Math.min(height, Math.max(0, p.py));
            const x = p.py === y ? p.px : p.px + (y - p.py) / (b.py - a.py) * (b.px - a.px);
            return x.toFixed(2) + ',' + y.toFixed(2);
        };
        if (!connected) parts.push('M' + point(a));
        parts.push('L' + point(b));
        connected = b.py >= 0 && b.py <= height;
    }
    // 每段最多额外求值 12 次，防止高频函数消耗无限帧时间。即使两端都有限也检查中点，
    // 用屏幕误差区分陡直的连续线与跨越极点的线，不用斜率阈值截断直线。
    let remaining = 0;
    function segment(a: Sample, b: Sample, reserve: number) {
        remaining--;
        const m = sample((a.px + b.px) / 2);
        const low = Math.min(a.py, b.py, m.py), high = Math.max(a.py, b.py, m.py);
        if (high < 0 || low > height || ![a, m, b].some(p => Number.isFinite(p.py))) {
            connected = false;
            return;
        }
        const error = Math.abs(m.py - (a.py + b.py) / 2);
        const split = remaining >= reserve + 2;
        if (error <= 0.45 || (!split && error <= 1.5)) {
            if (Math.max(a.py, b.py) < 0 || Math.min(a.py, b.py) > height) {
                append(a, m);
                append(m, b);
            } else append(a, b);
        } else if (split) {
            // 为每个未处理的右半段留一次中点检查，防止左侧在定义域边缘用完预算而漏画右侧。
            segment(a, m, reserve + 1);
            segment(m, b, reserve);
        } else connected = false;
    }
    const steps = Math.min(900, Math.max(128, Math.ceil(width / 2)));
    let start = sample(0);
    for (let i = 1; i <= steps; i++) {
        const end = sample(width * i / steps);
        remaining = 13;
        segment(start, end, 0);
        start = end;
    }
    return parts.join('');
}
