// AI 回答里的可视化卡片（svg / html / mermaid / echarts / graph / wordcloud 围栏代码块）。
// mermaid / echarts 走异步引擎：动态 import 渲染模块、vendor 按需加载，产物仍是静态 SVG，
// 之后与 svg 卡片走同一条 sanitize → Shadow DOM 管线；主题切换（data-theme）触发重渲染。
//
// 安全边界（不可放松）：
// - 只有 AI 消息显式标注 svg / html 的围栏才会变成卡片；普通 Markdown 内嵌 HTML 仍由
//   markdown.js 的 html:false 规则转义，原始 HTML 不执行这条硬要求不变。
// - 代码块内容先经 DOMPurify 清洗（去掉 script / 事件属性 / javascript: 协议），
//   再放进 Shadow DOM：样式不外泄、主界面不受影响，脚本也不会执行。
// - 卡片内的链接由外层拦截后交给系统浏览器，其它导航一律阻止。
// - 例外：html 围栏默认是活卡（widget-live.ts）——源码原样进 sandbox iframe 运行脚本，
//   边界换成「Go 侧 runtimeguard + CSP + sandbox」三层，见该文件头；html static 走上面的静态管线。
import {mountDynamicWidget, type DynamicHandle} from './widget-dynamic.ts';
import {mountLiveHtml} from './widget-live.ts';
import {GALLERY_STYLE, mountGallery, parseGalleryFence} from './widget-gallery.ts';
import type {FenceMeta} from './widget-fence.ts';
import DOMPurify from 'dompurify';
import {SHADOW_STYLE, VISUAL_BUDGET, WIDGET_LANGS, resolveThemeColors, svgSanitizeConfig} from './visual-spec.ts';
import {BUILTIN_UI_THEMES} from '../theme/theme-model.ts';
import {escapeHtml} from '../escape.ts';
import {createBlockToolbar} from '../ui/public.ts';
import {diagramExportMenu, prepareDiagramView} from './diagram-view.ts';
import {mermaidErrorDetail} from './mermaid-input.ts';
// 限额与 Shadow 基础样式来自 core/visual-spec.js（规范单一来源，代码与提示词共用一份预算）。
const MAX_WIDGET_CHARS = VISUAL_BUDGET.maxWidgetChars;
const MAX_WIDGETS_PER_MESSAGE = VISUAL_BUDGET.maxPerMessage;
const MAX_WIDGET_CSS_CHARS = VISUAL_BUDGET.maxCssChars;

// kind 分类（方案 §3.1）：只影响卡片标签、规范段落与无障碍描述，不是新引擎。
// chart 是 echarts 的兼容别名；显式 kind= 修饰优先于按语言推导的默认形态。
export const WIDGET_KINDS = new Set(['diagram', 'chart', 'mockup', 'card']);
const KIND_LABELS: Record<string, any> = {diagram: '图示', chart: '图表', mockup: '示意', card: '卡片'};
const LANG_LABELS: Record<string, any> = {svg: 'SVG', html: 'HTML', mermaid: 'Mermaid', echarts: 'ECharts', plot: '函数图', plot3d: '三维函数图', graph: 'Graph', wordcloud: 'WordCloud', model: '3D', gallery: '图集'};
const LANG_DEFAULT_KIND: Record<string, any> = {svg: 'diagram', mermaid: 'diagram', echarts: 'chart', plot: 'chart', plot3d: 'chart', graph: 'diagram', wordcloud: 'chart', model: 'diagram', html: 'card', gallery: 'card'};

// 语言归一化：chart 是 echarts 的兼容别名；不在集合里返回空串。
function normalizeWidgetLang(lang: any) {
    const l = String(lang || '').toLowerCase();
    if (!WIDGET_LANGS.has(l)) return '';
    return l === 'chart' ? 'echarts' : l;
}

export function widgetLangOf(info: any) {
    return normalizeWidgetLang(String(info || '').trim().split(/\s+/)[0]);
}

// widgetKindOf 解析围栏信息里的语言与 kind 修饰，返回 {lang, kind}；不是可视化围栏返回 null。
// 围栏信息示例：`svg`、`html kind=mockup`、`mermaid`、`echarts`、`chart`（= echarts）。
export function widgetKindOf(info: any) {
    const text = String(info || '').trim();
    if (!text) return null;
    const lang = widgetLangOf(text);
    if (!lang) return null;
    const m = text.match(/\bkind=([A-Za-z-]+)/i);
    const kind = m && WIDGET_KINDS.has(m[1].toLowerCase()) ? m[1].toLowerCase() : LANG_DEFAULT_KIND[lang];
    return {lang, kind};
}

// 保留旧名做兼容，实现统一到 core/escape.js（同一份 5 实体转义）。
export function escapeWidgetText(text: any) {
    return escapeHtml(text);
}

// 轻量滚动 hash：用于标记同一段代码，重渲染时可据此判断要不要重建卡片。
export function widgetCacheKey(lang: any, code: any) {
    const text = String(code || '');
    let hash = 5381;
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    return String(lang) + ':' + text.length + ':' + (hash >>> 0).toString(36);
}

// XML 良构化：把 HTML 序列化产物修成 XML 能解析的 SVG。
// mermaid 的 htmlLabels 把节点文字放进 foreignObject 里的 HTML，序列化时 HTML 序列化器把空元素
// 写成 `<br>`（不补斜杠），文本里的 U+00A0 写成 `&nbsp;`。这份字符串在卡片里由 HTML 解析器读
// （容错），但一旦交给 `<img src="data:image/svg+xml,…">` 或存成 .svg 文件，浏览器按 XML 解析
// 整份文档——一个未闭合的 `<br>` 就让整张图解析失败（实测：灯箱显示「无法显示」、文件里只画出
// 第一个错误之前的半张图，报 "Opening and ending tag mismatch: br line 1 and p"）。
// 只补 XML 不认的空元素与 XML 未定义的命名实体，不动其它字节：SVG 命名空间里没有同名空元素
// （图是 <image> 不是 <img>，<a> 需要成对闭合且不在表内），所以全局替换是安全的。
const XML_VOID_TAGS = 'area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr';
const XML_VOID_RE = new RegExp('<(?!\\/)(?:' + XML_VOID_TAGS + ')(?:\\s[^<>]*?)?\\s*\\/?>', 'gi');
export function svgXmlSafe(svg: any) {
    return String(svg == null ? '' : svg)
        .replace(XML_VOID_RE, (tag) => tag.replace(/\s*\/?>\s*$/, '/>'))
        // 只换 HTML 序列化一定会产出的那一个（U+00A0 → &nbsp;）；&amp; / &lt; / &gt; / &quot;
        // 在 XML 里本就合法，其余命名实体只可能来自模型直接写进标签，属另一类问题。
        .replace(/&nbsp;/gi, '&#160;');
}

