// ai-turn-start.test.ts：一次「起轮」的编排（TE4 迁出后新家）。
//
// 锁五条不变量：
//   ① 空输入 / 会话已删 / 被取消 / 懒加载失败 / 门禁不过 —— 五种早退都不写消息；
//   ② 取消令牌每个 await 之后复查：拿完租约才发现被取消，必须还租约；
//   ③ 租约的四条早退（拿不到 / 会话被删 / 重读失败 / 忙复查）都要还锁；
//   ④ 成功路径：先落用户消息 + 占位 assistant，再注册流，最后才发第一轮请求；
//   ⑤ onStarted 在发请求之前回调（UI 清输入框与「消息已发出」的先后）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAITurnStart} from '../../../src/ai/turn/ai-turn-start.ts';
import {createAISystemContext, type AISystemContextDeps} from '../../../src/ai/core/ai-system-context.ts';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';

function makeWorld(overrides = {}) {
    // 桩调用记录：字段名跟着被测路径生长（clearedPendingEdit / pinned 由桩回调写入）→ any
    const calls: any = {released: [], persisted: 0, rounds: [], attached: [], notes: [], ui: []};
    const session = {id: 's1', messages: [], round: 0, planMode: false, workspace: 'D:/w', _stub: false, _logCreated: true, _logStat: null};
    const stream = {sessionId: 's1', assistant: null, stopped: false, leaseHeld: true, baseRound: 1, roundNo: 0};
    const deps = {
        // R5：模型解析改由模块内纯函数完成（resolveSessionModelRef / sessionContextWindow），
        // 所以配置里必须有可解析的账号与条目，否则会走 no_profile 早退。
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{id: 'pa', models: [{id: 'ma', model: 'm1', contextWindow: 100000}]}],
        }),
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => ({acquired: true, stat: {exists: true}}),
            AISessionLeaseRelease: async () => {},
        },
        // R5-3/R5-4：同域读口与兄弟域都收成端口，测试只按契约提供方法。
        lease: {busy: () => false, ownerLabel: () => 'owner', releaseNow: async (id) => { calls.released.push(id); }, releaseTurn: () => {}},
        store: {
            ready: () => true, whenIdle: async () => ({ok: true}), persist: async () => {},
            sameLogStat: () => true, reload: async () => true, reloading: () => false, ensureLoaded: async () => true,
        },
        lifecycle: {aiStart: null, markStarted: () => true, run: async () => {}},
        streams: {
            get: () => null,
            attach: (next) => { Object.assign(stream, next); calls.attached.push(stream); return stream; },
        },
        sessions: {byId: () => session, pending: () => false, turnToken: () => 'tok-1', clearUnread: () => {}},
        scope: {tools: () => [], toolsTokens: () => 0},
        build: {messages: () => [{role: 'system', content: 'SYS'}], anchor: () => null},
        messageKit: {
            newAssistant: () => ({role: 'assistant', content: '', status: 'streaming'}),
            normalizeApp: (x) => x, snapshotAttachments: () => [], foldNotices: () => {},
            modelSwitchNote: () => false, changesSnapshot: () => null,
            titleFromText: () => {}, autoTitle: () => {},
        },
        persist: {sessions: () => { calls.persisted += 1; }, logSave: () => {}},
        notices: {flash: (t) => calls.notes.push(t), note: () => {}},
        workspace: {windowPath: () => 'D:/w', multi: () => false},
        editState: {pending: () => null, clear: () => { calls.clearedPendingEdit = true; }},
        requestCfg: {
            forProfile: () => ({}), pinModel: () => { calls.pinned = true; },
            imageLimits: () => ({maxImagesPerMessage: 5, maxImageBase64: 1e9, maxTotalBase64: 1e9}),
        },
        prompt: {
            assemble: async () => ({text: 'SYS', meta: null, turnBlock: ''}),
            turnBundle: () => ({text: ''}), remember: () => {}, prefetch: async () => {},
            // 预检不再完整组装系统提示词，只用这个同步缓存正文估算 token。
            cachedText: () => 'SYS',
        },
        view: {visible: () => true},
        // R5-2：8 个渲染回调收成一个事件出口，测试只记事件序列。
        ui: {notify: (event) => calls.ui.push(event)},
        startRound: (s): any => calls.rounds.push(s),
        ...overrides,
    };
    return {turnStart: createAITurnStart(deps), deps, calls, session, stream};
}

