// @ts-check
// visual-spec.ts：AI 可视化规范的单一来源——主题 token、尺寸预算、提示词规范文本、路由决策表。
// 消费方：core/widget.js（SHADOW_STYLE 与限额）、ai/core/ai-constants.ts（技能文本拼装）、图表引擎
// （resolveThemeColors 给 SSR 注入当前主题的具体色值——静态 SVG 里 CSS 变量不会被解析）。

import {BUILTIN_UI_THEMES} from '../theme/theme-model.ts';

// 尺寸与数量预算：widget.js 的限额常量与提示词里的数字都从这里取，改一处两处生效。
// svgMaxHeight 是 CSS 长度表达式（不是像素数）：常态下上限 1080px，窗口矮于 540px 时按 200vh 收缩，
// 避免小窗口里卡片把整屏占满。ai.css 的 .ai-widget-body 同值（CSS 文件读不到本常量，须手动同步，
// 有 widget.test.ts 锁住两处一致）。
export const VISUAL_BUDGET = {
    svgViewBoxWidth: 680,
    svgMaxHeight: 'min(1080px,200vh)',
    minFontSize: 11,
    baseFontSize: 13,
    maxColumns: 2,
    maxPerMessageRecommended: 3,
    // 2026-12-29 作者要求从 8 抬到 32：一条回答里角色卡 / 分镜卡较多的场景，第 9 张起会被降级成源码。
    maxPerMessage: 32,
    maxWidgetChars: 200 * 1024,
    maxCssChars: 24 * 1024,
    liveSeries: 8, livePoints: 2000, liveLabel: 128,
    plotCurves: 6, plotSliders: 6,
    liveCharts: 2, parkedStates: 128, canvasPixels: 2_000_000, maxDpr: 2,
    modelCovers: 12, modelCoverBytes: 32 * 1024 * 1024,
    galleryMaxItems: 60,
    // 活 HTML 卡（widget-live.ts）：每窗同时挂载的 iframe 上限、初始/最小高度。
    // 高度随内容按文档流自然撑开，外部不设最大高度上限（防视口相对尺寸失控靠引导脚本的 dr>dv 闸）。
    liveHtmlCards: 12, liveHtmlMinHeight: 80,
};

// 可视化围栏语言清单（单一来源）：widget.js 的卡片渲染与 AI 工具名的「围栏误用」识别共用。
// 这些是正文围栏的语言标记，不是可调用工具；模型偶尔会把它们误发成 function_call。
export const WIDGET_LANGS = new Set(['svg', 'html', 'htm', 'mermaid', 'echarts', 'chart', 'plot', 'plot3d', 'graph', 'wordcloud', 'model', 'gallery']);

// 活 HTML 卡片（widget-live.ts）里页面可以加载的 CDN 白名单：对齐 ZCode 的内联宿主，去掉它自家的 zcode.z.ai。
// 只作用于 script / style / img / font / media；提示词里报给模型的清单也取自这里（单一来源）。
const LIVE_CDN = ['https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://esm.sh', 'https://unpkg.com'];
const LIVE_FONT_CDN = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://fonts.bunny.net'];
export const LIVE_HTML_CDN: readonly string[] = Object.freeze([...LIVE_CDN, ...LIVE_FONT_CDN]);

// 活 HTML 卡片的 CSP：connect / frame / form-action / base-uri 全封——页面发不出 fetch / XHR / WebSocket，
// 也嵌不了子 frame（引导脚本删掉 chrome.webview 的纵深防御因此不会被嵌套绕过）。它作为文档第一个元素
// （<meta>）写进 srcdoc，解析期即固化，后续脚本删不掉也放宽不了。
export function liveHtmlCsp(): string {
    const cdn = LIVE_CDN.join(' ');
    const media = LIVE_HTML_CDN.join(' ');
    return [
        "default-src 'none'",
        "script-src 'unsafe-inline' blob: data: " + cdn,
        "style-src 'unsafe-inline' blob: data: " + media,
        'img-src blob: data: ' + cdn,
        'font-src blob: data: ' + media,
        'media-src blob: data: ' + cdn,
        "worker-src blob:",
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].join('; ');
}

// 主机自身的数值图和光栅封面共用独立文档壳；content 只能由宿主绘制器提供，不能接收围栏字符串。
export function visualFigure(width: number, height: number, content: string) {
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
        '" viewBox="0 0 ' + width + ' ' + height + '">' + content + '</svg>';
}

// Shadow DOM 基础样式的别名表：[--color-* 别名, 应用变量, 兜底色]。
// 主题自定义属性会穿透 shadow 边界继承，映射一份通用命名让模型按惯例写的图也能拿到主题色。
const SHADOW_ALIAS = [
    ['--color-text-primary', '--text', '#1f2328'],
    ['--color-text-secondary', '--muted', '#6b7280'],
    ['--color-background-primary', '--panel2', '#fff'],
    ['--color-background-secondary', '--panel', '#f4f6f8'],
    ['--color-background-tertiary', '--bg', '#eef1f5'],
    ['--color-border-tertiary', '--border', 'rgba(0,0,0,.14)'],
    ['--color-border-secondary', '--border', 'rgba(0,0,0,.24)'],
    ['--color-accent', '--accent', '#4f8cff'],
];

// 宿主可视化设计系统兼容层（按作者要求照抄宿主 WorkBuddy 的 widget 规范）：
// 模型在宿主的引导下习惯写 --foreground / --card / --viz-series-N / c-blue / .arr，
// 这里把这些名字映射到应用自己的主题槽位。值仍然只有一份真源（themes.json），
// 只做「名字 → 槽位」的转换，不新增色板，所以换主题、切明暗依旧自动跟随。
// 唯一语义冲突：宿主的 --muted 指「次级面」，应用的 --muted 是「次级文字」。
// 这里保留应用语义（历史卡片大量在用），宿主的次级面走 --surface-muted。
const HOST_ALIAS = [
    ['--foreground', '--text', '#1f2328'],
    ['--muted-foreground', '--muted', '#6b7280'],
    ['--card', '--panel2', '#fff'],
    ['--card-foreground', '--text', '#1f2328'],
    ['--secondary', '--panel', '#f4f6f8'],
    ['--secondary-foreground', '--text', '#1f2328'],
    ['--background', '--bg', '#eef1f5'],
    ['--surface-muted', '--panel', '#f4f6f8'],
    ['--status-info', '--accent', '#4f8cff'],
    ['--status-success', '--success', '#1a7f37'],
    ['--status-warning', '--warn', '#bf8700'],
    ['--status-danger', '--danger', '#cf222e'],
];

// 节点身份（宿主 c-blue … c-gray 九色）：身份只表达「用哪个系列槽」，面色由系列色与当前主题面
// 混出来——所以深色主题下节点自然变暗，不需要第二套色值。
const NODE_IDENTITIES = [
    ['blue', 1], ['teal', 2], ['coral', 3], ['purple', 4], ['pink', 5],
    ['amber', 6], ['green', 7], ['red', 8], ['gray', 9],
];

