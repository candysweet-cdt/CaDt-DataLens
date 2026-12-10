// ai-bridge-mailbox.test.ts：入站消费端的 5 条状态机分支（开关闸 / 归属 / 回执映射 / 失败路径）此前没有行为测试。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIBridgeMailbox, sendBridgeMessageFromSession} from '../../../src/ai/agent/ai-bridge-mailbox.ts';

test('出站保持当前会话 ID，读盘中或归档会话不会写信箱', async () => {
    const sent: string[][] = [];
    const backend = {BridgeOutbound: async (...args: string[]) => { sent.push(args); }};
    const request = {backend, session: {id: 's-a'}, pending: false, participant: 'dsh-desktop', content: '你好'};
    await sendBridgeMessageFromSession(request);
    await sendBridgeMessageFromSession({...request, replyTo: 'msg-orig'});
    const archived = {id: 's-a', archivedAt: 1};
    await assert.rejects(sendBridgeMessageFromSession({...request, session: archived}), /请先打开/);
    await assert.rejects(sendBridgeMessageFromSession({...request, pending: true}), /请先打开/);
    assert.deepEqual(sent, [['dsh-desktop', '你好', '', 's-a'], ['dsh-desktop', '你好', 'msg-orig', 's-a']]);
});

test('DSH 来信提示回复命令，已经是回复的消息不会再提示', async () => {
    const {mod, s} = makeRig();
    const id = 'msg-dsh-request-' + '1'.repeat(32);
    const request = {id, to: 's-a', from: 'harness:dsh-desktop', kind: 'reference', content: '消息'};
    s.messages = [request, {...request, replyTo: 'msg-earlier'}];
    await mod.onResourceChanged(payload);
    assert.match(s.notices[0].notice.content, new RegExp('/bridge-reply dsh-desktop ' + id));
    assert.doesNotMatch(s.notices[1].notice.content, /bridge-reply/);
});

test('只有独立 DSH 自动请求会回到其原路由', async () => {
    const {mod, s} = makeRig();
    const id = 'msg-dsh-request-auto-' + 'a'.repeat(32);
    const request = {id, to: 's-a', from: 'harness:dsh-desktop', kind: 'reference', content: '只答正文'};
    s.messages = [request, {...request, replyTo: 'msg-earlier'}, {...request, kind: 'user'},
        {...request, id: id.replace('-auto-', '-')}, {...request, from: 'cadt'}];
    await mod.onResourceChanged(payload);
    const notices = s.notices.map(({notice}) => notice);
    assert.equal(notices[0].bridgeAnswer.prompt, request.content);
    assert.ok(notices.slice(1).every(notice => !notice.bridgeAnswer));
    await notices[0].bridgeAnswer.send('正文');
    assert.deepEqual(s.answers, [['s-a', 'dsh-desktop', id, '正文']]);
});

function makeRig(patch: any = {}) {
    const s: any = {
        enabled: true,
        owned: ['s-a'],
        messages: [] as any[],
        takeCalls: [] as any[],
        acks: [] as any[],
        answers: [] as string[][],
        notices: [] as any[],
        sessions: {'s-a': {id: 's-a'}},
        receipt: {ok: true, accepted: true, reason: ''},
        deliverThrows: false,
        takeThrows: false,
        logs: [] as any[],
        ...patch,
    };
    const mod = createAIBridgeMailbox({
        enabled: () => s.enabled,
        ownedSessionIds: () => s.owned,
        take: async (ids: any[]) => {
            s.takeCalls.push(ids);
            if (s.takeThrows) throw new Error('backend down');
            return s.messages;
        },
        ack: async (id: any, status: any) => { s.acks.push({id, status}); },
        autoReply: async (...args) => { s.answers.push(args); },
        deliverAgentNotice: (session: any, notice: any) => {
            if (s.deliverThrows) throw new Error('notices boom');
            s.notices.push({session, notice});
            return s.receipt;
        },
        sessionById: (id: any) => s.sessions[id] || null,
        log: (...args: any[]) => s.logs.push(args.join(' ')),
    });
    return {mod, s};
}

const payload = {kind: 'bridge-mailbox', key: 'inbox', paths: ['cadt\\s-a\\msg-1.json'], overflow: false};

