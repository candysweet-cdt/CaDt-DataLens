// ai-tool-failure-guard.test.ts：工具失败熔断 + 循环检测的纯函数测试。
// 覆盖：错误签名归一、失败桶（同类累加 / 换参数有一次探测放行 / 成功清零 / 会话隔离 / 阈值开关）、
// 参数校验类错误的放行与升级（B）、环境码桶（忽略 scope）、结果签名与归一、参数语义归一、
// 探测放行节奏、观察类与参数兜底、被拦计数（blockedCount）与文案。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ENV_ERROR_CODES,
    EXTERNAL_TOOL_PREFIXES,
    IDENTICAL_CALL_EXEMPT,
    OBSERVE_TOOLS,
    TOOL_FAILURE_GUARD_DEFAULTS,
    TOOL_PARAM_DEFAULTS,
    TOOL_PARAM_REGISTERED,
    canonicalizeToolArgs,
    createToolFailureGuard,
    envFailureCode,
    isObserveTool,
    isRepeatGuardExempt,
    isSelfCorrectableToolError,
    normalizeToolError,
    normalizeToolResult,
    paramKeyOf,
    resolveToolFailureMax,
    toolAttachedMediaSignature,
    toolCallFingerprint,
    toolPageStateSignature,
    toolCallSignature,
    toolErrorText,
    toolFailureGiveupText,
    toolFailureScope,
    toolFailureToastText,
    toolFailureToolResultText,
    toolRepeatResultText,
    toolResultFailure,
} from '../../../src/ai/chat/ai-tool-failure-guard.ts';
import {snapshotRecovery} from '../../../src/ai/tools/isolation-failure.ts';
import {AI_TOOL_DEFS} from '../../../src/ai/tools/ai-tool-defs.ts';
import type {ToolArgumentIssue} from '../../../src/ai/tools/ai-tool-contract.ts';
import {AI_READ_MAX_CHARS} from '../../../src/ai/tools/ai-file-tools.ts';
import {SEARCH_DEFAULT_LIMIT} from '../../../src/ai/tools/ai-search-advanced.ts';

const EDIT_ERR = '未找到 oldString，请先 read_file 并逐字复制（注意缩进与换行）';
const MAX = TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
const REPEAT = TOOL_FAILURE_GUARD_DEFAULTS.maxRepeatResultCalls;
const PARAM_CAP = TOOL_FAILURE_GUARD_DEFAULTS.maxRepeatParamCalls;

// —— normalizeToolError ——

test('normalizeToolError: 抹掉数字与引号内容，只留错误类型骨架', () => {
    const a = normalizeToolError('未找到 oldString：第 150 行附近 "foo-bar"');
    const b = normalizeToolError('未找到 oldString：第 310 行附近 "totally-different"');
    assert.equal(a, b, '行号与引号内的具体值不应影响错误签名');
});

test('normalizeToolError: 同类错误文本（带工具执行失败前缀）归一后相同', () => {
    assert.equal(
        normalizeToolError('工具执行失败：未找到 oldString，请先 read_file 并逐字复制（注意缩进与换行）'),
        normalizeToolError(EDIT_ERR),
    );
});

test('normalizeToolError: 不同错误类型签名不同', () => {
    assert.notEqual(
        normalizeToolError(EDIT_ERR),
        normalizeToolError('oldString 多处命中（3 处），请提供更长的唯一上下文'),
    );
});

// —— toolFailureScope ——

test('toolFailureScope: 按工具 + 路径分桶，命令工具按命令分桶', () => {
    assert.equal(toolFailureScope('edit_file', {path: 'D:\\repo\\a.js'}), 'edit_file|D:/repo/a.js');
    assert.notEqual(toolFailureScope('edit_file', {path: 'a.js'}), toolFailureScope('edit_file', {path: 'b.js'}));
    assert.notEqual(toolFailureScope('run_command', {command: 'npm test'}), toolFailureScope('run_command', {command: 'npm build'}));
    assert.equal(toolFailureScope('list_dir', {}), 'list_dir');
});

test('toolFailureScope: 浏览器/终端目标键（selector/text/id）进 scope，不同目标不并桶', () => {
    assert.notEqual(
        toolFailureScope('browser_click', {selector: '#a'}),
        toolFailureScope('browser_click', {selector: '#b'}),
        '不同元素的点击失败不能并进同一个失败桶（5 次不同目标就误熔断）',
    );
    assert.notEqual(
        toolFailureScope('browser_click', {text: '登录'}),
        toolFailureScope('browser_click', {text: '注册'}),
    );
    assert.notEqual(
        toolFailureScope('terminal', {id: 't1'}),
        toolFailureScope('terminal', {id: 't2'}),
    );
    assert.equal(toolFailureScope('browser_click', {selector: '#a'}), 'browser_click|#a');
});

test('toolFailureScope: propose_patch 按补丁内容分桶（否则所有补丁共用一个桶）', () => {
    const a = toolFailureScope('propose_patch', {patch: '*** Begin Patch\nA'});
    const b = toolFailureScope('propose_patch', {patch: '*** Begin Patch\nB'});
    assert.match(a, /^propose_patch\|h:[0-9a-f]{8}$/);
    assert.notEqual(a, b);
    assert.equal(toolFailureScope('propose_patch', {}), 'propose_patch');
});

// —— 失败桶状态机 ——

test('稳定错误码区分确定性拒绝和暂时变化，创建工具与子代理分别记账', () => {
    for (const name of ['spawn_agent', 'worktree_manage']) {
        const spawn = name === 'spawn_agent';
        const args = spawn ? {isolation: 'worktree', provider: 'snapshot'} : {action: 'create', provider: 'snapshot'};
        for (const code of ['SNAPSHOT_FILE_TOO_LARGE', 'SNAPSHOT_LINK', 'SNAPSHOT_SPECIAL_FILE',
            'SNAPSHOT_READ_DENIED', 'SNAPSHOT_ENTRY_LIMIT', 'SNAPSHOT_TOTAL_LIMIT', 'SNAPSHOT_CHANGED']) {
            const guard = createToolFailureGuard();
            const message = snapshotRecovery('未启动隔离任务：[' + code + '] test', spawn);
            assert.ok(message.includes('stage=snapshot_preflight'));
            assert.ok(message.includes(code === 'SNAPSHOT_CHANGED' ? 'retryable=yes' : 'retryable=no'));
            guard.recordCall(name, args, spawn ? null : message, spawn ? new Error(message) : null, 's');
            assert.equal(!!guard.checkCall(name, {...args, name: 'changed'}, 's'), code !== 'SNAPSHOT_CHANGED');
            assert.equal(guard.checkCall(name, {...args, provider: 'auto'}, 's'), null);
            assert.equal(guard.checkCall(name, args, 's2'), null);
        }
    }
    assert.match(snapshotRecovery('工具执行失败：创建子代理隔离 worktree 失败：未启动隔离任务：不支持硬链接、特殊文件或超过 16 MiB 的文件：a.exe', true), /SNAPSHOT_REJECTED/);
    assert.equal(snapshotRecovery('普通异常 [SNAPSHOT_LINK]', true), '');
    assert.equal(toolResultFailure('worktree_manage', '【worktree:error】WORKTREE_ADD：创建失败'), 'code WORKTREE_ADD');
});

test('明确不可重试只拦原参数，切换目标仍可调用，重置不串会话', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'a'};
    guard.recordCall('search_text', args, toolErrorText('DENY', '拒绝', false), null, 's');
    assert.equal(guard.checkCall('search_text', args, 's')?.blockedCount, 1);
    assert.equal(guard.checkCall('search_text', {path: 'b'}, 's'), null);
    assert.equal(guard.checkCall('search_text', args, 't'), null);
    guard.reset('s');
    guard.recordCall('search_text', args, toolErrorText('BUSY', '暂时不可用', true), null, 's');
    assert.equal(guard.checkCall('search_text', args, 's'), null);
    assert.equal(canonicalizeToolArgs('spawn_agent', {isolation: 'none', provider: 'auto'}), canonicalizeToolArgs('spawn_agent', {}));
});

test('子代理快照预检失败立即拦同后端重试，换任务无效，允许改后端、普通派单和其他会话', () => {
    const guard = createToolFailureGuard();
    const args = {isolation: 'worktree', provider: 'snapshot', task: '菜单'};
    const err = new Error('创建子代理隔离 worktree 失败：未启动隔离任务：不支持硬链接、特殊文件或超过 16 MiB 的文件：build/bin/test.exe');
    guard.recordCall('spawn_agent', args, null, err, 's');
    const hit = guard.checkCall('spawn_agent', {...args, name: '切换', task: '停止'}, 's');
    assert.equal(hit?.count, 1);
    assert.equal(hit?.blockedCount, 1);
    assert.ok(!hit?.probe);
    assert.equal(guard.checkCall('spawn_agent', {...args, provider: 'auto'}, 's'), null);
    assert.equal(guard.checkCall('spawn_agent', {isolation: 'none'}, 's'), null);
    assert.equal(guard.checkCall('spawn_agent', args, 'other'), null);
    guard.reset('s');
    guard.recordCall('spawn_agent', args, null, new Error('创建子代理隔离 worktree 失败：未启动隔离任务：文件有变化'), 's');
    assert.equal(guard.checkCall('spawn_agent', args, 's'), null);
    assert.ok(toolResultFailure('spawn_agent', toolFailureToolResultText()));
});

