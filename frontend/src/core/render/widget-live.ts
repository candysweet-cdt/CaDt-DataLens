// widget-live.ts：AI 主回答里的活 HTML 卡片——围栏源码原样放进 sandbox iframe（srcdoc）运行脚本。
// 对齐 ZCode / Codex 的内嵌 HTML：卡片进入视口后自动挂载，直接可输入、可点击、可切换状态。
//
// 安全边界：
// - CSP meta 是文档的第一个元素：connect / frame / form-action / base-uri 全封，脚本样式图片只放行
//   CDN 白名单（visual-spec.liveHtmlCsp）；解析期即固化，后续脚本删不掉也放宽不了；
// - sandbox 只有 allow-scripts：不透明源，拿不到宿主 DOM、存储与窗口；弹窗 / 表单提交 / 顶层导航都被禁。
//   以上两层由本应用的代码设定，不随运行时版本变化，是挡住卡片内脚本的主力。
// - Go 侧 internal/runtimeguard 是版本无关的明确边界：/wails/runtime 只放行应用自身源的主文档，
//   内嵌 frame 的盲调到不了绑定。当前 WebView2 上浏览器自身的本地网络访问检查也会拦，但不受应用控制
//   （旧运行时、其它平台没有），所以不依赖它。
//
// 已知残余（CSP 管不到，不是遗漏，详见 docs/finished-plans/live-html-card.md）：
// - 卡片脚本动态插入 <link rel=preconnect> 这类资源提示时，浏览器可能已经向目标主机建连 / 解析域名；
//   进 iframe 之前会从源码里剥掉（stripLinkHints），之后由引导脚本尽快摘除，但拦不住「那一次」。
// - 导航护栏是绊线不是边界：目标页面只要主动回 pong 就能留在沙箱里（仍是 sandbox，只是不再受 CSP）。
//
// 宿主与卡片之间：卡片 → 宿主 resize / pong / gone / open / menu，宿主 → 卡片 ping / theme。卡片 → 宿主的
// 消息页面脚本都能伪造（同一个 WindowProxy），宿主一律当不可信数据处理：高度钳制、链接只认 http(s)、
// 要求焦点在这张卡里并限频；右键只认 source 对得上的卡、限频且落点钳进卡片矩形。宿主 → 卡片的 theme
// 页面也看得到（本来就是它自己的主题）。
//
// 右键菜单：卡内的 contextmenu 到不了宿主——跨源 frame 的事件不冒泡到父文档，宿主的消息区菜单收不到，
// 露出来的是 WebView 的原生 frame 菜单。引导脚本把它拦下并把卡内坐标报给宿主，宿主换算后在 iframe 元素上
// 派发一次合成的 contextmenu：沿宿主文档正常冒泡，各个宿主照常出自己的菜单，不为卡片单开一条菜单通道。
import {createBlockToolbar, type BlockToolbarAction} from '../ui/public.ts';
import {escapeHtml} from '../escape.ts';
import {newId} from '../id.ts';
import type {DynamicHandle, WidgetOwner} from './widget-dynamic.ts';
import {LIVE_HTML_BASE_STYLE, VISUAL_BUDGET, liveHtmlCsp, liveThemeCss} from './visual-spec.ts';

export type LiveHtmlOptions = {
    owner?: WidgetOwner;
    copyText?: (text: string, label: string) => void;
    saveAs?: (file: {workspace: string; valid: () => boolean; ext: string; content: string}) => Promise<void>;
    openExternal?: (url: string) => void;
    notify?: (text: string, error: boolean) => void;
};

// sandbox 只给 allow-scripts：不给 same-origin（否则沙箱形同虚设）、popups、forms、modals、顶层导航。
export const LIVE_FRAME_SANDBOX = 'allow-scripts';
// 设备类权限全关（对齐 ZCode 内联宿主的 Permissions-Policy 清单）。
export const LIVE_FRAME_ALLOW = "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; " +
    "payment 'none'; usb 'none'; clipboard-read 'none'";
