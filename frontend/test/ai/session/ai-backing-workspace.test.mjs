// ai-backing-workspace.test.mjs —— 会话沙盒根缓存（phase5 C3 自 ai-panel.js 拆出）：
// 成功值缓存、inflight 防重、失败 5 秒重试、失败不永久缓存。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIBackingWorkspace} from '../../../src/ai/session/ai-backing-workspace.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

test('绑定工作区的会话直接返回空串，不发起 IPC', () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => ({AIBackingWorkspace: async () => { calls++; return 'D:/sb'; }})});
    assert.equal(mod.sessionBackingWorkspace({id: 's1', noWorkspace: false}), '');
    assert.equal(mod.sessionBackingWorkspace(null), '');
    assert.equal(calls, 0);
});

test('首次异步取根，成功后走缓存（同步返回）', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => ({AIBackingWorkspace: async () => { calls++; return 'D:/sb/x/'; }})});
    const session = {id: 's1', noWorkspace: true};
    assert.equal(mod.sessionBackingWorkspace(session), '', '首次 IPC 未落地，同步返回空');
    await tick();
    assert.equal(mod.sessionBackingWorkspace(session), 'D:/sb/x', '缓存命中且去尾斜杠');
    assert.equal(mod.sessionBackingWorkspace(session), 'D:/sb/x');
    assert.equal(calls, 1, '成功值只查一次 IPC');
});

test('失败不永久缓存：返回空串且 5 秒窗口内不再发起', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => ({AIBackingWorkspace: async () => { calls++; throw new Error('ipc down'); }})});
    const session = {id: 's2', noWorkspace: true};
    assert.equal(mod.sessionBackingWorkspace(session), '');
    await tick();
    assert.equal(mod.sessionBackingWorkspace(session), '', '重试窗口内不发 IPC');
    assert.equal(mod.sessionBackingWorkspace(session), '');
    assert.equal(calls, 1, '失败后进入 5 秒冷却，不刷 IPC');
});

test('空根结果按失败处理（进冷却，不缓存空串）', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => ({AIBackingWorkspace: async () => { calls++; return ''; }})});
    const session = {id: 's3', noWorkspace: true};
    assert.equal(mod.sessionBackingWorkspace(session), '');
    await tick();
    assert.equal(mod.sessionBackingWorkspace(session), '');
    assert.equal(calls, 1);
});

test('无 backend / 无 AIBackingWorkspace 方法：安全返回空串', () => {
    const mod = createAIBackingWorkspace({backend: () => null});
    assert.equal(mod.sessionBackingWorkspace({id: 's4', noWorkspace: true}), '');
});