test('同类失败累加到阈值后 checkCall 熔断：换参先给一次探测，再换参一律硬拦', () => {
    const guard = createToolFailureGuard();
    // 每次换 oldString：循环桶各自独立，只有失败桶在累加（现有能力，不能被合并掉）
    for (let i = 0; i < MAX - 1; i += 1) {
        guard.recordCall('edit_file', {path: 'a.ts', oldString: 'x' + i}, null, new Error(EDIT_ERR), 's1');
    }
    assert.equal(guard.checkCall('edit_file', {path: 'a.ts', oldString: 'x9'}, 's1'), null);
    guard.recordCall('edit_file', {path: 'a.ts', oldString: 'x9'}, null, new Error(EDIT_ERR), 's1');
    // A：参数变了先探测放行一次——硬拦发生在执行前，探测是「改正参数」唯一能被执行到的通道
    const probe = guard.checkCall('edit_file', {path: 'a.ts', oldString: 'x10'}, 's1');
    assert.ok(probe);
    assert.equal(probe.kind, 'failure');
    assert.equal(probe.probe, true);
    assert.equal(probe.count, MAX);
    assert.equal(probe.blockedCount, 0, '探测不计被拦次数');
    assert.match(String(probe.lastSig), /oldstring/);
    // 探测仍失败 → 额度用完，之后同 scope 换什么参数都硬拦
    guard.recordCall('edit_file', {path: 'a.ts', oldString: 'x10'}, null, new Error(EDIT_ERR), 's1');
    const hit = guard.checkCall('edit_file', {path: 'a.ts', oldString: 'x11'}, 's1');
    assert.ok(hit);
    assert.equal(hit.probe, undefined);
    assert.equal(hit.blockedCount, 1);
});

test('同参数失败达阈值直接硬拦，不消耗换参探测额度', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {path: 'a.js', oldString: 'x'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's1');
    const hit = guard.checkCall('edit_file', args, 's1');
    assert.ok(hit);
    assert.equal(hit.probe, undefined);
    assert.equal(hit.blockedCount, 1);
});

test('换参探测放行后成功即清零，后续调用不再被拦', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('edit_file', {path: 'a.js', oldString: 'x' + i}, null, new Error(EDIT_ERR), 's1');
    }
    const probe = guard.checkCall('edit_file', {path: 'a.js', oldString: 'fixed'}, 's1');
    assert.equal(probe && probe.probe, true);
    guard.recordCall('edit_file', {path: 'a.js', oldString: 'fixed'}, '写入成功', null, 's1');
    assert.equal(guard.checkCall('edit_file', {path: 'a.js', oldString: 'fixed'}, 's1'), null);
    assert.deepEqual(guard.stats(), []);
});

test('错误类型改变则重新计数', () => {
    const guard = createToolFailureGuard();
    guard.recordCall('edit_file', {path: 'a.js'}, null, new Error(EDIT_ERR), 's1');
    guard.recordCall('edit_file', {path: 'a.js'}, null, new Error(EDIT_ERR), 's1');
    guard.recordCall('edit_file', {path: 'a.js'}, null, new Error('oldString 多处命中（3 处），请提供更长的唯一上下文'), 's1');
    assert.equal(guard.checkCall('edit_file', {path: 'a.js'}, 's1'), null);
});

test('不同路径 / 不同会话互不干扰', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', {path: 'a.js'}, null, new Error(EDIT_ERR), 's1');
    assert.ok(guard.checkCall('edit_file', {path: 'a.js'}, 's1'));
    assert.equal(guard.checkCall('edit_file', {path: 'b.js'}, 's1'), null);
    assert.equal(guard.checkCall('edit_file', {path: 'a.js'}, 's2'), null);
});

test('成功后清零，可重新尝试', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', {path: 'a.js'}, null, new Error(EDIT_ERR), 's1');
    assert.ok(guard.checkCall('edit_file', {path: 'a.js'}, 's1'));
    guard.recordCall('edit_file', {path: 'a.js'}, '写入成功', null, 's1');
    assert.equal(guard.checkCall('edit_file', {path: 'a.js'}, 's1'), null);
});

// —— B：参数校验类错误（改参数就能过）——

const ARG_ERR = (endLine) => new Error('endLine（' + endLine + '）不能小于 startLine（2717）');

test('isSelfCorrectableToolError: 参数校验类错误识别（行范围倒置 / 缺必填 / 非 JSON）', () => {
    assert.equal(isSelfCorrectableToolError(ARG_ERR(1790)), true);
    assert.equal(isSelfCorrectableToolError('缺少必填参数：oldString（参数名区分大小写）。工具未执行。'), true);
    assert.equal(isSelfCorrectableToolError('工具调用参数不是合法 JSON，本次「read_file」未执行。'), true);
    assert.equal(isSelfCorrectableToolError('offset/limit 与 startLine/endLine 不能混用：字符分页用 offset+limit'), true);
    assert.equal(isSelfCorrectableToolError(EDIT_ERR), false, 'oldString 未找到是同一堵墙，照常记账');
    assert.equal(isSelfCorrectableToolError('路径不在工作区内'), false);
});

test('参数校验类错误不计入失败熔断：改正参数后照常执行', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 2; i += 1) {
        guard.recordCall('read_file', {path: 'a.css', startLine: 2717, endLine: 1800 + i}, null, ARG_ERR(1800 + i), 's1');
    }
    assert.deepEqual(guard.stats(), [], '可自纠错误不进失败桶');
    assert.equal(guard.checkCall('read_file', {path: 'a.css', startLine: 2717, endLine: 2790}, 's1'), null);
});

test('同一 scope 连续犯参数校验错误到阈值后升级，且改对的调用仍给一次探测放行', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('read_file', {path: 'a.css', startLine: 2717, endLine: 1800 + i}, null, ARG_ERR(1800 + i), 's1');
    }
    const fixed = {path: 'a.css', startLine: 2717, endLine: 2790};
    const probe = guard.checkCall('read_file', fixed, 's1');
    assert.ok(probe);
    assert.equal(probe.probe, true, '第 6 次改对参数必须执行得到，不能直接拦');
    const block = guard.checkCall('read_file', fixed, 's1');
    assert.ok(block && !block.probe, '额度已用：同参数再调直接硬拦');
});

test('环境码失败（DENY）不享受换参探测：换参数绕不过那堵墙', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const deny = toolErrorText('DENY', '路径不在工作区内');
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('read_file', {path: 'outside-' + i + '.css'}, deny, null, 's1');
    }
    const hit = guard.checkCall('read_file', {path: 'another.css'}, 's1');
    assert.ok(hit);
    assert.equal(hit.probe, undefined);
});

test('自定义阈值与 reset', () => {
    const guard = createToolFailureGuard({maxAttempts: 1});
    guard.recordCall('edit_file', {path: 'a.js'}, null, new Error(EDIT_ERR), 's1');
    assert.ok(guard.checkCall('edit_file', {path: 'a.js'}, 's1'));
    guard.reset();
    assert.equal(guard.checkCall('edit_file', {path: 'a.js'}, 's1'), null);
    assert.deepEqual(guard.stats(), []);
    assert.deepEqual(guard.loopStats(), []);
});

test('阈值 0（关闭）时不记账、不拦截', () => {
    const guard = createToolFailureGuard({maxAttempts: 0});
    const args = {path: 'a.js'};
    for (let i = 0; i < 10; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's1');
    assert.equal(guard.checkCall('edit_file', args, 's1'), null);
    assert.deepEqual(guard.stats(), []);
    assert.deepEqual(guard.loopStats(), []);
});

test('maxAttempts 传 getter：实时读配置，改阈值立即生效', () => {
    let configured = 5;
    const guard = createToolFailureGuard({maxAttempts: () => configured});
    // 每次换 oldString：只让失败桶累加，避免循环桶的探测先一步命中
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('edit_file', {path: 'a.js', oldString: 'x' + i}, null, new Error(EDIT_ERR), 's1');
    }
    assert.equal(guard.checkCall('edit_file', {path: 'a.js', oldString: 'z'}, 's1'), null, '阈值 5 时 3 次不拦');
    configured = 3;
    const hit = guard.checkCall('edit_file', {path: 'a.js', oldString: 'z'}, 's1');
    assert.ok(hit, '改成 3 后立即拦截');
    assert.equal(hit.kind, 'failure');
    configured = 0;
    assert.equal(guard.checkCall('edit_file', {path: 'a.js', oldString: 'z'}, 's1'), null, '关掉后立即放行');
});

test('reset 清三态：失败桶 / 循环桶 / 被拦计数', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {path: 'a.js'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's1');
    assert.ok(guard.checkCall('edit_file', args, 's1'));
    guard.reset();
    assert.equal(guard.checkCall('edit_file', args, 's1'), null);
    assert.deepEqual(guard.stats(), []);
    assert.deepEqual(guard.loopStats(), []);
    // 重置后第一次被拦必须是「第 1 次」，否则阶梯（1 通知 / 3 弹卡）会整体前移
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's1');
    const hit = guard.checkCall('edit_file', args, 's1');
    assert.equal(hit && hit.blockedCount, 1);
});

test('reset 带 sessionId 只清该会话（并行会话的账不能被别的会话起轮抹掉）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {path: 'a.js'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's1');
    for (let i = 0; i < 3; i += 1) guard.recordCall('edit_file', args, null, new Error(EDIT_ERR), 's2');
    assert.ok(guard.checkCall('edit_file', args, 's1'));
    assert.ok(guard.checkCall('edit_file', args, 's2'));
    guard.reset('s1');
    assert.equal(guard.checkCall('edit_file', args, 's1'), null, 's1 的账已清');
    assert.ok(guard.checkCall('edit_file', args, 's2'), 's2 正在跑的账必须保留');
});