// 我们的文档离开后（收到 gone）等 pong 的时限：正常重载几十毫秒内就回，超过它还没回就认定新文档不是我们的。
export const PONG_TIMEOUT_MS = 1500;
// 还不知道我们的文档是否走了时等 pong 的宽限：正常卡片几十毫秒就回；超过它的只有「加载完之后同步卡住」
// 的正常卡片（被误停，提示「没有响应」）和解析阶段就被导航走、没有 gone 可等的真实导航（见 handshake）。
export const PONG_GRACE_MS = 3000;
// 两次「在系统浏览器打开链接」的最小间隔。
export const LIVE_OPEN_MIN_INTERVAL_MS = 1500;
// 两次右键菜单之间的最小间隔。宿主验证不了卡内的用户手势，这条消息卡内脚本发得出来；
// 拦不住「发」，只拦「刷屏」——伪造的后果至多是在卡片自己身上弹菜单。取值贴近真人连续两次右键的间隔下限，
// 再长会把「关掉菜单立刻在别处再右键」误吞掉。
export const LIVE_MENU_MIN_INTERVAL_MS = 300;

// rel 里 CSP 管不到的三种资源提示。prerender 会让浏览器整页预取任意地址（完整 GET，不限次数、没有提示、
// 不触发导航护栏）；preconnect / dns-prefetch 会向任意主机建连 / 解析域名，主机名可以夹带数据。
// CSP 拦不住它们（实测），只能在源码进 iframe 之前剥掉。<meta http-equiv> 一并剥掉：refresh 就是导航。
const HINT_RELS = ['prerender', 'preconnect', 'dns-prefetch'];

// rel 是空格分隔的令牌列表，大小写不敏感。
export function hasHintRel(rel: unknown): boolean {
    const tokens = String(rel ?? '').toLowerCase().split(/\s+/);
    return tokens.some(token => HINT_RELS.includes(token));
}

// 用真正的 HTML 解析器找出这些元素再移除——正则会被 <link/href=…> 这类写法绕过。只有确实要删东西时才
// 重新序列化，其余原样返回（绝大多数卡片不含 link / meta，不付序列化的代价）。node 环境没有 DOMParser，
// 原样返回，剥离效果由浏览器冒烟覆盖。
export function stripLinkHints(source: string): string {
    const text = String(source ?? '');
    if (!/<(?:link|meta)\b/i.test(text) || typeof DOMParser !== 'function') return text;
    const doc = new DOMParser().parseFromString(text, 'text/html');
    let removed = false;
    for (const link of doc.querySelectorAll('link')) {
        if (hasHintRel(link.getAttribute('rel'))) { link.remove(); removed = true; }
    }
    for (const meta of doc.querySelectorAll('meta[http-equiv]')) { meta.remove(); removed = true; }
    return removed ? doc.documentElement.outerHTML : text;
}