function contextExperiment(w: ReturnType<typeof makeWorld>, overrides: Record<string, unknown> = {}) {
    return createAITurnStart({
        ...w.deps,
        prompt: {...w.deps.prompt, experiment: {
            stamp: (s: typeof w.session) => s.workspace,
            capture: (_s, _a, light) => ({text: 'WINDOW' + (light || ''), meta: {workspace: {loaded: false, files: 0}, attachments: {count: 0, chars: 0}}, sections: []}),
            assembleFrozen: async () => ({text: 'SYS', meta: null}),
            detach: () => {},
            ...overrides,
        }},
    });
}

test('写权跟随原回合流，不进入会话消息或流的可枚举快照', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    w.deps.backend.AISessionLeaseAcquire = async () => ({acquired:true, writeStamp:'test-stamp', stat:{exists:true}});
    await w.turnStart.startSessionTurnInner(w.session,'测试写权',{},'tok-1');
    assert.equal(Reflect.get(w.stream, 'writeStamp'), 'test-stamp');
    assert.equal(Object.keys(w.stream).includes('writeStamp'), false);
    assert.equal(JSON.stringify(w.session).includes('test-stamp'), false);
});

test('3A retains preflight without light and freezes the once-sampled turn before persistence', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    const phases: Array<[string, string | undefined]> = [];
    const wSnap = {text: 'FROZEN LIGHT', meta: {}, sections: []};
    Object.assign(w.deps.prompt, {turnBundle: (_s, _a, light?: string) => { phases.push(['preview', light]); return {text: 'PREVIEW'}; }});
    Object.assign(w.deps.prompt, {lightWindows: async () => 'LIGHT'});
    const start = contextExperiment(w, {
        capture: (_s, _a, light) => { phases.push(['capture', light]); return wSnap; },
        assembleFrozen: async (_s, f) => { assert.equal(f, wSnap); return {text: 'SYS', meta: f.meta}; },
    });
    const r = await start.startSessionTurnInner(w.session, '正文', {}, 'tok-1');
    assert.equal(r.ok, true);
    assert.deepEqual(phases, [['preview', undefined], ['capture', 'LIGHT']]);
    assert.equal(Reflect.get(w.session.messages[0], 'content'), 'FROZEN LIGHT\n\n正文');
    assert.equal(w.calls.rounds.length, 1);
});

test('3A post-persist authorization change ends without sending or remembering an obsolete draft', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    let notify = () => {};
    const entered = new Promise<void>(r => { notify = r; });
    let resume = () => {};
    const pending = new Promise<void>(r => { resume = r; });
    let remembered = 0;
    w.deps.prompt.remember = () => { remembered++; };
    w.deps.lease.releaseTurn = (id?: string) => { w.calls.released.push(id); };
    const start = contextExperiment(w, {assembleFrozen: async () => {
        notify(); await pending; return {text: 'SHOULD-NOT-SEND'};
    }});
    const task = start.startSessionTurnInner(w.session, '正文', {}, 'tok-1');
    await Promise.race([entered, task.then(() => { throw new Error('frozen stable stage was not called'); })]);
    w.session.workspace = 'D:/changed';
    resume();
    const r = await task;
    assert.ok('ended' in r && r.ended);
    assert.equal(w.calls.rounds.length, 0);
    assert.equal(remembered, 0);
    assert.equal(Reflect.get(w.session.messages[0], 'role'), 'user');
    assert.equal(Reflect.get(w.session.messages[1], 'status'), 'stopped');
    assert.equal(Reflect.get(w.session, 'turnInFlight'), false);
    assert.deepEqual(w.calls.released, ['s1']);
});

