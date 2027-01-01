import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    HEATMAP_WEEKS,
    buildDonutSlices,
    buildHeatmapModel,
    buildHeatmapWeeks,
    buildHourlyTrendModel,
    buildSingleModelHourlyTrend,
    buildSingleModelTotals,
    buildSingleModelTrend,
    buildTrendModel,
    dayKeyOf,
    emptySingleModelTotals,
    emptySnapshot,
    filledRows,
    formatChatDuration,
    formatHitRate,
    formatRequestSpeed,
    formatRequestTime,
    formatRequestTransport,
    formatSharePercent,
    formatStatusCode,
    formatTokenCount,
    formatTokenExact,
    formatTtft,
    heatmapLevel,
    hourRangeLabel,
    isUsageMissing,
    monthLabels,
    parseDayKey,
    requestCacheHitRate,
    requestNewInputTokens,
    sliceDailyModels,
    snapshotRangeDays,
    snapshotRangeLabel,
    splitModelSlices,
} from '../../src/settings/panes/usage-stats-model.ts';

test('formatTokenCount 紧凑单位', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(999), '999');
    assert.equal(formatTokenCount(1000), '1K');
    assert.equal(formatTokenCount(1234), '1.2K');
    assert.equal(formatTokenCount(1_500_000), '1.5M');
    assert.equal(formatTokenCount(999_000), '999K');
    assert.equal(formatTokenCount(999_999), '1M'); // 别显示 1000K
    assert.equal(formatTokenCount(150_000_000), '1.5亿');
    assert.equal(formatTokenCount(2_400_000_000), '24亿');
    assert.equal(formatTokenCount(-5), '0');
    assert.equal(formatTokenCount('x'), '0');
});

test('formatTokenExact 千分位', () => {
    assert.equal(formatTokenExact(0), '0');
    assert.equal(formatTokenExact(1234567), '1,234,567');
    assert.equal(formatTokenExact(-1), '0');
});

test('formatChatDuration 两单位口径', () => {
    assert.equal(formatChatDuration(0), '—');
    assert.equal(formatChatDuration(500), '<1s');
    assert.equal(formatChatDuration(30_000), '30s');
    assert.equal(formatChatDuration(45 * 60_000), '45m');
    assert.equal(formatChatDuration((2 * 60 + 13) * 60_000), '2h13m');
    assert.equal(formatChatDuration(3 * 60 * 60_000), '3h');
    assert.equal(formatChatDuration((3 * 24 + 2) * 60 * 60_000), '3d2h');
});

test('formatSharePercent', () => {
    assert.equal(formatSharePercent(0), '0%');
    assert.equal(formatSharePercent(0.004), '<1%');
    assert.equal(formatSharePercent(0.123), '12%');
    assert.equal(formatSharePercent(0.1234), '12%');
    assert.equal(formatSharePercent(0.0123), '1.2%');
    assert.equal(formatSharePercent(1), '100%');
});

test('parseDayKey 按本地日历解析（不偏移一天）', () => {
    const date = parseDayKey('2026-11-19');
    assert.equal(date.getFullYear(), 2026);
    assert.equal(date.getMonth(), 10);
    assert.equal(date.getDate(), 19);
    assert.equal(dayKeyOf(date), '2026-11-19');
    assert.equal(parseDayKey('bad'), null);
});

test('heatmapLevel 四档阈值', () => {
    assert.equal(heatmapLevel(0, 100), 0);
    assert.equal(heatmapLevel(10, 100), 1);
    assert.equal(heatmapLevel(30, 100), 2);
    assert.equal(heatmapLevel(60, 100), 3);
    assert.equal(heatmapLevel(80, 100), 4);
    assert.equal(heatmapLevel(10, 0), 1);
});

test('filledRows 按比例填格', () => {
    assert.equal(filledRows(0, 100), 0);
    assert.equal(filledRows(1, 100), 1);
    assert.equal(filledRows(50, 100), 4);
    assert.equal(filledRows(100, 100), 7);
    assert.equal(filledRows(100, 0), 0);
});

