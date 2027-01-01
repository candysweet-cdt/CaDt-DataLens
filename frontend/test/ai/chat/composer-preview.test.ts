// 预览增量菜单：无隐式 I/O，旧菜单和过期请求不再操作文档。
// 真实 DOM 覆盖纯文本摘录、复用节点关停和公共媒体弹窗的回收。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {composerPreviewActions,openComposerVideo} from '../../../src/ai/chat/composer-preview.ts';
import {composerTokenMenu} from '../../../src/ai/chat/composer-token-actions.ts';
import {composerCodeBlock,editedComposerBlock} from '../../../src/ai/chat/composer-code.ts';
import type {ComposerAtom} from '../../../src/ai/chat/composer-document.ts';

test('保存代码保留围栏、换行及缩进，换行还原后再次检查总长度',()=>{
    const block=composerCodeBlock({kind:'block',id:'a',label:'js',raw:'```JS\r\nlet a=1;\r\n```'})!;
    assert.deepEqual(editedComposerBlock(block,'let a=1;'),{});
    assert.equal(editedComposerBlock(block,'  b\n').raw,'```JS\r\n  b\r\n\r\n```');
    assert.ok(editedComposerBlock(block,'\n'.repeat(34000)).error);
    assert.ok(editedComposerBlock(block,'a\n  ```\nb').error);
});

function setup() {
    const off=new Set<string>(), opened:ComposerAtom[]=[], replaced:string[]=[], paths:string[]=[], errors:string[]=[], requests:string[]=[];
    const state={valid:true,toggles:0};
    const ports={valid:()=>state.valid,enabled:(kind:string)=>!off.has(kind),
        toggleExpanded:()=>{state.toggles++;},open:(doc:ComposerAtom)=>opened.push(doc),
        replace:(value:string)=>replaced.push(value),openPath:(path:string)=>paths.push(path),
        flash:(msg:string)=>errors.push(msg),fetchPage:async(url:string)=>{requests.push(url);return '<b>不是 HTML</b>';}};
    const rows=(kind:string,item:Partial<ComposerAtom>={})=>composerPreviewActions({id:'a',kind,label:'测试',...item},ports);
    return {off,opened,replaced,paths,errors,requests,state,ports,rows};
}

test('富元素命令菜单：原文、预览、会话和图片有图标，移除统一置底且旧菜单失效',()=>{
    const {ports,state,replaced}=setup();
    let items:Parameters<Parameters<typeof composerTokenMenu>[2]['menu']>[0]=[];
    const actions:Parameters<typeof composerTokenMenu>[2]={...ports,read:async()=>'',menu:(rows,x,y,options)=>{
        assert.deepEqual([x,y,options],[17,28,{variant:'command'}]);
        items=rows;
    }};
    const open=(atom:Pick<ComposerAtom,'kind'> & Partial<ComposerAtom>)=>{
        composerTokenMenu({clientX:17,clientY:28} as MouseEvent,{id:'a',label:'测试',...atom},actions,
            {...ports,toggleRaw:()=>{},count:2,reuse:()=>{},removeAll:()=>ports.replace('全部')});
        assert.ok(items.every(item=>item.icon && typeof item.action==='function'));
        assert.equal(items.at(-1)?.label,'移除');
        assert.ok(items.at(-1)?.danger);
    };
    open({kind:'block',raw:'{"k":1}'});
    assert.deepEqual(items.slice(0,4).map(item=>item.icon),['text-lines','copy','chevron-down','braces']);
    open({kind:'session',sessionId:'session-a',showRaw:true});
    assert.equal(items[0].label,'恢复富元素');
    assert.equal(items.find(item=>item.label==='打开会话')?.icon,'chats');
    open({kind:'image'});
    assert.equal(items.find(item=>item.label==='再次引用')?.icon,'quote');
    assert.ok(items.at(-2)?.danger);
    items.at(-1)!.action();
    state.valid=false;
    items.at(-2)!.action();
    items.at(-1)!.action();
    assert.deepEqual(replaced,['']);
});

