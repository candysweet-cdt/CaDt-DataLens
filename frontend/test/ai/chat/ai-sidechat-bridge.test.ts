// ai-sidechat-bridge.test.ts：支线对话标签页 ↔ 面板闭包桥的行为测试（AP-4b 拆出的 chat/ai-sidechat-bridge.ts）。
// 桥的价值全在「转发得对不对」：标签页自己没有状态，任何一处转发错（少传 session、漏清暂存、
// 该 false 却 true）都表现为「支线点了没反应 / 审批点不开 / 编辑重发丢图」。这里用假 deps 全量断言，
// 不依赖真 DOM。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAISideChatBridge} from '../../../src/ai/chat/ai-sidechat-bridge.ts';

/** 造一套可观测的假 deps；over 可覆盖任意键。 */
// over 按 any：各用例覆盖的键（current/streams/compacts/busy/userIndex/snapshot/deps…）远超
// 真实 deps 的必填面，桩要能塞任意键。
function setup(over: any = {}) {
    // calls 按 any：桩在运行中往 calls 上补键（ensureOpen/promoted/compact/cleared），
    // 预先声明会与「调用几次」的断言文案打架。
    const calls: any = {startTurn: [], stop: [], switch: [], toggle: [], flash: [], click: [], takeover: []};
    const sessions = new Map();
    const bgIndex = new Map();
    const deps = {
        sessionById: (id) => sessions.get(id) || null,
        currentSession: () => over.current || null,
        streamOf: (id) => (over.streams || {})[id] || null,
        compactOf: (id) => (over.compacts || {})[id] || null,
        startSessionTurn: async (session, text, options) => {
            calls.startTurn.push({sessionId: session.id, text, options});
            return {ok: true};
        },
        stopGeneration: (live) => calls.stop.push(live),
        bgJobEntries: () => [...bgIndex.values()],
        activeSubCount: () => over.subCount || 0,
        timerMod: () => ({snapshot: over.snapshot || (() => [])}),
        ensureOpen: () => { calls.ensureOpen = true; },
        el: () => over.el || {},
        toggleChipsPop: (kind, chip) => calls.toggle.push([kind, chip]),
        switchSession: (id, reason) => calls.switch.push([id, reason]),
        promoteSideChat: (session) => { calls.promoted = session; return true; },
        takeoverMod: () => ({updateComposerTakeover: (open, session, root) => calls.takeover.push([open, session.id, root])}),
        handleMessageClick: (e, session) => calls.click.push(session.id),
        isSessionBusy: () => over.busy === true,
        lastUserIndex: () => (over.userIndex === undefined ? 1 : over.userIndex),
        attachmentsFromImages: (images) => (images || []).map((x) => ({kind: 'image', label: x.name || '图片'})),
        attachmentsFromVideos: (videos) => (videos || []).map((x) => ({kind: 'video', label: x.name || '视频'})),
        sessionUsageTotals: () => ({rounds: 2, steps: 5, speed: 12.5, total: 100, prompt: 200, cached: 50}),
        estimateCurrentTokens: () => ({tokens: 1234, windowSize: 200000, percent: 0.0062}),
        startCompact: (options) => { calls.compact = options; return over.compactOk !== false; },
        clearCurrentSession: (session) => calls.cleared = session,
        contextSummaryText: async () => '上下文占用 62%',
        flash: (message) => calls.flash.push(message),
        ...over.deps,
    };
    const mod = createAISideChatBridge(deps);
    return {mod, calls, sessions, bgIndex, deps};
}

/** 造会话。 */
function session(id, extra = {}) {
    return {id, title: '支线 A', messages: [{role: 'user', content: 'hi'}, {role: 'assistant', content: 'yo'}], ...extra};
}

/** 事件桩：只实现 target.closest / dataset 两条路径，形状对不上完整 Event（测试不跑真 DOM）。 */
const evt = (target?: any): any => ({target});

test('sideChatState：会话不存在给 gone；无 sideOf 的转正会话视为在位', () => {
    const {mod, sessions} = setup();
    assert.deepEqual(mod.sideChatState('nope'), {ok: false, reason: 'gone'});
    sessions.set('s1', session('s1'));
    const state = mod.sideChatState('s1');
    assert.equal(state.ok, true);
    assert.equal(state.inPlace, true, '转正后的独立会话不受同场约束');
    assert.equal(state.title, '支线 A');
    assert.equal(state.scope, 'read', '缺省读过权限');
    assert.equal(state.count, 2);
});