test('buildHeatmapWeeks 53 周、周日开头、按日期取数', () => {
    const weeks = buildHeatmapWeeks(
        [{date: '2026-11-19', tokens: 123, requests: 2}, {date: '2026-11-18', tokens: 50, requests: 1}],
        '2026-11-19',
    );
    assert.equal(weeks.length, HEATMAP_WEEKS);
    const last = weeks[weeks.length - 1];
    assert.equal(last.days.length, 7);
    assert.equal(last.days[0].date, '2026-11-15'); // 是周日
    assert.equal(last.days[4].date, '2026-11-19');
    assert.equal(last.days[4].tokens, 123);
    assert.equal(last.days[4].requests, 2);
    assert.equal(last.days[3].tokens, 50);
    assert.equal(last.days[6].date, '2026-11-21');
    // 第一周与最后一周相差 52 周
    assert.equal(weeks[0].days[0].date, '2025-11-16');
});

test('buildHeatmapModel daily/weekly/cumulative', () => {
    const days = [
        {date: '2026-11-16', tokens: 10, requests: 1},
        {date: '2026-11-17', tokens: 0, requests: 0},
        {date: '2026-11-18', tokens: 20, requests: 1},
        {date: '2026-11-19', tokens: 40, requests: 2},
    ];
    const daily = buildHeatmapModel(days, '2026-11-19', 'daily');
    assert.equal(daily.mode, 'daily');
    const lastDaily = daily.weeks[daily.weeks.length - 1];
    assert.equal(lastDaily.cells[1].level, 1); // 11-16：10 / max40 = 25% → 1
    assert.equal(lastDaily.cells[3].level, 2); // 11-18：20/40 = 50%，严格大于 0.5 才到 3
    assert.equal(lastDaily.cells[4].level, 4); // 11-19 峰值
    assert.equal(lastDaily.cells[2].level, 0);

    const weekly = buildHeatmapModel(days, '2026-11-19', 'weekly');
    assert.equal(weekly.mode, 'weekly');
    const lastWeek = weekly.weeks[weekly.weeks.length - 1];
    assert.equal(lastWeek.value, 70);
    assert.equal(lastWeek.cells.filter((cell) => cell.level > 0).length, 7);
    // 前面的周全是 0
    assert.equal(weekly.weeks[0].value, 0);
    assert.ok(weekly.weeks[0].cells.every((cell) => cell.level === 0));

    const cumulative = buildHeatmapModel(days, '2026-11-19', 'cumulative');
    const lastCum = cumulative.weeks[cumulative.weeks.length - 1];
    assert.equal(lastCum.value, 70);
    const firstNonZero = cumulative.weeks.findIndex((week) => week.value > 0);
    assert.equal(cumulative.weeks[firstNonZero].value, 70);
});

test('monthLabels 月份变化与抽稀', () => {
    const weeks = buildHeatmapWeeks([], '2026-11-19');
    const labels = monthLabels(weeks);
    assert.ok(labels.length > 0);
    let lastIndex = -1;
    for (const label of labels) {
        assert.ok(/^\d{1,2}月$/.test(label.label));
        assert.ok(label.weekIndex > lastIndex);
        lastIndex = label.weekIndex;
        const first = parseDayKey(weeks[label.weekIndex].days[0].date);
        assert.equal(Number(label.label.replace('月', '')) - 1, first.getMonth());
    }
});

test('monthLabels 跳过后补月：起始周在月末不丢下个月标签', () => {
    const week = (index, date) => ({weekIndex: index, days: [{date, tokens: 0, requests: 0}]});
    const labels = monthLabels([
        week(0, '2024-12-29'), // 12 月最后一周
        week(1, '2025-01-05'), // 1 月，距上一标签 1 周：跳过但不吞月份
        week(2, '2025-01-12'), // 1 月，距上一标签 2 周：补上
        week(3, '2025-02-02'), // 2 月，距上一标签 1 周：本轮跳过
        week(4, '2025-02-09'), // 2 月，距上一标签 2 周：补上
    ]);
    assert.deepEqual(labels.map((item) => item.label), ['12月', '1月', '2月']);
});

test('sliceDailyModels 取最近 N 天', () => {
    const daily = Array.from({length: 30}, (_, i) => ({date: '2026-11-' + String(i + 1).padStart(2, '0'), models: []}));
    const seven = sliceDailyModels(daily, 7);
    assert.equal(seven.length, 7);
    assert.equal(seven[0].date, '2026-11-24');
    assert.equal(seven[6].date, '2026-11-30');
});