// 引导脚本：放在 <head> 里、先于围栏内容执行。整段不能出现 </script 或 <!--（都会改变内联脚本的解析）。
// - 删 window.chrome：WebView2 给每个 frame 都挂 chrome.webview（Wails 的保留消息通道，拖拽 / 缩放级），
//   属纵深防御；真正的绑定通道是 HTTP，由 Go 侧 runtimeguard 与浏览器自身的检查挡。CSP 的 frame-src 'none'
//   保证嵌套绕不过。
// - 高度：量内容实高（body 的盒与滚动溢出；根元素只有真的溢出视口时才算数——它的 scrollHeight 不会小于
//   视口高度，拿它当主值就只增不减）。上报之后，非「卡里有了变化」（trust=0）时只允许变矮或按真实内容
//   增长放行：内容增量超过视口增量（dr > dv，含视口没动时内容自己长高）说明不是视口尺寸跟随；而 100vh
//   这类视口相对尺寸每轮只跟着视口涨 dv（dr <= dv），没有闸会一路涨个不停。落在模糊区间的增长不立即
//   也不永久锁死，而是下一帧复测后用每次真实变更 2 次的 settle 额度放行真实收敛（防锁死在半高冒滚动条，
//   也防 100vh 无限跟随）。这不是安全边界，只是防失控；宿主外部不再设最大高度上限。
// - 链接：点击 a[href] 一律不导航（含页内锚点，见下），真实点击（isTrusted）的 http(s) 链接报给宿主交给
//   系统浏览器。脚本模拟的点击不外开。
// - 握手：宿主每次 load 后发 ping，这里回 pong；文档离开前（pagehide）报 gone。宿主据此更快、更准地
//   认出「换成了别的页面」。
// - 右键：真实的 contextmenu 一律 preventDefault（不拦就是 WebView 的原生 frame 菜单），并把卡内坐标报给
//   宿主换算成宿主坐标后派发合成事件（见文件头「右键菜单」）。
// - 动态插入的资源提示与 http-equiv： MutationObserver 里尽快摘掉（请求可能已经发出，但预渲染会被取消）。
export const LIVE_BOOTSTRAP = [
    "(function(){'use strict';",
    "try{Object.defineProperty(window,'chrome',{value:undefined,configurable:false,writable:false});}catch(e){}",
    // 发消息的函数先于页面脚本拿到：页面之后改写 window.parent 或 parent.postMessage 都拦不到。
    // 每条消息带上卡片的标识（__CID__，挂载时替换）：浏览器把 event.source 置成 null 时宿主还能认出来。
    "var cid='__CID__';",
    "var send;try{send=parent.postMessage.bind(parent);}catch(e){send=function(){};}",
    "function post(message){try{message.cid=cid;send(message,'*');}catch(e){}}",
    "var pending=0,reported=0,trust=1,lastWidth=-1,lastViewport=-1,lastRaw=-1,pendingRaw=0,pendingView=-1,settleLeft=2;",
    "function measure(){pending=0;var root=document.documentElement,body=document.body;if(!body)return;",
    "var width=root.clientWidth,height=Math.max(body.scrollHeight,Math.ceil(body.getBoundingClientRect().bottom));",
    "if(root.scrollHeight>root.clientHeight+1)height=Math.max(height,root.scrollHeight);",
    "var viewport=root.clientHeight,dv=lastViewport<0?0:viewport-lastViewport,dr=lastRaw<0?0:height-lastRaw;",
    "lastViewport=viewport;lastRaw=height;",
    "if(width!==lastWidth){lastWidth=width;trust=1;settleLeft=2;}",
    "if(height===reported){pendingRaw=0;return;}",
    "if(height<reported||trust||dr>dv){pendingRaw=0;trust=0;reported=height;post({cadtWidget:'resize',height:height});return;}",
    // 模糊增长（height>reported 且 !trust 且 dr<=dv，可能是视口跟随、也可能是字体/脚本晚一拍排完）：
    // 旧逻辑这里直接 return，但上面已经把 lastRaw/lastViewport 更新成新值——下一轮 dr=0、dv=0 永远过不了
    // 闸门，永久锁死在略矮高度、内部冒滚动条，直到用户点一下（2026-12-27 诗笺卡实测差 11px）。
    // 改为约下一帧复测：视口与高度都没再变就动用一次 settle 额度放行真实收敛；settle 额度每次真实内容
    // 变更（mark / MutationObserver）重置为 2，用完即不再排 rAF、不再上报，100vh 最多多走两小步就停死。
    "if(settleLeft<=0)return;",
    "if(height===pendingRaw&&viewport===pendingView){settleLeft--;pendingRaw=0;trust=0;reported=height;post({cadtWidget:'resize',height:height});return;}",
    "pendingRaw=height;pendingView=viewport;schedule();}",
    "function schedule(){if(!pending)pending=requestAnimationFrame(measure);}",
    "function mark(){trust=1;settleLeft=2;schedule();}",
    "var hints=['prerender','preconnect','dns-prefetch'];",
    "function badLink(node){if(!node||node.nodeName!=='LINK')return false;var rel=node.relList;if(!rel)return false;",
    "for(var i=0;i<hints.length;i++)if(rel.contains(hints[i]))return true;return false;}",
    "function sweep(node){if(!node||node.nodeType!==1)return;",
    "if(badLink(node)||node.nodeName==='META'&&node.hasAttribute('http-equiv'))node.remove();",
    "if(!node.querySelector)return;",
    "var links=node.querySelectorAll('link');for(var i=0;i<links.length;i++)if(badLink(links[i]))links[i].remove();",
    "var metas=node.querySelectorAll('meta[http-equiv]');for(var j=0;j<metas.length;j++)metas[j].remove();}",
    // 卡里「有了变化」的来源：真实用户输入（滚轮与触摸滑动只是滚动，不解锁长高）、资源加载、过渡与动画、
    // 字体就绪、DOM 变化、宽度变化。布局中期高度靠下面的 dr > dv 判定与 body 尺寸观察自行收敛到全高。
    "['pointerdown','keydown','input'].forEach(function(name){",
    "addEventListener(name,function(event){if(event.isTrusted)mark();},{capture:true,passive:true});});",
    "['load','loadedmetadata','transitionrun','transitionstart','transitionend','transitioncancel',",
    "'animationstart','animationiteration','animationend','animationcancel']",
    ".forEach(function(name){document.addEventListener(name,mark,true);});",
    "if(document.fonts&&document.fonts.addEventListener)document.fonts.addEventListener('loadingdone',mark);",
    // 一律拦下，包括页内锚点：在 sandbox 的 srcdoc 文档里 href="#x" 不是同文档跳转，而是一次真实导航，
    // 会把这份文档整个换掉（实测）。卡片按内容撑高、没有内部滚动，锚点本来也没有意义。
    "addEventListener('click',function(event){var target=event.target,link=target&&target.closest?target.closest('a[href]'):null;",
    "if(!link)return;event.preventDefault();",
    "if(event.isTrusted&&/^https?:/i.test(link.href))post({cadtWidget:'open',href:link.href});},true);",
    "addEventListener('submit',function(event){event.preventDefault();},true);",
    // 右键一律拦下并报给宿主（见文件头「右键菜单」）；合成事件不触发原生菜单，不必拦。
    "addEventListener('contextmenu',function(event){",
    "if(!event.isTrusted)return;event.preventDefault();",
    "post({cadtWidget:'menu',x:event.clientX,y:event.clientY});},true);",
    "addEventListener('message',function(event){var data=event.data;",
    "if(data&&data.cadtWidget==='ping'){post({cadtWidget:'pong'});return;}",
    "if(!data||data.cadtWidget!=='theme'||typeof data.css!=='string')return;",
    "var style=document.getElementById('cadt-widget-theme');if(style)style.textContent=data.css;mark();});",
    "addEventListener('pagehide',function(){post({cadtWidget:'gone'});});",
    "new MutationObserver(function(records){trust=1;settleLeft=2;",
    "for(var i=0;i<records.length;i++){var added=records[i].addedNodes;for(var j=0;j<added.length;j++)sweep(added[j]);}",
    "schedule();}).observe(document.documentElement,{childList:true,subtree:true,attributes:true});",
    // body 也要观察：溢出内容撑大的是 body，根元素的盒被 iframe 视口钉着时未必触发。
    "var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);",
    "addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);mark();});",
    "addEventListener('load',mark);addEventListener('resize',schedule);schedule();",
    "})();",
].join('');

