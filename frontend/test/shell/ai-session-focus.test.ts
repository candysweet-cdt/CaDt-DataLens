// ai-session-focus.test.ts：AI 会话聚焦与通知激活的域模块契约。
// focusAISession 收口「跳到某会话」：消息中心消息行/toast 点击与系统通知点击（ai-notify-activate）
// 走同一条路；锁住「先强制展开面板，再以 notify-activate 切会话」的次序与参数解析规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAiSessionFocus} from '../../src/shell/sessions/ai-session-focus.ts';

// 依赖 / 面板桩是鸭子类型：测试只实现被调用到的方法（open / switchSession / bridge* 桥），
// 而 src 的 AiSessionPanel 要求方法齐全、flash 也必填；统一经 deps() 转 any 传入。
const deps = (d: any): any => d;

test('focusAISession：先强制展开面板，再以 notify-activate 切会话', () => {
    const calls = [];
    const {focusAISession} = createAiSessionFocus(deps({
        aiPanel: () => ({
            open(force) { calls.push(['open', force]); },
            switchSession(id, source) { calls.push(['switch', id, source]); },
        }),
    }));
    focusAISession('sess-1');
    assert.deepEqual(calls, [['open', true], ['switch', 'sess-1', 'notify-activate']],
        '面板收着时先强制展开，否则用户只看到窗口前置、画面无任何变化');
});

test('focusAISession：空 id / 面板缺失 / 面板缺 switchSession 都静默返回', () => {
    let initCalls = 0;
    const {focusAISession} = createAiSessionFocus(deps({
        aiPanel: () => { initCalls += 1; return null; },
    }));
    assert.doesNotThrow(() => focusAISession('x'));
    assert.equal(initCalls, 1, '面板未初始化时走宿主 hook 创建');
    assert.doesNotThrow(() => focusAISession(''), '空 id 直接返回，不取面板');
    assert.equal(initCalls, 1);
    const lazy = createAiSessionFocus(deps({aiPanel: () => ({open() {}})}));
    assert.doesNotThrow(() => lazy.focusAISession('x'), '面板缺 switchSession 不炸');
});

test('handleNotifyActivation：ai-session= 参数解析会话 id（URL 解码），其余 payload 不跳', () => {
    const jumps = [];
    const {handleNotifyActivation} = createAiSessionFocus(deps({
        aiPanel: () => ({open() {}, switchSession(id) { jumps.push(id); }}),
    }));
    handleNotifyActivation('ai-session=sess%2F9&other=1');
    assert.deepEqual(jumps, ['sess/9']);
    handleNotifyActivation('view=plan');
    handleNotifyActivation('');
    handleNotifyActivation(null);
    assert.equal(jumps.length, 1, '无 ai-session= 参数只享受「窗口已拉回前台」');
});

test('openAISessionHit：面板未初始化时明确报错，且不触发面板创建', async () => {
    let hookCalls = 0;
    const {openAISessionHit} = createAiSessionFocus(deps({
        aiPanel: () => { hookCalls += 1; return {open() {}}; },
        getPanel: () => null,
        flash: () => {},
    }));
    await assert.rejects(() => openAISessionHit({sessionId: 's'}), /AI 面板未初始化/,
        '搜索入口不许悄悄把面板建出来——未初始化是调用方的错，要当场暴露');
    assert.equal(hookCalls, 0, '会话定位族只读槽位原值，不走创建 hook');
});

test('activeSessionIdNow：取活动会话 id；面板缺失 / 无桥 / 无活动会话都返回空串', () => {
    const list = (sessions) => createAiSessionFocus(deps({aiPanel: () => null, getPanel: () => ({bridgeListSessions: () => sessions}), flash: () => {}}))
        .activeSessionIdNow;
    assert.equal(list([{id: 'a'}, {id: 'b', active: true}])(), 'b');
    assert.equal(list([{id: 'a'}])(), '', '没有活动会话时为空串');
    assert.equal(createAiSessionFocus(deps({aiPanel: () => null, getPanel: () => null, flash: () => {}})).activeSessionIdNow(), '');
    assert.equal(createAiSessionFocus(deps({aiPanel: () => null, getPanel: () => ({open() {}}), flash: () => {}})).activeSessionIdNow(), '',
        '面板没有 bridgeListSessions 桥时按无会话处理');
});

test('切模式前后的会话保留：有 id 才写回新槽，无论有无都重新定位到列表位置', () => {
    const calls = [];
    const make = (keepId) => createAiSessionFocus(deps({
        aiPanel: () => null,
        getPanel: () => ({
            bridgeRestoreActiveSession: (id) => calls.push(['restore', id]),
            bridgeRevealActiveSession: () => calls.push(['reveal']),
        }),
        flash: () => {},
    })).restoreActiveSessionAfterModeSwitch(keepId);
    make('s1');
    make('');
    assert.deepEqual(calls, [['restore', 's1'], ['reveal'], ['reveal']],
        '空 id 不写回（否则把空会话当成当前会话），但切完总要让当前会话在列表里可见');
    // 面板未初始化：安全空操作
    assert.doesNotThrow(() => createAiSessionFocus(deps({aiPanel: () => null, getPanel: () => null, flash: () => {}}))
        .restoreActiveSessionAfterModeSwitch('s1'));
});
