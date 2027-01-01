// ai-session-navigation.test.ts —— 前台会话切换的行为测试。
//
// 从 ai-panel.ts 搬出（108 行，33 个宿主符号）。这段是六个切换入口的共同收口，
// 三件事错了都会在真机上表现为「切换不对劲」，而且都不报错：
// ① 切换世代：await 期间又点了别的会话，旧的那次必须整体作废；
// ② 草稿：同 id 重复切换不许动输入区；跨会话必须存旧载新；
// ③ 支线重定向：支线不在面板里显示，要转成「切母会话 + 开标签页」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAISessionNavigation} from '../../../src/ai/session/ai-session-navigation.ts';

test('长日志列表与工具桥都用完整会话，已补水的只读一次', async () => {
    const b = makeSession('b', {_stub:true,_msgCount:121});
    const env = makeEnv({sessions:[makeSession('a'),b]});
    let hydrates = 0;
    env.deps.hydrate = async (session) => { hydrates++; session._stub = false; return true; };
    assert.equal((await env.nav.switchTo('b','list-click')).outcome,'local');
    assert.equal(b._stub,false);
    assert.equal(hydrates,1);
    assert.equal((await env.nav.switchTo('b','bridge')).outcome,'local');
    assert.equal(hydrates,1);
    assert.equal(b._stub,false);
});

