// desktop-failure-guard.test.ts：桌面工具在熔断与循环检测里的口径（P25 / P31）。
// 执行器的失败经 ai-external-tool-exec 表达成 `【tool:error】code=DESKTOP_<类别> retryable=…`；
// 这里钉住守卫怎么读它：分桶按目标、参数类错误不计失败桶、与目标无关的拦截按环境码累加、放弃指引换成桌面出路。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ENV_ERROR_CODES,
    TOOL_FAILURE_GUARD_DEFAULTS,
    createToolFailureGuard,
    envFailureCode,
    isSelfCorrectableToolError,
    toolErrorText,
    toolFailureGiveupText,
    toolFailureScope,
    toolResultFailure,
} from '../../../src/ai/chat/ai-tool-failure-guard.ts';

const FIND = 'mcp__windows__Find';
const TYPE = 'mcp__windows__Type';
const MAX = TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;

test('失败表达：tool:error 前缀带执行器类别，熔断认得出；成功结果不是失败', () => {
    const text = toolErrorText('DESKTOP_NO_MATCH', 'No interactive element matches "保存".\n[state=not_sent code=no_match sent=false]', true);
    assert.equal(toolResultFailure(FIND, text), 'code DESKTOP_NO_MATCH');
    assert.match(text, /retryable=yes/);
    assert.equal(toolResultFailure(FIND, '2 match(es)\n[state=verified code=ok sent=true]'), null);
    assert.equal(toolResultFailure(FIND, '2 match(es)'), null, 'Python 适配器没有回执行，照旧当成功');
});

test('作用域：桌面工具按目标（query / ref / 窗口）分桶，输入内容不进桶键', () => {
    assert.equal(toolFailureScope(FIND, {query: '保存'}), FIND + '|保存');
    assert.notEqual(toolFailureScope(FIND, {query: '保存'}), toolFailureScope(FIND, {query: '删除'}),
        '找五个不同按钮各失败一次，不能并成一次熔断');
    assert.notEqual(toolFailureScope(TYPE, {ref: 'e1'}), toolFailureScope(TYPE, {ref: 'e2'}));
    assert.equal(toolFailureScope(TYPE, {text: '敏感内容'}), TYPE, 'text 是输入内容（可能敏感），不进桶键、不进提示');
    assert.equal(toolFailureScope('mcp__windows__Click', {loc: [1, 2]}), 'mcp__windows__Click');
    // 别的 MCP 服务器不受影响：仍按 path / command / selector / text 取目标
    assert.equal(toolFailureScope('mcp__filesystem__read', {text: 'a'}), 'mcp__filesystem__read|a');
});

test('环境码：冷却 / 用户接管 / 急停 / 输入租约与目标无关，换控件再试一样会撞上', () => {
    for (const code of ['DESKTOP_COOLDOWN', 'DESKTOP_INPUT_CHANGED', 'DESKTOP_STOPPED', 'DESKTOP_LEASE']) {
        assert.ok(ENV_ERROR_CODES.has(code), code);
        assert.equal(envFailureCode('code ' + code), code);
    }
    assert.equal(envFailureCode('code DESKTOP_NO_MATCH'), '', '找不到目标与目标有关，照常按作用域分桶');
});

test('参数类错误不计失败桶（B）：invalid_param 自带示例，连续犯到阈值才升级', () => {
    assert.equal(isSelfCorrectableToolError('code DESKTOP_INVALID_PARAM'), true);
    assert.equal(isSelfCorrectableToolError('code DESKTOP_NO_MATCH'), false, '找不到目标是同一堵墙，照常记账');
    const guard = createToolFailureGuard();
    const bad = toolErrorText('DESKTOP_INVALID_PARAM',
        'after 需要反馈模式或对象\n示例："after":{"wait":"ui_stable"}\n[state=not_sent code=invalid_param sent=false]', true);
    for (let i = 0; i < MAX - 1; i++) guard.recordCall(FIND, {query: '保存', after: 'bogus' + i}, bad, null, 's');
    assert.deepEqual(guard.stats(), [], '阈值之前不进失败桶：改对参数后要能真的执行到');
    assert.equal(guard.checkCall(FIND, {query: '保存'}, 's'), null);
    guard.recordCall(FIND, {query: '保存', after: 'bogus9'}, bad, null, 's');
    assert.equal(guard.checkCall(FIND, {query: '保存'}, 's')?.kind, 'failure', '连续犯到阈值升级成一次普通失败');
});

test('失败桶：不同目标不互相累加，同一目标连错才熔断；成功清零', () => {
    const guard = createToolFailureGuard();
    const miss = toolErrorText('DESKTOP_NO_MATCH', 'No interactive element matches "x".\n[state=not_sent code=no_match sent=false]', true);
    for (const query of ['甲', '乙', '丙', '丁']) guard.recordCall(FIND, {query}, miss, null, 's');
    for (let i = 0; i < MAX - 1; i++) guard.recordCall(FIND, {query: '甲'}, miss, null, 's');
    assert.equal(guard.checkCall(FIND, {query: '乙'}, 's'), null, '别的目标只错了一次，不受牵连');
    assert.equal(guard.checkCall(FIND, {query: '甲'}, 's')?.kind, 'failure', '同一目标连错到阈值才熔断');
    guard.recordCall(FIND, {query: '甲'}, '1 match(es)', null, 's');
    assert.equal(guard.checkCall(FIND, {query: '甲'}, 's'), null, '成功后清零');
});

test('放弃指引：桌面工具给的是重新观察与按类别换做法，不是读文件', () => {
    const text = toolFailureGiveupText(FIND, {query: '删除'}, {sig: 'code desktop_ambiguous', count: 5});
    assert.match(text, /连续失败 5 次/);
    assert.match(text, /Find\(action=list\)/);
    assert.doesNotMatch(text, /read_file|oldString/);
    assert.match(text, /windows_control_mode（action=exit）/, '最后要交还控制权');

    const unknown = toolFailureGiveupText('mcp__windows__Click', {}, {sig: 'code desktop_result_unknown', count: 3});
    assert.match(unknown, /禁止重发/);
    assert.match(unknown, /\n① 动作可能已经生效/, '序号从 ① 起，只数到实际条数');

    const fallback = toolFailureGiveupText('mcp__windows__Scroll', {}, {sig: 'code desktop_uia_error', count: 3});
    assert.match(fallback, /重新 Observe/, '没登记的类别走默认出路');
    assert.match(toolFailureGiveupText(TYPE, {}, {sig: 'code desktop_secret_mismatch', count: 3}), /不要向用户索要明文/);
});
