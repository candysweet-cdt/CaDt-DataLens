// 结构化输入：同一条消息在编辑、排队、恢复及发送间只投影一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import {composerBubbleText,projectComposer,recoverComposer,trimComposerPayload} from '../../../src/ai/chat/composer-serialization.ts';
import {composerHighlightRanges} from '../../../src/ai/chat/composer-highlight.ts';
import {composerMoveRange} from '../../../src/ai/chat/composer-token-actions.ts';
import {splitQuotePrefix} from '../../../src/ai/chat/ai-quote.ts';
import {composerBoundary,composerLength,spliceComposer} from '../../../src/ai/chat/composer-document.ts';
import {ComposerHistoryStack} from '../../../src/ai/chat/composer-history.ts';
import {groupAttachmentsForTurn,quoteMarkupFromAttachments} from '../../../src/ai/chat/ai-quote.ts';
import {queuedAttachmentsPayload,persistSafeItem} from '../../../src/ai/chat/ai-message-queue.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {composerInputHost} from '../../../src/core/text/composer-editor.ts';
import {composerMessageLayout,normalizeComposerLayout,splitComposerMessage} from '../../../src/ai/chat/composer-message.ts';
import {projectComposerMessage,estimateComposerDraft} from '../../../src/ai/chat/composer-projection.ts';
import {normalizeMessage} from '../../../src/ai/chat/ai-message-normalize.ts';
import {serializeSessionMessage} from '../../../src/ai/session/ai-session-store.ts';
import {renderPromptAttachments} from '../../../src/ai/core/ai-attachment-block.ts';
import {wrapTurnReminder} from '../../../src/ai/chat/ai-turn-reminder.ts';
import {checkRequestBudget,checkSourceBatch,DEFAULT_IMAGE_LIMITS} from '../../../src/ai/tools/ai-image-policy.ts';
import {aiEstimateTokens,aiEstimateImageTokens} from '../../../src/ai/core/ai-constants.ts';

test('显式 richComposer=0 保留原输入框和原始内容',t=>{
    const previous=Object.getOwnPropertyDescriptor(globalThis,'location');
    t.after(()=>{
        if(previous) Object.defineProperty(globalThis,'location',previous);
        else Reflect.deleteProperty(globalThis,'location');
    });
    Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?jsonl&richComposer=0'}});
    const plain={value:'旧版草稿'} as HTMLTextAreaElement;
    assert.equal(composerInputHost(plain),plain);
    assert.equal(plain.value,'旧版草稿');
});

const file={id:'f',kind:'reference',path:'D:/a/src 1/main.go',label:'main.go'};
const range={id:'r',kind:'selection_reference',path:'D:/a/src/main.go',label:'main.go',start:{line:2,column:1},end:{line:4,column:3}};
const quote={id:'q',kind:'message_quote',label:'助手回复 #1',source:'assistant',scope:'selection',index:1,content:'原始引用'};
const skill={id:'s',kind:'skill',label:'review',content:'技能正文'};
const parts=['  对照',file,range,'，参考',quote,'使用',skill,'\n'];
test('四类标记投影、同名文件、排队与重启还原',()=>{
    const {text,items}=projectComposer(parts,'d:/a');
    assert.equal(text,'  对照@"src 1/main.go"@src/main.go:2:1-4:3，参考[引用1：助手回复 #1]使用[技能：review]\n');
    const payload=trimComposerPayload(text,items);
    for(const delivery of ['queue','steer']) {
        const queued=persistSafeItem({...payload,delivery});
        const restored=recoverComposer(queued.text,JSON.parse(JSON.stringify(queued.attachments)),'D:/a');
        assert.deepEqual(projectComposer(restored,'D:/a'),{text:payload.text,items:payload.attachments});
        assert.deepEqual(queuedAttachmentsPayload(queued.attachments),groupAttachmentsForTurn(payload.attachments));
        assert.equal(queuedAttachmentsPayload(queued.attachments).texts.length,3);
        assert.equal(quoteMarkupFromAttachments(queued.attachments).split('原始引用').length,2);
    }
    assert.equal(items[0].composerSpan.start,4);
    assert.deepEqual(recoverComposer(text,[],'d:/a'),[text]);
    assert.deepEqual(recoverComposer('被用户改写',items,'d:/a'),['被用户改写']);
    assert.deepEqual(recoverComposer('@main.go',[file],'d:/a'),['@main.go']);
});
test('选区跨胶囊、字素删除、反向替换、撤销合并和分叉',()=>{
    const emoji='👨‍👩‍👧';
    assert.equal(composerBoundary([emoji,file],emoji.length,-1),0);
    assert.equal(composerBoundary([file,emoji],1,1),emoji.length+1);
    assert.equal(composerLength([file,range]),2);
    const a={parts:['甲',file,range,'乙'],range:{anchor:3,focus:1}};
    const b=spliceComposer(a,['新']);
    assert.deepEqual(b,{parts:['甲新乙'],range:{anchor:2,focus:2}});
    const c=spliceComposer(b,['的']), d=spliceComposer(c,['字']);
    const history=new ComposerHistoryStack();
    history.record(a,b);history.record(b,c,true,100);history.record(c,d,true,200);
    assert.equal(history.move(d,false),b);assert.equal(history.move(b,false),a);
    assert.equal(history.move(a,true),b);history.record(b,d);
    assert.equal(history.move(d,true),undefined);
    history.clear();assert.equal(history.move(d,false),undefined);
});

