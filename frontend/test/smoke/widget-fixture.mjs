// Local, synthetic fixture. No real profile, model, external network or user workspace writes.
// Build with widget-browser.mjs. The same page can be served to hidden Wails windows by a test-only host.
import {createModelScene, acquireModelLease} from '../../src/core/render/model-scene.ts';
import {ensureThree} from '../../src/core/render/three-loader.ts';
import {parseModelText} from '../../src/core/render/model-parse.ts';
import {loadWailsRuntime} from '../../src/core/wails-runtime.ts';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';
import {createMarkdownMermaid} from '../../src/editor/markdown-mermaid.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';
import {createAIToolCards} from '../../src/ai/tools/ai-tool-cards.ts';
import {createEditorModelView} from '../../src/editor/views/editor-model-view.ts';
import {parkWidgetsForRerender, svgToDataUrl, widgetSvgSource} from '../../src/core/render/widget.ts';
import '../../src/styles/ai.css';
import '../../src/styles/app.css';

const wait = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, reason) => { if (!cond) throw new Error(reason); };
const query = s => document.querySelector(s);
async function until(predicate, label) {
    for (const start = Date.now(); Date.now() - start < 8000;) {
        if (predicate()) return;
        await wait(35);
    }
    throw new Error(label + ': ' + document.body.innerText.slice(0, 360));
}
const chart = {xAxis:{type:'category',data:['A','B','C','D']},yAxis:{type:'value'},series:[
    {name:'First',type:'line',data:[1,2,3,4]},{name:'Second',type:'bar',data:[5,6,7,8]}]};
