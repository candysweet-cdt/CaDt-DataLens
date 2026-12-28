// ai-group-runtime.test.ts：发言路径端到端（假后端）——上下文组装、流事件认领、
// 落盘、超时跳过、上下文门禁、串行互斥、用户插话。
// 真 AI 传输（SSE / 看门狗 / 重试）不在单测面内，靠 G2/G3 手工验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIGroupRuntime} from '../../../src/ai/group/ai-group-runtime.ts';
import {subscribeMonitor,collectMonitorRows,type MonitorRow} from '../../../src/ai/agent/ai-monitor-wire.ts';
import {replayGroupLog} from '../../../src/ai/group/ai-group-store.ts';
import {groupRequestBudget} from '../../../src/ai/group/ai-group-model.ts';
import {aiEstimateToolsTokens} from '../../../src/ai/core/ai-constants.ts';
import {estimateApiMessagesTokens} from '../../../src/ai/chat/ai-token-estimate.ts';

function makeBackend() {
    const groups = new Map();
    const sent = [];
    const stops = [];
    return {
        groups,
        sent,
        stops,
        AIGroupList: async () => [],
        AIGroupRead: async (id) => (groups.get(id) ? groups.get(id).log : ''),
        AIGroupAppend: async (id, lines) => {
            const item = groups.get(id) || {meta: '{}', log: '', priv: {}};
            item.log += lines.endsWith('\n') ? lines : lines + '\n';
            groups.set(id, item);
        },
        AIGroupRewrite: async () => {},
        AIGroupWriteMeta: async (id, data) => {
            const item = groups.get(id) || {meta: '{}', log: '', priv: {}};
            item.meta = data;
            groups.set(id, item);
        },
        AIGroupDelete: async () => {},
        AIGroupDeleteAll: async () => {},
        AIGroupPrivateRead: async (id, agent) => {
            const item = groups.get(id);
            return item && item.priv[agent] ? item.priv[agent] : '';
        },
        AIGroupPrivateAppend: async (id, agent, lines) => {
            const item = groups.get(id) || {meta: '{}', log: '', priv: {}};
            item.priv[agent] = (item.priv[agent] || '') + lines;
            groups.set(id, item);
        },
        AIGroupPrivateRewrite: async () => {},
        AISendChat: async (roundId, cfg, messages, tools, retryMax) => {
            sent.push({roundId, cfg, messages, tools, retryMax});
        },
        AIStop: (id) => stops.push(id),
    };
}

function makeRuntime(backend, overrides: any = {}) {
    const agents = overrides.agents || [
        {id: 'a1', name: '架构师', color: 'blue', role: '设计', modelRef: 'p1|m1', personaText: '', chair: false, enabled: true},
        {id: 'a2', name: '审查员', color: 'red', role: '审查', modelRef: 'p1|m2', personaText: '谨慎', chair: false, enabled: true, slowTier: true},
    ];
    const runtime = createAIGroupRuntime({
        backend,
        getAIConfig: () => ({
            agents,
            profiles: overrides.profiles || [
                {id: 'p1', name: '账号', provider: 'openai', models: [
                    {id: 'm1', model: 'big', contextWindow: overrides.window || 100000, outputWindow: 4096, reasoningEffort: '', thinking: false},
                    {id: 'm2', model: 'big2', contextWindow: overrides.window || 100000, outputWindow: 4096, reasoningEffort: '', thinking: false},
                ]},
            ],
            retryMax: 2,
            outputLanguage: 'zh',
        }),
        resolveModel: (ref) => {
            const entry = ref.endsWith('m1')
                ? {id: 'm1', model: 'big', contextWindow: overrides.window || 100000, outputWindow: 4096}
                : {id: 'm2', model: 'big2', contextWindow: overrides.window || 100000, outputWindow: 4096};
            return {account: {}, entry, profileCfg: {provider: 'openai', model: entry.model, baseURL: '', apiKey: '', temperature: 0, maxTokens: overrides.maxTokens ?? 4096, proxy: '', extraHeaders: {}, thinking: false, thinkingBudget: 8000, reasoningEffort: '', rpmLimit: 0}, label: entry.model};
        },
        execMemberTool: overrides.execMemberTool,
        flash: () => {},
        getWorkspace: () => overrides.workspace || '',
    });
    return {runtime, agents};
}

