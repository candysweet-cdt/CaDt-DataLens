import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import MarkdownIt from 'markdown-it';
import markdownItKatex from '@vscode/markdown-it-katex';
import {revealMarkdownLiveSyntax, normalizeLiveWhitespace} from '../../src/editor/views/markdown-live-dom.ts';
import {markdownSourceChange, markdownSourceOffset, markdownSourcePosition, markdownSourceSpans} from '../../src/editor/views/markdown-live-source.ts';
import {projectMarkdownLiveBlock, projectMarkdownLiveCell, type LiveMarkdownNode} from '../../src/editor/views/markdown-live-format.ts';
import {editLiveTable, markdownTableCellChange, markdownTableCellRows} from '../../src/editor/views/markdown-live-table-source.ts';

test('表格结构编辑保留转义、对齐和隐藏列，拒绝缩掉有内容的格子', () => {
    const raw = '甲 | 乙\n:--- | ---:\na\\|b | 二 | 隐藏\n三 | 四';
    const at = {row: 1, column: 0};
    const moved = editLiveTable(raw, at, 'right');
    assert.equal(moved.text, '| 乙 | 甲 |\n| ---: | :--- |\n| 二 | a\\|b | 隐藏 |\n| 四 | 三 |');
    assert.equal(moved.column, 1);
    assert.throws(() => editLiveTable(raw, at, 'resize', {rows: 2, columns: 2}), /丢失/);
    assert.throws(() => editLiveTable(raw, at, 'resize', {rows: 3, columns: 1}), /丢失/);
    assert.throws(() => editLiveTable(raw, at, 'left'), /边界/);
    assert.throws(() => editLiveTable(raw, at, 'up'), /隐藏列/);
    for (const command of ['above', 'below', 'before', 'after', 'up', 'down', 'delete-row', 'delete-column', 'format']) {
        const patch = editLiveTable(raw, ['up', 'delete-row'].includes(command) ? {row: 2, column: 0} : at, command);
        assert.equal(parser.parse(patch.text, {})[0]?.type, 'table_open', command);
        assert.match(patch.text, /隐藏/, command);
    }
});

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