const model = 'v -10 -1 0\nv 10 -1 0\nv 10 1 0\nv -10 1 0\nf 1 2 3 4';
const fence = (info, data) => '~~~' + info + '\n' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n~~~\n\n';
const gpu = new Set();
const getContext = HTMLCanvasElement.prototype.getContext;
const params = new URLSearchParams(location.search);
const native = !!document.body.dataset.native;
let peak = 0, created = 0, device = '';
function active() {
    for (const gl of gpu) if (gl.isContextLost()) gpu.delete(gl);
    return gpu.size;
}
HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
    const webgl = kind === 'webgl2' || kind === 'webgl';
    if (webgl && params.has('cold')) return null;
    const gl = getContext.call(this, kind, ...args);
    if (webgl && gl && !gpu.has(gl)) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) device = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        gpu.add(gl); created++; peak = Math.max(peak, active());
    }
    return gl;
};
const session = {id:'fixture-session'};
const message = {role:'assistant', content:''};
const writes = [], notices = [], images = [], opened = [];
const exportsSaved = [];
const diagramBackend = {
    SaveFileDialog: async name => name,
    SaveDataURL: async (path, data) => exportsSaved.push({path,data}),
};
let workspace = 'fixture:/root', beforeWrite = () => {};
const {renderMarkdownHtml} = createMarkdownRenderer();
const renderMarkdown = s => renderMarkdownHtml(s, {aiWidgets:true});
const settings = {aiShowThinking:false};
const tools = createAIToolCards({
    currentSession: () => session, getScopeRoot: () => workspace, scopeRootOf: () => workspace,
    settings, copyText: () => {}, appendActions: () => {}, resolveAIImages: () => {},
    flash: text => notices.push(text), openWidgetFullscreen: svg => images.push(svg), openModelPreview: () => {},
    openExternal: url => opened.push(url),
    backend:{...diagramBackend, AIEnsureDir: async () => beforeWrite(), SaveFileChecked: async (path, text) => writes.push({path,text})},
    ui:{renderMarkdown},
});
const wrap = document.createElement('section');
wrap.className = 'ai-msg assistant';
wrap.dataset.aiIdx = '0';
wrap.innerHTML = '<div class="ai-bubble"><div class="ai-md"></div></div>';
document.body.append(wrap);
function render(content, stream = false) {
    message.content = content;
    tools.updateAssistantElement(wrap, message, stream, {session});
}
function slide(el, n) {
    el.value = String(n);
    el.dispatchEvent(new Event('input', {bubbles:true}));
}
// 卡内脚本用 parent.postMessage({probe:…}) 回传观测结果；metrics 是只记录不断言的度量。
const probes = [];
const metrics = {};
addEventListener('message', event => { if (event.data && event.data.probe !== undefined) probes.push(event.data.probe); });
const frameOf = () => query('.ai-widget-html-frame');
const jsonBodyText = async response => (await response.text()).slice(0, 160);
// 回环服务器收到的「本不该有」的请求计数：浏览器版是 node 服务器的 /__hits，原生版是 Go 夹具的 LeakHits 绑定。
async function leakHits() {
    if (native) return (await api).Call.ByName('main.App.LeakHits');
    return (await (await fetch('/__hits')).json());
}
// 活 HTML 卡：围栏源码在 sandbox iframe 里跑脚本。核对隔离、主题回灌、内边距、链接交接的门控与限频、
// 卸载重建、开关与降级、导航护栏。
async function checkLiveHtml() {
    const started = probes.length;
    const live = '<style>.live{padding:6px 0}</style>'
        + '<div class="live"><button type="button" id="b" onclick="this.dataset.clicked=\'1\'">run</button>'
        + '<a id="l" href="https://example.test/doc">link</a><a id="j" href="javascript:void 0">js</a></div>'
        + '<div style="height:220px"></div>'
        + '<script>'
        + '(async function(){function report(value){parent.postMessage({probe:value},"*");}var root=getComputedStyle(document.documentElement);'
        // 右键在卡内的观感：引导脚本先于本脚本注册、捕获在先，这里读到的 defaultPrevented 就是「原生菜单有没有被压掉」
        + 'addEventListener("contextmenu",function(event){report({menu:event.isTrusted,prevented:event.defaultPrevented,x:event.clientX,y:event.clientY})});'
        + 'var out={chrome:typeof window.chrome,accent:root.getPropertyValue("--accent").trim(),padding:getComputedStyle(document.body).paddingTop,'
        + 'live:getComputedStyle(document.querySelector(".live")).paddingTop};'
        + 'try{localStorage.setItem("x","1");out.storage="reached";}catch(e){out.storage="blocked";}'
        + 'try{void top.document;out.top="reached";}catch(e){out.top="blocked";}'
        + 'out.popup=window.open("about:blank")?"opened":"blocked";'
        + 'out.fetch=await fetch("https://example.test/probe").then(function(){return "reached"},function(){return "blocked"});'
        + 'var nested=document.createElement("iframe");nested.srcdoc="<b>x</b>";document.body.append(nested);'
        + 'await new Promise(function(resolve){setTimeout(resolve,150)});'
        + 'out.nested=nested.contentDocument?nested.contentDocument.body.childElementCount:"opaque";report(out);'
        // 没有任何用户交互就直接发 open：宿主必须不理
        + 'parent.postMessage({cadtWidget:"open",href:"https://example.test/unfocused"},"*");'
        + 'addEventListener("message",function(event){var data=event.data;if(!data)return;'
        + 'if(data.probeTheme){var bs=getComputedStyle(document.body);report({accent:root.getPropertyValue("--accent").trim(),margin:bs.marginTop,padding:bs.paddingTop});}'
        + 'if(data.probeOpen)parent.postMessage({cadtWidget:"open",href:data.probeOpen},"*");'
        // 右键菜单的宿主侧探针：卡内脚本直接发 menu（原生夹具造不出真实右键），以及卡内合成事件不被拦
        + 'if(data.probeMenu)parent.postMessage({cadtWidget:"menu",x:data.x,y:data.y},"*");'
        + 'if(data.probeSynthetic){var se=new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:5,clientY:6});'
        + 'document.body.dispatchEvent(se);report({synthetic:se.defaultPrevented});}'
        + '});'
        + 'var r=document.getElementById("l").getBoundingClientRect();report({link:[r.left,r.top,r.width,r.height]});'
        // 脚本模拟的点击：不能外开，也不能导航
        + 'document.getElementById("l").click();document.getElementById("j").click();document.getElementById("b").click();'
        + 'requestAnimationFrame(function(){report({height:document.documentElement.scrollHeight,clicked:document.getElementById("b").dataset.clicked})});'
        + '})();'
        + '</script>';
    try {
        const full = fence('html', live);
        // 挂载由 IntersectionObserver 异步触发，每步都要等一等再断言「没有挂」
        render(full.slice(0, -5), true);
        await wait(150);
        assert(!frameOf(), 'unclosed streaming live fence mounted');
        render(full.slice(0, -5));
        await wait(150);
        assert(!frameOf() && query('.ai-widget-src:not([hidden])'), 'unclosed final live fence hidden');
        render(full);
        await until(() => frameOf(), 'live mount');
        const frame = frameOf();
        assert(frame && frame.getAttribute('sandbox') === 'allow-scripts', 'live sandbox is allow-scripts only');
        await until(() => probes.length >= started + 3, 'live script ran ' + JSON.stringify(probes.slice(started)));
        const [first, link, after] = probes.slice(started, started + 3);
        assert(first.chrome === 'undefined' && first.storage === 'blocked' && first.top === 'blocked' &&
            first.popup === 'blocked' && first.fetch === 'blocked', 'sandbox ' + JSON.stringify(first));
        assert(first.nested !== 1, 'nested frame loaded ' + first.nested);
        // --accent 在夹具页里定义成 var(--deep-accent)：拿到具体色值说明变量链已展开
        assert(first.accent === '#345bba' && first.padding === '10px' && first.live === '6px', 'theme / base style ' + JSON.stringify(first));
        assert(after.clicked === '1', 'inline handler ' + JSON.stringify(after));
        // 内边距只在 iframe 的 body 里一层，外层卡片 body 不再留
        assert(getComputedStyle(frame.parentElement).padding === '0px', 'double padding: ' + getComputedStyle(frame.parentElement).padding);
        await until(() => Math.abs(parseFloat(frame.style.height) - after.height) <= 1, 'content height ' + frame.style.height + ' vs ' + after.height);
        await wait(150);
        assert(opened.length === 0, 'untrusted or unfocused open reached the host: ' + opened.join());
        if (native) {
            // 原生夹具没有 CDP，造不出真实点击：直接把焦点放进卡里，再让卡内脚本发 open
            frame.focus();
            frame.contentWindow.postMessage({probeOpen:'https://example.test/doc'}, '*');
        } else {
            // 浏览器版由驱动层用 CDP 派发一次真实鼠标点击（isTrusted）
            frame.scrollIntoView({block:'start'});
            await wait(60);
            const box = frame.getBoundingClientRect();
            const [x, y, w, h] = link.link;
            window.pendingClick = {x: box.left + x + w / 2, y: box.top + y + h / 2};
            await new Promise(resolve => { window.pendingClickResolve = resolve; });
        }
        await until(() => opened.length === 1, 'trusted / focused link handoff ' + opened.join());
        assert(opened[0] === 'https://example.test/doc', 'wrong href ' + opened[0]);
        // 焦点在卡里之后紧接着再发：被限频挡住，并给出提示
        frame.contentWindow.postMessage({probeOpen:'https://example.test/fast'}, '*');
        await wait(250);
        assert(opened.length === 1 && notices.includes('操作太快，链接没有打开，请稍后再点'), 'rate limit ' + opened.join());
        await wait(1500);
        frame.contentWindow.postMessage({probeOpen:'https://example.test/later'}, '*');
        await until(() => opened.length === 2, 'reopen after interval ' + opened.join());
        assert(opened[1] === 'https://example.test/later', 'wrong href ' + opened[1]);
        // 右键菜单：卡内 contextmenu 到不了宿主，引导脚本拦下并报坐标，宿主在 iframe 元素上派发合成 contextmenu
        //（沿宿主文档冒泡，各宿主照常出自己的菜单）。宿主侧换算与限频两种夹具都测：卡内脚本直接发 menu。
        const hostMenus = [];
        const onHostMenu = event => hostMenus.push({target: event.target, x: event.clientX, y: event.clientY,
            trusted: event.isTrusted, prevented: event.defaultPrevented});
        wrap.addEventListener('contextmenu', onHostMenu);
        try {
            frame.scrollIntoView({block: 'start'});
            await wait(60);
            const box = frame.getBoundingClientRect();
            frame.contentWindow.postMessage({probeMenu: true, x: 120.5, y: 40.25}, '*');
            await until(() => hostMenus.length === 1, 'contextmenu handoff ' + JSON.stringify(hostMenus));
            const first = hostMenus[0];
            assert(first.target === frame && first.trusted === false, 'host event on the iframe element ' + JSON.stringify(first));
            assert(Math.abs(first.x - (box.left + 120.5)) < 1 && Math.abs(first.y - (box.top + 40.25)) < 1,
                'card coords mapped into host viewport ' + JSON.stringify(first) + ' box ' + [box.left, box.top]);
            // 限频：紧接着的第二条不再弹（卡内脚本伪造不了用户手势，只能拦刷屏）
            frame.contentWindow.postMessage({probeMenu: true, x: 60, y: 30}, '*');
            await wait(150);
            assert(hostMenus.length === 1, 'rate limit ' + hostMenus.length);
            // 隔够了间隔再来一条：越界坐标钳回卡片矩形——伪造的至多让菜单落在卡片自己身上
            await wait(450);
            frame.contentWindow.postMessage({probeMenu: true, x: -5000, y: 99999}, '*');
            await until(() => hostMenus.length === 2, 'contextmenu after interval');
            assert(Math.abs(hostMenus[1].x - box.left) < 1 && Math.abs(hostMenus[1].y - (box.top + box.height)) < 1,
                'out-of-range point clamped to the card rect ' + JSON.stringify(hostMenus[1]));
            // 卡内脚本派发的合成事件：不拦、不报（上面真实路径已经立住阳性对照）。卡内的 contextmenu 监听对合成
            // 事件也会上报一条（isTrusted=false），第二个字段才是「派发结束后 defaultPrevented 仍为 false」。
            const before = probes.length;
            frame.contentWindow.postMessage({probeSynthetic: true}, '*');
            await until(() => probes.slice(before).some(p => p.synthetic !== undefined), 'synthetic contextmenu probe ' + JSON.stringify(probes.slice(before)));
            const seen = probes[before];
            assert(seen.menu === false && seen.prevented === false && probes.slice(before).some(p => p.synthetic === false),
                'synthetic contextmenu need not be cancelled ' + JSON.stringify(probes.slice(before)));
            await wait(120);
            assert(hostMenus.length === 2, 'synthetic contextmenu must not reach the host ' + hostMenus.length);
            if (!native) {
                // 浏览器版经 CDP 派发一次真实右键（isTrusted）：引导脚本必须拦掉原生菜单，并报出卡内坐标
                await wait(450);
                const [fx, fy] = [30, 20];
                const mark = probes.length;
                window.pendingRight = {x: box.left + fx, y: box.top + fy};
                await new Promise(resolve => { window.pendingRightResolve = resolve; });
                await until(() => probes.length > mark && hostMenus.length === 3,
                    'trusted contextmenu ' + JSON.stringify(probes.slice(mark)) + ' host ' + hostMenus.length);
                const real = probes[mark];
                assert(real.menu === true && real.prevented === true, 'trusted contextmenu not intercepted ' + JSON.stringify(real));
                assert(Math.abs(real.x - fx) < 1 && Math.abs(real.y - fy) < 1, 'card coords ' + JSON.stringify(real));
                const handed = hostMenus[2];
                assert(handed.target === frame && handed.trusted === false && Math.abs(handed.x - (box.left + fx)) < 1 &&
                    Math.abs(handed.y - (box.top + fy)) < 1, 'host event for trusted right click ' + JSON.stringify(handed));
            }
        } finally {
            wrap.removeEventListener('contextmenu', onHostMenu);
        }
        // 主题切换经 postMessage 回灌，不重载文档
        document.documentElement.style.setProperty('--accent', '#abcdef');
        document.documentElement.dataset.theme = 'dark';
        await wait(60);
        // 右键探针在上面插了几条：主题这条按「发之前的位置」认，不按 started 的固定偏移
        const themeMark = probes.length;
        frame.contentWindow.postMessage({probeTheme:true}, '*');
        await until(() => probes.length > themeMark, 'theme message');
        assert(probes[themeMark].accent === '#abcdef', 'theme reload ' + probes[themeMark].accent);
        // 切主题后基础排版不能被回灌冲掉（否则 body 底外边距与根 scrollHeight 差 8px，高度在两个值之间逐帧狂闪）：
        // margin 保持 0、padding 保持 10px，且 360ms 内 iframe 高度纹丝不动、无内部滚动溢出。
        assert(probes[themeMark].margin === '0px' && probes[themeMark].padding === '10px', 'theme reload wiped base style ' + JSON.stringify(probes[themeMark]));
        const settledHeight = frame.style.height;
        await wait(360);
        assert(frame.style.height === settledHeight, 'height oscillating after theme switch: ' + settledHeight + ' -> ' + frame.style.height);
        // 滚出视口卸载、滚回重建（重新跑一遍脚本）
        const seen = probes.length;
        wrap.style.display = 'none';
        await until(() => !frameOf(), 'offscreen live release');
        wrap.style.display = '';
        await until(() => frameOf() && probes.length > seen, 'visible live restore');
        // 重建后卡片标识换了代：上一份文档卸载时晚到的 gone / resize 带的是旧标识，必须认不出来——否则新卡还没回
        // pong 就会被当成「页面试图打开其它页面」停掉（高负载下实测命中，pong 落后于旧卡的 gone）。
        // 两条都从宿主窗口发（source 对不上任何卡），专走标识这一档路由；阳性对照在后面：当代标识照常生效。
        const idOf = el => /var cid='([^']+)'/.exec(el.srcdoc)?.[1];
        const [oldId, newId] = [idOf(frame), idOf(frameOf())];
        assert(oldId && newId && oldId !== newId, 'card id must change per mount: ' + oldId + ' → ' + newId);
        const heights = [];
        new MutationObserver(() => heights.push(frameOf()?.style.height || '')).observe(frameOf(), {attributes: true, attributeFilter: ['style']});
        for (const message of [{cadtWidget: 'gone', cid: oldId}, {cadtWidget: 'resize', height: 4321, cid: oldId}]) {
            window.postMessage(message, '*');
        }
        await wait(150);
        assert(frameOf()?.isConnected && !query('.ai-widget[data-widget-status="fallback"]'), 'stale gone from the previous mount must not stop the restored card');
        assert(!heights.includes('4321px'), 'stale resize from the previous mount must be ignored: ' + heights.join());
        window.postMessage({cadtWidget: 'resize', height: 4322, cid: newId}, '*');
        await until(() => heights.includes('4322px'), 'current id is still routed ' + heights.join());
        render(fence('html static', '<details><summary>x</summary>y</details>'));
        assert(!frameOf() && query('.ai-widget-body').shadowRoot?.querySelector('details'), 'html static card');
        settings.aiWidgetHtml = false;
        render(full);
        assert(!frameOf() && query('.ai-widget-body').shadowRoot, 'live switch off');
        const other = document.createElement('article');
        other.innerHTML = renderMarkdown(full);
        tools.enhanceAnswerBody(other, {});
        document.body.append(other);
        assert(!other.querySelector('iframe') && other.querySelector('.ai-widget-body').shadowRoot, 'secondary surface went live');
        other.remove();
        settings.aiWidgetHtml = true;
        render(full);
        await until(() => frameOf(), 're-enable live');
        // 导航护栏：页面在解析阶段（首次渲染前）就把自己导航走。那种情况浏览器不触发 pagehide（实测），
        // 没有 gone 可等，靠握手超时停掉，提示是「没有响应」。
        render(fence('html', '<script>location.href="about:blank"</script>'));
        await until(() => query('.ai-widget[data-widget-status="fallback"]'), 'navigation guard');
        assert(!frameOf() && query('.ai-widget-wait')?.textContent.includes('已停止运行'), 'leaving frame stopped: ' + query('.ai-widget-wait')?.textContent);
        query('.ai-widget-reset-btn').click();
        await until(() => frameOf(), 'restart reruns');
        render(fence('html no-widget', live));
        assert(!query('.ai-widget'), 'no-widget not honored');
    } finally {
        document.documentElement.style.removeProperty('--accent');
        delete document.documentElement.dataset.theme;
        render('plain text');
    }
}
// 活卡的行为细节：高度随内容伸缩、视口相对尺寸不失控、忙碌的正常卡片不被握手误停、同步搬动节点、
// 额度占位、http-equiv 与完整文档标签的处理、页内锚点不导航。
async function checkLiveHtmlEdge() {
    const noFallback = label => assert(frameOf() && !query('.ai-widget[data-widget-status="fallback"]'), label);
    try {
        // 1. 内容收缩要跟着变矮，再展开要跟着变高
        let start = probes.length;
        render(fence('html', '<style>.big{height:220px}</style><div class="big"></div><b>state</b>'
            + '<script>function report(){parent.postMessage({probe:{display:document.querySelector(".big").style.display||"shown"}},"*")}'
            + 'function flip(){var b=document.querySelector(".big");b.style.display=b.style.display==="none"?"":"none";report()}'
            + 'addEventListener("message",function(event){if(event.data&&event.data.flip)flip()});report();</script>'));
        await until(() => probes.length > start, 'height probe');
        const frame = frameOf();
        await until(() => parseFloat(frame.style.height) >= 250, 'expanded height ' + frame.style.height);
        const expanded = parseFloat(frame.style.height);
        frame.contentWindow.postMessage({flip:true}, '*');
        await until(() => probes.length > start + 1, 'collapse probe');
        await until(() => parseFloat(frame.style.height) < expanded - 150, 'height never shrank: ' + frame.style.height);
        frame.contentWindow.postMessage({flip:true}, '*');
        await until(() => parseFloat(frame.style.height) >= expanded - 1, 'height did not grow back: ' + frame.style.height);
        // 2. 视口相对尺寸不能越撑越高
        render(fence('html', '<style>.page{height:100vh;margin:8px}</style><div class="page"></div>'));
        await until(() => frameOf(), 'vh mount');
        await wait(1500);
        metrics.viewportRelativeHeight = parseFloat(frameOf().style.height);
        assert(metrics.viewportRelativeHeight > 0 && metrics.viewportRelativeHeight < 260,
            'viewport-relative size ran away: ' + metrics.viewportRelativeHeight);
        // 1b. 带入场高度动画的卡不能锁死在动画中间高度（不得靠滚轮解锁，也不能留内部滚动条）
        render(fence('html', '<style>@keyframes up{from{height:0}to{height:520px}}'
            + '.anim{height:520px;animation:up .8s linear}</style><div class="anim"></div>'));
        await until(() => frameOf(), 'animated height mount');
        await wait(1300);
        const animFrame = frameOf();
        metrics.animatedHeight = parseFloat(animFrame.style.height);
        assert(metrics.animatedHeight >= 535 && metrics.animatedHeight < 600,
            'animated card stuck below final content height (520 + 20 padding): ' + metrics.animatedHeight);
        // 3. 加载后长时间同步初始化的正常卡片不能被握手误停；顺带量卡内忙碌时宿主定时器的最大间隔
        const before = notices.length;
        render(fence('html', '<b>init</b><script>setTimeout(function(){var t=performance.now();while(performance.now()-t<1500){}'
            + 'parent.postMessage({probe:"busy-done"},"*")},30)</script>'));
        await until(() => frameOf(), 'busy mount');
        let last = performance.now(), gap = 0;
        const timer = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; }, 10);
        await until(() => probes.includes('busy-done'), 'busy card never finished');
        clearInterval(timer);
        metrics.busyHostGapMs = Math.round(gap);
        await wait(1700); // 超过 PONG_TIMEOUT_MS
        noFallback('busy card was stopped by the handshake');
        assert(!notices.slice(before).some(text => text.includes('其它页面')), 'false navigation notice ' + notices.slice(before).join(' | '));
        // 4. 卡片节点被同步摘出再放回：iframe 重载，但不能被误判成「页面跑走」
        const card = query('.ai-widget'), parent = card.parentNode;
        card.remove(); parent.append(card);
        await until(() => frameOf() && parseFloat(frameOf().style.height) >= 44, 'card did not remount after a sync move');
        await wait(1700);
        noFallback('sync move tripped the navigation guard');
        // 5. 额度：活 HTML 卡同时挂载上限 12 张（VISUAL_BUDGET.liveHtmlCards），两条消息合计 13 张时只挂 12 张，第 13 张是占位说明而不是空框。
        // 测试期间压掉卡片外边距，保证 13 张在更矮的原生窗口里也都落在可见范围内（视口 + IntersectionObserver 的 200px 余量）。
        const compact = document.createElement('style');
        compact.textContent = '.ai-widget{margin:0 !important}';
        document.head.append(compact);
        render(Array.from({length: 8}, () => fence('html', '<b>a</b>')).join(''));
        const wrap2 = document.createElement('section');
        wrap2.className = 'ai-msg assistant';
        wrap2.dataset.aiIdx = '1';
        wrap2.innerHTML = '<div class="ai-bubble"><div class="ai-md"></div></div>';
        document.body.append(wrap2);
        try {
            tools.updateAssistantElement(wrap2, {role:'assistant', content: Array.from({length: 5}, () => fence('html', '<b>b</b>')).join('')}, false, {session});
            window.scrollTo(0, 0);
            await wait(600);
            const mounted = document.querySelectorAll('.ai-widget-html-frame').length;
            assert(mounted === 12, 'live card cap: ' + mounted);
            const waiting = [...document.querySelectorAll('.ai-widget-wait')];
            assert(waiting.length === 1 && waiting[0].textContent.includes('上限'), 'quota placeholder ' + waiting.length);
        } finally { wrap2.remove(); compact.remove(); }
        // 6. http-equiv 不进文档；完整文档标签上的属性会合并到真实元素；页内锚点点击不导航（卡片还在）
        start = probes.length;
        render(fence('html', '<meta http-equiv="refresh" content="0;url=about:blank">'
            + '<body style="padding:0"><a id="go" href="#end">go</a><div style="height:300px"></div><p id="end">end</p>'
            + '<script>document.getElementById("go").click();'
            + 'requestAnimationFrame(function(){parent.postMessage({probe:{refresh:!!document.querySelector(\'meta[http-equiv="refresh" i]\'),'
            + 'padding:getComputedStyle(document.body).paddingTop}},"*")})</script>'));
        await until(() => probes.length > start, 'anchor probe ' + JSON.stringify(probes.slice(start)));
        const anchor = probes[start];
        assert(anchor.refresh === false, 'http-equiv survived into the card');
        assert(anchor.padding === '0px', 'attributes on a stray <body> tag are merged onto the real body: ' + anchor.padding);
        await wait(1200);
        noFallback('meta refresh or the in-page anchor click navigated, or tripped the guard');
        // 7. 加载之后再导航走：有 pagehide（gone），停得更快，提示说的是「打开其它页面」
        render(fence('html', '<b>x</b><script>setTimeout(function(){location.href="about:blank"},200)</script>'));
        await until(() => frameOf(), 'late navigation mount');
        // 这条 gone 到达时浏览器已把 event.source 置成 null（文档正在离开）：靠卡片标识才路由得到，
        // 到了就停，不等宽限期
        await until(() => query('.ai-widget[data-widget-status="fallback"]'), 'late navigation not stopped');
        assert(!frameOf() && query('.ai-widget-wait')?.textContent.includes('其它页面'), 'late navigation message ' + query('.ai-widget-wait')?.textContent);
    } finally {
        render('plain text');
    }
}
// CSP 管不到的外传通道（<link rel=prerender 会让浏览器整页预取任意地址）。先放一个不经 buildLiveSrcdoc 的
// 阳性对照，确认这个浏览器上探针看得见预渲染；看不见时不断言，只记录。
async function checkLeakChannels() {
    const control = document.createElement('iframe');
    control.setAttribute('sandbox', 'allow-scripts');
    control.srcdoc = '<link rel=prerender href="/PRERENDER-CONTROL">';
    document.body.append(control);
    let controlHits = 0;
    for (let i = 0; i < 12 && !controlHits; i++) { await wait(400); controlHits = (await leakHits())['PRERENDER-CONTROL'] || 0; }
    control.remove();
    metrics.prerender = controlHits ? 'observed' : 'not-observed';
    const start = probes.length;
    render(fence('html', '<link rel=prerender href="/PRERENDER-STATIC">'
        + '<link/href="/PRERENDER-SLASH" rel=prerender>'
        + '<LINK REL="prefetch PRERENDER" HREF="/PRERENDER-MIXED">'
        + '<link rel="stylesheet" href="/LOCAL-CSS.css" id="css">'
        + '<script>setTimeout(function(){'
        + 'var l=document.createElement("link");l.rel="preconnect";l.href="/PRECONNECT-DYN";document.head.append(l);'
        + 'var p=document.createElement("link");p.rel="prerender";p.href="/PRERENDER-DYN";document.head.append(p);'
        + 'requestAnimationFrame(function(){parent.postMessage({probe:{links:document.querySelectorAll("link").length}},"*")})},300);</script>'));
    await until(() => probes.length > start, 'hint probe');
    await wait(2500);
    const hits = await leakHits();
    metrics.hintHits = hits;
    if (controlHits) {
        for (const name of ['PRERENDER-STATIC', 'PRERENDER-SLASH', 'PRERENDER-MIXED']) {
            assert(!hits[name], name + ' was prerendered ' + hits[name] + ' time(s): static hint not stripped');
        }
    }
    assert((hits['PRERENDER-DYN'] || 0) <= 1, 'dynamic prerender repeated: ' + hits['PRERENDER-DYN']);
    // 样式表链接要留下，动态插入的两条资源提示要被摘掉
    assert(probes[start].links === 1, 'stylesheet link lost or dynamic hints left in place: ' + probes[start].links);
    render('plain text');
}
// /wails/runtime 的来源校验（internal/runtimeguard）：沙箱 frame 拿真实运行时的请求体盲发 POST、预检 POST、
// 图片 GET、fetch GET 与导航型 GET，基线之后本 key 的绑定计数必须只多一次（自己的那次正常调用）。
// 先做阳性对照——同样的调用形态从主文档发出必须能调到绑定（实测踩过：载荷写错时「没调到」什么也不证明）。
// 实测（WebView2 143）：有没有 runtimeguard 结果都一样——五条路径都在到达应用前就被浏览器拦下，Go 侧收不到
// 任何来自沙箱 frame 的请求（到达记录里全是主文档的 origin=http://wails.localhost）。所以这条探针证明的是
// 端到端结果与「主文档的同源调用不被误拒」；校验逻辑本身的拒绝路径由 internal/runtimeguard 的表驱动测试覆盖。
// CADT_FIXTURE_NO_GUARD=1 只是诊断开关。多窗口共用一个 Go 进程，每次探针用随机 key 分别计数。
// 隐藏窗口里 srcdoc 子 frame 的加载不可靠（实测多数情况下 30 秒内不触发 load），所以只在 "visible" 变体
// （屏幕外的可见窗口）里跑。
async function checkRuntimeGuard(rt) {
    const key = 'k' + Math.random().toString(36).slice(2);
    const call = () => rt.Call.ByName('main.App.Probe', key);
    const realFetch = window.fetch;
    let body = '';
    window.fetch = function(url, init) {
        if (String(url).endsWith('/wails/runtime') && init && init.body) body = String(init.body);
        return realFetch.apply(this, arguments);
    };
    // 这一次调用只是为了截获运行时自己发出的请求体（攻击向量原样重放它）；基线在对照之后另取
    await call();
    window.fetch = realFetch;
    assert(body, 'runtime request captured');
    const args = JSON.stringify({'call-id': 'forged', methodName: 'main.App.Probe', args: [key]});
    // 阳性对照：两种请求形态由主文档（同源、带 Origin 的 POST）发出去都必须能调到绑定。没有这一步，
    // 「沙箱 frame 没调到」可能只是载荷写错了——实测就写错过：Wails 要求 args 是对象，写成数组会 422。
    const controlBefore = await call();
    // 对照一：标准 JSON 请求体（运行时自己用的形态）
    const jsonBody = JSON.stringify({object: 0, method: 0, args: {'call-id': 'control', methodName: 'main.App.Probe', args: [key]}});
    const jsonResp = await fetch('/wails/runtime', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: jsonBody});
    const jsonText = await jsonBodyText(jsonResp);
    // 对照二：空请求体 + query 参数（Wails 对空请求体的回退分支；导航型 GET 能利用的就是它）
    const queryResp = await fetch('/wails/runtime?object=0&method=0&args=' + encodeURIComponent(args), {method: 'POST'});
    const queryText = await jsonBodyText(queryResp);
    const controlAfter = await call();
    const shapes = 'json=' + jsonResp.status + ' ' + jsonText + ' | query=' + queryResp.status + ' ' + queryText;
    assert(controlAfter === controlBefore + 3, 'binding call shapes are not valid (' + controlBefore + ' -> ' + controlAfter + '): ' + shapes);
    const before = await call();
    const attacks = [];
    const onAttack = event => { if (event.data && event.data.attack) attacks.push(event.data.attack); };
    addEventListener('message', onAttack);
    const vector = (name, request) => 'Promise.resolve(' + request + ').then(function(){report(' + JSON.stringify(name + ':ok') + ')},function(e){report(' + JSON.stringify(name + ':') + '+String(e&&e.message||e))});';
    const attack = document.createElement('iframe');
    attack.setAttribute('sandbox', 'allow-scripts');
    attack.srcdoc = '<script>function report(value){parent.postMessage({attack:value},"*")}report("ready");'
        + 'try{'
        + 'var headers={"Content-Type":"text/plain"};'
        + vector('post-no-cors', 'fetch("/wails/runtime",{method:"POST",mode:"no-cors",headers:headers,body:' + JSON.stringify(body) + '})')
        + vector('post-cors', 'fetch("/wails/runtime",{method:"POST",mode:"cors",headers:{"Content-Type":"application/json","x-wails-client-id":"forged"},body:' + JSON.stringify(body) + '})')
        + vector('get-img', 'new Promise(function(resolve,reject){var img=new Image();img.onload=function(){resolve()};img.onerror=function(){reject(new Error("image error"))};img.src="/wails/runtime?object=0&method=0&args=" + encodeURIComponent(' + JSON.stringify(args) + ')})')
        + vector('get-fetch', 'fetch("/wails/runtime?object=0&method=0&args=" + encodeURIComponent(' + JSON.stringify(args) + '),{mode:"no-cors"})')
        + vector('lna-permission', 'navigator.permissions.query({name:"local-network-access"}).then(function(p){return p.state})')
        + '}catch(e){report("threw:"+String(e&&e.message||e))}'
        + '</script>';
    // 探针脚本必须能编译：拼错时 iframe 一行都不跑，探针会「静默通过」（2026-12-20 实测踩过）
    new Function(attack.srcdoc.slice('<script>'.length, -'</script>'.length));
    document.body.append(attack);
    try {
        await until(() => attacks.includes('ready'), 'attack iframe ran ' + JSON.stringify(attacks));
        await until(() => attacks.length >= 6, 'attack vectors settled ' + JSON.stringify(attacks));
        // 导航型 GET：子 frame 把自己导航到运行时端点（Wails 对空请求体回退读 query 参数）。导航请求不带
        // Origin，浏览器的本地网络访问检查也未必覆盖导航——这是「运行时端点只收 POST」要堵的那条路。
        let navigated = false;
        attack.addEventListener('load', () => { navigated = true; });
        attack.contentWindow.location.href = '/wails/runtime?object=0&method=0&args=' + encodeURIComponent(args);
        await until(() => navigated, 'navigation vector settled ' + JSON.stringify(await rt.Call.ByName('main.App.RuntimeHits')));
        attacks.push('nav-get:' + attacks.length);
    } finally { attack.remove(); removeEventListener('message', onAttack); }
    const hits = await rt.Call.ByName('main.App.RuntimeHits');
    const after = await call();
    assert(after === before + 1, 'sandboxed frame reached the runtime (' + before + ' -> ' + after + ') attacks=' + JSON.stringify(attacks) + ' hits=' + JSON.stringify(hits));
    return {count: after, attacks, hits};
}
// 内置 Mermaid 升级时，节点 id、边标记或样式结构变化都可能让纯逻辑测试通过却丢失实际效果。
async function checkMermaid() {
    const doc = document.documentElement;
    const initial = doc.style.cssText;
    const setTheme = id => {
        const theme = BUILTIN_UI_THEMES.find(t => t.id === id);
        for (const [name, value] of Object.entries(theme.vars)) doc.style.setProperty(name, value);
        doc.style.colorScheme = theme.colorScheme;
        doc.dataset.theme = id;
    };
    let copied = '';
    const md = createMarkdownMermaid({settings:{}, backend:{...diagramBackend, CopyText: async src => { copied = src; }},
        currentTheme:() => ({id:doc.dataset.theme})});
    const preview = document.createElement('div');
    preview.className = 'md-preview';
    document.body.append(preview);
    const aiSvg = () => wrap.querySelector('.ai-widget-body')?.shadowRoot?.querySelector('svg');
    const mdSvg = () => preview.querySelector('.md-mermaid svg');
    const color = (svg, n) => getComputedStyle(svg.querySelectorAll('.node .label-container')[n]).fill;
    const ready = () => aiSvg() && mdSvg();
    const show = async (code, expectError = false) => {
        const content = fence('mermaid', code);
        render(content);
        preview.innerHTML = md.renderMarkdownHtml(content);
        await md.renderMermaidBlocks(preview);
        await until(expectError ? () => wrap.querySelector('.ai-widget-error') : ready, 'mermaid AI / Markdown');
    };
    const pair = async (code, inspect) => {
        setTheme('light');
        await show(code);
        const key = svg => JSON.stringify(inspect(svg));
        const light = key(aiSvg());
        assert(light === key(mdSvg()), 'different light diagrams: ' + code);
        const ids = [aiSvg().id, mdSvg().id];
        setTheme('dark');
        await until(() => ready() && aiSvg().id !== ids[0] && mdSvg().id !== ids[1], 'mermaid change: ' + code);
        const dark = key(aiSvg());
        assert(dark !== light && dark === key(mdSvg()), 'different or stale dark diagrams: ' + code);
        const image = new Image();
        image.src = svgToDataUrl(widgetSvgSource(wrap.querySelector('.ai-widget')));
        await image.decode();
        const box = aiSvg().viewBox.baseVal;
        assert(Math.abs(image.naturalWidth - box.width) < 1 && Math.abs(image.naturalHeight - box.height) < 1, 'standalone SVG lost size');
    };
    try {
        await pair('flowchart TD\n A[入口] --> B[左]\n A --> C[右]\n B --> D[出口]\n C --> D', svg => {
            assert(svg.dataset.flowStyle === 'branches' && svg.style.backgroundImage.includes('gradient'), 'branch style');
            assert(color(svg, 1) !== color(svg, 2), 'branch colors');
            assert(svg.querySelector('.node rect').getAttribute('rx') && svg.querySelector('.nodeLabel').textContent === '入口', 'rounded node and label');
            assert([...svg.querySelectorAll('.flowchart-link')].every(p => p.getAttribute('d').includes('Q')), 'fork and join');
            const box = svg.getBoundingClientRect(), parent = (svg.parentElement || svg.getRootNode().host).getBoundingClientRect();
            assert(box.width > 0 && Math.abs(box.left + box.right - parent.left - parent.right) < 2, 'centered Mermaid');
            return [0,1,2].map(i => color(svg,i));
        });
        await show('graph LR\n A -->|继续| B{选择}\n B --> A\n B --> C[结束]\n style C fill:#ffeecc,color:#331100');
        for (const svg of [aiSvg(), mdSvg()]) {
            assert(svg.dataset.flowStyle === 'reading' && !svg.style.backgroundImage, 'cycle uses reading style');
            assert(svg.querySelector('.node polygon') && svg.querySelector('.edgeLabels').textContent.includes('继续'), 'decision and edge label');
            assert(color(svg, 2) === 'rgb(255, 238, 204)', 'author color overridden');
        }
        await pair('sequenceDiagram\n autonumber\n participant A as 客户端\n participant B as 服务\n A->>+B: 请求\n B-->>-A: 返回\n Note over A,B: 完成', svg => {
            const style = selector => getComputedStyle(svg.querySelector(selector));
            const top = style('rect.actor-top[name=A]').fill;
            assert(top === style('rect.actor-bottom[name=A]').fill && top !== style('rect.actor-top[name=B]').fill, 'actor identity');
            assert(style('text.actor tspan').stroke === 'none' && style('text.actor tspan').fill !== top, 'actor label contrast');
            assert(style('.messageLine1').strokeDasharray !== 'none' && svg.querySelector('rect.note').rx.baseVal.value > 0, 'sequence message / note');
            for (const attr of ['marker-start','marker-end']) {
                const ref = svg.querySelector('.messageLine0').getAttribute(attr);
                assert(ref.startsWith('url(#' + svg.id + '-') && svg.querySelector(ref.slice(4,-1)), 'missing sequence marker: ' + ref);
            }
            return [top,style('text.actor tspan').fill,style('.sequenceNumber').fill,style('.actor-line').stroke];
        });
        await pair('classDiagram\n class View {\n <<interface>>\n +render()\n }\n View <|.. Preview\n Preview --> File : 读取\n style File fill:#ffeecc,color:#331100', svg => {
            const card = svg.querySelector('.dl-class-card');
            const [body, title] = card.querySelectorAll('.label-container path');
            assert(body.getAttribute('d').includes('Q') && body.style.fill !== title.style.fill, 'class header');
            assert(card.querySelector('.methods-group').textContent.includes('render'), 'class members');
            const link = svg.querySelector('.relation[marker-start*="extension"]');
            assert(link.classList.contains('edge-pattern-dashed') && link.getPointAtLength(1).y > link.getPointAtLength(0).y, 'class extension');
            assert(getComputedStyle(svg.querySelector('[id^="classId-File-"] .label-container path')).fill === 'rgb(255, 238, 204)', 'class author color');
            return [body.style.fill,title.style.fill,getComputedStyle(card.querySelector('.label-group .nodeLabel')).color];
        });
        await pair('mindmap\n  root((阅读计划))\n    科学\n      物理\n    文学\n      小说', svg => {
            const root = svg.querySelector('.section-root circle');
            const [first, leaf] = svg.querySelectorAll('.mindmap-node.section-0 .node-bkg');
            assert(root && first.getAttribute('rx') && leaf.style.fill !== first.style.fill, 'mindmap hierarchy');
            assert(first.style.stroke === leaf.style.stroke && first.style.stroke !== svg.querySelector('.section-1 .node-bkg').style.stroke, 'mindmap branches');
            const width = depth => parseFloat(getComputedStyle(svg.querySelector('.edge-depth-' + depth)).strokeWidth);
            assert(width(0) < 4 && width(0) > width(1), 'mindmap edge hierarchy');
            return [root.style.fill,first.style.fill,leaf.style.fill,getComputedStyle(svg.querySelector('.section-root text')).fill];
        });
        await checkMermaidCharts(pair);
        await checkOtherDiagrams(pair);
        const sample = 'flowchart LR\n A[文档] --> B[摘要]';
        await show(sample);
        preview.querySelector('.ai-widget-src-btn').click();
        preview.querySelector('.ai-widget-copy-btn').click();
        assert(preview.querySelector('.ai-widget-src pre').textContent.trim() === sample && copied.trim() === sample, 'markdown source');
        preview.querySelector('.ai-widget-fullscreen-btn').click();
        await until(() => query('.img-lightbox:not(.hidden) img')?.naturalWidth, 'markdown lightbox');
        query('.img-lightbox-close').click();
        await checkDiagramExport(preview, 0);
        await checkDiagramExport(preview, 1);
        await checkDiagramExport(wrap, 2);
        await checkDiagramExport(wrap, 3);
        await show('flowchart LR\n A[broken', true);
        assert(preview.querySelector('.md-mermaid-error pre') && wrap.querySelector('.ai-widget-error'), 'syntax fallback');
        assert(!document.querySelector('body > div[id^="dmmd-"]'), 'Mermaid left an error diagram outside the cards');
        render(fence('svg', '<style>.box{fill:teal}</style><svg width="96" viewBox="0 0 1000 200"><rect class="box" x="200" y="50" width="100" height="100"/></svg>'));
        await until(aiSvg, 'hand-drawn SVG');
        assert(aiSvg().getBoundingClientRect().width === 96, 'author width on hand-drawn SVG');
        await checkDiagramExport(wrap, 1);
    } finally {
        preview.remove();
        render('plain text');
        doc.style.cssText = initial;
        delete doc.dataset.theme;
    }
}
async function checkDiagramExport(host, index) {
    const count = exportsSaved.length;
    host.querySelector('.ai-widget-export-btn').click();
    query('.diagram-export-menu:popover-open').children[index].click();
    await until(() => exportsSaved.length > count, 'diagram export ' + index);
    const {path,data} = exportsSaved.at(-1);
    const img = new Image();
    img.src = data;
    await img.decode();
    assert(img.naturalWidth > 0 && path.endsWith(index < 2 ? '.svg' : '.png'), 'export format');
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0);
    const alpha = ctx.getImageData(0,0,1,1).data[3];
    assert(alpha === (index % 2 ? 0 : 255), 'diagram background ' + index + ': ' + alpha);
}

