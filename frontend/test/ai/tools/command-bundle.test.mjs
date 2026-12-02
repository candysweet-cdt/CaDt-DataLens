// command-bundle：命令查询与停止（T3-1 从 executeToolInner 的 case 抽出）。
// 这一族的安全边界是**任务树归属**：bg-<序号> 可猜，不校验就等于没有会话隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCommandToolHandlers} from '../../../src/ai/tools/bundles/command-bundle.ts';

function make(opts) {
    const o = opts || {};
    const log = {status: [], stop: [], cursors: new Map(), card: []};
    const handlers = createCommandToolHandlers({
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
    });
    return {handlers, log};
}
const ctx = (id) => ({session: {id}, toolMessage: {}});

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
    const log = {approved: [], started: [], cursors: new Map(), jobs: [], wraps: 0, notified: 0, subs: []};
    const handlers = createCommandToolHandlers({
        backend: {
            AICommandStart: async (cmd, cwd, shell) => { log.started.push({cmd, cwd, shell}); return o.job || {jobId: 'bg-1', shell: 'bash'}; },
            AICommandStartConfined: o.confined || (async (cmd, cwd, mode, root, shell) => {
                log.started.push({cmd, cwd, mode, root, shell});
                return {jobId: 'bg-2', shell: 'bash', sandboxMode: mode, enforcement: 'partial'};
            }),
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
        evaluatePermissionRules: (rules, kind, cmd) => (o.deny ? {decision: 'deny', rule: 'R1'} : {decision: 'pass'}),
        approveCommandForRun: async (...args) => { log.approved.push(args); return o.decision || {approved: true}; },
        toolHalted: () => o.halted === true,
        wipeguardRef: () => (o.noWipeguard ? null : {preCommand: async () => { log.wg = (log.wg || 0) + 1; }}),
        refreshToolWrap: () => { log.wraps += 1; },
        annotateSandboxError: () => {},
        persistApprovalMutation: () => {},
        registerJob: (id, entry) => log.jobs.push({id, entry}),
        notifyBackgroundActivity: () => { log.notified += 1; },
        commandOutput: (id, subs) => { log.subs.push({id, subs}); },
        bgLiveAppend: () => {},
        bgLiveFinish: () => {},
    });
    return {handlers, log};
}
const bctx = () => ({session: {id: 's1'}, toolMessage: {}});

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
    assert.match(await deny.handlers.background_command({command: 'rm -rf /'}, bctx()), /被项目权限规则禁止，未启动（规则 R1）/);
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
    const log = {approved: [], ran: [], wg: 0, post: 0, interrupted: null};
    const handlers = createCommandToolHandlers({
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
        evaluatePermissionRules: () => (o.deny ? {decision: 'deny', rule: 'R2'} : {decision: 'pass'}),
        approveCommandForRun: async (...args) => { log.approved.push(args); return o.decision || {approved: true}; },
        toolHalted: () => o.halted === true,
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
    });
    return {handlers, log};
}
const rctx = () => ({session: {id: 's1'}, toolMessage: {}});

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
    assert.match(await deny.handlers.run_command({command: 'x'}, rctx()), /被项目权限规则禁止，未执行（规则 R2）/);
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
    const host = {list: () => [], open: async (shell, opts) => ({id: 't1', shell: 'bash'}), send: async () => {}, close: async () => {}};
    const {handlers, log} = makeRun({host});
    assert.equal(await handlers.terminal({action: 'list'}, rctx()), 'LIST');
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
    const host = {list: () => [], open: async () => ({}), send: async () => {}, close: async () => {}};
    const {handlers} = makeRun({host});
    await assert.rejects(() => handlers.terminal({}, rctx()), /action 不能为空/);
    await assert.rejects(() => handlers.terminal({action: 'send'}, rctx()), /id 不能为空/);
    await assert.rejects(() => handlers.terminal({action: 'nope', id: 't1'}, rctx()), /未知的 action：nope/);
    const noHost = makeRun({host: null});
    await assert.rejects(() => noHost.handlers.terminal({action: 'list'}, rctx()), /当前版本不支持终端操作/);
});