test('会话胶囊：按单次粘贴识别，保留 ID 原文与空白，只从草稿位置恢复',t=>inBrowser(t,[
    './src/ai/chat/ai-input-stack.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-input-bindings.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea'));
    const large=api.composerInputHost(document.createElement('textarea'));
    document.body.append(input,large);
    const id='session-my9a8p2mohwje',side='side-v1-'+id;
    const current={id:'session-current'},target={id,title:'上次讨论',archivedAt:0};
    const jumps:string[]=[],notes:string[]=[];
    const noop=()=>{};let rows:any[]=[];
    const ui={updateSendState:noop,updateContextCount:noop,updateSlash:noop,positionOverlays:noop,scrollToBottom:noop};
    const el={input,attach:document.createElement('div')};
    const stack=api.createAIInputStack({view:{ui,el,settings:{},flash:(msg:string)=>notes.push(msg),showNote:noop,
        showContextMenu:(items:any[])=>{rows=items;}},files:{backend:{},nextAttachSeq:()=>1},
        turn:{currentSession:()=>current,sessionById:(key:string)=>key===id?target:key===side?{id:side,title:'侧聊'}:null,
            streams:new Map(),compactOf:noop,dropComposerDraft:noop,isSessionBusy:()=>false},
        commands:{slashState:{},hideSlash:noop},pending:{},menu:{},expand:{},
        mailbox:{switchSession:(key:string)=>jumps.push(key)}});
    const c=stack.composerMod,port=api.composerControl(input);
    const bindings=api.createAIInputBindings({el,composer:c,layout:ui,stop:{},invalidateSuggestion:noop});
    bindings.mount();const release=c.rich.mount(large,()=>true);
    const paste=(value:string)=>{
        const clipboardData=new DataTransfer();clipboardData.setData('text/plain',value);
        input.dispatchEvent(new ClipboardEvent('paste',{clipboardData,cancelable:true}));
    };
    const chip=()=>input.querySelector('[data-kind=session]');
    input.focus();
    for(const text of ['参考 '+id,id+'\n'+side,'session-my9a8p2mohwjx',id+'.txt']) {
        port.value='';paste(text);check(!chip() && port.value===text,'混合、多个或未知 ID 保留文字');
    }
    port.value='';paste(id.slice(0,10));paste(id.slice(10));
    check(!chip() && port.value===id,'分次粘贴不合并识别');
    port.value='';input.dispatchEvent(new InputEvent('beforeinput',{inputType:'insertText',data:id,cancelable:true}));
    check(!chip() && port.value===id,'键入不识别');
    port.value='看旧稿。';port.setSelectionRange(1,3);paste(' '+id+' ');
    const original='看 '+id+' 。';
    check(port.value===original && chip()?.textContent===target.title && chip().dataset.tip.includes(id),'只替换选区并保留空白');
    check(!c.getAttachments().length && !jumps.length && large.querySelector('[data-kind=session]'),'不自动跳转、不附加、跨视图共享');
    const copy=new DataTransfer();port.setSelectionRange(2,3);
    input.dispatchEvent(new ClipboardEvent('copy',{clipboardData:copy,cancelable:true}));
    check(copy.getData('text/plain')===id,'复制原始 ID');
    chip().click();check(jumps.join()===id,'走会话切换入口');
    const spans=c.rich.sessionSpans();
    check(JSON.stringify(spans)===JSON.stringify([{start:2,id}]),'草稿不包含标题');
    port.value=original;check(!chip(),'同文纯文本不自动识别');
    target.title='新标题';c.rich.reset(original,spans);check(chip()?.textContent===target.title,'草稿重查标题');
    chip().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    rows.find(r=>r.label==='转为纯文本').action();check(!chip() && port.value===original,'转文字不改消息');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));check(chip(),'一次撤销恢复');
    target.archivedAt=1;chip().click();check(jumps.length===1 && notes.at(-1)?.includes('归档'),'点击重新校验');
    c.rich.reset(original,spans);check(!chip() && port.value===original,'归档降级为原文');
    port.value='';large.focus();api.composerControl(large).pastePlain(side);chip().click();
    check(jumps.at(-1)===side,'展开视图支持侧聊 ID');
    const payload=c.captureComposerMessage();check(payload.text===side && !payload.attachments.length,'入队正文只有原始 ID');
    release();bindings.dispose();c.rich.dispose();
},'','',{strict:true}));

test('真实 DOM：主输入四类胶囊、跨视图撤销、剪切、组字、失败回填与隔离',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-input-bindings.ts',
],async(api,check)=>{
    const template=document.createElement('textarea');
    template.id='ai-input';document.body.append(template);
    const main=api.composerInputHost(template),large=api.composerInputHost(document.createElement('textarea'));
    document.body.append(large);
    check(main.isContentEditable && large.isContentEditable && document.querySelector('#ai-input')===main && !template.isConnected,
        '无查询参数时，主输入和展开页都使用结构化编辑器并保留主输入 ID');
    const noop=()=>{};let seq=0;const session={id:'s'};
    const el={input:main,attach:document.createElement('div')};
    const ui={updateSendState:noop,updateContextCount:noop,updateSlash:noop,positionOverlays:noop,scrollToBottom:noop};
    const c=api.createAIComposer({el,ui,currentSession:()=>session,settings:{},backend:{},nextAttachSeq:()=>++seq,
        flash:noop,hideSlash:noop,getScopeRoot:()=>'/repo',slashState:{},getSelection:()=>({path:'/repo/b',selection:{start:{line:2,column:1},end:{line:3,column:4}}})});
    const bindings=api.createAIInputBindings({el,composer:c,layout:ui,stop:{},invalidateSuggestion:noop});
    bindings.mount();
    const release=c.rich.mount(large,()=>session.id==='s');
    const port=api.composerControl(main),other=api.composerControl(large);
    const input=(h:HTMLElement,text:string)=>h.dispatchEvent(new InputEvent('beforeinput',{cancelable:true,inputType:'insertText',data:text}));
    const key=(h:HTMLElement,k:string,ctrlKey=false)=>h.dispatchEvent(new KeyboardEvent('keydown',{key:k,ctrlKey,cancelable:true}));
    main.focus();input(main,'看@a');
    c.addAttachment({kind:'reference',path:'/repo/a',label:'a',inlineRange:{anchor:1,focus:3}});
    c.referenceSelection();c.addAttachment({kind:'skill',label:'abc',content:'正文'});
    c.addMessageQuote({index:1007,source:'assistant',content:'引用编辑器选区\n文件名及行号胶囊',scope:'selection'});
    for (const h of [main,large]) check(h.querySelector('[data-kind="message_quote"]')?.textContent==='引用编辑器选区 文件名及行号胶囊','直接展示原文，而非角色和内部编号');
    check(main.querySelectorAll('.composer-token').length===4 && !el.attach.childNodes.length,'四种行内节点，不重复展示');
    const original=port.value;
    check(original.startsWith('看@a@b:2:1-3:4[技能：abc][引用1：') && !original.includes('正文'),'正文位置');
    large.focus();other.setSelectionRange(5,5);key(large,'Backspace');
    check(c.getAttachments().length===3 && !port.value.includes('引用'),'删除引用');
    key(large,'z',true);check(port.value===original && c.getAttachments().length===4,'撤销恢复');
    const data=new DataTransfer();other.setSelectionRange(1,3);
    large.dispatchEvent(new ClipboardEvent('cut',{clipboardData:data,cancelable:true}));
    check(c.getAttachments().length===2,'跨胶囊剪切');
    main.focus();port.setSelectionRange(1,1);main.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,cancelable:true}));
    check(port.value===original && c.getAttachments().length===4,'同会话移动');
    const dt=new DataTransfer();dt.setData('text/html','<b>外来</b>');dt.setData('text/plain','外来');
    main.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,cancelable:true}));
    check(!main.querySelector('b') && port.value.includes('外来'),'只粘贴纯文本');
    key(main,'z',true);
    const submit=api.createComposerSubmission({...c,el,currentSession:()=>session,hideSlash:noop,dropComposerDraft:noop});
    const snap=c.getAttachments().slice();submit.clearComposerOnSubmit('s',snap);
    submit.restoreComposerAfterFailure('s',original,snap);
    check(main.querySelectorAll('.composer-token').length===4 && other.value===original,'失败恢复结构');
    const payload=c.captureComposerMessage();check(payload.text===original && !port.value,'捕获清空');
    main.dispatchEvent(new CompositionEvent('compositionstart'));
    main.append(document.createTextNode('中文'));key(main,'Enter');
    check(!port.value,'组字期间不提交');main.dispatchEvent(new CompositionEvent('compositionend'));
    check(port.value==='中文' && other.value==='中文','组字结束同步');
    session.id='b';port.value='新会话';key(main,'z',true);
    check(port.value==='新会话' && large.textContent==='中文','会话切换隔离');
    release();bindings.dispose();c.rich.dispose();
},'','',{strict:true}));