test('低条数大文件与小会话都完整载入', async () => {
    const b = makeSession('b',{_stub:true,_msgCount:2,_historyBytes:5*1024*1024});
    const small=makeSession('c',{_stub:true,_msgCount:2,_historyBytes:1024});
    const env=makeEnv({sessions:[makeSession('a'),b,small]});
    let hydrates=0;
    env.deps.hydrate=async s=>{ hydrates++;s._stub=false;return true; };
    assert.equal((await env.nav.switchTo('b','list-click')).outcome,'local');
    assert.equal(hydrates,1);
    assert.equal(b._stub,false);
    assert.equal((await env.nav.switchTo('c','list-click')).outcome,'local');
    assert.equal(hydrates,2);
    assert.equal(small._stub,false);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return {promise, resolve, reject};
}

// extra 是 duck-typed 补丁袋（_stub / sideOf / _loadError / updatedAt 等运行期字段），
// 桩对象会被就地改名与替换，形状对不上完整会话类型，故 extra 与返回值都按 any。
function makeSession(id, extra: any = {}): any {
    return Object.assign({id, title: '会话 ' + id, messages: [], createdAt: 1000}, extra);
}

// options 是 duck-typed 开关袋（sessions / chipsPopKind / currentId / staleAfterAwait / panelView …）
function makeEnv(options: any = {}) {
    const calls = [];
    const sessions = options.sessions || [makeSession('a'), makeSession('b')];
    const state = {
        pendingSwitchId: '',
        pendingEdit: 'x',
        chipsPopKind: options.chipsPopKind || '',
        // 活动选择跟着 setActive 走，才能验证「迟到的旧意图没改选择」
        currentId: options.currentId === undefined ? 'a' : options.currentId,
    };
    let seqCounter = 0;
    // 端口收口：deps 从 39 个平铺键变成 18 个（会话状态 / UI 刷新 / 草稿各成端口）
    // deps 是十八个端口的完整宿主形状；本文件会就地覆写其中几个端口（hydrate / syncTo 等
    // 按各用例改签名），故整体按 any 承接。
    const deps: any = {
        seq: {
            next: () => {
                calls.push('seq');
                seqCounter += 1;
                return seqCounter;
            },
            isCurrent: (seq) => (options.staleAfterAwait ? false : seq === seqCounter),
        },
        sessions: {
            list: () => sessions,
            byId: (id) => sessions.find((s) => s.id === id) || null,
            current: () => sessions.find((s) => s.id === state.currentId) || null,
        },
        hydrate: async (session) => {
            calls.push('hydrate:' + session.id);
            if (options.hydrateOk !== false) session._stub = false;
            return options.hydrateOk !== false;
        },
        workspace: {
            syncTo: async () => {
                calls.push('syncWs');
                return options.sync || 'current';
            },
            adopt: () => {
                calls.push('adopt');
                return true;
            },
        },
        drafts: {
            save: (id) => calls.push('saveDraft:' + id),
            load: (id) => calls.push('loadDraft:' + id),
            discardVirgin: (session) => calls.push('discardVirgin:' + session.id),
        },
        session: {
            setActive: (id, reason) => { state.currentId = id; calls.push('active:' + id + ':' + reason); },
            syncWatch: (id) => calls.push('watch:' + id),
            syncModel: (session) => calls.push('syncModel:' + session.id),
            clearUnread: (session) => calls.push('clearUnread:' + session.id),
            touch: (id) => calls.push('touch:' + id),
            scheduleEvict: () => calls.push('evict'),
        },
        ui: {
            renderList: () => calls.push('renderList'),
            syncActiveUi: () => calls.push('syncUI'),
            refreshUi: () => calls.push('refreshUI'),
            hideChipsPop: () => calls.push('hideChips'),
            viewOf: () => options.panelView || 'session',
            setPanelView: (view) => calls.push('panelView:' + view),
            inlineEditOf: () => (options.inlineEditId ? {sessionId: options.inlineEditId} : null),
            setInlineEdit: (edit) => calls.push('setInlineEdit:' + (edit ? 'x' : 'null')),
        },
        sideChat: options.noSideChatOutlet ? {} : {
            openTab: (info) => calls.push('sideTab:' + info.sessionId + '<' + info.ownerTitle),
        },
        pendingSwitch: {
            get: () => state.pendingSwitchId,
            set: (id) => { state.pendingSwitchId = id; calls.push('pendingSwitch:' + id); },
        },
        pendingEdit: {set: (edit) => { state.pendingEdit = edit; calls.push('pendingEdit:' + (edit ? 'x' : 'null')); }},
        chipsPop: {kind: () => state.chipsPopKind},
        persistSessions: () => calls.push('persist'),
        saveConfig: () => calls.push('saveConfig'),
        logActivity: (...args) => calls.push('log:' + args[0] + ':' + args[1]),
        flash: (message, isError) => calls.push('flash:' + message + (isError ? '!' : '')),
        sessionBackingWorkspace: (session) => calls.push('backing:' + session.id),
        flushMessageQueue: (id) => calls.push('flushQueue:' + id),
        flushAgentNotices: (id) => calls.push('flushNotices:' + id),
    };
    const invalidate = () => { deps.seq.next(); state.pendingSwitchId = ''; };
    return {calls, deps, state, sessions, nav: createAISessionNavigation(deps), invalidate};
}

test('会话列表打开大会话：先完整回放才选中，已加载后不重复读正文', async () => {
    const full = Array.from({length: 142}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: 'msg-' + i}));
    const b = makeSession('b', {_stub: true, _historyBytes: 5 * 1024 * 1024, _msgCount: full.length});
    const {nav, calls, state, deps} = makeEnv({sessions: [makeSession('a'), b], currentId: 'a'});
    const gate = deferred();
    deps.hydrate = async (target) => {
        calls.push('read:' + target.id);
        await gate.promise;
        target.messages = full;
        target._stub = false;
        return true;
    };
    const pending = nav.switchTo('b', 'list-click');
    assert.equal(state.currentId, 'a', '不能把未载入的大会话当作可对话对象');
    gate.resolve();
    await pending;
    assert.equal(state.currentId, 'b');
    assert.equal(b.messages.length, 142);
    assert.equal(b.messages[0].content, 'msg-0');
    assert.equal(b.messages.at(-1).content, 'msg-141');
    await nav.switchTo('b', 'list-click');
    assert.equal(calls.filter((call) => call === 'read:b').length, 1);
});

test('大会话完整载入晚于下一次列表选择时，不把面板和草稿切回旧会话', async () => {
    const b = makeSession('b', {_stub: true, _msgCount: 160});
    const {nav, state, deps, calls} = makeEnv({sessions: [makeSession('a'), b, makeSession('c')], currentId: 'a'});
    const gate = deferred();
    deps.hydrate = async (target) => {
        await gate.promise;
        target._stub = false;
        return true;
    };
    const first = nav.switchTo('b', 'list-click');
    await nav.switchTo('c', 'list-click');
    gate.resolve();
    assert.equal((await first).outcome, 'stale');
    assert.equal(state.currentId, 'c');
    assert.ok(!calls.includes('loadDraft:b'));
});

