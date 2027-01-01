// ai-compact-flow.test.ts：压缩生命周期的行为测试（S7 迁出后新家）。
//
// 锁的是三条不变量，都是搬迁前写在注释里、靠人读代码守着的：
//   ① 门禁顺序：流 → 已有压缩 → 配置 → 重读中 → 归档 → 消息数 → 版本，先命的先返回 false；
//   ② 准备闸是「全局单例 + 按会话归属」：同一时刻只许一个准备中的压缩，别的会话也要等；
//   ③ 收尾只有一个出口 settleCompact：成功 / 空摘要 / 请求失败都要释放租约、恢复队列。
// 这些原先只能靠 4.5 万行面板里的源码切片间接断言，迁出后可以直接喂 deps 看行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAICompactFlow, compactPreparationSessionId, compactStartingOf} from '../../../src/ai/session/ai-compact-flow.ts';

import {compactRun, setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';
import {prepareRoundCompact, hasCompleteToolPairs, projectCompactHistory} from '../../../src/ai/turn/ai-round-compact.ts';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';
import {estimateApiMessagesTokens} from '../../../src/ai/chat/ai-token-estimate.ts';
import {planCompactCutoff} from '../../../src/ai/chat/ai-compact-plan.ts';
import {createSessionDiskStore} from '../../../src/ai/session/ai-session-disk.ts';
import {replaySessionLog} from '../../../src/ai/session/ai-session-store.ts';
import {createCompactSelection} from '../../../src/ai/session/ai-compact-selection.ts';
import {summaryBlock} from '../../../src/ai/chat/ai-compact-checkpoint.ts';
import {aiEstimateTokens} from '../../../src/ai/core/ai-constants.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeSession(id = 's1', count = 8) {
    return {
        id, title: '会话 ' + id,
        messages: Array.from({length: count}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: i%2 ? '工作记录'.repeat(5500) : 'm'+i})),
    };
}

function makeFlow(session, overrides: any = {}) {
    const calls: any = {
        notes: [], flashes: [], desktops: [], sent: [], archives: [], flushed: [],
        flushedNotices: [], released: [], leaseReleased: [], persisted: 0, ui: [],
    };
    const sessions = new Map([[session.id, session]]);
    const deps = {
        // R6：模型解析走模块内纯函数，配置里必须有可解析的账号与条目
        getConfig: () => ({
            retryMax: 2, activeProfileId: 'pa', activeModelId: 'ma', maxTokens: 0,
            profiles: [{id: 'pa', name: 'profile-x', models: [{id: 'ma', model: 'm1', contextWindow: 128000}]}],
        }),
        backend: {
            AISendChat: (id, cfg, messages, extra, retry) => {
                calls.sent.push({id, cfg, messages, extra, retry});
                return Promise.resolve({});
            },
            AIStop: (id) => calls.stopped = id,
        },
        // R6：同域读口收成端口（租约 / 磁盘存取 / 通知 / 队列 / 落盘 / 会话登记 / 流表 / 请求配置）。
        lease: {
            releaseNow: () => { calls.leaseReleased.push('now'); return Promise.resolve(true); },
            releaseTurn: (id, onReleased) => { calls.released.push(id); if (onReleased) onReleased(); },
            releaseFree: (id, fn) => { fn(); },
            ownerLabel: () => 'test-owner',
        },
        store: {
            ready: () => false,
            whenIdle: () => Promise.resolve({ok: true}),
            persist: () => Promise.resolve(),
            sameLogStat: () => true,
            reload: () => Promise.resolve(true),
            commit: async (x, cutoff, summary, valid, publish) => {
                assert.equal(valid(), true);
                calls.archives.push({sessionId: x.id, cutoff, summary});
                publish();
            },
        },
        notices: {
            visible: (id:string):boolean => deps.isOpen() && deps.sessions.current()?.id===id && session.id===id,
            retry: () => false, clearNoteKind: () => {},
            note: (_id,text, isError, ttlMs, kind) => calls.notes.push({text, isError: !!isError, ttlMs, kind}),
            flash: (text, isError) => calls.flashes.push({text, isError: !!isError}),
            desktop: (opts) => calls.desktops.push(opts),
        },
        queue: {
            flush: (id) => calls.flushed.push(id),
            notices: (id) => calls.flushedNotices.push(id),
            allNotices: (opts) => calls.flushedNotices.push('all:' + (opts && opts.excludeId)),
        },
        persist: {
            sessions: () => { calls.persisted += 1; },
            logSave: () => {},
            archived: (x, moved) => calls.archivedMoved = moved.length,
        },
        sessions: {current: () => session, byId: (id) => sessions.get(id) || null},
        streams: {get: () => null},
        requestCfg: {forProfile: () => ({profile: 'cfg'}), currentTokens: () => ({tokens: 64000})},
        ui: {notify: (event) => calls.ui.push(event)},
        isOpen: () => true,
        regenerateLast: () => { calls.regenerated = true; },
        notifySideChatHosts: () => {},
        ...overrides,
    };
    return {flow: createAICompactFlow(deps), deps, calls, session, sessions};
}

/** 每个用例前清空模块级单例（准备闸与独占槽都在模块作用域）。 */
function resetModuleState() {
    setCompactRun(null);
    assert.equal(compactPreparationSessionId(), '', '上个用例漏了收尾：准备闸还挂着 ' + compactPreparationSessionId());
}

test('门禁：没有会话 / 没有配置 → false + 提示', () => {
    resetModuleState();
    const noSession = makeFlow(makeSession());
    noSession.deps.sessions.current = () => null;
    const noProfile = makeFlow(makeSession());
    noProfile.deps.getConfig = () => ({retryMax: 2});
    assert.equal(noSession.flow.startCompact(), false, '没有当前会话直接拒绝');
    assert.equal(noProfile.flow.startCompact(), false, '解析不出账号（no_profile）也拒绝');
    assert.ok(noSession.calls.notes.length + noProfile.calls.notes.length > 0, '两种情况都要给提示');
    assert.equal(compactPreparationSessionId(), '', '门禁拦下时不能占住准备闸');
});

test('门禁：目标会话在生成 → 拒绝；换成别的会话在生成 → 放行', async () => {
    resetModuleState();
    const s1 = makeSession('s1');
    const blocked = makeFlow(s1);
    blocked.deps.streams.get = (id) => (id === 's1' ? {id: 'stream-1'} : null);
    assert.equal(blocked.flow.startCompact({session: s1}), false);
    assert.match(blocked.calls.notes[0].text, /请先停止当前生成/);

    const other = makeFlow(s1);
    other.deps.streams.get = (id) => (id === 's2' ? {id: 'stream-2'} : null);
    assert.equal(other.flow.startCompact({session: s1}), true, '别的会话在生成不拦本会话压缩');
    await tick();
    other.flow.finishCompact({});
});

test('门禁：消息太少（仅一条）→ 拒绝，且不占闸不发请求', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1', 1));
    assert.equal(flow.startCompact(), false);
    assert.match(calls.notes[0].text, /消息太少/);
    await tick();
    assert.equal(calls.sent.length, 0);
    assert.equal(compactPreparationSessionId(), '');
});

test('门禁：后端不支持压缩 → 拒绝', () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession(), {backend: {}});
    assert.equal(flow.startCompact(), false);
    assert.match(calls.notes[0].text, /当前版本不支持压缩/);
});

