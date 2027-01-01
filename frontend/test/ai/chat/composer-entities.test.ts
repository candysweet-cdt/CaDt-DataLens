// Composer 富元素全链路回归：识别与显示不是附加或读取授权，正文与真实媒体分别对账。
// 浏览器用本地伪后端，测试不读取实际文件、不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {composerDisplayPolicy,COMPOSER_ENTITY_SPECS} from '../../../src/core/ai-settings/composer-display.ts';
import {composerEntityRegistry,composerEntityPaste,detectComposerEntity} from '../../../src/ai/chat/composer-entities.ts';
import {openComposerEntity} from '../../../src/ai/chat/composer-entity-open.ts';
import {projectComposer,recoverComposer} from '../../../src/ai/chat/composer-serialization.ts';
import {composerMessageLayout,composerEntitySpans,splitComposerMessage} from '../../../src/ai/chat/composer-message.ts';
import {projectComposerMessage} from '../../../src/ai/chat/composer-projection.ts';
import {groupAttachmentsForTurn} from '../../../src/ai/chat/ai-quote.ts';
import {persistSafeItem} from '../../../src/ai/chat/ai-message-queue.ts';
import {renderPromptAttachments} from '../../../src/ai/core/ai-attachment-block.ts';
import {wrapTurnReminder} from '../../../src/ai/chat/ai-turn-reminder.ts';
import {iconSvg} from '../../../src/core/icons.ts';

const examples={url:'https://example.org/docs?q=a%20b#x',path:'"C:\\项目 文件\\说明.md"',directory:'frontend/src/ai/',
    location:'src/index.ts:12:7-16:8',markdown:'[说明](https://example.com/guide)',commit:'ad76ed63',
    issue:'https://github.com/example/repo/pull/23',internal:'cadt-memo://workspace/item/it-123',block:'{\n  "v": 1\n}'};
test('清单、类型开关、正文位置、历史、队列与模型投影一致',()=>{
    assert.equal(composerEntityRegistry.size,COMPOSER_ENTITY_SPECS.length);
    for(const {kind,key} of COMPOSER_ENTITY_SPECS) {
        assert.ok(iconSvg(composerEntityRegistry.get(kind).icon),kind);
        if(!examples[kind]) continue;
        const raw=examples[kind];
        const parts=composerEntityPaste(' '+raw+' ',composerDisplayPolicy().enabled);
        assert.equal((parts[1] as any)?.kind,kind);
        for(const settings of [{[key]:false},{aiRichComposer:false}]) assert.deepEqual(composerEntityPaste(raw,composerDisplayPolicy(settings).enabled),[raw]);
        const links=[];
        const {text,items}=projectComposer(parts,'',links);
        assert.equal(text,' '+raw+' ');assert.equal(items.length,0);
        assert.equal(projectComposer(recoverComposer(text,items,'',links),'').text,text);
        const {composerLayout}=composerMessageLayout(text,items,links);
        const queued=persistSafeItem({text:raw,composerLayout});
        assert.deepEqual(composerEntitySpans(raw,queued.composerLayout),[{kind,start:0,id:raw}]);
        assert.equal(projectComposerMessage({role:'user',content:raw,composerLayout}),raw);
        assert.equal((splitComposerMessage(raw,[],{layout:composerLayout}).parts[0] as any).kind,kind);
        assert.deepEqual(splitComposerMessage(raw,[],{layout:composerLayout,settings:{[key]:false}}).parts,[raw]);
        assert.deepEqual(splitComposerMessage(raw,[],{}).parts,[raw]);
    }
});
test('一次完整粘贴才识别，拒绝危险协议、混合文本、命令、非法范围，中文路径和 Git 引用可用',()=>{
    const detect=(s:string)=>detectComposerEntity(s,composerDisplayPolicy().enabled);
    for(const raw of ['打开 https://example.org/','https://x.test/\nhttps://y.test/','javascript:alert(1)','https://a:b@x.test','file://server/share','\\\\server\\share','/clear','/abc/gi','src/a.ts:20-1','plugin:missing:ticket:a','12345678','https://x.test/ 备注']) assert.equal(detect(raw),undefined,raw);
    assert.equal(detect('file:///C:/%E9%A1%B9%E7%9B%AE/test.go')?.target,'C:/项目/test.go');
    assert.equal(detect('"src/我的 测试.ts"')?.kind,'path');
    for(const raw of ['1/2','输入/输出','feature/composer','https://example.org/，帮忙看看','a@b.org','src/a.ts:12:8-12:4']) assert.equal(detect(raw),undefined,raw);
    assert.equal(detect('Dockerfile')?.kind,'path');
    assert.equal(detect('/usr/')?.kind,'directory');
    assert.equal(detect('localhost:5173/settings')?.kind,'url');
    assert.equal(detect('https://github.com/example/repo/issues/31')?.kind,'issue');
    assert.equal(detect('cadt-message://session-abc/15')?.kind,'internal');
    assert.equal(detect('cadt-page://patches')?.kind,'internal');
    assert.equal(detect('ERROR 500\n    at file.js:3\n    at file.js:9')?.kind,'block');
    assert.equal(detect('function hello() {\n  return 1;\n}')?.kind,'block');
});
test('内部链接只按重新校验的原文跳转，拒绝未知页面、附加命令和关闭显示的引用',async()=>{
    const opened:unknown[]=[],errors:string[]=[];
    const ctx:any={settings:{},currentSession:()=>null,flash:(text:string)=>errors.push(text),
        navigation:{openComposerObject:{
            memo:raw=>opened.push(['memo',raw]),page:id=>opened.push(['page',id]),
            message:async(id,index)=>{opened.push(['message',id,index]);return true;},
        }}};
    const open=(raw:string)=>openComposerEntity(ctx,{id:'a',kind:'internal',label:'引用',raw,target:'cadt-page://agents'});
    open('cadt-memo://global/item/it-7');
    open('cadt-page://patches');
    open('cadt-message://side-v1-session-abc/12');
    open('cadt-page://unknown');
    open('cadt-message://session-abc/12?cmd=delete');
    ctx.settings.aiRichComposer=false;
    open('cadt-page://agents');
    await Promise.resolve();
    assert.deepEqual(opened,[['memo','cadt-memo://global/item/it-7'],['page','patches'],['message','side-v1-session-abc',12]]);
    assert.equal(errors.length,3);
});

