// agent-write-grant 单测：full 档父会话下 host.editor / host.workspace-write 直接放行（不弹派单审批卡，
// 边界检查照跑）；非 full 档仍弹卡；宿主非 once 预设保持免审。
import test from 'node:test';
import assert from 'node:assert/strict';
import {requestAgentWriteGrant} from '../../../src/ai/agent/agent-write-grant.ts';

const WS = 'D:/ws';

function entryOf(id: string, mode = 'workspace-write', roots = [WS]) {
    return {owner: 'host', preset: {id, name: id, fs: {mode, writableRoots: roots}, tools: ['write_file', 'edit_file']}};
}

function portsOf(options: any = {}) {
    const calls = {approve: 0, check: [] as string[][]};
    const answer = options.answer ?? {approved: true};
    return {
        calls,
        ports: {
            approve: 'approve' in options ? options.approve : async () => { calls.approve += 1; return answer; },
            check: async (roots: string, path: string) => {
                calls.check.push([roots, path]);
                if (options.checkFails) throw new Error('越界');
                return 'ok';
            },
        },
    };
}

for (const id of ['host.editor', 'host.workspace-write']) {
    test(id + '：full 档父会话直接放行，不弹审批卡，边界检查照跑', async () => {
        const {calls, ports} = portsOf();
        const ok = await requestAgentWriteGrant({workspace: WS, scope: 'full'}, {}, entryOf(id), ports);
        assert.equal(ok, true);
        assert.equal(calls.approve, 0, 'full 档不弹卡');
        assert.equal(calls.check.length, 1, '边界检查照跑');
        assert.equal(calls.check[0][1], WS);
    });

    test(id + '：auto 档父会话仍弹一次派单审批卡', async () => {
        const {calls, ports} = portsOf();
        const ok = await requestAgentWriteGrant({workspace: WS, scope: 'auto'}, {}, entryOf(id), ports);
        assert.equal(ok, true);
        assert.equal(calls.approve, 1);
    });

    test(id + '：full 档但边界检查失败仍拒绝（fail-closed）', async () => {
        const {calls, ports} = portsOf({checkFails: true});
        await assert.rejects(
            () => requestAgentWriteGrant({workspace: WS, scope: 'full'}, {}, entryOf(id), ports),
            /授权范围检查失败/,
        );
        assert.equal(calls.approve, 0, '检查失败不进审批');
    });
}

test('full 档 + 无审批通道：host.editor 仍直接放行', async () => {
    const {ports} = portsOf({approve: null});
    assert.equal(await requestAgentWriteGrant({workspace: WS, scope: 'full'}, {}, entryOf('host.editor'), ports), true);
});

test('未识别的 scope 不放大权限：仍弹卡，拒绝即拒绝', async () => {
    const read = portsOf({answer: {approved: false}});
    assert.equal(await requestAgentWriteGrant({workspace: WS, scope: 'read'}, {}, entryOf('host.editor'), read.ports), false);
    assert.equal(read.calls.approve, 1);
    const unknown = portsOf({answer: {approved: false}});
    assert.equal(await requestAgentWriteGrant({workspace: WS, scope: 'admin'}, {}, entryOf('host.editor'), unknown.ports), false);
    assert.equal(unknown.calls.approve, 1);
});

test('host.full-write 等非 once 宿主预设保持免审', async () => {
    const {calls, ports} = portsOf();
    const ok = await requestAgentWriteGrant({workspace: WS, scope: 'read'}, {}, entryOf('host.full-write', 'danger-full-access'), ports);
    assert.equal(ok, true);
    assert.equal(calls.approve, 0);
    assert.equal(calls.check.length, 0, '非 once 预设不跑边界检查');
});
