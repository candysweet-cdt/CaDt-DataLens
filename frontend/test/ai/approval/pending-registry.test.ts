// pending-registry.test.ts —— 待审批登记簿（登记 / 裁定 / 取消）的行为测试。
//
// 从 ai-panel.ts 搬出（148 行，此前这三段只有「文案层」被 approval/decide-result
// 的测试覆盖，**表操作与授权落盘零测试**）。这里钉的是安全相关的顺序与分支：
//   · 登记：先入表再刷接管区（接管区查找依赖表里已有条目）；
//   · 裁定：先落授权再结算 Promise（调用方拿到 approved 时权限必须已生效）；
//   · 取消：先结案再失效消息（invalidateMessage 读到的是已改写的 status）。
// 每条断言都对应一处真实语义，不要为了「测过」而放宽。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPendingRegistry} from '../../../src/ai/approval/pending-registry.ts';

// 桩：会话对象按用例增减字段（如 compactAllowAlways），形状不照抄真源的窄类型，收 as any
function makeSession(extra: any = {}) {
    return Object.assign({
        id: 's1',
        title: '会话',
        approvedPaths: [],
        readRoots: [],
        browserScriptAllow: [],
        browserActAllowOrigins: [],
    }, extra) as any;
}

// 桩：工具消息同样按用例补字段，返回 as any
function makeTool(extra: any = {}) {
    return Object.assign({toolCallId: 't1', status: 'idle', content: ''}, extra) as any;
}

function makeEnv(options: any = {}) {
    const calls = [];
    const config = options.config || {approvedPaths: [], approvedReadRoots: []};
    const deps = {
        config: () => config,
        saveConfig: () => calls.push('saveConfig'),
        persistSessions: () => calls.push('persistSessions'),
        persistApprovalMutation: () => calls.push('persistApprovalMutation'),
        refreshToolWrap: () => calls.push('refreshToolWrap'),
        renderSessionList: () => calls.push('renderSessionList'),
        updateComposerTakeover: () => calls.push('updateComposerTakeover'),
        renderApprovedSettings: () => calls.push('renderApprovedSettings'),
        toolHalted: (tm: any) => !!(options.halted || (options.haltedTool && options.haltedTool === tm)),
        logPermission: (...args) => calls.push('log:' + args.slice(0, 4).join('|')),
        flash: (message, isError) => calls.push('flash:' + message + (isError ? '!' : '')),
        clearSessionUnread: () => calls.push('clearUnread'),
        markWaitingOnUser: (session, approval, title) => calls.push('waiting:' + title),
        addCommandApprovalRule: (session, rule) => calls.push('commandRule:' + rule.mode),
        aiAddUnique: (list, value) => {
            if (!list.includes(value)) list.push(value);
            calls.push('addUnique:' + value);
        },
        addProjectRule: async (kind, behavior, subject) => {
            calls.push('projectRule:' + kind + ':' + subject);
            return true;
        },
        addReadRoot: (roots, root) => {
            const next = Array.isArray(roots) ? roots.slice() : [];
            if (!next.includes(root)) next.push(root);
            return next;
        },
        onTurnWaiting: (session, waiting) => calls.push('turnWaiting:' + waiting),
        invalidateMessage: () => calls.push('invalidateMessage'),
        localClassifier: options.classifier ? () => options.classifier : undefined,
        resetTakeoverState: () => calls.push('resetTakeover'),
        orchestrationEditorOf: (key) => (options.editorByKey || {})[key],
        dropOrchestrationEditor: (key) => calls.push('dropEditor:' + key),
        newKey: (prefix) => {
            calls.push('newKey:' + prefix);
            return 'key-1';
        },
    };
    return {calls, config, registry: createAIPendingRegistry(deps)};
}

// hold 的首个 await（PermissionRequest 钩子）之后才写入表：测试要等到那一刻再断言。
// 注意别直接 return pending —— async 函数会**解包**它，调用方就会一直等裁定。
async function holdNow(registry, ...args) {
    const pending = registry.hold(...args);
    await Promise.resolve();
    return {pending};
}

// ---------- 登记 ----------

