// command-bundle：命令查询与停止（T3-1 从 executeToolInner 的 case 抽出）。
// 这一族的安全边界是**任务树归属**：bg-<序号> 可猜，不校验就等于没有会话隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCommandToolHandlers} from '../../../src/ai/tools/bundles/command-bundle.ts';
import {normalizePermissionRules} from '../../../src/ai/security/ai-permissions.ts';

// 依赖倒置后 deps 是嵌套端口（jobs / bgLive / sandbox / approval / ui / shell + backend + wipeguard）。
// 测试仍按搬家前的平铺键书写（三个 make* 各有几十行调用点），这里做一次翻译，避免逐键改。
// flat 是搬家前的平铺桩表（键名自由组合），与 CommandBundleDeps 的嵌套端口形状不同，
// 这里做翻译后显式 any 承接；断言仍按平铺键读。
function flatDeps(flat): any {
    const noop = () => {};
    return {
        backend: flat.backend,
        jobs: {
            ownerOf: flat.jobOwnerOf,
            rootSessionIdOf: flat.rootSessionIdOf || ((s) => s.id),
            readCursor: flat.readCursor || (() => 0),
            writeCursor: flat.writeCursor || noop,
            register: flat.registerJob || noop,
        },
        bgLive: {
            syncCard: flat.syncBgCardState || noop,
            append: flat.bgLiveAppend || noop,
            finish: flat.bgLiveFinish || noop,
            notifyActivity: flat.notifyBackgroundActivity || noop,
            output: flat.commandOutput !== undefined ? flat.commandOutput : null,
        },
        sandbox: {
            cwdOf: flat.commandCwdOf || (() => ''),
            scopeRoot: flat.sessionScopeRoot || (() => ''),
            policy: flat.subSandboxPolicy || (() => null),
        },
        approval: {
            // 模块现在直接 import evaluatePermissionRules（纯函数），测试里的 rules 仍需归一成
            // PermissionRules 形状——搬家前的平铺键写的是原始表或「deny 开关」，直喂会拿到空 decision。
            projectRules: async () => {
                const raw = await (flat.ensureProjectRules || (async () => []))();
                if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.command) return normalizePermissionRules(raw);
                // 旧写法：evaluatePermissionRules 假实现直接给 decision（deny 开关）。翻成真规则表，
                // 规则原文即文案里的「规则 X」——断言按真实规则名写，不再绑自造编号。
                if (flat.evaluatePermissionRules) {
                    const hit = flat.evaluatePermissionRules(raw, 'command', flat.__denyCmd || 'x');
                    if (hit && hit.decision === 'deny') return normalizePermissionRules({command: {deny: [String(hit.rule || 'x')]}});
                }
                return normalizePermissionRules(raw);
            },
            approve: flat.approveCommandForRun || (async () => ({approved: true})),
            halted: flat.toolHalted || (() => false),
            persistMutation: flat.persistApprovalMutation || noop,
        },
        ui: {
            refreshToolWrap: flat.refreshToolWrap || noop,
            formatTerminalList: flat.formatTerminalList || (() => ''),
            formatTerminalRead: flat.formatTerminalRead || (() => ''),
            terminalSendLabel: flat.terminalSendLabel || ((t) => '写入 ' + t.length + ' 字符'),
        },
        shell: {
            timeoutMaxMs: flat.shellTimeoutMaxMs || 600000,
            timeoutDefaultMs: flat.shellTimeoutDefaultMs || 120000,
            nextRunSeq: flat.nextShellRunSeq || (() => 1),
            terminalHostOf: flat.terminalHostOf || (() => null),
        },
        wipeguard: flat.wipeguardRef || (() => null),
    };
}

