// 压缩预算与回执的离线验收。
// 所有窗口和时间都由夹具提供，不访问真实账号。
import test from 'node:test';
import assert from 'node:assert/strict';
import {compactLimitsFor, createCompactQuota} from '../../../src/ai/chat/ai-compact-budget.ts';
import {normalizeModelEntry} from '../../../src/ai/core/ai-config-model.ts';
import {prepareCheckpoint, finishCheckpoint, summaryBlock} from '../../../src/ai/chat/ai-compact-checkpoint.ts';
import {aiEstimateTokens} from '../../../src/ai/core/ai-constants.ts';
import {sideReferenceText} from '../../../src/ai/session/side-work.ts';

test('侧聊首次压缩纳入来源，后续只压摘要和本侧历史，失败不丢来源', () => {
    const session:any={sideOf:'p',sideSource:{version:2,parentId:'p',parts:[{role:'tool',content:'原始工具结果'.repeat(600)}]},
        messages:[{role:'user',content:'当前问题'}]};
    const prepare=()=>prepareCheckpoint(session,1000,32000,1024,'system','').ready!;
    const first=prepare();
    assert.equal(first.plan.cutoff,0);
    assert.match(first.messages[1].content,/原始工具结果/);
    assert.match(sideReferenceText(session),/原始工具结果/);
    assert.ok(sideReferenceText({...session,summary:finishCheckpoint(first,'无效',{},true)}));
    session.summary=finishCheckpoint(first,'已提炼背景',{});
    assert.equal(sideReferenceText(session),'');
    assert.equal(prepare(),null);
    session.messages.push({role:'assistant',content:'本侧答复'.repeat(2000)},{role:'user',content:'继续'.repeat(1500)});
    const second=prepare();
    assert.match(second.messages[1].content,/已提炼背景/);
    assert.doesNotMatch(second.messages[1].content,/原始工具结果/);
    session.summary=finishCheckpoint(second,'二次摘要',{});
    assert.equal(sideReferenceText(session),'');
    assert.match(session.sideSource.parts[0].content,/原始工具结果/);
    assert.equal(first.valid(session),false);
});

test('共享总窗仅提前压缩，发送允许用满窗口', () => {
    const entry = normalizeModelEntry({id:'m',model:'test',contextWindow:128000,sharedContextWindow:128000,outputWindow:32000});
    const config = {profiles:[{id:'a',models:[entry]}],activeProfileId:'a',activeModelId:'m'};
    assert.equal(compactLimitsFor({},config,128000).soft, 93440);
    assert.equal(compactLimitsFor({},config,128000,8192).hard,128001);
    assert.equal(compactLimitsFor({}, {},128000,32000).hard,128001);
});

test('滚动限额在不同作业间共享，纠偏一次，会话隔离', () => {
    let time = 0;
    const claim = createCompactQuota(() => time);
    const a = claim('a')!;
    assert.ok(a.correction());
    assert.equal(a.correction(),false);
    time = 20000;
    assert.ok(claim('a')!.correction());
    assert.equal(claim('a'),null);
    assert.ok(claim('b'));
    time = 60000;
    assert.ok(claim('a'));
    assert.equal(claim('a'),null);
});

test('并行调用按实例提取状态，回执不携带命令或输出，截断保留下一步', () => {
    const messages = [
        {role:'user',content:'目标'},
        {role:'assistant',toolCalls:[{name:'write_file',id:'a',arguments:{path:'x.ts'}},{name:'run_command',id:'b'}]},
        {role:'tool',name:'run_command',toolCallId:'b',status:'error',content:'sensitive'.repeat(2500)},
        {role:'tool',name:'write_file',toolCallId:'a',status:'done',content:'done'},
        {role:'user',content:'继续'}, {role:'assistant',content:'xxx'.repeat(150)},
    ];
    const plan = prepareCheckpoint({messages},50,128000,4096,'system','').ready!;
    assert.ok(plan);
    const summary = finishCheckpoint(plan,'历史'.repeat(3000)+'\n未完成与下一步\n运行测试',{});
    const facts = JSON.stringify(summary.receipts);
    assert.match(facts,/x\.ts/);
    assert.match(facts,/工具报错/);
    assert.doesNotMatch(facts,/sensitive/);
    const block = summaryBlock(summary,10000);
    assert.match(block,/运行测试/);
    assert.ok(aiEstimateTokens(block) <= 500);
});