// :host 上的其余声明：状态面、圆角、节点默认色，以及常见自造变量名的宽容映射。
// 宽容映射的来由：模型会顺手写 --text-1 / --bg-2 这类「带序号」的名字，这些名字在本应用不存在，
// 不接住就永远落到 var() 里的浅色兜底——浅色主题看着正常，深色主题就是白块 + 看不见的字。
const SHADOW_HOST_EXTRA = [
    '--status-info-surface:var(--accent-weak,rgba(47,111,235,.10));',
    '--status-success-surface:var(--success-weak,rgba(26,127,55,.12));',
    '--status-warning-surface:var(--warn-weak,rgba(138,93,0,.12));',
    '--status-danger-surface:var(--danger-weak,rgba(207,34,46,.12));',
    '--border-radius-md:var(--r-md,8px);',
    '--border-radius-lg:var(--r-lg,12px);',
    '--border-radius-xl:var(--r-xl,16px);',
    '--node-bg:var(--panel,#f4f6f8);--node-border:var(--border,rgba(0,0,0,.14));',
    '--node-text:var(--text,#1f2328);--node-text-sub:var(--muted,#6b7280);',
    '--text-1:var(--text,#1f2328);--text-2:var(--muted,#6b7280);--text-3:var(--muted,#6b7280);',
    '--bg-1:var(--panel2,#fff);--bg-2:var(--panel,#f4f6f8);--bg-3:var(--bg,#eef1f5);',
    '--border-1:var(--border,rgba(0,0,0,.14));--border-2:var(--line-strong,rgba(0,0,0,.24));',
];

export const SHADOW_STYLE = [
    // :host 不铺底色：可视化围栏（.ai-widget）刻意没有自己的底色，图直接落在消息区上；
    // 曾经这里铺 --panel2，卡内卡外同色时看不出来，一旦卡底色变了就多出一块「纸」。
    ':host{display:block;background:transparent;color:var(--text,#1f2328);',
    'font:13px/1.6 var(--font-sans,system-ui,"Segoe UI",sans-serif);',
    ...SHADOW_ALIAS.map(([alias, v, fb]) => alias + ':var(' + v + ',' + fb + ');'),
    ...HOST_ALIAS.map(([alias, v, fb]) => alias + ':var(' + v + ',' + fb + ');'),
    ...SHADOW_HOST_EXTRA,
    '}',
    '*,*::before,*::after{box-sizing:border-box}',
    'img,svg,canvas{max-width:100%}',
    'svg{height:auto;max-height:' + VISUAL_BUDGET.svgMaxHeight + '}',
    'table{border-collapse:collapse}',
    // 宿主预置类：模型照抄宿主模板时这些 class 直接可用；作者自己的 <style> 在其后插入，
    // 同优先级下会覆盖这里（fillShadow 的拼装顺序保证）。
    '.t{font:400 14px/1.4 var(--font-sans,system-ui,sans-serif);fill:var(--text)}',
    '.ts{font:400 12px/1.4 var(--font-sans,system-ui,sans-serif);fill:var(--muted)}',
    '.th{font:500 14px/1.4 var(--font-sans,system-ui,sans-serif);fill:var(--text)}',
    '.box{fill:var(--node-bg,var(--surface-muted));stroke:var(--node-border,var(--border));stroke-width:1.2}',
    ':where(rect.box:not([rx]):not([ry])){rx:10px;ry:10px}',
    '.arr{fill:none;stroke:var(--muted);stroke-width:1.5;stroke-linejoin:round;stroke-linecap:round;marker-end:url(#arrowhead)}',
    '.leader{fill:none;stroke:var(--muted);stroke-width:.5;stroke-dasharray:3 3}',
    ...NODE_IDENTITIES.map(([name, n]) =>
        '.c-' + name + '{--node-bg:color-mix(in srgb,var(--viz-series-' + n + ') 16%,var(--panel2));' +
        '--node-border:color-mix(in srgb,var(--viz-series-' + n + ') 45%,var(--border));' +
        '--node-text:var(--text);--node-text-sub:var(--muted)}'),
    'input[type=checkbox]{appearance:none;-webkit-appearance:none;position:relative;flex:none;width:14px;height:14px;margin:0 6px 0 0;vertical-align:-2px;border:1.5px solid var(--border);border-radius:4px;background:var(--bg);cursor:pointer;transition:background-color .15s ease,border-color .15s ease}',
    'input[type=checkbox]:checked{background:var(--color-accent);border-color:var(--color-accent);box-shadow:0 1px 3px color-mix(in srgb,var(--color-accent) 38%,transparent)}',
    'input[type=checkbox]::after{content:"";position:absolute;left:3px;top:1px;width:4px;height:7px;border:solid #fff;border-width:0 2px 2px 0;border-radius:1px;transform:rotate(45deg) scale(0);transition:transform .16s ease}',
    'input[type=checkbox]:checked::after{transform:rotate(45deg) scale(1)}',
    'a{color:var(--accent,#4f8cff)}',
    // 同时供静态卡、活卡使用。低权重默认样式，作者可按图覆盖。
    ':where(button,select,textarea,input:not([type]),input:is([type=text],[type=number],[type=search])){' +
        'font:inherit;color:var(--text);background:var(--panel2);border:1px solid var(--border);border-radius:8px;padding:5px 10px}',
    ':where(button:enabled,select:enabled){cursor:pointer}',
    ':where(button:enabled:hover){background:var(--panel);border-color:var(--accent)}',
    ':where(input,progress){accent-color:var(--accent)}',
    ':where(button,input,textarea,select,a):focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    ':where(button,input,textarea,select):disabled{opacity:.55}',
    ':where(th,td){border-bottom:1px solid var(--border);padding:6px 9px;text-align:start}',
    ':where(th){background:var(--panel);font-weight:600}',
    ':where(.viz-card){background:var(--panel2);border:1px solid var(--border);border-radius:12px;padding:14px}',
].join('');

// 活 HTML 卡片的基础样式：内边距对齐静态卡的 .ai-widget-body；svg 不再限高——iframe 按内容撑高，
// min(1080px,200vh) 里的 vh 指的是卡片自己的视口，会让高度反馈来回震荡。
// 活卡基础排版样式：独立放在 #cadt-widget-base，不随主题回灌重写，且排在主题样式之后以覆盖
// SHADOW_STYLE 里的 svg{max-height:min(1080px,200vh)}——vh 在 iframe 里是「iframe 自身高度」，
// 一旦作用到 SVG 上就会和 iframe 高度互相反馈。html,body 保持 margin:0 / height:auto，
// 让内容按文档流自然排布（margin 若非 0，body 底边与根 scrollHeight 会差出底外边距，撑高来回抖动）。
export const LIVE_HTML_BASE_STYLE = 'html,body{margin:0;height:auto}body{padding:10px 12px}svg{max-height:none}';

