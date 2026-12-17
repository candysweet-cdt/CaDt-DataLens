// 共享 Markdown 渲染层：从 main.js 抽出（docs/finished-plans/reading-mode.md §10.2）。
// 阅读模式与主界面 md 预览共用同一实例与 sanitize 规则，避免两套安全配置漂移。
// main.js 侧保留 mermaid 脚本加载（依赖视图状态），通过 deps 注入占位函数。

import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import dockerfileLang from 'highlight.js/lib/languages/dockerfile';
import powershellLang from 'highlight.js/lib/languages/powershell';
import elixirLang from 'highlight.js/lib/languages/elixir';
import erlangLang from 'highlight.js/lib/languages/erlang';
import haskellLang from 'highlight.js/lib/languages/haskell';
import scalaLang from 'highlight.js/lib/languages/scala';
import clojureLang from 'highlight.js/lib/languages/clojure';
import dartLang from 'highlight.js/lib/languages/dart';
import groovyLang from 'highlight.js/lib/languages/groovy';
import juliaLang from 'highlight.js/lib/languages/julia';
import matlabLang from 'highlight.js/lib/languages/matlab';
import nginxLang from 'highlight.js/lib/languages/nginx';
import apacheLang from 'highlight.js/lib/languages/apache';
import protobufLang from 'highlight.js/lib/languages/protobuf';
import vimLang from 'highlight.js/lib/languages/vim';
import stylusLang from 'highlight.js/lib/languages/stylus';
import dosLang from 'highlight.js/lib/languages/dos';
import fsharpLang from 'highlight.js/lib/languages/fsharp';
import latexLang from 'highlight.js/lib/languages/latex';
import propertiesLang from 'highlight.js/lib/languages/properties';
import pgsqlLang from 'highlight.js/lib/languages/pgsql';
import markdownItKatex from '@vscode/markdown-it-katex';
import {fenceClosed, widgetMode} from './widget-fence.ts';
import {buildWidgetPlaceholder, widgetKindOf} from './widget.ts';

// hljs common 只带 36 种语言；模型最爱输出的 dockerfile / powershell 不在其中，
// 整块会走纯文本兜底（无 span、无色）。这里把常见语言补注册进来（各文件 1–8 KB，
// 远小于全量语言包），别名由各语言定义自带（docker→dockerfile、ps1→powershell 等）。
// 仍未注册的语言名（vue / svelte / zig…）在 renderMarkdownCodeBlock 里按别名表归一后兜底。
hljs.registerLanguage('dockerfile', dockerfileLang);
hljs.registerLanguage('powershell', powershellLang);
hljs.registerLanguage('elixir', elixirLang);
hljs.registerLanguage('erlang', erlangLang);
hljs.registerLanguage('haskell', haskellLang);
hljs.registerLanguage('scala', scalaLang);
hljs.registerLanguage('clojure', clojureLang);
hljs.registerLanguage('dart', dartLang);
hljs.registerLanguage('groovy', groovyLang);
hljs.registerLanguage('julia', juliaLang);
hljs.registerLanguage('matlab', matlabLang);
hljs.registerLanguage('nginx', nginxLang);
hljs.registerLanguage('apache', apacheLang);
hljs.registerLanguage('protobuf', protobufLang);
hljs.registerLanguage('vim', vimLang);
hljs.registerLanguage('stylus', stylusLang);
hljs.registerLanguage('dos', dosLang);
hljs.registerLanguage('fsharp', fsharpLang);
hljs.registerLanguage('latex', latexLang);
hljs.registerLanguage('properties', propertiesLang);
hljs.registerLanguage('pgsql', pgsqlLang);