test('气泡只移除有对应卡片的唯一标记，引用来源、正文、手打同名例子保留',()=>{
    const q={...quote,index:125,label:'助手回复 #125（选区）'};
    const marker='[引用1：助手回复 #125（选区）]';
    const prefix=quoteMarkupFromAttachments([q])+'\n\n';
    const parsed=splitQuotePrefix(prefix+marker+'那你前三批一起开始做吧');
    assert.equal(composerBubbleText(parsed,[],0),'那你前三批一起开始做吧');
    assert.equal(parsed.body,marker+'那你前三批一起开始做吧');
    assert.equal(composerBubbleText(splitQuotePrefix(marker),[],0),marker);
    assert.equal(composerBubbleText(splitQuotePrefix(prefix+marker+marker),[],0),marker+marker);
    assert.equal(composerBubbleText(splitQuotePrefix(prefix+marker),[],0),'');
});
test('媒体和粘贴文本按拖动后的次序投影、回填与分组，移动选择区保留内容',()=>{
    const a={id:'a',kind:'image',label:'a.png',data:'aaa'},b={...a,id:'b',label:'b.png',data:'bbb'};
    const f={id:'file',kind:'file',label:'a.txt',content:'abc'},p={...f,id:'paste',source:'paste'};
    const frame={parts:['甲',a,'乙',b,f,p],range:{anchor:4,focus:3}};
    const moved=composerMoveRange(frame,3,1)!;
    assert.deepEqual(moved.parts,['甲',b,a,'乙',f,p]);
    const {text,items}=projectComposer(moved.parts,'');
    assert.equal(text,'甲[图片1][图片2]乙[文件1：a.txt][粘贴文本1]');
    assert.equal(composerBubbleText(splitQuotePrefix(text),[f,p],2),'甲乙');
    assert.deepEqual(groupAttachmentsForTurn(items).images.map((i:any)=>i.data),['bbb','aaa']);
    assert.deepEqual(projectComposer(recoverComposer(text,items,''),''),{text,items});
    assert.deepEqual(composerMoveRange({...frame,range:{anchor:3,focus:1}},1,6)?.parts,['甲',b,f,p,a,'乙']);
    assert.equal(composerMoveRange(frame,3,4),null);
});
test('语法着色不重叠，路径保留行列，代码里不再识别网址，长输入降级',()=>{
    const text='# 标题\n`https://example.org` **甲** https://example.org/hi， D:\\app\\main.go:42:8 src/main.ts:16 localhost:5173';
    const spans=composerHighlightRanges(text);
    assert.deepEqual(spans.map(s=>s.kind),['markup','code','markup','link','path','path','link']);
    assert.deepEqual(spans[4].target,{path:'D:/app/main.go',line:42,column:8});
    assert.equal(text.slice(spans[3].start,spans[3].end),'https://example.org/hi');
    assert.deepEqual(composerHighlightRanges('a'.repeat(33000)),[]);
});

test('真实 DOM：Tab 右键评价、改评、撤回及浮层释放，不触发采纳',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/ai/chat/ai-input-bindings.ts','./src/core/ui/overlay-stack.ts',
],async(api,check)=>{
    api.overlayStack.install(window);
    const suggestion=document.createElement('div');
    const input=document.createElement('textarea');
    document.body.append(input,suggestion);
    const noop=()=>{};
    let reason:string|undefined,adopts=0;
    const el={input,attach:document.createElement('div'),suggestion};
    const ui={updateSendState:noop,updateContextCount:noop,updateSlash:noop,positionOverlays:noop,scrollToBottom:noop,hideSlash:noop};
    const composer=api.createAIComposer({el,ui,currentSession:()=>({id:'s'}),settings:{},backend:{},nextAttachSeq:()=>1,
        flash:noop,hideSlash:noop,slashState:{},suggestion:{invalidate:noop,adopt:()=>{adopts++;return '建议';},
            review:()=>({reason,set:async (value?:string)=>{reason=value;}})}});
    const bindings=api.createAIInputBindings({el,composer,layout:ui,stop:{},invalidateSuggestion:noop});
    bindings.mount();
    input.focus();
    const key=suggestion.querySelector<HTMLButtonElement>('.ai-suggestion-key')!;
    const open=()=>{
        key.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
        return document.querySelector<HTMLElement>('.ai-prediction-menu')!;
    };
    const closed=()=>!document.querySelector('.ai-prediction-menu') && !api.overlayStack.has('ai-prediction-menu');
    const press=(key:string)=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
    let menu=open();
    check(!key.title && !key.dataset.tip && !adopts,'无悬停提示，右键不采纳');
    check(menu.querySelectorAll('.apr-quick button').length===2 && menu.querySelectorAll('.apr-reasons button').length===5,'两项快捷评价与五个原因');
    check(!menu.querySelector('.apr-footer') && menu.querySelectorAll('button > svg').length===7,'初次无撤回，七项均有图标');
    check(menu.matches('[role="menu"][aria-label="评价本次预测"]') &&
        menu.querySelectorAll('[role="menuitemradio"][aria-checked="false"]').length===7,'菜单及未选评价语义');
    press('End');
    check(document.activeElement === menu.querySelector('.apr-reasons button:last-child'),'End 定位最后一项');
    press('Home');
    press('ArrowRight');
    check(document.activeElement?.classList.contains('apr-partial'),'左右选择快捷评价');
    (document.activeElement as HTMLElement).click();
    check(closed() && reason==='close' && document.activeElement===input,'选后关闭并还原焦点');
    menu=open();
    check(menu.querySelector('.apr-partial[aria-checked=true] .apr-check'),'改评前显示已选项');
    check(document.activeElement === menu.querySelector('[aria-checked=true]') &&
        menu.querySelector('.apr-undo[role=menuitem]'),'重新打开聚焦已选项，撤回为普通菜单项');
    press('ArrowDown');
    (document.activeElement as HTMLElement).click();
    check(closed() && reason==='intent','切换到问题原因');
    menu=open();
    menu.querySelector<HTMLButtonElement>('.apr-undo')!.click();
    check(closed() && !reason,'撤回评价');
    open();press('Escape');check(closed(),'Esc 出栈');
    open();await new Promise(resolve=>setTimeout(resolve,5));
    document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    check(closed(),'外点收起');
    open();open();check(api.overlayStack.size()===1,'重复右键不叠层');
    bindings.dispose();check(closed() && !adopts,'卸载时不残留评价菜单');
},'','',{strict:true}));

