// @ts-check
// chart-render.ts：ECharts option JSON → SSR 静态 SVG（方案 L2，+1.07 MiB 懒加载）。
// 模型给的是数据不是代码：纯 JSON、禁 rich、formatter 只许字符串模板、强制 animation:false、背景透明、禁外链。
// 库在应用侧跑、renderToSVGString 产出静态 SVG 后仍走 sanitizeWidgetHtml → Shadow DOM 管线，
// 卡片里从头到尾没有可执行代码，禁脚本边界不变。静态 SVG 不支持 CSS 变量，
// 主题色在渲染时经 resolveChartColors 注入具体色值；主题切换由 widget.ts 触发重渲染。

import {resolveChartColors} from './visual-spec.ts';
import {createLruCache} from './render-cache.ts';

// ECharts option / 主题调色板是动态 JSON 对象（边界数据，按读写字段收窄）。
type OptNode = Record<string, any>;
type ThemeColors = Record<string, any>;

// 解析后的颜色（rgb 各通道 0–255 + alpha 0–1）。
interface Rgba {r: number; g: number; b: number; a: number}

// 白名单校验结果。
type ValidateResult = {ok: true, option: OptNode} | {ok: false, error: string};

// ECharts 全局库（外部 vendor 脚本动态注入，运行时形态由库自身决定）。
type EChartsLib = {
    init: (dom: null, theme: null, opts: Record<string, unknown>) => {
        setOption: (option: OptNode) => void;
        renderToSVGString: () => string;
        dispose: () => void;
    };
};

// 白名单校验阈值：防止极端 JSON 拖住渲染进程。
const MAX_OPTION_NODES = 20000;
const MAX_OPTION_DEPTH = 12;
// 禁字段：rich 是 HTML 富文本入口（方案 §3.5）。formatter 之前与 rich 一起整禁，
// 但纯 JSON 里 formatter 只能是字符串，而 ECharts 对字符串只做 {a}/{b}/{c} 占位符替换、
// 不执行代码——字符串模板（'{b}: {c}'）是纯数据，放开；函数形态进不了 JSON，
// 模型把函数源码当字符串塞进来的写法单独拦下（渲染出来也是乱文本，拒绝后模型会改）。
const FORBIDDEN_KEYS = new Set(['rich']);
// formatter 字符串里长得像函数源码的形态：function(...) 与箭头函数。
const FUNCTION_LIKE_RE = /^\s*(?:function\b|[\w$]+\s*=>|\([^)]*\)\s*=>)/;

// SSR 画布尺寸：显式给 width/height，输出带 viewBox，由卡片 CSS 缩放。
const SSR_WIDTH = 640;
const SSR_HEIGHT = 360;

const cache = createLruCache(40);

let echartsLoadPromise: Promise<EChartsLib> | null = null;

// ===== ECharts 加载与校验（echartsOf / ensureEcharts / validateEchartsOption） =====
// window.echarts 由 vendor 脚本注入，非标准 DOM 属性，局部 cast 访问。
const echartsOf = () => (window as unknown as {echarts?: EChartsLib}).echarts;

// ensureEcharts 懒加载 ECharts（/vendor/echarts/echarts.min.js）。
// AI 可视化卡片与设置 → 使用统计共用同一次加载；失败可重试（promise 置空）。
export function ensureEcharts(): Promise<EChartsLib> {
    const existing = echartsOf();
    if (existing) return Promise.resolve(existing);
    if (echartsLoadPromise) return echartsLoadPromise;
    echartsLoadPromise = new Promise<EChartsLib>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/vendor/echarts/echarts.min.js';
        script.onload = () => {
            const lib = echartsOf();
            if (!lib) {
                echartsLoadPromise = null;
                reject(new Error('echarts 库加载失败'));
                return;
            }
            resolve(lib);
        };
        script.onerror = () => {
            echartsLoadPromise = null;
            reject(new Error('echarts 库加载失败'));
        };
        document.head.appendChild(script);
    });
    return echartsLoadPromise;
}

