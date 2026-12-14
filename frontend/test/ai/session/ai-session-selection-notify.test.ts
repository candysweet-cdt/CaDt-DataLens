// 真正的选择、导航与草稿模块，模拟宿主渲染及后端。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAISessionNavigation} from '../../../src/ai/session/ai-session-navigation.ts';
import {createAISessionSelection} from '../../../src/ai/session/ai-session-selection.ts';
import {createAIComposerDrafts} from '../../../src/ai/session/ai-composer-drafts.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
const navSrc = readFileSync(new URL('../../../src/ai/session/ai-session-navigation.ts', import.meta.url), 'utf8');
const factorySrc = readFileSync(new URL('../../../src/ai/compose/session-factory.ts', import.meta.url), 'utf8');

function sliceFn(source, marker) {
    const start = source.indexOf(marker);
    assert.ok(start >= 0, '找不到函数：' + marker);
    const from = start + marker.length;
    const end = source.slice(from).search(/\n    (?:async )?function /);
    return source.slice(start, end < 0 ? undefined : from + end);
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return {promise, resolve};
}

function makeHarness() {
    const hostCalls = [];
    const config = {};
    const api = createAISessionSelection({
        config: () => config, key: () => 'w', loaded: () => true,
        suggestion: () => null,
        refreshSide: (id) => { hostCalls.push(['refresh', id]); },
        recordAdoption: (id, from) => { hostCalls.push(['log', id, from]); },
        watch: {backend: {}, useDisk: () => false},
    });
    return {...api, currentId: api.activeSessionId, config, hostCalls};
}

/** @param {ReturnType<typeof makeHarness>} harness */
function makeNav(harness, options: any = {}) {
    const sessions = options.sessions || [
        {id: 'A', title: 'A', workspace: 'D:/a', messages: []},
        {id: 'B', title: 'B', workspace: 'D:/b', messages: []},
        {id: 'C', title: 'C', workspace: 'D:/c', messages: []},
    ];
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const calls = [];
    const nav = createAISessionNavigation({
        seq: harness.seq,
        sessions: {
            list: () => sessions,
            byId: (id) => byId.get(id) || null,
            current: () => byId.get(harness.currentId()) || null,
        },
        hydrate: async (session) => {
            calls.push('hydrate:' + session.id);
            if (options.hydrateGate) await options.hydrateGate.promise;
            if (options.hydrateOk === false) return false;
            session._stub = false;
            return true;
        },
        workspace: {syncTo: options.syncTo || (async () => options.sync || 'current'), adopt: () => false},
        drafts: options.drafts || {
            save: (id) => calls.push('saveDraft:' + id),
            load: (id) => calls.push('loadDraft:' + id),
            discardVirgin: (session) => calls.push('discard:' + session.id),
        },
        session: {
            // 导航提交的是自己 await 后核验过的意图，不让提交口把世代作废
            setActive: (id, reason) => { calls.push('setActive:' + id); harness.commitSessionSelection(id, reason, true); },
            syncWatch() {}, syncModel() {}, clearUnread() {}, touch() {}, scheduleEvict() {},
        },
        ui: {
            renderList() {}, syncActiveUi() {}, refreshUi() {}, hideChipsPop() {},
            viewOf: () => 'session', setPanelView() {}, inlineEditOf: () => null, setInlineEdit() {},
        },
        sideChat: options.noOutlet ? {} : {openTab: () => {}},
        pendingSwitch: harness.switchId,
        pendingEdit: {set: () => {}},
        chipsPop: {kind: () => ''},
        persistSessions() {}, saveConfig() {}, logActivity() {}, flash() {},
        sessionBackingWorkspace() {}, flushMessageQueue() {}, flushAgentNotices() {},
    });
    return {nav, sessions, byId, calls};
}

function observe(harness, name, byId) {
    const rows = [];
    const off = harness.subscribe((id) => rows.push({
        who: name,
        id,
        current: harness.currentId(),
        workspace: byId.get(id) ? byId.get(id).workspace : '',
    }));
    return {rows, off};
}

test('A → B：支线标签页与多工作区视图各收到一次通知，回调读到有效的 B 与工作区', async () => {
    const harness = makeHarness();
    const {nav, byId} = makeNav(harness);
    const side = observe(harness, 'side', byId);
    const view = observe(harness, 'view', byId);
    const result = await nav.switchTo('B');
    assert.equal(result.outcome, 'local');
    assert.equal(side.rows.length, 1, '支线订阅者只收到一次');
    assert.equal(view.rows.length, 1, '工作区订阅者只收到一次');
    assert.deepEqual(side.rows[0], {who: 'side', id: 'B', current: 'B', workspace: 'D:/b'});
    assert.deepEqual(view.rows[0], {who: 'view', id: 'B', current: 'B', workspace: 'D:/b'});
    assert.equal(harness.hostCalls.filter((c) => c[0] === 'refresh').length, 0, '改选走订阅，不再显式刷新');
    side.off(); view.off();
    await nav.switchTo('A');
    assert.equal(side.rows.length, 1, '取消订阅不再收到变化');
    assert.equal(view.rows.length, 1);
});