test('真实 DOM：Tab 点击与按键同源、菜单定位及展开、跨视图高亮释放',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-input-bindings.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea'));
    const large=api.composerInputHost(document.createElement('textarea'));
    const suggestion=document.createElement('div');document.body.append(input,suggestion,large);
    const noop=()=>{};let seq=0,adopts=0,jumped=-1,menu:any[]=[];
    const ui={updateSendState:noop,updateContextCount:noop,updateSlash:noop,positionOverlays:noop,scrollToBottom:noop};
    const el={input,attach:document.createElement('div'),suggestion};
    const c=api.createAIComposer({el,ui,currentSession:()=>({id:'s'}),settings:{},backend:{},nextAttachSeq:()=>++seq,
        flash:noop,hideSlash:noop,slashState:{},showContextMenu:(rows:any[])=>{menu=rows;},navigation:{jumpQuote:(i:number)=>{jumped=i;return true;}},
        suggestion:{invalidate:noop,adopt:()=>{adopts++;return '看 `code`';}}});
    const bindings=api.createAIInputBindings({el,composer:c,layout:ui,stop:{},invalidateSuggestion:noop});
    bindings.mount();const port=api.composerControl(input);
    const button=suggestion.querySelector<HTMLButtonElement>('.ai-suggestion-key')!;
    button.click();button.click();check(adopts===1 && port.value==='看 `code`' && document.activeElement===input,'只采纳到空输入框且聚焦');
    const unmount=c.rich.mount(large,()=>true);
    check(CSS.highlights.get('composer-code')?.size===2 && input.firstChild.nodeType===3,'两个视图各一份高亮，文本不拆分');
    unmount();check(CSS.highlights.get('composer-code')?.size===1,'只移除展开页自己的高亮');
    port.value='';input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));
    check(adopts===2 && port.value==='看 `code`','键盘仍采纳');
    c.addMessageQuote({index:125,scope:'selection',source:'assistant',content:'摘录'});
    input.querySelector('.composer-token').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    menu.find(r=>r.label==='跳转到原消息').action();check(jumped===125,'按消息原始下标跳转');
    menu.find(r=>r.label==='展开为正文').action();check(port.value==='看 `code`摘录' && !c.getAttachments().length,'展开为正文');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));check(c.getAttachments().length===1,'撤销展开');
    await c.routePastedText('日志\n'.repeat(3000),input);
    const paste=input.querySelector('.composer-paste');
    check(paste?.textContent.includes('3000 行') && !el.attach.childNodes.length,'长文本行内折叠');
    const start=paste.getBoundingClientRect(),dest=input.querySelector('[data-kind=message_quote]').getBoundingClientRect();
    const pointer=(type:string,x:number,y:number)=>new PointerEvent(type,{bubbles:true,pointerId:5,isPrimary:true,buttons:type==='pointerup'?0:1,clientX:x,clientY:y});
    const original=port.value;
    paste.dispatchEvent(pointer('pointerdown',start.left+3,start.top+3));
    input.dispatchEvent(pointer('pointermove',dest.left+2,dest.top+5));
    check(input.classList.contains('composer-drop-caret'),'显示插入位置');
    input.dispatchEvent(pointer('pointerup',dest.left+2,dest.top+5));
    check(c.getAttachments()[0].kind==='file' && port.value!==original && !input.classList.contains('composer-drop-caret'),'拖动同步顺序并移除提示');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));
    check(port.value===original && c.getAttachments()[0].kind==='message_quote','一次撤销还原拖动前顺序');
    bindings.dispose();c.rich.dispose();check(!CSS.highlights.get('composer-code')?.size,'释放全部范围');
},'','',{strict:true}));

