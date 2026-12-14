import test from 'node:test';
import assert from 'node:assert/strict';
import {createApprovalWorkflow} from '../../../src/ai/approval/index.ts';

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

test('编排编辑器与宿主持有同一条审批：仅取消一次、清理句柄、不保留下一次卡片', async () => {
    const {flow, a} = setup();
    const msg = {toolCallId: 'plan'};
    let n = 0;
    const editor = {title: 'review', cancelFromHost: () => { n++; }};
    const held = flow.requestOrchestrationApproval(a, msg, editor, 'control');
    await settle();
    assert.equal(flow.takeover.getOrchestrationApproval(msg), editor);
    flow.cancelPendingApprovals('stop', 'A');
    flow.cancelPendingApprovals('stop', 'A');
    assert.deepEqual(await held, {approved: false, cancelled: true});
    assert.equal(n, 1);
    assert.equal(flow.takeover.getOrchestrationApproval(msg), null);
    assert.equal((await flow.requestOrchestrationApproval(a, msg, null, 'plan')).approved, false);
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
