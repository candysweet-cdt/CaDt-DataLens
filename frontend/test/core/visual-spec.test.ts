// visual-spec.ts 的纯逻辑测试：SHADOW_STYLE 生成、预算值、主题色兜底与图表配色。
// resolveThemeColors 依赖 DOM 的分支在 node --test 里走不到（无 document），正好覆盖兜底路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMermaidConfig} from '../../src/core/render/mermaid-render.ts';
import {
    SHADOW_STYLE,
    VISUAL_BUDGET,
    VISUAL_ROUTING,
    VISUAL_RULES,
    VISUAL_TOKENS,
    resolveChartColors,
    resolveThemeColors,
    svgSanitizeConfig,
} from '../../src/core/render/visual-spec.ts';

test('SHADOW_STYLE 与历史字符串逐字节一致（阶段 1 纯重构红线）', () => {
    assert.equal(SHADOW_STYLE, [
        ':host{display:block;background:var(--panel2,#fff);color:var(--text,#1f2328);',
        'font:13px/1.6 var(--ui-font,system-ui,"Segoe UI",sans-serif);',
        '--color-text-primary:var(--text,#1f2328);',
        '--color-text-secondary:var(--muted,#6b7280);',
        '--color-background-primary:var(--panel2,#fff);',
        '--color-background-secondary:var(--panel,#f4f6f8);',
        '--color-background-tertiary:var(--bg,#eef1f5);',
        '--color-border-tertiary:var(--border,rgba(0,0,0,.14));',
        '--color-border-secondary:var(--border,rgba(0,0,0,.24));',
        '--color-accent:var(--accent,#4f8cff);}',
        '*,*::before,*::after{box-sizing:border-box}',
        'img,svg,canvas{max-width:100%}',
        'svg{height:auto;max-height:520px}',
        'table{border-collapse:collapse}',
        'input[type=checkbox]{appearance:none;-webkit-appearance:none;position:relative;flex:none;width:14px;height:14px;margin:0 6px 0 0;vertical-align:-2px;border:1.5px solid var(--border);border-radius:4px;background:var(--bg);cursor:pointer;transition:background-color .15s ease,border-color .15s ease}',
        'input[type=checkbox]:checked{background:var(--color-accent);border-color:var(--color-accent);box-shadow:0 1px 3px color-mix(in srgb,var(--color-accent) 38%,transparent)}',
        'input[type=checkbox]::after{content:"";position:absolute;left:3px;top:1px;width:4px;height:7px;border:solid #fff;border-width:0 2px 2px 0;border-radius:1px;transform:rotate(45deg) scale(0);transition:transform .16s ease}',
        'input[type=checkbox]:checked::after{transform:rotate(45deg) scale(1)}',
        'a{color:var(--accent,#4f8cff)}',
    ].join(''));
});

test('VISUAL_BUDGET 数值与历史限额一致', () => {
    assert.equal(VISUAL_BUDGET.maxWidgetChars, 200 * 1024);
    assert.equal(VISUAL_BUDGET.maxPerMessage, 8);
    assert.equal(VISUAL_BUDGET.maxPerMessageRecommended, 3);
    assert.equal(VISUAL_BUDGET.maxCssChars, 24 * 1024);
    assert.equal(VISUAL_BUDGET.svgMaxHeight, 520);
    assert.equal(VISUAL_BUDGET.svgViewBoxWidth, 680);
    assert.equal(VISUAL_BUDGET.minFontSize, 11);
    assert.equal(VISUAL_BUDGET.maxColumns, 2);
});

test('resolveThemeColors 无 DOM 时返回兜底色且不抛错', () => {
    const colors = resolveThemeColors();
    assert.equal(colors.text, '#1f2328');
    assert.equal(colors.accent, '#4f8cff');
    assert.equal(colors.border, 'rgba(0,0,0,.24)');
    for (const slot of VISUAL_TOKENS.colorSlots) {
        assert.ok(colors[slot[0]], '每个语义槽位必须有值：' + slot[0]);
    }
});

test('Mermaid 明暗配置使用界面主题的背景、节点与数据系列色', () => {
    for (const darkMode of [false, true]) {
        const palette = resolveChartColors(null, darkMode);
        const config = createMermaidConfig(palette);
        // 桩：themeVariables 的 pie1..pie12 / xyChart 是按调色板动态生成的键，静态类型只声明固定成员，故标 any
        const vars: any = config.themeVariables;
        assert.equal(config.theme, 'base');
        assert.equal(config.securityLevel, 'strict');
        assert.equal(vars.darkMode, darkMode);
        assert.equal(vars.background, palette.colors.panel2);
        assert.equal(vars.primaryColor, palette.colors.diagramNode);
        assert.equal(vars.defaultLinkColor, palette.colors.chartAxis);
        assert.equal(vars.pie1, palette.series[0]);
        assert.equal(vars.pie12, palette.series[11 % palette.series.length]);
        assert.equal(vars.pieSectionTextColor, palette.colors.chartOnSeries);
        assert.equal(vars.xyChart.plotColorPalette, palette.series.join(','));
    }
});

