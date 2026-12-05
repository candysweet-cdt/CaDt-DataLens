// ai-read-approval.test.ts —— 工作区外读授权链（B11 自 ai-panel.ts 迁入
// compose/tools-functions-factory.ts 的 createReadApprovalResolver）的行为测试。
// （B16：函数体自 tools-factory 移到 tools-functions-factory，import 路径随之更新。）
//
// 这条链是安全路径（读授权），搬迁前 test/ai 下只有 read-bundle.test.ts 对它的
// **mock**（接线侧），实现本身零覆盖——按 B11 批次要求先补用例再搬。这里锁四类口径：
//   允许（工作区内 / auto 档静默放行）、拒绝（read 档 × 应用数据目录硬拒）、
//   记住（已批准读根放行 + 审批卡「记住」粒度：单文件记父目录、scanRoot 记目录本身、
//   appdata 敏感卡记文件自身）、跨根（子代理不弹卡、报回主代理指引）。
// 判定层（appDataAccessVerdict / decidePermission / userNamedPath）用真实实现——
// 它们有自己的纯函数测试；这里只 mock 宿主闭包能力（路径解析 / 读根 / 审批登记 / 审计）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadApprovalResolver} from '../../../src/ai/compose/tools-functions-factory.ts';

// over 是逐例覆写的授权链开关（档位 / 读根 / 审批答案等），键随用例增长 → any。
function setup(over: any = {}) {
    const calls = {approvals: [], logs: []};
    const session = over.session || {title: '测试会话', messages: []};
    const resolver = createReadApprovalResolver({
        currentScopeOf: () => over.scope || 'edit',
        sessionById: (id) => (over.sessions || {})[id] || null,
        // 模拟真实 aiResolveScopePath 的两条出口：工作区内原样返回；
        // 工作区外抛 {outOfWorkspace:true, absPath}（带绝对路径）。
        aiResolveScopePath: (value) => {
            if (over.inScope) return String(value);
            const e: any = new Error('out of workspace');
            e.outOfWorkspace = true;
            e.absPath = String(value);
            throw e;
        },
        getAIAppDir: async () => over.appDir || '',
        approvedReadRoots: () => over.approvedRoots || [],
        registerPendingApproval: (ses, toolMessage, approval, notifyBody) => {
            calls.approvals.push({approval, notifyBody});
            return over.answer || {approved: true};
        },
        ensureProjectRules: async () => over.rules || null,
        logPermission: (...args) => calls.logs.push(args),
    });
    const ctx = {session, toolMessage: over.noToolMessage ? null : {id: 'm1'}};
    return {resolver, calls, ctx};
}