// 独立文档化：把卡片里的 SVG 改造成可脱离宿主独立打开的文档（灯箱 <img> / .svg 文件）。
// - 补 xmlns：裸片段否则无法独立解析。
// - 补 width/height：只有 viewBox 的 SVG 没有固有尺寸，浏览器按默认 300×150 给图片尺寸，
//   灯箱的 fitScale 被钳到 1，图永远放大不了、还缩在小框里（实测 Mermaid 全屏）。
//   取 viewBox 的宽高为固有尺寸（作者已写 width/height 时尊重原值）。
// - 注入卡片基础样式：卡片的 SHADOW_STYLE 定义在 :host 上，图片上下文里没有 :host，
//   var(--node-bg) 等整体失效、落到兜底色上（实测节点发黑、文字看不见）。
//   把整份 SHADOW_STYLE 的 :host 改写为 :root、并按当前主题的具体色值补齐变量声明，
//   一并注入 <svg> 内（已有 <style> 则追加到其后，没有则新建）——这样 c-* 身份、
//   预置类与别名映射在图片里与卡片里完全一致，不维护第二份样式。
const SVG_SIZE_ATTRS = /\b(?:width|height)\s*=/i;

function svgThemeStyle() {
    const colors = resolveThemeColors();
    const decls = Object.entries(colors)
        .filter(([, v]) => v)
        .map(([k, v]) => '--' + k + ':' + v);
    // --viz-series-1…9 是九色语义槽（1蓝 2青 3珊瑚 4紫 5粉 6琥珀 7绿 8红 9灰），与 ECharts 的
    // --chart-series 逗号列表不是同一组色、顺序也不同。2026-12-27 实测：这里原先按位抄 chart-series，
    // 把第 6 槽从琥珀填成蓝 #326f9a，暖色「夏日」全屏后墙色变成冷蓝灰、被用户认成另一张冷色图。
    // 与内联卡同口径：直接读宿主同名 --viz-series-N 变量，读不到再退对应明暗内置主题的同名槽。
    const styles = typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement
        ? getComputedStyle(document.documentElement) : null;
    const defaults = BUILTIN_UI_THEMES.find(theme => theme.id === (styles?.colorScheme === 'dark' ? 'dark' : 'light'))?.vars || {};
    for (let n = 1; n <= 9; n++) {
        const name = '--viz-series-' + n;
        const value = styles?.getPropertyValue(name)?.trim() || String(defaults[name] || '');
        if (value) decls.push(name + ':' + value);
    }
    const rootVars = ':root{' + decls.join(';') + '}';
    // SHADOW_STYLE 的 :host 块在图片文档里对应根元素 <svg>，改写为 :root 后整份注入
    const base = SHADOW_STYLE.replace(':host{', ':root{');
    return rootVars + base;
}

// 全屏 / 另存为的独立 SVG 文档：必须只有一个 <svg> 根元素，<style> 也必须在根内（XML 多顶层元素
// 会直接解析失败，<img> 解码报「无法显示」）。内联渲染走 extractWidgetCss 把 <style> 抽出来拼进 shadow
// 样式表、withSvgRoot 给裸片段补根，所以源码里常见「<style> 在 <svg> 外」或「裸 <rect/> 片段」在卡内看着
// 正常、走旧 svgStandalone 进 <img> 就坏。这里复用同一份 extractWidgetCss + withSvgRoot，把基础样式
// （在前）与作者样式（在后，与 fillShadow 的 SHADOW_STYLE + extracted.css 同序）合成单个 <style> 放进 <svg>。
export function svgStandalone(svg: any) {
    const safe = svgXmlSafe(svg).trim();
    if (!safe) return '';
    const extracted = extractWidgetCss(safe);
    const body = extracted.code.trim();
    const styleBlock = '<style>' + svgThemeStyle() + extracted.css + '</style>';
    const openMatch = body.match(/<svg\b[^>]*>/i);
    if (openMatch) {
        // 只取 <svg …>…</svg> 根区间，丢掉根外的游离注释 / 文字 / 未闭合杂标签，保证单一根。
        const openStart = openMatch.index || 0;
        const afterOpen = openStart + openMatch[0].length;
        const closeIdx = body.toLowerCase().lastIndexOf('</svg>');
        const inner = closeIdx > afterOpen ? body.slice(afterOpen, closeIdx) : body.slice(afterOpen);
        let openTag = openMatch[0];
        if (!/xmlns=/i.test(openTag)) openTag = openTag.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
        if (inner.includes('xlink:') && !openTag.includes('xmlns:xlink=')) {
            openTag = openTag.replace(/^<svg/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
        }
        if (!SVG_SIZE_ATTRS.test(openTag)) {
            const vb = openTag.match(/viewBox\s*=\s*"([^"]*)"/i) || openTag.match(/viewBox\s*=\s*'([^']*)'/i);
            const nums = vb ? vb[1].trim().split(/[\s,]+/).map(Number) : [];
            if (nums.length === 4 && nums.every((n) => Number.isFinite(n)) && nums[2] > 0 && nums[3] > 0) {
                openTag = openTag.replace(/>$/, ' width="' + Math.round(nums[2]) + '" height="' + Math.round(nums[3]) + '">');
            }
        }
        return openTag + styleBlock + inner + '</svg>';
    }
    // 裸 SVG 片段（没有 <svg> 根）：与内联一致补默认视口的 <svg> 根。
    const wrapped = withSvgRoot(body);
    return wrapped.replace(/(<svg\b[^>]*>)/i, '$1' + styleBlock);
}

// 可视化卡片「全屏」：把渲染后的静态 SVG 编成可独立加载的 data URL。
// 抽成纯函数给 node 测试覆盖；先独立文档化（见 svgStandalone），再编码。
export function svgToDataUrl(svg: any) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStandalone(svg));
}

