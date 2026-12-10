#!/usr/bin/env node
// dsh-desktop-mcp-adapter.mjs：把 CaDt 出站文件投进指定的 DSH Desktop 会话。
// 从该会话的历史匹配对应回复，经原文件信箱回投并等待 CaDt 回执。
import {createHash} from 'node:crypto';
import {readFileSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {createBridgeClient, landNoReplace, validToken} from './bridge-client.mjs';
import {connectDshDesktop} from './dsh-desktop-mcp.mjs';
import {defaultCadtRoot, DSH_DESKTOP_PARTICIPANT, readDshRoute, validDshParticipant} from './dsh-desktop-routes.mjs';

class Rejected extends Error {}

export function replyFromDshTurn(events, prompt) {
    const input = events.findIndex(event => event.type === 'user/message' && event.text === prompt);
    if (input < 0) return null;
    const step = events.findLastIndex((event, index) => index < input && event.type === 'step/start');
    const end = events.findIndex((event, index) => index > input && event.type === 'turn/end');
    if (end < 0) return null;
    if (step < 0 || events.slice(step, end).some((event, index) => event.type === 'user/message' && step + index !== input)
        || events.slice(input, end).some(event => event.type === 'turn/start')) {
        throw new Rejected('本轮包含其他输入，无法确认 DSH 的对应回复。');
    }
    const reply = events.slice(input + 1, end).findLast(event => event.type === 'assistant/message' && event.text?.trim());
    if (!reply) throw new Rejected('DSH 本轮已结束，未生成文本回复。');
    return {text: reply.text, inputSeq: events[input].seq, replySeq: reply.seq, turn: reply.turn};
}

async function eventsAfter(call, sessionId, afterSeq) {
    let beforeSeq;
    const events = new Map();
    for (let page = 0; page < 24; page++) {
        const result = await call('dsh_read_events', {sessionId, beforeSeq, maxMessages: 80});
        for (const event of result.events) if (event.seq > afterSeq) events.set(event.seq, event);
        const oldest = result.events[0]?.seq;
        if (oldest === undefined || oldest <= afterSeq || !result.hasMore) {
            return [...events.values()].sort((a, b) => a.seq - b.seq);
        }
        if (beforeSeq !== undefined && oldest >= beforeSeq) break;
        beforeSeq = oldest;
    }
    throw new Rejected('DSH 历史翻页无法覆盖本次投递，已暂停回投。');
}

function chunks(text) {
    const result = [];
    let part = '';
    let bytes = 0;
    for (const char of text) {
        const width = Buffer.byteLength(char);
        if (bytes + width > 32 * 1024) {
            result.push(part);
            part = '';
            bytes = 0;
        }
        part += char;
        bytes += width;
    }
    if (part) result.push(part);
    return result;
}

async function returnReply(box, message, reply) {
    const parts = chunks(reply.text);
    for (const [index, content] of parts.entries()) {
        const key = createHash('sha256').update(JSON.stringify([box.participant, message.id, index])).digest('hex');
        const id = 'msg-dsh-' + key.slice(0, 32);
        let ack = box.readAck(id);
        if (!ack) {
            try {
                box.writeInbound({id, to: message.fromSession, content, replyTo: message.id});
            } catch (error) {
                if (error.code !== 'duplicate') throw error;
            }
            ack = await box.waitAck(id, 5000);
        }
        if (!ack) throw new Error(`CaDt 尚未回执 ${id}，稍后检查同一消息。`);
        if (ack !== 'ok') throw new Rejected(`CaDt 回执 ${id}: ${ack}`);
        console.error(`[dsh-desktop] caDt=${message.fromSession} replyTo=${message.id} inbound=${id} ack=ok`);
    }
}

function loadCheckpoint(path) {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function beginDelivery(ctx, call, message, prompt) {
    const {sessionId, checkpointDir} = ctx;
    const target = await call('dsh_get_session', {sessionId});
    if (target.sessionId !== sessionId || target.live !== true || !Number.isSafeInteger(target.state?.cursor)) {
        throw new Error('请先在 DSH Desktop 打开指定会话。');
    }
    if (!['ui', 'auto'].includes(target.interactionMode)) throw new Error('请把目标 DSH 会话的审批交给界面（ui 或 auto）。');
    const checkpoint = {sessionId, afterSeq: target.state.cursor, startedAt: Date.now()};
    try {
        landNoReplace(checkpointDir, message.id + '.json', JSON.stringify(checkpoint));
    } catch (error) {
        if (error.code !== 'duplicate') throw error;
        return loadCheckpoint(join(checkpointDir, message.id + '.json'));
    }
    // 先记账再发。请求超时或进程退出后只查历史，不再次发送该消息。
    console.error(`[dsh-desktop] send id=${message.id} dsh=${sessionId} live=true running=${target.state.running === true} cursor=${checkpoint.afterSeq}`);
    const response = await call('dsh_send_message', {sessionId, mode: 'steer', text: prompt, wait: false});
    if (response.sessionId !== sessionId || response.accepted !== true) throw new Error('DSH 未确认接收，稍后核对会话历史。');
    console.error(`[dsh-desktop] accepted id=${message.id} dsh=${sessionId}`);
    return checkpoint;
}

export async function transferDshMessage(ctx, call, item) {
    const {box, checkpointDir, timeoutMs, stopping} = ctx;
    const {message, id} = item;
    const checkpointPath = join(checkpointDir, id + '.json');
    try {
        const existing = box.readAck(id);
        if (existing) {
            box.ackOutbound(id, existing);
            return existing;
        }
        if (message.v !== 1 || message.id !== id || message.to !== box.participant || message.from !== 'cadt'
            || message.kind !== 'reference' || !validToken(message.fromSession) || typeof message.content !== 'string'
            || !message.content.trim() || Buffer.byteLength(message.content, 'utf8') > 32 * 1024) {
            throw new Rejected('出站信封无效或缺少来源会话。');
        }
        let sessionId = ctx.sessionId;
        if (message.replyTo) {
            const route = readDshRoute(box, message.replyTo);
            if (!route || route.cadtSession !== message.fromSession) throw new Rejected('找不到与此 CaDt 会话匹配的 DSH 原消息。');
            const accepted = box.readAck(message.replyTo);
            if (!accepted) throw new Error('原 DSH 消息尚未收到 CaDt 回执。');
            if (accepted !== 'ok') throw new Rejected('原 DSH 消息未被 CaDt 接收。');
            sessionId = route.dshSession;
        }
        if (!sessionId) throw new Error('主动投递到 DSH 需要指定 --session。');
        const label = message.replyTo ? `CaDt reply ${id} → ${message.replyTo}` : `CaDt bridge ${id}`;
        const prompt = `[${label}]\n${message.content}`;
        const checkpoint = loadCheckpoint(checkpointPath) ?? await beginDelivery({...ctx, sessionId}, call, message, prompt);
        if (!checkpoint || checkpoint.sessionId !== sessionId || !Number.isSafeInteger(checkpoint.afterSeq)
            || !Number.isSafeInteger(checkpoint.startedAt)) throw new Error('投递记录与当前 DSH 会话不匹配。');
        while (!stopping()) {
            const events = await eventsAfter(call, sessionId, checkpoint.afterSeq);
            if (message.replyTo) {
                const delivered = events.find(event => event.type === 'user/message' && event.text === prompt);
                if (delivered) {
                    console.error(`[dsh-desktop] returned id=${id} replyTo=${message.replyTo} dsh=${sessionId} inputSeq=${delivered.seq}`);
                    box.ackOutbound(id, 'ok');
                    return 'ok';
                }
            }
            const reply = message.replyTo ? null : replyFromDshTurn(events, prompt);
            if (reply) {
                console.error(`[dsh-desktop] reply id=${id} dsh=${sessionId} inputSeq=${reply.inputSeq} replySeq=${reply.replySeq} turn=${reply.turn ?? '?'}`);
                await returnReply(box, message, reply);
                box.ackOutbound(id, 'ok');
                return 'ok';
            }
            if (Date.now() >= checkpoint.startedAt + timeoutMs) throw new Rejected('等不到可确认的 DSH 会话事件。');
            await sleep(650);
        }
    } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        console.warn(`[dsh-desktop] rejected id=${id}: ${error.message}`);
        box.ackOutbound(id, 'rejected');
        return 'rejected';
    } finally {
        if (box.readAck(id)) rmSync(checkpointPath, {force: true});
    }
}

async function main() {
    const {values} = parseArgs({options: {
        probe: {type: 'boolean'}, attach: {type: 'boolean'}, once: {type: 'boolean'}, help: {type: 'boolean'},
        root: {type: 'string'}, discovery: {type: 'string'}, participant: {type: 'string'}, session: {type: 'string'}, timeout: {type: 'string'},
    }});
    if (values.help || !(values.probe || values.attach || values.once)) {
        console.log('node dsh-desktop-mcp-adapter.mjs --probe | --attach/--once [--session <session-id>] [--participant dsh-desktop] [--root <CaDt 数据目录>] [--discovery <mcp-bridge.json>] [--timeout 300]');
        return;
    }
    if (Number(Boolean(values.probe)) + Number(Boolean(values.attach)) + Number(Boolean(values.once)) !== 1) {
        throw new Error('请选择 --probe、--attach 或 --once 中的一项。');
    }
    const discovery = values.discovery || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'mcp-bridge.json');
    const connect = () => connectDshDesktop(discovery);
    if (values.probe) {
        const call = await connect();
        const listing = await call('dsh_list_sessions', {limit: 30, includeProjections: true});
        console.log(JSON.stringify(listing, null, 2));
        return;
    }
    const sessionId = values.session;
    if (sessionId !== undefined && !validToken(sessionId)) throw new Error('DSH 会话 ID 无效。');
    const participant = values.participant ?? DSH_DESKTOP_PARTICIPANT;
    if (!validDshParticipant(participant)) throw new Error('参与者 ID 无效。');
    const timeoutMs = Number(values.timeout ?? 300) * 1000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) throw new Error('--timeout 需要正整数秒数。');
    const root = values.root || defaultCadtRoot();
    const box = createBridgeClient({root, participant});
    const checkpointDir = join(box.box, '.dsh-desktop', participant);
    let stopped = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; });
    const ctx = {box, sessionId, checkpointDir, timeoutMs, stopping: () => stopped};
    let call = await connect();
    console.log(`[dsh-desktop] ready participant=${participant} dsh=${sessionId || 'reply-only'}`);
    do {
        for (const item of box.pendingOutbound()) {
            if (stopped) break;
            try {
                call ??= await connect();
                const status = await transferDshMessage(ctx, call, item);
                if (values.once && status !== 'ok') process.exitCode = 1;
            } catch (error) {
                call = null;
                console.warn(`[dsh-desktop] pending id=${item.id}: ${error.message}`);
                if (values.once) process.exitCode = 1;
            }
        }
        if (values.attach && !stopped) await sleep(850);
    } while (values.attach && !stopped);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