test('3A superseded in-flight assembly does not close the successor stream or release its lease', async () => {
    const w = makeWorld();
    const next = {sessionId: w.session.id, leaseHeld: true, stopped: false,
        assistant: {role: 'assistant', content: '', status: 'streaming'}};
    let current: Omit<typeof w.stream, 'assistant'> & {assistant: null | {role: string; content: string; status: string}} = w.stream;
    w.deps.streams.get = () => current;
    w.deps.lease.releaseTurn = (id?: string) => { w.calls.released.push(id); };
    let detached = 0;
    let remembered = 0;
    w.deps.prompt.remember = () => { remembered++; };
    const start = contextExperiment(w, {
        detach: () => { detached++; },
        assembleFrozen: async (_session: unknown, _snapshot: unknown, isCurrent: () => boolean) => {
            assert.equal(isCurrent(), true);
            await Promise.resolve();
            current = {...w.stream, ...next};
            assert.equal(isCurrent(), false);
            return {text: 'SHOULD-NOT-SEND', meta: null};
        },
    });
    const r = await start.startSessionTurnInner(w.session, '保留这条正文', {}, 'tok-1');
    assert.ok('ended' in r && r.ended);
    assert.deepEqual(w.calls.rounds, []);
    assert.deepEqual(w.calls.released, []);
    assert.equal(detached, 0);
    assert.equal(remembered, 0);
    assert.equal(Reflect.get(w.session.messages[1], 'status'), 'stopped');
    assert.equal(current.assistant?.status, 'streaming');
    assert.equal(current.leaseHeld, true);
    assert.equal(Reflect.get(w.session, 'turnInFlight'), true);
});

test('3A fixed-clock legacy and frozen API message bytes match across foreground, background, cross-session, sandbox and discussion lanes', async t => {
    t.mock.method(Date, 'now', () => 300_000);
    const lanes = ['foreground', 'background', 'cross-session', 'sandbox', 'discussion'];
    for (const lane of lanes) {
        const output: string[] = [];
        const lightReadCounts: number[] = [];
        for (const experimental of [false, true]) {
            const w = makeWorld();
            Object.assign(w.session, {messages: [{role: 'assistant', content: 'Earlier', ts: 120_000}],
                todo: [], noWorkspace: lane === 'sandbox',
                ...(lane === 'discussion' ? {sideOf: 'parent', sideChatMode: 'ask'} : {})});
            let lightReads = 0;
            const sys = createAISystemContext({
                settings: {aiInjectPersona: false, aiInjectAgentsMd: false, aiInjectMemory: false,
                    aiInjectSkills: false, aiInjectEnvVars: false},
                config: {outputLanguage: 'zh', preferences: []},
                effectiveSystemPrompt: () => 'STABLE-SYSTEM', currentScopeOf: () => 'read',
                getScopeRoot: () => '/fixture', scopeRootOf: () => '/fixture', aiDisplayRootLabel: p => p,
                aiDisplayPath: p => p, aiNormalizePath: p => p, toolCatalogText: () => '',
                sessionById: () => null,
                getWorkspaceContext: () => ({activeFile: {path: '/fixture/work.md', dirty: true,
                    cursor: {line: 7, column: 1}, viewport: {fromLine: 1, toLine: 10}},
                    openFiles: ['/fixture/work.md', '/another/deep.md'], openViews: [{label: '虚拟页'}]}),
                cognitionTurnBlocks: () => ({index: '<cognition_index>index-only</cognition_index>', nudge: ''}),
            } as AISystemContextDeps);
            const {buildApiMessages} = createAIContextEstimate({
                getSettings: () => ({aiContextSlim: false}), contextWindowOf: () => 100_000,
                setAnchor: () => {}, setShrinkPressure: () => {}, setShrinkRatio: () => {}, setSavedTokens: () => {},
            });
            const start = createAITurnStart({
                ...w.deps,
                streams: {...w.deps.streams, get: () => w.stream},
                prompt: {...w.deps.prompt, assemble: sys.assembleSystemContext, turnBundle: sys.turnContextBundle,
                    lightWindows: async () => { lightReads++; return '<light_windows>current</light_windows>'; },
                    experiment: experimental ? {stamp: sys.turnAuthorityStamp, capture: sys.captureTurnContext,
                        assembleFrozen: (s, f, isCurrent) => sys.assembleSystemContext(s, [], f, false, isCurrent), detach: () => {}} : undefined},
                startRound: run => {
                    const at = w.session.messages.indexOf(run.assistant);
                    output.push(JSON.stringify(buildApiMessages(w.session, at, run.baseSystemPrompt)));
                },
            });
            const r = await start.startSessionTurnInner(w.session, '原样用户正文', {
                ...(lane === 'background' ? {app: {kind: 'test'}} : {}),
                ...(lane === 'cross-session' ? {crossSession: {fromSessionId: 'a'}} : {}),
                attachments: {
                    texts: [{kind: 'selection_reference', label: '范围', path: '/fixture/work.md', start: {line: 2, col: 1}, end: {line: 3, col: 6}}],
                    images: [{id: 'fixture', mime: 'image/png', name: '合成图', data: 'AAAA', width: 1, height: 1}],
                },
            }, 'tok-1');
            assert.equal(r.ok, true, lane);
            lightReadCounts.push(lightReads);
        }
        assert.equal(output.length, 2, lane);
        assert.equal(output[0], output[1], lane);
        assert.deepEqual(lightReadCounts, lane === 'foreground' ? [1, 1] : [0, 0], lane);
    }
});