function make(opts) {
    const o = opts || {};
    const log = {status: [], stop: [], cursors: new Map(), card: []};
    const handlers = createCommandToolHandlers(flatDeps({
        backend: {
            AICommandStatus: o.noStatus ? undefined : async (id, since) => {
                log.status.push({id, since});
                return o.st || {state: 'running', cursor: 9};
            },
            AICommandStop: o.noStop ? undefined : async (id) => {
                log.stop.push(id);
                return o.stopSt || {state: 'exited', code: 0, cursor: 3};
            },
        },
        jobOwnerOf: (id) => new Map(o.jobs || []).get(id),
        readCursor: (id) => (o.cursors && o.cursors.get(id)) || 0,
        writeCursor: (id, cursor) => { log.cursors.set(id, cursor); },
        rootSessionIdOf: (s) => (o.rootOf ? o.rootOf(s) : s.id),
        syncBgCardState: (id, st) => log.card.push({id, st}),
    }));
    return {handlers, log};
}
// ctx：toolMessage 桩在用例里被按需挂 activityStatus，没有统一形状，故返回 any
// （用例断言读的仍是这些键）。
const ctx = (id): any => ({session: {id}, toolMessage: {}});

test('check_command：别的任务树的作业不可读，且留 denied 痕', async () => {
    const {handlers, log} = make({jobs: [['bg-1', {rootSessionId: 'other'}]]});
    const c = ctx('mine');
    const out = await handlers.check_command({jobId: 'bg-1'}, c);
    assert.match(out, /不属于当前任务（它属于另一个会话），不可读取/);
    assert.equal(c.toolMessage.activityStatus, 'denied');
    assert.equal(log.status.length, 0, '拒绝后不能去问后端');
});

test('check_command：本树作业可读，游标推进到后端返回值', async () => {
    const {handlers, log} = make({jobs: [['bg-1', {rootSessionId: 'mine'}]], st: {state: 'running', cursor: 42, command: 'npm test'}});
    const out = await handlers.check_command({jobId: 'bg-1'}, ctx('mine'));
    assert.match(out, /作业：bg-1（npm test）/);
    assert.match(out, /状态：运行中 · 0 ms/);
    assert.equal(log.cursors.get('bg-1'), 42, '游标必须写回，否则下次会重复读全量');
    assert.equal(log.card.length, 1, '卡片状态要同步');
});

test('check_command：notfound / 沙箱拒绝 / 截断各有文案', async () => {
    const nf = await make({st: {state: 'notfound', cursor: 1}}).handlers.check_command({jobId: 'bg-2'}, ctx('mine'));
    assert.match(nf, /作业不存在：可能编号无效，或应用重启后作业已丢失/);

    const sb = make({st: {state: 'exited', code: 1, cursor: 2, sandboxDenied: true}});
    const c = ctx('mine');
    const out = await sb.handlers.check_command({jobId: 'bg-3'}, c);
    assert.match(out, /被沙箱拒绝：写入超出了允许范围/);
    assert.equal(c.toolMessage.activityStatus, 'sandbox-denied');

    const tr = await make({st: {state: 'running', cursor: 3, truncated: true}}).handlers.check_command({jobId: 'bg-4'}, ctx('mine'));
    assert.match(tr, /最早的部分输出因超出缓冲已被丢弃/);
});

test('stop_command：别的任务树的作业不停', async () => {
    const {handlers, log} = make({jobs: [['bg-9', {rootSessionId: 'other'}]]});
    const c = ctx('mine');
    const out = await handlers.stop_command({jobId: 'bg-9'}, c);
    assert.match(out, /未停止。只停自己起的作业/);
    assert.equal(log.stop.length, 0);
    assert.equal(c.toolMessage.activityStatus, 'denied');
});

test('stop_command：已终止与不存在两种收尾', async () => {
    const killed = await make({stopSt: {state: 'exited', code: -1, cursor: 1, output: 'bye'}}).handlers.stop_command({jobId: 'bg-5'}, ctx('mine'));
    assert.match(killed, /状态：已终止 · 退出码：-1/);
    assert.match(killed, /已捕获输出：\nbye/);
    const gone = await make({stopSt: {state: 'notfound', cursor: 0}}).handlers.stop_command({jobId: 'bg-6'}, ctx('mine'));
    assert.match(gone, /状态：不存在（可能已经结束并被清理，或编号无效）/);
});

