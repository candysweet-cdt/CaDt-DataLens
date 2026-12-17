// 长列表优化的非计时守卫：子节点枚举次数、保留节点身份、局部与完整投影等价。
// 全程合成 Markdown 和内存 Ace，性能分位数另见 scripts/bench-markdown-live.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {normalizeLiveWhitespace} from '../../src/editor/views/markdown-live-dom.ts';

test('一千项列表的空白清理只取一次直接子节点快照', () => {
    const children = [];
    let snapshots = 0;
    const root = {tagName: 'UL', nodeType: 1, get childNodes() { snapshots++; return children; }};
    let removed = 0;
    for (let i = 0; i < 1000; i++) {
        children.push({nodeType: 1, tagName: 'LI', childNodes: []},
            {nodeType: 3, textContent: '\n', parentElement: root, remove() { removed++; }});
    }
    normalizeLiveWhitespace(root as unknown as Node);
    assert.equal(removed, 1000);
    assert.equal(snapshots, 1);
});

test('列表索引与未索引 DOM 的标记、光标、跨项范围一致；结构变化或浏览器改写时回退', t => {
    inBrowser(t, ['./src/editor/views/markdown-live-dom.ts', './src/editor/views/markdown-live-format.ts',
        './src/core/render/markdown.ts'], async (api, check) => {
        const {markdownRenderer: md} = api.createMarkdownRenderer();
        const block = document.createElement('div');
        document.body.append(block);
        const lines = Array.from({length: 45}, (_, i) => (i + 4) + '. 第' + i + '行 **加粗** [甲](a.md)');
        lines[20] = '24. ';
        const make = () => {
            const raw = lines.join('\n');
            const tree = api.projectMarkdownLiveBlock(raw, s => md.parse(s, {allowHtml: true}));
            const list = api.buildMarkdownLiveDom(document, tree, block.firstElementChild);
            if (list !== block.firstElementChild) block.replaceChildren(list);
            check(list.textContent === raw, '全部源码字符一致');
            return list;
        };
        const first = make(), tail = first.lastElementChild;
        lines[1] = '5. 增加 **重点** 与 emoji 👩‍💻';
        lines[15] = '19. 另一处 *行内* 变化';
        const list = make();
        check(first === list && list.lastElementChild === tail, '无变动项应当复用');
        const control = block.cloneNode(true) as HTMLElement;
        const raw = lines.join('\n');
        for (const at of [0, raw.indexOf('重点') + 1, raw.lastIndexOf('加粗') + 1, raw.indexOf('24. ') + 4,
            raw.indexOf('👩‍💻'), raw.lastIndexOf('甲') + 1, raw.length, undefined]) {
            api.revealMarkdownLiveSyntax(block, at);
            api.revealMarkdownLiveSyntax(control, at);
            check(block.innerHTML === control.innerHTML, '上一次激活项须清除；当前标记一致：' + at);
            if (at === undefined) continue;
            const actual = api.markdownLiveCaretPoint(block, at);
            const want = api.markdownLiveCaretPoint(control, at);
            const prefix = document.createRange();
            prefix.setStart(block, 0);
            prefix.setEnd(actual.node, actual.offset);
            check(api.markdownLiveDomOffset(block, actual) === prefix.toString().length &&
                prefix.toString().length === api.markdownLiveDomOffset(control, want), '源码位置一致：' + at);
        }
        const prefix = list.querySelector('li [data-live-start]');
        prefix.firstChild.data += '组字';
        check(make() !== list, '同步 DOM 改写使缓存立即失效');
        const edited = block.firstElementChild;
        edited.lastElementChild.append('更改');
        await Promise.resolve();
        check(make() !== edited, '异步 DOM 改写同样失效');
        const prior = block.firstElementChild;
        lines[0] = '3. 改编号';
        check(make() !== prior && block.firstElementChild.getAttribute('start') === '3', '序号变化重建');
        const changed = block.firstElementChild;
        lines.push('49. 新增');
        check(make() !== changed && block.firstElementChild.children.length === 46, '行数变化重建');
    });
});