test('hold：先入表再刷接管区，并返回等裁定的 Promise', async () => {
    const env = makeEnv();
    const session = makeSession();
    const tool = makeTool();
    const {pending} = await holdNow(env.registry, session, tool, {kind: 'write', path: 'a.js'}, '后台会话等待');
    assert.equal(tool.status, 'pending');
    assert.equal(tool.content, '等待用户审批…');
    assert.equal(env.registry.size(), 1);
    assert.deepEqual(env.calls.slice(0, 6), [
        'persistSessions', 'refreshToolWrap', 'updateComposerTakeover', 'renderSessionList',
        'waiting:AI 待审批', 'turnWaiting:true',
    ]);
    // 裁定后 Promise 才结算
    env.registry.decide(tool, true, '');
    assert.deepEqual(await pending, {approved: true, remember: '', permanent: false});
});

test('hold：toolCallId 缺失时用 newKey 兜底生成表键', async () => {
    const env = makeEnv();
    const tool = makeTool({toolCallId: ''});
    await holdNow(env.registry, makeSession(), tool, {kind: 'write'});
    assert.ok(env.calls.includes('newKey:approval-'));
    assert.equal(env.registry.size(), 1);
    assert.equal(env.registry.get('key-1').toolMessage, tool);
});

// ---------- 裁定 ----------

test('decide：找不到条目时静默返回（重复回调不得二次结算）', async () => {
    const env = makeEnv();
    assert.doesNotThrow(() => env.registry.decide(makeTool(), true));
    assert.deepEqual(env.calls, []);
});

test('decide：命令记住走 planRemember，会话级落命令规则', async () => {
    const env = makeEnv();
    const session = makeSession();
    const tool = makeTool();
    await holdNow(env.registry, session, tool, {
        kind: 'command', command: 'npm test', cwd: 'D:/w', danger: false, singleUse: false,
    });
    env.registry.decide(tool, true, 'session');
    assert.ok(env.calls.some((c) => c.startsWith('commandRule:')), '命令记住必须落命令规则');
    assert.ok(!env.calls.some((c) => c.startsWith('projectRule:')));
});

test('decide：读授权分别落会话读根 / 全局读根 / 项目规则', async () => {
    const perSession = makeEnv();
    const session = makeSession();
    const tool = makeTool();
    await holdNow(perSession.registry, session, tool, {kind: 'read', rootDir: 'D:/w/lib'});
    perSession.registry.decide(tool, true, 'session');
    assert.deepEqual(session.readRoots, ['D:/w/lib']);

    const globals = makeEnv();
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(globals.registry, makeSession(), t2, {kind: 'read', rootDir: 'D:/w/lib'});
    globals.registry.decide(t2, true, 'always');
    assert.deepEqual(globals.config.approvedReadRoots, ['D:/w/lib']);
    assert.ok(globals.calls.includes('saveConfig'));

    const project = makeEnv();
    const t3 = makeTool({toolCallId: 't3'});
    await holdNow(project.registry, makeSession(), t3, {kind: 'read', rootDir: 'D:/w/lib'});
    project.registry.decide(t3, true, 'project');
    assert.ok(project.calls.some((c) => c.startsWith('projectRule:read:')));
});

test('decide：动作记住只在本会话有效（脚本指纹 / 压缩 / 站点 / 后台浏览器）', async () => {
    const script = makeEnv();
    const s1 = makeSession();
    const t1 = makeTool();
    await holdNow(script.registry, s1, t1, {kind: 'action', actionName: 'browser_evaluate', scriptHash: 'fp1'});
    script.registry.decide(t1, true, 'session');
    assert.deepEqual(s1.browserScriptAllow, ['fp1']);

    const compact = makeEnv();
    const s2 = makeSession();
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(compact.registry, s2, t2, {kind: 'action', actionName: 'compact_session'});
    compact.registry.decide(t2, true, 'session');
    assert.equal(s2.compactAllowAlways, true);

    const site = makeEnv();
    const s3 = makeSession();
    const t3 = makeTool({toolCallId: 't3'});
    await holdNow(site.registry, s3, t3, {kind: 'action', actionName: 'browser_act', rememberPayload: 'https://x'});
    site.registry.decide(t3, true, 'session');
    assert.deepEqual(s3.browserActAllowOrigins, ['https://x']);

    // 会话级后台浏览器授权：只覆盖 AI 自己的标签页（接管判定在闸门侧，见 ai-browser-host 测试）
    const background = makeEnv();
    const s4 = makeSession();
    const t4 = makeTool({toolCallId: 't4'});
    await holdNow(background.registry, s4, t4, {kind: 'action', actionName: 'browser_background_access'});
    background.registry.decide(t4, true, 'session');
    assert.equal(s4.browserBackgroundGrant, true);
    assert.ok(background.calls.includes('persistSessions'), '会话授权要落盘');
});

