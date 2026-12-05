// permission-lifecycle：审批生命周期钩子的注入槽（S0-6 迁出到审批域）。
// 钉两条：未注入时必须 no-op（mock / 旧宿主不能因此抛）；注入后按 (tool, session) 原样透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setPermissionLifecycleHook, notifyPermissionLifecycle} from '../../../src/ai/approval/index.ts';

test('未注入即 no-op：不抛、返回可 await 的 Promise', async () => {
    setPermissionLifecycleHook(null);
    const ret = notifyPermissionLifecycle('run_command', {id: 's1'});
    assert.equal(typeof ret.then, 'function', '调用方要 await 它，必须返回 Promise');
    assert.equal(await ret, undefined);
});

test('注入后原样透传 (tool, session)，并返回钩子的 Promise', async () => {
    const seen = [];
    setPermissionLifecycleHook((tool, session) => {
        seen.push([tool, session]);
        return Promise.resolve('blocked-done');
    });
    assert.equal(await notifyPermissionLifecycle('write_file', {id: 's2'}), 'blocked-done');
    assert.deepEqual(seen, [['write_file', {id: 's2'}]]);
    // 空串表示归属未知：仍要调用（钩子侧按「无匹配」跳过是既有约定）
    await notifyPermissionLifecycle('', null);
    assert.deepEqual(seen[1], ['', null]);
});

test('再次注入非函数会回落 no-op（旧宿主 / 卸载场景）', async () => {
    const seen = [];
    setPermissionLifecycleHook(() => {
        seen.push('called');
        return Promise.resolve();
    });
    await notifyPermissionLifecycle('x', null);
    assert.deepEqual(seen, ['called']);
    setPermissionLifecycleHook(undefined);
    await notifyPermissionLifecycle('y', null);
    assert.deepEqual(seen, ['called'], '卸载后不该再被调用');
});
