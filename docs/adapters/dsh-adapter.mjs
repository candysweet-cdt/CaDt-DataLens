#!/usr/bin/env node
// dsh-adapter.mjs：dsh（DeepSeek Harness）适配器。
//
// 本机实测（2026-12-09 只读；2026-12-10 补 `--json` 事件形状）：
//   CLI `0.2.2-rc.5`，`--profile headless --session-id <id>` 明确支持「adopt the persisted Session」，
//   `--json` 把运行事件以 NDJSON 写 stdout（取代最终消息）。所以注入面**不用逆向协议**，
//   直接 spawn 一条 headless 续跑既有会话即可。
//
// 事件形状（2026-12-10 实测两轮，原始行在 `.cadt/tmp/p6/*.ndjson`）：
//   {type:'session', sessionId, cwd}                       会话开始（新会话时给出 id）
//   {type:'status', phase:'turn_start'|'step_start'|'step_end'|'turn_end', turn, step?, reason?, usage?}
//   {type:'thinking', text}                                思考过程（整段）——**绝不能当回答投回会话**
//   {type:'text', text}                                    该步的 assistant 整段文本（**不是流式 delta**，每步一条）
//   {type:'final', sessionId, reason, text}                最终回答；成功时 reason.kind='completed'
// 结论：`--json` 不吐流式增量，回答只能整段回投（要增量得走 Gateway 的 `$events` WS，属 §7.2 备选通道）。
// 适配器取 `final.text`（为空时用 `text` 事件拼），`thinking` 一律丢弃。
//
// 凭据（2026-12-10 实测）：headless profile 把 `- id: credentials` 设成 `disabled: true`，所以 GUI 存进
// local credentials 的 key 默认用不上，只能从启动环境读 `DEEPSEEK_API_KEY`。**不需要把密钥塞进环境**：
// 用 `--patch <yml>` 覆盖一条 `- id: credentials / disabled: false` 即可让它复用 GUI 的凭据（实测任务成功）。
// 适配器不读凭据文件，`--patch` 由操作者传入（见 `.cadt/tmp/p6/enable-credentials.yml` 的样例）。
//
// 两段，默认只做第一段：
//   1. `--probe`（默认）：CLI 版本、headless 能力、会话目录、凭据是否在环境里 —— 只读，不跑任务；
//   2. `--attach`：轮询契约信箱的出站消息 → spawn headless → 把回答写回**来源会话**。
//
// 凭据：headless 从**启动环境**读 `DEEPSEEK_API_KEY`（GUI 把它存在 credentials service 里，
// 不会自动传给子进程）。缺失时每条任务都会以 `MISSING_CREDENTIAL` 收尾 —— 适配器不读凭据文件，
// 由操作者按 §11-11 用环境变量注入。
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, statSync} from 'node:fs';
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
const TASK_TIMEOUT = Number(opt('timeout', '300000'));   // 单条任务上限，超时按 rejected 回执
const PERMISSION = opt('permission-mode', '');           // 透传给 dsh，默认用它自己配置的预设
const PATCH = opt('patch', '');                          // 额外 profile overlay（如启用 local credentials）
// final.reason.kind 里算成功的取值。实测成功是 `completed`；`ok`/`success` 是防御性兼容。
const OK_KINDS = new Set(['completed', 'ok', 'success']);