// validateEchartsOption 解析并校验 option（纯函数，供测试）。
// 返回 {ok:true, option} 或 {ok:false, error}；校验不过由卡片降级显示源码。
export function validateEchartsOption(text: unknown): ValidateResult {
    let option: OptNode;
    try {
        option = JSON.parse(String(text || ''));
    } catch (e) {
        return {ok: false, error: 'option 不是合法 JSON：' + String((e as {message?: string} | null)?.message || e)};
    }
    if (!option || typeof option !== 'object' || Array.isArray(option)) {
        return {ok: false, error: 'option 必须是 JSON 对象'};
    }
    let nodes = 0;
    const walk = (value: unknown, key: string | null, depth: number): void => {
        if (nodes++ > MAX_OPTION_NODES) throw new Error('option 过大');
        if (depth > MAX_OPTION_DEPTH) throw new Error('option 嵌套过深');
        if (key && FORBIDDEN_KEYS.has(key)) throw new Error('禁止使用 ' + key + ' 字段（富文本 HTML 入口）');
        if (key === 'formatter') {
            if (typeof value !== 'string') throw new Error('formatter 只支持字符串模板（JSON 里写不了函数）');
            if (FUNCTION_LIKE_RE.test(value)) throw new Error('formatter 要写 "{a}/{b}/{c}" 字符串模板，不是函数源码');
        }
        if (typeof value === 'string') {
            if (/^(https?:)?\/\//i.test(value.trim())) throw new Error('禁止外链资源：' + value.slice(0, 80));
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) walk(item, null, depth + 1);
            return;
        }
        if (value && typeof value === 'object') {
            for (const k of Object.keys(value)) walk((value as OptNode)[k], k, depth + 1);
        }
    };
    try {
        walk(option, null, 0);
    } catch (e) {
        return {ok: false, error: String((e as {message?: string} | null)?.message || e)};
    }
    return {ok: true, option};
}