test('buildTrendModel 多模型折线与缺失补 0', () => {
    const daily = [
        {date: '2026-11-18', models: [{model: 'a', tokens: 10}]},
        {date: '2026-11-19', models: [{model: 'b', tokens: 20}, {model: 'a', tokens: 5}]},
    ];
    const trend = buildTrendModel(daily, ['a', 'b', 'c']);
    assert.deepEqual(trend.dates, ['2026-11-18', '2026-11-19']);
    assert.deepEqual(trend.series[0], {name: 'a', data: [10, 5]});
    assert.deepEqual(trend.series[1], {name: 'b', data: [0, 20]});
    assert.deepEqual(trend.series[2], {name: 'c', data: [0, 0]});
    // 只取前 limit 个
    assert.equal(buildTrendModel(daily, ['a', 'b', 'c'], 2).series.length, 2);
});

test('splitModelSlices 前 N + 其他', () => {
    const models = [
        {model: 'a', tokens: 10, share: 0.1, inputTokens: 6, outputTokens: 4, requests: 1},
        {model: 'b', tokens: 90, share: 0.9, inputTokens: 50, outputTokens: 40, requests: 2},
    ];
    const small = splitModelSlices(models);
    assert.equal(small.items.length, 2);
    assert.equal(small.items[0].model, 'b');
    assert.equal(small.other, null);

    const many = Array.from({length: 8}, (_, i) => ({
        model: 'm' + i, tokens: (8 - i) * 10, share: 0.1, inputTokens: 1, outputTokens: 1, requests: 1,
    }));
    const split = splitModelSlices(many);
    assert.equal(split.items.length, 5);
    assert.equal(split.items[0].model, 'm0');
    assert.equal(split.other.merged, 3);
    assert.equal(split.other.tokens, 30 + 20 + 10);
    assert.equal(split.other.model, '其他');
    // 0 token 的切片不画
    assert.deepEqual(splitModelSlices([{model: 'z', tokens: 0}]).items, []);
});

test('emptySnapshot 结构完整', () => {
    const snap = emptySnapshot('7d');
    assert.equal(snap.range, '7d');
    assert.equal(snap.summary.totalTokens, 0);
    assert.deepEqual(snap.heatmap.days, []);
    assert.deepEqual(snap.dailyModelUsage, []);
    assert.deepEqual(snap.models, []);
});

test('buildSingleModelTrend 逐日取数、缺日补 0、窗口裁剪', () => {
    const daily = [
        {date: '2026-11-18', models: [{model: 'a', tokens: 10}]},
        {date: '2026-11-19', models: [{model: 'b', tokens: 20}, {model: 'a', tokens: 5}]},
    ];
    const trend = buildSingleModelTrend(daily, 'a', 2);
    assert.deepEqual(trend.dates, ['2026-11-18', '2026-11-19']);
    assert.deepEqual(trend.data, [10, 5]);
    // 缺日补 0
    assert.deepEqual(buildSingleModelTrend(daily, 'c', 2).data, [0, 0]);
    // 窗口裁剪：取最近 N 天
    const long = Array.from({length: 30}, (_, i) => ({
        date: '2026-11-' + String(i + 1).padStart(2, '0'),
        models: [{model: 'a', tokens: i + 1}],
    }));
    const seven = buildSingleModelTrend(long, 'a', 7);
    assert.equal(seven.dates.length, 7);
    assert.deepEqual(seven.data, [24, 25, 26, 27, 28, 29, 30]);
});

test('buildSingleModelTotals 聚合字段与日均峰值', () => {
    const models = [
        {model: 'a', tokens: 140, inputTokens: 100, outputTokens: 40, requests: 7, share: 0.7},
        {model: 'b', tokens: 60, inputTokens: 40, outputTokens: 20, requests: 3, share: 0.3},
    ];
    const daily = [
        {date: '2026-11-18', models: [{model: 'a', tokens: 100}]},
        {date: '2026-11-19', models: [{model: 'a', tokens: 40}]},
    ];
    const totals = buildSingleModelTotals(models, daily, 'a', 2);
    assert.equal(totals.found, true);
    assert.equal(totals.tokens, 140);
    assert.equal(totals.inputTokens, 100);
    assert.equal(totals.outputTokens, 40);
    assert.equal(totals.requests, 7);
    assert.equal(totals.share, 0.7);
    assert.equal(totals.avgPerDay, 70);
    assert.equal(totals.peakDayTokens, 100);
    assert.equal(totals.peakDay, '2026-11-18');
    // 24h 滚动窗口：逐日行跨两天但日均仍按 1 天计
    assert.equal(buildSingleModelTotals(models, daily, 'a', 2, 1).avgPerDay, 140);
});