async function runBudgetCase(window: number, withTools: boolean) {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend, {window, maxTokens: 32, workspace: '/synthetic',
        execMemberTool: withTools ? async () => 'TOOL_RESULT' : undefined});
    const groupId = await makeGroup(runtime);
    const speaking = runtime.speak(groupId, 'a1');
    // speak 懒加载群日志和私有步骤，等发送（或门禁结束）后关闭测试流。
    await new Promise(resolve => setImmediate(resolve));
    const sent = backend.sent[0];
    if (sent) runtime.handleEvent('ai-done', {id: sent.roundId, finishReason: 'stopped', statusCode: 200});
    return {sent, result: await speaking};
}

test('群发包门禁和实际消息同口径：系统/末条只计一次，四个只读 schema 和工具提示都计入', async () => {
    const baseline = await runBudgetCase(20000, false);
    assert.ok(baseline.sent);
    const baselineTokens = estimateApiMessagesTokens(baseline.sent.messages);
    assert.ok((await runBudgetCase(baselineTokens + 32, false)).sent, '等于输入上限时仍应发送');
    assert.equal((await runBudgetCase(baselineTokens + 31, false)).sent, undefined);
    const withTools = await runBudgetCase(20000, true);
    assert.ok(withTools.sent);
    assert.equal(withTools.sent.tools.length, 4);
    assert.ok(withTools.sent.messages.some(item => item.content.includes('<member_tools>')));
    const want = estimateApiMessagesTokens(withTools.sent.messages) + aiEstimateToolsTokens(withTools.sent.tools);
    assert.equal(groupRequestBudget(withTools.sent.messages, withTools.sent.tools, want + 32, 32).estimateTokens, want);
    assert.ok((await runBudgetCase(want + 32, true)).sent);
    assert.equal((await runBudgetCase(want + 31, true)).sent, undefined);
});

async function makeGroup(runtime, overrides = {}) {
    const result = await runtime.createGroup({
        title: '评审',
        topic: '存储方案',
        goal: 'decide',
        memberIds: ['a1', 'a2'],
        chair: {kind: 'user'},
        maxRounds: 2,
        timeoutPreset: 'standard',
        ...overrides,
    });
    assert.equal(result.ok, true, '群创建失败：' + (result.error || ''));
    return result.id;
}

// 落盘是异步链（persistSpeech → store.append → saveMeta）；断言前等微任务+定时器排空
async function settle(ms = 40) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, ms = 4000) {
    const start = Date.now();
    while (Date.now() - start < ms) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
}

test('创建 → 用户插话（自动唤醒轮换接话人）→ 流式 → 落盘 → 点名发言带焦点', async () => {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend);
    const groupId = await makeGroup(runtime);

    const userResult = await runtime.sendUserMessage(groupId, '讨论一下拆库的利弊');
    assert.equal(userResult.ok, true);
    let g = runtime.groupById(groupId);
    assert.equal(g.messages.length, 1);
    assert.equal(g.messages[0].role, 'user');

    // 消息即唤醒：无 @ → 轮换接话人（第一条落到 a1）自动发言；请求形状：system 在首、user 尾巴收尾
    assert.equal(await waitFor(() => backend.sent.length >= 1), true, '插话应自动唤醒接话人');
    const req = backend.sent[0];
    assert.ok(req.roundId.startsWith(groupId + '#a1'));
    assert.equal(req.messages[0].role, 'system');
    assert.match(req.messages[0].content, /<participants>/);
    assert.equal(req.messages[req.messages.length - 1].role, 'user');
    assert.match(req.messages[req.messages.length - 1].content, /轮到你（架构师）发言/);
    assert.equal(req.tools.length, 0);
    assert.equal(req.retryMax, 2);
    // 用户消息以 [用户] 前缀进对话
    const userTurn = req.messages.find((m) => m.role === 'user' && m.content.includes('拆库的利弊'));
    assert.ok(userTurn);
    assert.match(userTurn.content, /^\[用户\]/);

    // 流事件：chunk → done（落盘）
    const autoRoundId = req.roundId;
    runtime.handleEvent('ai-chunk', {id: autoRoundId, delta: '我'});
    runtime.handleEvent('ai-chunk', {id: autoRoundId, delta: '同意拆库'});
    runtime.handleEvent('ai-think', {id: autoRoundId, delta: '思考'});
    runtime.handleEvent('ai-done', {id: autoRoundId, finishReason: 'stop', usage: {promptTokens: 100, completionTokens: 10, totalTokens: 110}});
    await settle();

    g = runtime.groupById(groupId);
    assert.equal(g.messages.length, 2);
    const msg = g.messages[1];
    assert.equal(msg.role, 'assistant');
    assert.equal(msg.agentName, '架构师');
    assert.equal(msg.content, '我同意拆库');
    assert.equal(msg.status, 'done');
    assert.equal(msg.hasPrivate, true);
    assert.ok(msg.timing.ttftMs >= 0);
    assert.equal(msg.usage.totalTokens, 110);
    // 私有日志落了 thinking
    // 桩 store.privateRead 的返回在类型上是 unknown，断言只做正则匹配
    const priv: any = await runtime.store.privateRead(groupId, 'a1');
    assert.match(priv, /"kind":"thinking"/);
    // 流结束
    assert.equal(runtime.activeStreamOf(groupId), null);

    // 指定成员发言（请发言路径）：<chair_focus> 焦点段进系统提示
    const speak = await runtime.speak(groupId, 'a2', {focus: '回应拆库成本'});
    assert.equal(speak.ok, true, speak.error);
    const req2 = backend.sent[1];
    assert.match(req2.messages[0].content, /<chair_focus>/);
    assert.match(req2.messages[0].content, /回应拆库成本/);
    runtime.handleEvent('ai-done', {id: speak.roundId, finishReason: 'stop'});
    await settle();
});

