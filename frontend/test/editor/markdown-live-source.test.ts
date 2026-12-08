import assert from 'node:assert/strict';
import test from 'node:test';
import MarkdownIt from 'markdown-it';
import markdownItKatex from '@vscode/markdown-it-katex';
import {revealMarkdownLiveSyntax, normalizeLiveWhitespace} from '../../src/editor/views/markdown-live-dom.ts';
import {markdownSourceChange, markdownSourceOffset, markdownSourcePosition, markdownSourceSpans} from '../../src/editor/views/markdown-live-source.ts';
import {projectMarkdownLiveBlock, projectMarkdownLiveCell, type LiveMarkdownNode} from '../../src/editor/views/markdown-live-format.ts';
import {markdownTableCellChange, markdownTableCellRows} from '../../src/editor/views/markdown-live-table-source.ts';

// 与共享渲染器同一套插件面（core/render/markdown.ts）：行内/块公式投影依赖 math_inline token
const katexPlugin: any = (markdownItKatex as any).default || markdownItKatex;
const parser = new MarkdownIt({html: true, linkify: true}).use(katexPlugin, {throwOnError: false});
const project = (source: string) => projectMarkdownLiveBlock(source, raw => parser.parse(raw, {}));
const sourceText = (node: LiveMarkdownNode): string => typeof node === 'string' ? node : node.children.map(sourceText).join('');

test('即时编辑保留渲染块之间的空行、引用定义和末尾换行', () => {
    const text = '# 中文\n\n[ref]: ./a.md\n\n第二段\n';
    const spans = markdownSourceSpans(text, [{start: 0, end: 1}, {start: 4, end: 5}]);
    assert.deepEqual(spans.map(({start, end, block}) => [text.slice(start, end), block]), [
        ['# 中文', 0], ['\n\n[ref]: ./a.md\n\n', null], ['第二段', 1], ['\n', null],
    ]);
    assert.equal(text.slice(spans[0].start, spans[2].end), '# 中文\n\n[ref]: ./a.md\n\n第二段');
});

test('空文档和无来源的预览块可回到原文', () => {
    assert.deepEqual(markdownSourceSpans('', []), [{start: 0, end: 0, block: null}]);
    assert.deepEqual(markdownSourceSpans('原文', [{start: 0, end: 7}]), [{start: 0, end: 2, block: null}]);
});

test('新段落的光标位于分段空行中时，空行保持隐藏', () => {
    let revealed = false;
    const marker = {
        dataset: {liveStart: '0', liveEnd: '0'},
        textContent: '',
        classList: {
            contains: () => false,
            toggle: (_name: string, show: boolean) => { revealed = show; },
        },
    };
    const block = {querySelectorAll: () => [marker]} as unknown as HTMLElement;
    for (const [raw, expected] of [['\n'.repeat(47), false], ['## ', true]] as const) {
        marker.textContent = raw;
        marker.dataset.liveEnd = String(raw.length);
        revealMarkdownLiveSyntax(block, 2);
        assert.equal(revealed, expected);
    }
});

test('中文组字提交只替换发生变化的源码范围', () => {
    assert.deepEqual(markdownSourceChange('**你好**', '**你好世界**'), {start: 4, end: 4, insert: '世界'});
    assert.deepEqual(markdownSourceChange('第一段\n\n第二段', '第一段\n\n新段'), {start: 5, end: 7, insert: '新'});
    assert.deepEqual(markdownSourceChange('原文', '原文'), {start: 2, end: 2, insert: ''});
    assert.deepEqual(markdownSourcePosition('# 中文\n\n😀字', 8), {row: 2, column: 2});
    assert.equal(markdownSourceOffset('# 中文\n\n😀字', 2, 2), 8);
});

