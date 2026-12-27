// widget-live.test.ts：活 HTML 卡片的纯逻辑——围栏语法、srcdoc 模板、CSP、高度钳制与消息校验。
// 挂载 / IntersectionObserver / postMessage 归属依赖真实 DOM，由 test/smoke 的浏览器与原生夹具覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {widgetMode} from '../../src/core/render/widget-fence.ts';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';
import {LIVE_HTML_BASE_STYLE, LIVE_HTML_CDN, VISUAL_BUDGET, liveHtmlCsp, liveThemeCss} from '../../src/core/render/visual-spec.ts';
import {
    LIVE_BOOTSTRAP, LIVE_FRAME_ALLOW, LIVE_FRAME_SANDBOX, LIVE_MENU_MIN_INTERVAL_MS, LIVE_OPEN_MIN_INTERVAL_MS,
    PONG_GRACE_MS, PONG_TIMEOUT_MS, bootstrapFor, buildLiveSrcdoc, clampLiveHeight, hasHintRel, isLiveHref,
    liveMenuAllowed, liveMenuPoint, liveOpenAllowed, stripLinkHints,
} from '../../src/core/render/widget-live.ts';

test('围栏语法：html / htm 默认活卡，static 退回静态卡，冲突修饰显示源码', () => {
    for (const [info, lang] of [['html', 'html'], ['htm', 'htm'], ['html interactive', 'html'], ['HTML', 'html'],
        ['html kind=mockup', 'html'], ['html title="demo"', 'html']]) {
        assert.equal(widgetMode(info, lang), 'html', info);
    }
    for (const info of ['html static', 'html static kind=card', 'HTML STATIC']) {
        assert.equal(widgetMode(info, 'html'), 'static', info);
    }
    for (const info of ['html no-widget', 'html static interactive', 'html kind=card kind=chart', 'html interactive interactive']) {
        assert.equal(widgetMode(info, 'html'), null, info);
    }
    // 其它语言的规则不受影响：echarts / model 仍要显式 interactive，static 只对 html 有意义
    assert.equal(widgetMode('echarts', 'echarts'), 'static');
    assert.equal(widgetMode('echarts interactive', 'echarts'), 'echarts');
    assert.equal(widgetMode('echarts interactive static', 'echarts'), null);
    assert.equal(widgetMode('svg', 'svg'), 'static');
});

test('Markdown 占位：html 默认带活卡模式并做闭合校验，static 走静态占位', () => {
    const {markdownRenderer} = createMarkdownRenderer();
    const render = (source: string, aiWidgets = true) => markdownRenderer.render(source, {src: source, aiWidgets});
    const closed = render('```html\n<button onclick="x()">a</button>\n```\n');
    assert.match(closed, /data-widget-lang="html"/);
    assert.match(closed, /data-widget-mode="html"/);
    assert.match(closed, /data-widget-spec="1"/);
    assert.match(closed, /data-widget-closed="1"/);
    // 源码仍然只以实体形式出现在占位里（活卡挂载时才原样进 iframe）
    assert.ok(!closed.includes('<button'));
    assert.match(closed, /&lt;button onclick=&quot;x\(\)&quot;&gt;a&lt;\/button&gt;/);
    // 未闭合：流式期间不能挂（源码还在增长）
    assert.match(render('```html\n<button>a</button>\n'), /data-widget-closed="0"/);
    const fixed = render('```html static\n<details><summary>x</summary></details>\n```\n');
    assert.match(fixed, /data-widget-mode="static"/);
    assert.match(fixed, /data-widget-spec="0"/);
    assert.match(render('```html no-widget\n<b>x</b>\n```\n'), /<pre><code class="hljs language-html">/);
    assert.doesNotMatch(render('```html\n<b>x</b>\n```\n', false), /ai-widget/);
});