test('列表 A → 补水中的 B → 点回仍在显示的 A：取消 B，不重画 A，不碰输入区', async () => {
    const a = makeSession('a');
    const b = makeSession('b', {_stub: true});
    const {nav, state, deps, calls} = makeEnv({sessions: [a, b], currentId: 'a'});
    const gate = deferred();
    deps.hydrate = async () => { await gate.promise; b._stub = false; return true; };
    const pending = nav.switchTo('b', 'list-click');
    const before = calls.length;
    assert.deepEqual(await nav.switchTo('a', 'list-click'), {outcome: 'local', id: 'a', session: a});
    gate.resolve();
    assert.equal((await pending).outcome, 'stale');
    assert.equal(state.currentId, 'a');
    assert.deepEqual(calls.slice(before), ['seq']);
});

test('目标会话不存在：一个副作用都不发生', async () => {
    const {nav, calls} = makeEnv();
    await nav.switchTo('missing');
    assert.deepEqual(calls, ['seq'], '只取过一次世代号，没有其它副作用');
});

test('跨会话切换：存旧草稿 → 切模型/活动 → 载新草稿 → 刷列表，顺序固定', async () => {
    const {nav, calls} = makeEnv({currentId: 'a'});
    await nav.switchTo('b', 'user');
    const at = (name) => calls.findIndex((c) => c === name || c.startsWith(name));
    assert.ok(calls.includes('saveDraft:a'), '切走要存旧会话草稿');
    assert.ok(calls.includes('loadDraft:b'), '切到要载新会话草稿');
    assert.ok(calls.includes('discardVirgin:a'), '空会话切走即删');
    assert.ok(at('saveDraft:a') < at('active:b:switch-session'));
    assert.ok(at('active:b:switch-session') < at('syncModel:b'));
    assert.ok(at('syncModel:b') < at('loadDraft:b'), '模型同步要在载草稿之前');
    assert.ok(at('renderList') < at('syncUI'));
    assert.ok(calls.includes('clearUnread:b'));
    assert.ok(!calls.includes('persist'), '工作区没变更（current）时不落盘');
});

test('同 id 重复切换：输入区保持现场（不存草稿、不用草稿覆盖）', async () => {
    const {nav, calls} = makeEnv({currentId: 'b'});
    await nav.switchTo('b');
    assert.ok(!calls.some((c) => c.startsWith('saveDraft')));
    assert.ok(!calls.some((c) => c.startsWith('loadDraft')));
    assert.ok(!calls.some((c) => c.startsWith('discardVirgin')));
    assert.ok(calls.includes('active:b:switch-session'), '仍要落活动会话');
});

test('切会话退出原地编辑并回到会话视图', async () => {
    const {nav, calls} = makeEnv({currentId: 'a', inlineEditId: 'a', panelView: 'group'});
    await nav.switchTo('b');
    assert.ok(calls.includes('setInlineEdit:null'));
    assert.ok(calls.some((c) => c.startsWith('flash:已退出消息编辑')));
    assert.ok(calls.includes('panelView:session'));
});

test('懒加载会话：先补正文，补完再走整条切换流程', async () => {
    const sessions = [makeSession('a'), makeSession('b', {_stub: true})];
    const {nav, calls} = makeEnv({sessions, currentId: 'a'});
    await nav.switchTo('b');
    await tick();
    assert.ok(calls.indexOf('hydrate:b') < calls.indexOf('syncWs'));
    assert.ok(calls.includes('active:b:switch-session'), '补水成功后要真正切过去');
    assert.ok(calls.includes('pendingSwitch:') && calls.includes('pendingSwitch:b'), '期间要记下用户点的是谁');
});

test('补水期间点了别的会话：B 迟到不改选择、不覆盖 C 的草稿（以最后那次为准）', async () => {
    const gate = deferred();
    const sessions = [makeSession('a'), makeSession('b', {_stub: true}), makeSession('c')];
    const {nav, deps, calls, state} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => { await gate.promise; session._stub = false; return true; };
    const first = nav.switchTo('b');
    await tick(); // 让 B 先进入补水等待
    const second = nav.switchTo('c');
    await second;
    assert.equal(state.currentId, 'c', 'C 已落地');
    gate.resolve();
    const late = await first;
    assert.equal(late.outcome, 'stale', 'B 的结果是过期，不是本地完成');
    assert.equal(state.currentId, 'c', 'B 迟到不许改选择');
    assert.ok(!calls.includes('active:b:switch-session'), '迟到的补水结果不许把界面切回去');
    assert.ok(!calls.includes('loadDraft:b'), 'B 迟到不许覆盖草稿');
});

