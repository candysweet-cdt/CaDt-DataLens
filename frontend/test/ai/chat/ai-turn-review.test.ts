// 仅检验轮次与回执绑定。实际执行由 ai-write-exec.test.ts 覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTurnReview, normalizeTurnReviewPolicy, reviewSealState, type TurnReviewBridge} from '../../../src/ai/chat/ai-turn-review.ts';

const info = {tool:'edit_file', relPath:'same.txt', expectedVersion:'v1:value'};
function fixture(settings = ():unknown => ({capture:true})) {
    let count = 0;
    const calls: unknown[][] = [];
    const bridge: TurnReviewBridge = {
        AITurnReviewSeal: async (...args) => { calls.push(args); return {status:'ready', turn:args[1]}; },
    };
    const controller = createTurnReview(bridge, settings, () => 'abcdefghijklmnop-' + (++count));
    const run = {sessionId: 'original', leaseHeld:true, writeStamp:'lease'};
    const tool = {};
    controller.bind(run, tool, run.sessionId, 'workspace', 'edit_file');
    return {controller, bridge, run, tool, calls};
}

test('同一操作身份稳定，只有封存读取回执标识，原消息不含凭证', async () => {
    const {controller, run, tool, calls} = fixture();
    assert.equal(controller.binding({}, info), undefined);
    const first = controller.binding(tool, info)!;
    assert.equal(first.stamp, 'lease');
    assert.equal(first.opId, controller.binding(tool, info)?.opId);
    first.observe('receipt',true);
    const turn = controller.seal(run);
    assert.equal(turn,'tr-abcdefghijklmnop-1');
    assert.equal(await reviewSealState(turn),'ready');
    assert.deepEqual(calls,[['original',turn,'receipt',false,false,100,7]]);
    assert.deepEqual(tool, {});
    assert.throws(()=>controller.binding(tool,info), /未执行/);
    assert.equal(controller.seal(run),'');
});

test('无可读回执时不生成空审阅入口；未取得租约时不冒用主会话身份', () => {
    const {controller,run,tool,calls}=fixture();
    const other={};
    controller.bind({sessionId:'other'},other,'other','workspace','edit_file');
    assert.equal(controller.binding(other,info),undefined);
    controller.binding(tool,info)!.observe(undefined,false);
    assert.equal(controller.seal(run),'');
    assert.equal(calls.length,0);
});

test('封存失败只影响卡片，异步失败不冒泡',async()=>{
    const {controller,run,tool,bridge}=fixture();
    bridge.AITurnReviewSeal=async()=>{throw new Error('storage unavailable');};
    controller.binding(tool,info)!.observe('receipt',true);
    const turn=controller.seal(run);
    assert.equal(await reviewSealState(turn),'unavailable');
    assert.equal(reviewSealState(turn),undefined);
});

test('默认最近一份，可关闭并按上限保留历史',()=>{
    assert.deepEqual(normalizeTurnReviewPolicy({}), {capture:true,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:false}), {capture:false,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:true}), {capture:true,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({history:true}), {capture:true,history:true,maxTurns:100,days:30});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:true,history:true,maxTurns:5,days:12}), {capture:true,history:true,maxTurns:5,days:12});
});

test('关闭采集、设置异常与越界路径只停采集，不改变写入身份',()=>{
    for(const settings of [()=>({capture:false}),()=>{throw new Error('bad settings');}]) {
        const {controller,tool,run}=fixture(settings);
        const b=controller.binding(tool,info)!;
        assert.equal(b.stamp,'lease');
        assert.equal(b.turn,'');
        assert.equal(controller.seal(run),'');
    }
    const {controller,tool}=fixture();
    for(const props of [{appDataSensitive:true},{outOfWorkspace:true},{relPath:'../outside'},{relPath:'other::a'}]) {
        const b=controller.binding(tool,{...info,...props})!;
        assert.equal(b.rel,'');
        assert.equal(b.workspace,'');
    }
});

test('提议补丁或中途关闭采集后，已收集的差异仅声明部分覆盖',async()=>{
    for(const mode of ['patch','disable']) {
        let capture=true;
        const {controller,run,tool,calls}=fixture(()=>({capture}));
        controller.binding(tool,info)!.observe('receipt',true);
        const later={};
        controller.bind(run,later,run.sessionId,'workspace',mode==='patch'?'propose_patch':'edit_file');
        if(mode==='disable') {
            capture=false;
            assert.equal(controller.binding(later,info)?.turn,'');
        }
        await reviewSealState(controller.seal(run));
        assert.equal(calls[0][3],true);
    }
});
