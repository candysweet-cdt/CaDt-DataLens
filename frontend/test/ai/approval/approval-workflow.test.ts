import test from 'node:test';
import assert from 'node:assert/strict';
import {createApprovalWorkflow} from '../../../src/ai/approval/index.ts';
import {createReferenceToolHandlers} from '../../../src/ai/tools/bundles/reference-bundle.ts';
import {bindObjectTurn, captureObjectRequest, objectRequestRefs, readComposerObject, selectComposerObject, stageComposerObjects} from '../../../src/ai/chat/composer-object-access.ts';
import {installComposerObjects, ObjectRegistry} from '../../../src/core/ai-settings/composer-objects.ts';
import {attachPrivacyOwner} from '../../../src/core/ai-settings/privacy-policy.ts';

function setup() {
    const a = {id: 'A', title: 'A', scope: 'ask'};
    const b = {id: 'B', title: 'B', scope: 'ask'};
    const calls: string[] = [];
    const flow = createApprovalWorkflow({
        effects: {
            config: () => ({notifyApprove: false}), saveConfig: () => calls.push('config'),
            persistSessions: () => calls.push('persist'), persistApprovalMutation: () => calls.push('decision'),
            refreshToolWrap: () => calls.push('tool'), renderSessionList: () => calls.push('list'),
            renderApprovedSettings() {}, updateComposerTakeover: () => calls.push('takeover'),
            flash() {}, clearSessionUnread() {}, addCommandApprovalRule() {}, aiAddUnique() {},
            addProjectRule: async () => false, invalidateMessage: () => calls.push('invalidate'),
        },
        audit: {
            logActivity() {}, renderPermissionSettings() {}, setSessionUnread() {}, notifyDesktop() {},
            currentSession: () => a, appForeground: async () => true, isOpen: () => true, schedule() {},
        },
        gate: {
            note() {}, scopeRootOf: () => '', ensureProjectRules: async () => null,
            managedEnvVarNames: async () => [], matchCommandApproval: () => null, classifyLocal: async () => null,
        },
        classifier: {
            sendChat: null, sessionModelRef: () => null, configForProfile: () => null,
            displayPath: (v) => v, displayRootLabel: (v) => v,
        },
        desktop: {
            enabled: () => false, unavailableReason: async () => null,
            activate: () => { calls.push('desktop'); return true; },
        },
        mailbox: {
            change: async () => calls.push('mailbox'), refresh: async () => calls.push('refresh'),
        },
        sessionById: (id) => id === 'B' ? b : id === 'A' ? a : undefined,
        isFileDirty: () => true,
    });
    return {a, b, calls, flow};
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// 工具正在后台会话 B 执行，而用户查看 A；真实登记簿、对象凭据、请求绑定和审批状态机串联。
function referenceWorld(t, scope = 'full') {
    const {flow, b, calls} = setup();
    const user: any = {role: 'user', content: '查看引用', turnStartedAt: 1};
    const session: any = Object.assign(b, {scope, workspace: 'D:/project', mode: 'work', messages: [user]});
    const stream: any = {sessionId: session.id, startedAt: 1, roundId: 'r1', profileCfg: {}};
    const live = {session, stream};
    const registry = new ObjectRegistry({
        context: () => ({root: session.workspace, sessionId: session.id, windowId: 'window'}),
        enabled: () => true, sessions: () => [], insert: () => false, flash() {}, menu() {},
    }, [{kind: 'patch', search: async () => [], resolve: async () => {
        calls.push('resolve');
        return {state: 'ok' as const, text: 'xxprivate内容'};
    }}]);
    t.after(installComposerObjects(registry));
    const target = selectComposerObject({kind: 'patch', root: session.workspace, id: 'p1'}, session.id);
    assert.ok(target);
    bindObjectTurn(stream, user);
    const issue = () => {
        const request = objectRequestRefs();
        assert.equal(request.add(target.raw, JSON.parse(JSON.stringify(target))), undefined, '剪贴板副本丢失授权');
        const ref = request.add(target.raw, target);
        assert.match(ref, /^R[a-f0-9]{16}$/);
        const item = {role: 'user', content: `<composer_refs>\n<object ref="${ref}" kind="patch"/>\n</composer_refs>\n[${ref}]`};
        stageComposerObjects(item, user, request.refs);
        captureObjectRequest([item])(session, [item], stream, () => true);
        return ref;
    };
    const tools = createReferenceToolHandlers({
        readComposerObject, sessionById: id => id === b.id ? live.session : null,
        streamOf: id => id === b.id ? live.stream : null, currentScopeOf: () => session.scope,
        requestActionApproval: flow.actions.requestActionApproval,
        redactToolText: (text, owner) => owner === b ? text.replace('private', '[脱敏]') : 'wrong owner',
    });
    const invoke = (input: any, extra = {}) => {
        const message: any = {role: 'tool', name: 'read_reference', status: 'running', toolCallId: 'tool-' + session.messages.length};
        session.messages.push(message);
        return {message, result: tools.read_reference(input, {session, stream, toolMessage: message, ...extra})};
    };
    return {issue, invoke, calls, flow, session, stream, live, user};
}

test('read_reference：全档须本人批准；同一请求先消费再审批，下一请求重新取号和审批', async t => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        const {issue, invoke, flow, calls, stream} = referenceWorld(t, scope);
        const ref = issue();
        const first = invoke({ref});
        await settle();
        assert.equal(flow.takeover.currentPendingApprovalEntry('A'), null);
        assert.equal(flow.takeover.currentPendingApprovalEntry('B')?.toolMessage, first.message);
        const card = first.message.approval;
        assert.equal(card.actionName, 'read_reference');
        assert.match(card.target, /补丁.*仅状态/);
        assert.doesNotMatch(card.target, /R[0-9a-f]{16}/);
        assert.ok(!card.rememberLabel && !card.scriptHash && !card.rememberPayload);
        assert.equal(calls.includes('resolve'), false);
        assert.match(await invoke({ref, view: 'content'}).result, /code=DENY/);
        assert.equal(flow.pending.size(), 1);
        flow.decideApproval(first.message, true);
        assert.equal(await first.result, '补丁 · 正常');
        assert.match(await invoke({ref}).result, /code=DENY/);
        stream.roundId = 'r2';
        const next = issue();
        assert.notEqual(next, ref);
        const page = invoke({ref: next, view: 'content', offset: 2, limit: 7});
        await settle();
        assert.equal(flow.pending.size(), 1);
        assert.match(page.message.approval.target, /只读内容 2 起最多 7 字符/);
        assert.equal(page.message.approval.risk, 'high');
        flow.decideApproval(page.message, true);
        assert.match(await page.result, /\n\[脱敏\]$/);
        assert.equal(calls.filter(x => x === 'resolve').length, 2);
        assert.equal(calls.includes('config'), false);
    }
});

