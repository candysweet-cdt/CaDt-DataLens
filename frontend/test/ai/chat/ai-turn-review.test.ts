import test from 'node:test';
import assert from 'node:assert/strict';
import {createTurnReview, normalizeTurnReviewPolicy} from '../../../src/ai/chat/ai-turn-review.ts';
import type {TurnReviewBridge} from '../../../src/ai/chat/ai-turn-review.ts';

function fixture() {
    let count = 0;
    const calls: string[] = [];
    const bridge: TurnReviewBridge = {
        AITurnReviewBegin: async (id) => { calls.push('begin:' + id); return 'token'; },
        AITurnReviewSave: async (id, _turn, _token, op) => { calls.push('save:' + id + ':' + op); return {attempted:true,saved:{ok:true}}; },
        AITurnReviewSeal: async (id) => { calls.push('seal:' + id); return {status:'ready', turn:'turn'}; },
    };
    const controller = createTurnReview(bridge, () => ({capture: true}), () => 'abcdefghijklmnop-' + (++count));
    const run = {sessionId: 'original'};
    const tool = {};
    controller.bind(run, tool, run.sessionId, 'workspace', 'edit_file');
    return {controller, bridge, run, tool, calls};
}
const info = {tool:'edit_file', relPath:'same.txt', content:'new', expectedVersion:'v1:value'};

test('turn review binds the original tool and reuses op identity without leaking the token into chat', async () => {
    const {controller, run, tool, calls} = fixture();
    assert.equal(await controller.save({}, info, () => true), undefined);
    await controller.save(tool, info, () => true);
    assert.equal(controller.seal(run), 'tr-abcdefghijklmnop-1');
    await Promise.resolve();
    assert.deepEqual(calls, ['begin:original', 'save:original:abcdefghijklmnop-2','seal:original']);
    assert.deepEqual(tool, {});
    await assert.rejects(controller.save(tool, info, () => true), /未执行/);
});
test('save transport failure does not downgrade to a second write; explicit no attempt can', async () => {
    const {controller, bridge, tool} = fixture();
    bridge.AITurnReviewSave = async () => { throw new Error('disconnected'); };
    await assert.rejects(controller.save(tool, info, () => true), /disconnected/);
    bridge.AITurnReviewSave = async () => ({attempted:false});
    assert.equal(await controller.save(tool, info, () => true), undefined);
});
test('capture defaults on, can be explicitly turned off, defaults to latest and bounds optional history', async () => {
    assert.deepEqual(normalizeTurnReviewPolicy({}), {capture:true,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:false}), {capture:false,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:true}), {capture:true,history:false,maxTurns:100,days:7});
    assert.deepEqual(normalizeTurnReviewPolicy({history:true}), {capture:true,history:true,maxTurns:100,days:30});
    assert.deepEqual(normalizeTurnReviewPolicy({capture:true,history:true,maxTurns:5,days:12}), {capture:true,history:true,maxTurns:5,days:12});
    let calls=0;
    const c=createTurnReview({
        AITurnReviewBegin:async()=> {calls++; return 'token';},
        AITurnReviewSave:async()=> {calls++; return {attempted:true,saved:{ok:true}};},
        AITurnReviewSeal:async()=> {calls++; return {status:'ready',turn:'turn'};},
    }, ()=> ({capture:false}), ()=> 'abcdefghijklmnop');
    const run={sessionId:'fixture'}, tool={};
    c.bind(run,tool,run.sessionId,'workspace','edit_file');
    assert.equal(await c.save(tool, info, ()=>true),undefined);
    assert.equal(c.seal(run),'');
    assert.equal(calls,0);
});

test('a pending rejected save cannot fall back after the turn has sealed', async () => {
    const {controller,bridge,run,tool} = fixture();
    let reply: ((value: unknown) => void) | undefined;
    let reached!: () => void;
    const start = new Promise<void>(r => { reached=r; });
    bridge.AITurnReviewSave=async () => {
        reached();
        return new Promise(r => { reply=r; });
    };
    const attempted=controller.save(tool,info,()=>true);
    await start;
    controller.seal(run);
    reply?.({attempted:false});
    await assert.rejects(attempted,/未执行/);
});
test('a proposal patch in a native write turn prevents false full coverage', async () => {
    const {controller,bridge,run,tool}=fixture();
    let partial = false;
    bridge.AITurnReviewSeal = async (_a,_b,_c,flag)=>{partial=flag; return {status:'partial',turn:'turn'};};
    controller.bind(run, {}, run.sessionId, 'workspace', 'propose_patch');
    await controller.save(tool,info,()=>true);
    controller.seal(run);
    await Promise.resolve();
    assert.equal(partial,true);
});

test('disabling capture skips later writes in an already open turn', async () => {
    let capture=true, saves=0;
    const bridge: TurnReviewBridge={
        AITurnReviewBegin:async()=> 'token',
        AITurnReviewSave:async()=> {saves++; return {attempted:true,saved:{ok:true}};},
        AITurnReviewSeal:async()=> ({status:'ready',turn:'turn'}),
    };
    const controller=createTurnReview(bridge,()=>({capture}),()=> 'abcdefghijklmnop');
    const run={sessionId:'fixture'}, first={}, later={};
    controller.bind(run,first,run.sessionId,'workspace','edit_file');
    controller.bind(run,later,run.sessionId,'workspace','edit_file');
    await controller.save(first,info,()=>true);
    capture=false;
    assert.equal(await controller.save(later,info,()=>true), undefined);
    assert.equal(saves,1);
});
