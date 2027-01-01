// ai-write-exec.test.ts —— write_file / edit_file 的写入执行协调（闸门顺序）。
//
// 第二阶段切口：这 226 行的价值不在「搬走多少行」，而在**顺序语义**——
// 哪一道闸先拦，决定用户看到什么、留痕记成什么、会不会把该拒的写落到盘上。
// 每一道闸在这里各有一条测试，顺序本身也被钉住（前面的闸拦下时，后面的闸不会被执行）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIWriteExec} from '../../../src/ai/tools/ai-write-exec.ts';

// 依赖注入测试桩：createAIWriteExec 的 deps 是 21 个函数的 DI 契约，
// 逐个镜像 AIWriteExecDeps 只会把契约抄进测试、且桩必然只实现被走到的分支，
// 故桩对象整体放宽到 any（运行时行为仍由被测模块自己校验）。
function makeEnv(over: any = {}) {
    const calls: any[] = [];
    const saved: any[] = [];
    const env = {
        scopeOf: () => 'edit',
        isFileDirty: () => false,
        isAutoWriteRisky: () => false,
        projectRules: async () => { calls.push('rules'); return {}; },
        toolHalted: () => false,
        relPathOf: (root, path) => String(path).replace(root + '/', ''),
        scopeRootOf: () => 'D:/ws',
        ruleSubject: (rel) => rel,
        normalizeWorktree: (v) => v || null,
        mainRootWriteVerdict: () => ({verdict: 'allow'}),
        logPermission: (kind, subject, decision, source, rule) => calls.push('log:' + kind + ':' + decision + ':' + source + (rule ? ':' + rule : '')),
        refreshTool: () => calls.push('refresh'),
        evaluateRules: () => ({decision: '', rule: ''}),
        subWriteVerdict: () => ({verdict: 'allow', source: 'caps'}),
        decidePermission: () => ({decision: 'allow', source: 'auto', rule: ''}),
        isPathApproved: () => false,
        persistApproval: () => calls.push('persistApproval'),
        requestApproval: async () => { calls.push('ask'); return {approved: true}; },
        backend: () => ({
            SaveFileChecked: async (path, content, eol, bom, enc, expectMtime) => {
                calls.push('save:' + path);
                saved.push({path, content, expectMtime});
                return {mtime: '123'};
            },
        }),
        recordWrite: (session, path, mtime) => calls.push('recordWrite:' + path + ':' + mtime),
        recordChange: () => calls.push('recordChange'),
        notifyFileChanged: (path) => calls.push('notify:' + path),
    };
    return {deps: {...env, ...over} as any, calls, saved, env};
}

// 会话 / 工具消息 / 调用信息都是「只带测试关心的字段」的鸭子类型桩，
// 真实 WriteSession 的字段按调用链逐步补齐，测试里按 any 传递。
const session = (over: any = {}): any => ({id: 's1', scope: 'edit', ...over});
const toolMessage = (): any => ({toolCallId: 'tc1', status: 'pending', content: ''});
const info = (over: any = {}): any => ({
    tool: 'write_file', path: 'D:/ws/a.ts', relPath: 'a.ts', content: 'x',
    added: 1, removed: 0, newFile: false, added2: undefined, diff: '', ...over,
});

