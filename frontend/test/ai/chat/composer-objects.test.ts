// 应用引用从真实输入位置到最终出站请求的行为测试。模拟只读来源，无网络或实际模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {installComposerObjects,objectLocator,parseObjectLocator,ObjectRegistry,objectSourceActions,maskObjectLocators,type ObjectTarget} from '../../../src/core/ai-settings/composer-objects.ts';
import {selectComposerObject,objectProof,readComposerObject,bindObjectTurn,captureObjectRequest} from '../../../src/ai/chat/composer-object-access.ts';
import {composerMessageLayout,normalizeComposerLayout,splitComposerMessage} from '../../../src/ai/chat/composer-message.ts';
import {composerEntityPaste} from '../../../src/ai/chat/composer-entities.ts';
import {projectComposer,recoverComposer} from '../../../src/ai/chat/composer-serialization.ts';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {projectModelHistory} from '../../../src/ai/chat/ai-notice-history.ts';
import {projectComposerMessage} from '../../../src/ai/chat/composer-projection.ts';

const ctx={root:'D:/work',sessionId:'session-123',windowId:'win'};
const target:ObjectTarget={kind:'git',id:'refs/heads/私密~branch',root:ctx.root,label:'绝不能出站'};
const raw=objectLocator(target,ctx.windowId)!;
const noop=()=>{};
const build=createAIContextEstimate({contextWindowOf:()=>100000,getSettings:()=>({}),setAnchor:noop,setSavedTokens:noop,setShrinkRatio:noop,setShrinkPressure:noop}).buildApiMessages;
function setup(t:any) {
    const state={ctx:{...ctx},enabled:true,reads:0,opens:0,approvals:0,live:true,inserted:0};
    const hub=new ObjectRegistry({context:()=>state.ctx,enabled:()=>state.enabled,sessions:()=>[],menu:noop,flash:noop,insert:()=>{state.inserted++;return true;}},[
        {kind:'git',search:async()=>[target],resolve:async()=>{state.reads++;return {state:'ok',text:'abcdef',open:()=>{state.opens++;}};}},
    ]);
    t.after(installComposerObjects(hub));
    const selected=selectComposerObject(target,ctx.sessionId)!;
    const chip={kind:'git',id:'pos-1',label:target.label,...selected};
    const links=[];
    const payload=projectComposer(['  看',chip,'！'],ctx.root,links);
    const layout=composerMessageLayout(payload.text,[],links).composerLayout;
    const message={role:'user',content:payload.text.trim(),composerLayout:normalizeComposerLayout(layout)};
    const session={id:ctx.sessionId,workspace:ctx.root,scope:'read',messages:[message]};
    const stream={};bindObjectTurn(stream,message);
    const send=(mutate?:(a:any[])=>void,run=stream)=>{
        const items=build(session,undefined,'system');
        const bind=captureObjectRequest(items);
        const text=items[1].content;
        mutate?.(items);bind(session,items,run,()=>state.live);
        return {text,ref:/<object ref="(R[a-f0-9]{16})"/.exec(text)?.[1]};
    };
    const approve=async()=>{state.approvals++;return true;};
    return {state,hub,session,send,message,approve,links,chip,stream};
}
test('定位点严格编码、归属和版本；不接受协议别名、查询、畸形编码或不完整实例',()=>{
    assert.equal(parseObjectLocator(raw).target.id,target.id);
    assert.equal(maskObjectLocators('请看'+raw+'然后继续'),'请看[本地对象]然后继续');
    for(const invalid of [raw+'?run=1',raw+'#x',raw+'/',raw+'\n',raw.replace('git','unknown'),raw.replace('%2F','%2f'),raw+'%00',raw+'%zz',raw.replace('git','job'),raw.replace('git','plan')]) assert.equal(parseObjectLocator(invalid),undefined,invalid);
    assert.equal(objectLocator({...target,kind:'term'},ctx.windowId),undefined);
    assert.equal(objectLocator({...target,root:''},ctx.windowId),undefined);
    assert.equal(objectLocator({...target,kind:'browser',version:'1',sessionId:'s'},''),undefined);
});
test('复制、手打、原文、JSON 恢复、伪造凭据只有定位，不发原文或读取编号',async t=>{
    const {session,message,state,send,chip}=setup(t);
    const parts=composerEntityPaste(raw,()=>true);
    assert.equal(typeof parts[0],'object');
    const fake={...chip,[objectProof]:{...chip[objectProof]}};
    for(const part of [raw,parts[0],fake,JSON.parse(JSON.stringify(chip))]) {
        const spans=[];const {text}=projectComposer([part],ctx.root,spans);
        message.composerLayout=composerMessageLayout(text,[],spans).composerLayout;message.content=text;
        const {text:out,ref}=send();
        assert.equal(ref,undefined);assert.doesNotMatch(out,/cadt-ref|branch|私密|绝不能/);
    }
    assert.equal(state.reads,0);
    assert.equal(projectModelHistory(session,1,true)(message,0).content,'[本地对象]');
    assert.equal(message.content,raw);
    assert.equal(projectComposerMessage({...message,composerLayout:{v:2,slots:[],resources:[null]}}),'[本地对象]');
});
test('真实登记仅绑定发送中的会话和流；一次性审批、分页、续轮换号，读取不调用定位',async t=>{
    const {session,send,approve,state,message}=setup(t);
    const a=send();assert.ok(a.ref);assert.doesNotMatch(a.text,/cadt-ref|branch|私密|绝不能|abcdef|D:\//);
    assert.equal(state.reads,0);assert.equal(state.opens,0);
    await assert.rejects(readComposerObject({...session},{ref:a.ref},approve));
    await assert.rejects(readComposerObject(session,{ref:a.ref,offset:-1},approve));
    const result=await readComposerObject(session,{ref:a.ref,view:'content',offset:1,limit:3},approve);
    assert.match(result,/bcd$/);assert.equal(state.opens,0);
    await assert.rejects(readComposerObject(session,{ref:a.ref},approve));
    const b=send(),c=send();assert.notEqual(b.ref,c.ref);
    await assert.rejects(readComposerObject(session,{ref:b.ref},approve));
    assert.equal(await readComposerObject(session,{ref:c.ref},approve),'Git 分支 · 正常');
    assert.equal(state.approvals,2);assert.equal(state.reads,2);
    assert.ok(message.content.includes(raw));assert.ok(!JSON.stringify(message).includes(a.ref));
});
test('拒绝被修改、重号、跨流复用、停止、撤销授权及审批中换根',async t=>{
    const {session,send,approve,state}=setup(t);
    for(const {ref} of [send(a=>{a[1].content+='x';}),send(a=>a.push({...a[1]})),send(undefined,{})]) {
        await assert.rejects(readComposerObject(session,{ref},approve));
    }
    const first=send();state.live=false;
    await assert.rejects(readComposerObject(session,{ref:first.ref},approve));state.live=true;
    const second=send();state.enabled=false;
    await assert.rejects(readComposerObject(session,{ref:second.ref},approve));state.enabled=true;
    const third=send();await assert.rejects(readComposerObject(session,{ref:third.ref},async()=>false));
    await assert.rejects(readComposerObject(session,{ref:third.ref},approve));
    const fourth=send();await assert.rejects(readComposerObject(session,{ref:fourth.ref},async()=>{state.ctx.root='D:/other';return true;}));
    assert.equal(state.approvals,0);assert.equal(state.reads,0);
});
test('原文模式、内存草稿和气泡原地编辑保留真实位置；跨窗口、切换会话后的菜单失效',async t=>{
    const {message,links,state,hub}=setup(t);
    const menu=objectSourceActions([target]);assert.equal(menu.length,2);menu[0].run();assert.equal(state.inserted,1);
    const restored=recoverComposer('  '+message.content,[],ctx.root,links);
    const editable=splitComposerMessage(message.content,[],{layout:message.composerLayout}).parts;
    for(const parts of [restored,editable]) assert.ok(parts.some(p=>typeof p==='object' && p[objectProof]));
    state.ctx.sessionId='other';menu[0].run();assert.equal(state.inserted,1);
    assert.equal((await hub.resolve({...ctx,root:'D:/other'},raw)).state,'denied');
    assert.equal(selectComposerObject(target,ctx.sessionId),undefined);
});
test('真实 DOM：主输入 Tab 和直接 Enter 只替换 @ 查询，不把标题写成正文或提交草稿',t=>inBrowser(t,[
    './src/core/ai-settings/composer-objects.ts','./src/core/text/composer-editor.ts','./src/ai/chat/ai-composer.ts',
    './src/ai/chat/ai-slash.ts','./src/ai/chat/composer-object-access.ts','./src/ai/chat/composer-projection.ts',
],async(api,check)=>{
    const noop=()=>{},input=api.composerInputHost(document.createElement('textarea')),slash=document.createElement('div');
    document.body.append(input,slash);
    const ctx={root:'D:/work',sessionId:'session-123',windowId:'win'},session={id:ctx.sessionId};
    const title='工具中get_state作用',id='session-abc',target={kind:'git',root:ctx.root,id:'refs/heads/main',label:'main'};
    let sends=0,sessionReads=0,gitReads=0,fileReads=0;
    const uninstall=api.installComposerObjects(new api.ObjectRegistry({context:()=>ctx,menu:noop,flash:noop,enabled:()=>true,insert:noop,
        sessions:()=>{sessionReads++;return [{id,label:title}];}},[{kind:'git',search:async()=>{gitReads++;return [target];},resolve:async()=>({state:'ok'})}]));
    const el={input,slash},slashState={open:false,items:[],index:0};
    const suggest=api.createAISlash({el,slashState,positionOverlays:noop,listSkills:async()=>[],workspace:{scopeRoot:()=>ctx.root,sessionId:()=>session.id,findFiles:async()=>{fileReads++;return {};}}});
    const c=api.createAIComposer({el,slashState,settings:{},backend:{},currentSession:()=>session,getScopeRoot:()=>ctx.root,
        sessionLinks:{sessionInfo:key=>key===id?{title}:null,openSession:noop},entryOf:()=>null,flash:noop,ui:{updateContextCount:noop,updateSendState:noop},
        hideSlash:suggest.hideSlash,runSlashCommand:suggest.runSlashCommand,isTurnBlocked:()=>false,submitText:()=>{sends++;}});
    const port=api.composerControl(input);input.addEventListener('keydown',c.handleComposerKey);input.focus();
    input.addEventListener('input',suggest.updateSlash);
    port.value='请看@，再继续';port.setSelectionRange(3,3);suggest.updateSlash();
    check(slashState.items.map(r=>r.name).join(' ')==='@file: @dir: @session: @patch: @plan: @git: @agent: @term: @job: @browser:','立即只展示十类前缀');
    await new Promise(r=>setTimeout(r,155));
    port.setRangeText('se',3,3,'end');
    check(slashState.items.length===1 && slashState.items[0].name==='@session:' && sessionReads+fileReads+gitReads===0,'部分前缀不查对象');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));
    check(port.value==='请看@session:，再继续' && port.selectionStart===11 && !input.querySelector('.composer-token'),'第一次 Tab 只补前缀');
    await new Promise(r=>setTimeout(r,155));
    check(sessionReads===1 && !gitReads && !fileReads && slash.textContent.includes(title),'前缀补齐只查会话');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));
    check(port.value==='请看session-abc，再继续' && input.querySelector('.composer-token[data-kind=session]'),'第二次 Tab 插入会话');
    for(const [query,key] of [['@session:get','Tab'],['@session:get','Enter'],['@git:main','Tab'],['@git:main','Enter']]) {
        const before='请看'+query+'，再继续';port.value=before;
        const end=before.indexOf('，');port.setSelectionRange(end,end);suggest.updateSlash();
        await new Promise(r=>setTimeout(r,155));
        check(slashState.open && slashState.items[0]?.type==='object','对象候选已加载');
        const event=new KeyboardEvent('keydown',{key,cancelable:true,bubbles:true});input.dispatchEvent(event);
        const kind=query.startsWith('@session')?'session':'git';
        const chip=input.querySelector(`.composer-token[data-kind="${kind}"]`);
        check(chip?.contentEditable==='false' && chip.querySelector('svg') && chip.textContent===(kind==='session'?title:'main'),key+' 应插入带图标的 '+kind+' 胶囊，实际：'+input.innerHTML);
        check(event.defaultPrevented && !slashState.open && sends===0,'选择不发送');
        check(port.value==='请看'+(kind==='session'?id:api.objectLocator(target,ctx.windowId))+'，再继续','选中后保留前后文');
        if(kind==='session') {
            const request=api.projectComposerMessage({role:'user',content:port.value,...c.messageLayout()});
            check(request.includes('id="session-abc"') && !request.includes(title),'会话请求只含 ID，不含标题');
        } else check(c.rich.sessionSpans()[0][api.objectProof],'键盘选入保留对象凭据');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,cancelable:true}));
        check(port.value===before,'一次撤销恢复原查询');
    }
    c.rich.dispose();uninstall();
},'','',{strict:true}));