test('准备闸：同一时刻只许一个压缩准备（跨会话也拦），取消后按会话放开', async () => {
    resetModuleState();
    const s1 = makeSession('s1');
    const s2 = makeSession('s2');
    const {flow, calls, sessions} = makeFlow(s1);
    sessions.set('s2', s2);

    assert.equal(flow.startCompact({session: s1}), true);
    assert.equal(compactPreparationSessionId(), 's1');
    assert.equal(compactStartingOf('s1'), true);
    assert.equal(compactStartingOf('s2'), false);

    // 准备阶段（异步拿写盘锁之前）第二个压缩必须被挡：全局单例，不是按会话
    assert.equal(flow.startCompact({session: s2}), false);
    assert.deepEqual(calls.notes, [], 's2 的拦截提示不能写进 s1');
    assert.equal(flow.startCompact({session: s1}), false);
    assert.match(calls.notes.at(-1).text, /正在准备压缩/);

    // 取消：闸按会话释放，队列与信箱恢复（abort 收尾是 promise，等一拍）
    assert.equal(flow.cancelCompactPreparation('s1'), true);
    assert.equal(compactPreparationSessionId(), '');
    await tick();
    assert.deepEqual(calls.flushed, ['s1'], '取消准备必须冲队列');
    assert.equal(flow.cancelCompactPreparation('s1'), false, '重复取消返回 false');

    await tick();
    assert.equal(calls.sent.length, 0, '取消后迟到的 begin 不能再发请求');
});

test('成功路径：请求参数、独占槽登记、准备闸交接', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    assert.equal(flow.startCompact({byAI: true, instruction: '保住补丁库'}), true);
    await tick();

    assert.equal(calls.sent.length, 1);
    const sent = calls.sent[0];
    assert.equal(sent.retry, 2, 'retryMax 从 config 现读');
    assert.deepEqual(sent.extra, []);
    assert.match(sent.messages[0].content, /会话上下文压缩器/, '系统提示词来自 AI_COMPACT_SYSTEM_PROMPT 常量');
    assert.match(sent.messages[1].content, /保住补丁库/, '焦点指令必须进转录请求');

    const run = compactRun();
    assert.ok(run, '请求发出后独占槽必须挂上');
    assert.equal(run.kind, 'compact');
    assert.equal(run.sessionId, 's1');
    assert.equal(run.trigger.kind, 'ai', 'byAI 要留痕成 ai，与 auto/manual 区分');
    assert.equal(run.trigger.profileName, 'profile-x');
    assert.equal(compactPreparationSessionId(), '', '租约已转交独占槽，准备闸必须让开');

    flow.finishCompact({});
});

test('收尾：正文状态行重绘失败仍释放租约', async () => {
    resetModuleState();
    const {flow, calls, deps} = makeFlow(makeSession('s1'));
    flow.startCompact();
    await tick();
    deps.ui.notify = event => {
        if (event.type === 'messages-dirty') throw new Error('模拟绘制失败');
    };
    flow.cancelOneShot();
    assert.deepEqual(calls.released, ['s1']);
    assert.equal(compactRun(), null);
});

test('收尾：空摘要 → 报错 + 释放租约 + 清槽', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    flow.startCompact();
    await tick();

    compactRun().buffer = '   ';
    flow.finishCompact({});
    assert.match(calls.notes.at(-1).text, /模型没有返回摘要/);
    assert.deepEqual(calls.released, ['s1'], '空摘要也必须走 settleCompact 释放租约');
    assert.equal(compactRun(), null);
    assert.equal(compactStartingOf('s1'), false);
});

test('收尾：正常摘要 → 归档 + 裁剪 + 落盘 + 释放租约', async () => {
    resetModuleState();
    // 走磁盘路径才归档；backend 没有 AISessionLeaseAcquire 时 startLease 直接 begin。
    // 估算已是模块内纯函数（R6），不能再注入：直接把消息造大——每条 2 万字符 ≈ 5k token，
    // 12 条才够把 20480 的保留预算顶破（否则 cutoff = 0，什么都不裁）。
    const session = makeSession('s1', 12);
    for (const m of session.messages) m.content = 'x'.repeat(20000);
    const {flow, calls, deps} = makeFlow(session);
    deps.store.ready = () => true;
    flow.startCompact();
    await tick();

    compactRun().buffer = '目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
    await flow.finishCompact({});

    assert.equal(calls.archives.length, 1, '磁盘归档只走一次');
    assert.ok(calls.archives[0].cutoff > 0, '预算被顶破时必须真的裁掉一段');
    assert.ok(session.messages.length < 12, '归档后的消息必须被裁剪');
    assert.equal(calls.archivedMoved, calls.archives[0].cutoff);
    assert.equal(calls.persisted, 1);
    assert.deepEqual(calls.released, ['s1']);
    assert.equal(compactRun(), null);
    assert.equal(calls.notes.at(-1).ttlMs, 3000);
    assert.equal(calls.ui.filter(e => e.type === 'messages-dirty').length, 2);
    const noteText = calls.notes.at(-1).text;
    assert.equal(noteText, '已压缩上下文。', '完成提示只报一句结论，不给用户看任何数字明细');
    const trig = calls.archives[0].summary.trigger;
    assert.equal(trig.archived, calls.archives[0].cutoff, '归档条数进 summary.trigger（会话日志可溯源）');
    assert.equal(trig.requests, 1, '摘要请求次数进 summary.trigger');
    assert.ok(Number(trig.maxTokens) > 0 && Number(trig.retainBudget) > 0, '摘要上限 / 保留预算进 summary.trigger');
});

test('收尾：请求失败（reject）→ 自动与手动压缩都只走本会话正文，都要释放租约', async () => {
    resetModuleState();
    const failing = {
        backend: {
            AISendChat: () => Promise.reject(new Error('boom')),
            AIStop: () => {},
        },
    };

    const auto = makeFlow(makeSession('s1'), failing);
    auto.flow.startCompact({auto: true});
    await tick();
    await tick();
    assert.deepEqual(auto.calls.flashes, []);
    assert.match(auto.calls.notes.at(-1).text, /自动压缩失败：boom/);
    assert.deepEqual(auto.calls.released, ['s1']);

    resetModuleState();
    const manual = makeFlow(makeSession('s1'), failing);
    manual.flow.startCompact();
    await tick();
    await tick();
    assert.match(manual.calls.notes.at(-1).text, /压缩失败：boom/);
    assert.deepEqual(manual.calls.released, ['s1']);
    assert.equal(compactRun(), null, '两次失败都不能把槽留在原地');
});

test('摘要：独立模型请求错误才通知，取消、空摘要和回退会话模型不弹', async () => {
    for (const mode of ['source', 'cancel', 'empty', 'error', 'timeout']) {
        resetModuleState();
        const {flow, calls, deps} = makeFlow(makeSession());
        const notices = [];
        deps.notices.notifyFailure = (...args) => notices.push(args);
        deps.requestCfg.helperTarget = () => mode === 'source' ? null : {account: {id: 'aux'}, entry: {model: 'm9'}};
        assert.equal(flow.startCompact(), true);
        await tick();
        const id = calls.sent[0].id;
        if (mode === 'cancel') flow.cancelOneShot();
        if (mode === 'empty') await flow.finishCompact({});
        flow.failCompact(id, mode === 'timeout' ? 'AI 响应超时（90 秒无数据）' : 'HTTP 401');
        assert.equal(notices.length, ['error', 'timeout'].includes(mode) ? 1 : 0, mode);
        if (notices.length) {
            assert.match(notices[0][0], /会话摘要/);
            assert.match(notices[0][1], mode === 'timeout' ? /超时/ : /HTTP 401/);
        }
        assert.equal(compactRun(), null);
    }
});

