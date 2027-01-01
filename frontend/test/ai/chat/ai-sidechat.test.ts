// ai-sidechat.test.ts：支线对话的纯函数护栏（引用块、列表排序、sideOf 判定）。
// 动作层（创建 / 带回 / 提升）依赖面板闭包，端到端行为靠手工回归清单（§6 第 11–13 条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {prepareCheckpoint,finishCheckpoint} from '../../../src/ai/chat/ai-compact-checkpoint.ts';
import {applyCompactToSession} from '../../../src/ai/chat/ai-compact.ts';
import {mergeLoadedSessions} from '../../../src/ai/session/ai-session-merge.ts';
import {groupWorkSides,workSideAllowed} from '../../../src/ai/session/side-work.ts';
import {createAISidechat, sideChatQuote, sideChatSnapshot, isSideChat} from '../../../src/ai/chat/ai-sidechat.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {encodeSessionHeader,buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {orderSessionsWithSides} from '../../../src/ai/session/ai-session-list.ts';
import {canCreateSideChat} from '../../../src/core/conversation-policy.ts';

test('创建侧聊只看已发送的用户消息，文件只读权限与会话只读分开', () => {
    const sent = {role:'user',content:'',attachments:[{kind:'image'}]};
    const main = {messages:[sent],scope:'read',streaming:true};
    assert.equal(canCreateSideChat(main), true);
    assert.equal(canCreateSideChat({messages:[],archived:[sent]}), true);
    for (const state of [{archivedAt:1},{readOnly:true},{_loadError:true},{mode:'chat'},{sideOf:'p'},
        {parentSessionId:'p'},{_stub:true,_msgCount:2}]) {
        assert.equal(canCreateSideChat({...main,...state}),false,JSON.stringify(state));
    }
    for (const flag of ['app','systemNote','notice','steer','silent']) {
        assert.equal(canCreateSideChat({messages:[{role:'assistant'}, {...sent,[flag]:true}]}),false,flag);
    }
});

test('从另一主会话标签页提问先激活来源，仅选区进入引用，切换未生效不创建', async () => {
    const source = {id:'tab', workspace:'D:/tab', messages:[{role:'user',content:'原始问题'}]};
    const panel = {...source,id:'panel'};
    let current=panel, allow=false;
    const drafts=new Map<string,any>();
    const mod=createAISidechat({drafts, getSessions:()=>[source,panel], currentSession:()=>current,
        sessionById:id=>id===source.id ? source : panel, createSessionData:title=>({id:'child',title}),
        async switchSession(id,origin) {
            assert.equal(id,source.id);
            assert.equal(origin,'side-create');
            await Promise.resolve();
            if (allow) current=source;
        },
        openSideChatTab:()=>true, renderSessionList(){},persistSessions(){},setDraft(){},
        appendParentDraft:()=>false,flash(){},logActivity(){}});
    const request={session:source,index:0,selected:true,quote:'问题'};
    await mod.openSideChatFromMessage(request);
    assert.equal(drafts.size,0);
    allow=true;
    const child=await mod.openSideChatFromMessage(request);
    assert.equal(child?.sideOf,source.id);
    assert.deepEqual(drafts.get(child!.id)._pendingQuote,{source:'user',index:0,scope:'selection',content:'问题'});
});