test('超窗的侧聊历史开启自动压缩时进入轮次检查，关闭时保留发送预检', async () => {
    for (const autoCompact of [true,false]) {
        const w=makeWorld();
        const config=w.deps.getConfig();
        w.deps.getConfig=()=>({...config,autoCompact});
        w.deps.streams.get=()=>w.stream;
        const parent={...w.session,id:'parent'};
        w.deps.sessions.byId=(id?:string)=>id===parent.id ? parent : w.session;
        Object.assign(w.session,{sideOf:parent.id,sideChatMode:'work',messages:[{role:'user',content:'历史',sideInherited:true}]});
        w.deps.build.messages=()=>[{role:'system',content:'x'.repeat(410000)}];
        const result=await contextExperiment(w).startSessionTurnInner(w.session,'问题',{},'tok-1');
        assert.equal(result.ok,autoCompact);
        if (!autoCompact) assert.equal((result as any).reason,'over_budget');
    }
});

test('3A rejects only above 100%', async () => {
    for (const delta of [-1, 0, 1]) {
        const w = makeWorld();
        w.deps.streams.get = () => w.stream;
        w.deps.build.messages = () => [{role: 'system', content: 'x'.repeat(4 * (99_999 + delta))}];
        let captures = 0;
        const start = contextExperiment(w, {capture: () => {
            captures++;
            return {text: '', meta: {workspace: {loaded: false, files: 0}, attachments: {count: 0, chars: 0}}, sections: []};
        }});
        const r = await start.startSessionTurnInner(w.session, 'a', {}, 'tok-1');
        assert.equal(r.ok, delta <= 0);
        assert.equal(captures, delta <= 0 ? 1 : 0);
        if (delta > 0) assert.ok('reason' in r && r.reason === 'over_budget');
    }
});

test('3A stop during asynchronous prefetch preserves the pending edit and message history', async () => {
    const w = makeWorld();
    Object.assign(w.session, {messages: [{role: 'user', content: '保留原文', ts: 120_000}]});
    w.deps.editState.pending = () => ({sessionId: w.session.id, index: 0});
    let stopped = false;
    w.deps.prompt.prefetch = async () => { stopped = true; };
    const start = contextExperiment(w);
    const r = await start.startSessionTurnInner(w.session, '新草稿', {allowPendingEdit: true, isCancelled: () => stopped}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'cancelled'});
    assert.equal(w.calls.clearedPendingEdit, undefined);
    assert.equal(w.session.messages.length, 1);
    assert.equal(Reflect.get(w.session.messages[0], 'content'), '保留原文');
    assert.deepEqual(w.calls.released, ['s1']);
});

test('空输入 → empty，且不写任何消息', async () => {
    const w = makeWorld();
    const r = await w.turnStart.startSessionTurnInner(w.session, '   ', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'empty'});
    assert.equal(w.session.messages.length, 0);
});

