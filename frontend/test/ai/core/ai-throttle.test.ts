// ai-throttle：两处时间闸门（S0-4 从 ai-panel 闭包迁出）。
// 两个窗口的边界口径不一样，是照搬原实现——这里逐毫秒钉住，别在后人「统一口径」时静默改掉：
//   压缩提醒：恰好 60000 仍拦；作业对账：恰好 1000 就放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {takeCompactLoopWarnSlot, takeBgReconcileSlot} from '../../../src/ai/core/ai-throttle.ts';

test('压缩提醒闸门：首次放行，窗口内（含边界）拦，超出后再次放行', () => {
    const t0 = 1_000_000;
    assert.equal(takeCompactLoopWarnSlot(t0), true, '首次（at=0，now 远大于 60s）应当放行');
    assert.equal(takeCompactLoopWarnSlot(t0 + 1), false);
    assert.equal(takeCompactLoopWarnSlot(t0 + 60_000), false, '恰好 60000 仍属窗口内');
    assert.equal(takeCompactLoopWarnSlot(t0 + 60_001), true, '超出 1ms 才再次提醒');
});

test('作业对账闸门：1 秒内拦，恰好 1000ms 放行', () => {
    const t0 = 5_000_000;
    assert.equal(takeBgReconcileSlot(t0), true);
    assert.equal(takeBgReconcileSlot(t0 + 999), false);
    assert.equal(takeBgReconcileSlot(t0 + 1_000), true, '恰好 1000ms 就该放行（原实现是 < 1000 才拦）');
    assert.equal(takeBgReconcileSlot(t0 + 1_001), false, '刚放行过，又要等一个窗口');
});

test('两个闸门互不干扰', () => {
    const t = 9_000_000;
    assert.equal(takeCompactLoopWarnSlot(t), true);
    assert.equal(takeBgReconcileSlot(t), true, '压缩提醒不该吃掉对账窗口');
});