test('设置与正文、气泡、原地编辑：图片仅出现一次，两个会话 ID 分开传递',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-message-render.ts',
    './src/ai/chat/ai-inline-edit-controller.ts','./src/ai/panel/pure-misc.ts','./src/ai/chat/ai-message-queue.ts',
    './src/settings/panes/composer-preferences.ts','./src/ai/chat/ai-message-normalize.ts',
],async(api,check)=>{
    const settings:any={},host=document.createElement('div'),input=api.composerInputHost(document.createElement('textarea'));
    const attach=document.createElement('div'),large=api.composerInputHost(document.createElement('textarea'));
    document.body.append(host,input,large,attach);
    const a='session-my9wqs2sly254',b='session-my9wpujhu9i8a';
    const session:any={id:'current',messages:[]},noop=()=>{},opened=[];let seq=0;
    const byId=(key:string)=>key==='current'?session:{id:key,title:key===a?'会话 A':'会话 B'};
    const links={openSession:(id:string)=>opened.push(id),sessionInfo:byId};
    const ui={updateContextCount:noop,updateSendState:noop,renderMessages:noop};
    const c=api.createAIComposer({el:{input,attach},settings,ui,sessionLinks:links,backend:{},nextAttachSeq:()=>++seq,
        currentSession:()=>session,entryOf:()=>null,flash:noop,hideSlash:noop});
    const release=c.rich.mount(large,()=>true);
    const refresh=api.mountComposerPreferences(host,()=>settings,()=>{refresh();c.applyDisplay();});
    const mode=host.querySelector('select');
    const choose=(v:string)=>{mode.value=v;mode.dispatchEvent(new Event('change'));};
    const master=host.querySelector<HTMLInputElement>('#ai-opt-rich-composer');
    check(host.querySelectorAll('input[type=checkbox]').length===33 && master.checked && host.querySelector('#ai-opt-inline-directory'),'分组富元素开关与总开关');
    const port=api.composerControl(input);input.focus();port.value='甲乙';port.setSelectionRange(1,1);
    c.addAttachment({kind:'image',name:'a.png',label:'a.png',mime:'image/png',data:'YQ=='});
    check(input.querySelector('img') && large.querySelector('img') && !attach.childNodes.length,'默认行内图');
    choose('chip');check(!input.querySelector('img') && input.querySelector('[data-kind=image]')?.textContent==='图 1 · a.png','单行胶囊显示编号且无图片节点');
    choose('tray');check(port.value==='甲乙' && attach.querySelectorAll('img').length===1,'上方附件栏无标记');
    choose('chip');check(port.value==='甲[图片1]乙' && !attach.childNodes.length,'按原位恢复');
    master.click();check(port.value==='甲乙' && mode.disabled && attach.querySelector('img'),'关闭总开关');
    master.click();check(!mode.disabled && mode.value==='chip' && port.value==='甲[图片1]乙','子项保留');
    port.setSelectionRange(3,3);port.pastePlain(a);port.pastePlain(b);
    const payload=c.captureComposerMessage();
    check(payload.text==='甲[图片1]乙'+a+' '+b && payload.attachments.length===1,'相邻会话自动留空格且不带额外附件');
    const queued=api.persistSafeItem(payload);
    const message={role:'user',content:payload.text,images:payload.attachments,composerLayout:queued.composerLayout};
    session.messages.push(message);
    const renderer=api.createAIMessageRender({...links,settings,appendUserImages:(_el:any,images:any[])=>check(!images.length,'图片不重画为附件'),
        appendUserVideos:noop,appendUserAttachmentCards:noop,appendActions:noop,msgHost:()=>document.body});
    const row=renderer.renderMessage(message,0,session,document.body);
    const text=row.querySelector('.ai-user-text');
    check(text.childNodes[1].dataset.kind==='image' && !text.querySelector('img') && !text.textContent.includes('[图片1]'),'气泡按原位还原且只出现一次');
    const sessions=text.querySelectorAll('[data-kind=session]');check(sessions.length===2,'两枚会话胶囊');
    sessions[1].click();check(opened[0]===b,'跳转到第二枚对应会话');
    let saved:any,finishPick!:(files:unknown[])=>void;
    const ctrl=api.createAIInlineEditController({settings,ui,sessionById:byId,currentSession:()=>session,isSessionBusy:()=>false,canStartTurn:()=>({ok:true}),
        flash:noop,msgHost:()=>document.body,composer:{settings,openSession:links.openSession,autoGrow:noop,renderChips:api.renderAttachmentChips,
        pickFiles:()=>new Promise(resolve=>{finishPick=resolve;}),
        fromImages:api.attachmentsFromImages,fromVideos:api.attachmentsFromVideos},startSessionTurn:async(_s:any,value:string,o:any)=>{saved={value,o};return {ok:true};}});
    ctrl.beginInlineEdit(row,session,0);
    const editor=row.querySelector('.ai-edit-input');
    check(editor.querySelectorAll('[data-kind=image]').length===1 && !editor.textContent.includes('[图片1]') && !row.querySelector('.ai-edit-attach img'),'编辑不双显');
    check(editor.querySelectorAll('[data-kind=session]').length===2,'编辑保留会话胶囊');
    const state=ctrl.stateOf();
    const editPort=api.composerControl(editor);
    editor.focus();editPort.setSelectionRange(0,0);editPort.pastePlain('  ');
    state.rich.referenceImage(state.items[0],1,{anchor:2,focus:2});
    state.rich.insert({kind:'image',id:'second',name:'b.png',label:'b.png',data:'Yg==',mime:'image/png',resourceId:'B'}, {anchor:5,focus:5});
    const before=editPort.value;
    const snap=ctrl.snapshotInlineEdit(state);
    row.dataset.aiIdx='0';row.classList.add('ai-msg');document.body.appendChild(row);
    ctrl.restoreInlineEdit(snap);
    const restored=row.querySelector('.ai-edit-input');
    check(restored!==editor && api.composerControl(restored).value===before && restored.querySelectorAll('[data-kind=session]').length===2,'带前导空白重绘保留编辑态');
    check(restored.querySelectorAll('[data-kind=image]').length===3 && !row.querySelector('.ai-edit-attach img'),'A/A/B 重绘不多出未认领附件');
    restored.dispatchEvent(new CompositionEvent('compositionstart'));
    restored.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));ctrl.saveInlineEdit(true);
    check(!saved,'即使事件没有 isComposing，选词期间也不能重发');
    restored.dispatchEvent(new CompositionEvent('compositionend',{data:''}));
    row.querySelector('.ai-edit-toolbar button').click();ctrl.saveInlineEdit(true);
    check(!saved && ctrl.stateOf().saveBtn.disabled,'文件未返回前阻止发送');
    finishPick([]);await new Promise(resolve=>setTimeout(resolve,0));
    check(!ctrl.stateOf().saveBtn.disabled,'取消文件选择可继续发送');
    ctrl.saveInlineEdit(true);await Promise.resolve();
    check(saved.value===before.trim() && saved.o.attachments.images.length===2 && saved.o.composerLayout.slots.length===5,'保存后顺序与内容一致');
    release();c.rich.dispose();
},'','',{strict:true}));

function sampleImage(data:string,id:string,name='same.png') {
    return {id,kind:'image',label:name,name,mime:'image/png',data};
}
function submitted(parts:any[],extras:any[]=[]) {
    const links=[];
    const {text,items}=projectComposer(parts,'D:/a',links);
    const all=items.concat(extras);
    const {images,texts}=groupAttachmentsForTurn(all);
    const content=[wrapTurnReminder(renderPromptAttachments(texts)),quoteMarkupFromAttachments(all),text.trim()].filter(Boolean).join('\n\n');
    return {role:'user',content,images,attachments:texts,...composerMessageLayout(text,all,links)};
}