test('会话已被删除 → session_deleted', async () => {
    const w = makeWorld();
    w.deps.sessions.byId = () => null;
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'session_deleted'});
});

test('取消令牌不匹配 → cancelled，不发请求', async () => {
    const w = makeWorld();
    w.deps.sessions.turnToken = () => 'tok-OTHER';
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'cancelled'});
    assert.equal(w.calls.rounds.length, 0);
    assert.equal(w.session.messages.length, 0);
});

test('懒加载失败 → load_failed，不写消息', async () => {
    const w = makeWorld();
    w.deps.store.ensureLoaded = async () => false;
    w.session._stub = true;
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'load_failed'});
    assert.equal(w.session.messages.length, 0);
});

test('拿完租约才发现被取消 → 还租约并返回 cancelled（不能把锁带走）', async () => {
    let token = 'tok-1';
    const w = makeWorld({
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => {
                token = 'tok-NEW'; // 拿锁期间被新一轮顶替
                return {acquired: true, stat: {exists: true}};
            },
            AISessionLeaseRelease: async () => {},
        },
    });
    w.deps.sessions.turnToken = () => token;
    const r = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'cancelled'});
    assert.deepEqual(w.calls.released, ['s1'], '被取消必须把刚拿到的租约还回去');
    assert.equal(w.session.messages.length, 0);
});

test('租约被别的窗口占用 → other_window，且不落消息', async () => {
    const w = makeWorld({
        backend: {
            AISendChat: () => Promise.resolve(),
            AISessionLeaseAcquire: async () => ({acquired: false, busy: true, owner: 'w2'}),
            AISessionLeaseRelease: async () => {},
        },
    });
    // 早退结果按 reason 拼出的联合类型；strictNullChecks:false 下判别式不收窄，
    // 想读 owner 这类只在部分分支上的字段只能放宽接收变量 → any
    const r: any = await w.turnStart.startSessionTurnInner(w.session, 'hi', {}, 'tok-1');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'other_window');
    assert.equal(r.owner, 'w2');
    assert.equal(w.session.messages.length, 0);
});

test('成功路径：先落用户消息 + 占位，再注册流，最后发首轮请求', async () => {
    const order = [];
    const w = makeWorld();
    w.deps.persist.sessions = () => { order.push('persist'); w.calls.persisted += 1; };
    w.deps.streams.attach = (next) => {
        order.push('attach');
        Object.assign(w.stream, next);
        w.calls.attached.push(w.stream);
        return w.stream;
    };
    w.deps.startRound = (s) => order.push('startRound');
    w.deps.streams.get = () => w.stream;

    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {}, 'tok-1');
    assert.equal(r.ok, true);
    // 顺序：注册流 → 落盘（用户消息 + 占位）→ 发首轮
    assert.deepEqual(order, ['attach', 'persist', 'startRound']);
    const roles = w.session.messages.map((m) => m.role);
    assert.deepEqual(roles, ['user', 'assistant'], '用户消息 + 占位 assistant');
    assert.equal(w.session.messages[0].content, '你好');
    assert.equal(w.session.round, 1, '回合号自增');
    assert.equal(w.calls.pinned, true, '非回落值要把模型 pin 到会话');
});

test('持续目标在写入消息前激活并标记本轮；取消准备不写消息不落盘', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    let activated = false;
    const r = await w.turnStart.startSessionTurnInner(w.session, '目标首轮', {app: {kind: 'continuous-goal', label: '开始'},
        prepareGoal: (s: any) => { activated = true; s.continuousGoal = {id: 'g1', title: '目标', criteria: ['完成'], status: 'active'}; s._continuousGoalRun = 'g1'; return true; },
    }, 'tok-1');
    assert.equal(r.ok, true);
    assert.equal(activated, true);
    assert.equal((w.stream as any).continuousGoalRun, 'g1');
    assert.equal((w.stream as any).continuousGoalWake, true);
    assert.equal(w.session.messages.length, 2);
    const rejected = makeWorld();
    rejected.deps.streams.get = () => rejected.stream;
    const cancelled = await rejected.turnStart.startSessionTurnInner(rejected.session, '不该发送', {prepareGoal: () => false}, 'tok-1');
    assert.equal(cancelled.ok, false);
    assert.equal(rejected.session.messages.length, 0);
    assert.equal(rejected.calls.persisted, 0);
    assert.deepEqual(rejected.calls.released, ['s1']);
});

