// 使用真实的选择、会话归属与显示控制器；模拟窗口、磁盘和输入框。
// 验证改选/草稿/配置落盘的次序与次数，而不只校验源码位置。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionActivation} from '../../../src/ai/session/ai-session-activation.ts';
import {createAISessionPresentation} from '../../../src/ai/session/ai-session-presentation.ts';
import {createAISessionSelection} from '../../../src/ai/session/ai-session-selection.ts';

function make(current: any, opts: any = {}) {
    const calls: string[] = [];
    const list = current ? [current, ...opts.others || []] : [...opts.others || []];
    const config = {};
    const selection = createAISessionSelection({
        config: () => config, key: () => 'window-a', loaded: () => true,
        suggestion: () => null, refreshSide: () => {}, recordAdoption: () => calls.push('adopt'),
        watch: {backend: {}, useDisk: () => false},
    });
    if (current) selection.commitSessionSelection(current.id, 'new-session');
    selection.subscribe(id => {
        assert.ok(list.some(s => s.id === id), '先登记，再发布');
        calls.push('commit:' + id);
    });
    const sessions = {
        current: () => list.find(s => s.id === selection.activeSessionId()),
        visible: () => list.filter(s => !s.hidden), busy: () => !!opts.busy, pending: () => !!opts.pending,
        isVirgin: (s: any) => !s._stub && !s.archivedAt && !s.messages?.length,
        discardVirgin: (s: any) => calls.push('discard:' + s?.id),
    };
    const notify = (name: string) => () => { calls.push(name); };
    const root = () => opts.root || 'D:/a';
    // boot 是 duck-typed 端口袋：reopenPendingAsk 由用例按需补上（宿主没有提问卡时不传）
    const boot: {dedupe: () => void; adopt: () => boolean; hydrate: () => void; replay: () => void; reopenPendingAsk?: () => void} = {
        dedupe: notify('dedupe'), adopt: () => { calls.push('align'); return true; }, hydrate: notify('hydrate'), replay: notify('replay'),
    };
    const activation = createAISessionActivation({
        sessions, selection,
        workspace: {
            multi: () => !!opts.multi, windowPath: opts.window || root, pathOf: s => s.workspace || '', viewRoot: root,
            open: opts.open || null, name: p => p, errorText: String,
        },
        creation: {
            makeSessionWithRoot: () => ({id: 'new', workspace: root(), messages: []}),
            add: s => { list.push(s); calls.push('add:' + s.id); },
            repin: s => calls.push('repin:' + s.id),
        },
        drafts: {save: id => calls.push('save:' + id), load: (id, s) => {
            assert.equal(id, s.id);
            calls.push('load:' + id);
        }},
        effects: {
            saveConfig: notify('cfg'), persist: notify('persist'), clearEdit: notify('clear'),
            switchTo: (id, origin) => calls.push('switch:' + id + ':' + origin),
            logCreation: s => calls.push('log:' + s.id),
        },
        view: {
            showSession: notify('session'), focus: notify('focus'), typing: () => !!opts.typing,
            renderList: notify('list'), flash: notify('flash'), sync: notify('sync'), reveal: s => calls.push('reveal:' + s.id),
        },
    });
    const projection = createAISessionPresentation({
        sessions: {
            current: sessions.current, list: () => list, activeId: selection.activeSessionId,
            evict: notify('evict'), syncWatch: id => calls.push('watch:' + id),
        },
        ui: {
            renderMessages: keep => calls.push('messages:' + keep), renderSessionList: notify('list'),
            renderProfileSelect: notify('model'), updateComposerState: notify('composer'), updateSendState: notify('send'),
        },
        chrome: {
            isOpen: () => !opts.closed, syncStreamView: notify('stream'), setStreamingUI: notify('streaming'),
            syncRemindersUI: s => calls.push('reminders:' + s.id), timers: notify('timers'), schedules: notify('schedules'),
            worktree: s => calls.push('worktree:' + s.id), refreshSystemPromptEstimate: force => calls.push('prompt:' + force),
            scope: notify('scope'),
        },
        boot,
    });
    return {activation, projection, selection, list, calls, boot};
}

