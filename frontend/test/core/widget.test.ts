// widget.js 的纯逻辑测试：识别围栏语言、转义源码、生成占位结构。
// sanitizeWidgetHtml / enhanceWidgets 依赖真实 DOM（DOMPurify 与 Shadow DOM），
// 由浏览器冒烟覆盖，不在 node --test 里跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';
import {widgetMode} from '../../src/core/render/widget-fence.ts';
import {galleryGridLayout, galleryRatioValue, justifiedRows, parseGalleryFence} from '../../src/core/render/widget-gallery.ts';
import {acquireModelLease, modelDistance, modelPixelRatio, waitModelCover} from '../../src/core/render/model-scene.ts';
import {parseInlineModel, modelAngles} from '../../src/core/render/widget-model.ts';
import {parseLiveChart, initialChartState, chartOption} from '../../src/core/render/widget-chart.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';

test('3D：竖幅按水平半视角取景，缩放相对值不丢，像素预算不因高 DPI 超标', () => {
    assert.ok(Math.abs(modelDistance(1, 640, 1080) - 4.82) < .02);
    assert.equal(modelDistance(1, 1280, 720, 2), 2 * modelDistance(1, 720, 720));
    assert.throws(() => modelDistance(1, 0, 100));
    assert.ok(modelPixelRatio(4096, 2160, 4) ** 2 * 4096 * 2160 <= 2000000);
    assert.equal(modelPixelRatio(320, 240, 4), 2);
    assert.deepEqual(modelAngles(-1, 94), {yaw:359,pitch:90});
    assert.deepEqual(modelAngles(721, -91), {yaw:1,pitch:-90});
});
test('3D：交互 OBJ 只接受有限内联几何', () => {
    const obj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3';
    assert.equal(parseInlineModel(obj).positions.length, 9);
    assert.throws(() => parseInlineModel('mtllib local.mtl\n' + obj));
    assert.throws(() => parseInlineModel(obj.replace('v 0', 'v 1e888')));
});
test('3D：优先级、过期释放、封面排队撤销和移交', async () => {
    let revokes = 0;
    const a = acquireModelLease('card', () => revokes++);
    const b = acquireModelLease('card', () => revokes++);
    a.release();
    assert.ok(!a.valid() && b.valid());
    const c = acquireModelLease('editor', () => revokes++);
    assert.equal(revokes, 2);
    assert.equal(acquireModelLease('card', () => {}), null);
    const ctl = new AbortController();
    const waiting = waitModelCover(ctl.signal);
    ctl.abort();
    await assert.rejects(waiting, /撤销/);
    const next = waitModelCover(new AbortController().signal);
    c.release();
    const d = await next;
    assert.ok(d.valid());
    d.release();
});
const liveOption = {xAxis:{type:'category',data:['A','B','C']},yAxis:{type:'value'},series:[
    {type:'line', name:'A',data:[1,2,3]}, {type:'bar', name:'B',data:[4,5,6]}]};
test('动态 ECharts：严格投影，交互与快照独立、图例和区间一致', () => {
    const spec = parseLiveChart(JSON.stringify(liveOption));
    assert.ok(Object.isFrozen(spec.series[0].data));
    const state = {shown:[true,false],from:1,to:2};
    const live = chartOption(spec, state, true), image = chartOption(spec,state,false);
    assert.deepEqual(image.series[0].data,[2,3]);
    assert.deepEqual(image.xAxis.data,['B','C']);
    assert.equal(image.legend.selected.B, false);
    assert.equal(image.tooltip, undefined);
    assert.equal(live.tooltip.renderMode, 'richText');
    assert.equal(live.animation,false);
    assert.equal(live.dataZoom[0].type, 'slider');
    assert.equal(live.dataZoom[0].startValue,1);
    assert.throws(() => chartOption(spec,{...state,from:-1},false));
    assert.throws(() => chartOption(spec,{...state,to:1.5},false));
    assert.equal(initialChartState(spec).to,2);
    const numeric = parseLiveChart(JSON.stringify({xAxis:{type:'value'},yAxis:{type:'value'},series:[
        {name:'S',type:'scatter',data:[[0,1],[.25,3],[.5,2]]}]}));
    assert.deepEqual(chartOption(numeric, {from:.15,to:.4,shown:[true]}, false).series[0].data, [[.25,3]]);
});
test('动态 ECharts：拒绝超额输入、重复标签、无效值、额外字段和不确定的坐标形状', () => {
    const s = liveOption.series[0];
    for (const fields of [
        {tooltip:{renderMode:'html'}}, {title:{text:'demo'}}, {series:[s,s]},
        {series:[{...s,name:'constructor'}]}, {series:[{...s,name:'a'.repeat(129)}]},
        {series:[{...s,data:[1,'2',3]}]}, {series:[{...s,type:'scatter'}]},
        {series:[{...s,formatter:'{c}'}]}, {series:[{...s,data:[1]}]},
        {series:Array.from({length:9}, (_,i) => ({...s,name:String(i)}))},
        {xAxis:{type:'category',data:Array(2001).fill('A')},series:[{...s,data:Array(2001).fill(1)}]},
    ]) assert.throws(() => parseLiveChart(JSON.stringify({...liveOption,...fields})));
});

test('多图围栏：语言识别与围栏信息解析（模式默认 grid，参数缺省与覆盖）', () => {
    assert.equal(widgetLangOf('gallery'), 'gallery');
    assert.equal(widgetLangOf('gallery carousel'), 'gallery');
    assert.equal(widgetLangOf('gallery grid cols=3 rows=2'), 'gallery');
    assert.deepEqual(widgetKindOf('gallery grid cols=3 rows=2'), {lang: 'gallery', kind: 'card'});
    const items = '![潮汐与灯塔](shots/tide.png)\n![落日列岛](shots/sunset.png)';
    // 省略模式默认 grid；≤2 张缺省列数 = 张数
    const plain = parseGalleryFence('gallery', items);
    assert.equal(plain.mode, 'grid');
    assert.equal(plain.cols, 2);
    assert.equal(plain.rows, 'auto');
    assert.equal(plain.ratio, '4 / 3');
    assert.deepEqual(plain.items.map(it => [it.caption, it.src]), [['潮汐与灯塔', 'shots/tide.png'], ['落日列岛', 'shots/sunset.png']]);
    // 显式参数 + ratio 规范化 + 未知词忽略
    const grid = parseGalleryFence('gallery grid cols=3 rows=2 ratio=16:9 title="demo"', items);
    assert.equal(grid.mode, 'grid');
    assert.equal(grid.cols, 3);
    assert.equal(grid.rows, 2);
    assert.equal(grid.ratio, '16 / 9');
    assert.equal(parseGalleryFence('gallery carousel', items).ratio, '16 / 9');
    // cols / rows 越界钳到范围内
    assert.equal(parseGalleryFence('gallery grid cols=99 rows=99', items).cols, 6);
    assert.equal(parseGalleryFence('gallery grid cols=99 rows=99', items).rows, 12);
    assert.equal(parseGalleryFence('gallery grid rows=auto', items).rows, 'auto');
    // 列数缺省：3–4 张两列、更多三列
    const five = Array.from({length: 5}, (_, i) => '![p' + i + '](p' + i + '.png)').join('\n');
    assert.equal(parseGalleryFence('gallery grid', five).cols, 3);
    const four = Array.from({length: 4}, (_, i) => '![p' + i + '](p' + i + '.png)').join('\n');
    assert.equal(parseGalleryFence('gallery grid', four).cols, 2);
    // Markdown 图片行的空白路径 / 标题 / 裸路径
    const paths = parseGalleryFence('gallery strip', '![图](<C:/my shots/a.png> "标题")\n![图2](b.png "副标题")\nplain.png');
    assert.deepEqual(paths.items.map(it => [it.src, it.caption]), [
        ['C:/my shots/a.png', '图'], ['b.png', '图2'], ['plain.png', ''],
    ]);
});

