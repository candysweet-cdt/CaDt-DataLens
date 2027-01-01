// 函数图的围栏路由、表达式边界、采样与交互视口回归。
// 用与卡片相同的算式和屏幕坐标检查断笔，不依赖桌面运行时。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';
import {widgetKindOf, streamWidgetAction} from '../../src/core/render/widget.ts';
import {widgetMode} from '../../src/core/render/widget-fence.ts';
import {VISUAL_RULES, VISUAL_BUDGET} from '../../src/core/render/visual-spec.ts';
import {parsePlotFence} from '../../src/core/render/widget-plot.ts';
import {parsePlot3D} from '../../src/core/render/plot-expression.ts';
import {samplePlotSurface, surfacePose} from '../../src/core/render/plot-surface.ts';
import {fitPlotY, movePlot, newPlotView, plotGridTicks, plotSeriesPath, plotValueLabel} from '../../src/core/render/plot-geometry.ts';

test('plot 在 AI 回答默认交互，未闭合流式围栏等待，普通 Markdown 和 no-widget 保留代码', () => {
    assert.deepEqual(widgetKindOf('Plot'), {lang: 'plot', kind: 'chart'});
    for (const info of ['plot', 'PLOT interactive', 'plot kind=chart interactive']) assert.equal(widgetMode(info, 'plot'), 'plot');
    for (const info of ['plot no-widget', 'plot interactive interactive', 'plot kind=card', 'plot dynamic']) {
        assert.equal(widgetMode(info, 'plot'), null);
    }
    assert.equal(streamWidgetAction('plot', 'plot', false, 'y=x'), 'wait');
    assert.equal(streamWidgetAction('plot', 'plot', true, 'y=x'), 'mount');
    const {markdownRenderer} = createMarkdownRenderer();
    const render = (src: string, aiWidgets = true) => markdownRenderer.render(src, {src, aiWidgets});
    const src = '~~~plot\ny=x^2\n~~~';
    assert.match(render(src), /data-widget-mode="plot" data-widget-spec="1" data-widget-closed="1"/);
    assert.match(render(src.slice(0, -3)), /data-widget-closed="0"/);
    assert.doesNotMatch(render(src, false), /class="ai-widget"/);
    assert.doesNotMatch(render(src.replace('plot', 'plot no-widget')), /class="ai-widget"/);
    assert.doesNotMatch(render(src.replace('x^2', '<img src=x>')), /<img/);
});

test('聊天提示与按需技能中的样例使用真实语法', () => {
    const sample = VISUAL_RULES.onDemand.split('```plot\n')[1].split('```')[0];
    const spec = parsePlotFence(sample);
    assert.match(VISUAL_RULES.core, /plot.*y = a\*sin\(x\)/);
    assert.deepEqual(spec.x, [-2 * Math.PI, 2 * Math.PI]);
    assert.deepEqual(spec.y, [-3.5, 3.5]);
    assert.equal(spec.curves.length, 2);
    assert.equal(spec.curves[0].at(Math.PI / 2, [2]), 2);
    assert.equal(spec.curves[1].at(0, [2]), 1);
});

test('算式按数学优先级求值，幂右结合，支持弧度、常数和隐式乘法', () => {
    for (const [formula, answer] of [
        ['-2^2+2^-2', -3.75], ['2^3^2', 512], ['(-2)^2', 4], ['6/3*2', 4],
        ['2x(x+1) - (x-1)(x+1)', 9], ['sin(π/2)cos(0) + tan(pi/4)', 2],
        ['abs(−3)+cbrt(-8)+sqrt(4)', 3], ['ln(e)+log(exp(x))+log10(100)+log2(8)', 8],
        ['floor(1.9)+ceil(1.1)+round(1.5)+sign(-1)', 4], ['1.5e-3 × 2 ÷ .5', 0.006],
        ['asin(1)+acos(1)-atan(1)', Math.PI / 4],
    ] as const) {
        const result = parsePlotFence('y=' + formula).curves[0].at(2, []);
        assert.ok(Math.abs(result - answer) < 1e-10, formula + ' = ' + result);
    }
});