// 占位 HTML：由 markdown.js 的 fence 规则插入，增强阶段再从 .ai-widget-src 读回源码。
// 源码放在 pre/code 里（已转义），即使增强失败也能看到原始内容。
export function buildWidgetPlaceholder(code: any, lang?: any, kind?: any, meta?: FenceMeta) {
    const text = String(code || '');
    const safeLang = normalizeWidgetLang(lang) || 'html';
    const safeKind = WIDGET_KINDS.has(kind) ? kind : (LANG_DEFAULT_KIND[safeLang] || 'card');
    const mode = meta?.mode || 'static';
    const fence = String(meta?.fence || '');
    // gallery 的布局参数在围栏信息行里：把信息行并进缓存签名，参数改动时不会被当成同一张卡复用。
    const signature = mode === 'static'
        ? safeLang + (safeLang === 'gallery' && fence ? ':' + fence : '')
        : safeLang + ':' + mode + ':' + safeKind + ':' + Number(!!meta?.closed);
    return '<div class="ai-widget" data-widget-lang="' + safeLang + '" data-widget-kind="' + safeKind +
        '" data-widget-mode="' + mode + '" data-widget-spec="' + (meta?.specVersion || 0) +
        '" data-widget-closed="' + (meta?.closed === false ? '0' : '1') +
        (fence ? '" data-widget-fence="' + escapeWidgetText(fence) : '') +
        '" data-widget-key="' + widgetCacheKey(signature, text) + '">' +
        '<div class="ai-widget-src" hidden><pre><code class="language-' + safeLang + '">' +
        escapeWidgetText(text) + '</code></pre></div></div>\n';
}

// CSS 清洗：卡片本身在 shadow 里、脚本已被禁，这里只处理能越过边界的几类写法。
// - 外链资源（@import / url(http…)）会发网络请求，去掉；文档内引用 url(#id) 与 data: 保留。
// - position:fixed 在 shadow 内仍相对视口，会盖住整个应用，降级为 absolute。
// - expression()/behavior/-moz-binding 是历史执行入口，直接删。
export function sanitizeWidgetCss(css: any) {
    let text = String(css || '');
    if (!text.trim()) return '';
    if (text.length > MAX_WIDGET_CSS_CHARS) text = text.slice(0, MAX_WIDGET_CSS_CHARS);
    return text
        .replace(/<\/?style\b[^>]*>/gi, '')
        .replace(/@import[^;\n]*;?/gi, '')
        .replace(/expression\s*\(/gi, '(')
        .replace(/javascript\s*:/gi, '')
        // [^;\n] 而不是 [^;]：后者会跨行吞掉下一条规则，把无关样式整段删掉。
        .replace(/-moz-binding\s*:[^;\n]*;?/gi, '')
        .replace(/behavior\s*:[^;\n]*;?/gi, '')
        .replace(/position\s*:\s*fixed/gi, 'position:absolute')
        // 用回调判断而不是负向断言：`(['"]?)` 这类可选引号会发生回溯，导致 data: 被误杀。
        .replace(/url\s*\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi, (match, quote: any, target: any) => {
            const value = String(target || '').trim();
            return /^(#|data:)/i.test(value) ? match : 'none';
        });
}

// 从围栏源码里抽出 <style> 块。
// 必要性：DOMPurify 会把 HTML 里的 <style> 连同内容一起剥掉（svg 内的反而保留），
// 若只在 sanitize 之后拼装，HTML 卡片会丢掉全部样式。这里先取出 CSS 文本单独清洗，
// 再和卡片基础样式一起塞进 shadow 的 <style>，作用域仍然只有卡片内部。
export function extractWidgetCss(code: any) {
    const styles: any[] = [];
    const body = String(code || '').replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (match, css: any) => {
        styles.push(css);
        return '';
    });
    return {code: body, css: sanitizeWidgetCss(styles.join('\n'))};
}

// html 卡片的本地图片：DOMPurify 的 URI 白名单会剥掉盘符 src（原始 HTML 不执行是硬要求），
// 清洗前把本地 src 抄一份到 data-ai-src（data-* 属性默认放行且不做 URI 校验），挂载后由外层
// resolveImages 经后端 ReadImageAsDataURL 换成 data URL。只加属性不重排 DOM，正则足够且无脚本面。
export function preserveLocalImageSrc(code: any) {
    let text = String(code || '');
    if (!/<img\b[\s>]/i.test(text)) return text;
    return text.replace(/(<img\b[^>]*?\bsrc\s*=\s*)("[^"]*"|'[^']*')/gi, (match, head: any, attr: any) => {
        const src = attr.slice(1, -1);
        if (/^(https?:|data:|blob:)/i.test(src)) return match;
        return head + attr + ' data-ai-src="' + escapeWidgetText(src) + '"';
    });
}

// 裸 SVG 片段（没有 <svg> 根）补命名空间与默认视口，否则部分渲染路径会得到 0 尺寸。
function withSvgRoot(source: string): string {
    return /^\s*<svg[\s>]/i.test(source) ? source
        : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 400">' + source + '</svg>';
}

export function sanitizeWidgetHtml(code: any, lang: any) {
    return DOMPurify.sanitize(lang === 'svg' ? withSvgRoot(String(code || '')) : String(code || ''), svgSanitizeConfig());
}

function ensureShadow(host: any) {
    return host.shadowRoot || host.attachShadow({mode: 'open'});
}

// ---- 小 viewBox 图标兜底 ----
// 规范基准是 680 宽的 viewBox，卡片按容器宽度缩放。模型偶尔给 15×15 这类图标级
// viewBox，缩放策略会把它撑满卡片：灰底一大片、图标却只有一个点。宽高都很小时
// 改为按内容尺寸显示（保持比例，最长边至少 24px），正常尺寸的图完全不碰。
const TINY_VIEWBOX_MAX = 64;
const TINY_ICON_MIN_PX = 24;

// 只有「没写」「auto」「100%」算未指定；50% 等具体值是作者的明确意图，尊重。
function hasDeclaredSize(value: any) {
    const text = String(value == null ? '' : value).trim().toLowerCase();
    return !!text && text !== 'auto' && text !== '100%';
}

// 纯函数：返回需要内联的尺寸，不需要兜底时返回 null。抽出来给 node 测试覆盖
// （DOM 桩只测接线，尺寸算法本身不依赖浏览器）。
export function tinySvgSize(viewBox: any, width?: any, height?: any) {
    if (hasDeclaredSize(width) || hasDeclaredSize(height)) return null;
    const parts = String(viewBox || '').trim().split(/[\s,]+/);
    if (parts.length !== 4) return null;
    const nums = parts.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    const vw = nums[2];
    const vh = nums[3];
    if (!(vw > 0 && vh > 0) || vw > TINY_VIEWBOX_MAX || vh > TINY_VIEWBOX_MAX) return null;
    const scale = Math.max(1, TINY_ICON_MIN_PX / Math.max(vw, vh));
    return {
        width: Math.round(vw * scale * 100) / 100,
        height: Math.round(vh * scale * 100) / 100,
    };
}

