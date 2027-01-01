// Mermaid 共享渲染器的纯逻辑测试：主题、流程图拓扑、卡片分区、图表标签和产物颜色修补。
// renderMermaidToSvg 依赖浏览器（window.mermaid / DOMPurify），由渲染页冒烟覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMermaidConfig, patchMermaidSvg} from '../../src/core/render/mermaid-render.ts';
import {mermaidForkPaths, planMermaidFlow} from '../../src/core/render/mermaid-flowchart.ts';
import {mermaidAppearanceOverride, mermaidDiagramColors} from '../../src/core/render/mermaid-theme.ts';
import {mermaidClassFrame} from '../../src/core/render/mermaid-diagrams.ts';
import {mermaidGanttLabel, mermaidPieLayout} from '../../src/core/render/mermaid-charts.ts';
import {mermaidErrorDetail, prepareMermaidInput} from '../../src/core/render/mermaid-input.ts';
import {mermaidPlotSeries} from '../../src/core/render/mermaid-plots.ts';
import {diagramReadingWidth} from '../../src/core/render/diagram-view.ts';
import {contrastRatio} from '../../src/core/render/chart-render.ts';
import {resolveChartColors} from '../../src/core/render/visual-spec.ts';

const DARK = resolveChartColors(null, true);
const LIGHT = resolveChartColors(null, false);

test('中文桑基图保留数值、顺序与同名节点，CSV 引号内的逗号不分列', () => {
    const source = '---\ntitle: 流量\n---\nsankey-beta\n输入,"阅读,批注",12.5\n"阅读,批注",导出,8';
    const {code, names} = prepareMermaidInput(source);
    const rows = code.split('\n');
    assert.equal(rows[1], 'title: 流量');
    assert.deepEqual([...names.values()], ['输入', '阅读,批注', '导出']);
    assert.equal(rows[4].split(',')[1], rows[5].split(',')[0]);
    assert.match(rows[4], /,12\.5$/);
    const mixed = prepareMermaidInput('sankey-beta\nDLNode0_0, "阅读,批注" ,8');
    assert.equal(mixed.code, 'sankey-beta\nDLNode0_0,DLNode1_0,8');
    assert.equal(mixed.names.get('DLNode1_0'), '阅读,批注');
    assert.equal(prepareMermaidInput('graph LR\n A[输入] --> B[输出]').names.size, 0);
});