test('补水失败：报正文读取失败并停在这里', async () => {
    const sessions = [makeSession('a'), makeSession('b', {_stub: true, _loadError: '日志损坏'})];
    const {nav, calls} = makeEnv({sessions, currentId: 'a', hydrateOk: false});
    await nav.switchTo('b');
    await tick();
    assert.ok(calls.some((c) => c.startsWith('flash:会话正文读取失败：日志损坏') && c.endsWith('!')));
    assert.ok(!calls.includes('active:b:switch-session'));
});

test('世代作废：await 期间切走，按新工作区重新对齐后退出', async () => {
    const {nav, calls} = makeEnv({currentId: 'a', staleAfterAwait: true});
    await nav.switchTo('b');
    assert.ok(calls.includes('adopt'), '作废时按新工作区再对齐一次');
    assert.ok(calls.includes('refreshUI'));
    assert.ok(!calls.includes('active:b:switch-session'), '作废的切换不许改活动会话');
});

test('软切换（目标会话在别的窗口）：本窗口保持原状态', async () => {
    const {nav, calls} = makeEnv({currentId: 'a', sync: 'window'});
    await nav.switchTo('b');
    assert.ok(!calls.includes('active:b:switch-session'));
    assert.ok(!calls.some((c) => c.startsWith('saveDraft')));
});

test('支线会话：重定向为「开标签页 + 切母会话」，不在面板里显示支线', async () => {
    const sessions = [makeSession('a'), makeSession('owner'), makeSession('side', {sideOf: 'owner'})];
    const {nav, calls} = makeEnv({sessions, currentId: 'a'});
    await nav.switchTo('side');
    assert.ok(calls.some((c) => c.startsWith('sideTab:side<')), '要开/激活支线标签页');
    assert.ok(calls.includes('active:owner:switch-session'), '面板切到母会话');
});

test('支线母会话已删除：清 sideOf 按普通会话继续', async () => {
    const sessions = [makeSession('a'), makeSession('side', {sideOf: 'gone'})];
    const {nav, calls} = makeEnv({sessions, currentId: 'a'});
    await nav.switchTo('side');
    assert.equal(sessions[1].sideOf, '');
    assert.ok(calls.includes('persist'));
    assert.ok(calls.includes('active:side:switch-session'));
});

test('没有标签页出口（悬浮窗）：不重定向，否则用户再也看不到这条支线', async () => {
    const sessions = [makeSession('a'), makeSession('owner'), makeSession('side', {sideOf: 'owner'})];
    const {nav, calls} = makeEnv({sessions, currentId: 'a', noSideChatOutlet: true});
    await nav.switchTo('side');
    assert.ok(!calls.some((c) => c.startsWith('sideTab')));
    assert.ok(calls.includes('active:side:switch-session'));
});

test('收尾：收起头部弹层、异步冲消息队列与通知、预取沙盒、记最近使用', async () => {
    const {nav, calls} = makeEnv({currentId: 'a', chipsPopKind: 'team'});
    await nav.switchTo('b');
    assert.ok(calls.includes('hideChips'));
    assert.ok(!calls.some((c) => c.startsWith('notifySwitch')), '导航不再二次发布选择变化');
    assert.ok(calls.includes('backing:b'));
    assert.ok(calls.includes('touch:b'));
    assert.ok(calls.includes('evict'));
    await tick();
    assert.ok(calls.includes('flushQueue:b'), '队列冲刷走 0ms 定时器（不阻塞切换）');
    assert.ok(calls.includes('flushNotices:b'));
});

test('通知冲刷抛错不拦切换（投递尽力而为）', async () => {
    const {nav, deps, calls} = makeEnv({currentId: 'a'});
    deps.flushAgentNotices = () => { throw new Error('boom'); };
    await nav.switchTo('b');
    await tick();
    assert.ok(calls.includes('evict'), '后面的收尾步骤照常执行');
});

// ---------- 第一批：受控时序复现 ----------