// 应用在已清洗的 shadow DOM 上：只写数值型尺寸，不引入任何 url / 表达式。
// inline style 里已写尺寸的同样视为作者自管，直接跳过。
function fitTinySvg(shadow: any) {
    const svg = shadow && shadow.querySelector ? shadow.querySelector('svg') : null;
    if (!svg) return;
    const inline = svg.style;
    if (inline && (hasDeclaredSize(inline.width) || hasDeclaredSize(inline.height))) return;
    const size = tinySvgSize(
        svg.getAttribute('viewBox'),
        svg.getAttribute('width'),
        svg.getAttribute('height'),
    );
    if (!size) return;
    svg.style.setProperty('width', size.width + 'px', 'important');
    svg.style.setProperty('height', size.height + 'px', 'important');
    svg.style.setProperty('display', 'block', 'important');
    svg.style.setProperty('margin', '12px auto', 'important');
}

// ---- 竖向长图兜底 ----
// SVG 内联预览统一限制在 VISUAL_BUDGET.svgMaxHeight（min(1080px,200vh)）；竖向长图取消 SVG 自身限高，
// 按宽度完整铺开，由 .ai-widget-body 的单层 overflow:auto 承载滚动，避免再把图压成窄条。
const TALL_SVG_RATIO = 1.2;

// 纯函数：viewBox 高/宽是否超过阈值。抽出来给 node 测试覆盖。
export function tallSvgNeedsUncap(viewBox: any) {
    const parts = String(viewBox || '').trim().split(/[\s,]+/);
    if (parts.length !== 4) return false;
    const nums = parts.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return false;
    const vw = nums[2];
    const vh = nums[3];
    if (!(vw > 0 && vh > 0)) return false;
    return vh / vw > TALL_SVG_RATIO;
}

// 应用在已清洗的 shadow DOM 上：只覆盖 max-height，不引入任何 url / 表达式。
// 作者显式写了高度/max-height 的视为自管，直接跳过。
function fitTallSvg(shadow: any) {
    const svg = shadow && shadow.querySelector ? shadow.querySelector('svg') : null;
    if (!svg) return;
    const inline = svg.style;
    if (inline && (hasDeclaredSize(inline.height) || hasDeclaredSize(inline.maxHeight))) return;
    if (!tallSvgNeedsUncap(svg.getAttribute('viewBox'))) return;
    svg.style.setProperty('max-height', 'none', 'important');
    svg.style.setProperty('height', 'auto', 'important');
}

// fillShadow 只负责填充内容；主题重渲染（异步卡片）会重复调用，不改监听器。
function fillShadow(host: any, code: any, lang: any) {
    const shadow = ensureShadow(host);
    // html 卡片先抄本地图片 src 到 data-ai-src（见 preserveLocalImageSrc 注释）；
    // svg / 引擎产物不处理（SSR 输出不含外链 img）。
    const extracted = extractWidgetCss(lang === 'html' ? preserveLocalImageSrc(code) : code);
    shadow.innerHTML = '<style>' + SHADOW_STYLE + extracted.css + '</style>' +
        sanitizeWidgetHtml(extracted.code, lang);
    // 异步引擎产物也走这条（lang 传 'svg'），但它们的 viewBox 是 680 宽，小图标兜底不会命中。
    if (lang === 'svg') {
        fitTinySvg(shadow);
        fitTallSvg(shadow);
        prepareDiagramView(shadow);
    }
}

function mountShadow(host: any, code: any, lang: any, opts: any) {
    const shadow = ensureShadow(host);
    // 链接交给系统浏览器；其余导航（相对路径、javascript:、表单）一律拦下。
    // 主题重渲染会重复进入，守卫只绑一次。
    if (!host.dataset.shadowGuards) {
        host.dataset.shadowGuards = '1';
        shadow.addEventListener('click', (event: any) => {
            const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
            if (!link) return;
            event.preventDefault();
            const href = String(link.getAttribute('href') || '').trim();
            if (/^(https?:\/\/|mailto:)/i.test(href) && typeof opts.openExternal === 'function') {
                opts.openExternal(href);
            }
        }, true);
        shadow.addEventListener('submit', (event: any) => event.preventDefault(), true);
    }
    fillShadow(host, code, lang);
}

export function buildWidgetActions(node: HTMLElement, lang: string, kind: string, code: string, opts: any) {
    const srcPanel = node.querySelector<HTMLElement>('.ai-widget-src');
    const currentSvg = (): string => opts.diagramSvg ? opts.diagramSvg() : ASYNC_RENDERERS[lang] ? cards.get(node)?.svg || '' : code;

    // 卡头操作钮走通用浮动工具条（core/ui/block-toolbar.ts，纯渲染图标钮）：
    // 源码 / 复制 / 全屏或预览 / 另存为，动作与回调都在这里决定，组件只负责渲染。
    const widgetActions: any[] = [
        {
            icon: 'code',
            tip: '查看 / 收起源码',
            className: 'ai-widget-src-btn',
            onClick: (button: HTMLButtonElement) => {
                const show = !!srcPanel && srcPanel.hidden;
                if (srcPanel) srcPanel.hidden = !show;
                button.dataset.tip = show ? '收起源码' : '查看 / 收起源码';
                button.setAttribute('aria-label', button.dataset.tip);
                node.classList.toggle('show-src', show);
            },
        },
        {
            icon: 'copy',
            tip: '复制源码',
            className: 'ai-widget-copy-btn',
            onClick: () => {
                if (typeof opts.copyText === 'function') opts.copyText(code, LANG_LABELS[lang] || String(lang).toUpperCase());
            },
        },
    ];
    // 全屏 / 预览：svg / 引擎产物进灯箱看大图；3D 卡片换成「预览」——
    // 静态图在灯箱里也只能看，预览在标签页开可旋转缩放的只读视图。
    const isSvgLike = !!ASYNC_RENDERERS[lang] || lang === 'svg';
    if (lang === 'model' && typeof opts.openModelPreview === 'function') {
        widgetActions.push({
            icon: 'eye',
            tip: '在标签页中打开可旋转缩放的三维预览',
            className: 'ai-widget-preview-btn',
            onClick: () => {
                opts.openModelPreview(code, (LANG_LABELS[lang] || '3D') + ' · ' + (KIND_LABELS[kind] || '图示'));
            },
        });
    } else if (isSvgLike && typeof opts.openFullscreen === 'function') {
        widgetActions.push({
            icon: 'expand-diagonal',
            tip: '在灯箱中放大查看',
            className: 'ai-widget-fullscreen-btn',
            onClick: () => {
                const svg = currentSvg();
                if (!svg) {
                    if (typeof opts.fullscreenPending === 'function') opts.fullscreenPending();
                    return;
                }
                opts.openFullscreen(svg, (LANG_LABELS[lang] || 'SVG') + ' · ' + (KIND_LABELS[kind] || '图示'),node);
            },
        });
    }
    // 另存为：异步卡片导出渲染后的 SVG（源码只是文本 / JSON，离线打不开），svg / html 卡导源码。
    // 导出 SVG 走 svgStandalone 独立文档化：良构化（foreignObject 里未闭合的 <br> 会让 XML 解析
    // 只画出第一个错误之前的半张图）+ 补固有尺寸 + 注入卡片基础样式，离线打开与全屏灯箱一致。
    if (isSvgLike && typeof opts.saveAs === 'function') {
        widgetActions.push({
            icon: 'export', tip: '导出 SVG / 高清 PNG', className: 'ai-widget-export-btn',
            onClick: (button: HTMLButtonElement) => diagramExportMenu(button, (format, transparent) => {
                let svg = currentSvg();
                if (!svg) { opts.fullscreenPending?.(); return; }
                if (lang === 'svg') {
                    // 手绘围栏导出与卡片相同的净化结果，保留写在根元素前的样式。
                    const extracted = extractWidgetCss(svg);
                    svg = '<style>' + extracted.css + '</style>' + sanitizeWidgetHtml(extracted.code, 'svg');
                }
                void opts.saveAs({lang, kind, diagramExport: {svg, format, transparent, node}});
            }),
        });
    }
    if (typeof opts.saveAs === 'function' && !opts.diagramSvg) {
        widgetActions.push({
            icon: 'save',
            tip: '保存到工作区 .cadt/answers/',
            className: 'ai-widget-save-btn',
            onClick: () => {
                const isAsync = !!ASYNC_RENDERERS[lang];
                const ext = (isAsync || lang === 'svg') ? 'svg' : lang === 'gallery' ? 'md' : 'html';
                const raw = isAsync ? cards.get(node)?.svg : code;
                if (!raw) { opts.fullscreenPending?.(); return; }
                const content = ext === 'svg' ? svgStandalone(raw) : raw;
                Promise.resolve(opts.saveAs({lang, kind, ext, content})).catch((e: any) => {
                    // 尽力而为：实现侧已 flash 提示，这里兜住避免 unhandled rejection
                });
            },
        });
    }
    return createBlockToolbar(widgetActions, {className: 'ai-widget-actions'});
}