// —— 结果型失败 ——

const FFMPEG_RESULT = '命令：ffmpeg -i x.mp4\nShell：Git Bash · 退出码：127 · 用时：639 ms\nstderr：\n[mov @ 0x1] Invalid stream specifier: fg';

test('toolResultFailure: 非零退出码返回签名，零退出码与其他工具放行', () => {
    assert.ok(toolResultFailure('run_command', FFMPEG_RESULT));
    assert.equal(toolResultFailure('run_command', '命令：ls\nShell：Git Bash · 退出码：0 · 用时：12 ms\n（无输出）'), null);
    assert.equal(toolResultFailure('read_file', FFMPEG_RESULT), null, '非 run_command 不看结果文本');
    assert.equal(toolResultFailure('run_command', {code: 127}), null, '非字符串结果不判定');
    assert.equal(toolResultFailure('run_command', '没有退出码的一段文本'), null);
});

test('toolResultFailure: 同命令同类报错签名相同，不同报错签名不同', () => {
    const again = FFMPEG_RESULT.replace('0x1', '0x2').replace('639', '785');
    assert.equal(toolResultFailure('run_command', FFMPEG_RESULT), toolResultFailure('run_command', again));
    const other = '命令：ffmpeg\nShell：Git Bash · 退出码：1 · 用时：10 ms\nstderr：\nNo such file or directory';
    assert.notEqual(toolResultFailure('run_command', FFMPEG_RESULT), toolResultFailure('run_command', other));
    const sameTextOtherCode = FFMPEG_RESULT.replace('退出码：127', '退出码：1');
    assert.notEqual(toolResultFailure('run_command', FFMPEG_RESULT), toolResultFailure('run_command', sameTextOtherCode),
        '退出码不同应视为不同类失败（127 参数错误 vs 1 通用错误）');
});

test('run_command 失败熔断只拦同一条命令，别的命令不受影响', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {command: 'node build-a.js'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('run_command', args, FFMPEG_RESULT, null, 's1');
    assert.equal(guard.checkCall('run_command', args, 's1')!.kind, 'failure', '同一条命令达阈值应被拦');
    assert.equal(guard.checkCall('run_command', {command: 'node build-b.js'}, 's1'), null, '换别的命令不受影响');
    assert.equal(guard.checkCall('run_command', {command: 'node build-a.js --verbose'}, 's1'), null, '命令文本变了就是另一个失败桶');
});

test('toolResultFailure: 有 stderr 才计失败，且取第一个非空行做错误类', () => {
    // 实测误熔断（session-mxxgsw59zwbmo）：复合命令以最后一段的退出码为准，grep -c 零匹配 exit 1
    const poll = '命令：wc -l a.jsonl; grep -c "fail" a.jsonl\nShell：Git Bash · 退出码：1 · 用时：12 ms\nstdout：\n68 a.jsonl\n0';
    assert.equal(toolResultFailure('run_command', poll), null, '无 stderr 的非零退出只是退出码数据，不算失败');
    const grepNoFile = '命令：grep -c fail a.jsonl\nShell：Git Bash · 退出码：1 · 用时：9 ms\nstderr：\ngrep: a.jsonl: No such file or directory';
    assert.match(String(toolResultFailure('run_command', grepNoFile)), /no such file or directory/,
        'stderr 正文要进签名，不能被「stderr：」后的换行吃掉');
    assert.match(String(toolResultFailure('run_command', FFMPEG_RESULT)), /invalid stream specifier/);
});

test('无 stderr 的非零退出不触成熔断（重复交给循环桶兜底）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {command: 'wc -l a.jsonl; grep -c "fail" a.jsonl'};
    const result = (n: number) => '命令：wc -l a.jsonl; grep -c "fail" a.jsonl\nShell：Git Bash · 退出码：1 · 用时：12 ms\nstdout：\n' + n + ' a.jsonl\n0';
    for (let i = 0; i < 6; i += 1) guard.recordCall('run_command', args, result(40 + i), null, 's1');
    assert.equal(guard.checkCall('run_command', args, 's1'), null, '退出码只是数据的轮询不得累计成失败熔断');
});

test('toolResultFailure: 统一前缀与补丁形态', () => {
    assert.equal(toolResultFailure('search_text', toolErrorText('DENY', '路径不在工作区范围')), 'code DENY');
    assert.equal(toolResultFailure('ocr', toolErrorText('NO_BACKEND', '当前版本不支持')), 'code NO_BACKEND');
    assert.equal(toolResultFailure('propose_patch', '【patch:error】code=PATCH_HUNK_CONFLICT retryable=yes\nx'),
        'code PATCH_HUNK_CONFLICT');
    assert.equal(toolResultFailure('propose_patch', '【patch:result】mode=atomic applied=0 skipped=0 added=0 removed=0'),
        'patch no-apply');
    assert.equal(toolResultFailure('propose_patch',
        '【patch:result】mode=partial applied=0 skipped=0 added=0 removed=0 unselected=2'), null,
    '用户取消勾选不算失败');
    assert.equal(toolResultFailure('propose_patch',
        '【patch:result】mode=partial applied=0 skipped=0 added=0 removed=0 unselected=2\n失败：x.js（写入失败）'),
    'patch no-apply', '同时有文件真的失败时不能因为 unselected 就放过');
    assert.equal(toolResultFailure('propose_patch',
        '【patch:result】mode=atomic applied=1 skipped=0 added=1 removed=0\nPATCH_ROLLBACK_FAILED'), 'patch rollback-failed');
    assert.equal(toolResultFailure('propose_patch', '【patch:preview】dry_run=yes files=2 applicable=2'), null);
    assert.equal(toolResultFailure('propose_patch', '【patch:result】mode=atomic applied=2 skipped=0'), null);
});

test('toolErrorText: 前缀 + 原文照搬，retryable 只影响文案', () => {
    const text = toolErrorText('DENY', '路径不在工作区范围');
    assert.match(text, /^【tool:error】code=DENY retryable=no\n路径不在工作区范围$/);
    assert.match(toolErrorText('PATCH_IO', 'x', true), /retryable=yes/);
});

test('结果型失败连续记录可达熔断阈值（修复 ffmpeg 循环盲区）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {command: 'ffmpeg -i x.mp4 out.mp4'};
    for (let i = 0; i < 4; i += 1) {
        const sig = toolResultFailure('run_command', FFMPEG_RESULT);
        assert.ok(sig);
        guard.recordCall('run_command', args, FFMPEG_RESULT, null, 's1');
    }
    const hit = guard.checkCall('run_command', args, 's1');
    assert.ok(hit, '非零退出连发应触发熔断');
    assert.equal(hit.kind, 'failure');
    assert.ok(hit.count >= 3);
});

// —— 环境码桶：换参数撞同一堵墙 ——

test('环境码失败忽略 scope：换 query / 换 path 仍累加到同一桶', () => {
    assert.ok(ENV_ERROR_CODES.has('DENY'));
    const guard = createToolFailureGuard();
    for (let i = 0; i < MAX; i += 1) {
        guard.recordCall('search_text', {path: 'p' + i, query: 'q' + i}, toolErrorText('DENY', '路径不在工作区范围'), null, 's1');
    }
    const hit = guard.checkCall('search_text', {path: 'another', query: 'another'}, 's1');
    assert.ok(hit, '换参数撞同一堵墙必须能熔断');
    assert.equal(hit.kind, 'failure');
    assert.equal(hit.count, MAX);
    assert.match(String(hit.lastSig), /路径不在工作区范围/);
});

test('环境码成功清零：A 拒 4 次 → B 成功 → C 再拒 1 次不熔断', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < MAX - 1; i += 1) {
        guard.recordCall('search_text', {path: 'a' + i}, toolErrorText('DENY', '路径不在工作区范围'), null, 's1');
    }
    guard.recordCall('search_text', {path: 'ok'}, '命中 3 处', null, 's1');
    guard.recordCall('search_text', {path: 'c'}, toolErrorText('DENY', '路径不在工作区范围'), null, 's1');
    assert.equal(guard.checkCall('search_text', {path: 'd'}, 's1'), null, '墙可能早就通了，不能拿旧账误熔断');
});

test('retryable=no 的确定性失败仍计数（只影响文案）', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < MAX; i += 1) {
        guard.recordCall('ocr', {path: 'p' + i}, toolErrorText('NO_BACKEND', '当前版本不支持', false), null, 's1');
    }
    assert.ok(guard.checkCall('ocr', {path: 'z'}, 's1'));
});

test('envFailureCode: 只认环境码', () => {
    assert.equal(envFailureCode('code DENY'), 'DENY');
    assert.equal(envFailureCode('code PATCH_HUNK_CONFLICT'), '');
    assert.equal(envFailureCode('exit 127 fail'), '');
    assert.equal(envFailureCode(''), '');
});

// —— 签名 ——

test('toolCallSignature: 同输入同签名，键序不同同签名', () => {
    const a = toolCallSignature('edit_file', {path: 'a.ts', oldString: 'x', newString: 'y'}, '', 'ok');
    const b = toolCallSignature('edit_file', {newString: 'y', oldString: 'x', path: 'a.ts'}, '', 'ok');
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{8}$/);
});