test('四个独立侧聊，首发去重，保留失败稿，按父分组及版本降级保护', async () => {
    const parent = {id:'A',workspace:'D:/a',messages:[{role:'user',content:'hello'}],
        scope:'full',desktopEnabled:true,approvedPaths:['D:/b/file'],readRoots:['D:/c']};
    const rows:any[] = [parent], opened:string[] = [];
    const drafts = new Map<string,any>();
    const byId = (id:string) => rows.find(x=>x.id===id) || drafts.get(id);
    const mod = createAISidechat({drafts,getSessions:()=>rows,sessionById:byId,currentSession:()=>parent,
        createSessionData:title=>({title,id:String(opened.length)}),openSideChatTab:spec=>{opened.push(spec.sessionId);return true;},
        persistSessions:()=>{},renderSessionList:()=>{},setDraft:()=>{},appendParentDraft:()=>false,
        switchSession:()=>assert.fail(),flash:()=>{},logActivity:()=>{}});
    for (let i=0;i<4;i++) mod.openSideChat();
    assert.equal(new Set(opened).size,4);
    assert.equal(rows.length,1);
    const [s1,s2,s3,s4] = opened;
    assert.equal(byId(s1).desktopEnabled,false);
    parent.scope='read';
    parent.approvedPaths.length=0;
    parent.readRoots.length=0;
    byId(s2).approvedPaths.push('D:/other');
    byId(s2).readRoots.push('D:/more');
    assert.deepEqual(parent.approvedPaths,[]);
    assert.deepEqual(parent.readRoots,[]);
    let host={},valid=()=>false;
    const opts=mod.settings(s1,'scope','full',{host:()=>host,isSessionBusy:()=>false,
        config:{profiles:[{id:'p',groupId:'g',models:[]}],profileGroups:[{id:'g',models:[{id:'m',model:'group-model'}]}]},
        permissionActions:{setScope:(_scope:string,_s:any,check:()=>boolean)=>{valid=check;}}});
    assert.equal(opts?.scope,'full');
    assert.ok(valid());
    host={};
    assert.equal(valid(),false,'重挂后旧授权确认必须失效');
    const sent = mod.submitSide(s1,'first',async()=>({ok:true}));
    assert.equal((await mod.submitSide(s1,'duplicate',async()=>assert.fail())).reason,'busy');
    await sent;
    await mod.submitSide(s2,'second',async()=>({ok:true}));
    const failed=mod.submitSide(s3,'failed',async()=>({ok:false}));
    mod.closeDraft(s3,'failed');
    await failed;
    assert.deepEqual(mod.sideDraftRows().map(d=>d.id),[s3]);
    mod.closeDraft(s4,'');
    assert.deepEqual([...drafts.keys()],[s3]);
    assert.equal(groupWorkSides(rows).get('A')?.length,2);
    const stored = buildSessionMeta(byId(s1));
    assert.ok('sideChatMode' in stored && stored.sideChatMode === 'ask');
    const restored = normalizeSession({...stored,messages:byId(s1).messages});
    assert.equal(restored?.sideChatMode,'work');
    assert.equal(restored?.scope,'full');
    assert.deepEqual(restored?.approvedPaths,['D:/b/file']);
    assert.deepEqual(restored?.readRoots,['D:/c']);
    assert.ok(workSideAllowed(restored,byId));
    assert.equal(restored.messages[0].sideInherited,true);
    assert.equal(restored.messages[0].content,'hello');
    assert.equal(restored.sideSource,undefined);
    const latest={...restored,_metaWrittenAt:20};
    const disk={...restored};
    mergeLoadedSessions([latest],[disk],{readStartedAt:10,metaOf:buildSessionMeta});
    assert.equal(disk.sideChatMode,'work');
    const estimate=createAIContextEstimate({setAnchor(){},getSettings:()=>({}),contextWindowOf:()=>32000,
        setSavedTokens(){},setShrinkPressure(){},setShrinkRatio(){}});
    for (const session of [disk,{...disk,summary:{text:'summary'}}]) {
        const request=estimate.buildApiMessages(session,null,'system');
        assert.equal(request.filter(m=>m.content.includes('hello')).length,1);
        assert.equal(request.at(-1)?.role,'user');
        assert.equal(session.messages.length,1);
    }
    for (const inactive of [{...parent,_stub:true},{...parent,mode:'chat'}])
        assert.ok(workSideAllowed(restored,()=>inactive));
    for (const bad of [null,{...parent,archivedAt:1},{...parent,workspace:'D:/b'},{...parent,worktree:{}}])
        assert.equal(workSideAllowed(restored,()=>bad),false);
    for (const v of [0,2]) assert.equal(workSideAllowed(normalizeSession({...stored,sideWorkVersion:v}),byId),false);
    const detached:string[]=[];
    const release=mod.onDetach(id=>detached.push(id));
    assert.ok(mod.promoteSideChat(byId(s1)));
    release();
    assert.deepEqual(detached,[s1]);
    await assert.rejects(mod.submitSide(s3,'accepted',async()=>{
        byId(s3).messages.push({role:'user',content:'accepted'});
        throw Error('late failure');
    }),/late failure/);
    assert.equal(drafts.has(s3),false);
    assert.ok(rows.includes(byId(s3)));
    parent.messages.push({role:'assistant',content:'无关前文'.repeat(2000)+'末尾选文'});
    parent.messages.push({role:'user',content:'选区之后的进度'});
    const chosen:any=mod.openSideChat({index:1,selected:true,quote:'末尾选文'});
    assert.equal(chosen.sideSource,undefined);
    assert.equal(chosen.messages.length,3);
    assert.equal(chosen.messages.at(-1).content,'选区之后的进度');
    assert.deepEqual(chosen._pendingQuote,{source:'assistant',index:1,scope:'selection',content:'末尾选文'});
    const passage='选择原文'.repeat(3200);
    const long:any=mod.openSideChat({index:1,selected:true,quote:passage});
    assert.equal(long._pendingQuote.content,passage);
    assert.equal(encodeSessionHeader(long).sideSource,undefined);
    assert.ok(!JSON.stringify(buildSessionMeta(long)).includes(passage));
    mod.closeDraft(long.id,'');
    assert.ok(mod.sideDraftRows().includes(long));
    parent.messages.pop();
    assert.equal(chosen.messages.at(-1).content,'选区之后的进度');
    assert.equal(normalizeSession(buildSessionMeta(byId(s1)))?.sideChatMode,'');
});

