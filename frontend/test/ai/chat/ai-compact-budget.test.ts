// 压缩预算与回执的离线验收。
// 所有窗口和时间都由夹具提供，不访问真实账号。
import test from 'node:test';
import assert from 'node:assert/strict';
import {compactLimitsFor, createCompactQuota} from '../../../src/ai/chat/ai-compact-budget.ts';
import {normalizeModelEntry} from '../../../src/ai/core/ai-config-model.ts';
import {prepareCheckpoint, finishCheckpoint, summaryBlock} from '../../../src/ai/chat/ai-compact-checkpoint.ts';
import {aiEstimateTokens} from '../../../src/ai/core/ai-constants.ts';

test('显式共享总窗按实际输出留量，未知能力不猜测', () => {
    const entry = normalizeModelEntry({id:'m',model:'test',contextWindow:128000,sharedContextWindow:128000,outputWindow:32000});
    const config = {profiles:[{id:'a',models:[entry]}],activeProfileId:'a',activeModelId:'m'};
    assert.equal(compactLimitsFor({},config,128000).hard, 93441);
    assert.equal(compactLimitsFor({},config,128000,8192).hard,115200);
    assert.equal(compactLimitsFor({}, {},128000,32000).hard,115200);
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
