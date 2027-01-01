// ai-search-cancel.test.ts：真实调用行为的取消接线测试（不只 grep 源码字符串）。
//   1. 主会话 search_text：未完成的 SearchWorkspaceAdvanced → 停止 → CancelSearch 收到
//      挂在 toolMessage 上的 requestId → 取消结果文案正确 → requestId 清理。
//   2. CancelSearch 返回 rejected Promise 时不产生未处理 rejection，且不阻塞停止流程。
//   3. 群成员只读工具 search_text：requestId 传给后端，挂到 owner（群成员流）上并在结束时清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadToolHandlers} from '../../../src/ai/tools/bundles/read-bundle.ts';
import {createAIGroupMemberTools} from '../../../src/ai/group/ai-group-member-tools.ts';
import {createTurnDomain} from '../../../src/ai/compose/turn-factory.ts';
import {replaceSessionList} from '../../../src/ai/session/ai-session-list-state.ts';

function deferred() {
    let resolve!: (value: any) => void;
    let reject!: (error: any) => void;
    const promise = new Promise<any>((ok, fail) => { resolve = ok; reject = fail; });
    return {promise, resolve, reject};
}

function makeReadHandler(backend: any) {
    return createReadToolHandlers({
        backend,
        resolveScanRoot: async () => ({ok: true, path: 'C:/ws', fileOnly: false, parent: 'C:/ws'}),
        sessionScopeRoot: () => 'C:/ws',
        aiRelPath: () => '',
        applyWorkspaceWrite: async () => '',
        assertNotCognitionPath: () => {},
        currentScopeOf: () => 'full',
        entryOf: () => null,
        formatOutlineText: () => '',
        gateWebTarget: async () => '',
        imageLimits: () => ({maxBase64: 1, maxBytes: 1}),
        queueSessionImage: () => {},
        readTextFile: async () => ({text: '', data: {}}),
        redactToolText: (text: any) => text,
        resolveReadPathWithApproval: async () => ({ok: false, message: 'no'}),
        resolveWritePath: async () => ({path: ''}),
        videoCapableOf: () => false,
        wipeguardRef: () => null,
    } as any);
}

function makeStopDomain(backend: any) {
    const sessionObj: any = {current: () => null, persist: () => {}, flashTurnStartFailure: () => {}, syncView: () => {}};
    return createTurnDomain({
        turnStart: {streams: new Map()},
        gate: {},
        el: {input: {value: ''}},
        editState: {attachSeq: () => 0},
        session: sessionObj,
        composer: {attachments: () => [], dropDraft: () => {}, resizeInput: () => {}, hideSlash: () => {}, renderAttachments: () => {}},
        stop: {inbox: () => null, flash: () => {}},
        ui: {},
        actions: {},
        compact: {},
        round: {},
        cards: {hasHost: () => false, eachBody: () => undefined},
        backend,
    } as any);
}

