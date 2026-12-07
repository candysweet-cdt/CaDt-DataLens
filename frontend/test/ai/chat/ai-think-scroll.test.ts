// ai-think-scroll：思考链滚动跟随状态（S0-2 从 ai-panel 闭包迁出，随唯一读者整体搬走）。
// 钉住两条语义：同一思考体跨重渲拿到同一份状态（否则手动上滑暂停跟随会被重置）；
// 新思考体从「贴底」开始。
import test from 'node:test';
import assert from 'node:assert/strict';
import {aiThinkScrollState, restoreThinkScrolls, snapshotThinkScrolls} from '../../../src/ai/chat/ai-think-scroll.ts';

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

// 全量重绘快照：旧元素被 innerHTML='' 换掉后，按 thinkKey 把位置与跟随态写回新元素。
function makeBody(top = 0, scrollHeight = 1000): any {
    return {scrollTop: top, scrollHeight, clientHeight: 200, dataset: {},
        classList: {add() {}, contains() { return false; }}};
}
function makeThink(key: string, body: any, streaming = false): any {
    return {dataset: {thinkKey: key},
        querySelector: (sel: string) => (sel === '.ai-think-body' ? body : null),
        classList: {contains: (name: string) => name === 'thinking' && streaming}};
}
function makeHost(thinkList: any[]): any {
    return {querySelectorAll: (sel: string) => (sel === '.ai-think' ? thinkList : [])};
}

test('全量重绘后历史思考链保留滚动位置与暂停态', () => {
    const oldBody = makeBody(120);
    aiThinkScrollState(oldBody).pinned = false; // 用户上滑看历史
    const snap = snapshotThinkScrolls(makeHost([makeThink('s1:1000', oldBody)]));

    const newBody = makeBody(0);
    restoreThinkScrolls(makeHost([makeThink('s1:1000', newBody)]), snap);

    assert.equal(newBody.scrollTop, 120, '重建后仍停在用户读到的位置');
    assert.equal(aiThinkScrollState(newBody).pinned, false, '暂停跟随不能被重置');
    assert.equal(aiThinkScrollState(newBody).expectedTop, 120, '预期落点同步，避免 scroll 事件误判');
});

test('流式卡片在跟随态重建后继续贴底', () => {
    const oldBody = makeBody(760);
    const snap = snapshotThinkScrolls(makeHost([makeThink('s2:2000', oldBody, true)]));

    const newBody = makeBody(0, 1400);
    restoreThinkScrolls(makeHost([makeThink('s2:2000', newBody, true)]), snap);

    assert.equal(newBody.scrollTop, 1400);
    assert.equal(aiThinkScrollState(newBody).pinned, true);
});

test('thinkKey 不匹配的卡片不继承旧位置（切会话不串台）', () => {
    const oldBody = makeBody(300);
    const snap = snapshotThinkScrolls(makeHost([makeThink('s1:1', oldBody)]));

    const newBody = makeBody(0);
    restoreThinkScrolls(makeHost([makeThink('s2:2', newBody)]), snap);

    assert.equal(newBody.scrollTop, 0);
    assert.deepEqual(aiThinkScrollState(newBody), {pinned: true, expectedTop: 0, bound: false});
});
