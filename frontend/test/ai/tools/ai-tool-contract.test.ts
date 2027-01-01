// ai-tool-contract.test.ts：执行前契约的纯函数行为，重点锁参数边界与错误脱敏。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    ARGUMENT_ERROR_CODES,
    formatToolArgumentMessage,
    prepareToolCall,
    toolArgumentSignature,
} from '../../../src/ai/tools/ai-tool-contract.ts';
import {AI_TOOL_DEFS} from '../../../src/ai/tools/ai-tool-defs.ts';
import type {PreparedToolCall, ToolArgumentIssue} from '../../../src/ai/tools/ai-tool-contract.ts';

test('派单默认值与旧版省略等价，非法隔离和矛盾组合在执行前拒绝', () => {
    const spawn = (args: object) => prepareToolCall('spawn_agent', {name: '调查', task: '阅读', ...args}, AI_TOOL_DEFS.spawn_agent);
    for (const args of [{}, {isolation: 'none', provider: 'auto'}, {isolation: 'worktree'},
        {isolation: 'worktree', provider: 'snapshot'}, {isolation: 'worktree', provider: 'auto'}]) {
        assert.equal(spawn(args).ok, true);
    }
    for (const args of [{provider: 'snapshot'}, {isolation: 'none', provider: 'snapshot'},
        {isolation: 'typo'}, {isolation: false}, {provider: 'git'}]) {
        assert.equal(issueOf(spawn(args)).code, 'INVALID_ISOLATION');
    }
    assert.equal(issueOf(prepareToolCall('worktree_manage', {action: 'create', provider: 'snapshot', carry: true})).code, 'INVALID_ISOLATION');
    assert.equal(prepareToolCall('worktree_manage', {action: 'list', provider: 'auto'}).ok, true);
});

test('有副作用的布尔选项不把字符串当真，合法 false、0 和空正文保持原义', () => {
    for (const [name, field] of [['delete_path', 'permanent'], ['edit_file', 'replaceAll'], ['propose_patch', 'apply'],
        ['worktree_manage', 'carry'], ['schedule_toggle', 'enabled'], ['search_text', 'includeIgnored']]) {
        for (const value of [true, false]) assert.ok(prepareToolCall(name, {[field]: value}).ok);
        assert.equal(issueOf(prepareToolCall(name, {[field]: 'false'})).code, 'INVALID_OPTION');
    }
    const args = {name: 'test', task: 'read', mode: 'background', maxRounds: 0, model: ''};
    const result = prepareToolCall('spawn_agent', args, AI_TOOL_DEFS.spawn_agent);
    assert.deepEqual(result.ok && result.semanticArgs, args);
});

function issueOf(checked: PreparedToolCall): ToolArgumentIssue {
    const issue = (checked as {issue?: ToolArgumentIssue}).issue;
    if (!issue) throw new Error('期望返回参数错误，实际通过校验');
    return issue;
}

test('read_reference：只认本次对象编号和严格字符窗口，拒绝伪造身份、定位点及授权', () => {
    const ref = 'R0123456789abcdef';
    const check = (args: unknown) => prepareToolCall('read_reference', args, AI_TOOL_DEFS.read_reference);
    const basic = check({ref});
    assert.deepEqual(basic.ok && basic.semanticArgs, {ref, view: 'summary', offset: 0, limit: 2000});
    assert.ok(check({ref, view: 'content', offset: 65535, limit: 4096}).ok);
    assert.ok(check({ref, view: 'summary', offset: 0, limit: 1}).ok);
    for (const args of [null, [], {}, {ref: null}, {ref: [ref]}, {ref: 'R0123456789abcdeF'}, {ref: ref.slice(1)},
        {ref: ref + '0'}, {ref: ref + '\n'}, {ref: ' ' + ref}, {ref: 'cadt-ref://patch/private'},
        {ref, path: 'private'}, {ref, sessionId: 'private'}, {ref, approved: true}, {ref, view: 'body'},
        {ref, view: null}, {ref, offset: 65536}, {ref, offset: -1}, {ref, offset: '0'}, {ref, offset: 0.1},
        {ref, limit: 0}, {ref, limit: '1'}, {ref, limit: 4097}, {ref, limit: NaN}, {ref, limit: null}]) {
        const issue = issueOf(check(args));
        assert.equal(issue.code, 'INVALID_OPTION');
        assert.doesNotMatch(formatToolArgumentMessage(issue), /private|R0123456789abcdef/);
    }
});

