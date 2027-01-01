import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {readFileSync} from 'node:fs';

test('真实支线标签：定位摘录 / 中文输入 / 双击发送 / 保留草稿 / 切换主面板 / 停止 / 转正', t =>
    inBrowser(t, ['./src/bridge/views/bridge-sidechat-view.ts','./src/ai/chat/ai-input-stack.ts','./src/ai/chat/ai-sidechat.ts',
        './src/ai/chat/ai-slash.ts','./src/core/text/composer-editor.ts'], async (api, check) => {
        const drafts = new Map([['s','来自来源的引用']]);
        let active = false, askOnly = true, busy = false, fail = false, stops = 0, calls = 0;
        const noop=()=>{};
        const session={id:'s',sideOf:'p',sideChatMode:'ask',messages:[]};
        const sessionById=(id:string)=>id==='s'?session:null;
        const streams=new Map();
        const stack=api.createAIInputStack({
            view:{el:{},settings:{},ui:{},flash:noop,showContextMenu:noop},files:{backend:{}},menu:{},
            turn:{currentSession:noop,sessionById,streams,compactOf:noop,isSessionBusy:()=>busy,stopGeneration:()=>{busy=false;stops++;streams.clear();}},
            pending:{},commands:{},mailbox:{},expand:{},
        });
        const slashMod=api.createAISlash({bridgeEnabled:()=>false,el:{},ui:{},showNote:noop,listSkills:async()=>[]});
        const mod=api.createAISidechat({sessionById,currentSession:noop,getSessions:()=>[session],setDraft:(id:string,text:string)=>drafts.set(id,text)});
        const mount = () => {
            if(busy) streams.set('s',{sessionId:'s'});
            const doc = {name:'测试支线',sideChat:'s',sideChatMeta:{ownerTitle:'母会话'}} as Record<string, any>;
            const view = api.createBridgeSideChat({docs:[], activateDoc:()=>{},addDocToFocusedGroup:()=>{},closeDocNow:()=>{},
                els:{tabsHost:document.body}, aiPanel:{
                    bridgeSideChatState:()=>({ok:true,inPlace:active,ownerId:askOnly?'p':'',ownerTitle:'母会话',askOnly,sourceCount:1,streaming:busy}),
                    bridgeSideChatDraft:(id: string)=>drafts.get(id),
                    bridgeSideInput:(id:string,host:any)=>mod.mountInput(id,host,{inputStack:stack,slashMod,composerExpand:{notifyHosts:noop},sessionScopeRoot:()=>'',runningBackgroundCountOf:()=>0}),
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
        const input = () => root.querySelector<HTMLElement>('.ai-input')!;
        const control=()=>api.composerControl(input());
        check(control().value==='来自来源的引用' && !control().disabled,'标签读来源预填；切走母会话不妨碍旁问');
        const excerpt = root.querySelector('.sidechat-source-message') as HTMLElement;
        const more = () => root.querySelector<HTMLButtonElement>('.sidechat-more')!;
        check(!root.querySelector('.sidechat-head,.sidechat-toolbar,.sidechat-menu'),'默认没有标题、来源栏和展开的菜单');
        check(getComputedStyle(excerpt).display==='none','来源折叠');
        more().click();
        const toggle = root.querySelector<HTMLButtonElement>('.sidechat-menu-item')!;
        check(toggle.textContent==='查看继承历史 · 1','更多菜单保留来源入口');
        toggle.click();
        check(getComputedStyle(excerpt).display!=='none' && more().getAttribute('aria-expanded')==='false','查看来源后关闭菜单');
        check(!root.querySelector('.sidechat-chip'),'无全局胶囊');
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,cancelable:true}));check(!calls,'输入法不误发');
        const enter=()=>input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
        fail=true;enter();enter();await new Promise(r=>setTimeout(r,30));check(calls===1 && !!control().value,'双 Enter 合并，失败留稿');
        fail=false;enter();control().value='下一条草稿';input().dispatchEvent(new Event('input'));
        await new Promise(r=>setTimeout(r,30));check(control().value==='下一条草稿','迟到成功不覆盖新输入');
        doc.tabUnmount();doc.pane.remove();busy=true;doc=mount();root=doc.sideChatRoot;
        check(control().value==='下一条草稿','关闭重开恢复原稿');
        (root.querySelector('.ai-stop') as HTMLButtonElement).click();check(stops===1,'停止只指向此支线');
        more().click();
        root.querySelector<HTMLButtonElement>('.sidechat-menu-item:nth-child(2)')!.click();
        check(!askOnly,'显式转为独立会话');
        doc.tabUnmount();
    }, readFileSync(new URL('../../../src/styles/settings.css',import.meta.url),'utf8'),
        readFileSync(new URL('../../../index.html',import.meta.url),'utf8').match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-dialog")/)![0],{strict:true}));

test('工作侧聊连续开四页，带问题只发一次，历史复用原页，改权限只作用于子会话', t =>
    inBrowser(t, ['./src/ai/turn/ai-turn-runtime.ts','./src/ai/compose/turn-factory.ts','./src/core/ui/conversation-view.ts','./src/ai/chat/ai-chat-placeholders.ts','./src/core/text/composer-editor.ts','./src/bridge/views/bridge-sidechat-view.ts','./src/ai/chat/ai-sidechat.ts',
        './src/ai/chat/ai-input-stack.ts','./src/ai/settings/ai-model-actions.ts','./src/ai/chat/ai-slash.ts','./src/ai/compose/composer-expand-factory.ts'], async (api, check) => {
        const parent = {id:'p',workspace:'D:/a',scope:'full',messages:[{role:'user',content:'hello'}]};
        const rows:any[]=[parent], docs:any[]=[], drafts=new Map(), texts=new Map(), sent:string[]=[];
        const hosts = new Map();
        let menuTarget:any;
        let streaming=false,compactId='',stopped='';
        const runtime=api.createAITurnRuntime({
            current:()=>parent,clearUnread:()=>{},onTurnState:()=>{},
            view:{visible:()=>true,sync:()=>{},invalidate:key=>inputStack.refreshActivity(key)},
        });
        const turn=api.createTurnDomain({
            el:{},streams:runtime.streams,session:{current:()=>parent,profileOf:()=>({}),entryOf:()=>({})},
            composer:{attachments:()=>[]},compact:{queuedOf:()=>null},ui:{},turnStart:runtime,stop:{},actions:{},round:{},cards:{},
        });
        const byId=(id:string)=>rows.find(r=>r.id===id)||drafts.get(id);
        const noop=()=>{};
        const panelInput=document.querySelector<HTMLTextAreaElement>('#ai-input')!;
        const inputStack=api.createAIInputStack({
            view:{ui:{updateContextCount:noop,updateSendState:noop},settings:{},el:{input:panelInput},flash:noop,showNote:noop,showContextMenu:noop},
            files:{backend:{},nextAttachSeq:()=>1,listSkills:async()=>[]},menu:{canExpand:()=>true},
            turn:{streams:runtime.streams,currentSession:()=>parent,sessionById:byId,compactOf:key=>key===compactId,
                stopGeneration:s=>{stopped=s.sessionId;runtime.detachStream(s);},isSessionBusy:key=>runtime.streams.has(key)||key===compactId,
                submitText:()=>{throw Error('误发给主会话');}},commands:{},pending:{},mailbox:{},expand:{},
        });
        const modelActions=api.createAIModelActions({el:{},catalogMatch:()=>null,ui:{},config:()=>({
            activeProfileId:'p1',activeModelId:'m1',profiles:[{id:'p1',provider:'openai',
                models:[{id:'m1',model:'test-model',reasoningEffort:'high'}]}],
        })});
        const composerExpand=api.createAIComposerExpandDomain(inputStack.expanded);
        const slashMod=api.createAISlash({bridgeEnabled:()=>false,el:{},ui:{},showNote:noop,listSkills:async()=>[{name:'sample',content:'x'}],
            workspace:{findFiles:async()=>({files:[{name:'main.go',path:'src/main.go',dir:'src'}]}),
                joinPath:(root:string,rel:string)=>root+'/'+rel}});
        let view:any, rejectTurn:()=>void, submittedItems:any[]=[];
        const mod=api.createAISidechat({drafts,getSessions:()=>rows,currentSession:()=>parent,sessionById:byId,
            createSessionData:(title:string)=>({id:String(docs.length),title}),openSideChatTab:(spec:any)=>view.openSideChatTab(spec),
            setDraft:(id:string,text:string)=>texts.set(id,text),renderSessionList:()=>{},persistSessions:()=>{}});
        view=api.createBridgeSideChat({docs,els:{tabsHost:document.body},addDocToFocusedGroup:()=>{},
            activateDoc:(d:any)=>{if(!d.pane)view.createSideChatView(d);},closeDocNow:()=>{throw Error('意外关闭');},
            aiPanel:{
                bridgeSideChatState:(id:string)=>id==='ask'
                    ? {ok:true,kind:'side',ownerId:'p',askOnly:true,inPlace:true,streaming} : id==='chat' ?
                    {ok:true,kind:'chat',ownerId:'',inPlace:true,count:byId(id).messages.length,visualOff:byId(id).visualMode==='off',scope:byId(id).scope,streaming} :
                    {ok:true,work:id!=='p',ownerId:id==='p'?'':'p',inPlace:true,scope:byId(id).scope,streaming},
                bridgeSideChatStats:()=>({rounds:2,steps:3,total:23000,cacheRate:82,ctxPct:17,windowSize:12000}),
                bridgeRenderSideChat:(body:HTMLElement)=>{if(!body.children.length)body.append(document.createElement('div'));return true;},
                bridgeSideChatContextMenu:(_event:MouseEvent,target:any)=>{menuTarget=target;},
                bridgeSideChatHostRegister:(id:string,host:any)=>hosts.set(id,host),
                bridgeSideChatDraft:(id:string)=>texts.get(id),bridgeSaveSideChatDraft:(id:string,v:string)=>texts.set(id,v),
                bridgeSideInput:(id:string,host:any)=>mod.mountInput(id,host,{surface:{
                    turn:{...turn,mountPrivacy:()=>({scheduleRefresh:noop}),syncCtxCompactButton:noop},
                    estimate:()=>({tokens:2040,windowSize:12000,percent:0.17}),banner:noop,context:noop,
                    renderQuota:noop,worktree:{syncChip:noop},
                },inputStack,modelActions,persist:noop,composerExpand,slashMod,sessionScopeRoot:()=>'/repo',showPermissionMenu:({option}:any)=>option('scope','edit'),pickerMod:{forSession:()=>({showModelPicker:noop,closeModelPicker:noop})},runningBackgroundCountOf:()=>0}),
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
        // 主面板已按自己的宽度与任务栏高度定位，标签页不能继承这些像素值。
        document.querySelector<HTMLElement>('#ai-scroll-btn')!.style.cssText='left:980px;bottom:240px;right:auto';
        for(let i=0;i<4;i++) mod.openSideChat({question:i===3?'验证':''});
        await new Promise(r=>setTimeout(r,20));
        check(docs.length===4 && new Set(docs.map(d=>d.sideChat)).size===4,'连续开页保留全部标签');
        const editor=(doc:any)=>api.composerControl(doc.sideChatView.input);
        check(docs.every(d=>d.sideChatView.input.isContentEditable),'工作侧聊默认使用结构化输入框');
        check(sent.join(',')==='验证'&&rows.length===2&&!editor(docs[3]).value,'仅带参数自动发送一次');
        view.openSideChatTab({sessionId:docs[3].sideChat});
        check(docs.length===4&&sent.length===1,'历史定位原页');
        const root:HTMLElement = docs[0].sideChatRoot;
        const permission = root.querySelector<HTMLButtonElement>('.ai-permission-pill')!;
        const model = root.querySelector<HTMLElement>('.ai-model-pill')!;
        root.style.width = '680px';
        check(!model.id && !permission.id && !root.querySelector('.ai-composer [id^="ai-"]'),'侧聊不能复制主面板 ID');
        check(permission.querySelector('.ai-permission-icon svg') && permission.querySelector('.ai-chip-chev svg') &&
            permission.classList.contains('danger') && getComputedStyle(permission).color==='rgb(210, 30, 40)','完全权限显示警告色、图标和下拉箭头');
        const name = model.querySelector<HTMLElement>('.ai-model-name')!;
        const icon = model.querySelector<HTMLElement>('.ai-model-ico')!;
        const center = (el:HTMLElement) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
        check(name.offsetWidth && Math.abs(center(name)-center(icon))<1 && name.offsetLeft>icon.offsetLeft+icon.offsetWidth,
            '模型图标和名称同排居中并保留间距');
        check(getComputedStyle(docs[0].sideChatView.input).fontSize==='17px','侧聊使用聊天字号');
        root.style.width = '320px';
        check(!name.offsetWidth && icon.offsetWidth && !model.querySelector<HTMLElement>('.ai-chip-chev')!.offsetWidth,
            '窄侧聊保留模型图标，收起名称和箭头');
        const emptyInput = docs[0].sideChatView.input;
        check(emptyInput.scrollHeight <= emptyInput.clientHeight && emptyInput.clientHeight > 0, '窄侧聊占位文字不触发滚动条');
        root.style.width = '';
        permission.click();
        check(!permission.classList.contains('danger') && permission.querySelector('.ai-permission-icon svg'),'切换权限重绘图标和危险状态');
        check(byId(docs[0].sideChat).scope==='edit'&&byId(docs[1].sideChat).scope==='full'&&parent.scope==='full','继承后权限独立');
        const bridge=composerExpand.bridgeMethods, id=docs[0].sideChat;
        const todos = root.querySelector<HTMLElement>('.ai-todos')!;
        check(todos.classList.contains('hidden'), '无任务时不占输入区空间');
        byId(id).todos = [{content:'校对侧聊',status:'in_progress'},{content:'核对主聊',status:'pending'}];
        hosts.get(id).refresh();
        check(!todos.classList.contains('hidden') && todos.querySelector('.ai-todos-sum')?.textContent==='1 进行中 · 1 待处理' &&
            docs[1].sideChatRoot.querySelector('.ai-todos.hidden'), '任务按侧聊隔离');
        todos.querySelector<HTMLButtonElement>('.ai-todos-head')!.click();
        const firstRow = todos.querySelector('.ai-todo-item.in_progress');
        hosts.get(id).refresh();
        check(firstRow?.isConnected && firstRow.textContent==='校对侧聊','轮询不重建未变化的展开清单');
        byId(id).todos = [{content:'校对侧聊',status:'completed'}];
        hosts.get(id).refresh();
        check(todos.querySelector('.ai-todo-item.completed') && todos.classList.contains('alldone'),'更新进度时保留展开状态');
        byId(id).todos = [];
        hosts.get(id).refresh();
        check(todos.classList.contains('hidden') && !todos.childElementCount, '清空任务移除旧进度');
        const input=docs[0].sideChatView.input,port=editor(docs[0]);
        check(root.querySelector('.ai-stats .ai-ctx-ring') && root.querySelector('.ai-stats')?.textContent.includes('缓存命中 82%'),'统计行保留图标和上下文环');
        const bottomButton=root.querySelector<HTMLButtonElement>('.ai-scroll-btn')!;
        check(bottomButton.classList.contains('hidden'),'初始贴底时回到底部按钮隐藏');
        const transcript=docs[0].sideChatBody;
        docs[0].pane.style.height='620px';
        byId(id).todos = [{content:'生成可视化', status:'in_progress'}];
        streaming=true;
        hosts.get(id).refresh();
        const composer = root.querySelector<HTMLElement>('.ai-composer')!;
        const sessionButton=root.querySelector<HTMLButtonElement>('.ai-stats .ai-stat-btn')!;
        sessionButton.click();
        check(root.querySelector('.ai-stat-pop:not(.hidden)') && document.querySelector('#ai-session-pop.hidden'),'统计详情仅在当前标签页打开');
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
        check(!root.querySelector('.ai-stat-pop:not(.hidden)'),'Esc 关闭标签页统计详情');
        const statsWrap = root.querySelector<HTMLElement>('.ai-stats-wrap')!;
        root.style.width='1420px';
        for (const [width, expected] of [['min(100%, 920px)', 920], ['720px', 720], ['100%', 1398]] as const) {
            root.style.setProperty('--ai-fullscreen-width',width);
            check(composer.offsetWidth===expected && todos.offsetWidth===expected &&
                statsWrap.offsetWidth===(width==='100%' ? 1396 : expected-4), '任务、输入框和统计栏跟随 AI 宽度 '+width);
            const style=getComputedStyle(transcript);
            check(parseFloat(style.paddingLeft)===composer.offsetLeft &&
                transcript.clientWidth-parseFloat(style.paddingRight)===composer.offsetLeft+composer.offsetWidth,'消息列对齐输入框 '+width);
        }
        root.style.setProperty('--ai-fullscreen-width','920px');
        root.style.width='560px';
        check(composer.offsetWidth===538 && todos.offsetWidth===538,'窄分栏按本栏可用宽度收缩');
        const chart=document.createElement('div');
        chart.style.cssText='height:1200px;flex:none';
        transcript.append(chart);
        await Promise.resolve();
        const gap=()=>transcript.scrollHeight-transcript.clientHeight-transcript.scrollTop;
        check(gap()<=1 && transcript.scrollTop>200,'侧聊加入长图后贴底');
        transcript.dispatchEvent(new WheelEvent('wheel',{deltaY:-180}));
        transcript.scrollTop-=180;
        transcript.dispatchEvent(new Event('scroll'));
        const rect=bottomButton.getBoundingClientRect(), viewport=transcript.getBoundingClientRect();
        check(rect.width && rect.top>=viewport.top && viewport.bottom-rect.bottom>=0 && viewport.bottom-rect.bottom<=16 &&
            Math.abs(rect.left+rect.width/2-viewport.left-viewport.width/2)<2,'主面板已定位时，侧聊按钮仍在本栏任务清单上方居中');
        check(bottomButton.querySelector('svg') && bottomButton.getAttribute('aria-label')==='回到底部','侧聊按钮有独立图标和名称');
        chart.style.height='1600px';
        hosts.get(id).refresh();
        check(gap()>180 && bottomButton.offsetWidth,'上翻期间可视化继续长高，按钮仍然可用');
        bottomButton.click();
        check(gap()<=1 && !bottomButton.offsetWidth,'点击回到底部并隐藏按钮');
        chart.remove();
        root.style.removeProperty('--ai-fullscreen-width');
        root.style.width='';
        byId(id).todos = [];
        streaming=false;
        hosts.get(id).refresh();
        docs[0].pane.style.height='';
        const {sendBtn,stopBtn}=docs[0].sideChatView;
        const placeholder = port.placeholder;
        // 切换流时不触发整页刷新。宿主快照仍为空闲，按钮必须读取运行时。
        compactId=id;
        inputStack.queueMod.enqueueItem({sessionId:id,text:'接续消息',attachments:[]});
        inputStack.queueMod.renderMessageQueue();
        const hint=docs[0].sideChatView.hint;
        check(hint.textContent.includes('已排队 1 条') && !stopBtn.classList.contains('hidden'),'压缩中显示排队提示和停止');
        compactId='';
        inputStack.queueMod.clearQueueForSession(id);
        const parentStream=runtime.attachStream({sessionId:'p'});
        runtime.attachStream({sessionId:id});
        check(!hint.textContent && !stopBtn.classList.contains('hidden') && sendBtn.classList.contains('hidden'),'出队后接续生成，立即显示停止并清除旧提示');
        hosts.get(id).refresh();
        check(!stopBtn.classList.contains('hidden'),'过期宿主快照不能覆盖运行态');
        stopBtn.click();
        check(stopped===id && runtime.owns(parentStream) && !sendBtn.classList.contains('hidden'),'停止只结束侧聊并恢复发送');
        runtime.detachStream(parentStream);
        streaming=true;runtime.attachStream({sessionId:id});hosts.get(id).refresh();
        check(placeholder && port.placeholder===placeholder && !placeholder.includes('排队'),'生成时沿用侧聊原占位文案');
        check(sendBtn.classList.contains('hidden') && !stopBtn.classList.contains('hidden'),'执行时只显示停止');
        port.value='补充指示';input.dispatchEvent(new Event('input'));await Promise.resolve();
        check(!sendBtn.classList.contains('hidden') && stopBtn.classList.contains('hidden'),'有内容只显示发送');
        streaming=false;runtime.detachStream(runtime.streams.get(id));hosts.get(id).refresh();
        port.value='/side 不能嵌套';input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await Promise.resolve();
        check(port.value==='/side 不能嵌套' && sent.length===1,'禁止侧聊再次发起侧聊且保留草稿');
        bridge.bridgeComposerExpandWrite(id,'展开编辑');
        check(port.value==='展开编辑'&&editor(docs[1]).value===''&&texts.get(id)==='展开编辑','展开编辑和草稿按页同步');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true}));
        check(sent.length===1,'中文组字不发');
        input.focus();
        port.value='请看@f 的定义';
        port.setSelectionRange(4,4);
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));
        check(port.value==='请看@file: 的定义' && port.selectionStart===8,'侧聊 Tab 原位补齐前缀，保留后文');
        port.setRangeText('ma',8,8,'end');
        await new Promise(r=>setTimeout(r,180));
        check(docs[0].sideChatRoot.querySelector('.ai-file-option'),'文件补全 '+docs[0].sideChatRoot.querySelector('.ai-slash')?.textContent);
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab'}));
        const card=input.querySelector('.composer-token[data-kind="reference"]');
        check(card?.dataset.tip==='/repo/src/main.go' && port.value==='请看@src/main.go 的定义','Tab 原位添加支线工作区引用并保留后文');
        check(card.textContent==='main.go' && !docs[0].sideChatRoot.querySelector('.ai-file-card'),'引用只展示一次');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',cancelable:true}));
        check(!input.querySelector('.composer-token') && port.value==='请看 的定义','移除引用，不吞掉后文');
        port.value='/sam';
        input.dispatchEvent(new Event('input'));
        check(docs[0].sideChatRoot.querySelector('.ai-slash-item'),'主命令组件提供技能补全');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab'}));
        check(port.value==='[技能：sample]' && sent.length===1,'Tab 只插入技能胶囊');
        const removeSkill=()=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',cancelable:true}));
        removeSkill();
        port.value='请用/sam检查';
        port.setSelectionRange(6,6);
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        check(sent.length===1 && port.value==='请用[技能：sample]检查','Enter 原位插入，不提交、不丢后文');
        removeSkill();
        port.setRangeText('/sam',2,2,'end');
        docs[0].sideChatRoot.querySelector('.ai-slash-item').click();
        check(sent.length===1 && port.value==='请用[技能：sample]检查','点击只插入');
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(sent.length===2&&sent[1]==='请用[技能：sample]检查'&&port.value===''&&submittedItems.length===1&&submittedItems[0].content==='x','再次按 Enter 只提交一次');
        check(document.querySelectorAll('#ai-input').length===1,'侧页不复用主控件 ID');
        port.value='失败草稿';
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,10));
        check(port.value==='','起轮前同步消费正文');
        bridge.bridgeComposerExpandWrite(id,'新输入');
        rejectTurn!();
        await new Promise(r=>setTimeout(r,10));
        check(port.value==='新输入','失败不覆盖新稿');
        bridge.bridgeComposerExpandWrite(id,'');
        const restore=Array.from(docs[0].sideChatRoot.querySelectorAll('button')).find((b:any)=>b.textContent==='取回失败稿') as HTMLButtonElement;
        restore.click();
        check(port.value==='失败草稿','失败稿可取回');
        bridge.bridgeComposerExpandWrite(id,'');
        inputStack.queueMod.enqueueItem({sessionId:id,text:'队列消息',attachments:[]});
        inputStack.queueMod.renderMessageQueue();
        check(!docs[1].sideChatRoot.querySelector('[data-queue-id]'),'其他会话不显示队列');
        docs[0].sideChatRoot.querySelector('[aria-label=编辑排队消息]').click();
        check(port.value==='队列消息'&&!inputStack.queueMod.itemsForSession(id).length,'共用队列编辑回填原页');
        const viewKey=input.closest('.ai-composer').dataset.dropComposer;
        mod.openSideChat({index:0,selected:true,quote:'hello'});
        const selected=docs.at(-1);
        const cards=()=>selected.sideChatRoot.querySelectorAll('.composer-token[data-kind="message_quote"]');
        await new Promise(r=>setTimeout(r,10));
        check(cards().length===1&&sent.length===2&&editor(selected).logicalText==='\uFFFC','选文进入引用胶囊，不自动发送');
        selected.tabUnmount();
        view.createSideChatView(selected);
        await new Promise(r=>setTimeout(r,10));
        check(cards().length===1,'重挂只保留一份选文');
        const selectedMark=editor(selected).value;
        editor(selected).setRangeText('解释一下',1,1,'end');
        selected.sideChatView.input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(selectedMark.startsWith('[引用1：')&&sent.at(-1)===selectedMark+'解释一下'&&submittedItems.length===1&&submittedItems[0].content==='hello'&&
            submittedItems[0].scope==='selection'&&submittedItems[0].source==='user'&&!cards().length,'引用和问题一同发送并清除');
        parent.messages.push({role:'assistant',content:'整条回答'},{role:'user',content:'后续问题'});
        const child=mod.openSideChat({index:1,quote:'整条回答',selected:false});
        const whole=docs.at(-1);
        await new Promise(r=>setTimeout(r,10));
        check(child.messages.at(-1).content==='后续问题'&&sent.length===3&&
            whole.sideChatRoot.querySelector('.composer-token[data-kind="message_quote"]')?.dataset.tip.includes('整条回答'),'整条引用不截断后续历史，也不自动发送');
        const wholeMark=editor(whole).value;
        editor(whole).setRangeText('继续解释',1,1,'end');
        whole.sideChatView.input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,20));
        check(wholeMark.startsWith('[引用1：')&&sent.at(-1)===wholeMark+'继续解释'&&submittedItems.length===1&&submittedItems[0].scope==='message'&&
            submittedItems[0].index===1&&submittedItems[0].source==='assistant'&&submittedItems[0].content==='整条回答','发送整条引用');
        panelInput.value='初始主稿';
        const main=view.openSideChatTab({sessionId:'p',title:'主会话'});
        check(editor(main).value===panelInput.value,'主会话标签读取面板草稿');
        editor(main).value='从标签输入';
        main.sideChatView.input.dispatchEvent(new Event('input'));
        check(panelInput.value==='从标签输入','标签同步到面板');
        panelInput.value='面板回写';
        inputStack.composerMod.resizeInput();
        check(editor(main).value==='面板回写' && port.value==='队列消息','面板同步到同会话，侧聊草稿独立');
        check(main.sideChatRoot.dataset.conversation==='main' && main.sideChatRoot.querySelector('.ai-model-pill'),'主会话使用同一模板');
        const mainInput = main.sideChatView.input, previousDraft = editor(main).value;
        await main.activation;
        mainInput.focus();
        const restored=docs[3];
        restored.tabUnmount();
        restored.pane.remove();
        view.createSideChatView(restored);
        await new Promise(r=>setTimeout(r,20));
        check(document.activeElement===mainInput,'恢复工作侧聊视图保留主会话输入焦点');
        const offersSide = async () => {
            mainInput.focus();
            editor(main).value='/';
            editor(main).setSelectionRange(1,1);
            mainInput.dispatchEvent(new Event('input'));
            await new Promise(r=>setTimeout(r,20));
            const commands = main.sideChatRoot.querySelector('.ai-slash').textContent;
            check(commands.includes('/compact'),'主会话标签页正常补全命令');
            return commands.includes('/side');
        };
        check(await offersSide(),'有历史时主会话标签页可补全侧聊');
        parent.messages.length=0;
        check(!await offersSide(),'清空后同一标签页不再补全侧聊');
        parent.messages.push({role:'user',content:'重新提问'});
        check(await offersSide(),'首发后无需切换标签即可再次补全侧聊');
        mainInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
        editor(main).value=previousDraft;
        mainInput.dispatchEvent(new Event('input'));
        rows.push({id:'chat',mode:'chat',scope:'edit',noWorkspace:true,messages:[],visualMode:'off',todos:[{text:'不显示'}]});
        const chat=view.openSideChatTab({sessionId:'chat',title:'单聊'});
        const chatRoot=chat.sideChatRoot, chatInput=chat.sideChatView.input;
        chat.pane.style.height='600px';
        chatRoot.style.width='680px';
        check(chatRoot.dataset.conversation==='chat' && chatRoot.querySelector('.ai-stats.hidden') && chatRoot.querySelector('.ai-stats-wrap > .ai-permission-pill'),
            '聊天独立类型、权限移至统计行');
        check(!chatRoot.querySelector('.ai-composer .ai-permission-pill') && chatRoot.querySelector('.ai-todos.hidden') &&
            chatRoot.querySelector('.ai-visual-notice').textContent==='配图已禁用','隐藏工作控件，配图按标签会话显示');
        const voice=chatRoot.querySelector('.session-voice-input');
        check(voice && getComputedStyle(voice).order==='2' && getComputedStyle(chat.sideChatView.sendBtn).order==='2',
            '聊天语音和发送按钮跟随输入框排列');
        const chatBody=chat.sideChatBody;
        const greeting=chatRoot.querySelector('.ai-chat-greeting');
        const placeholders=api.createAIChatPlaceholders({dom:{create:(tag:string)=>document.createElement(tag)}});
        chatBody.replaceChildren();
        api.mountChatGreeting(chatBody,placeholders.emptyState('chat'));
        check(greeting.offsetHeight>0 && !chatBody.offsetHeight,'空聊天显示问候语');
        const chatComposer=chatRoot.querySelector('.ai-composer');
        const position=()=>chatComposer.getBoundingClientRect().top-chatRoot.getBoundingClientRect().top;
        const start=position();
        api.leaveChatGreeting(chatBody);
        chatBody.innerHTML='<div>有消息</div>';
        await Promise.resolve();
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
            const move=chatComposer.getAnimations().find(a=>a.effect.getKeyframes().some(k=>k.translate));
            check(move && Math.abs(position()-start)<2,'首条消息从原位置开始下移');
            move.finish();
        }
        check(!greeting.offsetHeight && chatBody.offsetHeight>0 && position()>start,'有记录后恢复底部布局');
        chatRoot.style.width='1400px';
        check(chatRoot.querySelector('.ai-composer').offsetWidth===800 && getComputedStyle(chatBody).paddingLeft==='300px',
            '单聊与主面板聊天模式使用同一 800px 阅读列');
        chatRoot.style.width='';
        editor(chat).value='/side 不可嵌套';
        chatInput.dispatchEvent(new Event('input'));
        chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await Promise.resolve();
        check(sent.length===4 && editor(chat).value==='/side 不可嵌套','聊天禁用侧聊指令且保留草稿');
        editor(chat).value='简短提问';
        chatInput.dispatchEvent(new Event('input'));
        chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(resolve=>setTimeout(resolve,10));
        check(sent.at(-1)==='简短提问' && panelInput.value==='面板回写','聊天投递不覆盖工作会话');
        const rightClick=new MouseEvent('contextmenu',{bubbles:true,cancelable:true});
        chatBody.firstElementChild.dispatchEvent(rightClick);
        check(rightClick.defaultPrevented && menuTarget?.sessionId==='chat' && menuTarget.body===chatBody,'消息区右键交给当前标签页菜单');
        menuTarget.addMessageQuote({source:'assistant',index:0,scope:'selection',content:'标签页引用'});
        check(chatRoot.querySelector('.composer-token[data-kind="message_quote"]') && panelInput.value==='面板回写','引用插入此页输入框');
        rows.push({id:'ask',sideOf:'p',sideChatMode:'ask',scope:'read',messages:[]});
        const ask=view.openSideChatTab({sessionId:'ask',title:'旧追问'});
        const askInput=ask.sideChatView.input;
        check(askInput.isContentEditable && !ask.sideChatRoot.querySelector('.ai-plus-btn,.ai-model-pill,.ai-permission-pill'),'旧追问复用编辑器，仅保留文本能力');
        askInput.focus();
        editor(ask).value='/';
        editor(ask).setSelectionRange(1,1);
        askInput.dispatchEvent(new Event('input'));
        await new Promise(resolve=>setTimeout(resolve,10));
        const choices=ask.sideChatRoot.querySelector('.ai-slash').textContent;
        check(!choices,'旧追问不提供命令或技能');
        editor(ask).value='追问正文';
        askInput.dispatchEvent(new Event('input'));
        askInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(resolve=>setTimeout(resolve,20));
        check(sent.at(-1)==='追问正文' && !editor(ask).value && panelInput.value==='面板回写','旧追问投递后只清空本页');
        for(const d of docs)d.tabUnmount();
        let refused=false;
        try {await mod.attachSidePaths(viewKey,['D:/a']);} catch {refused=true;}
        check(refused,'旧实例不再接收拖放');
        check(!bridge.bridgeComposerExpandState(id).ok,'卸载即断开展开页');
        input.textContent='旧页';
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        await new Promise(r=>setTimeout(r,10));
        check(sent.length===6,'卸载后快捷键不再提交');
    },['ai','settings'].map(f=>readFileSync(new URL('../../../src/styles/'+f+'.css',import.meta.url),'utf8')).join('\n') +
        '\n:root { --fs-15:17px; --ai-pill-danger-fg:rgb(210,30,40); --ctl-h-md:28px; }',
        readFileSync(new URL('../../../index.html',import.meta.url),'utf8').match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-dialog")/)![0],{strict:true}));