test('辅助任务模型：摘要请求走设置里的模型；未设 / 失效时回退会话模型', async () => {
    resetModuleState();
    const {flow, calls, deps} = makeFlow(makeSession('s1'));
    deps.requestCfg = {
        forProfile: (profile: any, entry: any) => ({who: profile.id + ':' + entry.id}),
        currentTokens: () => ({tokens: 1000}),
        helperTarget: () => ({account: {id: 'aux'}, entry: {id: 'm9', contextWindow: 32000}}),
    };
    assert.equal(flow.startCompact(), true);
    await tick();
    assert.equal(calls.sent[0].cfg.who, 'aux:m9', '摘要请求用辅助任务模型');
    assert.equal(compactRun().trigger.model, 'm1', '触发快照仍记会话模型（窗口 / 阈值按它算）');
    flow.finishCompact({});

    resetModuleState();
    const fallback = makeFlow(makeSession('s1'));
    fallback.deps.requestCfg = {
        forProfile: (profile: any, entry: any) => ({who: profile.id + ':' + entry.id}),
        currentTokens: () => ({tokens: 1000}),
        helperTarget: () => null,
    };
    assert.equal(fallback.flow.startCompact(), true);
    await tick();
    assert.equal(fallback.calls.sent[0].cfg.who, 'pa:ma', '未设置 / 失效时回退会话模型');
    fallback.flow.finishCompact({});
});

test('cancelOneShot：无任务时退化为取消准备闸；有任务时停流并结算', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    flow.startCompact();
    flow.cancelOneShot();
    assert.equal(compactPreparationSessionId(), '', '没有独占槽时可取消准备阶段');
    await tick();
    assert.equal(calls.sent.length, 0);

    resetModuleState();
    const second = makeFlow(makeSession('s1'));
    second.flow.startCompact();
    await tick();
    const runId = compactRun().id;
    second.flow.cancelOneShot();
    assert.equal(second.calls.stopped, runId, '停流必须按独占槽的 id 取消');
    assert.equal(compactRun(), null);
    assert.deepEqual(second.calls.released, ['s1']);
    assert.match(second.calls.notes.at(-1).text, /已取消压缩/);
});

test('轮内压缩保留最早活动派发组，摘要期间及归档后的原对象回写均可见', async () => {
    resetModuleState();
    const session: any = makeSession('live', 10);
    const first = {role:'tool', status:'done', toolCallId:'a', agent:{state:'running'}, content:'派发'};
    const second = {role:'tool', status:'done', toolCallId:'b', agent:{state:'running'}, content:'派发'};
    const group = {role:'assistant', toolCalls:[{id:'peer'}, {id:'a'}]};
    const assistant = {role:'assistant', status:'streaming'};
    session.messages.push(group, {role:'tool', toolCallId:'peer'}, first,
        ...makeSession('tail', 12).messages, {role:'assistant', toolCalls:[{id:'b'}]}, second, assistant);
    const stream = {assistant, roundNo:4};
    const {flow, deps} = makeFlow(session);
    deps.streams.get = () => stream;
    deps.store.ready = () => true;
    const results: boolean[] = [];
    assert.ok(prepareRoundCompact({session, stream, config:{autoCompact:true}, window:128000,
        before:120000, force:false, owns:()=>true, measure:()=>50000,
        start: options=>flow.startCompact(options), resume:ok=>results.push(ok)}));
    const job = compactRun();
    assert.ok(job.planned.plan.cutoff > 10, '能跨过第一组归档后续历史');
    assert.ok(!job.planned.session.messages.includes(first));
    assert.ok(!job.planned.session.messages.includes(second));
    first.agent.state = 'done';
    first.content = '摘要期间完成';
    job.buffer = '目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
    job.buffer += '正在核对执行结果。'.repeat(150);
    await flow.finishCompact({});
    await tick();
    assert.deepEqual(results, [true]);
    assert.ok(session.messages.includes(group));
    assert.equal(session.messages[session.messages.indexOf(group)+2], first);
    assert.equal(session.messages.at(-2), second);
    second.agent.state = 'done';
    assert.equal(session.messages.at(-2).agent.state, 'done');
    assert.equal(session.messages.at(-1), assistant);
});

test('同一派发组跨两轮自动压缩，重写期间回写、回执丢失和重新加载均保持配对及 mid', async () => {
    resetModuleState();
    const session: any = {...makeSession('repeat', 0), archived:[], createdAt:1, updatedAt:1};
    const agent: any = {role:'tool', name:'spawn_agent', toolCallId:'a', status:'done',
        content:'已派发', agent:{id:'sub',state:'running'}};
    const group = [{role:'assistant',status:'done',toolCalls:[
        {id:'a', name:'spawn_agent',arguments:'{}'}, {id:'p',name:'read_file',arguments:'{}'}]},
        {role:'tool',toolCallId:'p',status:'done',content:'同行工具'},agent];
    session.messages.push(...group);
    let log = '', meta = '', writes = 0;
    const backend = {
        AISessionList:async()=>[meta], AISessionRead:async()=>log, AISessionDelete:async()=>{},
        AISessionAppend:async (_id, text)=>{log+=text;},
        AISessionWriteMeta:async (_id, text)=>{meta=text;},
        AISessionRewrite:async (_id, text)=>{
            log=text;
            if (++writes === 2) {
                agent.agent.state='done';
                agent.content='回执前完成';
                throw new Error('模拟重写成功后丢失回执');
            }
        },
    };
    const disk = createSessionDiskStore({backend} as any);
    const {flow,deps} = makeFlow(session);
    deps.store.ready = () => true;
    deps.store.commit = disk.commitCompact;
    deps.persist.archived = (s, moved) => s.archived.push(...moved);
    let stable: string[] = [];
    for (let round = 1; round <= 2; round++) {
        const assistant = {role:'assistant',status:'streaming'};
        const stream = {assistant,roundNo:round+1};
        deps.streams.get = () => stream;
        session.messages.push(...makeSession('more', 10).messages, assistant);
        const results: boolean[] = [];
        const oldLength = session.archived.length;
        assert.ok(prepareRoundCompact({session,stream,config:{autoCompact:true},window:128000,before:120000,
            force:false,owns:()=>true,measure:view=>{
                assert.deepEqual(view.messages.slice(0,3),group);
                return 40000;
            },start:o=>flow.startCompact(o),resume:ok=>results.push(ok)}));
        const job = compactRun()!;
        job.buffer='目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
        await flow.finishCompact({});
        await tick();
        assert.deepEqual(results,[true]);
        assert.ok(session.archived.length > oldLength);
        assert.equal(session.messages[2],agent);
        assert.equal(session.messages.pop(),assistant);
        if (round === 1) stable=session._mids.slice(0,3);
        assert.deepEqual(session._mids.slice(0,3),stable);
        await disk.persistSession(session);
        const replay = replaySessionLog(log);
        assert.deepEqual(replay.messages.map(m=>m._mid),session._mids);
        assert.deepEqual(replay.archived.map(m=>m._mid),session._archivedMids);
        assert.equal(replay.messages[2].agent.state,agent.agent.state);
        assert.ok(hasCompleteToolPairs(replay.messages));
        assert.ok(hasCompleteToolPairs(replay.archived));
    }
    assert.equal(writes,2);
    const [loaded] = await createSessionDiskStore({backend} as any).loadAll(null,undefined);
    assert.equal(loaded.messages[2].content,'回执前完成');
    assert.deepEqual(loaded._mids,session._mids);
    assert.equal(loaded.summary.checkpointId,session.summary.checkpointId);
});

