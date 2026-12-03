// ai-session-focus.test.mjs：AI 会话聚焦与通知激活的域模块契约。
// focusAISession 收口「跳到某会话」：消息中心消息行/toast 点击与系统通知点击（ai-notify-activate）
// 走同一条路；锁住「先强制展开面板，再以 notify-activate 切会话」的次序与参数解析规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAiSessionFocus} from '../../src/shell/sessions/ai-session-focus.ts';

test('focusAISession：先强制展开面板，再以 notify-activate 切会话', () => {
    const calls = [];
    const {focusAISession} = createAiSessionFocus({
        aiPanel: () => ({
            open(force) { calls.push(['open', force]); },
            switchSession(id, source) { calls.push(['switch', id, source]); },
        }),
    });
    focusAISession('sess-1');
    assert.deepEqual(calls, [['open', true], ['switch', 'sess-1', 'notify-activate']],
        '面板收着时先强制展开，否则用户只看到窗口前置、画面无任何变化');
});

test('focusAISession：空 id / 面板缺失 / 面板缺 switchSession 都静默返回', () => {
    let initCalls = 0;
    const {focusAISession} = createAiSessionFocus({
        aiPanel: () => { initCalls += 1; return null; },
    });
    assert.doesNotThrow(() => focusAISession('x'));
    assert.equal(initCalls, 1, '面板未初始化时走宿主 hook 创建');
    assert.doesNotThrow(() => focusAISession(''), '空 id 直接返回，不取面板');
    assert.equal(initCalls, 1);
    const lazy = createAiSessionFocus({aiPanel: () => ({open() {}})});
    assert.doesNotThrow(() => lazy.focusAISession('x'), '面板缺 switchSession 不炸');
});

test('handleNotifyActivation：ai-session= 参数解析会话 id（URL 解码），其余 payload 不跳', () => {
    const jumps = [];
    const {handleNotifyActivation} = createAiSessionFocus({
        aiPanel: () => ({open() {}, switchSession(id) { jumps.push(id); }}),
    });
    handleNotifyActivation('ai-session=sess%2F9&other=1');
    assert.deepEqual(jumps, ['sess/9']);
    handleNotifyActivation('view=plan');
    handleNotifyActivation('');
    handleNotifyActivation(null);
    assert.equal(jumps.length, 1, '无 ai-session= 参数只享受「窗口已拉回前台」');
});