test('toolCallSignature: 仅耗时 / 内存地址不同 → 同签名；实质不同 → 异签名', () => {
    const base = toolCallSignature('run_command', {command: 'npm test'}, '', '退出码：0 · 用时：12 ms\n[mov @ 0x1] ok');
    const noisy = toolCallSignature('run_command', {command: 'npm test'}, '', '退出码：0 · 用时：785 ms\n[mov @ 0x2] ok');
    assert.equal(base, noisy);
    assert.notEqual(base, toolCallSignature('run_command', {command: 'npm test'}, '', '退出码：0\n全部通过 12 个用例'));
    assert.notEqual(base, toolCallSignature('run_command', {command: 'npm test'}, 'exit 1', '退出码：0 · 用时：12 ms'));
});

test('toolCallSignature: 非字符串结果与循环引用都不抛错', () => {
    assert.match(toolCallSignature('mcp__x', {q: 1}, '', {content: [{type: 'text', text: 'hi'}]}), /^[0-9a-f]{8}$/);
    assert.match(toolCallSignature('mcp__x', {q: 1}, '', null), /^[0-9a-f]{8}$/);
    const cyclic: any = {a: 1};
    cyclic.self = cyclic;
    assert.match(toolCallSignature('mcp__x', {q: 1}, '', cyclic), /^[0-9a-f]{8}$/);
});

test('normalizeToolResult: 不抹长十六进制串（git hash 是唯一区分项）', () => {
    const sha = '3f2a9b8c7d6e5f4a3b2c1d0e9f8a7b6c0d1e2f3a';
    const a = normalizeToolResult('commit ' + sha + '\n作者：a');
    const b = normalizeToolResult('commit 0000000000000000000000000000000000000000\n作者：a');
    assert.ok(a.includes(sha), 'commit hash 必须保留');
    assert.notEqual(a, b, '不同 commit 不能归一成同结果');
});

test('normalizeToolResult: 只抹地址形态的 0x，不抹颜色常量与时间戳', () => {
    assert.equal(
        normalizeToolResult('[mov @ 0x1] boom'),
        normalizeToolResult('[mov @ 0x2] boom'),
        '@ 0x… 是每次都会变的内存地址',
    );
    assert.notEqual(normalizeToolResult('color: 0xFF0000'), normalizeToolResult('color: 0x00FF00'),
        '颜色常量是内容，抹掉会把改过的文件判成没变（误拦）');
    assert.notEqual(normalizeToolResult('ts=2026-12-08T01:00:00Z ok'), normalizeToolResult('ts=2026-12-08T02:00:00Z ok'),
        '时间戳变了说明内容变了：宁可漏检也不要误拦');
});

test('normalizeToolResult: 8–11 位 0x 数值是内容（ARGB / CRC32 / 短 hash），12 位以上才当地址', () => {
    assert.notEqual(normalizeToolResult('color: 0xFF0000FF'), normalizeToolResult('color: 0x00FF00FF'),
        '8 位 ARGB 颜色是内容，抹掉会把改过的文件判成没变（误拦）');
    assert.notEqual(normalizeToolResult('crc=0x9e3779b1'), normalizeToolResult('crc=0x85ebca77'),
        '32 位校验值 / 8 位短 hash 是内容');
    assert.equal(normalizeToolResult('ptr 0x7ffdeadbeefc'), normalizeToolResult('ptr 0x7fffffffffff'),
        '12 位以上是 64 位指针形态，每次都变');
});

test('normalizeToolResult: 只抹结果头的 `· 用时：`，正文里的「用时：」是数据', () => {
    assert.equal(
        normalizeToolResult('Shell：Git Bash · 退出码：0 · 用时：12 ms'),
        normalizeToolResult('Shell：Git Bash · 退出码：0 · 用时：785 ms'),
        'run_command 结果头的耗时段必须抹掉，否则每次结果都不同',
    );
    assert.notEqual(
        normalizeToolResult('基准：统计 用时：120 ms / 用时：340 ms'),
        normalizeToolResult('基准：统计 用时：1000 ms / 用时：340 ms'),
        '正文里的耗时是数据，抹掉会把两次不同输出判同（误拦）',
    );
});

test('normalizeToolResult: 只归一噪声空白，缩进与换行结构是内容', () => {
    assert.equal(normalizeToolResult('a  b\r\nc  '), normalizeToolResult('a b\nc'),
        '行内多空格、CRLF、行尾空格都是噪声');
    assert.notEqual(normalizeToolResult('a\n    b'), normalizeToolResult('a\n b'),
        '缩进改动是内容改动（只改缩进的文件必须能感知）');
    assert.notEqual(normalizeToolResult('a\n\nb'), normalizeToolResult('a\nb'),
        '空行增减也是内容');
});

test('toolCallSignature: 前 64 KB 相同、之后不同 → 不同签名（大文件改动必须能感知）', () => {
    const head = 'a'.repeat(70 * 1024);
    const a = toolCallSignature('read_file', {path: 'big.ts'}, '', head + 'TAIL-1');
    const b = toolCallSignature('read_file', {path: 'big.ts'}, '', head + 'TAIL-2');
    assert.notEqual(a, b, '截断签名会把 4000 字之后的改动判成同结果（P0 误拦）');
});

// —— 参数语义归一 ——

test('canonicalizeToolArgs: 默认值补齐让 {path} 与 {path, offset, limit} 同指纹', () => {
    assert.equal(
        canonicalizeToolArgs('read_file', {path: 'a.ts'}),
        canonicalizeToolArgs('read_file', {path: 'a.ts', offset: 0, limit: 65536}),
    );
    assert.equal(
        toolCallFingerprint('read_file', {path: 'a.ts'}),
        toolCallFingerprint('read_file', {path: 'a.ts', offset: 0, limit: 65536}),
    );
});

test('canonicalizeToolArgs: startLine+endLine 时 offset/limit 被忽略', () => {
    assert.equal(
        canonicalizeToolArgs('read_file', {path: 'a.ts', startLine: 1, endLine: 50}),
        canonicalizeToolArgs('read_file', {path: 'a.ts', startLine: 1, endLine: 50, offset: 9, limit: 9}),
    );
});

test('canonicalizeToolArgs: 路径归一（反斜杠 / ./ / 尾斜杠 / 盘符大小写）', () => {
    const a = canonicalizeToolArgs('list_dir', {path: './frontend/src/'});
    assert.equal(a, canonicalizeToolArgs('list_dir', {path: 'frontend/src'}));
    assert.equal(
        canonicalizeToolArgs('read_file', {path: 'D:\\repo\\a.ts'}),
        canonicalizeToolArgs('read_file', {path: 'd:/repo/a.ts'}),
    );
});

test('paramKeyOf: 超长指纹走全串哈希，尾部不同即不同桶键', () => {
    const head = 'x'.repeat(2500);
    const a = paramKeyOf(toolCallFingerprint('edit_file', {path: 'a.ts', oldString: head + 'AAA'}));
    const b = paramKeyOf(toolCallFingerprint('edit_file', {path: 'a.ts', oldString: head + 'BBB'}));
    assert.match(a, /^h:[0-9a-f]{8}$/);
    assert.notEqual(a, b, '前 2000 字符相同、尾部不同不能被截断成同参数');
});

test('read_reference：默认参数与显式相同，分页、正文和一次性新编号不误并', () => {
    const ref = 'R0123456789abcdef';
    const key = (other: object) => canonicalizeToolArgs('read_reference', {ref, ...other});
    assert.equal(key({}), key({view: 'summary', offset: 0, limit: 2000}));
    for (const other of [{view: 'content'}, {offset: 1}, {limit: 1}, {ref: 'R0000000000000000'}]) {
        assert.notEqual(key({}), key(other));
    }
});

test('TOOL_PARAM_REGISTERED 覆盖 AI_TOOL_DEFS 全部带参工具（漏登记 = 静默漏检）', () => {
    const defs: any = AI_TOOL_DEFS;
    const withParams = Object.keys(defs).filter((name) => {
        const params = defs[name] && defs[name].parameters;
        return params && params.properties && Object.keys(params.properties).length > 0;
    });
    assert.ok(withParams.length > 50, '工具定义读取正常');
    for (const name of withParams) {
        assert.ok(TOOL_PARAM_REGISTERED.has(name),
            '新增工具 ' + name + ' 必须在 TOOL_PARAM_REGISTERED 里登记（无默认值也要显式列出）');
    }
    // 反向：登记表里不许有拼错的工具名（否则守卫会以为某个真工具已登记）
    for (const name of TOOL_PARAM_REGISTERED) {
        assert.ok(defs[name], '登记表里的 ' + name + ' 不在 AI_TOOL_DEFS 中（拼写漂移？）');
    }
});

test('TOOL_PARAM_DEFAULTS 的字面量必须等于执行体的真源常量（防止改值后静默漂移）', () => {
    assert.equal((TOOL_PARAM_DEFAULTS.read_file as any).limit, AI_READ_MAX_CHARS,
        'read_file 默认 limit 必须引用 AI_READ_MAX_CHARS 的值');
    assert.equal((TOOL_PARAM_DEFAULTS.search_text as any).limit, SEARCH_DEFAULT_LIMIT,
        'search_text 默认 limit 必须等于 SEARCH_DEFAULT_LIMIT');
    assert.equal((TOOL_PARAM_DEFAULTS.search_text as any).outputMode, 'content',
        '执行体默认 outputMode 是 content（normalizeSearchOptions）');
});

