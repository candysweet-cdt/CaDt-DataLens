import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentSlotQueue} from '../../../src/ai/agent/agent-slot-queue.ts';

function fakeClock() {
    let t = 0;
    const pending: Array<{at: number; resolve: () => void}> = [];
    return {
        now: () => t,
        delay: (ms: number) => new Promise<void>((resolve) => { pending.push({at: t + ms, resolve}); }),
        async advance(ms: number) {
            t += ms;
            for (let moved = true; moved;) {
                moved = false;
                const ready = pending.filter((p) => p.at <= t);
                for (const p of ready) {
                    pending.splice(pending.indexOf(p), 1);
                    p.resolve();
                    moved = true;
                }
                await Promise.resolve();
            }
        },
        pending: () => pending.length,
    };
}

test('slot queue：满额时排队，先到先得，预约防止并发欠订', async () => {
    const clock = fakeClock();
    let active = 0;
    const q = createAgentSlotQueue({
        limit: () => 1, active: () => active, timeoutMs: 5000, pollMs: 100,
        delay: clock.delay, now: clock.now,
    });
    const first = await q.wait();
    assert.equal(q.reserved(), 1);
    assert.equal(q.size(), 0);
    let secondDone = false;
    const second = q.wait().then((release) => { secondDone = true; return release; });
    let thirdDone = false;
    const third = q.wait().then((release) => { thirdDone = true; return release; });
    assert.equal(q.size(), 2, '两个等待者按 FIFO 入队');
    await clock.advance(500);
    assert.equal(secondDone, false, 'active + 预约占满时不能插队');
    // 第一个真正开始运行并释放预约：active=1
    active = 1; first();
    await clock.advance(100);
    assert.equal(secondDone, false, 'active 仍占着名额');
    // 第一个结束，第二个成为队首获得名额
    active = 0;
    await clock.advance(100);
    assert.equal(secondDone, true);
    assert.equal(thirdDone, false, '第二预约占满后第三个继续等待');
    const releaseSecond = await second;
    active = 1; releaseSecond();
    active = 0; // 第二个子代理结束，让出名额
    await clock.advance(100);
    const releaseThird = await third;
    active = 0; releaseThird();
    assert.equal(q.size(), 0);
    assert.equal(q.reserved(), 0);
});

test('slot queue：排队超时和用户停止返回明确错误，不泄漏预约', async () => {
    const clock = fakeClock();
    let stopped = false;
    const q = createAgentSlotQueue({
        limit: () => 1, active: () => 1, timeoutMs: 2000, pollMs: 100,
        delay: clock.delay, now: clock.now, isStopped: () => stopped,
    });
    const p = q.wait().then(() => assert.fail('不应获得空位'), (e) => e as Error);
    await clock.advance(2500);
    assert.match((await p).message, /排队超过 2 秒/);
    assert.equal(q.size(), 0, '超时后必须出队');
    assert.equal(q.reserved(), 0);

    const q2 = createAgentSlotQueue({
        limit: () => 1, active: () => 1, timeoutMs: 5000, pollMs: 100,
        delay: clock.delay, now: clock.now,
    });
    const p2 = q2.wait({isStopped: () => stopped}).then(() => assert.fail('不应获得空位'), (e) => e as Error);
    stopped = true;
    await clock.advance(100);
    assert.match((await p2).message, /已停止/);
    assert.equal(q2.size(), 0);
    assert.equal(q2.reserved(), 0);
});

test('slot queue：未满额立即预约并可归还', async () => {
    const q = createAgentSlotQueue({
        limit: () => 2, active: () => 0, timeoutMs: 1000, delay: async () => {}, now: () => 0,
    });
    const r1 = await q.wait();
    const r2 = await q.wait();
    assert.equal(q.reserved(), 2);
    assert.equal(q.size(), 0);
    r1(); r1();
    assert.equal(q.reserved(), 1, '重复归还只生效一次');
    r2();
    assert.equal(q.reserved(), 0);
});

test('slot queue：队列非空时新来调用不能绕过队首插队', async () => {
    const clock = fakeClock();
    let active = 0;
    const q = createAgentSlotQueue({
        limit: () => 1, active: () => active, timeoutMs: 5000, pollMs: 100,
        delay: clock.delay, now: clock.now,
    });
    const releaseFirst = await q.wait();
    let secondDone = false;
    const second = q.wait().then((r) => { secondDone = true; return r; });
    assert.equal(q.size(), 1);
    // 第一个让出，队里还排着第二个；此时新来者不能命中快速路径
    active = 0; releaseFirst();
    let thirdDone = false;
    const third = q.wait().then((r) => { thirdDone = true; return r; });
    await Promise.resolve();
    assert.equal(thirdDone, false, '队首尚未拿到名额时新调用必须排队');
    await clock.advance(100);
    assert.equal(secondDone, true, '队首先拿到名额');
    assert.equal(thirdDone, false);
    const r2 = await second;
    active = 1; r2(); active = 0;
    await clock.advance(100);
    const r3 = await third;
    r3();
    assert.equal(q.reserved(), 0);
});
