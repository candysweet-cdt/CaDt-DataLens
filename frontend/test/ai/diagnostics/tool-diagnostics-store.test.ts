// tool-diagnostics-store.test.ts：诊断记录脱敏、环形缓冲、订阅与筛选的纯函数测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createToolDiagnosticsStore,
    diagnosticFacets,
    filterDiagnosticRecords,
    redactDiagnosticArgs,
} from '../../../src/ai/diagnostics/tool-diagnostics-store.ts';
import {createToolDiagnosticsHost} from '../../../src/ai/diagnostics/tool-diagnostics-host.ts';

test('read_reference：诊断记录不保留原始或归一化的一次性编号', () => {
    const store = createToolDiagnosticsStore();
    const ref = 'R0123456789abcdef';
    store.recordDone({tool: 'read_reference', args: {ref}, semanticArgs: {ref, view: 'summary'}});
    store.recordRejected({tool: 'read_reference', args: {ref}, issue: {code: 'INVALID_OPTION', rule: 'view', fields: ['view']}});
    assert.doesNotMatch(JSON.stringify(store.snapshot()), /R0123456789abcdef/);
});

test('redactDiagnosticArgs：敏感键脱敏、长串截断、绝对路径只留 basename', () => {
    const long = 'x'.repeat(260);
    const out: any = redactDiagnosticArgs({
        path: 'D:/secret-project/src/app.ts',
        relative: 'src/app.ts',
        startLine: 1,
        endLine: 130,
        offset: 0,
        limit: 65536,
        text: '输入了密码',
        oldString: 'old body',
        newString: 'new body',
        content: 'file body',
        patch: 'diff --git a/x b/x',
        apiKey: 'sk-secret',
        token: 'tok-abc',
        long,
        nested: {password: 'p@ss', keep: 1},
        list: Array.from({length: 12}, (_, i) => ({secret: 's' + i, index: i})),
        command: 'curl -H "Authorization: Bearer abc123" -H token=xyz http://x',
    });
    assert.equal(out.path, '…/app.ts');
    assert.equal(out.relative, 'src/app.ts');
    assert.equal(out.startLine, 1);
    assert.equal(out.endLine, 130);
    assert.equal(out.limit, 65536);
    assert.match(out.text, /^<redacted len=5>$/);
    assert.match(out.oldString, /^<redacted/);
    assert.match(out.newString, /^<redacted/);
    assert.match(out.content, /^<redacted/);
    assert.match(out.patch, /^<redacted/);
    assert.match(out.apiKey, /^<redacted/);
    assert.match(out.token, /^<redacted/);
    assert.match(out.long, /…（260 字符）$/);
    assert.match(out.nested.password, /^<redacted/);
    assert.equal(out.nested.keep, 1);
    assert.equal(out.list.length, 11, '前 10 项 + 截断占位');
    assert.match(out.list[0].secret, /^<redacted/);
    assert.match(out.command, /Bearer \*\*\*/);
    assert.match(out.command, /token=\*\*\*/);
    const text = JSON.stringify(out);
    assert.doesNotMatch(text, /secret-project|sk-secret|tok-abc|p@ss|abc123|old body|new body|file body/);
});

test('store：环形上限丢弃最旧、seq 递增、快照新→旧且为副本', () => {
    let now = 1000;
    const store = createToolDiagnosticsStore({cap: 3, now: () => (now += 10)});
    for (let i = 0; i < 4; i += 1) {
        store.recordDone({sessionId: 's1', tool: 'read_file', args: {path: 'a.ts', offset: i}, ok: true, durationMs: i});
    }
    const snap = store.snapshot();
    assert.equal(snap.length, 3);
    assert.deepEqual(snap.map((r) => r.seq), [4, 3, 2]);
    assert.deepEqual(snap.map((r) => r.ts), [1040, 1030, 1020]);
    snap[0].tool = 'mutated';
    assert.equal(store.snapshot()[0].tool, 'read_file', '快照修改不回写内部记录');
});

test('store：recordRejected 产出脱敏 issue 摘要与 sorted fields；recordDone 归一语义参数', () => {
    const store = createToolDiagnosticsStore({now: () => 5});
    const rejected = store.recordRejected({
        sessionId: 's1', tool: 'read_file',
        args: {path: 'D:/secret/a.ts', startLine: 5, offset: 10, newString: 'body'},
        issue: {
            code: 'READ_WINDOW_CONFLICT', rule: 'read_window_mixed', retryable: true,
            fields: ['startLine', 'offset'], removeFields: ['offset', 'limit'],
            keepFields: ['startLine', 'endLine'], suggestedArguments: {startLine: 5},
        },
        count: 2, blocked: false,
    });
    assert.equal(rejected.phase, 'rejected');
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.issue?.fields, ['offset', 'startLine']);
    assert.equal(rejected.issue?.retryable, true);
    assert.deepEqual(rejected.issue?.suggestedArguments, {startLine: 5});
    assert.equal(rejected.count, 2);
    assert.equal(rejected.blocked, false);
    const rejectedText = JSON.stringify(rejected);
    assert.equal(rejectedText.includes('secret-project'), false);
    assert.equal(rejectedText.includes('secret/'), false);
    assert.equal(rejectedText.includes('"body"'), false);
    assert.ok(rejectedText.includes('…/a.ts'), '绝对路径只保留 basename');

    const done = store.recordDone({
        sessionId: 's1', tool: 'read_file',
        args: {path: 'README.md', startLine: 1, endLine: 5, offset: 0, limit: 65536},
        semanticArgs: {path: 'README.md', startLine: 1, endLine: 5},
        ok: true, durationMs: 12.6, warnings: ['已按 startLine/endLine 读取'],
    });
    assert.equal(done.phase, 'done');
    assert.equal(done.ok, true);
    assert.equal(done.durationMs, 13);
    assert.deepEqual(done.semanticArgsSummary, {path: 'README.md', startLine: 1, endLine: 5});
    assert.deepEqual(done.warnings, ['已按 startLine/endLine 读取']);
});