test('缺失结果时拒绝跨组，重复调用 ID 按各自的派发批次保护，完成后下轮解锁', () => {
    const dispatch = () => ({role:'assistant',toolCalls:[{id:'same'},{id:'other'}]});
    const result = () => ({role:'tool',toolCallId:'same',agent:{state:'running'}});
    const peer = () => ({role:'tool',toolCallId:'other'});
    const first = result(), second = result();
    const session: any = {messages:[dispatch(),first]};
    assert.equal(createCompactSelection(session),null);
    session.messages.push(peer(),{role:'user',content:'中间历史'},dispatch(),peer(),second);
    const initial = createCompactSelection(session)!;
    assert.equal(initial.source.messages.length,1);
    first.agent.state = 'done';
    assert.equal(initial.retained(1).length,6);
    const next = createCompactSelection(session)!;
    assert.deepEqual(next.source.messages,session.messages.slice(0,4));
    assert.deepEqual(next.retained(4),session.messages.slice(4));
    second.agent.state = 'done';
    assert.equal(createCompactSelection(session)!.source,session);
});

test('原始前缀规划器不直接切入活动组，结束后恢复正常切分', () => {
    const agent = {state:'running'};
    const list = [{role:'assistant',toolCalls:[{id:'x'}]}, {role:'tool',toolCallId:'x',agent},
        ...makeSession().messages];
    assert.equal(planCompactCutoff(list, 2, ()=>1).cutoff, 0);
    agent.state = 'done';
    assert.ok(planCompactCutoff(list, 2, ()=>1).cutoff > 0);
});

test('活动组前没有历史时记录跳过原因，不能派发摘要请求', () => {
    const assistant = {role:'assistant', status:'streaming'};
    const session = {id:'live-first', messages:[
        {role:'assistant', toolCalls:[{id:'a'}]},
        {role:'tool', toolCallId:'a', agent:{state:'running'}}, assistant,
    ]};
    const logs: any[] = [];
    const previous = (globalThis as any).__debugConsole;
    try {
        (globalThis as any).__debugConsole = {push: (_level, args) => logs.push(args)};
        assert.equal(prepareRoundCompact({session, stream:{assistant, roundId:'r1'}, config:{autoCompact:true},
            window:1000, before:950, force:false, owns:()=>true, measure:()=>0,
            start:()=>assert.fail('不应发送'), resume:()=>assert.fail('不应恢复')}), false);
        assert.equal(logs[0][1].roundId, 'r1');
        assert.match(logs[0][1].reason, /无可归档前缀/);
    } finally {
        if (previous === undefined) delete (globalThis as any).__debugConsole;
        else (globalThis as any).__debugConsole = previous;
    }
});

test('借用回合时只结算摘要，不能释放租约、清队列或重发用户轮', async () => {
    resetModuleState();
    const {flow, calls, deps, session} = makeFlow(makeSession());
    const stream = {};
    deps.streams.get = () => stream;
    const results = [];
    const boundary = {stream, valid: () => true, accept: () => true, verify: () => true, done: ok => results.push(ok)};
    assert.equal(flow.startCompact({session, boundary}), true);
    compactRun().buffer = '目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
    await flow.finishCompact({});
    assert.deepEqual(results, [true]);
    assert.deepEqual(calls.released, []);
    assert.deepEqual(calls.flushed, []);
    assert.equal(calls.regenerated, undefined);
});

test('2K 辅助模型压缩长中文：按实际请求估算留出输出，不动会话原文', async () => {
    resetModuleState();
    const session = makeSession('small', 12);
    session.messages[0].content = '应纳入归档的事实';
    session.messages.at(-1)!.content += '最后的事实';
    const before = JSON.stringify(session.messages);
    const h = makeFlow(session);
    const shared = {maxTokens: 12000};
    h.deps.requestCfg = {forProfile: () => shared, currentTokens: () => ({tokens: 30000}),
        helperTarget: () => ({account: {id: 'small'}, entry: {id: 'text', contextWindow: 2048}})};
    h.flow.startCompact();
    await tick();
    const sent = h.calls.sent[0];
    h.flow.finishCompact({});
    assert.ok(estimateApiMessagesTokens(sent.messages) + sent.cfg.maxTokens <= 2048);
    assert.match(sent.messages[1].content, /应纳入归档的事实/);
    assert.doesNotMatch(sent.messages[1].content, /最后的事实/);
    assert.equal(JSON.stringify(session.messages), before);
    assert.equal(shared.maxTokens, 12000);
});

test('旧摘要自身已装不进辅助窗口：说明原因，不发送、不归档、不留槽', async () => {
    resetModuleState();
    const session = {...makeSession('prior'), summary: {text: '旧摘要'.repeat(3800)}};
    const h = makeFlow(session);
    h.deps.requestCfg = {forProfile: () => ({maxTokens: 1600}), currentTokens: () => ({tokens: 30000}),
        helperTarget: () => ({account: {id: 'small'}, entry: {id: 'text', contextWindow: 2048}})};
    h.flow.startCompact();
    await tick();
    const outstanding = compactRun();
    if (outstanding) h.flow.finishCompact({});
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.calls.archives.length, 0);
    assert.equal(outstanding, null);
    assert.ok(h.calls.notes.some((n) => n.text.includes('旧摘要')));
});

test('不开请求的无效果压缩不占次数；不得写归档或改 summary',async()=>{
    resetModuleState();const s=makeSession();s.messages.forEach(m=>m.content='短');
    const {flow,calls}=makeFlow(s);let spent=0;const snap=JSON.stringify(s);
    flow.startCompact({auto:true,onAccepted:()=>spent++,onDispatched:()=>spent++});await tick();
    assert.equal(spent,0);assert.equal(calls.sent.length,0);assert.equal(compactRun(),null);assert.equal(JSON.stringify(s),snap);
    assert.deepEqual(calls.notes, [], '空闲自动预检也不能在正文插入提示');
});
test('重试是同一租约、新的物理流；迟到的首个 done 不改记录，二次坏摘要不落假归档',async()=>{
    resetModuleState();const s=makeSession();const {flow,calls}=makeFlow(s);const old=JSON.stringify(s);
    flow.startCompact();await tick();const job=compactRun()!;const first=job.id;job.buffer='不完整但非空';flow.finishCompact({id:first,finishReason:'tool',naturalEnd:false});
    assert.notEqual(job.id,first);assert.equal(calls.sent.length,2);assert.equal(calls.released.length,0);
    job.buffer='未完成与下一步\n无。';flow.finishCompact({id:first,finishReason:'stop',naturalEnd:true});
    assert.equal(compactRun(),job);assert.equal(calls.archives.length,0);
    flow.finishCompact({id:job.id,finishReason:'length'});assert.equal(compactRun(),null);
    assert.equal(JSON.stringify(s),old);assert.equal(calls.released.length,1);
});
test('发送摘要前后修改已规划前缀必须取消，不按旧 offset 删除新内容',async()=>{
    resetModuleState();const s=makeSession();const {flow,calls}=makeFlow(s);flow.startCompact();await tick();
    const job=compactRun()!;s.messages[0].content='编辑时的新内容';job.buffer='有效的候选';flow.finishCompact({id:job.id,naturalEnd:true,finishReason:'stop'});
    assert.equal(s.messages[0].content,'编辑时的新内容');assert.equal(calls.archives.length,0);assert.equal(calls.sent.length,1);assert.equal(compactRun(),null);
});