test('read_file：截图中的四参数调用直接按行窗口通过，并给出纠偏提示', () => {
    const checked = prepareToolCall('read_file', {
        path: 'README.md', startLine: 1, endLine: 130, offset: 0, limit: 65536,
    }, AI_TOOL_DEFS.read_file);
    assert.equal(checked.ok, true);
    if (!checked.ok) return;
    assert.equal(checked.readWindow.mode, 'lines');
    assert.equal(checked.readWindow.startLine, 1);
    assert.equal(checked.readWindow.endLine, 130);
    assert.match(checked.warnings[0], /忽略同时传入的 offset\/limit/);
    assert.equal(checked.semanticArgs.offset, undefined);
    assert.equal(checked.semanticArgs.limit, undefined);
    assert.equal(checked.semanticArgs.path, 'README.md');
});

test('read_file：行号占位为 0 时，有效字符分页走字符窗口；全零仍读全文件', () => {
    const chars = prepareToolCall('read_file', {
        path: 'README.md', startLine: 0, endLine: 0, offset: 8000, limit: 2000,
    }, AI_TOOL_DEFS.read_file);
    assert.equal(chars.ok && chars.readWindow.mode, 'chars');
    if (chars.ok) {
        assert.equal(chars.readWindow.offset, 8000);
        assert.equal(chars.readWindow.limit, 2000);
    }
    const allZero = prepareToolCall('read_file', {
        path: 'README.md', startLine: 0, endLine: 0, offset: 0, limit: 0,
    }, AI_TOOL_DEFS.read_file);
    assert.equal(allZero.ok && allZero.readWindow.mode, 'lines');
    if (allZero.ok) {
        assert.equal(allZero.readWindow.startLine, 1);
        assert.equal(allZero.readWindow.endLine, null);
    }
});

test('read_file：真正的混用拒绝结构化错误，示例不泄露真实路径', () => {
    const secretPath = 'D:/private-client/未公开目录/secret.ts';
    const checked = prepareToolCall('read_file', {
        path: secretPath, startLine: 1, offset: 5, limit: 40,
    }, AI_TOOL_DEFS.read_file);
    assert.equal(checked.ok, false);
    if (checked.ok) return;
    assert.equal(checked.issue.code, 'READ_WINDOW_CONFLICT');
    assert.equal(checked.issue.category, 'invalid_arguments');
    assert.equal(checked.issue.rule, 'read_window_mixed');
    assert.deepEqual(checked.issue.fields, ['limit', 'offset', 'startLine']);
    assert.equal(checked.issue.examples.length, 2);
    const visible = formatToolArgumentMessage(checked.issue, 1);
    assert.doesNotMatch(visible, /private-client|secret\.ts/);
    assert.match(visible, /path\/to\/file/);
    assert.match(visible, /code=READ_WINDOW_CONFLICT/);
    assert.match(visible, /仍算传入/);
});

test('read_file：倒置范围与非法长度分别有独立错误码，重复提示计数明确', () => {
    const reversedIssue = issueOf(prepareToolCall('read_file', {path: 'a.ts', startLine: 9, endLine: 2}, AI_TOOL_DEFS.read_file));
    assert.equal(reversedIssue.code, 'READ_RANGE_REVERSED');
    const limitIssue = issueOf(prepareToolCall('read_file', {path: 'a.ts', limit: 0}, AI_TOOL_DEFS.read_file));
    assert.equal(limitIssue.code, 'READ_LIMIT_INVALID');
    assert.match(formatToolArgumentMessage(reversedIssue, 2), /连续第 2 次同类参数错误/);
});

test('缺参只拒绝 undefined/null；显式 null 算缺失，合法空字符串不算', () => {
    const missingIssue = issueOf(prepareToolCall('edit_file', {path: 'a.ts', oldString: 'x'}, AI_TOOL_DEFS.edit_file));
    assert.equal(missingIssue.code, 'MISSING_REQUIRED');
    assert.deepEqual(missingIssue.fields, ['newString']);
    assert.match(missingIssue.message, /缺少必填参数：newString/);
    const nullIssue = issueOf(prepareToolCall('edit_file',
        {path: 'a.ts', oldString: null, newString: 'y'}, AI_TOOL_DEFS.edit_file));
    assert.equal(nullIssue.code, 'MISSING_REQUIRED');
    const empty = prepareToolCall('edit_file', {path: 'a.ts', oldString: 'x', newString: ''}, AI_TOOL_DEFS.edit_file);
    assert.equal(empty.ok, true, '显式空字符串表示删除匹配文本，是合法值');
    const readMissing = issueOf(prepareToolCall('read_file', {path: '  '}, AI_TOOL_DEFS.read_file));
    assert.equal(readMissing.code, 'MISSING_REQUIRED');
});

test('共享契约样例与真实 read_file 定义同形：仅 path 必填，其余字段可选', () => {
    const fixture = JSON.parse(readFileSync(
        new URL('../../../../internal/aitransport/testdata/read_file_contract.json', import.meta.url), 'utf8',
    ));
    const def = AI_TOOL_DEFS.read_file;
    assert.equal(fixture.read_file.name, def.name);
    assert.deepEqual(fixture.read_file.required, def.parameters.required);
    const shape = Object.fromEntries(Object.entries(def.parameters.properties)
        .map(([key, value]: [string, any]) => [key, {type: value.type}]));
    assert.deepEqual(fixture.read_file.properties, shape);
    assert.deepEqual(fixture.control.required, ['path']);
});

