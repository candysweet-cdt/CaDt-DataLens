// ai-tool-failure-guard.test.ts：工具连续失败熔断的纯函数测试。
// 覆盖：错误签名归一化抹掉数字/路径/引号、同类失败累加、异类失败重置、
// 会话/路径隔离、成功清零、阈值拦截与提示文本。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    TOOL_FAILURE_GUARD_DEFAULTS,
    createToolFailureGuard,
    normalizeToolError,
    resolveToolFailureMax,
    toolCallFingerprint,
    toolFailureGiveupText,
    toolFailureNotice,
    toolFailureScope,
    toolFailureToastText,
    toolFailureToolResultText,
    toolIdenticalCallText,
    toolIdenticalNotice,
    toolResultFailure,
} from '../../../src/ai/chat/ai-tool-failure-guard.ts';

const EDIT_ERR = '未找到 oldString，请先 read_file 并逐字复制（注意缩进与换行）';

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

// —— 状态机 ——

test('同类失败累加到阈值后 shouldBlock 命中', () => {
    const guard = createToolFailureGuard();
    const args = {path: 'frontend/src/core/ui/tooltip.ts', oldString: 'a', newString: 'b'};
    assert.equal(guard.shouldBlock('edit_file', args, 's1'), null);
    for (let i = 1; i < TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts; i += 1) {
        assert.equal(guard.recordFailure('edit_file', args, EDIT_ERR, 's1'), i);
        assert.equal(guard.shouldBlock('edit_file', args, 's1'), null);
    }
    const last = guard.recordFailure('edit_file', args, EDIT_ERR, 's1');
    assert.equal(last, TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts);
    assert.ok(guard.shouldBlock('edit_file', args, 's1'));
});

test('换 oldString 但错误同类仍累加（模型微调参数绕不过计数）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    guard.recordFailure('edit_file', {path: 'a.js', oldString: 'x = 1'}, EDIT_ERR, 's1');
    guard.recordFailure('edit_file', {path: 'a.js', oldString: 'x = 2'}, EDIT_ERR, 's1');
    assert.equal(guard.shouldBlock('edit_file', {path: 'a.js', oldString: 'x = 3'}, 's1'), null);
    guard.recordFailure('edit_file', {path: 'a.js', oldString: 'x = 3'}, EDIT_ERR, 's1');
    assert.ok(guard.shouldBlock('edit_file', {path: 'a.js', oldString: 'x = 4'}, 's1'));
});