test('整包预演拒绝计划回注带来的负收益，不产生辅助调用', async () => {
    resetModuleState();
    const w = makeFlow(makeSession());
    let previews = 0;
    w.deps.requestCfg.measure = s => { previews++; return s.summary ? 80000 : 64000; };
    w.flow.startCompact();
    await tick();
    assert.ok(previews >= 2);
    assert.equal(w.calls.sent.length,0);
    assert.equal(w.session.messages.length,8);
    assert.equal(compactRun(),null);
});

test('自动、AI 和轮内共用额度，显式手动仍可执行', async () => {
    resetModuleState();
    const w = makeFlow(makeSession());
    for (const options of [{auto:true},{byAI:true},{auto:true},{}]) {
        w.flow.startCompact(options);
        await tick();
        if (compactRun()) w.flow.cancelOneShot();
    }
    assert.equal(w.calls.sent.length,3);
});

const verifiedSummary = '目标与硬约束\n禁止发布\n已决与否决\n推迟部署\n已完成事实与证据\n已记录\n未完成与下一步\n修复测试\n工作流状态\n待办';

function readGroup(id: string, tokens: number) {
    return [{role:'assistant', toolCalls:[{id, name:'read_file', arguments:'{}'}]},
        {role:'tool', name:'read_file', toolCallId:id, status:'done', content:'x'.repeat(tokens * 4)}];
}

function twoGroupTurn(older: number, latest: number, window: number, overhead = 0) {
    resetModuleState();
    const assistant = {role:'assistant', status:'streaming'};
    const session: any = {id:'groups', messages:[{role:'user',content:'goal'}, ...readGroup('a',older), ...readGroup('b',latest), assistant]};
    const stream: any = {assistant, roundNo:3, compactWindow:window};
    const w = makeFlow(session);
    w.deps.streams.get = () => stream;
    const measure = view => overhead + estimateApiMessagesTokens(view.messages) +
        (view.summary ? aiEstimateTokens(summaryBlock(view.summary,window)) : 0);
    const request = {stream,session,window,before:measure(session),config:{autoCompact:true},force:false,
        owns:()=>true,start:w.flow.startCompact,measure,resume:()=>{}};
    return {...w,request,stream};
}

test('100 轮在第 95 次模型请求前压缩，按工具续轮计数，低占用也生效', async () => {
    const {flow, session, request, stream, deps} = twoGroupTurn(1, 1, 128000);
    const config = deps.getConfig();
    Object.assign(config.profiles[0].models[0], {roundLimit: 100});
    Object.assign(request.config, config);
    for (let i = 0; i < 91; i++) session.messages.splice(1, 0, ...readGroup('old' + i, 1));
    request.before = request.measure(session);
    assert.equal(prepareRoundCompact(request), false);
    session.messages.splice(1, 0, ...readGroup('next', 1));
    request.before = request.measure(session);
    assert.ok(prepareRoundCompact(request));
    const job = compactRun()!;
    assert.ok(job.trigger.causes.includes('round-limit'));
    job.buffer = verifiedSummary;
    await flow.finishCompact({});
    const remaining = session.messages.filter(m => m.role === 'assistant').length;
    assert.ok(remaining > 2 && remaining < 50);
    assert.ok(hasCompleteToolPairs(projectCompactHistory(session, stream).messages));
    assert.equal(prepareRoundCompact(request), false);
});

test('最新工具组占三分之二时，整组保留并归档上一组，不能只归档本轮原话', async () => {
    const {flow,session,request,stream} = twoGroupTurn(9000,18000,32000);
    const [goal,,,call,result,placeholder] = session.messages;
    assert.ok(prepareRoundCompact(request));
    const job = compactRun()!;
    assert.equal(job.planned.plan.cutoff,3);
    job.buffer=verifiedSummary;
    await flow.finishCompact({});
    assert.deepEqual(session.messages,[call,result,placeholder]);
    assert.deepEqual(stream.compactPinned,[goal]);
    assert.ok(hasCompleteToolPairs(projectCompactHistory(session,stream).messages));
    assert.ok(job.result.released>8000);
});

test('历史中断的只读组原样留在会话，组内其他结果也不送去摘要',async()=>{
    const {flow,session,request,calls}=twoGroupTurn(18000,9000,32000);
    const group:any[] = readGroup('first',1);
    group[0].toolCalls.push({id:'peer',name:'search_text',arguments:'{}'});
    Object.assign(group[1],{status:'error',interrupted:true,content:'INTERRUPTED-READ'});
    group.push({role:'tool',name:'search_text',toolCallId:'peer',status:'done',content:'KEEP-PEER'});
    session.messages.unshift({role:'user',content:'old'},...group);
    assert.ok(prepareRoundCompact(request));
    assert.equal(calls.sent.length,1);
    assert.doesNotMatch(JSON.stringify(calls.sent[0].messages),/INTERRUPTED-READ|KEEP-PEER/);
    const job=compactRun()!;
    job.buffer=verifiedSummary;
    await flow.finishCompact({});
    assert.equal(job.result.status,'committed');
    group.forEach((row,i)=>assert.equal(session.messages[i],row));
    assert.ok(hasCompleteToolPairs(session.messages));
});

test('历史中断组从摘要中摘出后仍复核完整性，迟到的配对变化取消提交',async()=>{
    const w=twoGroupTurn(18000,9000,32000);
    const group:any[]=readGroup('first',5);
    Object.assign(group[1],{status:'error',interrupted:true});
    w.session.messages.unshift({role:'user',content:'old'},...group);
    assert.ok(prepareRoundCompact(w.request));
    const job=compactRun()!;
    group[1].toolCallId='other';
    job.buffer=verifiedSummary;
    await w.flow.finishCompact({});
    assert.equal(job.result.status,'expired');
    assert.equal(w.session.summary,undefined);
    assert.equal(w.session.messages[2],group[1]);
});

test('正在运行、审批中、未配对、当前中断及结果未知的写入仍禁止轮内压缩',()=>{
    for(const kind of ['running','pending','unmatched','latest','write_file','run_command','mismatch']){
        const {session,request,calls}=twoGroupTurn(18000,9000,32000);
        const name=kind==='write_file'||kind==='run_command'?kind:'read_file';
        const row=session.messages[kind==='latest'?4:2];
        session.messages[1].toolCalls[0].name=name;
        Object.assign(row,{name,status:'error',interrupted:true});
        if(kind==='running') row.status='running';
        if(kind==='pending') row.approval={state:'pending'};
        if(kind==='unmatched') row.toolCallId='missing';
        if(kind==='mismatch') row.name='write_file';
        assert.equal(prepareRoundCompact(request),false,kind);
        assert.equal(calls.sent.length,0);
    }
});

test('大段归档按剩余空间选中间输出档，过短时放大重试，配置上限不足则不付费',async()=>{
    const {session,flow,request,calls}=twoGroupTurn(110000,100000,262144,47000);
    assert.ok(prepareRoundCompact(request));
    const job=compactRun()!;
    assert.equal(job.planned.plan.archivedTokens,110005);
    assert.equal(calls.sent[0].cfg.maxTokens,4096);
    assert.match(calls.sent[0].messages[1].content,/至少需要 1000 tokens/);
    job.buffer=verifiedSummary;
    await flow.finishCompact({id:job.id,finishReason:'stop',naturalEnd:true});
    assert.ok(calls.sent[1].cfg.maxTokens>4096);
    job.buffer=verifiedSummary+'证据'.repeat(1000);
    await flow.finishCompact({id:job.id,finishReason:'stop',naturalEnd:true});
    assert.ok(session.summary?.text);
    const capped=twoGroupTurn(110000,100000,262144,47000);
    capped.deps.requestCfg.forProfile=()=>({maxTokens:512});
    assert.ok(prepareRoundCompact(capped.request));
    assert.equal(capped.calls.sent.length,0);
    assert.equal(compactRun(),null);
});