test('主会话 search_text：停止时 CancelSearch 收到正确 requestId，取消结果与清理正确', async () => {
    const pendingSearch = deferred();
    const cancelCalls: string[] = [];
    let capturedOpts: any = null;
    const backend = {
        SearchWorkspaceAdvanced: (_root: string, _query: string, opts: any) => {
            capturedOpts = opts;
            return pendingSearch.promise;
        },
        CancelSearch: (id: string) => { cancelCalls.push(id); return Promise.resolve(true); },
    };
    const handlers = makeReadHandler(backend);
    const session: any = {id: 's-cancel', messages: []};
    replaceSessionList([session]);
    const toolMessage: any = {
        role: 'tool', toolCallId: 'c1', name: 'search_text', arguments: '{"query":"hit"}',
        content: '', status: 'running', ts: 1,
    };
    session.messages.push(toolMessage);
    const stream = {sessionId: 's-cancel', stopped: false};
    const run = handlers.search_text({query: 'hit'}, {session, toolMessage, stream});

    // 等工具真正进入后端调用（SearchWorkspaceAdvanced 尚未完成）
    await new Promise((r) => setImmediate(r));
    assert.ok(toolMessage.searchRequestId, 'requestId 必须挂在 toolMessage 上由所有者持有');
    assert.equal(capturedOpts.requestId, toolMessage.searchRequestId);
    assert.equal(cancelCalls.length, 0);

    // 触发真实的停止路径（stopGeneration 内部同样调 stopRunningToolMessages）
    const domain = makeStopDomain(backend);
    domain.stopRunningToolMessages('s-cancel', '用户已停止生成');
    assert.deepEqual(cancelCalls, [toolMessage.searchRequestId]);
    assert.equal(toolMessage.status, 'error');
    assert.equal(toolMessage.interrupted, true);
    assert.match(String(toolMessage.content), /用户已停止/);

    // 模拟 Go 侧取消返回 Cancelled 结果
    pendingSearch.resolve({cancelled: true, offset: 0, hits: [], total: 0});
    const out = await run;
    assert.match(out, /搜索已取消/);
    assert.doesNotMatch(out, /没有找到匹配/);
    assert.equal(toolMessage.searchRequestId, '', '结束后清理 requestId');
});

test('CancelSearch 的 Promise rejection 被处理，不产生未处理 rejection 也不阻塞停止', async () => {
    const backend = {
        AIStopShellRun: () => {},
        CancelSearch: () => Promise.reject(new Error('ipc closed')),
    };
    const session: any = {
        id: 's-reject',
        messages: [{
            role: 'tool', toolCallId: 'c2', name: 'search_text', arguments: '{}',
            content: '', status: 'running', ts: 1, searchRequestId: 'req-reject',
        }],
    };
    replaceSessionList([session]);
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
        const domain = makeStopDomain(backend);
        domain.stopRunningToolMessages('s-reject', '用户已停止生成');
        await new Promise((r) => setImmediate(r));
        assert.equal(unhandled, 0, 'CancelSearch rejection 不得成为未处理 rejection');
        assert.equal(session.messages[0].status, 'error');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('群成员 search_text：requestId 传给后端并挂在成员流 owner 上，结束时清理', async () => {
    const pendingSearch = deferred();
    let capturedOpts: any = null;
    const backend = {
        SearchWorkspaceAdvanced: (_root: string, _query: string, opts: any) => {
            capturedOpts = opts;
            return pendingSearch.promise;
        },
        CancelSearch: async () => true,
    };
    const tools = createAIGroupMemberTools({
        backend: () => backend,
        resolveWithinRoot: (_root: string, rel: string) => ({ok: true, path: rel ? '/ws/' + rel : '/ws'}),
        appDataAccessVerdict: () => ({verdict: 'pass'}),
        appDataDir: async () => '/appdata',
        readTextFile: async () => ({text: '', data: {}}),
        missingFileHint: async () => '',
        readWindowOf: (text: any) => text,
        normalizeReadWindow: (input: any) => input,
        dirTreeLines: () => [],
        humanSizeBytes: () => '0 B',
        normalizeSearchOptions: () => ({pattern: '', outputMode: 'content', regex: false, wholeWord: false, excludePattern: '', context: 0, offset: 0, limit: 50, includeIgnored: false}),
        filterSearchResult: (result: any) => ({result, note: ''}),
        globMatchPath: () => false,
        formatSearchAnswer: () => 'ok',
        normalizePath: (p: any) => p,
    } as any);
    const owner: any = {};
    const run = tools.execMemberTool('search_text', '{"query":"hit"}', '/ws', owner);
    await new Promise((r) => setImmediate(r));
    assert.ok(owner.currentSearchRequestId, 'requestId 应挂在成员流 owner 上');
    assert.equal(capturedOpts.requestId, owner.currentSearchRequestId);
    pendingSearch.resolve({hits: [], total: 0, returned: 0, offset: 0});
    await run;
    assert.equal(owner.currentSearchRequestId, '', '结束后清理成员流上的 requestId');
});