test('实际 md-live：列表中间连续输入、标记、粘贴、中文组字、撤销与重做', t => {
    const css = readFileSync(new URL('../../src/styles/app.css', import.meta.url), 'utf8');
    inBrowser(t, ['./public/vendor/jsoneditor.min.js', './src/core/render/markdown.ts',
        './src/editor/menus/editor-export-menus.ts', './src/editor/views/editor-split-preview.ts'], async (api, check) => {
        const editor = document.body.appendChild(document.createElement('div'));
        const ace = (window as any).ace.edit(editor);
        ace.session.setUseWorker(false);
        const md = api.createMarkdownRenderer();
        const pane = document.body.appendChild(document.createElement('section'));
        pane.className = 'jsoneditor-pane active';
        pane.style.cssText = 'position:relative;display:block;width:640px;height:380px';
        const listText = Array.from({length: 80}, (_, i) => '- 内容' + i + ' **示例**').join('\n');
        const before = listText + '\n\n[远处][ref]\n\n[ref]: ./docs.md\n\n<div onclick="return true">片段</div>';
        // 预览读整个文件解析引用；分类与可编辑投影只单独解析列表一次。
        let blockParses = 0;
        const parse = md.markdownRenderer.parse.bind(md.markdownRenderer);
        md.markdownRenderer.parse = (text: string, env: unknown) => {
            if (text === listText) blockParses++;
            return parse(text, env);
        };
        ace.setValue(before, -1);
        ace.session.getUndoManager().reset();
        const doc: any = {pane, path: 'D:/demo/note.md', format: {id: 'markdown', preview: true}, bases: {},
            editor: {aceEditor: ace, getText: () => ace.getValue(), setMode() {}}};
        const host = api.createEditorSplitPreview({...md, ...api.createEditorExportMenus(md), file: doc,
            settings: {}, backend: {}, applyReadOnlyToDoc() {}, updateStatus() {}, updateSearchState() {},
            flash(msg) { throw new Error(msg); }, renderMermaidBlocks() {}, resolveMarkdownImages() {}});
        host.enterMarkdownPreview(doc, 'md-live');
        check(blockParses === 1, '完整挂载共享单块解析');
        const body: HTMLElement = doc.previewBody;
        const row = (i: number) => body.querySelectorAll('li')[i];
        const point = (i: number) => {
            row(i).click();
            const node = [...row(i).childNodes].find(n => n.nodeType === Node.TEXT_NODE) as Text;
            document.getSelection().collapse(node, 2);
            document.dispatchEvent(new Event('selectionchange'));
            return node;
        };
        const input = (data: string, inputType = 'insertText') => body.dispatchEvent(new InputEvent('beforeinput',
            {bubbles: true, cancelable: true, inputType, data}));
        const same = (value: string) => {
            check(ace.getValue() === value && body.querySelector('ul').textContent === value.split('\n\n')[0], 'Markdown 对齐');
            check(!body.querySelector('[onclick]') && body.querySelector('a')?.textContent === '远处', '链接与净化保持');
        };
        const original = row(79);
        point(40);
        for (const c of ['*', '*', '重', '点', '*', '*']) input(c);
        const bold = before.replace('内容40', '内容**重点**40');
        same(bold);
        check(row(79) === original && row(40).querySelector('strong')?.textContent === '**重点**', '语法变化正确重投影');
        point(70);
        const data = new DataTransfer();
        data.setData('text/plain', '粘贴');
        body.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: data}));
        const pasted = bold.replace('内容70', '内容粘贴70');
        same(pasted);
        const node = point(19);
        body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
        node.insertData(2, '临时组字');
        body.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: '中文'}));
        const committed = pasted.replace('内容19', '内容中文19');
        same(committed);
        input('', 'historyUndo');
        await Promise.resolve();
        same(pasted);
        input('', 'historyRedo');
        await Promise.resolve();
        same(committed);
        host.hideMarkdownPreview(doc);
        ace.destroy();
    }, css);
});