test('展开、收起独立于转换；JSON 只调整空白，不丢大整数、重复键、转义',()=>{
    const {rows,replaced,state,off}=setup();
    const raw=String.raw`{"a":9007199254740993,"a":[{},"\" {, }",1.20e50]}`;
    const menu=rows('block',{raw});
    assert.equal(menu[0].label,'展开预览');
    menu[0].action();
    assert.equal(state.toggles,1);
    assert.deepEqual(replaced,[]);
    assert.equal(rows('block',{expanded:true,raw})[0].label,'收起预览');
    menu.find(x=>x.label.includes('JSON'))!.action();
    assert.deepEqual(replaced,[String.raw`{
  "a": 9007199254740993,
  "a": [
    {},
    "\" {, }",
    1.20e50
  ]
}`]);
    off.add('block');
    menu[0].action();menu[1].action();
    assert.equal(state.toggles,1);
    assert.equal(replaced.length,1);
    assert.deepEqual(rows('block',{raw}),[]);
    assert.deepEqual(rows('file',{source:'paste',content:raw}),[]);
});

test('长文本、代码、日志及深嵌套不做破坏性格式化；不展开落盘粘贴的指令',()=>{
    const {rows,state}=setup();
    for(const content of ['const a = 1;','[INFO] 123\n[ERROR] x','{bad}', '['.repeat(100)+']'.repeat(100), '["'+'z'.repeat(65536)+'"]']) {
        const menu=rows('file',{source:'paste',content});
        assert.deepEqual(menu.map(x=>x.label),['展开预览']);
        state.valid=false;
        menu[0].action();
        assert.equal(state.toggles,0);
    }
    assert.deepEqual(rows('file',{source:'paste',path:'a.txt',content:'提示'}),[]);
    assert.deepEqual(rows('block',{showRaw:true,raw:'a'}),[]);
});

test('本地路径预览走已有宿主，拦截外部 URL 和 UNC 路径；无效媒体不进播放器',()=>{
    const {rows,paths,off,ports,errors}=setup();
    for(const [kind,path] of [['path','a.XLSX'],['location','D:/资料/a.pdf'],['file','data/sound.mp3'],['video','foo.mp4'],['reference','a.docx']]) {
        const menu=rows(kind,kind==='location'||kind==='path'?{target:path}:{path});
        assert.equal(menu.length,1);
        menu[0].action();
        assert.equal(paths.at(-1),path);
    }
    for(const path of ['https://host/file.pdf','//server/video.mp4','\\\\server\\file.xlsx','file:///a.mp3','file.txt']) assert.deepEqual(rows('file',{path}),[]);
    const media=rows('video',{mime:'video/mp4',data:'https://host'});
    off.add('mediaPreview');
    media[0].action();
    assert.deepEqual(errors,[]);
    assert.deepEqual(rows('path',{target:'a.xlsx'}),[]);
    assert.deepEqual(rows('video',{data:'AAAA'}),[]);
    for(const [mime,data] of [['video/mp4','https://host'],['video/mp4','A'.repeat(24<<20)],['text/html','AAAA']]) {
        openComposerVideo({kind:'video',id:'a',label:'a',mime,data},ports.flash);
    }
    assert.equal(errors.length,3);
});

test('网页只由明确的联网菜单发起，参数不含正文或片段，打开脱离附件的只读纯文本',async()=>{
    const {ports,rows,requests,opened,off}=setup();
    const item={target:'https://example.org/a?a=1#token',raw:'[秘密](https://example.org/a?a=1#token)',content:'附件上下文'};
    const menu=rows('markdown',item);
    assert.equal(menu.length,1);
    assert.match(menu[0].label,/联网/);
    assert.deepEqual(requests,[]);
    await menu[0].action();
    assert.deepEqual(requests,['https://example.org/a?a=1']);
    assert.deepEqual(opened,[{id:'a',kind:'file',label:'网页预览.txt',content:'<b>不是 HTML</b>'}]);
    ports.fetchPage=async()=>'x'.repeat(100000);
    await rows('url',item)[0].action();
    assert.ok(opened[1].content!.length<33000);
    off.add('webPreview');
    await menu[0].action();
    assert.equal(opened.length,2);
    assert.deepEqual(rows('url',item),[]);
});