test('轻量窗只在普通用户发送时预取一次；预算预检、后台唤醒与跨会话不带入窗口', async () => {
    for (const [opts, flags, count] of [
        [{}, {}, 1],
        [{app: {kind: 'app'}}, {}, 0],
        [{crossSession: {fromSessionId: 'elsewhere'}}, {}, 0],
        [{}, {noWorkspace: true}, 0],
    ] as const) {
        const w = makeWorld();
        Object.assign(w.session, flags);
        let reads = 0;
        w.deps.streams.get = () => w.stream;
        Object.assign(w.deps.prompt, {
            lightWindows: async session => { reads++; assert.equal(session, w.session); return '<light_windows/>'; },
            turnBundle: (_session, _a, light) => ({text: light || ''}),
        });
        const result = await w.turnStart.startSessionTurnInner(w.session, '正文', opts, 'tok-1');
        assert.equal(result.ok, true);
        assert.equal(reads, count);
        assert.equal(w.session.messages[0].content, count ? '<light_windows/>\n\n正文' : '正文');
    }
});

test('轻量窗预取失败保留主窗上下文；预取时取消则不写用户消息并归还租约', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    Object.assign(w.deps.prompt, {
        lightWindows: async () => { throw new Error('old host'); },
        turnBundle: () => ({text: 'main-context'}),
    });
    assert.equal((await w.turnStart.startSessionTurnInner(w.session, '发送', {}, 'tok-1')).ok, true);
    assert.equal(w.session.messages[0].content, 'main-context\n\n发送');
    const stopped = makeWorld();
    Object.assign(stopped.deps.prompt, {
        lightWindows: async () => { stopped.deps.sessions.turnToken = () => 'tok-other'; return 'stale'; },
    });
    const result = await stopped.turnStart.startSessionTurnInner(stopped.session, '不落盘', {}, 'tok-1');
    assert.deepEqual(result, {ok: false, reason: 'cancelled'});
    assert.equal(stopped.session.messages.length, 0);
    assert.deepEqual(stopped.calls.released, ['s1']);
});

test('后台唤醒轮把 profile/entry 与 autonomous 标记传给留痕端口', async () => {
    const seen: any[] = [];
    const w = makeWorld();
    w.deps.messageKit.modelSwitchNote = (...args: any[]) => {
        seen.push(args);
        return false;
    };
    w.deps.streams.get = () => w.stream;
    // app 注入是信箱 / 计时器 / 后台终端唤醒的统一标记（foldNotices 也认它）
    const r = await w.turnStart.startSessionTurnInner(w.session, '[计时器到点 · 继续]', {app: {kind: 'app'}}, 'tok-1');
    assert.equal(r.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], w.session, '传的是当前会话对象');
    assert.equal(seen[0][1].id, 'pa', '传本轮解析到的账号');
    assert.equal(seen[0][2].id, 'ma', '传本轮解析到的模型条目');
    assert.equal(seen[0][3], true, '标记自主唤醒，宿主据此补漏记的切换留痕');

    const manual = makeWorld();
    manual.deps.messageKit.modelSwitchNote = (...args: any[]) => { seen.push(args); return false; };
    manual.deps.streams.get = () => manual.stream;
    await manual.turnStart.startSessionTurnInner(manual.session, '你好', {}, 'tok-1');
    assert.equal(seen[1][3], false, '用户手动发送不按唤醒口径补记');
});

test('onStarted 在发请求之前回调（清输入框早于「已发出」）', async () => {
    const order = [];
    const w = makeWorld();
    w.deps.startRound = () => order.push('startRound');
    // 流已注册（否则会走「被顶替」早退，不发首轮）
    w.deps.streams.get = () => w.stream;
    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {onStarted: () => order.push('onStarted')}, 'tok-1');
    assert.equal(r.ok, true);
    assert.deepEqual(order, ['onStarted', 'startRound']);
});