test('缺 jobId / 后端不支持时有明确拒绝', async () => {
    await assert.rejects(() => make({}).handlers.check_command({}, ctx('s')), /jobId 不能为空/);
    await assert.rejects(() => make({noStatus: true}).handlers.check_command({jobId: 'bg-1'}, ctx('s')), /不支持查询后台命令/);
    await assert.rejects(() => make({noStop: true}).handlers.stop_command({jobId: 'bg-1'}, ctx('s')), /不支持停止后台命令/);
});

// ---- T3-2：background_command ----
function makeBg(opts) {
    const o = opts || {};
    // log 会在用例里被追加 wg 计数（wipe-guard 桩写入），桩表没有统一形状，故用 any
    const log: any = {approved: [], started: [], cursors: new Map(), jobs: [], wraps: 0, notified: 0, subs: []};
    const handlers = createCommandToolHandlers(flatDeps({
        backend: {
            AICommandStart: async (cmd, cwd, shell) => { log.started.push({cmd, cwd, shell}); return o.job || {jobId: 'bg-1', shell: 'bash'}; },
            AICommandStartConfined: o.confined || (async (cmd, cwd, mode, root, shell) => {
                log.started.push({cmd, cwd, mode, root, shell});
                return {jobId: 'bg-2', shell: 'bash', sandboxMode: mode, enforcement: 'partial'};
            }),
            GitGuardCheck: o.gitGuard,
        },
        jobOwnerOf: () => undefined,
        readCursor: () => 0,
        writeCursor: (id, c) => log.cursors.set(id, c),
        rootSessionIdOf: (s) => s.id,
        syncBgCardState: () => {},
        commandCwdOf: () => '/w',
        sessionScopeRoot: () => '/w',
        subSandboxPolicy: () => o.sandbox || null,
        ensureProjectRules: async () => o.rules || [],
        evaluatePermissionRules: (rules, kind, cmd) => (o.deny ? {decision: 'deny', rule: cmd} : {decision: 'pass'}),
        __denyCmd: 'rm -rf /',
        approveCommandForRun: async (...args) => { log.approved.push(args); return o.decision || {approved: true}; },
        toolHalted: typeof o.halted === 'function' ? o.halted : () => o.halted === true,
        wipeguardRef: () => (o.noWipeguard ? null : {preCommand: async () => { log.wg = (log.wg || 0) + 1; }}),
        refreshToolWrap: () => { log.wraps += 1; },
        annotateSandboxError: () => {},
        persistApprovalMutation: () => {},
        registerJob: (id, entry) => log.jobs.push({id, entry}),
        notifyBackgroundActivity: () => { log.notified += 1; },
        commandOutput: (id, subs) => { log.subs.push({id, subs}); },
        bgLiveAppend: () => {},
        bgLiveFinish: () => {},
    }));
    return {handlers, log};
}
const bctx = (): any => ({session: {id: 's1'}, toolMessage: {}});

test('background_command：主会话走审批；拒绝/停止各有文案且不拉起进程', async () => {
    const denied = makeBg({decision: {approved: false, denied: true, rule: 'R9'}});
    assert.match(await denied.handlers.background_command({command: 'npm i'}, bctx()), /被项目权限规则禁止，未启动（规则 R9）/);
    assert.equal(denied.log.started.length, 0);

    const cancelled = makeBg({decision: {approved: false, cancelled: true}});
    assert.match(await cancelled.handlers.background_command({command: 'npm i'}, bctx()), /用户已停止生成，命令未启动/);

    const halted = makeBg({halted: true});
    assert.match(await halted.handlers.background_command({command: 'npm i'}, bctx()), /用户已停止生成，命令未启动/);
    assert.equal(halted.log.started.length, 0, '停止之后绝不能再拉起作业');
});