test('网页禁用、过期、失败及危险地址均不会打开或泄漏内容',async()=>{
    const {state,ports,rows,opened,errors,off,requests}=setup();
    for(const target of ['https://foo:bar@example.com','javascript:alert(1)','http://127.0.0.1','http://localhost:123','http://[::1]/','https://example.com/'+ 'a'.repeat(4096)]) {
        assert.deepEqual(rows('url',{target}),[]);
    }
    const item={target:'https://example.org/'};
    let run=rows('url',item)[0].action();
    off.add('webPreview');await run;
    off.clear();run=rows('url',item)[0].action();
    state.valid=false;await run;
    await rows('url',item)[0].action();
    assert.equal(requests.length,2);
    state.valid=true;
    ports.fetchPage=async()=>{throw new Error('secret');};
    await rows('url',item)[0].action();
    assert.deepEqual(errors,['网页预览失败']);
    assert.deepEqual(opened,[]);
});

test('不可编辑摘录不执行 HTML，关闭后彻底移除；本地视频显式播放并随公共弹窗回收',t=>inBrowser(t,[
    './src/ai/chat/composer-preview.ts',
],async(api,check)=>{
    const node=document.createElement('button');
    node.className='composer-token';node.contentEditable='false';node.textContent='代码';document.body.append(node);
    const item={kind:'block',expanded:true,raw:'<img src=x>\n'+('x\n').repeat(2000)+'私密尾部'};
    api.paintComposerPreview(node,item);
    api.paintComposerPreview(node,item);
    const span=node.querySelector('.composer-excerpt')!;
    check(span.textContent!.startsWith('<img src=x>') && !node.querySelector('img') && span.textContent!.length<1204,'仅展示短纯文本');
    check(node.querySelectorAll('.composer-excerpt').length===1 && getComputedStyle(span).position==='static','正常文档流、无重复');
    api.paintComposerPreview(node,{...item,expanded:false});
    check(node.textContent==='代码','收起移除摘录');
    const element={kind:'element',preview:'选中元素',content:'内部指令',expanded:true};
    api.paintComposerPreview(node,element);
    check(node.textContent==='代码选中元素','优先可读摘要');
    node.dataset.tip='内部指令';
    api.paintComposerPreview(node,element,()=>false);
    check(!node.dataset.tip && node.textContent==='代码' && !node.classList.contains('composer-expanded'),'关闭后无残留');
    api.openComposerVideo({kind:'video',mime:'video/mp4',data:'AAAA',label:'<b>标题</b>'},()=>{});
    const video=document.querySelector<HTMLVideoElement>('.composer-media-preview video')!;
    check(!video.autoplay && video.controls && video.src==='data:video/mp4;base64,AAAA','不自动播放');
    document.querySelector<HTMLButtonElement>('.composer-media-preview .dialog-close')!.click();
    check(!video.hasAttribute('src') && !video.isConnected,'回收媒体');
},readFileSync(new URL('../../../src/styles/ai/composer-preview.css',import.meta.url),'utf8')));

test('代码编辑只对启用的原文块开放，不授予附件、网页、只读展示或过期菜单写权',()=>{
    const {ports,state,off}=setup();
    const item={kind:'block',id:'a',label:'ts',raw:'```ts\nconst x=1\n```'};
    const edit={...ports,saveBlock:()=>true};
    const entry=(atom:ComposerAtom,actions:typeof ports)=>composerPreviewActions(atom,actions).find(row=>row.label==='编辑代码块');
    assert.ok(!entry(item,ports));
    for(const patch of [{showRaw:true},{kind:'element'},{kind:'file',source:'paste',content:item.raw},
        {raw:'x'.repeat(65537)},{raw:undefined,content:item.raw}]) assert.ok(!entry({...item,...patch},edit));
    const row=entry(item,edit)!;
    assert.ok(row);
    state.valid=false;
    row.action(); // Node 无 DOM；任何挂载都会失败。
    state.valid=true;
    off.add('block');
    row.action();
    assert.equal(entry(item,edit),undefined);
});

