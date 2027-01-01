// chart-render.ts 的纯逻辑测试：option 白名单校验、主题注入、强制边界。
// renderEchartsToSvg 依赖浏览器（window.echarts / SSR），由浏览器冒烟覆盖，不在 node --test 跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {applyThemeToOption, contrastRatio, enforceReadableText, validateEchartsOption} from '../../src/core/render/chart-render.ts';
import {resolveChartColors} from '../../src/core/render/visual-spec.ts';

const LIGHT_PALETTE = resolveChartColors(null, false);
const DARK_PALETTE = resolveChartColors(null, true);
const COLORS = LIGHT_PALETTE.colors;
const DARK = DARK_PALETTE.colors;

test('图表默认样式在两种主题下兼容显式值、堆叠柱和禁用网格', () => {
    for (const palette of [LIGHT_PALETTE, DARK_PALETTE]) {
        const data = applyThemeToOption({xAxis: {splitLine:false}, yAxis:{type:'value'}, series:[
            {type:'bar'}, {type:'bar', stack:'all'}, {type:'line', symbolSize:0, lineStyle:{width:4}},
            {type:'heatmap'}, {type:'pie', itemStyle:{borderRadius:0}}, {type:'scatter'}, {type:'radar'},
        ]}, palette);
        assert.equal(data.xAxis.splitLine, false);
        assert.equal(data.yAxis.splitLine.lineStyle.type, 'dashed');
        const [bar, stacked, line, heat, pie, scatter, radar] = data.series;
        assert.equal(bar.itemStyle.borderRadius, 5);
        assert.equal(stacked.itemStyle?.borderRadius, undefined);
        assert.equal(line.lineStyle.width, 4);
        assert.equal(line.symbolSize, 0);
        assert.equal(heat.itemStyle.borderColor, palette.colors.panel2);
        assert.equal(pie.itemStyle.borderRadius, 0);
        assert.equal(scatter.itemStyle.opacity, .82);
        assert.equal(radar.symbol, 'circle');
    }
});

test('validateEchartsOption 拒绝非 JSON / 非对象 / 超限', () => {
    assert.equal(validateEchartsOption('not json').ok, false);
    assert.equal(validateEchartsOption('[1,2]').ok, false);
    assert.equal(validateEchartsOption('42').ok, false);
    assert.equal(validateEchartsOption('').ok, false);
    assert.equal(validateEchartsOption(null).ok, false);
    // 嵌套过深
    // 深嵌套桩：逐层挂 child，用 any 表达「任意结构」
    let deep: any = {};
    let cursor = deep;
    for (let i = 0; i < 20; i++) { cursor.child = {}; cursor = cursor.child; }
    assert.equal(validateEchartsOption(JSON.stringify(deep)).ok, false);
    // 节点过多
    const huge = {data: []};
    for (let i = 0; i < 25000; i++) huge.data.push(i);
    assert.equal(validateEchartsOption(JSON.stringify(huge)).ok, false);
});

test('validateEchartsOption 放行字符串模板 formatter，拒绝 rich 与函数形态', () => {
    // 字符串模板是纯数据：ECharts 只做 {a}/{b}/{c} 占位符替换，不执行代码
    assert.equal(validateEchartsOption('{"xAxis":{"type":"category","axisLabel":{"formatter":"{value} 个"}}}').ok, true);
    assert.equal(validateEchartsOption('{"tooltip":{"formatter":"{b}: {c} 行"}}').ok, true);
    // rich 仍是 HTML 富文本入口，整禁
    assert.equal(validateEchartsOption('{"label":{"rich":{"a":{"b":1}}}}').ok, false);
    // 函数进不了 JSON，但模型常把函数源码当字符串塞进来（渲染出来也是乱文本）：拦下并给明确报错
    assert.equal(validateEchartsOption('{"series":[{"type":"bar","formatter":"function(x){return x}"}]}').ok, false);
    assert.equal(validateEchartsOption('{"series":[{"type":"bar","formatter":"(x)=>x"}]}').ok, false);
    assert.equal(validateEchartsOption('{"series":[{"type":"bar","formatter":"x => x"}]}').ok, false);
    assert.equal(validateEchartsOption('{"series":[{"type":"bar","formatter":123}]}').ok, false);
    assert.equal(validateEchartsOption('{"tooltip":{"valueFormatter":"()=>x"}}').ok, true);
});