test('图表读取主题声明，Mermaid 遇到非十六进制主题色时使用同明暗度兜底', () => {
    const vars = {'--chart-series': '#091a2b, #d3e4f5', '--diagram-node': 'rgb(10, 25, 40)'};
    // 桩只实现被测代码用到的 colorScheme / getPropertyValue 两面，凑不齐 CSSStyleDeclaration 的完整成员
    const style: any = {colorScheme: 'dark', getPropertyValue: (key) => vars[key] || ''};
    const palette = resolveChartColors(style);
    const dark = resolveChartColors(null, true);
    assert.deepEqual(palette.series, ['#091a2b', '#d3e4f5']);
    assert.equal(palette.colors.diagramNode, vars['--diagram-node']);
    assert.equal(createMermaidConfig(palette).themeVariables.primaryColor, dark.colors.diagramNode);
    vars['--chart-series'] = 'invalid';
    assert.deepEqual(resolveChartColors(style).series, dark.series);
});

test('VISUAL_RULES.inlineVisual 保留规范正文锚点', () => {
    const text = VISUAL_RULES.inlineVisual;
    assert.ok(text.startsWith('# 内联可视化（inline-visual）'));
    assert.ok(text.includes('no-widget'));
    assert.ok(text.includes('var(--text,#1f2328)'));
    assert.ok(text.includes('单条上限 8 张，单块上限 200 KB'));
    assert.ok(text.includes('prefers-color-scheme'));
});

test('SVG 流程示例有一个关键节点与主题化箭头', () => {
    const svg = VISUAL_RULES.inlineVisual.match(/```svg\n(<svg[\s\S]+?<\/svg>)\n```/)[1];
    assert.equal((svg.match(/class="flow-node flow-key"/g) || []).length, 1);
    assert.ok(svg.includes('var(--diagram-node,'));
    assert.ok(svg.includes('var(--diagram-highlight,'));
    assert.ok(svg.includes('var(--chart-axis,'));
    assert.ok(svg.includes('marker-end="url(#flow-arrow)"'));
});

test('VISUAL_RULES.inlineVisual 含 mermaid 速查与 echarts 模板（阶段 3）', () => {
    const text = VISUAL_RULES.inlineVisual;
    assert.ok(text.includes('## 10. mermaid 声明式图速查'));
    assert.ok(text.includes('xychart-beta'));
    assert.ok(text.includes('sankey-beta'));
    assert.ok(text.includes('## 11. echarts 声明式图表'));
    assert.ok(text.includes('禁止 rich 字段'));
    assert.ok(text.includes('/ mermaid / echarts / graph / wordcloud / model；写成其它语言'));
});

test('VISUAL_ROUTING 覆盖画图决策的主出口', () => {
    assert.ok(Array.isArray(VISUAL_ROUTING) && VISUAL_ROUTING.length >= 8);
    for (const row of VISUAL_ROUTING) {
        assert.equal(row.length, 2);
        assert.ok(row[0] && row[1]);
    }
});

test('svgSanitizeConfig 保留 foreignObject 的 HTML 集成点，同时仍禁执行型内容', () => {
    const cfg = svgSanitizeConfig();
    // 少任一项 mermaid 图就只剩空框：profile 缺 html → div/span 不在白名单；
    // 缺 ADD_TAGS → foreignObject 整体被删；缺 HTML_INTEGRATION_POINTS → 内层 div 被当非法 SVG 元素剥掉。
    assert.equal(cfg.USE_PROFILES.html, true);
    assert.equal(cfg.USE_PROFILES.svg, true);
    assert.ok(cfg.ADD_TAGS.includes('foreignObject'));
    assert.ok(cfg.ADD_TAGS.includes('style'));
    assert.equal(cfg.HTML_INTEGRATION_POINTS.foreignobject, true);
    for (const tag of ['script', 'iframe', 'object', 'embed', 'form', 'link']) {
        assert.ok(cfg.FORBID_TAGS.includes(tag), tag + ' 必须仍被禁止');
    }
    assert.ok(cfg.FORBID_ATTR.includes('srcdoc'));
    // extra 只追加不覆盖基础键
    const merged = svgSanitizeConfig({FORBID_ATTR: ['srcdoc', 'x']});
    assert.deepEqual(merged.FORBID_ATTR, ['srcdoc', 'x']);
    assert.ok(merged.ADD_TAGS.includes('foreignObject'));
    // 每次返回全新对象：DOMPurify 会按需改写传入配置，共享同一份会互相污染
    assert.notEqual(svgSanitizeConfig(), svgSanitizeConfig());
});