test('先写曲线再定义多参数，调参时复用同一个函数，视口不跟着跳', () => {
    const spec = parsePlotFence('y = ax^2 + bx + c\r\na = 1 [-3,3,0.1]\nb = -2 [-5,5]\nc = pi [0,2pi]\nx=[-1,4]\ny=[-8,12]');
    const initial = newPlotView(spec);
    assert.deepEqual(initial.values, [1, -2, Math.PI]);
    assert.equal(spec.curves[0].at(2, initial.values), Math.PI);
    const next = {...initial, values: [-2, 1, 3]};
    assert.equal(spec.curves[0].at(2, next.values), -3);
    assert.notEqual(plotSeriesPath(spec.curves[0], initial, 360, 220), plotSeriesPath(spec.curves[0], next, 360, 220));
    assert.deepEqual(initial.y, [-8, 12]);
});

test('拒绝未知语法、脚本、重名、超限声明、不合法范围或步长', () => {
    for (const input of [
        '', 'x = [0, 2]', 'y = sin x', 'y = ()', 'y = 1 2', 'y = 1.2.3', 'y = x +', 'y = x)', 'y = (x',
        'y = window.alert(1)', 'y = this', 'y = constructor(x)', 'y = __proto__', 'y = sin.constructor(x)',
        'y = a;alert(1)', 'y = x[0]', 'y = <script>', 'y = 2 ** 2', 'y = b*x', 'y=1e999',
        'y=x\nx=[1,0]', 'y=x\ny=[x,2]', 'y=x\nx=[0,1]\nx=[1,2]', 'y=x\nx=[0,1/0]',
        'y=x\ne=1[0,3]', 'y=x\na=1[0,3]\na=2[0,3]', 'y=x\na=7[0,2]', 'y=x\na=1[0,2,0]',
        'y=x\na=1[0,2,0.3]', 'y=x\na=1[0,2,-1]', 'y=x\na=1[0,2,1e-9]', 'y=x\na=0[-1,1,]',
        'y=' + '('.repeat(100) + 'x' + ')'.repeat(100), 'y=x' + ' '.repeat(4096),
        'y=x\n'.repeat(VISUAL_BUDGET.plotCurves + 1), 'y=x\n' + [...'abcdfgh'].map(k => k + '=1[0,2]').join('\n'),
    ]) assert.throws(() => parsePlotFence(input), input);
    assert.throws(() => parsePlotFence('y=x\n\n y=bad(x)'), /第 3 行/);
});

test('初始纵轴覆盖曲线，按可见曲线重新适应，未定义处不污染刻度', () => {
    const spec = parsePlotFence('y=sin(x)\ny=50\nx=[-2pi,2pi]');
    const view = newPlotView(spec);
    assert.ok(view.y[0] < -1 && view.y[1] > 50);
    const [low, high] = fitPlotY(spec, {...view, shown: [true, false]});
    assert.ok(low < -1 && high > 1 && high < 1.5);
    assert.deepEqual(newPlotView(parsePlotFence('y=sqrt(-1)')).y, [-5, 5]);
    assert.equal(plotValueLabel(Infinity), '未定义');
    assert.equal(plotValueLabel(-0), '0');
    assert.deepEqual(plotGridTicks([-1, 1], 4).map(t => t.label), ['-1', '-0.5', '0', '0.5', '1']);
});

test('指针缩放保留锚点，平移与撤回不改原始视图，拒绝退化视口', () => {
    const view = newPlotView(parsePlotFence('y=x\nx=[-4,4]\ny=[-2,2]'));
    const zoom = movePlot(view, {u: 0.25, v: 0.75, scale: 0.5});
    assert.deepEqual(zoom.x, [-3, 1]);
    assert.deepEqual(zoom.y, [-0.5, 1.5]);
    const moved = movePlot(zoom, {dx: 1, dy: -0.5});
    assert.deepEqual(moved.x, [1, 5]);
    assert.deepEqual(moved.y, [-1.5, 0.5]);
    assert.deepEqual(movePlot(zoom, {u: 0.25, v: 0.75, scale: 2}), view);
    for (const scale of [0, 1e-15, Infinity, NaN]) assert.equal(movePlot(view, {scale}), view);
});