test('网页元素截图占用独立图片位置，视频不占用文本附件序号',()=>{
    const image={kind:'image',id:'p',label:'图',data:'YQ==',mime:'image/png'};
    const element={kind:'element',id:'e',label:'按钮',content:'选中按钮',shot:{...image,name:'shot'},shotName:'shot'};
    const video={kind:'video',id:'v',label:'test.mp4',data:'YQ==',mime:'video/mp4'};
    const {text,items}=projectComposer([element,video,image,'看这里',...composerEntityPaste(examples.url,()=>true)],'');
    const {images,texts,videos}=groupAttachmentsForTurn(items);
    const {composerLayout}=composerMessageLayout(text,items);
    const content=wrapTurnReminder(renderPromptAttachments(texts))+'\n\n'+text;
    const projected=projectComposerMessage({role:'user',content,images,attachments:texts,videos,composerLayout});
    assert.match(projected,/<element_reference ref="网页元素1" source="attachments" index="1"/);
    assert.match(projected,/<image ref="图1" index="2"/);
    assert.ok(projected.endsWith(examples.url));assert.equal(videos.length,1);assert.equal(images.length,2);
    const snap=persistSafeItem({text,attachments:items,composerLayout});
    assert.equal(snap.missingMedia,true);assert.ok(!JSON.stringify(snap).includes('YQ=='));
});