test('常规新建：原稿先存后释放、先登记后改选、一次写配置/持久化/日志，再展开和同步', () => {
    const {activation, calls, selection, list} = make({id: 'a', messages: [{}]});
    activation.newSession();
    assert.deepEqual(calls, ['session', 'save:a', 'discard:a', 'clear', 'add:new', 'commit:new',
        'cfg', 'load:new', 'persist', 'log:new', 'reveal:new', 'sync', 'focus']);
    assert.equal(selection.activeSessionId(), 'new');
    calls.length = 0;
    activation.newSession();
    assert.equal(list.length, 2);
    assert.deepEqual(calls, ['session', 'load:new', 'clear', 'flash', 'focus']);
});

test('复用当前空会话也作废 B 的迟到补水意图，不覆盖已有输入/附件，不重复发布选择', () => {
    const {activation, calls, selection} = make({id: 'A', workspace: 'd:/A', messages: []}, {typing: true});
    const b = selection.seq.next();
    selection.switchId.set('B');
    activation.newSession();
    assert.equal(selection.seq.isCurrent(b), false);
    assert.equal(selection.switchId.get(), '');
    assert.equal(selection.activeSessionId(), 'A');
    assert.deepEqual(calls, ['session', 'clear', 'flash', 'focus']);
});

test('复用列表空会话仅取可见、同根、常规会话；重绑模型后交给原导航，不抢写选择', () => {
    const others = [{sideOf: 'orig'}, {archivedAt: 5}, {noWorkspace: true}, {_stub: true}, {hidden: true},
        {workspace: 'D:/b'}, {archivedAt: 10}, {updatedAt: 1}, {updatedAt: 2}]
        .map((extra, i) => ({id: String(i), messages: [], workspace: 'D:/a', updatedAt: 99, ...extra}));
    const {activation, calls} = make({id: 'a', messages: [{}]}, {others});
    activation.newSession();
    assert.deepEqual(calls, ['session', 'save:a', 'repin:8', 'clear', 'switch:8:new-session', 'flash', 'focus']);
});

test('工作区双向对齐：沙盒、多根、未就绪、忙；不会擅自把活动文件目录当工作区', async () => {
    for (const extra of [{noWorkspace: true}]) {
        const s = {id: 'a', workspace: '', ...extra};
        const {activation, calls} = make(s);
        assert.equal(activation.adoptWorkspaceSession(), false);
        assert.equal(await activation.syncWorkspaceToSession(s), '');
        assert.equal(s.workspace, '');
        assert.deepEqual(calls, []);
        activation.newSession();
        assert.ok(calls.includes('add:new'));
    }
    const multi = make({id: 'a'}, {multi: true, window: () => assert.fail('不得读取窗口根')});
    assert.equal(multi.activation.adoptWorkspaceSession(), false);
    assert.equal(await multi.activation.syncWorkspaceToSession({id: 'b'}), '');
    for (const opts of [{pending: true}, {busy: true}]) {
        assert.equal(make({id: 'a', workspace: 'D:/b'}, opts).activation.adoptWorkspaceSession(), false);
    }
});

test('窗口对齐：只绑根不改选；跨根优先选当前窗口最近的可见会话，否则登记后新建', () => {
    const unbound = {id: 'a', workspace: ''};
    const bind = make(unbound);
    assert.equal(bind.activation.adoptWorkspaceSession(), false);
    assert.equal(unbound.workspace, 'D:/a');
    assert.deepEqual(bind.calls, ['cfg']);
    const current = {id: 'a', workspace: 'D:/b'};
    const existing = make(current, {others: [{id: 'b', workspace: 'D:/a', _stub: true}, {id: 'c', workspace: 'D:/a', updatedAt: 4, hidden: true}]});
    assert.equal(existing.activation.adoptWorkspaceSession(), true);
    assert.deepEqual(existing.calls, ['commit:b', 'adopt', 'cfg']);
    const create = make(current);
    assert.equal(create.activation.adoptWorkspaceSession(), true);
    assert.deepEqual(create.calls, ['add:new', 'commit:new', 'adopt', 'cfg']);
});