// ── 子进程调用 ────────────────────────────────────────────────────────────────
// Windows 上 dsh 入口是 `.cmd` 且安装路径带空格（`D:\Program Files\…`）。
// 裸 spawn 找不到 `.cmd`；而 `cmd /c "<带空格路径>" 参数…` 会被 cmd 在空格处截断
// （实测报 `'D:\Program' 不是内部或外部命令`）。所以按 cross-spawn 的口径：
// `/d /s /c` + 整条命令行外层再包一层引号 + `windowsVerbatimArguments`（Node 不再二次转义）。
function escArg(a) {
    if (a === '') return '""';
    if (!/[\s"&|<>^()%!]/.test(a)) return a;
    return '"' + a.replace(/"/g, '\\"') + '"';
}

function invocation(argv) {
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(DSH_BIN)) {
        return {
            cmd: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
            args: ['/d', '/s', '/c', '"' + [DSH_BIN, ...argv].map(escArg).join(' ') + '"'],
            verbatim: true,
        };
    }
    return {cmd: DSH_BIN, args: argv, verbatim: false};
}

function spawnDsh(argv, extra = {}) {
    const {cmd, args: spawnArgs, verbatim} = invocation(argv);
    return spawn(cmd, spawnArgs, {windowsHide: true, windowsVerbatimArguments: verbatim, ...extra});
}

function run(argv, opts = {}) {
    const {cmd, args: spawnArgs, verbatim} = invocation(argv);
    return spawnSync(cmd, spawnArgs, {
        encoding: 'utf8',
        timeout: opts.timeout || 15000,
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
    });
}

// ── 探测 ─────────────────────────────────────────────────────────────────────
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
    console.log('CLI：' + DSH_BIN + ' → ' + ((ver.stdout || ver.stderr || '').trim() || '（无法执行，设 DSH_BIN 或 --dsh-bin）'));
    const help = run(['headless', '--help']);
    const text = (help.stdout || '') + (help.stderr || '');
    console.log('headless 可续既有会话：' + (text.includes('--session-id') ? '是（adopt persisted Session）' : '否'));
    console.log('NDJSON 事件：' + (text.includes('--json') ? '支持（形状见文件头注释）' : '不支持'));

    const key = process.env.DEEPSEEK_API_KEY ? '已设置' : '未设置';
    console.log('DEEPSEEK_API_KEY（启动环境）：' + key);
    if (key === '未设置') {
        console.log('  ← headless 默认禁用 local credentials；两条路：① export DEEPSEEK_API_KEY；' +
            '② 用 --patch 打开 credentials 插件（不需要把密钥放进环境）。');
    }

    const sessions = listSessions();
    console.log('会话目录：' + join(DSH_HOME, 'sessions') + '（最近 ' + sessions.length + ' 条）');
    for (const s of sessions) {
        const when = s.mtime ? new Date(s.mtime).toISOString().slice(0, 16).replace('T', ' ') : '?';
        console.log('  ' + s.id + '  ' + when + '  ' + s.bucket.slice(0, 48) + (s.bucket.length > 48 ? '…' : ''));
    }
    console.log('待验证（不能凭外观断言）：正在 web/tui 里跑的会话被 headless adopt 时会不会撞锁 / 双写。');
    console.log('建议：先用一条不重要的会话跑 --attach --session <id>，观察会不会被拒绝或产生双写。');
    return 0;
}

// ── 正文分块 ─────────────────────────────────────────────────────────────────
/** 按 **UTF-8 字节**切块（契约上限 32 KiB；按字符数切会让中文超限）。 */
function chunk(content, budget = 24 * 1024) {
    if (!content) return [];
    const parts = [];
    let cur = '';
    let bytes = 0;
    for (const ch of content) {
        const b = Buffer.byteLength(ch, 'utf8');
        if (bytes + b > budget) {
            parts.push(cur);
            cur = '';
            bytes = 0;
        }
        cur += ch;
        bytes += b;
    }
    if (cur) parts.push(cur);
    return parts;
}

// ── 单条任务 ─────────────────────────────────────────────────────────────────
/**
 * 跑一条 headless，返回 {ok, text, error, sessionId}。
 * 默认走 `--json`（形状已实测）；`--plain` 退回「stdout 整段即回答」。
 * NDJSON 必须**按行缓冲**解析：一个事件行（尤其 final.text）会跨多个 data 片段。
 */
function runTask(prompt) {
    return new Promise((resolve) => {
        const useJson = !has('plain');
        const argv = ['--profile', 'headless'];
        if (PATCH) argv.push('--patch', PATCH);
        argv.push('--session-id', SESSION);
        if (PERMISSION) argv.push('--permission-mode', PERMISSION);
        if (useJson) argv.push('--json');
        argv.push(prompt);

        const child = spawnDsh(argv);
        if (process.env.DSH_ADAPTER_DEBUG) {
            const inv = invocation(argv);
            console.error('[dsh-debug] ' + inv.cmd + ' ' + inv.args.join(' '));
        }
        let stdout = '';
        let buf = '';
        let sessionId = '';
        let finalText = '';
        const stepTexts = [];   // 每步一条 assistant 整段文本（final.text 为空时兜底）
        let usage = null;
        let failure = null;
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill(); } catch { /* 已退出 */ }
        }, TASK_TIMEOUT);

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (t) => {
            if (!useJson) { stdout += t; return; }
            buf += t;
            const lines = buf.split(/\r?\n/);
            buf = lines.pop();                    // 末段可能是半行，留给下一片
            for (const raw of lines) {
                const s = raw.trim();
                if (!s.startsWith('{')) continue; // 非 JSON 行（Node 警告等）忽略
                let ev;
                try { ev = JSON.parse(s); } catch {
                    console.warn('[dsh] 无法解析的事件行（已跳过）：' + s.slice(0, 120));
                    continue;
                }
                if (ev.type === 'session' && ev.sessionId) {
                    sessionId = ev.sessionId;
                    continue;
                }
                if (ev.type === 'final') {
                    if (ev.sessionId) sessionId = ev.sessionId;
                    const kind = ev.reason && ev.reason.kind;
                    // 实测：成功是 `completed`（不是 ok）。白名单之外一律算失败——
                    // 曾经把 completed 当失败，整条链路每次都 ack rejected。
                    if (kind && !OK_KINDS.has(kind)) {
                        const err = ev.reason.error || {};
                        failure = {code: err.code || kind || 'error', message: err.message || String(kind)};
                    }
                    if (typeof ev.text === 'string') finalText = ev.text;
                    continue;
                }
                // assistant 整段文本（每步一条，不是流式 delta）；final.text 为空时用它兜底。
                // `thinking` 是思考过程，绝不能当回答投回会话。
                if (ev.type === 'text' && typeof ev.text === 'string') {
                    stepTexts.push(ev.text);
                }
                if (ev.type === 'status' && ev.usage) {
                    usage = ev.usage;
                }
                // status / 未来新增类型：只用于诊断，不参与回答
            }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (t) => process.stderr.write('[dsh] ' + t));

        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ok: false, text: '', error: {code: 'spawn_failed', message: String(e && e.message || e)}, sessionId});
        });
        // 必须用 close（stdio 全关后触发）而不是 exit：exit 可能早于 stdout 最后一片 data，
        // 长回答（尤其 final 行几万字节）会丢尾部 —— 演练实测过。
        child.on('close', (code) => {
            clearTimeout(timer);
            if (useJson && buf.trim().startsWith('{')) {
                // 退出前最后一行没有换行符：补解析一次
                try {
                    const ev = JSON.parse(buf.trim());
                    if (ev.type === 'final') {
                        if (typeof ev.text === 'string') finalText = ev.text;
                        if (ev.reason && ev.reason.kind && ev.reason.kind !== 'ok' && ev.reason.kind !== 'success') {
                            failure = failure || {code: (ev.reason.error && ev.reason.error.code) || 'error',
                                message: (ev.reason.error && ev.reason.error.message) || String(ev.reason.kind)};
                        }
                    }
                } catch { /* 半行，丢弃 */ }
            }
            if (process.env.DSH_ADAPTER_DEBUG) {
                console.error('[dsh-debug] close code=' + code + ' stdoutBytes=' + Buffer.byteLength(stdout, 'utf8') +
                    ' bufLeft=' + buf.length + ' textChars=' + finalText.length + ' sessionId=' + sessionId);
            }
            if (timedOut) {
                resolve({ok: false, text: '', error: {code: 'timeout', message: '超过 ' + TASK_TIMEOUT + 'ms'}, sessionId});
                return;
            }
            if (failure) {
                resolve({ok: false, text: finalText || stepTexts.join(''), error: failure, sessionId, usage});
                return;
            }
            const text = useJson ? (finalText || stepTexts.join('')) : stdout.trim();
            if (usage && process.env.DSH_ADAPTER_DEBUG) console.error('[dsh-debug] usage ' + JSON.stringify(usage));
            resolve({ok: code === 0, text, sessionId, usage, error: code === 0 ? null : {code: 'exit_' + code, message: 'dsh 退出码 ' + code}});
        });
    });
}