test('自动压缩保留普通收益要求，本地已经超窗时能恢复发送即可，仍超窗或无收益不发送',async()=>{
    for(const [before,after,manual,ok] of [
        [530009,509568,false,true],[520000,509568,false,false],[520000,509568,true,true],
        [530009,524289,false,false],[520000,520000,true,false],
    ] as const){
        const w=twoGroupTurn(21000,17000,524288);
        if(manual) w.session.pendingCompact={trigger:'manual'};
        assert.ok(prepareRoundCompact({...w.request,before,measure:()=>after}));
        assert.equal(w.calls.sent.length,Number(ok),String([before,after,manual]));
        if(compactRun()) w.flow.cancelOneShot();
        await tick();
    }
});

test('手动或发送超窗时允许压缩小于默认保留预算的完整历史，普通自动预检不发起',async()=>{
    for(const options of [{auto:true},{auto:false},{auto:true,overBudget:true,pendingTokens:126000}]){
        resetModuleState();
        const w=makeFlow(makeSession('small',4));
        w.session.messages[1].content='x'.repeat(8000);
        w.session.messages[3].content='x'.repeat(1600);
        w.deps.requestCfg.measure=s=>s.summary?1200:2402;
        assert.ok(w.flow.startCompact(options));
        await tick();
        assert.equal(w.calls.sent.length,Number(!options.auto || !!options.overBudget));
        if(compactRun()){
            assert.equal(compactRun()!.planned.plan.cutoff,2);
            w.flow.cancelOneShot();
        }
    }
});

test('发送超限仅预留待发内容的空间，压后仍放不下不调用模型',async()=>{
    for(const [estimated,ok] of [[60000,true],[97000,false]] as const){
        resetModuleState();
        const w=makeFlow(makeSession());
        w.deps.requestCfg.measure=s=>s.summary?estimated:96000;
        assert.ok(w.flow.startCompact({auto:true,overBudget:true,pendingTokens:33000}));
        await tick();
        assert.equal(w.calls.sent.length,Number(ok));
        if(ok){
            const job=compactRun()!;
            assert.equal(job.trigger.estimate,129000);
            assert.equal(job.projection.after,93000);
            w.flow.cancelOneShot();
        }
    }
});

function mediaTurn() {
    const goal = {role: 'user', content: '按图核对', images: [{mime: 'image/png', data: 'aW1hZ2U=', file: 'images/a.png'}]};
    const steer = {role: 'user', steer: true, content: '再看视频', videos: [{mime: 'video/mp4', data: 'dmlkZW8='}]};
    const assistant = {role: 'assistant', status: 'streaming'};
    const groups = Array.from({length: 12}, (_, i) => [
        {role: 'assistant', toolCalls: [{id: 't' + i, name: 'read_file', arguments: '{}'}]},
        {role: 'tool', toolCallId: 't' + i, name: 'read_file', content: '记录'.repeat(4500), status: 'done'},
    ]);
    const session: any = {id: 'media', messages: [goal, ...groups[0], steer, ...groups.slice(1).flat(), assistant]};
    const stream: any = {assistant, roundNo: 413};
    const w = makeFlow(session);
    w.deps.streams.get = () => stream;
    const noop = () => {};
    const builder = createAIContextEstimate({contextWindowOf: () => 128000, getSettings: () => ({}),
        setAnchor: noop, setSavedTokens: noop, setShrinkPressure: noop, setShrinkRatio: noop});
    const wire = view => builder.buildApiMessages(view, view.messages.indexOf(assistant), 'system');
    const resumed: boolean[] = [];
    const request = {session, stream, config: {autoCompact: true}, window: 128000, force: false,
        before: estimateApiMessagesTokens(wire(session)), measured: 108800, owns: () => true,
        start: w.flow.startCompact, measure: view => estimateApiMessagesTokens(wire(view)), resume: ok => resumed.push(ok)};
    return {...w, goal, steer, stream, request, wire, resumed};
}

test('带图长工具轮跨过用户消息和视频插话，预演和续发均保留原附件，摘要只接收文本', async () => {
    resetModuleState();
    const {flow, calls, session, stream, request, goal, steer, wire, resumed} = mediaTurn();
    assert.ok(prepareRoundCompact(request));
    const job = compactRun();
    assert.ok(job, '含图的用户消息不能封死所有工具组切点');
    assert.equal(calls.sent.length, 1);
    assert.doesNotMatch(JSON.stringify(calls.sent[0].messages), /aW1hZ2U=|dmlkZW8=/);
    assert.equal(stream.compactPinned, undefined, '提交前不得改变请求');
    job.buffer = verifiedSummary;
    await flow.finishCompact({});
    await tick();
    assert.deepEqual(resumed, [true]);
    assert.deepEqual(stream.compactPinned, [goal, steer]);
    const packet = wire(projectCompactHistory(session, stream));
    assert.equal(job.result.after, estimateApiMessagesTokens(packet));
    assert.deepEqual(packet.flatMap(m => m.images || []), [{mime: 'image/png', data: goal.images[0].data}]);
    assert.deepEqual(packet.flatMap(m => m.videos || []), steer.videos);
    assert.equal(packet.at(-1).toolCallId, 't11');
    assert.ok(hasCompleteToolPairs(packet));
});

test('带图工具轮仍受首发保护和整包预算限制，附件在摘要期间变化则取消发布', async () => {
    resetModuleState();
    const {flow, calls, session, stream, request, goal, resumed} = mediaTurn();
    const original = session.messages;
    stream.roundNo = 1;
    assert.ok(prepareRoundCompact(request));
    await Promise.resolve();
    stream.roundNo++;
    let previews = 0;
    assert.ok(prepareRoundCompact({...request, force: true, measure: view => {
        previews++;
        return view.messages[0] === goal ? request.window + 1 : 10000;
    }}));
    await Promise.resolve();
    assert.ok(previews > 0);
    assert.equal(calls.sent.length, 0);
    assert.ok(prepareRoundCompact(request));
    assert.equal(calls.sent.length, 1);
    goal.images[0].data = 'Y2hhbmc=';
    compactRun()!.buffer = verifiedSummary;
    await flow.finishCompact({});
    assert.deepEqual(resumed, [false, false, false]);
    assert.equal(stream.compactPinned, undefined);
    assert.equal(session.messages, original);
    assert.equal(session.summary, undefined);
});

test('缺失附件时自动预检不反复写消息或日志，主动压缩仍提示，附件就绪后立即重试', async t => {
    resetModuleState();
    t.mock.timers.enable({apis: ['Date'], now: 2000000});
    const {flow, calls, session, stream, request, goal, resumed} = mediaTurn();
    const data = goal.images[0].data;
    goal.images[0].data = '';
    const original = session.messages.slice();
    const logs: any[] = [];
    const previous = (globalThis as any).__debugConsole;
    try {
        (globalThis as any).__debugConsole = {push: (_level, args) => logs.push(args)};
        for (let i = 413; i <= 415; i++) {
            stream.roundId = 'media#25-' + i;
            assert.ok(prepareRoundCompact(request));
            await Promise.resolve();
            t.mock.timers.tick(61000);
        }
        assert.deepEqual(resumed, [false, false, false]);
        assert.deepEqual(calls.notes, []);
        assert.equal(logs.filter(args => args[1]?.sessionId === session.id).length, 1);
        session.pendingCompact = {trigger: 'manual'};
        assert.ok(prepareRoundCompact(request));
        await Promise.resolve();
        assert.match(calls.notes[0].text, /附件/);
        assert.equal(calls.notes[0].kind, 'compact-info');
        assert.equal(calls.notes[0].ttlMs, 4000);
        assert.equal(calls.sent.length, 0);
        assert.deepEqual(session.messages, original);
        assert.equal(stream.compactPinned, undefined);
        goal.images[0].data = data;
        assert.ok(prepareRoundCompact(request));
        assert.equal(calls.sent.length, 1);
    } finally {
        flow.cancelOneShot();
        if (previous === undefined) delete (globalThis as any).__debugConsole;
        else (globalThis as any).__debugConsole = previous;
    }
});