test('A/B/A、A/A、A/B/B/A：按最终编码合并，队列、落盘、气泡、再次编辑和预算一致',()=>{
    for(const pattern of ['ABA','AA','ABBA']) {
        const parts=Array.from(pattern,(letter,i)=>sampleImage(letter==='A'?'YQ==':'Yg==',String(i),i>1?'other.png':'same.png'));
        const original=submitted(parts);
        const restored=normalizeMessage(JSON.parse(JSON.stringify(serializeSessionMessage(original))));
        const expected=Array.from(new Set(pattern)).length;
        assert.equal(original.images.length,expected);
        assert.deepEqual(queuedAttachmentsPayload(projectComposer(parts,'').items).images,original.images);
        assert.equal(restored.images.length,expected);
        const text=projectComposerMessage(restored);
        assert.ok(text.endsWith(Array.from(pattern,c=>`[图${c==='A'?1:2}]`).join(' ')),text);
        assert.equal(text.match(/<image /g)?.length,expected);
        assert.equal(text,projectComposerMessage(restored));
        assert.equal(restored.content,original.content);
        const split=splitComposerMessage(restored.content,original.images as any,{layout:restored.composerLayout});
        assert.equal(split.tray.length,0);
        assert.equal(new Set(split.parts.map((p:any)=>p.id)).size,pattern.length);
        assert.equal(projectComposerMessage(submitted(split.parts)),text);
        const {items}=projectComposer(parts,'');
        assert.equal(estimateComposerDraft({value:original.content} as any,items),aiEstimateTokens(text)+original.images.reduce((n,i)=>n+aiEstimateImageTokens(i),0));
    }
    const a=sampleImage('YQ==','a');
    assert.equal(groupAttachmentsForTurn([a,a,{...a,id:'b',data:'Y Q==\n'}]).images.length,1);
    assert.equal(groupAttachmentsForTurn([a,{...a,mime:'image/webp'}]).images.length,2);
    assert.equal(groupAttachmentsForTurn([a,{...a,data:'Yg=='}]).images.length,2);
    assert.equal(groupAttachmentsForTurn([a,{kind:'element',shot:a}]).images.length,2);
    const limits=DEFAULT_IMAGE_LIMITS;
    assert.equal(checkSourceBatch(limits,Array(10),[{type:'image/png',size:1}],true).ok,true);
    assert.equal(checkSourceBatch(limits,[],Array(11).fill({type:'image/png',size:1}),true).ok,false);
    const large=sampleImage('A'.repeat(4*1024*1024),'large');
    const batch=Array.from({length:8},(_,i)=>({...large,id:String(i),data:i+large.data.slice(1)}));
    assert.equal(checkRequestBudget(limits,groupAttachmentsForTurn([...batch,batch[0]]).images).ok,true);
    assert.equal(checkRequestBudget(limits,groupAttachmentsForTurn([...batch,large]).images).ok,false);
});

test('八类语义投影：仅含真实 ID，引用与附件前缀不重复；冲突、旧版、错位与缺图不串号',()=>{
    const link={kind:'session',sessionId:'session-a1',id:'local-only',label:'绝不外发的标题'};
    const a=sampleImage('YQ==','a'),b=sampleImage('Yg==','b');
    const m=submitted(['  手写[图1] ',link,link,'，',a,b,{...a,id:'c'},file,range,skill,
        {...quote,label:'助手回复 #1（选区）'},{kind:'file',id:'t',label:'<x>',content:'正文唯一'},
        {kind:'file',id:'p',label:'文',source:'paste',content:'粘贴唯一'}]);
    const text=projectComposerMessage(m);
    assert.equal(m.composerLayout.v,2);
    assert.equal(text.match(/session-a1/g)?.length,1,text);
    assert.doesNotMatch(JSON.stringify(m),/绝不外发的标题|local-only/);
    assert.match(text,/手写\[图1\] \[R1:会话1\] \[R1:会话1\]/);
    for(const name of ['图1','图2','文件引用1','选区1','技能1','引用1','文件1','粘贴文本1']) assert.ok(text.includes(`[R1:${name}]`),text);
    for(const word of ['原始引用','技能正文','正文唯一','粘贴唯一','&lt;x&gt;']) assert.equal(text.split(word).length,2);
    assert.ok(text.indexOf('</quote>')<text.indexOf('<composer_refs'));
    assert.equal(projectComposerMessage({...m,composerLayout:undefined}),m.content);
    assert.equal(projectComposerMessage({...m,content:'改动'+m.content}),'改动'+m.content);
    const bad=structuredClone(m.composerLayout);bad.resources[1].mediaIndex=0;
    assert.equal(normalizeComposerLayout(bad),undefined);
    const old={role:'user',content:link.sessionId,composerLayout:{v:1,slots:[{start:0,kind:'session',n:0,mark:link.sessionId}]}};
    assert.match(projectComposerMessage(old),/id="session-a1"/);
    const history=submitted([a,b]);
    const missing=normalizeMessage({...history,images:[null,b]});
    assert.match(projectComposerMessage(missing),/<image ref="图1" available="false"\/>\n<image ref="图2" index="1"\/>/);
    const shot={kind:'element',label:'元素',content:'元素正文',shot:{...a,name:'shot'},shotName:'shot'};
    assert.match(projectComposerMessage(submitted(['看图'],[shot,b])),/<image ref="图1" index="2"\/>/);
});