// 外部不设最大高度上限：卡片按内容文档流自然撑开，这里只过滤非法值并保最小可读高度。
export function clampLiveHeight(height: number): number {
    if (!Number.isFinite(height) || height <= 0) return VISUAL_BUDGET.liveHtmlMinHeight;
    return Math.round(Math.max(VISUAL_BUDGET.liveHtmlMinHeight, height));
}

// 只有 http(s) 能外开：宿主的 openExternal 本来也只放行这两个 scheme（mailto 会闪「不支持的链接」）。
export function isLiveHref(href: unknown): boolean {
    return /^https?:\/\//i.test(String(href ?? ''));
}

// 距上一次不足最小间隔就算「太快」。open 与右键菜单共用：这两种消息卡内脚本都发得出来。
function tooSoon(now: number, lastAt: number, minInterval: number): boolean {
    return now - lastAt < minInterval;
}

// 宿主验证不了卡内的用户手势（open 消息谁都能发）。退而求其次：焦点必须在这张卡里——用户得真的点进来过，
// 跨源 iframe 抢不到宿主焦点——并且限频。
export function liveOpenAllowed(focused: boolean, now: number, lastOpenedAt: number): boolean {
    return focused && !tooSoon(now, lastOpenedAt, LIVE_OPEN_MIN_INTERVAL_MS);
}

// 右键菜单只限频：用户右键时 iframe 未必拿到焦点（各运行时不一），不能像 open 那样要求焦点在卡里。
export function liveMenuAllowed(now: number, lastAt: number): boolean {
    return !tooSoon(now, lastAt, LIVE_MENU_MIN_INTERVAL_MS);
}

// 卡内坐标（iframe 视口的 CSS px）→ 宿主视口坐标，并钳进卡片矩形。宿主对 iframe 没有缩放变换时 1:1
// （WebView 的缩放因子对整个页面统一生效，卡内与宿主的 CSS px 等大）；真有 CSS 缩放时按「实际渲染宽 ÷
// 布局宽」换算。坐标是卡里报来的：只认有限的数字（'3' / '' / null 这类经 Number() 也能变成数），否则不弹。
export function liveMenuPoint(rect: {left: number; top: number; width: number; height: number}, layoutWidth: number,
    x: unknown, y: unknown): {x: number; y: number} | null {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    const scale = layoutWidth > 0 && rect.width > 0 ? rect.width / layoutWidth : 1;
    return {
        x: Math.min(rect.left + rect.width, Math.max(rect.left, rect.left + x * scale)),
        y: Math.min(rect.top + rect.height, Math.max(rect.top, rect.top + y * scale)),
    };
}