test('重复打开当前会话：不发布选择变化，只显式刷新视图，输入区不动', async () => {
    const harness = makeHarness();
    const {nav, byId, calls} = makeNav(harness);
    const side = observe(harness, 'side', byId);
    await nav.switchTo('B');
    const before = side.rows.length;
    const draftsBefore = calls.filter((c) => c.startsWith('saveDraft') || c.startsWith('loadDraft')).length;
    await nav.switchTo('B');
    assert.equal(side.rows.length, before, '同 id 重开不发布选择变化');
    assert.ok(harness.hostCalls.some((c) => c[0] === 'refresh' && c[1] === 'B'), '走已有显式刷新动作');
    const draftsAfter = calls.filter((c) => c.startsWith('saveDraft') || c.startsWith('loadDraft')).length;
    assert.equal(draftsAfter, draftsBefore, '重复打开不再存旧草稿/载新草稿，输入区保持现场');
});

test('失败 / 外窗 / 过期都不发布本地选择变化；其它入口改选各发布一次', async () => {
    // 补水失败
    {
        const harness = makeHarness();
        const {nav, byId} = makeNav(harness, {
            sessions: [{id: 'A', workspace: 'D:/a', messages: []}, {id: 'B', _stub: true, workspace: 'D:/b', messages: []}],
            hydrateOk: false,
        });
        const side = observe(harness, 'side', byId);
        assert.equal((await nav.switchTo('B')).outcome, 'hydrate');
        assert.equal(side.rows.length, 0);
    }
    // 交给外窗，本地选择不动
    {
        const harness = makeHarness();
        const {nav, byId} = makeNav(harness, {sync: 'window'});
        const side = observe(harness, 'side', byId);
        assert.equal((await nav.switchTo('B')).outcome, 'window');
        assert.equal(side.rows.length, 0);
    }
    // B 在途时其它入口改选 C：旧意图作废，B 迟到不发布；C 发布一次
    {
        const harness = makeHarness();
        const gate = deferred();
        const {nav, byId, calls} = makeNav(harness, {
            sessions: [
                {id: 'A', workspace: 'D:/a', messages: []},
                {id: 'B', _stub: true, workspace: 'D:/b', messages: []},
                {id: 'C', workspace: 'D:/c', messages: []},
            ],
            hydrateGate: gate,
        });
        const side = observe(harness, 'side', byId);
        const late = nav.switchTo('B');
        harness.commitSessionSelection('C', 'new-session');
        gate.resolve();
        assert.equal((await late).outcome, 'stale');
        assert.equal(harness.currentId(), 'C');
        assert.equal(side.rows.length, 1, '只有有效替代会话发布一次');
        assert.equal(side.rows[0].id, 'C');
        assert.ok(!calls.includes('loadDraft:B'), '旧意图不覆盖草稿');
    }
});

test('新建 / 删除兜底 / 工作区对齐 / 模式恢复：各提交一次，各发布一次', async () => {
    for (const origin of ['new-session', 'delete-fallback', 'workspace-menu', 'mode-restore']) {
        const harness = makeHarness();
        const byId = new Map([['A', {id: 'A', workspace: 'D:/a'}], ['B', {id: 'B', workspace: 'D:/b'}]]);
        const side = observe(harness, 'side', byId);
        const view = observe(harness, 'view', byId);
        harness.commitSessionSelection('B', origin);
        assert.equal(side.rows.length, 1, origin + ' 的支线订阅者一次');
        assert.equal(view.rows.length, 1, origin + ' 的工作区订阅者一次');
        assert.equal(harness.currentId(), 'B');
        assert.equal(view.rows[0].workspace, 'D:/b', origin + ' 回调读到目标会话的工作区');
    }
});