test('validateEchartsOption 拒绝外链资源，放行正常 option', () => {
    assert.equal(validateEchartsOption('{"graphic":{"elements":[{"type":"image","style":{"image":"https://evil/x.png"}}]}}').ok, false);
    assert.equal(validateEchartsOption('{"graphic":{"elements":[{"type":"image","style":{"image":"//evil/x.png"}}]}}').ok, false);
    const ok = validateEchartsOption('{"xAxis":{"type":"category","data":["A","B"]},"yAxis":{"type":"value"},"series":[{"type":"bar","data":[1,2]}]}');
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.option.series[0].data, [1, 2]);
});

test('applyThemeToOption 强制关动画、透明背景、注入调色板与文本色', () => {
    for (const palette of [LIGHT_PALETTE, DARK_PALETTE]) {
        // option 是模型可给任意字段的 echarts 配置，主题注入会新增 animationDuration/textStyle 等键
        const option: any = {series: [{type: 'bar', data: [1]}], animation: true};
        applyThemeToOption(option, palette);
        assert.equal(option.animation, false);
        assert.equal(option.animationDuration, 0);
        assert.equal(option.backgroundColor, 'transparent');
        assert.equal(option.textStyle.color, palette.colors.text);
        assert.deepEqual(option.color, palette.series);
        assert.notEqual(option.color, palette.series, '配置与共享色板各自持有数组');
    }
    assert.notDeepEqual(LIGHT_PALETTE.series, DARK_PALETTE.series);
});

test('内置图表系列色与标签文字有足够对比度', () => {
    for (const palette of [LIGHT_PALETTE, DARK_PALETTE]) {
        for (const color of palette.series) {
            assert.ok(contrastRatio(color, palette.colors.chartOnSeries) >= 4.5, color);
        }
    }
});

test('applyThemeToOption 保留模型显式色值并解析 var(--x) 字符串', () => {
    const option = {
        color: ['#bd3985', 'var(--accent)'],
        textStyle: {color: '#ff0000'},
        series: [{type: 'pie', itemStyle: {color: 'var(--accent)'}, data: [{'name': 'A', 'value': 1}]}],
        xAxis: {axisLine: {lineStyle: {color: 'var(--border, #ccc)'}}},
        yAxis: {name: 'var(--unknown-var, #0aa)'},
    };
    applyThemeToOption(option, LIGHT_PALETTE);
    assert.deepEqual(option.color, ['#bd3985', COLORS.accent]);
    assert.equal(option.textStyle.color, '#ff0000', '模型显式指定的颜色不动');
    assert.equal(option.series[0].itemStyle.color, COLORS.accent);
    assert.equal(option.xAxis.axisLine.lineStyle.color, COLORS.border);
    assert.equal(option.yAxis.name, '#0aa', '未知变量取 var() 兜底值');
});

// —— 深色主题可读性（ECharts 6 默认配色是给白底设计的，直接搬到深色卡片上会翻车）——