// 模型写出的语言名常带方言后缀或近义名，hljs 未注册时按此表归一到已注册语言。
// 只做「同语言近义」映射，不跨语言猜测；命中不了仍走纯文本兜底。
const HLJS_LANGUAGE_ALIASES: Record<string, string> = {
    mysql: 'sql',
    sqlite: 'sql',
    postgres: 'pgsql',
    postgresql: 'pgsql',
    conf: 'ini',
    env: 'ini',
    config: 'ini',
    containerfile: 'dockerfile',
    graphqls: 'graphql',
    rscript: 'r',
    sass: 'scss',
    tex: 'latex',
    asm: 'x86asm',
    batch: 'dos',
    bat: 'dos',
    cmd: 'dos',
    vue: 'xml',
    svelte: 'xml',
    astro: 'xml',
    prisma: 'graphql',
    csv: 'plaintext',
    zig: 'rust',
};

/**
 * 把围栏语言名归一到 hljs 已注册语言（大小写不敏感；别名表兜底）。
 * @param {string} language 原始语言名
 * @returns {string} 已注册语言名，未命中返回空串
 */
export function resolveHighlightLanguage(language: string): string {
    const raw = String(language || '').trim().toLowerCase();
    if (!raw) return '';
    if (hljs.getLanguage(raw)) return raw;
    const aliased = HLJS_LANGUAGE_ALIASES[raw];
    return aliased && hljs.getLanguage(aliased) ? aliased : '';
}

// 长历史只推迟围栏的着色。代码从首帧即完整可选、可搜、可复制，也能按真实行高贴底。
// 这里只接收语法高亮产生的 span；不重新解读 Markdown，更不把原始代码当 HTML 插回。
export function observeCodeHighlights(host: HTMLElement) {
    const margin = 800;
    const pending = new Set<Element>();
    const selectionBlocked = new Set<Element>();
    let lastTop = 0;
    const observer = new IntersectionObserver(entries => {
        for (const {target, isIntersecting} of entries) {
            if (isIntersecting) highlight(target);
        }
    }, {root: host, rootMargin: `${margin}px 0px`});

    function forget(target: Element) {
        observer.unobserve(target);
        pending.delete(target);
        selectionBlocked.delete(target);
    }
    function highlight(target: Element) {
        if (!pending.has(target)) return;
        if (!target.isConnected || !host.contains(target)) {
            forget(target);
            return;
        }
        const selection = host.ownerDocument.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(target, true)) {
            // 不替换正在选择的节点；下次选区改变时再尝试。
            selectionBlocked.add(target);
            return;
        }
        forget(target);
        const language = resolveHighlightLanguage(target.getAttribute('data-ai-highlight') || '');
        target.removeAttribute('data-ai-highlight');
        if (!language) return;
        const text = target.textContent || '';
        try {
            const html = hljs.highlight(text, {language, ignoreIllegals: true}).value;
            const fragment = DOMPurify.sanitize(html, {
                ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true,
            });
            if (fragment.textContent === text) target.replaceChildren(fragment);
        } catch { /* 不支持的语法保持已转义的完整代码 */ }
    }
    function highlightVisible() {
        if (!pending.size) return;
        lastTop = host.scrollTop;
        const {top, bottom} = host.getBoundingClientRect();
        if (bottom <= top) return;
        const visible: Element[] = [];
        // 先读几何，再批量写 DOM，避免一次定位触发多次同步排版。
        for (const target of pending) {
            if (!host.contains(target)) {
                forget(target);
                continue;
            }
            const rect = target.getBoundingClientRect();
            if (rect.height > 0 && rect.top < bottom && rect.bottom > top) visible.push(target);
        }
        for (const target of visible) highlight(target);
    }
    function onScroll() {
        if (!pending.size) return;
        const top = host.scrollTop;
        // 普通滚动由 IO 的预取范围覆盖。滑轨、拖滚动条或快速跳页可能绕过预取区；
        // scroll 事件先于本帧 requestAnimationFrame，及时补上跳转后已经在眼前的代码块。
        if (Math.abs(top - lastTop) > margin / 2) highlightVisible();
        lastTop = top;
    }
    function onSelectionChange() {
        // 只重试之前被选区挡住的块，不在每次选区移动时扫描历史。
        for (const target of selectionBlocked) highlight(target);
    }
    let listening = false;
    return {
        observe(target: Element) {
            if (!listening) {
                listening = true;
                host.addEventListener('scroll', onScroll, {passive: true});
                host.ownerDocument.addEventListener('selectionchange', onSelectionChange);
            }
            pending.add(target);
            observer.observe(target);
        },
        highlightVisible,
        disconnect() {
            observer.disconnect();
            pending.clear();
            selectionBlocked.clear();
            if (listening) {
                listening = false;
                host.removeEventListener('scroll', onScroll);
                host.ownerDocument.removeEventListener('selectionchange', onSelectionChange);
            }
        },
    };
}