test('read_reference：伪造、跨主体、L3 正文、越权参数不弹卡，L3 仍可按次批准状态', async t => {
    const {issue, invoke, session, stream, user, flow, calls} = referenceWorld(t);
    const ref = issue();
    for (const context of [{agentDepth: 1}, {session: {...session}}, {stream: {...stream}}, {stream: {...stream, groupId: 'other'}}]) {
        assert.match(await invoke({ref}, context).result, /code=DENY/);
    }
    assert.match(await invoke({ref: 'R0000000000000000'}).result, /code=DENY/);
    assert.match(await invoke({ref, approved: true}).result, /code=INVALID_OPTION/);
    user.crossSession = {fromSessionId: 'A'};
    assert.match(await invoke({ref}).result, /code=DENY/);
    delete user.crossSession;
    stream.profileCfg = attachPrivacyOwner({}, {privacy: {enabled: true, level: 'l3'}});
    assert.match(await invoke({ref, view: 'content'}).result, /code=DENY/);
    assert.equal(flow.pending.size(), 0);
    assert.equal(calls.includes('resolve'), false);
    const state = invoke({ref: issue()});
    await settle();
    assert.equal(flow.pending.size(), 1);
    flow.decideApproval(state.message, true);
    assert.equal(await state.result, '补丁 · 正常');
});

test('read_reference：拒绝、取消、过期、停止、换会话/工作区/流、隐私升级均不可取回正文', async t => {
    for (const change of ['deny', 'cancel', 'stop', 'replaceSession', 'workspace', 'replaceStream', 'round', 'privacy']) {
        const {issue, invoke, session, stream, live, flow, calls} = referenceWorld(t);
        const ref = issue();
        const page = invoke({ref, view: 'content'});
        await settle();
        assert.equal(flow.pending.size(), 1);
        if (change === 'stop') stream.stopped = true;
        if (change === 'replaceSession') live.session = {...session};
        if (change === 'workspace') session.workspace = 'D:/other';
        if (change === 'replaceStream') live.stream = {...stream};
        if (change === 'round') stream.roundId = 'r2';
        if (change === 'privacy') Object.assign(session, {privacyMode: 'on', privacyLevel: 'l3'});
        if (change === 'cancel') flow.cancelPendingApprovals('stop', session.id);
        else flow.decideApproval(page.message, change !== 'deny');
        const result = await page.result;
        assert.match(result, /code=DENY/, change);
        assert.doesNotMatch(result, /private|p1|D:|\[脱敏\]/);
        assert.equal(calls.includes('resolve'), false, change);
        assert.equal(flow.pending.size(), 0);
        assert.match(await invoke({ref}).result, /code=DENY/);
    }
});