test('流式提问与审批按标签页接管共享 Composer，换题、收起、恢复不影响其他会话', t =>
    inBrowser(t, ['./src/bridge/views/bridge-sidechat-view.ts','./src/ai/chat/ai-input-takeover.ts',
        './src/ai/chat/ai-message-hosts.ts','./src/ai/chat/ai-sidechat-bridge.ts'], async (api, check) => {
        const parent = {id:'p', workspace:'D:/a'}, side = {id:'s', sideOf:'p', sideChatMode:'work', workspace:'D:/a'};
        const currentSession = () => parent;
        const sessionById = (id:string) => id === 'p' ? parent : id === 's' ? side : null;
        const hosts = api.createAIMessageHosts({visible:()=>false,current:currentSession});
        const panel = document.querySelector<HTMLElement>('#ai-takeover')!;
        const noop = () => {};
        const records:any[] = [];
        let approval:any = null, env:any = null, answer = '', decision = '';
        const {takeoverMod} = api.createAIInputTakeover({
            view:{el:{takeover:panel,composer:panel.parentElement},ui:{},flash:noop,positionOverlays:noop,
                scrollToBottom:noop,refreshTabTakeovers:hosts.refreshTakeovers},
            sessions:{currentSession,sessionById,isSessionBusy:()=>true,currentScopeOf:()=>'read'},
            approvals:{pendingApprovals:new Map(),currentPendingApprovalEntry:(id:string)=>id==='s'?approval:null,
                currentPendingEnvEntry:(id:string)=>id==='s'?env:null},
            systemTakeoverHost:{pick:()=>null},plans:{},decisions:{
                decideApproval:(msg:any,allowed:boolean)=>{decision=msg.toolCallId+':'+allowed;approval=null;takeoverMod.updateComposerTakeover(true);},
            },
            questions:{records:()=>records,viewOf:(r:any)=>r,draftOf:(r:any)=>r.answers,
                submit:(r:any,answers:any[])=>{
                    answer=r.subject.session.id+':'+answers.map(a=>a.selected[0]).join(',');
                    records.length=0;
                    takeoverMod.updateComposerTakeover();
                    return true;
                }},
        });
        const bridge = api.createAISideChatBridge({currentSession,sessionById,takeoverMod:()=>takeoverMod});
        let renders = 0;
        const view = api.createBridgeSideChat({docs:[],els:{tabsHost:document.body},aiPanel:{
            bridgeSideChatState:(id:string)=>({ok:true,work:true,ownerId:id==='s'?'p':'',inPlace:true,streaming:true}),
            bridgeSideOptions:()=>({}),bridgeSideChatDraft:(id:string)=>'未发草稿'+id,
            bridgeRenderSideChat:()=>{renders++;return true;},
            bridgeSideChatHostRegister:hosts.registerSideChatHost,bridgeSideChatHostUnregister:hosts.unregisterSideChatHost,
            bridgeSideChatTakeover:bridge.renderSideChatTakeover,
        }});
        const doc:any = {name:'侧边聊天',sideChat:'s',sideChatMeta:{}};
        const other:any = {name:'工作会话',sideChat:'p',sideChatMeta:{kind:'main'}};
        view.createSideChatView(doc);
        view.createSideChatView(other);
        const root:HTMLElement = doc.sideChatRoot;
        const composer = root.querySelector<HTMLElement>('.ai-composer')!;
        const host = composer.querySelector<HTMLElement>('.ai-takeover')!;
        const input = composer.querySelector<HTMLTextAreaElement>('.ai-input')!;
        const click = (selector:string) => host.querySelector<HTMLButtonElement>(selector)!.click();
        const count = renders;
        const otherInput = other.sideChatRoot.querySelector('.ai-input');
        otherInput.focus();
        const question = (id:string)=>({id,question:'问题'+id,options:[{label:'答案'+id}]});
        records.push({subject:{session:side},key:'ask1',toolMessage:{toolCallId:'ask1'},
            ask:{state:'pending',questions:[question('1'),question('2')]},
            answers:['1','2'].map(id=>({id,selected:[],custom:''}))});
        takeoverMod.updateComposerTakeover();
        check(document.activeElement === otherInput, '后台侧聊提问不抢走另一个输入框的焦点');
        check(composer.classList.contains('ai-takeover-active') && !host.classList.contains('hidden') &&
            host.querySelector('.ai-ask-takeover') && getComputedStyle(input.closest('.ai-input-wrap')!).display==='none',
            '流中出现问题即替换普通输入，不依赖刷新消息或切换标签');
        click('.ai-takeover-collapse');
        click('.ai-takeover-bar');
        click('.ai-ask-option');
        check(host.textContent!.includes('问题2') && !panel.children.length &&
            !other.sideChatRoot.querySelector('.ai-takeover-active'), '第二题留在侧聊，其他宿主不受影响');
        click('.ai-ask-option');
        click('.ai-takeover-foot .primary');
        check(answer==='s:答案1,答案2' && host.classList.contains('hidden') &&
            !composer.classList.contains('ai-takeover-active') && input.value==='未发草稿s', '回答后恢复原草稿');
        approval={toolMessage:{toolCallId:'approval1'},approval:{kind:'worktree',action:'create'}};
        takeoverMod.updateComposerTakeover(true);
        check(!!host.querySelector('.ai-approval-actions'), '等待审批时显示操作');
        click('.ai-approval-actions button');
        check(decision==='approval1:false' && host.classList.contains('hidden'), '拒绝只结算当前审批');
        env={toolMessage:{toolCallId:'env1',envAsk:{name:'TEST'}}};
        takeoverMod.updateComposerTakeover(true);
        const field = host.querySelector<HTMLInputElement>('.env-ask-input')!;
        field.value='draft';
        takeoverMod.updateComposerTakeover(true);
        check(field.isConnected && field.value==='draft', '其他会话刷新不重建进行中的表单');
        env=null;
        takeoverMod.updateComposerTakeover();
        check(!field.isConnected && renders===count, '取消释放表单，接管切换不重绘消息');
        records.push({subject:{session:parent},key:'ask2',toolMessage:{toolCallId:'ask2'},
            ask:{state:'pending',questions:[question('3')]},answers:[{id:'3',selected:[],custom:''}]});
        takeoverMod.updateComposerTakeover();
        check(!composer.classList.contains('ai-takeover-active') && panel.querySelector('.ai-ask-takeover') &&
            other.sideChatRoot.querySelector('.ai-takeover-active .ai-ask-takeover'), '主会话在面板和标签页都可回答，侧聊保持独立');
        records.length=0;
        takeoverMod.updateComposerTakeover();
        check(!panel.children.length && !other.sideChatRoot.querySelector('.ai-takeover-active'), '主会话取消后两处都恢复');
        doc.tabUnmount();
        other.tabUnmount();
        hosts.dispose();
    }, ['ai','settings'].map(f=>readFileSync(new URL('../../../src/styles/'+f+'.css',import.meta.url),'utf8')).join('\n'),
    readFileSync(new URL('../../../index.html',import.meta.url),'utf8').match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-session-pop")/)![0]+"</div></div>",{strict:true}));

test('团队顾问卡打开只读子代理对话，复用标签，按主模型和顾问分轮显示并刷新',t=>
    inBrowser(t,['./src/ai/agent/agent-conversation.ts','./src/ai/group/ai-team-view.ts','./src/ai/group/ai-team-model.ts',
        './src/bridge/views/bridge-agent-view.ts','./src/ai/chat/ai-message-render.ts','./src/ai/tools/ai-tool-cards.ts',
        './src/ai/session/ai-session-store.ts'],async(api,check)=>{
        const team=document.createElement('section');
        document.body.append(team);
        const call={role:'tool',name:'consult_advisor',advisorName:'Pro',advisorSessionId:'owner',ts:123456,
            advisorPrompt:'问题：\n选哪个？\n\n必要背景：\nA 快，B 稳',status:'running',content:''};
        const owner={id:'owner',title:'选型',advisorModelRef:'a|pro',messages:[call],_archiveSidecarTotal:1};
        const old=api.encodeMessageEvent({...call,status:'done',advisorPrompt:'之前的问题',content:'之前的回复'},'old',true);
        const tools=api.createAIToolCards({settings:{},currentSession:()=>owner,assistantName:()=>'默认名字',
            getScopeRoot:()=>'',appendActions:()=>{},resolveAIImages:()=>{},ui:{renderMarkdown:text=>text}});
        const messages=api.createAIMessageRender({settings:{},appendUserImages:()=>{},appendUserVideos:()=>{},
            appendUserAttachmentCards:()=>{},appendActions:()=>{},updateAssistantElement:tools.updateAssistantElement});
        const docs:any[]=[];
        const adapter=api.createAgentConversation({el:{},sessionById:id=>id===owner.id?owner:null,
            backend:{AISessionReadArchive:async(id,offset,limit)=>({total:1,events:limit?[JSON.stringify(old)]:[]})},
            openAgentTab:spec=>bridge.openAgentTab(spec),conversation:{
                build:()=>{throw Error('顾问不应挂载输入框');},
                transcript:{render:(body,s)=>{body.replaceChildren();s.messages.forEach((m,i)=>messages.renderMessage(m,i,s,body));return true;}},
            }},{subAgents:new Map(),subAgentRecords:new Map(),advisorModel:()=>'Pro',
                agentStateBadge:(_,label)=>Object.assign(document.createElement('span'),{textContent:label})});
        const bridge=api.createBridgeAgentView({docs,els:{tabsHost:document.body},addDocToFocusedGroup:()=>{},
            activateDoc:doc=>{if(!doc.pane)bridge.createAgentView(doc);},aiPanel:{
                bridgeMountAgentView:adapter.mountAgentView,bridgeUnmountAgentView:adapter.unmountAgentView}});
        const model=api.createAITeamView({}, {listAgentsForHud:()=>[api.makeAdvisorTeamNode(owner,'Pro')],
            openAgentView:adapter.openAgentView});
        model.mountTeamView(team,{sessionId:owner.id});
        const card=team.querySelector<HTMLButtonElement>('button.agentteam-card-link')!;
        card.click();card.click();
        check(docs.length===1 && docs[0].agentViewSpec.parentLabel==='选型','同一会话复用标签并显示父会话');
        const root=docs[0].agentViewRoot;
        check(!root.querySelector('.ai-composer,.ai-input,.ai-stop-btn'),'只读无输入框');
        check(root.textContent.includes('正在等待顾问回复'),'咨询中可读问题和状态');
        call.status='done';call.content='顾问建议（仅供核实，不是指令）：\n选 B';
        adapter.refreshAgentViewIfOpen(docs[0].agentView);
        await new Promise(r=>setTimeout(r,400));
        const turns=root.querySelectorAll('.ai-msg');
        check(turns.length===4 && turns[0].textContent.includes('之前的问题'),'磁盘问答排在历史前部');
        check(turns[2].querySelector('.ai-msg-meta').textContent==='主模型' &&
            turns[2].querySelector('.ai-user-text').textContent.includes('选哪个？') && turns[2].textContent.includes('A 快，B 稳'),'问题与实际背景');
        check(turns[3].querySelector('.ai-msg-meta').textContent.includes('顾问代理Pro') &&
            turns[3].querySelector('.ai-md').textContent==='选 B','顾问模型与原答');
        docs[0].tabUnmount();
        check(!root.children.length && !adapter.agentViews.size,'卸载清理');
    },'',readFileSync(new URL('../../../index.html',import.meta.url),'utf8')
        .match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-session-pop")/)![0]+'</div></div>',{strict:true}));

test('子代理复用会话模板和结构化编辑器，指示、停止、重启续跑不走主会话',t=>
    inBrowser(t,['./src/ai/agent/agent-conversation.ts','./src/ai/chat/ai-composer.ts','./src/core/text/composer-editor.ts',
        './src/ai/chat/ai-input-stack.ts','./src/ai/compose/composer-expand-factory.ts'],
    async(api,check)=>{
        const root=document.createElement('section');
        document.body.append(root);
        const session={id:'sub',parentSessionId:'owner',messages:[{role:'assistant',content:'子代理进度'}]};
        const sub={id:'sub',key:'registry-123',toolCallId:'call-42',parentSessionId:'owner',rootSessionId:'owner',state:'running',startedAt:Date.now(),session};
        const calls:string[]=[];
        const live=new Map([['sub',sub]]), records=new Map();
        const transcripts=new Map([['registry-123',[{role:'tool',name:'read_file',arguments:'{"path":"chat.ts"}',text:'读取结果'}]]]);
        const noop=()=>{};
        const stack=api.createAIInputStack({
            view:{ui:{updateContextCount:noop,updateSendState:noop},settings:{},el:{input:document.querySelector('#ai-input')},flash:noop,showNote:noop,showContextMenu:noop},
            files:{backend:{},nextAttachSeq:()=>1,listSkills:async()=>[]},menu:{canExpand:()=>true},
            turn:{streams:new Map(),currentSession:()=>({id:'parent'}),sessionById:noop,compactOf:noop,isSessionBusy:()=>false},
            commands:{},pending:{},mailbox:{},expand:{},
        });
        const adapter=api.createAgentConversation({el:{},getSessions:()=>[],sessionById:()=>null,flash:()=>{},
            conversation:{build:stack.sessionPorts.buildComposer,
                transcript:{render:(body,s)=>{body.textContent=s.messages[0].arguments || s.messages[0].content;return true;}}}},
            {subAgents:live,subAgentRecords:records,subAgentTranscripts:transcripts,agentStateBadge:()=>document.createElement('span'),
                canReviveRecord:()=>({ok:true}),steerSubAgent:(s,t)=>{calls.push(s.id+':'+t);return {};},
                startSubCompact:(record,opts)=>{calls.push('compact:'+record.id+':'+opts.auto);return true;},
                stopSubAgentDeep:s=>calls.push('stop:'+s.id),resumeAgentRun:id=>{calls.push('resume:'+id);return {ok:true};}});
        const view=adapter.mountAgentView(root,{toolCallId:'call-42',sessionId:'owner',subId:'sub'});
        check(root.querySelector('.ai-messages')?.textContent==='子代理进度','使用任务自己的消息');
        check(!root.querySelector('.ai-model-pill,.ai-plus-btn,.ai-mode-pill,.ai-pill'),'无模型权限或附件入口');
        const input=root.querySelector<HTMLElement>('.ai-input')!;
        check(input.isContentEditable,'使用公共编辑器');
        check(view.ui.root.querySelectorAll('button').length===1 && !view.ui.root.classList.contains('hidden'),'输入区只显示发送按钮');
        root.classList.add('agentview-root');
        root.style.width='360px';
        const field=input.getBoundingClientRect(),send=view.ui.send.getBoundingClientRect();
        check(field.width>160 && send.width===34 && Math.abs(field.top-send.top)<10,'窄窗短消息与发送按钮同行');
        check(getComputedStyle(root.querySelector('.ai-agent-view-context')!).display==='none','窄窗收起副标题');
        root.style.width='1100px';
        check(view.ui.root.offsetWidth===800 && view.ui.body.clientWidth-parseFloat(getComputedStyle(view.ui.body).paddingLeft)*2===800,'消息和输入框共用聊天列宽');
        session.messages[0].content='新的进度';
        adapter.refreshAgentViewIfOpen('registry-123');
        await new Promise(r=>setTimeout(r,400));
        check(view.ui.body.textContent==='新的进度','注册键刷新工具调用 ID 打开的标签');
        api.composerControl(input).value='核对时间';
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        api.composerControl(input).value='继续核对';
        input.dispatchEvent(new Event('input'));
        view.ui.send.click();
        view.stopExtra.click();
        live.clear();records.set('sub',{...sub,state:'interrupted',resumeAvailable:true});
        adapter.renderAgentView(view);
        check(view.ui.send.getAttribute('aria-label')==='续跑','恢复记录提供续跑');
        view.ui.send.click();
        check(calls.join(',')==='sub:核对时间,sub:继续核对,stop:sub,resume:sub','操作只投递给子代理');
        records.set('sub',{...sub,state:'done',continuable:true,session:{...session,summary:{text:'已有历史摘要'}}});
        adapter.renderAgentView(view);
        const compact=root.querySelector<HTMLButtonElement>('button[aria-label="压缩上下文"]');
        check(!!compact,'已有摘要的可续记录仍显示压缩入口');
        compact!.click();
        check(calls.at(-1)==='compact:sub:false','压缩只作用于当前记录，不触发续跑');
        adapter.unmountAgentView(root);
        records.set('sub',{...sub,state:'done',session:null,continuable:false});
        const cold=adapter.mountAgentView(root,{toolCallId:'call-42',sessionId:'owner',subId:'sub'});
        check(cold.ui.body.textContent==='{"path":"chat.ts"}','回收后从注册键读取工具参数');
        adapter.unmountAgentView(root);
        const wrong=adapter.mountAgentView(root,{toolCallId:'call-42',sessionId:'other',subId:'sub'});
        check(api.composerControl(wrong.input).disabled,'不接受其他会话伪配的任务');
        adapter.unmountAgentView(root);
        check(!root.children.length,'释放标签');
    },['tokens','ai','settings','ai/summary'].map(name=>readFileSync(new URL('../../../src/styles/'+name+'.css',import.meta.url),'utf8')).join('\n'),
    readFileSync(new URL('../../../index.html',import.meta.url),'utf8')
        .match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-session-pop")/)![0]+'</div></div>',{strict:true}));


test('主面板空态按可用高度居中，聊天首条消息带输入框平滑下移', t =>
    inBrowser(t, ['./src/ai/chat/ai-chat-placeholders.ts'], async (api, check) => {
        const host = document.querySelector<HTMLElement>('#ai-messages')!;
        const composer = document.querySelector<HTMLElement>('.ai-composer')!;
        const ui = api.createAIChatPlaceholders({
            dom: {create:(tag:string)=>document.createElement(tag)}, ui:{assistantName:()=> '小橘'},
        });
        const welcome = ui.emptyState('empty');
        host.append(welcome);
        const box = welcome.getBoundingClientRect();
        const region = host.getBoundingClientRect();
        check(Math.abs(box.top + box.bottom - region.top - region.bottom + 100) < 2, '扣除底部输入区域后垂直居中');
        const size = welcome.firstElementChild.offsetWidth;
        check(size >= 64 && size <= 88, '看板娘尺寸');
        host.replaceChildren();
        host.classList.add('ai-chat-mode');
        api.mountChatGreeting(host,ui.emptyState('chat'));
        const start = composer.getBoundingClientRect().top;
        api.leaveChatGreeting(host);
        host.textContent = '第一条消息';
        await Promise.resolve();
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
            check(Math.abs(composer.getBoundingClientRect().top-start)<2,'输入框从居中位置出发');
            for (const animation of composer.getAnimations()) animation.finish();
        }
        check(composer.getBoundingClientRect().top > start + 80,'输入框落到底部');
    },readFileSync(new URL('../../../src/styles/ai.css',import.meta.url),'utf8'),
    '<div id="ai-panel" style="height:650px;width:680px"><div id="ai-messages" class="ai-messages" style="padding-bottom:100px"></div>'+
    '<div class="ai-bottom-stack"><div class="ai-chat-greeting"></div><div class="ai-composer" style="height:60px"></div></div></div>',{strict:true}));

test('跨视图输入区共用发送门禁、脱敏、上下文估算和统计操作，释放后不再响应',t=>
    inBrowser(t,['./src/ai/chat/composer-surface.ts','./src/ai/compose/turn-factory.ts',
        './src/ai/settings/ai-manage-dialogs.ts','./src/core/ui/conversation-view.ts'],async(api,check)=>{
        const a={id:'a'}, b={id:'b',privacyMode:'on',messages:[]};
        const root=document.createElement('section');
        document.body.append(root);
        const ui=api.createConversationView(root,'main');
        const el=ui.refs, input=ui.input, noop=()=>{};
        const blocked:any[]=[];
        let auto=false;
        const turn=api.createTurnDomain({
            el:{},streams:{get:noop},session:{current:()=>a,profileOf:s=>s===b?{privacy:{enabled:true,level:'l2'}}:null,
                entryOf:()=>({modalities:{image:false}})},
            composer:{attachments:()=>[]},compact:{queuedOf:noop,autoEnabled:()=>auto,
                autoOnGateBlocked:(s,tokens)=>blocked.push([s,tokens])},ui:{},turnStart:{},stop:{},actions:{},round:{},cards:{},
        });
        const dialogs=api.createAIManageDialogs({
            el:{},currentSession:()=>a,buildApiMessages:()=>[],promptTextOf:()=>'',getConfig:()=>({}),
            contextWindowOf:()=>200,toolsTokenEstimate:()=>5,getAttachments:()=>{throw Error('误读面板附件');},
            setCtxGate:()=>{throw Error('误写面板门禁');},
        });
        const lifetime=new AbortController();
        let items:any[]=[], restored='',compacted='',details='',isolated='';
        let running=false;
        const surface=api.mountComposerSurface({
            turn:{...turn,requestCompactSmart:(_,opts)=>{compacted=opts.session.id;}},
            estimate:dialogs.estimateCurrentTokens,banner:dialogs.updateCtxBanner,dismiss:dialogs.dismissCtxBanner,
            context:(_,host)=>{details=host.session.id;},restore:s=>{restored=s.id;},renderQuota:noop,
            worktree:{syncChip:noop,toggleForSession:async s=>{isolated=s.id;}},
        },{activity:()=>({busy:running,hint:''}),refs:el,input,todos:ui.todos,currentSession:()=>b,getAttachments:()=>items,refresh:noop,signal:lifetime.signal});
        const paint=()=>surface.refresh(false,false);
        const empty=paint();
        el.worktreeToggle.click();
        check(isolated==='b','隔离开关只操作当前标签');
        running=true;paint();running=false;
        check(el.worktreeToggle.disabled,'运行中锁定隔离开关');
        paint();
        check(el.send.disabled,'空输入不可发送');
        input.value='你好';
        check(paint().tokens>empty.tokens && !el.send.disabled,'正文进入本会话估算');
        items=[{kind:'image'}];paint();
        check(el.send.disabled && el.hint.textContent.includes('图像'),'媒体能力门禁');
        items=[];input.value='联系电话 13800138000 '+'示例'.repeat(1000);paint();
        check(el.send.disabled && !el.ctxBanner.classList.contains('hidden'),'长草稿触发上下文提醒');
        auto=true;
        const preview=paint();
        check(!el.send.disabled && !blocked.length,'自动开启后允许点击尝试压缩，编辑时不发起压缩');
        check(surface.blocked()?.includes('草稿已保留') && blocked.length===1 && blocked[0][0]===b && blocked[0][1]===preview.tokens,
            '拦截发送并按当前标签实际草稿占用请求压缩');
        check(input.value.includes('示例'),'保留超窗草稿');
        el.ctxCompact.click();el.ctxBtn.click();
        check(compacted==='b' && details==='b','压缩和详情路由到 B');
        surface.changed();
        await new Promise(r=>setTimeout(r,350));
        check(root.querySelector('.ai-privacy-banner:not(.hidden)'),'本地输入显示脱敏提示');
        Object.assign(b,{archivedAt:42});paint();el.unarchiveBtn.click();
        check(restored==='b' && !el.archivedBanner.classList.contains('hidden'),'归档操作归属当前标签');
        lifetime.abort();restored='';el.unarchiveBtn.click();
        check(!restored && !root.querySelector('.ai-privacy-banner'),'卸载后销毁控件和事件');
    },'',readFileSync(new URL('../../../index.html',import.meta.url),'utf8')
        .match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-dialog")/)![0],{strict:true}));

test('表格与可视化围栏全屏只覆盖触发会话，切换会话及销毁宿主释放查看层', t =>
    inBrowser(t,['./src/ai/tools/ai-tool-cards.ts','./src/ai/chat/ai-image-preview.ts',
        './src/core/render/widget.ts','./src/core/conversation/conversation-lifecycle.ts'],async(api,check)=>{
        const panel=document.createElement('div');
        panel.id='ai-panel';
        panel.className='conversation-view';
        document.body.append(panel);
        const preview=api.createAIImagePreview({panel:()=>panel});
        const cards=api.createAIToolCards({settings:{},backend:{},openWidgetFullscreen:preview.openWidgetFullscreen});
        for(const kind of ['main','side','chat','subagent']){
            const root=document.createElement('div');
            root.dataset.conversation=kind;
            root.className='conversation-view sidechat-root';
            root.style.cssText='margin-left:123px;width:420px;height:300px';
            const body=document.createElement('div');
            body.innerHTML='<div class="ai-md"><table data-md-table="a"><tr><td>A</td></tr></table><div class="ai-widget"></div></div>';
            root.append(body);
            document.body.append(root);
            const life=api.createConversationLifecycle(body);
            life.switchSession('A',{refresh(){}});
            cards.enhanceAITables(body);
            body.querySelector<HTMLButtonElement>('.ai-table-fullscreen-btn')!.click();
            const inside=(selector:string)=>{
                const layer=document.querySelector(selector)!;
                check(layer?.parentElement===root,kind+' 查看层归属 '+selector);
                const bounds=layer.getBoundingClientRect(),expected=root.getBoundingClientRect();
                check(bounds.width===expected.width && bounds.left===expected.left && bounds.height===expected.height,kind+' 查看层边界');
            };
            inside('.ai-table-fullscreen');
            const widget=body.querySelector('.ai-widget')!;
            widget.append(api.buildWidgetActions(widget,'svg','diagram','<svg xmlns="http://www.w3.org/2000/svg"/>',{openFullscreen:preview.openWidgetFullscreen}));
            widget.querySelector<HTMLButtonElement>('.ai-widget-fullscreen-btn')!.click();
            check(!root.querySelector('.ai-table-fullscreen'),'同一会话只保留一个查看层');
            inside('.img-lightbox:not(.hidden)');
            life.switchSession('B',{refresh(){}});
            check(!root.querySelector('.img-lightbox:not(.hidden)'),'切换会话关闭旧图');
            body.querySelector<HTMLButtonElement>('.ai-table-fullscreen-btn')!.click();
            life.dispose();
            check(!root.querySelector('.ai-table-fullscreen') && !panel.children.length,'释放当前宿主，无面板残留');
            root.remove();
        }
    },['ai','settings'].map(f=>readFileSync(new URL('../../../src/styles/'+f+'.css',import.meta.url),'utf8')).join('\n'),'',{strict:true}));
