// settings-pane-usage-stats.js：设置 → AI → 使用统计面板。
// 数据来自 Go 派生库快照（打开面板只查库，不扫会话文件）；ECharts 懒加载画趋势/环形图，
// 热力图用 CSS Grid 手写（53 周 × 7 天，每日/每周/累计三种模式）。

import {createButton, createInput, createMarkerButton, createSelect} from '../../core/ui/public.ts';
import {escapeHtml} from '../../core/escape.ts';
import {
    buildDonutSlices,
    buildHeatmapModel,
    buildHourlyTrendModel,
    buildSingleModelHourlyTrend,
    buildSingleModelTotals,
    buildSingleModelTrend,
    buildTrendModel,
    callKindLabel,
    dayKeyOf,
    emptySingleModelTotals,
    emptySnapshot,
    formatChatDuration,
    formatHitRate,
    formatRequestSpeed,
    formatRequestTime,
    formatSharePercent,
    formatStatusCode,
    formatTokenCount,
    formatTokenExact,
    formatTtft,
    isUsageMissing,
    monthLabels,
    requestNewInputTokens,
    sliceDailyModels,
    snapshotRangeDays,
    snapshotRangeLabel,
} from './usage-stats-model.ts';

const HEATMAP_MODES = [
    {key: 'daily', label: '每日'},
    {key: 'weekly', label: '每周'},
    {key: 'cumulative', label: '累计'},
];

const RANGE_MODES = [
    {key: '24h', label: '24 小时'},
    {key: '7d', label: '近 7 日'},
    {key: '30d', label: '近 30 日'},
];

const LOG_RANGE_MODES = [
    {key: 'all', label: '全部时间'},
    {key: 'today', label: '今日'},
    {key: '7d', label: '近 7 日'},
    {key: '30d', label: '近 30 日'},
];

const LOG_KIND_MODES = [
    {key: '', label: '全部用途'},
    {key: 'predict', label: '预测下一句'},
    {key: 'title', label: '标题生成'},
    {key: 'classifier', label: '自动分类器'},
    {key: 'compact', label: '上下文压缩'},
    {key: 'other', label: '对话与其他'},
];

// 用量分布维度：模型 / 账号 / 用途。账号按唯一 id 归并（分组不参与统计）。
const DIMENSION_MODES = [
    {key: 'model', label: '按模型'},
    {key: 'account', label: '按账号'},
    {key: 'purpose', label: '按用途'},
];

// 图表系列色：与主题无关的中饱和色板，深浅主题下都可读。
const SERIES_COLORS = ['#548af7', '#26a641', '#cf8e6d', '#c77dbb', '#2aacb8', '#e5c07b', '#f75464', '#7f8cff'];

const CHART_FONT = '"Segoe UI", "Microsoft YaHei UI", sans-serif';

const LOG_PAGE_SIZES = [10, 20, 50];

// 请求日志表头的解释文案（与截图口径一致，写明本应用的测量方式）。
const LOG_TIPS = {
    trueTokens: '新增输入 + 输出 + 缓存写入 + 缓存命中。新增输入不含缓存；部分协议（如 OpenAI）不上报缓存写入，这一项可能偏低。',
    hitRate: '缓存命中 ÷（新增输入 + 缓存写入 + 缓存命中）。',
    speed: '每秒输出多少 token，从首字算到结束。只统计输出不少于 100 token 的请求；思考过程不外露的模型是近似值。',
    ttft: '从请求发出到上游返回第一个 token 的时间（含排队、预填充与网络往返）。',
    usageEstimated: '本地估算（上游未返回 token 用量时按上下文与输出长度当场估算直写入库，非计费精确值；只进统计库、不改聊天消息）。',
};