// 仅供流式回答复用确定不变的代码着色，保留完整 Markdown 解析和净化。
// 一条回答最多缓存 32 块及 384 Ki 个 UTF-16 码元；放不下就照常计算，不拖慢旧块连续命中。
export function createCodeHighlightCache() {
    const limit = 384 * 1024;
    const entries = new Map<string, string>();
    let units = 0;
    return (language: string, code: string, render: () => string) => {
        if (code.length > limit) return render();
        const key = language + '\0' + code;
        const cached = entries.get(key);
        if (cached !== undefined) return cached;
        const value = render();
        const size = key.length + value.length;
        if (entries.size < 32 && units + size <= limit) {
            entries.set(key, value);
            units += size;
        }
        return value;
    };
}

// ---- mermaid 占位源码编解码（UTF-8 安全 base64） ----
// DOMPurify 3.4.x 会整体丢弃属性值含换行的属性（mXSS 加固），而 mermaid 源码必含换行：
// 明文存 data-src 会被 sanitize 静默剥掉，占位永远空白且无报错。base64 值不含换行可存活，
// 渲染端（writing-ui.renderMermaidBlocks）解码后交给 mermaid.render。
/**
 * 把 mermaid 源码编码成 UTF-8 安全的 base64（DOMPurify 会丢弃属性值含换行的属性，
 * base64 值不含换行可存活；渲染端解码后交给 mermaid.render）。
 * @param {string} text mermaid 源码
 * @returns {string} base64 编码串
 */