test('sideChatState：母会话在/不在场分别判在位与失联', () => {
    const {mod, sessions} = setup({current: {id: 'owner'}});
    sessions.set('owner', {id: 'owner', title: '主对话'});
    sessions.set('side', session('side', {sideOf: 'owner', scope: 'edit'}));
    const inPlace = mod.sideChatState('side');
    assert.equal(inPlace.inPlace, true);
    assert.equal(inPlace.ownerTitle, '主对话');
    assert.equal(inPlace.scope, 'edit');
    // 切到别的会话 → 不在位
    const other = setup({current: {id: 'x'}});
    other.sessions.set('owner', {id: 'owner'});
    other.sessions.set('side', session('side', {sideOf: 'owner'}));
    assert.equal(other.mod.sideChatState('side').inPlace, false);
    // 母会话被删 → ownerGone
    const gone = setup({current: {id: 'x'}});
    gone.sessions.set('side', session('side', {sideOf: 'deleted'}));
    const state = gone.mod.sideChatState('side');
    assert.equal(state.ownerGone, true);
    assert.equal(state.ownerTitle, '');
});

test('sideChatState：流与压缩状态各自独立反映', () => {
    const {mod, sessions} = setup({streams: {s1: {id: 'live'}}, compacts: {s1: {}}});
    sessions.set('s1', session('s1'));
    const state = mod.sideChatState('s1');
    assert.equal(state.streaming, true);
    assert.equal(state.compacting, true);
});

test('sendSideChatMessage：普通发送不带截断与附件', async () => {
    const {mod, calls, sessions} = setup();
    sessions.set('s1', session('s1'));
    assert.deepEqual(await mod.sendSideChatMessage('s1', '你好'), {ok: true});
    assert.equal(calls.startTurn.length, 1);
    assert.deepEqual(calls.startTurn[0], {sessionId: 's1', text: '你好', options: {truncateAt: null, attachments: undefined}});
    assert.deepEqual(await mod.sendSideChatMessage('gone', 'x'), {ok: false, reason: 'gone'});
});

test('编辑重发：截断下标透传，编辑时暂存的媒体随发送带回且只带一次', async () => {
    const {mod, calls, sessions} = setup({userIndex: 0});
    sessions.set('s1', {
        id: 's1',
        messages: [{role: 'user', content: '原文', images: [{name: 'a.png', data: 'x'}], videos: [{name: 'b.mp4'}]}],
    });
    const edit = mod.beginSideChatEdit(sessions.get('s1'));
    assert.equal(edit.ok, true);
    assert.equal(edit.text, '原文');
    assert.equal(edit.hasMedia, true, '有媒体时编辑区要提示');

    await mod.sendSideChatMessage('s1', '改后', {editIndex: 0});
    const first = calls.startTurn[0].options;
    assert.equal(first.truncateAt, 0);
    assert.deepEqual(first.attachments.images.map((x) => x.kind), ['image']);
    assert.deepEqual(first.attachments.videos.map((x) => x.kind), ['video']);

    // 暂存已消费：再发一次不该重复带附件
    await mod.sendSideChatMessage('s1', '再发', {editIndex: 0});
    assert.equal(calls.startTurn[1].options.attachments, undefined);
});

test('beginSideChatEdit：忙 / 找不到用户消息时拒绝', () => {
    const busy = setup({busy: true});
    busy.sessions.set('s1', session('s1'));
    assert.deepEqual(busy.mod.beginSideChatEdit(busy.sessions.get('s1')), {ok: false});
    const empty = setup({userIndex: -1});
    empty.sessions.set('s1', session('s1'));
    assert.deepEqual(empty.mod.beginSideChatEdit(empty.sessions.get('s1')), {ok: false});
    assert.deepEqual(setup().mod.beginSideChatEdit(null), {ok: false});
});

test('stopSideChatMessage：空闲给 idle，在飞就停', () => {
    const idle = setup();
    assert.deepEqual(idle.mod.stopSideChatMessage('s1'), {ok: false, reason: 'idle'});
    const live = setup({streams: {s1: {id: 'live'}}});
    assert.deepEqual(live.mod.stopSideChatMessage('s1'), {ok: true});
    assert.equal(live.calls.stop.length, 1);
});

test('sideChatChipsOf：后台作业按会话计数，计时器快照失败按 0', () => {
    const {mod, sessions, bgIndex} = setup({subCount: 2});
    const target = session('s1');
    sessions.set('s1', target);
    bgIndex.set('j1', {session: target});
    bgIndex.set('j2', {session: target});
    bgIndex.set('j3', {session: session('other')});
    assert.deepEqual(mod.sideChatChipsOf('s1'), {agents: 2, terms: 2, timers: 0});

    const broken = setup({snapshot: () => { throw new Error('timer down'); }});
    broken.sessions.set('s1', target);
    assert.equal(broken.mod.sideChatChipsOf('s1').timers, 0, '快照失败不能让胶囊报错');
});

test('openSideChatChip：按类型找对应胶囊并展开；没胶囊返回 false', () => {
    const chip = {id: 'chip-terms'};
    const {mod, calls} = setup({el: {chipTerms: chip}});
    assert.equal(mod.openSideChatChip('terms'), true);
    assert.equal(calls.ensureOpen, true, '点胶囊要先把面板打开');
    assert.deepEqual(calls.toggle, [['terms', chip]]);
    assert.equal(mod.openSideChatChip('agents'), false, '该类型没有胶囊节点');
});

