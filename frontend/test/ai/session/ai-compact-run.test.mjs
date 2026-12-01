// ai-compact-run：当前压缩任务的独占槽（S4b 从 ai-panel 闭包迁出）。
// 关键语义：全局单例（与按会话的 streams 相反），且按 sessionId 判归属。
import test from 'node:test';
import assert from 'node:assert/strict';
import {compactRun, setCompactRun, compactRunOf, isCurrentCompactRun} from '../../../src/ai/session/ai-compact-run.ts';

test('空槽时三种查询都说没有', () => {
    setCompactRun(null);
    assert.equal(compactRun(), null);
    assert.equal(compactRunOf('s1'), null);
    assert.equal(isCurrentCompactRun('x'), false);
});

test('挂上后按会话判归属：别的会话不该被当成在压缩', () => {
    const run = {id: 'run-1', sessionId: 's1', kind: 'compact', buffer: ''};
    setCompactRun(run);
    assert.equal(compactRun(), run);
    assert.equal(compactRunOf('s1'), run, '本会话命中');
    assert.equal(compactRunOf('s2'), null, '别的会话不受影响（全局单例但归属明确）');
    assert.equal(compactRunOf(''), null, '空 id 不算命中');
    assert.equal(isCurrentCompactRun('run-1'), true);
    assert.equal(isCurrentCompactRun('run-2'), false);
});

test('清空后立即读不到（迟到事件不该再写进已结束的压缩）', () => {
    setCompactRun({id: 'run-2', sessionId: 's1'});
    setCompactRun(null);
    assert.equal(compactRun(), null);
    assert.equal(isCurrentCompactRun('run-2'), false);
});