// 主题样式进 <style> 前把 </style 转义掉：色值来自计算样式，不能让其中的字符提前闭合元素。
function cssText(css: string): string {
    return String(css ?? '').replace(/<\/style/gi, '<\\/style');
}

// 给这张卡的引导脚本：把标识占位换成本次挂载的标识。标识只允许 base36 与连字符——它落在 JS 字符串字面量里。
export function bootstrapFor(cid: string): string {
    if (!/^[0-9a-z-]*$/i.test(cid)) throw new Error('非法的卡片标识');
    return LIVE_BOOTSTRAP.replace('__CID__', cid || 'none');
}

// srcdoc 模板：CSP meta 必须是文档的第一个元素——策略只约束它之后解析到的内容。
// 围栏按片段处理，源码落在 <body> 里。模型若写了完整的 <html>/<head>/<body>，这些标签出现在 body 位置时
// 被解析器忽略，但它们身上的属性（lang、class、style……）会合并到真实元素上，<head>/<body> 里的内容照常生效。
// 基础样式独立成 #cadt-widget-base 且排在主题节点之后：theme 消息只回灌 #cadt-widget-theme 的 textContent，
// 绝不能把 base 冲掉——2026-12-27 之前两者混在同一个节点里，第一次切主题就把 margin:0 / body padding /
// svg{max-height:none} 抹掉，body 底外边距让测量高度与根 scrollHeight 差 8px，iframe 高度在两个值之间逐帧
// 来回跳（伴随内部滚动条显隐 → clientWidth 变 → trust 重置 → 继续上报），卡片与下方正文一起狂闪。
// base 排在主题之后还能保证 svg{max-height:none} 压过 SHADOW_STYLE 的 svg{max-height:...200vh}；卡片源码
// 自带的 <style> 在 body 里、更靠后，作者自己的规则照常能覆盖 base。
export function buildLiveSrcdoc(source: string, themeCss: string, cid = ''): string {
    return '<!doctype html><html><head>' +
        '<meta http-equiv="Content-Security-Policy" content="' + escapeHtml(liveHtmlCsp()) + '">' +
        '<meta http-equiv="x-dns-prefetch-control" content="off">' +
        '<script>' + bootstrapFor(cid) + '</script>' +
        '<style id="cadt-widget-theme">' + cssText(themeCss) + '</style>' +
        '<style id="cadt-widget-base">' + cssText(LIVE_HTML_BASE_STYLE) + '</style>' +
        '</head><body>' + stripLinkHints(String(source ?? '')) + '</body></html>';
}

type LiveCard = {
    frame: HTMLIFrameElement | null;
    visible: boolean;
    update: () => void;
    themeCss: () => string;
    resized: (height: number) => void;
    openRequested: (href: unknown) => void;
    menuRequested: (x: unknown, y: unknown) => void;
    ponged: () => void;
    departed: () => void;
};
const liveCards = new Set<LiveCard>();
// 卡片标识 → 卡片。source 认不出来时的第二条路由（见 onMessage）。
const liveById = new Map<string, LiveCard>();
let listening = false;

// 按 event.source 找卡片：拿它和每张活卡 iframe 此刻的 contentWindow 比对。不用「代理对象 → 卡片」的
// 登记表：同一个 iframe 的 WindowProxy 对象身份并不稳定，而且释放时 iframe 往往已经不在文档里、
// contentWindow 是 null，登记表会留下收不回的幽灵记录（实测：攒够 12 个这个窗口就再也挂不出活卡）。
// 活卡最多十几张，线性比对没有代价，也没有需要清理的状态。
function cardFor(source: MessageEventSource | null): LiveCard | undefined {
    if (!source) return undefined;
    for (const card of liveCards) if (card.frame?.contentWindow === source) return card;
    return undefined;
}