// R5：视频能力判定与模型解析改成模块内纯函数（modelVideoInputEnabled /
// resolveSessionModelRef）。这条锁住「协议 + 模态位」的单一判定仍生效——
// 放错一处就会出现「用户附件放行、read_video 拦截」的双口径。
test('R5：条目声明不支持视频 → video_protocol，且不写消息', async () => {
    const w = makeWorld({
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{
                id: 'pa', provider: 'openai',
                models: [{id: 'ma', model: 'm1', contextWindow: 100000, modalities: {video: false}}],
            }],
        }),
    });
    const r = await w.turnStart.startSessionTurnInner(
        w.session, '看看这个', {attachments: {videos: [{data: 'AAAA', mime: 'video/mp4'}]}}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'video_protocol'});
    assert.equal(w.session.messages.length, 0);
});

test('R5：非 openai 账号即使条目允许也不发视频（传输层会拒）', async () => {
    const w = makeWorld({
        getConfig: () => ({
            retryMax: 3, activeProfileId: 'pa', activeModelId: 'ma',
            profiles: [{id: 'pa', provider: 'anthropic', models: [{id: 'ma', model: 'm1', contextWindow: 100000}]}],
        }),
    });
    const r = await w.turnStart.startSessionTurnInner(
        w.session, '看看这个', {attachments: {videos: [{data: 'AAAA', mime: 'video/mp4'}]}}, 'tok-1');
    assert.deepEqual(r, {ok: false, reason: 'video_protocol'});
});


// R5-2：UI 影响收成事件出口。起轮有两条渲染分支（preserveScroll 与否），
// 这两条以前各调一次不同的渲染函数，现在体现为两个事件——语义必须保持原样：
// 后台唤醒不抢滚动位置（keepScroll=true），用户自己发消息则先贴底再重建。
test('R5-2：preserveScroll 走 keepScroll 渲染；默认路径先贴底再重建', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    w.deps.startRound = () => {};
    await w.turnStart.startSessionTurnInner(w.session, '后台唤醒', {preserveScroll: true}, 'tok-1');
    const keep = w.calls.ui.filter((e) => e.type === 'messages-dirty');
    assert.ok(keep.length > 0 && keep.every((e) => e.keepScroll === true), '后台唤醒不得抢滚动位置');
    assert.equal(w.calls.ui.some((e) => e.type === 'stick-bottom'), false, '后台唤醒不贴底');

    const w2 = makeWorld();
    w2.deps.streams.get = () => w2.stream;
    w2.deps.startRound = () => {};
    await w2.turnStart.startSessionTurnInner(w2.session, '手动发送', {}, 'tok-1');
    assert.ok(w2.calls.ui.some((e) => e.type === 'stick-bottom'), '手动发送要先贴底');
    assert.ok(w2.calls.ui.some((e) => e.type === 'messages-dirty' && !e.keepScroll), '随后重建消息区');
    assert.ok(w2.calls.ui.some((e) => e.type === 'session-list-dirty'), '会话列表立刻出现生成中标记');
});

// R5-3：租约忙判定必须真的拦住（含「压缩准备中」这种伪忙），且不写任何消息。
test('R5-3：会话忙 → busy，且不写消息', async () => {
    const w = makeWorld();
    w.deps.lease.busy = () => true;
    const r = await w.turnStart.startSessionTurnInner(w.session, '你好', {}, 'tok-1');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'busy');
    assert.equal(w.session.messages.length, 0, '被门禁拦下时不能落消息');
});

// 跨会话来源标记（ai_new_session 从别的会话发来的消息）：只挂字段，不改发送语义。
test('crossSession：随用户消息落盘（渲染层据此画来源标签）', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    w.deps.startRound = () => {};
    const r = await w.turnStart.startSessionTurnInner(w.session, '继续', {
        crossSession: {fromSessionId: 'src-1', fromSessionTitle: '源会话'},
    }, 'tok-1');
    assert.equal(r.ok, true);
    assert.deepEqual(w.session.messages[0].crossSession, {fromSessionId: 'src-1', fromSessionTitle: '源会话'});
});