test('回合写入只调一次，审阅失败不会覆盖成功回执或重发',async()=>{
    for(const mode of ['captured','disabled','observer-error','disconnected','invalid','denied','conflict']) {
        let count=0;
        const {deps,env,saved,calls}=makeEnv();
        deps.turnWrite=()=>({session:'s1',stamp:'lease',opId:'op',turn:mode==='disabled'?'':'turn',
            observe(){if(mode==='observer-error') throw new Error('capture failed');}});
        deps.backend=()=>({...env.backend(),AISaveFileChecked:async (req:any)=>{
            count++;
            assert.equal(req.expected,'v1:test');
            assert.equal(req.path,'D:/ws/a.ts');
            assert.equal(req.observe,undefined);
            if(mode==='disconnected') throw new Error('lost response');
            if(mode==='invalid') return {saved:{}};
            if(mode==='denied') return {rejected:'会话写权已失效'};
            if(mode==='conflict') return {saved:{conflict:true}};
            return {saved:{ok:true,mtime:'123'},captured:mode==='captured'};
        }});
        const tm=toolMessage();
        const result=createAIWriteExec(deps).applyWorkspaceWrite(session(),tm,info({expectedVersion:'v1:test',expectMtime:'999'}));
        if(['disconnected','invalid','denied','conflict'].includes(mode)) {
            await assert.rejects(result,/lost response|无法确认|写权已失效|外部修改/);
            assert.equal(calls.includes('recordChange'),false);
            assert.equal(tm.activityStatus,['denied','conflict'].includes(mode)?'denied':undefined);
        } else {
            assert.match(await result,/已应用更改/);
            assert.ok(calls.includes('recordWrite:D:/ws/a.ts:123'));
        }
        assert.equal(count,1);
        assert.deepEqual(saved,[]);
    }
});

// ---------- ① 停止闸门 ----------

test('停止闸门第一优先：已停止就不再落盘，且状态是 error', async () => {
    const {deps, calls, saved} = makeEnv({toolHalted: () => true});
    const mod = createAIWriteExec(deps);
    const tm = toolMessage();
    const out = await mod.applyWorkspaceWrite(session(), tm, info());
    assert.equal(out, '用户已停止生成，写入已取消。');
    assert.equal(tm.status, 'error');
    assert.equal(tm.content, '用户已停止生成，写入已取消。');
    assert.deepEqual(saved, []);
    assert.equal(calls.some((c) => c.startsWith('log:')), false, '停止闸在规则判定之后、留痕之前');
});

// ---------- ② 主根隔离写闸 ----------

test('隔离区开启：主根写入被拒，卡片标 denied 且不弹审批', async () => {
    const {deps, calls, saved} = makeEnv({
        mainRootWriteVerdict: () => ({verdict: 'deny', message: '主根只读：请走 worktree_manage export'}),
    });
    const mod = createAIWriteExec(deps);
    const tm = toolMessage();
    const out = await mod.applyWorkspaceWrite(session({worktree: {name: 'wt'}}), tm, info());
    assert.equal(out, '主根只读：请走 worktree_manage export');
    assert.equal(tm.activityStatus, 'denied', '不许伪装成「完成」');
    assert.equal(tm.content, '隔离工作区开启期间主根只读');
    assert.ok(calls.includes('log:write:deny:worktree-isolation'));
    assert.equal(calls.includes('ask'), false);
    assert.deepEqual(saved, []);
});

test('隔离写闸只对主会话生效：子代理与 /init 不走它', async () => {
    const denyAll = () => ({verdict: 'deny', message: 'x'});
    const sub = makeEnv({mainRootWriteVerdict: denyAll});
    const outSub = await createAIWriteExec(sub.deps).applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'full'}}}), toolMessage(), info());
    assert.notEqual(outSub, 'x', '子代理不吃主根写闸');

    const appInit = makeEnv({mainRootWriteVerdict: denyAll});
    const outInit = await createAIWriteExec(appInit.deps).applyWorkspaceWrite(
        session({worktree: {name: 'wt'}}), toolMessage(), info({appInitiated: true}));
    assert.notEqual(outInit, 'x', '/init 是应用代发的用户动作');
});

// ---------- ③ 子代理三连 ----------

test('子代理：项目规则 ask 按拒绝处理，并指引「不要重试」', async () => {
    const {deps, saved} = makeEnv({evaluateRules: () => ({decision: 'ask', rule: 'Write(secrets/**)'})});
    const mod = createAIWriteExec(deps);
    const out = await mod.applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'full'}}}), toolMessage(), info());
    assert.match(out, /子代理没有审批通道：写入被拒绝（规则 Write\(secrets\/\*\*\)）/);
    assert.match(out, /不要重试/);
    assert.deepEqual(saved, []);
});