// 从仓库内的 Ace、预览菜单渲染器和 md-live 入口贯通到 DOM；只使用内存会话与合成事件。
test('即时编辑入口：光标换块、命令后源码位置、列表、表格和中文连续编辑', t => {
    const css = ['base', 'components/overlays', 'app'].map(name =>
        readFileSync(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')).join('\n');
    inBrowser(t, ['./public/vendor/jsoneditor.min.js', './src/core/render/markdown.ts',
        './src/editor/menus/editor-export-menus.ts', './src/editor/views/editor-split-preview.ts',
        './src/editor/views/markdown-live-keys.ts', './src/core/theme/theme-model.ts',
        './src/core/ui/contextmenu.ts', './src/editor/menus/markdown-live-menu.ts',
        './src/shell/global-keydown.ts', './src/core/keymap.ts'], async (api, check) => {
        const engine = (window as any).ace;
        const editor = document.createElement('div');
        document.body.append(editor);
        const ace = engine.edit(editor);
        ace.session.setUseWorker(false);
        const md = api.createMarkdownRenderer();
        const menus = api.createEditorExportMenus(md);
        const failures: string[] = [];
        let observeNotice: ((message: string, isError: boolean) => void) | null = null;
        const scenario = async (name: string, text: string, run: (body: HTMLElement, live: any, preview: () => HTMLElement) => void | Promise<void>) => {
            const pane = document.createElement('section');
            pane.className = 'jsoneditor-pane active';
            pane.style.cssText = 'position:relative;display:block;width:650px;height:420px';
            document.body.append(pane);
            ace.setValue(text, -1);
            ace.session.getUndoManager().reset();
            const doc: any = {pane, path: 'D:/demo/note.md', format: {id: 'markdown', preview: true}, bases: {},
                editor: {aceEditor: ace, getText: () => ace.getValue(), setMode() {}}};
            const host = api.createEditorSplitPreview({...md, ...menus, file: doc,
                settings: {}, backend: {SaveDataURL: async () => { throw new Error('模拟保存失败'); }},
                applyReadOnlyToDoc() {}, updateStatus() {}, updateSearchState() {},
                flash(m: string, isError: boolean) { notices.push(m); observeNotice?.(m, isError); },
                renderMermaidBlocks() {}, resolveMarkdownImages() {}});
            const off = () => false;
            const onKey = api.createGlobalKeydown({
                keymap: api.createKeymap(), markdownLiveCommand: {dispatch: (e: KeyboardEvent) => api.dispatchMarkdownLiveKey(e, [doc])},
                isGlobalSearchOpen: off, shiftDoubleTap: {onKeyDown: off}, quickSwitch: {open: false}, palette: {isOpen: off},
                menuKeyMap: {}, isDialogOpen: off, isGitAvailable: off, isTypingTarget: () => true, isPlainTextEntryTarget: () => true,
            });
            try {
                notices.length = 0;
                host.enterMarkdownPreview(doc, 'md-live');
                check(doc.markdownLive && doc.previewBody.offsetWidth && doc.previewBody.contains(document.activeElement),
                    '挂载：' + notices.join() + ' ' + doc.previewBody.offsetWidth + ' ' + document.activeElement?.className);
                window.addEventListener('keydown', onKey, true);
                await run(doc.previewBody, doc.markdownLive, () => {
                    host.hideMarkdownPreview(doc);
                    host.enterMarkdownPreview(doc, 'preview');
                    return doc.previewBody;
                });
            } catch (error) {
                failures.push(name + '：' + (error as Error).message);
            } finally {
                window.removeEventListener('keydown', onKey, true);
                host.hideMarkdownPreview(doc);
                pane.remove();
                document.getSelection()!.removeAllRanges();
            }
        };
        const notices: string[] = [];
        const key = (key: string, extra: KeyboardEventInit = {}) => {
            const e = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...extra});
            document.activeElement!.dispatchEvent(e);
            return e.defaultPrevented;
        };
        const input = (data: string, inputType = 'insertText') => document.activeElement!.dispatchEvent(
            new InputEvent('beforeinput', {bubbles: true, cancelable: true, inputType, data}));
        const point = (el: Element, text: string, at: number) => {
            (el as HTMLElement).click();
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                if (n.textContent !== text) continue;
                document.getSelection()!.collapse(n, at);
                document.dispatchEvent(new Event('selectionchange'));
                return;
            }
            throw new Error('未找到文本：' + text);
        };
        const same = (expected: string) => check(ace.getValue() === expected, JSON.stringify(ace.getValue()));

        await scenario('行内语法与跨块', '## 标题\n\n开头 **加粗** 和 [链接](./a.md)\n\n末段', (body, live) => {
            point(body.querySelector('h2')!, '标题', 2);
            check(body.querySelector('h2')!.innerText === '标题', '标题不显示井号');
            check(key('ArrowRight') && live.currentSpan().start === 7, '段尾右键进入下一段');
            point(body.querySelector('strong')!, '加粗', 1);
            check(body.querySelector('strong')!.innerText === '**加粗**' && body.querySelector('a')!.innerText === '链接', '只展示光标所在行内标记');
            point(body.querySelector('a')!, '链接', 1);
            check(body.querySelector('strong')!.innerText === '加粗' && body.querySelector('a')!.innerText === '[链接](./a.md)', '链接目标随光标显隐');
            point(body.querySelector('p')!, '开头 ', 0);
            check(key('ArrowLeft') && live.currentSpan().start === 5, '跳过隐藏空行');
            same('## 标题\n\n开头 **加粗** 和 [链接](./a.md)\n\n末段');
        });
        // dispatchEvent 只触发分发，不会运行默认行为；放行的视觉行由 Chromium 原生 Selection 引擎移动。
        const verticalStep = (down: boolean, live: any, repeat = false) => {
            const crossed = key(down ? 'ArrowDown' : 'ArrowUp', {repeat});
            if (!crossed) {
                document.getSelection()!.modify('move', down ? 'forward' : 'backward', 'line');
                document.dispatchEvent(new Event('selectionchange'));
            }
            const pos = ace.getCursorPosition();
            check(live.currentSpan()?.start === ace.session.doc.positionToIndex(pos), 'Ace 未同步：' + JSON.stringify(pos));
            return {crossed, row: pos.row, column: pos.column};
        };
        const narrow = '## 标题抬头\n\n山川湖海云雨清风\n\n短\n\n山川湖海云雨清风\n\n' +
            '云开🍎春天到来又逢好时光'.repeat(4) + '\n\n明天见  \n再见面\n新的行\n\n最终段';
        await scenario('窄栏视觉行与记列', narrow, (body, live) => {
            const pane = body.closest<HTMLElement>('.jsoneditor-pane')!;
            // 扣除预览共用的左右留白后，八字首段应保持一行，长段仍需折行。
            pane.style.width = '267px';
            pane.style.height = '120px';
            point(body.querySelector('h2')!, '标题抬头', 3);
            check(!key('ArrowUp'), '文首不截获上键');
            const first = verticalStep(true, live);
            check(first.crossed && first.row === 2 && first.column > 1, '标题进入首段');
            check(verticalStep(true, live, true).column === 1, '短行收在行尾');
            check(verticalStep(true, live, true).column === first.column, '继续下移恢复原目标列');
            check(verticalStep(true, live).row === 8, '进入折行段');
            let rows = 0;
            for (; rows < 20; rows++) {
                const {crossed, row} = verticalStep(true, live, true);
                if (crossed) { check(row === 10, '离开折行段'); break; }
                check(row === 8, '折行中途不可跨块');
            }
            check(rows >= 2 && rows < 20, '窄栏应有多行：' + rows);
            for (const row of [11, 12]) {
                const move = verticalStep(true, live);
                check(!move.crossed && move.row === row, '段内硬/软换行交给浏览器：' + row);
            }
            check(verticalStep(true, live).row === 14 && !key('ArrowDown'), '尾段与文末');
            const scroller = body.parentElement!;
            const caret = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
            const box = scroller.getBoundingClientRect();
            check(scroller.scrollTop > 0 && caret.top >= box.top - 1 && caret.bottom <= box.bottom + 1, '尾段光标需可见');
            let last;
            for (let i = 0; i < 24; i++) {
                last = verticalStep(false, live, i > 0);
                if (last.row === 0) break;
            }
            check(last?.row === 0 && last.column === 6, '连续上移回到原标题列：' + JSON.stringify(last));
            check(!ace.session.getUndoManager().hasUndo(), '导航不产生撤销记录');
            same(narrow);
        });
        const mixed = '~~~js\nabcde\n123456\n~~~\n\n| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |\n\n末段';
        await scenario('代码与表格的上下键', mixed, (body, live) => {
            const code = body.querySelector('.md-live-fence-code')!;
            point(code, 'abcde\n123456', 1);
            const second = verticalStep(true, live);
            check(!second.crossed && second.row === 2, '围栏内移动保持原生');
            for (const row of [5, 7, 9, 7, 5, 2]) {
                const move = verticalStep(row > ace.getCursorPosition().row, live);
                check(move.crossed && move.row === row, '表格同列上下移动：' + JSON.stringify(move));
                if (row === 5 || row === 7) check(document.activeElement === body.querySelector(row === 5 ? 'th' : 'td'), '第一列');
            }
            same(mixed);
        });
        const blankFence = '开头\n\n~~~js\n\n两端留白\n\n~~~\n\n最后';
        await scenario('围栏两端空行', blankFence, (_body, live) => {
            check(verticalStep(true, live).row === 3, '进入空白行');
            const inner = verticalStep(true, live);
            check(!inner.crossed && inner.row === 4, '不能把含空行的围栏当一行跳过');
            check(verticalStep(true, live).row === 8, '越过闭合围栏');
            check(verticalStep(false, live).row === 4, '上移进最后一个视觉行');
            same(blankFence);
        });
        await scenario('活动空段可继续上下导航', '首段\n\n尾段', (body, live) => {
            point(body.querySelector('p')!, '首段', 2);
            key('Enter');
            const inserted = ace.getValue();
            check(verticalStep(true, live).row === 4, '空段下移');
            check(verticalStep(false, live).row === 0, '跨过隐藏分隔行');
            same(inserted);
        });
        await scenario('保留组字、修饰键、非空选区与只读行为', '首段\n\n尾段', body => {
            for (const opts of [{shiftKey: true}, {ctrlKey: true}, {altKey: true}, {metaKey: true}, {isComposing: true}]) {
                check(!key('ArrowDown', opts), '不应拦截 ' + JSON.stringify(opts));
            }
            body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
            check(!key('ArrowDown'), '组字中不截获');
            body.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: ''}));
            document.getSelection()!.selectAllChildren(body.querySelector('p')!);
            check(!key('ArrowDown'), '选区由浏览器处理');
            point(body.querySelector('p')!, '首段', 1);
            ace.setReadOnly(true);
            try { check(!key('ArrowDown'), '只读不截获'); }
            finally { ace.setReadOnly(false); }
            same('首段\n\n尾段');
        });
        await scenario('从源码进入即时编辑', '## 标题\n\n正文', (body, live) => {
            check(live.currentSpan()?.start === 3, '初始光标应在井号之后');
            input('新');
            same('## 新标题\n\n正文');
            check(body.querySelector('h2')?.innerText === '新标题', '输入不应破坏标题');
        });
        await scenario('从空白文档起笔', '', body => {
            for (const c of ['#', ' ', '开', '始']) input(c);
            same('# 开始');
            check(body.querySelector('h1')?.innerText === '开始', '边写边显示标题');
            key('Enter');
            input('下一段');
            same('# 开始\n\n下一段');
        });
        await scenario('段落分裂与硬换行', '甲乙\n\n下一段', body => {
            point(body.querySelector('p')!, '甲乙', 1);
            key('Enter');
            input('新');
            same('甲\n\n新乙\n\n下一段');
            const middle = body.querySelectorAll('p')[1];
            point(middle, '新乙', 2);
            key('Enter', {shiftKey: true});
            same('甲\n\n新乙  \n\n\n下一段');
            check(!body.querySelector('.md-live-source') && body.querySelector('p br'), '硬换行时不闪回源码');
            input('续行');
            same('甲\n\n新乙  \n续行\n\n下一段');
        });
        await scenario('引用段落', '> 开头', body => {
            point(body.querySelector('blockquote')!, '开头', 2);
            key('Enter');
            same('> 开头\n> ');
            check(body.querySelector('blockquote br'), '空引用行保持排版');
            key('Enter');
            input('正文');
            same('> 开头\n\n正文');
        });
        await scenario('源码边界', '~~~js\n~~~\n\n原文', body => {
            (body.querySelector('pre') as HTMLElement).click();
            input('new');
            same('~~~js\nnew\n~~~\n\n原文');
            input('!');
            same('~~~js\nnew!\n~~~\n\n原文');
        });
        await scenario('无选区加粗', '甲乙\n\n尾段', body => {
            point(body.querySelector('p')!, '甲乙', 1);
            check(key('b', {ctrlKey: true}), 'Ctrl+B');
            input('重');
            same('甲**重**乙\n\n尾段');
            check(body.querySelector('strong')?.textContent === '**重**', '标记完整');
            point(body.querySelectorAll('p')[1], '尾段', 2);
            input('。');
            same('甲**重**乙\n\n尾段。');
        });
        await scenario('后续代码和公式', '引言\n\n~~~js\nabc\n~~~\n\n$$\nx+y\n$$\n\n尾段', body => {
            point(body.querySelector('p')!, '引言', 2);
            input('新字');
            (body.querySelector('pre code') as HTMLElement).click();
            const code = body.querySelector('.md-live-fence-code')!;
            check(code.textContent === 'abc' && body.querySelector('.md-live-fence-lang')!.textContent === 'js', '围栏范围错位');
            point(code, 'abc', 3);
            input('!');
            (body.querySelector('.katex') as HTMLElement).click();
            check(body.querySelector('.md-live-math-code')?.textContent === 'x+y', '公式范围错位');
            same('引言新字\n\n~~~js\nabc!\n~~~\n\n$$\nx+y\n$$\n\n尾段');
        });
        for (const [marker, next] of [['- ', '- '], ['9) ', '10) '], ['- [x] ', '- [ ] ']]) {
            await scenario('列表 ' + marker, marker + '条目\n\n尾段', body => {
                const li = body.querySelector('li')!;
                const text = Array.from(li.childNodes).find(n => n.textContent?.endsWith('条目'))!.textContent!;
                point(li, text, text.length);
                key('Enter');
                same(marker + '条目\n' + next + '\n\n尾段');
                check(document.getSelection()!.anchorNode?.parentElement?.closest('li') === body.querySelectorAll('li')[1] ||
                    document.getSelection()!.anchorNode === body.querySelectorAll('li')[1], '光标未在空项');
                key('Enter');
                input('正文');
                same(marker + '条目\n\n正文\n\n尾段');
                check(body.querySelectorAll('li').length === 1 && body.querySelector('p')?.innerText === '正文', '应回到正文');
            });
        }
        const table = '| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |';
        await scenario('表格工具栏、快捷键与右键命中', table, (body, live) => {
            const host = body.closest('.md-preview-view')!;
            body.querySelector('td')!.click();
            const tool = (name: string) => host.querySelector<HTMLElement>('[aria-label="' + name + '"]')!;
            tool('居中对齐').click();
            check(getComputedStyle(body.querySelector('td')!).textAlign === 'center', '居中应反映在预览中');
            check(key('Enter', {ctrlKey: true}), '下方插入行');
            check(body.querySelectorAll('tr').length === 3, '新增行');
            input('新');
            check(key('ArrowUp', {altKey: true}), '上移行');
            check(body.querySelector('td')!.textContent === '新', '移动行后保持列');
            check(key('ArrowRight', {altKey: true}), '右移列');
            check(body.querySelectorAll('td')[1].textContent === '新', '移动列后保持行');
            check(key('Backspace', {ctrlKey: true, shiftKey: true}), '删除行');
            same('| 乙 | 甲 |\n| --- | :---: |\n| 二 | 一 |');
            tool('调整表格大小').click();
            check(host.querySelector('.md-table-picker')!.clientHeight > 100, '尺寸面板完整可见');
            tool('3 列 4 行').click();
            check(body.querySelectorAll('tr').length === 4 && body.querySelectorAll('th').length === 3, '网格调整尺寸');
            const box = body.querySelector('td')!.getBoundingClientRect();
            const menu = api.createContextMenu();
            api.createMarkdownLiveMenu({getCtxMenu: () => menu}).open({markdownLive: live}, box.left + 3, box.top + 3);
            const clickItem = (panel: HTMLElement, label: string) => {
                const item = Array.from(panel.querySelectorAll<HTMLElement>('.ctx-item'))
                    .find(item => item.querySelector('.mi-label')?.textContent === label);
                check(!!item, '找不到菜单项：' + label);
                item!.focus();
                item!.click();
            };
            clickItem(menu.rootEl(), '表格');
            clickItem(document.querySelector<HTMLElement>('.ctx-sub')!, '右侧插入列');
            check(body.querySelectorAll('th')[2].textContent === '甲', '右键指向第一列');
            tool('删除表格').click();
            same('');
            check(!host.querySelector('.md-table-tools'), '删除表格时卸载工具栏');
        });
        await scenario('表格导航与命令', table, body => {
            (body.querySelector('th') as HTMLElement).click();
            check(key('Tab') && document.activeElement === body.querySelectorAll('th')[1], 'Tab 只能移动一个单元格');
            check(key('Tab', {shiftKey: true}) && document.activeElement === body.querySelector('th'), 'Shift+Tab');
            check(!key('Tab', {shiftKey: true}), '首格允许离开');
            key('Enter');
            check(document.activeElement === body.querySelector('td'), 'Enter 下移');
            point(body.querySelector('td')!, '一', 1);
            key('b', {ctrlKey: true});
            input('新');
            same(table.replace('一', '一**新**'));
            key('Tab');
            check(!key('Tab'), '尾格允许离开');
        });
        await scenario('中文组字、撤销重做及只读', '首段\n\n尾段', async body => {
            point(body.querySelector('p')!, '首段', 2);
            body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
            check(!key('Enter', {isComposing: true}), '不吞组字确认');
            body.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: '中文'}));
            same('首段中文\n\n尾段');
            input('', 'historyUndo');
            await Promise.resolve();
            same('首段\n\n尾段');
            input('', 'historyRedo');
            await Promise.resolve();
            same('首段中文\n\n尾段');
            ace.setReadOnly(true);
            try { input('改'); key('Enter'); same('首段中文\n\n尾段'); }
            finally { ace.setReadOnly(false); }
        });
        for (const text of ['正文', '![图](demo.png)\n', '| 标题 |\n| --- |\n| 单元格 |\n\n', '<div>页脚</div>']) {
            await scenario('文末追加：' + text, text, (body, live) => {
                const bottom = body.getBoundingClientRect().bottom;
                body.dispatchEvent(new MouseEvent('click', {bubbles: true, clientY: bottom - 10}));
                same(text);
                check(live.currentSpan()?.start === text.length && body.lastElementChild!.classList.contains('md-live-active'), '点击底部定位');
                input('追加');
                same(text.trimEnd() + '\n\n追加');
                input('内容');
                same(text.trimEnd() + '\n\n追加内容');
            });
        }
        await scenario('短文下方留白与文末快捷键', '短文', body => {
            const scroll = body.parentElement!;
            scroll.dispatchEvent(new MouseEvent('click', {bubbles: true, clientY: scroll.getBoundingClientRect().bottom - 5}));
            check(!!body.querySelector('.md-live-gap.md-live-active'), '滚动容器空白应能定位');
            input('', 'deleteContentBackward');
            same('短文');
            check(key('End', {ctrlKey: true}), 'Ctrl+End');
            body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
            body.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: '中文'}));
            same('短文\n\n中文');
        });
        await scenario('右键快捷行', '内容', (_body, live) => {
            const menu = api.createContextMenu();
            api.createMarkdownLiveMenu({getCtxMenu: () => menu}).open({markdownLive: live}, 10, 10);
            const panel: HTMLElement = menu.rootEl();
            const buttons = panel.querySelectorAll<HTMLElement>('.menu-btn');
            check(buttons.length === 5, '快捷按钮缺失');
            for (const width of [360, 248]) {
                panel.style.width = width + 'px';
                check(panel.scrollWidth <= panel.clientWidth, '右键菜单横向溢出');
                for (const btn of buttons) check(btn.scrollWidth <= btn.clientWidth, '按钮被裁切');
            }
            menu.close();
        });
        await scenario('图片保存失败', '原文', async body => {
            point(body.querySelector('p')!, '原文', 2);
            const images = new DataTransfer();
            images.items.add(new File(['fixture'], 'demo.png', {type: 'image/png'}));
            // Chrome virtual time can advance a timeout before native FileReader delivers
            // its event. Wait for the actual UI notification, not a guessed delay.
            const completed = new Promise<{message: string; isError: boolean}>(resolve => {
                observeNotice = (message, isError) => resolve({message, isError});
            });
            try {
                body.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: images}));
                const notice = await completed;
                check(notice.isError && notice.message.includes('图片保存失败：模拟保存失败'), '失败应提示');
            } finally {
                observeNotice = null;
            }
            // The paste handler observes the rejected save's result in a continuation.
            // Drain that microtask chain before asserting the source did not change.
            await new Promise<void>(resolve => {
                const {port1, port2} = new MessageChannel();
                port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
                port2.postMessage(null);
            });
            same('原文');
        });
        const sample = '# 主标题\n\n## 小标题\n\n' + '这段正文用于检查自动换行。'.repeat(8) + '\n\n| 选项 | 说明 |\n| --- | --- |\n| 甲 | 内容 |';
        await scenario('与预览排版一致', sample, (body, _live, preview) => {
            const measure = (root: HTMLElement) => api.BUILTIN_UI_THEMES.map((theme: any) => {
                for (const [k, v] of Object.entries(theme.vars)) document.documentElement.style.setProperty(k, String(v));
                document.documentElement.style.setProperty('--md-preview-max', '720px');
                return [320, 650, 1000].map(width => {
                    root.closest<HTMLElement>('.jsoneditor-pane')!.style.width = width + 'px';
                    check(root.offsetWidth > 0 && root.offsetWidth <= 720 && root.scrollWidth <= root.clientWidth, '正文宽度异常：' + width);
                    const boxes = ['h1', 'h2', 'p', 'table'].map(tag => root.querySelector(tag)!.getBoundingClientRect());
                    return [getComputedStyle(root).padding, ...boxes];
                });
            });
            const liveLayout = measure(body);
            const reference = preview();
            check(!reference.classList.contains('md-live'), '未切回预览');
            check(JSON.stringify(liveLayout) === JSON.stringify(measure(reference)), '标题、段落、表格或页面留白发生变化');
        });
        ace.destroy();
        check(!failures.length, failures.join('；'));
    }, css);
});