test('crossSession：普通发送不带该字段；非法值（缺 fromSessionId）不落', async () => {
    const plain = makeWorld();
    plain.deps.streams.get = () => plain.stream;
    plain.deps.startRound = () => {};
    await plain.turnStart.startSessionTurnInner(plain.session, '你好', {}, 'tok-1');
    assert.equal('crossSession' in plain.session.messages[0], false);

    const bad = makeWorld();
    bad.deps.streams.get = () => bad.stream;
    bad.deps.startRound = () => {};
    await bad.turnStart.startSessionTurnInner(bad.session, '你好', {crossSession: {fromSessionTitle: '无 id'}}, 'tok-1');
    assert.equal('crossSession' in bad.session.messages[0], false, '没有来源 id 的标记不落盘');
});

// 原地编辑 / 重发会整条重建用户消息：来源标记跟着被替换的那条走（改字不改变「从哪来的」）。
test('crossSession：原地编辑重发时从被替换的消息继承', async () => {
    const w = makeWorld();
    w.deps.streams.get = () => w.stream;
    w.deps.startRound = () => {};
    w.session.messages = [
        {role: 'user', content: '旧内容', crossSession: {fromSessionId: 'src-1', fromSessionTitle: '源会话'}},
        {role: 'assistant', content: '旧回复'},
    ];
    const r = await w.turnStart.startSessionTurnInner(w.session, '改过的内容', {truncateAt: 0}, 'tok-1');
    assert.equal(r.ok, true);
    const first = w.session.messages[0];
    assert.equal(first.content, '改过的内容');
    assert.deepEqual(first.crossSession, {fromSessionId: 'src-1', fromSessionTitle: '源会话'}, '来源不变');
});

test('无工作区起轮：默认与冻结组装都不预取工作区认知，普通会话仍预取', async () => {
    for (const frozen of [false, true]) {
        for (const sandbox of [false, true]) {
            const w = makeWorld();
            if (sandbox) Object.assign(w.session, {noWorkspace: true, workspace: ''});
            w.deps.streams.get = () => w.stream;
            let calls = 0;
            w.deps.prompt.prefetch = async () => { calls++; };
            const drive = frozen ? contextExperiment(w) : w.turnStart;
            const result = await drive.startSessionTurnInner(w.session, '正常起轮夹具', {}, 'tok-1');
            assert.equal(result.ok, true, '不能用提前失败来冒充未预取');
            assert.equal(calls, sandbox ? 0 : 1, '只允许普通工作区会话预取');
        }
    }
});

import {storeCompactPause, readCompactPause} from '../../../src/ai/chat/ai-compact-pause.ts';

test('暂停恢复拿锁后复核版本、回合和权限，不覆盖外窗写入', async () => {
    for (const state of ['disk','round','scope','ok']) {
        const w = makeWorld();
        const s: any = w.session;
        s._logStat = {exists:true};
        w.deps.streams.get = () => w.stream;
        const proof = storeCompactPause(s,[{role:'user',content:'保留原话'}]);
        w.deps.store.sameLogStat = () => state !== 'disk';
        w.deps.store.reload = async () => assert.fail('不允许覆盖外窗日志');
        w.deps.backend.AISessionLeaseAcquire = async () => {
            if (state === 'scope') s.scope = 'full';
            if (state === 'round') s.round++;
            return {acquired:true,stat:{exists:true}};
        };
        const result = await w.turnStart.startSessionTurnInner(s,'继续',{compactProof:proof},'tok-1');
        assert.equal(result.ok,state === 'ok');
        if (result.ok) {
            assert.equal(readCompactPause(s),null);
            assert.equal(w.calls.rounds[0].compactPinned[0].content,'保留原话');
            assert.equal(s.messages.filter(m => m.content === '保留原话').length,0);
        } else {
            assert.deepEqual(w.calls.released,['s1']);
            assert.equal(s.messages.length,0);
            assert.equal(w.calls.rounds.length,0);
        }
    }
});