test('background_command：子代理走沙箱且不弹审批，但项目 deny 仍然生效', async () => {
    const sb = makeBg({sandbox: {mode: 'workspace-write', workspaceRoot: '/w'}});
    const out = await sb.handlers.background_command({command: 'npm i'}, bctx());
    assert.equal(sb.log.approved.length, 0, '沙箱档不许弹审批（没人可答）');
    assert.equal(sb.log.started[0].mode, 'workspace-write');
    assert.match(out, /沙箱：workspace-write（partial）· 写根：\/w/);

    const deny = makeBg({sandbox: {mode: 'workspace-write', workspaceRoot: '/w'}, deny: true});
    assert.match(await deny.handlers.background_command({command: 'rm -rf /'}, bctx()), /被项目权限规则禁止，未启动（规则 rm -rf \/）/);
    assert.equal(deny.log.started.length, 0, '沙箱不是免死金牌：用户写死的 deny 必须照旧');
});

test('background_command：登记作业、游标归零、订阅实时输出', async () => {
    const {handlers, log} = makeBg({});
    const out = await handlers.background_command({command: 'npm run dev', cwd: 'sub'}, bctx());
    assert.equal(log.cursors.get('bg-1'), 0, '新作业游标从 0 开始');
    assert.equal(log.jobs[0].entry.command, 'npm run dev');
    assert.equal(log.jobs[0].entry.rootSessionId, 's1');
    assert.equal(log.notified, 1, '要通知后台活动（HUD 计数）');
    assert.equal(log.subs.length, 1, '要订阅 cmd-out');
    assert.match(out, /已在后台启动：jobId=bg-1/);
    assert.match(out, /不要用 run_command 重复执行它/);
    assert.equal(log.wg, 1, 'wipe-guard 只取前基线');
});

// ---- T3-3：run_command / terminal ----
function makeRun(opts) {
    const o = opts || {};
    const log = {approved: [], ran: [], wg: 0, post: 0, interrupted: null, termList: []};
    const handlers = createCommandToolHandlers(flatDeps({
        backend: {
            AIRunShellCommand: async (cmd, cwd, t, runId, shell) => {
                log.ran.push({cmd, cwd, runId, shell, confined: false});
                if (o.throws) throw new Error(o.throws);
                return o.result || {shell: 'bash', code: 0, durationMs: 12, stdout: 'ok', stderr: ''};
            },
            AIRunShellCommandConfined: async (cmd, cwd, t, runId, mode, root, shell) => {
                log.ran.push({cmd, runId, mode, root, confined: true});
                return {shell: 'bash', code: 0, sandboxMode: mode, enforcement: 'partial'};
            },
            TermList: async () => { log.termList.push(1); return [{id: 't1', shell: 'bash', exited: false}]; },
            TermRead: o.termRead,
            GitGuardCheck: o.gitGuard,
        },
        jobOwnerOf: () => undefined,
        readCursor: () => 0,
        writeCursor: () => {},
        rootSessionIdOf: (s) => s.id,
        syncBgCardState: () => {},
        commandCwdOf: () => '/w',
        sessionScopeRoot: () => '/w',
        subSandboxPolicy: () => o.sandbox || null,
        ensureProjectRules: async () => o.rules || [],
        evaluatePermissionRules: () => (o.deny ? {decision: 'deny', rule: 'x'} : {decision: 'pass'}),
        approveCommandForRun: async (...args) => { log.approved.push(args); return o.decision || {approved: true}; },
        toolHalted: typeof o.halted === 'function' ? o.halted : () => o.halted === true,
        wipeguardRef: () => (o.noWipeguard ? null : {
            preCommand: async () => { log.wg += 1; return 'fp'; },
            postCommand: async () => { log.post += 1; },
        }),
        refreshToolWrap: () => {},
        annotateSandboxError: () => {},
        persistApprovalMutation: () => {},
        registerJob: () => {},
        notifyBackgroundActivity: () => {},
        commandOutput: null,
        bgLiveAppend: () => {},
        bgLiveFinish: () => {},
        aiClampInt: (v, min, max, fb) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : fb),
        shellTimeoutMaxMs: 600000,
        shellTimeoutDefaultMs: 120000,
        nextShellRunSeq: () => 7,
        terminalHostOf: () => o.host || null,
        formatTerminalList: () => 'LIST',
        formatTerminalRead: () => 'READ',
        terminalSendLabel: (t) => '写入 ' + t.length + ' 字符',
    }));
    return {handlers, log};
}
// rctx：同 ctx——toolMessage 桩会被用例挂上 toolCallId / interrupted，故返回 any
const rctx = (): any => ({session: {id: 's1'}, toolMessage: {}});