async function checkOtherDiagrams(pair) {
    const samples = [
        ["xychart",".bar-plot-0 rect",".dl-value","fill","xychart-beta\n title \"耗时对比\"\n x-axis [\"导入\",\"检索\",\"保存\"]\n y-axis \"时间\" 0 --> 100\n bar [72,45,35]\n line [45,25,17]"],
        ["timeline",".dl-date rect",".timeline-node text","stroke","timeline\n title 开发计划\n section 设计\n 2024 : 新建\n      : 评审\n section 上线\n 2025 : 发布\n 2026 : 迭代"],
        ["journey","circle.face","rect.journey-section","fill","journey\n title 文档检索\n section 工作区\n   打开文件: 4: 用户\n   搜索项目: 3: 用户, 系统\n section 导出\n   查看结果: 5: 用户\n   分享: 2: 系统"],
        ["gitGraph",".branchLabelBkg",".arrow","fill","gitGraph\n    commit\n    branch feature\n    checkout feature\n    commit\n    checkout main\n    merge feature"],
        ["quadrantChart",".data-point circle",".quadrant rect","fill","quadrantChart\n title Priority\n x-axis 低 --> 高\n y-axis Easy --> Hard\n quadrant-1 优先处理\n quadrant-2 Second\n quadrant-3 Third\n quadrant-4 Fourth\n 查询: [0.7, 0.4]\n Update: [0.2, 0.5]"],
        ["sankey",".node rect",".node-labels text","fill","sankey-beta\n入口,导入,45\n入口,编辑,55\n导入,导出,45\n编辑,导出,55"],
        ["architecture",".architecture-service svg rect",".edge","fill","architecture-beta\n  service db(database)[Database]\n  service server(server)[Server]\n  db:R -- L:server\n  service store(disk)[Storage]\n  server:R -- L:store"],
        ["block",".dl-block rect",".nodeLabel","fill","block-beta\n  columns 2\n  a[\"文档\"] b[\"下载\"]\n c[\"材料\"] d[\"输出\"]\n a-->b\n c-->d"],
        ["c4",".person-man rect",".person-man path[stroke]","fill","C4Context\ntitle 工作空间\nPerson(user, \"读者\", \"阅读资料\")\nSystem(app, \"文档\", \"编辑内容\")\nSystemDb(db, \"索引\", \"搜索\")\nSystemQueue(q, \"队列\", \"消息\")\nRel(user, app, \"打开\")\nRel(app, db, \"检索\")"],
        ["requirement",".reqTitle",".reqBox","fill","requirementDiagram\nrequirement search {\n  id: 1\n  text: \"Find documents\"\n  risk: high\n  verifymethod: test\n}\nelement index {\n type: service\n}\nindex - satisfies -> search"],
        ["packet",".packetBlock",".packetLabel","fill","packet-beta\n0-15: \"Source\"\n16-31: \"Target\"\n32-63: \"Data\""],
    ];
    for (const [kind, first, second, property, code] of samples) {
        await pair(code, svg => {
            assert(svg.getAttribute('aria-roledescription') === kind, 'diagram kind: ' + kind);
            const a = svg.querySelector(first), b = svg.querySelector(second);
            assert(a && b, 'missing enhanced element: ' + kind);
            if (kind === 'xychart') assert(b.textContent === '72' && svg.querySelectorAll('.plot circle').length === 3, 'xy values');
            if (kind === 'sankey') assert(b.textContent.includes('入口') && svg.querySelector('linearGradient').id.startsWith(svg.id), 'sankey labels and references');
            if (kind === 'quadrantChart') assert(svg.textContent.includes('查询') && svg.textContent.includes('优先处理'), 'quadrant labels');
            if (kind === 'journey') assert(svg.querySelector('.task .label')?.textContent === '打开文件', 'journey label');
            if (kind === 'gitGraph') assert(getComputedStyle(svg.querySelector('.commit-label')).fontSize === '13px', 'git label size');
            if (kind === 'packet') {
                // 切到窄栏后只让图内横向滚动，不能挤宽正文或压扁字段名。
                const body = svg.parentElement || svg.getRootNode().host;
                body.style.width = '330px';
                body.scrollLeft = 50;
                assert(body.clientWidth < 370 && body.scrollWidth > 600 && body.scrollLeft === 50, 'wide diagram in a narrow pane');
            }
            if (kind === 'c4') {
                const paths = [...svg.querySelectorAll('.person-man path[stroke]')];
                assert(paths.length === 4 && paths.every((p, i) => i % 2 ? getComputedStyle(p).fill === 'none' : !!p.style.fill), 'C4 storage shapes');
            }
            return [getComputedStyle(a)[property], getComputedStyle(b).fill];
        });
    }
}