test('工作侧聊复用分支历史，跨过半窗和 64K 后仍保留首尾及配对工具结果', async () => {
    const parent:any={id:'P',workspace:'D:/a',summary:{text:'主摘要'},
        activePlan:{status:'approved',markdown:'计划正文'},todos:[{status:'pending',content:'父任务'}],
        messages:[...Array.from({length:16},(_,i)=>({role:'user',content:'历史消息'+i+'。'+'x'.repeat(18000)})),
            {role:'assistant',reasoning:'内部推理',toolCalls:[{id:'a',name:'read_file',arguments:'{"path":"doc"}'},
                {id:'b',name:'running_tool',arguments:'{}'}]},
            {role:'tool',name:'read_file',toolCallId:'a',content:'文件内容'},
            {role:'tool',name:'running_tool',toolCallId:'b',status:'running',content:'未完成结果'}]};
    const drafts=new Map<string,any>(), rows=[parent];
    const mod=createAISidechat({drafts,getSessions:()=>rows,currentSession:()=>parent,sessionById:()=>parent,
        createSessionData:title=>({id:String(drafts.size),title}),openSideChatTab:()=>true,
        renderSessionList(){},persistSessions(){},setDraft(){},appendParentDraft:()=>false,switchSession(){},flash(){},logActivity(){}});
    const child:any=mod.openSideChat();
    const early:any=mod.openSideChat({index:1});
    assert.deepEqual(early.messages.map((m:any)=>m.content),child.messages.map((m:any)=>m.content));
    assert.deepEqual(early.summary,child.summary);
    assert.deepEqual(early._pendingQuote,{source:'user',index:1,scope:'message',content:parent.messages[1].content});
    assert.equal(child._pendingQuote,undefined);
    parent.messages.push({role:'user',content:'后来消息'});
    parent.todos[0].content='新任务';
    parent.summary.text='新摘要';
    await mod.submitSide(child.id,'问题',async()=>({ok:true}));
    const restored=normalizeSession({...buildSessionMeta(child),messages:child.messages});
    const original=JSON.stringify([restored.messages,restored.summary]);
    assert.equal(restored.sideSource,undefined);
    for (const expected of ['计划正文','父任务','主摘要','文件内容','read_file','历史消息0。','历史消息15。'])
        assert.ok(original.includes(expected),expected);
    assert.doesNotMatch(original,/后来消息|新任务|新摘要|未完成结果|running_tool/);
    const estimate=createAIContextEstimate({setAnchor(){},getSettings:()=>({}),contextWindowOf:()=>2048,
        setSavedTokens(){},setShrinkPressure(){},setShrinkRatio(){}});
    const request=estimate.buildApiMessages(restored,null,'system');
    assert.equal(request.find(m=>m.role==='tool')?.content,'文件内容');
    assert.ok(request.some(m=>m.content?.startsWith('历史消息0。')));
    assert.equal(request.filter(m=>m.content?.startsWith('历史消息')).length,16);
    assert.equal(JSON.stringify([restored.messages,restored.summary]),original);
    restored.messages.push({role:'user',content:'本侧问题',ts:123});
    const ready=prepareCheckpoint(restored,6000,100000,4096,'system','').ready!;
    assert.ok(ready.plan.cutoff>0);
    assert.match(ready.messages[1].content,/来源历史/);
    applyCompactToSession(restored,finishCheckpoint(ready,'统一摘要',{}),ready.plan.cutoff);
    const after=estimate.buildApiMessages(restored,null,'system');
    assert.match(after[1].content,/统一摘要/);
    assert.ok(!after.some(m=>m.content?.startsWith('历史消息0。')));
    assert.equal(after.at(-1)?.content,'本侧问题');
    assert.equal(parent.messages[0].content.length,18006);
});

