#!/usr/bin/env node
// bridge-client.mjs：跨 harness 消息桥接的**契约侧共用小库**（适配器专用，不进 exe / 不进前端构建）。
//
// 分工（方案 §7.3）：入站只写不认领（认领与删除只属于应用侧）；出站是单消费者，
// 适配器读完即可删并写回执。所有落地都用「同目录临时文件 + link」——rename 会覆盖同 id，
// 那样 duplicate 语义就没了（P0-④ 实测）。
//
// 用法（Node ≥18，零依赖）：
//   import {createBridgeClient} from './bridge-client.mjs';
//   const box = createBridgeClient({root, participant: 'codex'});
//   const {id} = await box.writeInbound({to: sessionId, content: '捕获到的输出'});
//   const ack = await box.waitAck(id, 5000);            // 'ok' | 'full' | 'expired' | ...
//   const stop = box.pollOutbound(async (msg) => {      // 我们 → 对方
//       await injectToNativeChannel(msg.content);      // 失败就 throw，不 ack，下次重投
//       return 'ok';
//   }, {intervalMs: 300});
import {existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';

const BOX = 'bridge-mailbox';
const MAX_BYTES = 32 * 1024;
const MAX_ID_LEN = 128;
const TOKEN_BAD = /[<>:"/\\|?*\u0000-\u001f]/;

export class BridgeError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code || 'invalid';
    }
}

/** 文件名 token 校验（会话 id / 参与者 / 消息 id 共用）。 */
export function validToken(v) {
    if (typeof v !== 'string' || !v || v.length > MAX_ID_LEN) return false;
    if (v === '.' || v === '..') return false;
    if (TOKEN_BAD.test(v)) return false;
    return !/ |\.$/.test(v);
}

/** link 落地：目标已存在即 duplicate，绝不覆盖。 */
export function landNoReplace(dir, name, body) {
    mkdirSync(dir, {recursive: true});
    const tmp = join(dir, '.tmp-' + randomBytes(8).toString('hex'));
    const target = join(dir, name);
    writeFileSync(tmp, body, {mode: 0o600});
    try {
        linkSync(tmp, target);
    } catch (e) {
        if (e && e.code === 'EEXIST') throw new BridgeError('同 id 的消息已存在：' + name, 'duplicate');
        throw e;
    } finally {
        try { unlinkSync(tmp); } catch { /* 已 link 成功或清理失败都不影响目标 */ }
    }
    return target;
}

