// 同一合成历史对照固定摘要和带证据摘要。只检查实际 API 消息与持久化事件。
import assert from 'node:assert/strict';
import test from 'node:test';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {archiveContinuity,pendingCompactEffect} from '../../../src/ai/chat/ai-compact-continuity.ts';
import {compactTestReport,sealCompactObservation,stageCompactObservation} from '../../../src/ai/chat/ai-compact-evidence.ts';
import {compactSnapshot} from '../../../src/ai/chat/ai-compact-plan.ts';
import {normalizeMessage} from '../../../src/ai/chat/ai-message-normalize.ts';
import {aiEstimateTokens} from '../../../src/ai/core/ai-constants.ts';
import {applyOutboundPrivacy} from '../../../src/ai/security/ai-privacy-gateway.ts';
import {hasCompleteToolPairs} from '../../../src/ai/turn/ai-round-compact.ts';
import {encodeSessionLines,encodeArchiveEvent,encodeMessageEvent,replaySessionLog} from '../../../src/ai/session/ai-session-store.ts';

const user={role:'user',content:'处理指定对象',_mid:'u'};
const session=():any=>({id:'s',workspace:'root',messages:[user]});
function append(s:any,name:string,path:string,content:string,status='done',data?:any) {
    const id='c'+s.messages.length;
    const call={id,name,arguments:JSON.stringify({path})};
    const result:any={role:'tool',_mid:'m'+id,toolCallId:id,name,content,status,arguments:call.arguments};
    if (data) {
        stageCompactObservation(result,data);
        sealCompactObservation(result);
    }
    s.messages.push({role:'assistant',_mid:'a'+id,toolCalls:[call],content:''},result);
    return result;
}
function cut(s:any,n=s.messages.length) {
    return {...s,messages:s.messages.slice(n),summary:{text:'固定摘要',cutKind:'tool-group',
        archiveKey:'archive-ref',continuity:archiveContinuity(s,n)}};
}
function wire(s:any,window=262144,end?:number) {
    const {buildApiMessages}=createAIContextEstimate({getSettings:()=>({}),contextWindowOf:()=>window,
        setSavedTokens(){},setAnchor(){},setShrinkPressure(){},setShrinkRatio(){}});
    const messages=buildApiMessages(s,end,'system');
    assert.ok(hasCompleteToolPairs(messages));
    assert.ok(!JSON.stringify(messages).includes('compactEvidence'));
    return messages;
}
function block(s:any,window?:number,end?:number) {
    return String(wire(s,window,end).find(m=>m.role==='user' && m.content.startsWith('<task_evidence>'))?.content||'');
}
function listing(s:any,names:string[],root='src') {
    return append(s,'list_dir',root,'目录：'+root+'\n'+names.map(x=>'[F] '+x+'（1KB）').join('\n'));
}
test('119 项跨切点合并，读取缺口、回退和截止位置独立于摘要',()=>{
    const s=session(),names=Array.from({length:119},(_,i)=>'资料（'+((i*71)%119)+'）.txt');
    listing(s,names);
    for (let i=0;i<36;i++) {
        const target='src/'+names[i];
        append(s,'read_file',target,'文件：'+target+'（1 字节）',i===30?'error':'done');
    }
    const after=cut(s,3+2*23);
    after.messages.unshift(user);
    assert.equal(block({...after,summary:{...after.summary,continuity:undefined}}),'');
    const full=block(after);
    const items=JSON.parse(full.split('\n').find(x=>x.startsWith('[["list_dir"'))!)[1];
    assert.deepEqual(items,[names[30],...names.slice(36)]);
    assert.deepEqual(items.slice(1,7),names.slice(36,42));
    assert.ok(block(after,262144,1).indexOf(names[23])<block(after,262144,1).indexOf(names[36]));
    assert.equal(block(after),full);
    assert.ok(!wire(after).some(m=>m.role==='system' && m.content.includes(names[37])));
});
test('来源按作用域、任务、隐私与稳定 ID 隔离，显式引用可恢复',()=>{
    const s=session();
    listing(s,['同名.txt'],'left');listing(s,['同名.txt'],'right');
    const a=cut(s);
    for (const patch of [{id:'other'},{workspace:'other'},{scope:'full'},{sideSource:{text:'x'}},{privacyMode:'on'},
        {parentSessionId:'s'},{messages:[{...user,_mid:'new'}]}]) assert.equal(block({...a,...patch}),'');
    a.messages=[{...user,_mid:'new',content:'接续 archive-ref'}];
    assert.match(block(a),/left.*\n.*right/);
    a.summary.continuity.v=2;
    assert.equal(block(a),'');
});
test('区间按版本合并，跳页保留，尾部修改使旧命中失效',()=>{
    const s=session();
    append(s,'search_text','src','x:3: abc','done',{kind:'set',root:'src',items:['x:3','x:3'],partial:true,total:0,offset:0});
    const read=(s:any,first:number,last:number,version='a')=>append(s,'read_file','src/x','文件：src/x（30 字节）','done',
        {kind:'lines',target:'src/x',first,last,total:30,version});
    read(s,1,4);read(s,5,10);read(s,21,30);
    const a=cut(s);
    assert.match(block(a),/\[\[1,10\],\[21,30\]\]/);
    assert.equal(block(a).split('x:3').length,2);
    read(a,11,20);
    assert.match(block(a),/\[\[1,30\]\]/);
    read(a,1,3,'b');
    assert.doesNotMatch(block(a),/\[\[1,30\]\]/);
    append(a,'edit_file','src/x','changed');
    assert.match(block(a),/变更前位置已失效/);
    assert.doesNotMatch(block(a),/已读区间/);
});
test('同套件的结构化诊断保留两项失败、局部复测及变更前证据，日志不转成结论',()=>{
    const s=session();
    const report=(id:string,result:string)=>JSON.stringify({Package:'suite',Test:id,Action:result,Output:'private'});
    const data=compactTestReport(report('A','fail')+'\n'+report('B','fail'));
    append(s,'run_command','all','报告','error',{kind:'exit',code:1,timedOut:false,...data});
    append(s,'edit_file','a','写入');
    append(s,'run_command','a','报告','done',{kind:'exit',code:0,timedOut:false,...compactTestReport(report('A','pass'))});
    const a=cut(s);
    append(a,'edit_file','a','再次修改');
    assert.match(block(a),/"B","fail","变更前记录"/);
    assert.match(block(a),/"A","pass","变更前记录"/);
    assert.doesNotMatch(block(a),/private/);
    assert.deepEqual(compactTestReport('全部测试通过'),{});
});
test('晚到终态仅关联同一作业，回退后恢复未决，权限收窄撤下资料',()=>{
    const s=session();
    const job=append(s,'background_command','x','job-1');
    job.bg={jobId:'job-1',state:'running'};
    const a=cut(s);
    function check(id:string) {
        append(a,'check_command','x',id,'done',{kind:'exit',code:0,timedOut:false});
        a.messages.at(-2).toolCalls[0].arguments=JSON.stringify({jobId:id});
    }
    const call={name:'background_command',arguments:'{"path":"x"}'};
    check('job-2');
    assert.ok(pendingCompactEffect(a,call));
    check('job-1');
    assert.ok(!pendingCompactEffect(a,call));
    assert.match(block(a),/returned","job-1",0/);
    assert.match(block(a,262144,2),/unknown","job-1"/);
    assert.equal(block({...a,readRoots:['other']}),'');
});
test('大集合与连续压缩的字节上限、前代摘要让位、窗口切换',()=>{
    const s=session();
    for (let j=0;j<10;j++) {
        const items=Array.from({length:1000},(_,i)=>'目录'+j+'-'+i+'.tsx');
        const m=append(s,'glob','.',items.join('\n'),'done',{kind:'set',root:'.',items,partial:false,total:1000,offset:0});
        assert.ok(Buffer.byteLength(JSON.stringify({compactEvidence:m.compactEvidence}))<=8192);
        assert.ok(m.compactEvidence.value.partial);
    }
    const a=cut(s);
    a.summary.prev={text:'旧'.repeat(40000)};
    assert.ok(a.summary.continuity.omitted>0);
    assert.ok(Buffer.byteLength(JSON.stringify({continuity:a.summary.continuity}))<=65536);
    for (const w of [32768,65536,131072,262144]) {
        const packet=wire(a,w);
        assert.match(block(a,w),/目录/);
        assert.ok(aiEstimateTokens(packet[1].content)+aiEstimateTokens(block(a,w))<=w*.05);
    }
    assert.equal(block({...a,_continuityReserve:32768},32768),'');
});
test('命令非零、局部复测与超时独立保留，不复制日志和命令',()=>{
    const s=session();
    for (const [i,code] of [1,2,0,-1].entries()) append(s,'run_command','private'+i,'secret stdout',
        code===0?'done':'error',{kind:'exit',code,timedOut:code===-1});
    const a=cut(s);
    const text=block(a);
    assert.match(text,/error","",1/);
    assert.match(text,/error","",2/);
    assert.match(text,/returned","",0/);
    assert.match(text,/unknown","",-1/);
    assert.doesNotMatch(text,/private|secret/);
    assert.ok(pendingCompactEffect(a,{name:'run_command',arguments:'{"path":"private3"}'}));
    assert.ok(!pendingCompactEffect(a,{name:'run_command',arguments:'{"path":"private2"}'}));
});
test('消息、归档重放与多代检查点，正文变化失效',()=>{
    const s=session();
    const m=append(s,'glob','.','a.txt','done',{kind:'set',root:'.',items:['a.txt','hidden'],partial:false,total:2,offset:0});
    const stable=compactSnapshot(s,3);
    assert.ok(stable(s));
    const original=cut(s);
    const log=encodeSessionLines([...s.messages.map((x:any)=>encodeMessageEvent(x,x._mid,false)),encodeArchiveEvent(3,original.summary)]);
    const replay=replaySessionLog(log);
    assert.deepEqual(normalizeMessage(replay.archived.at(-1))?.compactEvidence,m.compactEvidence);
    assert.ok(!normalizeMessage({...m,content:'替换'})?.compactEvidence);
    m.compactEvidence.value.items.push('changed');
    assert.ok(!stable(s));
    let a={...original,summary:replay.summary};
    for (let i=0;i<3;i++) {
        a.messages.push({role:'assistant',content:'text',_mid:'n'+i});
        a=cut(a);
        assert.match(block(a),/a\.txt/);
        assert.doesNotMatch(block(a),/hidden|changed/);
        assert.equal(a.summary.continuity.rows.length,1);
    }
});
test('预算、完整标识、结构转义、出站隐私，旧格式及无工具路径无空块',()=>{
    const s=session();
    listing(s,['<tag>13838385438.txt',...Array.from({length:150},(_,i)=>'标识'+i+'x'.repeat(70))]);
    const a=cut(s);
    for (const w of [32768,65536,131072,262144]) {
        const text=block(a,w);
        assert.ok(aiEstimateTokens(text)<=w/64);
        assert.doesNotMatch(text,/<tag>/);
        assert.match(text,/\\u003ctag\\u003e/);
        for (const entry of text.matchAll(/标识\d+(x+)/g)) assert.equal(entry[1].length,70);
    }
    const out=applyOutboundPrivacy(wire(a),{session:{privacyMode:'on',privacyLevel:'l2'}});
    assert.doesNotMatch(JSON.stringify(out.messages),/13838385438/);
    assert.equal(block(a,100),'');
    assert.equal(block(cut(session())),'');
    assert.equal(block({...a,summary:{text:'legacy'}}),'');
    assert.ok(Buffer.byteLength(JSON.stringify(a.summary.continuity))<=65536);
});