function mountCard(node: any, lang: any, kind: any, code: any, opts: any) {
    const srcPanel = node.querySelector('.ai-widget-src');
    const actions = buildWidgetActions(node, lang, kind, code, opts);
    // 卡头不再渲染语言 / 类型标签，操作钮浮在卡片上边框之外的上方（绝对定位、不进文档流、
    // 卡内不预留空间；包层定位与显隐在 styles/ai.css 的 .ai-widget 段）。浮条必须挂在卡片
    // 根上：挂进 body 会被 body 的 contain:paint 盖住、点击吃不进来；卡片本身也不能
    // overflow:hidden，否则浮出卡外的部分会被裁掉。

    const body = document.createElement('div');
    body.className = 'ai-widget-body';
    node.insertBefore(body, srcPanel || null);
    node.insertBefore(actions, node.firstChild);
    if (lang === 'gallery') {
        mountGalleryCard(node, body, code, opts);
        return;
    }
    if (ASYNC_RENDERERS[lang]) {
        mountAsyncCard(node, body, lang, code, opts);
        return;
    }
    mountShadow(body, code, lang, opts);
    node.dataset.widgetReady = '1';
    // html 卡片里抄到 data-ai-src 的本地图片：由外层实现（复用 AI 消息的图片解析）换成 data URL。
    if (typeof opts.resolveImages === 'function' && body.shadowRoot) opts.resolveImages(body.shadowRoot);
}

// 多图围栏：DOM 全由 widget-gallery 创建（不走 DOMPurify），图片解析沿用 opts.resolveImages。
// 布局参数取自占位节点上的 data-widget-fence；解析失败与动态卡同款兜底：露出源码并给出原因。
function mountGalleryCard(node: any, body: any, code: any, opts: any) {
    const fence = node.getAttribute('data-widget-fence') || 'gallery';
    try {
        const spec = parseGalleryFence(fence, code);
        const shadow = ensureShadow(body);
        shadow.innerHTML = '<style>' + SHADOW_STYLE + GALLERY_STYLE + '</style>';
        mountGallery(shadow, spec, {resolveImages: opts.resolveImages});
        node.dataset.widgetReady = '1';
        node.dataset.widgetStatus = 'ready';
        node.classList.remove('ai-widget-error', 'ai-widget-pending');
    } catch (err) {
        node.dataset.widgetStatus = 'fallback';
        node.classList.add('ai-widget-error');
        const panel = node.querySelector('.ai-widget-src');
        if (panel) panel.hidden = false;
        const message = '无法显示，已保留源码：' + (err as Error).message;
        // 解析失败时尚未挂 Shadow DOM；若已挂上则把原因写进 shadow，否则写进浅层 body（有 shadow 时浅层文字不显示）。
        if (body.shadowRoot) body.shadowRoot.textContent = message;
        else body.textContent = message;
    }
}

// ---- 异步渲染引擎（mermaid / echarts / graph / wordcloud / model） ----
// 引擎模块动态 import：卡片首次挂载该类语言才加载，vendor 脚本随之按需注入，不进 Vite 主包。
const ASYNC_RENDERERS: Record<string, any> = {
    mermaid: () => import('./mermaid-render.ts').then((m: any) => m.renderMermaidToSvg),
    echarts: () => import('./chart-render.ts').then((m: any) => m.renderEchartsToSvg),
    graph: () => import('./layout-render.ts').then((m: any) => m.renderGraphToSvg),
    wordcloud: () => import('./wordcloud-render.ts').then((m: any) => m.renderWordCloudToSvg),
    model: () => import('./model-render.ts').then((m: any) => m.renderModelToSvg),
};
// 同一张卡只保有一条生命周期记录。SVG 直接归属记录；删除记录同时释放图与回调。
type CardRecord = {
    owner: string; opts: any; svg?: string; version: number; parked: boolean; attached: boolean;
    dynamic?: DynamicHandle; controller?: AbortController; finalRetried?: boolean;
};
const cards = new Map<HTMLElement, CardRecord>();

function releaseCard(node: HTMLElement) {
    const record = cards.get(node);
    if (!record) return;
    cards.delete(node);
    record.version++;
    record.controller?.abort();
    record.dynamic?.dispose();
    node.dataset.widgetStatus = 'disposed';
    delete node.dataset.widgetReady;
}