test('接线：唯一发布点、无重复转发，主动改选入口都经提交口', () => {
    const selection = stripTypes(readFileSync(new URL('../../../src/ai/session/ai-session-selection.ts', import.meta.url), 'utf8'));
    const commit = sliceFn(selection, 'function commitSessionSelection(');
    assert.match(commit, /if \(!keepIntent\) invalidatePendingSwitch\(\);/, '主动改选在这里作废旧意图');
    assert.match(commit, /setActiveSessionId\(id, origin\);/, '发布只有一个出口');
    const write = sliceFn(selection, 'function setActiveSessionId(');
    assert.match(write, /notifySessionSwitchListeners\(id\);/);
    assert.match(write, /else if \(id\) \{\s*\/\/ 同 id 重开不发布选择变化[\s\S]*deps\.refreshSide\(id\);/);

    assert.doesNotMatch(navSrc, /notifySwitch/, '导航收尾的重复广播必须删除');
    assert.doesNotMatch(factorySrc, /switchListeners/, '组合工厂不再转发第二个发布口');
    assert.doesNotMatch(panel, /switchListeners: \(sid\) => notifySessionSwitchListeners\(sid\)/);

    // 导航 / 生命周期提交已核验意图；其余入口走默认（提交口作废）
    assert.match(panel, /setActive: \(id, reason\) => commitSessionSelection\(id, reason, true\)/);
    assert.match(panel, /setActive: \(id\) => commitSessionSelection\(id, undefined, true\)/);
    assert.match(panel, /setActive: \(\.\.\.args\) => commitSessionSelection\(\.\.\.args\)/);
    assert.match(panel, /setActive: \(id\) => commitSessionSelection\(id\)/);
    const activation = readFileSync(new URL('../../../src/ai/session/ai-session-activation.ts', import.meta.url), 'utf8');
    assert.match(panel, /selection: \{commitSessionSelection, setActiveSessionId, invalidatePendingSwitch\}/);
    assert.match(factorySrc, /selection: ports\.lifecycle\.selection/);
    assert.match(activation, /selection\.commitSessionSelection\(session\.id, 'new-session'\)/);
    assert.match(activation, /selection\.commitSessionSelection\(next\.id\)/);
    assert.match(panel, /bridgeOnSessionSwitch: selection\.subscribe/);
    assert.match(selection, /sessionSwitchListeners\.add\(cb\);[\s\S]*return \(\) => sessionSwitchListeners\.delete\(cb\);/);
    assert.doesNotMatch(panel, /function (setActiveSessionId|commitSessionSelection|notifySessionSwitchListeners)\(/);
});

test('真实选择与草稿：A→B→A 各自保留附件和历史，慢 B 补水不能盖住 A 的新输入', async () => {
    const harness = makeHarness();
    let input = {text: 'A1', attachments: [{id: 'a'}]};
    const drafts = createAIComposerDrafts({
        readComposer: () => input, applyDraft: (d) => { input = d || {text: '', attachments: []}; },
        isVirginSession: () => false, workspaceKeyOf: () => 'w',
    });
    const sessions = [
        {id: 'A', messages: [{content: 'history-A'}], _stub: false},
        {id: 'B', messages: [{content: 'history-B'}], _stub: false},
    ];
    const gate = deferred();
    const {nav} = makeNav(harness, {sessions, hydrateGate: gate, drafts: {...drafts, discardVirgin() {}}});
    harness.commitSessionSelection('A');
    await nav.switchTo('B');
    input = {text: 'B1', attachments: [{id: 'b'}]};
    await nav.switchTo('A');
    assert.deepEqual(input, {text: 'A1', attachments: [{id: 'a'}]});
    sessions[1]._stub = true;
    const slow = nav.switchTo('B');
    assert.equal(harness.switchId.get(), 'B');
    await nav.switchTo('A');
    assert.equal(harness.switchId.get(), '');
    input.text = 'A2';
    gate.resolve();
    assert.equal((await slow).outcome, 'stale');
    assert.equal(harness.currentId(), 'A');
    assert.equal(input.text, 'A2');
    await nav.switchTo('B');
    assert.deepEqual(input, {text: 'B1', attachments: [{id: 'b'}]});
    await nav.switchTo('A');
    assert.equal(input.text, 'A2');
    assert.deepEqual(sessions.map(s => s.messages[0].content), ['history-A', 'history-B']);
    drafts.drop('A'); drafts.drop('B');
    harness.dispose();
});

test('选择订阅按同一回调去重，解绑、关窗及迟到同步都不再改选', async () => {
    const harness = makeHarness();
    const seen: string[] = [];
    const listener = (id) => { seen.push(id); };
    const off = harness.subscribe(listener);
    harness.subscribe(listener);
    harness.commitSessionSelection('A');
    off();
    harness.commitSessionSelection('C');
    assert.deepEqual(seen, ['A']);
    harness.subscribe(listener);
    const gate = deferred();
    const {nav} = makeNav(harness, {syncTo: () => gate.promise});
    const late = nav.switchTo('B');
    harness.dispose();
    harness.dispose();
    gate.resolve('current');
    assert.equal((await late).outcome, 'stale');
    assert.equal((await nav.switchTo('A')).outcome, 'stale');
    harness.commitSessionSelection('B');
    assert.deepEqual(seen, ['A']);
    assert.equal(harness.currentId(), 'C');
});

test('工作区未绑定时只在启动读取全局值，加载后不随别的窗口跳转', () => {
    let loaded = false;
    let key = '';
    let config = {activeSessionId: 'A', activeSessionByWorkspace: {w: 'W'}};
    const selection = createAISessionSelection({
        config: () => config, key: () => key, loaded: () => loaded, suggestion: () => null,
        refreshSide() {}, recordAdoption() {}, watch: {useDisk: () => false, backend: {}},
    });
    assert.equal(selection.activeSessionId(), 'A');
    loaded = true;
    config = {...config, activeSessionId: 'B'};
    assert.equal(selection.activeSessionId(), 'A');
    key = 'w';
    assert.equal(selection.activeSessionId(), 'W');
    selection.commitSessionSelection('C', 'new-session');
    assert.equal(config.activeSessionByWorkspace.w, 'C');
    assert.equal(config.activeSessionId, 'C');
    selection.dispose();
});
