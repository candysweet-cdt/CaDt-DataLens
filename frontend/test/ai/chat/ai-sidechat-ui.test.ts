import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {readFileSync} from 'node:fs';

test('真实支线标签：定位摘录 / 中文输入 / 双击发送 / 保留草稿 / 切换主面板 / 停止 / 转正', t =>
    inBrowser(t, ['./src/bridge/views/bridge-sidechat-view.ts'], async (api, check) => {
        const drafts = new Map([['s','来自来源的引用']]);
        let active = false, askOnly = true, busy = false, fail = false, stops = 0, calls = 0;
        const mount = () => {
            const doc = {name:'测试支线',sideChat:'s',sideChatMeta:{ownerTitle:'母会话'}} as Record<string, any>;
            const view = api.createBridgeSideChat({docs:[], activateDoc:()=>{},addDocToFocusedGroup:()=>{},closeDocNow:()=>{},
                els:{tabsHost:document.body}, aiPanel:{
                    bridgeSideChatState:()=>({ok:true,inPlace:active,ownerTitle:'母会话',askOnly,sourceCount:1,streaming:busy}),
                    bridgeSideChatDraft:(id: string)=>drafts.get(id),
                    bridgeSaveSideChatDraft:(id: string,v: string)=>drafts.set(id,v),
                    bridgeRenderSideChat:(body: HTMLElement)=>{body.innerHTML='<div class="ai-msg sidechat-source-message">源文</div>';return true;},
                    bridgeSideChatSend:async()=>{calls++;await new Promise(r=>setTimeout(r,15));return {ok:!fail};},
                    bridgeSideChatStop:()=>{stops++;busy=false;},
                    bridgeSideChatPromote:()=>{askOnly=false;active=true;},
                }});
            view.createSideChatView(doc);
            return doc;
        };
        let doc = mount();
        let root: HTMLElement = doc.sideChatRoot;
        const input = () => root.querySelector('textarea')!;
        check(input().value==='来自来源的引用' && !input().disabled,'标签读来源预填；切走母会话不妨碍旁问');
        const excerpt = root.querySelector('.sidechat-source-message') as HTMLElement;
        const toggle = root.querySelector('.sidechat-toolbar button') as HTMLButtonElement;
        check(getComputedStyle(excerpt).display==='none','来源折叠');
        toggle.click();check(getComputedStyle(excerpt).display!=='none' && toggle.getAttribute('aria-expanded')==='true','源可查看');
        check(!root.querySelector('.sidechat-chip'),'无全局胶囊');
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,cancelable:true}));check(!calls,'输入法不误发');
        const enter=()=>input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
        fail=true;enter();enter();await new Promise(r=>setTimeout(r,30));check(calls===1 && !!input().value,'双 Enter 合并，失败留稿');
        fail=false;enter();input().value='下一条草稿';input().dispatchEvent(new Event('input'));
        await new Promise(r=>setTimeout(r,30));check(input().value==='下一条草稿','迟到成功不覆盖新输入');
        doc.tabUnmount();doc.pane.remove();busy=true;doc=mount();root=doc.sideChatRoot;
        check(input().value==='下一条草稿','关闭重开恢复原稿');
        (root.querySelector('.sidechat-stop') as HTMLButtonElement).click();check(stops===1,'停止只指向此支线');
        (root.querySelector('.sidechat-toolbar button:nth-child(2)') as HTMLButtonElement).click();
        check(!askOnly,'显式转为独立会话');
        doc.tabUnmount();
    }, readFileSync(new URL('../../../src/styles/settings.css',import.meta.url),'utf8'),'',{strict:true}));