test('未登记工具保持原参数透传；错误签名与字段顺序无关', () => {
    const args = {path: 'x', custom: 0};
    const checked = prepareToolCall('custom_tool', args);
    assert.equal(checked.ok, true);
    if (checked.ok) {
        assert.deepEqual(checked.semanticArgs, args);
        assert.deepEqual(checked.warnings, []);
    }
    const a: ToolArgumentIssue = {
        code: 'READ_WINDOW_CONFLICT', category: 'invalid_arguments', retryable: true, rule: 'read_window_mixed',
        fields: ['offset', 'limit'], message: 'x',
    };
    const b = {...a, fields: ['limit', 'offset']};
    assert.equal(toolArgumentSignature(a), toolArgumentSignature(b));
});

test('read_file：窗口类错误附 suggestedArguments / removeFields，只含安全字段', () => {
    const conflict = issueOf(prepareToolCall('read_file',
        {path: 'C:/secret-client/a.ts', startLine: 5, offset: 10}, AI_TOOL_DEFS.read_file));
    assert.equal(conflict.code, 'READ_WINDOW_CONFLICT');
    assert.equal(conflict.retryable, true);
    assert.deepEqual(conflict.removeFields, ['offset', 'limit']);
    assert.deepEqual(conflict.keepFields, ['startLine', 'endLine']);
    assert.deepEqual(conflict.suggestedArguments, {startLine: 5});
    const conflictText = formatToolArgumentMessage(conflict, 1);
    assert.match(conflictText, /删除字段：limit, offset/);
    assert.match(conflictText, /建议参数（不含路径）：\{"startLine":5\}/);
    assert.doesNotMatch(conflictText, /secret-client|a\.ts/);

    const reversed = issueOf(prepareToolCall('read_file', {path: 'a.ts', startLine: 9, endLine: 2}, AI_TOOL_DEFS.read_file));
    assert.equal(reversed.code, 'READ_RANGE_REVERSED');
    assert.deepEqual(reversed.suggestedArguments, {startLine: 9});
    assert.deepEqual(reversed.removeFields, ['endLine']);
    assert.match(formatToolArgumentMessage(reversed, 1), /建议参数（不含路径）：\{"startLine":9\}/);

    const limit = issueOf(prepareToolCall('read_file', {path: 'a.ts', offset: 100, limit: 0}, AI_TOOL_DEFS.read_file));
    assert.equal(limit.code, 'READ_LIMIT_INVALID');
    assert.deepEqual(limit.suggestedArguments, {offset: 100, limit: 65536});
    assert.deepEqual(limit.removeFields, ['limit']);
});

test('browser_click：selector 与 text 互斥或都缺在契约层拒绝，均可自纠正', () => {
    const both = issueOf(prepareToolCall('browser_click', {selector: '#a', text: '登录'}, AI_TOOL_DEFS.browser_click));
    assert.equal(both.code, 'BROWSER_TARGET_CONFLICT');
    assert.equal(both.retryable, true);
    assert.deepEqual(both.fields, ['selector', 'text']);
    assert.deepEqual(both.keepFields, ['selector']);
    assert.deepEqual(both.removeFields, ['text']);
    assert.match(formatToolArgumentMessage(both, 1), /删除字段：text/);

    const none = issueOf(prepareToolCall('browser_click', {selector: '   ', text: ''}, AI_TOOL_DEFS.browser_click));
    assert.equal(none.code, 'BROWSER_TARGET_MISSING');
    assert.equal(none.retryable, true);
    assert.deepEqual(none.examples, [{selector: '#submit'}, {text: '提交'}]);

    // 只给 selector（text 为空串填充）或只给 text 都通过
    assert.equal(prepareToolCall('browser_click', {selector: '#a', text: ''}, AI_TOOL_DEFS.browser_click).ok, true);
    assert.equal(prepareToolCall('browser_click', {text: '提交'}, AI_TOOL_DEFS.browser_click).ok, true);
});

test('参数错误码集中登记且缺参 retryable=true', () => {
    const missing = issueOf(prepareToolCall('edit_file', {path: 'a.ts'}, AI_TOOL_DEFS.edit_file));
    assert.equal(missing.retryable, true);
    assert.ok(ARGUMENT_ERROR_CODES.includes(missing.code));
    for (const code of ['READ_RANGE_REVERSED', 'READ_WINDOW_CONFLICT', 'READ_LIMIT_INVALID',
        'BROWSER_TARGET_CONFLICT', 'BROWSER_TARGET_MISSING']) {
        assert.ok((ARGUMENT_ERROR_CODES as readonly string[]).includes(code), code);
    }
});