test('shell=auto 在审批与执行前还原为原自动档，拒绝时不能执行', async () => {
    for (const shell of ['auto', 'pwsh']) {
        const {handlers, log} = makeRun({});
        await handlers.run_command({command: 'echo test', shell}, rctx());
        const expected = shell === 'auto' ? '' : shell;
        assert.equal(log.approved[0][5], expected);
        assert.equal(log.ran[0].shell, expected);
    }
    const bg = makeBg({decision: {approved: false, denied: true, rule: 'test'}});
    await bg.handlers.background_command({command: 'echo test', shell: 'auto'}, rctx());
    assert.equal(bg.log.approved[0][5], '');
    assert.equal(bg.log.started.length, 0);
});

test('run_command：审批通过后执行，runId 用 toolCallId、wipe-guard 前后各一次', async () => {
    const {handlers, log} = makeRun({});
    const c = rctx();
    c.toolMessage.toolCallId = 'tc-9';
    const out = await handlers.run_command({command: 'npm test'}, c);
    assert.equal(log.ran[0].runId, 's1#shell-tc-9', 'runId 要带 toolCallId（Go 侧按它杀进程树）');
    assert.equal(log.wg, 1);
    assert.equal(log.post, 1, '结束后要比对指纹');
    assert.match(out, /退出码：0 · 用时：12 ms/);
    assert.match(out, /stdout：\nok/);
});

test('run_command：审批被拒 / 停止闸门 → 绝不执行', async () => {
    const denied = makeRun({decision: {approved: false, denied: true, rule: 'R7'}});
    assert.match(await denied.handlers.run_command({command: 'rm -rf /'}, rctx()), /被项目权限规则禁止，未执行（规则 R7）/);
    assert.equal(denied.log.ran.length, 0);

    const halted = makeRun({halted: true});
    assert.match(await halted.handlers.run_command({command: 'npm test'}, rctx()), /用户已停止生成，命令未执行/);
    assert.equal(halted.log.ran.length, 0, '审批期间按了停止，绝不能再拉起进程');
});

test('run_command：子代理走沙箱、不弹审批、deny 仍然生效', async () => {
    const sb = makeRun({sandbox: {mode: 'workspace-write', workspaceRoot: '/w'}});
    const out = await sb.handlers.run_command({command: 'npm test'}, rctx());
    assert.equal(sb.log.approved.length, 0);
    assert.equal(sb.log.ran[0].confined, true);
    assert.match(out, /沙箱：workspace-write（partial）· 写根：\/w/);

    const deny = makeRun({sandbox: {mode: 'workspace-write', workspaceRoot: '/w'}, deny: true});
    assert.match(await deny.handlers.run_command({command: 'x'}, rctx()), /被项目权限规则禁止，未执行（规则 x）/);
    assert.equal(deny.log.ran.length, 0);
});

