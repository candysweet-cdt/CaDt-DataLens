// ai-cli-session-target.test.ts：--resume / --fork-session 的落点判定（归属、档位、占用、读盘、分叉）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    cliForkTitle,
    isWiderThanSession,
    pickResumeTarget,
    resolveCLISessionTarget,
} from '../../../src/ai/session/ai-cli-session-target.ts';

// 与面板 workspaceKeyOf 同口径：分隔符折平 + 小写（真实 key 是 d:/repo 形态，不是 d:\repo）。
const keyOf = (s: any) => String((s && s.workspace) || '').replace(/[\\/]/g, '/').toLowerCase();

function harness(opts: any = {}) {
    const calls: any = {added: [], persisted: 0, loaded: [], leases: []};
    const sessions = opts.sessions || [];
    const deps = {
        sessionList: () => sessions,
        sessionById: (id: string) => sessions.find((s: any) => s.id === id) || null,
        loadSession: async (session: any) => {
            calls.loaded.push(session.id);
            if (opts.loadFail) session._loadError = opts.loadFail;
            return !opts.loadFail;
        },
        createSessionData: (title: string) => ({id: 'new-1', title, messages: [], workspace: '', group: ''}),
        addSession: (session: any) => { calls.added.push(session); },
        persistSessions: () => { calls.persisted += 1; },
        isBusy: (id: string) => (opts.busyIds || []).includes(id),
        leaseBusy: async (id: string) => {
            calls.leases.push(id);
            if (opts.leaseError) throw new Error(opts.leaseError);
            return (opts.leaseBusyIds || []).includes(id);
        },
        workspaceKeyOf: keyOf,
        scopeOf: (session: any) => (session && session.scope) || 'read',
        now: () => opts.now || 1700000000000,
    };
    return {calls, deps};
}

const req = (over: any = {}) => ({
    resume: 's-1', fork: false, workspaceKey: 'd:/repo', runId: 'a1b2c3d4e5f6', permission: 'read', ...over,
});

test('pickResumeTarget：按 id 命中', () => {
    const sessions = [{id: 's-1', workspace: 'D:\\repo', updatedAt: 5}, {id: 's-2', workspace: 'D:\\repo', updatedAt: 9}];
    const out = pickResumeTarget(sessions, {resume: 's-1', workspaceKey: 'd:/repo', keyOf});
    assert.equal(out.session && out.session.id, 's-1');
    assert.equal(out.reason, '');
});

test('pickResumeTarget：id 不存在时报 not_found 并说明可能原因', () => {
    const out = pickResumeTarget([{id: 's-1'}], {resume: 'nope', workspaceKey: 'k', keyOf});
    assert.equal(out.session, null);
    assert.equal(out.reason, 'not_found');
    assert.match(out.message, /nope/);
});

test('pickResumeTarget：latest 取本工作区最近更新的一条', () => {
    const sessions = [
        {id: 'old', workspace: 'D:\\repo', updatedAt: 10},
        {id: 'new', workspace: 'D:\\repo', updatedAt: 20},
        {id: 'other', workspace: 'D:\\elsewhere', updatedAt: 99},
        {id: 'archived', workspace: 'D:\\repo', updatedAt: 999, archivedAt: 1},
        {id: 'fresh', workspace: 'D:\\repo'}, // 没有 updatedAt，按 0 处理
    ];
    const out = pickResumeTarget(sessions, {resume: 'latest', workspaceKey: 'd:/repo', keyOf});
    assert.equal(out.session.id, 'new', '跨工作区与归档的都不能选，数值方向不能写反');
});

test('pickResumeTarget：latest 在本工作区无会话时给出可执行的下一步', () => {
    const out = pickResumeTarget([{id: 'x', workspace: 'D:\\other'}], {resume: 'latest', workspaceKey: 'd:/repo', keyOf});
    assert.equal(out.reason, 'not_found');
    assert.match(out.message, /--cwd/);
});

test('isWiderThanSession：SCOPE_RANK 数值小=更宽，方向必须与无头新建会话一致', () => {
    // full:0 auto:1 edit:2 read:3
    assert.equal(isWiderThanSession('full', 'read'), true, 'read 会话上请求 full 是变宽');
    assert.equal(isWiderThanSession('auto', 'read'), true);
    assert.equal(isWiderThanSession('read', 'auto'), false, '变窄要放行');
    assert.equal(isWiderThanSession('auto', 'auto'), false, '同档放行');
    assert.equal(isWiderThanSession('full', 'full'), false);
    assert.equal(isWiderThanSession('auto', ''), true, '会话档位未知时按最窄（read）算，不许借机上浮');
    assert.equal(isWiderThanSession('read', ''), false, '未知会话档 = read，请求 read 同档放行');
});

test('resolve：默认续跑同一会话，不建新会话也不落盘', async () => {
    const h = harness({sessions: [{id: 's-1', workspace: 'D:\\repo', scope: 'read', messages: [{role: 'user'}]}]});
    const out = await resolveCLISessionTarget(h.deps as any, req());
    assert.deepEqual(out, {ok: true, mode: 'resumed', sessionId: 's-1', scope: 'read', keep: true});
    assert.equal(h.calls.added.length, 0);
    assert.equal(h.calls.persisted, 0, '只读续跑不该改动会话表');
});

