// ai-sidechat.test.ts：支线对话的纯函数护栏（引用块、列表排序、sideOf 判定）。
// 动作层（创建 / 带回 / 提升）依赖面板闭包，端到端行为靠手工回归清单（§6 第 11–13 条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {mergeLoadedSessions} from '../../../src/ai/session/ai-session-merge.ts';
import {groupWorkSides,workSideAllowed} from '../../../src/ai/session/side-work.ts';
import {createAISidechat, sideChatQuote, sideChatSnapshot, isSideChat} from '../../../src/ai/chat/ai-sidechat.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {encodeSessionHeader,buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {orderSessionsWithSides} from '../../../src/ai/session/ai-session-list.ts';

test('四个独立侧聊，首发去重，保留失败稿，按父分组及版本降级保护', async () => {
    const parent = {id:'A',workspace:'D:/a',messages:[{role:'user',content:'hello'}]};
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
    let host={},valid=()=>false;
    const opts=mod.settings(s1,'scope','full',{host:()=>host,isSessionBusy:()=>false,
        config:{profiles:[{id:'p',groupId:'g',models:[]}],profileGroups:[{id:'g',models:[{id:'m',model:'group-model'}]}]},
        permissionActions:{setScope:(_scope:string,_s:any,check:()=>boolean)=>{valid=check;}}});
    assert.equal(opts?.models[0]?.label,'group-model');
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
    const stored = buildSessionMeta({...byId(s1),scope:'full'});
    assert.ok('sideChatMode' in stored && stored.sideChatMode === 'ask');
    const restored = normalizeSession(stored);
    assert.equal(restored?.sideChatMode,'work');
    assert.equal(restored?.scope,'full');
    assert.ok(workSideAllowed(restored,byId));
    assert.deepEqual(restored.messages,[]);
    assert.deepEqual(restored.sideSource.parts,[{role:'user',content:'hello'}]);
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
        assert.equal(session.messages.length,0);
    }
    for (const bad of [null,{...parent,_stub:true},{...parent,archivedAt:1},{...parent,workspace:'D:/b'},{...parent,worktree:{}}])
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
    const chosen:any=mod.openSideChat({index:1,selected:true,quote:'末尾选文'});
    assert.equal(chosen.sideSource.parts.at(-1).content,'末尾选文');
    assert.deepEqual(chosen.messages,[]);
    const passage='选择原文'.repeat(2200);
    const long:any=mod.openSideChat({index:1,selected:true,quote:passage});
    assert.equal(normalizeSession(buildSessionMeta(long)).sideSource.parts[0].content,passage);
    assert.deepEqual(encodeSessionHeader(long).sideSource,long.sideSource);
    mod.closeDraft(long.id,'');
    assert.ok(mod.sideDraftRows().includes(long));
    parent.messages.pop();
    assert.equal(chosen.sideSource.parts.at(-1).content,'末尾选文');
    assert.equal(normalizeSession(buildSessionMeta(byId(s1)))?.sideChatMode,'');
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

test('从支线消息追问按实际来源截取，只挂根；带回是草稿而非信箱；旧记录不迁移', () => {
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
    const child = mod.openSideChat({session:side,index:1,quote:'所选'});
    assert.ok(child);assert.deepEqual(opens,['new']);
    assert.equal(child.sideOf,'o'); assert.equal(child.sideChatMode,'ask');
    assert.deepEqual(child.messages,sideChatSnapshot(side.messages,1));
    assert.ok(drafts[0][1].includes('另一路'));
    const saved = normalizeSession({...buildSessionMeta(child),messages:child.messages});
    assert.equal(saved?.sideChatMode,'ask');
    assert.equal(saved?.messages[0].kind,'sidechat-context');
    assert.deepEqual(createAIToolDefs({} as Parameters<typeof createAIToolDefs>[0]).toolsForScope('full',false,saved),[]);
    assert.equal(normalizeSession(side)?.sideChatMode,'');
    assert.equal(mod.bringBackToParent(child,'只给草稿').ok,true);
    assert.equal(drafts[1][0],'o'); assert.ok(drafts[1][1].endsWith('只给草稿'));
    assert.equal(mod.promoteSideChat(child),true); assert.equal(child.sideChatMode,''); assert.equal(child.sideOf,'');
});
