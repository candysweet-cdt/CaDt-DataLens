// Composer 文件范围：从原文重新识别，经过真实的文档打开漏斗，再核对编辑器坐标。
// 文件系统和 Ace 用桩；文本模式另用真实 Chromium textarea，验证换行与 UTF-16 列。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {composerFileTarget,detectComposerEntity} from '../../../src/ai/chat/composer-entities.ts';
import {openComposerEntity,openComposerReference} from '../../../src/ai/chat/composer-entity-open.ts';
import {composerHighlightRanges} from '../../../src/ai/chat/composer-highlight.ts';
import {createAIComposerExpandDomain} from '../../../src/ai/compose/composer-expand-factory.ts';
import {createDocOpen} from '../../../src/shell/workspace/doc-open.ts';

const detect=(raw:string)=>detectComposerEntity(raw,()=>true);

test('胶囊与正文高亮共用一基行列、整行终点和拒绝规则，不截取非法范围的前半段',()=>{
    for(const suffix of ['0','00-1','1:00','1:01-1:00','03:5-3:4','3-2','2-0','2-2:0','1:2-1:000','1:3-1:2','12345678-12345679','2:2-4:12345678']) {
        const raw=`src/a.ts:${suffix}`;
        assert.equal(detect(raw),undefined,raw);
        assert.deepEqual(composerHighlightRanges(raw),[],raw);
    }
    for(const [suffix,coords] of [
        ['2',{line:2,column:1}],['2:3',{line:2,column:3}],
        ['2-2',{line:2,column:1,endLine:2}],['02-04',{line:2,column:1,endLine:4}],
        ['2:3-4',{line:2,column:3,endLine:4}],['2-4:3',{line:2,column:1,endLine:4,endColumn:3}],
        ['2:3-4:1',{line:2,column:3,endLine:4,endColumn:1}],
    ] as const) {
        const raw=`src/a.ts:${suffix}`,item=detect(raw)!;
        assert.equal(item.kind,'location');
        const expected={path:'src/a.ts',...coords};
        assert.deepEqual(composerFileTarget(item.target!,item),expected);
        const text=`看 ${raw}。`,[span]=composerHighlightRanges(text);
        assert.equal(text.slice(span.start,span.end),raw);
        assert.deepEqual(span.target,expected);
        assert.deepEqual(composerHighlightRanges(text,k=>k!=='location'),[]);
    }
});

test('侧聊定位走所属会话，重新校验原文；新开、复用脏文档、钳制和异步切换都只影响指定文件',async()=>{
    const reads=[],jumps=[],errors=[];
    const lines=['top','中😀abc','','tail'];
    let selected,caret;
    const ace={session:{getLength:()=>lines.length,getLine:i=>lines[i]},
        gotoLine:(row,col)=>{caret=[row,col];},clearSelection:()=>{selected=null;},
        selection:{setSelectionRange:r=>{selected=[r.start.row,r.start.column,r.end.row,r.end.column];}},
        scrollToLine:()=>{},focus:()=>{}};
    const previous={path:'D:/panel/src/a.ts',id:1};
    const deps:any={docs:[previous],file:previous,settings:{openMode:'window'},currentMode:'code',
        findDocByPath:p=>deps.docs.find(d=>d.path===p),
        backend:{OpenFile:async path=>{reads.push(path);return {path};}},
        detectFormat:()=>({id:'text'}),getFormatSettings:()=>({}),openWithPluginImporter:()=>null,
        isScratchPath:()=>false,currentRoot:()=>'',createDoc:data=>({...data,id:2,editor:{aceEditor:ace}}),
        addDocToFocusedGroup:()=>{},rememberRecentOpen:()=>{},activityLog:{log:()=>{}},
        activateDoc:async doc=>{deps.file=doc;setTimeout(()=>{selected=null;},0);},
        navHistory:{captureOrigin:()=>deps.file.path,recordJump:(from,to)=>jumps.push([from,to])},
        flash:text=>errors.push(text)};
    const api=createDocOpen(deps);
    const owner={root:'D:/side'},panel={root:'D:/panel'};
    const ctx:any={currentSession:()=>panel,settings:{},flash:deps.flash,openTargets:api.openTargets,
        navigation:{resolveComposerPath:(path,s)=>(s || panel).root+'/'+path}};
    const open=(suffix:string,session:any=owner)=>openComposerEntity(ctx,{
        ...detect('src/a.ts:'+suffix)!,target:'wrong.ts',start:{line:1,column:1},end:{line:1,column:2},
    },session);
    await open('2-4');
    assert.deepEqual(selected,[1,0,3,4]);
    assert.deepEqual(jumps[0],[previous.path,{docId:2,path:'D:/side/src/a.ts',line:2,col:1}]);
    deps.file.dirty=true;
    lines[3]='longer unsaved';
    await open('2:4-4:3');assert.deepEqual(selected,[1,3,3,2]);
    await open('2:4-2:99');assert.deepEqual(selected,[1,3,1,6]);
    await open('3-3');assert.deepEqual(selected,[2,0,2,0]);
    await open('2:999-999:1');assert.deepEqual(selected,[1,6,3,14]);
    await open('99-100');assert.deepEqual(selected,[3,14,3,14]);
    assert.deepEqual(reads,['D:/side/src/a.ts']);
    assert.deepEqual(errors,[]);
    deps.settings.openMode='tab';
    await open('2:4');assert.deepEqual(caret,[2,3]);assert.equal(selected,null);
    const count=jumps.length;
    await open('1-4',null);
    assert.equal(errors.length,1);assert.equal(jumps.length,count);
    deps.activateDoc=async()=>{setTimeout(()=>{deps.file=previous;},0);};
    await open('1-4');
    assert.equal(jumps.length,count);assert.equal(selected,null);
});

