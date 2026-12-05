// ai-inline-edit-state：消息「原地编辑会话」的当前态（S4a 从 ai-panel 闭包迁出）。
// 关键语义：异步回调回来时必须能判断「还是不是同一次编辑」——比对靠对象身份，所以
// 每次开新编辑都必须是新对象，收掉时立即置 null。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inlineEditOf, setInlineEdit} from '../../../src/ai/chat/ai-inline-edit-state.ts';

test('默认不在编辑；开/收是同一个槽位', () => {
    assert.equal(inlineEditOf(), null);
    const state = {sessionId: 's1', index: 3};
    setInlineEdit(state);
    assert.equal(inlineEditOf(), state);
    setInlineEdit(null);
    assert.equal(inlineEditOf(), null, '收掉后必须立刻读不到，否则迟到回调会写进已结束的编辑');
});

test('身份比对：重开后旧状态不再相等（快照恢复会换对象）', () => {
    const first = {sessionId: 's1', index: 1};
    setInlineEdit(first);
    const seen = inlineEditOf();
    const second = {sessionId: 's1', index: 1};
    setInlineEdit(second);
    assert.notEqual(inlineEditOf(), seen, '同会话同下标但对象不同 = 另一次编辑');
});