test('编辑节点包含语义样式，同时保留原始 Markdown 字符与顺序', () => {
    const cases = [
        ['## **标题** ###', 'h2'], ['标题\n===', 'h1'],
        ['***粗斜***、~~删除~~ 和 `` a ` b ``', 'p'],
        ['前缀 [链接 **加粗**](./a.md "标题") 后缀', 'p'],
        ['第一行  \n第二行', 'p'], ['> 引用 **加粗**', 'blockquote'],
        ['+ 第一项\n+ **第二项**\n+ ', 'ul'], ['3. 项目\n4. 另一项', 'ol'],
    ];
    for (const [source, tag] of cases) {
        const tree = project(source);
        assert.ok(tree && typeof tree !== 'string', source);
        assert.equal(tree.tag, tag);
        assert.equal(sourceText(tree), source);
    }
    const bold = project('**粗体**后');
    assert.deepEqual(bold, {tag: 'p', children: [
        {tag: 'strong', inline: true, children: [{tag: 'syntax', children: ['**']}, '粗体', {tag: 'syntax', children: ['**']}]},
        '后',
    ]});
});

test('下一标题前的空行归入列表范围时，编辑仍保留列表排版和换行', () => {
    const text = [
        '## 功能', '',
        '- 树视图 / 代码视图 / 文本视图',
        '- 文件侧边栏（列表视图与文件树视图）',
        '- 自动换行、格式化、右键菜单', '', '## 代码块',
    ].join('\n');
    const token = parser.parse(text, {}).find(token => token.type === 'bullet_list_open');
    assert.ok(token?.map);
    const [startLine, endLine] = token.map;
    const span = markdownSourceSpans(text, [{start: startLine, end: endLine}]).find(span => span.block === 0);
    assert.ok(span);
    const raw = text.slice(span.start, span.end);
    assert.ok(raw.endsWith('\n'));
    for (const source of [raw, raw.trimEnd() + '\n- \n', raw + '  \n\t']) {
        const list = project(source);
        assert.ok(list && typeof list !== 'string', JSON.stringify(source));
        assert.equal(list.tag, 'ul');
        assert.equal(sourceText(list), source);
    }
    assert.equal(project(raw + '\n后续正文'), undefined);
});

test('即时编辑和预览一样用 br 显示硬换行，软换行保留为文本', () => {
    const source = '软\n换  \n硬\\\n折';
    const paragraph = project(source);
    assert.ok(paragraph && typeof paragraph !== 'string');
    assert.equal(sourceText(paragraph), source);
    assert.deepEqual(paragraph.children, [
        '软', '\n', '换',
        {tag: 'syntax', children: ['  \n']}, {tag: 'br', children: []}, '硬',
        {tag: 'syntax', children: ['\\\n']}, {tag: 'br', children: []}, '折',
    ]);
});

test('多行引用保留每行 > 标记、缩进与软硬换行', () => {
    const cases = [
        '> 第一行\n> 第二行',
        '>第一行\n>第二行',
        '> 第一行  \n> 第二行',
        '> 第一行\n>\n> 第二段',
    ];
    for (const source of cases) {
        const tree = project(source);
        assert.ok(tree && typeof tree !== 'string', source);
        assert.equal(tree.tag, 'blockquote', source);
        assert.equal(sourceText(tree), source, source);
        // 每行的 `>` 标记都在 syntax 节点里，正文都在 p 里
        const ps = tree.children.filter((child): child is LiveMarkdownNode & {tag: string} =>
            typeof child !== 'string' && child.tag === 'p');
        assert.ok(ps.length >= 1, source);
    }
    // 段间空行的标记以原文切片进 syntax
    const two = project('> 甲\n>\n> 乙');
    assert.ok(two && typeof two !== 'string');
    assert.equal(sourceText(two), '> 甲\n>\n> 乙');
    assert.equal(two.children.filter(c => typeof c !== 'string' && c.tag === 'p').length, 2);
});

test('下划线 <u> 标签按语法标记投影', () => {
    const source = '<u>下划线</u> 正文';
    const tree = project(source);
    assert.ok(tree && typeof tree !== 'string');
    assert.equal(sourceText(tree), source);
    assert.deepEqual(tree.children, [
        {tag: 'syntax', children: ['<u>']}, '下划线', {tag: 'syntax', children: ['</u>']}, ' 正文',
    ]);
});