test('受控补水：hydrate 未完成时切换 Promise 不返回，界面仍停在 A', async () => {
    const gate = deferred();
    const sessions = [makeSession('a'), makeSession('b', {_stub: true})];
    const {nav, deps, calls} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => {
        await gate.promise;
        session._stub = false;
        return true;
    };
    let settled = false;
    const pending = nav.switchTo('b').then((result) => { settled = true; return result; });
    await tick();
    assert.equal(settled, false, '旧实现在这里就已经返回——正是本批要修的行为');
    assert.ok(!calls.includes('active:b:switch-session'), '等待期间不许提交 B');
    gate.resolve();
    await pending;
    assert.ok(calls.includes('active:b:switch-session'), '补水完成后继续这次操作');
});

test('受控顺序：B → C → B 由最后一个意图完成，前两个都只报过期', async () => {
    const gates = {b1: deferred(), b2: deferred(), c: deferred()};
    const sessions = [makeSession('a'), makeSession('b', {_stub: true}), makeSession('c', {_stub: true})];
    const {nav, deps, calls, state} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => {
        if (session.id === 'b') {
            if (session.__round === undefined) session.__round = 0;
            session.__round += 1;
            await (session.__round === 1 ? gates.b1.promise : gates.b2.promise);
        } else {
            await gates.c.promise;
        }
        session._stub = false;
        return true;
    };
    const first = nav.switchTo('b');
    const middle = nav.switchTo('c');
    await tick();
    const last = nav.switchTo('b');
    // 故意倒序完成：最后一次发起的 B 先完成，另外两次迟到
    gates.b2.resolve();
    assert.equal((await last).outcome, 'local', '最后那次 B 获胜');
    assert.equal(state.currentId, 'b');
    gates.b1.resolve();
    assert.equal((await first).outcome, 'stale');
    gates.c.resolve();
    assert.equal((await middle).outcome, 'stale');
    assert.equal(state.currentId, 'b', '两次迟到都不许改选择');
    assert.equal(calls.filter((c) => c === 'active:b:switch-session').length, 1, 'B 只提交一次');
    assert.ok(!calls.includes('active:c:switch-session'), 'C 从未提交');
});

test('补水等待期间被「新建 D」作废：B 迟到不改选择、不覆盖草稿', async () => {
    const gate = deferred();
    const sessions = [makeSession('a'), makeSession('b', {_stub: true})];
    const {nav, deps, calls, state, invalidate} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => { await gate.promise; session._stub = false; return true; };
    const first = nav.switchTo('b');
    await tick();
    invalidate(); // 新会话入口：nextSwitchSeq() + 清 pendingSwitch
    state.currentId = 'd';
    gate.resolve();
    assert.equal((await first).outcome, 'stale');
    assert.equal(state.currentId, 'd');
    assert.ok(!calls.includes('active:b:switch-session'));
    assert.ok(!calls.includes('loadDraft:b'));
});

test('目标在补水期间被删除：旧对象不提交', async () => {
    const gate = deferred();
    const sessions = [makeSession('a'), makeSession('b', {_stub: true})];
    const {nav, deps, calls, state} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => { await gate.promise; session._stub = false; return true; };
    const pending = nav.switchTo('b');
    await tick();
    sessions.splice(1, 1); // 等待期间被删
    gate.resolve();
    assert.equal((await pending).outcome, 'missing');
    assert.equal(state.currentId, 'a');
    assert.ok(!calls.includes('active:b:switch-session'));
});

test('补水期间同 id 被新对象替换：新对象仍是占位时继续补它，提交的是新对象', async () => {
    const oldStub = makeSession('b', {_stub: true});
    const newStub = makeSession('b', {_stub: true, title: '重读后的 B'});
    const sessions = [makeSession('a'), oldStub];
    const {nav, deps, calls, state} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => {
        calls.push('hydrate:' + session.id);
        if (session === oldStub) {
            oldStub._stub = false;
            sessions[1] = newStub; // 旧对象补完，注册表里换成同 id 的新占位
        } else {
            session._stub = false; // 现有补水能力处理当前对象
        }
        return true;
    };
    const result = await nav.switchTo('b');
    assert.equal(result.outcome, 'local');
    assert.equal(result.session, newStub, '提交的是注册表里的最新对象');
    assert.equal(state.currentId, 'b');
    assert.equal(calls.filter((c) => c === 'hydrate:b').length, 2, '新占位被再补一次');
});

