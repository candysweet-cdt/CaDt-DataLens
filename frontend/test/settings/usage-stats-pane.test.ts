// usage-stats-pane.test.ts —— 使用统计面板布局的接线守卫。
//
// 背景（用户实测）：使用统计作为「应用页面」标签页打开后，
// 各板块（Token 活动 / 趋势 / 模型用量 / 请求日志）上下紧贴、没有间距。
// 根因：板块间距靠 .us-root 的 flex gap，但骨架只往 host 里塞 .us-card，
// 没给 host 加 .us-root——应用页面宿主是 .apppage-root（无此 class），设置页旧宿主
// 是 #usage-stats-root（也无此 class），两处都拿不到 gap 布局。
//
// 修复契约：
// · mountSkeleton 必须给 host 加 .us-root（组件自带样式，不依赖宿主 class）；
// · 卸载函数必须移除 .us-root（关标签后不留残留 class）；
// · .us-root CSS 必须有 flex column + gap 提供板块间距。
//
// 追加：趋势/环形图宽度变化不重建。根因是只监听 window.resize，
// 而侧栏展开/收起、编辑器分栏拖动、标签页宽度变化都不派发 window.resize。
// 修复用 ResizeObserver 直接观察两个图表容器，window.resize 仅作宿主不派发 RO 的兜底。
// 守卫：mountSkeleton 必须 observe 两个容器 + 保留 window.resize；
// 卸载必须 disconnect RO + removeEventListener（对称解绑，避免重挂重复绑定）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {predictionReviewExport} from '../../src/settings/panes/prediction-stats.ts';

test('预测评价导出覆盖所有匹配页，默认不含原句，额外字段不透传',()=>{
    const reviews=Array.from({length:9},(_,i)=>({id:'private-id',reason:i<6?'exact':'intent',text:'示例原句',sessionId:'private-session',model:'demo',outcome:'direct'}));
    const snap:any={range:'7d',generatedAt:123,reviews};
    const data=predictionReviewExport(snap);
    assert.equal(data.count,9);
    assert.equal(data.items[0].predictionChars,4);
    assert.doesNotMatch(JSON.stringify(data),/示例原句|private-/);
    const selected=predictionReviewExport(snap,'exact',true);
    assert.equal(selected.count,6);
    assert.equal(selected.items[0].text,'示例原句');
    assert.doesNotMatch(JSON.stringify(selected),/private-|intent/);
    assert.equal(predictionReviewExport(snap,'close').count,0);
});

const srcRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const paneSrc = readFileSync(join(srcRoot, 'settings/panes/settings-pane-usage-stats.ts'), 'utf8');
const cssSrc = readAllStyles();

function sliceFunction(text, signature) {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到函数：' + signature);
    const rest = text.slice(start + signature.length);
    const next = /\n    function [A-Za-z_]|\nfunction [A-Za-z_]/.exec(rest);
    return signature + (next ? rest.slice(0, next.index) : rest);
}

test('mountSkeleton 给 host 加 .us-root class（板块间距的来源）', () => {
    const body = sliceFunction(paneSrc, 'function mountSkeleton(host?: any)');
    assert.ok(body.includes("host.classList.add('us-root')"),
        'mountSkeleton 必须给 host 加 .us-root，否则 .us-root 的 flex gap 不生效、板块紧贴');
    // 加 class 必须在 innerHTML 之前（骨架内容依赖父容器的 gap 布局）
    const addAt = body.indexOf("host.classList.add('us-root')");
    const htmlAt = body.indexOf('host.innerHTML');
    assert.ok(addAt >= 0 && htmlAt >= 0 && addAt < htmlAt,
        '.us-root 必须在写入骨架前加上');
});

test('卸载函数移除 .us-root class', () => {
    // mount 返回的卸载函数里必须清理 hostEl 上的 .us-root
    const mountBody = sliceFunction(paneSrc, 'function mount(host?: any)');
    assert.ok(mountBody.includes("hostEl.classList.remove('us-root')"),
        '关标签卸载时必须移除 .us-root，避免 host 复用时残留 class');
});

