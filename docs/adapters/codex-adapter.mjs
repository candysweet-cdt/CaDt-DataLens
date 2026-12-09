#!/usr/bin/env node
// codex-adapter.mjs：Codex 适配器（方案 §7.2 / §2.2 的本机实测口径）。
//
// 本机状态（2026-12-09 探测）：`codex-cli 0.174.0-alpha.17` 可执行，`app-server` 子命令齐全，
// 但 `app-server-control.sock` 无人监听（daemon 未起），所以**附着运行中 thread 这一步没验证过**。
// 因此本文件分三段，默认只做第一段：
//   1. `--probe`（默认）：查 CLI 版本、socket 是否存在、控制面是否可附着 —— 只读，不启动任何服务；
//   2. `--frames`：打印将要发送的 JSON-RPC 帧（不连），用于人工核对方法名/字段；
//   3. `--attach`：真正经 `codex app-server proxy` 说话 —— **需要 `--i-know-it-is-experimental`**，
//      因为 §13-9 的两个未知（能否看到 GUI 里正在跑的 thread、`expected_turn_id` 时序）尚未回答。
//
// 契约侧（写文件 / 收回执）全在 bridge-client.mjs；这里只做「原生通道」那一半。
import {spawn, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';

import {createBridgeClient} from './bridge-client.mjs';

const args = process.argv.slice(2);
const has = (name) => args.includes('--' + name);
const opt = (name, fallback = '') => {
    const i = args.indexOf('--' + name);
    if (i < 0) return fallback;
    const v = args[i + 1];
    return v && !v.startsWith('--') ? v : fallback;
};

const CODEX_BIN = opt('codex-bin', process.env.CODEX_BIN || '');
const SOCK = opt('sock', join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock'));
const SESSION = opt('session', '');
const PARTICIPANT = opt('participant', 'codex');
const PACKAGED = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';

function resolveBin() {
    if (CODEX_BIN) return CODEX_BIN;
    if (existsSync(PACKAGED)) return PACKAGED;
    const probe = spawnSync('where', ['codex'], {encoding: 'utf8'});
    const first = (probe.stdout || '').split(/\r?\n/).find(Boolean);
    return first ? first.trim() : '';
}

function probe() {
    const bin = resolveBin();
    console.log('CLI：' + (bin || '（未找到；设 CODEX_BIN 或把 codex 加进 PATH）'));
    if (bin) {
        const ver = spawnSync(bin, ['--version'], {encoding: 'utf8', timeout: 10000});
        console.log('版本：' + ((ver.stdout || ver.stderr || '').trim() || '（无法读取）'));
        const subs = spawnSync(bin, ['app-server', '--help'], {encoding: 'utf8', timeout: 10000});
        const text = (subs.stdout || '') + (subs.stderr || '');
        console.log('app-server 子命令：' + (/(daemon|proxy)/.test(text) ? 'daemon / proxy 可用' : '（未识别到 daemon/proxy）'));
    }
    console.log('控制 socket：' + SOCK + ' → ' + (existsSync(SOCK) ? '存在' : '不存在'));
    console.log('未验证的两件事（§13-9）：① 附着 GUI 里正在跑的 thread；② turn/steer 的 expected_turn_id 时序。');
    console.log('结论：' + (existsSync(SOCK)
        ? 'socket 在，可试 --frames 再 --attach。'
        : 'daemon 未起：先在 Codex 侧开 remote control（`codex app-server daemon start`），再回来跑 --attach。'));
    return 0;
}

/** 按 §2 调研的协议构造帧；方法名/字段来自 app-server-protocol（0.174.0-alpha.17），漂移会显式报错。 */
function frames() {
    const init = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {clientInfo: {name: 'cadt-bridge', version: '1'}}};
    const steer = SESSION
        ? {jsonrpc: '2.0', id: 2, method: 'turn/steer', params: {threadId: SESSION, input: [{type: 'text', text: opt('text', '(来自 CaDt-DataLens 的消息)')}], expectedTurnId: opt('turn', '<expected-turn-id>')}}
        : null;
    console.log(JSON.stringify(init, null, 2));
    if (steer) console.log(JSON.stringify(steer, null, 2));
    console.log('// 订阅：item/agentMessage/delta → bridgeClient.writeInbound({to, content})');
    console.log('//      turn/completed            → 本轮收口，可回一条 ack 语义的提示');
    return 0;
}

function attach() {
    if (!has('i-know-it-is-experimental')) {
        console.error('--attach 需要 --i-know-it-is-experimental：daemon 附着与 turn 时序尚未实测（§13-9）。\n' +
            '先跑 --probe / --frames，或在 Codex 侧确认可以附着后再来。');
        return 2;
    }
    const root = opt('root', join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'CandySweet', 'CaDt-DataLens'));
    if (!SESSION) {
        console.error('--attach 需要 --session <threadId>（Codex 的会话/线程 id）');
        return 2;
    }
    const box = createBridgeClient({root, participant: PARTICIPANT});
    const bin = resolveBin();
    if (!bin) {
        console.error('找不到 codex 可执行文件');
        return 2;
    }
    const child = spawn(bin, ['app-server', 'proxy', '--sock', SOCK], {stdio: ['pipe', 'pipe', 'pipe']});
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            handleFrame(msg);
        }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (t) => process.stderr.write('[codex] ' + t));
    child.on('exit', (code) => console.log('codex proxy 退出：' + code));

    function send(obj) { child.stdin.write(JSON.stringify(obj) + '\n'); }

    function handleFrame(msg) {
        if (msg.method === 'item/agentMessage/delta') {
            const text = msg.params && (msg.params.delta || msg.params.text) || '';
            if (text) {
                const {id} = box.writeInbound({to: SESSION, content: String(text)});
                void box.waitAck(id, 1500).then((st) => {
                    if (!st) console.warn('[bridge] 本条没有回执（应用侧未开开关或会话不在窗口里）');
                });
            }
            return;
        }
        if (msg.method === 'turn/completed') {
            console.log('本轮完成：' + JSON.stringify(msg.params || {}).slice(0, 200));
            return;
        }
        if (msg.error) console.warn('JSON-RPC 错误：' + JSON.stringify(msg.error));
    }

    send({jsonrpc: '2.0', id: 1, method: 'initialize', params: {clientInfo: {name: 'cadt-bridge', version: '1'}}});
    // 出站（我们 → Codex）：轮询 inbox/codex/，用 turn/steer 注进当前 turn
    box.pollOutbound(async (m) => {
        send({
            jsonrpc: '2.0',
            id: Date.now() % 100000,
            method: 'turn/steer',
            params: {threadId: SESSION, input: [{type: 'text', text: m.content}], expectedTurnId: opt('turn', '')},
        });
        return 'ok';
    }, {intervalMs: 300});
    return 0;
}

if (has('attach')) process.exit(attach());
if (has('frames')) process.exit(frames());
process.exit(probe());