test('失联横幅动作：回母会话 / 转正', () => {
    const back = setup();
    back.sessions.set('side', session('side', {sideOf: ' owner '}));
    assert.equal(back.mod.returnToSideChatOwner('side'), true);
    assert.deepEqual(back.calls.switch, [['owner', 'sidechat-return']], 'sideOf 要 trim 后切过去');
    const noOwner = setup();
    noOwner.sessions.set('side', session('side'));
    assert.equal(noOwner.mod.returnToSideChatOwner('side'), false);
    assert.equal(noOwner.calls.switch.length, 0);

    const promote = setup();
    promote.sessions.set('side', session('side'));
    assert.equal(promote.mod.promoteSideChatFromTab('side'), true);
    assert.equal(promote.calls.promoted.id, 'side');
    assert.equal(promote.mod.promoteSideChatFromTab('nope'), false);
});

test('renderSideChatTakeover：容器或会话缺失不渲染', () => {
    const {mod, calls} = setup();
    // 容器桩只有 id：真实签名要 HTMLElement，这里按 any 传（测试不建真 DOM）
    const root: any = {id: 'root'};
    assert.equal(mod.renderSideChatTakeover(null, 's1'), false);
    assert.equal(mod.renderSideChatTakeover(root, 's1'), false, '会话不存在');
    // 会话存在（借用 events 之外的 map）
    const ok = setup();
    ok.sessions.set('s1', session('s1'));
    assert.equal(ok.mod.renderSideChatTakeover(root, 's1'), true);
    assert.deepEqual(ok.calls.takeover, [[false, 's1', root]], '走 composer 接管区渲染，不打断输入');
    assert.equal(calls.takeover.length, 0);
});

test('sideChatClick：编辑动作返回回填文本，普通动作与审批都交给面板处理器', () => {
    const edit = setup({userIndex: 0});
    edit.sessions.set('s1', session('s1'));
    const editBtn = (act) => ({
        closest: (sel) => (sel === '.ai-msg-action' ? {dataset: {aiAct: act}} : null),
    });
    const res: any = edit.mod.sideChatClick(evt(editBtn('edit')), 's1');
    assert.equal(res.handled, true);
    assert.equal(res.edit.ok, true, '编辑要带上预填文本');
    assert.equal(edit.calls.click.length, 1, '消息点击仍要先交给面板（复制/分支等共用）');

    const copy = edit.mod.sideChatClick(evt(editBtn('copy')), 's1');
    assert.deepEqual(copy, {handled: true});

    const approval = edit.mod.sideChatClick(evt({closest: (sel) => (sel.includes('data-ai-approve') ? {} : null)}), 's1');
    assert.deepEqual(approval, {handled: true});

    const miss = edit.mod.sideChatClick(evt({closest: () => null}), 's1');
    assert.deepEqual(miss, {handled: false});
    assert.deepEqual(edit.mod.sideChatClick(evt(null), 's1'), {handled: false});
    assert.deepEqual(edit.mod.sideChatClick(evt({}), 's1'), {handled: false}, '没有 closest 的 target 也要能兜住');
});

test('sideChatStatsOf：缓存命中率与上下文占比按面板同口径算', () => {
    const {mod, sessions} = setup();
    sessions.set('s1', session('s1'));
    assert.deepEqual(mod.sideChatStatsOf('s1'), {
        rounds: 2, steps: 5, speed: 12.5, total: 100,
        cacheRate: 25, ctxTokens: 1234, windowSize: 200000, ctxPct: 1,
    });
    assert.equal(mod.sideChatStatsOf('nope'), null);
});

test('sideChatSlash：只放行会话域命令', async () => {
    const {mod, calls, sessions} = setup();
    sessions.set('s1', session('s1'));
    assert.match(mod.sideChatSlash('s1', '/help').message, /\/compact.*\/clear.*\/context/);
    assert.equal(mod.sideChatSlash('s1', '/compact').ok, true);
    assert.equal(calls.compact.session.id, 's1');
    assert.equal(calls.compact.flashNotify, true);
    assert.equal(mod.sideChatSlash('s1', '/clear').ok, true);
    assert.equal(calls.cleared.id, 's1');
    assert.equal(mod.sideChatSlash('s1', '/context').ok, true);
    await Promise.resolve();
    assert.deepEqual(calls.flash, ['上下文占用 62%'], '/context 的统计文本要闪给用户');
    const unknown = mod.sideChatSlash('s1', '/model');
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /只支持 \/compact/);
    assert.deepEqual(mod.sideChatSlash('nope', '/help'), {ok: false, message: '会话不存在'});

    const failed = setup({compactOk: false});
    failed.sessions.set('s1', session('s1'));
    assert.equal(failed.mod.sideChatSlash('s1', '/compact').ok, false);
});