test('超时：等待期内无输出 → AIStop → stopped 归一 timeout', async () => {
    const backend = makeBackend();
    // 极小超时便于单测触发真实计时器
    const {runtime} = makeRuntime(backend);
    const groupId = await makeGroup(runtime, {timeoutPreset: undefined});
    // 手写 meta 超时：绕过 preset（直接改 meta 落盘值）
    const g = runtime.groupById(groupId);
    g.meta.timeouts = {...g.meta.timeouts, memberFirstActivityMs: 30, memberTotalMs: 60, memberThinkingTotalMs: 60};
    const speak = await runtime.speak(groupId, 'a1', {});
    assert.equal(speak.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.ok(backend.stops.includes(speak.roundId), '超时未触发 AIStop');
    runtime.handleEvent('ai-done', {id: speak.roundId, finishReason: 'stopped'});
    await settle();
    const msg = runtime.groupById(groupId).messages.find((m) => m.role === 'assistant');
    assert.equal(msg.status, 'timeout');
    assert.equal(msg.timeout, true);
    assert.equal(runtime.activeStreamOf(groupId), null);
});

test('上下文门禁：共享对话装不下 → 不发请求 + 系统事件', async () => {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend, {window: 4096}); // 输出预留后预算极小
    const groupId = await makeGroup(runtime);
    for (let i = 0; i < 5; i++) {
        await runtime.sendUserMessage(groupId, '长'.repeat(2000));
    }
    const speak = await runtime.speak(groupId, 'a1', {});
    assert.equal(speak.ok, false);
    assert.match(speak.error, /上下文不足/);
    assert.equal(backend.sent.length, 0);
    const g = runtime.groupById(groupId);
    const overflowEvent = g.events.find((e) => e.type === 'context-overflow');
    assert.ok(overflowEvent);
});

test('串行互斥：发言中不能再次发言；停止走群级前缀', async () => {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend);
    const groupId = await makeGroup(runtime);
    const speak = await runtime.speak(groupId, 'a1', {});
    assert.equal(speak.ok, true);
    const second = await runtime.speak(groupId, 'a2', {});
    assert.equal(second.ok, false);
    assert.match(second.error, /正在发言/);
    runtime.stopAll(groupId);
    assert.ok(backend.stops.includes(groupId), '群级停止应使用裸 groupId（前缀匹配）');
    runtime.handleEvent('ai-error', {id: speak.roundId, message: '网络中断'});
    await settle();
    const msg = runtime.groupById(groupId).messages.find((m) => m.role === 'assistant');
    assert.equal(msg.status, 'error');
    assert.match(msg.error, /网络中断/);
});

test('未知 roundId 的事件被忽略（不污染面板路由）', () => {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend);
    runtime.handleEvent('ai-chunk', {id: 'session-other#round-1', delta: 'x'});
    assert.equal(backend.sent.length, 0);
});


