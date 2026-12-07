// cli-agent-bridge.test.ts：CLI 无头运行桥接的领取 / 回报 / 清理三段。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createBridgeCliAgent} from '../../src/bridge/views/bridge-cli-agent.ts';
import {agentRunOf} from '../../src/ai/session/ai-agent-run-guard.ts';

function harness(opts: any = {}) {
    const calls: any = {finish: [], discarded: [], started: [], registered: [], unregistered: [], created: [], targets: [], deleted: []};
    const states = opts.states || [{busy: false, status: '', answer: ''}];
    let tick = 0;
    const panel = {
        whenReady: async () => {},
        // P3 · --resume / --fork-session 的落点解析（桩：直接给结论）
        bridgeCliSessionTarget: async (req: any) => {
            calls.targets.push(req);
            return opts.target === undefined
                ? {ok: true, mode: 'resumed', sessionId: 'resume-1', scope: 'read', keep: true}
                : opts.target;
        },
        bridgeCreateOrchestrationSession: async (opts: any) => { calls.created.push(opts); return {id: 's-1'}; },
        bridgeSessionModelRef: () => 'deepseek|deepseek-chat',
        bridgeOrchestrationStartTurn: async (id: string, prompt: string) => {
            if (opts.startError) throw new Error(opts.startError);
            calls.started.push({id, prompt});
            return opts.startResult;
        },
        bridgeDiscardOrchestrationSession: (id: string) => { calls.discarded.push(id); return true; },
        bridgeAgentRun: {
            register: (spec: any) => { calls.registered.push(spec); return true; },
            unregister: (id: string) => { calls.unregistered.push(id); return true; },
            turnBaseline: () => ({lastMid: 'base-mid', lastFinishedAt: 1}),
            turnState: () => states[Math.min(tick++, states.length - 1)],
        },
    };
    const backend = {
        GetAgentRequest: async () => opts.task === undefined ? '' : JSON.stringify(opts.task),
        AISessionDelete: async (id: string) => { calls.deleted.push(id); return true; },
        FinishAgentRun: async (payload: string) => { calls.finish.push(JSON.parse(payload)); },
    };
    const deps = {hasWails: true, backend, aiPanel: panel, initAIPanel() {}} as any;
    return {calls, deps, agent: createBridgeCliAgent(deps)};
}

const baseTask = {
    version: 1,
    run_id: 'a1b2c3d4e5f6',
    prompt: '列出 JSON 文件',
    cwd: 'D:\\Repo',
    permission: 'read',
    timeout_secs: 8,
    tool_allowlist: ['list_dir', 'read_file', 'search_text'],
};

test('没有 agent 任务时不留副作用', async () => {
    const h = harness({task: undefined});
    assert.equal(await h.agent.maybeRunAgentJob(), false);
    assert.equal(h.calls.finish.length, 0);
    assert.equal(h.calls.registered.length, 0);
});

test('正常路径：起轮 → 读数 → 回报 ok → 摘登记 + 弃会话', async () => {
    const h = harness({task: baseTask, states: [
        {busy: true, status: '', answer: ''},
        {busy: false, status: 'done', answer: '找到 3 个文件'},
    ]});
    assert.equal(await h.agent.maybeRunAgentJob(), true);
    await settle(h);
    assert.equal(h.calls.started.length, 1);
    assert.equal(h.calls.started[0].prompt, '列出 JSON 文件');
    assert.deepEqual(h.calls.registered[0], {
        runId: baseTask.run_id, sessionId: 's-1', root: 'D:\\Repo',
        allowlist: baseTask.tool_allowlist, rootBounded: true,
    });
    assert.equal(h.calls.created[0].scope, 'read');
    assert.equal(h.calls.finish[0].model_ref, 'deepseek|deepseek-chat');
    assert.equal(h.calls.finish.length, 1);
    assert.equal(h.calls.finish[0].status, 'ok');
    assert.equal(h.calls.finish[0].answer, '找到 3 个文件');
    assert.equal(h.calls.finish[0].run_id, baseTask.run_id);
    assert.deepEqual(h.calls.unregistered, ['s-1']);
    assert.deepEqual(h.calls.discarded, ['s-1']);
});