test('象限图中文轴和散点只加一次引号，保留英文和点属性', () => {
    const source = '%% test\nquadrantChart\n x-axis 低 --> "高"\n y-axis Easy --> Hard\n quadrant-1 待处理\n 文档: [0.2, 0.5] color: #123456';
    const {code} = prepareMermaidInput(source);
    assert.match(code, /x-axis "低" --> "高"/);
    assert.match(code, /quadrant-1 "待处理"/);
    assert.match(code, /"文档": \[0.2, 0.5\] color: #123456/);
    assert.equal(prepareMermaidInput(code).code, code);
});

test('柱线取原始数值，错误数据不造标签；渲染报错回指原始行', () => {
    assert.deepEqual(mermaidPlotSeries('xychart-beta\n bar [0, -5, 1.25]\n line [10, ?]'), [
        {type: 'bar', values: ['0', '-5', '1.25']}, {type: 'line', values: []},
    ]);
    const msg = mermaidErrorDetail(new Error('Parse error on line 2:\n---^\nBad label'), 'graph TD\n A[错误');
    assert.match(msg, /第 2 行\nA\[错误\nBad label/);
    assert.doesNotMatch(mermaidErrorDetail(new Error('No diagram'), ''), /第 \d+ 行/);
});

test('图表阅读下限为宽图保留可读字号，不向无效视口写尺寸', () => {
    assert.equal(diagramReadingWidth(1200, 400), 1020);
    assert.equal(diagramReadingWidth(600, 300), 450);
    assert.equal(diagramReadingWidth(NaN, 320), 0);
});

test('图级自定义主题、曲线和手绘风格优先，正文与单个节点的样式不关闭整图增强', () => {
    assert.equal(mermaidAppearanceOverride('---\nconfig:\n  theme: neutral\n---\nflowchart TD\n A --> B'), true);
    assert.equal(mermaidAppearanceOverride('%%{init: {"flowchart":{"curve":"linear"}}}%%\ngraph LR\n A --> B'), true);
    assert.equal(mermaidAppearanceOverride("---\r\nconfig:\r\n  look: handDrawn\r\n---\r\ngraph TD"), true);
    assert.equal(mermaidAppearanceOverride('---\ntitle: 示例\n---\nflowchart TD\n A["theme: dark"] --> B\n style B fill:#f00'), false);
});

function layout(names: string[], links: string[]) {
    return planMermaidFlow(names.map((n, i) => 'flowchart-' + n + '-' + (i * 3)),
        links.map((edge, i) => 'L_' + edge + '_' + i));
}

test('两条不等长的解读路径按连线分组，不依赖节点顺序、语种或连续序号', () => {
    const plan = layout(['B', 'A', 'C', 'D', 'E', 'F', 'G', 'H'],
        ['A_B', 'A_C', 'B_D', 'D_E', 'C_F', 'F_G', 'G_H']);
    assert.equal(plan.start, 1);
    assert.deepEqual(plan.arms, [[0, 3, 4], [2, 5, 6, 7]]);
    assert.deepEqual(plan.ends, [4, 7]);
});

test('一次分叉允许公共前后段、完整汇合与三条路径，节点名可含下划线和连字符', () => {
    const plan = layout(['入口', 'a_b', 'opt-1', 'opt_2', 'opt3', '合', '尾'],
        ['入口_a_b', 'a_b_opt-1', 'a_b_opt_2', 'a_b_opt3', 'opt-1_合', 'opt_2_合', 'opt3_合', '合_尾']);
    assert.deepEqual(plan.arms, [[2], [3], [4]]);
    assert.deepEqual(plan.ends, [6]);
});

test('多入口、回路、多个分叉、部分汇合、并行重复边和大图一律单色', () => {
    for (const [nodes, edges] of [
        ['ABC', 'A_B B_C'], ['ABCD', 'A_B A_C D_C'], ['ABCDE', 'A_B A_C D_E E_D'],
        ['ABC', 'A_B A_C C_A'], ['ABCDE', 'A_B A_C B_D B_E'], ['ABCDE', 'A_B A_C A_D B_E C_E'],
        ['AB', 'A_B A_B'], ['ABC', 'A_B B_C A_C'], ['ABCDE', 'A_B A_C A_D A_E'],
        ['ABCDEFGHIJKLM', 'A_B A_C C_D D_E E_F F_G G_H H_I I_J J_K K_L L_M'],
    ]) assert.deepEqual(layout([...nodes], edges.split(' ')).arms, [], edges);
    assert.deepEqual(layout(['a', 'b_c', 'a_b', 'c'], ['a_b_c']).edges, []);
    assert.deepEqual(planMermaidFlow(['flowchart-A-1'], ['unknown']).edges, []);
    assert.deepEqual(layout(['单节点'], []).arms, []);
});

test('分叉和汇合共享中线，箭头离目标 4px，异层或间隙不足保留引擎走线', () => {
    const box = (x: number, y: number) => ({x, y, width: 80, height: 40});
    const outer = [box(40, 100), box(200, 100)];
    const [left, right] = mermaidForkPaths(box(120, 20), outer, false);
    assert.equal(left.split('L', 2).join('L'), right.split('L', 2).join('L'));
    assert.match(left, /^M120,40L.*Q.*L40,76$/);
    assert.match(right, /L200,76$/);
    const merge = mermaidForkPaths(box(120, 180), outer, true);
    assert.match(merge[0], /^M40,120L.*Q.*L120,156$/);
    assert.match(mermaidForkPaths(box(120, 180), outer, false)[0], /^M120,160L.*L40,124$/);
    const lr = [box(168, 40), box(168, 160)];
    assert.match(mermaidForkPaths(box(40, 100), lr, false)[0], /^M80,100L.*L124,40$/);
    assert.match(mermaidForkPaths(box(296, 100), lr, false)[1], /^M256,100L.*L212,160$/);
    assert.deepEqual(mermaidForkPaths(box(120, 20), [outer[0], box(200, 155)], false), []);
    assert.deepEqual(mermaidForkPaths(box(120, 50), outer, false), []);
});

test('深浅主题均保留 strict，节点用当前系列色，文字与底色对比度至少 4.5', () => {
    for (const palette of [LIGHT, DARK]) {
        const config = createMermaidConfig(palette);
        assert.equal(config.securityLevel, 'strict');
        const colors = mermaidDiagramColors(config.themeVariables, palette.series);
        assert.equal(new Set(colors.arms.map(t => t.fill)).size, 7);
        for (const {text, fill} of [...colors.arms, colors.root, colors.critical]) {
            assert.ok(contrastRatio(text, fill)! >= 4.5, text + ' on ' + fill);
        }
        for (const fill of palette.series) assert.ok(contrastRatio(palette.colors.chartOnSeries, fill)! >= 4.5, '扇区 ' + fill);
        assert.ok(contrastRatio(palette.colors.text, colors.plain)! >= 4.5);
        assert.ok(contrastRatio(colors.background, colors.arms[0].text)! >= 4.5, '时序编号');
        assert.ok(contrastRatio(colors.line, colors.background)! >= 3, '消息与关系线');
    }
});

test('类图为继承箭头留足空间，流程图仍用紧凑层距，时序和思维导图保留边距', () => {
    const cfg = (code: string) => createMermaidConfig(LIGHT, code);
    for (const src of ['classDiagram\n A <|-- B', '---\ntitle: 类图\n---\n  classDiagram-v2\n A <|-- B']) {
        assert.ok(cfg(src).flowchart.rankSpacing > 36);
        assert.equal(cfg(src).class.hideEmptyMembersBox, true);
    }
    assert.equal(cfg('graph TD\n A[classDiagram] --> B').flowchart.rankSpacing, 36);
    assert.ok(cfg('sequenceDiagram').sequence.diagramMarginY >= 16);
    assert.ok(cfg('mindmap').mindmap.padding >= 12);
});

test('类图沿原分隔线绘制标题，不移动成员内容，空类用完整圆角标题', () => {
    const shape = 'M-79.5 -96 L79.5 -96 L79.5 96 L-79.5 96';
    const card = mermaidClassFrame(shape, 'M-79.5 -48 C-47.5 -48, -15 -48, 79.5 -48');
    assert.match(card!.body, /^M-79.5,-86Q.*96.*Z$/);
    assert.match(card!.header, /V-48H-79.5Z$/);
    const empty = mermaidClassFrame('M-8,-24L8,-24L8,24L-8,24', '');
    assert.ok(empty && empty.header === empty.body);
    assert.equal(mermaidClassFrame(shape, 'M0 -102 L90 -102'), undefined);
    assert.equal(mermaidClassFrame('M0 0L15 20L40 10L-9 0', ''), undefined);
    assert.equal(mermaidClassFrame('M0 0LNaN 0L40 10L0 10', ''), undefined);
    assert.equal(mermaidClassFrame('M0 0 Q1 2 5 6', ''), undefined);
});

test('甘特图长标签和里程碑不压在任务条上，靠近右边界时向左排', () => {
    assert.deepEqual(mermaidGanttLabel(100, 96, 52, false, 760), {x: 148, anchor: 'middle'});
    assert.deepEqual(mermaidGanttLabel(100, 28, 80, false, 760), {x: 135, anchor: 'start'});
    assert.deepEqual(mermaidGanttLabel(710, 28, 65, false, 760), {x: 703, anchor: 'end'});
    assert.deepEqual(mermaidGanttLabel(100, 28, 9, true, 760), {x: 138, anchor: 'start'});
    assert.deepEqual(mermaidGanttLabel(705, 28, 28, true, 760), {x: 695, anchor: 'end'});
});

test('饼图仅在小扇区出现时扩宽图例，大量分类不会压缩到文字重叠', () => {
    assert.deepEqual(mermaidPieLayout(['100%'], 185), {small: false, step: 34, extra: 0});
    assert.equal(mermaidPieLayout(['60%', '34%', '6%'], 185).small, false);
    for (const labels of [['95%', '5%'], ['100%', '0%'], Array(25).fill('4%')]) {
        const layout = mermaidPieLayout(labels, 185);
        assert.ok(layout.small && layout.extra >= 48 && layout.step >= 24);
    }
});

test('createMermaidConfig 给 gantt 任务条注入主题面（默认浅灰蓝在深色卡片上不可见）', () => {
    for (const palette of [DARK, LIGHT]) {
        const {themeVariables: v} = createMermaidConfig(palette);
        assert.ok(v.taskBkgColor, 'taskBkgColor 必须注入');
        assert.ok(v.taskTextColor, 'taskTextColor 必须注入');
        assert.ok(v.sectionBkgColor, 'sectionBkgColor 必须注入');
        assert.ok(v.gridColor, 'gridColor 必须注入');
        assert.equal(v.taskTextColor, palette.colors.text);
    }
});

test('createMermaidConfig 给 xychart 注入轴与标题色', () => {
    const {themeVariables: v} = createMermaidConfig(DARK);
    assert.ok(v.xyChart, 'xyChart 配置必须存在');
    assert.ok(v.xyChart.plotColorPalette, 'plotColorPalette 必须保留');
    assert.equal(v.xyChart.titleColor, DARK.colors.text);
    assert.equal(v.xyChart.xAxisLabelColor, DARK.colors.text);
});

test('createMermaidConfig 的原生 mindmap 兜底文字走系列色上的字色', () => {
    const {themeVariables: v} = createMermaidConfig(DARK);
    assert.equal(v.mindmapTextColor, DARK.colors.chartOnSeries);
});

test('patchMermaidSvg 把 gantt 的 #000 日期文字换成正文色', () => {
    const svg = '<svg><text class="tick" fill="#000">2026-01-04</text><text fill="#000000">x</text></svg>';
    const out = patchMermaidSvg(svg, DARK);
    assert.ok(!out.includes('fill="#000"'), '#000 应被替换');
    assert.ok(!out.includes('fill="#000000"'), '#000000 也应被替换');
    assert.ok(out.includes('fill="' + DARK.colors.text + '"'));
});

test('patchMermaidSvg 把 mindmap 的 .section-N text 换成系列色上的字色', () => {
    // 用一个与 chartOnSeries 不同的默认色，避免「替换后恰好相同」掩盖问题
    const svg = '<style>#mmd-abc .section-0 text{fill:#eee;}#mmd-abc .section--1 text{fill:#333;}</style>';
    const out = patchMermaidSvg(svg, DARK);
    assert.ok(!out.includes('fill:#eee'), '.section-0 的默认色应被替换');
    assert.ok(!out.includes('fill:#333'), '.section--1 的默认色应被替换');
    assert.ok(out.includes('fill:' + DARK.colors.chartOnSeries));
});

test('patchMermaidSvg 不动其它颜色', () => {
    const svg = '<svg><text fill="#bcbec4">ok</text><rect fill="#83aaef"/></svg>';
    const out = patchMermaidSvg(svg, DARK);
    assert.equal(out, svg, '没有需要修补的颜色时原样返回');
});