test('工具续轮超预算或取消时不再发送，并保留本地读取步骤', async () => {
    for (const stop of [false, true]) {
        const backend = makeBackend();
        let release!: (text: string) => void;
        let insideRead!: () => void;
        const readStarted = new Promise<void>(resolve => { insideRead = resolve; });
        const text = new Promise<string>(resolve => { release = resolve; });
        const {runtime} = makeRuntime(backend, {
            workspace: '/synthetic', window: 8000, maxTokens: 32,
            execMemberTool: async () => { insideRead(); return text; },
        });
        const gid = await makeGroup(runtime);
        const speaking = await runtime.speak(gid, 'a1');
        assert.ok(speaking.ok);
        const id = speaking.roundId;
        runtime.handleEvent('ai-toolcall', {id, index: 0, callId: 'call_1', name: 'read_file', argsDelta: '{"path":"notes.txt"}'});
        runtime.handleEvent('ai-done', {id, finishReason: 'tool', statusCode: 200});
        await readStarted;
        if (stop) runtime.stopAll(gid);
        release('A'.repeat(48_000));
        const result = await speaking.done;
        assert.equal(backend.sent.length, 1);
        if (stop) assert.equal(result.status, 'stopped');
        else assert.match(result.error, /工具结果加入后上下文超窗/);
        const records = backend.groups.get(gid)?.priv['a1'] || '';
        assert.match(records, /read_file/);
    }
});

