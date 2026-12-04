// ai-session-virgin.test.mjs —— 空会话判定 / 存量去重 / 切走即删（B42）。
//
// 三条规则原先只能靠源码切片断言。搬进 session/ai-session-virgin.ts 后可以真跑：
// 懒加载占位不能被当成空会话、临时会话的默认标题要认、同工作区只留最新一个、
// 切走只删「正在看的那个」空会话，并且删之前先把草稿转存。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionVirgin} from '../../../src/ai/session/ai-session-virgin.ts';

function makeEnv(overrides = {}) {
    const calls = {
        removed: [], removedWhere: 0, cleaned: [], stash: [], dropped: [], persisted: 0,
        rendered: 0, storeRemove: [], errors: [], activeSet: [], busy: 0,
    };
    const state = {
        list: [],
        current: null,
        activeId: '',
        useDisk: true,
        busy: false,
        turnStarting: false,
        compact: false,
    };
    Object.assign(state, overrides);

    const virgin = createAISessionVirgin({
        sessions: {
            list: () => state.list,
            current: () => state.current,
            activeId: () => state.activeId,
            setActiveId: (id) => { calls.activeSet.push(id); state.activeId = id; },
        },
        registry: {
            remove: (session) => calls.removed.push(session.id),
            removeWhere: (predicate) => { calls.removedWhere += 1; state.list = state.list.filter((s) => !predicate(s)); },
        },
        busy: {
            isBusy: () => state.busy,
            turnStarting: () => state.turnStarting,
            compactPreparing: () => state.compact,
        },
        drafts: {
            stash: (session) => calls.stash.push(session.id),
            drop: (id) => calls.dropped.push(id),
        },
        cleanup: {
            approvalRules: (id) => calls.cleaned.push('approvalRules:' + id),
            modelNotes: (id) => calls.cleaned.push('modelNotes:' + id),
            prompt: (id) => calls.cleaned.push('prompt:' + id),
            queue: (id) => calls.cleaned.push('queue:' + id),
            mailbox: (id) => calls.cleaned.push('mailbox:' + id),
            subAgentRecords: (id) => calls.cleaned.push('subAgentRecords:' + id),
            composerDraft: (id) => calls.cleaned.push('composerDraft:' + id),
        },
        store: {
            useDisk: () => state.useDisk,
            remove: (id) => { calls.storeRemove.push(id); return Promise.resolve(); },
            onError: (error) => calls.errors.push(error),
        },
        persist: {sessions: () => { calls.persisted += 1; }},
        ui: {renderList: () => { calls.rendered += 1; }},
        workspace: {pathOf: (session) => session.workspace || '', keyOf: (path) => path},
    });
    return {virgin, calls, state};
}

const emptySession = (id, extra = {}) => ({id, title: '新会话', messages: [], todos: [], changes: [], reminders: [], updatedAt: 1, ...extra});

test('空会话判定：默认标题 + 无内容才算没动过', () => {
    const {virgin} = makeEnv();
    assert.equal(virgin.isVirgin(emptySession('a')), true);
    assert.equal(virgin.isVirgin(emptySession('a', {title: ''})), true, '空标题也算默认');
    assert.equal(virgin.isVirgin(null), false);
});

test('空会话判定：有消息 / 待办 / 变更 / 提醒 / 摘要 都不算', () => {
    const {virgin} = makeEnv();
    assert.equal(virgin.isVirgin(emptySession('a', {messages: [{}]})), false);
    assert.equal(virgin.isVirgin(emptySession('a', {todos: [{}]})), false);
    assert.equal(virgin.isVirgin(emptySession('a', {changes: [{}]})), false);
    assert.equal(virgin.isVirgin(emptySession('a', {reminders: [{}]})), false);
    assert.equal(virgin.isVirgin(emptySession('a', {summary: 'x'})), false);
    assert.equal(virgin.isVirgin(emptySession('a', {title: '真实标题'})), false);
});

test('空会话判定：懒加载占位不算（正文只是还没读）', () => {
    const {virgin} = makeEnv();
    assert.equal(virgin.isVirgin(emptySession('a', {_stub: true})), false);
});

test('空会话判定：归档会话不算', () => {
    const {virgin} = makeEnv();
    assert.equal(virgin.isVirgin(emptySession('a', {archivedAt: 123})), false);
});

test('空会话判定：临时会话的默认标题「临时会话」也认，但只对真临时会话', () => {
    const {virgin} = makeEnv();
    assert.equal(virgin.isVirgin(emptySession('a', {title: '临时会话', temp: true})), true);
    assert.equal(virgin.isVirgin(emptySession('a', {title: '临时会话', temp: false})), false,
        '标题撞名的普通会话不能当成没动过，否则切走会被静默删掉');
});

test('去重：少于两个空会话时不动', () => {
    const {virgin, calls, state} = makeEnv();
    state.list = [emptySession('a')];
    virgin.dedupe();
    assert.equal(calls.removedWhere, 0);
    assert.equal(calls.persisted, 0);
});