test('50%、80%、95% 软线按配置生效，关闭自动不改变发送硬线',()=>{
    assert.equal(compactLimitsFor({}, {autoCompactThreshold:.55}, 100000).soft,55000);
    assert.equal(compactLimitsFor({}, {autoCompactThreshold:.55}, 100001).soft,55001);
    for (const [threshold,soft] of [[.5,16000],[.8,25600],[.95,30400]]) {
        for (const autoCompact of [true,false]) {
            const limits = compactLimitsFor({},{autoCompact,autoCompactThreshold:threshold},32000);
            assert.equal(limits.soft,soft);
            assert.equal(limits.hard,32001);
        }
    }
});

import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {projectCompactHistory,hasCompleteToolPairs} from '../../../src/ai/turn/ai-round-compact.ts';

test('工具重放只折叠本次包内相同的成功读取和参数中确有的命令，不改旧前缀',()=>{
    const noop=()=>{};
    let slim=true;
    const builder=createAIContextEstimate({contextWindowOf:()=>128000,getSettings:()=>({aiContextSlim:slim}),
        setAnchor:noop,setSavedTokens:noop,setShrinkPressure:noop,setShrinkRatio:noop});
    const build=(messages:any[])=>builder.buildApiMessages({messages},messages.length,'system');
    const read='文件：a.md（1234 字节，行 1-3，共 3 行）\n\n1\t'+'正文'.repeat(400)+'\n2\t\n3\t  末尾\n';
    const command='echo '+'a'.repeat(90);
    const result='命令：'+command+'\nShell：bash · 退出码：0\nstdout：\n保留';
    const pair=(id:string,content:string,name='read_file',args='{}',status='done')=>[
        {role:'assistant',toolCalls:[{id,name,arguments:args}]},
        {role:'tool',toolCallId:id,name,content,status},
    ];
    const first=pair('a',read);
    const tail=pair('b',read);
    const history=[...first,...tail,...pair('c',read+'变化'),...pair('d',read,'read_file','{}','error'),
        ...pair('e',result,'run_command',JSON.stringify({command})),...pair('f',result,'run_command','{}')];
    const wire=build(history);
    assert.deepEqual(wire.slice(0,3),build(first));
    assert.ok(hasCompleteToolPairs(wire));
    assert.equal(wire[2].content,read.replace('2\t\n','\n'));
    assert.match(wire[4].content,/第 1 条工具结果/);
    assert.match(wire[6].content,/变化$/);
    assert.equal(wire[8].content,read);
    assert.equal(wire[10].content,'Shell：bash · 退出码：0\nstdout：\n保留');
    assert.equal(wire[12].content,result);
    assert.equal(build(tail)[2].content,wire[2].content);
    slim=false;
    assert.equal(build(history)[4].content,read);
    assert.equal(build(history)[10].content,result);
});

test('最终模型包中旧摘要、原始否决、插话、已写入、失败状态和下一步可同时追溯',()=>{
    const archive = [
        {role:'user',content:'GOAL-11 禁止部署 NO-DEPLOY'},
        {role:'assistant',toolCalls:[{id:'op',name:'write_file',arguments:'{"path":"proof.ts"}'}]},
        {role:'tool',toolCallId:'op',name:'write_file',status:'done',content:'x'.repeat(30000)},
        {role:'user',steer:true,content:'STEER-33'},
        {role:'assistant',toolCalls:[{id:'op',name:'run_command'}]},
        {role:'tool',toolCallId:'op',name:'run_command',status:'error',content:'y'.repeat(30000)},
    ];
    const tail=[{role:'assistant',toolCalls:[{id:'op',name:'read_file',arguments:'{}'}]},
        {role:'tool',name:'read_file',toolCallId:'op',status:'done',content:'TAIL-77'}];
    const source={messages:[...archive,...tail],summary:{text:'PRIOR-12'}};
    const plan=prepareCheckpoint(source,8,32000,4000,'system','').ready!;
    assert.equal(plan.plan.cutoff,archive.length);
    const summary=finishCheckpoint(plan,'目标与硬约束\n目标\n已决与否决\n见原文\n已完成事实与证据\n见回执\n未完成与下一步\nNEXT-66\n工作流状态\n暂停',{});
    const view=projectCompactHistory({summary,messages:tail},{compactPinned:[archive[0],archive[3]]});
    const noop=()=>{};
    const builder=createAIContextEstimate({contextWindowOf:()=>32000,getSettings:()=>({}),
        setAnchor:noop,setSavedTokens:noop,setShrinkPressure:noop,setShrinkRatio:noop});
    const messages=builder.buildApiMessages(view,view.messages.length,'system');
    const wire=JSON.stringify(messages);
    for(const sentinel of ['PRIOR-12','GOAL-11','NO-DEPLOY','STEER-33','工具返回成功','工具报错','NEXT-66','TAIL-77'])
        assert.equal(wire.split(sentinel).length,2,sentinel);
    assert.ok(hasCompleteToolPairs(messages));
    assert.equal(source.messages.length,8);
});
