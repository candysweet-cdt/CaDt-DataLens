// ai-session-navigation.test.mjs —— 前台会话切换的行为测试。
//
// 2026-12-03 从 ai-panel.js 搬出（108 行，33 个宿主符号）。这段是六个切换入口的共同收口，
// 三件事错了都会在真机上表现为「切换不对劲」，而且都不报错：
//   ① 切换世代：await 期间又点了别的会话，旧的那次必须整体作废；
//   ② 草稿：同 id 重复切换不许动输入区；跨会话必须存旧载新；
//   ③ 支线重定向：支线不在面板里显示，要转成「切母会话 + 开标签页」。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionNavigation} from '../../../src/ai/session/ai-session-navigation.ts';
import {setStickBottom} from '../../../src/ai/chat/ai-scroll-runtime.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeSession(id, extra = {}) {
    return Object.assign({id, title: '会话 ' + id, messages: [], createdAt: 1000}, extra);
}

function makeEnv(options = {}) {
    const calls = [];
    const sessions = options.sessions || [makeSession('a'), makeSession('b')];
    const state = {pendingSwitchId: '', pendingEdit: 'x', chipsPopKind: options.chipsPopKind || ''};
    // 2026-12-03 端口收口：deps 从 39 个平铺键变成 18 个（会话状态 / UI 刷新 / 草稿各成端口）
    const deps = {
        seq: {
            next: () => {
                calls.push('seq');
                return 1;
            },
            isCurrent: (seq) => (options.staleAfterAwait ? false : seq === 1),
        },
        sessions: {
            list: () => sessions,
            byId: (id) => sessions.find((s) => s.id === id) || null,
            current: () => (options.currentId === undefined ? sessions[0] : sessions.find((s) => s.id === options.currentId) || null),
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
            setActive: (id, reason) => calls.push('active:' + id + ':' + reason),
            syncWatch: (id) => calls.push('watch:' + id),
            syncModel: (session) => calls.push('syncModel:' + session.id),
            clearUnread: (session) => calls.push('clearUnread:' + session.id),
            touch: (id) => calls.push('touch:' + id),
            scheduleEvict: () => calls.push('evict'),
            notifySwitch: (id) => calls.push('notifySwitch:' + id),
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
    return {calls, deps, state, sessions, nav: createAISessionNavigation(deps)};
}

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
    setStickBottom(false); // 复位模块级状态，避免影响后续用例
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

test('补水期间点了别的会话：旧的那次不再切（以最后那次为准）', async () => {
    const sessions = [makeSession('a'), makeSession('b', {_stub: true}), makeSession('c')];
    const {nav, calls, state} = makeEnv({sessions, currentId: 'a'});
    const pending = nav.switchTo('b');
    state.pendingSwitchId = 'c'; // 模拟用户又点了 c
    await pending;
    await tick();
    assert.ok(!calls.includes('active:b:switch-session'), '迟到的补水结果不许把界面切回去');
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
    assert.ok(calls.includes('notifySwitch:b'));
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