test('补水失败可重试：第二次点击进入后正常落地', async () => {
    const sessions = [makeSession('a'), makeSession('b', {_stub: true, _loadError: '第一次失败'})];
    const {nav, deps, calls, state} = makeEnv({sessions, currentId: 'a'});
    deps.hydrate = async (session) => {
        calls.push('hydrate:' + session.id);
        if (session._loadError) return false;
        session._stub = false;
        return true;
    };
    const first = await nav.switchTo('b');
    assert.equal(first.outcome, 'hydrate');
    assert.equal(state.currentId, 'a');
    sessions[1]._loadError = '';
    const second = await nav.switchTo('b');
    assert.equal(second.outcome, 'local', '失败不是终态，可以重试');
    assert.equal(state.currentId, 'b');
    assert.ok(calls.some((c) => c.startsWith('flash:会话正文读取失败：第一次失败')));
});

test('完成结果区分本地落点 / 外窗交接 / 支线母会话 / 浮窗 / 缺失', async () => {
    const run = async (options, sessions, id) => {
        const env = makeEnv({...options, sessions});
        return {env, result: await env.nav.switchTo(id)};
    };
    const local = await run({}, [makeSession('a'), makeSession('b')], 'b');
    assert.equal(local.result.outcome, 'local');
    assert.equal(local.result.id, 'b');

    const win = await run({sync: 'window'}, [makeSession('a'), makeSession('b')], 'b');
    assert.equal(win.result.outcome, 'window');
    assert.equal(win.env.state.currentId, 'a', '外窗交接保留本地选择');

    const side = await run({}, [makeSession('a'), makeSession('owner'), makeSession('side', {sideOf: 'owner'})], 'side');
    assert.equal(side.result.outcome, 'local');
    assert.equal(side.result.id, 'owner', '支线重定向后实际落点是母会话');

    const float = await run({noSideChatOutlet: true}, [makeSession('a'), makeSession('side', {sideOf: 'owner'})], 'side');
    assert.equal(float.result.outcome, 'local');
    assert.equal(float.result.id, 'side', '浮窗无标签页出口时不重定向');

    const missing = await run({}, [makeSession('a')], 'gone');
    assert.equal(missing.result.outcome, 'missing');
});

test('工作区副作用已经发生后被抢占：仍按新工作区对齐补偿', async () => {
    const gate = deferred();
    const {nav, deps, calls} = makeEnv({currentId: 'a'});
    deps.workspace.syncTo = async (session) => {
        if (session.id === 'b') await gate.promise; // 只卡住第一次，让 C 先落地
        return 'current';
    };
    const first = nav.switchTo('b');
    await tick();
    const last = nav.switchTo('c');
    await last;
    gate.resolve();
    assert.equal((await first).outcome, 'stale');
    assert.ok(calls.includes('adopt'), '过期的同步仍要做对齐补偿');
    assert.ok(calls.includes('refreshUI'));
});

test('工作侧聊失去父会话后仍可打开历史，不能自动转独立',async()=>{
    const rows=[makeSession('a'),makeSession('s',{sideOf:'gone',sideChatMode:'work'})];
    const {nav,calls}=makeEnv({sessions:rows,currentId:'a'});
    assert.equal((await nav.switchTo('s')).outcome,'side-tab');
    assert.ok(calls.some(s=>s.startsWith('sideTab:s<')));
    assert.equal(rows[1].sideOf,'gone');
    assert.ok(!calls.some(s=>s.startsWith('active:')));
});

test('新旁问重开不切主面板；母会话删除不能自动把无工具追问升级成执行会话', async () => {
    for (const owner of ['a','gone']) {
        const rows = [makeSession('a'),makeSession('s',{sideOf:owner,sideChatMode:'ask'})];
        const {nav,calls}=makeEnv({sessions:rows,currentId:'a',inlineEditId:'a',panelView:'group'});
        const result=await nav.switchTo('s');
        assert.equal(result.outcome,'side-tab');
        assert.ok(calls.some(s=>s.startsWith('sideTab:s<')));
        assert.ok(!calls.some(s=>s.startsWith('active:') || s==='setInlineEdit:null' || s==='panelView:session'));
        assert.equal(rows[1].sideOf,owner);
    }
});