test('群聊工具执行期间及续发后丢弃旧请求，断流重试只带已完成的结果', async () => {
    const backend = makeBackend();
    let executions = 0, release!: (text: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const {runtime} = makeRuntime(backend, {workspace: '/synthetic',
        execMemberTool: async () => { executions++; return pending; }});
    const gid = await makeGroup(runtime);
    const speaking = await runtime.speak(gid, 'a1');
    const id = speaking.roundId;
    const duplicate = (id: string) => {
        runtime.handleEvent('ai-toolcall', {id, index: 0, callId: 'c', name: 'read_file', argsDelta: '{}'});
        runtime.handleEvent('ai-done', {id, finishReason: 'tool'});
        runtime.handleEvent('ai-error', {id, retryable: true, message: 'late'});
    };
    duplicate(id);
    duplicate(id);
    assert.equal(executions, 1);
    assert.equal(backend.sent.length, 1);
    release('唯一结果');
    assert.ok(await waitFor(() => backend.sent.length === 2));
    duplicate(id);
    const next = backend.sent[1].roundId;
    runtime.handleEvent('ai-toolcall', {id: next, index: 0, callId: 'partial', name: 'read_file', argsDelta: '{'});
    runtime.handleEvent('ai-error', {id: next, retryable: true, message: 'EOF'});
    duplicate(next);
    assert.equal(backend.sent.length, 3);
    const retry = backend.sent[2];
    assert.notEqual(retry.roundId, next);
    assert.deepEqual(retry.messages.filter(m => m.role === 'tool').map(m => [m.toolCallId,m.content]), [['c','唯一结果']]);
    runtime.handleEvent('ai-chunk', {id: retry.roundId, delta: '完成'});
    runtime.handleEvent('ai-done', {id: retry.roundId, finishReason: 'stop'});
    assert.equal((await speaking.done).status, 'done');
    assert.equal(executions, 1);
});

test('停止群聊后收到工具终帧也不执行或续发', async () => {
    const backend = makeBackend();
    let executions = 0;
    const {runtime} = makeRuntime(backend, {workspace: '/synthetic',
        execMemberTool: async () => { executions++; return 'x'; }});
    const gid = await makeGroup(runtime);
    const speaking = await runtime.speak(gid, 'a1');
    const id = speaking.roundId;
    runtime.handleEvent('ai-toolcall', {id, index: 0, callId: 'c', name: 'read_file', argsDelta: '{}'});
    runtime.stopAll(gid);
    runtime.handleEvent('ai-done', {id, finishReason: 'tool'});
    assert.equal((await speaking.done).status, 'stopped');
    assert.equal(executions, 0);
    assert.equal(backend.sent.length, 1);
});

test('成员工具轮（G5）：finishReason=tool → 执行只读工具 → 独立请求 ID 续发 → 最终发言落盘 + 私有工具步骤', async () => {
    const backend = makeBackend();
    const toolCalls = [];
    const runtime0 = makeRuntime(backend);
    // 先建群（要 workspace 非空才有工具）：makeRuntime 不注入 workspace，重创带 getWorkspace 的运行时
    const agents = runtime0.agents;
    const runtime = createAIGroupRuntime({
        backend,
        getAIConfig: () => ({
            agents,
            profiles: [{id: 'p1', name: '账号', provider: 'openai', models: [
                {id: 'm1', model: 'big', contextWindow: 100000, outputWindow: 4096, reasoningEffort: '', thinking: false},
            ]}],
            retryMax: 2,
            outputLanguage: 'zh',
        }),
        resolveModel: (ref) => {
            const entry = {id: 'm1', model: 'big', contextWindow: 100000, outputWindow: 4096};
            return {account: {}, entry, profileCfg: {provider: 'openai', model: 'big', baseURL: '', apiKey: '', temperature: 0, maxTokens: 4096, proxy: '', extraHeaders: {}, thinking: false, thinkingBudget: 8000, reasoningEffort: '', rpmLimit: 0}, label: 'big'};
        },
        flash: () => {},
        getWorkspace: () => 'D:/novel',
        execMemberTool: async (name, argsJson, workspace) => {
            toolCalls.push({name, argsJson, workspace});
            assert.equal(name, 'read_file');
            assert.equal(JSON.parse(argsJson).path, '第0001章-引言.md');
            assert.equal(workspace, 'D:/novel');
            return '文件：第0001章-引言.md（1200 字节）\n\n第一章正文…';
        },
    });
    await runtime.init();
    const gid = await makeGroup(runtime);
    const r = await runtime.speak(gid, 'a1', {});
    assert.equal(r.ok, true);
    // 第一轮请求：带 4 个只读工具 + member_tools 系统段
    assert.ok(backend.sent.length >= 1);
    const first = backend.sent[0];
    assert.deepEqual(first.tools.map((t) => t.name), ['read_file', 'list_dir', 'search_text', 'glob']);
    const firstSystem = first.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    assert.ok(firstSystem.includes('<member_tools>'), '系统段缺 member_tools 说明');
    // 模型返回 tool 调用：ai-toolcall 聚合 + ai-done finishReason=tool
    runtime.handleEvent('ai-toolcall', {id: first.roundId, index: 0, callId: 'call_1', name: 'read_file', argsDelta: '{"path": "第000'});
    runtime.handleEvent('ai-toolcall', {id: first.roundId, index: 0, argsDelta: '1章-引言.md"}'});
    runtime.handleEvent('ai-done', {id: first.roundId, finishReason: 'tool', usage: {totalTokens: 500}});
    // 续发请求：新请求 ID，末尾是 assistant(toolCalls) + tool 结果
    assert.ok(await waitFor(() => backend.sent.length >= 2));
    const second = backend.sent[1];
    assert.notEqual(second.roundId, first.roundId);
    const lastTwo = second.messages.slice(-2);
    assert.equal(lastTwo[0].role, 'assistant');
    assert.equal(lastTwo[0].toolCalls[0].id, 'call_1');
    assert.equal(lastTwo[1].role, 'tool');
    assert.equal(lastTwo[1].toolCallId, 'call_1');
    assert.ok(lastTwo[1].content.includes('第一章正文'));
    // 最终发言
    runtime.handleEvent('ai-chunk', {id: second.roundId, delta: '读完了第一章，钩子很稳。'});
    runtime.handleEvent('ai-done', {id: second.roundId, finishReason: 'stop', usage: {totalTokens: 300}});
    const result = await r.done;
    assert.equal(result.status, 'done');
    assert.equal(result.content, '读完了第一章，钩子很稳。');
    // usage 累计（500 + 300）
    assert.equal(result.usage.totalTokens, 800);
    await settle(30);
    const g = runtime.groupById(gid);
    assert.equal(g.messages[g.messages.length - 1].content, '读完了第一章，钩子很稳。');
    assert.equal(g.messages[g.messages.length - 1].hasPrivate, true);
    const privText = backend.groups.get(gid).priv['a1'];
    assert.ok(privText.includes('"kind": "tool"') || privText.includes('"kind":"tool"'), '私有日志缺工具步骤');
    assert.ok(privText.includes('tools:'), '私有工具条目缺 tools: gid 前缀');
    // 后续轮水合：新发言的请求里出现工具备注
    const r2 = await runtime.speak(gid, 'a1', {});
    assert.equal(r2.ok, true);
    const third = backend.sent[backend.sent.length - 1];
    const noteMsg = third.messages.find((m) => m.role === 'user' && String(m.content).includes('你这条发言前调用了只读工具'));
    assert.ok(noteMsg, '后续轮缺工具备注水合');
    assert.ok(noteMsg.content.includes('read_file：第0001章-引言.md'));
    runtime.handleEvent('ai-chunk', {id: r2.roundId, delta: '补充。'});
    runtime.handleEvent('ai-done', {id: r2.roundId, finishReason: 'stop'});
    await r2.done;
});

test('成员工具轮上限：4 轮后不再下发工具并给收敛提示；工具结果照常配对', async () => {
    const backend = makeBackend();
    let execCount = 0;
    const agents = [
        {id: 'a1', name: '架构师', color: 'blue', role: '', modelRef: 'p1|m1', personaText: '', chair: false, enabled: true},
        {id: 'a2', name: '审查员', color: 'red', role: '', modelRef: 'p1|m1', personaText: '', chair: false, enabled: true},
    ];
    const runtime = createAIGroupRuntime({
        backend,
        getAIConfig: () => ({
            agents,
            profiles: [{id: 'p1', name: '账号', provider: 'openai', models: [
                {id: 'm1', model: 'big', contextWindow: 100000, outputWindow: 4096, reasoningEffort: '', thinking: false},
            ]}],
            retryMax: 2,
            outputLanguage: 'zh',
        }),
        resolveModel: () => ({account: {}, entry: {id: 'm1', model: 'big', contextWindow: 100000, outputWindow: 4096}, profileCfg: {provider: 'openai', model: 'big', baseURL: '', apiKey: '', temperature: 0, maxTokens: 4096, proxy: '', extraHeaders: {}, thinking: false, thinkingBudget: 8000, reasoningEffort: '', rpmLimit: 0}, label: 'big'}),
        flash: () => {},
        getWorkspace: () => 'D:/novel',
        execMemberTool: async () => {
            execCount++;
            return '文件内容…';
        },
    });
    await runtime.init();
    const gid = await makeGroup(runtime);
    const r = await runtime.speak(gid, 'a1', {});
    assert.equal(r.ok, true);
    // 连续 5 次「模型要工具」：第 5 轮起不下发工具，请求里带收敛提示
    for (let i = 0; i < 5; i++) {
        const sentCount = backend.sent.length;
        runtime.handleEvent('ai-think', {id: backend.sent.at(-1).roundId, delta: '本轮思考' + i});
        runtime.handleEvent('ai-toolcall', {id: backend.sent.at(-1).roundId, index: 0, callId: 'call_' + i, name: 'read_file', argsDelta: '{"path": "a.md"}'});
        runtime.handleEvent('ai-done', {id: backend.sent.at(-1).roundId, finishReason: 'tool', thinkingSignature: 'sig' + i});
        await waitFor(() => backend.sent.length > sentCount);
        const messages = backend.sent[sentCount].messages;
        const round = messages.find((m) => m.toolCalls?.[0]?.id === 'call_' + i);
        assert.equal(round.thinking, '本轮思考' + i);
        assert.equal(round.thinkingSignature, 'sig' + i);
    }
    const privateLog = backend.groups.get(gid).priv['a1'];
    assert.equal((privateLog.match(/"kind":"tool"/g) || []).length, 5);
    assert.equal((privateLog.match(/"kind":"thinking"/g) || []).length, 5);
    const last = backend.sent[backend.sent.length - 1];
    assert.deepEqual(last.tools, []);
    const nudge = last.messages.find((m) => m.role === 'user' && String(m.content).includes('工具调用轮次已用尽'));
    assert.ok(nudge, '缺收敛提示');
    assert.ok(execCount >= 4, '前 4 轮应真实执行过工具：' + execCount);
    // 收尾
    runtime.handleEvent('ai-chunk', {id: backend.sent.at(-1).roundId, delta: '结论。'});
    runtime.handleEvent('ai-done', {id: backend.sent.at(-1).roundId, finishReason: 'stop'});
    const result = await r.done;
    assert.equal(result.status, 'done');
});

test('无执行体 / 主持人返回工具调用 → 按错误归档（防悬空）', async () => {
    const backend = makeBackend();
    const {runtime} = makeRuntime(backend); // 未注入 execMemberTool → 成员不下发工具
    await runtime.init();
    const gid = await makeGroup(runtime);
    const r = await runtime.speak(gid, 'a1', {});
    assert.equal(r.ok, true);
    assert.deepEqual(backend.sent[0].tools, [], '无执行体时不应下发工具');
    runtime.handleEvent('ai-toolcall', {id: r.roundId, index: 0, callId: 'c1', name: 'read_file', argsDelta: '{}'});
    runtime.handleEvent('ai-done', {id: r.roundId, finishReason: 'tool'});
    const result = await r.done;
    assert.equal(result.status, 'error');
    assert.ok(result.error.includes('不支持工具调用'));
    await settle(20);
});

test('真实群主控分派：两群同时给出相同文本，迟到的共享日志与活动快照按身份合并；私有步骤不进入只读窗',async t=>{
    const descriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
    const ports=new Map<string,Set<Port>>();
    class Port{
        onmessage:((e:{data:unknown})=>void)|null=null;group:Set<Port>;
        constructor(name:string){this.group=ports.get(name)||new Set();ports.set(name,this.group);this.group.add(this);}
        postMessage(data:unknown){for(const p of this.group)if(p!==this)p.onmessage?.({data});}
        close(){this.group.delete(this);}
    }
    Object.defineProperty(globalThis,'window',{value:{BroadcastChannel:Port},configurable:true});
    t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'window',descriptor);else Reflect.deleteProperty(globalThis,'window');});
    const backend=makeBackend(),{runtime}=makeRuntime(backend),a=await makeGroup(runtime),b=await makeGroup(runtime);
    const left:MonitorRow[]=[],right:MonitorRow[]=[];
    const offA=subscribeMonitor({kind:'group',id:a},r=>left.push(r))!,offB=subscribeMonitor({kind:'group',id:b},r=>right.push(r))!;
    t.after(()=>{offA();offB();});
    const pa=runtime.speak(a,'a1'),pb=runtime.speak(b,'a2');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(backend.sent.length,2);
    for(const {roundId} of backend.sent){
        runtime.handleEvent('ai-think',{id:roundId,delta:'NOT_PUBLIC'});
        runtime.handleEvent('ai-chunk',{id:roundId,delta:'同文'});
        runtime.handleEvent('ai-done',{id:roundId,finishReason:'stop',statusCode:200});
    }
    await Promise.all([pa,pb]); // speak 仅确认已经发起；持久化与广播彼此异步。
    assert.ok(await waitFor(()=>left.at(-1)?.ended && right.at(-1)?.ended),'双群终态均已封存并投影');
    for(const [id,rows,who] of [[a,left,'a1'],[b,right,'a2']] as const){
        assert.ok(rows.at(-1)?.ended);assert.ok(rows.every(r=>r.key.startsWith(id+'#')));
        assert.equal(JSON.stringify(rows).includes('NOT_PUBLIC'),false);
        const replay=replayGroupLog(await backend.AIGroupRead(id));
        assert.equal(replay.messages.filter(m=>m.agentId===who && m.content==='同文').length,1);
        assert.equal(collectMonitorRows(replay.messages,rows,true).filter(m=>m.text==='同文').length,1);
    }
});