test('真实 DOM：重复附图、菜单复用、跨视图、删除撤销、附件栏复用、满额和失败回填',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-quote.ts','./src/ai/chat/composer-projection.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea')),large=api.composerInputHost(document.createElement('textarea'));
    const attach=document.createElement('div');document.body.append(input,large,attach);
    const noop=()=>{},ui={updateSendState:noop,updateContextCount:noop};let seq=0,menu:any[]=[];
    const settings:any={},session={id:'demo'};
    const c=api.createAIComposer({el:{input,attach},settings,ui,backend:{},nextAttachSeq:()=>++seq,currentSession:()=>session,
        sessionLinks:{openSession:noop,sessionInfo:()=>({title:'标题哨兵'})},entryOf:()=>null,flash:noop,hideSlash:noop,showContextMenu:(rows:any[])=>{menu=rows;}});
    const release=c.rich.mount(large,()=>true),port=api.composerControl(input);
    const add=(i:number)=>c.addAttachment({kind:'image',name:'a.png',label:'a.png',mime:'image/png',data:btoa(String(i))});
    const nums=()=>Array.from(input.querySelectorAll('[data-kind=image]'),(n:HTMLElement)=>n.dataset.imageNumber).join('');
    input.focus();add(1);add(2);add(1);
    check(nums()==='121' && large.querySelectorAll('img').length===3 && input.querySelectorAll('img').length===3,'重复位置在两个视图中都显示缩略图');
    check(api.groupAttachmentsForTurn(c.getAttachments()).images.length===2,'三处缩略图只发送两张图片');
    settings.aiComposerImageMode='chip';c.applyDisplay();
    check(!input.querySelector('img') && nums()==='121','显式单行模式仍使用文字');
    settings.aiComposerImageMode='thumbnail';c.applyDisplay();
    const clickMenu=(label:string)=>{
        input.querySelector('[data-kind=image]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
        menu.find(row=>row.label===label || row.label.startsWith(label+'（')).action();
    };
    port.setSelectionRange(3,3);clickMenu('再次引用');check(nums()==='1211' && input.querySelectorAll('img').length===4,'再次引用也显示图片');
    clickMenu('移除本图的全部引用');check(nums()==='1' && c.getAttachments()[0].data===btoa('2'),'删除全部并重排');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));check(nums()==='1211','单步撤销');
    clickMenu('移除');check(nums()==='122' && input.querySelectorAll('img').length===3,'删首处后按 B/A/A 重新编号');
    settings.aiComposerImageMode='tray';c.applyDisplay();check(attach.querySelectorAll('img').length===2,'附件栏按实物去重');
    settings.aiComposerImageMode='thumbnail';c.applyDisplay();check(nums()==='122','设置往返恢复三处');
    for(let i=3;i<=10;i++) check(add(i),'补到十张');
    check(add(1) && !add(11),'满额仍可复用');
    port.pastePlain('session-abc');
    const snap=c.getAttachments().slice(),text=port.value;
    const sub=api.createComposerSubmission({el:{input},currentSession:()=>session,getAttachments:c.getAttachments,setAttachments:c.setAttachments,
        resizeInput:noop,hideSlash:noop,dropComposerDraft:noop,renderAttachments:noop});
    sub.clearComposerOnSubmit('demo',snap);sub.restoreComposerAfterFailure('demo',text,snap);
    check(port.value===text && input.querySelector('[data-kind=session]'),'失败回填保留位置和会话');
    const payload=c.captureComposerMessage(),{images}=api.groupAttachmentsForTurn(payload.attachments);
    const wire=api.projectComposerMessage({role:'user',content:payload.text,images,composerLayout:payload.composerLayout});
    check(images.length===10 && wire.includes('id="session-abc"') && !wire.includes('标题哨兵'),'模型可见的真实数量和 ID');
    settings.aiComposerImageMode='tray';c.applyDisplay();add(1);add(2);add(1);
    check(!port.value && attach.querySelectorAll('.ai-chip-image').length===2,'附件栏重复粘贴不插入文字');
    input.focus();port.pastePlain('先看');
    const reuse=(index:number)=>{
        c.showAIEditMenu(new MouseEvent('contextmenu'),input);
        menu.find(row=>row.label==='引用已附图片').submenu[index].action();
    };
    reuse(1);reuse(0);
    check(nums()==='11' && !input.querySelector('img'),'附件栏引用原图 2 后按正文首次出现编为图 1');
    const grouped=api.groupAttachmentsForTurn(c.getAttachments());
    check(grouped.images.map((img:any)=>img.data).join()===btoa('2')+','+btoa('1'),'附件栏与正文发送次序');
    check(Array.from(attach.querySelectorAll('.ai-chip-image'),(chip:HTMLElement)=>chip.dataset.imageNumber).sort().join('')==='12','角标唯一');
    settings.aiComposerImageMode='thumbnail';c.applyDisplay();
    check(input.querySelectorAll('[data-image-number="1"] img').length===2,'旧的附件栏短引用也跟随缩略图设置');
    release();c.rich.dispose();
},'','',{strict:true}));

test('真实 DOM：图片角标不占输入法文字范围，标点、拼音选字和取消组字不残留',t=>inBrowser(t,[
    './src/ai/chat/composer-editable.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-message-render.ts',
    './src/ai/chat/composer-message.ts','./src/ai/chat/ai-quote.ts',
],async(api,check)=>{
    const host=api.composerInputHost(document.createElement('textarea'));document.body.append(host);
    const noop=()=>{};let items=[];
    const editor=new api.ComposerEditable(host,{root:()=>'',session:()=> 's',items:()=>items,sync:next=>{items=next;},tip:()=>'',open:noop});
    const port=api.composerControl(host);
    host.focus();
    for(const id of ['a','b']) editor.insert({kind:'image',id,label:'同图',resourceId:'one',mime:'image/png',data:'YQ=='});
    const original=port.value;
    check(original==='[图片1][图片1]' && host.querySelectorAll('img').length===2,'保留同一资源的两个位置');
    // Chromium 的 IME 在绝对定位的文字角标后可能追加而非替换预编辑串；禁止把图号写进可编辑树。
    for(const token of host.querySelectorAll('.composer-image')) {
        check(token.textContent==='' && token.dataset.imageNumber==='1' && token.getAttribute('aria-label').includes('图 1'),'图号仅作为绘制和读屏数据');
    }
    for(const value of ['，','。','？','【','】','？？','你','']) {
        host.dispatchEvent(new CompositionEvent('compositionstart'));
        const pre=document.createTextNode(value==='你'?'ni':value);
        host.lastChild.replaceWith(pre);
        host.dispatchEvent(new InputEvent('input',{isComposing:true,inputType:'insertCompositionText',data:pre.data}));
        check(port.value===original,'预编辑阶段不发送');
        if(value){pre.data=value;getSelection().collapse(pre,value.length);}
        else pre.replaceWith(document.createElement('br'));
        host.dispatchEvent(new CompositionEvent('compositionend',{data:value}));
        check(port.value===original+value && host.textContent===value,'只保留最终提交内容：'+value);
        if(value) host.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));
        check(port.value===original,'一次撤销保留原图');
    }
    const message={role:'user',content:original,images:api.groupAttachmentsForTurn(items).images,...api.composerMessageLayout(original,items)};
    const renderer=api.createAIMessageRender({settings:{},appendUserImages:noop,appendUserVideos:noop,appendUserAttachmentCards:noop,appendActions:noop,msgHost:()=>document.body});
    const row=renderer.renderMessage(message,0,{id:'s',messages:[message]},document.body);
    check(message.images.length===1 && row.querySelectorAll('.ai-user-text .composer-image img').length===2,'气泡两张缩略图，实物一份');
    editor.dispose();
},'','',{strict:true}));