test('.us-root CSS 提供 flex column + gap 板块间距', () => {
    // 行首匹配（排除 .apppage-root > .us-root 的重置规则）
    const m = /^\.us-root\s*\{([^}]*)\}/m.exec(cssSrc);
    assert.ok(m, 'style.css 必须有 .us-root 规则（板块间距靠它）');
    assert.ok(/display:\s*flex/.test(m[1]), '.us-root 必须是 flex 容器');
    assert.ok(/flex-direction:\s*column/.test(m[1]), '.us-root 必须是纵向排列');
    assert.ok(/gap:\s*\d+px/.test(m[1]), '.us-root 必须有 gap 提供板块间距');
    // 负向断言：us-root 加在宿主 .apppage-root 身上（同节点合并），自带 padding 会在同特异性
    // 下因声明更晚压掉宿主内边距，整页贴边（用户实测）。留白统一由宿主给。
    assert.ok(!/padding/.test(m[1]), '.us-root 不得自带 padding（会压掉 .apppage-root 的内边距，整页贴边）');
});

test('图表容器宽度变化用 ResizeObserver 观察（不依赖 window.resize）', () => {
    const body = sliceFunction(paneSrc, 'function mountSkeleton(host?: any)');
    assert.ok(/new ResizeObserver\(/.test(body),
        'mountSkeleton 必须用 ResizeObserver 观察图表容器，否则侧栏/分栏/标签页宽度变化不会触发图表重建');
    // 两个图表容器都要观察：趋势图 us-trend + 环形图 us-donut
    assert.ok(/\.observe\(trendEl\)/.test(body), '必须观察趋势图容器 us-trend');
    assert.ok(/\.observe\(donutEl\)/.test(body), '必须观察环形图容器 us-donut');
    // window.resize 兜底保留（部分宿主不派发 RO 回调）
    assert.ok(/addEventListener\('resize',\s*scheduleChartResize\)/.test(body),
        '保留 window.resize 兜底，且复用 scheduleChartResize 与 RO 共用 debounce');
});

test('卸载时对称解绑 resize 监听与 RO（避免重挂重复绑定/实例泄漏）', () => {
    const mountBody = sliceFunction(paneSrc, 'function mount(host?: any)');
    assert.ok(/chartResizeObserver\.disconnect\(\)/.test(mountBody),
        '卸载必须 disconnect ResizeObserver，否则图表容器与实例一起泄漏');
    assert.ok(/removeEventListener\('resize',\s*scheduleChartResize\)/.test(mountBody),
        '卸载必须移除 window.resize 监听（与绑定对称），否则再次 mount 会重复绑定');
    assert.ok(/state\.resizeBound = false/.test(mountBody),
        '卸载必须重置 resizeBound，否则下次 mount 跳过绑定');
});

test('.apppage-root 宿主统一给内边距、宽度收住并整体居中', () => {
    const m = /^\.apppage-root\s*\{([^}]*)\}/m.exec(cssSrc);
    assert.ok(m, 'style.css 必须有 .apppage-root 宿主规则');
    assert.ok(/padding:\s*\d+px/.test(m[1]), '宿主必须给内边距（各页骨架不得自带，见上一条）');
    assert.ok(/max-width:\s*\d+px/.test(m[1]), '宿主必须收住版面宽度');
    assert.ok(/margin:\s*0\s+auto/.test(m[1]), '宿主必须 margin auto 整体居中（2026-11-22 用户反馈：左对齐难看）');
});

test('请求日志「每页条数」挂载统一下拉的完整控件', () => {
    const body = sliceFunction(paneSrc, 'function bindLogPager()');
    assert.match(body, /const \{element\} = createSelect\(/);
    assert.match(body, /host\.append\(prefix, element, suffix\)/);
});

test('热力图整体居中（safe center，溢出仍可靠左滚动）', () => {
    const m = /\.us-heatmap\s*\{([^}]*)\}/.exec(cssSrc);
    assert.ok(m, 'style.css 必须有 .us-heatmap 规则');
    assert.ok(/align-items:\s*safe\s+center/.test(m[1]),
        '热力图须用 align-items: safe center 居中：空间够时居中，溢出时靠左不裁切首列（普通 center 会裁掉左侧且滚不到）');
});