test('独立审批域：写入与工作树按存活会话分开，停止 A 不影响 B，裁定后重置接管卡', async () => {
    const {a, b, flow, calls} = setup();
    const doc: any = {toolCallId: 'doc'};
    const tree: any = {toolCallId: 'tree'};
    const first = flow.requestApproval(a, doc, {tool: 'write_file', path: 'draft.md', relPath: 'draft.md'});
    const second = flow.requestWorktreeApproval(b, tree, {action: 'create', label: 'trial', provider: 'snapshot'});
    await settle();
    assert.equal(flow.pending.size(), 2);
    assert.equal(doc.approval.dirty, true);
    assert.equal(flow.takeover.currentPendingApprovalEntry('B')?.toolMessage, tree);
    assert.equal(flow.takeover.currentPendingApprovalEntry('A')?.toolMessage, doc);
    assert.equal(flow.takeover.currentPendingApprovalEntry('unknown'), null);
    flow.cancelPendingApprovals('cancel', 'A');
    assert.deepEqual(await first, {approved: false, cancelled: true});
    assert.equal(flow.pending.size(), 1);
    assert.equal(tree.status, 'pending');
    flow.takeover.setApprovalTakeoverKey('tree');
    flow.takeover.setApprovalTakeoverCollapsed(true);
    flow.decideApproval(tree, false, '');
    assert.equal((await second).approved, false);
    assert.equal(flow.pending.size(), 0);
    assert.equal(flow.takeover.getApprovalTakeoverKey(), '');
    assert.equal(flow.takeover.getApprovalTakeoverCollapsed(), false);
    assert.equal(calls.filter(x => x === 'invalidate').length, 1);
    assert.equal(calls.filter(x => x === 'decision').length, 1);
});

test('变量填写的取消、拒绝都不返回填写值，表和普通审批独立', async () => {
    const {flow, a, b} = setup();
    const x = {toolCallId: 'x'};
    const y = {toolCallId: 'y'};
    const p = flow.requestEnvCreation(a, x, {name: 'COLOR'});
    const q = flow.requestEnvCreation(b, y, {name: 'THEME'});
    assert.equal(flow.pending.size(), 0);
    flow.cancelPendingEnvCreations('cancelled', 'A');
    assert.deepEqual(await p, {approved: false, cancelled: true});
    assert.equal(flow.takeover.currentPendingEnvEntry('B')?.toolMessage, y);
    flow.decideEnvCreation(y, false, 'blue');
    assert.deepEqual(await q, {approved: false, value: ''});
    assert.equal(flow.pending.envCreationTable().size, 0);
});

test('命令卡手动裁定只结算一次，未批准不得执行或创建授权', async () => {
    const {flow, a, calls} = setup();
    const msg: any = {toolCallId: 'review'};
    const result = flow.commands.requestCommandApproval(a, msg, {command: 'echo sample', shell: 'cmd', manualRequired: true});
    assert.equal(msg.approval.singleUse, true);
    assert.equal(msg.approval.shell, 'cmd');
    assert.equal(msg.status, 'pending');
    flow.decideApproval(msg, false, '');
    flow.decideApproval(msg, false, '');
    assert.equal((await result as any).approved, false);
    assert.equal(calls.filter(x => x === 'decision').length, 1);
    assert.equal(calls.includes('config'), false);
});

test('Full 直接授权桌面控制，降级后旧副本仍需审批', async () => {
    const {flow, calls, a} = setup();
    a.scope = 'full';
    const session = {...a};
    const request = () => flow.actions.runRequestDesktopControl({session, toolMessage: {toolCallId: 'desktop'}}, {});
    assert.match(await request(), /完全权限.*windows_control_mode/);
    assert.equal(flow.pending.size(), 0);
    assert.deepEqual(calls, ['desktop']);
    const pending = request();
    a.scope = 'ask';
    await settle();
    assert.equal(flow.pending.size(), 1);
    flow.cancelPendingApprovals('stop', a.id);
    assert.match(await pending, /未开启/);
    assert.equal(calls.filter(v => v === 'desktop').length, 1);
});

test('动作卡缺上下文、被拒或取消时不调用桌面和消息开关；仅模拟 UI 与权限端口', async () => {
    const {flow, calls, a} = setup();
    assert.equal((await flow.actions.requestActionApproval(null, null, {})).approved, false);
    const toolMessage = {toolCallId: 'toggle'};
    const p = flow.actions.runRequestBridgeMailbox({session: a, toolMessage}, {enabled: true});
    await settle();
    assert.equal(flow.pending.size(), 1);
    flow.decideApproval(toolMessage, false, '');
    assert.match(await p, /拒绝/);
    const q = flow.actions.runRequestDesktopControl({session: a, toolMessage: {toolCallId: 'desktop'}}, {});
    await settle();
    assert.equal(flow.pending.size(), 1);
    flow.cancelPendingApprovals('stop', 'A');
    assert.match(await q, /未开启/);
    assert.equal(calls.some(v => ['desktop', 'mailbox', 'refresh'].includes(v)), false);
});