test('applyThemeToOption 把坐标轴默认配色换成主题色', () => {
    const option: any = {
        xAxis: {type: 'value'},
        yAxis: {type: 'category', data: ['a']},
        series: [{type: 'bar', data: [1]}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    // 分类标签是名字（主信息）→ 正文色；数值刻度（次要信息）→ muted
    assert.equal(option.yAxis.axisLabel.color, DARK.text);
    assert.equal(option.xAxis.axisLabel.color, DARK.muted);
    assert.equal(option.xAxis.axisLine.lineStyle.color, DARK.chartAxis);
    assert.equal(option.xAxis.axisTick.lineStyle.color, DARK.chartAxis);
    assert.equal(option.xAxis.splitLine.lineStyle.color, DARK.chartGrid);
    assert.equal(option.xAxis.nameTextStyle.color, DARK.text);
});

test('applyThemeToOption 不给分类轴凭空造分割线', () => {
    const option: any = {xAxis: {type: 'category', data: ['a']}, yAxis: {type: 'value'}, series: []};
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.xAxis.splitLine, undefined, '分类轴默认不画分割线');
    assert.ok(option.yAxis.splitLine, '数值轴默认有分割线，只换色');
});

test('applyThemeToOption 外侧标签用正文色 + 卡片底色描边，内侧标签不动', () => {
    const option: any = {
        series: [
            {type: 'bar', data: [1], label: {show: true, position: 'right'}},
            {type: 'pie', data: [{name: 'A', value: 1}], label: {show: true, position: 'inside', color: '#fff'}},
        ],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.series[0].label.color, DARK.text);
    assert.equal(option.series[0].label.textBorderColor, DARK.panel2, '白描边在深色卡片上会糊成一团');
    assert.equal(option.series[1].label.color, '#fff', '内侧标签压在色块上，背景色未知，保持原样');
});

test('applyThemeToOption 剥掉静态 SVG 里无意义的交互配置', () => {
    const option: any = {
        tooltip: {trigger: 'axis'},
        dataZoom: [{type: 'slider', start: 0, end: 50}],
        toolbox: {feature: {saveAsImage: {}}},
        brush: {xAxisIndex: 0},
        timeline: {data: ['a']},
        xAxis: {type: 'category', data: ['a'], axisPointer: {type: 'shadow'}},
        yAxis: {type: 'value', axisPointer: {show: true}},
        series: [{type: 'line', data: [1]}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    for (const key of ['tooltip', 'dataZoom', 'toolbox', 'brush', 'timeline']) {
        assert.equal(key in option, false, key + ' 应被剥掉');
    }
    assert.equal('axisPointer' in option.xAxis, false, '坐标轴上的 axisPointer 一并剥掉');
    assert.equal('axisPointer' in option.yAxis, false);
    assert.deepEqual(option.xAxis.data, ['a'], '轴本身保留');
});

test('applyThemeToOption 把 markLine 标签移进网格内侧并换成主题色', () => {
    // 实测（ECharts 6.1.0 SSR，640×360）：markLine 标签默认 position='end' 落在网格右边界之外，
    // 从 x=619 起向右延伸、只剩 21px，"ai-panel 守卫基线 8000" 被裁成 "ai-p"。
    const option: any = {
        series: [{type: 'line', data: [1, 2], markLine: {data: [{yAxis: 1.5, name: '基线 1.5'}]}}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    const label = option.series[0].markLine.label;
    assert.equal(label.position, 'insideEndTop');
    assert.equal(label.color, DARK.text);
    assert.equal(label.textBorderColor, DARK.panel2, '默认白描边在深色卡片上会糊成一团');
});

test('applyThemeToOption markLine 保留模型显式位置，data[i].label 同样体检', () => {
    const option: any = {
        series: [{
            type: 'line', data: [1, 2],
            markLine: {label: {position: 'insideMiddleTop'}, data: [{yAxis: 1.5, label: {color: '#333'}}]},
        }],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.series[0].markLine.label.position, 'insideMiddleTop');
    assert.equal(option.series[0].markLine.data[0].label.color, DARK.text, '深色主题下 #333 不可读 → 换正文色');
});

test('applyThemeToOption markPoint 标签用系列色上的字色，不挪位置', () => {
    const option: any = {
        series: [{
            type: 'line', data: [1, 2],
            markPoint: {symbolSize: 34, label: {formatter: '{c}', fontSize: 11}, data: [{type: 'max'}]},
        }],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.series[0].markPoint.label.color, DARK.chartOnSeries, '默认 #333 压在系列色水滴上看不清');
    assert.equal(option.series[0].markPoint.label.position, undefined, 'markPoint 标签仍压在色块内');
});

test('applyThemeToOption 给默认显示标签的图型（sankey 等）建出 label 并注入主题色', () => {
    // 实测：桑基图默认就显示节点名，模型没写 label 对象时默认 #333 深灰字原样留在深色卡片上
    const option: any = {
        series: [{type: 'sankey', data: [{name: 'A'}, {name: 'B'}], links: [{source: 'A', target: 'B', value: 1}]}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.ok(option.series[0].label, '默认显示标签的图型必须建出 label');
    assert.equal(option.series[0].label.color, DARK.text);
    // 不默认显示标签的图型不凭空造 label
    const bar: any = {series: [{type: 'bar', data: [1]}]};
    applyThemeToOption(bar, DARK_PALETTE);
    assert.equal(bar.series[0].label, undefined, 'bar 默认不显示标签，不该被建出来');
});

test('applyThemeToOption 给雷达系列补可见的填充色', () => {
    const option: any = {
        radar: {indicator: [{name: 'A', max: 100}, {name: 'B', max: 100}]},
        series: [{type: 'radar', data: [{value: [80, 60]}]}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    const fill = option.series[0].areaStyle.color;
    assert.match(fill, /^#[0-9a-f]{8}$/i, '系列色 + 透明度');
    assert.equal(fill.slice(7), '47', '0.28 alpha → 0x47');
});

test('applyThemeToOption 图例与标题文字走主题色', () => {
    const option: any = {
        title: {text: '标题', subtext: '副标题'},
        legend: {data: ['A']},
        series: [],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.title.textStyle.color, DARK.text);
    assert.equal(option.title.subtextStyle.color, DARK.muted);
    assert.equal(option.legend.textStyle.color, DARK.text);
});

test('applyThemeToOption 把浅底专用色（#333）在深色主题上换成正文色', () => {
    const option = {
        xAxis: {type: 'category', data: ['a'], axisLabel: {color: '#333'}},
        yAxis: {type: 'value'},
        series: [{type: 'bar', data: [1], label: {show: true, position: 'right', color: '#333'}}],
    };
    applyThemeToOption(option, DARK_PALETTE);
    assert.equal(option.xAxis.axisLabel.color, DARK.text, '深色主题下 #333 不可读 → 换正文色');
    assert.equal(option.series[0].label.color, DARK.text);

    const lightOption = {
        xAxis: {type: 'category', data: ['a'], axisLabel: {color: '#333'}},
        yAxis: {type: 'value'},
        series: [{type: 'bar', data: [1], label: {show: true, position: 'right', color: '#333'}}],
    };
    applyThemeToOption(lightOption, LIGHT_PALETTE);
    assert.equal(lightOption.xAxis.axisLabel.color, '#333', '浅色主题下 #333 够清楚 → 保留模型的选择');
    assert.equal(lightOption.series[0].label.color, '#333');
});

test('contrastRatio 认得 hex / rgb / 短写法', () => {
    assert.equal(Math.round(contrastRatio('#000000', '#ffffff')), 21);
    assert.equal(Math.round(contrastRatio('#fff', '#fff')), 1);
    assert.ok(Math.abs(contrastRatio('rgb(0, 0, 0)', '#ffffff') - 21) < 0.01);
    assert.equal(contrastRatio('not-a-color', '#fff'), null);
});

test('enforceReadableText 对比度不足时换兜底色，够清楚时不动', () => {
    const node = {color: '#333'};
    enforceReadableText(node, 'color', DARK, DARK.text);
    assert.equal(node.color, DARK.text);
    const ok = {color: '#bcbec4'};
    enforceReadableText(ok, 'color', DARK, DARK.text);
    assert.equal(ok.color, '#bcbec4');
});