// 卡片当前画面的 SVG（「复制为图像」的矢量来路，取图口径见 widget-image.ts）。
// - 静态 svg 卡：围栏源码（裸片段补成完整的 <svg>），与灯箱「全屏」是同一份——进 <img> 光栅化时脚本不执行、
//   外链不加载，不必再过一遍清洗；
// - mermaid / echarts / 关系图 / 词云 / 3D 静态卡：渲染结果（源码是文本 / JSON，本身画不出图）；
// - 动态卡：当前画面的快照（跟着交互状态走）。
// 活 HTML 卡、图集、静态 html 卡没有单一的 SVG，以及未就绪 / 已释放的卡，一律返回 null。
export function widgetSvgSource(node: any): string | null {
    if (!node || node.dataset?.widgetReady !== '1') return null;
    const record = cards.get(node);
    if (record?.dynamic) return record.dynamic.snapshot?.() ?? null;
    if (record?.svg) return record.svg;
    if (node.dataset.widgetLang !== 'svg') return null;
    const code = node.querySelector('.ai-widget-src code')?.textContent || '';
    return code.trim() ? withSvgRoot(code) : null;
}

// 静态围栏写完就挂载。HTML 活卡即使闭合也只预览，避免整段重绘时反复执行脚本。
export function streamWidgetAction(lang: string, mode: string, closed: boolean, code: string) {
    if (mode === 'html') return 'preview';
    if (closed) return 'mount';
    if (lang === 'svg' || lang === 'html' || lang === 'htm') return 'preview';
    if (lang !== 'echarts' || mode !== 'static') return 'wait';
    try {
        const parsed = JSON.parse(code);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? 'mount' : 'wait';
    } catch {
        return 'wait';
    }
}

// 预览随 pending 节点跨帧保留，不登记成正式卡。只显示净化后的结构，不解析本地图片。
const previews = new WeakMap<HTMLElement, {body: HTMLElement; code: string; lang: string}>();

function clearPreview(node: HTMLElement) {
    const preview = previews.get(node);
    if (!preview) return;
    preview.body.remove();
    previews.delete(node);
    delete node.dataset.widgetStatus;
}

function previewMarkup(node: HTMLElement, lang: string, code: string) {
    const previous = previews.get(node);
    if (previous?.code === code && previous.lang === lang) return;
    const {code: markup, css} = extractWidgetCss(code);
    const config = svgSanitizeConfig();
    const fragment = DOMPurify.sanitize(lang === 'svg' ? withSvgRoot(markup) : markup, {
        ...config, RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: [...config.FORBID_TAGS, 'style'],
        FORBID_ATTR: [...config.FORBID_ATTR, 'src', 'srcset', 'href', 'xlink:href', 'autofocus'],
    });
    // 只有样式、脚本或一个空容器时继续显示生成提示。
    if (!fragment.textContent?.trim() && !fragment.querySelector('path,rect,circle,ellipse,line,polyline,polygon,canvas,input,button,div[style]')) {
        clearPreview(node);
        return;
    }
    const body = previous?.body || document.createElement('div');
    body.className = 'ai-widget-body';
    body.inert = true;
    const shadow = ensureShadow(body);
    const style = document.createElement('style');
    style.textContent = SHADOW_STYLE + css;
    shadow.replaceChildren(style, fragment);
    if (!previous) node.prepend(body);
    if (lang === 'svg') {
        fitTinySvg(shadow);
        fitTallSvg(shadow);
    }
    node.dataset.widgetStatus = 'mounting';
    previews.set(node, {body, code, lang});
}

// 先增强后接入的 DocumentFragment 并非卸载。观察真实移除，park/restore 之间免清理。
function sweepCards() {
    for (const [node, card] of cards) {
        if (node.isConnected) card.attached = true;
        else if (card.attached && !card.parked) releaseCard(node);
    }
}

function currentThemeId() {
    return document.documentElement.dataset.theme || '';
}

let themeObserver: MutationObserver | undefined;
function ensureThemeObserver() {
    if (themeObserver || typeof MutationObserver === 'undefined') return;
    themeObserver = new MutationObserver(events => {
        if (!cards.size) return;
        const theme = events.some(e => e.target === document.documentElement && e.attributeName === 'data-theme');
        if (theme || events.some(e => e.removedNodes.length || e.addedNodes.length)) sweepCards();
        if (!theme) return;
        for (const [node, card] of cards) {
            if (card.parked || node.dataset.widgetStatus === 'fallback') continue;
            if (card.dynamic) card.dynamic.theme();
            else if (node.dataset.widgetLang !== 'model' && node.dataset.widgetStatus !== 'retry-on-final') {
                void renderStatic(node, card);
            }
        }
    });
    themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
    const tree = new MutationObserver(events => {
        if (!cards.size) return;
        if (events.some(e => e.removedNodes.length) || [...cards.values()].some(c => !c.attached)) sweepCards();
    });
    tree.observe(document.documentElement, {childList: true, subtree: true});
}

function retryFinal(node: HTMLElement, card: CardRecord) {
    if (card.opts.streaming || card.finalRetried || node.dataset.widgetStatus !== 'retry-on-final') return;
    card.finalRetried = true;
    node.classList.remove('ai-widget-pending');
    void renderStatic(node, card);
}

async function renderStatic(node: HTMLElement, card: CardRecord) {
    const lang = node.dataset.widgetLang!;
    const body = node.querySelector<HTMLElement>('.ai-widget-body');
    if (!body || !ASYNC_RENDERERS[lang]) return;
    const source = node.querySelector('.ai-widget-src code')?.textContent || '';
    const version = ++card.version;
    const streaming = !!card.opts.streaming;
    card.controller?.abort();
    card.controller = new AbortController();
    const signal = card.controller.signal;
    const theme = currentThemeId();
    const valid = () => cards.get(node) === card && version === card.version && !card.parked &&
        (node.isConnected || !card.attached) && (lang === 'model' || currentThemeId() === theme);
    node.dataset.widgetStatus = 'mounting';
    if (!card.svg) body.textContent = '正在渲染可视化…';
    try {
        const render = await ASYNC_RENDERERS[lang]();
        if (!valid()) return;
        const svg = await render(source, theme, signal, node);
        if (!valid()) return;
        body.textContent = '';
        if (body.shadowRoot) fillShadow(body, svg, 'svg');
        else mountShadow(body, svg, 'svg', card.opts);
        card.svg = svg;
        node.dataset.widgetReady = '1';
        node.dataset.widgetStatus = 'ready';
        node.classList.remove('ai-widget-error', 'ai-widget-pending');
        if (body.shadowRoot) card.opts.resolveImages?.(body.shadowRoot);
    } catch (err) {
        if (!valid()) return;
        if (card.svg) { node.dataset.widgetStatus = 'ready'; return; }
        delete node.dataset.widgetReady;
        if (streaming) {
            node.dataset.widgetStatus = 'retry-on-final';
            node.classList.add('ai-widget-pending');
            retryFinal(node, card); // 失败回调也可能晚于同键收尾。
            return;
        }
        node.dataset.widgetStatus = 'fallback';
        node.classList.add('ai-widget-error');
        const panel = node.querySelector<HTMLElement>('.ai-widget-src');
        if (panel) panel.hidden = false;
        body.textContent = lang === 'mermaid' ? mermaidErrorDetail(err, source) : '渲染失败，已显示源码：' + (err as Error).message;
    }
}

