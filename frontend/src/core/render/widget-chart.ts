// widget-chart.ts：先走通用深度/节点预算，再重建一个与原始 option 无引用关系的受限数据集。
// 初始图、可见交互、降级和离线导出只消费此投影与有界的图例/横轴状态。
import {applyThemeToOption, ensureEcharts, validateEchartsOption} from './chart-render.ts';
import {VISUAL_BUDGET as B, resolveChartColors} from './visual-spec.ts';
import {widgetPalette, type WidgetHost, type WidgetView} from './widget-host.ts';
import {checkedSnapshot} from './widget-snapshot.ts';

type RecordData = Record<string, unknown>;
type Point = number | readonly [number, number];
type Series = Readonly<{name: string; type: 'bar' | 'line' | 'scatter'; data: readonly Point[]}>;
type ChartSpec = Readonly<{categories: readonly string[] | null; series: readonly Series[]; min: number; max: number}>;
type ChartState = {shown: readonly boolean[]; from: number; to: number};

function fields(value: unknown, keys: string[]): asserts value is RecordData {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
        keys.some(k => !Object.hasOwn(value, k))) throw new Error('不支持的交互图字段，请改用简化的坐标轴与系列');
}
function label(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > B.liveLabel ||
        /[<>{}\u0000-\u001f]|(?:https?|data|javascript|image|file):|url\s*\(/i.test(value) ||
        value in Object.prototype) throw new Error('图表名称和标签须为简短纯文本');
    return value;
}
function number(value: unknown) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new Error('图表数值无效');
    return value;
}

export function parseLiveChart(source: string): ChartSpec {
    const input = validateEchartsOption(source);
    if (!input.ok) throw new Error(input.error);
    const opt: unknown = input.option;
    fields(opt, ['xAxis','yAxis','series']);
    fields(opt.yAxis, ['type']);
    if (opt.yAxis.type !== 'value') throw new Error('纵轴须为数值轴');
    const category = (opt.xAxis as RecordData | undefined)?.type === 'category';
    fields(opt.xAxis, category ? ['type','data'] : ['type']);
    if (category && (!Array.isArray(opt.xAxis.data) || !opt.xAxis.data.length || opt.xAxis.data.length > B.livePoints)) throw new Error('分类轴长度无效');
    if (!category && opt.xAxis.type !== 'value') throw new Error('横轴类型无效');
    const categories = category ? Object.freeze((opt.xAxis.data as unknown[]).map(label)) : null;
    if (!Array.isArray(opt.series) || !opt.series.length || opt.series.length > B.liveSeries) throw new Error('系列数量超限');
    let points = 0, min = Infinity, max = -Infinity;
    const names = new Set<string>();
    const series: Series[] = [];
    for (const item of opt.series) {
        fields(item, ['type','name','data']);
        const name = label(item.name), type = item.type;
        if (names.has(name)) throw new Error('系列名重复');
        names.add(name);
        if (!Array.isArray(item.data) || !item.data.length || (points += item.data.length) > B.livePoints) throw new Error('数据点数量无效或超限');
        if (type !== 'line' && type !== 'bar' && type !== 'scatter') throw new Error('仅支持线、柱、散点图');
        if ((type === 'scatter') === category || (categories && item.data.length !== categories.length)) throw new Error('坐标轴与系列类型或长度不一致');
        const data = item.data.map((v: unknown): Point => {
            if (category) return number(v);
            if (!Array.isArray(v) || v.length !== 2) throw new Error('散点须为数值对');
            const x = number(v[0]);
            min = Math.min(min, x); max = Math.max(max, x);
            return Object.freeze([x, number(v[1])] as const);
        });
        series.push(Object.freeze({type, name, data: Object.freeze(data)}));
    }
    return Object.freeze({categories, series: Object.freeze(series), min: category ? 0 : min, max: categories ? categories.length - 1 : max});
}
export function initialChartState(spec: ChartSpec): ChartState {
    return {shown: spec.series.map(() => true), from: spec.min, to: spec.max};
}
export function chartOption(spec: ChartSpec, state: ChartState, live: boolean) {
    const {from, to, shown} = state;
    if (shown.length !== spec.series.length || shown.some(s => typeof s !== 'boolean') ||
        !Number.isFinite(from) || !Number.isFinite(to) || from < spec.min || to > spec.max || from > to ||
        (spec.categories && (!Number.isInteger(from) || !Number.isInteger(to)))) throw new Error('图表显示范围无效');
    const selected = Object.fromEntries(spec.series.map((s, i) => [s.name, shown[i]]));
    const slice = <T,>(items: readonly T[]) => live ? [...items] : items.slice(from, to + 1);
    const series = spec.series.map((s,i) => ({
        id: 'series-' + i, type: s.type, name: s.name,
        data: spec.categories ? slice(s.data) : s.data.flatMap((p): number[][] =>
            typeof p !== 'number' && (live || (p[0] >= from && p[0] <= to)) ? [[...p]] : []),
    }));
    const option = applyThemeToOption({
        backgroundColor: widgetPalette().bg,
        grid: {top: 54, right: 22, bottom: live ? 66 : 24, left: 18, containLabel: true},
        xAxis: spec.categories ? {type:'category', data:slice(spec.categories)}
            : {type:'value', min:live ? spec.min : from, max:live ? spec.max : to},
        yAxis:{type:'value'}, legend:{selected, type: live ? 'scroll' : 'plain', top: 6}, series,
    }, resolveChartColors());
    if (live) {
        option.tooltip = {renderMode:'richText', trigger: spec.categories ? 'axis' : 'item', confine:true, transitionDuration:0};
        if (spec.max > spec.min) option.dataZoom = [{type:'slider', xAxisIndex:0, startValue:from, endValue:to,
            showDataShadow:false, filterMode:'filter', bottom:12, height:20, brushSelect:false}];
    }
    return option;
}