test('停止整场：群成员在飞 search_text 的 requestId 经 CancelSearch 取消', async () => {
    const backend = makeBackend();
    const cancels: string[] = [];
    (backend as any).CancelSearch = (id: string) => { cancels.push(id); return Promise.resolve(true); };
    let release!: (text: string) => void;
    let inside!: () => void;
    const started = new Promise<void>(resolve => { inside = resolve; });
    const text = new Promise<string>(resolve => { release = resolve; });
    const {runtime} = makeRuntime(backend, {
        workspace: '/synthetic', window: 8000, maxTokens: 32,
        execMemberTool: async (_name: string, _args: string, _ws: string, owner: any) => {
            owner.currentSearchRequestId = 'grp-req-stop';
            inside();
            return text;
        },
    });
    const gid = await makeGroup(runtime);
    const speaking = await runtime.speak(gid, 'a1');
    assert.ok(speaking.ok);
    const id = speaking.roundId;
    runtime.handleEvent('ai-toolcall', {id, index: 0, callId: 'call_s', name: 'search_text', argsDelta: '{"query":"x"}'});
    runtime.handleEvent('ai-done', {id, finishReason: 'tool', statusCode: 200});
    await started;
    runtime.stopAll(gid);
    assert.deepEqual(cancels, ['grp-req-stop'], '停止整场必须取消在飞群成员搜索');
    release('工具结果');
    const result = await speaking.done;
    assert.equal(result.status, 'stopped');
});
