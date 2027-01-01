// ai-tool-round.test.ts：一个工具批次的执行编排（TE3 迁出后新家）。
//
// 锁五条不变量：
//   ① 流被顶替 / 已停止 → 不再跑批次，已起跑的要结算（settleInterruptedTool）；
//   ② 工具执行只走一个入口（executeTool），插桩与白名单判定不在这里重写；
//   ③ 参数彻底不可修的调用不执行，把错误当工具结果回给模型；
//   ④ 并发只发生在资源不冲突的连续调用之间（读-读 / 不同路径的读写 / 无路径网络只读可并发，
//      同路径或父子路径的读写/写写必须串行），messages 顺序仍等于调用顺序；
//   ⑤ 批次收尾固定顺序：图片消息 → 清单催促 → 通知折叠 → 新占位 → 下一轮请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIToolRound} from '../../../src/ai/turn/ai-tool-round.ts';
import {archiveContinuity} from '../../../src/ai/chat/ai-compact-continuity.ts';

test('压缩后同一未决写入阻断整批，宿主不执行、不自动续发', async () => {
    const w=makeWorld();
    const prior={...w.session,messages:[
        {role:'user',_mid:'u',content:'edit'},
        {role:'assistant',toolCalls:[call('old','write_file','{"path":"x"}')]},
        {role:'tool',_mid:'m',name:'write_file',toolCallId:'old',status:'error',interrupted:true},
    ]};
    Object.assign(w.session,{summary:{text:'history',continuity:archiveContinuity(prior,3)}});
    await w.round.handleToolRound(w.s,[call('a','read_file'),call('b','write_file','{"path":"x"}')],new Map());
    assert.equal(w.calls.exec.length,0);
    assert.equal(w.calls.started.length,0);
    assert.equal(w.calls.finished.length,1);
    assert.equal(w.session.messages.filter(m=>m.role==='tool').length,2);
    assert.equal(w.s.stopped,true);
});

function makeWorld(overrides = {}) {
    // calls 会按用例追加计数键（wgBegin / wgEnd / commitThink / settled），桩表没有统一形状，故用 any
    const calls: any = {exec: [], audit: [], finished: [], started: [], cards: [], images: 0, folds: 0, flushed: []};
    const session = {id: 's1', messages: [], todos: [], planMode: false, workspace: 'D:/w'};
    const assistant = {role: 'assistant', content: '', status: 'done'};
    session.messages.push(assistant);
    const s = {sessionId: 's1', assistant, tools: [{name: 'read_file'}, {name: 'write_file'}], scope: 'read', plan: false, stopped: false, roundNo: 2};
    const deps = {
        getConfig: () => ({retryMax: 2, activeProfileId: 'pa', activeModelId: 'ma', profiles: [{id: 'pa', models: [{id: 'ma', model: 'm1'}]}]}),
        backend: {},
        // R7：同域读口与兄弟域收成端口，测试按契约提供方法。
        streams: {get: () => s},
        sessions: {byId: () => session},
        view: {visible: () => true},
        scope: {tools: () => [{name: 'read_file'}], resolvePath: (v) => 'D:/w/' + v, redact: (t) => t},
        audit: {
            toolEvent: (x, id, name, phase) => calls.audit.push(phase + ':' + name),
            approvalEvent: () => {}, activity: () => {},
        },
        wipeguard: {begin: () => { calls.wgBegin = (calls.wgBegin || 0) + 1; }, end: () => { calls.wgEnd = (calls.wgEnd || 0) + 1; }},
        ui: {notify: (event) => {
            if (event.type === 'tool-card-appended') calls.cards.push(event.toolMessage.name);
            if (event.type === 'tool-images-flushed') calls.images += 1;
            if (event.type === 'think-time-commit') calls.commitThink = (calls.commitThink || 0) + 1;
            if (event.type === 'notify') calls.flushed.push(event.text);
        }},
        executeTool: async (name, args) => { calls.exec.push({name, args}); return 'RESULT-' + name; },
        toolArgsSummary: () => 'args',
        settleInterruptedTool: (x, msg) => calls.settled = msg.name,
        startRound: (stream) => calls.started.push(stream),
        finishStream: (stream) => calls.finished.push(stream),
        persistSessions: () => {},
        foldAgentNotices: () => { calls.folds += 1; },
        newAssistantMessage: () => ({role: 'assistant', content: '', status: 'streaming'}),
        ...overrides,
    };
    return {round: createAIToolRound(deps), deps, calls, session, s, assistant};
}

