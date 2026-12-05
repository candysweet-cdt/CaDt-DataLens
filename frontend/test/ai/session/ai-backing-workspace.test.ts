// ai-backing-workspace.test.ts —— 会话沙盒根缓存（phase5 C3 自 ai-panel.ts 拆出）：
// 成功值缓存、inflight 防重、失败 5 秒重试、失败不永久缓存。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIBackingWorkspace} from '../../../src/ai/session/ai-backing-workspace.ts';

const tick = () => new Promise((r) => setTimeout(r, 0));

// 假 backend：本模块只碰 AIBackingWorkspace 一个方法，不必（也不可能）实现 Backend 的 460 个成员
const fakeBackend = (impl: any): any => ({AIBackingWorkspace: impl});

test('绑定工作区的会话直接返回空串，不发起 IPC', () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => fakeBackend(async () => { calls++; return 'D:/sb'; })});
    assert.equal(mod.sessionBackingWorkspace({id: 's1', noWorkspace: false}), '');
    assert.equal(mod.sessionBackingWorkspace(null), '');
    assert.equal(calls, 0);
});

test('首次异步取根，成功后走缓存（同步返回）', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => fakeBackend(async () => { calls++; return 'D:/sb/x/'; })});
    const session = {id: 's1', noWorkspace: true};
    assert.equal(mod.sessionBackingWorkspace(session), '', '首次 IPC 未落地，同步返回空');
    await tick();
    assert.equal(mod.sessionBackingWorkspace(session), 'D:/sb/x', '缓存命中且去尾斜杠');
    assert.equal(mod.sessionBackingWorkspace(session), 'D:/sb/x');
    assert.equal(calls, 1, '成功值只查一次 IPC');
});

test('失败不永久缓存：返回空串且 5 秒窗口内不再发起', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => fakeBackend(async () => { calls++; throw new Error('ipc down'); })});
    const session = {id: 's2', noWorkspace: true};
    assert.equal(mod.sessionBackingWorkspace(session), '');
    await tick();
    assert.equal(mod.sessionBackingWorkspace(session), '', '重试窗口内不发 IPC');
    assert.equal(mod.sessionBackingWorkspace(session), '');
    assert.equal(calls, 1, '失败后进入 5 秒冷却，不刷 IPC');
});

test('空根结果按失败处理（进冷却，不缓存空串）', async () => {
    let calls = 0;
    const mod = createAIBackingWorkspace({backend: () => fakeBackend(async () => { calls++; return ''; })});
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

test('失败冷却 5 秒后自愈：重新发起 IPC 并成功缓存', async () => {
    // 这是本模块的核心承诺（失败不永久缓存）；用可控 Date.now 推进过冷却窗口，
    // 避免真实等待 5 秒。模块每次调用都读全局 Date.now，故 mock 生效。
    const realNow = Date.now;
    let now = 1000;
    Date.now = () => now;
    try {
        let calls = 0;
        const mod = createAIBackingWorkspace({
            backend: () => fakeBackend(async () => {
                calls++;
                if (calls === 1) throw new Error('ipc down');
                return 'D:/sb/ok/';
            }),
        });
        const session = {id: 's5', noWorkspace: true};
        assert.equal(mod.sessionBackingWorkspace(session), '');
        await tick();
        assert.equal(calls, 1, '首次失败');
        assert.equal(mod.sessionBackingWorkspace(session), '', '冷却窗口内不重试');
        assert.equal(calls, 1);

        now += 5001; // 越过 5 秒冷却窗口
        assert.equal(mod.sessionBackingWorkspace(session), '', '重试发起，异步未落地同步返回空');
        await tick();
        assert.equal(calls, 2, '冷却后重新发起 IPC');
        assert.equal(mod.sessionBackingWorkspace(session), 'D:/sb/ok', '成功后去尾斜杠并缓存');
        assert.equal(calls, 2, '成功值走缓存，不再发起');
    } finally {
        Date.now = realNow;
    }
});