test('即时编辑审查：独立编辑字段的删除边界、源码同步和中文组合取消', t => {
    inBrowser(t, ['./public/vendor/jsoneditor.min.js', './src/core/render/markdown.ts',
        './src/editor/menus/editor-export-menus.ts', './src/editor/views/editor-split-preview.ts'], async (api, check) => {
        const editor = document.body.appendChild(document.createElement('div'));
        const ace = (window as any).ace.edit(editor);
        ace.session.setUseWorker(false);
        const md = api.createMarkdownRenderer();
        const pane = document.body.appendChild(document.createElement('section'));
        pane.className = 'jsoneditor-pane active';
        const base = ['前段', '', '~~~js', 'A👩‍💻B', '~~~', '', '$$x$$', '', '尾段'].join('\n');
        const doc: any = {pane, path: 'D:/demo/check.md', format: {id: 'markdown', preview: true}, bases: {},
            editor: {aceEditor: ace, getText: () => ace.getValue(), setMode() {}}};
        const host = api.createEditorSplitPreview({...md, ...api.createEditorExportMenus(md), file: doc,
            settings: {}, backend: {}, applyReadOnlyToDoc() {}, updateStatus() {}, updateSearchState() {},
            flash(msg) {throw Error(msg);}, renderMermaidBlocks() {}, resolveMarkdownImages() {}});
        function mount(text: string) {
            if (doc.markdownLive) host.hideMarkdownPreview(doc);
            ace.setValue(text, -1);
            ace.session.getUndoManager().reset();
            host.enterMarkdownPreview(doc, 'md-live');
            return doc.previewBody as HTMLElement;
        }
        const problems: string[] = [];
        for (const [selector, raw] of [['.md-live-fence-code', '~~~'], ['.md-live-fence-lang', '~~~'], ['.md-live-math-code', '$$']]) {
            for (const backward of [true, false]) {
                const body = mount(base);
                const block = Array.from(body.querySelectorAll<HTMLElement>('.md-live-block')).find(el =>
                    raw === '~~~' ? el.querySelector('pre') : el.querySelector('.katex') || el.textContent?.includes('$$'));
                check(block, '预览中应有对应块 ' + selector);
                block!.click();
                const field = body.querySelector<HTMLElement>(selector)!;
                check(field, '激活专用编辑区 ' + selector);
                field.focus();
                const node = field.firstChild!;
                document.getSelection()!.collapse(node, backward ? 0 : node.textContent!.length);
                field.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true,
                    inputType: backward ? 'deleteContentBackward' : 'deleteContentForward'}));
                if (ace.getValue() !== base) problems.push(selector + (backward ? ':backspace' : ':delete'));
            }
        }
        const body = mount(base);
        const p = body.querySelector<HTMLElement>('p')!;
        p.click();
        document.getSelection()!.collapse(p.firstChild, 1);
        body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
        ace.session.insert({row: 0, column: 0}, '外部修改');
        await Promise.resolve();
        body.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: ''}));
        await Promise.resolve();
        if (!body.textContent!.includes('外部修改')) problems.push('取消组字后视图仍显示旧文件');
        const multiline = mount('原文');
        const para = multiline.querySelector('p')!;
        para.click();
        document.getSelection()!.selectAllChildren(para);
        const data = new DataTransfer();
        const insert = '## 标题\n段落\n- 第一条\n- 第二条';
        data.setData('text/plain', insert);
        multiline.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: data}));
        if (ace.getValue() !== insert || !multiline.querySelector('h2') || multiline.querySelectorAll('li').length !== 2) {
            problems.push('一次粘贴的标题、段落和列表未即时解析为独立块');
        }
        multiline.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, inputType: 'historyUndo'}));
        await Promise.resolve();
        check(ace.getValue() === '原文', '结构化粘贴只占一次撤销');
        multiline.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, inputType: 'historyRedo'}));
        await Promise.resolve();
        check(ace.getValue() === insert, '重做恢复完整原文');
        const tail = mount('标题\n\n段落');
        const last = tail.querySelectorAll('p')[1]!;
        last.click();
        document.getSelection()!.collapse(last.firstChild, 1);
        document.dispatchEvent(new Event('selectionchange'));
        const pos = ace.getCursorPosition();
        if (pos.row !== 2 || pos.column !== 1) problems.push('块内原生移动后源码光标未同步');
        const lines = mount('甲\r\n\r\n乙');
        const initial = ace.getValue();
        check(initial.includes('\r\n'), '夹具使用真实 CRLF 会话');
        const section = lines.querySelector('p')!;
        section.click();
        document.getSelection()!.collapse(section.firstChild, 1);
        const clip = new DataTransfer();
        clip.setData('text/plain', '\r\n## 多行\r\n内容👩‍💻');
        lines.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: clip}));
        const expected = initial.replace('甲', '甲\r\n## 多行\r\n内容👩‍💻');
        check(doc.editor.getText() === expected && lines.querySelector('h2'), '保存读取的 Ace 原文保留 CRLF、emoji、块级排版');
        lines.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, inputType: 'historyUndo'}));
        await Promise.resolve();
        check(doc.editor.getText() === initial, '撤销后精确恢复 CRLF');
        const many = Array.from({length: 500}, (_, i) => '段落 '+i).join('\n\n');
        mount(many);
        let reads = 0;
        const getValue = ace.session.getValue;
        ace.session.getValue = function () { reads++; return getValue.call(this); };
        for (let i=0; i<32; i++) ace.session.insert({row:0,column:0}, '字');
        await Promise.resolve();
        ace.session.getValue = getValue;
        if (reads !== 1) problems.push('32 个同步增量全文读取 '+reads+' 次');
        check(body.textContent!.includes('字'.repeat(32)+'段落 0'), '批量变更不能漏更新');
        host.hideMarkdownPreview(doc);
        ace.destroy();
        check(!problems.length, problems.join(' / '));
    });
});