test('错误类型改变则重新计数', () => {
    const guard = createToolFailureGuard();
    guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1');
    guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1');
    const count = guard.recordFailure('edit_file', {path: 'a.js'}, 'oldString 多处命中（3 处），请提供更长的唯一上下文', 's1');
    assert.equal(count, 1);
    assert.equal(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'), null);
});

test('不同路径 / 不同会话互不干扰', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1');
    assert.ok(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'));
    assert.equal(guard.shouldBlock('edit_file', {path: 'b.js'}, 's1'), null);
    assert.equal(guard.shouldBlock('edit_file', {path: 'a.js'}, 's2'), null);
});

test('成功后清零，可重新尝试', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    for (let i = 0; i < 3; i += 1) guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1');
    assert.ok(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'));
    guard.recordSuccess('edit_file', {path: 'a.js'}, 's1');
    assert.equal(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'), null);
    assert.equal(guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1'), 1);
});

test('自定义阈值与 reset', () => {
    const guard = createToolFailureGuard({maxAttempts: 1});
    guard.recordFailure('edit_file', {path: 'a.js'}, EDIT_ERR, 's1');
    assert.ok(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'));
    guard.reset();
    assert.equal(guard.shouldBlock('edit_file', {path: 'a.js'}, 's1'), null);
    assert.deepEqual(guard.stats(), []);
});

// —— 提示文本 ——

test('toolFailureGiveupText: 含路径、次数、强制指令语气与换策略指引', () => {
    const text = toolFailureGiveupText('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, {count: 3, sig: '未找到 oldstring'});
    assert.match(text, /frontend\/src\/core\/ui\/tooltip\.ts/);
    assert.match(text, /连续失败 3 次/);
    assert.match(text, /强制指令/);
    assert.match(text, /禁止再用相同或相近的参数重试/);
    assert.match(text, /read_file/);
    assert.match(text, /write_file/);
});

test('toolFailureToolResultText: 极简，指向随后的应用消息，不重复完整指引', () => {
    const text = toolFailureToolResultText();
    assert.match(text, /不要重试/);
    assert.match(text, /应用消息/);
    assert.ok(text.length < 100, 'tool 结果应极简，避免与应用消息重复占上下文');
    assert.doesNotMatch(text, /read_file|write_file/, '换策略指引只在应用消息里给一次');
});

test('toolFailureNotice: urgent 应用消息 payload，content 是完整强提示', () => {
    const state = {count: 3, sig: '未找到 oldstring'};
    const notice = toolFailureNotice('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, state);
    assert.equal(notice.kind, 'tool-failure');
    assert.equal(notice.label, '工具熔断 · edit_file');
    assert.equal(notice.urgent, true);
    assert.equal(notice.content, toolFailureGiveupText('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, state));
});

test('toolFailureToastText: 简短告知用户熔断与换策略', () => {
    // 熔断状态只给被测字段 count → 桩放宽成 any
    const text = toolFailureToastText('edit_file', {path: 'frontend/src/core/ui/tooltip.ts'}, {count: 3} as any);
    assert.match(text, /frontend\/src\/core\/ui\/tooltip\.ts/);
    assert.match(text, /连续失败 3 次/);
    assert.match(text, /换策略/);
    assert.ok(text.length < 120, 'toast 文案应简短');
});

// —— 阈值配置（0 = 关闭，有效最小 3）与动态 getter ——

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

test('阈值 0（关闭）时不记账、不拦截', () => {
    const guard = createToolFailureGuard({maxAttempts: 0});
    const args = {path: 'a.js'};
    for (let i = 0; i < 10; i += 1) {
        assert.equal(guard.recordFailure('edit_file', args, EDIT_ERR, 's1'), 0);
    }
    assert.equal(guard.shouldBlock('edit_file', args, 's1'), null);
    assert.deepEqual(guard.stats(), []);
});

test('maxAttempts 传 getter：实时读配置，改阈值立即生效', () => {
    let configured = 5;
    const guard = createToolFailureGuard({maxAttempts: () => configured});
    const args = {path: 'a.js'};
    for (let i = 0; i < 3; i += 1) guard.recordFailure('edit_file', args, EDIT_ERR, 's1');
    assert.equal(guard.shouldBlock('edit_file', args, 's1'), null, '阈值 5 时 3 次不拦');
    configured = 3;
    assert.ok(guard.shouldBlock('edit_file', args, 's1'), '改成 3 后立即拦截');
    configured = 0;
    assert.equal(guard.shouldBlock('edit_file', args, 's1'), null, '关掉后立即放行');
});

test('reset 清空全部计数（回合首轮调用，避免跨回合旧账累积）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {path: 'a.js'};
    guard.recordFailure('edit_file', args, EDIT_ERR, 's1');
    guard.recordFailure('edit_file', args, EDIT_ERR, 's1');
    guard.reset();
    assert.equal(guard.recordFailure('edit_file', args, EDIT_ERR, 's1'), 1, '重置后重新从 1 计');
    assert.equal(guard.shouldBlock('edit_file', args, 's1'), null);
});

// —— 结果型失败：run_command 非零退出记账（ffmpeg 循环盲区） ——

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
        '退出码不同应视为不同类失败（127 参数错误 vs 1 通用错误），不能被数字归一合并');
});

test('结果型失败连续记录可达熔断阈值（修复 ffmpeg 循环盲区）', () => {
    const guard = createToolFailureGuard({maxAttempts: 3});
    const args = {command: 'ffmpeg -i x.mp4 out.mp4'};
    for (let i = 0; i < 3; i += 1) {
        const sig = toolResultFailure('run_command', FFMPEG_RESULT);
        assert.ok(sig);
        guard.recordFailure('run_command', args, sig, 's1');
    }
    assert.ok(guard.shouldBlock('run_command', args, 's1'), '非零退出连发应触发熔断');
});

// —— 完全相同调用连发拦截 ——

test('toolCallFingerprint: 同工具同参数同指纹，参数不同指纹不同', () => {
    assert.equal(toolCallFingerprint('run_command', {command: 'ls'}), toolCallFingerprint('run_command', {command: 'ls'}));
    assert.notEqual(toolCallFingerprint('run_command', {command: 'ls'}), toolCallFingerprint('run_command', {command: 'pwd'}));
    assert.notEqual(toolCallFingerprint('run_command', {command: 'ls'}), toolCallFingerprint('read_file', {command: 'ls'}));
});

test('noteCall: 完全相同调用连发超上限返回指纹，参数变化即重置', () => {
    const guard = createToolFailureGuard();
    const args = {command: 'ffmpeg -i x.mp4 out.mp4'};
    const limit = TOOL_FAILURE_GUARD_DEFAULTS.maxIdenticalCalls;
    for (let i = 0; i < limit; i += 1) {
        assert.equal(guard.noteCall('run_command', args, 's1'), null, '第 ' + (i + 1) + ' 次不应拦截');
    }
    assert.ok(guard.noteCall('run_command', args, 's1'), '超过上限应返回指纹拦截');
    assert.equal(guard.noteCall('run_command', {command: 'ffmpeg -i y.mp4 out.mp4'}, 's1'), null, '参数变化重置计数');
});

test('noteCall: 中间插别的工具即重置（只拦纯连发）', () => {
    const guard = createToolFailureGuard();
    const args = {command: 'npm test'};
    guard.noteCall('run_command', args, 's1');
    guard.noteCall('run_command', args, 's1');
    guard.noteCall('read_file', {path: 'a.js'}, 's1');
    assert.equal(guard.noteCall('run_command', args, 's1'), null, '隔了一次别的工具应重新计数');
});

test('noteCall: 轮询类工具豁免，阈值关闭时停用', () => {
    const guard = createToolFailureGuard();
    for (let i = 0; i < 10; i += 1) {
        assert.equal(guard.noteCall('check_command', {jobId: 'bg-1'}, 's1'), null);
        assert.equal(guard.noteCall('wait_agent', {}, 's1'), null);
    }
    const off = createToolFailureGuard({maxAttempts: 0});
    for (let i = 0; i < 10; i += 1) {
        assert.equal(off.noteCall('run_command', {command: 'ls'}, 's1'), null);
    }
});

test('noteCall: 按会话隔离，reset 一并清连发计数', () => {
    const guard = createToolFailureGuard();
    const args = {command: 'ls'};
    const limit = TOOL_FAILURE_GUARD_DEFAULTS.maxIdenticalCalls;
    for (let i = 0; i < limit; i += 1) guard.noteCall('run_command', args, 's1');
    assert.equal(guard.noteCall('run_command', args, 's2'), null, '另一会话不受影响');
    guard.reset();
    assert.equal(guard.noteCall('run_command', args, 's1'), null, 'reset 后重新计数');
});

test('toolIdenticalCallText / toolIdenticalNotice: 极简结果 + 强提示应用消息', () => {
    const text = toolIdenticalCallText();
    assert.match(text, /重复调用拦截/);
    assert.match(text, /不要原样重试/);
    assert.ok(text.length < 120, 'tool 结果应极简');
    const notice = toolIdenticalNotice('run_command', 4);
    assert.equal(notice.kind, 'tool-failure');
    assert.equal(notice.label, '重复调用拦截 · run_command');
    assert.equal(notice.urgent, true);
    assert.match(notice.content, /完全相同的参数连续调用 4 次/);
    assert.match(notice.content, /禁止再用相同参数/);
});