// option 里的 var(--xxx) 字符串 → 当前主题具体色值；识别不了的变量保留原值。
const VAR_SLOT: Record<string, string> = {
    '--text': 'text', '--muted': 'muted', '--panel': 'panel', '--panel2': 'panel2',
    '--bg': 'bg', '--border': 'border', '--accent': 'accent', '--on-accent': 'onAccent',
    '--green': 'green', '--red': 'red', '--warn': 'warn',
};
const VAR_RE = /^var\((--[A-Za-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/;

// ===== 颜色工具（resolveVarValue / parseColor / relativeLuminance / contrastRatio） =====
function resolveVarValue(text: unknown, colors: ThemeColors): string | null {
    const m = String(text).trim().match(VAR_RE);
    if (!m) return null;
    const slot = VAR_SLOT[m[1]];
    if (slot) return colors[slot];
    const fallback = m[2] ? m[2].trim() : '';
    return fallback || null;
}

// —— 主题可读性工具（WCAG 相对亮度 / 对比度）——
// ECharts 自带的默认配色是给「白底浅灰界面」设计的：轴标签 #54555a、分割线 #dbdee4、
// 轴线 #54555a、系列标签「深灰字 + 白色描边」。整套直接搬到深色卡片上会同时翻车：
// 轴标签几乎看不见（#54555a 在 #303236 上约 1.5:1）、分割线刺眼（#dbdee4 约 15:1）、
// 数值标签糊成一团（深灰字被白描边包住）。所以主题注入除了填色，还要做「对比度体检」。
function srgbToLinear(channel: number): number {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// parseColor 解析 #rgb / #rrggbb / #rrggbbaa / rgb() / rgba()；解析不了返回 null。
function parseColor(value: unknown): Rgba | null {
    const text = String(value == null ? '' : value).trim().toLowerCase();
    if (!text) return null;
    if (text[0] === '#') {
        const hex = text.slice(1);
        const expand = (s: string) => parseInt(s.length === 1 ? s + s : s, 16);
        if (hex.length === 3 || hex.length === 4) {
            return {
                r: expand(hex[0]), g: expand(hex[1]), b: expand(hex[2]),
                a: hex.length === 4 ? expand(hex[3]) / 255 : 1,
            };
        }
        if (hex.length === 6 || hex.length === 8) {
            return {
                r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16),
                b: parseInt(hex.slice(4, 6), 16), a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
            };
        }
        return null;
    }
    const m = text.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
        const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
        if (parts.length >= 3 && parts.slice(0, 3).every((n) => !Number.isNaN(n))) {
            return {
                r: parts[0], g: parts[1], b: parts[2],
                a: parts.length > 3 && !Number.isNaN(parts[3]) ? parts[3] : 1,
            };
        }
    }
    return null;
}

function relativeLuminance(color: unknown): number | null {
    const c = parseColor(color);
    if (!c) return null;
    return 0.2126 * srgbToLinear(c.r) + 0.7152 * srgbToLinear(c.g) + 0.0722 * srgbToLinear(c.b);
}

// contrastRatio 算前景 / 背景对比度；半透明色先按背景合成。
export function contrastRatio(foreground: unknown, background: unknown): number | null {
    const bg = parseColor(background);
    if (!bg) return null;
    const fg = parseColor(foreground);
    if (!fg) return null;
    let fr = fg.r, fgc = fg.g, fb = fg.b;
    if (fg.a < 1) {
        fr = fg.r * fg.a + bg.r * (1 - fg.a);
        fgc = fg.g * fg.a + bg.g * (1 - fg.a);
        fb = fg.b * fg.a + bg.b * (1 - fg.a);
    }
    const lum = (r: number, g: number, b: number) => 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
    const l1 = lum(fr, fgc, fb);
    const l2 = lum(bg.r, bg.g, bg.b);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
}

// TEXT_MIN_CONTRAST 文字与卡片底色的最低对比度（WCAG AA 正文 4.5:1）。
const TEXT_MIN_CONTRAST = 4.5;

// ===== 可读性保障与主题风格（enforceReadableText / themeLineStyle / themeAxis / themeTitle / themeLegend / themeRadar / themeVisualMap） =====
// enforceReadable 检查文字色在卡片底色上是否够清楚；不够就换成兜底色。
// 模型偶尔会写死 #333 / #000 这类浅底专用色，深色主题下等于隐形——这里兜住。
export function enforceReadableText(node: OptNode, key: string, colors: ThemeColors, fallback: unknown): void {
    if (!node || typeof node !== 'object') return;
    const value = node[key];
    if (typeof value !== 'string' || !value.trim()) return;
    const ratio = contrastRatio(value, colors.panel2);
    if (ratio === null || ratio >= TEXT_MIN_CONTRAST) return;
    node[key] = fallback || colors.text;
}

// ensureObject 取 host[key] 子对象；不存在就建，存在但不是对象（如 false）返回 null。
function ensureObject(host: OptNode, key: string): OptNode | null {
    if (!host || typeof host !== 'object') return null;
    if (host[key] === undefined || host[key] === null) {
        host[key] = {};
    }
    return typeof host[key] === 'object' && !Array.isArray(host[key]) ? host[key] : null;
}

// 给轴线和参考网格填各自的主题色，保留显式颜色。
function themeLineStyle(host: OptNode, key: string, color: string): void {
    const node = ensureObject(host, key);
    if (!node) return;
    const style = ensureObject(node, 'lineStyle');
    if (style && style.color === undefined) style.color = color;
}

// 分类轴的标签是「名字」（主信息），用正文色；数值轴标签是刻度数字（次要信息），用次要色。
const AXIS_TYPE_VALUE = new Set(['value', 'log', 'time']);

function themeAxis(axis: OptNode, colors: ThemeColors): void {
    if (!axis || typeof axis !== 'object' || Array.isArray(axis)) return;
    const type = String(axis.type || 'value');
    const isCategory = type === 'category';

    const label = ensureObject(axis, 'axisLabel');
    if (label) {
        label.hideOverlap ??= true;
        const fallback = isCategory ? colors.text : colors.muted;
        if (label.color === undefined) label.color = fallback;
        enforceReadableText(label, 'color', colors, fallback);
    }
    const nameStyle = ensureObject(axis, 'nameTextStyle');
    if (nameStyle) {
        if (nameStyle.color === undefined) nameStyle.color = colors.text;
        enforceReadableText(nameStyle, 'color', colors, colors.text);
    }
    themeLineStyle(axis, 'axisLine', colors.chartAxis);
    themeLineStyle(axis, 'axisTick', colors.chartAxis);
    // 分类轴默认不画分割线，别凭空造出来；数值轴的分割线是默认可见的，填主题边框色。
    if (axis.splitLine !== false && (axis.splitLine !== undefined || AXIS_TYPE_VALUE.has(type))) {
        themeLineStyle(axis, 'splitLine', colors.chartGrid);
        const grid = axis.splitLine?.lineStyle;
        if (grid && typeof grid === 'object' && !Array.isArray(grid)) grid.type ??= 'dashed';
    }
}

function themeAxes(option: OptNode, colors: ThemeColors): void {
    for (const key of ['xAxis', 'yAxis', 'angleAxis', 'radiusAxis', 'singleAxis']) {
        const value = option[key];
        if (!value) continue;
        const list = Array.isArray(value) ? value : [value];
        for (const axis of list) themeAxis(axis, colors);
    }
}

function themeTitle(option: OptNode, colors: ThemeColors): void {
    const title = option.title;
    if (!title || typeof title !== 'object') return;
    const style = ensureObject(title, 'textStyle');
    if (style) {
        if (style.color === undefined) style.color = colors.text;
        enforceReadableText(style, 'color', colors, colors.text);
    }
    const sub = ensureObject(title, 'subtextStyle');
    if (sub) {
        if (sub.color === undefined) sub.color = colors.muted;
        enforceReadableText(sub, 'color', colors, colors.muted);
    }
}

function themeLegend(option: OptNode, colors: ThemeColors): void {
    const legend = option.legend;
    if (!legend || typeof legend !== 'object') return;
    const list = Array.isArray(legend) ? legend : [legend];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        item.itemGap ??= 16;
        item.itemWidth ??= 18;
        item.itemHeight ??= 11;
        const style = ensureObject(item, 'textStyle');
        if (style) {
            if (style.color === undefined) style.color = colors.text;
            enforceReadableText(style, 'color', colors, colors.text);
        }
        const itemStyle = ensureObject(item, 'itemStyle');
        if (itemStyle && itemStyle.borderColor === undefined) itemStyle.borderColor = colors.border;
    }
}

function themeSeriesLabels(option: OptNode, colors: ThemeColors): void {
    const series = option.series;
    if (!Array.isArray(series)) return;
    for (const item of series) {
        if (!item || typeof item !== 'object') continue;
        // 有些图型（sankey / funnel / treemap 等）默认就显示标签，模型常整段不写 label 对象——
        // 这时也得建出来，否则默认的 #333 深灰字会原样留在深色卡片上（实测桑基图节点名几乎看不见）。
        // 只对「默认显示标签」的图型建，避免给不显示标签的图型凭空造出标签。
        const type = String(item.type || '');
        const labelDefaultsOn = LABEL_DEFAULT_ON.has(type);
        const label = item.label && typeof item.label === 'object' ? item.label : (labelDefaultsOn ? ensureObject(item, 'label') : null);
        if (!label) continue;
        const inside = String(label.position == null ? '' : label.position).toLowerCase().startsWith('inside');
        if (!inside) {
            // 外侧标签默认是「深灰字 + 白色描边」：深色主题下白描边会糊成一团，
            // 描边改成卡片底色 → 只剩干净的一行字（浅色主题里白描边本就看不见）。
            if (label.color === undefined) label.color = colors.text;
            if (label.textBorderColor === undefined) label.textBorderColor = colors.panel2;
            // 外侧标签的背景就是卡片底色，可以按对比度体检；内侧标签压在色块上，
            // 背景色未知，动了反而可能把白字改成黑字——保持模型给的原样。
            enforceReadableText(label, 'color', colors, colors.text);
        }
    }
}

// 默认就显示标签的图型（ECharts 文档里 label.show 默认 true）。
// 这些图型即使模型没写 label 对象，标签也会被画出来，主题注入必须建出 label 才能改色。
const LABEL_DEFAULT_ON = new Set(['sankey', 'funnel', 'treemap', 'sunburst', 'gauge', 'graph']);

// markLine / markPoint 的标签：ECharts 默认配色是给白底设计的，深色卡片上会同时翻车——
// markLine 标签是「深灰字 + 白描边」，且默认 position='end' 落在网格右边界之外：SSR 画布固定
// 640 宽，实测标签从 x=619 起向右延伸、只剩 21px，文字直接被裁成半截
// （"ai-panel 守卫基线 8000" 只剩 "ai-p"）；markPoint 标签是深灰字，压在系列色水滴内部，几乎看不见。
// 处理：markLine 标签默认移到网格内部（insideEndTop，模型显式指定位置则保留），字色走正文色、
// 描边换成卡片底色；markPoint 标签压在系列色块上，字色走 --chart-on-series（系列色上的字色）。
// 标签也可能写在 markLine.data[i].label / markPoint.data[i].label 上，一并处理。
function themeMarkLabel(label: OptNode, colors: ThemeColors, onSeries: boolean): void {
    if (!label || typeof label !== 'object' || Array.isArray(label)) return;
    if (onSeries) {
        if (label.color === undefined) label.color = colors.chartOnSeries;
        return;
    }
    if (label.position === undefined) label.position = 'insideEndTop';
    if (label.color === undefined) label.color = colors.text;
    if (label.textBorderColor === undefined) label.textBorderColor = colors.panel2;
    enforceReadableText(label, 'color', colors, colors.text);
}

function themeMark(host: OptNode, key: string, colors: ThemeColors, onSeries: boolean): void {
    const mark = host[key];
    if (!mark || typeof mark !== 'object' || Array.isArray(mark)) return;
    // markLine 的标签默认就显示（show 默认 true），模型常整段不写 label 对象——
    // 这时也得把位置挪进网格内侧，否则照样被画布右边界裁掉。
    themeMarkLabel(onSeries ? mark.label : ensureObject(mark, 'label'), colors, onSeries);
    const data = mark.data;
    if (!Array.isArray(data)) return;
    for (const item of data) {
        if (item && typeof item === 'object' && !Array.isArray(item)) themeMarkLabel(item.label, colors, onSeries);
    }
}

function themeSeriesMarks(option: OptNode, colors: ThemeColors): void {
    const series = option.series;
    if (!Array.isArray(series)) return;
    for (const item of series) {
        if (!item || typeof item !== 'object') continue;
        themeMark(item, 'markLine', colors, false);
        themeMark(item, 'markPoint', colors, true);
    }
}

function themeRadar(option: OptNode, colors: ThemeColors): void {
    const radar = option.radar;
    if (!radar || typeof radar !== 'object') return;
    const name = ensureObject(radar, 'axisName');
    if (name) {
        if (name.color === undefined) name.color = colors.text;
        enforceReadableText(name, 'color', colors, colors.text);
    }
    themeLineStyle(radar, 'axisLine', colors.chartAxis);
    themeLineStyle(radar, 'splitLine', colors.chartGrid);
    const area = ensureObject(radar, 'splitArea');
    const areaStyle = area && ensureObject(area, 'areaStyle');
    if (areaStyle && areaStyle.color === undefined) areaStyle.color = [colors.bg, colors.panel];
    // 雷达系列的填充（series[].areaStyle）默认是半透明蓝，在深色卡片上几乎看不见。
    // 用系列色 + 透明度生成可见的填充；模型显式指定 areaStyle.color 时保留。
    const series = option.series;
    if (!Array.isArray(series)) return;
    for (const item of series) {
        if (!item || typeof item !== 'object' || item.type !== 'radar') continue;
        const s = ensureObject(item, 'areaStyle');
        if (s && s.color === undefined) {
            // 取该系列在调色板里的色（option.color 已注入），加透明度
            const idx = series.indexOf(item);
            const base = Array.isArray(option.color) ? option.color[idx % option.color.length] : colors.accent;
            s.color = withAlpha(base, 0.28);
        }
    }
}

// withAlpha 给 #rrggbb 颜色加透明度；解析不了原样返回。
function withAlpha(color: unknown, alpha: number): string {
    const text = String(color == null ? '' : color).trim();
    const m = text.match(/^#([\da-f]{6})$/i);
    if (!m) return text;
    const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0');
    return '#' + m[1] + a;
}

function themeVisualMap(option: OptNode, colors: ThemeColors): void {
    const visualMap = option.visualMap;
    if (!visualMap) return;
    const list = Array.isArray(visualMap) ? visualMap : [visualMap];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const style = ensureObject(item, 'textStyle');
        if (style) {
            if (style.color === undefined) style.color = colors.muted;
            enforceReadableText(style, 'color', colors, colors.muted);
        }
    }
}

// 静态 SVG 和可交互的 ECharts 共用默认值。保留显式样式，不平滑原始数据或修改量程。
function themeSeriesShapes(option: OptNode, colors: ThemeColors): void {
    const list = Array.isArray(option.series) ? option.series : [option.series];
    for (const s of list) {
        if (!s || typeof s !== 'object') continue;
        const style = (defaults: OptNode) => {
            const item = ensureObject(s, 'itemStyle');
            if (item) for (const [key, value] of Object.entries(defaults)) item[key] ??= value;
        };
        switch (s.type) {
            case 'bar':
                if (!s.stack) style({borderRadius: 5});
                s.barMaxWidth ??= 56;
                break;
            case 'radar':
            case 'line': {
                const line = ensureObject(s, 'lineStyle');
                if (line) { line.width ??= 2.5; line.cap ??= 'round'; line.join ??= 'round'; }
                s.symbol ??= 'circle';
                s.symbolSize ??= 7;
                style({borderColor: colors.panel2, borderWidth: 1.5});
                break;
            }
            case 'pie':
                style({borderColor: colors.panel2, borderWidth: 2, borderRadius: 4});
                s.avoidLabelOverlap ??= true;
                break;
            case 'heatmap':
                style({borderColor: colors.panel2, borderWidth: 1, borderRadius: 3});
                break;
            case 'scatter':
                style({borderColor: colors.panel2, borderWidth: 1, opacity: .82});
                break;
            case 'sankey': {
                const line = ensureObject(s, 'lineStyle');
                if (line) { line.color ??= 'gradient'; line.opacity ??= .38; }
                break;
            }
        }
    }
}

// 交互配置：静态 SVG 里全是死配置——tooltip / axisPointer 不输出任何东西（实测 SSR 产物里
// 连 tooltip 的 DOM 都没有），dataZoom / toolbox / brush / timeline 反而会画出滑块与按钮占掉
// 绘图区（dataZoom 直接缩小网格）。模型仍会习惯性照抄网页版模板，这里统一剥掉，
// 让「写不写都一样」变成「写了也不占地方」。
const INTERACTION_KEYS = ['tooltip', 'dataZoom', 'toolbox', 'brush', 'timeline', 'axisPointer'];

function stripInteraction(option: OptNode): void {
    for (const key of INTERACTION_KEYS) {
        if (key in option) delete option[key];
    }
    // 坐标轴上的 axisPointer 是 tooltip 的伴生配置，一并清掉。
    for (const axisKey of ['xAxis', 'yAxis', 'angleAxis', 'radiusAxis', 'singleAxis']) {
        const value = option[axisKey];
        if (!value) continue;
        const list = Array.isArray(value) ? value : [value];
        for (const axis of list) {
            if (axis && typeof axis === 'object' && !Array.isArray(axis) && 'axisPointer' in axis) delete axis.axisPointer;
        }
    }
}

// ===== 渲染与应用（applyThemeToOption / resolveVarDeep / renderEchartsToSvg） =====
// applyThemeToOption 注入主题（纯函数，供测试）：调色板、文本色、强制关动画、透明背景，
// 剥掉静态 SVG 里无意义的交互配置，并把坐标轴 / 标签 / 图例 / 标题的默认配色换成主题色
// （模型显式指定的色值保留，只做对比度体检）。
export function applyThemeToOption(option: OptNode, {colors, series}: ReturnType<typeof resolveChartColors>): OptNode {
    option.animation = false;
    option.animationDuration = 0;
    stripInteraction(option);
    if (!option.backgroundColor) option.backgroundColor = 'transparent';
    if (!option.textStyle) option.textStyle = {};
    if (!option.textStyle.color) option.textStyle.color = colors.text;
    // SSR 会把字体串直接放入双引号属性，用无引号的 CSS 字体族名，避免截断 XML。
    option.textStyle.fontFamily ??= 'Segoe UI, Microsoft YaHei UI, sans-serif';
    if (!option.color) {
        option.color = [...series];
    }
    resolveVarDeep(option, colors);
    themeAxes(option, colors);
    themeTitle(option, colors);
    themeLegend(option, colors);
    themeSeriesShapes(option, colors);
    themeSeriesLabels(option, colors);
    themeSeriesMarks(option, colors);
    themeRadar(option, colors);
    themeVisualMap(option, colors);
    return option;
}

function resolveVarDeep(node: unknown, colors: ThemeColors): void {
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
            if (typeof node[i] === 'string') {
                const resolved = resolveVarValue(node[i], colors);
                if (resolved !== null) node[i] = resolved;
            } else resolveVarDeep(node[i], colors);
        }
        return;
    }
    if (node && typeof node === 'object') {
        const rec = node as OptNode;
        for (const key of Object.keys(rec)) {
            const value = rec[key];
            if (typeof value === 'string') {
                const resolved = resolveVarValue(value, colors);
                if (resolved !== null) rec[key] = resolved;
            } else resolveVarDeep(value, colors);
        }
    }
}

// renderEchartsToSvg 校验 + 注入主题 + SSR 出静态 SVG 字符串；失败抛错由卡片降级显示源码。
// SSR 实例用完即 dispose，不持有活动实例；结果按「内容 + 主题」缓存（消息重渲染 / 主题切换都命中）。
export async function renderEchartsToSvg(code: unknown, themeId: unknown): Promise<string> {
    const validated = validateEchartsOption(code);
    if (!validated.ok) throw new Error(validated.error);
    const option = validated.option;
    const palette = resolveChartColors();
    const cacheKey = (themeId || '') + ':' + JSON.stringify(palette) + ':' + code;
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;
    applyThemeToOption(option, palette);
    const echarts = await ensureEcharts();
    const chart = echarts.init(null, null, {renderer: 'svg', ssr: true, width: SSR_WIDTH, height: SSR_HEIGHT});
    let svg;
    try {
        chart.setOption(option);
        svg = chart.renderToSVGString();
    } finally {
        chart.dispose();
    }
    if (/<script/i.test(svg)) throw new Error('SSR 产物包含脚本，已拒绝');
    cache.set(cacheKey, svg);
    return svg;
}