test('buildSingleModelTotals 查无此模型返回兜底', () => {
    const totals = buildSingleModelTotals([{model: 'a', tokens: 10}], [], 'b', 7);
    assert.equal(totals.found, false);
    assert.equal(totals.model, 'b');
    assert.equal(totals.tokens, 0);
    const empty = emptySingleModelTotals();
    assert.equal(empty.found, false);
    assert.equal(empty.model, '');
});

test('请求日志：新增输入与缓存命中率', () => {
    const row = {promptTokens: 1000, completionTokens: 50, cachedTokens: 800, cacheWriteTokens: 100};
    assert.equal(requestNewInputTokens(row), 100);
    assert.equal(formatHitRate(row), '80.0%');
    assert.equal(requestCacheHitRate(row), 0.8);
    assert.equal(formatHitRate({promptTokens: 100, completionTokens: 5}), '0.0%');
    assert.equal(formatHitRate({promptTokens: 0, completionTokens: 0}), '—');
    // prompt 小于缓存字段时新增输入不能为负
    assert.equal(requestNewInputTokens({promptTokens: 10, cachedTokens: 8, cacheWriteTokens: 5}), 0);
    assert.equal(formatHitRate({promptTokens: 10, cachedTokens: 10}), '100%');
});

test('请求日志：速度只算输出 ≥100 且窗口 ≥200ms', () => {
    assert.equal(formatRequestSpeed({completionTokens: 500, modelMs: 5000, ttftMs: 1000}), '125 tok/s');
    assert.equal(formatRequestSpeed({completionTokens: 500, modelMs: 5000, ttftMs: 0}), '—');
    assert.equal(formatRequestSpeed({completionTokens: 99, modelMs: 5000, ttftMs: 1000}), '—');
    assert.equal(formatRequestSpeed({completionTokens: 500, modelMs: 1100, ttftMs: 1000}), '—');
    assert.equal(formatRequestSpeed({completionTokens: 169, modelMs: 5000, ttftMs: 1000}), '42.3 tok/s');
    // 库里 reasoningTokens 是「隐藏推理」量：从分子扣除（思考不可见、耗时在 TTFT 里）。
    assert.equal(formatRequestSpeed({completionTokens: 1000, reasoningTokens: 800, modelMs: 10000, ttftMs: 8000}), '100 tok/s');
    assert.equal(formatRequestSpeed({completionTokens: 500, reasoningTokens: 450, modelMs: 5000, ttftMs: 1000}), '—');
    assert.equal(formatRequestSpeed({completionTokens: 500, modelMs: 0, ttftMs: 0}), '—');
});

test('请求日志：实际传输、连接和发送大小各自按实测值显示，不用状态码推断', () => {
    assert.deepEqual(formatRequestTransport({transport: 'ws-delta', connectionReuse: 'reused', sentBytes: 1536}),
        {transport: 'WS 增量', connection: '复用', size: '1.5 KB', sizeTip: '1,536 B'});
    assert.deepEqual(formatRequestTransport({transport: 'ws-full', connectionReuse: 'new', sentBytes: 57}),
        {transport: 'WS 全量', connection: '新建', size: '57 B', sizeTip: ''});
    assert.deepEqual(formatRequestTransport({transport: 'http', sentBytes: 0}),
        {transport: 'HTTP SSE', connection: '—', size: '—', sizeTip: ''});
    for (const row of [null, {statusCode: 200}, {statusCode: 101, transport: 'WS', connectionReuse: 'unknown', sentBytes: -1}]) {
        assert.deepEqual(formatRequestTransport(row), {transport: '—', connection: '—', size: '—', sizeTip: ''});
    }
});

test('请求日志：首字/时间/状态码格式化', () => {
    assert.equal(formatTtft(0), '—');
    assert.equal(formatTtft(450), '450ms');
    assert.equal(formatTtft(1250), '1.3s');
    assert.equal(formatTtft(12500), '13s');
    const ts = new Date(2026, 10, 19, 21, 58, 24).getTime();
    assert.equal(formatRequestTime(ts, new Date(2026, 10, 20).getTime()), '11-19 21:58:24');
    const lastYear = new Date(2025, 0, 2, 3, 4, 5).getTime();
    assert.equal(formatRequestTime(lastYear, ts), '2025-01-02 03:04:05');
    assert.equal(formatRequestTime(0), '—');
    assert.equal(formatStatusCode(200), '200');
    assert.equal(formatStatusCode(0), '—');
    assert.equal(formatStatusCode(42), '—');
});