test('toolFailureScope: 只在 80 字符后才不同的深路径不能被并进同一个失败桶', () => {
    const base = 'frontend/src/ai/' + 'very-long-directory/'.repeat(5);
    const a = toolFailureScope('edit_file', {path: base + 'a.ts'});
    const b = toolFailureScope('edit_file', {path: base + 'b.ts'});
    assert.notEqual(a, b, '深路径并桶会让「改 5 个文件各错 1 次」被误熔断');
    assert.equal(toolFailureScope('edit_file', {path: 'D:\\repo\\a.js'}), 'edit_file|D:/repo/a.js');
});

// —— 结果层：探测放行 ——

test('结果重复：3 次同结果 → 第 4 次探测放行 → 第 5 次硬拦', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'a.ts', offset: 0};
    for (let i = 0; i < REPEAT; i += 1) guard.recordCall('read_file', args, '同样的正文', null, 's1');
    const probe = guard.checkCall('read_file', args, 's1');
    assert.ok(probe);
    assert.equal(probe.kind, 'repeat-result');
    assert.equal(probe.probe, true, '第 4 次必须是探测放行，不能直接拦');
    assert.equal(probe.blockedCount, 0, '探测不计被拦次数');
    guard.recordCall('read_file', args, '同样的正文', null, 's1');
    const blocked = guard.checkCall('read_file', args, 's1');
    assert.ok(blocked);
    assert.equal(blocked.probe, undefined);
    assert.equal(blocked.blockedCount, 1);
});

test('探测结果变化 → 结果计数与探测标记一起重置', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'a.ts'};
    for (let i = 0; i < REPEAT; i += 1) guard.recordCall('read_file', args, '旧正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.probe, true);
    guard.recordCall('read_file', args, '文件被别的会话改了', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1'), null, '世界变了就该放行');
});

test('写类工具成功后清该会话循环桶', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < 3; i += 1) guard.recordCall('read_file', {path: 'a.ts'}, '正文', null, 's1');
    guard.recordCall('edit_file', {path: 'a.ts', oldString: 'a', newString: 'b'}, '已修改', null, 's1');
    assert.equal(guard.checkCall('read_file', {path: 'a.ts'}, 's1'), null);
});

test('别的工具插入不重置循环桶（带间隔的循环也要抓得住）', () => {
    const guard = createToolFailureGuard();
    const args = {query: 'foo', path: ''};
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('search_text', args, '同样的 N 条命中', null, 's1');
        guard.recordCall('read_file', {path: 'x.ts'}, '正文', null, 's1');
    }
    const probe = guard.checkCall('search_text', args, 's1');
    assert.ok(probe, '被 read_file 隔开也必须能检出（session-mxddwwej2tys9 的形态）');
    assert.equal(probe.probe, true);
});

// —— 观察类与参数兜底 ——

test('观察类工具同参数结果在变，不被参数兜底误杀（且 paramCount 真的被重置）', () => {
    assert.ok(OBSERVE_TOOLS.has('read_file'));
    const guard = createToolFailureGuard();
    const args = {path: 'a.ts'};
    for (let i = 0; i < PARAM_CAP + 4; i += 1) guard.recordCall('read_file', args, '第 ' + i + ' 版正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1'), null, 'git status 类观察不该被「同参数 8 次」拦');
    // 只断言「不拦」会假绿（repeat-params 对观察类本来就不生效）——必须钉住计数确实归 1
    assert.equal(guard.loopStats()[0].paramCount, 1, '结果变化必须把 paramCount 重置为 1');
});

test('观察类补名单：页面/终端观察口与清单类工具结果在变时参数计数重置', () => {
    for (const name of [
        'browser_snapshot', 'hidden_browser_read', 'terminal', 'browser_wait',
        'session_list', 'schedule_list', 'cognition_status',
        'memory_list', 'skill_list', 'preference_list', 'reminder_list', 'env_list',
    ]) {
        assert.ok(isObserveTool(name), name + ' 须是观察类（结果随状态变化）');
    }
    const guard = createToolFailureGuard();
    // 页面加载中反复快照是标准用法：文本在变就该重置参数计数、绝不被③拦
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('browser_snapshot', {}, '页面快照第 ' + i + ' 版', null, 's1');
    }
    assert.equal(guard.checkCall('browser_snapshot', {}, 's1'), null,
        '快照结果在变不许被参数兜底误拦');
    assert.equal(guard.loopStats()[0].paramCount, 1, '结果变化必须把 paramCount 重置为 1');
});

test('浏览器动作：返回文本恒定但页面在变，不触发重复调用探测', () => {
    const guard = createToolFailureGuard();
    const args = {key: 'Enter'};
    const text = '已派发按键：Enter';
    // 连按回车确认：每次页面状态都不同（弹窗关闭/翻页/提交），文本却恒定
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('browser_press_key', args, text, null, 's1',
            undefined, {title: '页 ' + i, url: 'https://e.com/p' + i});
    }
    assert.equal(guard.checkCall('browser_press_key', args, 's1'), null,
        '页面在变就是每次都有新信息，连按回车不许拦');
});

test('浏览器动作：同参数同结果连调不触发重复探测（页面指纹只到 title/url，SPA 会误判）', () => {
    // 2026-12-15 实测：uni-app hash 路由表单三次提交「确定提交」，URL/title 始终不变，
    // 返回文本恒为「已点击：SPAN（确定提交）」，中间夹着 type/evaluate/wait 仍攒成 3 次同签名
    // → 第 4 次探测、第 5 次硬拦。动作类与 MCP/插件同口径：只豁免 ②③，①照常。
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {text: '确定提交'};
    const text = '已点击：SPAN（确定提交）';
    const samePage = {title: '数据表单', url: 'http://127.0.0.1:5173/#/pages/form/index?id=110'};
    for (let i = 0; i < REPEAT + 2; i += 1) {
        guard.recordCall('browser_click', args, text, null, 's1', undefined, samePage);
        // 中间穿插其它成功动作（同一表单轮里的输入 / 脚本 / 等待）
        guard.recordCall('browser_type', {selector: 'input:nth-of-type(1)', text: 'SF35' + i}, '已填入：INPUT', null, 's1', undefined, samePage);
        guard.recordCall('browser_evaluate', {script: 'click()'}, '脚本结果：clicked', null, 's1', undefined, samePage);
        guard.recordCall('browser_wait', {text: '表单提交成功'}, '已满足等待条件（12ms）。', null, 's1', undefined, samePage);
    }
    assert.equal(guard.checkCall('browser_click', args, 's1'), null,
        '同一按钮跨多轮业务重复点击是正常操作，不许探测或硬拦');
    assert.deepEqual(guard.loopStats(), [], '浏览器动作类不进循环桶');
    // 失败熔断 ① 保留：同目标连续报错照样熔断
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('browser_click', args, null, new Error('未找到元素'), 's1');
    }
    const hit = guard.checkCall('browser_click', args, 's1');
    assert.ok(hit && hit.kind === 'failure', '浏览器动作失败仍走 ① 失败熔断');
});

test('toolPageStateSignature: 页面指纹口径（状态同则同、异则异、无状态为空）', () => {
    assert.equal(
        toolPageStateSignature({title: 'T', url: 'https://e.com'}),
        toolPageStateSignature({title: 'T', url: 'https://e.com'}),
    );
    assert.notEqual(
        toolPageStateSignature({title: 'T', url: 'https://e.com/a'}),
        toolPageStateSignature({title: 'T', url: 'https://e.com/b'}),
    );
    assert.match(toolPageStateSignature({title: 'T', url: 'https://e.com'}), /^page:[0-9a-f]{8}$/);
    assert.equal(toolPageStateSignature(null), '');
    assert.equal(toolPageStateSignature(undefined), '');
    assert.equal(toolPageStateSignature({}), '');
    assert.equal(toolPageStateSignature(''), '');
    // 混入签名：缺省第六参时与旧口径逐字一致（老调用方零漂移）
    const base = toolCallSignature('browser_press_key', {key: 'Enter'}, '', '已派发按键：Enter');
    assert.equal(toolCallSignature('browser_press_key', {key: 'Enter'}, '', '已派发按键：Enter', undefined, undefined), base);
    assert.notEqual(
        toolCallSignature('browser_press_key', {key: 'Enter'}, '', '已派发按键：Enter', undefined, {title: 'T', url: 'https://e.com'}),
        base,
    );
});

test('截图类工具：返回文本恒定但图片在变，不触发重复调用探测', () => {
    assert.ok(OBSERVE_TOOLS.has('browser_screenshot'), '截图与 read_image 同形态，须是观察类');
    assert.ok(OBSERVE_TOOLS.has('app_control'), 'app_control screenshot 动作同形态');
    const guard = createToolFailureGuard();
    const text = '截图已捕获并作为图片附加到对话（下一轮请求模型可见）。';
    const shot = (data: string) => [{role: 'user', content: '[浏览器截图]', images: [{mime: 'image/png', data}]}];
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('browser_screenshot', {}, text, null, 's1', shot('img-data-' + i));
    }
    assert.equal(guard.checkCall('browser_screenshot', {}, 's1'), null,
        '每张图都不同就是每次都有新信息，连截不许拦');
    assert.equal(guard.loopStats()[0].paramCount, 1, '图在变时参数计数须重置（观察类口径）');
});