test('真实 DOM：反向跨胶囊、局部图号、取消组字与切会话失效',t=>inBrowser(t,[
    './src/ai/chat/composer-editable.ts','./src/core/text/composer-editor.ts',
],async(api,check)=>{
    const host=api.composerInputHost(document.createElement('textarea'));
    document.body.append(host);
    const noop=()=>{};let items=[],id='a',changes=0;
    const editor=new api.ComposerEditable(host,{root:()=>'',session:()=>id,items:()=>items,sync:next=>{items=next;},tip:()=>'',open:noop});
    const port=api.composerControl(host);
    const key=(key:string,extra={})=>host.dispatchEvent(new KeyboardEvent('keydown',{key,cancelable:true,...extra}));
    host.addEventListener('input',()=>changes++);
    host.focus();port.value='前';
    for(const id of ['a','b']) editor.insert({kind:'image',id,label:id,resourceId:id,mime:'image/png',data:id});
    port.setRangeText('后',3,3,'end');port.setSelectionRange(3,3);
    key('ArrowLeft',{shiftKey:true});
    check(port.selectionStart===2 && port.selectionEnd===3,'向左选中完整第二张图片');
    const data=new DataTransfer();host.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,cancelable:true}));
    check(data.getData('text/plain')==='[图片2]','局部复制保留正文图号');
    key('ArrowLeft',{shiftKey:true});key('ArrowRight',{shiftKey:true});
    check(port.selectionStart===2 && port.selectionEnd===3,'反向选区缩回一个原子');
    key('Delete');check(port.value==='前[图片1]后' && items.length===1,'选区删除只移除第二个位置');
    key('z',{ctrlKey:true});check(port.value==='前[图片1][图片2]后' && items.length===2,'撤销恢复选区及两个附件');
    port.setSelectionRange(3,3);const prev=changes;
    host.dispatchEvent(new CompositionEvent('compositionstart'));
    host.dispatchEvent(new CompositionEvent('compositionend',{data:''}));
    host.dispatchEvent(new InputEvent('input',{inputType:'insertCompositionText',data:''}));
    check(changes===prev,'取消和尾随 input 不额外提交');
    host.dispatchEvent(new CompositionEvent('compositionstart'));host.append('过期');id='b';
    host.dispatchEvent(new CompositionEvent('compositionend',{data:'过期'}));
    check(!port.value.includes('过期') && !host.textContent.includes('过期'),'旧会话的组字不写入新会话');
    editor.dispose();
},'','',{strict:true}));

test('拖图立即占位：文件读取、成功替换、失败清理、切会话隔离',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts', './src/core/text/composer-editor.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea'));
    const attach=document.createElement('div'); document.body.append(input,attach);
    const noop=()=>{};let id='A',seq=0,reads=0;
    let complete:(data:string)=>void;
    const backend={ReadImageAsDataURL:()=>{reads++;return new Promise<string>(resolve=>{complete=resolve;});}};
    const ui={updateSendState:noop,updateContextCount:noop};
    const errors:string[]=[];
    const c=api.createAIComposer({el:{input,attach},ui,backend,settings:{},currentSession:()=>({id}),entryOf:()=>null,
        flash:(msg:string)=>errors.push(msg),hideSlash:noop,nextAttachSeq:()=>++seq,slashState:{}});
    const pending=()=>input.querySelectorAll('.ai-image-pending .ai-tool-spinner').length;
    const port=api.composerControl(input);
    input.focus();port.value='分析图片';port.setSelectionRange(2,2);
    const first=c.attachPaths(['a.png']);
    check(pending()===1 && c.getAttachments().length===0 && !c.captureComposerMessage(),'在途图片仅占位，不允许误发');
    await c.attachPaths(['A.PNG']);check(reads===1 && pending()===1,'重复拖入不重复读取');
    const canvas=document.createElement('canvas');canvas.width=canvas.height=4;
    port.setRangeText('后文',3,3,'end');
    complete!(canvas.toDataURL());await first;
    check(!pending() && input.querySelector('.ai-chip-img') && !attach.childNodes.length && c.getAttachments().length===1,'成功显示行内缩略图');
    check(port.value==='分析[图片1]后文图片','慢回包不追光标');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));
    check(port.value==='分析[图片1]图片' && !pending(),'撤销打字不会恢复转圈');
    const failed=c.attachPaths(['bad.png','next.png']);check(pending()===2,'多图同时占位');
    const old=complete!;old('invalid');await new Promise(r=>setTimeout(r,0));
    check(errors.at(-1)?.includes('无法解析') && old!==complete!,'单张解码失败不阻断后续图片');
    complete!(canvas.toDataURL());await failed;
    check(!pending() && c.getAttachments().length===2 && errors.at(-1)?.includes('无法解析'),'成功图片保留、失败信息不被汇总覆盖');
    const data=new DataTransfer();
    const blob=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]),ch=>ch.charCodeAt(0));
    data.items.add(new File([blob],'paste.png',{type:'image/png'}));
    // Chromium 的虚拟时钟不等后台 File 解码。用同一画布提供位图，显式控制解码完成点。
    const nativeBitmap=window.createImageBitmap;
    let startDecode!:(file:File)=>void;
    const started=new Promise<File>(resolve=>{startDecode=resolve;});
    let finishDecode!:(image:ImageBitmap)=>void;
    const decoding=new Promise<ImageBitmap>(resolve=>{finishDecode=resolve;});
    window.createImageBitmap=((file:File)=>{startDecode(file);return decoding;}) as typeof createImageBitmap;
    try {
        const paste=c.handleInputPaste({clipboardData:data,preventDefault:noop});
        const decodedFile=await Promise.race([started,paste.then(()=>undefined)]);
        check(decodedFile?.name==='paste.png' && decodedFile.size===blob.length,'粘贴快照传给解码器');
        check(pending()===1 && c.getAttachments().length===2 && !c.captureComposerMessage(),'粘贴解码期间占位并阻止误发');
        const frame=new OffscreenCanvas(canvas.width,canvas.height);
        frame.getContext('2d')!.drawImage(canvas,0,0);
        finishDecode(frame.transferToImageBitmap());
        await paste;
        check(!pending() && c.getAttachments().length===3 && c.getAttachments()[2].label==='paste.png','粘贴位图成功回填');
    } finally {
        window.createImageBitmap=nativeBitmap;
    }
    const switched=c.attachPaths(['old.png']);id='B';c.setAttachments([]);port.value='';c.renderAttachments();
    check(!pending(),'新会话不显示旧占位');complete!('invalid');await switched;
    id='A';c.renderAttachments();check(!pending() && c.getAttachments().length===0,'旧回包不串会话');
    c.rich.dispose();
},'','',{strict:true}));