test('现有选区引用与旧 range 都保留终点，展开页失去目标会话后不再跳转',()=>{
    const opened=[];
    const open=targets=>opened.push(...targets);
    const path='D:/work/src/test.go',range={start:{line:3,column:2},end:{line:5,column:8}};
    const reference={kind:'selection_reference',path,...range};
    openComposerReference(open,reference);
    openComposerReference(open,{...reference,path:'src/test.go'});
    openComposerReference(open,{path,start:range.end,end:range.start});
    openComposerReference(open,{path,start:range.start,end:{line:5,column:0}});
    let id='side';
    const domain=createAIComposerExpandDomain({currentSession:()=>({id}),openTargets:open,document:{},clipboard:{}} as any);
    domain.bridge.openRef('side',{kind:'selection_reference',path,range});
    id='other';domain.bridge.openRef('side',reference);
    const expected={path,line:3,column:2,endLine:5,endColumn:8};
    assert.deepEqual(opened,[expected,expected]);
    domain.dispose();
});

test('真实 DOM：主输入点击、已发消息与旧附件卡到文本编辑器；行范围不包含末行换行',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-message-render.ts',
    './src/ai/chat/ai-message-attachments.ts','./src/shell/workspace/doc-open.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea')),attach=document.createElement('div');
    const box=document.createElement('textarea');box.className='jsoneditor-text';box.value='头\r\n中😀ab\r\n\r\ntail\r\n';
    document.body.append(input,attach,box);
    const noop=()=>{},owner={id:'side'},other={id:'panel'};
    let current=owner,done,seq=0;
    const doc={id:1,path:'D:/side/a.csv',format:{table:true},pane:document.body,editor:{}};
    const opener=api.createDocOpen({file:doc,docs:[doc],settings:{},currentMode:'text',findDocByPath:p=>p===doc.path?doc:null,
        activateDoc:noop,navHistory:{captureOrigin:()=>null},flash:()=>{throw Error('不应打开其他文件');}});
    const openTargets=targets=>done=opener.openTargets(targets);
    const selected=()=>box.value.slice(box.selectionStart,box.selectionEnd);
    const c=api.createAIComposer({el:{input,attach},settings:{},backend:{},currentSession:()=>current,nextAttachSeq:()=>++seq,
        ui:{updateSendState:noop,updateContextCount:noop},hideSlash:noop,flash:noop,openTargets,
        navigation:{resolveComposerPath:(path,s)=>`D:/${s.id}/${path}`}});
    const port=api.composerControl(input);input.focus();port.pastePlain('a.csv:2-4');
    input.querySelector('[data-kind=location]').click();await done;
    check(selected()==='中😀ab\n\ntail','整行范围');
    const raw=port.value,snap=c.captureComposerMessage();
    const cards=api.createAIMessageAttachments({openTargets});
    const render=api.createAIMessageRender({settings:{},appendUserImages:noop,appendUserVideos:noop,appendUserAttachmentCards:cards.appendUserAttachmentCards,
        openEntity:c.openEntity,appendActions:noop,msgHost:()=>document.body});
    const range={start:{line:2,column:4},end:{line:4,column:3}};
    const row=render.renderMessage({role:'user',content:raw,composerLayout:snap.composerLayout,
        attachments:[{kind:'selection_reference',path:doc.path,range}]},0,owner,document.body);
    current=other;
    row.querySelector('.ai-user-attach-card').click();await done;
    check(selected()==='ab\n\nta','旧附件卡保留 UTF-16 终点');
    row.querySelector('[data-kind=location]').click();await done;
    check(selected()==='中😀ab\n\ntail','已发消息不能按面板当前会话解析');
    await opener.openTargets([{path:doc.path,line:2,column:999,endLine:99,endColumn:2}]);
    check(selected()==='\n\ntail\n','列钳到行尾，越界行钳到 EOF');
    await opener.openTargets([{path:doc.path,line:99,column:1,endLine:100}]);
    check(box.selectionStart===box.value.length && !selected(),'全越界折叠');
    c.rich.dispose();
},'','',{strict:true}));