test('工作区内路径直接放行（不弹卡、不记审计）', async () => {
    const {resolver, calls, ctx} = setup({inScope: true, scope: 'edit'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', '/ws/a.txt');
    assert.deepEqual(r, {ok: true, path: '/ws/a.txt'});
    assert.equal(calls.approvals.length, 0, '工作区内读取不该弹审批卡');
    assert.equal(calls.logs.length, 0);
});

test('read 档 × 应用数据目录敏感路径：硬拒且不给审批卡', async () => {
    const {resolver, calls, ctx} = setup({scope: 'read', appDir: 'D:/appdata'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/appdata/ai-config.json');
    assert.equal(r.ok, false);
    assert.match(r.message, /应用数据目录/, '拒绝文案应说明是应用数据目录');
    assert.equal(calls.approvals.length, 0, 'read 档是唯一防线，连审批卡都不给');
    assert.equal(calls.logs.length, 0);
});

test('产物子树（appdata/ai-artifacts）放行：读回自己落盘的上下文指针', async () => {
    const {resolver, calls, ctx} = setup({scope: 'edit', appDir: 'D:/appdata'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/appdata/ai-artifacts/t1/full.md');
    assert.equal(r.ok, true, '产物子树不需要工作区授权');
    assert.equal(calls.approvals.length, 0);
});

test('已记住读根（session.readRoots 覆盖）直接放行，例行读不记审计', async () => {
    const {resolver, calls, ctx} = setup({
        scope: 'edit',
        session: {title: '测试会话', readRoots: ['D:/outside'], messages: []},
    });
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.deepEqual(r, {ok: true, path: 'D:/outside/a.txt'});
    assert.equal(calls.approvals.length, 0, '已批准读根不该再弹卡');
    assert.equal(calls.logs.length, 0, '点名/已批准的例行读不记审计');
});

test('工作区外单文件弹审批卡：「记住」粒度是父目录；批准后放行', async () => {
    const {resolver, calls, ctx} = setup({scope: 'edit'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.deepEqual(r, {ok: true, path: 'D:/outside/a.txt'});
    assert.equal(calls.approvals.length, 1);
    const {approval, notifyBody} = calls.approvals[0];
    assert.equal(approval.kind, 'read');
    assert.equal(approval.rootDir, 'D:/outside', '单文件读取记住父目录');
    assert.equal(approval.isDir, false);
    assert.match(notifyBody, /想读取工作区外/, '审批提示应说明是工作区外读取');
});

test('用户拒绝审批卡：返回带「不要重复尝试」的指引', async () => {
    const {resolver, ctx} = setup({scope: 'edit', answer: {approved: false}});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.equal(r.ok, false);
    assert.match(r.message, /不要重复尝试该路径/);
});

test('扫描类工具（scanRoot）：「记住」粒度是目录本身，动词是「搜索」', async () => {
    const {resolver, calls, ctx} = setup({scope: 'edit'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'search_text', 'D:/outside', {scanRoot: true});
    assert.deepEqual(r, {ok: true, path: 'D:/outside'});
    const {approval, notifyBody} = calls.approvals[0];
    assert.equal(approval.rootDir, 'D:/outside', '扫描起点记目录本身');
    assert.equal(approval.isDir, true);
    assert.match(notifyBody, /想搜索/, 'search_text 的审批动词应是「搜索」');
    assert.doesNotMatch(notifyBody, /想读取/);
});

test('appdata 敏感审批卡：rootDir 记文件自身（记父目录会把整个 appdata 放行）', async () => {
    const {resolver, calls, ctx} = setup({scope: 'edit', appDir: 'D:/appdata'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/appdata/ai-config.json');
    assert.equal(r.ok, true, 'edit 档交审批卡，批准后放行');
    const {approval, notifyBody} = calls.approvals[0];
    assert.equal(approval.rootDir, 'D:/appdata/ai-config.json', '敏感卡必须记文件自身，不许记 appdata 根');
    assert.ok(approval.sensitiveHint, '敏感卡应带 sensitiveHint 让用户看清批准对象');
    assert.match(notifyBody, /应用数据目录/);
});

test('子代理跨根未获授权：不弹审批卡，指引经 agent_send 找主代理', async () => {
    const {resolver, calls, ctx} = setup({
        scope: 'edit',
        session: {title: '子会话', parentSessionId: 'p1', messages: []},
        sessions: {p1: {title: '主会话', messages: []}},
    });
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.equal(r.ok, false);
    assert.match(r.message, /子代理不弹审批卡/, '接管卡按 currentSession 匹配，子会话弹了会永久悬挂');
    assert.match(r.message, /agent_send/, '应指引报回主代理发起授权');
    assert.equal(calls.approvals.length, 0);
});

test('子代理回查父会话读根：父会话已记住的目录同样放行', async () => {
    const {resolver, calls, ctx} = setup({
        scope: 'edit',
        session: {title: '子会话', parentSessionId: 'p1', messages: []},
        sessions: {p1: {title: '主会话', readRoots: ['D:/outside'], messages: []}},
    });
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.deepEqual(r, {ok: true, path: 'D:/outside/a.txt'}, '父会话的已批准读根对子代理同样生效');
    assert.equal(calls.approvals.length, 0);
});

test('auto 档工作区外静默放行，但「模型起意」要记审计', async () => {
    const {resolver, calls, ctx} = setup({scope: 'auto'});
    const r = await resolver.resolveReadPathWithApproval(ctx, 'read_file', 'D:/outside/a.txt');
    assert.deepEqual(r, {ok: true, path: 'D:/outside/a.txt'});
    assert.equal(calls.logs.length, 1, 'auto 档的静默放行必须留痕');
    assert.equal(calls.logs[0][0], 'read');
    assert.equal(calls.logs[0][2], 'allow');
    assert.equal(calls.logs[0][3], 'auto');
});
