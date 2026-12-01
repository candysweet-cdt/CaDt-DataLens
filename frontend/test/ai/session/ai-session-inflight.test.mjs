// ai-session-inflight：会话进行中登记与世代号（S3 从 ai-panel 闭包迁出）。
// 世代号的唯一职责是「让迟到的异步结果作废」——这里逐条钉住作废的那一刻。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    reloadingSessions, startingTurnSessions, nextStartingTurnSeq,
    nextCompactPreparationSeq, isCompactPreparationCurrent,
    compactPreparationAborts, nextSwitchSeq, isSwitchCurrent,
} from '../../../src/ai/session/ai-session-inflight.ts';

test('两个登记表是同一份容器（活引用，不是每次新建）', () => {
    const a = reloadingSessions();
    assert.equal(reloadingSessions(), a, '同一次运行必须拿到同一个 Set');
    a.add('s-x');
    assert.equal(reloadingSessions().has('s-x'), true);
    a.delete('s-x');
    assert.equal(startingTurnSessions() instanceof Set, true);
});

test('起轮令牌单调递增', () => {
    const a = nextStartingTurnSeq();
    const b = nextStartingTurnSeq();
    assert.equal(b, a + 1);
});

test('压缩准备世代：新世代让旧 token 失效', () => {
    const token = nextCompactPreparationSeq();
    assert.equal(isCompactPreparationCurrent(token), true);
    const next = nextCompactPreparationSeq();
    assert.equal(isCompactPreparationCurrent(token), false, '旧准备态必须被判过期');
    assert.equal(isCompactPreparationCurrent(next), true);
});

test('压缩取消收尾表：按会话存取，触发即消费', () => {
    const map = compactPreparationAborts();
    let fired = 0;
    map.set('s-a', () => { fired += 1; });
    const abort = map.get('s-a');
    map.delete('s-a');
    assert.equal(abort instanceof Function, true);
    abort();
    assert.equal(fired, 1);
    assert.equal(map.has('s-a'), false, '消费后不该残留');
});

test('切会话世代：迟到的结果比对为 false', () => {
    const mine = nextSwitchSeq();
    assert.equal(isSwitchCurrent(mine), true);
    const newer = nextSwitchSeq();
    assert.equal(isSwitchCurrent(mine), false, '用户又点了别的会话，这次切换必须作废');
    assert.equal(isSwitchCurrent(newer), true);
});