test('resolve：跨工作区拒绝，并说明为什么不能放行', async () => {
    const h = harness({sessions: [{id: 's-1', workspace: 'D:\\other', scope: 'read'}]});
    const out = await resolveCLISessionTarget(h.deps as any, req());
    assert.equal(out.ok, false);
    assert.equal((out as any).reason, 'wrong_workspace');
    assert.match((out as any).message, /--cwd/);
});

test('resolve：档位更宽拒绝（这是无头唯一的受控写入口）', async () => {
    const h = harness({sessions: [{id: 's-1', workspace: 'D:\\repo', scope: 'read'}]});
    const out = await resolveCLISessionTarget(h.deps as any, req({permission: 'auto'}));
    assert.equal(out.ok, false);
    assert.equal((out as any).reason, 'too_wide');
    assert.match((out as any).message, /先在面板里把这条会话切到对应档位/);
});

test('resolve：会话本身已是 auto 时允许 auto 续跑（受控写档出口）', async () => {
    const h = harness({sessions: [{id: 's-1', workspace: 'D:\\repo', scope: 'auto'}]});
    const out = await resolveCLISessionTarget(h.deps as any, req({permission: 'auto'}));
    assert.equal(out.ok, true);
    assert.equal((out as any).scope, 'auto');
});

test('resolve：本地在跑或租约被持有都报 busy，且不落任何写入', async () => {
    const local = harness({sessions: [{id: 's-1', workspace: 'D:\\repo'}], busyIds: ['s-1']});
    const a = await resolveCLISessionTarget(local.deps as any, req());
    assert.equal((a as any).reason, 'busy');
    assert.equal(local.calls.leases.length, 0, '本地已忙就不必再问租约');

    const remote = harness({sessions: [{id: 's-1', workspace: 'D:\\repo'}], leaseBusyIds: ['s-1']});
    const b = await resolveCLISessionTarget(remote.deps as any, req());
    assert.equal((b as any).reason, 'busy');
    assert.match((b as any).message, /租约/);
    assert.equal(remote.calls.added.length, 0);
});

test('resolve：租约探测本身失败不阻断续跑（读不到 ≠ 被占用）', async () => {
    const h = harness({sessions: [{id: 's-1', workspace: 'D:\\repo'}], leaseError: '后端未就绪'});
    const out = await resolveCLISessionTarget(h.deps as any, req());
    assert.equal(out.ok, true, '探测失败不该让续跑整体不可用；真互斥在起轮 acquire 时兜底');
});

test('resolve：懒加载会话先读盘，读不出来拒绝起轮', async () => {
    const sessions = [{id: 's-1', workspace: 'D:\\repo', _stub: true}];
    const ok = harness({sessions});
    const out = await resolveCLISessionTarget(ok.deps as any, req());
    assert.equal(out.ok, true);
    assert.deepEqual(ok.calls.loaded, ['s-1'], '必须先补正文');

    const bad = harness({sessions: [{id: 's-1', workspace: 'D:\\repo', _stub: true}], loadFail: '磁盘读失败'});
    const out2 = await resolveCLISessionTarget(bad.deps as any, req());
    assert.equal((out2 as any).reason, 'load_failed');
    assert.match((out2 as any).message, /磁盘读失败/);
});

test('resolve：fork 建新会话、继承消息与设置、源会话不动', async () => {
    const source = {
        id: 's-1', workspace: 'D:\\repo', scope: 'auto', title: '排查构建', group: '日常',
        approvedPaths: ['D:\\repo\\a.ts'],
        messages: [
            {role: 'user', content: '第一条'},
            {role: 'assistant', content: '答复', status: 'streaming'},
            {kind: 'changes-summary', role: 'assistant'},
        ],
    };
    const h = harness({sessions: [source]});
    const out = await resolveCLISessionTarget(h.deps as any, req({fork: true, permission: 'auto'}));
    assert.equal(out.ok, true);
    assert.equal((out as any).mode, 'forked');
    assert.equal((out as any).sessionId, 'new-1');
    assert.equal(h.calls.added.length, 1);
    assert.equal(h.calls.persisted, 1);
    const branch = h.calls.added[0];
    assert.match(branch.title, /CLI 分支 · 排查构建 · a1b2c3d4e5f6/);
    assert.equal(branch.workspace, 'D:\\repo', '工作区随源会话（已校验归属一致）');
    assert.equal(branch.scope, 'auto', '档位继承');
    assert.equal(branch.group, '日常', '分组继承');
    assert.equal(branch.approvedPaths.length, 1, '授权凭据继承，否则分叉后又要全批一遍');
    assert.equal(branch.messages.length, 2, '改动汇总卡不带过去');
    assert.equal(branch.messages[1].status, 'done', '生成态按已完成处理');
    // 源会话必须完全不动
    assert.equal(source.messages.length, 3);
    assert.equal(source.messages[1].status, 'streaming');
});

test('cliForkTitle：母会话无名时用兜底标题，总长受控', () => {
    assert.equal(cliForkTitle('写方案', 'abcdef'), 'CLI 分支 · 写方案 · abcdef');
    assert.match(cliForkTitle('', 'run1'), /^CLI 分支 · 会话 · run1$/);
    assert.match(cliForkTitle('新会话', 'run1'), /会话 · run1$/);
    assert.ok(cliForkTitle('很长的标题'.repeat(20), 'run').length <= 52 + 3 + 12, '标题要截断');
});