test('行内公式按语法标记投影，激活时编辑 TeX 原文', () => {
    const source = '行内 $x^2+1$ 公式';
    const tree = project(source);
    assert.ok(tree && typeof tree !== 'string');
    assert.equal(sourceText(tree), source);
    assert.deepEqual(tree.children, [
        '行内 ', {tag: 'syntax', children: ['$']}, 'x^2+1', {tag: 'syntax', children: ['$']}, ' 公式',
    ]);
    // 单元格里的行内公式同一路径
    const cell = projectMarkdownLiveCell('$a^2$', raw => parser.parseInline(raw, {}));
    assert.ok(cell);
    assert.equal(sourceText(cell), '$a^2$');
});

test('复杂引用结构交回源码编辑', () => {
    // 标记后的额外缩进会被 markdown-it 剥掉，无法逐字符对齐，同样交回源码
    for (const source of ['> 引用\n> - 列表', '> > 嵌套引用', '> 引用\n续写行', '>  缩进正文\n> 续行']) {
        assert.equal(project(source), undefined, source);
    }
});

test('不能无损对齐的块交回原文编辑', () => {
    for (const source of ['```js\nfn()\n```', '<div>正文</div>', '文字 &amp; 符号', '第一段\n\n第二段', '- 清单\n  - 嵌套清单']) {
        assert.equal(project(source), undefined, source);
    }
});

test('表格定位保留对齐行、空格、转义竖线和未显示的多余列', () => {
    const source = '| 甲 | 乙 | 丙 |\n| :-- | :--: | --: |\n  一\\|二 | | 三 | 多余\n| 最后 |';
    const rows = markdownTableCellRows(source, 3);
    assert.deepEqual(rows.map(row => row.map(cell => source.slice(cell.start, cell.end))), [
        ['甲', '乙', '丙'], ['一\\|二', '', '三'], ['最后', '', ''],
    ]);
    const cell = rows[1][0];
    const change = markdownTableCellChange(source, cell, cell, '文 | 字\n下一行');
    const result = source.slice(0, cell.start) + change.text + source.slice(cell.end);
    assert.equal(result, source.replace('一\\|二', '文 \\| 字<br>下一行'));
    const secondColumn = rows[2][2];
    const appended = markdownTableCellChange(source, secondColumn, secondColumn, '补齐');
    assert.equal(source.slice(0, secondColumn.start) + appended.text, source + ' | 补齐 |');
    const tree = projectMarkdownLiveCell(change.text, raw => parser.parseInline(raw, {}));
    assert.ok(tree);
    assert.equal(sourceText(tree), change.text);
});

test('清空单列表头或无竖线的内容行时仍然保留单元格', () => {
    for (const source of ['标题 |\n| --- |\n内容', '| 标题\n| --- |\n内容']) {
        const rows = markdownTableCellRows(source, 1);
        for (const row of rows) {
            const [cell] = row;
            const change = markdownTableCellChange(source, cell, cell, '');
            const updated = source.slice(0, cell.start) + change.text + source.slice(cell.end);
            assert.equal(parser.parse(updated, {})[0]?.type, 'table_open', updated);
            assert.equal(markdownTableCellRows(updated, 1).length, 2);
        }
    }
});

test('省略行首竖线时首格仍可输入 Markdown 块标记', () => {
    const source = '甲 | 乙\n--- | ---\n丙 | 丁';
    const rows = markdownTableCellRows(source, 2);
    for (const [cell] of rows) {
        for (const text of ['# 标签', '- 条目', '> 引用', '[参考]: 文字']) {
            const change = markdownTableCellChange(source, cell, cell, text);
            const result = source.slice(0, cell.start) + change.text + source.slice(cell.end);
            const tokens = parser.parse(result, {});
            assert.equal(tokens[0]?.type, 'table_open', result);
            assert.equal(tokens.filter(token => token.type === 'tr_open').length, 2, result);
        }
    }
});