test('按屏幕误差细分，遇极点和无定义区间断笔，陡直的连续线保留', () => {
    for (const [formula, branches] of [
        ['sin(x)', 1], ['tan(x)', 3], ['1/x', 2], ['1/(x-0.2417)', 2], ['sqrt(x^2-1)', 2],
        ['sqrt(x)', 1], ['ln(x)', 1], ['10000*x', 1], ['sin(x)/x', 2], ['1/0', 0], ['exp(1e6)', 0],
    ] as const) {
        const spec = parsePlotFence('y=' + formula + '\ny=[-3,3]');
        const path = plotSeriesPath(spec.curves[0], newPlotView(spec), 617, 273);
        assert.equal(path.split('M').length - 1, branches, formula);
        assert.doesNotMatch(path, /NaN|Infinity/);
        for (const [, x, y] of path.matchAll(/[ML](-?[\d.]+),(-?[\d.]+)/g)) {
            assert.ok(+x >= 0 && +x <= 617 && +y >= 0 && +y <= 273, formula);
        }
    }
});

test('plot3d 默认交互，示例、滑块与二维解析共用安全边界', () => {
    assert.deepEqual(widgetKindOf('Plot3D'), {lang:'plot3d', kind:'chart'});
    assert.equal(widgetMode('plot3d', 'plot3d'), 'plot3d');
    assert.equal(widgetMode('plot3d interactive', 'plot3d'), 'plot3d');
    assert.equal(widgetMode('plot3d no-widget', 'plot3d'), null);
    assert.equal(streamWidgetAction('plot3d', 'plot3d', false, 'z=x'), 'wait');
    const spec = parsePlot3D(VISUAL_RULES.onDemand.split('```plot3d\n')[1].split('```')[0]);
    assert.deepEqual(spec.z, [-3, 3]);
    assert.equal(spec.at(Math.PI / 2, [2, 1, 0]), 2);
    assert.ok(Math.abs(spec.at(Math.PI / 2, [2, 1, Math.PI / 2])) < 1e-9);
    assert.equal(parsePlot3D('z=xy').at(2, [3]), 6);
    for (const bad of ['z=window.alert(x)', 'y=x', 'z=x\nz=y', 'z=x\ny=[1,1]', 'z=x\nz=[0,x]',
        'z=x\nx=2[1,3]', 'z=z', 'z=x+y\nz=1[0,2]', 'z=x\nf(x)=1[0,1]']) assert.throws(() => parsePlot3D(bad), bad);
    assert.throws(() => parsePlotFence('y=x+y'));
});

test('曲面按有限网格生成，跳过无效区和极点，调参复用初始高度', () => {
    const spec = parsePlot3D('z=a*x+y\na=1[0,2]');
    const data = samplePlotSurface(spec, [1]);
    assert.equal(data.triangles.length, 60000);
    assert.equal(data.positions.length, 101 * 101 * 3);
    assert.ok(data.wires.length && data.colors.every(Number.isFinite));
    const flat = samplePlotSurface(spec, [0], data.z);
    assert.deepEqual(flat.z, data.z);
    assert.notEqual(flat.positions[2], data.positions[2]);
    assert.ok(samplePlotSurface(parsePlot3D('z=0'), []).triangles.length);
    assert.equal(samplePlotSurface(parsePlot3D('z=sqrt(-1)'), []).triangles.length, 0);
    const pole = samplePlotSurface(parsePlot3D('z=1/x'), []);
    assert.ok(pole.triangles.length && pole.triangles.every(k => k % 101 !== 50));
    assert.ok(pole.positions.every(Number.isFinite));
});

test('旋转和缩放有边界，不修改上一次状态', () => {
    const start = {mode:'plot3d', version:1, yaw:0, pitch:30, zoom:1, values:[], wire:false} as const;
    const next = surfacePose(start, 370, 90, 100);
    assert.deepEqual([next.yaw, next.pitch, next.zoom], [10, 85, 5]);
    assert.equal(surfacePose(next, 0, -200, .01).zoom, .4);
    assert.equal(start.zoom, 1);
});

test('极高频曲线也有固定采样上限', () => {
    let calls = 0;
    const view = newPlotView(parsePlotFence('y=x'));
    plotSeriesPath({label: '振荡', at: x => { calls++; return Math.sin(1e9 * x); }}, view, 4096, 500);
    assert.ok(calls <= 900 * 14 + 1);
});
