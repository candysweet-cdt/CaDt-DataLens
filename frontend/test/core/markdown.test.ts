// markdown 渲染层纯函数测试：mermaid 占位源码的 base64 编解码往返。
// 背景：DOMPurify 3.4.x 会整体丢弃属性值含换行的属性，mermaid 源码必含换行，
// 占位必须存 base64（无换行）才能在 sanitize 后存活——见 markdown.js 编解码注释。
// 用法：npm test（package.json 的 test 脚本里显式列出本文件）
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../_helpers/ui-browser.ts';

import {createCodeHighlightCache, decodeMermaidSource, encodeMermaidSource, slugifyHeading, createMarkdownRenderer, resolveHighlightLanguage, tableSourceSlice} from '../../src/core/render/markdown.ts';

test('长历史围栏可延迟着色，正文先完整转义，行号、别名、普通预览不受影响', () => {
    const source = 'const html = "<i>例子</i>";\nlet x = 1;';
    for (const numbered of [false, true]) {
        const {renderMarkdownCodeBlock} = createMarkdownRenderer({mdLineNumbers: () => numbered});
        const deferred = renderMarkdownCodeBlock(source, 'typescript', {deferCodeHighlight: true});
        assert.match(deferred, /data-ai-highlight="typescript"/);
        assert.match(deferred, /&lt;i&gt;例子&lt;\/i&gt;/);
        assert.match(deferred, /\nlet x = 1;/);
        assert.doesNotMatch(deferred, /<span|<i>/);
        assert.equal(deferred.includes('md-code-gutter'), numbered);
        assert.match(renderMarkdownCodeBlock(source, 'typescript', {}), /hljs-keyword/);
        assert.match(renderMarkdownCodeBlock('SELECT 1', 'mysql', {deferCodeHighlight: true}), /data-ai-highlight="sql"/);
        assert.doesNotMatch(renderMarkdownCodeBlock(source, 'no-such-lang', {deferCodeHighlight: true}), /data-ai-highlight/);
    }
});

test('CaDt 围栏：cadt / cdt 别名着色、中文与 HTML 转义、字符串内 //、未知语言纯文本', () => {
    const {renderMarkdownCodeBlock} = createMarkdownRenderer({mdLineNumbers: () => false});
    const source = 'fn show(self) {\n    print("数量 // 不是注释")\n    print("<a & b>")\n    print("a//b\\t\\"ok\\"\\\\") // tail\n}';
    for (const lang of ['cadt', 'cdt', 'CaDt']) {
        const html = renderMarkdownCodeBlock(source, lang, {});
        assert.match(html, /hljs-keyword/, lang + ' 应有关键字着色');
        assert.match(html, /hljs-title function_/, lang + ' 应标出函数名');
        assert.match(html, /hljs-built_in/, lang + ' 应标出 print');
        assert.match(html, /hljs-string/, lang + ' 应标出字符串');
        assert.match(html, /&lt;a &amp; b&gt;/, 'HTML 特殊字符必须转义');
        assert.ok(html.includes('数量 // 不是注释'), '字符串内的 // 保持原样');
        assert.match(html, /hljs-comment[^>]*>\/\/ tail/, '字符串外的 // 是注释');
        const text = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
        assert.equal(text.replace(/\n$/, ''), source, '去标签后原文必须逐字一致（复制不丢字符）');
    }
    const unclosed = renderMarkdownCodeBlock('print("open\nprint("ok")', 'cadt', {});
    assert.match(unclosed, /hljs-invalid/, '未闭合字符串应标非法');
    assert.match(unclosed, /hljs-string[^>]*>&quot;ok&quot;/, '下一行字符串应恢复');
    const unknown = renderMarkdownCodeBlock(source, 'no-such-lang-xyz', {});
    assert.doesNotMatch(unknown, /hljs-keyword|hljs-string/, '未知语言按纯文本兜底，不猜语言');
    assert.ok(unknown.includes('&lt;a &amp; b&gt;'));
});