test('sideChatQuote：带来源标注，超长按行截断', () => {
    const quote = sideChatQuote('依赖调查', '第一行\n第二行');
    assert.ok(quote.startsWith('> 引用自「依赖调查」：'));
    assert.ok(quote.includes('> 第一行'));
    assert.ok(quote.includes('> 第二行'));
    assert.ok(quote.endsWith('\n\n'), '引用块后面要留空行，方便直接接打字');

    const long = Array.from({length: 12}, (_, i) => 'line' + i).join('\n');
    const cut = sideChatQuote('长文', long);
    assert.ok(cut.includes('> line7'), '前 8 行保留');
    assert.ok(!cut.includes('> line8'), '第 9 行起截断');
    assert.ok(cut.includes('> …'), '截断要有省略标记');
});

test('sideChatQuote：空正文返回空串（不预填无意义的引用）', () => {
    assert.equal(sideChatQuote('标题', ''), '');
    assert.equal(sideChatQuote('标题', '   '), '');
});

test('isSideChat：只认非空 sideOf', () => {
    assert.equal(isSideChat({sideOf: 'session-1'}), true);
    assert.equal(isSideChat({sideOf: '  '}), false);
    assert.equal(isSideChat({}), false);
    assert.equal(isSideChat(null), false);
});

test('orderSessionsWithSides：支线紧跟母会话，其余保持原顺序', () => {
    const list = [
        {id: 'a', sideOf: ''},
        {id: 'b', sideOf: ''},
        {id: 'c', sideOf: ''},
        {id: 'a1', sideOf: 'a'},
    ];
    const ids = orderSessionsWithSides(list).map((s) => s.id);
    assert.deepEqual(ids, ['a', 'a1', 'b', 'c']);
});

test('orderSessionsWithSides：多条支线按原顺序跟在母会话后', () => {
    const list = [
        {id: 'a'},
        {id: 'b'},
        {id: 'a2', sideOf: 'a'},
        {id: 'a1', sideOf: 'a'},
    ];
    const ids = orderSessionsWithSides(list).map((s) => s.id);
    assert.deepEqual(ids, ['a', 'a2', 'a1', 'b']);
});

test('orderSessionsWithSides：母会话缺失按普通会话处理，记录不丢', () => {
    const list = [{id: 'x', sideOf: 'gone'}, {id: 'y'}];
    const ids = orderSessionsWithSides(list).map((s) => s.id);
    assert.deepEqual(ids, ['x', 'y']);
    assert.equal(orderSessionsWithSides(list).length, list.length);
});

test('orderSessionsWithSides：sideOf 成环不死循环、不丢条目', () => {
    const list = [{id: 'p', sideOf: 'q'}, {id: 'q', sideOf: 'p'}];
    const out = orderSessionsWithSides(list);
    assert.equal(out.length, 2);
});