const call = (id, name, args = '{}') => ({id, name, arguments: args});

test('流已被顶替 → 整批不跑（也不写消息）', async () => {
    const w = makeWorld({streams: {get: () => ({other: true})}});
    await w.round.handleToolRound(w.s, [call('c1', 'read_file')], new Map());
    assert.equal(w.calls.exec.length, 0);
    assert.equal(w.session.messages.filter((m) => m.role === 'tool').length, 0);
    // 入口守卫还挡住「给已被顶替的流结算思考时间 / 落盘」这类副作用（批次内循环守卫不覆盖它）
    assert.equal(w.calls.commitThink, undefined, '被顶替的流不该再结算思考时间');
});

test('会话已被删除 → 直接收尾，不跑工具', async () => {
    const w = makeWorld();
    w.deps.sessions.byId = () => null;
    await w.round.handleToolRound(w.s, [call('c1', 'read_file')], new Map());
    assert.equal(w.calls.exec.length, 0);
    assert.equal(w.calls.finished.length, 1);
});

test('白名单外工具 → 记为错误且不调 executeTool；wipe-guard 计数不涨', async () => {
    const w = makeWorld();
    await w.round.handleToolRound(w.s, [call('c1', 'delete_path')], new Map());
    assert.equal(w.calls.exec.length, 0, '越权工具不能被真的执行');
    const msg = w.session.messages.find((m) => m.role === 'tool');
    assert.equal(msg.status, 'error');
    assert.match(String(msg.content), /工具执行失败/);
    assert.equal(w.calls.wgBegin, undefined, '白名单拒绝发生在 wipe-guard 计数之前');
});

test('参数彻底不可修 → 不执行，把错误当工具结果回给模型', async () => {
    const w = makeWorld();
    const argErrors = new Map([['c1', '参数不是合法 JSON']]);
    await w.round.handleToolRound(w.s, [call('c1', 'read_file', 'not-json')], argErrors);
    assert.equal(w.calls.exec.length, 0);
    const msg = w.session.messages.find((m) => m.role === 'tool');
    assert.equal(msg.status, 'error');
    assert.equal(msg.content, '参数不是合法 JSON');
    assert.deepEqual(w.calls.audit, ['start:read_file', 'end:read_file'], '参数非法也要有 start/end 留痕');
});

test('read_reference：正常、拒绝与非法参数路径都不把一次性编号或错误正文写入操作记录', async () => {
    const ref = 'R0123456789abcdef';
    for (const path of ['ok', 'deny', 'invalid']) {
        const activity = [];
        const w = makeWorld({
            audit: {toolEvent() {}, approvalEvent() {}, activity: (...args) => activity.push(args)},
            executeTool: async () => path === 'deny' ? '【tool:error】code=DENY retryable=no\nprivate' : 'private',
        });
        w.s.tools.push({name: 'read_reference'});
        const errors = path === 'invalid' ? new Map([['r', 'private ' + ref]]) : new Map();
        await w.round.handleToolRound(w.s, [call('r', 'read_reference', JSON.stringify({ref}))], errors);
        const trace = JSON.stringify(activity);
        assert.match(trace, /read_reference/);
        assert.doesNotMatch(trace, /private|R0123456789abcdef/);
    }
});

test('单个调用成功：messages 顺序 = 调用顺序，工具消息落结果并留痕', async () => {
    const w = makeWorld();
    await w.round.handleToolRound(w.s, [call('c1', 'read_file', '{"path":"a.txt"}')], new Map());
    assert.equal(w.calls.exec.length, 1);
    const tools = w.session.messages.filter((m) => m.role === 'tool');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].status, 'done');
    assert.equal(tools[0].content, 'RESULT-read_file');
    assert.deepEqual(w.calls.wgBegin, 1);
    assert.deepEqual(w.calls.wgEnd, 1);
});