test('骨架含单模型趋势板块与第三个图表容器', () => {
    const body = sliceFunction(paneSrc, 'function mountSkeleton(host?: any)');
    assert.ok(body.includes('id="us-model-picker"'), '骨架必须有单模型选择器容器 us-model-picker');
    assert.ok(body.includes('id="us-model-totals"'), '骨架必须有单模型总量信息容器 us-model-totals');
    assert.ok(body.includes('id="us-model-trend"'), '骨架必须有单模型趋势图容器 us-model-trend');
    // 板块顺序：单模型趋势在模型用量之后、请求日志之前
    const modelIdx = body.indexOf('id="us-model-list"');
    const singleIdx = body.indexOf('id="us-model-trend"');
    const logIdx = body.indexOf('id="us-log-body"');
    assert.ok(modelIdx > 0 && singleIdx > modelIdx && logIdx > singleIdx,
        '单模型趋势板块须位于「模型用量」与「请求日志」之间');
});

test('单模型趋势图纳入 ResizeObserver 观察', () => {
    const body = sliceFunction(paneSrc, 'function mountSkeleton(host?: any)');
    assert.ok(/\.observe\(modelTrendEl\)/.test(body),
        'ResizeObserver 必须观察单模型趋势容器 us-model-trend');
});

test('disposeCharts 释放三个 ECharts 实例', () => {
    const body = sliceFunction(paneSrc, 'function disposeCharts()');
    assert.ok(/modelTrendChart\.dispose\(\)/.test(body),
        'disposeCharts 必须释放单模型趋势图实例，否则关标签后实例泄漏');
});

test('单模型趋势图随所选模型与范围重绘', () => {
    const body = sliceFunction(paneSrc, 'function buildSingleModelTrendOption(snap?: any, colors?: any)');
    assert.ok(/buildSingleModelTrend\(/.test(body), '选项必须用 buildSingleModelTrend 取逐日序列');
    assert.ok(/snapshotRangeDays\(state\.range\)/.test(body), '窗口天数必须跟随范围切换（含 24 小时按 1 天）');
    assert.ok(/areaStyle/.test(body), '单模型趋势须是面积折线');
});

test('范围分段含「24 小时」，且快照按 24h 滚动窗口取数', () => {
    assert.ok(/key: '24h', label: '24 小时'/.test(paneSrc), 'RANGE_MODES 必须包含「24 小时」');
    const modelSrc = readFileSync(join(srcRoot, 'settings/panes/usage-stats-model.ts'), 'utf8');
    assert.ok(/range === '24h'\) return 1/.test(modelSrc), '24h 范围按 1 天窗口计');
});