// —— normalizeLiveWhitespace：最小 DOM 桩（nodeType 3/1、childNodes、parentElement、remove） ——
type FakeNode = {
    nodeType: number;
    tagName?: string;
    textContent: string;
    childNodes: FakeNode[];
    parentElement: FakeNode | null;
    remove: () => void;
};
function tx(content: string): FakeNode {
    const node: FakeNode = {nodeType: 3, textContent: content, childNodes: [], parentElement: null, remove: () => {
        const siblings = node.parentElement!.childNodes;
        siblings.splice(siblings.indexOf(node), 1);
    }};
    return node;
}
function el(tag: string, ...children: (FakeNode | string)[]): FakeNode {
    const node: FakeNode = {nodeType: 1, tagName: tag, textContent: '', childNodes: [], parentElement: null, remove: () => {
        const siblings = node.parentElement!.childNodes;
        siblings.splice(siblings.indexOf(node), 1);
    }};
    for (const child of children) {
        const kid = typeof child === 'string' ? tx(child) : child;
        kid.parentElement = node;
        node.childNodes.push(kid);
    }
    return node;
}
const snap = (node: FakeNode): string => node.nodeType === 3
    ? `«${node.textContent}»`
    : `<${node.tagName!.toLowerCase()}>${node.childNodes.map(snap).join('')}</${node.tagName!.toLowerCase()}>`;
const normalize = (node: FakeNode) => normalizeLiveWhitespace(node as unknown as Node);

test('渲染 HTML 块间的换行空白删除，标签内文字不动', () => {
    const hero = el('DIV', '\n  ', el('H1', 'Title'), '\n  ', el('P', 'line one'), '\n', el('P', 'line two'), '\n');
    normalize(hero);
    assert.equal(snap(hero), '<div><h1>«Title»</h1><p>«line one»</p><p>«line two»</p></div>');
});

test('连续多个块间空白节点整组删除', () => {
    const block = el('DIV', el('P', 'a'), ' \n ', '  ', el('P', 'b'));
    normalize(block);
    assert.equal(snap(block), '<div><p>«a»</p><p>«b»</p></div>');
});

test('行内上下文的空白压成单个空格而不是删除', () => {
    const inline = el('P', el('B', '粗'), ' \n  ', '尾');
    normalize(inline);
    assert.equal(snap(inline), '<p><b>«粗»</b>« »«尾»</p>');
});

test('贴着块边界的空白删除（匿名块行首/行尾裁剪）', () => {
    const mixed = el('DIV', 'x', '  ', el('P', 'p'), '  ', 'y');
    normalize(mixed);
    assert.equal(snap(mixed), '<div>«x»<p>«p»</p>«y»</div>');
});

test('文本节点内的空白串折叠成一个空格，NBSP 不动', () => {
    const lines = el('P', '第一行\n  第二行');
    normalize(lines);
    assert.equal(snap(lines), '<p>«第一行 第二行»</p>');
    const nbsp = el('P', 'a  b');
    normalize(nbsp);
    assert.equal(snap(nbsp), '<p>«a  b»</p>');
});

test('文本节点内的连续空格折叠成一个空格', () => {
    const runs = el('P', 'a  b');
    normalize(runs);
    assert.equal(snap(runs), '<p>«a b»</p>');
});

test('pre/code/textarea 子树的空白保留', () => {
    const wrap = el('DIV', el('PRE', '\n  保留  \n'), '\n  ', el('CODE', 'a  b'), '\n  ', el('TEXTAREA', ' x\n'), '\n  ', el('P', 'x'));
    normalize(wrap);
    // PRE/P 是块级：贴着它们的空白删除；CODE 与 TEXTAREA 都是行内，之间的空白是词间空格
    assert.equal(snap(wrap), '<div><pre>«\n  保留  \n»</pre><code>«a  b»</code>« »<textarea>« x\n»</textarea><p>«x»</p></div>');
});

test('表格族元素之间的空白删除', () => {
    const table = el('TABLE', '\n', el('THEAD', '\n', el('TR', '\n', el('TH', '表头'), '\n')), '\n', el('TBODY', el('TR', el('TD', '格'), '\n')), '\n');
    normalize(table);
    assert.equal(snap(table), '<table><thead><tr><th>«表头»</th></tr></thead><tbody><tr><td>«格»</td></tr></tbody></table>');
});