export function createSettingsPaneUsageStats(deps?: any) {
    // 宿主：本页是「应用页面」标签页（core/app-pages.js 的 usage-stats），
    // 由 mount(host) 在标签页容器里建骨架；设置页原内嵌位置已移除。
    // hostEl 为空时回落到旧的固定 id（保留给 dev mock 与将来的多宿主）。
    let hostEl: HTMLElement | null = null;
    const state: Record<string, any> = {
        range: '30d',
        heatmapMode: 'daily',
        dimension: 'model',
        selectedModel: '',
        // 圆环交互图例：按维度分别记被关掉绘制的条目 key（label / 模型名），只存在会话内
        hiddenSlices: {} as Record<string, string[]>,
        snapshot: null,
        loading: false,
        seq: 0,
        mounted: false,
        syncing: false,
        syncError: '',
        resizeBound: false,
        logPage: 1,
        logPageSize: 10,
        logPageData: null,
        logLoading: false,
        logSeq: 0,
        logRange: 'all',
        logKind: '',
        logModel: '',
        logQuery: '',
    };
    let logRangePicker: any = null;
    let logKindPicker: any = null;
    let logModelPicker: any = null;
    let logQueryInput: any = null;
    let logResetBtn: HTMLButtonElement | null = null;
    let logQueryTimer = 0;
    let trendChart: any = null;
    let donutChart: any = null;
    let modelTrendChart: any = null;
    let resolvedChartColors: any = null;
    let resizeTimer = 0;
    let chartResizeObserver: any = null;

    // 图表容器尺寸变化时 resize 三个 ECharts 实例（debounce）。
    // 只靠 window.resize 覆盖不到「窗口没变但容器变窄」的场景——侧栏展开/收起、
    // 编辑器分栏拖动、标签页宽度变化都不派发 window.resize，图表会保持旧宽度。
    // 这里用 ResizeObserver 盯容器本身，window.resize 仅作宿主不派发 RO 时的兜底。
    function scheduleChartResize() {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (trendChart && trendChart.getDom() && trendChart.getDom().getClientRects().length) trendChart.resize();
            if (donutChart && donutChart.getDom() && donutChart.getDom().getClientRects().length) donutChart.resize();
            if (modelTrendChart && modelTrendChart.getDom() && modelTrendChart.getDom().getClientRects().length) modelTrendChart.resize();
        }, 120);
    }

    function root(): any {
        return hostEl || document.getElementById('usage-stats-root');
    }

    function node(id?: any): any {
        const host = root();
        return host ? host.querySelector('#' + id) : null;
    }

    // ---------- 骨架 ----------

    function mountSkeleton(host?: any) {
        if (state.mounted && host.dataset.usReady === '1') return;
        disposeCharts();
        // 板块间距靠 .us-root 的 flex gap:14px。应用页面标签页的宿主是 .apppage-root，
        // 设置页旧宿主是 #usage-stats-root，两者都没有 .us-root——组件自己加上，
        // 别依赖宿主 class，否则切到应用页面后所有卡片紧贴、没有上下间距。
        // 注意：us-root 会加在宿主元素身上（同节点合并），**不得自带 padding**——
        // 同特异性下声明更晚会压掉 .apppage-root 的内边距（曾因此整页贴边），留白统一由宿主给。
        host.classList.add('us-root');
        host.dataset.usReady = '1';
        host.innerHTML = `
<div class="us-head">
  <div class="us-head-main">
    <div class="us-title">Token 用量</div>
    <div class="us-sub" id="us-sub">累计与热力图覆盖全部历史；趋势与模型分布按所选范围统计</div>
  </div>
  <button type="button" class="dlg-btn us-refresh" id="us-refresh">刷新</button>
</div>
<div class="us-metrics" id="us-metrics"></div>
<section class="us-card">
  <div class="us-card-head">
    <div class="us-card-title">Token 活动</div>
    <div class="us-chips" id="us-heat-chips"></div>
  </div>
  <div class="us-heatmap" id="us-heatmap"></div>
  <div class="us-heat-foot">
    <span class="us-heat-hint" id="us-heat-hint"></span>
    <span class="us-heat-scale"><span>少</span><i class="us-heat-dot level-0"></i><i class="us-heat-dot level-1"></i><i class="us-heat-dot level-2"></i><i class="us-heat-dot level-3"></i><i class="us-heat-dot level-4"></i><span>多</span></span>
  </div>
</section>
<section class="us-card">
  <div class="us-card-head">
    <div class="us-card-title" id="us-trend-title">每日 Token 趋势</div>
    <div class="us-chips" id="us-range-chips"></div>
  </div>
  <div class="us-chart" id="us-trend"></div>
</section>
<section class="us-card">
  <div class="us-card-head">
    <div class="us-card-title">预测下一句</div>
    <div class="us-card-sub" id="us-predict-period"></div>
  </div>
  <div class="us-metrics" id="us-predict"></div>
  <div class="us-card-sub" id="us-predict-detail"></div>
</section>
<section class="us-card">
  <div class="us-card-head">
    <div class="us-card-title">用量分布</div>
    <div class="us-chips" id="us-dim-chips"></div>
    <div class="us-card-sub" id="us-model-sub"></div>
  </div>
  <div class="us-model-body">
    <div class="us-donut" id="us-donut"></div>
    <div class="us-model-list" id="us-model-list"></div>
  </div>
</section>
<section class="us-card">
  <div class="us-card-head">
    <div class="us-card-title">单模型趋势</div>
    <div class="us-card-sub us-model-trend-sub" id="us-model-trend-sub"></div>
    <div class="us-model-picker" id="us-model-picker"></div>
  </div>
  <div class="us-mtotals" id="us-model-totals"></div>
  <div class="us-model-trend" id="us-model-trend"></div>
</section>
<section class="us-card us-log-card">
  <div class="us-card-head">
    <div class="us-card-title">请求日志</div>
    <div class="us-card-sub" id="us-log-sub">全部历史 · 按时间倒序</div>
  </div>
  <div class="us-log-filters">
    <span id="us-log-range-filter"></span>
    <span id="us-log-kind-filter"></span>
    <span id="us-log-model-filter"></span>
    <span id="us-log-query-filter"></span>
    <span id="us-log-reset"></span>
  </div>
  <div class="us-log-scroll">
    <table class="us-log-table">
      <thead>
        <tr>
          <th class="us-log-col-time">时间</th>
          <th>账号</th>
          <th>供应商</th>
          <th>模型</th>
          <th class="us-log-num">新增输入</th>
          <th class="us-log-num">输出</th>
          <th class="us-log-num">缓存命中</th>
          <th class="us-log-num">缓存写入</th>
          <th class="us-log-num"><span class="us-log-th">命中率<button type="button" class="info-tip" data-tip="${escapeHtml(LOG_TIPS.hitRate)}" aria-label="命中率说明"></button></span></th>
          <th class="us-log-num"><span class="us-log-th">速度<button type="button" class="info-tip" data-tip="${escapeHtml(LOG_TIPS.speed)}" aria-label="速度说明"></button></span></th>
          <th class="us-log-num"><span class="us-log-th">首字<button type="button" class="info-tip" data-tip="${escapeHtml(LOG_TIPS.ttft)}" aria-label="首字说明"></button></span></th>
          <th class="us-log-num">总耗时</th>
          <th class="us-log-num">状态码</th>
        </tr>
      </thead>
      <tbody id="us-log-body"></tbody>
    </table>
  </div>
  <div class="us-log-foot">
    <span class="us-log-total" id="us-log-total"></span>
    <span class="us-log-pagesize" id="us-log-pagesize"></span>
    <span class="us-log-pager">
      <button type="button" class="us-log-page-btn" id="us-log-prev" aria-label="上一页">‹</button>
      <span class="us-log-page" id="us-log-page"></span>
      <button type="button" class="us-log-page-btn" id="us-log-next" aria-label="下一页">›</button>
    </span>
  </div>
</section>`;
        state.mounted = true;
        bindHeatChips();
        bindRangeChips();
        bindDimensionChips();
        const refresh = node('us-refresh');
        if (refresh) refresh.addEventListener('click', () => void reload(true));
        bindLogPager();
        bindLogFilters();
        if (!state.resizeBound) {
            state.resizeBound = true;
            // 容器级观察：覆盖所有「窗口没变但图表变窄」的宽度变化（侧栏/分栏/标签页）。
            const trendEl = node('us-trend');
            const donutEl = node('us-donut');
            const modelTrendEl = node('us-model-trend');
            if (typeof ResizeObserver === 'function' && trendEl && donutEl) {
                chartResizeObserver = new ResizeObserver(scheduleChartResize);
                chartResizeObserver.observe(trendEl);
                chartResizeObserver.observe(donutEl);
                if (modelTrendEl) chartResizeObserver.observe(modelTrendEl);
            }
            // window.resize 兜底：部分宿主（IAB 节流渲染帧）不派发 RO 回调，
            // 两者共用同一 debounce，重复触发只会合并成一次 resize。
            window.addEventListener('resize', scheduleChartResize);
        }
    }

    function bindHeatChips() {
        renderChips(node('us-heat-chips'), HEATMAP_MODES, state.heatmapMode, (key?: any) => {
            state.heatmapMode = key;
            bindHeatChips();
            renderHeatmap(state.snapshot || emptySnapshot(state.range));
        });
    }

    function bindRangeChips() {
        renderChips(node('us-range-chips'), RANGE_MODES, state.range, (key?: any) => {
            if (key === state.range) return;
            state.range = key;
            bindRangeChips();
            void reload(false);
        });
    }

    // 用量分布维度切换：只重画环形图与列表（同一份快照里已有三份聚合）。
    function bindDimensionChips() {
        renderChips(node('us-dim-chips'), DIMENSION_MODES, state.dimension, (key?: any) => {
            if (key === state.dimension) return;
            state.dimension = key;
            bindDimensionChips();
            const snap = state.snapshot || emptySnapshot(state.range);
            renderModels(snap);
            void renderCharts(snap);
        });
    }

    // 维度行归一：账号 / 用途行没有 model 字段，统一映射成 {model: label, ...}，
    // 让 buildDonutSlices / 环形图 / 列表三处共用同一形状。
    function dimensionRows(snap?: any) {
        if (state.dimension === 'account') {
            return (Array.isArray(snap && snap.accounts) ? snap.accounts : [])
                .map((item?: any) => ({...item, model: item.label}));
        }
        if (state.dimension === 'purpose') {
            return (Array.isArray(snap && snap.purposes) ? snap.purposes : [])
                .map((item?: any) => ({...item, model: item.label}));
        }
        return Array.isArray(snap && snap.models) ? snap.models : [];
    }

    // renderChips 渲染分段按钮；onPick 由调用方传入（避免递归时重复闭包）。
    function renderChips(host?: any, items?: any, active?: any, onPick?: any) {
        if (!host) return;
        host.replaceChildren();
        for (const item of items) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'us-chip' + (item.key === active ? ' active' : '');
            btn.textContent = item.label;
            btn.addEventListener('click', () => onPick(item.key));
            host.appendChild(btn);
        }
    }

    // ---------- 数据 ----------

    async function load(range?: any) {
        const seq = ++state.seq;
        state.loading = true;
        let raw: any = null;
        let error = '';
        try {
            if (deps.backend && typeof deps.backend.AIUsageStatsSnapshot === 'function') {
                raw = await deps.backend.AIUsageStatsSnapshot(range);
            }
        } catch (e: any) {
            error = '统计读取失败：' + String((e && e.message) || e);
        }
        if (seq !== state.seq) return;
        state.loading = false;
        const snap = normalizeSnapshot(raw, range);
        if (error) snap.error = error;
        state.snapshot = snap;
    }

    // 请求日志按页查库：只取当前页，不把全部事实搬到前端。
    async function loadRequests() {
        const seq = ++state.logSeq;
        state.logLoading = true;
        let raw: any = null;
        let error = '';
        try {
            if (deps.backend && typeof deps.backend.AIUsageStatsRequests === 'function') {
                const filter = {
                    model: String(state.logModel || ''),
                    query: String(state.logQuery || '').trim(),
                    range: state.logRange === 'all' ? '' : String(state.logRange || ''),
                    kind: String(state.logKind || ''),
                };
                raw = await deps.backend.AIUsageStatsRequests(
                    (state.logPage - 1) * state.logPageSize,
                    state.logPageSize,
                    JSON.stringify(filter),
                );
            }
        } catch (e: any) {
            error = '请求日志读取失败：' + String((e && e.message) || e);
        }
        if (seq !== state.logSeq) return;
        state.logLoading = false;
        const total = Math.max(0, Number(raw && raw.total) || 0);
        const pages = logPageCount(total, state.logPageSize);
        if (state.logPage > pages) {
            // 刷新后条数变少：回到最后一页重新取，避免停在空页
            state.logPage = pages;
            return loadRequests();
        }
        state.logPageData = {
            items: Array.isArray(raw && raw.items) ? raw.items : [],
            total,
            error: error || (raw && raw.error ? String(raw.error) : ''),
        };
    }

    // 并发调用共享同一次增量同步 Promise（手动刷新与首屏后台同步不会并发重扫）。
    let syncPromise: Promise<void> | null = null;
    function runSync(): Promise<void> {
        if (syncPromise) return syncPromise;
        syncPromise = (async () => {
            try {
                if (deps.backend && typeof deps.backend.AIUsageStatsSync === 'function') {
                    const syncError = await deps.backend.AIUsageStatsSync();
                    state.syncError = syncError ? String(syncError) : '';
                }
            } catch (e: any) {
                // 增量扫描失败不阻塞展示：已有事实仍然可读
                state.syncError = String((e && e.message) || e);
            }
        })().finally(() => {
            syncPromise = null;
        });
        return syncPromise;
    }

    // reload 只在用户动作里调用：withSync=true（仅手动点「刷新」按钮）时先扫 JSONL 增量同步再重读；切范围只读库。
    async function reload(withSync?: any) {
        const refreshBtn = node('us-refresh');
        if (refreshBtn) refreshBtn.disabled = true;
        if (withSync) {
            const syncing = runSync();
            renderSubtitle();
            await syncing;
        }
        if (withSync) await Promise.all([load(state.range), loadRequests()]);
        else await load(state.range);
        if (refreshBtn) refreshBtn.disabled = false;
        const host = root();
        if (!host || host.getClientRects().length === 0) return;
        renderAll();
    }

    // ---------- 渲染 ----------

    function renderSubtitle() {
        const snap = state.snapshot || emptySnapshot(state.range);
        const sub = node('us-sub');
        if (!sub) return;
        sub.textContent = snap.error
            ? snap.error
            : (syncPromise
                ? '正在同步用量数据…（手动刷新中，已有数据与图表可直接查看）'
                : (state.syncError
                    ? '同步失败：' + state.syncError
                    : '「今日 Token」为今日实时消耗，其余指标卡覆盖全历史；趋势与模型分布按所选范围统计（含辅助模型调用）'
                        + (snap.generatedAt ? ' · 更新于 ' + timeText(snap.generatedAt) : '')));
    }

    function renderAll() {
        const snap = state.snapshot || emptySnapshot(state.range);
        renderTrendTitle();
        renderMetrics(snap);
        renderSuggestions(snap.suggestions || {});
        renderHeatmap(snap);
        renderModels(snap);
        renderModelPicker(snap);
        renderModelTrendSection(snap);
        refreshLogModelFilter(snap);
        renderLog();
        renderSubtitle();
        void renderCharts(snap);
    }

    // ---------- 单模型趋势 ----------

    // singleModelNames 范围内按 token 降序的模型名（与模型用量列表同序）。
    function singleModelNames(snap?: any): string[] {
        return (snap.models || []).map((item?: any) => item.model).filter(Boolean);
    }

    // ensureSelectedModel 保证选中项落在范围内；默认取 token 最多的模型。
    function ensureSelectedModel(snap?: any) {
        const names = singleModelNames(snap);
        if (names.includes(state.selectedModel)) return;
        state.selectedModel = names[0] || '';
    }

    function renderModelPicker(snap?: any) {
        const host = node('us-model-picker');
        if (!host) return;
        ensureSelectedModel(snap);
        const names = singleModelNames(snap);
        host.replaceChildren();
        if (!names.length) {
            const empty = document.createElement('span');
            empty.className = 'us-empty';
            empty.textContent = '所选范围暂无模型';
            host.appendChild(empty);
            return;
        }
        const {element} = createSelect({
            options: names.map((name?: any) => ({value: String(name), label: String(name)})),
            value: String(state.selectedModel || names[0]),
            searchable: true,
            searchPlaceholder: '搜索模型…',
            popWiden: true,
            onChange: (event?: any) => {
                const next = String(event.target.value || '');
                if (next === state.selectedModel) return;
                state.selectedModel = next;
                renderModelTrendSection(state.snapshot || emptySnapshot(state.range));
                void renderCharts(state.snapshot || emptySnapshot(state.range));
            },
        });
        element.classList.add('us-model-select');
        element.setAttribute('aria-label', '选择模型');
        host.appendChild(element);
    }

    // renderModelTrendSection 总量信息卡（同步重绘，数据已在前端）。
    function renderModelTrendSection(snap?: any) {
        const host = node('us-model-totals');
        const subEl = node('us-model-trend-sub');
        if (!host) return;
        ensureSelectedModel(snap);
        const days = snapshotRangeDays(state.range);
        if (subEl) {
            const count = singleModelNames(snap).length;
            subEl.textContent = count > 0
                ? '范围内 ' + count + ' 个模型 · 下拉可搜索'
                : '';
        }
        // 24h 滚动窗口的逐日行只覆盖窗口跨到的 1–2 天（部分日）：峰值按全部窗口日行算，日均仍按 1 天计。
        const dailyRows = Array.isArray(snap.dailyModelUsage) ? snap.dailyModelUsage : [];
        const sliceDays = state.range === '24h' ? Math.max(1, dailyRows.length) : days;
        const totals = state.selectedModel
            ? buildSingleModelTotals(snap.models || [], dailyRows, state.selectedModel, sliceDays, days)
            : emptySingleModelTotals();
        host.replaceChildren();
        if (!totals.found) {
            const empty = document.createElement('div');
            empty.className = 'us-empty';
            empty.textContent = '所选范围暂无该模型用量';
            host.appendChild(empty);
            return;
        }
        const cards = [
            {
                label: '总 Token',
                value: formatTokenCount(totals.tokens),
                sub: formatTokenExact(totals.tokens) + ' tokens',
            },
            {label: '输入', value: formatTokenCount(totals.inputTokens), sub: formatTokenExact(totals.inputTokens) + ' tokens'},
            {label: '输出', value: formatTokenCount(totals.outputTokens), sub: formatTokenExact(totals.outputTokens) + ' tokens'},
            {label: '请求数', value: formatTokenExact(totals.requests), sub: '次请求'},
            {label: '日均', value: formatTokenCount(totals.avgPerDay), sub: 'tokens / 天'},
            {
                label: '峰值日',
                value: formatTokenCount(totals.peakDayTokens),
                sub: totals.peakDay ? totals.peakDay : '暂无数据',
            },
            {label: '占比', value: formatSharePercent(totals.share), sub: '范围内模型用量占比'},
        ];
        for (const card of cards) {
            const box = document.createElement('div');
            box.className = 'us-mtotal';
            const label = document.createElement('div');
            label.className = 'us-mtotal-label';
            label.textContent = card.label;
            const value = document.createElement('div');
            value.className = 'us-mtotal-value';
            value.textContent = card.value;
            const sub = document.createElement('div');
            sub.className = 'us-mtotal-sub';
            sub.textContent = card.sub;
            box.append(label, value, sub);
            if (card.label === '总 Token' && totals.tokens === 0 && totals.requests > 0) {
                box.dataset.tip = '早期版本为上游未返回 token 用量的请求记过 0 token 行，token 按 0 计。';
                box.dataset.tipDelay = '0';
            }
            host.appendChild(box);
        }
    }

    // 「24 小时」按小时展示逐小时消耗（跨午夜滚动窗口，单日点画折线没有趋势可读）；其余范围保持每日粒度。
    function renderTrendTitle() {
        const titleEl = node('us-trend-title');
        if (titleEl) titleEl.textContent = state.range === '24h' ? '24 小时 Token 趋势（按小时）' : '每日 Token 趋势';
    }

    function renderMetrics(snap?: any) {
        const host = node('us-metrics');
        if (!host) return;
        const summary = snap.summary || {};
        const cards = [
            {
                label: '今日 Token',
                value: formatTokenCount(summary.todayTokens),
                sub: formatTokenExact(summary.todayTokens) + ' tokens · ' + formatTokenExact(summary.todayRequests) + ' 次请求',
                tip: '今天 0 点至今的 token 消耗与请求数（本地时区）；下方「累计 Token 数」等卡片仍是全历史口径。',
            },
            {
                label: '累计 Token 数',
                value: formatTokenCount(summary.totalTokens),
                sub: formatTokenExact(summary.totalTokens) + ' tokens',
                tip: LOG_TIPS.trueTokens,
            },
            {
                label: '峰值 Token 数',
                value: formatTokenCount(summary.peakDayTokens),
                sub: summary.peakDay ? '单日最高 · ' + summary.peakDay : '暂无数据',
            },
            {
                label: '最长聊天时长',
                value: formatChatDuration(summary.longestSessionMs),
                sub: summary.totalSessions ? summary.totalSessions + ' 个会话有记录' : '暂无数据',
            },
            {
                label: '当前连续天数',
                value: (Number(summary.currentStreakDays) || 0) + ' 天',
                sub: '累计活跃 ' + (Number(summary.activeDays) || 0) + ' 天',
            },
            {
                label: '最长连续天数',
                value: (Number(summary.longestStreakDays) || 0) + ' 天',
                sub: summary.firstDay ? '自 ' + summary.firstDay + ' 起' : '暂无数据',
            },
        ];
        renderMetricCards(host, cards);
    }

    function renderSuggestions(stats: Record<string, number>) {
        const host = node('us-predict');
        if (!host) return;
        const {requested = 0, shown = 0, adopted = 0, dismissed = 0, direct = 0, edited = 0,
            elapsed = 0, chars = 0, failed = 0, filtered = 0, hidden = 0, cancelled = 0, abandoned = 0} = stats;
        const rate = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + '%' : '—';
        node('us-predict-period').textContent = snapshotRangeLabel(state.range) + ' · 按请求日期';
        renderMetricCards(host, [
            {label: '预测请求', value: String(requested), sub: '展示 ' + shown + ' 次'},
            {label: '展示率', value: rate(shown, requested), sub: '主动忽略 ' + dismissed + ' 次', tip: '首次展示数 ÷ 请求数。重复展示只记一次。'},
            {label: '采纳率', value: rate(adopted, shown), sub: '采纳 ' + adopted + ' 次', tip: '按 Tab 采纳的建议数 ÷ 展示数。'},
            {label: '有效采纳率', value: rate(direct + edited, shown), sub: '发送 ' + (direct + edited) + ' 次',
                tip: '采纳后成功直发且保留至少一半建议字符的次数 ÷ 展示数。按顺序匹配正文前 512 个字符，不含排队消息。'},
            {label: '平均生成耗时', value: shown ? (elapsed / shown / 1000).toFixed(2) + ' 秒' : '—', sub: '仅统计已展示建议'},
            {label: '预计节省输入', value: chars + ' 字', sub: '按发送内容估算', tip: '累计建议与有效发送正文按顺序匹配的字符数。'},
        ]);
        node('us-predict-detail').textContent = requested
            ? '原样发送 ' + direct + ' · 修改后发送 ' + edited + ' · 采纳后放弃 ' + abandoned
                + ' · 生成时未展示 ' + hidden + ' · 失败或超时 ' + failed + ' · 过滤 ' + filtered + ' · 取消 ' + cancelled
            : '所选时段暂无预测记录';
    }

    function renderMetricCards(host: HTMLElement, cards: {label: string; value: string; sub: string; tip?: string}[]) {
        host.replaceChildren();
        for (const card of cards) {
            const box = document.createElement('div');
            box.className = 'us-metric';
            const label = document.createElement('div');
            label.className = 'us-metric-label';
            const labelText = document.createElement('span');
            labelText.textContent = card.label;
            label.appendChild(labelText);
            if (card.tip) label.appendChild(infoTip(card.tip, card.label + '说明'));
            const value = document.createElement('div');
            value.className = 'us-metric-value';
            value.textContent = card.value;
            const sub = document.createElement('div');
            sub.className = 'us-metric-sub';
            sub.textContent = card.sub;
            box.append(label, value, sub);
            host.appendChild(box);
        }
    }

    function renderHeatmap(snap?: any) {
        const host = node('us-heatmap');
        if (!host) return;
        const model = buildHeatmapModel((snap.heatmap && snap.heatmap.days) || [], dayKeyOf(new Date()), state.heatmapMode);
        const weeks = model.weeks || [];
        host.replaceChildren();
        if (!weeks.length) return;
        // 月份轴：与 53 列对齐（左侧留出星期列宽）
        const months = document.createElement('div');
        months.className = 'us-heat-months';
        for (const label of monthLabels(weeks)) {
            const item = document.createElement('span');
            item.className = 'us-heat-month';
            item.style.gridColumn = String(label.weekIndex + 1);
            item.textContent = label.label;
            months.appendChild(item);
        }
        const body = document.createElement('div');
        body.className = 'us-heat-body';
        const weekdays = document.createElement('div');
        weekdays.className = 'us-heat-weekdays';
        for (const text of ['', '一', '', '三', '', '五', '']) {
            const item = document.createElement('span');
            item.className = 'us-heat-weekday';
            item.textContent = text;
            weekdays.appendChild(item);
        }
        const cols = document.createElement('div');
        cols.className = 'us-heat-cols';
        for (const week of weeks) {
            const col = document.createElement('div');
            col.className = 'us-heat-week';
            for (const cell of week.cells || []) {
                const dot = document.createElement('span');
                dot.className = 'us-heat-cell level-' + (Number(cell.level) || 0);
                if (model.mode === 'daily') {
                    if (cell.tokens > 0) {
                        dot.dataset.tip = cell.date + ' · ' + formatTokenExact(cell.tokens) + ' tokens' + (cell.requests ? ' · ' + cell.requests + ' 次' : '');
                        dot.dataset.tipDelay = '0';
                    }
                } else if (Number(week.value) > 0) {
                    // 每周/累计模式：一列一个值，悬停整列任何格子都报该列口径
                    const firstDay = week.days && week.days[0] ? week.days[0].date : '';
                    const lastDay = week.days && week.days[6] ? week.days[6].date : '';
                    dot.dataset.tip = model.mode === 'weekly'
                        ? '本周（' + firstDay + ' ~ ' + lastDay + '） · 合计 ' + formatTokenExact(week.value) + ' tokens'
                        : '截至 ' + lastDay + ' · 累计 ' + formatTokenExact(week.value) + ' tokens';
                    dot.dataset.tipDelay = '0';
                }
                col.appendChild(dot);
            }
            cols.appendChild(col);
        }
        body.append(weekdays, cols);
        host.append(months, body);
        const hint = node('us-heat-hint');
        if (hint) {
            hint.textContent = state.heatmapMode === 'daily'
                ? '一格 = 一天'
                : state.heatmapMode === 'weekly'
                    ? '一列 = 一周总用量（从底部按比例填充）'
                    : '一列 = 截至该周的累计用量';
        }
    }

    function renderModels(snap?: any) {
        const host = node('us-model-list');
        const sub = node('us-model-sub');
        if (!host) return;
        const {all, hiddenCount} = buildDonutSlices(dimensionRows(snap), currentHiddenSlices());
        host.replaceChildren();
        if (sub) {
            const total = all.reduce((sum?: any, item?: any) => sum + (Number(item.tokens) || 0), 0);
            sub.textContent = (total > 0
                ? snapshotRangeLabel(state.range) + ' · ' + formatTokenExact(total) + ' tokens'
                : snapshotRangeLabel(state.range) + '暂无 token 用量')
                + (hiddenCount > 0 ? ' · 已关闭 ' + hiddenCount + ' 项' : '');
        }
        if (!all.length) {
            const empty = document.createElement('div');
            empty.className = 'us-empty';
            empty.textContent = (snap.summary && snap.summary.totalRequests > 0)
                ? (state.range !== '30d' ? '所选范围内没有 token 用量，可切换到「近 30 日」看看' : '所选范围内没有 token 用量，点「刷新」再同步一次')
                : '暂无用量记录。首次打开会自动导入历史会话；若仍为空，点「刷新」再试。';
            host.appendChild(empty);
            return;
        }
        // 图例即开关：点右侧条目（或圆环扇区）切换是否在圆环上绘制；被关掉的保留在列表里置灰，方便再点回来。
        all.forEach((item?: any) => {
            const label = item.key || '未知模型';
            const color = SERIES_COLORS[item.colorIndex % SERIES_COLORS.length];
            // 图例行整行可点（圆环扇区之外的第二个开关入口）：内容由下面几个 span 自绘，
            // 按钮外壳经公共工厂创建（不写裸 createElement('button')，UI 边界门禁）。
            const row = createMarkerButton({
                appearance: 'plain',
                className: 'us-model-row' + (item.hidden ? ' off' : ''),
                accessibleName: label + ' 圆环绘制',
                onClick: () => toggleSliceHidden(item.key),
            });
            row.setAttribute('aria-pressed', String(!item.hidden));
            const dot = document.createElement('span');
            dot.className = 'us-model-dot';
            dot.style.background = item.hidden ? 'transparent' : color;
            if (item.hidden) dot.style.border = '1.5px solid ' + color;
            const name = document.createElement('span');
            name.className = 'us-model-name';
            name.textContent = label;
            const tokens = document.createElement('span');
            tokens.className = 'us-model-tokens';
            tokens.textContent = formatTokenCount(item.tokens);
            const share = document.createElement('span');
            share.className = 'us-model-share';
            share.textContent = formatSharePercent(item.share);
            row.append(dot, name, tokens, share);
            row.dataset.tip = label + ' · 输入 ' + formatTokenExact(item.inputTokens)
                + ' / 输出 ' + formatTokenExact(item.outputTokens) + ' · ' + (Number(item.requests) || 0) + ' 次请求'
                + (item.hidden ? ' · 点击恢复绘制' : ' · 点击在圆环中隐藏（占比数字仍为占全范围比例）');
            row.dataset.tipDelay = '0';
            host.appendChild(row);
        });
        if (hiddenCount > 0) {
            const reset = createButton({
                appearance: 'plain',
                className: 'us-model-reset',
                label: '恢复全部绘制（' + hiddenCount + ' 项已关闭）',
                onClick: () => resetHiddenSlices(),
            });
            host.appendChild(reset);
        }
    }

    function currentHiddenSlices(): string[] {
        const list = state.hiddenSlices[state.dimension];
        return Array.isArray(list) ? list : [];
    }

    function toggleSliceHidden(key?: any) {
        const name = String(key || '');
        if (!name) return;
        const cur = currentHiddenSlices();
        const next = cur.includes(name) ? cur.filter((item) => item !== name) : [...cur, name];
        state.hiddenSlices = {...state.hiddenSlices, [state.dimension]: next};
        refreshDonutOnly();
    }

    function resetHiddenSlices() {
        if (!currentHiddenSlices().length) return;
        state.hiddenSlices = {...state.hiddenSlices, [state.dimension]: []};
        refreshDonutOnly();
    }

    // 切开关只重画图例列表与圆环，不动两张趋势折线图。
    function refreshDonutOnly() {
        const snap = state.snapshot || emptySnapshot(state.range);
        renderModels(snap);
        if (donutChart && donutChart.getDom() === node('us-donut') && resolvedChartColors) {
            donutChart.setOption(buildDonutOption(snap, resolvedChartColors), true);
            bindDonutClick();
        } else {
            void renderCharts(snap);
        }
    }

    function bindDonutClick() {
        if (!donutChart) return;
        donutChart.off('click');
        donutChart.on('click', (params?: any) => {
            if (!params || params.dataIndex == null) return;
            if (params.data && params.data.placeholder) return;
            if (params.name) toggleSliceHidden(params.name);
        });
    }

    // ---------- 请求日志 ----------

    function infoTip(text?: any, label?: any) {
        const tip = document.createElement('button');
        tip.type = 'button';
        tip.className = 'info-tip';
        tip.dataset.tip = text || '';
        tip.setAttribute('aria-label', label || '说明');
        return tip;
    }

    function logPageCount(total?: any, size?: any) {
        return Math.max(1, Math.ceil((Number(total) || 0) / Math.max(1, Number(size) || 10)));
    }

    function bindLogPager() {
        const host = node('us-log-pagesize');
        if (host) {
            host.replaceChildren();
            const prefix = document.createElement('span');
            prefix.textContent = '每页';
            const {element} = createSelect({
                options: LOG_PAGE_SIZES.map((size?: any) => ({value: String(size), label: String(size)})),
                value: String(state.logPageSize),
                onChange: (event?: any) => {
                    const size = Number(event.target.value) || 10;
                    if (size === state.logPageSize) return;
                    state.logPageSize = size;
                    state.logPage = 1;
                    void loadRequests().then(() => renderLog());
                },
            });
            element.classList.add('us-log-size-select');
            element.setAttribute('aria-label', '每页条数');
            const suffix = document.createElement('span');
            suffix.textContent = '条';
            host.append(prefix, element, suffix);
        }
        const prev = node('us-log-prev');
        if (prev) prev.addEventListener('click', () => goLogPage(state.logPage - 1));
        const next = node('us-log-next');
        if (next) next.addEventListener('click', () => goLogPage(state.logPage + 1));
    }

    // bindLogFilters 请求日志筛选工具栏：时间范围 + 用途 + 可搜索模型下拉 + 关键字（防抖）。
    // 控件只在骨架挂载时创建一次，模型候选随快照经 setOptions 静默刷新。
    function bindLogFilters() {
        const rangeHost = node('us-log-range-filter');
        if (rangeHost) {
            rangeHost.replaceChildren();
            logRangePicker = createSelect({
                options: LOG_RANGE_MODES.map((item) => ({value: item.key, label: item.label})),
                value: state.logRange,
                className: 'us-log-filter-select',
                attrs: {'aria-label': '日志时间范围'},
                onChange: (event?: any) => {
                    const next = String(event.target.value || 'all');
                    if (next === state.logRange) return;
                    state.logRange = next;
                    reloadLogWithFilter();
                },
            });
            rangeHost.appendChild(logRangePicker.element);
        }
        const kindHost = node('us-log-kind-filter');
        if (kindHost) {
            kindHost.replaceChildren();
            logKindPicker = createSelect({
                options: LOG_KIND_MODES.map((item) => ({value: item.key, label: item.label})),
                value: state.logKind,
                className: 'us-log-filter-select',
                attrs: {'aria-label': '日志用途筛选'},
                onChange: (event?: any) => {
                    const next = String(event.target.value || '');
                    if (next === state.logKind) return;
                    state.logKind = next;
                    reloadLogWithFilter();
                },
            });
            kindHost.appendChild(logKindPicker.element);
        }
        const modelHost = node('us-log-model-filter');
        if (modelHost) {
            modelHost.replaceChildren();
            logModelPicker = createSelect({
                options: [{value: '', label: '全部模型'}],
                value: state.logModel,
                searchable: true,
                searchPlaceholder: '搜索模型…',
                popWiden: true,
                className: 'us-log-model-select',
                attrs: {'aria-label': '按模型筛选请求日志'},
                onChange: (event?: any) => {
                    const next = String(event.target.value || '');
                    if (next === state.logModel) return;
                    state.logModel = next;
                    reloadLogWithFilter();
                },
            });
            modelHost.appendChild(logModelPicker.element);
        }
        const queryHost = node('us-log-query-filter');
        if (queryHost) {
            queryHost.replaceChildren();
            logQueryInput = createInput({
                placeholder: '搜索模型 / 账号 / 供应商…',
                value: state.logQuery,
                className: 'dlg-input us-log-query-input',
                attrs: {'aria-label': '关键字筛选请求日志'},
                onInput: (event?: any) => {
                    state.logQuery = String(event.target.value || '');
                    clearTimeout(logQueryTimer);
                    logQueryTimer = setTimeout(() => reloadLogWithFilter(), 250);
                },
            });
            queryHost.appendChild(logQueryInput.element);
        }
        const resetHost = node('us-log-reset');
        if (resetHost) {
            resetHost.replaceChildren();
            logResetBtn = createButton({
                label: '重置筛选',
                size: 'sm',
                className: 'us-log-reset hidden',
                onClick: () => {
                    clearTimeout(logQueryTimer);
                    state.logRange = 'all';
                    state.logKind = '';
                    state.logModel = '';
                    state.logQuery = '';
                    if (logRangePicker) logRangePicker.setValue('all');
                    if (logKindPicker) logKindPicker.setValue('');
                    if (logModelPicker) logModelPicker.setValue('');
                    if (logQueryInput) logQueryInput.control.value = '';
                    reloadLogWithFilter();
                },
            });
            resetHost.appendChild(logResetBtn);
        }
    }

    function refreshLogModelFilter(snap?: any) {
        if (!logModelPicker) return;
        const names: string[] = Array.isArray(snap.allModels)
            ? snap.allModels.map((name: any) => String(name || '')).filter(Boolean)
            : singleModelNames(snap);
        const selected = String(state.logModel || '');
        const values = new Set<string>();
        const options: Array<{value: string, label: string}> = [{value: '', label: '全部模型'}];
        for (const name of names) {
            if (values.has(name)) continue;
            values.add(name);
            options.push({value: name, label: name});
        }
        // 当前选中模型不在候选里（如刚删过数据）也补进去，避免触发器文本变空
        if (selected && !values.has(selected)) options.push({value: selected, label: selected});
        logModelPicker.setOptions(options, selected);
    }

    function reloadLogWithFilter() {
        state.logPage = 1;
        const pending = loadRequests();
        renderLog();
        void pending.then(() => renderLog());
    }

    function goLogPage(page?: any) {
        const total = Number(state.logPageData && state.logPageData.total) || 0;
        const pages = logPageCount(total, state.logPageSize);
        const next = Math.min(pages, Math.max(1, Math.round(Number(page) || 1)));
        if (next === state.logPage) return;
        state.logPage = next;
        // loadRequests 会同步置 loading，先重绘再等结果
        const pending = loadRequests();
        renderLog();
        void pending.then(() => renderLog());
    }

    function renderLog() {
        const body = node('us-log-body');
        if (!body) return;
        const data = state.logPageData;
        const total = Number(data && data.total) || 0;
        const pages = logPageCount(total, state.logPageSize);
        const totalEl = node('us-log-total');
        if (totalEl) totalEl.textContent = '共 ' + formatTokenExact(total) + ' 条记录';
        const pageEl = node('us-log-page');
        if (pageEl) pageEl.textContent = state.logPage + ' / ' + pages;
        const prev = node('us-log-prev');
        if (prev) prev.disabled = state.logLoading || state.logPage <= 1;
        const next = node('us-log-next');
        if (next) next.disabled = state.logLoading || state.logPage >= pages;
        const hasFilter = Boolean(state.logKind || state.logModel || String(state.logQuery || '').trim() || state.logRange !== 'all');
        if (logResetBtn) logResetBtn.classList.toggle('hidden', !hasFilter);
        const sub = node('us-log-sub');
        if (sub) {
            sub.textContent = state.logLoading
                ? '正在读取请求日志…'
                : (hasFilter ? '筛选结果 · 按时间倒序' : '全部历史 · 按时间倒序');
        }
        body.replaceChildren();
        if (!data) {
            appendLogMessageRow(body, '加载中…');
            return;
        }
        if (data.error) {
            appendLogMessageRow(body, data.error);
            return;
        }
        const items = data.items || [];
        if (!items.length) {
            appendLogMessageRow(body, hasFilter
                ? '没有符合筛选条件的请求记录，可换个模型或时间范围再试。'
                : '暂无请求记录。首次打开会自动导入历史会话；若仍为空，点「刷新」再试。');
            return;
        }
        for (const item of items) body.appendChild(buildLogRow(item));
    }

    function appendLogMessageRow(body?: any, text?: any) {
        const row = document.createElement('tr');
        const cell = document.createElement('td');
        cell.colSpan = 13;
        cell.className = 'us-log-empty';
        cell.textContent = text;
        row.appendChild(cell);
        body.appendChild(row);
    }

    function buildLogRow(item?: any) {
        const row = document.createElement('tr');
        const cell = (text?: any, className?: any) => {
            const td = document.createElement('td');
            if (className) td.className = className;
            td.textContent = text;
            return td;
        };
        const account = String((item && item.modelAccount) || '') || '—';
        const provider = String((item && item.provider) || '') || '—';
        const model = String((item && item.model) || '') || '未知模型';
        const status = Number(item && item.statusCode) || 0;
        const statusClass = status >= 200 && status < 300
            ? ' us-log-status-ok'
            : (status >= 400 ? ' us-log-status-error' : '');
        const timeCell = cell(formatRequestTime(item && item.ts), 'us-log-col-time');
        const accountCell = cell(account, 'us-log-ellipsis');
        if (account !== '—') accountCell.dataset.tip = account;
        const providerCell = cell(provider, 'us-log-ellipsis');
        if (provider !== '—') providerCell.dataset.tip = provider;
        const estimated = Boolean(item && item.usageEstimated);
        const missingUsage = !estimated && isUsageMissing(item);
        const kindLabel = callKindLabel(item && item.callKind);
        const modelCell = cell(estimated ? model + ' [估]' : model, 'us-log-ellipsis');
        modelCell.dataset.tip = [model, kindLabel ? '用途：' + kindLabel : '', estimated ? LOG_TIPS.usageEstimated : '',
            missingUsage ? '早期未返回 token 用量的占位记录' : ''].filter(Boolean).join(' · ');
        modelCell.dataset.tipDelay = '0';
        const tokenText = (value: unknown) => missingUsage ? '—' : formatTokenCount(value);
        const cacheText = (value: unknown) => (estimated || missingUsage) ? '—' : formatTokenCount(value);
        const speed = formatRequestSpeed(item);
        const speedCell = cell(speed, 'us-log-num us-log-speed');
        row.append(
            timeCell,
            accountCell,
            providerCell,
            modelCell,
            cell(tokenText(requestNewInputTokens(item)), 'us-log-num'),
            cell(tokenText(item && item.completionTokens), 'us-log-num'),
            cell(cacheText(item && item.cachedTokens), 'us-log-num'),
            cell(cacheText(item && item.cacheWriteTokens), 'us-log-num'),
            cell((estimated || missingUsage) ? '—' : formatHitRate(item), 'us-log-num'),
            speedCell,
            cell(formatTtft(item && item.ttftMs), 'us-log-num'),
            cell(formatChatDuration(item && item.modelMs), 'us-log-num'),
            cell(formatStatusCode(status), 'us-log-num' + statusClass),
        );
        return row;
    }

    // ---------- ECharts ----------

    // 图表库懒加载 Promise 缓存：打开面板即并行预热（与库内快照查询同时跑），
    // 后续切维度/切范围/二次 renderAll 复用同一已解析实例，不重复走脚本加载。
    let chartLibPromise: Promise<any> | null = null;
    function loadChartLib(): Promise<any> {
        if (chartLibPromise) return chartLibPromise;
        chartLibPromise = Promise.all([
            import('../../core/render/chart-render.ts'),
            import('../../core/render/visual-spec.ts'),
        ]).then(async ([chartMod, visualMod]) => ({
            echarts: await chartMod.ensureEcharts(),
            resolveColors: () => visualMod.resolveThemeColors(),
        })).catch((e) => {
            chartLibPromise = null;
            throw e;
        });
        return chartLibPromise;
    }

    async function renderCharts(snap?: any) {
        const trendEl = node('us-trend');
        const donutEl = node('us-donut');
        const modelTrendEl = node('us-model-trend');
        if (!trendEl || !donutEl || trendEl.getClientRects().length === 0) return;
        let echarts: any = null;
        let colors = {};
        try {
            const lib = await loadChartLib();
            echarts = lib.echarts;
            colors = lib.resolveColors();
            resolvedChartColors = colors;
        } catch (e: any) {
            showChartFallback(trendEl, '图表库加载失败');
            showChartFallback(donutEl, '');
            showChartFallback(modelTrendEl, '');
            return;
        }
        // await 期间用户可能切走：隐藏容器上 init 会得到 0 尺寸，等下次进入再画
        if (trendEl.getClientRects().length === 0 || donutEl.getClientRects().length === 0) return;
        if (trendChart && trendChart.getDom() !== trendEl) {
            trendChart.dispose();
            trendChart = null;
        }
        if (!trendChart) trendChart = echarts.init(trendEl);
        else trendChart.resize();
        trendChart.setOption(buildTrendOption(snap, colors), true);
        if (donutChart && donutChart.getDom() !== donutEl) {
            donutChart.dispose();
            donutChart = null;
        }
        if (!donutChart) donutChart = echarts.init(donutEl);
        else donutChart.resize();
        donutChart.setOption(buildDonutOption(snap, colors), true);
        bindDonutClick();
        if (!modelTrendEl || modelTrendEl.getClientRects().length === 0) return;
        if (modelTrendChart && modelTrendChart.getDom() !== modelTrendEl) {
            modelTrendChart.dispose();
            modelTrendChart = null;
        }
        if (!modelTrendChart) modelTrendChart = echarts.init(modelTrendEl);
        else modelTrendChart.resize();
        modelTrendChart.setOption(buildSingleModelTrendOption(snap, colors), true);
    }

    function showChartFallback(host?: any, text?: any) {
        if (!text) return;
        host.replaceChildren();
        const line = document.createElement('div');
        line.className = 'us-empty';
        line.textContent = text;
        host.appendChild(line);
    }

    function buildTrendOption(snap?: any, colors?: any) {
        const range = snap.range || state.range;
        const isHourly = range === '24h';
        const days = snapshotRangeDays(range);
        const models = (snap.models || []).map((item?: any) => item.model).filter(Boolean);
        let xLabels: string[] = [];
        let tooltipTitles: string[] = [];
        let seriesData: Array<{name: string, data: Array<number | null>}> = [];
        if (isHourly) {
            const hourlyTrend = buildHourlyTrendModel(snap.hourlyUsage, models);
            xLabels = hourlyTrend.labels;
            tooltipTitles = hourlyTrend.fullLabels;
            seriesData = hourlyTrend.series;
        } else {
            const rows = sliceDailyModels(snap.dailyModelUsage || [], days);
            const trend = buildTrendModel(rows, models);
            xLabels = trend.dates.map((date?: any) => date.slice(5));
            tooltipTitles = trend.dates.map((date?: any) => String(date || ''));
            seriesData = trend.series.map((item?: any) => ({name: String(item.name), data: item.data}));
        }
        return {
            animation: false,
            color: SERIES_COLORS,
            grid: {left: 56, right: 18, top: 34, bottom: 30},
            tooltip: {
                trigger: 'axis',
                // 挂到 body：设置对话框内容区有 overflow，容器内的浮层会被侧栏/裁剪盖住
                appendToBody: true,
                backgroundColor: colors.panel2,
                borderColor: colors.border,
                textStyle: {color: colors.text, fontSize: 12},
                // 模型名来自用户配置：默认 formatter 按 HTML 插入，这里全部转义
                formatter: (params?: any) => {
                    const list = (Array.isArray(params) ? params : [params])
                        .filter((item?: any) => item && item.value !== null && item.value !== undefined);
                    if (!list.length) return '';
                    const idx = Number(list[0].dataIndex);
                    const title = escapeHtml(tooltipTitles[idx] || list[0].axisValueLabel || list[0].axisValue || '');
                    const rows = list.map((item?: any) =>
                        '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:' +
                        escapeHtml(item.color) + '"></span>' + escapeHtml(item.seriesName) + '：' +
                        escapeHtml(formatTokenExact(item.value)) + ' tokens');
                    return '<div style="font-size:12px;line-height:1.7">' + title + '<br/>' + rows.join('<br/>') + '</div>';
                },
            },
            legend: {
                type: 'scroll',
                top: 0,
                left: 0,
                textStyle: {color: colors.muted, fontSize: 11, fontFamily: 'inherit'},
                icon: 'roundRect',
                itemWidth: 10,
                itemHeight: 8,
                pageIconSize: 9,
                pageTextStyle: {color: colors.muted, fontSize: 11},
            },
            xAxis: {
                type: 'category',
                boundaryGap: false,
                data: xLabels,
                axisLine: {lineStyle: {color: colors.border}},
                axisTick: {show: false},
                axisLabel: {color: colors.muted, fontSize: 11, fontFamily: CHART_FONT, hideOverlap: true},
            },
            yAxis: {
                type: 'value',
                splitLine: {lineStyle: {color: colors.border, opacity: 0.5}},
                axisLabel: {color: colors.muted, fontSize: 11, fontFamily: CHART_FONT, formatter: (value?: any) => formatTokenCount(value)},
            },
            series: seriesData.map((item?: any) => ({
                name: item.name,
                type: 'line',
                smooth: true,
                connectNulls: false,
                showSymbol: isHourly || days <= 1,
                symbolSize: isHourly ? 4 : 5,
                lineStyle: {width: 2},
                areaStyle: {opacity: 0.06},
                emphasis: {focus: 'series'},
                data: item.data,
            })),
        };
    }

    function buildDonutOption(snap?: any, colors?: any) {
        const {visible, hiddenCount} = buildDonutSlices(dimensionRows(snap), currentHiddenSlices());
        const filtered = hiddenCount > 0;
        const total = visible.reduce((sum?: any, item?: any) => sum + (Number(item.tokens) || 0), 0);
        const empty = visible.length === 0;
        return {
            animation: false,
            color: SERIES_COLORS,
            // 圆心显示当前已绘制扇区的总量（未隐藏任何项时即范围内总量）
            title: {
                text: formatTokenCount(total),
                subtext: empty ? '已全部关闭' : (filtered ? '已选 tokens' : 'tokens'),
                left: 'center',
                top: 'center',
                itemGap: 2,
                textStyle: {color: colors.text, fontSize: 20, fontWeight: 600, fontFamily: CHART_FONT},
                subtextStyle: {color: colors.muted, fontSize: 11, fontFamily: CHART_FONT},
            },
            tooltip: {
                trigger: 'item',
                appendToBody: true,
                backgroundColor: colors.panel2,
                borderColor: colors.border,
                textStyle: {color: colors.text, fontSize: 12},
                formatter: (param?: any) => {
                    if (!param || (param.data && param.data.placeholder)) return '';
                    return escapeHtml(param.name) + '：' + escapeHtml(formatTokenExact(param.value))
                        + ' tokens（' + (filtered ? '占已选 ' : '') + escapeHtml(param.percent) + '%）';
                },
            },
            series: [{
                type: 'pie',
                radius: ['62%', '86%'],
                center: ['50%', '50%'],
                avoidLabelOverlap: false,
                silent: empty,
                itemStyle: {borderRadius: 5, borderColor: colors.panel, borderWidth: 2},
                label: {show: false},
                labelLine: {show: false},
                emphasis: {scale: !empty, scaleSize: 4},
                data: empty
                    ? [{name: '', value: 1, placeholder: true, itemStyle: {color: colors.border}, emphasis: {scale: false}}]
                    : visible.map((item?: any) => ({
                        name: item.key || '未知模型',
                        value: Number(item.tokens) || 0,
                        itemStyle: {color: SERIES_COLORS[item.colorIndex % SERIES_COLORS.length]},
                    })),
            }],
        };
    }

    // buildSingleModelTrendOption 单模型每日 token 面积折线（视觉口径对齐 buildTrendOption）。
    function buildSingleModelTrendOption(snap?: any, colors?: any) {
        const days = snapshotRangeDays(state.range);
        ensureSelectedModel(snap);
        const isHourly = state.range === '24h';
        const name = state.selectedModel || '未知模型';
        let xLabels: string[] = [];
        let tooltipTitles: string[] = [];
        let seriesPoints: Array<number | null> = [];
        if (isHourly) {
            const hourly = buildSingleModelHourlyTrend(snap.hourlyUsage, state.selectedModel);
            xLabels = hourly.labels;
            tooltipTitles = hourly.fullLabels;
            seriesPoints = hourly.data;
        } else {
            const trend = buildSingleModelTrend(snap.dailyModelUsage || [], state.selectedModel, days);
            xLabels = trend.dates.map((date?: any) => String(date).slice(5));
            tooltipTitles = trend.dates.map((date?: any) => String(date || ''));
            seriesPoints = trend.data;
        }
        return {
            animation: false,
            color: [SERIES_COLORS[0]],
            grid: {left: 56, right: 18, top: 20, bottom: 30},
            tooltip: {
                trigger: 'axis',
                appendToBody: true,
                backgroundColor: colors.panel2,
                borderColor: colors.border,
                textStyle: {color: colors.text, fontSize: 12},
                formatter: (params?: any) => {
                    const item = (Array.isArray(params) ? params : [params])
                        .find((entry?: any) => entry && entry.value !== null && entry.value !== undefined);
                    if (!item) return '';
                    const idx = Number(item.dataIndex);
                    const title = escapeHtml(tooltipTitles[idx] || item.axisValueLabel || item.axisValue || '');
                    return '<div style="font-size:12px;line-height:1.7">' + title + '<br/>'
                        + escapeHtml(name) + '：' + escapeHtml(formatTokenExact(item.value)) + ' tokens</div>';
                },
            },
            xAxis: {
                type: 'category',
                boundaryGap: false,
                data: xLabels,
                axisLine: {lineStyle: {color: colors.border}},
                axisTick: {show: false},
                axisLabel: {color: colors.muted, fontSize: 11, fontFamily: CHART_FONT, hideOverlap: true},
            },
            yAxis: {
                type: 'value',
                splitLine: {lineStyle: {color: colors.border, opacity: 0.5}},
                axisLabel: {color: colors.muted, fontSize: 11, fontFamily: CHART_FONT, formatter: (value?: any) => formatTokenCount(value)},
            },
            series: [{
                name,
                type: 'line',
                smooth: true,
                connectNulls: false,
                showSymbol: isHourly || days <= 1,
                symbolSize: isHourly ? 4 : 6,
                lineStyle: {width: 2},
                areaStyle: {opacity: 0.18},
                emphasis: {focus: 'series'},
                data: seriesPoints,
            }],
        };
    }

    function disposeCharts() {
        if (trendChart) {
            trendChart.dispose();
            trendChart = null;
        }
        if (donutChart) {
            donutChart.dispose();
            donutChart = null;
        }
        if (modelTrendChart) {
            modelTrendChart.dispose();
            modelTrendChart = null;
        }
    }

    // ---------- 入口 ----------

    async function renderUsageStatsPane() {
        const host = root();
        if (!host) return;
        mountSkeleton(host);
        // 打开面板只查日汇总库、绝不自动扫 JSONL（SyncAll 仅在手动点「刷新」按钮时触发）。
        // ECharts 脚本与库内快照查询并行加载，数据一到连趋势图一起立即画出。
        void loadChartLib().catch(() => {
            // 忽略原因：预热失败不提示，随后 renderCharts 正式加载时会重试并显示兜底文案
        });
        await Promise.all([load(state.range), loadRequests()]);
        if (!root()) return;
        if (root().getClientRects().length > 0) renderAll();
    }

    // 挂到宿主容器（应用页面标签页调用）：登记宿主 → 建骨架并加载 → 返回卸载函数
    // （关标签时释放 ECharts 实例与 resize 监听，否则实例与 DOM 一起泄漏）。
    function mount(host?: any) {
        if (!host) return null;
        hostEl = host;
        state.mounted = false;
        renderUsageStatsPane().catch(() => {});
        return () => {
            disposeCharts();
            clearTimeout(logQueryTimer);
            logModelPicker = null;
            logKindPicker = null;
            logRangePicker = null;
            logQueryInput = null;
            logResetBtn = null;
            if (chartResizeObserver) {
                chartResizeObserver.disconnect();
                chartResizeObserver = null;
            }
            window.removeEventListener('resize', scheduleChartResize);
            state.resizeBound = false;
            if (hostEl) hostEl.classList.remove('us-root');
            hostEl = null;
            state.mounted = false;
        };
    }

    return {mount, renderUsageStatsPane};
}

