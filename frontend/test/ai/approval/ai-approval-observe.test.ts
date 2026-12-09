// ai-approval-observe.test.ts：审批观测面的行为测试。
//
// 这些分支此前只能靠源码切片断言（60 秒催办的三条分支、审计环容量、actor 归属）。
// 现在直接构造模块，用假时钟与假定时器跑真实分支。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createApprovalObserve, PERMISSION_AUDIT_LIMIT} from '../../../src/ai/session/ai-approval-observe.ts';

function makeRig(overrides: any = {}) {
    const state: any = {
        now: 1000,
        activity: [] as any[],
        rendered: 0,
        unread: [] as any[],
        notified: [] as any[],
        timers: [] as Array<() => void>,
        foreground: true,
        open: true,
        current: null as any,
        notifyApprove: true,
        actor: 'ai',
    };
    const deps = {
        now: () => state.now,
        logActivity: (action: any, target: any, detail: any, extra: any) => state.activity.push({action, target, detail, extra}),
        actorOfSource: (source: any) => {
            state.lastSource = source;
            return state.actor;
        },
        renderPermissionSettings: () => { state.rendered++; },
        setSessionUnread: (session: any, status: any) => state.unread.push({session, status}),
        notifyDesktop: (options: any) => state.notified.push(options),
        appForeground: () => Promise.resolve(state.foreground),
        isOpen: () => state.open,
        currentSession: () => state.current,
        notifyApproveEnabled: () => state.notifyApprove,
        schedule: (fn: () => void, ms: number) => { state.timers.push(fn); state.lastDelay = ms; return 0; },
        ...overrides,
    };
    return {mod: createApprovalObserve(deps), state};
}

test('审计环只保留最近 60 条，且每条带时间戳与来源', () => {
    const {mod, state} = makeRig();
    for (let i = 0; i < PERMISSION_AUDIT_LIMIT + 5; i++) {
        state.now = 1000 + i;
        mod.log('command', 'subject-' + i, 'ask', 'rule', 'r');
    }
    const snap = mod.snapshot();
    assert.equal(snap.length, PERMISSION_AUDIT_LIMIT);
    assert.equal(snap[0].subject, 'subject-5');
    assert.equal(snap[snap.length - 1].subject, 'subject-' + (PERMISSION_AUDIT_LIMIT + 4));
    assert.equal(snap[0].at, 1005);
    assert.equal(snap[0].source, 'rule');
});

test('only allow / deny 落盘，ask 只进内存环', () => {
    const {mod, state} = makeRig();
    mod.log('command', 'ls', 'ask', 'classifier', '');
    assert.equal(state.activity.length, 0);
    assert.equal(mod.snapshot().length, 1);

    state.actor = 'user';
    mod.log('write', '/a/b', 'allow', 'user-rule', 'rule-1');
    assert.deepEqual(state.activity[0].action, 'ai.approve');
    assert.deepEqual(state.activity[0].extra, {actor: 'user', source: 'user-rule'});
    assert.equal(state.activity[0].detail.kind, 'write');

    state.actor = 'system';
    mod.log('command', 'rm', 'deny', 'isolation', '');
    assert.deepEqual(state.activity[1].action, 'ai.deny');
    assert.equal(state.activity[1].extra.actor, 'system');
    assert.equal(state.activity[1].extra.source, 'isolation');
    assert.equal(state.rendered, 3);
});

test('subject 截断到 300 字符，空来源回落 ai', () => {
    const {mod, state} = makeRig();
    mod.log('command', 'x'.repeat(500), 'allow', '', '');
    const rec = mod.snapshot()[0];
    assert.equal(rec.subject.length, 300);
    assert.equal(rec.source, '');
    assert.equal(state.activity[0].extra.source, 'ai');
});

test('waiting：无会话时完全不动', () => {
    const {mod, state} = makeRig();
    mod.waiting(null, {state: 'pending'}, '待审批', '正文');
    assert.equal(state.unread.length, 0);
    assert.equal(state.notified.length, 0);
    assert.equal(state.timers.length, 0);
});

test('waiting：通知开关关闭 → 打未读但不弹通知、不排催办', () => {
    const {mod, state} = makeRig({notifyApproveEnabled: () => false});
    const session = {id: 's1'};
    mod.waiting(session, {state: 'pending'}, '待审批', '正文');
    assert.equal(state.unread.length, 1);
    assert.equal(state.notified.length, 0);
    assert.equal(state.timers.length, 0);
});

test('waiting：前台且正看这个会话 → 不排 60 秒催办', async () => {
    const session = {id: 's1'};
    const {mod, state} = makeRig();
    state.current = session;
    mod.waiting(session, {state: 'pending'}, '待审批', '正文');
    assert.equal(state.notified.length, 1);
    assert.equal(state.notified[0].kind, 'info');
    await Promise.resolve();
    assert.equal(state.timers.length, 0);
});

test('waiting：后台或看别的会话 → 1 分钟后补一条「仍在等待」', async () => {
    const session = {id: 's1', title: '会话甲'};
    const {mod, state} = makeRig();
    state.current = {id: 's2'};
    mod.waiting(session, {state: 'pending'}, '待审批', '正文');
    await Promise.resolve();
    assert.equal(state.timers.length, 1);
    assert.equal(state.lastDelay, 60000);
    state.timers[0]();
    assert.equal(state.notified.length, 2);
    assert.equal(state.notified[1].title, '待审批（仍在等待）');
    assert.match(state.notified[1].body, /已等待超过 1 分钟/);
});

test('waiting：审批已裁决则催办静默', async () => {
    const session = {id: 's1'};
    const {mod, state} = makeRig();
    state.foreground = false;
    mod.waiting(session, {state: 'approved'}, '待审批', '正文');
    await Promise.resolve();
    state.timers[0]();
    assert.equal(state.notified.length, 1);
});