test('远跳首帧前着色；原文、几何、选区保持且释放后不再改 DOM', t => {
    inBrowser(t, ['./src/core/render/markdown.ts'], async (api, check) => {
        const {renderMarkdownCodeBlock} = api.createMarkdownRenderer();
        const host = document.createElement('section');
        host.style.cssText = 'height:120px;width:460px;overflow:auto';
        document.body.append(host);
        const source = 'const html = "<b>保留原文</b>";\nlet x = 1;';
        host.innerHTML = [0, 1, 2, 3].map(() => '<div style="height:1700px"></div>' +
            renderMarkdownCodeBlock(source, 'ts', {deferCodeHighlight: true})).join('');
        const blocks = host.querySelectorAll('code');
        const highlighter = api.observeCodeHighlights(host);
        blocks.forEach(block => highlighter.observe(block));
        const height = host.scrollHeight;
        const jump = (index: number) => {
            const block = blocks[index];
            host.scrollTop += block.getBoundingClientRect().top - host.getBoundingClientRect().top - 12;
            // 真实 scroll 事件也在本帧 rAF 前；显式派发用于 headless 虚拟时钟的同步检查。
            host.dispatchEvent(new Event('scroll'));
            return block;
        };
        const target = jump(1);
        check(target.querySelector('.hljs-keyword') && target.textContent === source, '跳转同步着色而不改原文');
        check(host.scrollHeight === height && target.getBoundingClientRect().top - host.getBoundingClientRect().top === 12, '高度及落点不变');
        const selection = document.getSelection()!;
        selection.selectAllChildren(blocks[2]);
        const selected = jump(2);
        check(!selected.querySelector('.hljs-keyword') && selection.toString() === source, '保留正在操作的选区');
        selection.removeAllRanges();
        document.dispatchEvent(new Event('selectionchange'));
        check(selected.querySelector('.hljs-keyword') && selected.textContent === source, '选区结束补色且不改原文');
        highlighter.disconnect();
        check(!jump(3).querySelector('.hljs-keyword'), '释放后不再处理滚动');
    });
});

test('流式着色缓存按语言及完整原文复用，等长修改不命中，且限制总大小', () => {
    const highlightCache = createCodeHighlightCache();
    const {renderMarkdownCodeBlock} = createMarkdownRenderer({mdLineNumbers: () => true});
    const a = 'const a = "<em>字</em>";\n// 结尾不变';
    const b = a.replace('const', 'while');
    const first = renderMarkdownCodeBlock(a, 'typescript', {});
    assert.equal(renderMarkdownCodeBlock(a, 'typescript', {highlightCache}), first);
    assert.equal(renderMarkdownCodeBlock(a, 'typescript', {highlightCache}), first);
    assert.notEqual(renderMarkdownCodeBlock(b, 'typescript', {highlightCache}), first);
    assert.equal(renderMarkdownCodeBlock(b, 'typescript', {highlightCache}), renderMarkdownCodeBlock(b, 'typescript', {}));
    assert.equal(renderMarkdownCodeBlock(a, 'xml', {highlightCache}), renderMarkdownCodeBlock(a, 'xml', {}));

    let count = 0;
    const render = () => { count++; return 'x'.repeat(300 * 1024); };
    highlightCache('ts', 'fits', render);
    highlightCache('ts', 'too much', render);
    highlightCache('ts', 'fits', render);
    highlightCache('ts', 'too much', render);
    assert.equal(count, 3);
});

test('mermaid 源码 base64 往返无损（含中文与特殊符号）', () => {
    const cases = [
        'graph TD\nA-->B',
        'graph TD\n  A[开始] --> B{判断}\n  B -->|是| C[成功]',
        'sequenceDiagram\n participant 甜澄\n 甜澄->>AI: 你好',
        '',
    ];
    for (const src of cases) {
        assert.equal(decodeMermaidSource(encodeMermaidSource(src)), src);
    }
});