test('多图围栏：模式专用校验与 JSON 体', () => {
    const two = '![前](a.png)\n![后](b.png)';
    const cmp = parseGalleryFence('gallery compare ratio=4:3', two);
    assert.equal(cmp.mode, 'compare');
    assert.equal(cmp.ratio, '4 / 3');
    assert.throws(() => parseGalleryFence('gallery compare', two + '\n![多](c.png)'), /恰好两张/);
    assert.throws(() => parseGalleryFence('gallery grid', '   '), /围栏为空/);
    assert.throws(() => parseGalleryFence('gallery grid', '![坏](javascript:alert(1))'), /不接受/);
    assert.throws(() => parseGalleryFence('gallery grid', '![坏](data:text/html,x)'), /data URL/);
    // JSON 体：围栏信息行参数优先于 JSON 字段
    const json = JSON.stringify({mode: 'hero', cols: 4, ratio: '1:1', items: [{src: 'a.png', caption: '甲'}, 'b.png']});
    const spec = parseGalleryFence('gallery strip cols=2', json);
    assert.equal(spec.mode, 'strip');
    assert.equal(spec.cols, 2);
    assert.equal(spec.ratio, '1 / 1');
    assert.deepEqual(spec.items.map(it => [it.src, it.caption]), [['a.png', '甲'], ['b.png', '']]);
    assert.throws(() => parseGalleryFence('gallery grid', '{"mode":"grid"}'), /items/);
    assert.throws(() => parseGalleryFence('gallery grid', '{"items":['), /合法 JSON/);
    // 上限 60 张
    const many = Array.from({length: 61}, (_, i) => '![p' + i + '](p' + i + '.png)').join('\n');
    assert.throws(() => parseGalleryFence('gallery strip', many), /上限/);
    assert.equal(parseGalleryFence('gallery strip', many.split('\n').slice(0, 60).join('\n')).items.length, 60);
});

test('多图围栏：网格行列布局（自动行 / 固定行溢出与空位）与等高拼贴分行', () => {
    assert.deepEqual(galleryGridLayout({cols: 4, rows: 2, count: 12}), {cols: 4, rowCount: 2, total: 8, visible: 8, overflow: 4});
    assert.deepEqual(galleryGridLayout({cols: 3, rows: 'auto', count: 12}), {cols: 3, rowCount: 4, total: 12, visible: 12, overflow: 0});
    assert.deepEqual(galleryGridLayout({cols: 5, rows: 3, count: 12}), {cols: 5, rowCount: 3, total: 15, visible: 12, overflow: 0});
    assert.deepEqual(galleryGridLayout({cols: 2, rows: 1, count: 1}), {cols: 2, rowCount: 1, total: 2, visible: 1, overflow: 0});
    // 等高拼贴：宽度 480 / 目标高 168 / 间距 8
    const rows = justifiedRows([16 / 9, 16 / 9, 3 / 4], 480, 168, 8);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].last, false);
    assert.equal(rows[0].indices.join(','), '0,1');
    assert.ok(Math.abs(rows[0].height * (16 / 9 + 16 / 9) + 8 - 480) < 1e-6, '满行宽度精确铺满');
    assert.equal(rows[1].last, true);
    assert.equal(rows[1].height, 168);
    assert.deepEqual(rows[1].indices, [2]);
    assert.deepEqual(justifiedRows([1], 0), []);
    assert.equal(galleryRatioValue('16 / 9') > 1.7, true);
    assert.equal(galleryRatioValue('坏值'), 16 / 9);
});

test('多图围栏：Markdown 占位带围栏信息与静态模式，源码/接线走 gallery 分支', () => {
    const {markdownRenderer} = createMarkdownRenderer();
    const source = '```gallery grid cols=3 rows=2\n![a](a.png)\n![b](b.png)\n```\n';
    const html = markdownRenderer.render(source, {src: source, aiWidgets: true});
    assert.match(html, /data-widget-lang="gallery"/);
    assert.match(html, /data-widget-kind="card"/);
    assert.match(html, /data-widget-mode="static"/);
    assert.match(html, /data-widget-fence="gallery grid cols=3 rows=2"/);
    assert.match(html, /data-widget-closed="1"/);
    // 围栏信息行变化 → 缓存键变化（否则参数改了会被旧卡片复用）
    const other = markdownRenderer.render(source.replace('cols=3', 'cols=2'), {src: source, aiWidgets: true});
    const key = (text: string) => text.match(/data-widget-key="([^"]+)"/)?.[1];
    assert.notEqual(key(html), key(other));
    // gallery 走静态模式，围栏闭合后即可挂载；no-widget 保持源码
    assert.equal(widgetMode('gallery grid cols=3 rows=2', 'gallery'), 'static');
    assert.equal(widgetMode('gallery no-widget', 'gallery'), null);
    const raw = markdownRenderer.render(source, {src: source});
    assert.doesNotMatch(raw, /ai-widget/);
    // 接线守卫：widget.ts 有 gallery 分支并交给 widget-gallery；本地图片经 resolveImages 解析
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.match(src, /import \{GALLERY_STYLE, mountGallery, parseGalleryFence\} from '\.\/widget-gallery\.ts'/);
    assert.match(src, /if \(lang === 'gallery'\) \{\s*\n\s*mountGalleryCard\(node, body, code, opts\);/);
    assert.match(src, /function mountGalleryCard[\s\S]*?parseGalleryFence\(fence, code\)[\s\S]*?mountGallery\(shadow, spec, \{resolveImages: opts\.resolveImages\}\)/);
    assert.match(src, /lang === 'gallery' \? 'md' : 'html'/);
    assert.match(src, /data-widget-fence/);
    // 缩略图 / 溢出格里的 img 不让事件落到图片本身（否则会触发 resolveImages 挂上的灯箱放大）
    const gallerySrc = readFileSync(new URL('../../src/core/render/widget-gallery.ts', import.meta.url), 'utf8');
    assert.match(gallerySrc, /\.gal-thumb img\{[^}]*pointer-events:none/);
    assert.match(gallerySrc, /\.gal-cell\.gal-more img\{[^}]*pointer-events:none/);
    // 等高拼贴：宽度 0 时也要先按兜底宽度排版并立刻 resolve，不能等 ResizeObserver 才把 img 放进 DOM
    assert.match(gallerySrc, /const measured = wrap\.clientWidth;\s*\n\s*const width = measured > 0 \? measured : 680;/);
    assert.match(gallerySrc, /relayout\(\);\s*\n\s*resolve\(\);/);
    assert.match(gallerySrc, /mountJustified\(root, spec, resolve\)/);
});

