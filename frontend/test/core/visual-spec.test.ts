// visual-spec.ts 的纯逻辑测试：SHADOW_STYLE 生成、预算值、主题色兜底与图表配色。
// resolveThemeColors 依赖 DOM 的分支在 node --test 里走不到（无 document），正好覆盖兜底路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMermaidConfig} from '../../src/core/render/mermaid-render.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';
import {
    SHADOW_STYLE,
    VISUAL_BUDGET,
    VISUAL_ROUTING,
    VISUAL_RULES,
    VISUAL_TOKENS,
    resolveChartColors,
    resolveThemeColors,
    svgSanitizeConfig,
    visualCore,
} from '../../src/core/render/visual-spec.ts';

test('SHADOW_STYLE 承载主题映射、宿主兼容层与九色身份', () => {
    const style = SHADOW_STYLE;
    // :host 块先给出文字色与字体（不铺底色：围栏卡片本身透明），随后是映射与兜底声明，最后闭合。
    assert.ok(style.startsWith(':host{display:block;background:transparent;color:var(--text,#1f2328);'));
    assert.ok(style.includes('font:13px/1.6 var(--font-sans,system-ui,"Segoe UI",sans-serif);'));
    // 历史 --color-* 别名继续保留（旧卡片依赖）
    assert.ok(style.includes('--color-text-primary:var(--text,#1f2328);'));
    assert.ok(style.includes('--color-border-secondary:var(--border,rgba(0,0,0,.24));'));
    // 宿主语义名（照抄 WorkBuddy widget 规范）
    for (const [alias, variable] of VISUAL_TOKENS.hostAlias) {
        assert.ok(style.includes(alias + ':var(' + variable), alias + ' 必须映射到 ' + variable);
    }
    // 宿主次级面走 --surface-muted，不覆盖应用的 --muted（文字语义）
    assert.ok(style.includes('--surface-muted:var(--panel,'));
    assert.ok(style.includes('--status-danger-surface:var(--danger-weak,'));
    // 常见自造名接住到语义槽，避免落到 var() 的浅色兜底
    assert.ok(style.includes('--text-1:var(--text,'));
    assert.ok(style.includes('--bg-2:var(--panel,'));
    // 宿主预置类与九色身份
    assert.ok(style.includes('.t{font:400 14px/1.4 var(--font-sans'));
    assert.ok(style.includes('.arr{fill:none;stroke:var(--muted)'));
    assert.ok(style.includes('marker-end:url(#arrowhead)'));
    for (const [name, n] of VISUAL_TOKENS.nodeIdentities) {
        assert.ok(style.includes('.c-' + name + '{--node-bg:color-mix(in srgb,var(--viz-series-' + n + ') 16%,var(--panel2))'));
        assert.ok(style.includes('--node-border:color-mix(in srgb,var(--viz-series-' + n + ') 45%,var(--border))'));
    }
});