test('编码结果不含换行（DOMPurify 剥换行属性问题的回归护栏）', () => {
    for (const src of ['a\nb\nc', '\n', 'graph TD\nT1[标签\n带换行]']) {
        const encoded = encodeMermaidSource(src);
        assert.ok(!/[\r\n]/.test(encoded), '编码值不应含换行: ' + JSON.stringify(encoded));
    }
});

// 内置 docs/tutorial.md 目录里的锚点必须能命中标题生成的 id，否则点击目录没反应。
test('slugifyHeading 生成 GitHub 风格锚点，匹配内置教程目录', () => {
    const cases = [
        ['1. 搜索排除表 search-ignore', '1-搜索排除表-search-ignore'],
        ['2. 生命周期钩子', '2-生命周期钩子'],
        ['3. JSONPath 查询', '3-jsonpath-查询'],
        ['4. 便签定位点', '4-便签定位点'],
        ['5. 命令行定位', '5-命令行定位'],
        ['6. 认知索引', '6-认知索引'],
    ];
    for (const [heading, expected] of cases) {
        assert.equal(slugifyHeading(heading), expected);
    }
});

test('slugifyHeading 去标点、空白转连字符、保留中文与 Unicode 字母', () => {
    assert.equal(slugifyHeading('  Hello, World!  '), 'hello-world');
    assert.equal(slugifyHeading('A/B: C'), 'ab-c');
    assert.equal(slugifyHeading(''), '');
});

// 原始 HTML 的渲染开关按上下文分：用户文档（编辑器预览 / 阅读 / 导出）放行，
// AI 回复与应用消息继续转义（不可信内容不执行标签）。README 的徽章块靠这条才能显示。
test('env.allowHtml 才渲染原始 HTML；默认仍整体转义', () => {
    const md = createMarkdownRenderer().markdownRenderer;
    const block = '<div align="center"><img src="https://x/y.svg" alt="logo"></div>';
    assert.match(md.render(block, {allowHtml: true}), /<div align="center">/);
    assert.match(md.render(block, {allowHtml: true}), /<img src="https:\/\/x\/y.svg"/);
    assert.ok(!md.render(block, {}).includes('<div'), '未放行时不应产出标签');
    assert.match(md.render(block, {}), /&lt;div align=&quot;center&quot;&gt;/);
    // 行内 HTML 走另一条规则：只改块级规则会让它在正文里漏出来
    const inline = '状态 <b>通过</b> 与 <span class="x">标记</span>';
    assert.match(md.render(inline, {allowHtml: true}), /<b>通过<\/b>/);
    assert.ok(!md.render(inline, {}).includes('<b>'));
    assert.match(md.render(inline, {}), /&lt;b&gt;通过&lt;\/b&gt;/);
});

// 表格「复制原始 Markdown」：env.aiTableCopy 打开时，table_open 用 token.map 从原文切片，
// base64 后存进 data-md-table（含换行源码必须能活过 DOMPurify——明文会被整丢，见文件头）。
// 不开开关（阅读模式 / 预览）输出必须字节不变，表格不带该属性、前端不会长按钮。
// 注：Node 下 DOMPurify 无 window 不可用（renderMarkdownHtml 走 sanitize），
// 与上方 allowHtml 测试同口径直测 markdownRenderer.render；base64 无换行已由
// 上方「编码结果不含换行」用例钉住，data-* 属性默认放行（data-ai-src 同款先例）。
test('aiTableCopy 打开时表格带 data-md-table，解码即原始管道语法（含对齐/加粗/转义）', () => {
    const md = createMarkdownRenderer().markdownRenderer;
    const src = [
        '前文一段。',
        '',
        '| 名称 | 值 | 备注 |',
        '| :--- | ---: | :---: |',
        '| **甲** | `x|y` | a\\|b |',
        '| 乙 | 2 | 丙 |',
        '',
        '后文。',
    ].join('\n');
    const html = md.render(src, {aiTableCopy: true, src});
    const m = /<table[^>]*\bdata-md-table="([^"]+)"/.exec(html);
    assert.ok(m, '打开 aiTableCopy 后表格必须带 data-md-table（现 HTML: ' + html.slice(0, 400) + '）');
    assert.ok(!/[\r\n]/.test(m[1]), 'data-md-table 值不得含换行（会被 DOMPurify 整丢）');
    assert.equal(decodeMermaidSource(m[1]), [
        '| 名称 | 值 | 备注 |',
        '| :--- | ---: | :---: |',
        '| **甲** | `x|y` | a\\|b |',
        '| 乙 | 2 | 丙 |',
    ].join('\n'));
});