test('动态模式：独立标志、别名、冲突和 no-widget', () => {
    assert.equal(widgetMode('chart interactive kind=chart', 'echarts'), 'echarts');
    for (const info of ['chart interactive no-widget','chart interactive static','chart interactive version=2','chart interactive interactive']) {
        assert.equal(widgetMode(info, 'echarts'), null);
    }
    assert.equal(widgetMode('model', 'model'), 'static');
    // html / htm 默认是活卡（对齐 ZCode / Codex 的内嵌 HTML）；static 退回纯 CSS 静态卡
    for (const info of ['html', 'htm', 'html interactive', 'html kind=mockup', 'html title="demo"']) {
        assert.equal(widgetMode(info, info.startsWith('htm') ? 'htm' : 'html'), 'html', info);
    }
    assert.equal(widgetMode('html static', 'html'), 'static');
    assert.equal(widgetMode('html static kind=card', 'html'), 'static');
    assert.equal(widgetMode('HTML STATIC', 'html'), 'static');
    for (const info of ['html no-widget', 'html static interactive', 'html kind=card kind=chart', 'html interactive interactive']) {
        assert.equal(widgetMode(info, 'html'), null, info);
    }
});

test('动态卡启用依赖实际 fence 收尾，不能靠 JSON 有效或模型已停止猜测', () => {
    const {markdownRenderer} = createMarkdownRenderer();
    for (const f of ['~~~', '```', '~~~~']) {
        const source = f + 'chart interactive\n{}\n';
        const render = (s: string, aiWidgets = true) => markdownRenderer.render(s, {src: s, aiWidgets});
        assert.match(render(source + f + f[0]), /data-widget-closed="1"/);
        for (const tail of ['', f[0], f + ' more', '    ' + f, '    ' + f + '\n']) {
            assert.match(render(source + tail), /data-widget-closed="0"/);
        }
        assert.doesNotMatch(render(source + f, false), /ai-widget/);
        assert.doesNotMatch(render(source.replace('interactive', 'interactive no-widget') + f), /ai-widget/);
        // allocation（显存试算）已下线：即使围栏闭合也只当普通代码块，不再挂可视化卡片
        assert.doesNotMatch(render(source.replace('chart interactive', 'allocation') + f), /ai-widget/);
        assert.doesNotMatch(render(source.replace('chart interactive', 'json') + f), /ai-widget/);
    }
});
import {
    buildWidgetPlaceholder,
    escapeWidgetText,
    extractWidgetCss,
    parkWidgetsForRerender,
    preserveLocalImageSrc,
    restoreParkedWidgets,
    sanitizeWidgetCss,
    streamWidgetAction,
    svgStandalone,
    svgToDataUrl,
    svgXmlSafe,
    tallSvgNeedsUncap,
    tinySvgSize,
    widgetCacheKey,
    widgetKindOf,
    widgetLangOf,
} from '../../src/core/render/widget.ts';

test('流式卡片按围栏进度预览、等待或挂载，不提前执行 HTML 脚本', () => {
    const {markdownRenderer} = createMarkdownRenderer();
    for (const info of ['svg', 'html static', 'htm', 'html', 'mermaid', 'graph', 'gallery', 'model', 'echarts interactive']) {
        const lang = info.split(' ')[0];
        const mode = widgetMode(info, lang)!;
        const source = '~~~' + info + '\n内容\n';
        for (const closed of [false, true]) {
            const src = source + (closed ? '~~~\n后续回答' : '~~');
            const html = markdownRenderer.render(src, {src, aiWidgets: true});
            assert.ok(html.includes('data-widget-closed="' + Number(closed) + '"'), info);
            const expected = mode === 'html' ? 'preview' : closed ? 'mount' :
                ['html', 'svg'].includes(lang) ? 'preview' : 'wait';
            assert.equal(streamWidgetAction(lang, mode, closed, '内容'), expected, info);
        }
    }
    assert.equal(streamWidgetAction('echarts', 'static', false, '{"series":'), 'wait');
    assert.equal(streamWidgetAction('echarts', 'static', false, '{"series":[]}'), 'mount');
    assert.equal(streamWidgetAction('echarts', 'echarts', false, '{"series":[]}'), 'wait');
});

test('widgetLangOf 只认 svg / html / htm / mermaid / echarts（chart 是 echarts 别名）', () => {
    assert.equal(widgetLangOf('svg'), 'svg');
    assert.equal(widgetLangOf('HTML'), 'html');
    assert.equal(widgetLangOf('htm'), 'htm');
    assert.equal(widgetLangOf('html title="demo"'), 'html');
    assert.equal(widgetLangOf('  mermaid '), 'mermaid');
    assert.equal(widgetLangOf('echarts'), 'echarts');
    assert.equal(widgetLangOf('chart'), 'echarts');
    assert.equal(widgetLangOf('Chart kind=chart'), 'echarts');
    assert.equal(widgetLangOf('graph'), 'graph');
    assert.equal(widgetLangOf('wordcloud'), 'wordcloud');
    assert.equal(widgetLangOf('javascript'), '');
    assert.equal(widgetLangOf(''), '');
    assert.equal(widgetLangOf(null), '');
});