test('自动压缩无全局预告，落盘期间切会话或正文未同步都不显示完成提示', async () => {
    for (const mode of ['active', 'switch', 'stale', 'closed']) {
        resetModuleState();
        const {flow, deps, calls, session} = makeFlow(makeSession('a'));
        deps.store.ready = () => true;
        const commit = deps.store.commit;
        deps.store.commit = async (...args) => {
            await commit(...args);
            if (mode === 'switch') deps.sessions.current = () => makeSession('b');
            if (mode === 'stale') deps.notices.visible = () => false;
            if (mode === 'closed') deps.isOpen = () => false;
        };
        assert.ok(flow.startCompact({session, auto: true}));
        await tick();
        assert.deepEqual(calls.flashes, []);
        assert.deepEqual(calls.notes, []);
        const job = compactRun();
        job.buffer = verifiedSummary;
        await flow.finishCompact({});
        assert.equal(job.result.status, 'committed');
        assert.deepEqual(calls.flashes, []);
        assert.deepEqual(calls.notes, mode === 'active'
            ? [{text: '已压缩上下文。', isError: false, ttlMs: 3000, kind: 'compact-info'}] : [], mode);
    }
});

test('后台压缩超时或取消只结算原会话，不向当前会话写提示', async () => {
    for (const stage of ['timeout', 'generate']) {
        resetModuleState();
        const {flow, deps, calls} = makeFlow(makeSession('a'));
        flow.startCompact({auto: true});
        await tick();
        compactRun().stage = stage;
        deps.sessions.current = () => makeSession('b');
        deps.notices.visible = () => false;
        flow.cancelOneShot();
        assert.deepEqual(calls.released, ['a']);
        assert.deepEqual(calls.notes, []);
        assert.deepEqual(calls.flashes, []);
    }
});

const afterDispatch = () => new Promise<void>(resolve => setImmediate(resolve));

test('首包超时才开始冷却：本会话自动请求等满一分钟，其他会话和手动操作不受影响', async t => {
    resetModuleState();
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1000000});
    const {flow, calls, deps, sessions, session} = makeFlow(makeSession('a'));
    const other = makeSession('b');
    sessions.set('b', other);
    let retry: () => boolean;
    deps.notices.note = (_id,text, error, ttl, kind, action) => {
        if (kind === 'compact-timeout') {
            assert.match(text, /120 秒/);
            retry = action;
        }
    };
    deps.notices.retry = (id, focus) => {
        assert.equal(id, 'a');
        assert.equal(focus, '保留命令');
        return flow.startCompact({session, instruction: focus});
    };
    assert.equal(flow.startCompact({auto: true, instruction: '保留命令'}), true);
    await afterDispatch();
    const first = compactRun();
    t.mock.timers.tick(119999);
    assert.equal(compactRun(), first);
    t.mock.timers.tick(1);
    assert.equal(first.result.timeoutReason, 'first');
    assert.equal(calls.stopped, first.id);
    assert.equal(compactRun(), null);
    assert.equal(flow.startCompact({auto: true}), false);
    assert.equal(flow.startCompact({auto: true, force: true}), false);
    assert.equal(compactPreparationSessionId(), '');
    assert.equal(flow.startCompact({auto: true, session: other}), true);
    await afterDispatch();
    assert.equal(compactRun().sessionId, 'b');
    flow.cancelOneShot();
    deps.sessions.current = () => other;
    assert.equal(retry(), false);
    deps.sessions.current = () => session;
    assert.equal(retry(), true);
    await afterDispatch();
    const manual = compactRun();
    await flow.finishCompact({id: first.id});
    assert.equal(compactRun(), manual, '超时任务的迟到事件不能结算新任务');
    flow.cancelOneShot();
    t.mock.timers.tick(59999);
    assert.equal(flow.startCompact({auto: true}), false);
    t.mock.timers.tick(1);
    assert.equal(flow.startCompact({auto: true}), true);
    await afterDispatch();
    assert.equal(calls.sent.length, 4);
    flow.cancelOneShot();
});

test('早到首包缩短到 90 秒，后续进展可超过旧的两分钟总时限，停滞后只结算一次', async t => {
    resetModuleState();
    const clock = t.mock.timers;
    clock.enable({apis: ['Date', 'setTimeout'], now: 1000000});
    const {flow, calls} = makeFlow(makeSession());
    for (const extend of [false, true]) {
        assert.ok(flow.startCompact());
        await afterDispatch();
        const job = compactRun();
        clock.tick(1000);
        assert.ok(job.watchdog.progress());
        if (extend) {
            clock.tick(80000);
            assert.ok(job.watchdog.progress());
        }
        clock.tick(89999);
        assert.equal(compactRun(), job);
        clock.tick(1);
        assert.equal(job.result.timeoutReason, 'idle');
        assert.equal(compactRun(), null);
        assert.equal(job.watchdog.progress(), false);
    }
    clock.tick(600000);
    assert.equal(calls.released.length, 2);
});

test('质量纠偏重置首包等待，持续进展也不能越过同一任务的 10 分钟上限', async t => {
    resetModuleState();
    const clock = t.mock.timers;
    clock.enable({apis: ['Date', 'setTimeout'], now: 1000000});
    const {flow, calls} = makeFlow(makeSession());
    flow.startCompact();
    await afterDispatch();
    const job = compactRun();
    clock.tick(100000);
    job.watchdog.progress();
    await flow.finishCompact({id: job.id, finishReason: 'length'});
    assert.equal(calls.sent.length, 2);
    clock.tick(110000);
    assert.ok(job.watchdog.progress());
    for (let i = 0; i < 6; i++) {
        clock.tick(60000);
        assert.ok(job.watchdog.progress());
    }
    clock.tick(29999);
    assert.equal(compactRun(), job);
    clock.tick(1);
    assert.equal(job.result.timeoutReason, 'total');
    assert.equal(calls.stopped, job.id);
    assert.equal(calls.archives.length, 0);
});

test('手动压缩成功解除冷却，取消后不留下过期计时器', async t => {
    resetModuleState();
    const clock = t.mock.timers;
    clock.enable({apis: ['Date', 'setTimeout'], now: 1000000});
    const {flow, deps} = makeFlow(makeSession());
    flow.startCompact({auto: true});
    await afterDispatch();
    clock.tick(120000);
    assert.equal(flow.startCompact({auto: true}), false);
    deps.store.ready = () => true;
    assert.ok(flow.startCompact());
    await afterDispatch();
    const manual = compactRun();
    manual.buffer = verifiedSummary;
    await flow.finishCompact({});
    assert.equal(manual.result.status, 'committed');
    assert.ok(flow.startCompact({auto: true}));
    flow.cancelOneShot();
    await afterDispatch();
    clock.tick(600000);
    assert.equal(manual.result.status, 'committed');
});