// 活 HTML 卡片的主题样式：iframe 是不透明源，继承不到宿主的自定义属性。把 SHADOW_STYLE 引用到的变量
// 与图表 / 系列色槽位按**计算值**抄成具体色值（界面主题、插件主题、全局令牌一并覆盖，不维护第二份色板），
// 再接上把 :host 改写为 :root 的 SHADOW_STYLE——别名映射与预置类和静态卡是同一份。
// color-scheme 一并带过去，卡片里的 prefers-color-scheme 才跟应用主题而不是操作系统。
export function liveThemeCss(styles: CSSStyleDeclaration | null = currentVisualStyles()): string {
    const names = new Set<string>();
    for (const match of SHADOW_STYLE.matchAll(/var\((--[a-z0-9-]+)/gi)) names.add(match[1]!.toLowerCase());
    for (const [, name] of CHART_COLOR_SLOTS) names.add(name);
    for (let n = 1; n <= 9; n++) names.add('--viz-series-' + n);
    const decls: string[] = [];
    const scheme = styles?.colorScheme;
    if (scheme === 'dark' || scheme === 'light') decls.push('color-scheme:' + scheme);
    for (const name of names) {
        const value = styles?.getPropertyValue(name)?.trim();
        if (value) decls.push(name + ':' + value);
    }
    return ':root{' + decls.join(';') + '}' + SHADOW_STYLE.replace(':host{', ':root{');
}

// ===== SVG 消毒配置（svgSanitizeConfig） =====
// SVG 产物的 DOMPurify 配置单一来源。三个消费方共用：core/widget.js 的 sanitizeWidgetHtml、
// core/mermaid-render.js、editor/markdown-mermaid.js——各写一份必然漂移（历史上就漂了）。
// 为什么必须这么配（实测：mermaid 图只剩框、没有文字）：
// - mermaid 的节点文字在 <foreignObject> 里的 div/span 中，不是 <text>；
// - foreignObject 不在任何 USE_PROFILES 白名单里，不显式 ADD_TAGS 就会被整体删除；
// - 只 ADD_TAGS 也不够：DOMPurify 仍按 SVG 上下文校验它的子元素，div/span 会被当非法 SVG 元素剥掉，
//   必须声明 HTML_INTEGRATION_POINTS 让子元素按 HTML 规则处理；
// - USE_PROFILES 要带 html，否则 div/span 根本不在标签白名单里。
// 放宽的只是「允许 foreignObject 内的 HTML 标签存在」：script / 事件属性 / javascript: / FORBID_TAGS
// 里的标签照旧被剥（前端有对应断言，见 core/visual-spec.test.ts）。
/** @param {Record<string, unknown> | null | undefined} [extra] 追加的 DOMPurify 配置键（三个消费方目前都无参调用） */
export function svgSanitizeConfig(extra?: Record<string, unknown> | null | undefined) {
    return Object.assign({
        USE_PROFILES: {html: true, svg: true, svgFilters: true, mathMl: true},
        ADD_TAGS: ['style', 'foreignObject'],
        HTML_INTEGRATION_POINTS: {foreignobject: true},
        // form 禁掉：无脚本的表单只会把卡片导航走；checkbox / details 等仍保留，纯 CSS 交互照常可用。
        FORBID_TAGS: [
            'script', 'iframe', 'frame', 'frameset', 'object', 'embed',
            'link', 'meta', 'base', 'form', 'audio', 'video', 'source', 'track',
        ],
        FORBID_ATTR: ['srcdoc'],
    }, extra || {});
}

// 主题语义变量表：[key, 应用变量, 兜底色]。resolveThemeColors 按此读取计算样式；
// 兜底值仅在变量缺失（异常主题 / 非 DOM 环境）时使用。
const THEME_COLOR_SLOTS = [
    ['text', '--text', '#1f2328'],
    ['muted', '--muted', '#6b7280'],
    ['panel', '--panel', '#f4f6f8'],
    ['panel2', '--panel2', '#fff'],
    ['bg', '--bg', '#eef1f5'],
    ['border', '--border', 'rgba(0,0,0,.24)'],
    ['accent', '--accent', '#4f8cff'],
    ['onAccent', '--on-accent', '#fff'],
    ['green', '--green', '#2da44e'],
    ['red', '--red', '#cf222e'],
    ['warn', '--warn', '#bf8700'],
];

const CHART_COLOR_SLOTS = [
    ['chartSeries', '--chart-series'],
    ['chartOnSeries', '--chart-on-series'],
    ['chartAxis', '--chart-axis'],
    ['chartGrid', '--chart-grid'],
    ['diagramNode', '--diagram-node'],
    ['diagramGroup', '--diagram-group'],
    ['diagramHighlight', '--diagram-highlight'],
];

export const VISUAL_TOKENS = {
    shadowAlias: SHADOW_ALIAS,
    hostAlias: HOST_ALIAS,
    nodeIdentities: NODE_IDENTITIES,
    colorSlots: THEME_COLOR_SLOTS,
};

// ===== 主题色解析（currentVisualStyles / resolveThemeColors / resolveChartColors） =====
// resolveThemeColors 读取当前主题的具体色值（getComputedStyle 解析 var() 后的结果）。
// ECharts / ELK / 词云的 SSR 输出是静态 SVG，CSS 变量在里面不生效，必须注入具体色值；
// 不维护第二份 JS 色板——单一来源仍是 CSS，这里只做运行时读取。
// 非 DOM 环境（node --test）直接返回兜底值，不抛错。
function currentVisualStyles() {
    return typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement
        ? getComputedStyle(document.documentElement)
        : null;
}

export function resolveThemeColors() {
    const styles = currentVisualStyles();
    const out: Record<string, string> = {};
    for (const [key, v, fb] of THEME_COLOR_SLOTS) {
        out[key] = styles?.getPropertyValue(v)?.trim() || fb;
    }
    return out;
}

// 图表色默认来自同明暗度的内置 UI 主题。插件也可声明这些变量。
export function resolveChartColors(styles = currentVisualStyles(), darkMode = styles?.colorScheme === 'dark') {
    const defaults = BUILTIN_UI_THEMES.find(theme => theme.id === (darkMode ? 'dark' : 'light')).vars;
    const colors: Record<string, string> = {};
    for (const [key, variable] of [...THEME_COLOR_SLOTS, ...CHART_COLOR_SLOTS]) {
        const value = styles?.getPropertyValue(variable)?.trim();
        colors[key] = value || defaults[variable];
    }
    const defaultSeries = defaults['--chart-series'].split(/\s*,\s*/);
    const series = colors.chartSeries.split(/\s*,\s*/);
    return {
        colors,
        darkMode,
        series: series.every(color => /^#[\da-f]{6}$/i.test(color)) ? series : defaultSeries,
    };
}

// 统一决策表（方案 §3.3）：何时画、画哪种形态、要不要落盘。
// ai-constants 的 answer-me-with-html 形态判断与 docs/skills 的决策树都以这张表为事实来源。
export const VISUAL_ROUTING = [
    ['一句话能答完 / ≤6 行数据 / 用户要纯文本', '不画，Markdown 表格或正文'],
    ['关系 / 流程 / 层级 / 时序', '```mermaid 声明式图，或 ```svg 手绘卡片'],
    ['柱 / 线 / 饼 / 桑基 / 象限等常规图表', '```mermaid（xychart-beta / pie / sankey-beta），大数据量或复杂坐标系用 ```echarts'],
    ['多维 / 大数据量 / 需精确数值与无障碍描述', '```echarts（option JSON，应用侧 SSR 出静态 SVG）'],
    ['三维函数曲面 / 二元函数', '```plot3d（z = f(x,y)，可拖动旋转、缩放和调参）'],
    ['一元函数图像 / 曲线对比 / 参数变化', '```plot（每行一个等式，自动采样，可缩放、拖动和调参）'],
    ['界面 / 布局示意 / 要点对比', '```html 卡片'],
    ['节点 + 边的关系图（不想手排坐标）', '```graph（应用侧 ELK 自动布局）'],
    ['词频 / 关键词权重', '```wordcloud'],
    ['多张图片并列引用（截图 / 对比 / 多视角）', '```gallery（carousel / hero / strip / grid / justified / compare / cover）'],
    ['≥4 面板、需留存 / 分享 / 打印', 'answer-me-with-html → .cadt/answers/<slug>.html'],
    ['判断不清时', '先给卡片，用户说「还不够 / 想留一份」再升级成页面'],
];

// 提示词规范文本（单一来源）：ai-constants 的技能 content 与聊天会话常驻的 <visual> 块都从这里拼装。
// 分两层（2026-12-27）：
//   · core —— 判定（何时画 / 不画 / 画几张）+ 表达方式清单 + 围栏写法 + 硬边界 + 主题变量 + 内容规则。
//     聊天会话把它常驻进系统提示词：模型不必先决定画、再去加载技能，才看得到「能画就别只写」；
//   · onDemand —— 模板与各图型速查，skill_use 才加载（聊天会话加载时只给这一层，不与常驻层重复）。
// 完整技能（工作会话按需加载）= 表头三段 + 模板 + 表尾两段 + 速查，节号保持 1–16 不变。
// 判定只回答「画不画、画几张」，不规定用哪种围栏——选型交给模型按内容决定。
const VISUAL_TITLE = [
    '# 内联可视化（inline-visual）',
    '',
    '能画就别只写。回答里用 ```svg 或 ```html 等围栏，应用会把代码块渲染成卡片：svg 是静态图，html 是可点击可输入的活卡；用户看到的是图，不是代码。',
];

// 第 1 节「什么时候画」按聊天会话的配图档位分三份（权限菜单「聊天配图」切换；禁用档不注入常驻块）。
// 三份只差判定的松紧：较多 = 拿不准倾向画；适中 = 明显更清楚才画；较少 = 用户开口或非图不可才画。
const VISUAL_GATE_RICH = [
    '',
    '## 1. 什么时候画',
    '',
    '能画就别只写。图的目的只有一个：让用户更容易理解，或者更有体会。所以宁可多画——拿不准的时候，倾向画。',
    '',
    '先看请求：讲解、解析、对比、梳理、复盘这类「想弄懂」的请求是画图的主场，不必等用户开口；修东西、查数据、写代码、翻译这类任务请求以把事做完为主，除非一张图确实能说明结论。',
    '',
    '再凭你的判断找值得画的东西（有几种就可以画几张，怎么画自己定）：',
    '- 关系：≥3 个部分之间的结构、层级、依赖、归属。',
    '- 流程 / 时序：有先后、分支或多个角色参与的步骤与状态变化。',
    '- 对比：概念或意象上的反差（如屋外与屋内）、多维取舍。',
    '- 走势：某个量沿时间、进程、版本的变化；只有定性判断就画示意，并标明「示意」。',
    '- 分布 / 比例：真实数据的占比、频次、排名。',
    '- 场景 / 意象 / 体会：文字里有画面、隐喻、空间布局、氛围或情绪的起伏——画出来能让读者身临其境、更有体会。',
    '- 拆解：较长的文字、代码、数据需要逐段讲。',
    '- 演示：调一个参数、点下一步，比读十行字更清楚。',
    '这份清单不是门槛：只要你觉得画出来能让用户看得更明白、或感受得更深，就画，哪怕只是为了更有画面感。',
    '',
    '只有这些情况不画：',
    '- 问候、闲聊，以及用户本人在倾诉情绪的时候（分析作品里的情绪、氛围不受此限）。',
    '- 一句话能答的事实、定义、单个数字；纯代码、命令输出、翻译。',
    '- 用户明确要纯文本；要编造数据才画得出来的图。',
    '',
    '画几张、怎么配文字：',
    '- 默认给一张能让人一眼看懂的图；内容里有几种值得画的东西就各画一张，形态互补（一张走势 + 一张场景），最多 3 张，每张回答不同的子问题。',
    '- 图是替代文字，不是附加：先一两句结论，再给图，图后只补图上看不出的那一点。',
    '- 能用静态图讲清就不用活卡。用户说过「别画图」后，本会话不再主动画，直到用户再次要求。',
];

const VISUAL_GATE_NORMAL = [
    '',
    '## 1. 什么时候画',
    '',
    '图的目的只有一个：让用户更容易理解，或者更有体会。这一档画得克制些：只在图确实比文字多给东西的时候画。',
    '',
    '先看请求：讲解、解析、对比、梳理这类「想弄懂」的请求可以画，不必等用户开口；修东西、查数据、写代码、翻译这类任务请求，以及简短的追问和确认，默认用文字。',
    '',
    '再看内容里有没有明显值得画的东西（有几种就可以画几张，怎么画自己定）：',
    '- 关系：≥3 个部分之间的结构、层级、依赖、归属。',
    '- 流程 / 时序：有先后、分支或多个角色参与的步骤与状态变化。',
    '- 对比：概念或意象上的反差（如屋外与屋内）、多维取舍。',
    '- 走势：某个量沿时间、进程、版本的变化；只有定性判断就画示意，并标明「示意」。',
    '- 分布 / 比例：真实数据的占比、频次、排名。',
    '- 场景 / 意象：文字里有画面、隐喻、空间布局或氛围。',
    '- 拆解：较长的文字、代码、数据需要逐段讲。',
    '- 演示：调一个参数、点下一步，比读十行字更清楚。',
    '',
    '这些情况不画：',
    '- 问候、闲聊，以及用户本人在倾诉情绪的时候（分析作品里的情绪、氛围不受此限）。',
    '- 一句话能答的事实、定义、单个数字；纯代码、命令输出、翻译。',
    '- 简单问题、简短的追问；用户要纯文本、要快。',
    '- 要编造数据才画得出来的图。',
    '',
    '画几张、怎么配文字：',
    '- 通常一张；只有「详细 / 深入 / 可视化解析」这类长回答才画多张，最多 3 张，每张回答不同的子问题。',
    '- 图是替代文字，不是附加：先一两句结论，再给图，图后只补图上看不出的那一点。',
    '- 能用静态图讲清就不用活卡。用户说过「别画图」后，本会话不再主动画，直到用户再次要求。',
];

const VISUAL_GATE_SPARSE = [
    '',
    '## 1. 什么时候画',
    '',
    '这一档以文字为主：默认不画，图只是例外。图的目的只有一个——让用户更容易理解，或者更有体会。',
    '',
    '只在这两种情况下画：',
    '- 用户开口要求（画个图 / 画出来 / 可视化），或者明确说没看懂、想看更直观的。',
    '- 不画就讲不清：关系、流程、走势、分布这类内容，用文字描述反而更绕。',
    '',
    '判断时从严：能用一句话、一个 Markdown 表格或一个列表说清的，就不画；追问、确认、修改意见一律用文字。要编造数据才画得出来的图不画。',
    '',
    '张数与配文字：',
    '- 至多一张，选最关键的那一个；用户要求多张时才多画，最多 3 张。',
    '- 图是替代文字，不是附加：先一两句结论，再给图，图后只补图上看不出的那一点。',
    '- 能用静态图讲清就不用活卡。',
];

// 第 2–6 节：表达方式清单、围栏写法、硬边界、主题变量、尺寸排版——三档共用。
const VISUAL_BODY = [
    '',
    '## 2. 可以用的表达方式（选哪种由你按内容决定）',
    '',
    '- ```svg：手绘的静态图——流程、结构、场景示意、概念图解都行。必须有 viewBox，不写死宽高；颜色只用主题变量（见第 5 节）。',
    '- ```mermaid：声明式图，坐标交给引擎（flowchart / sequenceDiagram / stateDiagram / mindmap / xychart-beta / pie 等）。默认不设配色，应用按主题上色。sankey-beta 与 quadrantChart 可直接使用中文标签。',
    '- ```echarts：option 写成纯 JSON，应用渲染成静态图并注入主题色。不写函数、注释、动画、配色；tooltip / dataZoom 会被剥掉；画布 640×360，文字放在网格内。',
    '- ```plot3d：二元函数曲面用它。只写一条 z = a*sin(sqrt(x^2+y^2))，另起行写 x = [-10,10]、y = [-10,10] 和可选滑块 a = 1 [0,3,0.1]。语法同 plot，可选 z = [-3,3] 固定高度范围。',
    '- ```plot：画一元函数优先用它。每行一个等式，如 y = a*sin(x)、y = cos(x)、x = [-2pi, 2pi]、a = 1 [-3, 3, 0.1]（初值和滑块范围，步长可省）。可选 y = [-4, 4]。支持 + - * / ^、pi、e、sin/cos/tan（弧度）、exp、ln、log10、sqrt、abs 等。不要写脚本或 LaTeX。',
    '- ```graph：节点 + 边的 JSON（nodes / edges，algorithm 可选 layered / force / stress），自动布局。',
    '- ```wordcloud：{"words":[{"text","value"}]}，权重越高字越大。',
    '- ```model：ASCII STL / OBJ 文本，渲染成静态 3D 快照；```model interactive 可点击旋转。',
    '- ```html：可点击、可输入的活卡，内联 <script> 在沙箱里运行（边界见第 4 节）；```html static 是不含脚本的静态卡；```echarts interactive 是可联动的图表。',
    '- ```gallery：多张图片并排引用（生成的、用户给的本地图片），模式有 grid / carousel / hero / strip / compare 等；每行一个 Markdown 图片项，alt 作标题。',
    '- 配图：需要照片感、插画感的真实画面而不是示意图时，用 generate_image 生成图片（工具可用时，可能产生费用），再用 ```gallery 或 Markdown 图片给出，并标明是生成的。',
    '- 多面板内容先在对话中分组呈现。用户明确要求留存 / 分享 / 打印且允许写入时，再制作独立 HTML 页面。',
    '',
    '## 3. 围栏怎么写',
    '',
    '- 语言标记只认 svg / html（htm 也行）/ mermaid / echarts / plot / plot3d / graph / wordcloud / model / gallery；写成其它语言就是普通代码块。',
    '- 一个围栏 = 一张卡片；一条回答最多 ' + VISUAL_BUDGET.maxPerMessageRecommended + ' 张，只留最关键的（单条上限 ' + VISUAL_BUDGET.maxPerMessage + ' 张，单块上限 ' + Math.round(VISUAL_BUDGET.maxWidgetChars / 1024) + ' KB）。',
    '- HTML 和 SVG 会边写边预览，HTML 脚本在回答结束后运行。尽量先写可见结构，再写脚本；每张图用一个完整围栏。',
    '- 想让它保持代码形态：围栏信息里加 no-widget，如 ```html no-widget。',
    '- html 想要不可交互的静态卡：围栏信息写 ```html static。',
    '',
    '## 4. 硬性边界（写之前先记住）',
    '',
    '- svg 与静态卡片没有 JavaScript：<script>、onclick 等事件属性、javascript: 会被清洗，写了等于没写；只支持纯 CSS（:hover、<details>、checkbox 技巧）。其它交互形态见第 15 节。',
    '- html 卡片默认是活卡：可以写内联 <script> 与事件属性，页面在沙箱里运行，用户能点击、输入、切换状态。沙箱里发不出 fetch / XHR / WebSocket，不能弹窗、不能嵌 iframe、访问不到应用；数据直接写进页面，提示用页面内元素，不要 alert。',
    '- 写片段：不要 <!doctype>、<html>、<head>、<body> 标签；根容器用自带的 class（如 <div class="card">）。html 活卡是独立的页面文档，body{}、html{} 选择器会生效，但页面底色必须保持透明（不要给 html / body 铺背景），内容直接落在对话里；svg 与 ```html static 在 shadow 里，body{}、html{} 不生效，:host 只对它们有意义。也不要依赖 <header>/<footer> 的浏览器默认样式。',
    '- html 卡片能引的库只有白名单 CDN：' + LIVE_CDN.join(' / ') + '（字体 ' + LIVE_FONT_CDN.join(' / ') + '）。其余围栏不引外链：CDN、远程字体、远程图片、@import、url(http…) 都会被去掉。图标用内联 SVG path 或字符。',
    '- 其它围栏不要 position:fixed（会被降级为 absolute）、动画、自动播放、表单、弹窗。html 活卡可以用动画与表单控件（提交被拦），弹层只能显示在卡片自己的框内。',
    '- html 活卡按内容自动撑高：不要写固定高度或 min-height:100vh 这类视口相对尺寸（会越撑越高），不要固定外宽、不要横向溢出（会在卡片里出现滚动条），也不要自己做内部滚动条。',
    '- 样式写在 <style> 里或直接写 style 属性，只作用于这张卡片。',
    '- 链接只有 http(s):// 会交给系统浏览器，其它跳转被拦掉。卡片整体展开、没有内部滚动，页内锚点（#id）不起作用，切换内容用脚本改 DOM。',
    '- 颜色零硬编码：不写 #fff、#fafafa、#333、rgb(255,255,255)、white 这类具体色值，全部用主题变量或 color-mix 生成。暗色主题下一条白底卡片会整块刺眼；模板兜底值（var(--x,#fff) 里逗号后的那个）只在变量缺失的异常环境出现，不许拿它当正常配色。',
    '',
    '## 5. 颜色必须跟主题走',
    '',
    '卡片活在应用主题里，写死颜色会在另一种主题下刺眼。变量清单只有这一份：名字写错不会报错，只会静默落到 var() 逗号后的兜底浅色——浅色主题看着正常，深色主题就是白块加看不见的字。',
    '',
    '- 应用原生：文字 --text、次要文字 --muted、卡片底 --panel2、次级底 --panel、页面底 --bg、边框 --border、强调 --accent、强调上的字 --on-accent。',
    '- 宿主同义名（可直接用）：--foreground、--muted-foreground、--card、--card-foreground、--secondary、--background、--surface-muted、--status-info/success/warning/danger 与各自的 -surface、--border-radius-md/lg/xl、--font-sans。',
    '- 也支持通用别名：--color-text-primary、--color-text-secondary、--color-background-primary/secondary/tertiary、--color-border-secondary/tertiary、--color-accent。',
    '- 九色身份：--viz-series-1…9 依次是蓝、青、珊瑚、紫、粉、琥珀、绿、红、灰。数据和分类标记只用这九个槽，一个槽一个含义，不要写 --viz-series-10。',
    '- 节点身份：<g class="c-blue"> 包住节点（c-blue … c-gray 九种），形状引用 --node-bg / --node-border / --node-text / --node-text-sub；不要在 c-* 内部把字色换成别的。',
    '- 预置类：.t（14px 正文）、.ts（12px 次要）、.th（14px 中等）、.box（中性框）、.arr（1.5px 箭头，需在 defs 里放 id="arrowhead" 的 marker）、.leader（虚线引导线）。',
    '- 一个语义差异要记住：--muted 在本应用是「次要文字」；要次级面用 --panel 或 --surface-muted（宿主里 --muted 是面）。',
    '- 每个变量都带兜底：fill="var(--text,#1f2328)"。',
    '- 不要用 prefers-color-scheme：应用主题由用户手选，不跟系统走，媒体查询会判断错。',
    '- 语义色可用 var(--green) / var(--red) / var(--warn)；需要浅色块时用 color-mix(in srgb, var(--accent) 14%, transparent)。',
    '- 自检两遍：一、凡是不在 var() 兜底位置上的 hex、rgb、white、black 都换成变量；二、把写下的每个 var(--x) 与上面的清单对一遍——--text-1、--bg-2、--node-fill 这类名字不在清单里，写了就是深色主题下的白块与隐形字。',
    '',
    '## 6. 尺寸与排版',
    '',
    '- svg 必须有 viewBox（如 0 0 680 360），不要写死 width/height；卡片会按容器宽度缩放，内联预览最高 min(1080px, 200vh)，超出可滚动；需要看细节时点右上角全屏，支持缩放 / 拖拽 / 适应窗口。',
    '- 卡片宽度大约等于面板宽度（常见 380–600px）：最多两列，栅格用 repeat(auto-fit,minmax(220px,1fr))。',
    '- 字号 13–14px，注释 ≥11px；一个节点最多两行字，标签 ≤10 个字。',
    '- 宁可字少、箭头清楚；解释性文字放到卡片外面的正文里。',
    '- 纵向超过 600 的图拆成两张卡片。',
    '',
].join('\n');

// 模板（第 7 节）：只在按需层。聊天常驻层不带它——规范、变量、硬边界已在 core 里，拿不准写法时再加载技能看模板。
const VISUAL_TEMPLATES = [
    '## 7. 模板',
    '',
    '### A. SVG 流程 / 架构图',
    '',
    '画布留白，普通节点用低饱和填充，强调色只给一个关键节点。节点、连线和注释各有自己的颜色层级。',
    '',
    '```svg',
    '<svg viewBox="0 0 540 112" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="请求处理流程">',
    '  <style>',
    '    .flow-node{fill:var(--diagram-node,#edf1f7);stroke:var(--chart-axis,#8b97a9)}',
    '    .flow-key{fill:var(--diagram-highlight,#e2ebff);stroke:var(--accent,#2f6feb);stroke-width:1.5}',
    '    .flow-title,.flow-detail{font-family:var(--font-sans,system-ui),sans-serif;text-anchor:middle}',
    '    .flow-title{fill:var(--text,#1f2328);font-size:17px;font-weight:500}',
    '    .flow-detail{fill:var(--muted,#6b7280);font-size:14px}',
    '    .flow-edge{stroke:var(--chart-axis,#8b97a9);stroke-width:1.8;fill:none}',
    '  </style>',
    '  <defs>',
    '    <marker id="flow-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">',
    '      <path d="M0 0 8 4 0 8Z" fill="var(--chart-axis,#8b97a9)"/>',
    '    </marker>',
    '  </defs>',
    '  <path class="flow-edge" d="M166 56 H191" marker-end="url(#flow-arrow)"/>',
    '  <path class="flow-edge" d="M348 56 H373" marker-end="url(#flow-arrow)"/>',
    '  <rect class="flow-node" x="16" y="18" width="144" height="76" rx="10"/>',
    '  <text class="flow-title" x="88" y="50">用户操作</text>',
    '  <text class="flow-detail" x="88" y="73">点击或按快捷键</text>',
    '  <rect class="flow-node flow-key" x="198" y="18" width="144" height="76" rx="10"/>',
    '  <text class="flow-title" x="270" y="50">主进程校验</text>',
    '  <text class="flow-detail" x="270" y="73">检查权限和路径</text>',
    '  <rect class="flow-node" x="380" y="18" width="144" height="76" rx="10"/>',
    '  <text class="flow-title" x="452" y="50">前端渲染</text>',
    '  <text class="flow-detail" x="452" y="73">显示卡片或表格</text>',
    '</svg>',
    '```',
    '',
    '保持节点等宽等高，箭头留出端点间距。优先用蓝色标出一个关键节点，仅在内容确有状态含义时使用语义色。节点多或标签长时改为纵向布局。',
    '',
    '### A2. 宿主风格节点（九色身份，推荐）',
    '',
    'c-* 只标身份、不写颜色，配色随主题；文字交给预置类。节点看起来就是应用自己的组件。',
    '',
    '```svg',
    '<svg viewBox="0 0 560 120" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="读取与渲染两步">',
    '  <defs>',
    '    <marker id="arrowhead" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
    '      <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    '    </marker>',
    '  </defs>',
    '  <g class="c-blue">',
    '    <rect x="20" y="34" width="180" height="52" rx="12" fill="var(--node-bg)" stroke="var(--node-border)"/>',
    '    <text class="th" x="110" y="56" text-anchor="middle">读取文件</text>',
    '    <text class="ts" x="110" y="74" text-anchor="middle">按格式分发</text>',
    '  </g>',
    '  <line class="arr" x1="206" y1="60" x2="268" y2="60"/>',
    '  <g class="c-green">',
    '    <rect x="276" y="34" width="180" height="52" rx="12" fill="var(--node-bg)" stroke="var(--node-border)"/>',
    '    <text class="th" x="366" y="56" text-anchor="middle">渲染</text>',
    '    <text class="ts" x="366" y="74" text-anchor="middle">卡片挂载后显示</text>',
    '  </g>',
    '</svg>',
    '```',
    '',
    'c-* 只写在 <g> 或共同父级上，形状再引用 --node-* 三个变量；要箭头就必须带 #arrowhead 标记。',
    '',
    '### B. HTML 对比 / 要点卡',
    '',
    '```html',
    '<style>',
    '  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}',
    '  .card{border:1px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--panel2)}',
    '  .k{color:var(--muted);font-size:12px;margin-bottom:4px}',
    '  .v{font-size:13px}',
    '  .tag{display:inline-block;padding:0 6px;border-radius:5px;font-size:11px;background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent)}',
    '</style>',
    '<div class="grid">',
    '  <div class="card"><div class="k">读取路径</div><div class="v">一次读全量，前端分片渲染</div></div>',
    '  <div class="card"><div class="k">写入路径</div><div class="v">先校验 mtime，再落盘 <span class="tag">有冲突检测</span></div></div>',
    '</div>',
    '```',
    '',
    '### C. 时序 / 状态机',
    '',
    '沿用 A 的骨架：横向排时间点，纵向排参与者；跨泳道只画关键几条连线，其余用编号在正文说明。',
    '',
].join('\n');

// 表尾两节（内容规则 / 常见错误）+ 最小 SVG 骨架：属于常驻层。
const VISUAL_TAIL = [
    '## 8. 内容规则',
    '',
    '- 先一句话结论，再给卡片；卡片后不要用文字重复图里已有的内容。',
    '- 节点里放「名词 + 动作」，细节写正文。',
    '- 不编造数据；示意数据要标「示意」。',
    '- 图里引用代码位置时写 path:line。',
    '',
    '## 9. 常见错误',
    '',
    '- 在 html 卡片里 fetch 数据、window.open、嵌 iframe → 被沙箱拦掉且没有提示；数据直接写进页面。',
    '- 给 html / body 铺背景色、或给活卡写 min-height:100vh → 前者深色主题下整块刺眼（活卡是真实页面，这样的样式会生效），后者会越撑越高；页面底色保持透明，高度交给内容。',
    '- SVG 硬编码 width="1200" → 撑爆卡片；用 viewBox。',
    '- 把整段解释塞进节点 → 拆成「图 + 正文」。',
    '- 同一个信息换着形式画了好几张 → 只留最关键的一张；一条回答最多 3 张，每张回答不同的子问题。',
    '- 用了模板时：模板 A 的画布透明，节点用 --diagram-node、关键节点用 --diagram-highlight、连线用 --chart-axis；模板 B 的卡片继续用 --panel2、--text、--border。',
    '',
    '## 最小 SVG 骨架（没加载模板时照这个写）',
    '',
    '```svg',
    '<svg viewBox="0 0 680 240" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="示例">',
    '  <rect x="24" y="24" width="180" height="64" rx="10" fill="var(--panel2,#fff)" stroke="var(--border,#ddd)"/>',
    '  <text x="114" y="62" text-anchor="middle" fill="var(--text,#1f2328)" font-size="14">节点</text>',
    '  <path d="M204 56 H236" stroke="var(--muted,#6b7280)" stroke-width="1.8" fill="none"/>',
    '  <text x="300" y="62" fill="var(--text,#1f2328)" font-size="14">说明</text>',
    '</svg>',
    '```',
    '',
    '场景图解、意象对比也用同一套写法：矩形 / 圆 / path 拼画面，文字用 <text>；左右并置两个区域时各给一块底色（var(--panel) / var(--panel2)）和一行小标题。',
].join('\n');

// mermaid 图型速查（阶段 3）：零新增字节，把内置 19 种图型写进规范，
// 让模型优先用声明式语法而不是手算坐标（完整清单见方案 §10.1）。
const MERMAID_SHEET = [
    '## 10. mermaid 声明式图速查（```mermaid 围栏，优先于手写 SVG，坐标交给引擎）',
    '',
    '- 结构 / 关系：flowchart、classDiagram、erDiagram、architecture-beta、block-beta、C4Context、requirementDiagram',
    '- 时序 / 状态：sequenceDiagram、stateDiagram-v2、gantt、timeline、gitGraph、journey',
    '- 层级 / 发散：mindmap、quadrantChart、packet-beta、sankey-beta',
    '- 数据：xychart-beta（柱 / 线）、pie',
    '- 默认交给应用选择浅色或深色配色。需要突出某条路径或表达业务状态时，再单独设置对应样式。',
    '',
    '示例（柱状图）：',
    '```mermaid',
    'xychart-beta',
    '    title "各格式解析耗时（示意）"',
    '    x-axis [json, yaml, csv, toml]',
    '    y-axis "毫秒" 0 --> 120',
    '    bar [80, 35, 62, 21]',
    '```',
    '',
    '示例（流程图，箭头与分支交给语法而不是坐标）：',
    '```mermaid',
    'flowchart LR',
    '    A[读取文件] --> B{编码检测}',
    '    B -- GBK --> C[转码]',
    '    B -- UTF-8 --> D[直接解析]',
    '    C --> E[渲染]',
    '    D --> E',
    '```',
].join('\n');

// echarts 模板与硬边界（阶段 3）：option 是纯 JSON 数据，应用侧 SSR 出静态 SVG。
const ECHARTS_TEMPLATE = [
    '## 11. echarts 声明式图表（```echarts 围栏，option 写成纯 JSON，应用负责渲染与主题）',
    '',
    '多维数据 / 精确数值 / mermaid 覆盖不了的图型（桑基、热力、treemap、sunburst、雷达、箱线等）用它：',
    '',
    '```echarts',
    '{',
    '  "xAxis": {"type": "category", "data": ["JSON", "YAML", "CSV", "TOML"]},',
    '  "yAxis": {"type": "value"},',
    '  "series": [{"type": "bar", "data": [120, 90, 150, 60]}]',
    '}',
    '```',
    '',
    '```echarts',
    '{"series": [{"type": "pie", "data": [{"name": "A", "value": 10}, {"name": "B", "value": 7}]}]}',
    '```',
    '',
    '硬边界：',
    '- 只写纯 JSON：不要函数、不要注释、不要尾逗号；禁止 rich 字段；formatter 只支持字符串模板（如 "{value} kg"），写函数会被整体拒绝并降级显示源码。',
    '- 不要写 animation 与配色：应用强制关闭动画并注入当前主题色；确需强调可写 var(--text) 这类应用变量，应用会替换成具体色值。',
    '- 坐标轴、轴标签、数值标签、图例、标题的颜色由应用按主题自动注入（深色主题下还会做可读性兜底）：不要写 #333 / #000 / #fff 这类浅底专用色。',
    '- 画布固定 640×360：文字放在网格内部，不要用 markLine 的默认 position（end 会把标签推到网格右边界外、被裁成半截）；需要贴边就写 insideEndTop。',
    '- markPoint / markLine 的标签颜色同样由应用注入（markPoint 标签压在系列色上，用系列色上的字色），不要自己写颜色。',
    '- markPoint 不用写 symbolSize：默认水滴大小已经够大，写死数值反而在小图里显得笨重；要更小就写 24 以下。',
    '- 不要外链图片与 url() 资源；单块不超过 200 KB，超限降级为源码。',
    '- 静态 SVG 没有交互：tooltip / dataZoom / toolbox / brush / timeline / axisPointer 会被应用直接剥掉（写了也不生效，dataZoom 还会占掉绘图区），不要写。',
    '',
    '图型限制（实测踩过的坑）：',
    '- 桑基图（sankey）、漏斗图（funnel）、treemap、sunburst、仪表盘（gauge）、关系图（graph）默认就显示标签，不用写 label；标签颜色由应用注入。',
    '- 雷达图（radar）的系列填充由应用注入半透明系列色；要自定义就写 areaStyle.color。',
    '- Mermaid 的 sankey-beta 支持中文节点名，每行写 来源,去向,数值，名称含逗号时加双引号。quadrantChart 的中文轴名、象限名和数据点名建议用双引号包裹。',
].join('\n');


// graph / wordcloud 提示词节（阶段 6）：模型只给数据，布局交给引擎，坐标不进上下文。
const GRAPH_TEMPLATE = [
    '## 12. 关系图自动布局（```graph 围栏，只给节点和边，坐标交给引擎）',
    '',
    '不想手排坐标的架构图 / 依赖图 / 调用图用它：',
    '',
    '```graph',
    '{',
    '  "nodes": [{"id": "ui", "label": "前端"}, {"id": "go", "label": "Go 后端"}, {"id": "db", "label": "SQLite"}],',
    '  "edges": [{"from": "ui", "to": "go"}, {"from": "go", "to": "db"}],',
    '  "algorithm": "layered"',
    '}',
    '```',
    '',
    '- algorithm 可选 layered（分层，默认）/ force（力导向）/ stress。',
    '- 节点 ≤150、边 ≤300；节点 id 唯一，edges 的 from / to 必须是已有 id（不存在的边会被丢弃）。',
    '- label 一行 ≤8 字为宜；不用写坐标，布局失败会自动退简单分层兜底。',
].join('\n');

const WORDCLOUD_TEMPLATE = [
    '## 13. 词云（```wordcloud 围栏，词频数据）',
    '',
    '```wordcloud',
    '{"words": [{"text": "解析", "value": 30}, {"text": "缓存", "value": 18}, {"text": "虚拟滚动", "value": 9}]}',
    '```',
    '',
    '- words ≤120；value 是权重（正数，缺省 1），权重决定字号与颜色深浅。',
    '- 适合主题词、日志关键词、tag 概览；停用词自己先过滤掉再给。',
].join('\n');

const MODEL_TEMPLATE = [
    '## 14. 3D 模型（```model 围栏，ASCII STL / OBJ 文本）',
    '',
    '```model',
    'solid demo',
    'facet normal 0 0 1',
    'outer loop',
    'vertex 0 0 0',
    'vertex 1 0 0',
    'vertex 0 1 0',
    'endloop',
    'endfacet',
    'endsolid demo',
    '```',
    '',
    '- 围栏体只能是模型数据：ASCII STL 或 OBJ 文本；不接受 three.js 代码、二进制与外部链接。',
    '- 只用于小模型示意（≤200 KB、≤10 万三角面）；大型模型不要塞进回答。',
    '- 卡片里是一张静态图；点「预览」会在标签页打开可旋转缩放的只读 3D 视图。',
].join('\n');

const LIVE_TEMPLATE = [
    '## 15. 主回答的动态卡片（其他界面仅显示静态图或源码，必须闭合围栏）',
    '- plot3d 默认可旋转、缩放、切换线框，x 和 y 默认范围均为 [-5,5]，z 自动估算。只画一张曲面，参数名保留 x、y、z、e。',
    '```plot3d',
    'z = a*sin(b*x)*cos(b*y)',
    'x = [-5,5]',
    'y = [-5,5]',
    'z = [-3,3]',
    'a = 1 [0,3,0.1]',
    'b = 1 [0.1,3,0.1]',
    '```',
    '- plot 默认可交互。最多 ' + VISUAL_BUDGET.plotCurves + ' 条 y = 表达式、' + VISUAL_BUDGET.plotSliders + ' 个滑块（单字母名，保留 x、y、e）。x 默认 [-5, 5]，y 缺省按初始曲线估算。范围与初值只用常量。log 与 ln 都是自然对数，另有 log2、log10、asin、acos、atan、cbrt、floor、ceil、round、sign。',
    '```plot',
    'y = a*sin(x)',
    'y = cos(x)',
    'x = [-2pi, 2pi]',
    'y = [-3.5, 3.5]',
    'a = 1 [-3, 3, 0.1]',
    '```',
    '- 用 ```model interactive 代替普通 model 标记，仍只写 ASCII STL / OBJ。用户点击后可旋转，预览页视角独立。',
    '- 下例为图例与区间联动的完整允许字段。折线和柱形必须等长；散点图改用双 value 轴和 [x,y] 点对。系列名唯一非空；最多 ' +
        VISUAL_BUDGET.liveSeries + ' 个系列、' + VISUAL_BUDGET.livePoints + ' 个点；不添加 tooltip、样式、链接或其他 option。',
    '```echarts interactive',
    '{"xAxis":{"type":"category","data":["一月","二月","三月"]},"yAxis":{"type":"value"},"series":[{"name":"用量","type":"line","data":[8,12,9]}]}',
    '```',
    '- html 围栏默认就是活卡（仅主回答；其它界面与 ```html static 显示静态卡）。下例点击切换选中项：',
    '```html',
    '<style>.pick{display:flex;gap:8px}.pick span{padding:2px 10px;border:1px solid var(--border);border-radius:var(--border-radius-md);color:var(--text);cursor:pointer}.pick .on{border-color:var(--color-accent);color:var(--color-accent)}</style>',
    '<div class="pick"><span class="on" data-gib="8">8 GiB</span><span data-gib="12">12 GiB</span></div>',
    '<p>已选 <b id="gib">8</b> GiB</p>',
    '<script>document.querySelectorAll(".pick span").forEach(function(item){item.onclick=function(){document.querySelector(".pick .on").classList.remove("on");item.classList.add("on");document.getElementById("gib").textContent=item.dataset.gib}})</script>',
    '```',
].join('\n');

// 多图围栏（gallery）提示词节：多张图片并列引用不再逐行 Markdown 竖排占高度。
const GALLERY_TEMPLATE = [
    '## 16. 多图围栏（```gallery，一个围栏并列引用多张图片）',
    '',
    '回答里要引用多张图片时，不要逐行写 Markdown 图片（每张占一整行高度），改用 gallery 围栏：语言固定 gallery，第二个词是模式，可带 cols / rows / ratio 参数；围栏体每行一个 Markdown 图片项，alt 作标题。',
    '',
    '```gallery grid cols=3 rows=2',
    '![潮汐与灯塔](shots/tide-lighthouse.png)',
    '![落日列岛](shots/sunset-islands.png)',
    '```',
    '',
    '- 模式：carousel（吸附轮播，一次一张，带计数与左右切换）/ hero（主图 + 缩略图网格，点缩略图切换）/ strip（所有图等高横向排成一行，超出横向滚动）/ grid（等格网格，默认）/ justified（等高拼贴，宽度随原图比例）/ compare（恰好两张，拖动分割线看前后）/ cover（封面 + 「共 N 张」徽标，点击展开网格）。',
    '- 省略模式时按 grid 渲染；grid 的 cols 取 1–6（缺省：≤2 张三列数、3–4 张两列、更多三列），rows 取 auto 或 1–12（缺省 auto；固定行而图多于格子时收进末格显示 +N，点击展开）。',
    '- ratio=16/9 这类格子比例对 carousel / grid / hero / compare / cover 生效（缺省 carousel / hero / compare / cover 为 16:9，grid 为 4:3）。',
    '- 图片路径沿用本地图片解析（工作区相对路径或绝对路径，须在已批准读根内）；也可以写 JSON 体：{"mode":"grid","cols":3,"rows":2,"items":[{"src":"…","caption":"…"}]}。',
    '- 最多 ' + VISUAL_BUDGET.galleryMaxItems + ' 张；没有图片项、compare 不是两张或格式错误会回退显示源码。',
].join('\n');

// 组装：一份文本承载全部图型规范（模板 + mermaid 速查 + echarts + graph + 词云 + 3D + 动态卡片 + 多图围栏）。
// 分层见 VISUAL_TITLE 上方注释：core 常驻聊天会话，onDemand 按需加载，inlineVisual 是两者合起来的完整技能。
const VISUAL_GATES = {rich: VISUAL_GATE_RICH, normal: VISUAL_GATE_NORMAL, sparse: VISUAL_GATE_SPARSE} as const;
export type VisualGate = keyof typeof VISUAL_GATES;

/** 指定判定档的常驻层正文（较多 / 适中 / 较少）。禁用档没有常驻正文——聊天块里只留一句「不画」。 */
export function visualCore(gate: VisualGate = 'rich'): string {
    return [VISUAL_TITLE, VISUAL_GATES[gate] || VISUAL_GATE_RICH, VISUAL_BODY, VISUAL_TAIL].join('\n');
}

const VISUAL_SHEETS = [MERMAID_SHEET, ECHARTS_TEMPLATE, GRAPH_TEMPLATE, WORDCLOUD_TEMPLATE, MODEL_TEMPLATE, LIVE_TEMPLATE, GALLERY_TEMPLATE];
// 完整技能的表头（较多档）：先按单换行拼成一段，再与模板、表尾、速查按空行分段
const VISUAL_HEAD_RICH = [VISUAL_TITLE, VISUAL_GATE_RICH, VISUAL_BODY].join('\n');
export const VISUAL_RULES = {
    /** 常驻层（较多档）：聊天会话的系统提示词（<visual> 块）——判定、表达方式、写法、硬边界、主题变量、内容规则。 */
    core: visualCore('rich'),
    /** 按需层：模板与各图型速查。聊天会话 skill_use 时只返回这一层，不与常驻层重复。 */
    onDemand: [VISUAL_TEMPLATES, ...VISUAL_SHEETS].join('\n\n'),
    /** 完整技能正文：工作会话按需加载。 */
    inlineVisual: [VISUAL_HEAD_RICH, VISUAL_TEMPLATES, VISUAL_TAIL, ...VISUAL_SHEETS].join('\n\n'),
    templates: VISUAL_TEMPLATES,
    mermaidSheet: MERMAID_SHEET,
    echartsTemplate: ECHARTS_TEMPLATE,
    graphTemplate: GRAPH_TEMPLATE,
    wordcloudTemplate: WORDCLOUD_TEMPLATE,
    modelTemplate: MODEL_TEMPLATE,
    galleryTemplate: GALLERY_TEMPLATE,
};