test('短摘录只插入着色 span；完整代码单独确认，失效、越界、拒绝、取消均不写回',t=>inBrowser(t,[
    './src/ai/chat/composer-preview.ts','./src/core/ui/public.ts',
],async(api,check)=>{
    api.installModalStack(window);
    const node=document.createElement('button');
    document.body.append(node);
    const body='  const x = "<img src=x onerror=alert(1)>";\n'+'// 行\n'.repeat(10)+'  const y = "末尾";\n\n';
    const raw='```JS\n'+body+'\n```';
    const item={id:'a',kind:'block',expanded:true,label:'JS',raw};
    api.paintComposerPreview(node,item);
    const excerpt=node.querySelector('.composer-excerpt')!;
    check(excerpt.querySelector('.hljs-keyword')?.textContent==='const' && !node.querySelector('img'),'只展示原文和语法色');
    check(excerpt.textContent===raw.split('\n').slice(0,8).join('\n')+'…','围栏与短摘录文本未改变');
    api.paintComposerPreview(node,{...item,raw:'```html\n<script>bad()</script>\n```'});
    check(node.querySelector('.hljs-tag') && !node.querySelector('script') && node.textContent!.includes('<script>bad()'),'HTML 不执行');
    api.paintComposerPreview(node,{...item,raw:'```made-up\n<img src=x>\n```'});
    check(node.textContent==='```made-up\n<img src=x>\n```' && !node.querySelector('.composer-excerpt *'),'未知语言回退为纯文本');
    api.paintComposerPreview(node,{...item,raw:'{\n  "a":42\n}'});
    check(node.querySelector('.hljs-number')?.textContent==='42','无围栏 JSON 着色');
    const calls:string[]=[];
    let valid=true,enabled=true,accept=false;
    const ports={valid:()=>valid,enabled:()=>enabled,saveBlock:(text:string)=>{calls.push(text);return accept;}};
    const edit=api.composerPreviewActions(item,ports).find(row=>row.label==='编辑代码块').action;
    edit();
    const modal=document.querySelector<HTMLElement>('.composer-code-editor')!;
    const input=modal.querySelector('textarea')!;
    const save=modal.querySelector<HTMLButtonElement>('.primary')!;
    const warning=()=>modal.querySelector('[role=alert]')!.textContent;
    check(input.value===body && input===document.activeElement,'无 Ace 时公共控件编辑全文，不含围栏');
    input.value='a'.repeat(65536);
    save.click();
    check(!calls.length && warning()?.includes('65,536'),'围栏计入总上限，不截断保存');
    input.value='abc\n```\nxyz';
    save.click();
    check(!calls.length && warning()?.includes('冲突'),'不得提前结束围栏');
    input.value=body+'  // 修改  \n';
    valid=false;save.click();
    valid=true;enabled=false;save.click();
    check(!calls.length && modal.isConnected && warning()?.includes('变化'),'过期或关停后保留局部输入');
    enabled=true;save.click();
    check(calls.length===1 && calls[0]==='```JS\n'+input.value+'\n```' && warning()?.includes('未保存') && modal.isConnected,'回传完整原文，失败不关闭');
    accept=true;save.click();save.click();
    check(calls.length===2 && !modal.isConnected && item.raw===raw,'确认只回传一次，不直接写原子');
    edit();
    document.querySelector<HTMLButtonElement>('.composer-code-editor .primary')!.click();
    check(calls.length===2 && !document.querySelector('.composer-code-editor'),'未改动不写回');
    edit();
    document.querySelector<HTMLTextAreaElement>('.composer-code-editor textarea')!.value='discard';
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    check(calls.length===2 && !document.querySelector('.composer-code-editor'),'Esc 走公共栈取消');
},readFileSync(new URL('../../../src/styles/ai/composer-preview.css',import.meta.url),'utf8')));

