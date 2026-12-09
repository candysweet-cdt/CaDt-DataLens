#!/usr/bin/env node
// dsh-adapter.mjs：dsh（DeepSeek Harness）适配器。
//
// 本机实测（2026-12-09）：CLI `dsh 0.2.2-rc.5`，`--profile headless --session-id <id>` 明确支持
// 「adopt the persisted Session」，`--json` 输出 NDJSON 运行事件。所以注入面**不用逆向协议**，
// 直接 spawn 一条 headless 续跑既有会话即可——这是这三家里唯一现成可用的入口。
//
// 两段，默认只做第一段：
//   1. `--probe`（默认）：CLI 版本、会话目录、最近会话、是否有锁 —— 只读，不执行任何任务；
//   2. `--attach`：轮询合同信箱的出站消息 → spawn headless → 把回答写回**来源会话**。
//
// 已知不确定（不假装知道）：`--json` 的事件形状没有实测过。因此默认走「非 json 模式，stdout 整段
// 作为一条回答」；`--json` 是尽力映射（认不出的事件只记日志，不猜语义）。
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {createBridgeClient} from './bridge-client.mjs';

const args = process.argv.slice(2);
const has = (name) => args.includes('--' + name);
const opt = (name, fallback = '') => {
    const i = args.indexOf('--' + name);
    if (i < 0) return fallback;
    const v = args[i + 1];
    return v && !v.startsWith('--') ? v : fallback;
};

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DSH_BIN = opt('dsh-bin', process.env.DSH_BIN || 'dsh');
const ROOT = opt('root', join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'CandySweet', 'CaDt-DataLens'));
const PARTICIPANT = opt('participant', 'dsh');
const SESSION = opt('session', '');

// Windows 的 dsh 入口是 .cmd，且安装路径带空格（D:\Program Files\…）。
// 用 shell 会被空格劈开、裸 spawn 找不到 .cmd，所以统一走命令解释器 /c（不经 shell 解析）。
function invocation(argv) {
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(DSH_BIN)) {
        return {cmd: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', args: ['/c', DSH_BIN, ...argv]};
    }
    return {cmd: DSH_BIN, args: argv};
}

function run(argv, opts = {}) {
    const {cmd, args} = invocation(argv);
    return spawnSync(cmd, args, {encoding: 'utf8', timeout: opts.timeout || 15000});
}

/** 会话是按工作区目录分桶的：~/.dsh/sessions/<encoded-workspace>/<session-id> */
function listSessions(limit = 8) {
    const base = join(DSH_HOME, 'sessions');
    const out = [];
    if (!existsSync(base)) return out;
    for (const bucket of readdirSync(base, {withFileTypes: true})) {
        if (!bucket.isDirectory()) continue;
        const dir = join(base, bucket.name);
        for (const entry of readdirSync(dir, {withFileTypes: true})) {
            if (!entry.name.startsWith('session-')) continue;
            const path = join(dir, entry.name);
            let mtime = 0;
            try { mtime = statSync(path).mtimeMs; } catch { /* 刚被删 */ }
            out.push({id: entry.name, bucket: bucket.name, path, mtime});
        }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out.slice(0, limit);
}

function probe() {
    const ver = run(['--version']);
    console.log('CLI：' + DSH_BIN + ' → ' + ((ver.stdout || ver.stderr || '').trim() || '（无法执行，设 DSH_BIN）'));
    const help = run(['headless', '--help']);
    const text = (help.stdout || '') + (help.stderr || '');
    console.log('headless 可续既有会话：' + (text.includes('--session-id') ? '是（adopt persisted Session）' : '否'));
    console.log('NDJSON 事件：' + (text.includes('--json') ? '支持（形状未实测）' : '不支持'));

    const sessions = listSessions();
    console.log('会话目录：' + join(DSH_HOME, 'sessions') + '（最近 ' + sessions.length + ' 条）');
    for (const s of sessions) {
        const when = s.mtime ? new Date(s.mtime).toISOString().slice(0, 16).replace('T', ' ') : '?';
        console.log('  ' + s.id + '  ' + when + '  ' + s.bucket.slice(0, 48) + (s.bucket.length > 48 ? '…' : ''));
    }
    console.log('待验证（不能凭外观断言）：① 正在 web/tui 里跑的会话被 headless adopt 时会不会撞锁；② --json 的事件形状。');
    console.log('建议：先用一条不重要的会话跑 --attach --session <id>，观察会不会被拒绝或产生双写。');
    return 0;
}

/** 把一段文本切成入站消息（超 32 KiB 自动分块，避免整条被应用拒收）。 */
function chunk(content) {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes <= 30 * 1024) return [content];
    const parts = [];
    for (let i = 0; i < content.length; i += 12000) parts.push(content.slice(i, i + 12000));
    return parts;
}