test('不开 aiTableCopy 时表格不带 data-md-table（共享层隔离：阅读模式/预览字节不变）', () => {
    const md = createMarkdownRenderer().markdownRenderer;
    const src = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    const off = md.render(src, {});
    assert.ok(!off.includes('data-md-table'), '未开开关不得注入 data-md-table');
    const on = md.render(src, {aiTableCopy: true, src});
    assert.ok(on.includes('data-md-table'), '开开关必须注入 data-md-table');
    // 末尾空行不进切片：原文带尾换行时解码结果不带尾换行
    const m = /data-md-table="([^"]+)"/.exec(md.render(src + '\n', {aiTableCopy: true, src: src + '\n'}));
    assert.ok(m);
    assert.equal(decodeMermaidSource(m[1]), src);
});

// hljs common 子集缺 dockerfile / powershell（模型最爱输出的两种）：补注册后必须产出 hljs span，
// 否则整块走纯文本兜底、没有任何颜色。别名归一（mysql→sql 等）同理。
test('dockerfile / powershell 等补注册语言的代码块带 hljs span', () => {
    const {renderMarkdownCodeBlock} = createMarkdownRenderer();
    const cases: Array<[string, string]> = [
        ['dockerfile', 'FROM golang:1.26\nWORKDIR /app'],
        ['powershell', '$files = Get-ChildItem -Path .'],
        ['ps1', 'Write-Host "hi"'],
        ['docker', 'FROM alpine'],
        ['elixir', 'defmodule M do\nend'],
        ['haskell', 'main = putStrLn "hi"'],
        ['scala', 'object Main { }'],
        ['nginx', 'server { listen 80; }'],
    ];
    for (const [lang, code] of cases) {
        const html = renderMarkdownCodeBlock(code, lang, {});
        assert.ok(/<span class="hljs-/.test(html), lang + ' 应产出 hljs span，实际: ' + html.slice(0, 160));
    }
});

test('resolveHighlightLanguage：大小写不敏感、别名归一、未知语言返回空串', () => {
    assert.equal(resolveHighlightLanguage('Go'), 'go');
    assert.equal(resolveHighlightLanguage('PYTHON'), 'python');
    assert.equal(resolveHighlightLanguage('PowerShell'), 'powershell');
    assert.equal(resolveHighlightLanguage('cadt'), 'cadt');
    assert.equal(resolveHighlightLanguage('cdt'), 'cdt');
    assert.equal(resolveHighlightLanguage('mysql'), 'sql');
    assert.equal(resolveHighlightLanguage('sqlite'), 'sql');
    assert.equal(resolveHighlightLanguage('conf'), 'ini');
    assert.equal(resolveHighlightLanguage('vue'), 'xml');
    // hljs 自带别名（golang/ts）getLanguage 直接命中，归一函数原样返回，highlight 时 hljs 自己解析别名
    assert.equal(resolveHighlightLanguage('golang'), 'golang');
    assert.equal(resolveHighlightLanguage('ts'), 'ts');
    assert.equal(resolveHighlightLanguage('unknownlangxyz'), '');
    assert.equal(resolveHighlightLanguage(''), '');
});

test('别名语言的代码块经归一后上色（mysql→sql）', () => {
    const {renderMarkdownCodeBlock} = createMarkdownRenderer();
    const html = renderMarkdownCodeBlock('SELECT * FROM t WHERE id = 1;', 'mysql', {});
    assert.ok(/<span class="hljs-/.test(html), 'mysql 应归一到 sql 上色，实际: ' + html.slice(0, 160));
    // 语言类名仍用原文，信息条显示模型写的语言名
    assert.ok(html.includes('language-mysql'), 'langClass 应保留原文: ' + html.slice(0, 160));
});

// CJK 友好强调（markdown-it-cjk-friendly）：`**` 紧贴全角标点时仍是加粗。
// 起因：真实对话里「我选**《虞美人·春花秋月何时了》**。」整段原样露出星号——纯 CommonMark 的
// flanking 规则要求开侧 `**` 后面不是标点（或前面是空白/标点），汉字+《 两条都不满足。
// 插件只放宽 `*` 的判定；`_`、行内代码、围栏与纯英文输入的行为不变。
test('CJK 友好强调：紧贴全角标点的 * 仍能加粗（开侧/闭侧/引号/链接内）', () => {
    const md = createMarkdownRenderer().markdownRenderer;
    const cases: Array<[string, string]> = [
        ['我选**《虞美人》**，它写于', '我选<strong>《虞美人》</strong>，它写于'],
        ['**这些星号原样显示。**都是因为这个句子。', '<strong>这些星号原样显示。</strong>都是因为这个句子。'],
        ['中文**（x）**中文', '中文<strong>（x）</strong>中文'],
        ['中文**粗体。**中文', '中文<strong>粗体。</strong>中文'],
        ['中文 *斜体（x）*中文', '中文 <em>斜体（x）</em>中文'],
        ['链接 [**《x》**](https://example.com)', '链接 <a href="https://example.com" target="_blank" rel="noopener noreferrer"><strong>《x》</strong></a>'],
    ];
    for (const [input, expected] of cases) {
        assert.equal(md.renderInline(input), expected, input);
    }
    assert.equal(md.renderInline('我选**"虞美人"**。它写于'), '我选<strong>&quot;虞美人&quot;</strong>。它写于');
});

test('CJK 友好强调不越界：_ 保持原样，行内代码/围栏/纯英文与算式不受影响', () => {
    const md = createMarkdownRenderer().markdownRenderer;
    // `_` 走 canSplitWord=false，不享用放宽：snake_case 与中文下划线加粗都维持 CommonMark 结果
    assert.equal(md.renderInline('中文__下划线（x）__中文'), '中文__下划线（x）__中文');
    assert.equal(md.renderInline('foo_bar_baz'), 'foo_bar_baz');
    assert.equal(md.renderInline('行内代码 `**不渲染**` 与**粗体（x）**'), '行内代码 <code>**不渲染**</code> 与<strong>粗体（x）</strong>');
    assert.equal(md.renderInline('算式 a * b * c = d'), '算式 a * b * c = d');
    assert.equal(md.renderInline('a**b**c'), 'a<strong>b</strong>c');
    assert.ok(!md.render('```\n中文**《x》**\n```', {}).includes('<strong>'), '围栏代码里的星号仍是原文');
});

test('tableSourceSlice 按 0 基行范围切片，越界钳制、空范围返回空串', () => {
    const src = 'l0\nl1\nl2\nl3';
    assert.equal(tableSourceSlice(src, 1, 3), 'l1\nl2');
    assert.equal(tableSourceSlice(src, 0, 99), src);
    assert.equal(tableSourceSlice(src, -2, 2), 'l0\nl1');
    assert.equal(tableSourceSlice(src, 2, 2), '');
    assert.equal(tableSourceSlice(src, 3, 1), '');
    assert.equal(tableSourceSlice('', 0, 1), '');
});