test('run_command：interrupted 两个时点各自收尾，不标失败', async () => {
    const c = rctx();
    c.toolMessage.interrupted = true;
    const before = makeRun({throws: 'boom'});
    assert.match(await before.handlers.run_command({command: 'x'}, c), /用户已停止生成，命令已终止/);

    const after = makeRun({});
    const c2 = rctx();
    c2.toolMessage.interrupted = true;
    assert.match(await after.handlers.run_command({command: 'x'}, c2), /命令输出已丢弃/);
});

test('terminal：list/read 免审批，send/open 走审批且停止后不执行', async () => {
    const host = {list: () => [{id: 't1', label: '我的终端', shell: 'bash'}], open: async (shell, opts) => ({id: 't1', shell: 'bash'}), send: async () => {}, close: async () => {}};
    const {handlers, log} = makeRun({host});
    assert.equal(await handlers.terminal({action: 'list'}, rctx()), '内置终端（1 个）：\n- t1（我的终端 · bash · 运行中）\n读输出用 terminal read（默认只返回上次之后的新增；tail 看最后 N 行）；写入用 terminal send（自动回车并带回新输出）。');
    assert.equal(log.termList.length, 1, 'list 要走后端 TermList（本地 + 后端合并）');
    assert.equal(log.approved.length, 0, 'list 是只读，不该问');

    const out = await handlers.terminal({action: 'open'}, rctx());
    assert.equal(log.approved.length, 1, 'open 要审批');
    assert.match(out, /已创建终端：t1（bash）/);

    const halted = makeRun({host, halted: true});
    assert.match(await halted.handlers.terminal({action: 'send', id: 't1', text: 'ls\n'}, rctx()), /用户已停止生成，未写入终端/);

    const denied = makeRun({host, decision: {approved: false, denied: true, rule: 'R3'}});
    assert.match(await denied.handlers.terminal({action: 'close', id: 't1'}, rctx()), /被项目权限规则禁止，未执行（规则 R3）/);
});

test('terminal：缺 action / 缺 id / 未知 action 各有明确拒绝', async () => {
    const host = {list: () => [{id: 't1', label: '我的终端', shell: 'bash'}], open: async () => ({}), send: async () => {}, close: async () => {}};
    const {handlers} = makeRun({host});
    await assert.rejects(() => handlers.terminal({}, rctx()), /action 不能为空/);
    await assert.rejects(() => handlers.terminal({action: 'send'}, rctx()), /id 不能为空/);
    await assert.rejects(() => handlers.terminal({action: 'nope', id: 't1'}, rctx()), /未知的 action：nope/);
    const noHost = makeRun({host: null});
    await assert.rejects(() => noHost.handlers.terminal({action: 'list'}, rctx()), /当前版本不支持终端操作/);
});

test('terminal send：默认自动回车，noEnter 原样写入', async () => {
    const sent = [];
    const host = {
        list: () => [], open: async () => ({id: 't1', shell: 'bash'}),
        send: async (id, data) => { sent.push(data); }, close: async () => {},
    };
    const {handlers} = makeRun({host});
    // 模型只给命令文本：自动补一个 \r
    const out = await handlers.terminal({action: 'send', id: 't1', text: 'echo hi'}, rctx());
    assert.equal(sent[0], 'echo hi\r');
    assert.match(out, /已回车执行/);
    // 多行文本逐行回车（换行统一成 \r，等同每行按一次 Enter）
    await handlers.terminal({action: 'send', id: 't1', text: 'a\nb'}, rctx());
    assert.equal(sent[1], 'a\rb\r');
    // 已经带换行的不重复补
    await handlers.terminal({action: 'send', id: 't1', text: 'ls\n'}, rctx());
    assert.equal(sent[2], 'ls\r');
    // noEnter：原样写入（控制键 / 半截输入），不回车也不等待
    const rawOut = await handlers.terminal({action: 'send', id: 't1', text: '\u001b[A', noEnter: true}, rctx());
    assert.equal(sent[3], '\u001b[A');
    assert.match(rawOut, /未回车/);
});