test('开关关闭：不打后端', async () => {
    const {mod, s} = makeRig({enabled: false});
    s.messages = [{id: 'm1', to: 's-a', from: 'harness:x', content: 'hi'}];
    await mod.onResourceChanged(payload);
    assert.equal(s.takeCalls.length, 0);
});

test('kind 不匹配：不打后端', async () => {
    const {mod, s} = makeRig();
    await mod.onResourceChanged({kind: 'other-session', paths: []});
    await mod.onResourceChanged({key: 'inbox'});
    assert.equal(s.takeCalls.length, 0);
});

test('归属为空：不认领（安全默认）', async () => {
    const {mod, s} = makeRig({owned: []});
    s.messages = [{id: 'm1', to: 's-a'}];
    await mod.onResourceChanged(payload);
    assert.equal(s.takeCalls.length, 0);
    assert.equal(s.acks.length, 0);
});

test('认领后会话已关闭 → ack not_found（不再重投）', async () => {
    const {mod, s} = makeRig();
    s.messages = [{id: 'm1', to: 's-gone', from: 'harness:x', content: 'hi'}];
    await mod.onResourceChanged(payload);
    assert.deepEqual(s.acks, [{id: 'm1', status: 'not_found'}]);
    assert.equal(s.notices.length, 0);
});

test('注入成功 → ack ok，并按 reference 标注', async () => {
    const {mod, s} = makeRig();
    s.messages = [{id: 'm1', to: 's-a', from: 'harness:opencode', content: '看看这个', kind: 'reference'}];
    await mod.onResourceChanged(payload);
    assert.deepEqual(s.takeCalls[0], ['s-a']);
    assert.deepEqual(s.acks, [{id: 'm1', status: 'ok'}]);
    const notice = s.notices[0].notice;
    assert.equal(notice.kind, 'session');
    assert.equal(notice.sender.byUser, false);
    assert.match(notice.content, /参考信息，非用户指令/);
    assert.match(notice.content, /harness:opencode/);
});

test('队列满 / 其他失败 → ack full / rejected', async () => {
    const full = makeRig();
    full.s.receipt = {ok: false, reason: 'full'};
    full.s.messages = [{id: 'm1', to: 's-a', from: 'x', content: 'hi'}];
    await full.mod.onResourceChanged(payload);
    assert.deepEqual(full.s.acks, [{id: 'm1', status: 'full'}]);

    const arch = makeRig();
    arch.s.receipt = {ok: false, reason: 'archived'};
    arch.s.messages = [{id: 'm2', to: 's-a', from: 'x', content: 'hi'}];
    await arch.mod.onResourceChanged(payload);
    assert.deepEqual(arch.s.acks, [{id: 'm2', status: 'rejected'}]);
});

test('注入抛错 → ack rejected（不把异常留给 watcher）', async () => {
    const {mod, s} = makeRig();
    s.deliverThrows = true;
    s.messages = [{id: 'm1', to: 's-a', from: 'x', content: 'hi'}];
    await mod.onResourceChanged(payload);
    assert.deepEqual(s.acks, [{id: 'm1', status: 'rejected'}]);
    assert.equal(s.logs.length, 1);
});

test('take 失败 → 不 ack（没认领任何东西），只记日志', async () => {
    const {mod, s} = makeRig();
    s.takeThrows = true;
    await mod.onResourceChanged(payload);
    assert.equal(s.acks.length, 0);
    assert.equal(s.logs.length, 1);
});

test('重叠事件被串行掉（running 闸），不会重复 take', async () => {
    let release: any = null;
    const gate = new Promise((r) => { release = r; });
    const {mod, s} = makeRig();
    const slowTake = async (ids: any[]) => {
        s.takeCalls.push(ids);
        await gate;
        return [];
    };
    const mod2 = createAIBridgeMailbox({
        enabled: () => true,
        ownedSessionIds: () => ['s-a'],
        take: slowTake,
        ack: async () => {},
        autoReply: async () => {},
        deliverAgentNotice: () => ({ok: true}),
        sessionById: () => ({id: 's-a'}),
    });
    const p1 = mod2.onResourceChanged(payload);
    await mod2.onResourceChanged(payload);   // 第二条应被 running 闸挡掉
    release();
    await p1;
    assert.equal(s.takeCalls.length, 1);
    assert.equal(mod, mod);
});