test('编辑代码块从展开页保存，主输入撤销与重做；切会话、改稿时不得覆盖',t=>inBrowser(t,[
    './src/ai/chat/composer-editable.ts','./src/core/text/composer-editor.ts','./src/ai/chat/composer-message.ts',
],async(api,check)=>{
    const host=()=>api.composerInputHost(document.createElement('textarea'));
    const main=host(),expanded=host();document.body.append(main,expanded);
    let session='s',rows:any[]=[],events=0;
    const noop=()=>{};
    const editor=new api.ComposerEditable(main,{session:()=>session,items:()=>[],tip:()=>'',open:noop,root:()=>'',sync:noop,
        actions:{flash:noop,menu:r=>{rows=r;}}});
    editor.mount(expanded,()=>session==='s');main.addEventListener('input',()=>events++);
    const port=api.composerControl(main),other=api.composerControl(expanded);
    const raw='```js\nconst a=1;\n```',next='```js\nconst a=2;\na++;\n```';
    main.focus();port.value='前后';port.setSelectionRange(1,1);port.pastePlain(raw);
    const open=()=>{
        expanded.focus();expanded.querySelector('[data-kind=block]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
        rows.find(r=>r.label==='编辑代码块').action();
        const modal=document.querySelector<HTMLElement>('.composer-code-editor')!;
        modal.querySelector('textarea')!.value='const a=2;\na++;';
        return ()=>modal.querySelector<HTMLButtonElement>('.primary')!.click();
    };
    const count=events;open()();
    check(events===count+1 && port.value==='前'+next+'后' && other.value===port.value,'原位一次提交，保持两侧正文');
    const layout=api.composerMessageLayout(port.value,[],editor.sessionSpans()).composerLayout;
    check(layout.entities[0].start===1 && layout.entities[0].length===next.length && !layout.slots.length,'发送位置是更新后的完整代码');
    main.focus();const undo=(shiftKey=false)=>main.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,shiftKey}));
    undo();check(other.value==='前'+raw+'后','一次撤销');undo(true);check(other.value==='前'+next+'后','一次重做');
    undo();const stale=open();session='b';stale();check(port.value==='前'+raw+'后','切会话失效');
    session='s';port.value='改稿';stale();check(port.value==='改稿','回切也不可覆盖');
    document.querySelector<HTMLButtonElement>('.composer-code-editor .dialog-close')!.click();editor.dispose();
},'','',{strict:true}));

test('从胶囊菜单进入内置 Ace，只使用预载模式，关闭销毁会话且无需执行正文',t=>inBrowser(t,[
    './public/vendor/jsoneditor.min.js','./public/vendor/ace/mode-javascript.js','./src/ai/chat/composer-token-actions.ts',
],async(api,check)=>{
    const raw='```javascript\nwindow.BAD = true;\n```';
    let rows:any[]=[];
    const saved:string[]=[];
    const actions={menu:(items:any[])=>{rows=items;}};
    const edit={valid:()=>true,enabled:()=>true,saveBlock:(text:string)=>{saved.push(text);return true;}};
    function open(text:string) {
        api.composerTokenMenu(new MouseEvent('contextmenu'),{id:'a',kind:'block',label:'代码',raw:text},actions,edit);
        rows.find(row=>row.label==='编辑代码块').action();
        const host=document.querySelector<HTMLElement>('.composer-code-editor .ace_editor')!;
        check(host,'挂载真实 Ace');
        return (window as any).ace.edit(host);
    }
    let destroyed=0;
    const ed=open(raw);
    ed.on('destroy',()=>destroyed++);
    check(ed.session.getMode().$id==='ace/mode/javascript' && !ed.session.getUseWorker(),'本地 JS 模式，禁用 Worker');
    check(ed.getValue()==='window.BAD = true;' && !(window as any).BAD,'不执行源码');
    ed.setValue('const v=1;\n',-1);
    document.querySelector<HTMLButtonElement>('.composer-code-editor .primary')!.click();
    check(saved[0]==='```javascript\nconst v=1;\n\n```' && destroyed===1,'确认保留尾部空行并销毁 Ace');
    const unknown=open('```constructor\n<h1>aa</h1>\n```');
    unknown.on('destroy',()=>destroyed++);
    check(unknown.session.getMode().$id==='ace/mode/text' && !document.querySelector('h1'),'未知模式不触发模块加载');
    document.querySelector<HTMLButtonElement>('.composer-code-editor .dlg-btn:not(.primary)')!.click();
    const plain=open('const x=1;\nconst y=2;\nconst z=3;');
    plain.on('destroy',()=>destroyed++);
    document.querySelector<HTMLButtonElement>('.composer-code-editor .dialog-close')!.click();
    check(saved.length===1 && destroyed===3 && !document.querySelector('.composer-code-editor'),'取消和关闭都销毁 Ace');
},readFileSync(new URL('../../../src/styles/ai/composer-preview.css',import.meta.url),'utf8')));