test('orderSessionsWithSides：空列表与自指都安全', () => {
    assert.deepEqual(orderSessionsWithSides([]), []);
    assert.deepEqual(orderSessionsWithSides(null), []);
    const self = [{id: 's', sideOf: 's'}];
    assert.equal(orderSessionsWithSides(self).length, 1);
});

test('支线快照是有限的角色正文，不携带注记/工具参数/授权/附件/推理，不穿越来源时点', () => {
    const rows = [
        {role:'user', content:'<system-reminder>\n<attachments>private</attachments>\n</system-reminder>\n\n问题', images:[{data:'private'}]},
        {role:'assistant', content:'回答', reasoning:'private', toolCalls:[{}]},
        {role:'tool', content:'private'},
        {role:'user', content:'private', app:{kind:'approval'}},
        {role:'assistant', content:'后续'},
    ];
    assert.ok(!sideChatQuote('来源', rows[0].content).includes('private'));
    const snap = sideChatSnapshot(rows, 3);
    assert.deepEqual(snap.map(m => [m.role,m.content]), [['user','问题'],['assistant','回答']]);
    assert.ok(!JSON.stringify(snap).includes('private'));
    assert.equal(sideChatSnapshot(Array(50).fill({role:'user', content:'x'})).length, 12);
    assert.ok(sideChatSnapshot(Array(40).fill({role:'assistant',content:'x'.repeat(4000)}))
        .reduce((sum,m) => sum + m.content.length,0) <= 12000);
});

test('从主会话引用消息追问，只挂根；带回是草稿而非信箱；旧记录不迁移', () => {
    const owner = {id:'o',title:'主',messages:[{role:'user',content:'不应出现在嵌套快照'}]};
    const side = {id:'s', title:'另一路', sideOf:'o',scope:'full', approvedPaths:['a'], messages:[
        {role:'user',content:'开头'}, {role:'assistant',content:'所选'}, {role:'assistant',content:'后来'}]};
    const rows = [owner,side];
    const drafts: string[][] = [], opens: string[] = [];
    const mod = createAISidechat({getSessions:()=>rows,sessionById:id=>rows.find(x=>x.id===id)||null,
        currentSession:()=>owner,createSessionData:title=>({id:'new',title}),
        appendParentDraft:(id,t)=>{drafts.push([id,t]);return true;},setDraft:(id,t)=>drafts.push([id,t]),
        openSideChatTab:s=>{opens.push(s.sessionId);return true;},switchSession:()=>{throw Error('不切主会话');},
        renderSessionList:()=>{},persistSessions:()=>{},logActivity:()=>{},flash:()=>{}});
    const chat = {...owner,mode:'chat'};
    assert.equal(mod.openSideChat({session:chat}),null);
    assert.equal(rows.length,2);
    assert.equal(mod.openSideChat({session:side,index:12}),null);
    assert.equal(mod.openSideChat({session:{...side,_stub:true}}),null);
    assert.equal(mod.openSideChat({session:side,index:1,quote:'所选'}),null);
    owner.messages=side.messages;
    const child = mod.openSideChat({session:owner,index:1,quote:'所选'});
    assert.ok(child);assert.deepEqual(opens,['new']);
    assert.equal(child.sideOf,'o'); assert.equal(child.sideChatMode,'ask');
    assert.deepEqual(child.messages,sideChatSnapshot(side.messages,1));
    assert.ok(drafts[0][1].includes('主'));
    const saved = normalizeSession({...buildSessionMeta(child),messages:child.messages});
    assert.equal(saved?.sideChatMode,'ask');
    assert.equal(saved?.messages[0].kind,'sidechat-context');
    assert.deepEqual(createAIToolDefs({} as Parameters<typeof createAIToolDefs>[0]).toolsForScope('full',false,saved),[]);
    assert.equal(normalizeSession(side)?.sideChatMode,'');
    assert.equal(mod.bringBackToParent(child,'只给草稿').ok,true);
    assert.equal(drafts[1][0],'o'); assert.ok(drafts[1][1].endsWith('只给草稿'));
    assert.equal(mod.promoteSideChat(child),true); assert.equal(child.sideChatMode,''); assert.equal(child.sideOf,'');
});