// 假终端流：只有追加，TermRead 按 since/maxChars 切（与 Go 侧增量口径一致）
function fakeTermStream(initial = 'boot\r\n$ ') {
    const stream: any = { text: initial, sent: [], reads: [] };
    stream.TermRead = async (id, maxChars, since) => {
        stream.reads.push({maxChars, since});
        const total = stream.text.length;
        if (since < 0) {
            const start = Math.max(0, total - maxChars);
            return {id, shell: 'bash', cwd: '', text: stream.text.slice(start), truncated: start > 0,
                exited: false, exitCode: 0, bytes: total, start, end: total, missed: 0, busy: false};
        }
        const start = Math.max(0, Math.min(since, total));
        const end = Math.min(total, start + maxChars);
        return {id, shell: 'bash', cwd: '', text: stream.text.slice(start, end), truncated: false,
            exited: false, exitCode: 0, bytes: total, start, end, missed: 0, busy: false};
    };
    stream.host = {
        list: () => [], open: async () => ({id: 't1', shell: 'bash'}),
        send: async (id, data) => { stream.sent.push(data); stream.text += data.replace(/\r/g, '') + '\r\nok\r\n'; },
        close: async () => {},
    };
    return stream;
}

test('terminal send/read：游标增量——send 带回新输出，read 只返回新增，tail 看整屏', async () => {
    const stream = fakeTermStream();
    const {handlers} = makeRun({host: stream.host, termRead: stream.TermRead});

    // 首次 read 没有游标：给尾部一屏作上下文（'boot\r\n$ ' 共 8 字节）
    const first = await handlers.terminal({action: 'read', id: 't1'}, rctx());
    assert.match(first, /boot/);
    assert.match(first, /读取 0→8 \/ 总 8/);

    // send（waitMs 给个小值避免真等 1.2s）：自动回车 + 带回本次新增输出
    const sent = await handlers.terminal({action: 'send', id: 't1', text: 'echo hi', waitMs: 60}, rctx());
    assert.equal(stream.sent[0], 'echo hi\r');
    assert.match(sent, /已回车执行/);
    assert.match(sent, /读取 8→21 \/ 总 21/);
    assert.match(sent, /ok/);
    assert.doesNotMatch(sent, /boot/, 'send 只带回新增，不重放旧输出');

    // 再 read：自游标以来没变化 → 明说无新增（不重放尾巴）
    const idle = await handlers.terminal({action: 'read', id: 't1'}, rctx());
    assert.match(idle, /无新增输出/);
    assert.doesNotMatch(idle, /ok/);

    // 新输出出现后 read 只返回增量
    stream.text += 'more\r\n';
    const delta = await handlers.terminal({action: 'read', id: 't1'}, rctx());
    assert.match(delta, /读取 21→27 \/ 总 27/);
    assert.match(delta, /more/);
    assert.doesNotMatch(delta, /boot/);

    // 另一个会话各自读各自的增量（游标按会话隔离）
    const other = await handlers.terminal({action: 'read', id: 't1'}, ctx('s2'));
    assert.match(other, /读取 0→27 \/ 总 27/);

    // 显式 tail：看整屏最后 2 行，并把游标推进到流末尾
    const tail = await handlers.terminal({action: 'read', id: 't1', tail: 2}, rctx());
    assert.match(tail, /按行取最后 2 行/);
    assert.match(tail, /more/);
    const afterTail = await handlers.terminal({action: 'read', id: 't1'}, rctx());
    assert.match(afterTail, /无新增输出/);
});

test('terminal read：maxChars 之后还有未读会明说，下次 read 接着读', async () => {
    const stream = fakeTermStream('');
    const {handlers} = makeRun({host: stream.host, termRead: stream.TermRead});
    await handlers.terminal({action: 'read', id: 't1'}, rctx()); // 建游标（总 0）
    stream.text = 'A'.repeat(500);
    const first = await handlers.terminal({action: 'read', id: 't1', maxChars: 200}, rctx());
    assert.match(first, /读取 0→200 \/ 总 500/);
    assert.match(first, /后面还有 300 字节未读/);
    const second = await handlers.terminal({action: 'read', id: 't1', maxChars: 400}, rctx());
    assert.match(second, /读取 200→500 \/ 总 500/);
    assert.doesNotMatch(second, /未读/);
});