test('snapshotRangeDays / snapshotRangeLabel 覆盖 24 小时、7 日与 30 日', () => {
    assert.equal(snapshotRangeDays('24h'), 1);
    assert.equal(snapshotRangeDays('7d'), 7);
    assert.equal(snapshotRangeDays('30d'), 30);
    assert.equal(snapshotRangeDays('unknown'), 30);
    assert.equal(snapshotRangeLabel('24h'), '24 小时');
    assert.equal(snapshotRangeLabel('7d'), '近 7 日');
    assert.equal(snapshotRangeLabel('30d'), '近 30 日');
});

test('24h 逐小时趋势：按后端桶序取 x 轴、标签带日期时段、缺模型补 0', () => {
    const hourly = [
        {hour: 22, date: '2026-12-28', models: [{model: 'a', tokens: 30}]},
        {hour: 23, date: '2026-12-28', models: [{model: 'b', tokens: 50}, {model: 'a', tokens: 20}]},
        {hour: 0, date: '2026-12-29', models: []},
    ];
    const trend = buildHourlyTrendModel(hourly, ['a', 'b']);
    assert.deepEqual(trend.labels, ['22:00', '23:00', '00:00']);
    assert.deepEqual(trend.fullLabels, ['2026-12-28 22:00–23:00', '2026-12-28 23:00–24:00', '2026-12-29 00:00–01:00']);
    assert.deepEqual(trend.series[0].data, [30, 20, 0]);
    assert.deepEqual(trend.series[1].data, [0, 50, 0]);
    assert.equal(hourRangeLabel(2, '2026-12-28'), '2026-12-28 02:00–03:00');
    assert.equal(hourRangeLabel(23, '2026-12-28'), '2026-12-28 23:00–24:00');

    const single = buildSingleModelHourlyTrend(hourly, 'a');
    assert.deepEqual(single.labels, ['22:00', '23:00', '00:00']);
    assert.deepEqual(single.data, [30, 20, 0]);
    // 后端没给桶时返回空模型（不伪造 24 个 0 点）
    const none = buildHourlyTrendModel([], ['a']);
    assert.equal(none.labels.length, 0);
    assert.deepEqual(none.series[0].data, []);
});

test('buildDonutSlices 图例开关：过滤绘制项、保留全量列表与颜色下标', () => {
    const rows = [
        {model: '对话与其他', tokens: 1000, share: 0.9},
        {model: '预测下一句', tokens: 80, share: 0.07},
        {model: '上下文压缩', tokens: 30, share: 0.03},
    ];
    const off = buildDonutSlices(rows, ['对话与其他']);
    assert.equal(off.all.length, 3);
    assert.equal(off.all[0].hidden, true);
    assert.equal(off.hiddenCount, 1);
    assert.deepEqual(off.visible.map((item) => item.key), ['预测下一句', '上下文压缩']);
    // 未隐藏项颜色下标不随隐藏前移，图例圆点与扇区颜色保持一致
    assert.equal(off.visible[0].colorIndex, 1);
    assert.equal(off.visible[1].colorIndex, 2);
    // 未传 hidden 时全部绘制
    assert.equal(buildDonutSlices(rows, []).visible.length, 3);
    // 7 个模型时第 6 项进「其他」，也可单独开关
    const many = Array.from({length: 7}, (_, i) => ({model: 'm' + i, tokens: 70 - i, share: 0.1}));
    const withOther = buildDonutSlices(many, ['其他']);
    assert.equal(withOther.all.length, 6);
    assert.equal(withOther.all[5].key, '其他');
    assert.equal(withOther.visible.length, 5);
});

test('isUsageMissing 只在四个 token 字段全为 0 时判上游未回用量', () => {
    assert.equal(isUsageMissing({promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0}), true);
    assert.equal(isUsageMissing({promptTokens: 10, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0}), false);
    assert.equal(isUsageMissing({promptTokens: 0, completionTokens: 5, cachedTokens: 0, cacheWriteTokens: 0}), false);
    assert.equal(isUsageMissing(null), false);
});