test('桌面 MCP 截图：mcp__ 前缀豁免重复检测（图变与同图都不拦），观察类判定保留', () => {
    assert.equal(isObserveTool('mcp__windows__Screenshot'), true, '桌面 Screenshot 与浏览器截图同形态');
    assert.equal(isObserveTool('mcp__windows__Snapshot'), true, '桌面 Snapshot 同形态');
    assert.equal(isObserveTool('mcp__windows__Observe'), true);
    assert.equal(isObserveTool('mcp__windows__AppRead'), true);
    assert.equal(isObserveTool('mcp__windows__Click'), false, '只认两个截图工具，不放宽其它桌面工具');
    assert.equal(isObserveTool('mcp__other__Screenshot'), false, '只认 windows 服务器的截图工具');
    const guard = createToolFailureGuard();
    const name = 'mcp__windows__Screenshot';
    const text = '截图已保存到 C:\\tmp\\shot.png（画面已随本条结果附在对话里）';
    const shot = (data: string) => [{role: 'user', content: '[桌面截图画面]', images: [{mime: 'image/png', data}]}];
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall(name, {}, text, null, 's1', shot('desktop-img-' + i));
    }
    assert.equal(guard.checkCall(name, {}, 's1'), null, '外部工具前缀豁免 ②③，同参数连截不拦');
    assert.deepEqual(guard.loopStats(), [], 'mcp__ 前缀不进循环桶（不再靠观察类重置计数）');
    // 同图也不再走拦截：对黑盒工具，「同结果」无法区分「原地打转」与「外部状态未变」
    const same = shot('desktop-same');
    for (let i = 0; i < REPEAT; i += 1) guard.recordCall(name, {}, text, null, 's1', same);
    assert.equal(guard.checkCall(name, {}, 's1'), null, '同图连截同样不拦');
});

test('截图类工具：图片真的完全相同（静态页面反复截）仍走探测拦截', () => {
    const guard = createToolFailureGuard();
    const text = '截图已捕获并作为图片附加到对话（下一轮请求模型可见）。';
    const same = [{role: 'user', content: '[浏览器截图]', images: [{mime: 'image/png', data: 'same-bytes'}]}];
    for (let i = 0; i < REPEAT; i += 1) {
        guard.recordCall('browser_screenshot', {}, text, null, 's1', same);
    }
    const probe = guard.checkCall('browser_screenshot', {}, 's1');
    assert.ok(probe);
    assert.equal(probe.kind, 'repeat-result');
    assert.equal(probe.probe, true, '同图第 4 次先探测放行');
    guard.recordCall('browser_screenshot', {}, text, null, 's1', same);
    const blocked = guard.checkCall('browser_screenshot', {}, 's1');
    assert.ok(blocked);
    assert.equal(blocked.probe, undefined, '同图第 5 次硬拦——不给截图开无条件豁免口子');
});

test('toolAttachedMediaSignature: 内容指纹口径（图同则同、图异则异、无媒体为空）', () => {
    const msg = (data: string) => ({role: 'user', images: [{mime: 'image/png', data}]});
    assert.equal(toolAttachedMediaSignature([msg('AAA')]), toolAttachedMediaSignature([msg('AAA')]));
    assert.notEqual(toolAttachedMediaSignature([msg('AAA')]), toolAttachedMediaSignature([msg('AAB')]));
    assert.match(toolAttachedMediaSignature([msg('AAA')]), /^media:image\/png:[0-9a-f]{8}$/);
    // 图片对象数组与消息数组同口径；视频走 videos
    assert.equal(
        toolAttachedMediaSignature([{mime: 'image/png', data: 'AAA'}]),
        toolAttachedMediaSignature([msg('AAA')]),
    );
    assert.match(toolAttachedMediaSignature([{videos: [{mime: 'video/mp4', data: 'VVV'}]}]), /^media:video\/mp4:/);
    // 无 data 时退化为落盘引用；取不到媒体一律空串（签名回到旧口径）
    assert.match(toolAttachedMediaSignature([{images: [{mime: 'image/png', file: 'images/x.png'}]}]), /ref:images\/x\.png/);
    assert.equal(toolAttachedMediaSignature([]), '');
    assert.equal(toolAttachedMediaSignature(null), '');
    assert.equal(toolAttachedMediaSignature([{role: 'user', content: '纯文本'}]), '');
    // 混入签名：缺省第五参时与旧口径逐字一致（老调用方零漂移）
    const base = toolCallSignature('browser_screenshot', {}, '', '截图已捕获');
    assert.equal(toolCallSignature('browser_screenshot', {}, '', '截图已捕获', []), base);
    assert.notEqual(toolCallSignature('browser_screenshot', {}, '', '截图已捕获', [msg('AAA')]), base);
});

test('非观察类同参数第 9 次命中参数兜底', () => {
    const guard = createToolFailureGuard();
    const args = {text: 'hello', targetLang: 'zh-CN'};
    for (let i = 0; i < PARAM_CAP; i += 1) guard.recordCall('translate_text', args, '译文 ' + i, null, 's1');
    const hit = guard.checkCall('translate_text', args, 's1');
    assert.ok(hit);
    assert.equal(hit.kind, 'repeat-params');
    assert.equal(hit.count, PARAM_CAP);
});

test('run_command 结果驱动：同命令轮询结果在变不被 ③ 参数兜底误拦', () => {
    assert.ok(isObserveTool('run_command'), 'run_command 与观察类同口径：结果在变就是有新信息');
    const guard = createToolFailureGuard();
    const args = {command: 'wc -l a.jsonl; grep -c "fail" a.jsonl'};
    const result = (n: number) => '命令：wc -l a.jsonl; grep -c "fail" a.jsonl\nShell：Git Bash · 退出码：1 · 用时：12 ms\nstdout：\n' + n + ' a.jsonl\n0';
    for (let i = 0; i < PARAM_CAP + 4; i += 1) guard.recordCall('run_command', args, result(40 + i), null, 's1');
    assert.equal(guard.checkCall('run_command', args, 's1'), null, '轮询进度超过 8 次不得被 ③ 误拦');
    assert.equal(guard.loopStats()[0].paramCount, 1, '结果变化必须把 paramCount 重置为 1');
});

test('run_command 同命令同结果仍被 ② 拦（结果在变才放行）', () => {
    const guard = createToolFailureGuard();
    const args = {command: 'cat log.txt'};
    for (let i = 0; i < REPEAT; i += 1) guard.recordCall('run_command', args, '相同的日志正文', null, 's1');
    const probe = guard.checkCall('run_command', args, 's1');
    assert.ok(probe && probe.probe, '同结果第 4 次先探测放行');
    guard.recordCall('run_command', args, '相同的日志正文', null, 's1');
    const hit = guard.checkCall('run_command', args, 's1');
    assert.ok(hit && !hit.probe && hit.kind === 'repeat-result', '同结果第 5 次硬拦');
});

test('豁免名单只作用于循环桶，失败桶照常累加', () => {
    assert.ok(IDENTICAL_CALL_EXEMPT.has('wait_agent'));
    assert.ok(IDENTICAL_CALL_EXEMPT.has('browser_wait'), 'browser_wait 与 wait_agent 同为等待语义');
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('wait_agent', {timeoutSec: 30}, '仍然在跑', null, 's1');
    }
    assert.equal(guard.checkCall('wait_agent', {timeoutSec: 30}, 's1'), null, '等待类重复调用不拦');
    assert.deepEqual(guard.loopStats(), [], '豁免工具不进循环桶');
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('wait_agent', {timeoutSec: 30}, null, new Error('等待超时'), 's1');
    }
    assert.equal(guard.checkCall('wait_agent', {timeoutSec: 30}, 's1')!.kind, 'failure');
});

// —— 外部工具（MCP / 插件）豁免重复检测、保留失败熔断（2026-12-13） ——

test('isRepeatGuardExempt: 等待类 / 外部工具前缀 / terminal 只读', () => {
    assert.deepEqual([...EXTERNAL_TOOL_PREFIXES], ['mcp__', 'plugin__']);
    for (const name of ['mcp__windows__Wait', 'mcp__windows__WaitFor', 'mcp__other__anything', 'plugin__foo']) {
        assert.equal(isRepeatGuardExempt(name), true, name + ' 是外部工具，豁免 ②③');
    }
    for (const name of ['check_command', 'wait_agent', 'check_gen', 'timer_list', 'agent_tree', 'browser_wait']) {
        assert.equal(isRepeatGuardExempt(name), true, name + ' 是等待类，豁免 ②③');
    }
    for (const name of ['browser_navigate', 'browser_click', 'browser_type', 'browser_press_key',
        'browser_scroll', 'browser_hover', 'browser_select', 'browser_evaluate', 'browser_close']) {
        assert.equal(isRepeatGuardExempt(name), true, name + ' 是浏览器动作类，豁免 ②③');
    }
    for (const name of ['browser_snapshot', 'browser_screenshot', 'hidden_browser_read']) {
        assert.equal(isRepeatGuardExempt(name), false, name + ' 是观察口，保留重复检测');
    }
    assert.equal(isRepeatGuardExempt('terminal', {action: 'read'}), true, '读终端尾巴是观察口');
    assert.equal(isRepeatGuardExempt('terminal', {action: 'send'}), false, '往终端发命令是动作，不豁免');
    assert.equal(isRepeatGuardExempt('terminal'), false, '缺 action 不猜语义');
    for (const name of ['read_file', 'run_command', 'write_file', 'app_control']) {
        assert.equal(isRepeatGuardExempt(name), false, name + ' 不在豁免面');
    }
});

