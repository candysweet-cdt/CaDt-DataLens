import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createBridgeClient, landNoReplace} from './bridge-client.mjs';
import {replyFromDshTurn, transferDshMessage} from './dsh-desktop-mcp-adapter.mjs';
import {apply as registerCadtCommand} from './dsh-cadt-mailbox.mjs';
import {readDshRoute} from './dsh-desktop-routes.mjs';

const prompt = '[CaDt bridge msg-case]\n测试';
const events = [
    {seq: 21, type: 'assistant/message', text: '上一轮输出'},
    {seq: 22, type: 'step/start'},
    {seq: 23, type: 'user/message', text: prompt},
    {seq: 24, type: 'assistant/message', text: '对应回复', turn: 2},
    {seq: 25, type: 'turn/end'},
    {seq: 26, type: 'assistant/message', text: '之后的无关回复'},
];

test('只回传匹配输入所在轮次的助手文本', () => {
    assert.deepEqual(replyFromDshTurn(events, prompt), {text: '对应回复', inputSeq: 23, replySeq: 24, turn: 2});
    assert.equal(replyFromDshTurn(events.slice(0, 4), prompt), null);
    assert.equal(replyFromDshTurn(events, prompt + ' 其他正文'), null);
    assert.throws(() => replyFromDshTurn([
        ...events.slice(0, 3), {seq: 23.5, type: 'user/message', text: 'GUI 同时插话'}, ...events.slice(3),
    ], prompt), /其他输入/);
});

test('发送响应丢失后按持久记录恢复，将同一份回复交给原 CaDt 会话', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cadt-dsh-desktop-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const participant = 'dsh-desktop';
    const box = createBridgeClient({root, participant});
    const message = {v: 1, id: 'msg-case', from: 'cadt', to: participant, kind: 'reference', fromSession: 'session-origin', content: '测试'};
    landNoReplace(join(box.box, 'inbox', participant), message.id + '.json', JSON.stringify(message));
    const checkpointDir = join(box.box, '.dsh-desktop', participant);
    const ctx = {box, sessionId: 'session-dsh', checkpointDir, timeoutMs: 1000, stopping: () => false};
    let sends = 0;
    const call = async (name, args) => {
        if (name === 'dsh_get_session') return {sessionId: ctx.sessionId, live: true, state: {running: true, cursor: 20}, interactionMode: 'ui'};
        if (name === 'dsh_send_message') {
            sends++;
            assert.equal(args.text, prompt);
            throw new Error('响应丢失');
        }
        assert.equal(name, 'dsh_read_events');
        return {events, hasMore: false};
    };
    const [item] = box.pendingOutbound();
    await assert.rejects(transferDshMessage(ctx, call, item), /响应丢失/);
    const restarted = createBridgeClient({root, participant});
    restarted.waitAck = async id => {
        const dir = join(box.box, 'inbox', 'cadt', message.fromSession);
        assert.deepEqual(await readdir(dir), [id + '.json']);
        const incoming = JSON.parse(await readFile(join(dir, id + '.json'), 'utf8'));
        assert.equal(incoming.to, message.fromSession);
        assert.equal(incoming.replyTo, message.id);
        assert.equal(incoming.kind, 'reference');
        assert.equal(incoming.content, '对应回复');
        await mkdir(join(box.box, 'outbox'), {recursive: true});
        await writeFile(join(box.box, 'outbox', id + '.ack'), '{"status":"ok"}', {flag: 'wx'});
        return 'ok';
    };
    assert.equal(await transferDshMessage({...ctx, box: restarted}, call, item), 'ok');
    assert.equal(sends, 1);
    assert.equal(box.readAck(message.id), 'ok');
    assert.deepEqual(box.pendingOutbound(), []);
});

test('DSH 发起的请求按原会话返回，错会话的回信被拒且不自动往返', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cadt-dsh-origin-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const participant = 'dsh-desktop';
    const box = createBridgeClient({root, participant});
    const commands = new Map();
    registerCadtCommand({effect: fn => fn(), commands: {register: definition => { commands.set(definition.name, definition); }}}, {root});
    assert.ok(commands.has('cadt-send'));
    const command = commands.get('cadt-ask');
    const receipt = command.handler({agent: {id: 'dsh-origin'}, rawInput: ' cadt-target 测试请求', signal: new AbortController().signal});
    assert.equal(receipt.kind, 'success');
    const dir = join(box.box, 'inbox', 'cadt', 'cadt-target');
    const [filename] = await readdir(dir);
    const request = JSON.parse(await readFile(join(dir, filename), 'utf8'));
    assert.match(request.id, /^msg-dsh-request-auto-[0-9a-f]{32}$/);
    assert.deepEqual(readDshRoute(box, request.id), {dshSession: 'dsh-origin', cadtSession: 'cadt-target'});
    assert.equal(request.kind, 'reference');
    assert.equal(request.content, '测试请求');
    await mkdir(join(box.box, 'outbox'), {recursive: true});
    await writeFile(join(box.box, 'outbox', request.id + '.ack'), '{"status":"ok"}', {flag: 'wx'});
    const ctx = {box, sessionId: 'dsh-other', checkpointDir: join(box.box, 'checkpoints'), timeoutMs: 1500, stopping: () => false};
    const reply = {v: 1, id: 'msg-reply', from: 'cadt', to: participant, kind: 'reference', fromSession: 'cadt-target', replyTo: request.id, content: '回复'};
    const push = message => {
        landNoReplace(join(box.box, 'inbox', participant), message.id + '.json', JSON.stringify(message));
        return box.pendingOutbound().find(item => item.id === message.id);
    };
    const wrong = push({...reply, id: 'msg-wrong', fromSession: 'cadt-other'});
    assert.equal(await transferDshMessage(ctx, () => assert.fail('错信不调用 DSH'), wrong), 'rejected');
    let prompt;
    const call = async (method, args) => {
        assert.equal(args.sessionId, 'dsh-origin');
        if (method === 'dsh_get_session') return {sessionId: args.sessionId, live: true, state: {running: false, cursor: 4}, interactionMode: 'ui'};
        if (method === 'dsh_send_message') {
            prompt = args.text;
            assert.ok(prompt.includes(reply.replyTo));
            return {sessionId: args.sessionId, accepted: true};
        }
        assert.equal(method, 'dsh_read_events');
        return {hasMore: false, events: [{seq: 5, type: 'user/message', text: prompt}]};
    };
    assert.equal(await transferDshMessage(ctx, call, push(reply)), 'ok');
    assert.equal(box.readAck(reply.id), 'ok');
    assert.deepEqual(await readdir(dir), [filename]);
});