test('真实 DOM：原地编辑点击前缀后才查询路径，换根后的旧结果不能插入',t=>inBrowser(t,[
    './src/core/ai-settings/composer-objects.ts','./src/ai/chat/composer-editable.ts','./src/core/text/composer-editor.ts',
],async(api,check)=>{
    const noop=()=>{},plain=document.createElement('textarea');plain.className='ai-edit-input';
    const host=api.composerInputHost(plain);document.body.append(host);
    const ctx={root:'D:/work',sessionId:'session-123',windowId:'win'},patterns=[];
    const hub=new api.ObjectRegistry({context:()=>ctx,enabled:()=>true,flash:noop,menu:noop,sessions:()=>[],insert:noop,
        paths:{joinPath:(root,rel)=>root+'/'+rel,findFiles:async(_,pattern)=>{patterns.push(pattern);return {files:[{name:'a.ts',path:'src/a.ts',dir:'src'}]};}}},[]);
    const uninstall=api.installComposerObjects(hub);
    const editor=new api.ComposerEditable(host,{root:()=>ctx.root,session:()=>ctx.sessionId,items:()=>[],sync:noop,tip:()=>'',open:noop});
    const port=api.composerControl(host);host.focus();
    for(const stale of [true,false]) {
        port.value='';port.setRangeText('@fi',0,0,'end');
        const row=document.querySelector<HTMLButtonElement>('.ai-slash-item');
        check(row?.textContent.includes('@file:') && patterns.length===(stale?0:1),'只提示文件前缀');row.click();
        check(port.value==='@file:','点击补齐前缀');await new Promise(r=>setTimeout(r,160));
        if(stale) ctx.root='D:/new';
        document.querySelector<HTMLButtonElement>('.ai-slash-item').click();
        check(stale?port.value==='@file:':host.querySelector('[data-kind=reference]')?.textContent==='a.ts','换根拒绝旧结果，正常选择插入文件');
    }
    check(patterns.length===2,'每次只查一种来源');editor.dispose();uninstall();
},'','',{strict:true}));