test('子代理：appdata 敏感写入确定性拒绝（对齐读侧 ask→deny，避免倒挂）', async () => {
    const {deps} = makeEnv();
    const mod = createAIWriteExec(deps);
    const out = await mod.applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'danger-full-access'}}}),
        toolMessage(), info({appDataSensitive: true}));
    assert.match(out, /子代理没有审批通道，不能写入其中的文件/);
});

test('子代理：超出可写根被拒', async () => {
    const {deps} = makeEnv({subWriteVerdict: () => ({verdict: 'deny', reason: '超出可写根：D:/other'})});
    const mod = createAIWriteExec(deps);
    const out = await mod.applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'workspace-write'}}}), toolMessage(), info());
    assert.equal(out, '超出可写根：D:/other');
});

// ---------- ④ 主会话 decidePermission ----------

test('主会话 deny：留痕记 deny、审批卡置 denied、不落盘', async () => {
    const {deps, calls, saved} = makeEnv({decidePermission: () => ({decision: 'deny', source: 'project', rule: 'Write(*) '})});
    const mod = createAIWriteExec(deps);
    const tm = toolMessage();
    const out = await mod.applyWorkspaceWrite(session(), tm, info());
    assert.match(out, /项目权限规则禁止写入：a\.ts（规则 Write\(\*\) \)）|项目权限规则禁止写入：a\.ts/);
    assert.equal(tm.approval.state, 'denied');
    assert.equal(tm.status, 'done');
    assert.ok(calls.includes('refresh'));
    assert.deepEqual(saved, []);
});

test('主会话 allow：写「已授权 / 自动放行」两套文案并先落一次审批状态', async () => {
    const auto = makeEnv({decidePermission: () => ({decision: 'allow', source: 'auto', rule: ''})});
    const tmAuto = toolMessage();
    await createAIWriteExec(auto.deps).applyWorkspaceWrite(session(), tmAuto, info());
    assert.equal(tmAuto.content, '自动审批已放行，正在应用更改…');
    assert.equal(tmAuto.approval.remember, 'auto');
    assert.ok(auto.calls.includes('persistApproval'), '放行来源要落盘（否则被排队写盘覆盖成未审批）');

    const pre = makeEnv({decidePermission: () => ({decision: 'allow', source: 'project', rule: 'Write(a.ts)'})});
    const tmPre = toolMessage();
    await createAIWriteExec(pre.deps).applyWorkspaceWrite(session(), tmPre, info());
    assert.equal(tmPre.content, '已授权，正在应用更改…');
    assert.equal(tmPre.approval.remember, 'pre');
});

test('appdata 敏感 + auto 放行 → 强制转人工', async () => {
    const {deps, calls} = makeEnv({
        decidePermission: () => ({decision: 'allow', source: 'auto', rule: ''}),
        requestApproval: async () => { calls.push('ask'); return {approved: true}; },
    });
    const mod = createAIWriteExec(deps);
    await mod.applyWorkspaceWrite(session(), toolMessage(), info({appDataSensitive: true}));
    assert.ok(calls.includes('ask'), 'auto 的静默放行必须转人工');
});

test('user 显式授权（session / project）保留，不因 appdata 被降级', async () => {
    const {deps, calls} = makeEnv({decidePermission: () => ({decision: 'allow', source: 'session', rule: ''})});
    const mod = createAIWriteExec(deps);
    await mod.applyWorkspaceWrite(session(), toolMessage(), info({appDataSensitive: true}));
    assert.equal(calls.includes('ask'), false, '尊重用户显式授权');
});

// ---------- 审批三态 ----------

test('审批拒绝与停止的文案不同', async () => {
    const refused = makeEnv({decidePermission: () => ({decision: 'ask', source: 'risky', rule: ''}), requestApproval: async () => ({approved: false})});
    assert.equal(await createAIWriteExec(refused.deps).applyWorkspaceWrite(session(), toolMessage(), info()),
        '用户放弃了本次更改，文件未修改。');

    const stopped = makeEnv({decidePermission: () => ({decision: 'ask', source: 'risky', rule: ''}), requestApproval: async () => ({approved: false, cancelled: true})});
    assert.equal(await createAIWriteExec(stopped.deps).applyWorkspaceWrite(session(), toolMessage(), info()),
        '用户已停止生成，写操作已取消。');
});

