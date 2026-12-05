// ai-think-scroll：思考链滚动跟随状态（S0-2 从 ai-panel 闭包迁出，随唯一读者整体搬走）。
// 钉住两条语义：同一思考体跨重渲拿到同一份状态（否则手动上滑暂停跟随会被重置）；
// 新思考体从「贴底」开始。
import test from 'node:test';
import assert from 'node:assert/strict';
import {aiThinkScrollState} from '../../../src/ai/chat/ai-think-scroll.ts';

test('同一思考体返回同一份状态：暂停跟随 / 预期落点跨重渲保留', () => {
    const body = {};
    const first = aiThinkScrollState(body);
    first.pinned = false; // 用户手动上滑，暂停跟随
    first.expectedTop = 120;
    const second = aiThinkScrollState(body);
    assert.equal(second, first, '重渲后必须还是同一份状态对象');
    assert.equal(second.pinned, false);
    assert.equal(second.expectedTop, 120);
});

test('新思考体拿到全新状态：默认贴底、未挂监听', () => {
    assert.deepEqual(aiThinkScrollState({}), {pinned: true, expectedTop: 0, bound: false});
});