test('回合以错误收口时报 run_error 并带自解释说明', async () => {
    const h = harness({task: baseTask, states: [
        {busy: true, status: '', answer: ''},
        {busy: false, status: 'error', answer: '传输层断开'},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'run_error');
    assert.match(h.calls.finish[0].message, /错误收口/);
});

test('起轮前失败按配置错误分型（调用方要能区分「没模型」与「没做完」）', async () => {
    const h = harness({task: baseTask, startError: '没有可用的模型配置'});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'config_error');
    assert.deepEqual(h.calls.discarded, ['s-1']);
});

test('载荷缺 run_id 时回报内部错误，不去建会话', async () => {
    const h = harness({task: {prompt: 'x'}});
    assert.equal(await h.agent.maybeRunAgentJob(), true);
    // 缺 run_id 时模块同步回报后直接返回（不走 400ms 轮询链）；这里只需确认它没有
    // 在后台建会话——给两个轮询周期（> 模块的 400ms tick）观察窗即可，不能死等 finish。
    await settle(h, () => h.calls.created.length > 0 || h.calls.started.length > 0);
    assert.equal(h.calls.finish.length, 0);
    assert.equal(h.calls.started.length, 0);
    assert.equal(h.calls.created.length, 0);
});

test('面板未提供无头入口时明确报内部错误', async () => {
    const h = harness({task: baseTask, states: [{busy: false, status: '', answer: ''}]});
    delete h.deps.aiPanel.bridgeAgentRun;
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'internal_error');
    assert.equal(agentRunOf('s-1'), null);
});

