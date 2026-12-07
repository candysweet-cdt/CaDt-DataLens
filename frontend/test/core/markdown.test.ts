// markdown 渲染层纯函数测试：mermaid 占位源码的 base64 编解码往返。
// 背景：DOMPurify 3.4.x 会整体丢弃属性值含换行的属性，mermaid 源码必含换行，
// 占位必须存 base64（无换行）才能在 sanitize 后存活——见 markdown.js 编解码注释。
// 用法：npm test（package.json 的 test 脚本里显式列出本文件）
import test from 'node:test';
import assert from 'node:assert/strict';

import {decodeMermaidSource, encodeMermaidSource, slugifyHeading, createMarkdownRenderer} from '../../src/core/render/markdown.ts';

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