// ── 进入会话时把待答的非阻塞提问弹回接管区 ──────────────────
//
// 卡片记录只在内存里：重启后必然丢，点过 × 收起的也不会自己回来。所以「真正进入一个会话」
// （从别的会话切过来 / 启动参数直接落到它）时要主动重开一次；同 id 重复切换不算进入——
// 停留期间点 × 收起后若再弹就是打扰。启动时默认恢复上次会话不经过切换，
// 见 ai-session-activation.test.ts 的 onBootLoaded 用例。

test('进入会话：有待答的提问就弹回接管区；带目标的启动切换与手动切换同一处收口', async () => {
    // 启动参数 / 通知唤醒直接落到某个会话：此时还没有当前会话，落到 b 就是一次进入
    const boot = makeEnv({sessions: [makeSession('a'), makeSession('b')], currentId: null});
    boot.deps.ui.reopenPendingAsk = (session) => boot.calls.push('reopenAsk:' + session.id);
    assert.equal((await boot.nav.switchTo('b', 'startup-target')).outcome, 'local');
    assert.deepEqual(boot.calls.filter((c) => c.startsWith('reopenAsk')), ['reopenAsk:b']);
    assert.ok(boot.calls.indexOf('syncUI') < boot.calls.indexOf('reopenAsk:b'), '先按新会话刷完接管区，再把卡弹回');

    // 从别的会话切过来：带的是切换后的会话对象
    const env = makeEnv({sessions: [makeSession('a'), makeSession('b')], currentId: 'a'});
    env.deps.ui.reopenPendingAsk = (session) => env.calls.push('reopenAsk:' + session.id);
    assert.equal((await env.nav.switchTo('b', 'list-click')).outcome, 'local');
    assert.deepEqual(env.calls.filter((c) => c.startsWith('reopenAsk')), ['reopenAsk:b']);
    // 停留在 b：通知唤醒打在当前会话上不算进入；列表里再点当前会话连切换都不发生
    const before = env.calls.length;
    await env.nav.switchTo('b', 'notify');
    await env.nav.switchTo('b', 'list-click');
    assert.ok(!env.calls.slice(before).some((c) => c.startsWith('reopenAsk')), '同 id 重复切换不弹');
    // 切走再切回：切到 a 是进入 a，切回 b 是进入 b——钩子每次进入都调，
    // 有没有待答提问由提问适配器判断（导航模块只管「现在进的是哪个会话」）
    await env.nav.switchTo('a', 'list-click');
    await env.nav.switchTo('b', 'list-click');
    assert.deepEqual(env.calls.slice(before).filter((c) => c.startsWith('reopenAsk')), ['reopenAsk:a', 'reopenAsk:b'],
        '同 id 的两次没弹，之后两次真正的进入各弹一次');
});

test('没真正进入就不弹：正文读不上来、被更新的切换取代、目标是支线时只弹母会话的', async () => {
    // 正文读不上来：切换没完成
    const fail = makeEnv({sessions: [makeSession('a'), makeSession('b', {_stub: true})], currentId: 'a'});
    fail.deps.ui.reopenPendingAsk = (session) => fail.calls.push('reopenAsk:' + session.id);
    fail.deps.hydrate = async () => false;
    assert.equal((await fail.nav.switchTo('b', 'list-click')).outcome, 'hydrate');
    assert.ok(!fail.calls.some((c) => c.startsWith('reopenAsk')));

    // 补水期间用户点了别的会话：这次切换整体作废，只有最终落定的那次弹
    const stale = makeEnv({sessions: [makeSession('a'), makeSession('b', {_stub: true}), makeSession('c')], currentId: 'a'});
    stale.deps.ui.reopenPendingAsk = (session) => stale.calls.push('reopenAsk:' + session.id);
    const gate = deferred();
    stale.deps.hydrate = async (target) => { await gate.promise; target._stub = false; return true; };
    const pending = stale.nav.switchTo('b', 'list-click');
    await stale.nav.switchTo('c', 'list-click');
    gate.resolve();
    assert.equal((await pending).outcome, 'stale');
    assert.deepEqual(stale.calls.filter((c) => c.startsWith('reopenAsk')), ['reopenAsk:c']);

    // 支线重定向：面板落在母会话上，弹的是母会话的卡
    const redirect = makeEnv({
        sessions: [makeSession('a'), makeSession('owner'), makeSession('side', {sideOf: 'owner'})],
        currentId: 'a',
    });
    redirect.deps.ui.reopenPendingAsk = (session) => redirect.calls.push('reopenAsk:' + session.id);
    assert.equal((await redirect.nav.switchTo('side')).outcome, 'local');
    assert.deepEqual(redirect.calls.filter((c) => c.startsWith('reopenAsk')), ['reopenAsk:owner']);
});