// ---- P1：起进程前的 Git 守卫闸（规则真源在 tools/hooks/git-guard.mjs，这里测接线）----
const blockedVerdict = {allowed: false, action: 'blocked', category: 'blocked', message: 'Git 守卫拦截（命中规则：git checkout）'};
const unavailableVerdict = {allowed: false, action: 'unavailable', category: 'node_missing', message: 'Git 守卫不可用（node_missing）'};

test('run_command：守卫拦截 → 进程零启动、审批照旧发生过、留痕 guard-blocked', async () => {
    const gated = makeRun({gitGuard: async () => blockedVerdict});
    const c = rctx();
    const out = await gated.handlers.run_command({command: 'git checkout -- a.txt'}, c);
    assert.equal(gated.log.ran.length, 0, '守卫拦截后绝不再 AIRunShellCommand');
    assert.equal(gated.log.wg, 0, '守卫拦截后连 wipe-guard 基线都不取（没写就没风险）');
    assert.equal(c.toolMessage.activityStatus, 'guard-blocked');
    assert.match(out, /命中规则：git checkout/);
    assert.equal(gated.log.approved.length, 1, '闸在审批之后：用户点同意也拦，但不跳过原审批');
});

test('run_command：守卫不可用（缺 Node / 超时）同样零启动', async () => {
    const gated = makeRun({gitGuard: async () => unavailableVerdict});
    const c = rctx();
    const out = await gated.handlers.run_command({command: 'git restore x'}, c);
    assert.equal(gated.log.ran.length, 0);
    assert.equal(c.toolMessage.activityStatus, 'guard-unavailable');
    assert.match(out, /node_missing/);
});

test('run_command：守卫判定期间用户按停止 → 依然零启动', async () => {
    let calls = 0;
    const gated = makeRun({halted: () => (calls += 1) > 1, gitGuard: async () => ({allowed: true, action: 'skipped'})});
    const out = await gated.handlers.run_command({command: 'npm test'}, rctx());
    assert.match(out, /用户已停止生成，命令未执行/);
    assert.equal(gated.log.ran.length, 0, '异步等待期间的停止也要拦住');
});

test('run_command：守卫放行才起进程，且命令原文按最终值送检', async () => {
    const seen = [];
    const gated = makeRun({gitGuard: async (...args) => { seen.push(args); return {allowed: true, action: 'allow'}; }});
    await gated.handlers.run_command({command: 'npm test', cwd: 'sub'}, rctx());
    assert.deepEqual(seen[0], ['/w', '/w', 'run_command', 'npm test'], '送检的是真正要执行的命令与工作目录');
    assert.equal(gated.log.ran.length, 1);
});

test('background_command：守卫拦截 → 作业零启动且留痕', async () => {
    const gated = makeBg({gitGuard: async () => blockedVerdict});
    const c = bctx();
    const out = await gated.handlers.background_command({command: 'git checkout -- a.txt'}, c);
    assert.equal(gated.log.started.length, 0, '守卫拦截后不得 AICommandStart');
    assert.equal(c.toolMessage.activityStatus, 'guard-blocked');
    assert.match(out, /命中规则：git checkout/);
});

test('background_command：子代理沙箱档同样过守卫（沙箱不是免检）', async () => {
    const gated = makeBg({sandbox: {mode: 'workspace-write', workspaceRoot: '/w'}, gitGuard: async () => blockedVerdict});
    const out = await gated.handlers.background_command({command: 'git restore --worktree x'}, bctx());
    assert.equal(gated.log.started.length, 0);
    assert.match(out, /命中规则：git checkout/);
});