test('真实 DOM：原文切换、撤销、预览、目录、截图晚到和消息气泡',t=>inBrowser(t,[
    './src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-message-render.ts','./src/ai/chat/composer-selection.ts',
],async(api,check)=>{
    const input=api.composerInputHost(document.createElement('textarea')),attach=document.createElement('div');document.body.append(input,attach);
    const noop=()=>{},settings:any={},session={id:'demo'};let menu=[],calls=0,seq=0,opened='',preview='';
    const backend={WebFetch:async()=>{calls++;return {title:'网页',text:'<b>不执行</b>'};},ReadClipboardFiles:async()=>({entries:[{path:'D:/我的 目录',isDir:true}]}),
        ShowInFolder:async(path:string)=>{opened=path;},GetPathInfo:async()=>({isDir:true})};
    const c=api.createAIComposer({el:{input,attach},settings,backend,currentSession:()=>session,entryOf:()=>null,nextAttachSeq:()=>++seq,
        ui:{updateSendState:noop,updateContextCount:noop},showContextMenu:rows=>{menu=rows;},flash:noop,hideSlash:noop,
        navigation:{resolveComposerPath:path=>path,openComposerLink:url=>{opened=url;}},openAttachmentDoc:item=>{preview=item.content;}});
    const port=api.composerControl(input);input.focus();
    const click=(label:string,kind:string)=>{
        input.querySelector(`[data-kind=${kind}]`).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
        const row=menu.find(row=>row.label===label);check(!!row,'缺少菜单：'+label);return row.action();
    };
    const raw='https://example.org/full/some/url?x=1';
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'V',ctrlKey:true,shiftKey:true}));port.pastePlain(raw);
    check(port.value===raw && !input.querySelector('.composer-token'),'仅这次用纯文本粘贴');
    port.value='';port.pastePlain(raw);
    check(calls===0 && port.value===raw && !c.getAttachments().length,'未附加或自动联网');
    click('显示原文','url');check(input.querySelector('.composer-raw')?.textContent===raw && port.value===raw,'原文不改发送');
    click('恢复富元素','url');check(!input.querySelector('.composer-raw'),'还原');
    await click('预览网页（联网）','url');check(calls===1 && preview.includes('<b>不执行</b>') && port.value===raw,'网页按需纯文本预览');
    input.querySelector('[data-kind=url]').click();check(opened===raw,'导航目标是完整链接');
    const snap=c.captureComposerMessage();check(snap.composerLayout.entities[0].length===raw.length && !snap.attachments.length,'捕获位置');
    const message={role:'user',content:raw,composerLayout:snap.composerLayout};
    const render=api.createAIMessageRender({settings,appendUserImages:noop,appendUserVideos:noop,appendUserAttachmentCards:noop,appendActions:noop,msgHost:()=>document.body});
    const row=render.renderMessage(message,0,session,document.body);check(row.querySelector('[data-kind=url]'),'气泡还原链接');
    api.composerBubbleMenu(row.querySelector('[data-kind=url]')).action();
    check(row.querySelector('.composer-raw')?.textContent===raw && message.content===raw,'已发消息显示原文不改变消息');
    api.composerBubbleMenu(row.querySelector('.composer-raw')).action();check(!row.querySelector('.composer-raw'),'已发消息还原');
    port.pastePlain(raw);input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));
    check(port.value===raw && !input.querySelector('.composer-token'),'撤销自动富化保留原文');
    port.value='';port.pastePlain('{\n"hello":true\n}');click('展开预览','block');check(input.querySelector('.composer-excerpt')?.textContent===port.value,'展开 JSON');
    click('收起预览','block');check(!input.querySelector('.composer-excerpt'),'收起 JSON');
    const dirData=new DataTransfer();dirData.items.add(new File([''],'目录'));
    port.value='';await c.handleInputPaste({clipboardData:dirData,preventDefault:noop});
    check(input.querySelector('[data-kind=directory]') && !c.getAttachments().length,'剪贴板文件夹只附目录路径');
    port.value='';await c.attachPaths(['D:/我的 目录']);check(input.querySelector('[data-kind=directory]') && !c.getAttachments().length,'拖入文件夹只附路径');
    input.querySelector('[data-kind=directory]').click();check(opened==='D:/我的 目录/','目录定位');
    port.value='';c.addAttachment({kind:'element',label:'按钮',content:'选中',preview:'按钮摘要',picks:[{selector:'#example'}]});
    const img=document.createElement('canvas');img.width=img.height=8;
    const done=c.attachImageDataUrl('shot',img.toDataURL(),{elementShot:true});port.pastePlain('后文');
    check(await done && input.querySelector('.composer-element-thumb') && c.getAttachments()[0].shot?.data,'晚到截图仍绑定原元素');
    click('显示原文','element');check(c.getAttachments()[0].shot.data && input.querySelector('.composer-raw').textContent==='按钮摘要','切换原文不丢元素数据');
    c.rich.dispose();
},'','',{strict:true}));