test('store：subscribe 收到更新、退订后停止、监听器抛错不影响写入；clear 清空并通知', () => {
    const store = createToolDiagnosticsStore();
    const seen: number[] = [];
    const off = store.subscribe((records) => {
        seen.push(records.length);
        if (records.length === 1) throw new Error('listener boom');
    });
    store.recordDone({sessionId: 's1', tool: 'glob', args: {pattern: '*.ts'}, ok: true});
    assert.doesNotThrow(() => store.recordDone({sessionId: 's1', tool: 'glob', args: {pattern: '*.md'}, ok: true}));
    assert.deepEqual(seen, [1, 2]);
    off();
    store.recordDone({sessionId: 's1', tool: 'glob', args: {pattern: '*.js'}, ok: true});
    assert.deepEqual(seen, [1, 2], '退订后不再通知');
    store.subscribe((records) => seen.push(records.length));
    store.clear();
    assert.equal(store.snapshot().length, 0);
    assert.equal(seen[seen.length - 1], 0, 'clear 也要通知视图');
});

test('filterDiagnosticRecords / diagnosticFacets：工具、会话、仅失败筛选', () => {
    const store = createToolDiagnosticsStore();
    store.recordRejected({sessionId: 's1', tool: 'read_file', args: {}, issue: {
        code: 'READ_RANGE_REVERSED', rule: 'read_range_reversed', fields: ['startLine', 'endLine'],
    }, count: 1});
    store.recordDone({sessionId: 's1', tool: 'glob', args: {}, ok: true});
    store.recordDone({sessionId: 's2', tool: 'glob', args: {}, ok: false, failureCode: 'code ERROR'});
    store.recordDone({sessionId: 's2', tool: 'list_dir', args: {}, ok: true});
    const records = store.snapshot();
    assert.equal(filterDiagnosticRecords(records, {onlyFailed: true}).length, 2);
    assert.equal(filterDiagnosticRecords(records, {tool: 'glob'}).length, 2);
    assert.equal(filterDiagnosticRecords(records, {sessionId: 's1'}).length, 2);
    assert.equal(filterDiagnosticRecords(records, {tool: 'glob', sessionId: 's2', onlyFailed: true}).length, 1);
    const facets = diagnosticFacets(records);
    assert.deepEqual(facets.tools, ['list_dir', 'glob', 'read_file']);
    assert.deepEqual(facets.sessions, ['s2', 's1']);
});

test('host：recordResult 按结果判成败与失败码，snapshot 合并守卫快照，clear 只清记录', () => {
    let guardCalls = 0;
    const guard = {
        snapshot: () => {
            guardCalls += 1;
            return {
                argumentErrors: [{tool: 'read_file', code: 'READ_WINDOW_CONFLICT', rule: 'r', fields: ['offset'], count: 2, blocked: 0}],
                failureStates: [], envStates: [],
            };
        },
    };
    const host = createToolDiagnosticsHost({guard, cap: 5, now: () => 42});
    host.recordRejected({
        sessionId: 's1', tool: 'read_file', args: {path: 'README.md'}, count: 1,
        issue: {code: 'READ_WINDOW_CONFLICT', rule: 'read_window_mixed', fields: ['offset', 'limit']},
    });
    host.recordResult({
        sessionId: 's1', tool: 'read_file', args: {path: 'README.md'},
        semanticArgs: {path: 'README.md'}, result: 'file content', durationMs: 7,
    });
    host.recordResult({
        sessionId: 's1', tool: 'browser_click', args: {selector: '#a'},
        result: '【tool:error】code=DENY retryable=no\n不允许',
    });
    const snap = host.snapshot();
    assert.equal(snap.records.length, 3);
    assert.equal(snap.records[0].ok, false);
    assert.equal(snap.records[0].failureCode, 'code DENY');
    assert.equal(snap.records[1].ok, true);
    assert.equal(snap.records[1].durationMs, 7);
    assert.equal(snap.guard.argumentErrors[0].code, 'READ_WINDOW_CONFLICT');
    assert.ok(guardCalls >= 1);
    let notifications = 0;
    const off = host.subscribe(() => { notifications += 1; });
    host.clear();
    assert.equal(notifications, 1);
    off();
    assert.equal(host.snapshot().records.length, 0);
    assert.equal(typeof host.bridgeMountToolDiagnostics, 'function');
});