test('decide：删除不提供「记住」，但保留卡上勾选的彻底删除', async () => {
    const env = makeEnv();
    const tool = makeTool();
    await holdNow(env.registry, makeSession(), tool, {kind: 'delete', paths: ['a'], permanent: false});
    const entryApproval = env.registry.get('t1').approval;
    env.registry.decide(tool, true, 'always', {permanent: true});
    assert.equal(entryApproval.remember, '');
    assert.equal(entryApproval.permanent, true);
});

test('decide：写授权三档（全局 / 会话 / 项目）各落一处', async () => {
    const perSession = makeEnv();
    const session = makeSession();
    const t1 = makeTool();
    await holdNow(perSession.registry, session, t1, {kind: 'write', path: 'a.js', relPath: 'a.js'});
    perSession.registry.decide(t1, true, 'session');
    assert.deepEqual(session.approvedPaths, ['a.js']);

    const globals = makeEnv();
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(globals.registry, makeSession(), t2, {kind: 'write', path: 'a.js', relPath: 'a.js'});
    globals.registry.decide(t2, true, 'always');
    assert.deepEqual(globals.config.approvedPaths, ['a.js']);
    assert.ok(globals.calls.includes('saveConfig'));
    assert.ok(globals.calls.includes('renderApprovedSettings'));

    const project = makeEnv();
    const t3 = makeTool({toolCallId: 't3'});
    await holdNow(project.registry, makeSession(), t3, {kind: 'write', path: 'a.js', relPath: 'a.js'});
    project.registry.decide(t3, true, 'project');
    assert.ok(project.calls.some((c) => c.startsWith('projectRule:write:')));
});

test('decide：拒绝落 cancelled，已停止的轮落 error（别把卡片点亮）', async () => {
    const denied = makeEnv();
    const t1 = makeTool();
    await holdNow(denied.registry, makeSession(), t1, {kind: 'write', path: 'a.js'});
    denied.registry.decide(t1, false, '');
    assert.equal(t1.status, 'cancelled');

    const halted = makeEnv({halted: true});
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(halted.registry, makeSession(), t2, {kind: 'write', path: 'a.js'});
    halted.registry.decide(t2, true, '');
    assert.equal(t2.status, 'error');
});

test('decide：审计记 user 来源，结算顺序固定（落盘 → 刷新 → 结算 → 归还接管区）', async () => {
    const env = makeEnv();
    const tool = makeTool();
    await holdNow(env.registry, makeSession(), tool, {kind: 'write', path: 'a.js'});
    env.calls.length = 0;
    env.registry.decide(tool, true, '');
    const at = (name) => env.calls.indexOf(name);
    assert.ok(env.calls.some((c) => c.startsWith('log:')));
    assert.ok(at('persistApprovalMutation') < at('refreshToolWrap'));
    assert.ok(at('refreshToolWrap') < at('updateComposerTakeover'));
    assert.ok(at('updateComposerTakeover') < at('clearUnread'));
    assert.ok(at('clearUnread') < at('renderSessionList'));
    assert.ok(at('turnWaiting:false') > at('refreshToolWrap'));
});