test('去重：同工作区只留最新一个', () => {
    const {virgin, calls, state} = makeEnv();
    state.list = [
        emptySession('old', {workspace: '/repo/a', updatedAt: 1}),
        emptySession('new', {workspace: '/repo/a', updatedAt: 9}),
    ];
    virgin.dedupe();
    assert.deepEqual(state.list.map((s) => s.id), ['new']);
    assert.equal(calls.persisted, 1);
    assert.equal(calls.rendered, 1);
});

test('去重：正在看的会话优先保留（即使更旧）', () => {
    const {virgin, state} = makeEnv();
    const viewing = emptySession('viewing', {workspace: '/repo/a', updatedAt: 1});
    state.list = [viewing, emptySession('newer', {workspace: '/repo/a', updatedAt: 9})];
    state.current = viewing;
    virgin.dedupe();
    assert.deepEqual(state.list.map((s) => s.id), ['viewing'], '当前会话被删掉会让视图落到别的会话上');
});

test('去重：不同工作区各留一个', () => {
    const {virgin, state} = makeEnv();
    state.list = [
        emptySession('a1', {workspace: '/repo/a', updatedAt: 1}),
        emptySession('a2', {workspace: '/repo/a', updatedAt: 2}),
        emptySession('b1', {workspace: '/repo/b', updatedAt: 3}),
    ];
    virgin.dedupe();
    assert.deepEqual(state.list.map((s) => s.id).sort(), ['a2', 'b1']);
});

test('去重：无工作区会话用独立哨兵，不与同名工作区混组', () => {
    const {virgin, state} = makeEnv();
    state.list = [
        emptySession('noWs', {noWorkspace: true, workspace: '', updatedAt: 5}),
        emptySession('real', {workspace: '__no_workspace__', updatedAt: 1}),
    ];
    virgin.dedupe();
    assert.equal(state.list.length, 2, '两个不同来源的空会话不能互相顶掉');
});

test('去重：剔掉当前 activeId 指向的会话后要改指列表第一条', () => {
    const {virgin, calls, state} = makeEnv();
    state.list = [
        emptySession('keep', {workspace: '/repo/a', updatedAt: 9}),
        emptySession('gone', {workspace: '/repo/a', updatedAt: 1}),
    ];
    state.activeId = 'gone';
    virgin.dedupe();
    assert.deepEqual(calls.activeSet, ['keep']);
});

test('切走即删：不在内存表里的对象一律不碰（磁盘重读已替换）', () => {
    const {virgin, calls, state} = makeEnv();
    const stale = emptySession('a');
    state.list = [emptySession('a')];
    assert.equal(virgin.discardIfVirgin(stale), false);
    assert.equal(calls.removed.length, 0);
});

test('切走即删：不是「正在看的那个」会话就不删', () => {
    const {virgin, calls, state} = makeEnv();
    const other = emptySession('b');
    state.list = [other];
    state.activeId = 'a';
    assert.equal(virgin.discardIfVirgin(other), false);
    assert.equal(calls.removed.length, 0);
});

test('切走即删：非空会话 / 支线 / 生成中 / 起轮中 / 压缩中 都不删', () => {
    const cases = [
        {name: '非空', session: emptySession('a', {messages: [{}]})},
        {name: '支线', session: emptySession('a', {sideOf: 'parent'})},
    ];
    for (const item of cases) {
        const {virgin, state} = makeEnv();
        state.list = [item.session];
        state.activeId = 'a';
        assert.equal(virgin.discardIfVirgin(item.session), false, item.name + ' 不该被删');
    }
    for (const flag of ['busy', 'turnStarting', 'compact']) {
        const {virgin, state} = makeEnv();
        const session = emptySession('a');
        state.list = [session];
        state.activeId = 'a';
        state[flag] = true;
        assert.equal(virgin.discardIfVirgin(session), false, flag + ' 时不该被删');
    }
});

test('切走即删：先转存草稿，再按七项清理收尾，最后走磁盘删除', () => {
    const {virgin, calls, state} = makeEnv();
    const session = emptySession('a');
    state.list = [session];
    state.activeId = 'a';
    assert.equal(virgin.discardIfVirgin(session), true);
    assert.deepEqual(calls.stash, ['a'], '草稿必须先转存到工作区槽');
    assert.deepEqual(calls.removed, ['a']);
    assert.deepEqual(calls.cleaned.sort(), [
        'approvalRules:a', 'composerDraft:a', 'mailbox:a', 'modelNotes:a',
        'prompt:a', 'queue:a', 'subAgentRecords:a',
    ]);
    assert.deepEqual(calls.storeRemove, ['a']);
    assert.equal(calls.persisted, 0, '磁盘模式不需要重写全量快照');
});

test('切走即删：legacy 模式重写全量快照，不调 store.remove', () => {
    const {virgin, calls, state} = makeEnv();
    const session = emptySession('a');
    state.list = [session];
    state.activeId = 'a';
    state.useDisk = false;
    assert.equal(virgin.discardIfVirgin(session), true);
    assert.deepEqual(calls.storeRemove, []);
    assert.equal(calls.persisted, 1, '旧缓存只有整包重写才能让会话真的消失');
});