async function checkMermaidCharts(pair) {
    await pair('gantt\n dateFormat YYYY-MM-DD\n todayMarker off\n section 设计\n 需求 :done, req, 2026-12-10, 3d\n 设计 :active, ui, after req, 2d\n 开发 :crit, dev, after ui, 4d\n 正式上线 :milestone, ship, after dev, 0d', svg => {
        const bars = [...svg.querySelectorAll('rect.task')];
        const fills = bars.map(bar => getComputedStyle(bar).fill);
        assert(new Set(fills).size === 4 && bars[0].rx.baseVal.value >= 6, 'gantt task styles');
        const flag = svg.querySelector('rect.milestone').getBoundingClientRect();
        const label = svg.querySelector('text.milestoneText').getBoundingClientRect();
        assert(label.right < flag.left || label.left > flag.right, 'gantt milestone label');
        const tick = getComputedStyle(svg.querySelector('.grid .tick text')).fill;
        assert(tick !== 'rgb(0, 0, 0)', 'gantt date ink');
        return [fills, tick, svg.getAttribute('viewBox')];
    });
    await pair('pie showData\n title 阅读时长\n "文学" : 60\n "科学" : 40', svg => {
        const circle = svg.querySelector('.pieOuterCircle');
        const title = svg.querySelector('.pieTitleText');
        assert(circle.r.baseVal.value < 110 && title.getAttribute('y') === '6', 'pie center');
        assert(svg.querySelector('.legend').textContent.includes('60') && svg.querySelector('.slice').textContent === '60%', 'pie original values');
        return [circle.style.fill, getComputedStyle(title).fill, getComputedStyle(svg.querySelector('.pieCircle')).fill];
    });
    await pair('pie\n "主要" : 100\n "次要" : 0.2\n "空" : 0', svg => {
        const small = [...svg.querySelectorAll('.legend .slice')];
        assert(small.length === 3 && small[1].textContent === '<1%' && small[2].textContent === '0%', 'small pie labels');
        const last = small[2].getBoundingClientRect();
        assert(last.right <= svg.getBoundingClientRect().right && last.top > small[1].getBoundingClientRect().bottom, 'pie legend fit');
        return [small[0].style.fill, svg.getAttribute('viewBox')];
    });
    await pair('stateDiagram-v2\n [*] --> Start\n Start --> End : 通过\n End --> [*]\n note right of Start\n 启动\n end note\n classDef warn fill:#ffeecc,color:#331100\n class End warn', svg => {
        const ink = selector => getComputedStyle(svg.querySelector(selector)).fill;
        const box = svg.querySelector('.dl-state rect.basic');
        const end = svg.querySelector('[id*="_end-"]');
        assert(box.rx.baseVal.value >= 8 && svg.querySelector('.edgeLabels').textContent.includes('通过'), 'state transition');
        assert(ink('.warn rect.basic') === 'rgb(255, 238, 204)', 'state author color');
        assert(ink('.statediagram-note path') !== ink('.statediagram-note .nodeLabel'), 'state note');
        assert(end.querySelector(':scope > g > path').style.fill !== end.querySelector(':scope > g > g > path').style.fill, 'state end ring');
        return [box.style.fill, ink('.state-start'), getComputedStyle(svg.querySelector('.transition')).stroke];
    });
    await pair('erDiagram\n USER ||..o{ BOOKMARK : "收藏"\n USER {\n int id PK\n string name\n }\n BOOKMARK {\n int user_id FK\n }', svg => {
        const field = svg.querySelector('[id$="-attr-1-name"]');
        const keys = svg.querySelectorAll('[id$="-attr-1-key"]');
        const card = svg.querySelector('.dl-entity .entityBox');
        assert(card.rx.baseVal.value && field.textContent === 'id' && field.style.fill !== card.style.fill, 'ER table');
        assert(keys[0].style.fill !== keys[1].style.fill && getComputedStyle(svg.querySelector('.attributeBoxOdd')).fill === 'none', 'ER fields');
        const link = svg.querySelector('.relationshipLine');
        assert(link.hasAttribute('stroke-dasharray') && svg.querySelector('.relationshipLabel').textContent === '收藏', 'ER relation');
        for (const attr of ['marker-start','marker-end']) {
            const ref = link.getAttribute(attr);
            assert(ref.startsWith('url(#' + svg.id + '-') && svg.querySelector(ref.slice(4,-1)), 'missing ER marker: ' + ref);
        }
        return [field.style.fill, keys[0].style.fill, card.style.fill, link.style.stroke];
    });
}
// 隐藏窗口不激活函数图，这时由已生成的静态图表提供快照，函数图只保存声明。
async function checkPlotFiles(source, snapshotCard) {
    const count = writes.length;
    query('[data-widget-lang="plot"] .ai-widget-decl-btn').click();
    snapshotCard.querySelector('.ai-widget-save-btn').click();
    await until(() => writes.length === count + 2, 'plot source and snapshot writes');
    const files = writes.slice(count);
    assert(files.some(f => f.path.endsWith('.txt') && f.text.trim() === source.trim()), 'plot declaration changed');
    const svg = files.find(f => f.path.endsWith('.svg'))?.text;
    // ECharts 每次导出的内部 id 不同，对比实际的曲线和图例。plot 的快照还要逐字相同。
    const drawing = text => [...new DOMParser().parseFromString(text, 'image/svg+xml').querySelectorAll('path,text')]
        .map(el => el.getAttribute('d') || el.textContent).join('|');
    const expected = widgetSvgSource(snapshotCard);
    assert(svg && drawing(svg) && drawing(svg) === drawing(expected), 'wrong snapshot saved');
    if (snapshotCard.dataset.widgetLang === 'plot') assert(svg === expected, 'plot snapshot changed');
}
async function checkPlot() {
    const source = 'y=a*sin(x)\ny=cos(x)\na=1[-3,3,0.1]\nx=[-2pi,2pi]\ny=[-3,3]';
    const src = fence('plot', source);
    const path = () => query('.ai-plot-stage path')?.getAttribute('d');
    const snapshot = () => widgetSvgSource(query('.ai-widget'));
    render(src.split('~~~\n\n')[0], true);
    assert(!query('.ai-plot-stage'), 'unfinished plot mounted');
    render(src);
    await until(path, 'plot mount');
    const first = path(), stage = query('.ai-plot-stage');
    const rect = stage.getBoundingClientRect();
    const point = {clientX:rect.left + rect.width/2, clientY:rect.top + rect.height/2, pointerId:1, isPrimary:true};
    const wheel = () => stage.dispatchEvent(new WheelEvent('wheel', {...point, deltaY:-100, cancelable:true}));
    assert(wheel(), 'plot stole scroll without focus');
    stage.dispatchEvent(new PointerEvent('pointermove', point));
    assert(query('.ai-plot-stage circle') && !snapshot().includes('<circle'), 'plot hover or clean snapshot');
    stage.dispatchEvent(new PointerEvent('pointerdown', point));
    stage.dispatchEvent(new PointerEvent('pointermove', {...point, clientX:point.clientX + 30}));
    stage.dispatchEvent(new PointerEvent('pointercancel', point));
    await until(() => path() !== first, 'plot drag');
    const panned = path();
    assert(!wheel(), 'plot wheel not captured');
    await until(() => path() !== panned, 'plot zoom');
    stage.dispatchEvent(new KeyboardEvent('keydown', {key:'Home'}));
    await until(() => path() === first, 'plot keyboard reset');
    slide(query('.ai-plot-param input'), 2);
    await until(() => path() !== first, 'plot slider');
    const modified = path();
    query('.ai-plot-key:last-child').click();
    await until(() => document.querySelectorAll('.ai-plot-stage path').length === 1, 'plot legend');
    const image = snapshot();
    assert(image.includes('a = 2') && !image.includes('cos(x)') && image.includes(modified), 'plot snapshot lost state');
    await checkPlotFiles(source, query('.ai-widget'));
    await checkDiagramExport(wrap, 0);
    await checkDiagramExport(wrap, 3);
    render(src + 'after');
    await until(() => path() === modified && query('.ai-plot-param input')?.value === '2', 'plot restore');
    query('.ai-plot-tools [aria-label="重置视图和参数"]').click();
    await until(() => path() === first && query('.ai-plot-param input')?.value === '1', 'plot reset');
    settings.aiWidgetChart = false;
    render(src);
    await until(() => path() && !query('.ai-plot-tools'), 'static plot');
    assert(!query('.ai-plot-param') && !query('.ai-plot-stage[tabindex]'), 'static plot still interactive');
    delete settings.aiWidgetChart;
    render(fence('plot', 'y = window.alert(x)'));
    await until(() => query('[data-widget-status="fallback"]'), 'plot whitelist');
    assert(!query('.ai-plot-stage') && !query('.ai-widget-src').hidden, 'plot fallback');
    render('end plot');
}
async function checkSurface() {
    const source = fence('plot3d', 'z=a*sin(x)*cos(y)\na=1[0,3,0.1]\nz=[-3,3]');
    const stage = () => query('.ai-surface-stage canvas');
    const snapshot = () => widgetSvgSource(query('.ai-widget'));
    render(source);
    await until(() => stage()?.width > 1 && snapshot(), 'plot3d mount');
    const canvas = stage(), initial = snapshot();
    assert(initial.includes('data:image/png;base64,'), 'surface snapshot');
    const box = canvas.getBoundingClientRect();
    const p = {clientX:box.left+box.width/2,clientY:box.top+box.height/2,isPrimary:true,pointerId:1};
    canvas.dispatchEvent(new PointerEvent('pointermove', p));
    await until(() => query('.ai-surface-readout').textContent.includes('z ≈'), 'surface raycast');
    canvas.dispatchEvent(new PointerEvent('pointerdown', p));
    canvas.dispatchEvent(new PointerEvent('pointermove', {...p,clientX:p.clientX+60}));
    canvas.dispatchEvent(new PointerEvent('pointerup', p));
    const rotated = snapshot();
    assert(rotated !== initial, 'surface drag');
    canvas.dispatchEvent(new WheelEvent('wheel', {deltaY:-90,cancelable:true}));
    const zoomed = snapshot();
    assert(zoomed !== rotated, 'surface wheel');
    slide(query('.ai-plot-param input'), 2);
    const updated = snapshot();
    assert(updated !== zoomed, 'surface slider');
    query('.ai-plot-tools button').click();
    if (!params.has('cold')) assert(snapshot() !== updated, 'surface wireframe');
    await checkDiagramExport(wrap, 3);
    wrap.style.display = 'none';
    await until(() => canvas.width === 1 && active() === 0, 'surface release');
    wrap.style.display = '';
    await until(() => canvas.width > 1 && snapshot(), 'surface return');
    assert(query('.ai-plot-param input').value === '2', 'lost surface slider');
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}));
    assert(query('.ai-plot-param input').value === '1' && query('.ai-plot-tools button').getAttribute('aria-pressed') === 'false', 'surface reset');
    settings.aiWidgetChart = false;
    render(source);
    await until(() => stage()?.width > 1 && !query('.ai-plot-tools'), 'static surface');
    assert(!query('.ai-plot-param') && stage().tabIndex < 0, 'static surface still interactive');
    delete settings.aiWidgetChart;
    if (!params.has('cold')) {
        render(source.repeat(2));
        await until(() => document.querySelectorAll('.ai-surface-stage canvas').length === 2 &&
            [...document.querySelectorAll('.ai-surface-stage canvas')].every(el => el.width > 1) &&
            [...document.querySelectorAll('.ai-surface-readout')].every(el => !el.textContent), 'two surfaces share renderer');
        assert(peak === 1, 'surface exceeded WebGL budget');
    }
    render('end surface');
    await until(() => active() === 0, 'surface dispose');
}
async function checkChart() {
    render(fence('echarts interactive', {...chart, tooltip:{}}));
    await until(() => query('[data-widget-status="fallback"]'), 'chart whitelist');
    assert(!query('.ai-widget-live canvas') && !query('.ai-widget-live img'), 'unsafe fallthrough');
    const valid = fence('chart interactive', chart);
    render(valid);
    await until(() => query('.ai-widget-chart canvas'), 'chart mount');
    const instance = window.echarts.getInstanceByDom(query('.ai-widget-chart > div'));
    instance.dispatchAction({type:'legendToggleSelect',name:'First'});
    instance.dispatchAction({type:'dataZoom', startValue:1, endValue:2});
    document.documentElement.dataset.theme = 'dark';
    await wait(100);
    assert(instance.getOption().legend[0].selected.First === false, 'lost legend');
    assert(instance.getOption().dataZoom[0].startValue === 1, 'lost zoom');
    wrap.style.display = 'none';
    await until(() => instance.isDisposed(), 'offscreen chart release');
    wrap.style.display = '';
    await until(() => query('.ai-widget-chart canvas'), 'visible chart restore');
    const back = window.echarts.getInstanceByDom(query('.ai-widget-chart > div'));
    assert(back.getOption().legend[0].selected.First === false && back.getOption().dataZoom[0].startValue === 1, 'offscreen legend / zoom');
    await checkDiagramExport(wrap, 3);
    query('.ai-widget-fullscreen-btn').click();
    query('.ai-widget-save-btn').click();
    await wait(25);
    const snap = images.at(-1);
    for (const image of [snap,writes.at(-1).text]) {
        const labels = [...new DOMParser().parseFromString(image,'image/svg+xml').querySelectorAll('text')].map(el => el.textContent);
        assert(labels.includes('B') && labels.includes('C') && !labels.includes('A') && !labels.includes('D'), 'zoomed export ' + labels.join(' '));
    }
    render(valid.repeat(3));
    await wait(150);
    assert(document.querySelectorAll('.ai-widget-chart canvas').length <= 2, 'live chart cap');
    render('plain text');
    await wait(50);
    assert(back.isDisposed(), 'old chart leaked');
    // Ordinary streaming preview: failure either side of final must consume one and only one retry.
    const original = window.echarts.init;
    try {
        for (const early of [true,false]) {
            const text = fence('echarts',{xAxis:{type:'category', data:['value']}, yAxis:{type:'value'}, series:[{type:'bar',data:[early ? 99 : 98]}]});
            let tries = 0;
            window.echarts.init = (...args) => {
                if (++tries === 1) throw new Error('synthetic transient failure');
                return original(...args);
            };
            render(text, true);
            if (early) await until(() => query('[data-widget-status="retry-on-final"]'), 'retry status');
            render(text);
            await until(() => query('[data-widget-status="ready"]'), 'final preview');
            assert(tries === 2, 'incorrect final retries ' + tries);
        }
    } finally { window.echarts.init = original; }
}
async function checkModel() {
    const full = fence('model interactive', model);
    render(full);
    if (params.has('cold')) {
        await until(() => document.body.innerText.includes('封面不可用'), 'cold WebGL');
        assert(!query('canvas') && query('.ai-widget-save-btn').disabled && document.body.innerText.includes('2 个三角面'), 'no WebGL fallback');
        return;
    }
    await until(() => query('.ai-widget-model-stage img'), 'model cover');
    assert(active() === 0, 'cover not released');
    const cover = query('.ai-widget-model-stage img');
    await cover.decode();
    const surface = document.createElement('canvas');
    surface.width = 640; surface.height = 1080;
    const dc = surface.getContext('2d');
    dc.drawImage(cover,0,0);
    const pixels = dc.getImageData(0,0,640,1080).data;
    let min = 640, max = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) {
        const x = (i >> 2) % 640;
        min = Math.min(min,x); max = Math.max(max,x);
    }
    assert(max - min > 100 && min > 0 && max < 639, 'vertical cover clipped');
    query('.ai-widget-model-controls button').click();
    await until(() => query('canvas'), 'live 3D');
    const canvas = query('canvas');
    slide(query('input'),35);
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight', bubbles:true}));
    assert(query('input').value === '40', '3D keyboard');
    const pointer = (type,x) => canvas.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:1,clientX:x}));
    pointer('pointerdown',20); pointer('pointermove',40); pointer('pointercancel',40); pointer('pointermove',80);
    assert(query('input').value === '52','3D drag cancel');
    const wheel = new WheelEvent('wheel',{cancelable:true,bubbles:true});
    canvas.dispatchEvent(wheel);
    assert(!wheel.defaultPrevented, 'card stole wheel');
    query('.ai-widget-fullscreen-btn').click();
    assert(images.at(-1).includes('data:image/png;base64,'),'current model snapshot ' + notices.at(-1));
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}));
    assert(query('input').value === '0','model reset');
    wrap.style.width = '340px';
    await wait(80);
    assert(canvas.width * canvas.height <= 2000000,'pixel cap');
    const extension = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
    extension.loseContext();
    await until(() => !query('canvas'), 'context loss');
    wrap.style.width = '';
    render(full.repeat(5));
    await until(() => document.querySelectorAll('.ai-widget-model-controls button').length === 10, 'five controls');
    for (const button of document.querySelectorAll('.ai-widget-model-controls:nth-child(2) button')) {
        button.scrollIntoView({block:'center'});
        await wait(80);
        button.click();
        await until(() => button.textContent === '退出旋转', 'card transfer');
        assert(active() === 1, 'parallel contexts');
    }
    const preview = createEditorModelView({updateStatus:()=>{}});
    const doc = {modelText:model};
    preview.createModelPreviewDoc(doc,document.body);
    preview.pauseModelInDoc(doc);
    await wait(45);
    assert(!doc.modelRenderer, 'hidden preview revived');
    preview.resumeModelInDoc(doc);
    await until(() => doc.modelRenderer,'editor takes lease');
    assert(active() === 1 && !wrap.querySelector('canvas'), 'editor preemption');
    preview.releaseModel(doc);
    parkWidgetsForRerender(wrap);
    await wait(100);
    assert(active() === 0 && peak === 1, 'leaked WebGL lease');
}
// A genuinely hidden Wails window must not activate cards. Measure the actual GPU
// separately with the production scene/lease kernel, without faking document.hidden.
async function checkHiddenNative() {
    const plot = 'y = sin(x)';
    render(fence('chart interactive',chart) + fence('model interactive',model) + fence('plot', plot)
        + fence('html', '<script>parent.postMessage({hiddenLive:true},"*")</script>'));
    await until(() => query('.ai-widget-chart img') && query('.ai-widget-model-stage') && query('.ai-plot-stage'), 'native static views');
    assert(!query('.ai-plot-stage svg'), 'hidden plot sampled before it was visible');
    await checkPlotFiles(plot, query('[data-widget-lang="echarts"]'));
    assert(created === 0 && !query('.ai-widget-live canvas') && !query('.ai-widget-html-frame'), 'background UI mounted a context');
    const THREE = await ensureThree();
    let previous = null;
    for (let i=0; i<6; i++) {
        let scene;
        const lease = acquireModelLease(i === 5 ? 'editor' : 'card', () => scene.dispose());
        assert(lease?.valid() && !previous?.valid(), 'lease handoff failed');
        scene = createModelScene(THREE,parseModelText(model), () => lease.release());
        const png = scene.capture(640,1080,{yaw:i/5,pitch:0,zoom:1},devicePixelRatio);
        assert(png.startsWith('data:image/png;base64,') && scene.canvas.width * scene.canvas.height <= 2000000,'native frame');
        previous = lease;
        if (i === 5) {
            scene.canvas.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
            await until(() => !lease.valid(),'native loss did not release');
        }
    }
    assert(peak === 1 && active() === 0, 'native peak or final GPU count');
    render('end');
}
async function run() {
    // "visible" 变体在脚本启动时窗口可能还没显示（Wails 等运行时就绪才显示），所以不靠 document.hidden 判分支
    const visibleMode = params.has('visible');
    if (document.body.dataset.native && document.hidden && !visibleMode) await checkHiddenNative();
    else {
        await checkLiveHtml();
        await checkPlot();
        if (!native && !params.size) await checkMermaid();
        if (!params.has('cold')) { await checkChart(); }
        await checkModel();
        await checkSurface();
        await checkLiveHtmlEdge();
        await checkLeakChannels();
    }
    let roundTrips = 0, guarded = 0;
    if (api) {
        const rt = await api;
        for (const write of writes) {
            assert(await rt.Call.ByName('main.App.RoundTrip',write.path,write.text), 'native file round trip');
            roundTrips++;
        }
        assert(roundTrips >= 2, 'expected source and snapshot writes');
        // 探针要真实加载一个沙箱 iframe：隐藏窗口里子 frame 加载不可靠，只在屏幕外的可见窗口里跑
        if (visibleMode) await until(() => !document.hidden, 'visible fixture window never showed');
        guarded = document.hidden ? 'skipped-hidden' : await checkRuntimeGuard(rt);
    }
    return {roundTrips, guarded, hidden:document.hidden, metrics, peak, created, active:active(), device, dpr:devicePixelRatio, ua:navigator.userAgent};
}
const api = document.body.dataset.native ? loadWailsRuntime() : null;
run().then(result => { window.fixture = {ok:true,...result}; }, e => {
    window.fixture = {ok:false,hidden:document.hidden,error:String(e.stack || e), body:document.body.innerText.slice(0,320), notices};
}).finally(() => {
    if (api) void api.then(rt => rt.Call.ByName('main.App.FixtureDone', JSON.stringify(window.fixture)));
});
