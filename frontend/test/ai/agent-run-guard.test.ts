// agent-run-guard.test.ts：CLI 无头运行的执行入口复查（白名单 / 根边界 / 回合读数）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    registerAgentRun, unregisterAgentRun, agentRunOf, agentRunCount,
    agentRunDenial, agentRunTurnState, agentTurnBaseline,
} from '../../src/ai/session/ai-agent-run-guard.ts';

const ROOT = 'D:\\Repo\\Work';

function spec(overrides = {}) {
    return {runId: 'a1b2c3d4e5f6', sessionId: 's-1', root: ROOT,
        allowlist: ['list_dir', 'read_file', 'search_text'], ...overrides};
}

test.afterEach(() => {
    unregisterAgentRun('s-1');
    unregisterAgentRun('s-2');
});

test('未登记的会话不受本模块约束', () => {
    assert.equal(agentRunDenial({id: 'unknown'}, 'write_file', {path: 'a.txt'}), null);
    assert.equal(agentRunDenial(null, 'write_file', {}), null);
});

test('register 拒绝缺字段的登记', () => {
    assert.equal(registerAgentRun(null), false);
    // 这两条是「故意缺字段」的反例，用 any 绕过 AgentRunSpec 的必填形状：守卫的就是运行时校验。
    assert.equal(registerAgentRun({runId: '', sessionId: 's-1'} as any), false);
    assert.equal(registerAgentRun({runId: 'r1', sessionId: ''} as any), false);
    assert.equal(agentRunCount(), 0);
});

test('白名单外的工具被拒，文案自解释', () => {
    registerAgentRun(spec());
    const denial = agentRunDenial({id: 's-1'}, 'run_command', {command: 'git status'}) || '';
    assert.match(denial, /未执行 `run_command`/);
    assert.match(denial, /没有执行，也没有产生任何副作用/);
    assert.match(denial, /list_dir \/ read_file \/ search_text/);
    // 空工具名也要给出可读拒绝，而不是放行
    assert.match(agentRunDenial({id: 's-1'}, '', {}) || '', /空工具名/);
});

test('白名单内的工具：相对路径放行，绝对路径按根判定', () => {
    registerAgentRun(spec());
    assert.equal(agentRunDenial({id: 's-1'}, 'read_file', {path: 'src/a.ts'}), null);
    assert.equal(agentRunDenial({id: 's-1'}, 'read_file', {}), null);
    assert.equal(agentRunDenial({id: 's-1'}, 'list_dir', {path: 'D:\\Repo\\Work\\src'}), null);
});

test('越界绝对路径被拒（大小写不敏感、反斜杠、尾斜杠同口径）', () => {
    registerAgentRun(spec());
    const denial = agentRunDenial({id: 's-1'}, 'search_text', {path: 'D:\\OTHER\\x'}) || '';
    assert.match(denial, /工作区根/);
    assert.match(denial, /按拒绝处理/);
    // 「同前缀不同目录」不能被判成根内
    assert.ok(agentRunDenial({id: 's-1'}, 'read_file', {path: 'D:\\Repo\\Workspace\\a.txt'}));
});

test('UNC 与根外盘符都算越界', () => {
    registerAgentRun(spec());
    assert.ok(agentRunDenial({id: 's-1'}, 'read_file', {path: '\\\\fileserver\\share\\a.txt'}));
    assert.ok(agentRunDenial({id: 's-1'}, 'read_file', {path: 'C:\\Windows\\win.ini'}));
});

test('登记可被同会话覆盖，摘除后不再拦截', () => {
    registerAgentRun(spec());
    registerAgentRun(spec({sessionId: 's-1', allowlist: ['read_file'], root: 'C:\\Other'}));
    assert.deepEqual(agentRunOf('s-1').allowlist, ['read_file']);
    assert.equal(unregisterAgentRun('s-1'), true);
    assert.equal(unregisterAgentRun('s-1'), false);
    assert.equal(agentRunOf('s-1'), null);
    assert.equal(agentRunDenial({id: 's-1'}, 'write_file', {}), null);
});

test('回合读数：无消息 / 末条是 user / 分块正文 / 错误态', () => {
    assert.deepEqual(agentRunTurnState(null, false), {busy: false, status: '', answer: '', settled: false});
    assert.deepEqual(agentRunTurnState({messages: [{role: 'user', content: 'q'}]}, true),
        {busy: true, status: '', answer: '', settled: false});
    const session = {messages: [
        {role: 'assistant', content: '先前的答复', status: 'done'},
        {role: 'user', content: 'q'},
        {role: 'assistant', content: [{type: 'text', text: 'A'}, {type: 'tool_use'}, {type: 'text', text: 'B'}], status: 'done'},
    ]};
    const state = agentRunTurnState(session, false);
    assert.equal(state.answer, 'AB');
    assert.equal(state.status, 'done');
    assert.equal(agentRunTurnState({messages: [{role: 'assistant', text: '纯文本字段', status: 'error'}]}, false).status, 'error');
});

test('收口判定（持久事实）：基线之后出现新的非流式助手消息才算收口', () => {
    const before = {messages: [{role: 'assistant', mid: 'm-1', content: 'old', status: 'done', finishedAt: 100}]};
    const baseline = agentTurnBaseline(before);
    assert.deepEqual(baseline, {lastMid: 'm-1', lastFinishedAt: 100});
    // 基线不变 → 未收口（哪怕状态是 done，那也是上一轮的）
    assert.equal(agentRunTurnState(before, true, baseline).settled, false);
    // 流式占位（mid 变了）也不算收口
    const streaming = {messages: [{...before.messages[0]}, {role: 'assistant', mid: 'm-2', content: '', status: 'streaming'}]};
    assert.equal(agentRunTurnState(streaming, true, baseline).settled, false);
    // 新消息 + done + finishedAt → 收口；短回合即使从没被观察到 busy，也能靠这条收口
    const done = {messages: [...before.messages, {role: 'assistant', mid: 'm-2', content: '新答复', status: 'done', finishedAt: 200}]};
    const state = agentRunTurnState(done, false, baseline);
    assert.equal(state.settled, true);
    assert.equal(state.answer, '新答复');
    assert.equal(state.status, 'done');
    // 错误收口同样算「结束」
    const failed = {messages: [...before.messages, {role: 'assistant', mid: 'm-3', content: '', status: 'error', finishedAt: 300}]};
    assert.equal(agentRunTurnState(failed, false, baseline).settled, true);
    // 没有基线（旧宿主）时退回忙闲边沿口径，不凭消息猜
    assert.equal(agentRunTurnState(done, false).settled, false);
});

test('收口判定：只有 finishedAt 没有 mid 的消息按时间戳比较', () => {
    const baseline = agentTurnBaseline({messages: [{role: 'assistant', content: 'x', status: 'done', finishedAt: 100}]});
    const same = {messages: [{role: 'assistant', content: 'x', status: 'done', finishedAt: 100}]};
    assert.equal(agentRunTurnState(same, false, baseline).settled, false);
    const newer = {messages: [{role: 'assistant', content: 'y', status: 'done', finishedAt: 101}]};
    assert.equal(agentRunTurnState(newer, false, baseline).settled, true);
});

test('rootBounded=false（full 档）不再判根边界，但仍受白名单约束', () => {
    registerAgentRun(spec({rootBounded: false}));
    assert.equal(agentRunDenial({id: 's-1'}, 'read_file', {path: 'C:\Windows\win.ini'}), null);
    assert.match(agentRunDenial({id: 's-1'}, 'delete_file', {path: 'a.txt'}) || '', /未执行/);
});

