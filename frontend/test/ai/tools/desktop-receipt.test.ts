// desktop-receipt.test.ts：Go 桌面执行器回执的读取与失败折算（P25）。
// 回执形态见 tools/desktop-probe/engine/receipt.go：文本行在结果末尾，Act / Batch 是逐步 JSON。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseDesktopReceipt,
    desktopBatchOutcome,
    desktopOutcomeOf,
    desktopRetryable,
} from '../../../src/ai/tools/desktop-receipt.ts';

test('文本行回执：只认最后一行，成功与失败分得开', () => {
    assert.deepEqual(parseDesktopReceipt('No interactive element matches "x".\n[state=not_sent code=no_match sent=false]'),
        {state: 'not_sent', code: 'no_match', sent: false});
    assert.deepEqual(parseDesktopReceipt('Clicked at (1,2)\n[state=accepted code=ok sent=true]\n'),
        {state: 'accepted', code: 'ok', sent: true}, '末尾的空行不算一行');
    assert.deepEqual(parseDesktopReceipt('[state=result_unknown code=result_unknown sent=true]'),
        {state: 'result_unknown', code: 'result_unknown', sent: true});
    // 形状不对一律不当回执：界面文字、旧执行器的文本、被截断的行
    for (const text of ['[state=Accepted code=ok sent=true]', 'state=not_sent code=no_match sent=false',
        '[state=not_sent code=no_match sent=false] 示例：…', '[state=not_sent sent=false]', '', null, undefined, 42]) {
        assert.equal(parseDesktopReceipt(text), null, String(text));
    }
});

test('逐步 JSON：结果不明优先，其次看前面有没有步骤已执行', () => {
    assert.deepEqual(desktopBatchOutcome('[{"state":"accepted"},{"state":"unconfirmed"}]'),
        {state: 'result_unknown', code: 'result_unknown', sent: true});
    assert.deepEqual(desktopBatchOutcome('[{"state":"sent_unverified","error":"wait_failed"}]'),
        {state: 'result_unknown', code: 'result_unknown', sent: true});
    assert.deepEqual(desktopBatchOutcome('[{"state":"verified"},{"state":"not_sent","error":"precondition_failed"}]'),
        {state: 'partial', code: 'precondition_failed', sent: true});
    assert.deepEqual(desktopBatchOutcome('[{"error":"element_stale"}]'),
        {state: 'not_sent', code: 'element_stale', sent: false});
    assert.deepEqual(desktopBatchOutcome('参数不是 JSON 对象'), null);
    assert.deepEqual(desktopBatchOutcome('[]'), null, '没有步骤就不是回执');
});

test('结局折算：成功为空；Act / Batch 只在报错时读 JSON；报错却没有回执按没发出处理', () => {
    assert.equal(desktopOutcomeOf('Click', {text: 'ok\n[state=verified code=ok sent=true]', isError: false}), null);
    assert.equal(desktopOutcomeOf('Click', {text: 'ok\n[state=accepted code=ok sent=false]', isError: false}), null);
    assert.equal(desktopOutcomeOf('Observe', {text: 'rows', isError: false}), null, '只读成功没有回执行');
    // 只拿得到文本的旧链路：isError 丢了，也要能从回执行认出失败
    assert.deepEqual(desktopOutcomeOf('Find', {text: 'Ambiguous match\n[state=not_sent code=ambiguous sent=false]', isError: false}),
        {state: 'not_sent', code: 'ambiguous', sent: false});
    assert.deepEqual(desktopOutcomeOf('Act', {text: '[{"state":"accepted"},{"state":"unconfirmed"}]', isError: true}),
        {state: 'result_unknown', code: 'result_unknown', sent: true});
    assert.equal(desktopOutcomeOf('Act', {text: '[{"state":"accepted"}]', isError: false}), null, '成功的 Act 不是失败');
    assert.deepEqual(desktopOutcomeOf('Batch', {text: '[{"state":"verified"},{"state":"not_sent","error":"guard_failed"}]', isError: true}),
        {state: 'partial', code: 'guard_failed', sent: true});
    // 没跑起来的纯文本错误（参数、引用预检）带文本行回执
    assert.deepEqual(desktopOutcomeOf('Batch', {text: '步骤 1: 未知字段 x\n[state=not_sent code=invalid_param sent=false]', isError: true}),
        {state: 'not_sent', code: 'invalid_param', sent: false});
    // 逐步 JSON 被截断成认不出：仍然是一次失败，按结果不明处理（不能假装没发出去）
    assert.deepEqual(desktopOutcomeOf('Act', {text: '[{"step":1,"state":"acce', isError: true}),
        {state: 'result_unknown', code: 'unknown', sent: true});
    assert.equal(desktopOutcomeOf('Screenshot', {text: '', isError: false}), null);
});

test('可否再试：没发出去的可以；结果不明、部分完成、被拦下的都不行', () => {
    assert.equal(desktopRetryable({state: 'not_sent', code: 'no_match', sent: false}), true);
    for (const code of ['input_changed','stopped','app_blocked']) {
        assert.equal(desktopRetryable({state: 'not_sent', code, sent: false}),false,code);
    }
    for (const state of ['result_unknown', 'partial', 'blocked']) {
        assert.equal(desktopRetryable({state, code: 'x', sent: true}), false, state);
    }
});