function mountAsyncCard(node: HTMLElement, _body: HTMLElement, _lang: string, _code: string, opts: any) {
    const record = {owner: opts.owner?.key || '', opts, attached: node.isConnected, parked: false, version: 0};
    cards.set(node, record);
    ensureThemeObserver();
    void renderStatic(node, record);
}

// WeakMap 的生命周期跟随宿主消息；不同窗口天然隔离。仅为预算内的围栏签发令牌。
type WidgetSlots = {owner: string; count: number; slots: {signature:string; source:string; ticket:object}[]};
const messageSlots = new WeakMap<object, WidgetSlots>();
function ticketFor(owner: any, node: HTMLElement, source: string, index: number, count: number) {
    if (!owner?.message) return {};
    let group = messageSlots.get(owner.message);
    if (!group || group.owner !== owner.key || group.count !== count) {
        group = {owner:owner.key, count, slots:[]};
        messageSlots.set(owner.message,group);
    }
    const signature = ['lang','kind','mode','spec','closed','key'].map(name => node.getAttribute('data-widget-' + name)).join(':');
    const slot = group.slots[index];
    if (slot && slot.signature === signature && slot.source === source) return slot.ticket;
    const ticket = {};
    group.slots[index] = {signature, source, ticket};
    return ticket;
}

// 把 markdown 渲染出的 .ai-widget 占位升级成卡片。
// 返回正式挂载的数量，流式静态预览不占挂载计数。
export function enhanceWidgets(root: any, opts: any = {}) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    sweepCards();
    const nodes = root.querySelectorAll('.ai-widget[data-widget-lang]');
    if (opts.owner?.message && !nodes.length) messageSlots.delete(opts.owner.message);
    let mounted = 0;
    nodes.forEach((node: any, index: any) => {
        const owner = opts.owner?.key || '';
        const record = cards.get(node);
        if (record?.owner === owner && record) {
            record.opts = opts;
            retryFinal(node, record);
            return;
        }
        if (record) {
            releaseCard(node);
            node.querySelector('.ai-widget-actions')?.remove();
            node.querySelector('.ai-widget-body')?.remove();
        }
        // html 活卡开关从关到开：上一帧是按静态卡挂的（静态卡不进 cards 登记表），要拆掉重挂成活卡。
        // 流式期间不动它，等整轮结束那一帧再换。
        if (node.dataset.widgetReady === '1' && node.dataset.widgetMode === 'html' && !opts.streaming &&
            opts.owner && opts.modes?.html !== false) {
            delete node.dataset.widgetReady;
            node.querySelector('.ai-widget-actions')?.remove();
            node.querySelector('.ai-widget-body')?.remove();
        }
        if (node.dataset.widgetReady === '1') return;
        const lang = node.getAttribute('data-widget-lang') || 'html';
        const kind = node.getAttribute('data-widget-kind') || LANG_DEFAULT_KIND[lang] || 'card';
        const src = node.querySelector('.ai-widget-src code');
        const code = src ? (src.textContent || '') : '';
        if (!code.trim()) {
            clearPreview(node);
            if (!opts.streaming) {
                node.dataset.widgetStatus = 'fallback';
                const panel = node.querySelector('.ai-widget-src');
                if (panel) { panel.hidden = false; panel.prepend('围栏为空，无法显示'); }
            }
            return;
        }
        if (index >= MAX_WIDGETS_PER_MESSAGE || code.length > MAX_WIDGET_CHARS) {
            clearPreview(node);
            node.classList.add('ai-widget-oversize');
            // 不渲染卡片，但必须把源码放出来，否则用户只看到一句提示
            const srcPanel = node.querySelector('.ai-widget-src');
            if (srcPanel) srcPanel.hidden = false;
            return;
        }
        node.classList.remove('ai-widget-oversize');
        const mode = node.dataset.widgetMode || 'static';
        if (opts.streaming) {
            const action = streamWidgetAction(lang, mode, node.dataset.widgetClosed === '1', code);
            if (action !== 'mount') {
                node.classList.add('ai-widget-pending');
                if (action === 'preview') previewMarkup(node, lang, code);
                else clearPreview(node);
                return;
            }
        }
        clearPreview(node);
        if (mode === 'html') {
            // 活 HTML 卡：围栏已闭合且整轮结束才挂——iframe 被 park/restore 重新插入会重载，
            // 流式期间每帧重渲染等于反复重跑脚本。只在有归属且开关打开时启用，其余退回静态卡。
            if (node.dataset.widgetClosed !== '1' || opts.streaming) {
                if (opts.streaming) node.classList.add('ai-widget-pending');
                else {
                    node.dataset.widgetStatus = 'fallback';
                    node.querySelector('.ai-widget-src').hidden = false;
                }
                return;
            }
            node.classList.remove('ai-widget-pending');
            if (opts.owner && opts.modes?.html !== false) {
                ensureThemeObserver();
                const dynamic = mountLiveHtml(node, code, opts);
                cards.set(node, {owner, opts, dynamic, version: 0, attached: node.isConnected, parked: false});
            } else mountCard(node, lang, kind, code, opts);
            mounted++;
            return;
        }
        if (mode !== 'static') {
            if (node.dataset.widgetClosed !== '1') {
                if (opts.streaming) node.classList.add('ai-widget-pending');
                else {
                    node.dataset.widgetStatus = 'fallback';
                    node.querySelector('.ai-widget-src').hidden = false;
                }
                return;
            }
            node.classList.remove('ai-widget-pending');
            if (node.dataset.widgetSpec !== '1' || mode !== lang || !['model','echarts','plot','plot3d'].includes(mode)) {
                node.dataset.widgetStatus = 'fallback';
                node.querySelector('.ai-widget-src').hidden = false;
                return;
            }
            ensureThemeObserver();
            const dynamic = mountDynamicWidget(node, mode, code, opts, ticketFor(opts.owner, node, code, index, nodes.length));
            cards.set(node, {owner, opts, dynamic, version: 0, attached: node.isConnected, parked: false});
            mounted++;
            return;
        }
        node.classList.remove('ai-widget-pending');
        mountCard(node, lang, kind, code, opts);
        mounted++;
    });
    return mounted;
}