test('批次收尾：图片消息 → 通知折叠 → 新占位 → 下一轮请求', async () => {
    const w = makeWorld();
    const order = [];
    w.deps.ui.notify = (event) => { if (event.type === 'tool-images-flushed') order.push('images'); };
    w.deps.foldAgentNotices = () => order.push('fold');
    w.deps.startRound = () => order.push('startRound');
    await w.round.handleToolRound(w.s, [call('c1', 'read_file', '{"path":"a.txt"}')], new Map());
    assert.deepEqual(order, ['images', 'fold', 'startRound']);
    assert.equal(w.session.messages.at(-1).role, 'assistant', '收尾请求前要挂新的 assistant 占位');
    assert.equal(w.s.assistant, w.session.messages.at(-1), '流的 assistant 必须指向新的占位');
});

test('执行中流被停止 → 结算在跑的工具且不再继续批次', async () => {
    const w = makeWorld();
    w.deps.executeTool = async (name) => {
        w.calls.exec.push({name});
        w.s.stopped = true;
        return 'done';
    };
    // 第二个写同一路径：读写同路径资源冲突，会落在独立的串行组里（不同路径现在是可并发的），
    // 这样「停止后不再进入下一组」才可观测。
    await w.round.handleToolRound(w.s,
        [call('c1', 'read_file', '{"path":"a.txt"}'), call('c2', 'write_file', '{"path":"a.txt"}')], new Map());
    assert.equal(w.calls.exec.length, 1, '停止后第二个调用不得再跑');
    assert.equal(w.calls.settled, 'read_file', '在跑的工具要交给 settleInterruptedTool');
    assert.equal(w.calls.started.length, 0, '停止后不再起下一轮');
});

test('并行批次中停止：保留已完成结果和中断标记，不执行下一批', async () => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const executed: string[] = [];
    const w = makeWorld({executeTool: async (_name, args) => {
        executed.push(args.path);
        if (args.path === 'b') { await waiting; throw new Error('迟到的取消异常'); }
        return '已读取';
    }});
    const pending = w.round.handleToolRound(w.s, [
        call('a', 'read_file', '{"path":"a"}'), call('b', 'read_file', '{"path":"b"}'),
        call('write', 'write_file', '{"path":"b"}'),
    ], new Map());
    await Promise.resolve();
    w.s.stopped = true;
    const b = w.session.messages.find(m => m.toolCallId === 'b');
    Object.assign(b, {status: 'error', interrupted: true, content: '用户停止'});
    release();
    await pending;
    assert.deepEqual(executed, ['a', 'b']);
    assert.deepEqual(w.session.messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, m.content]),
        [['a', '已读取'], ['b', '用户停止']]);
    assert.equal(w.calls.started.length, 0);
});

test('工具以 tool:error 返回参数拒绝 → 卡片记错误状态，保留原结果', async () => {
    const w = makeWorld({
        executeTool: async () => '【tool:error】code=READ_WINDOW_CONFLICT retryable=yes\n只保留一种窗口',
    });
    await w.round.handleToolRound(w.s, [call('c1', 'read_file', '{"path":"a.txt"}')], new Map());
    const msg = w.session.messages.find((m) => m.role === 'tool');
    assert.equal(msg.status, 'error');
    assert.match(String(msg.content), /READ_WINDOW_CONFLICT/);
});

test('工具执行抛错 → 记错误结果，不进下一轮（流身份仍在时）', async () => {
    const w = makeWorld({executeTool: async () => { throw new Error('boom'); }});
    await w.round.handleToolRound(w.s, [call('c1', 'read_file', '{"path":"a.txt"}')], new Map());
    const msg = w.session.messages.find((m) => m.role === 'tool');
    assert.equal(msg.status, 'error');
    assert.match(String(msg.content), /boom/);
});