test('空主会话、同级分叉、模型覆盖、隔离区和历史归档引用',()=>{
    const parent:any={id:'p',workspace:'D:/repo',messages:[],scope:'edit',worktree:{name:'abc'},
        profileId:'p1',modelId:'m1',reasoningOverride:{profileId:'p1',modelId:'m1',level:'high'},
        summary:{text:'有效摘要',archiveKey:'parent',prev:{text:'更早',archiveKey:'prev'}}};
    const rows:any[]=[parent], drafts=new Map<string,any>();
    let seq=0;
    const mod=createAISidechat({drafts,getSessions:()=>rows,currentSession:()=>parent,
        sessionById:id=>rows.find(x=>x.id===id)||drafts.get(id),createSessionData:title=>({id:String(++seq),title}),
        openSideChatTab:()=>true,renderSessionList(){},persistSessions(){},setDraft(){},appendParentDraft:()=>false,switchSession(){},flash(){},logActivity(){}});
    assert.equal(mod.openSideChat({question:'直接提问'}),null);
    assert.equal(mod.openSideChat({quote:'仅有草稿'}),null);
    assert.equal(seq,0);
    assert.equal(drafts.size,0);
    parent.messages.push({role:'user',content:'第一条问题'});
    const one:any=mod.openSideChat();
    assert.equal(one.messages[0].content,'第一条问题');
    assert.deepEqual(one.summary,{text:'有效摘要',prev:{text:'更早'}});
    assert.equal(parent.summary.archiveKey,'parent');
    assert.notEqual(one.worktree,parent.worktree);
    assert.equal(one.worktree.name,'abc');
    assert.notEqual(one.reasoningOverride,parent.reasoningOverride);
    assert.deepEqual(one.reasoningOverride,{profileId:'p1',modelId:'m1',level:'high'},'匹配键的思考覆盖随侧聊深拷贝继承');
    mod.saveDraft(one.id,'正文');
    assert.ok(rows.includes(one));
    one.messages.push({role:'user',content:'侧聊的进展'});
    assert.equal(one.title,'侧边聊天');
    assert.equal(mod.openSideChat({session:one}),null);
    assert.ok(mod.promoteSideChat(one));
    const old={id:'old',sideOf:'p',sideChatMode:'ask',messages:[{role:'user',content:'原问答'}]};
    rows.push(old);
    assert.equal(mod.upgrade('old'),true);
    assert.equal(old.sideChatMode,'ask');
    assert.equal(rows.at(-1).sideChatMode,'work');
    assert.equal(rows.at(-1).messages[0].content,'原问答');
    parent.messages = [];
    assert.equal(mod.upgrade('old'),false);
    assert.equal(workSideAllowed(rows.at(-1),id=>rows.find(row=>row.id===id)),true,'清空主会话不禁用原侧聊');
});

test('侧聊输入后清空再关闭进入已登记会话回收流程，文字和附件草稿保留', () => {
    const parent = {id:'p',noWorkspace:true,messages:[{role:'user',content:'主会话'}]};
    const rows:any[]=[parent], discarded:any[]=[];
    const drafts=new Map<string,any>();
    let attachments:any[]=[];
    const mod=createAISidechat({drafts,getSessions:()=>rows,currentSession:()=>parent,
        sessionById:id=>rows.find(x=>x.id===id)||drafts.get(id),createSessionData:title=>({id:'1',title}),
        openSideChatTab:()=>true,renderSessionList(){},persistSessions(){},setDraft(){},appendParentDraft:()=>false,
        switchSession(){},flash(){},logActivity(){},readItems:()=>attachments,discardEmpty:s=>discarded.push(s)});
    const child:any=mod.openSideChat();
    mod.saveDraft(child.id,'草稿');
    mod.closeDraft(child.id,'草稿');
    attachments=[{}];
    mod.closeDraft(child.id,'');
    assert.deepEqual(discarded,[]);
    attachments=[];
    mod.saveDraft(child.id,'');
    mod.closeDraft(child.id,'');
    assert.deepEqual(discarded,[child]);
});
