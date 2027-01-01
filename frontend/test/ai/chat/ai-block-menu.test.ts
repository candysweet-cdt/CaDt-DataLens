// AI 消息块右键：格式无损、快捷操作、能力裁剪及真实菜单交互。
// 文件和剪贴板动作传桩，测试不会写用户文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Papa from 'papaparse';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {formatAIGrid} from '../../../src/ai/chat/ai-block-table.ts';
import {aiFenceExtension, aiFenceMarkdown} from '../../../src/ai/chat/ai-block-fence.ts';

const css = ['ai.css', 'app.css', 'components/overlays.css', 'tokens.css'].map(name =>
    readFileSync(new URL('../../../src/styles/' + name, import.meta.url), 'utf8')).join('\n');

test('表格保留原文、重复表头和空列；TSV/CSV 可往返且不把公式交给电子表格执行', () => {
    const rows = [['名','名','','__proto__'], ['a,b','"引号"','换行\n制\t表','<a>']];
    assert.equal(formatAIGrid(rows, 'md', '原文 **加粗**'), '原文 **加粗**');
    for (const key of ['tsv','csv'] as const) {
        const text = formatAIGrid(rows, key);
        assert.deepEqual(Papa.parse(text, {delimiter:key === 'csv' ? ',' : '\t'}).data, rows);
        const protectedRow = formatAIGrid([['=X()', ' @x', '-1+3', '-12.5', '+8']],key);
        assert.deepEqual(Papa.parse(protectedRow,{delimiter:key === 'csv' ? ',' : '\t'}).data, [["'=X()", "' @x", "'-1+3", '-12.5', '+8']]);
    }
    assert.deepEqual(Object.values(JSON.parse(formatAIGrid(rows,'json'))[0]), rows[1]);
    const html = formatAIGrid(rows,'html');
    assert.match(html, /&lt;a&gt;/);
    assert.doesNotMatch(html, /<a>/);
});

test('围栏语言只映射到已知扩展名，含反引号的嵌套代码依旧能复制成完整围栏', () => {
    for (const [input, ext] of [['Python','py'],['js','js'],['typescript','ts'],['c++','cpp'],['mermaid','mmd'],['../bad','txt'],['exe','txt'],['constructor','txt']]) {
        assert.equal(aiFenceExtension(input), ext);
    }
    assert.equal(aiFenceMarkdown('```js\n1\n```', 'md'), '````md\n```js\n1\n```\n````');
});

test('真实表格菜单：行列、悬停、记忆复制格式、引用、虚拟表格、取消保存和整表图片', t => {
    inBrowser(t, ['./src/ai/chat/ai-block-menu.ts','./src/ai/chat/ai-block-table.ts','./src/core/ui/contextmenu.ts','./src/core/render/markdown.ts'], async (api, check) => {
        const src = '|A|B|\n|---|---|\n|x|`y`|';
        const table = document.querySelector('table')!;
        table.dataset.mdTable = api.encodeMermaidSource(src);
        const copied: string[] = [], saved: any[] = [], opened: any[] = [], quoted: string[] = [];
        let path = '', expanded = 0;
        document.querySelector('.ai-table-fullscreen-btn')!.addEventListener('click', () => expanded++);
        const ctx = {target: table.querySelector('code'), settings:{}, widget:null, root:'',
            backend:{SaveFileDialog:()=>path, SaveFileAtomic:(...args)=>saved.push(args)},
            files:{open:(...args)=>opened.push(args)}, quote:text=>quoted.push(text),
            copy: text=>copied.push(text),flash:(message, error)=>check(!error,message)};
        const items = api.buildAIBlockMenu(ctx);
        const get = label => items.find(i=>i.label===label);
        const menu = api.createContextMenu();
        const show = () => menu.open(items, 24, 24, {variant:'command',focusFirst:true});
        show();
        const buttons = [...menu.rootEl().querySelectorAll('.menu-btn')];
        check(buttons.length===4 && buttons.every(b=>b.querySelector('svg') && b.offsetTop===buttons[0].offsetTop),'四键同排、有图标');
        buttons[0].click();
        for (const btn of items[0].row.slice(1)) await btn.action();
        check(copied.join('|') === 'y|x\ty|B\r\ny' && expanded===1, '单元格、整行、含列头整列、全屏');
        const byText = text => [...document.querySelectorAll<HTMLElement>('.ctx-command .mi-label')].find(e=>e.textContent===text)!.closest('button')!;
        show(); byText('复制表格').click();
        check(copied.at(-1)===src,'默认复制源码');
        show(); byText('复制表格').dispatchEvent(new MouseEvent('mouseenter'));
        check(copied.length===4,'悬停不执行');
        byText('Excel（TSV）').click();
        show(); byText('复制表格').click();
        check(copied.length===6 && copied.slice(-2).every(s=>s==='A\tB\r\nx\ty'),'记忆 TSV');
        check(!api.resolveDefaultSub(get('导出表格')) && !api.resolveDefaultSub(get('引用到输入框')),'收纳项无默认动作');
        await get('引用到输入框').submenu.at(-1).action();
        await get('在标签页中打开').action();
        check(quoted[0]===src && opened[0].join('|')==='表格.csv|A,B\r\nx,y|table','引用原文、独立表格');
        const save = get('导出表格').submenu.find(i=>i.label==='CSV…');
        await save.action(); check(!saved.length,'取消不写文件');
        path='example.csv'; await save.action();
        check(saved[0][0]===path && saved[0][1]==='A,B\r\nx,y' && saved[0][3]===true,'CSV 输出');
        const png = await api.aiGridImage(api.aiTableData(table));
        check(png.size>100 && png.type==='image/png','生成 PNG');
        ctx.settings={readOnlyMode:true};
        check(!api.buildAIBlockMenu(ctx).some(i=>i.label==='导出表格'),'只读不写文件');
    }, css, '<div class="ai-table-wrap"><button class="ai-table-fullscreen-btn"></button><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>x</td><td><code>y</code></td></tr></tbody></table></div>');
});