test('观察口 browser_snapshot：同参数同文本仍走探测拦截（未豁免）', () => {
    const guard = createToolFailureGuard();
    const args = {};
    const text = '页面：同一页 — https://e.com/same';
    for (let i = 0; i < REPEAT; i += 1) {
        guard.recordCall('browser_snapshot', args, text, null, 's1');
    }
    const probe = guard.checkCall('browser_snapshot', args, 's1');
    assert.ok(probe);
    assert.equal(probe.kind, 'repeat-result');
    assert.equal(probe.probe, true, '同快照第 4 次先探测放行');
    guard.recordCall('browser_snapshot', args, text, null, 's1');
    const blocked = guard.checkCall('browser_snapshot', args, 's1');
    assert.ok(blocked);
    assert.equal(blocked.probe, undefined, '同快照第 5 次硬拦');
});

test('MCP 工具：同参数同结果连调不被 ②③ 拦，也不进循环桶', () => {
    const guard = createToolFailureGuard();
    const args = {seconds: 2};
    const text = '已等待 2 秒。';
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('mcp__windows__Wait', args, text, null, 's1');
    }
    assert.equal(guard.checkCall('mcp__windows__Wait', args, 's1'), null,
        '桌面 Wait 返回恒定是设计语义，不许被重复检测拦');
    assert.deepEqual(guard.loopStats(), [], '外部工具不进循环桶');
});

test('插件工具：同 MCP 口径豁免重复检测', () => {
    const guard = createToolFailureGuard();
    const args = {q: 1};
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('plugin__demo__poll', args, '状态未变', null, 's1');
    }
    assert.equal(guard.checkCall('plugin__demo__poll', args, 's1'), null);
    assert.deepEqual(guard.loopStats(), []);
});

test('MCP 工具：失败熔断 ① 仍照常生效（豁免只针对 ②③）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {name: '某个窗口'};
    for (let i = 0; i < 3; i += 1) {
        guard.recordCall('mcp__windows__Act', args, null, new Error('未找到目标窗口'), 's1');
    }
    const hit = guard.checkCall('mcp__windows__Act', args, 's1');
    assert.ok(hit, '外部工具连续同类失败仍要熔断');
    assert.equal(hit.kind, 'failure');
    // 换参数仍给一次探测（A 通道对外部工具一视同仁）
    const probe = guard.checkCall('mcp__windows__Act', {name: '另一个窗口'}, 's1');
    assert.ok(probe && probe.probe === true, '换参探测对 MCP 工具同样生效');
});

test('terminal：只读动作连续读取不被拦，发送/关闭动作仍参与检测', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < PARAM_CAP + 4; i += 1) {
        guard.recordCall('terminal', {action: 'read', id: 't1'}, '（无新输出）', null, 's1');
    }
    assert.equal(guard.checkCall('terminal', {action: 'read', id: 't1'}, 's1'), null,
        '等终端输出期间反复读是标准用法');
    assert.deepEqual(guard.loopStats(), [], '只读动作不进循环桶');
    // send 是动作：同参数同结果连写 REPEAT 次后按原节奏探测 → 硬拦
    const send = {action: 'send', id: 't1', text: 'npm test\\r'};
    for (let i = 0; i < REPEAT; i += 1) {
        guard.recordCall('terminal', send, '已写入终端', null, 's1');
    }
    const probe = guard.checkCall('terminal', send, 's1');
    assert.ok(probe);
    assert.equal(probe.kind, 'repeat-result');
    assert.equal(probe.probe, true, '动作类维持原节奏：第 4 次先探测');
});

// —— 被拦计数（接管卡的触发依据） ——

test('blockedCount 只在硬拦时递增', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'a.ts'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('read_file', args, '正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 0, '探测不计');
    guard.recordCall('read_file', args, '正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 1);
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 2);
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 3);
});

test('DENY 换参数场景仍能累积到 3 次被拦（否则接管卡永不出现）', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < MAX; i += 1) {
        guard.recordCall('search_text', {query: 'q' + i}, toolErrorText('DENY', '路径不在工作区范围'), null, 's1');
    }
    assert.equal(guard.checkCall('search_text', {query: 'a'}, 's1')!.blockedCount, 1);
    assert.equal(guard.checkCall('search_text', {query: 'b'}, 's1')!.blockedCount, 2);
    assert.equal(guard.checkCall('search_text', {query: 'c'}, 's1')!.blockedCount, 3);
});

test('resetBlocked 只清该会话；无参清全部', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'a.ts'};
    for (let i = 0; i < 3; i += 1) guard.recordCall('read_file', args, '正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 0, '探测不算被拦');
    guard.recordCall('read_file', args, '正文', null, 's1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 1);
    guard.resetBlocked('s2');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 2, '别的会话不受影响');
    guard.resetBlocked('s1');
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 1, '继续观察后重新从 1 计');
    guard.resetBlocked();
    assert.equal(guard.checkCall('read_file', args, 's1')!.blockedCount, 1);
});

// —— 文案 ——

test('toolFailureGiveupText: 含路径、次数、原始原因与换策略指引', () => {
    const text = toolFailureGiveupText('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, {count: 3, sig: '未找到 oldstring'});
    assert.match(text, /frontend\/src\/core\/ui\/tooltip\.ts/);
    assert.match(text, /连续失败 3 次/);
    assert.match(text, /未找到 oldstring/);
    assert.match(text, /禁止再用相同或相近的参数重试/);
    assert.match(text, /read_file/);
    assert.match(text, /write_file/);
});

test('toolFailureGiveupText: read_file 熔断给只读出路，不出现 oldString / write_file', () => {
    const text = toolFailureGiveupText('read_file', {path: 'README.md'}, {count: 5, sig: '不能同时全填'});
    assert.match(text, /read_file/);
    assert.match(text, /startLine\+endLine/);
    assert.match(text, /code_outline/);
    assert.match(text, /停止本轮/);
    assert.doesNotMatch(text, /oldString/);
    assert.doesNotMatch(text, /write_file/);
    // 浏览器工具同理：出路是重新快照，不是改文件
    const b = toolFailureGiveupText('browser_click', {selector: '#a'}, {count: 5, sig: '需要唯一可见且可用的目标'});
    assert.match(b, /browser_snapshot/);
    assert.doesNotMatch(b, /oldString|write_file/);
});

test('toolFailureGiveupText: propose_patch 分支保留「改用逐文件修改」的知识', () => {
    const text = toolFailureGiveupText('propose_patch', {patch: 'x'}, {count: 5, sig: 'patch hunk_conflict'});
    assert.match(text, /write_file \/ edit_file 逐文件修改/);
    assert.match(text, /不要重复提交同一补丁/);
});

test('toolFailureGiveupText: run_command 给命令向出路，不复用 edit_file 的 oldString 指引', () => {
    const text = toolFailureGiveupText('run_command', {command: 'wc -l a.jsonl; grep -c fail a.jsonl'},
        {count: 5, sig: 'exit 1 grep:<file>: no such file'});
    assert.match(text, /退出码/);
    assert.match(text, /stdout \/ stderr/);
    assert.match(text, /换别的命令不受影响/);
    assert.match(text, /停止本轮/);
    assert.doesNotMatch(text, /oldString/);
    assert.doesNotMatch(text, /重试这个工具/, 'run_command 熔断按单条命令表述，不能说成封杀整个工具');
});

test('熔断回执直接包含恢复策略，不依赖后续应用消息', () => {
    assert.doesNotMatch(toolFailureToolResultText(), /应用消息/);
    const text = toolFailureGiveupText('spawn_agent', {}, {count: 3, sig: 'SNAPSHOT_LIMIT'});
    assert.match(text, /自行完成.*必须隔离.*报告阻塞/);
    assert.doesNotMatch(text, /isolation=none|强制指令/);
});

test('toolRepeatResultText: 结果型与参数型分开措辞，都极简', () => {
    const resultText = toolRepeatResultText('repeat-result', 4);
    assert.match(resultText, /已执行 4 次、结果完全相同/);
    assert.match(resultText, /不要原样重试/);
    const paramText = toolRepeatResultText('repeat-params', 8);
    assert.match(paramText, /已调用 8 次/);
    assert.ok(resultText.length < 160 && paramText.length < 160);
});

test('重复拦截按失败类型和工具提供恢复策略', () => {
    const failed = toolRepeatResultText('repeat-result', 4, 'edit_file', true);
    assert.match(failed, /重新构造 oldString/);
    const read = toolRepeatResultText('repeat-result', 4, 'read_file', true);
    assert.match(read, /code_outline/);
    assert.doesNotMatch(read, /oldString|write_file|应用消息/);
    assert.match(toolRepeatResultText('repeat-params', 4, 'read_file'), /直接使用已有结果/);
});

test('toolFailureToastText: 简短告知用户熔断与换策略', () => {
    const text = toolFailureToastText('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, {count: 3} as any);
    assert.match(text, /frontend\/src\/core\/ui\/tooltip\.ts/);
    assert.match(text, /连续失败 3 次/);
    assert.match(text, /换策略/);
    assert.ok(text.length < 120, 'toast 文案应简短');
});

// —— 阈值配置 ——

test('resolveToolFailureMax: 缺省回落 5，0 关闭，有效值钳到 3–20', () => {
    assert.equal(resolveToolFailureMax(undefined), 5, '缺省 = 默认 5');
    assert.equal(resolveToolFailureMax(null), 5);
    assert.equal(resolveToolFailureMax(''), 5);
    assert.equal(resolveToolFailureMax('abc'), 5, '非法值回落默认');
    assert.equal(resolveToolFailureMax(0), 0, '显式 0 = 关闭');
    assert.equal(resolveToolFailureMax('0'), 0);
    assert.equal(resolveToolFailureMax(3), 3, '有效最小 3');
    assert.equal(resolveToolFailureMax(2), 3, '低于最小钳到 3');
    assert.equal(resolveToolFailureMax(5), 5);
    assert.equal(resolveToolFailureMax('8'), 8, '数字字符串照常解析');
    assert.equal(resolveToolFailureMax(999), 20, '高于上限钳到 20');
});

// —— 执行前确定性参数错误与读取窗口指纹 ——

const invalidWindowIssue = (fields = ['offset', 'limit', 'startLine']): ToolArgumentIssue => ({
    code: 'READ_WINDOW_CONFLICT',
    category: 'invalid_arguments',
    retryable: true,
    rule: 'read_window_mixed',
    fields,
    message: 'offset/limit 与 startLine/endLine 不能混用',
});

test('read_file 指纹：不同字符分页不合并，等价写法合并，全零行号不吞字符分页', () => {
    const chars = {path: 'a.ts', offset: 8000, limit: 2000};
    assert.equal(
        toolCallFingerprint('read_file', {...chars, startLine: 0, endLine: 0}),
        toolCallFingerprint('read_file', chars),
        '0 占位行号不应改变实际字符窗口',
    );
    assert.notEqual(
        toolCallFingerprint('read_file', chars),
        toolCallFingerprint('read_file', {path: 'a.ts', offset: 10000, limit: 2000}),
        '不同字符页不能并进同一参数桶',
    );
    assert.equal(
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 1, endLine: 50}),
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 1, endLine: 50, offset: 0, limit: 65536}),
    );
    assert.notEqual(
        toolCallFingerprint('read_file', {path: 'a.ts'}),
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 0, endLine: 0, offset: 0, limit: 0}),
        '全零占位当前保持按行读全文，不与字符默认窗口混同',
    );
});