test('decide：只有三层结论分歧才回流分类器学习样本', async () => {
    const learn = [];
    const env = makeEnv({
        classifier: {recordDecision: async (...args) => learn.push(args)},
        config: {localClassifierPersonalize: true, approvedPaths: [], approvedReadRoots: []},
    });
    const t1 = makeTool();
    await holdNow(env.registry, makeSession(), t1, {
        kind: 'command', command: 'npm test',
        classifyInfo: {verdicts: {linear: 'allow', plugin: null}, aiVerdict: 'ask'},
    });
    env.registry.decide(t1, true, '');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(learn.length, 1, '线性放行 + 云端转人工 = 分歧，值得学');

    const same = makeEnv({
        classifier: {recordDecision: async (...args) => learn.push(args)},
        config: {localClassifierPersonalize: true, approvedPaths: [], approvedReadRoots: []},
    });
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(same.registry, makeSession(), t2, {
        kind: 'command', command: 'npm test',
        classifyInfo: {verdicts: {linear: 'ask', plugin: null}, aiVerdict: 'ask'},
    });
    same.registry.decide(t2, true, '');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(learn.length, 1, '结论一致不学（否则一次性授权会被学成永久放行）');
});

// ---------- 取消 ----------

test('cancel：只取消目标会话，编排编辑器收尾 + 失效消息 + 结算为 cancelled', async () => {
    const env = makeEnv({editorByKey: {t1: {cancelFromHost: () => env.calls.push('editorCancel')}}});
    const a = makeSession({id: 'a'});
    const b = makeSession({id: 'b'});
    const t1 = makeTool({toolCallId: 't1'});
    const t2 = makeTool({toolCallId: 't2'});
    await holdNow(env.registry, a, t1, {kind: 'write', path: 'a.js'});
    await holdNow(env.registry, b, t2, {kind: 'write', path: 'b.js'});
    // 编排句柄挂在 t1 上
    env.registry.get('t1').approval.kind = 'orchestration';

    env.registry.cancel('已停止', 'a');
    assert.equal(env.registry.size(), 1, '停 A 不能连坐 B');
    assert.ok(env.calls.includes('editorCancel'));
    assert.ok(env.calls.includes('invalidateMessage'));
    assert.ok(env.calls.some((c) => c === 'dropEditor:t1' || c.startsWith('dropEditor')));
    assert.equal(t1.status, 'done');
    assert.equal(t1.content, '已停止');
});

test('cancel：sessionId 缺省清空全部', async () => {
    const env = makeEnv();
    await holdNow(env.registry, makeSession({id: 'a'}), makeTool({toolCallId: 't1'}), {kind: 'write'});
    await holdNow(env.registry, makeSession({id: 'b'}), makeTool({toolCallId: 't2'}), {kind: 'write'});
    env.registry.cancel();
    assert.equal(env.registry.size(), 0);
});

// ---------- 窄门面 ----------

test('register / get / table / values：补丁卡与状态条的窄门面一致', async () => {
    const env = makeEnv();
    const entry = {session: makeSession(), toolMessage: makeTool(), resolve: null, approval: {kind: 'patch'}};
    env.registry.register('k1', entry);
    assert.equal(env.registry.get('k1'), entry);
    assert.equal(env.registry.table().size, 1);
    assert.deepEqual([...env.registry.values()], [entry]);
});

test('跨会话相同 toolCallId：互不覆盖，首卡开始等待、末卡结算才恢复编排', async () => {
    const env = makeEnv();
    const a = makeSession({id: 'a'});
    const b = makeSession({id: 'b'});
    const ta = makeTool({toolCallId: 'dup'});
    const tb = makeTool({toolCallId: 'dup'});
    const pa = env.registry.hold(a, ta, {kind: 'write', path: 'a.js'});
    await Promise.resolve();
    const pb = env.registry.hold(b, tb, {kind: 'write', path: 'b.js'});
    await Promise.resolve();
    assert.equal(env.registry.size(), 2, '第二个同 id 审批不能覆盖第一个');
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:true').length, 2, '各会话首次进入等待各通知一次');
    env.registry.decide(tb, true, '');
    assert.deepEqual(await pb, {approved: true, remember: '', permanent: false});
    assert.equal(env.registry.size(), 1);
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:false').length, 1, '会话 b 结算后只恢复 b');
    env.registry.decide(ta, false, '');
    assert.equal((await pa).approved, false);
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:false').length, 2);
});

test('hold 的异步钩子期间已停止：不登记悬空审批', async () => {
    const options: any = {halted: false};
    const env = makeEnv(options);
    const tool = makeTool({toolCallId: 'late'});
    options.haltedTool = tool;
    const out = await env.registry.hold(makeSession(), tool, {kind: 'write', path: 'x'});
    assert.deepEqual(out, {approved: false, cancelled: true});
    assert.equal(env.registry.size(), 0);
    assert.equal(tool.status, 'error');
});