test('同名并行调用逆序完成：空返回也要结算，错误与正文分别沿用自己的 ID', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const w = makeWorld({executeTool: async (_name, args) => {
        if (args.path === 'a') { await wait; return undefined; }
        if (args.path === 'b') { release(); throw new Error('B 失败'); }
        return 'C 正文';
    }});
    const batch = ['a', 'b', 'c'].map(path => call(path, 'read_file', JSON.stringify({path})));
    await w.round.handleToolRound(w.s, batch, new Map());
    const tools = w.session.messages.filter(m => m.role === 'tool');
    assert.deepEqual(tools.map(m => [m.toolCallId, m.status]), [['a', 'done'], ['b', 'error'], ['c', 'done']]);
    assert.equal(tools[0].content, '');
    assert.match(tools[1].content, /B 失败/);
    assert.equal(tools[2].content, 'C 正文');
    assert.equal(w.calls.started.length, 1);
});

test('工具批次按 AI 配置的并发等级上限切批', async () => {
    const probes = {active: 0, maxActive: 0};
    const slowTool = async (name) => {
        probes.active += 1;
        probes.maxActive = Math.max(probes.maxActive, probes.active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        probes.active -= 1;
        return 'RESULT-' + name;
    };
    const twoReads = [call('c1', 'read_file', '{"path":"a.txt"}'), call('c2', 'read_file', '{"path":"b.txt"}')];

    const limited = makeWorld({getConfig: () => ({toolParallelLiteRead: 1}), executeTool: slowTool});
    await limited.round.handleToolRound(limited.s, twoReads, new Map());
    assert.equal(probes.maxActive, 1, '配置上限 1 时两个读必须串行');

    probes.active = 0;
    probes.maxActive = 0;
    const unlimited = makeWorld({executeTool: slowTool});
    await unlimited.round.handleToolRound(unlimited.s, twoReads, new Map());
    assert.equal(probes.maxActive, 2, '缺省配置下两个读并发');

    probes.active = 0;
    probes.maxActive = 0;
    const off = makeWorld({getConfig: () => ({toolExecEnabled: false, toolParallelLiteRead: 12}), executeTool: slowTool});
    await off.round.handleToolRound(off.s, twoReads, new Map());
    assert.equal(probes.maxActive, 1, '总开关关闭后即使上限很大也必须逐条串行');
});

test('八次调用分三批，最后一项待审批时不续发，媒体与通知完成后只续发一次',async()=>{
    const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>(done => {resolve = done;});
        return {resolve,promise};
    };
    const wait = deferred(), started = deferred();
    const batches = [];
    const w = makeWorld({getConfig:()=>({toolParallelLiteRead:3}), executeTool:async(_,args)=>{
        batches.push(args.path);
        if(args.path==='7'){started.resolve();await wait.promise;}
        return 'ok';
    }});
    const calls = Array.from({length:8},(_,i)=>call(String(i),'read_file',JSON.stringify({path:String(i)})));
    const done = w.round.handleToolRound(w.s,calls,new Map());
    await started.promise;
    assert.equal(batches.length,8);
    assert.equal(w.calls.started.length,0);
    assert.equal(w.calls.images,0);
    wait.resolve();
    await done;
    assert.equal(w.calls.images,1);
    assert.equal(w.calls.folds,1);
    assert.equal(w.calls.started.length,1);
    assert.equal(w.session.messages.filter(m=>m.role==='tool'&&m.status==='done').length,8);
});

test('持续目标成功完成后工具回合直接收尾，不再发起请求', async () => {
    const w = makeWorld({executeTool: async () => { (w.s as any).goalStop = true; return '目标已完成'; }});
    w.s.tools.push({name: 'submit_goal_completion'});
    await w.round.handleToolRound(w.s, [call('g1', 'submit_goal_completion', '{"goalId":"g","summary":"ok","verification":[]}')], new Map());
    assert.equal(w.calls.finished.length, 1);
    assert.equal(w.calls.started.length, 0);
    assert.equal(w.session.messages.filter(m => m.role === 'tool' && m.status === 'done').length, 1);
});