test('提交开始后不能因定时器到期、旧错误或手动取消而重复结算', async t => {
    resetModuleState();
    const clock = t.mock.timers;
    clock.enable({apis: ['Date', 'setTimeout'], now: 1000000});
    const {flow, deps, calls} = makeFlow(makeSession());
    deps.store.ready = () => true;
    const commit = deps.store.commit;
    let accept: () => void;
    const pending = new Promise<void>(resolve => { accept = resolve; });
    deps.store.commit = async (...args) => { await pending; await commit(...args); };
    flow.startCompact();
    await afterDispatch();
    const job = compactRun();
    job.buffer = verifiedSummary;
    const finishing = flow.finishCompact({});
    assert.equal(job.committing, true);
    clock.tick(601000);
    flow.failCompact(job.id, 'AI 响应超时（30 秒无数据）');
    flow.cancelOneShot();
    assert.equal(compactRun(), job);
    accept();
    await finishing;
    assert.equal(job.result.status, 'committed');
    assert.equal(calls.released.length, 1);
});

test('后端提前报告空闲超时也进入冷却，普通失败和旧 ID 不触发冷却', async () => {
    resetModuleState();
    const {flow} = makeFlow(makeSession());
    flow.startCompact();
    await afterDispatch();
    const first = compactRun();
    flow.failCompact('stale', 'AI 响应超时（30 秒无数据）');
    assert.equal(compactRun(), first);
    flow.failCompact(first.id, '服务出错');
    assert.ok(flow.startCompact({auto: true}));
    await afterDispatch();
    const next = compactRun();
    flow.failCompact(next.id, 'AI 流式响应停滞（30 秒无有效输出）');
    assert.equal(next.result.timeoutReason, 'transport');
    assert.equal(flow.startCompact({auto: true}), false);
});

test('同输入空闲与轮内，实际摘要包和切点一致，物理结果不含焦点或草稿',async()=>{
    const snapshots = [];
    for (const active of [false,true]) {
        resetModuleState();
        const {flow,deps,session,calls} = makeFlow(makeSession());
        session.draft = {text:'私密草稿'.repeat(100000)};
        deps.store.ready = ()=>true;
        const stream = {};
        deps.streams.get = ()=>active ? stream : null;
        const boundary = active ? {stream,before:64000,valid:()=>true,accept:()=>true,verify:()=>true,done:()=>{}} : null;
        assert.ok(flow.startCompact({session,boundary,instruction:'重要约束'}));
        await tick();
        const job = compactRun();
        job.buffer = verifiedSummary;
        await flow.finishCompact({usage:{totalTokens:777}});
        assert.equal(job.result.status,'committed');
        assert.equal(job.result.auxiliaryTokens,777);
        assert.doesNotMatch(JSON.stringify(job.result),/重要约束|私密草稿/);
        assert.equal(calls.sent.length,1);
        assert.equal(calls.archives.length,1);
        assert.doesNotMatch(JSON.stringify(calls.sent[0].messages),/私密草稿/);
        snapshots.push({messages:calls.sent[0].messages,cut:calls.archives[0].cutoff});
    }
    assert.deepEqual(snapshots[0],snapshots[1]);
});

test('排空重试失败不生成，模型窗口改变或降权后旧摘要不得提交',async()=>{
    for (const mode of ['flush','window','permission']) {
        resetModuleState();
        const {flow,session,deps,calls} = makeFlow(makeSession());
        deps.store.ready = ()=>true;
        if (mode==='flush') deps.store.whenIdle = async()=>({ok:false});
        assert.ok(flow.startCompact({session}));
        await tick();
        if (mode==='flush') assert.equal(calls.sent.length,0);
        else {
            const job=compactRun();
            if(mode==='window') session.ctxLimit=32000;
            else session.scope='read';
            job.buffer=verifiedSummary;
            await flow.finishCompact({});
            assert.equal(job.result.status,'expired');
        }
        assert.equal(calls.archives.length,0);
        assert.equal(session.messages.length,8);
    }
});

test('手动、批准的 AI 和自动阈值同时满足，按用户重点发一次并记录三种来源',async()=>{
    resetModuleState();
    const {flow,deps,session,calls}=makeFlow(makeSession());
    const cfg=deps.getConfig();
    deps.getConfig=()=>({...cfg,autoCompact:true});
    const stream={};
    deps.streams.get=()=>stream;
    deps.store.ready=()=>true;
    let settlements=0;
    const boundary={stream,before:110000,after:30000,valid:()=>true,accept:()=>true,verify:()=>true,done:()=>settlements++};
    const intent={intentId:'i',version:1,trigger:'manual',causes:['manual','ai'],instruction:'保留故障 A'};
    assert.ok(flow.startCompact({session,boundary,intent,instruction:intent.instruction}));
    const job=compactRun();
    job.buffer=verifiedSummary;
    await flow.finishCompact({id:job.id});
    await flow.finishCompact({id:job.id});
    assert.equal(calls.sent.length,1);
    assert.match(calls.sent[0].messages[1].content,/保留故障 A/);
    assert.equal(calls.archives.length,1);
    assert.deepEqual(job.result.causes,['manual','ai','threshold']);
    assert.equal(settlements,1);
    assert.equal(job.result.released,80000);
});

test('外窗持有租约时不生成，取消等待不影响另一会话',async()=>{
    resetModuleState();
    const {flow,deps,session,calls}=makeFlow(makeSession());
    deps.store.ready=()=>true;
    deps.backend.AISessionLeaseAcquire=async()=>({busy:true,acquired:false});
    const intent={intentId:'pending',version:2,trigger:'manual',requestedAt:3};
    assert.ok(flow.startCompact({session,intent}));
    await tick();
    assert.equal(session.pendingCompact.intentId,intent.intentId);
    assert.equal(calls.sent.length,0);
    assert.equal(calls.archives.length,0);
    assert.equal(compactRun(),null);
});

test('摘要被 length 截断：重试放大上限并区分文案，二次仍截断才收手且原文未变',async()=>{
    resetModuleState();
    const session=makeSession('truncate');
    const h=makeFlow(session);
    // 摘要模型窗口 40K：窗口余量把预算压在 64K 封顶之下，重试才有放大空间
    h.deps.requestCfg.helperTarget=()=>({account:{id:'helper'},entry:{id:'h',contextWindow:40000}});
    h.flow.startCompact();
    await tick();
    const job=compactRun()!;
    assert.equal(h.calls.sent.length,1);
    const firstLimit=h.calls.sent[0].cfg.maxTokens;
    job.buffer='写了一半被截断的摘要';
    h.flow.finishCompact({id:job.id,finishReason:'length',naturalEnd:false});
    assert.equal(h.calls.sent.length,2,'length 截断走一次重试');
    const retry=h.calls.sent[1];
    assert.match(retry.messages[1].content,/摘要被输出上限截断/);
    assert.ok(retry.cfg.maxTokens>firstLimit,'重试要放大输出上限：'+firstLimit+' -> '+retry.cfg.maxTokens);
    assert.match(retry.messages[1].content,new RegExp('本次摘要上限约 '+retry.cfg.maxTokens+' tokens'));
    const before=JSON.stringify(session.messages);
    job.buffer='又写了一半被截断的摘要';
    h.flow.finishCompact({id:job.id,finishReason:'length',naturalEnd:false});
    assert.equal(compactRun(),null);
    assert.ok(h.calls.notes.some(f=>f.text.includes('摘要被输出上限截断')),'错误提示点明输出上限截断');
    assert.equal(JSON.stringify(session.messages),before,'原文未变更');
});