test('实际围栏：高亮、行号、换行、全屏退出不改源码；切换工作区后禁止写错临时文件', t => {
    inBrowser(t, ['./src/ai/chat/ai-block-menu.ts','./src/core/ui/contextmenu.ts','./src/core/ui/overlay-stack.ts'], async (api,check) => {
        api.overlayStack.install(window);
        const code = document.querySelector('code')!;
        const raw = code.textContent!;
        const copied = [], opened = [], scratch = [], errors = [], images = [];
        let root='D:/one';
        const ctx = {target:document.querySelector('.md-code-gutter'), widget:null, root, settings:{},
            backend:{SaveFileDialog:()=> 'shot.png', SaveDataURL:(_,data)=>images.push(data)},
            files:{root:()=>root, scratch:(...args)=>scratch.push(args),open:(...args)=>opened.push(args)},
            copy: text=>copied.push(text),quote:text=>copied.push(text),flash:(msg,error)=>{if(error)errors.push(msg);}};
        const items = api.buildAIBlockMenu(ctx);
        const get = label => items.find(i=>i.label===label);
        check(items[0].row.length===4,'代码快捷栏');
        const menu = api.createContextMenu();
        menu.open(items, 10, 10, {variant:'command', focusFirst:true});
        const find = text => [...document.querySelectorAll<HTMLElement>('.ctx-command .mi-label')].find(e=>e.textContent===text)!.closest('button')!;
        check(find('显示行号').getAttribute('aria-pressed')==='true','继承初始行号');
        find('自动换行').click(); find('显示行号').click(); find('显示行号').click();
        check(menu.isOpen() && get('自动换行').checked && get('显示行号').checked,'开关保持菜单');
        check(code.textContent===raw && code.querySelectorAll('.ai-fence-line').length===3 && code.querySelector('.hljs-keyword'),'不污染源码，保留高亮和空行');
        find('复制').click(); check(copied[0]===raw,'排除行号、标题和界面文字');
        items[0].row[2].action();
        check(document.querySelector('.ai-fence-view code')?.textContent===raw,'全屏查看');
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        check(!document.querySelector('.ai-fence-view'),'Esc 关闭');
        items[0].row[3].action(); check(opened[0].join('|')===`代码.py|${raw}|code`,'打开编辑');
        await get('存为临时文件').action(); root='D:/two'; await get('存为临时文件').action();
        check(scratch.length===1 && scratch[0].join('|')===`py|${raw}` && errors.length===1,'工作区复核');
        check(!api.buildAIBlockMenu(ctx).some(i=>i.label==='存为临时文件'),'跨根隐藏');
        root=ctx.root;
        ctx.settings={readOnlyMode:true};
        await get('存为临时文件').action();
        check(scratch.length===1 && errors.length===2,'打开菜单后进入只读也不能写入');
        ctx.settings={};
        check(!api.buildAIBlockMenu({...ctx,files:{...ctx.files,scratch:undefined}}).some(i=>i.label==='存为临时文件'),'宿主无草稿能力时隐藏');
        await get('代码截图').submenu.at(-1).action();
        check(images[0]?.startsWith('data:image/png;base64,'),'围栏截图导出：'+errors.join());
    },css,'<div id="ai-panel"><div class="ai-md"><div class="ai-code-card"><div class="ai-code-bar">python</div><div class="ai-code-body"><div class="md-code-frame"><pre class="md-code-gutter">1\n2\n3</pre><pre class="md-code-pre"><code class="hljs language-python"><span class="hljs-keyword">if</span> a:\n\n    print(a)</code></pre></div></div></div></div></div>');
});

test('实际可视化卡：复用工具栏事件，源码面板不再叠加普通围栏菜单', t => {
    inBrowser(t, ['./src/ai/chat/ai-block-menu.ts','./src/ai/chat/ai-widget-menu.ts','./src/core/render/widget.ts'], async (api,check) => {
        const node = document.querySelector<HTMLElement>('.ai-widget')!;
        const clicked = [], copies = [];
        const opts = {openFullscreen:()=>clicked.push('full'),saveAs:()=>clicked.push('save')};
        node.append(api.buildWidgetActions(node,'svg','diagram','example',opts));
        const target = node.querySelector('code');
        const widget = api.createAIWidgetMenu({messages:()=>document.body,copyText:text=>copies.push(text),panel:()=>null,bottomStack:()=>null}).forTarget(target);
        const items = api.buildAIBlockMenu({target,widget,settings:{},quote:text=>copies.push(text)});
        const row = items[0].row;
        check(row.length===4 && !items.some(i=>i.label==='代码截图'),'卡片专属操作');
        row[0].action(); row[2].action(); row[3].action();
        check(clicked.join()==='full' && copies[0]==='example' && node.classList.contains('show-src'),'来源卡片正确');
        check(items.some(i=>i.label==='导出图像…'),'SVG 导出');
        node.querySelector<HTMLButtonElement>('.ai-widget-export-btn')!.disabled=true;
        check(!api.buildAIBlockMenu({target,widget,settings:{}}).some(i=>i.label==='导出图像…'),'不转发不可用的导出按钮');
        check(!api.buildAIBlockMenu({target:document.body,widget:null}),'普通正文不变');
    },css,'<div class="ai-widget" data-widget-ready="1" data-widget-lang="svg"><div class="ai-widget-src" hidden><pre><code>example</code></pre></div></div>');
});