// ── 附着 ─────────────────────────────────────────────────────────────────────
function attach() {
    if (!SESSION) {
        console.error('--attach 需要 --session <dsh session id>（先跑 --probe 看列表）');
        return 2;
    }
    if (!process.env.DEEPSEEK_API_KEY && !PATCH) {
        console.error('警告：没有 DEEPSEEK_API_KEY，也没给 --patch。headless 默认禁用 local credentials，' +
            '每条任务都会以 MISSING_CREDENTIAL 收尾（消息会被 ack 成 rejected）。' +
            '可用 --patch 传一条 `- id: credentials / disabled: false` 复用 GUI 凭据。');
    }
    const box = createBridgeClient({root: ROOT, participant: PARTICIPANT});
    let busy = false;
    console.log('适配器已启动：participant=' + PARTICIPANT + '（出站目录 inbox/' + PARTICIPANT + '/）');
    console.log('目标 dsh 会话：' + SESSION + '（单条任务上限 ' + TASK_TIMEOUT + 'ms，模式 ' + (has('plain') ? 'plain' : 'json') + '）');

    const handled = new Set();   // 已回执过的 id：删除失败时文件会残留，靠它防重复跑模型
    const finish = (id, status) => {
        handled.add(id);
        if (handled.size > 4096) {
            const first = handled.values().next().value;
            handled.delete(first);
        }
        return status;
    };

    const stop = box.pollOutbound(async (m) => {
        if (handled.has(m.id)) return 'ok';   // 回执已写但文件没删掉：幂等跳过，不重复消耗
        if (busy) throw new Error('上一轮还在跑（headless 一个会话同时只跑一条）');   // 抛错 = 不 ack、下轮重投
        const to = String(m.fromSession || '').trim();
        if (!to) {
            console.warn('[dsh] 出站消息没有 fromSession，无法回投（先升级应用侧）；本条拒绝以避免死循环');
            return finish(m.id, 'rejected');
        }
        busy = true;
        try {
            const r = await runTask(String(m.content || ''));
            if (!r.ok) {
                // 失败不把错误文本当回答投回会话（会污染上下文），只回执 + 日志
                console.error('[dsh] 任务失败（' + (r.error && r.error.code) + '）：' + (r.error && r.error.message));
                if (r.error && r.error.code === 'MISSING_CREDENTIAL') {
                    console.error('[dsh] 这是凭据问题：export DEEPSEEK_API_KEY=… 或用 --patch 打开 local credentials，再重投该条消息。');
                }
                return finish(m.id, 'rejected');
            }
            for (const part of chunk(r.text)) {
                box.writeInbound({to, content: part});
            }
            if (r.sessionId && r.sessionId !== SESSION) console.log('[dsh] 事件里的会话 id：' + r.sessionId);
            return finish(m.id, 'ok');
        } finally {
            busy = false;
        }
    }, {intervalMs: 500});

    process.on('SIGINT', () => { stop(); process.exit(0); });
    return new Promise(() => {});
}

if (has('attach')) {
    const code = attach();
    if (typeof code === 'number') process.exit(code);
    // attach 返回永不 resolve 的 Promise：保持进程活着
} else {
    process.exit(probe());
}