test('srcdoc 模板：CSP meta 是文档第一个元素，源码原样在 body，主题与引导脚本在 head', () => {
    const doc = buildLiveSrcdoc('<div class="card">hi</div><script>window.x=1</script>', ':root{--text:#111}');
    assert.ok(doc.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="'), 'CSP 必须先于一切内容');
    const head = doc.slice(0, doc.indexOf('</head>'));
    const body = doc.slice(doc.indexOf('<body>') + 6, doc.lastIndexOf('</body>'));
    assert.equal(body, '<div class="card">hi</div><script>window.x=1</script>', '围栏源码一字不改');
    assert.ok(head.indexOf('Content-Security-Policy') < head.indexOf('<script>'), 'CSP 先于引导脚本');
    assert.ok(head.indexOf('x-dns-prefetch-control') > 0, '关掉 DNS 预取（URL 主机名可夹带数据）');
    assert.ok(head.includes('<style id="cadt-widget-theme">'), '主题样式节点有固定 id，供 theme 消息回灌');
    assert.ok(head.indexOf('<style id="cadt-widget-theme">') < head.indexOf('</style>'), '主题样式闭合在 head 内');
    // 基础样式与主题样式分节点：theme 回灌只改 #cadt-widget-theme，冲不掉 margin:0 / body padding / svg{max-height:none}
    // （2026-12-27 切主题后高度狂闪的根因）；base 排在主题之后，确保 svg{max-height:none} 压过 SHADOW_STYLE 的 200vh。
    assert.ok(head.includes('<style id="cadt-widget-base">' + LIVE_HTML_BASE_STYLE + '</style>'), '基础样式在独立节点且内容完整');
    assert.ok(head.indexOf('id="cadt-widget-base"') > head.indexOf('id="cadt-widget-theme"'), '基础样式排在主题样式之后');
    assert.ok(doc.includes('<style id="cadt-widget-theme">:root{--text:#111}</style>'), '主题节点只装主题样式，不混基础样式');
    assert.ok(LIVE_BOOTSTRAP.includes("getElementById('cadt-widget-theme')") && !LIVE_BOOTSTRAP.includes('cadt-widget-base'),
        '引导脚本的主题回灌只写主题节点、不碰基础节点');
    assert.ok(LIVE_HTML_BASE_STYLE.includes('margin:0') && LIVE_HTML_BASE_STYLE.includes('height:auto') && LIVE_HTML_BASE_STYLE.includes('svg{max-height:none}'),
        '基础样式按文档流排布并去掉 SVG 的 vh 上限');
    assert.equal((doc.match(/<script>/g) || []).length, 1 + 1, '引导脚本 + 源码自己的脚本');
    // 主题样式里的 </style 不能提前闭合元素（文档固定有主题 + 基础两个 </style>）
    const hostile = buildLiveSrcdoc('x', ':root{} </style><script>window.x=1</script>');
    assert.equal((hostile.match(/<\/style>/g) || []).length, 2, '主题样式里的闭合标签被转义');
    assert.ok(!hostile.includes('</style><script>window.x=1</script>'), '敌意样式不能逃出 style 节点执行脚本');
    assert.equal(buildLiveSrcdoc('', '').includes('<body></body>'), true);
});

test('CSP：网络全封、子 frame 全封，只放行 CDN 白名单里的脚本 / 样式 / 图片 / 字体', () => {
    const csp = liveHtmlCsp();
    const directive = (name: string) => csp.split('; ').find(part => part.startsWith(name + ' '))?.slice(name.length + 1) || '';
    assert.equal(directive('default-src'), "'none'");
    assert.equal(directive('connect-src'), "'none'", '页面发不出 fetch / XHR / WebSocket');
    assert.equal(directive('frame-src'), "'none'", '嵌不了子 frame，删 chrome.webview 的防御不会被绕过');
    assert.equal(directive('form-action'), "'none'");
    assert.equal(directive('base-uri'), "'none'");
    assert.equal(directive('object-src'), "'none'");
    assert.ok(directive('script-src').includes("'unsafe-inline'"), '内联脚本可用');
    assert.ok(directive('style-src').includes("'unsafe-inline'"), '内联样式可用');
    const script = ['https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://esm.sh', 'https://unpkg.com'];
    const fonts = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://fonts.bunny.net'];
    for (const origin of script) for (const name of ['script-src', 'style-src', 'img-src', 'font-src', 'media-src']) {
        assert.ok(directive(name).includes(origin), name + ' 缺 ' + origin);
    }
    for (const origin of fonts) for (const name of ['style-src', 'font-src']) {
        assert.ok(directive(name).includes(origin), name + ' 缺 ' + origin);
    }
    for (const name of ['script-src', 'style-src', 'img-src', 'font-src', 'media-src']) {
        // 不整类放行 https:，出现的每个 https 源都必须在白名单里
        for (const token of directive(name).split(' ').filter(token => token.startsWith('https:'))) {
            assert.ok((LIVE_HTML_CDN as readonly string[]).includes(token), name + ' 放行了白名单外的源 ' + token);
        }
        for (const origin of fonts) {
            if (name !== 'style-src' && name !== 'font-src') assert.ok(!directive(name).includes(origin), name + ' 不该放行字体域 ' + origin);
        }
    }
    assert.deepEqual([...LIVE_HTML_CDN], [...script, ...fonts], '提示词报给模型的清单与 CSP 同源');
    assert.ok(!csp.includes('zcode.z.ai') && !csp.includes('"'), 'CSP 文本可直接放进双引号属性');
});

test('iframe 属性：sandbox 只有 allow-scripts，设备类权限全关，引导脚本不含 </script', () => {
    assert.equal(LIVE_FRAME_SANDBOX, 'allow-scripts', '不给 same-origin / popups / forms / modals / 顶层导航');
    for (const feature of ['camera', 'microphone', 'geolocation', 'display-capture', 'payment', 'usb', 'clipboard-read']) {
        assert.ok(LIVE_FRAME_ALLOW.includes(feature + " 'none'"), '缺 ' + feature);
    }
    assert.ok(!/<\/script/i.test(LIVE_BOOTSTRAP), '内联脚本里出现 </script 会被提前截断');
    assert.ok(!/<!--/.test(LIVE_BOOTSTRAP), '<!-- 会让内联脚本进入双重转义状态，后面的 </script> 不再闭合');
    // 引导脚本是字符串拼出来的：拼错时 iframe 里一行都不跑，而冒烟会「静默通过」（2026-12-20 探针踩过）
    assert.doesNotThrow(() => new Function(LIVE_BOOTSTRAP), '引导脚本必须能编译');
    assert.ok(LIVE_BOOTSTRAP.includes("defineProperty(window,'chrome'"), '先于内容删掉 chrome.webview');
    assert.ok(LIVE_BOOTSTRAP.includes("event.preventDefault()"), '链接点击不导航');
    assert.ok(LIVE_BOOTSTRAP.includes("data.cadtWidget==='ping'") && LIVE_BOOTSTRAP.includes("cadtWidget:'pong'"),
        '宿主 load 后握手：只有带引导脚本的文档才回 pong');
    assert.ok(LIVE_BOOTSTRAP.includes("addEventListener('pagehide',function(){post({cadtWidget:'gone'})"),
        '文档离开前报 gone——宿主靠它区分「还在，只是忙」和「换成了别的页面」');
    assert.ok(LIVE_BOOTSTRAP.includes("parent.postMessage.bind(parent)"),
        '发消息的函数先于页面脚本拿到，页面之后改写 window.parent 拦不到');
    assert.ok(LIVE_BOOTSTRAP.includes("if(event.isTrusted&&/^https?:/i.test(link.href))"),
        '只有真实点击的 http(s) 链接才外开；脚本模拟的点击不外开');
    assert.ok(LIVE_BOOTSTRAP.includes("if(!link)return;event.preventDefault();"),
        '所有 a[href] 点击一律拦下——包括页内锚点：在 sandbox 的 srcdoc 文档里 #x 是一次真实导航，会换掉文档（实测）');
    assert.ok(!LIVE_BOOTSTRAP.includes("charAt(0)==='#'"), '页内锚点不能放行');
    // 高度：量 body 的实高；根元素的 scrollHeight 只在真的溢出视口时才算数
    assert.ok(LIVE_BOOTSTRAP.includes("Math.ceil(body.getBoundingClientRect().bottom))"),
        '量内容实高，不是被视口高度托底的根元素 scrollHeight');
    assert.ok(LIVE_BOOTSTRAP.includes("if(root.scrollHeight>root.clientHeight+1)"), '根元素只在真溢出时参与');
    assert.ok(LIVE_BOOTSTRAP.includes("if(height<reported||trust||dr>dv)") && LIVE_BOOTSTRAP.includes("settleLeft"),
        '正常增长即时放行；dr<=dv 的模糊增长走有 settle 额度上限的延迟复测');
    assert.ok(LIVE_BOOTSTRAP.includes("['pointerdown','keydown','input']") && !LIVE_BOOTSTRAP.includes("'wheel'"),
        '滚轮 / 触摸滑动只是滚动，不解锁高度增长');
    assert.ok(LIVE_BOOTSTRAP.includes("if(height===reported){pendingRaw=0;return;}"), '同值不重复上报');
    // 动态插入的资源提示尽快摘掉
    assert.ok(LIVE_BOOTSTRAP.includes("rel.contains(hints[i])") && LIVE_BOOTSTRAP.includes("meta[http-equiv]"),
        'MutationObserver 里摘掉 prerender / preconnect / dns-prefetch 与 http-equiv');
    // 右键：只拦真实事件（合成事件不触发原生菜单），拦下后把卡内坐标报给宿主
    assert.ok(LIVE_BOOTSTRAP.includes("addEventListener('contextmenu',function(event){if(!event.isTrusted)return;event.preventDefault();"),
        '真实的 contextmenu 必须 preventDefault——不拦就是 WebView 的原生 frame 菜单；合成事件不拦也不报');
    assert.ok(LIVE_BOOTSTRAP.includes("post({cadtWidget:'menu',x:event.clientX,y:event.clientY});},true);"),
        '拦下后上报卡内坐标，宿主据此换算落点');
});

test('资源提示判定：rel 是大小写不敏感的令牌列表，只认 CSP 管不到的三种', () => {
    for (const rel of ['prerender', 'PRECONNECT', 'dns-prefetch', 'stylesheet prerender', 'preconnect dns-prefetch', '  Prerender  ']) {
        assert.equal(hasHintRel(rel), true, rel);
    }
    for (const rel of ['', null, undefined, 'stylesheet', 'icon', 'prefetch', 'preload', 'modulepreload', 'prerenderx', 'xprerender', 'pre connect']) {
        assert.equal(hasHintRel(rel), false, String(rel));
    }
    // node 没有 DOMParser：原样返回，不抛错（剥离效果由浏览器冒烟覆盖）
    assert.equal(stripLinkHints('<link rel=prerender href=x><b>a</b>'), '<link rel=prerender href=x><b>a</b>');
});

test('外开链接门控：焦点必须在卡里，且两次之间有最小间隔', () => {
    assert.equal(liveOpenAllowed(true, 1000, -Infinity), true, '第一次');
    assert.equal(liveOpenAllowed(false, 1000, -Infinity), false, '焦点不在卡里（多半是卡内脚本在偷偷调用）');
    assert.equal(liveOpenAllowed(true, 1000 + LIVE_OPEN_MIN_INTERVAL_MS - 1, 1000), false, '点得太快');
    assert.equal(liveOpenAllowed(true, 1000 + LIVE_OPEN_MIN_INTERVAL_MS, 1000), true);
    assert.equal(LIVE_OPEN_MIN_INTERVAL_MS, 1500);
});

test('右键菜单限频：卡内脚本伪造不了用户手势，只能拦刷屏；两次之间不足最小间隔不弹', () => {
    assert.equal(liveMenuAllowed(1000, -Infinity), true, '第一次');
    assert.equal(liveMenuAllowed(1000 + LIVE_MENU_MIN_INTERVAL_MS - 1, 1000), false, '太快');
    assert.equal(liveMenuAllowed(1000 + LIVE_MENU_MIN_INTERVAL_MS, 1000), true);
    assert.ok(LIVE_MENU_MIN_INTERVAL_MS >= 250 && LIVE_MENU_MIN_INTERVAL_MS < LIVE_OPEN_MIN_INTERVAL_MS,
        '右键比外开链接频繁得多：间隔要短于 open 的 1500ms，又不至于让伪造消息刷屏');
});

test('右键落点：卡内坐标换算到宿主视口并钳进卡片矩形；不是有限的数字就不弹', () => {
    const rect = {left: 120, top: 40, width: 600, height: 800};
    // 未缩放时 1:1（WebView 的缩放因子对整页统一生效）
    assert.deepEqual(liveMenuPoint(rect, 600, 33, 44), {x: 153, y: 84});
    // CSS 缩放：实际渲染宽 900、布局宽 600 → ×1.5
    assert.deepEqual(liveMenuPoint({left: 0, top: 0, width: 900, height: 1200}, 600, 100, 200), {x: 150, y: 300});
    // 量不到布局宽（未挂载 / 隐藏）时不除零，按 1:1
    assert.deepEqual(liveMenuPoint(rect, 0, 10, 10), {x: 130, y: 50});
    // 越界钳回卡片矩形：伪造的消息至多让菜单出现在卡片自己身上
    assert.deepEqual(liveMenuPoint(rect, 600, -9999, 99999), {x: 120, y: 840});
    // '3' / '' / null 经 Number() 都能变成数：卡里报来的坐标只认真正的数字
    for (const bad of [NaN, Infinity, -Infinity, undefined, null, '', '3', {}, {valueOf: () => 5}]) {
        assert.equal(liveMenuPoint(rect, 600, bad, 0), null, 'x=' + String(bad));
        assert.equal(liveMenuPoint(rect, 600, 0, bad), null, 'y=' + String(bad));
    }
});

test('握手时限：有 gone 时短，没有 gone 时给足宽限（卡内同步初始化的正常卡片不能被误停）', () => {
    assert.ok(PONG_GRACE_MS > PONG_TIMEOUT_MS, '没有 gone 的宽限必须更长');
    assert.ok(PONG_GRACE_MS >= 2500, '审查实测：加载后 2 秒同步初始化的正常卡片不能被停');
});

test('消息路由：先按 event.source 与各活卡 iframe 此刻的 contentWindow 比对，认不出再按卡片标识；标识档不收 open', () => {
    // 2026-12-20 的冒烟依次抓到三条：
    // - 「代理对象 → 卡片」的登记表在释放时删不掉真正的键（iframe 已不在文档里、contentWindow 是 null），
    //   留下幽灵记录占着额度（实测挂到 11 张就满了）；
    // - 同一个 iframe 的 WindowProxy 对象身份不稳定，frame 换进程后对不上；
    // - 文档正在离开时（pagehide 里发的 gone）和刚开 parse 的头一条 resize，event.source 是 null——
    //   身份路由根本到不了，导航护栏退化成 3 秒超时。
    const source = readFileSync(new URL('../../src/core/render/widget-live.ts', import.meta.url), 'utf8');
    assert.ok(source.includes('card.frame?.contentWindow === source'), '第一档：按当前 contentWindow 比对');
    assert.ok(source.includes("data.cadtWidget === 'open' && bySource"), '标识档不收 open：不能让没焦点的卡借别的卡的焦点');
    assert.ok(source.includes("data.cadtWidget === 'menu' && bySource"),
        '标识档不收 menu：合成事件要派发到 iframe 上，只认对得上 source 的卡（伪造的至多刷屏，见 liveMenuAllowed）');
    assert.ok(source.includes("frame.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true,"),
        '在 iframe 元素上派发合成 contextmenu：沿宿主文档冒泡，各宿主照常出自己的菜单');
    assert.ok(source.includes('liveById.delete(mountId)'), '标识是字符串键，释放时删除');
    assert.ok(!/new Map<MessageEventSource/.test(source), '不留代理对象登记表');
    assert.ok(source.includes('mountedLiveCards() >= VISUAL_BUDGET.liveHtmlCards'), '额度按真正挂着的卡数算');
    // 引导脚本：每条消息带标识；标识占位只能换成本身安全的字符
    assert.ok(LIVE_BOOTSTRAP.includes("var cid='__CID__';") && LIVE_BOOTSTRAP.includes('message.cid=cid;'));
    assert.equal(bootstrapFor('lc-abc123').includes("var cid='lc-abc123';"), true);
    // 每次挂载在标识后加一代序号：上一份文档卸载时晚到的消息据此认不出来，不会把刚重新挂上的卡误停
    assert.equal(bootstrapFor('lc-abc123-7').includes("var cid='lc-abc123-7';"), true);
    assert.ok(source.includes("mountId = cid + '-' + ++generation;") && source.includes('buildLiveSrcdoc(code, card.themeCss(), mountId)'),
        '标识按挂载换代，并真的写进这份 srcdoc');
    assert.throws(() => bootstrapFor("x';alert(1);//"), '标识落在 JS 字符串字面量里，必须校验');
    assert.equal(bootstrapFor('').includes("var cid='none';"), true);
});

test('高度处理：忽略非法值并保最小高度，外部不设最大高度上限', () => {
    assert.equal(clampLiveHeight(NaN), VISUAL_BUDGET.liveHtmlMinHeight);
    assert.equal(clampLiveHeight(Infinity), VISUAL_BUDGET.liveHtmlMinHeight);
    assert.equal(clampLiveHeight(0), VISUAL_BUDGET.liveHtmlMinHeight);
    assert.equal(clampLiveHeight(-5), VISUAL_BUDGET.liveHtmlMinHeight);
    assert.equal(clampLiveHeight(12.6), VISUAL_BUDGET.liveHtmlMinHeight, '不足最小高度按最小值');
    assert.equal(clampLiveHeight(321.4), 321);
    assert.equal(clampLiveHeight(1e9), 1e9, '外部不设最大高度上限，超长卡按内容自然撑开');
    assert.ok(!('liveHtmlMaxHeight' in VISUAL_BUDGET), '预算表不再保留外部最大高度上限');
});

test('滚动卸载保高：活卡 suspend 移除 iframe 时 body 保持上次高度、重挂从上次高度起步，不把整页滚动高度抽掉', () => {
    // 2026-12-27 实测：上方 HTML 活卡（646px）滚出 200px 余量后 iframe 被移除、卡片塌成 44px，
    // 整页 scrollHeight 从 2540 掉到 1938、scrollTop 被钳回 198（页面猛跳，下方两张 SVG 卡高度本身不变）。
    const src = readFileSync(new URL('../../src/core/render/widget-live.ts', import.meta.url), 'utf8');
    assert.ok(src.includes('card.resized(clamped);'), '每次 resize 记录最近实测高度 knownHeight');
    assert.ok(src.includes("body.style.height = knownHeight + 'px';"), 'suspend 移除 iframe 后 body 以 knownHeight 占位');
    assert.ok(src.includes("frame.style.height = knownHeight + 'px';"), '重挂 iframe 初始高度取 knownHeight 而非 80px 最小值');
    assert.ok(src.includes("body.style.height = '';"), 'activate 挂载前清掉占位高度让 body 贴合 iframe');
});

test('链接校验：只有 http(s) 交给系统浏览器（宿主的 openExternal 也只放行这两个）', () => {
    for (const href of ['https://example.com/a?b=1', 'http://example.com', 'HTTPS://EXAMPLE.COM']) {
        assert.equal(isLiveHref(href), true, href);
    }
    for (const href of ['mailto:a@b.c', 'javascript:alert(1)', 'file:///C:/Windows', 'data:text/html,x', 'about:blank',
        'blob:https://x/y', 'ftp://x', '//x', 'https:x', 'http:example.com', '', null, undefined, 42, {}]) {
        assert.equal(isLiveHref(href), false, String(href));
    }
});

test('主题样式：变量按计算值抄成具体色值，:host 改写为 :root，color-scheme 跟应用主题', () => {
    // 无 DOM：只有别名映射与兜底色，不能抛错
    const plain = liveThemeCss(null);
    assert.ok(plain.startsWith(':root{}:root{display:block;'), 'SHADOW_STYLE 的 :host 必须改写成 :root');
    assert.ok(!plain.includes(':host{'), '独立文档里没有 :host');
    assert.ok(plain.includes('--color-accent:var(--accent,#4f8cff)'), '别名映射与静态卡同一份');
    assert.ok(plain.includes('.c-blue'), '预置类同一份');
    const vars: Record<string, string> = {'--text': '#101010', '--r-md': '6px', '--chart-axis': '#333', '--viz-series-2': '#0af'};
    const style = {colorScheme: 'dark', getPropertyValue: (key: string) => vars[key] || ''} as unknown as CSSStyleDeclaration;
    const dark = liveThemeCss(style);
    assert.ok(dark.startsWith(':root{color-scheme:dark;'), '明暗跟应用主题，卡片里 prefers-color-scheme 才对');
    assert.ok(dark.includes('--text:#101010') && dark.includes('--r-md:6px') && dark.includes('--chart-axis:#333') && dark.includes('--viz-series-2:#0af'));
    assert.ok(!dark.includes('--viz-series-1:'), '宿主没定义的变量不乱补，交给 var() 的兜底值');
});

// 在假 DOM 里执行真实引导脚本，模拟宿主「收到 resize 后改 iframe 高度 → iframe 视口变化 → 触发 resize / RO」闭环。
type SimState = {viewport: number; content: number; width: number};

function createBootstrapSim(initialContent: number, contentOf?: (viewport: number) => number) {
    const state: SimState = {viewport: 80, content: initialContent, width: 640};
    const currentContent = () => contentOf ? contentOf(state.viewport) : state.content;
    const posted: Array<{cadtWidget?: string; height?: number}> = [];
    const winListeners: Record<string, Array<(e?: unknown) => void>> = {};
    const docListeners: Record<string, Array<(e?: unknown) => void>> = {};
    const rafQueue: Array<{id: number; cb: () => void}> = [];
    const resizeCbs: Array<() => void> = [];
    const mutationCbs: Array<(records: unknown[]) => void> = [];
    let rafSeq = 0;
    const addTo = (map: Record<string, Array<(e?: unknown) => void>>, type: string, fn: (e?: unknown) => void) => {
        (map[type] ||= []).push(fn);
    };
    const root = {
        get clientWidth() { return state.width; },
        get clientHeight() { return state.viewport; },
        get scrollHeight() { return Math.max(state.viewport, currentContent()); },
    };
    const body = {
        get scrollHeight() { return currentContent(); },
        getBoundingClientRect: () => ({bottom: currentContent()}),
    };
    const documentMock = {
        documentElement: root,
        body,
        fonts: undefined,
        addEventListener: (type: string, fn: (e?: unknown) => void) => addTo(docListeners, type, fn),
        getElementById: () => null,
    };
    class FakeMutationObserver {
        constructor(cb: (records: unknown[]) => void) { mutationCbs.push(cb); }
        observe() {}
        disconnect() {}
    }
    class FakeResizeObserver {
        constructor(cb: () => void) { resizeCbs.push(cb); }
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    new Function('window', 'document', 'parent', 'addEventListener', 'requestAnimationFrame', 'MutationObserver', 'ResizeObserver',
        bootstrapFor('lc-sim'))(
        {}, documentMock, {postMessage: (m: {cadtWidget?: string; height?: number}) => posted.push(m)},
        (type: string, fn: (e?: unknown) => void) => addTo(winListeners, type, fn),
        (cb: () => void) => { rafQueue.push({id: ++rafSeq, cb}); return rafSeq; },
        FakeMutationObserver, FakeResizeObserver,
    );
    const heights = () => posted.filter(m => m.cadtWidget === 'resize').map(m => Math.round(m.height || 0));
    const flush = () => {
        while (rafQueue.length) {
            const batch = rafQueue.splice(0, rafQueue.length);
            for (const item of batch) item.cb();
        }
    };
    // 把卡内累计上报的最后一个高度应用到宿主 iframe，并触发视口 resize 与 RO 回调。
    const applyHost = () => {
        const list = heights();
        if (list.length) {
            state.viewport = list[list.length - 1]!;
            for (const fn of winListeners.resize || []) fn({isTrusted: false});
            for (const cb of resizeCbs) cb();
        }
        flush();
    };
    flush();
    return {state, heights, flush, applyHost, posted,
        notifyResize: () => { for (const cb of resizeCbs) cb(); flush(); },
        fireWin: (type: string, isTrusted = true, props: Record<string, unknown> = {}) => {
            for (const fn of winListeners[type] || []) fn({isTrusted, ...props}); flush();
        }};
}

test('高度自适应：首帧测到中间高后靠内容实高自动收敛到全高，不需要用户滚轮解锁', () => {
    // 复现电路图卡片：首次 rAF 只测到 325px（后续内容才排完，涨到 636px），期间没有任何 DOM / 输入事件。
    const sim = createBootstrapSim(325);
    assert.deepEqual(sim.heights(), [325], '首次上报中间高度');
    sim.applyHost();
    assert.equal(sim.state.viewport, 325, '宿主把 iframe 停在中间高度（旧逻辑此时已锁死）');
    sim.state.content = 636;
    sim.notifyResize();
    assert.equal(sim.heights().at(-1), 636, '视口未再变化、内容自己长高时自动上报全高');
    sim.applyHost();
    assert.equal(sim.state.viewport, 636, 'iframe 撑到全高后内部不再溢出，不需要滚轮触发');
});

test('高度防失控：100vh 卡片耗尽小额 settle 额度后彻底停稳，不滚轮也不会继续涨', () => {
    // 盒高 = 100vh + 36px（8px 上下 margin + 20px body padding，与冒烟夹具一致）
    const sim = createBootstrapSim(116, v => v + 36);
    assert.deepEqual(sim.heights(), [116]);
    // 多轮模拟宿主应用上报高度：settle 额度（2 次）只允许有限收敛，之后任何 applyHost / notifyResize 都不再上报
    for (let i = 0; i < 8; i++) {
        sim.applyHost();
        for (let j = 0; j < 5; j++) sim.notifyResize();
    }
    const final = sim.heights().at(-1)!;
    assert.ok(final > 0 && final < 200, '100vh 在耗尽 settle 额度后停在小高度（远低于 260px 冒烟上限），实测 ' + final);
    const count = sim.heights().length;
    sim.applyHost();
    for (let j = 0; j < 20; j++) sim.notifyResize();
    assert.equal(sim.heights().length, count, '额度用尽后反复 resize / RO / 宿主改视口都不再增长');
});

test('高度自适应：内容在宿主改视口的同时排完长高（dr<=dv 模糊区间）不锁死，无需用户点击即收敛到真高', () => {
    // 诗笺卡实测回归：初始 80px 视口上报 483，宿主改到 483 的同一轮里卡片脚本/字体把内容从 483 撑到 494
    // （dr=11 <= dv=403）。旧逻辑被拒后 lastRaw 已被更新，后续 dr=0,dv=0 永远锁死在 483 冒滚动条，点击才解开。
    const sim = createBootstrapSim(483, v => (v >= 483 ? 494 : 483));
    assert.deepEqual(sim.heights(), [483], '首轮上报 483');
    sim.applyHost(); // 宿主把视口改为 483，内容同时变为 494（差 11px）
    assert.equal(sim.heights().at(-1), 494, '下一帧复测自动补齐真实高度 494，不需要 pointerdown');
    sim.applyHost();
    for (let i = 0; i < 10; i++) sim.notifyResize();
    assert.equal(sim.state.viewport, 494, 'iframe 稳定在真高，内部不再溢出');
    assert.deepEqual(sim.heights(), [483, 494], '收敛后同值不再重复上报');
});

test('滚轮与触摸滑动不解锁高度，真实点击输入仍解锁', () => {
    // k=0.9 的视口相关高度：dr=0.9*dv < dv，首轮上报后进入非 trust 锁定。
    const sim = createBootstrapSim(80 * 0.9 + 40, v => v * 0.9 + 40);
    assert.deepEqual(sim.heights(), [112]);
    sim.applyHost();
    sim.notifyResize(); // 视口变化引起 dv 时同样被 dr<dv 拦下
    const beforeWheel = sim.heights().length;
    sim.fireWin('wheel', true);
    sim.fireWin('touchstart', true);
    assert.equal(sim.heights().length, beforeWheel, '滚轮 / 触摸滑动不触发 mark、不解锁长高');
    // 真实点击仍走 mark() → trust=1
    sim.fireWin('pointerdown', true);
    assert.equal(sim.heights().at(-1), 141, '真实用户点击解锁后按当前内容实高上报');
});

test('右键上报：真实事件拦下并报卡内坐标；合成事件既不拦也不报', () => {
    const sim = createBootstrapSim(120);
    const menus = () => sim.posted.filter(m => m.cadtWidget === 'menu');
    const contextmenu = (isTrusted: boolean) => {
        // 桩会把事件字段抄进新对象再交给监听，所以「拦没拦」记在外面的seen上
        let prevented = false;
        sim.fireWin('contextmenu', isTrusted, {clientX: 37.5, clientY: 82, preventDefault() { prevented = true; }});
        return prevented;
    };
    // 阳性对照先立住：真实右键确实会被拦下并上报（否则下面「合成事件不拦」什么都没验证）
    assert.equal(contextmenu(true), true, '真实 contextmenu 必须 preventDefault（压掉 WebView 原生 frame 菜单）');
    assert.deepEqual(menus(), [{cadtWidget: 'menu', x: 37.5, y: 82, cid: 'lc-sim'}], '上报卡内视口坐标与卡片标识');
    assert.equal(contextmenu(false), false, '卡内脚本派发的合成事件不触发原生菜单，不必拦');
    assert.equal(menus().length, 1, '合成事件不报——宿主只会收到真实右键');
    // 限频在宿主侧：引导脚本每次真实右键都照实上报，不自己吞
    contextmenu(true);
    assert.equal(menus().length, 2);
});
