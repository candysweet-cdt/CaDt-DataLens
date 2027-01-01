// 会话级模型解析（ai/session/ai-session-model-ref.ts）的行为测试。
// 背景（事故）：会话 session-mx22svlmnzrbw 绑的账号在配置里失效后，
// sessionModelRef 静默回落成窗口当前账号，起轮又无条件 pin —— 会话的
// OpenCode/deepseek-v4.1-flash 被无声换成 Deepseek/deepseek-flash 并永久写进 meta。
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSessionModelRef, sessionContextWindow} from '../../../src/ai/session/ai-session-model-ref.ts';

function cfg(profiles, activeProfileId, activeModelId) {
    return {profiles, activeProfileId, activeModelId};
}

const accountA = {
    id: 'pa',
    name: '账号 A',
    lastModelId: 'ma1',
    models: [{id: 'ma1', model: 'a-1'}, {id: 'ma2', model: 'a-2'}],
};
const accountB = {
    id: 'pb',
    name: '账号 B',
    lastModelId: 'mb1',
    models: [{id: 'mb1', model: 'b-1'}],
};

test('没绑过账号：按窗口默认，pinned=false 且不算 fallback（首次发送时才 pin）', () => {
    const ref = resolveSessionModelRef({id: 's1'}, cfg([accountA, accountB], 'pb', 'mb1'));
    assert.equal(ref.profile.id, 'pb');
    assert.equal(ref.entry.id, 'mb1');
    assert.equal(ref.pinned, false);
    assert.equal(ref.fallback, false);
});

test('绑定有效：用会话自己的账号与条目，pinned=true', () => {
    const ref = resolveSessionModelRef(
        {id: 's1', profileId: 'pa', modelId: 'ma2'},
        cfg([accountA, accountB], 'pb', 'mb1'));
    assert.equal(ref.profile.id, 'pa');
    assert.equal(ref.entry.id, 'ma2');
    assert.equal(ref.pinned, true);
    assert.equal(ref.fallback, false);
});

test('账号已被删除：回落窗口默认并标 fallback，不视为 pinned（不许写回会话）', () => {
    const ref = resolveSessionModelRef(
        {id: 's1', profileId: 'p-deleted', modelId: 'm-x'},
        cfg([accountA, accountB], 'pb', 'mb1'));
    assert.equal(ref.profile.id, 'pb');
    assert.equal(ref.entry.id, 'mb1');
    assert.equal(ref.pinned, false);
    assert.equal(ref.fallback, true);
    assert.equal(ref.missingProfileId, 'p-deleted');
});

test('条目 id 失效：同账号内回落首条目，但标 fallback（不写回会话）', () => {
    const ref = resolveSessionModelRef(
        {id: 's1', profileId: 'pa', modelId: 'm-gone'},
        cfg([accountA, accountB], 'pb', 'mb1'));
    assert.equal(ref.profile.id, 'pa', '账号仍有效，不改账号');
    assert.equal(ref.entry.id, 'ma1', 'modelEntryOf 回落首条目');
    assert.equal(ref.fallback, true);
    assert.equal(ref.pinned, false);
});

test('老会话只有账号没有条目：按账号记住的 lastModelId / 窗口当前条目回落，算有效绑定', () => {
    // 非当前窗口账号：用账号自己的 lastModelId
    const offActive = resolveSessionModelRef({id: 's1', profileId: 'pa'}, cfg([accountA, accountB], 'pb', 'mb1'));
    assert.equal(offActive.entry.id, 'ma1');
    assert.equal(offActive.fallback, false);
    assert.equal(offActive.pinned, true);
    // 当前窗口账号：跟随窗口当前条目（dsh 口径：没选过的会话回落到窗口默认）
    const onActive = resolveSessionModelRef({id: 's2', profileId: 'pa'}, cfg([accountA], 'pa', 'ma2'));
    assert.equal(onActive.entry.id, 'ma2');
    assert.equal(onActive.fallback, false);
});

test('配置为空 / 账号无模型：不抛错，profile 或 entry 给 null 由调用方报 no_profile', () => {
    const empty = resolveSessionModelRef({id: 's1'}, cfg([], '', ''));
    assert.equal(empty.profile, null);
    assert.equal(empty.entry, null);
    const noModels = resolveSessionModelRef({id: 's2', profileId: 'px'}, cfg([{id: 'px', models: []}], 'px', ''));
    assert.equal(noModels.profile.id, 'px');
    assert.equal(noModels.entry, null);
});

// 会话上下文窗口（R1 从 ai-panel 闭包下沉）：预算 / 压缩 / 发送门禁共用这一个口径。
// 关键不变式是「会话上限只收窄、永不放大」——放大就会让 auto-compact 永远不触发。
const wide = {
    id: 'pw', name: '宽窗账号', lastModelId: 'mw',
    models: [{id: 'mw', model: 'w', contextWindow: 64000}],
};

test('模型默认档随条目生效，会话可单独调高但不突破窗口', () => {
    const entry = {...wide.models[0], defaultCtxLimit: 32000};
    const config = cfg([{...wide, models: [entry]}], 'pw', 'mw');
    for (const [ctxLimit, expected] of [[0, 32000], [16000, 16000], [48000, 48000], [90000, 64000]]) {
        assert.equal(sessionContextWindow({ctxLimit}, config), expected);
    }
    assert.equal(entry.contextWindow, 64000);
});

test('sessionContextWindow：取模型条目窗口；会话上限更低时收窄', () => {
    const config = cfg([wide], 'pw', 'mw');
    assert.equal(sessionContextWindow({id: 's1', profileId: 'pw', modelId: 'mw'}, config), 64000);
    assert.equal(sessionContextWindow({id: 's1', profileId: 'pw', modelId: 'mw', ctxLimit: 32000}, config), 32000);
});

test('sessionContextWindow：会话上限比模型窗口大时不得放大', () => {
    const config = cfg([wide], 'pw', 'mw');
    assert.equal(sessionContextWindow({id: 's1', profileId: 'pw', modelId: 'mw', ctxLimit: 200000}, config), 64000);
});

test('sessionContextWindow：条目没有窗口信息时按 128000 基线，仍受会话上限收窄', () => {
    const config = cfg([accountA], 'pa', 'ma1');
    assert.equal(sessionContextWindow({id: 's1', profileId: 'pa', modelId: 'ma1'}, config), 128000);
    assert.equal(sessionContextWindow({id: 's1', profileId: 'pa', modelId: 'ma1', ctxLimit: 16000}, config), 16000);
});