// ---------- 重渲染保活（流式 loading 不卡帧 / 已挂载卡片跨帧存活） ----------
// 流式期间 markdown 整段重建（md.innerHTML 覆盖）会把 .ai-widget 占位节点整只销毁，
// ::before/::after 的 CSS loading 动画时钟随之归零——上方思考链 / 工具卡每帧更新时，
// loading 就永远停在前几帧，看着就是「正在生成可视化…」一直闪。
//
// 保活做法：重建前把全部 widget 节点（未挂载占位 + 已挂载卡片）按文档顺序摘出
// （innerHTML 覆盖销毁不到），重建后按同序移植回新槽位：
// - 未挂载占位：流式期间无条件复用（保住节点对象，CSS 动画连续），源码经 syncWidgetSource
//   同步到当前帧（echarts 的流式挂载要读最新源码）；轮结束不复用——
//   新占位带最终源码，供 mountCard 渲染完整图（复用旧节点会拿到半截源码、画出半张图）。
// - 已挂载卡片：源码没变（data-widget-key 相同）才复用——省一次重渲染，流式挂载的
//   echarts 卡因此能跨帧存活；源码变了（流式围栏继续增长）留给带新源码的新占位重新挂。
// 注意 remove + insert 仍会重置 CSS 动画对象（currentTime 归零，Chrome 实测），故 loading
// 相位由 ai-tool-cards.js 的 syncWidgetLoadingPhase 用负 animation-delay 补回。
//
// 为什么按文档顺序、不按 data-widget-key（源码 hash）匹配占位：流式期间围栏内容每帧增长，
// hash 每帧都变，按 hash 匹配永远对不上——旧节点被丢弃、新节点每帧重建，等于没保活。
// 围栏的数量与先后顺序在流式期间是稳定的，按序匹配才靠得住。
//
// park：摘出所有 widget 节点，返回按文档顺序排列的数组。
export function parkWidgetsForRerender(root: any) {
    const parked: any[] = [];
    if (!root || typeof root.querySelectorAll !== 'function') return parked;
    for (const node of root.querySelectorAll('.ai-widget[data-widget-lang]')) {
        if (!node) continue;
        parked.push(node);
        const card = cards.get(node);
        if (card) { card.parked = true; card.dynamic?.park(true); }
        if (typeof node.remove === 'function') node.remove();
    }
    // 正文重建为同步过程。异常跳过 restore 时也必须终结未归还的租约。
    queueMicrotask(() => { for (const node of parked) if (cards.get(node)?.parked) releaseCard(node); });
    return parked;
}

function widgetKeyOf(node: any) {
    if (!node) return null;
    if (typeof node.getAttribute === 'function') return node.getAttribute('data-widget-key');
    return node.attrs ? (node.attrs['data-widget-key'] || null) : null;
}

// syncWidgetSource 流式复用 pending 占位时，把节点内部存的源码同步到当前帧（新占位带最新源码）。
// 节点身份保留（CSS loading 动画连续），源码以当前帧为准——echarts 的流式挂载靠
// 预览与 JSON 完整性判断都要读最新源码。
function syncWidgetSource(kept: any, slot: any) {
    for (const attr of ['lang','kind','mode','spec','closed','fence','key']) {
        const value = slot.getAttribute?.('data-widget-' + attr);
        if (value != null) kept.setAttribute?.('data-widget-' + attr, value);
    }
    const slotCode = slot && slot.querySelector ? slot.querySelector('.ai-widget-src code') : null;
    const keptCode = kept && kept.querySelector ? kept.querySelector('.ai-widget-src code') : null;
    if (!slotCode || !keptCode) return;
    const text = slotCode.textContent || '';
    if ((keptCode.textContent || '') === text) return;
    keptCode.textContent = text;
    const key = widgetKeyOf(slot);
    if (key && typeof kept.setAttribute === 'function') kept.setAttribute('data-widget-key', key);
}

// restore：把摘出的节点按同序移植回新槽位，返回移植数。多出来的新槽位（围栏数增加）与
// 多出来的旧节点（围栏数减少 / key 变化的已挂载卡）自然淘汰。opts.streaming 决定 pending
// 占位是否复用（见上）。已挂载的槽（新渲染不会产出）跳过，不占用配对序号。
export function restoreParkedWidgets(parked: any, newRoot: any, opts: any = {}) {
    if (!parked?.length) return 0;
    let moved = 0;
    const restored = new Set();
    try {
        if (!newRoot?.querySelectorAll) return 0;
        const slots = [...newRoot.querySelectorAll('.ai-widget[data-widget-lang]')]
            .filter(node => node && node.dataset.widgetReady !== '1');
        const same = (a: any, b: any) => widgetKeyOf(a) === widgetKeyOf(b) &&
            ['lang','kind','mode','spec','closed'].every(attr => a.getAttribute?.('data-widget-' + attr) === b.getAttribute?.('data-widget-' + attr)) &&
            a.querySelector?.('.ai-widget-src code')?.textContent === b.querySelector?.('.ai-widget-src code')?.textContent;
        for (const [i, node] of slots.entries()) {
            const kept = parked[i];
            if (!kept) break;
            const card = cards.get(kept);
            if (card || kept.dataset?.widgetReady === '1') {
                if (!same(kept, node)) continue;
                // 有相同内容的卡插删、重排时，不能凭位置交换两个使用者的参数。
                if (card?.dynamic && (slots.length !== parked.length ||
                    (slots.some((s,j) => j !== i && same(s, node)) && !slots.every((s,j) => same(parked[j], s))))) continue;
            } else if (!opts.streaming) continue;
            else syncWidgetSource(kept, node);
            if (typeof node.replaceWith !== 'function') continue;
            node.replaceWith(kept);
            if (card) {
                card.parked = false;
                card.attached ||= kept.isConnected;
                card.opts = {...card.opts, streaming: !!opts.streaming};
                card.dynamic?.park(false);
            }
            restored.add(kept);
            moved++;
        }
        return moved;
    } finally {
        for (const node of parked) if (!restored.has(node)) releaseCard(node);
    }

}
