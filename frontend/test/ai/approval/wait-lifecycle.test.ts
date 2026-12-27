import test from 'node:test';
import assert from 'node:assert/strict';
import {createWaitLifecycle} from '../../../src/ai/approval/wait-lifecycle.ts';

test('wait ticket：唯一身份、按会话聚合等待、重复结算只生效一次', () => {
    const events: string[] = [];
    let seq = 0;
    const waits = createWaitLifecycle({
        now: () => 1000,
        newId: (prefix) => prefix + '-' + (++seq),
        onSessionWaiting: (sid, waiting) => events.push(sid + ':' + waiting),
    });
    const a = waits.open('s1', 'same-call-id', {kind: 'approval', reason: 'write'});
    const b = waits.open('s1', 'same-call-id', {kind: 'approval', reason: 'command'});
    assert.notEqual(a.id, b.id, '不同等待票据不能共用模型调用 id');
    assert.equal(a.deadline, null, '人工授权等待默认无限等待');
    assert.deepEqual(events, ['s1:true'], '会话首张卡才通知开始等待');

    assert.equal(waits.settle(a.id, 'settled', {approved: true}), true);
    assert.equal(waits.settle(a.id, 'cancelled', {approved: false}), false, '重复/迟到结算不得覆盖结果');
    assert.equal(waits.isSessionWaiting('s1'), true, '另一张卡仍待决，会话仍在等待');
    assert.equal(waits.settle(b.id, 'cancelled'), true);
    assert.equal(waits.isSessionWaiting('s1'), false);
    assert.deepEqual(events, ['s1:true', 's1:false']);
    assert.equal(waits.forSession('s1').length, 0);
});

test('wait ticket：跨会话互不影响，可清理已结算票据', () => {
    const waits = createWaitLifecycle();
    const a = waits.open('a', 'call_1_0', {kind: 'approval'});
    const b = waits.open('b', 'call_1_0', {kind: 'approval'});
    assert.equal(waits.forSession('a').length, 1);
    assert.equal(waits.forSession('b').length, 1);
    waits.settle(a.id, 'cancelled');
    assert.equal(waits.forSession('b').length, 1);
    waits.clearSettled();
    assert.equal(waits.get(a.id), undefined);
    assert.equal(waits.pending().length, 1);
    waits.settle(b.id, 'settled');
});