// 路由分两档。source 对得上的，五类消息都收；只靠标识认出来的，不收 open 与 menu——文档正在离开时（pagehide
// 里发的 gone）以及刚开 parse 的头一条 resize，浏览器投递时会把 event.source 置成 null（实测），身份
// 路由到不了；而 open 牵涉「焦点是不是在这张卡里」，必须确认消息就来自这个 iframe，不能让一张没获得
// 焦点的卡借另一张卡的焦点；menu 要在 iframe 元素上派发事件，同样只认对得上 source 的卡。标识写在各自
// 的 srcdoc 里，卡片脚本本来就能伪造自己的消息，这一档不增加任何新的信任。
function onMessage(event: MessageEvent) {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    const bySource = cardFor(event.source);
    const card = bySource ?? (typeof data.cid === 'string' ? liveById.get(data.cid) : undefined);
    const frame = card?.frame;
    if (!card || !frame) return;
    if (data.cadtWidget === 'resize') {
        const height = Number(data.height);
        if (Number.isFinite(height) && height > 0) {
            const clamped = clampLiveHeight(height);
            frame.style.height = clamped + 'px';
            card.resized(clamped);
        }
    } else if (data.cadtWidget === 'pong') {
        card.ponged();
    } else if (data.cadtWidget === 'gone') {
        card.departed();
    } else if (data.cadtWidget === 'open' && bySource) {
        card.openRequested(data.href);
    } else if (data.cadtWidget === 'menu' && bySource) {
        card.menuRequested(data.x, data.y);
    }
}

// 当前挂着的活卡数，额度按它算。
function mountedLiveCards() {
    let count = 0;
    for (const card of liveCards) if (card.frame) count++;
    return count;
}

// 有卡片卸载后补位：等额度的可见卡在此重试，不必等用户再滚一次。
function pump() {
    for (const card of liveCards) {
        if (mountedLiveCards() >= VISUAL_BUDGET.liveHtmlCards) return;
        if (!card.frame && card.visible) card.update();
    }
}