// SSR 的 SVG 样式表只描述悬停。仅把固定的字体展示属性投影为 SVG 属性，
// 再用公共独立文档检查，预览和另存共享同一个结果。
function staticChart(lib: Awaited<ReturnType<typeof ensureEcharts>>, spec: ChartSpec, state: ChartState, transparent = false) {
    const chart = lib.init(null, null, {renderer:'svg', ssr:true, width:680, height:340});
    try {
        const option = chartOption(spec, state, false);
        if (transparent) option.backgroundColor = 'transparent';
        chart.setOption(option);
        const doc = new DOMParser().parseFromString(chart.renderToSVGString(), 'image/svg+xml');
        for (const style of doc.querySelectorAll('style')) style.remove();
        for (const el of doc.querySelectorAll<SVGElement>('[style]')) {
            for (const key of ['font-size','font-weight','font-style','font-family','text-anchor']) {
                const value = el.style.getPropertyValue(key);
                if (value && /^[\w\s.,'"-]+$/.test(value)) el.setAttribute(key, value);
            }
            el.removeAttribute('style');
        }
        return checkedSnapshot(new XMLSerializer().serializeToString(doc.documentElement));
    } finally { chart.dispose(); }
}

type LiveInstance = {
    setOption(o: object, replace?: boolean): void;
    getOption(): {dataZoom?: {startValue?: number; endValue?: number}[]};
    on(name: string, listener: (event: {selected: Record<string, boolean>}) => void): void;
    resize(): void; dispose(): void;
};
const active = new Set<LiveInstance>();
const waiting = new Set<() => void>();
function wakeNext() { if (active.size < B.liveCharts) waiting.values().next().value?.(); }

export async function mountLiveChart(host: WidgetHost, spec: ChartSpec): Promise<WidgetView> {
    const lib = await ensureEcharts();
    let state = initialChartState(spec), instance: LiveInstance | null = null;
    let visible = false, closed = false, failed = false;
    const stage = document.createElement('div');
    stage.className = 'ai-widget-chart';
    const hint = document.createElement('small');
    function preview(text: string) {
        const image = document.createElement('img');
        image.alt = '图表 · ' + spec.series.map(s => s.name).join('、');
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(staticChart(lib, spec, state));
        stage.replaceChildren(image); hint.textContent = text;
        host.changed(true);
    }
    function readRange() {
        const range = instance?.getOption().dataZoom?.[0];
        if (!range) return;
        const from = Number(range.startValue), to = Number(range.endValue);
        if (!Number.isFinite(from) || !Number.isFinite(to)) return;
        const limit = (n: number) => Math.max(spec.min, Math.min(spec.max, spec.categories ? Math.round(n) : n));
        state = {...state, from:limit(Math.min(from,to)), to:limit(Math.max(from,to))};
    }
    function release() {
        waiting.delete(activate);
        if (!instance) return;
        const old = instance; instance = null; active.delete(old);
        try { old.dispose(); } finally { queueMicrotask(wakeNext); }
    }
    function fallback() {
        failed = true;
        release();
        preview('交互不可用，已保留静态图');
    }
    function activate() {
        waiting.delete(activate);
        if (closed || !visible || !host.interactive || instance || failed || !host.current() || !stage.clientWidth || !stage.clientHeight) return;
        if (active.size >= B.liveCharts) {
            waiting.add(activate); hint.textContent = '静态预览 · 等待空闲图表'; return;
        }
        try {
            const el = document.createElement('div');
            el.style.cssText = 'width:100%;height:100%';
            stage.replaceChildren(el);
            const chart = instance = (lib as unknown as {init(el: HTMLElement, theme: null, o: object): LiveInstance})
                .init(el, null, {renderer:'canvas',devicePixelRatio:Math.min(window.devicePixelRatio || 1, 2)});
            active.add(chart);
            chart.setOption(chartOption(spec, state, true));
            chart.on('legendselectchanged', event => {
                if (instance === chart) state = {...state, shown:spec.series.map(s => event.selected[s.name] !== false)};
            });
            chart.on('datazoom', () => { if (instance === chart) readRange(); });
            hint.textContent = '点图例切换系列 · 拖动下方滑块缩放';
        } catch { fallback(); }
    }
    preview('静态预览');
    host.body.replaceChildren(stage, hint);
    return {
        read() { readRange(); return {version:1,mode:'echarts', ...state, shown:[...state.shown]}; },
        restore(next) {
            if (next.mode !== 'echarts') return;
            const projected = {shown:[...next.shown], from:next.from, to:next.to};
            chartOption(spec, projected, false); // 校验范围与系列数量后才可替换。
            state = projected;
            preview('静态预览');
        },
        visible(on) {
            visible = on;
            if (on) activate();
            else {
                const live = !!instance;
                readRange();
                release();
                if (live) preview('静态预览');
            }
        },
        resize() { try { if (instance) instance.resize(); else activate(); } catch { fallback(); } },
        theme() {
            try {
                if (instance) instance.setOption(chartOption(spec, state, true), true);
                else preview('静态预览');
            } catch { fallback(); }
        },
        reset() { state = initialChartState(spec); preview('静态预览'); },
        snapshot(transparent) { readRange(); return staticChart(lib, spec, state, transparent); },
        dispose() { closed = true; release(); },
    };
}
