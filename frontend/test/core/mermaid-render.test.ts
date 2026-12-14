// mermaid-render.ts 的纯逻辑测试：主题配置生成 + 产物颜色修补。
// renderMermaidToSvg 依赖浏览器（window.mermaid / DOMPurify），由渲染页冒烟覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMermaidConfig, patchMermaidSvg} from '../../src/core/render/mermaid-render.ts';
import {resolveChartColors} from '../../src/core/render/visual-spec.ts';

const DARK = resolveChartColors(null, true);
const LIGHT = resolveChartColors(null, false);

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

test('createMermaidConfig 的 mindmap 文字走系列色上的字色', () => {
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
