// ai-delete-exec.test.ts —— delete_path 的删除执行协调（闸门链 + 逐条删除）。
//
// 第二阶段切口：它与写入平行但**更严**，三条差异各有一组断言：
// ① 没有「记住」通道（decidePermission 不传 sessionAllow）；
// ② 子代理确定性拒绝；
// ③ 整单一张卡：任一 deny 整单拒、ask 与 allow 混合时整单弹卡。
// 执行侧两条硬约束也各有一组：默认进回收站（不退化成不可恢复直删）、单条失败不中断其余。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIDeleteExec} from '../../../src/ai/tools/ai-delete-exec.ts';

function makeEnv(over = {}) {
    const calls = [];
    const deleted = [];
    const env = {
        scopeOf: () => 'edit',
        projectRules: async () => { calls.push('rules'); return {}; },
        toolHalted: () => false,
        scopeRootOf: () => 'D:/ws',
        relPathOf: (root, path) => String(path).replace(root + '/', ''),
        ruleSubject: (rel) => rel,
        normalizeWorktree: (v) => v || null,
        mainRootWriteVerdict: () => ({verdict: 'allow'}),
        logPermission: (kind, subject, decision, source, rule) => calls.push('log:' + kind + ':' + decision + ':' + source),
        refreshTool: () => calls.push('refresh'),
        decidePermission: () => ({decision: 'allow', source: 'auto', rule: ''}),
        persistApproval: () => calls.push('persistApproval'),
        requestDeleteApproval: async () => { calls.push('ask'); return {approved: true}; },
        orchestration: () => null,
        backend: () => ({
            DeleteEntryRecycle: async (path) => { calls.push('recycle:' + path); deleted.push(path); },
            DeleteEntryPermanent: async (path) => { calls.push('permanent:' + path); deleted.push(path); },
        }),
        notifyFileChanged: (path) => calls.push('notify:' + path),
        humanSizeBytes: (size) => size + ' B',
    };
    return {deps: {...env, ...over}, calls, deleted, env};
}

const session = (over = {}) => ({id: 's1', scope: 'edit', ...over});
// 用例要给 tm 挂 approval 字段（真实 tool message 形状的一部分）→ 返回放宽
const toolMessage = (): any => ({toolCallId: 'tc1', status: 'pending', content: ''});
const entry = (over = {}) => ({path: 'D:/ws/a.ts', relPath: 'a.ts', impact: {isDir: false, size: 10}, ...over});
const info = (entries, over = {}) => ({tool: 'delete_path', entries, ...over});

// ---------- ① 没有「记住」通道 ----------

test('decidePermission 不传 sessionAllow（授权写 ≠ 授权删）', async () => {
    const seen = [];
    const {deps} = makeEnv({
        decidePermission: (input) => { seen.push(input); return {decision: 'ask', source: 'risky', rule: ''}; },
    });
    const mod = createAIDeleteExec(deps);
    await mod.applyDelete(session(), toolMessage(), info([entry()]));
    assert.equal('sessionAllow' in seen[0], false, '删除判定绝不能带「本会话已批准」的放行口');
    assert.equal(seen[0].kind, 'delete');
});

// ---------- ② 子代理确定性拒绝 ----------

test('子代理：删除一律拒，并指引由主代理发起', async () => {
    const {deps, calls, deleted} = makeEnv();
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session({parentSessionId: 'p'}), toolMessage(), info([entry()]));
    assert.match(out, /子代理没有审批通道，不能删除文件/);
    assert.ok(calls.includes('log:delete:deny:agent-caps'));
    assert.deepEqual(deleted, []);
});

// ---------- ③ 整单一张卡 ----------

test('任一 deny 整单拒：文案点名该条目并说明「整单未执行」', async () => {
    const {deps, deleted} = makeEnv({
        decidePermission: (input) => (input.subject === 'b.ts'
            ? {decision: 'deny', source: 'project', rule: 'Delete(b.ts)'}
            : {decision: 'allow', source: 'auto', rule: ''}),
    });
    const mod = createAIDeleteExec(deps);
    const tm = toolMessage();
    const out = await mod.applyDelete(session(), tm, info([entry(), entry({path: 'D:/ws/b.ts', relPath: 'b.ts'})]));
    assert.match(out, /项目权限规则禁止删除：b\.ts（规则 Delete\(b\.ts\)），整单未执行/);
    assert.match(out, /请从清单中移除该条目后重新发起/);
    assert.equal(tm.approval.state, 'denied');
    assert.deepEqual(deleted, [], '一条都不许删');
});

test('ask 与 allow 混合：整单弹一次卡，批准覆盖整单', async () => {
    let asked = 0;
    const {deps, deleted} = makeEnv({
        decidePermission: (input) => (input.subject === 'b.ts'
            ? {decision: 'ask', source: 'risky', rule: ''}
            : {decision: 'allow', source: 'auto', rule: ''}),
        requestDeleteApproval: async () => { asked += 1; return {approved: true}; },
    });
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session(), toolMessage(), info([entry(), entry({path: 'D:/ws/b.ts', relPath: 'b.ts'})]));
    assert.equal(asked, 1, '整单只弹一张卡');
    assert.equal(deleted.length, 2, '批准覆盖整单');
    assert.match(out, /已移入系统回收站 2 个条目/);
});