test('接线：切换收尾与启动恢复的重开钩子都经组合工厂的 view 端口落到提问适配器', () => {
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    const factory = read('../../../src/ai/compose/session-factory.ts');
    assert.match(
        factory,
        /reopenPendingAsk: \(session: any\) => ports\.view\.reopenPendingAsk\(session\)/,
        '导航的 ui 端口接到工厂的 view 端口',
    );
    assert.match(
        factory,
        /reopenPendingAsk: \(\) => \{\s*const current = ports\.sessions\.current\(\);\s*if \(current\) ports\.view\.reopenPendingAsk\(current\);/,
        '启动投影的 boot 端口带上恢复出来的活动会话',
    );
    assert.match(
        read('../../../src/ai/ai-panel.ts'),
        /reopenPendingAsk: \(session: any\) => ensureSessionLoaded\(session\)\s*\.then\(\(ok\) => ok && askFacade\.openLatestAsyncAsk\(session\), \(\) => false\)/,
        '宿主等正文读上来后再把 view 端口接到提问适配器，读失败不弹',
    );
    // 调用条件：只对「真正进入」生效，且排在按新会话刷新接管区之后
    assert.match(
        read('../../../src/ai/session/ai-session-navigation.ts'),
        /deps\.ui\.syncActiveUi\(previous\?\.id===id\);[\s\S]{0,200}enter:\(\)=>deps\.ui\.reopenPendingAsk\?\.\(target\)/,
    );
    // 启动恢复不经过切换：onBootLoaded 在刷新完当前会话之后单独弹一次，且不挑启动来源
    assert.match(
        read('../../../src/ai/session/ai-session-presentation.ts'),
        /refreshSessionUI\(\);\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*boot\.reopenPendingAsk\?\.\(\);\s*if \(outcome\.source === 'disk'\)/,
    );
});

test('同步工作区期间保持目标会话保护，提交或失败后释放', async () => {
    for (const fail of [false, true]) {
        const {nav, deps, state} = makeEnv();
        const wait = deferred();
        deps.workspace.syncTo = async () => {
            await wait.promise;
            if (fail) throw Error('sync failed');
            return 'current';
        };
        const task = nav.switchTo('b');
        const protectedId = state.pendingSwitchId;
        wait.resolve();
        const result = await task;
        assert.equal(result.outcome, fail ? 'error' : 'local');
        assert.equal(protectedId, 'b');
        assert.equal(state.pendingSwitchId, '');
    }
});

import {createConversationLifecycle} from '../../../src/core/conversation/conversation-lifecycle.ts';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';

test('公共视图切换按序保存和回填，同会话保持现场，释放时丢弃迟到的请求',async()=>{
    const log:string[]=[];
    const body={clientHeight:500,scrollTop:0} as HTMLElement;
    const view=createConversationLifecycle(body);
    const hooks=(id:string)=>({
        save:()=>log.push('save'),select:()=>log.push('select:'+id),restore:()=>log.push('restore:'+id),
        refresh:()=>log.push('paint:'+id),enter:()=>log.push('enter:'+id),
    });
    view.mount(()=>log.push('dispose'),()=>log.push('unsubscribe'));
    view.switchSession('a',hooks('a'));
    view.switchSession('a',hooks('a'));
    assert.deepEqual(log,['select:a','restore:a','paint:a','enter:a','select:a','paint:a']);
    log.length=0;
    body.scrollTop=120;
    conversationScrollState(body).setStickBottom(false);
    let finishLoad!:()=>void;
    view.switchSession('b',{...hooks('b'),hydrate:()=>new Promise<void>(resolve=>{finishLoad=resolve;})});
    await Promise.resolve();
    body.scrollTop=400;
    view.switchSession('a',hooks('a'));
    finishLoad();
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(body.scrollTop,120);
    assert.deepEqual(log,['save','select:b','restore:b','paint:b','save','select:a','restore:a','paint:a','enter:a']);
    view.switchSession('c',{...hooks('c'),hydrate:async()=>{}});
    view.schedule();
    view.dispose();view.dispose();
    await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(log.slice(-3),['paint:c','unsubscribe','dispose']);
});