function readJSON(path) {
    return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * @param {object} o
 * @param {string} o.root      应用数据目录（%APPDATA%/CandySweet/CaDt-DataLens）或共享根
 * @param {string} o.participant 本适配器的参与者 id（出站目录名，也是卡片上的 from 推荐值）
 */
export function createBridgeClient({root, participant}) {
    if (!root) throw new BridgeError('缺少共享根 root');
    if (!validToken(participant)) throw new BridgeError('participant 不合法：' + participant);

    const box = join(root, BOX);
    const inboxCadt = join(box, 'inbox', 'cadt');
    const outbox = join(box, 'outbox');
    const outboundDir = join(box, 'inbox', participant);
    const from = 'harness:' + participant;
    // 单调 ts：分块投递（长回答切成多条）时，同毫秒的 ts 会让接收侧无法恢复顺序。
    let lastTs = 0;
    const nextTs = () => {
        lastTs = Math.max(Date.now(), lastTs + 1);
        return lastTs;
    };

    /**
     * 写一条入站消息（对方 → 我们的会话）。不认领、不删除、不写 .claims。
     * @returns {{id: string, path: string}}
     */
    function writeInbound({to, content, kind = 'reference', replyTo = '', id = 'msg-' + randomBytes(8).toString('hex')}) {
        if (!validToken(to)) throw new BridgeError('会话 id 不合法：' + to);
        if (kind !== 'reference') throw new BridgeError('契约 v1 只接受 kind=reference（user 会被拒收）');
        if (typeof content !== 'string' || !content) throw new BridgeError('正文为空');
        if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) {
            throw new BridgeError('正文超过 32 KiB（应用会直接拒收）');
        }
        if (replyTo && !validToken(replyTo)) throw new BridgeError('replyTo 不合法');
        if (!validToken(id)) throw new BridgeError('消息 id 不合法');
        const message = {v: 1, id, from, to, ts: nextTs(), kind, content, replyTo};
        const path = landNoReplace(join(inboxCadt, to), id + '.json', JSON.stringify(message, null, 2));
        return {id, path};
    }

    function readAck(id) {
        if (!validToken(id)) throw new BridgeError('消息 id 不合法：' + id);
        const ackPath = join(outbox, id + '.ack');
        if (!existsSync(ackPath)) return null;
        try { return readJSON(ackPath).status || null; } catch { return null; }
    }

    /** 等应用写的回执；超时返回 null。 */
    async function waitAck(id, timeoutMs = 5000) {
        if (!validToken(id)) throw new BridgeError('消息 id 不合法：' + id);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const status = readAck(id);
            if (status) return status;
            await sleep(100);
        }
        return null;
    }

    /** 列出待处理的出站消息（按 ts 升序）。只读，不删除、不改名。 */
    function pendingOutbound() {
        let names = [];
        try { names = readdirSync(outboundDir); } catch { return []; }
        const items = [];
        for (const name of names) {
            if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
            const id = name.slice(0, -5);
            if (!validToken(id)) continue;
            try {
                items.push({id, path: join(outboundDir, name), message: readJSON(join(outboundDir, name))});
            } catch { /* 半条 JSON 不处理（我方是 link 落地，正常不会出现） */ }
        }
        items.sort((a, b) => Number(a.message.ts || 0) - Number(b.message.ts || 0));
        return items;
    }

    /**
     * 写回执并删除出站消息文件。出站是单消费者，删除由适配器负责（§5.3）。
     * status ∈ {ok, rejected, unsupported}。
     */
    function ackOutbound(id, status = 'ok') {
        if (!validToken(id)) throw new BridgeError('消息 id 不合法：' + id);
        const ackPath = join(outbox, id + '.ack');
        try {
            landNoReplace(outbox, id + '.ack', JSON.stringify({id, status, ts: Date.now()}, null, 2));
        } catch (e) {
            if (!(e instanceof BridgeError && e.code === 'duplicate')) throw e; // 回执已存在：幂等
        }
        try {
            rmSync(join(outboundDir, id + '.json'));
        } catch (e) {
            // 删不掉（被占用 / 只读 / 删除守卫）不能让回执白写：文件还在，下一轮会被当成新消息
            // 再投一次，重复消耗模型调用。这里必须留痕，调用方应按 `已 ack` 幂等跳过（dsh 适配器有 handled 集）。
            if (!e || e.code !== 'ENOENT') {
                console.warn('[bridge-client] 出站消息已回执但删除失败（同 id 会被重复看到）：' + id +
                    ' — ' + (e && e.message ? e.message : e));
            }
        }
        return status;
    }

    /**
     * 轮询出站目录并回调处理。回调返回状态（默认 ok）；抛错则不 ack、不删，下一轮重投。
     * @returns {() => void} 停止函数
     */
    function pollOutbound(handle, {intervalMs = 300} = {}) {
        let stopped = false;
        let running = false;
        const tick = async () => {
            if (stopped || running) return;
            running = true;
            try {
                for (const item of pendingOutbound()) {
                    if (stopped) break;
                    try {
                        const status = await handle(item.message, item);
                        ackOutbound(item.id, status || 'ok');
                    } catch (e) {
                        // 注入失败：不 ack、不删，下轮重试（至少一次）
                        console.warn('[bridge-client] 出站注入失败，保留待重投：' + (e && e.message ? e.message : e));
                    }
                }
            } finally {
                running = false;
            }
        };
        const timer = setInterval(() => { void tick(); }, intervalMs);
        void tick();
        return () => { stopped = true; clearInterval(timer); };
    }

    return {box, participant, writeInbound, readAck, waitAck, pendingOutbound, ackOutbound, pollOutbound};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