function attach() {
    if (!SESSION) {
        console.error('--attach 需要 --session <dsh session id>（先跑 --probe 看列表）');
        return 2;
    }
    const box = createBridgeClient({root: ROOT, participant: PARTICIPANT});
    let busy = false;
    console.log('适配器已启动：participant=' + PARTICIPANT + '（出站目录 inbox/' + PARTICIPANT + '/）');
    console.log('目标 dsh 会话：' + SESSION);

    const stop = box.pollOutbound(async (m) => {
        if (busy) throw new Error('上一轮还在跑（headless 一个会话同时只跑一条）');   // 抛错 = 不 ack、下轮重投
        const to = String(m.fromSession || '').trim();
        if (!to) {
            console.warn('[dsh] 出站消息没有 fromSession，无法回投（先升级应用侧）；本条拒绝以避免死循环');
            return 'rejected';
        }
        busy = true;
        try {
            const useJson = has('json');
            const argv = ['--profile', 'headless', '--session-id', SESSION];
            if (useJson) argv.push('--json');
            argv.push(String(m.content || ''));
            const reply = await runHeadless(argv, useJson ? to : '', box);
            if (reply) {
                for (const part of chunk(reply)) {
                    box.writeInbound({to, content: part});
                }
            }
            return 'ok';
        } finally {
            busy = false;
        }
    }, {intervalMs: 500});

    process.on('SIGINT', () => { stop(); process.exit(0); });
    return new Promise(() => {});
}

/** 跑一条 headless：非 json 模式取 stdout 整段；json 模式尽力从事件里抽 assistant 文本。 */
function runHeadless(argv, replyTo, box) {
    return new Promise((resolve, reject) => {
        const {cmd, args} = invocation(argv);
        const child = spawn(cmd, args);
        let stdout = '';
        let streamed = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (t) => {
            stdout += t;
            if (!replyTo) return;
            for (const line of t.split(/\r?\n/)) {
                const s = line.trim();
                if (!s.startsWith('{')) continue;
                let ev;
                try { ev = JSON.parse(s); } catch { continue; }
                const piece = pickAssistantText(ev);
                if (piece) {
                    streamed += piece;
                    // 边流边投：长回答不必等命令结束（分块交给 chunk）
                    for (const part of chunk(piece)) box.writeInbound({to: replyTo, content: part});
                }
            }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (t) => process.stderr.write('[dsh] ' + t));
        child.on('error', (e) => reject(e));
        child.on('exit', (code) => {
            if (code !== 0) {
                reject(new Error('dsh headless 退出码 ' + code));
                return;
            }
            resolve(replyTo ? '' : stdout.trim());   // json 模式已经边流边投，不再整段重投
        });
    });
}

/**
 * 从 NDJSON 事件里抽 assistant 文本。形状未实测，所以只认「明显是助手增量/消息」的几种：
 * {type:'...delta', delta} / {type:'...message', message:{role:'assistant',content}} / {role:'assistant',content}
 * 认不出就返回 ''（只丢这一段，不猜语义、不把工具输出当回答）。
 */
function pickAssistantText(ev) {
    if (!ev || typeof ev !== 'object') return '';
    const role = ev.role || (ev.message && ev.message.role);
    if (role && role !== 'assistant') return '';
    const type = String(ev.type || ev.event || '');
    if (type && !/assistant|message|delta|text/i.test(type)) return '';
    const candidate = ev.delta || ev.text ||
        (ev.message && typeof ev.message.content === 'string' ? ev.message.content : '') ||
        (typeof ev.content === 'string' ? ev.content : '');
    return typeof candidate === 'string' ? candidate : '';
}

if (has('attach')) {
    attach().catch((e) => { console.error(e); process.exit(1); });
} else {
    process.exit(probe());
}