function normalizeSnapshot(raw?: any, range?: any) {
    const base = emptySnapshot(range);
    const snap = raw && typeof raw === 'object' ? raw : {};
    const heatmap = snap.heatmap && typeof snap.heatmap === 'object' ? snap.heatmap : {};
    return {
        ...base,
        ...snap,
        range: snap.range || range,
        generatedAt: Number(snap.generatedAt) || 0,
        summary: {...base.summary, ...(snap.summary && typeof snap.summary === 'object' ? snap.summary : {})},
        heatmap: {
            ...base.heatmap,
            ...heatmap,
            days: Array.isArray(heatmap.days) ? heatmap.days : [],
        },
        dailyModelUsage: Array.isArray(snap.dailyModelUsage) ? snap.dailyModelUsage : [],
        hourlyUsage: Array.isArray(snap.hourlyUsage) ? snap.hourlyUsage : [],
        models: Array.isArray(snap.models) ? snap.models : [],
        accounts: Array.isArray(snap.accounts) ? snap.accounts : [],
        purposes: Array.isArray(snap.purposes) ? snap.purposes : [],
        allModels: Array.isArray(snap.allModels) ? snap.allModels : [],
        error: typeof snap.error === 'string' ? snap.error : '',
    };
}

function timeText(ms?: any) {
    const date = new Date(Number(ms) || 0);
    if (Number.isNaN(date.getTime())) return '';
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}