test('内置明暗主题都提供九色 --viz-series-1…9', () => {
    for (const id of ['light', 'dark']) {
        const theme = BUILTIN_UI_THEMES.find(item => item.id === id);
        assert.ok(theme, id + ' 主题必须存在');
        for (let n = 1; n <= 9; n++) {
            const value = theme.vars['--viz-series-' + n];
            assert.match(String(value || ''), /^#[0-9a-f]{6}$/i, id + ' 缺 --viz-series-' + n);
        }
    }
    // 九色槽各自不同，避免两个身份撞成一个颜色
    const light = BUILTIN_UI_THEMES.find(item => item.id === 'light').vars;
    const values = Array.from({length: 9}, (_, i) => String(light['--viz-series-' + (i + 1)]).toLowerCase());
    assert.equal(new Set(values).size, 9);
});

test('VISUAL_BUDGET 数值与历史限额一致', () => {
    assert.equal(VISUAL_BUDGET.maxWidgetChars, 200 * 1024);
    assert.equal(VISUAL_BUDGET.maxPerMessage, 32);
    assert.equal(VISUAL_BUDGET.maxPerMessageRecommended, 3);
    assert.equal(VISUAL_BUDGET.maxCssChars, 24 * 1024);
    assert.equal(VISUAL_BUDGET.svgMaxHeight, 'min(1080px,200vh)');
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
    assert.ok(text.includes('单条上限 ' + VISUAL_BUDGET.maxPerMessage + ' 张，单块上限 ' + (VISUAL_BUDGET.maxWidgetChars / 1024) + ' KB'));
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
    assert.ok(text.includes('sankey-beta 支持中文节点名'));
    assert.ok(!text.includes('不支持中文节点名'));
    assert.ok(text.includes('## 11. echarts 声明式图表'));
    assert.ok(text.includes('禁止 rich 字段'));
    assert.ok(text.includes('/ mermaid / echarts / plot / plot3d / graph / wordcloud / model / gallery；写成其它语言'));
    assert.ok(text.includes('## 16. 多图围栏（```gallery，一个围栏并列引用多张图片）'));
    assert.ok(text.includes('```gallery grid cols=3 rows=2'));
});

test('VISUAL_ROUTING 覆盖画图决策的主出口', () => {
    assert.ok(Array.isArray(VISUAL_ROUTING) && VISUAL_ROUTING.length >= 8);
    for (const row of VISUAL_ROUTING) {
        assert.equal(row.length, 2);
        assert.ok(row[0] && row[1]);
    }
});

test('VISUAL_RULES 分两层：core 常驻聊天会话，onDemand 按需加载，合起来是完整技能', () => {
    const {core, onDemand, inlineVisual, templates} = VISUAL_RULES;
    // core：判定 + 表达方式 + 写法 + 硬边界 + 主题变量 + 内容规则；不带模板与各图型速查
    for (const anchor of ['宁可多画', '拿不准的时候，倾向画', '这份清单不是门槛', '场景 / 意象 / 体会',
        '用户本人在倾诉情绪的时候', '## 2. 可以用的表达方式（选哪种由你按内容决定）', '```gallery', 'generate_image',
        '## 3. 围栏怎么写', '## 5. 颜色必须跟主题走', '## 8. 内容规则', '## 9. 常见错误', '最小 SVG 骨架']) {
        assert.ok(core.includes(anchor), '常驻层缺少：' + anchor);
    }
    for (const gone of ['## 7. 模板', '## 10. mermaid 声明式图速查', '## 11. echarts 声明式图表', '## 16. 多图围栏']) {
        assert.ok(!core.includes(gone), '常驻层不应带按需内容：' + gone);
    }
    // onDemand：模板 + 速查，不带判定
    assert.ok(onDemand.startsWith('## 7. 模板'), '按需层从模板开始');
    assert.ok(onDemand.includes('## 10. mermaid 声明式图速查') && onDemand.includes('## 16. 多图围栏'));
    assert.ok(!onDemand.includes('## 1. 什么时候画'));
    assert.equal(templates, onDemand.slice(0, templates.length));
    // 完整技能 = core 的表头 + 模板 + core 的表尾 + 速查；core 的两段都逐字出现在完整技能里
    // （head 是 core 里「## 8. 内容规则」之前的部分，末尾多一个与表尾拼接的换行，比较时去掉）
    const head = core.slice(0, core.indexOf('## 8. 内容规则'));
    const tail = core.slice(core.indexOf('## 8. 内容规则'));
    assert.ok(inlineVisual.startsWith(head), '完整技能以 core 的表头开头');
    assert.ok(inlineVisual.includes(tail), '完整技能含 core 的表尾');
    assert.equal(inlineVisual, head.slice(0, -1) + '\n\n' + templates + '\n\n' + tail + '\n\n' + onDemand.slice(templates.length + 2));
    // 体积：常驻层明显小于完整技能（完整技能约 5.1K token，常驻层控制在三分之二以内）
    const chars = (text: string) => Array.from(text).length;
    assert.ok(chars(core) * 2 < chars(inlineVisual) + chars(core), '常驻层不应接近完整技能的体积');
});

test('配图三档：判定一节各有一份，较多档是默认；适中 / 较少只换判定，其余各节共用', () => {
    assert.equal(visualCore('rich'), VISUAL_RULES.core, '较多档就是默认常驻层');
    const normal = visualCore('normal');
    const sparse = visualCore('sparse');
    assert.ok(normal.includes('这一档画得克制些') && normal.includes('通常一张'));
    assert.ok(sparse.includes('这一档以文字为主') && sparse.includes('至多一张'));
    for (const text of [normal, sparse]) {
        assert.ok(text.startsWith('# 内联可视化（inline-visual）'), '标题与较多档一致');
        for (const shared of ['## 2. 可以用的表达方式（选哪种由你按内容决定）', '## 5. 颜色必须跟主题走', '## 9. 常见错误', '最小 SVG 骨架']) {
            assert.ok(text.includes(shared), '其余各节共用：' + shared);
        }
        assert.ok(!text.includes('拿不准的时候，倾向画') && !text.includes('宁可多画'), '另两档不带较多档的鼓励语');
        assert.ok(!text.includes('## 7. 模板'), '按需内容不进常驻层');
        // 三档都不规定用哪种围栏：判定里不出现「关系 → mermaid」这类映射
        assert.ok(!/→ ```(svg|mermaid|echarts|html)/.test(text.slice(0, text.indexOf('## 2. 可以用的表达方式'))));
    }
    assert.equal(visualCore('bogus' as any), VISUAL_RULES.core, '未知档位回落较多');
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