test('工作侧聊连续开四页，带问题只发一次，历史复用原页，改权限只作用于子会话', t =>
    inBrowser(t, ['./src/bridge/views/bridge-sidechat-view.ts','./src/ai/chat/ai-sidechat.ts',
        './src/ai/chat/ai-input-stack.ts','./src/ai/settings/ai-model-actions.ts','./src/ai/chat/ai-slash.ts','./src/ai/compose/composer-expand-factory.ts'], async (api, check) => {
        const parent = {id:'p',workspace:'D:/a',scope:'full',messages:[{role:'user',content:'hello'}]};
        const rows:any[]=[parent], docs:any[]=[], drafts=new Map(), texts=new Map(), sent:string[]=[];
        const byId=(id:string)=>rows.find(r=>r.id===id)||drafts.get(id);
        const noop=()=>{};
        const inputStack=api.createAIInputStack({
            view:{ui:{},settings:{},el:{},flash:noop,showNote:noop,showContextMenu:noop},
            files:{backend:{},nextAttachSeq:()=>1,listSkills:async()=>[]},menu:{canExpand:()=>true},
            turn:{streams:new Map(),currentSession:()=>parent,sessionById:byId,compactOf:noop,isSessionBusy:()=>false,
                submitText:()=>{throw Error('误发给主会话');}},commands:{},pending:{},mailbox:{},expand:{},
        });
        const modelActions=api.createAIModelActions({el:{},config:()=>({profiles:[]}),ui:{}});
        const composerExpand=api.createAIComposerExpandDomain(inputStack.expanded);
        const slashMod=api.createAISlash({el:{},ui:{},showNote:noop,listSkills:async()=>[{name:'sample',content:'x'}],
            workspace:{findFiles:async()=>({files:[{name:'main.go',path:'src/main.go',dir:'src'}]}),
                joinPath:(root:string,rel:string)=>root+'/'+rel}});
        let view:any, rejectTurn:()=>void, submittedItems:any[]=[];
        const mod=api.createAISidechat({drafts,getSessions:()=>rows,currentSession:()=>parent,sessionById:byId,
            createSessionData:(title:string)=>({id:String(docs.length),title}),openSideChatTab:(spec:any)=>view.openSideChatTab(spec),
            setDraft:(id:string,text:string)=>texts.set(id,text),renderSessionList:()=>{},persistSessions:()=>{}});
        view=api.createBridgeSideChat({docs,els:{tabsHost:document.body},addDocToFocusedGroup:()=>{},
            activateDoc:(d:any)=>{if(!d.pane)view.createSideChatView(d);},closeDocNow:()=>{throw Error('意外关闭');},
            aiPanel:{
                bridgeSideChatState:(id:string)=>({ok:true,work:true,ownerId:'p',inPlace:true,scope:byId(id).scope}),
                bridgeSideChatDraft:(id:string)=>texts.get(id),bridgeSaveSideChatDraft:(id:string,v:string)=>texts.set(id,v),
                bridgeSideInput:(id:string,host:any)=>mod.mountInput(id,host,{inputStack,modelActions,persist:noop,composerExpand,slashMod,sessionScopeRoot:()=>'/repo',showPermissionMenu:({option}:any)=>option('scope','edit'),pickerMod:{forSession:()=>({showModelPicker:noop,closeModelPicker:noop})},runningBackgroundCountOf:()=>0}),
                bridgeSideOptions:(id:string,k:string,v:string)=>mod.settings(id,k,v,{isSessionBusy:()=>false,
                    permissionActions:{setScope:(scope:string,s:any)=>{s.scope=scope;}}}),
                bridgeSideChatSend:(id:string,text:string,options:any)=>mod.submitSide(id,text,async()=>{
                    submittedItems=options?.items || [];
                    if (text==='失败草稿') {
                        await new Promise<void>(resolve=>{rejectTurn=resolve;});
                        return {ok:false};
                    }
                    sent.push(text);
                    return {ok:true};
                }),
            }});
        for(let i=0;i<4;i++) mod.openSideChat({question:i===3?'验证':''});
        await new Promise(r=>setTimeout(r,20));
        check(docs.length===4 && new Set(docs.map(d=>d.sideChat)).size===4,'连续开页保留全部标签');
        check(sent.join(',')==='验证'&&rows.length===2&&!docs[3].sideChatRoot.querySelector('textarea').value,'仅带参数自动发送一次');
        view.openSideChatTab({sessionId:docs[3].sideChat});
        check(docs.length===4&&sent.length===1,'历史定位原页');
        docs[0].sideChatRoot.querySelector('[aria-label^=权限]').click();
        check(byId(docs[0].sideChat).scope==='edit'&&byId(docs[1].sideChat).scope==='full'&&parent.scope==='full','继承后权限独立');
        const bridge=composerExpand.bridgeMethods, id=docs[0].sideChat;
        const input=docs[0].sideChatView.input;
        bridge.bridgeComposerExpandWrite(id,'展开编辑');
        check(input.value==='展开编辑'&&docs[1].sideChatView.input.value===''&&texts.get(id)==='展开编辑','展开编辑和草稿按页同步');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true}));
        check(sent.length===1,'中文组字不发');
        input.focus();
        input.value='请看@ma 的定义';
        input.setSelectionRange(5,5);
        input.dispatchEvent(new Event('input'));
        await new Promise(r=>setTimeout(r,180));
        check(docs[0].sideChatRoot.querySelector('.ai-file-option'),'文件补全 '+docs[0].sideChatRoot.querySelector('.ai-slash')?.textContent);
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab'}));
        const card=docs[0].sideChatRoot.querySelector('.ai-file-card');
        check(card?.dataset.tip==='/repo/src/main.go' && input.value==='请看 的定义','Tab 添加支线工作区引用并保留后文');
        check(card.querySelector('.ai-file-meta').textContent==='路径引用 · src','显示引用方式及来源目录');
        card.querySelector('.ai-chip-remove').click();
        check(!docs[0].sideChatRoot.querySelector('.ai-file-card'),'移除文件引用');
        input.value='/sam';
        input.dispatchEvent(new Event('input'));
        check(docs[0].sideChatRoot.querySelector('.ai-slash-item'),'主命令组件提供技能补全');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab'}));
        check(input.value==='/sample','先补齐技能名再执行');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(sent.length===2&&input.value==='','选择技能只提交一次');
        check(document.querySelectorAll('#ai-input').length===1,'侧页不复用主控件 ID');
        input.value='失败草稿';
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,10));
        check(input.value==='','起轮前同步消费正文');
        bridge.bridgeComposerExpandWrite(id,'新输入');
        rejectTurn!();
        await new Promise(r=>setTimeout(r,10));
        check(input.value==='新输入','失败不覆盖新稿');
        bridge.bridgeComposerExpandWrite(id,'');
        const restore=Array.from(docs[0].sideChatRoot.querySelectorAll('button')).find((b:any)=>b.textContent==='取回失败稿') as HTMLButtonElement;
        restore.click();
        check(input.value==='失败草稿','失败稿可取回');
        bridge.bridgeComposerExpandWrite(id,'');
        inputStack.queueMod.enqueueItem({sessionId:id,text:'队列消息',attachments:[]});
        inputStack.queueMod.renderMessageQueue();
        check(!docs[1].sideChatRoot.querySelector('[data-queue-id]'),'其他会话不显示队列');
        docs[0].sideChatRoot.querySelector('[aria-label=编辑排队消息]').click();
        check(input.value==='队列消息'&&!inputStack.queueMod.itemsForSession(id).length,'共用队列编辑回填原页');
        const viewKey=input.closest('.ai-composer').dataset.dropComposer;
        mod.openSideChat({index:0,selected:true,quote:'hello'});
        const selected=docs.at(-1);
        const cards=()=>selected.sideChatRoot.querySelectorAll('.ai-chip-quote');
        await new Promise(r=>setTimeout(r,10));
        check(cards().length===1&&sent.length===2&&!selected.sideChatView.input.value,'选文进入引用卡，不自动发送');
        selected.tabUnmount();
        view.createSideChatView(selected);
        await new Promise(r=>setTimeout(r,10));
        check(cards().length===1,'重挂只保留一份选文');
        selected.sideChatView.input.value='解释一下';
        selected.sideChatView.input.dispatchEvent(new Event('input'));
        selected.sideChatView.input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(sent.at(-1)==='解释一下'&&submittedItems.length===1&&submittedItems[0].content==='hello'&&
            submittedItems[0].scope==='selection'&&submittedItems[0].source==='user'&&!cards().length,'引用和问题一同发送并清除');
        parent.messages.push({role:'assistant',content:'整条回答'},{role:'user',content:'后续问题'});
        const child=mod.openSideChat({index:1,quote:'整条回答',selected:false});
        const whole=docs.at(-1);
        await new Promise(r=>setTimeout(r,10));
        check(child.messages.at(-1).content==='后续问题'&&sent.length===3&&
            whole.sideChatRoot.querySelector('.ai-chip-quote-excerpt')?.textContent==='整条回答','整条引用不截断后续历史，也不自动发送');
        whole.sideChatView.input.value='继续解释';
        whole.sideChatView.input.dispatchEvent(new Event('input'));
        whole.sideChatView.input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(sent.at(-1)==='继续解释'&&submittedItems.length===1&&submittedItems[0].scope==='message'&&
            submittedItems[0].index===1&&submittedItems[0].source==='assistant'&&submittedItems[0].content==='整条回答','发送整条引用');
        for(const d of docs)d.tabUnmount();
        let refused=false;
        try {await mod.attachSidePaths(viewKey,['D:/a']);} catch {refused=true;}
        check(refused,'旧实例不再接收拖放');
        check(!bridge.bridgeComposerExpandState(id).ok,'卸载即断开展开页');
        input.value='旧页';
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,10));
        check(sent.length===4,'卸载后快捷键不再提交');
    },'',readFileSync(new URL('../../../index.html',import.meta.url),'utf8').match(/<div class="ai-composer">[\s\S]*?(?=<div class="ai-stats-wrap">)/)![0],{strict:true}));
