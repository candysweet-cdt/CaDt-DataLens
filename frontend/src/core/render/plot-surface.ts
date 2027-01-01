// plot-surface.ts：固定 100×100 单元的曲面采样，数学坐标归一化后再交给 GPU。
// 无效点与跨越渐近线的单元不连面，索引同时供绘制与射线拾取使用。
import type {parsePlot3D} from './plot-expression.ts';
import type {WidgetState} from './widget-host.ts';

export type PlotSurfaceSpec = ReturnType<typeof parsePlot3D>;
type View = Extract<WidgetState, {mode: 'plot3d'}>;
const grid = 100, stride = grid + 1, size = stride * stride;

export function surfacePose(view: View, dx: number, dy: number, factor = 1): View {
    return {...view, yaw: (view.yaw + dx) % 360, pitch: Math.max(-85, Math.min(85, view.pitch + dy)),
        zoom: Math.max(0.4, Math.min(5, view.zoom * factor))};
}

function extent(samples: Float64Array): readonly [number, number] {
    const sorted = samples.filter(Number.isFinite).sort();
    if (!sorted.length) return [-1, 1];
    const trim = Math.floor(sorted.length / 50);
    const a = sorted[trim], b = sorted[sorted.length - trim - 1], spread = b - a;
    const lo = spread && a - sorted[0] > spread ? a : sorted[0];
    const hi = spread && sorted[sorted.length - 1] - b > spread ? b : sorted[sorted.length - 1];
    const pad = hi === lo ? Math.max(1, Math.abs(hi) * .1) : Math.max((hi - lo) * .06, 1e-12);
    return [lo - pad, hi + pad];
}

export function samplePlotSurface(spec: PlotSurfaceSpec, values: readonly number[], base?: readonly [number, number]) {
    const samples = new Float64Array(size);
    const args = [...values, 0];
    const [x0, x1] = spec.x, [y0, y1] = spec.y;
    for (let j = 0; j <= grid; j++) {
        args[values.length] = y0 + (y1 - y0) * (j / grid);
        for (let i = 0; i <= grid; i++) {
            const v = spec.at(x0 + (x1 - x0) * (i / grid), args);
            samples[j * stride + i] = Math.abs(v) <= 1e12 ? v : NaN;
        }
    }
    const auto = spec.z ?? extent(samples);
    const z: readonly [number, number] = !spec.z && base
        ? [Math.min(base[0], auto[0]), Math.max(base[1], auto[1])] : auto;
    const positions = new Float32Array(size * 3);
    const colors = new Float32Array(size * 3);
    const triangles: number[] = [], wires: number[] = [];
    const valid = new Uint8Array(size);
    for (let k = 0; k < size; k++) {
        const t = (samples[k] - z[0]) / (z[1] - z[0]);
        if (!(t >= 0 && t <= 1)) continue;
        valid[k] = 1;
        positions[k * 3] = 2 * (k % stride) / grid - 1;
        positions[k * 3 + 1] = 2 * Math.floor(k / stride) / grid - 1;
        positions[k * 3 + 2] = (t - .5) * 1.2;
        // 线性 RGB：从深靛蓝经过青绿到金色。
        colors[k * 3] = .025 + .95 * t ** 5;
        colors[k * 3 + 1] = .065 + .69 * Math.sin(t * 2.1);
        colors[k * 3 + 2] = .055 + .64 * (1 - t * t);
    }
    for (let j = 0; j < grid; j++) {
        for (let i = 0; i < grid; i++) {
            const a = j * stride + i, b = a + 1, c = a + stride, d = c + 1;
            if (!(valid[a] && valid[b] && valid[c] && valid[d])) continue;
            // 高度突变时额外检查中心，保留陡直平面，跳过穿过极点的四边形。
            const min = Math.min(samples[a], samples[b], samples[c], samples[d]);
            const max = Math.max(samples[a], samples[b], samples[c], samples[d]);
            if (max - min > .3 * (z[1] - z[0])) {
                args[values.length] = y0 + (y1 - y0) * ((j + .5) / grid);
                const mid = spec.at(x0 + (x1 - x0) * ((i + .5) / grid), args);
                if (!(Math.abs(mid - (samples[a] + samples[b] + samples[c] + samples[d]) / 4) < (max - min) * .25)) continue;
            }
            triangles.push(a, b, c, b, d, c);
            if (i % 4 === 0) wires.push(a, c);
            if (j % 4 === 0) wires.push(a, b);
            if (i === grid - 1) wires.push(b, d);
            if (j === grid - 1) wires.push(c, d);
        }
    }
    return {positions, colors, triangles, wires, z};
}