// mountLiveHtml 把占位升级成活卡，返回与其它动态卡相同的生命周期契约（theme / park / dispose）。
// 调用方保证：非流式、围栏已闭合、归属有效且开关打开；其余情形由 enhanceWidgets 退回静态卡。
export function mountLiveHtml(node: HTMLElement, code: string, opts: LiveHtmlOptions): DynamicHandle {
    const owner = opts.owner;
    const src = node.querySelector<HTMLElement>('.ai-widget-src')!;
    const body = document.createElement('div');
    body.className = 'ai-widget-body ai-widget-live ai-widget-html';
    let disposed = false, parked = false, failed = false, revision = 0;
    const current = () => !disposed && !parked && node.isConnected && (!owner || owner.valid());
    const notify = (message: string) => opts.notify?.(message, true);

    // 最近一次上报的实测高度：滚出视口卸载 iframe 时让 body 按这个高度占位、重挂时也从这个高度起步。
    // 2026-12-27 实测（真实消息：上方 HTML 活卡 646px + 下方两张 SVG 卡）：没有保高时滚过 200px 余量边界，
    // iframe 移除后卡片塌成 44px 空壳，整页 scrollHeight 瞬间少 600px、scrollTop 被浏览器钳回去（页面猛跳），
    // 滚回来重挂又先 80px 再涨到原高再跳一次。保高后滚动卸载/重挂不再改变文档总高度。
    let knownHeight = VISUAL_BUDGET.liveHtmlMinHeight;
    const card: LiveCard = {frame: null, visible: false, update: () => undefined, themeCss: liveThemeCss,
        resized: (height: number) => { knownHeight = height; },
        openRequested: () => undefined, menuRequested: () => undefined, ponged: () => undefined, departed: () => undefined};
    let pongTimer = 0, verified = false, departed = false, openedAt = -Infinity, menuAt = -Infinity;
    // 卡片标识：写进 srcdoc 的引导脚本，消息在 source 认不出来时按它做第二档路由。标识是普通的字符串键，释放时
    // 一定能删掉。
    const cid = newId('lc-', {suffixLength: 12});
    // 每次挂载在标识后面加一代序号。卸载旧 iframe 时，它那份文档在 pagehide 里报的 gone 可能晚于新 iframe 挂上才到：
    // 两代用同一个标识的话，新卡还没回 pong 就会被这条旧消息判成「页面试图打开其它页面」而停掉（冒烟在高负载下
    // 实测命中：新卡跨进程启动慢，pong 落后于旧卡的 gone）。换了标识，上一代的消息就认不出来；同一份文档内
    // 导航走的那次 gone 带的仍是当代标识，导航护栏的语义不变。
    let mountId = cid, generation = 0;

    // 还没有 iframe 时 body 里的占位说明（等额度、页面跑走后被停掉）。
    function placeholder(text: string) {
        const div = document.createElement('div');
        div.className = 'ai-widget-wait';
        div.textContent = text;
        body.style.height = '';
        body.textContent = '';
        body.append(div);
    }

    function suspend() {
        const frame = card.frame;
        if (!frame) return;
        // 卸载前以 iframe 当前实际高度为准（resize 消息可能有一帧在途，没赶上最后一拍）。
        const currentHeight = Math.round(frame.getBoundingClientRect().height);
        if (currentHeight >= VISUAL_BUDGET.liveHtmlMinHeight) knownHeight = currentHeight;
        card.frame = null;
        clearTimeout(pongTimer);
        frame.remove();
        // 同一同步块里改完，浏览器不会画出中间空帧；文档流里这张卡继续占 knownHeight，整页高度不变。
        body.style.height = knownHeight + 'px';
        pump();
    }

    // 文档已经换成别的页面（left），或者一直不响应：外部文档不受 CSP 约束，停掉卡片并回退源码。
    function leaveSandbox(left: boolean) {
        failed = true;
        suspend();
        delete node.dataset.widgetReady;
        node.dataset.widgetStatus = 'fallback';
        node.classList.add('ai-widget-error');
        src.hidden = false;
        placeholder(left ? '页面试图打开其它页面，已停止运行并保留源码' : '卡片没有响应，已停止运行并保留源码');
        notify(left ? '交互卡片试图打开其它页面，已停止运行' : '交互卡片没有响应，已停止运行');
    }

    // 每次 load 之后握手：宿主发 ping，只有带着引导脚本的文档才回 pong。
    // - 已经知道我们的文档走了（departed：收到过 gone，或它一次都没回过 pong 就走了）：新文档正常重载
    //   几十毫秒就回，PONG_TIMEOUT_MS 内不回就停。gone 可能比这次 load 晚到，到了之后如果还没回过 pong
    //   会直接停（见 card.departed）。
    // - 还不知道：可能是我们的文档还在、只是卡内主线程忙；也可能是它在解析阶段（首次渲染之前）就被导航
    //   走了——那种情况浏览器不触发 pagehide（实测），根本没有 gone。所以仍然按超时判定，只是宽限放到
    //   PONG_GRACE_MS：被误停的只有「加载完之后同步卡住超过宽限期」的正常卡片。
    function handshake() {
        const frame = card.frame;
        if (!frame) return;
        // 卡片节点被同步摘出再放回时 contentWindow 会换成新的代理，按当前的重新登记。
        const win = frame.contentWindow;
        if (!win) return;
        verified = false;
        clearTimeout(pongTimer);
        const left = departed;
        pongTimer = window.setTimeout(() => {
            pongTimer = 0;
            if (card.frame && !verified) leaveSandbox(left);
        }, left ? PONG_TIMEOUT_MS : PONG_GRACE_MS);
        win.postMessage({cadtWidget: 'ping'}, '*');
    }
    card.ponged = () => { clearTimeout(pongTimer); pongTimer = 0; verified = true; departed = false; };
    // 我们的文档要走了（或已经走了，消息晚到）。此刻还没回过 pong，就说明现在这趟加载不是我们的文档：
    // 不用等超时，直接停；回过的话就等下一个文档的 load 再说。
    card.departed = () => { departed = true; if (!verified) leaveSandbox(true); };
    card.openRequested = (href) => {
        const frame = card.frame;
        if (!frame || !isLiveHref(href)) return;
        const focused = document.activeElement === frame;
        if (!liveOpenAllowed(focused, performance.now(), openedAt)) {
            // 焦点不在这张卡里：多半是卡内脚本在偷偷调用，不提示（提示会被刷屏）；只是点得太快才提示。
            if (focused) opts.notify?.('操作太快，链接没有打开，请稍后再点', false);
            return;
        }
        openedAt = performance.now();
        opts.openExternal?.(String(href));
    };
    // 合成事件的 target 是 iframe 元素，冒泡路径与「用户直接右键这个 iframe」完全一致。
    card.menuRequested = (x, y) => {
        const frame = card.frame;
        if (!frame) return;
        const now = performance.now();
        if (!liveMenuAllowed(now, menuAt)) return;
        const point = liveMenuPoint(frame.getBoundingClientRect(), frame.offsetWidth, x, y);
        if (!point) return;
        menuAt = now;
        frame.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, composed: true,
            clientX: point.x, clientY: point.y, button: 2, buttons: 2}));
    };

    function activate() {
        if (mountedLiveCards() >= VISUAL_BUDGET.liveHtmlCards) {
            placeholder('同时显示的交互卡片已达上限，滚远或关闭其它卡片后自动显示');
            return;
        }
        body.style.height = '';
        body.textContent = '';
        if (!listening) {
            listening = true;
            window.addEventListener('message', onMessage);
        }
        verified = false; departed = false;
        const frame = document.createElement('iframe');
        frame.className = 'ai-widget-html-frame';
        // sandbox 必须先于 srcdoc 设定，才对首次导航生效。
        frame.setAttribute('sandbox', LIVE_FRAME_SANDBOX);
        frame.setAttribute('allow', LIVE_FRAME_ALLOW);
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.title = '交互卡片';
        frame.style.height = knownHeight + 'px';
        frame.addEventListener('load', handshake);
        liveById.delete(mountId);
        mountId = cid + '-' + ++generation;
        liveById.set(mountId, card);
        frame.srcdoc = buildLiveSrcdoc(code, card.themeCss(), mountId);
        body.append(frame);
        // 同一个同步块里设好 card.frame：卡内脚本最早也要等本轮任务结束才跑，消息不会抢在这之前到。
        card.frame = frame;
    }

    function update() {
        const wanted = card.visible && !failed && current();
        // 首次挂载要求文档可见：后台窗口里的卡片不跑脚本（与其它动态卡的可见性门一致）。
        if (!card.frame) { if (wanted && !document.hidden) activate(); return; }
        // 已挂载的不因窗口切走而卸载：切走再切回就丢交互状态不值当，隐藏页的定时器本来就由浏览器节流。
        if (!wanted) suspend();
    }

    async function save() {
        try {
            if (!owner?.workspace || !opts.saveAs) throw new Error('请先打开工作区');
            const version = revision;
            const valid = () => current() && version === revision;
            if (!valid()) throw new Error('当前工作区或卡片已变化');
            await opts.saveAs({workspace: owner.workspace, valid, ext: 'html', content: code});
        } catch (err) { notify('未保存：' + (err as Error).message); }
    }

    function restart() {
        failed = false;
        suspend();
        node.dataset.widgetReady = '1';
        node.dataset.widgetStatus = 'ready';
        node.classList.remove('ai-widget-error');
        update();
    }

    card.update = update;
    const actions: BlockToolbarAction[] = [
        {icon: 'code', tip: '查看 / 收起源码', className: 'ai-widget-src-btn', onClick: (button: HTMLButtonElement) => {
            const show = !!src && src.hidden;
            src.hidden = !show;
            button.dataset.tip = show ? '收起源码' : '查看 / 收起源码';
            button.setAttribute('aria-label', button.dataset.tip);
            node.classList.toggle('show-src', show);
        }},
        {icon: 'copy', tip: '复制源码', className: 'ai-widget-copy-btn', onClick: () => opts.copyText?.(code, 'HTML')},
        {icon: 'refresh', tip: '重新运行 · 恢复初始状态', className: 'ai-widget-reset-btn', onClick: restart},
    ];
    if (opts.saveAs) actions.push(
        {icon: 'save', tip: '保存到工作区 .cadt/answers/', className: 'ai-widget-save-btn', onClick: () => void save()},
    );
    const toolbar = createBlockToolbar(actions, {className: 'ai-widget-actions'});
    node.prepend(toolbar, body);
    liveCards.add(card);

    const io = new IntersectionObserver(entries => {
        card.visible = !!entries.at(-1)?.isIntersecting;
        update();
    }, {rootMargin: '200px'});
    io.observe(body);
    // 窗口从后台回到前台：可见性变了但相交状态未必变，补一次判定让等着的卡片挂上。
    document.addEventListener('visibilitychange', update);
    node.dataset.widgetReady = '1';
    node.dataset.widgetStatus = 'ready';

    return {
        theme() { card.frame?.contentWindow?.postMessage({cadtWidget: 'theme', css: card.themeCss()}, '*'); },
        park(value) {
            parked = value;
            if (parked) suspend(); else update();
        },
        dispose() {
            if (disposed) return;
            disposed = true; revision++;
            io.disconnect();
            document.removeEventListener('visibilitychange', update);
            liveCards.delete(card);
            liveById.delete(mountId);
            suspend();
        },
    };
}