test('真实 DOM：@ 搜索分流、过期结果丢弃、对象切换、撤销与再次粘贴',t=>inBrowser(t,[
    './src/core/ai-settings/composer-objects.ts','./src/ai/chat/composer-editable.ts','./src/core/text/composer-editor.ts',
    './src/ai/chat/ai-slash.ts','./src/ai/chat/composer-object-access.ts',
],async(api,check)=>{
    const noop=()=>{},input=api.composerInputHost(document.createElement('textarea')),slash=document.createElement('div');
    document.body.append(input,slash);input.focus();
    const ctx={root:'D:/work',sessionId:'session-123',windowId:'win'};
    const target={kind:'git',root:ctx.root,id:'refs/heads/main',label:'main'};
    let menu=[],files=0,calls=0,release;
    const hub=new api.ObjectRegistry({context:()=>ctx,menu:noop,flash:noop,enabled:()=>true,insert:noop,sessions:()=>[{id:'session-abc',label:'会话 A'}]},[
        {kind:'git',resolve:async()=>{throw Error('补全不应打开对象');},search:async(_,q)=>{calls++;if(q==='old') return new Promise(r=>release=r);return [target];}},
    ]);api.installComposerObjects(hub);
    const editor=new api.ComposerEditable(input,{root:()=>ctx.root,session:()=>ctx.sessionId,items:()=>[],sync:noop,tip:()=>'',open:noop,
        sessionLinks:{sessionInfo:()=>({title:'会话 A'}),openSession:noop},actions:{menu:rows=>menu=rows,flash:noop}});
    const port=api.composerControl(input),state={open:false,items:[],index:0};
    const suggest=api.createAISlash({el:{input,slash},slashState:state,positionOverlays:noop,listSkills:async()=>[],workspace:{scopeRoot:()=>ctx.root,
        sessionId:()=>ctx.sessionId,findFiles:async(root,q)=>{files++;return q.endsWith('/')?{directories:['empty/']}:{files:[{path:'a.ts',name:'a.ts'}]};},joinPath:(root,p)=>root+'/'+p}});
    const query=async text=>{port.value=text;port.setSelectionRange(text.length,text.length);suggest.updateSlash();await new Promise(r=>setTimeout(r,150));};
    await query('@git:old');await query('@git:main');release([{...target,label:'old'}]);await Promise.resolve();await Promise.resolve();
    check(calls===2 && files===0 && slash.textContent.includes('main') && !slash.textContent.includes('old'),'对象搜索不扫路径，旧查询无效');
    slash.querySelector('button').click();const raw=port.value;
    check(raw.startsWith('cadt-ref://git/') && editor.sessionSpans()[0][api.objectProof],'补全可信');
    input.querySelector('.composer-token').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    menu.find(r=>r.label==='显示原文').action();check(input.querySelector('.composer-raw').textContent===raw,'切换保留原文');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true}));check(!input.querySelector('.composer-raw') && port.value===raw,'撤销显示切换');
    port.value='';port.pastePlain(raw);check(!editor.sessionSpans()[0][api.objectProof],'粘贴只给本地定位');
    await query('@session:');slash.querySelector('button').click();check(port.value==='session-abc','会话只放 ID');
    await query('@dir:');check(files===1 && slash.textContent.includes('empty/'),'空目录保留');
    await query('@file:a');check(files===2 && slash.textContent.includes('a.ts'),'显式文件不查目录');
    suggest.hideSlash();port.value='';
    const expand=api.composerInputHost(document.createElement('textarea'));document.body.append(expand);
    editor.mount(expand,()=>true);expand.focus();api.composerControl(expand).setRangeText('@gi',0,0,'end');
    check(document.querySelector('.ai-slash .ai-slash-item')?.textContent.includes('@git:'),'展开页先补前缀');
    expand.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
    check(port.value==='@git:','展开页回车补全前缀');
    await new Promise(r=>setTimeout(r,160));
    check(document.querySelector('.ai-slash .ai-slash-item')?.textContent.includes('main'),'展开页对象补全');
    expand.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));
    check(port.value===raw && editor.sessionSpans()[0][api.objectProof] && !document.querySelector('.ai-slash .ai-slash-item'),'展开页共用真实文档和撤销链');
    editor.dispose();
},'','',{strict:true}));