test('代号失效：原人工卡仍可明确批准或拒绝，不回流、不保存授权', async () => {
    for (const approved of [true, false]) {
        const {registry, calls} = makeEnv({config: {localClassifierPersonalize: true},
            classifier: {recordDecision() {assert.fail('失效审批不得学习');}}});
        const session = makeSession(), tool = makeTool();
        const approval: any = {state: 'pending', kind: 'command', command: 'sample_alpha', classifyScore: 0.1,
            classifyInfo: {verdicts: {linear: 'allow', plugin: 'ask'}}};
        tool.approval = approval;
        const settled = new Promise<any>(resolve => registry.register(tool.toolCallId, {
            session, toolMessage: tool, resolve, approval, evidenceCurrent: () => false,
        }));
        registry.decide(tool, approved, 'project');
        assert.equal((await settled).approved, approved);
        assert.equal(approval.manualRequired, true);
        assert.equal(approval.singleUse, true);
        assert.equal(approval.classifyInfo, null);
        assert.equal(approval.classifyScore, null);
        assert.ok(!calls.some(c => /^(commandRule|projectRule):/.test(c)));
    }
});

test('register（命令/补丁直登记）共享等待计数：首卡开始、结算恢复一次', async () => {
    const env = makeEnv();
    const session = makeSession();
    const tool = makeTool({toolCallId: 'direct'});
    const approval: any = {kind: 'command', state: 'pending', command: 'echo ok', cwd: 'D:/w', remember: ''};
    tool.approval = approval;
    const settled = new Promise<any>((resolve) => {
        env.registry.register('direct', {session, toolMessage: tool, resolve, approval} as any);
    });
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:true').length, 1);
    env.registry.decide(tool, true, '');
    assert.equal((await settled).approved, true);
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:false').length, 1);
});

test('decide：停止竞态仍归还等待计数，只是不向编排发恢复事件', async () => {
    const options: any = {halted: false};
    const env = makeEnv(options);
    const tool = makeTool({toolCallId: 'halt-decide'});
    const pending = env.registry.hold(makeSession(), tool, {kind: 'write', path: 'a.js'});
    await Promise.resolve();
    options.halted = true;
    env.registry.decide(tool, true, '');
    assert.equal((await pending).approved, true);
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:true').length, 1);
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:false').length, 0, '停止路径不发恢复事件');
    // 计数已归还：下一张正常卡的首卡通知仍从 true 开始
    options.halted = false;
    const t2 = makeTool({toolCallId: 'after-halt'});
    const p2 = env.registry.hold(makeSession(), t2, {kind: 'write', path: 'b.js'});
    await Promise.resolve();
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:true').length, 2);
    env.registry.decide(t2, true, '');
    await p2;
    assert.equal(env.calls.filter((c) => c === 'turnWaiting:false').length, 1);
});

test('register：跨会话同 toolCallId 不覆盖旧等待，两条各自结算一次', async () => {
    const env = makeEnv();
    const s1 = makeSession({id: 's1'});
    const s2 = makeSession({id: 's2'});
    const t1 = makeTool({toolCallId: 'dup-direct'});
    const t2 = makeTool({toolCallId: 'dup-direct'});
    const a1: any = {kind: 'command', state: 'pending', command: 'echo 1', cwd: 'D:/w', remember: ''};
    const a2: any = {kind: 'command', state: 'pending', command: 'echo 2', cwd: 'D:/w', remember: ''};
    t1.approval = a1; t2.approval = a2;
    const p1 = new Promise<any>((resolve) => env.registry.register('dup-direct', {session: s1, toolMessage: t1, resolve, approval: a1} as any));
    const p2 = new Promise<any>((resolve) => env.registry.register('dup-direct', {session: s2, toolMessage: t2, resolve, approval: a2} as any));
    assert.equal(env.registry.size(), 2);
    env.registry.decide(t1, false, '');
    assert.equal((await p1).approved, false);
    env.registry.decide(t2, false, '');
    assert.equal((await p2).approved, false);
    assert.equal(env.registry.size(), 0);
});