export function encodeMermaidSource(text: string): string {
    const bytes = new TextEncoder().encode(String(text || ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

/**
 * 解码 encodeMermaidSource 编码的 mermaid 源码。
 * @param {string} encoded base64 编码串
 * @returns {string} 原始 mermaid 源码
 */
export function decodeMermaidSource(encoded: string): string {
    const bin = atob(String(encoded || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}

/**
 * 按行范围从 Markdown 原文切片（表格源码回取用）：start/end 为 0 基行号、end 不含，
 * 与 markdown-it token.map 的口径一致。越界自动钳制；范围为空返回空串。
 * @param {string} src 原始 Markdown 文本
 * @param {number} start 起始行（0 基，含）
 * @param {number} end 结束行（0 基，不含）
 * @returns {string} 切片文本（行间以 \n 连接，不带尾换行）
 */
export function tableSourceSlice(src: string, start: number, end: number): string {
    const lines = String(src || '').split('\n');
    const s = Math.max(0, Math.min(lines.length, Math.floor(start)));
    const e = Math.max(s, Math.min(lines.length, Math.floor(end)));
    return lines.slice(s, e).join('\n');
}

// GitHub 风格标题锚点 slug：小写化 → 去标点（保留字母/数字/空白/连字符/下划线）→ 空白转连字符。
// 内置文档（docs/tutorial.md）目录里的 [x](#1-搜索排除表-search-ignore) 依赖这套规则，
// markdown-it 默认不给标题生成 id，锚点找不到目标 = 点击没反应。
/**
 * 生成标题锚点 slug（GitHub 风格）。
 * @param {string} text 标题纯文本
 * @returns {string} slug（可含中文）
 */
export function slugifyHeading(text: string): string {
    return String(text || '')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s\-_]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/^-+|-+$/g, '');
}

// 从 heading_open 的 inline 兄弟节点取标题纯文本（忽略 **、` 等 markdown 标记）。
function headingTextOf(tokens: any, idx: any) {
    const inline = tokens[idx + 1];
    if (!inline || inline.type !== 'inline') return '';
    if (Array.isArray(inline.children)) {
        return inline.children
            .filter((t: any) => t.type === 'text' || t.type === 'code_inline')
            .map((t: any) => t.content)
            .join('');
    }
    return inline.content || '';
}

// ---- 渲染结果里的链接语义：href 归类 + 本地相对路径解析 ----
// 渲染器只负责生成 target / id，「点了干什么」在点击侧定：http(s) 走内置浏览器标签页、
// 相对路径按当前文档所在目录解析成本地绝对路径、`#锚点` 留在容器内滚动。
// 放在本模块是因为编辑器预览与阅读模式共用同一套 Markdown 语义，各写一套正则必然漂移。

/** 链接归类：anchor=文内锚点，external=http(s)，mailto=邮件，local=本地路径，unsupported=不处理。 */
export type MarkdownLinkKind = 'anchor' | 'external' | 'mailto' | 'local' | 'unsupported' | 'empty';

export interface MarkdownLinkTarget {
    kind: MarkdownLinkKind;
    /** anchor=锚点 id（已解码）；external / mailto=可打开地址；local=原始引用（未解析）；其余为空 */
    value: string;
}

// Windows 盘符（C:\ / C:/）也符合「scheme:」形状，判定 scheme 前必须先把它挑出去。
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * 归类一个 Markdown 链接 href（纯函数，无副作用）。
 * @param {unknown} href 渲染后 a 元素的 href 属性
 * @returns {MarkdownLinkTarget} 归类结果
 */
export function classifyMarkdownLink(href: unknown): MarkdownLinkTarget {
    const raw = String(href == null ? '' : href).trim();
    if (!raw) return {kind: 'empty', value: ''};
    if (raw.startsWith('#')) {
        let id = raw.slice(1);
        try { id = decodeURIComponent(id); } catch { /* 非法百分号编码：按原文当锚点 id */ }
        return {kind: 'anchor', value: id};
    }
    // 预览资源通道（图片 / 视频的 /__local/<token>/…）不是用户文件，点了也不该开标签。
    if (raw.startsWith('/__local/')) return {kind: 'unsupported', value: raw};
    if (WINDOWS_DRIVE_RE.test(raw)) return {kind: 'local', value: raw};
    const scheme = SCHEME_RE.exec(raw);
    if (scheme) {
        const name = scheme[1].toLowerCase();
        if (name === 'http' || name === 'https') return {kind: 'external', value: raw};
        if (name === 'mailto') return {kind: 'mailto', value: raw};
        if (name === 'file') return {kind: 'local', value: raw};
        // javascript: / data: / 插件自定义协议：交给默认导航只会失败，统一不处理
        return {kind: 'unsupported', value: raw};
    }
    return {kind: 'local', value: raw};
}

// 归一化：'/'-分隔、去空段与 '.'、解析 '..'，保留盘符与 UNC 的 '//' 前缀。
function normalizePosix(path: string): string {
    const unc = path.startsWith('//');
    const hasDrive = /^[a-zA-Z]:(\/|$)/.test(path);
    const out: string[] = [];
    for (const seg of path.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            // 盘符 / UNC 根不允许被 '..' 吃穿，否则会得到 C: 或 '//' 这种半截路径
            if (out.length > 1) out.pop();
            continue;
        }
        out.push(seg);
    }
    const joined = out.join('/');
    if (hasDrive) return joined;
    return (unc ? '//' : '/') + joined;
}

// 回写文档使用的分隔符：Windows 文档路径出来的仍用 '\'，与后端 ReadImageAsDataURL / OpenFile 口径一致。
function restoreSeparator(path: string, docPath: string): string {
    return docPath.includes('\\') ? path.replace(/\//g, '\\') : path;
}

/**
 * 把本地相对引用解析成绝对路径（纯函数）：按文档所在目录拼接，解析 `.` / `..`，
 * 去掉 `?query` 与 `#fragment`，并对 `%20` 这类百分号编码解码。
 * @param {unknown} docPath 引用所在文档的绝对路径（可为空：此时相对引用无法解析）
 * @param {unknown} ref 链接里的本地引用（可含 file: 前缀、百分号编码、#锚点）
 * @returns {string} 绝对路径；无文档路径又给出相对引用时返回空串
 */
export function resolveMarkdownLocalPath(docPath: unknown, ref: unknown): string {
    let raw = String(ref == null ? '' : ref).trim();
    if (!raw) return '';
    raw = raw.replace(/[?#].*$/, '');
    if (/^file:/i.test(raw)) raw = raw.replace(/^file:\/*/i, '');
    try { raw = decodeURIComponent(raw); } catch { /* 非法百分号编码：按原样拼路径 */ }
    const doc = String(docPath == null ? '' : docPath).replace(/\\/g, '/');
    const posix = raw.replace(/\\/g, '/');
    const absolute = /^[a-zA-Z]:\//.test(posix) || posix.startsWith('//');
    if (absolute) return restoreSeparator(normalizePosix(posix), String(docPath == null ? '' : docPath));
    const dir = doc.replace(/\/[^/]*$/, '');
    if (!dir) return '';
    // 前导 '/' 的写法（/docs/a.md）在本地文档语境里按「文档目录下的 docs/a.md」理解：
    // 本地没有 site root 概念，拼到盘符根反而更容易指错文件。
    return restoreSeparator(normalizePosix(dir + '/' + posix.replace(/^\/+/, '')), String(docPath));
}

// 链接元素 / 容器的最小 DOM 面：只用到这三个属性方法与一次查询，
// 单测可以用假节点验证「href 搬成 data-md-href」而不必引入 DOM 环境。
interface LinkLike {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
}
interface LinkRoot {
    querySelectorAll(selector: string): ArrayLike<LinkLike>;
}

/**
 * 把渲染结果里的**本地文件链接**改成「非 URL」形态：`href` 搬到 `data-md-href`，
 * 再删掉 `href`，并补 `role="link"` / `tabindex="0"` 保持可聚焦。
 *
 * 为什么必须动属性而不是只拦点击：WebView2 会拿相对 `href` 去解析页面源，
 * 悬停状态栏、右键「复制链接地址」、中键 / 原生菜单打开看到的都是
 * `http://wails.localhost/docs/...` 这种假 URL（README 头部的原始 HTML
 * `<a href="README.en.md">` 也走这条）。删掉 href 后浏览器不再把它当导航目标，
 * 点击语义由 `data-md-href` 交给宿主按文档目录解析成本地路径。
 * @param {LinkRoot} root 渲染容器（预览 body / 阅读模式片段）
 */
export function neutralizeLocalLinkTargets(root: LinkRoot): void {
    const links = root.querySelectorAll('a[href]');
    for (let i = 0; i < links.length; i++) {
        const a = links[i];
        const href = a.getAttribute('href') || '';
        if (classifyMarkdownLink(href).kind !== 'local') continue;
        a.setAttribute('data-md-href', href);
        a.setAttribute('role', 'link');
        a.setAttribute('tabindex', '0');
        a.removeAttribute('href');
    }
}

/**
 * 创建共享 Markdown 渲染器（阅读模式与主界面 md 预览共用同一实例与 sanitize 规则）。
 * @param {object} [deps] 依赖注入
 * @param {Function} [deps.mdLineNumbers] 返回 boolean，代码块是否带行号（实时读取设置）
 * @param {Function} [deps.mermaidPlaceholder] (code: string) => string，mermaid 围栏占位 HTML（mermaid 归 main.js 管）
 * @returns {{markdownRenderer: MarkdownIt, renderMarkdownHtml: Function, renderMarkdownCodeBlock: Function}}
 *   markdownRenderer 为配置好的 markdown-it 实例；renderMarkdownHtml(text, env) 返回 sanitize 后的 HTML；
 *   renderMarkdownCodeBlock(text, info, env) 渲染单个代码块
 */
export function createMarkdownRenderer(deps?: { mdLineNumbers?: Function; mermaidPlaceholder?: Function }): { markdownRenderer: any; renderMarkdownHtml: Function; renderMarkdownCodeBlock: Function; } {
    const getLineNumbers = deps && typeof deps.mdLineNumbers === 'function'
        ? deps.mdLineNumbers
        : () => false;
    const mermaidPlaceholder = deps && typeof deps.mermaidPlaceholder === 'function'
        ? deps.mermaidPlaceholder
        : null;

    const markdownRenderer = new MarkdownIt({
        // 原始 HTML 的最终开关在下方 html_block / html_inline 两条规则：这里必须为 true，
        // 否则 markdown-it 直接把它当文本、没有「按环境决定」的余地。默认仍整体转义——
        // AI 回复 / 应用消息是不可信内容，维持「HTML 不执行」；只有用户自己打开的文档
        // （env.allowHtml，编辑器预览 / 阅读模式 / 导出）才真正放行，且仍过 DOMPurify。
        html: true,
        linkify: true,
        breaks: false,
    });
    // KaTeX 的 strict 默认 'warn'：数学模式里出现非 ASCII 字符（中文）时**逐字符**打一条
    // console warning。中文 markdown 里 `$` 往往根本不是公式（价格、"$HOME"、两处无关的 $
    // 被规则配成一对），于是控制台被刷屏、真警告被淹没（实测一次渲染几十行）。
    // 只对 unicodeTextInMathMode 降级为 ignore 还不够：散文里的两个 `$` 仍会把一大段中文/符号
    // 当成公式，于是 `\r` 触发 mathVsTextAccents、`—` 触发 unknownSymbol，控制台继续逐字符刷屏
    // （2026-12-05 实机走查：AI 回复里成片 warn）。判据改为「看这段源码像不像公式」——
    // 含 LaTeX 命令（\\cmd）或上下标（^ _）才保留 warn，纯散文一律 ignore。
    const looksLikeMathSource = (source: any) => /\\[a-zA-Z]+|\^|_/.test(String(source == null ? '' : source));
    // @vscode/markdown-it-katex 在 Node ESM 下导出的是命名空间（默认导出包在 .default 里），
    // vite 打包后是函数本体：两种形态都认，测试与运行时才共用同一个渲染器。
    const katexPlugin: any = (markdownItKatex as any).default || markdownItKatex;
    markdownRenderer.use(katexPlugin, {
        throwOnError: false,
        errorColor: '#f75464',
        strict: (errorCode: any, _errorMsg: any, source: any) => {
            if (errorCode === 'unicodeTextInMathMode') return 'ignore';
            return looksLikeMathSource(source) ? 'warn' : 'ignore';
        },
    });
    // validateLink 默认把 C:/ 开头的本地图片/链接路径当未知协议丢掉 src；
    // 放行后危险协议（javascript:/vbscript:/data:）仍由 DOMPurify 的 URI 白名单兜底过滤。
    // 注意必须走 md.set() 写进 options——直接给实例赋 validateLink 属性不生效。
    (markdownRenderer as any).set({validateLink: function () { return true; }});
    // 本地路径的图片 src 可能被 DOMPurify 的 URI 白名单拦掉（如 C:/ 盘符路径），
    // 渲染时同步写一份到 data-ai-src（data-* 属性默认放行且不做 URI 校验），
    // AI 面板/MD 预览的图片解析器优先读它恢复本地图片。
    const defaultImageRule = markdownRenderer.renderer.rules.image;
    markdownRenderer.renderer.rules.image = function (tokens: any, idx: any, options: any, env: any, self: any) {
        const token = tokens[idx];
        const src = token.attrGet('src') || '';
        if (src && !/^(https?:|data:|blob:)/i.test(src)) token.attrSet('data-ai-src', src);
        return defaultImageRule
            ? defaultImageRule(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options);
    };

    // (env as any).aiWidgets 由 AI 面板注入：只有它被显式打开时，svg / html / mermaid / echarts 围栏才渲染成可视化卡片。
    // 主界面 Markdown 预览与阅读模式不传该开关，行为保持不变；info 里写 no-widget 可强制保留源码。
    /**
     * 渲染单个代码块：可视化围栏 → 卡片占位，mermaid → 占位函数，其余走 hljs + 可选行号栏。
     * @param {string} text 代码正文（去掉尾换行）
     * @param {string} info 围栏信息串（语言与 no-widget 等标记）
     * @param {object} [env] aiWidgets 启用可视化卡片，deferCodeHighlight 仅为已挂载观察器的长历史启用
     * @returns {string} HTML 片段
     */
    function renderMarkdownCodeBlock(text: string, info: string, env?: {aiWidgets?: boolean; deferCodeHighlight?: boolean; highlightCache?: ReturnType<typeof createCodeHighlightCache>; src?: string}, token?: any): string {
        const code = String(text || '').replace(/\n$/, '');
        const infoText = String(info || '').trim();
        const widgetInfo = env?.aiWidgets ? widgetKindOf(infoText) : null;
        const mode = widgetInfo && widgetMode(infoText, widgetInfo.lang);
        if (widgetInfo && mode) {
            const closed = mode === 'static' || fenceClosed(token, env?.src);
            return buildWidgetPlaceholder(code, widgetInfo.lang, widgetInfo.kind, {mode, closed, specVersion: mode === 'static' ? 0 : 1});
        }
        if (infoText.toLowerCase() === 'mermaid' && mermaidPlaceholder) {
            return mermaidPlaceholder(code);
        }
        const language = infoText.split(/\s+/)[0];
        // 语言名归一：hljs 未注册的写法（mysql→sql、vue→xml…）先映射到已注册语言，
        // 否则整块走纯文本兜底、没有任何颜色。langClass 仍用原文，信息条显示模型写的语言名。
        const highlightLanguage = resolveHighlightLanguage(language);
        const pending = env?.deferCodeHighlight && highlightLanguage
            ? ' data-ai-highlight="' + markdownRenderer.utils.escapeHtml(highlightLanguage) + '"' : '';
        let highlighted = '';
        if (highlightLanguage && !pending) {
            try {
                const highlight = () => hljs.highlight(code, {language: highlightLanguage, ignoreIllegals: true}).value;
                highlighted = env?.highlightCache ? env.highlightCache(highlightLanguage, code, highlight) : highlight();
            } catch (e) {}
        }
        if (!highlighted) highlighted = markdownRenderer.utils.escapeHtml(code);
        const langClass = language ? ' language-' + language.replace(/[^A-Za-z0-9_+.-]/g, '') : '';
        if (!getLineNumbers()) {
            return '<pre><code class="hljs' + langClass + '"' + pending + '>' + highlighted + '</code></pre>\n';
        }
        const lineCount = Math.max(1, code.split('\n').length);
        const numbers = Array.from({length: lineCount}, (_: any, i: any) => String(i + 1)).join('\n');
        return '<div class="md-code-frame">' +
            '<pre class="md-code-gutter" aria-hidden="true">' + numbers + '</pre>' +
            '<pre class="md-code-pre"><code class="hljs' + langClass + '"' + pending + '>' + highlighted + '</code></pre>' +
            '</div>\n';
    }

    markdownRenderer.renderer.rules.fence = (tokens: any, idx: any, options: any, env: any) =>
        renderMarkdownCodeBlock(tokens[idx].content, tokens[idx].info, env, tokens[idx]);
    markdownRenderer.renderer.rules.code_block = (tokens: any, idx: any, options: any, env: any) =>
        renderMarkdownCodeBlock(tokens[idx].content, '', env);
    // 原始 HTML：env.allowHtml 才渲染（README 的 <div align="center"> / <img> 徽章），
    // 其余上下文一律按原样转义——与 html:false 时的可见结果一致，AI 回复不会突然执行模型给的标签。
    // 块级与行内两条规则都要覆盖：只改一条时另一条仍会把原始标签漏出来。
    const rawHtmlRule = (tokens: any, idx: any, options: any, env: any) => {
        const content = tokens[idx].content;
        if (env && env.allowHtml) return content;
        return markdownRenderer.utils.escapeHtml(content);
    };
    markdownRenderer.renderer.rules.html_block = rawHtmlRule;
    markdownRenderer.renderer.rules.html_inline = rawHtmlRule;
    // 标题生成 GitHub 风格 id，供文内 [x](#slug) 目录锚点跳转（内置教程.md 就靠它）。
    // 用 Map 去重，重复标题追加 -1/-2，避免 id 冲突。
    markdownRenderer.renderer.rules.heading_open = (tokens: any, idx: any, options: any, env: any, self: any) => {
        const slug = slugifyHeading(headingTextOf(tokens, idx));
        if (slug) {
            const seen = (env && env.headingSlugs) || (env && (env.headingSlugs = new Map()));
            const n = seen.get(slug) || 0;
            seen.set(slug, n + 1);
            tokens[idx].attrSet('id', n ? slug + '-' + n : slug);
        }
        return self.renderToken(tokens, idx, options);
    };
    const defaultLinkOpen = markdownRenderer.renderer.rules.link_open ||
        ((tokens: any, idx: any, options: any, env: any, self: any) => self.renderToken(tokens, idx, options));
    markdownRenderer.renderer.rules.link_open = (tokens: any, idx: any, options: any, env: any, self: any) => {
        const token = tokens[idx];
        const href = token.attrGet('href') || '';
        if (href && !href.startsWith('#')) {
            token.attrSet('target', '_blank');
            token.attrSet('rel', 'noopener noreferrer');
        }
        return defaultLinkOpen(tokens, idx, options, env, self);
    };

    // 表格源码回取（env.aiTableCopy，仅 AI 面板打开）：渲染后 DOM 里只剩单元格纯文本，
    // 原始管道语法已不存在。用 table_open 自带的 map（源码行范围）从 env.src 切片，
    // base64 后存进 data-md-table 供点击复制（明文含换行会被 DOMPurify 整丢，见文件头）。
    // 不开开关时走默认 renderToken，输出字节不变——阅读模式 / 预览 / 内置文档不受影响。
    const defaultTableOpen = markdownRenderer.renderer.rules.table_open ||
        ((tokens: any, idx: any, options: any, env: any, self: any) => self.renderToken(tokens, idx, options));
    markdownRenderer.renderer.rules.table_open = (tokens: any, idx: any, options: any, env: any, self: any) => {
        const token = tokens[idx];
        if (env && env.aiTableCopy && token.map && typeof env.src === 'string') {
            const src = tableSourceSlice(env.src, token.map[0], token.map[1]);
            if (src) token.attrSet('data-md-table', encodeMermaidSource(src));
        }
        return defaultTableOpen(tokens, idx, options, env, self);
    };

    function renderMarkdownHtml(text: any, env: any) {
        const renderEnv = env || {};
        // 原文存进 env.src 供 table_open 切片（见上）；调用方在同一次渲染内复用 env 时
        // 会被覆盖为本次原文，不残留上一段内容。
        renderEnv.src = String(text || '');
        const html = markdownRenderer.render(text || '', renderEnv);
        return DOMPurify.sanitize(html, ({
            USE_PROFILES: {html: true, mathMl: true, svg: true},
            ADD_ATTR: ['target', 'rel', 'id'],
            // 放行 Windows 盘符路径（C:/...）供本地图片解析；javascript:/data: 等危险协议仍被默认白名单拦截
            ADD_URI_PROTOCOL: ['c'],
        }) as any);
    }

    return {markdownRenderer, renderMarkdownHtml, renderMarkdownCodeBlock};
}