test("auto 档：按请求档位建会话并回报", async () => {
    const h = harness({task: {...baseTask, permission: "auto", model: "deepseek-chat", profile: "deepseek"}, states: [
        {busy: true, status: "", answer: ""},
        {busy: false, status: "done", answer: "已写入"},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.created[0].scope, "auto");
    assert.equal(h.calls.created[0].modelRef, "deepseek|deepseek-chat");
    assert.equal(h.calls.finish[0].status, "ok");
});

test("full 档：root_bounded=false 原样传给执行入口复查", async () => {
    const h = harness({task: {...baseTask, permission: "full", root_bounded: false}, states: [
        {busy: true, status: "", answer: ""},
        {busy: false, status: "done", answer: "ok"},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.registered[0].rootBounded, false);
    assert.equal(h.calls.created[0].scope, "full");
});

// settle 等桥接模块自己的异步链跑完：默认等 finish 回报出现，有界轮询、成立即返回。
// 不再无条件多睡 150ms——finish 写入即收口，余量只会白占测试时长。
// 预算 3s：正常路径要跨模块 400ms 轮询的 2~3 拍（约 1.2s），留足余量但不陪跑满程。
async function settle(h: any, done: () => boolean = () => h.calls.finish.length > 0): Promise<void> {
    for (let i = 0; i < 30 && !done(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

// ---- P3 · --resume / --fork-session ----
const resumeTask = {...baseTask, resume: 'latest', fork: false};

test("resume：落到既有会话，起轮后**不删**该会话", async () => {
    const h = harness({task: resumeTask, states: [
        {busy: true, status: '', answer: ''},
        {busy: false, status: 'done', answer: '续跑完成'},
    ]});
    assert.equal(await h.agent.maybeRunAgentJob(), true);
    await settle(h);
    assert.equal(h.calls.created.length, 0, '续跑不该再建一次性会话');
    assert.equal(h.calls.targets[0].resume, 'latest');
    assert.equal(h.calls.targets[0].workspace, baseTask.cwd, '归属判定用原始 cwd，键在宿主侧算');
    assert.equal(h.calls.started[0].id, 'resume-1');
    assert.equal(h.calls.finish[0].status, 'ok');
    assert.deepEqual(h.calls.unregistered, ['resume-1'], '白名单登记仍要摘');
    assert.deepEqual(h.calls.discarded, [], 'discard 是一次性会话的通道，续跑不能碰');
    assert.deepEqual(h.calls.deleted, [], '用户点名续跑的会话必须留在列表与磁盘上');
});

test("fork：同样保留，并把 fork 意图原样交给解析层", async () => {
    const h = harness({
        task: {...resumeTask, fork: true},
        target: {ok: true, mode: 'forked', sessionId: 'fork-9', scope: 'auto', keep: true},
        states: [{busy: true, status: '', answer: ''}, {busy: false, status: 'done', answer: '分支答复'}],
    });
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.targets[0].fork, true);
    assert.equal(h.calls.started[0].id, 'fork-9');
    assert.equal(h.calls.finish[0].status, 'ok');
    assert.deepEqual(h.calls.deleted, []);
});

test("resume 被占用 → session_busy（脚本要能与「参数写错」区分）", async () => {
    const h = harness({task: resumeTask, target: {ok: false, reason: 'busy', message: '会话 s-1 的租约被另一个窗口持有'}});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'session_busy');
    assert.match(h.calls.finish[0].message, /租约/);
    assert.equal(h.calls.started.length, 0, '占用时绝不起轮');
});

test("resume 找不到 / 跨工作区 / 档位过宽 → invalid_args", async () => {
    for (const reason of ['not_found', 'wrong_workspace', 'too_wide']) {
        const h = harness({task: resumeTask, target: {ok: false, reason, message: 'X-' + reason}});
        await h.agent.maybeRunAgentJob();
        await settle(h);
        assert.equal(h.calls.finish[0].status, 'invalid_args', reason + ' 该归参数错误');
        assert.equal(h.calls.finish[0].message, 'X-' + reason);
    }
});

test("resume 读盘失败 → config_error（是环境坏了，不是调用方给错）", async () => {
    const h = harness({task: resumeTask, target: {ok: false, reason: 'load_failed', message: '正文读取失败'}});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'config_error');
});

test("resume 时面板没有落点入口 → internal_error（不能悄悄退回新建会话）", async () => {
    const h = harness({task: resumeTask});
    delete h.deps.aiPanel.bridgeCliSessionTarget;
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'internal_error');
    assert.match(h.calls.finish[0].message, /bridgeCliSessionTarget/);
    assert.equal(h.calls.created.length, 0, '缺入口时报错，而不是建一条用户没要的会话');
});

test("全新运行（无 resume）仍走一次性会话并删除磁盘副本", async () => {
    const h = harness({task: baseTask, states: [
        {busy: true, status: '', answer: ''},
        {busy: false, status: 'done', answer: 'ok'},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.targets.length, 0, '没给 --resume 不该问落点');
    assert.deepEqual(h.calls.deleted, ['s-1']);
});

test("起轮入口返回 ok:false 时立刻报原因，不许挂到超时", async () => {
    const busy = harness({task: baseTask, startResult: {ok: false, reason: 'busy'}});
    await busy.agent.maybeRunAgentJob();
    await settle(busy);
    assert.equal(busy.calls.finish[0].status, 'session_busy');
    assert.match(busy.calls.finish[0].message, /busy/);

    const noProfile = harness({task: baseTask, startResult: {ok: false, reason: 'no_profile'}});
    await noProfile.agent.maybeRunAgentJob();
    await settle(noProfile);
    assert.equal(noProfile.calls.finish[0].status, 'config_error');

    const budget = harness({task: baseTask, startResult: {ok: false, reason: 'over_budget', message: '窗口不足'}});
    await budget.agent.maybeRunAgentJob();
    await settle(budget);
    assert.equal(budget.calls.finish[0].status, 'run_error');
    assert.match(budget.calls.finish[0].message, /over_budget.*窗口不足/);
});

test("短回合：从没观察到 busy，但出现了新的收口消息 → 按 ok 收口，不等超时", async () => {
    const h = harness({task: baseTask, states: [
        {busy: false, status: 'done', answer: '快答复', settled: true},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'ok');
    assert.equal(h.calls.finish[0].answer, '快答复');
});

test("settled 但仍在忙 → 继续等（收口消息与忙状态同时出现时以后者为准）", async () => {
    const h = harness({task: baseTask, states: [
        {busy: true, status: 'done', answer: '', settled: true},
        {busy: false, status: 'done', answer: '最终答复', settled: true},
    ]});
    await h.agent.maybeRunAgentJob();
    await settle(h);
    assert.equal(h.calls.finish[0].status, 'ok');
    assert.equal(h.calls.finish[0].answer, '最终答复');
});
