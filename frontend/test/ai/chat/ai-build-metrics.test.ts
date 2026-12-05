// ai-build-metrics：最近一次组装的产出指标 + 应急瘦身留痕冷却（S0-5 从 ai-panel 闭包迁出）。
// 钉三条：setter/getter 是同一份值（不是快照）；留痕冷却按会话隔离；冷却内不重复落注记。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    setBuildSavedTokens, lastBuildSavedTokens,
    setBuildShrinkPressure, lastBuildShrinkPressure,
    setBuildShrinkRatio, lastBuildShrinkRatio,
    shouldMarkShrinkNote,
} from '../../../src/ai/chat/ai-build-metrics.ts';

const COOLDOWN = 30 * 60 * 1000;

test('三个指标读写同一份值（getter 不是快照）', () => {
    setBuildSavedTokens({tools: 120, images: 0});
    assert.deepEqual(lastBuildSavedTokens(), {tools: 120, images: 0});
    setBuildSavedTokens(null);
    assert.equal(lastBuildSavedTokens(), null, '每次组装都会重置回 null');

    setBuildShrinkPressure(true);
    assert.equal(lastBuildShrinkPressure(), true);
    setBuildShrinkPressure(false);
    assert.equal(lastBuildShrinkPressure(), false);

    setBuildShrinkRatio(92);
    assert.equal(lastBuildShrinkRatio(), 92);
});

test('留痕冷却：首次落，冷却内不落，过了冷却再落', () => {
    const session = {id: 'shrink-cool'};
    const t0 = 1_000_000;
    assert.equal(shouldMarkShrinkNote(session, t0, COOLDOWN), true, '从未记过 → 落');
    assert.equal(shouldMarkShrinkNote(session, t0 + 1, COOLDOWN), false, '刚记过 → 冷却内静默');
    assert.equal(shouldMarkShrinkNote(session, t0 + COOLDOWN - 1, COOLDOWN), false);
    assert.equal(shouldMarkShrinkNote(session, t0 + COOLDOWN, COOLDOWN), true, '满冷却 → 再落一次');
});

test('留痕冷却按会话隔离：一个会话的注记不影响另一个', () => {
    const a = {id: 'shrink-a'};
    const b = {id: 'shrink-b'};
    const t0 = 2_000_000;
    assert.equal(shouldMarkShrinkNote(a, t0, COOLDOWN), true);
    assert.equal(shouldMarkShrinkNote(b, t0 + 10, COOLDOWN), true, '别的会话首次仍要落');
    assert.equal(shouldMarkShrinkNote(a, t0 + 20, COOLDOWN), false);
});