test('审批拒绝与停止的文案不同', async () => {
    const refused = makeEnv({decidePermission: () => ({decision: 'ask', source: 'risky', rule: ''}), requestDeleteApproval: async () => ({approved: false})});
    assert.equal(await createAIDeleteExec(refused.deps).applyDelete(session(), toolMessage(), info([entry()])),
        '用户取消了本次删除，条目未动。');

    const stopped = makeEnv({decidePermission: () => ({decision: 'ask', source: 'risky', rule: ''}), requestDeleteApproval: async () => ({approved: false, cancelled: true})});
    assert.equal(await createAIDeleteExec(stopped.deps).applyDelete(session(), toolMessage(), info([entry()])),
        '用户已停止生成，删除已取消。');
});

// ---------- 风险合成 ----------

test('风险合成：脏文件 / 工作区外 / appdata 敏感 / 超量级 / 请求彻底删除 都转人工', async () => {
    const cases = [
        {label: '脏文件', entries: [entry({dirty: true})]},
        {label: '工作区外', entries: [entry({outOfWorkspace: true})]},
        {label: 'appdata', entries: [entry({appDataSensitive: true})]},
        {label: '超量级', entries: [entry({impact: {isDir: true, entries: 999}})]},
    ];
    for (const c of cases) {
        let asked = false;
        const {deps} = makeEnv({
            decidePermission: (input) => (input.risky ? {decision: 'ask', source: 'risky', rule: ''} : {decision: 'allow', source: 'auto', rule: ''}),
            requestDeleteApproval: async () => { asked = true; return {approved: true}; },
        });
        await createAIDeleteExec(deps).applyDelete(session(), toolMessage(), info(c.entries));
        assert.equal(asked, true, c.label + ' 必须转人工');
    }
});

// ---------- 执行侧 ----------

test('默认走回收站：绝不退化成不可恢复直删', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session(), toolMessage(), info([entry()]));
    assert.ok(calls.includes('recycle:D:/ws/a.ts'));
    assert.equal(calls.some((c) => c.startsWith('permanent:')), false);
    assert.match(out, /已移入系统回收站：a\.ts（10 B）。可在系统回收站还原。/);
});

test('彻底删除：模型请求 + 人工批准才走永久删除，且提示不可恢复', async () => {
    const {deps, calls} = makeEnv({
        decidePermission: () => ({decision: 'ask', source: 'risky', rule: ''}),
        requestDeleteApproval: async () => ({approved: true, permanent: true}),
    });
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session(), toolMessage(), info([entry()]));
    assert.ok(calls.includes('permanent:D:/ws/a.ts'));
    assert.match(out, /已彻底删除：a\.ts（不进回收站，不可恢复）/);
});

test('后端缺回收站绑定：明确报错而不是静默失败', async () => {
    const {deps} = makeEnv({backend: () => ({})});
    await assert.rejects(() => createAIDeleteExec(deps).applyDelete(session(), toolMessage(), info([entry()])),
        /当前版本不支持回收站删除/);
});

test('单条失败不中断其余：成功的照常删、结果里汇总失败', async () => {
    const {deps} = makeEnv({
        backend: () => ({
            DeleteEntryRecycle: async (path) => {
                if (path.includes('bad')) throw new Error('被占用');
            },
        }),
    });
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session(), toolMessage(), info([
        entry({path: 'D:/ws/ok.ts', relPath: 'ok.ts'}),
        entry({path: 'D:/ws/bad.ts', relPath: 'bad.ts'}),
    ]));
    assert.match(out, /已移入系统回收站 1 个条目/);
    assert.match(out, /失败 1 条：bad\.ts：被占用/);
});

test('全部失败：抛错并给审批卡留失败痕', async () => {
    const {deps} = makeEnv({
        backend: () => ({DeleteEntryRecycle: async () => { throw new Error('磁盘炸了'); }}),
    });
    const tm = toolMessage();
    tm.approval = {state: 'approved'};
    await assert.rejects(() => createAIDeleteExec(deps).applyDelete(session(), tm, info([entry()])),
        /删除全部失败：a\.ts：磁盘炸了/);
    assert.equal(tm.approval.state, 'failed');
});

// ---------- 闸门顺序 ----------

test('停止闸最前：已停止就不弹卡也不删', async () => {
    const {deps, calls, deleted} = makeEnv({toolHalted: () => true});
    const tm = toolMessage();
    const out = await createAIDeleteExec(deps).applyDelete(session(), tm, info([entry()]));
    assert.equal(out, '用户已停止生成，删除已取消。');
    assert.equal(tm.status, 'error');
    assert.equal(calls.includes('ask'), false);
    assert.deepEqual(deleted, []);
});

test('隔离写闸：逐条判，任一条 deny 整单拒', async () => {
    const {deps, deleted} = makeEnv({
        mainRootWriteVerdict: (wt, rel) => (rel === 'b.ts'
            ? {verdict: 'deny', message: '主根只读：请走 worktree_manage export'}
            : {verdict: 'allow'}),
    });
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session({worktree: {name: 'wt'}}), toolMessage(),
        info([entry(), entry({path: 'D:/ws/b.ts', relPath: 'b.ts'})]));
    assert.equal(out, '主根只读：请走 worktree_manage export');
    assert.deepEqual(deleted, []);
});

test('编排 owns 闸：任一条不在本批 owns 内 → 整单停并点名该条目', async () => {
    const {deps, deleted} = makeEnv({
        orchestration: () => ({
            authorizeWrite: async (s, path) => (path.includes('b.ts') ? {allowed: false, message: '路径不在本批 owns 内'} : {allowed: true}),
        }),
    });
    const mod = createAIDeleteExec(deps);
    const out = await mod.applyDelete(session(), toolMessage(),
        info([entry(), entry({path: 'D:/ws/b.ts', relPath: 'b.ts'})]));
    assert.match(out, /路径不在本批 owns 内（条目 b\.ts，整单未执行）/);
    assert.deepEqual(deleted, []);
});