test('widgetKindOf 解析语言与 kind 修饰（显式 kind 优先，未知 kind 回退默认）', () => {
    assert.deepEqual(widgetKindOf('svg'), {lang: 'svg', kind: 'diagram'});
    assert.deepEqual(widgetKindOf('mermaid'), {lang: 'mermaid', kind: 'diagram'});
    assert.deepEqual(widgetKindOf('echarts'), {lang: 'echarts', kind: 'chart'});
    assert.deepEqual(widgetKindOf('chart'), {lang: 'echarts', kind: 'chart'});
    assert.deepEqual(widgetKindOf('html'), {lang: 'html', kind: 'card'});
    assert.deepEqual(widgetKindOf('graph'), {lang: 'graph', kind: 'diagram'});
    assert.deepEqual(widgetKindOf('wordcloud'), {lang: 'wordcloud', kind: 'chart'});
    assert.deepEqual(widgetKindOf('html kind=mockup'), {lang: 'html', kind: 'mockup'});
    assert.deepEqual(widgetKindOf('html kind=diagram'), {lang: 'html', kind: 'diagram'});
    assert.deepEqual(widgetKindOf('svg kind=notakind'), {lang: 'svg', kind: 'diagram'});
    assert.deepEqual(widgetKindOf('HTML KIND=MOCKUP'), {lang: 'html', kind: 'mockup'});
    assert.deepEqual(widgetKindOf('html title="demo"'), {lang: 'html', kind: 'card'});
    assert.equal(widgetKindOf('python'), null);
    assert.equal(widgetKindOf(''), null);
    assert.equal(widgetKindOf(null), null);
});

test('escapeWidgetText 转义完整实体集', () => {
    assert.equal(
        escapeWidgetText('<svg onload="x">&\'</svg>'),
        '&lt;svg onload=&quot;x&quot;&gt;&amp;&#39;&lt;/svg&gt;',
    );
    assert.equal(escapeWidgetText(null), '');
});

test('widgetCacheKey 区分语言与内容', () => {
    assert.equal(widgetCacheKey('svg', '<svg/>'), widgetCacheKey('svg', '<svg/>'));
    assert.notEqual(widgetCacheKey('svg', '<svg/>'), widgetCacheKey('html', '<svg/>'));
    assert.notEqual(widgetCacheKey('svg', '<svg/>'), widgetCacheKey('svg', '<svg />'));
});