test('「24 小时」趋势画逐小时折线而非单日孤点（标题与 tooltip 同步）', () => {
    assert.ok(paneSrc.includes('id="us-trend-title"'), '每日趋势标题须带 id 以便「24 小时」切换文案');
    assert.ok(/renderTrendTitle\(\)/.test(sliceFunction(paneSrc, 'function renderAll()')),
        'renderAll 须刷新趋势卡标题（24 小时 → 按小时）');
    const trendBody = sliceFunction(paneSrc, 'function buildTrendOption(snap?: any, colors?: any)');
    assert.ok(/buildHourlyTrendModel\(snap\.hourlyUsage/.test(trendBody),
        '24 小时范围趋势图必须用 buildHourlyTrendModel 画逐小时数据');
    const singleBody = sliceFunction(paneSrc, 'function buildSingleModelTrendOption(snap?: any, colors?: any)');
    assert.ok(/buildSingleModelHourlyTrend\(snap\.hourlyUsage/.test(singleBody),
        '24 小时范围单模型趋势也必须按小时取数');
});

test('单模型趋势下拉开启搜索并展示范围内全部模型', () => {
    const body = sliceFunction(paneSrc, 'function renderModelPicker(snap?: any)');
    assert.ok(/searchable:\s*true/.test(body), '单模型下拉必须开启 searchable');
    assert.ok(!/slice\(/.test(body), '模型候选不得截断成前几个，必须保留范围内全部模型');
    assert.ok(paneSrc.includes("id=\"us-model-trend-sub\""), '单模型趋势头部须显示范围内模型数量');
});

test('用量分布支持点击图例条目开关扇区绘制（含圆环点击与一键恢复）', () => {
    const listBody = sliceFunction(paneSrc, 'function renderModels(snap?: any)');
    assert.ok(/buildDonutSlices\(dimensionRows\(snap\)/.test(listBody), '图例列表须用 buildDonutSlices 拿开关状态');
    assert.ok(listBody.includes('createMarkerButton('), '图例行按钮外壳走 createMarkerButton 工厂');
    assert.ok(/onClick:\s*\(\)\s*=>\s*toggleSliceHidden\(item\.key\)/.test(listBody),
        '点击图例行必须切换该条目的圆环绘制开关');
    assert.ok(listBody.includes('us-model-reset') && listBody.includes('createButton('),
        '存在关闭项时须给一键恢复按钮（经 createButton 工厂）');
    const optionBody = sliceFunction(paneSrc, 'function buildDonutOption(snap?: any, colors?: any)');
    assert.ok(/visible\.map\(/.test(optionBody) && !/data: all\.map\(/.test(optionBody),
        '圆环 series.data 只画 visible 切片（被关掉的扇区不上图）');
    assert.ok(/itemStyle:\s*\{color: SERIES_COLORS\[item\.colorIndex/.test(optionBody),
        '扇区颜色须按固定 colorIndex 绑定，避免隐藏大项后其余扇区变色');
    assert.ok(/bindDonutClick\(\)/.test(sliceFunction(paneSrc, 'function renderCharts(snap?: any)')),
        '圆环本身点击扇区也可关闭该切片');
});

test('请求日志：传输指标与首字相邻、空行跨全表且窄窗只横滚表格', () => {
    const head = paneSrc.match(/<table class="us-log-table">[\s\S]*?<\/thead>/)?.[0] ?? '';
    assert.match(head, /实际传输[\s\S]+连接[\s\S]+发送大小[\s\S]+首字/);
    assert.equal((head.match(/<th\b/g) || []).length, 16);
    const row = sliceFunction(paneSrc, 'function buildLogRow(item?: any)');
    assert.match(row, /formatRequestTransport\(item\)/);
    assert.match(row, /row\.append\([\s\S]+transfer\.transport[\s\S]+transfer\.connection[\s\S]+sizeCell[\s\S]+formatTtft/);
    assert.match(paneSrc, /cell\.colSpan = .*\.cells\.length/);
    assert.match(cssSrc, /\.us-log-scroll\s*\{[^}]*overflow-x:\s*auto/);
});

test('请求日志带模型/关键字/时间范围筛选且传后端', () => {
    const skeleton = sliceFunction(paneSrc, 'function mountSkeleton(host?: any)');
    for (const id of ['us-log-range-filter', 'us-log-kind-filter', 'us-log-model-filter', 'us-log-query-filter', 'us-log-reset']) {
        assert.ok(skeleton.includes(`id="${id}"`), '骨架缺筛选控件容器 ' + id);
    }
    const bindBody = sliceFunction(paneSrc, 'function bindLogFilters()');
    assert.ok(/searchable:\s*true/.test(bindBody), '日志模型筛选下拉必须可搜索');
    assert.ok(/debounce|setTimeout/.test(bindBody), '关键字输入须防抖后再查库');
    const loadBody = sliceFunction(paneSrc, 'async function loadRequests()');
    assert.ok(/JSON\.stringify\(filter\)/.test(loadBody), '请求日志查询须把筛选条件传给后端');
});


test('打开面板只读库不自动扫 JSONL，JSONL 同步仅由手动刷新按钮触发', () => {
    const openBody = sliceFunction(paneSrc, 'async function renderUsageStatsPane()');
    assert.ok(!openBody.includes('runSync(') && !openBody.includes('AIUsageStatsSync'),
        '打开面板不得自动触发 JSONL 增量同步');
    assert.ok(paneSrc.includes("addEventListener('click', () => void reload(true))"),
        '手动刷新按钮必须走 reload(true) 触发同步');
});

test('请求日志对本地估算行给出轻量 [估] 标记与口径提示（汇总卡片不加 ~）', () => {
    const rowBody = sliceFunction(paneSrc, 'function buildLogRow(item?: any)');
    assert.ok(rowBody.includes('item.usageEstimated'), 'buildLogRow 须读取后端 usageEstimated 标记');
    assert.ok(rowBody.includes("' [估]'"), '估算行模型列须带 [估] 轻量标记');
    assert.ok(rowBody.includes('LOG_TIPS.usageEstimated'), '估算行悬停须说明本地估算口径');
});