test('会话对齐：已复用或新开外窗均返回 window；旧会话补根只回报 assigned', async () => {
    for (const outcome of ['reused', 'window', 'switched', false]) {
        const {activation, selection} = make({id: 'a'}, {open: (path, id) => {
            assert.equal(path, 'D:/b'); assert.equal(id, 'b'); return outcome;
        }});
        const result = await activation.syncWorkspaceToSession({id: 'b', workspace: 'D:/b'});
        assert.equal(result, outcome === false ? '' : outcome === 'switched' ? 'switched' : 'window');
        assert.equal(selection.activeSessionId(), 'a');
    }
    const s = {id: 'old', workspace: ''};
    assert.equal(await make(s).activation.syncWorkspaceToSession(s), 'assigned');
    assert.equal(s.workspace, 'D:/a');
});

test('启动来源的投影顺序：磁盘才去重/补水/重放，旧存储仍对齐，兜底不猜根；关闭时只画列表与发送状态', () => {
    for (const source of ['disk', 'legacy', 'fallback'] as const) {
        const {projection, calls} = make({id: 'a'}, {closed: true});
        projection.onBootLoaded({source, migrated: 0});
        const common = ['list', 'scope', 'send', 'watch:a'];
        assert.deepEqual(calls, source === 'disk' ? ['dedupe', 'align', ...common, 'hydrate', 'replay']
            : source === 'legacy' ? ['align', ...common] : common);
    }
});

test('启动恢复上次会话：待答的非阻塞提问弹回一次，排在刷新之后、补水重放之前；面板关着也照常', () => {
    // 启动恢复不经过切换（switchTo），卡片记录又只在内存里——不在这里弹回，重启后就等于没问过
    for (const source of ['disk', 'legacy', 'fallback'] as const) {
        const {projection, calls, boot} = make({id: 'a'}, {closed: true});
        boot.reopenPendingAsk = () => { calls.push('reopenAsk'); };
        projection.onBootLoaded({source, migrated: 0});
        const common = ['list', 'scope', 'send', 'watch:a', 'reopenAsk'];
        assert.deepEqual(calls, source === 'disk' ? ['dedupe', 'align', ...common, 'hydrate', 'replay']
            : source === 'legacy' ? ['align', ...common] : common, '启动来源 ' + source);
    }
    // 宿主没有提问卡（不传该端口）：不弹回，其余照常完成启动
    const {projection, calls} = make({id: 'a'});
    projection.onBootLoaded({source: 'disk', migrated: 0});
    assert.ok(!calls.includes('reopenAsk'));
    assert.ok(calls.includes('hydrate') && calls.includes('replay'));
});

test('重读只清除正在看的未读；过期结果不重画，不重排，完整刷新所有会话胶囊再触发淘汰', () => {
    const a = {id: 'a', unread: 'done'}, b = {id: 'b', unread: 'error'};
    const {projection, calls} = make(a, {others: [b]});
    projection.applyLoadedSessions({status: 'stale'});
    assert.deepEqual(calls, []);
    projection.applyLoadedSessions({status: 'replaced'});
    assert.equal(a.unread, '');
    assert.equal(b.unread, 'error');
    assert.deepEqual(calls, ['list', 'model', 'stream', 'messages:true', 'composer', 'streaming', 'reminders:a',
        'timers', 'schedules', 'worktree:a', 'prompt:true', 'evict']);
    make(b, {closed: true}).projection.applyLoadedSessions({status: 'replaced'});
    assert.equal(b.unread, 'error');
});