test('buildWidgetPlaceholder 保留语言标记并只输出转义后的源码', () => {
    const html = buildWidgetPlaceholder('<script>alert(1)</script>', 'html');
    assert.match(html, /class="ai-widget"/);
    assert.match(html, /data-widget-lang="html"/);
    assert.match(html, /<pre><code class="language-html">/);
    assert.ok(!html.includes('<script>'), '源码必须以实体形式出现，不能是活标签');
    assert.ok(html.includes('&lt;script&gt;'));
    assert.match(html, /ai-widget-src" hidden/);
});

test('buildWidgetPlaceholder 未知语言回退为 html', () => {
    const html = buildWidgetPlaceholder('<b>x</b>', 'py');
    assert.match(html, /data-widget-lang="html"/);
    assert.match(html, /language-html/);
});

test('buildWidgetPlaceholder 带 kind 标记，未传 kind 时按语言推导', () => {
    const chart = buildWidgetPlaceholder('{"series":[]}', 'echarts', 'chart');
    assert.match(chart, /data-widget-lang="echarts"/);
    assert.match(chart, /data-widget-kind="chart"/);
    assert.match(chart, /language-echarts/);
    const diagram = buildWidgetPlaceholder('flowchart TD', 'mermaid');
    assert.match(diagram, /data-widget-kind="diagram"/);
    const mockup = buildWidgetPlaceholder('<div/>', 'html', 'mockup');
    assert.match(mockup, /data-widget-kind="mockup"/);
    // 未知 kind 回退默认，不出现在属性里
    const bad = buildWidgetPlaceholder('<div/>', 'html', 'interactive');
    assert.match(bad, /data-widget-kind="card"/);
    assert.ok(!bad.includes('interactive'));
});

test('extractWidgetCss 抽出 style 并从正文移除', () => {
    const out = extractWidgetCss('<style>.a{fill:var(--text)}</style><div class="a">hi</div>');
    assert.equal(out.code.trim(), '<div class="a">hi</div>');
    assert.equal(out.css.trim(), '.a{fill:var(--text)}');
});

test('extractWidgetCss 合并多个 style 块且允许无样式', () => {
    const out = extractWidgetCss('<style>.a{color:red}</style><p>x</p><style>.b{color:blue}</style>');
    assert.equal(out.code.trim(), '<p>x</p>');
    assert.match(out.css, /\.a\{color:red\}/);
    assert.match(out.css, /\.b\{color:blue\}/);
    assert.deepEqual(extractWidgetCss('<div>x</div>'), {code: '<div>x</div>', css: ''});
});

test('sanitizeWidgetCss 阻断外链资源与执行型写法', () => {
    const css = sanitizeWidgetCss([
        '@import url("https://evil/x.css");',
        '.a{background:url(https://evil/p.png)}',
        '.b{background:url(#grad)}',
        '.c{background:url("data:image/svg+xml;base64,AA")}',
        '.d{width:expression(alert(1))}',
        '.e{behavior:url(x.htc)}',
        '.f{color:javascript:alert(1)}',
        '.g{position:fixed;top:0}',
    ].join('\n'));
    assert.ok(!css.includes('@import'));
    assert.ok(!css.includes('evil'));
    assert.match(css, /url\(#grad\)/);
    assert.match(css, /data:image\/svg\+xml/);
    assert.ok(!/expression\s*\(/i.test(css));
    assert.ok(!css.includes('behavior'));
    assert.ok(!/javascript\s*:/i.test(css));
    assert.match(css, /position:absolute/);
});

test('sanitizeWidgetCss 拦掉试图闭合 style 标签的内容', () => {
    const css = sanitizeWidgetCss('.a{color:red}</style><div>injected</div>');
    assert.ok(!css.includes('</style>'));
});

test('tinySvgSize 把图标级 viewBox 按内容尺寸显示（保比例，最长边至少 24px）', () => {
    assert.deepEqual(tinySvgSize('0 0 15 15'), {width: 24, height: 24});
    assert.deepEqual(tinySvgSize('0 0 16 16'), {width: 24, height: 24});
    assert.deepEqual(tinySvgSize('0 0 32 32'), {width: 32, height: 32});
    assert.deepEqual(tinySvgSize('0 0 64 64'), {width: 64, height: 64});
    assert.deepEqual(tinySvgSize('0 0 20 10'), {width: 24, height: 12}, '等比例放大，不拉伸');
    assert.deepEqual(tinySvgSize('0,0,15,15'), {width: 24, height: 24}, '逗号分隔也能解析');
    assert.deepEqual(tinySvgSize('1 2 16 16'), {width: 24, height: 24}, 'origin 不参与尺寸计算');
});

test('tinySvgSize 跳过正常 viewBox、显式尺寸与非法输入', () => {
    assert.equal(tinySvgSize('0 0 680 400'), null, '规范尺寸不兜底');
    assert.equal(tinySvgSize('0 0 65 65'), null, '略超阈值不兜底');
    assert.equal(tinySvgSize('0 0 100 40'), null, '单边超阈值不兜底');
    assert.equal(tinySvgSize('0 0 15 15', '48'), null, '作者写了 width 就不动');
    assert.equal(tinySvgSize('0 0 15 15', null, '48px'), null);
    assert.equal(tinySvgSize('0 0 15 15', '50%'), null, '具体百分比是明确意图，尊重');
    assert.deepEqual(tinySvgSize('0 0 15 15', '100%'), {width: 24, height: 24}, '100% 等于没写');
    assert.deepEqual(tinySvgSize('0 0 15 15', null, 'auto'), {width: 24, height: 24});
    assert.equal(tinySvgSize(''), null);
    assert.equal(tinySvgSize('none'), null);
    assert.equal(tinySvgSize('0 0 15'), null);
    assert.equal(tinySvgSize('0 0 abc 15'), null);
    assert.equal(tinySvgSize('0 0 -15 15'), null);
    assert.equal(tinySvgSize(null), null);
});

test('widget.js 在 fillShadow 里接上小 viewBox 兜底', () => {
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.match(src, /function fillShadow[\s\S]*?fitTinySvg\(shadow\)/, 'fillShadow 必须调用兜底');
    assert.match(src, /function fitTinySvg[\s\S]*?tinySvgSize\(/, '兜底必须用纯函数算尺寸');
    assert.match(src, /fitTinySvg\(shadow\);\s*\n\s*fitTallSvg\(shadow\)/, 'svg 卡同时调用长图兜底');
});

test('tallSvgNeedsUncap 识别竖向长图（高/宽 > 1.2），横向与正常图不命中', () => {
    // mermaid TD 长流程：高远大于宽 → 需要取消 max-height
    assert.equal(tallSvgNeedsUncap('0 0 680 3000'), true);
    assert.equal(tallSvgNeedsUncap('0 0 200 1000'), true);
    assert.equal(tallSvgNeedsUncap('0,0,680,1200'), true, '逗号分隔也能解析');
    // 刚好超过阈值
    assert.equal(tallSvgNeedsUncap('0 0 100 121'), true);
    // 正常比例 / 横向图不碰
    assert.equal(tallSvgNeedsUncap('0 0 680 400'), false);
    assert.equal(tallSvgNeedsUncap('0 0 680 520'), false, '1.2 以内不命中');
    assert.equal(tallSvgNeedsUncap('0 0 1000 300'), false, '横向图不命中');
    assert.equal(tallSvgNeedsUncap('0 0 100 120'), false, '正好 1.2 不命中');
    // 非法输入安全返回 false
    assert.equal(tallSvgNeedsUncap(''), false);
    assert.equal(tallSvgNeedsUncap('none'), false);
    assert.equal(tallSvgNeedsUncap('0 0 15'), false);
    assert.equal(tallSvgNeedsUncap('0 0 abc 15'), false);
    assert.equal(tallSvgNeedsUncap('0 0 -15 15'), false);
    assert.equal(tallSvgNeedsUncap(null), false);
});

test('widget.js 长图兜底只覆盖 max-height，不碰作者显式高度', () => {
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.match(src, /function fitTallSvg[\s\S]*?tallSvgNeedsUncap\(/, '兜底必须用纯函数判定');
    assert.match(src, /max-height', 'none'/, '取消 max-height 让图完整铺开');
    assert.match(src, /hasDeclaredSize\(inline\.height\) \|\| hasDeclaredSize\(inline\.maxHeight\)/,
        '作者显式高度/max-height 视为自管，跳过');
});

test('卡片高度：HTML 自然展开，SVG / 引擎产物只有一层 min(1080px,200vh) 滚动预览', () => {
    const css = readFileSync(new URL('../../src/styles/ai.css', import.meta.url), 'utf8');
    assert.match(css, /\.ai-widget-body \{[^}]*padding: 10px 12px;/,
        '卡片基础样式不再写死 max-height / overflow');
    assert.doesNotMatch(css.match(/\.ai-widget-body \{[^}]*\}/s)?.[0] || '', /max-height|overflow: auto/,
        '基础卡片不能同时限制 HTML 与图表');
    assert.match(css, /\.ai-widget\[data-widget-lang="html"\] \.ai-widget-body,\s*\.ai-widget\[data-widget-lang="htm"\] \.ai-widget-body \{[^}]*overflow: visible;/,
        'HTML / HTM 围栏按内容自然展开');
    assert.match(css, /\.ai-widget:not\(\[data-widget-lang="html"\]\):not\(\[data-widget-lang="htm"\]\) \.ai-widget-body \{[^}]*max-height: min\(1080px, 200vh\);[^}]*overflow: auto;/,
        '图表只保留一层内联滚动预览（上限与 VISUAL_BUDGET.svgMaxHeight 同值）');
});

test('svgToDataUrl 生成可独立加载的 data URL，裸片段补 xmlns', () => {
    const full = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect/></svg>';
    const url = svgToDataUrl(full);
    assert.ok(url.startsWith('data:image/svg+xml;charset=utf-8,'), '前缀正确');
    const decodedFull = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    assert.ok(decodedFull.startsWith(full.slice(0, 12)), '原 SVG 开头保留');

    const bare = '<svg viewBox="0 0 10 10"><rect/></svg>';
    const bareUrl = svgToDataUrl(bare);
    const decoded = decodeURIComponent(bareUrl.slice(bareUrl.indexOf(',') + 1));
    assert.match(decoded, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox=/, '补上 xmlns');
    assert.equal((decoded.match(/xmlns=/g) || []).length, 1, '只补一次，不重复');

    assert.equal(svgToDataUrl(null), 'data:image/svg+xml;charset=utf-8,');
});

test('svgStandalone 给只有 viewBox 的 SVG 补固有尺寸（全屏灯箱才能放大）', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 120"><rect/></svg>';
    const out = svgStandalone(svg);
    assert.match(out, /width="560" height="120"/, '固有尺寸取 viewBox 宽高');
    // 已带尺寸的尊重原值，不重复补
    const sized = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50" viewBox="0 0 560 120"><rect/></svg>';
    assert.equal(svgStandalone(sized).match(/width=/g)?.length, 1, '已带 width 不重复补');
    // 无 viewBox 时不补（没有可换算的尺寸）
    const noVb = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    assert.ok(!/width="/.test(svgStandalone(noVb)), '无 viewBox 不补尺寸');
});

test('svgStandalone 注入卡片基础样式（:host→:root + 当前主题色值），图片上下文里变量可解析', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 120"><g class="c-blue"><rect fill="var(--node-bg)"/></g></svg>';
    const out = svgStandalone(svg);
    assert.ok(out.includes(':root{'), '必须注入 :root 规则（图片里没有 :host）');
    assert.ok(out.includes('--text:'), '必须注入当前主题色值（node 环境走兜底色）');
    assert.ok(out.includes('.c-blue'), 'c-* 身份规则必须在注入的基础样式里');
    assert.ok(out.includes('--node-bg'), '节点变量定义必须在');
    // 已有 <style> 时追加到其后，不新建第二个 style
    const withStyle = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a{fill:red}</style><rect/></svg>';
    const out2 = svgStandalone(withStyle);
    assert.equal((out2.match(/<style\b/g) || []).length, 1, '已有 style 时只追加不新建');
    assert.ok(out2.indexOf(':root{') < out2.indexOf('.a{fill:red}'), '注入在原 style 内容之前（同块内顺序不影响变量解析）');
});

test('svgStandalone：<style> 在 <svg> 外或裸片段时收成单一 <svg> 根且样式在根内（2026-12-27 全屏解码失败回归）', () => {
    // 模型常把 <style> 放在 <svg> 前：XML 不允许两个顶层元素，<img> 会拒载。内联卡能显示是因为抽出了 style。
    const outside = '<style>.w{fill:#f3ead8}</style>\n<svg viewBox="0 0 100 50"><rect class="w" width="100" height="50"/></svg>';
    const out = svgStandalone(outside).trim();
    assert.ok(out.startsWith('<svg') && out.endsWith('</svg>'), '根区间外只保留一个 <svg> 根');
    assert.equal((out.match(/<style\b/g) || []).length, 1, '作者样式与基础样式合并为一个 <style>');
    assert.ok(out.indexOf('<style') > out.indexOf('<svg') && out.lastIndexOf('</style>') < out.lastIndexOf('</svg>'), 'style 必须在 <svg> 内部');
    assert.ok(out.includes('.w{fill:#f3ead8}'), '作者样式内容保留');
    assert.equal((out.match(/xmlns=/g) || []).length, 1, 'xmlns 只补一次');

    // 裸片段（围栏里只有 <rect>/<circle> 等、没有 <svg> 根）与内联 withSvgRoot 一样补默认视口根。
    const bare = svgStandalone('<rect x="0" y="0" width="20" height="20"/>').trim();
    assert.ok(bare.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 400">') && bare.endsWith('</svg>'), '裸片段补成完整 <svg> 文档');
    assert.equal(svgStandalone('   '), '', '空源码仍输出空串');
});

test('svgStandalone：--viz-series-N 取九色语义槽同名变量而非 ECharts --chart-series（第 6 槽琥珀不被填成蓝）', () => {
    const out = svgStandalone('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect/></svg>');
    const light = BUILTIN_UI_THEMES.find(t => t.id === 'light')!.vars;
    const amber6 = String(light['--viz-series-6']);
    assert.ok(out.includes('--viz-series-6:' + amber6), '无 DOM 时第 6 槽兜底为内置浅色主题琥珀色 ' + amber6);
    // 源码不再用 resolveChartColors().series 按位顶替 --viz-series-N
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.ok(!src.includes('resolveChartColors().series'), '不得用 ECharts series 数组按位填 --viz-series-N');
});

test('全屏按钮只给 SVG 类卡片，且经 opts.openFullscreen 回调', () => {
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.match(src, /const isSvgLike = !!ASYNC_RENDERERS\[lang\] \|\| lang === 'svg'/,
        '仅 SVG / 异步引擎卡显示全屏按钮');
    assert.match(src, /isSvgLike && typeof opts\.openFullscreen === 'function'/, '有回调才显示');
    assert.match(src, /opts\.openFullscreen\(svg,/, '点击走 openFullscreen 回调');
});

test('卡头操作钮走通用工具条图标钮：源码/复制/全屏或预览/另存为的图标与回调都在动作列表里', () => {
    const src = readFileSync(new URL('../../src/core/render/widget.ts', import.meta.url), 'utf8');
    assert.match(src, /createBlockToolbar\(widgetActions, \{className: 'ai-widget-actions'\}\)/,
        '卡头操作区必须走通用纯渲染工具条组件');
    assert.match(src, /icon: 'code',\s*\n\s*tip: '查看 \/ 收起源码',/, '源码钮必须是 code 图标钮');
    assert.match(src, /icon: 'copy',\s*\n\s*tip: '复制源码',/, '复制钮必须是 copy 图标钮');
    assert.match(src, /icon: 'expand-diagonal',\s*\n\s*tip: '在灯箱中放大查看',/, '全屏钮必须是 expand-diagonal 图标钮');
    assert.match(src, /icon: 'save',\s*\n\s*tip: '保存到工作区 \.cadt\/answers\/',/, '另存为钮必须是 save 图标钮');
    assert.ok(!/function widgetButton/.test(src), '旧文字钮工厂 widgetButton 已退役，不得残留');
    // 卡头不再渲染语言 / 类型标签，工具条挂在卡片根上浮在右上角
    assert.doesNotMatch(src, /ai-widget-bar|ai-widget-tag|ai-widget-label/, '卡头标签已移除');
    assert.match(src, /node\.insertBefore\(actions, node\.firstChild\);/,
        '浮条必须挂在卡片根节点上（卡片是定位上下文），浮在卡片上边框之外的上方');
});

test('围栏浮条样式：卡片不自带底色、不裁卡外溢出，浮条浮在卡外上方、悬停/聚焦显形', () => {
    const css = readFileSync(new URL('../../src/styles/ai.css', import.meta.url), 'utf8');
    assert.match(css, /\.ai-widget \{[^}]*position: relative;/,
        '卡片必须是定位上下文，浮条才能浮在它顶部');
    assert.match(css, /\.ai-widget \{[^}]*background: transparent;/,
        '可视化围栏不自带底色（图直接落在消息区上，不再多出一块「纸」）');
    assert.doesNotMatch(css.match(/\.ai-widget \{[^}]*\}/)?.[0] || '', /overflow:\s*hidden/,
        '卡片不得 overflow:hidden——会把浮出卡外的浮条裁掉');
    assert.doesNotMatch(css, /\.ai-widget\[data-widget-ready\] \{[^}]*padding-top/,
        '卡片内不得为浮条预留行内空间——浮条在卡外上方、不占文档流');
    // 抬层走 ai.css 自己的局部层叠令牌 --ai-z-base（= 1）：几何裸值护栏只认 var(--…)，
    // 这里直接写 1 会被 test/core/style-token-guard.test.ts 判红。
    assert.match(css, /\.ai-widget-actions \{[^}]*position: absolute;[^}]*top: calc\(-1 \* \(var\(--sp-7\) \+ 2 \* var\(--sp-1\) \+ 1px\)\);[^}]*right: 0;[^}]*z-index: var\(--ai-z-base\);/,
        '浮条必须绝对定位浮在卡片上边框之外的上方（负 top 整条落卡外）且抬层，元素本身不进文档流、也不被内容层盖住');
    assert.match(css, /\.ai-widget-actions \{[^}]*opacity: 0;[^}]*pointer-events: none;/,
        '浮条默认隐藏');
    assert.match(css, /\.ai-widget:hover > \.ai-widget-actions,\s*\.ai-widget:focus-within > \.ai-widget-actions \{[^}]*opacity: 1;[^}]*pointer-events: auto;/,
        '悬停整卡或键盘聚焦时必须显形（只走 :hover 会伤键盘用户）');
    assert.match(css, /@media \(hover: none\) \{\s*\.ai-widget-actions \{ opacity: \.55;/,
        '触屏无 hover，浮条必须常驻低透明度显形');
});

// 背景：mermaid 的 htmlLabels 把节点文字放进 foreignObject，序列化时 `<br/>` 变成 `<br>`
// （HTML 空元素不补斜杠）。卡片里由 HTML 解析器读没事，但 data URL / .svg 文件按 XML 解析，
// 一个未闭合的 `<br>` 就让整张图加载失败（灯箱「无法显示」、文件只画出半张）。
test('svgXmlSafe 把 HTML 序列化的空元素补成自闭合，XML 才解析得动', () => {
    assert.equal(svgXmlSafe('<div>a<br>b</div>'), '<div>a<br/>b</div>');
    assert.equal(svgXmlSafe('<img src="x.png" alt="a">'), '<img src="x.png" alt="a"/>');
    assert.equal(svgXmlSafe('<hr class="sep" />'), '<hr class="sep"/>', '已自闭合保持自闭合');
    assert.equal(svgXmlSafe('<BR>'), '<BR/>');
    // 不误伤：SVG 命名空间没有同名空元素，成对标签与 <image> / <a> 必须原样
    assert.equal(svgXmlSafe('<image href="a.png"/>'), '<image href="a.png"/>');
    assert.equal(svgXmlSafe('<a href="#x">链接</a>'), '<a href="#x">链接</a>');
    assert.equal(svgXmlSafe('</div><rect/>'), '</div><rect/>', '闭合标签不动');
    // U+00A0 是 HTML 序列化唯一会产出、XML 又不认的命名实体
    assert.equal(svgXmlSafe('<text>a&nbsp;b</text>'), '<text>a&#160;b</text>');
    assert.equal(svgXmlSafe('&amp; &lt; &gt; &quot;'), '&amp; &lt; &gt; &quot;', 'XML 合法实体不动');
    assert.equal(svgXmlSafe(null), '');
});

test('svgToDataUrl 先良构化再编码，foreignObject 里的 <br> 不再拖垮整张图', () => {
    const mermaid = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">a<br>b</div></foreignObject></svg>';
    const decoded = decodeURIComponent(svgToDataUrl(mermaid).split(',')[1]);
    assert.ok(!/(?:<br>)/.test(decoded), '不得残留未闭合的 <br>');
    assert.match(decoded, /a<br\/>b/, '补成自闭合');
    assert.ok(decoded.includes('<foreignObject>'), 'foreignObject 保留');
});

test('preserveLocalImageSrc 给本地图片补 data-ai-src，外链不动', () => {
    const html = preserveLocalImageSrc(
        '<img src="C:\\data\\a.png" alt="a"><img src="https://x/b.png"><img src="data:image/png;base64,AA"><img>',
    );
    assert.match(html, /data-ai-src="C:\\data\\a\.png"/, '本地路径要抄到 data-ai-src');
    assert.equal((html.match(/data-ai-src/g) || []).length, 1, '只补一个');
    assert.ok(html.includes('src="https://x/b.png"'), '外链原样保留');
    assert.ok(html.includes('src="data:image/png;base64,AA"'), 'data: 原样保留');
    assert.equal(preserveLocalImageSrc('<div>无图片</div>'), '<div>无图片</div>');
    // src 里的引号必须转义，不能截断属性
    const quoted = preserveLocalImageSrc("<img src=\"a'b.png\">");
    assert.match(quoted, /data-ai-src="a&#39;b\.png"/);
});

// ---------- 重渲染保活（park / restore：流式 loading 不卡帧） ----------
// 最小 DOM stub：选择器过滤在函数内以 dataset / getAttribute 判定，stub 容器直接返回预置节点。

function stubWidgetNode(lang, key, ready, source?: string) {
    const codeEl = {textContent: source != null ? source : 'src:' + key};
    return {
        attrs: ready
            ? {'data-widget-lang': lang, 'data-widget-key': key, 'data-widget-ready': '1'}
            : {'data-widget-lang': lang, 'data-widget-key': key},
        dataset: ready ? {widgetReady: '1'} : {},
        removed: false,
        replacedWith: null,
        getAttribute(name) { return this.attrs[name] || null; },
        setAttribute(name, value) { this.attrs[name] = value; },
        remove() { this.removed = true; },
        replaceWith(other) { this.replacedWith = other; },
        querySelector(sel) { return sel === '.ai-widget-src code' ? codeEl : null; },
    };
}

function stubRoot(nodes) {
    return {querySelectorAll: () => nodes};
}

test('parkWidgetsForRerender：全部 widget 节点按文档顺序摘出（含已挂载卡片）', () => {
    const a = stubWidgetNode('mermaid', 'k1', false);
    const b = stubWidgetNode('svg', 'k2', false);
    const c = stubWidgetNode('echarts', 'k3', true);
    const parked = parkWidgetsForRerender(stubRoot([a, b, c]));
    assert.deepEqual(parked, [a, b, c], '按文档顺序摘出（已挂载卡也摘，innerHTML 重建后按 key 复用）');
    assert.equal(a.removed && b.removed && c.removed, true, '摘出文档（innerHTML 覆盖销毁不到）');
    assert.deepEqual(parkWidgetsForRerender(null), []);
});

test('restoreParkedWidgets：流式期间 pending 占位无条件复用（保住 loading 动画）', () => {
    const old1 = stubWidgetNode('mermaid', 'k1', false);
    const old2 = stubWidgetNode('svg', 'k2', false);
    const parked = parkWidgetsForRerender(stubRoot([old1, old2]));
    // 新槽位 key 全不同——模拟流式期间源码增长导致 hash 变化；pending 按序匹配不受影响
    const slotA = stubWidgetNode('mermaid', 'k-new1', false);
    const slotB = stubWidgetNode('svg', 'k-new2', false);
    const slotC = stubWidgetNode('html', 'k-new3', false);
    const ready = stubWidgetNode('html', 'kr', true);
    const moved = restoreParkedWidgets(parked, stubRoot([slotA, slotB, slotC, ready]), {streaming: true});
    assert.equal(moved, 2);
    assert.equal(slotA.replacedWith, old1, '按序：第一块回第一槽');
    assert.equal(slotB.replacedWith, old2, '第二块回第二槽');
    assert.equal(slotC.replacedWith, null, '多出的新槽位不动（末帧带完整源码重渲染）');
    assert.equal(ready.replacedWith, null, '已挂载的槽不参与');
});

test('restoreParkedWidgets：已挂载卡只在 key 没变时复用，key 变了让位给新占位', () => {
    const keptCard = stubWidgetNode('echarts', 'k-stable', true);
    const grownCard = stubWidgetNode('echarts', 'k-old', true);
    const parked = parkWidgetsForRerender(stubRoot([keptCard, grownCard]));
    // 槽 1 源码没变（模型在围栏外继续写字）→ 复用卡片免重渲染；
    // 槽 2 源码变了（流式围栏继续增长）→ 旧卡丢弃，保留带新源码的新占位
    const stableSlot = stubWidgetNode('echarts', 'k-stable', false);
    const grownSlot = stubWidgetNode('echarts', 'k-new', false);
    const moved = restoreParkedWidgets(parked, stubRoot([stableSlot, grownSlot]), {streaming: true});
    assert.equal(moved, 1);
    assert.equal(stableSlot.replacedWith, keptCard, 'key 相同：卡片跨帧存活');
    assert.equal(grownSlot.replacedWith, null, 'key 变了：新占位留下供重新挂载');
});

test('restoreParkedWidgets：轮结束只复用 key 没变的已挂载卡，pending 占位让位给最终源码', () => {
    const keptCard = stubWidgetNode('echarts', 'k-final', true);
    const oldPending = stubWidgetNode('mermaid', 'k1', false);
    const parked = parkWidgetsForRerender(stubRoot([keptCard, oldPending]));
    const stableSlot = stubWidgetNode('echarts', 'k-final', false);
    const freshSlot = stubWidgetNode('mermaid', 'k-new', false);
    const moved = restoreParkedWidgets(parked, stubRoot([stableSlot, freshSlot]), {streaming: false});
    assert.equal(moved, 1);
    assert.equal(stableSlot.replacedWith, keptCard, 'key 相同的卡片直接留下，不重渲染');
    assert.equal(freshSlot.replacedWith, null, 'pending 占位不复用：新占位带最终源码供 mountCard');
});

test('restoreParkedWidgets：多出的旧节点被丢弃，空 parked / 非法输入安全返回 0', () => {
    const old1 = stubWidgetNode('svg', 'k1', false);
    const old2 = stubWidgetNode('svg', 'k2', false);
    const parked = parkWidgetsForRerender(stubRoot([old1, old2]));
    const onlySlot = stubWidgetNode('svg', 'k-new', false);
    assert.equal(restoreParkedWidgets(parked, stubRoot([onlySlot]), {streaming: true}), 1, '只移植一个');
    assert.equal(onlySlot.replacedWith, old1);
    assert.equal(restoreParkedWidgets([], stubRoot([stubWidgetNode('svg', 'k', false)])), 0);
    assert.equal(restoreParkedWidgets(null, null), 0);
});

test('restoreParkedWidgets：流式复用 pending 占位时源码同步到当前帧（echarts 流式挂载的读源）', () => {
    // 旧占位冻结在首帧半截源码会让流式渲染永远读不到完整 JSON
    const oldPending = stubWidgetNode('echarts', 'k-first', false, '{"series":[{"type":"bar"');
    const parked = parkWidgetsForRerender(stubRoot([oldPending]));
    const freshSlot = stubWidgetNode('echarts', 'k-full', false, '{"series":[{"type":"bar","data":[1]}]}');
    const moved = restoreParkedWidgets(parked, stubRoot([freshSlot]), {streaming: true});
    assert.equal(moved, 1);
    assert.equal(freshSlot.replacedWith, oldPending, '节点身份保留（loading 动画连续）');
    assert.equal(
        oldPending.querySelector('.ai-widget-src code').textContent,
        '{"series":[{"type":"bar","data":[1]}]}',
        '源码同步到当前帧',
    );
    assert.equal(oldPending.getAttribute('data-widget-key'), 'k-full', 'key 随源码一起更新');
});

test('接线：流式重渲染按 park → innerHTML → restore(带 streaming) → enhanceWidgets 保活', () => {
    const src = readFileSync(new URL('../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const parkAt = src.indexOf('const parked = parkWidgetsForRerender(md);');
    assert.ok(parkAt > 0, '摘出在 innerHTML 覆盖之前');
    // D 类收口后渲染走 ui 端口：md.innerHTML = ctx.ui.renderMarkdown(content, …)
    // （实参随分支变：延迟高亮 / 高亮缓存 / 禁用配图的 visualOff，这里只认调用前缀）
    const writeAt = src.indexOf('md.innerHTML = ctx.ui.renderMarkdown(', parkAt);
    assert.ok(writeAt > parkAt, 'innerHTML 覆盖在摘出之后');
    const restoreAt = src.indexOf('restoreParkedWidgets(parked, md, {streaming: !!streaming});', writeAt);
    assert.ok(restoreAt > writeAt, '移植在覆盖之后；streaming 决定 pending 占位是否复用');
    const enhanceAt = src.indexOf('enhanceWidgets(md, {', restoreAt);
    assert.ok(enhanceAt > restoreAt, '统一增强在移植之后（mountCard 作用于占位）');
});