// ---------- ⑥ Go 侧权威边界 ----------

test('子代理 workspace-write：Go 侧边界判定抛错即拒绝', async () => {
    const {deps, calls, saved} = makeEnv({
        backend: () => ({
            WriteBoundaryCheck: async () => { throw new Error('路径穿越 reparse point'); },
            SaveFileChecked: async () => { throw new Error('不该走到落盘'); },
        }),
    });
    const mod = createAIWriteExec(deps);
    const out = await mod.applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'workspace-write', writableRoots: ['D:/ws']}}}),
        toolMessage(), info());
    assert.match(out, /写入被拒绝：路径穿越 reparse point/);
    assert.ok(calls.includes('log:write:deny:agent-caps-go'));
    assert.deepEqual(saved, []);
});

test('full 档子代理不设 Go 边界（用户显式授权完全权限）', async () => {
    const {deps, calls} = makeEnv({
        backend: () => ({
            WriteBoundaryCheck: async () => { calls.push('boundary'); return {}; },
            SaveFileChecked: async () => ({mtime: '1'}),
        }),
    });
    const mod = createAIWriteExec(deps);
    await mod.applyWorkspaceWrite(
        session({parentSessionId: 'p', capabilities: {fs: {mode: 'full'}}}), toolMessage(), info());
    assert.equal(calls.includes('boundary'), false);
});

// ---------- ⑦ 落盘 ----------

test('落盘成功：回写指纹 + 记改动 + 通知 + 结果文案', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIWriteExec(deps);
    const tm = toolMessage();
    const out = await mod.applyWorkspaceWrite(session(), tm, info({added: 3, removed: 1}));
    assert.equal(out, '已应用更改：a.ts（+3 −1）');
    assert.ok(calls.includes('recordWrite:D:/ws/a.ts:123'));
    assert.ok(calls.includes('recordChange'));
    assert.ok(calls.includes('notify:D:/ws/a.ts'));
});

test('落盘冲突 / 被删：拒绝覆盖并抛错，审批卡置 failed', async () => {
    for (const [flag, pattern] of [['conflict', /刚被外部修改/], ['deleted', /已被外部删除/]] as Array<[string, RegExp]>) {
        const {deps} = makeEnv({
            backend: () => ({SaveFileChecked: async () => ({[flag]: true})}),
        });
        const mod = createAIWriteExec(deps);
        const tm = toolMessage();
        tm.approval = {state: 'approved'};
        await assert.rejects(() => mod.applyWorkspaceWrite(session(), tm, info()), pattern);
        assert.equal(tm.approval.state, 'failed', flag + ' 要留下失败痕');
    }
});

test('新文件先建父目录；缺 SaveFileChecked 时回落 SaveFile', async () => {
    const {deps, calls} = makeEnv({
        backend: () => ({
            AIEnsureDir: async (dir) => calls.push('mkdir:' + dir),
            SaveFile: async (path) => calls.push('plainSave:' + path),
        }),
    });
    const mod = createAIWriteExec(deps);
    await mod.applyWorkspaceWrite(session(), toolMessage(), info({newFile: true, path: 'D:/ws/.cadt/x.json'}));
    assert.ok(calls.includes('mkdir:D:/ws/.cadt'));
    assert.ok(calls.includes('plainSave:D:/ws/.cadt/x.json'));
});

test('expectMtime 透传给 SaveFileChecked（最后一道竞态兜底）', async () => {
    const {deps, saved} = makeEnv();
    const mod = createAIWriteExec(deps);
    await mod.applyWorkspaceWrite(session(), toolMessage(), info({expectMtime: '999'}));
    assert.equal(saved[0].expectMtime, '999');
});