test('recordInvalidCall：前 N 次只校验，超过全局阈值才硬拦；清账后不影响修正调用', () => {
    const guard = createToolFailureGuard({maxAttempts: 5});
    const args = {path: 'a.ts', startLine: 1, offset: 5, limit: 40};
    const issue = invalidWindowIssue();
    for (let i = 1; i <= 5; i += 1) {
        const result = guard.recordInvalidCall('read_file', args, issue, 's1');
        assert.equal(result.count, i);
        assert.equal(result.hit, null, '前 N 次仍按校验失败反馈，不提前升级');
    }
    const blocked = guard.recordInvalidCall('read_file', args, issue, 's1');
    assert.equal(blocked.count, 6);
    assert.equal(blocked.hit.kind, 'failure');
    assert.equal(blocked.hit.count, 6);
    assert.equal(blocked.hit.blockedCount, 1);
    assert.equal(guard.recordInvalidCall('read_file', args, issue, 's1').hit.blockedCount, 2);
    assert.deepEqual(guard.stats(), [], '确定性参数错误不污染普通失败桶');
    assert.equal(guard.checkCall('read_file', {path: 'a.ts'}, 's1'), null,
        '改对的调用继续接受原有守卫，不被旧参数错误拦住');
    guard.clearArgumentErrors('read_file', 's1');
    assert.deepEqual(guard.argumentStats(), []);
    const retried = guard.recordInvalidCall('read_file', args, issue, 's1');
    assert.equal(retried.count, 1);
    assert.equal(retried.hit, null);
});

test('recordInvalidCall：规则、字段、路径和会话隔离，具体值变化仍算同因', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const issue = invalidWindowIssue(['offset', 'limit']);
    const otherRule = invalidWindowIssue(['startLine', 'limit']);
    for (let i = 0; i < 3; i += 1) {
        assert.equal(guard.recordInvalidCall('read_file', {path: 'a.ts', offset: i, limit: 20}, issue, 's1').hit, null);
    }
    const sameCause = guard.recordInvalidCall('read_file', {path: 'a.ts', offset: 99, limit: 30}, issue, 's1');
    assert.ok(sameCause.hit, '只改数值但没消除冲突仍是同因');
    assert.equal(guard.recordInvalidCall('read_file', {path: 'b.ts', offset: 9, limit: 20}, issue, 's1').hit, null,
        '不同目标文件分开计数');
    assert.equal(guard.recordInvalidCall('read_file', {path: 'a.ts', offset: 9, limit: 20}, otherRule, 's1').hit, null,
        '不同违规规则分开计数');
    assert.equal(guard.recordInvalidCall('read_file', {path: 'a.ts', offset: 9, limit: 20}, issue, 's2').hit, null,
        '不同会话分开计数');
});

test('recordInvalidCall：阈值 0 只校验不记账；阈值动态调整立即生效；reset 清理参数账', () => {
    let max = 0;
    const guard = createToolFailureGuard({maxAttempts: () => max});
    const args = {path: 'a.ts', offset: 1, limit: 2};
    const issue = invalidWindowIssue();
    const off = guard.recordInvalidCall('read_file', args, issue, 's1');
    assert.deepEqual(off, {count: 0, hit: null});
    assert.deepEqual(guard.argumentStats(), [], '关闭熔断时仍由契约返回校验错误，但不累计');

    max = 3;
    for (let i = 1; i <= 3; i += 1) guard.recordInvalidCall('read_file', args, issue, 's1');
    assert.ok(guard.recordInvalidCall('read_file', args, issue, 's1').hit);
    max = 10;
    assert.equal(guard.recordInvalidCall('read_file', args, issue, 's1').hit, null,
        '调高阈值后不再提前硬拦');
    max = 3;
    assert.ok(guard.recordInvalidCall('read_file', args, issue, 's1').hit);
    guard.reset('s1');
    assert.deepEqual(guard.argumentStats(), []);
    assert.equal(guard.recordInvalidCall('read_file', args, issue, 's1').count, 1);
});

test('read_file 指纹：startLine+limit 与显式 endLine 等价，0 填充等价于省略', () => {
    assert.equal(
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 10, limit: 5}),
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 10, endLine: 14}),
    );
    assert.equal(
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 10, endLine: 0, offset: 0, limit: 0}),
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 10}),
    );
    // 无效窗口不做归一（不把两类错误合并成同一指纹）
    assert.notEqual(
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 9, endLine: 2}),
        toolCallFingerprint('read_file', {path: 'a.ts', startLine: 2, endLine: 9}),
    );
});

test('isSelfCorrectableToolError：结构化错误码优先于中文文案骨架', () => {
    assert.equal(isSelfCorrectableToolError('【tool:error】code=READ_WINDOW_CONFLICT retryable=yes\nx'), true);
    assert.equal(isSelfCorrectableToolError('code MISSING_REQUIRED'), true);
    assert.equal(isSelfCorrectableToolError('code BROWSER_TARGET_CONFLICT'), true);
    assert.equal(isSelfCorrectableToolError('code DESKTOP_INVALID_PARAM'), true);
    assert.equal(isSelfCorrectableToolError('code DENY'), false);
    assert.equal(
        isSelfCorrectableToolError('【tool:error】code=DENY retryable=no\noffset/limit 与 startLine/endLine 不能混用'),
        false,
        '结构化 code 已给出时不再被正文里的旧骨架带走',
    );
    assert.equal(isSelfCorrectableToolError('工具调用参数不是合法 JSON，本次「read_file」未执行。'), true,
        '无结构化前缀的旧通道仍走骨架表');
});

test('guard.snapshot：只读脱敏快照，不含原始路径/命令，按会话过滤', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const issue = invalidWindowIssue(['offset', 'limit']);
    const args = {path: 'D:/secret-project/a.ts', offset: 1, limit: 2};
    for (let i = 0; i < 3; i += 1) guard.recordInvalidCall('read_file', args, issue, 's1');
    assert.ok(guard.recordInvalidCall('read_file', args, issue, 's1').hit);
    guard.recordCall('run_command', {command: 'cat /etc/passwd'}, null, new Error('命令执行失败'), 's1');

    const snap = guard.snapshot('s1');
    assert.equal(snap.argumentErrors.length, 1);
    const arg = snap.argumentErrors[0];
    assert.equal(arg.tool, 'read_file');
    assert.equal(arg.code, 'READ_WINDOW_CONFLICT');
    assert.equal(arg.rule, 'read_window_mixed');
    assert.deepEqual(arg.fields, ['limit', 'offset']);
    assert.equal(arg.count, 4);
    assert.equal(arg.blocked, 1);
    assert.equal(snap.failureStates.length, 1);
    assert.equal(snap.failureStates[0].tool, 'run_command');
    assert.match(snap.failureStates[0].scopeHash, /^[0-9a-f]{8}$/);
    const text = JSON.stringify(snap);
    assert.doesNotMatch(text, /secret-project|passwd|a\.ts/);
    assert.equal(guard.snapshot('s2').argumentErrors.length, 0);
    assert.equal(guard.argumentStats().length, 1, '快照是只读的，不改变内部计数');
    guard.clearArgumentErrors('read_file', 's1');
    assert.equal(guard.snapshot('s1').argumentErrors.length, 0);
});
