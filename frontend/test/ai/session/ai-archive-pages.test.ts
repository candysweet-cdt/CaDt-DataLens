// ai-archive-pages.test.ts —— 归档侧车分页读取的并发语义（B45）。
//
// 缺陷复现（修复前）：两个入口同时读同一会话的下一档时，第二个调用在 `loading` 为真时
// 直接返回 `{loading:true, messages:[]}`，调用方按这个结果算「还剩 N 条」，于是「更多」
// 按钮看起来没反应。现在同一页共享在途 Promise。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIArchivePages, type ArchiveRead} from '../../../src/ai/session/ai-archive-pages.ts';

function fixture(_mid: string, content = ''): ArchiveRead['messages'][number] {
    return {role: 'user', content, ts: 1, _mid};
}

function deferred() {
    let resolve!: (value: ArchiveRead) => void;
    const promise = new Promise<ArchiveRead>((done) => { resolve = done; });
    return {promise, resolve};
}

function makeEnv(overrides = {}) {
    const calls = {read: [], renders: 0};
    const state = {canRead: true, isOpen: true, currentId: 's1', page: null};
    Object.assign(state, overrides);
    const pages = createAIArchivePages({
        readPage: (id, offset, limit) => {
            calls.read.push({id, offset, limit});
            return state.page || Promise.resolve({messages: [], total: 0});
        },
        limits: {pageSize: 100},
        canRead: () => state.canRead,
        sessions: {isOpen: () => state.isOpen, currentId: () => state.currentId},
        ui: {renderMessages: () => { calls.renders += 1; }},
    });
    return {pages, calls, state};
}

test('分页读取：首次按页大小读，total 取「已有 + 磁盘声明」的较大值', async () => {
    const {pages, calls} = makeEnv({page: Promise.resolve({messages: [fixture('a'), fixture('b')], total: 5})});
    const state = await pages.ensure({id: 's1', _archiveSidecarTotal: 5});
    assert.deepEqual(calls.read, [{id: 's1', offset: 0, limit: 100}]);
    assert.equal(state.messages.length, 2);
    assert.equal(state.total, 5);
    assert.equal(state.loading, false);
});

test('并发读同一页：共享在途 Promise，只读一次，两个调用都拿到两条', async () => {
    const gate = deferred();
    const {pages, calls} = makeEnv({page: gate.promise});
    const session = {id: 's1'}; const first = pages.ensure(session);
    const second = pages.ensure(session);
    gate.resolve({messages: [fixture('a'), fixture('b')], total: 2});
    const [a, b] = await Promise.all([first, second]);
    assert.equal(calls.read.length, 1, '第二次调用必须复用在途读取，不能再发一次');
    assert.equal(a.messages.length, 2);
    assert.equal(b.messages.length, 2, '第二个调用不许拿到空快照');
    assert.equal(b.total, 2);
});

test('已读满：不再发读取请求', async () => {
    const {pages, calls} = makeEnv({page: Promise.resolve({messages: [fixture('a')], total: 1})});
    const session = {id: 's1'}; await pages.ensure(session);
    const again = await pages.ensure(session);
    assert.equal(calls.read.length, 1);
    assert.equal(again.messages.length, 1);
});

test('读失败：记录 error 并复位 loading，下次还能重试', async () => {
    let attempt = 0;
    const pages = createAIArchivePages({
        readPage: () => {
            attempt += 1;
            return attempt === 1 ? Promise.reject(new Error('磁盘忙')) : Promise.resolve({messages: [fixture('a')], total: 1});
        },
        limits: {pageSize: 100},
        canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
    });
    const session = {id: 's1'}; const failed = await pages.ensure(session);
    assert.equal(failed.error, '磁盘忙');
    assert.equal(failed.loading, false);
    const retried = await pages.ensure(session);
    assert.equal(retried.messages.length, 1, '失败后必须能重试');
    assert.equal(retried.error, '');
});

test('重绘只在当前会话：后台会话读完不动前台 DOM', async () => {
    const bg = makeEnv({currentId: 'other'});
    await bg.pages.ensure({id: 's1'});
    assert.equal(bg.calls.renders, 0);

    const fg = makeEnv();
    await fg.pages.ensure({id: 's1'});
    assert.equal(fg.calls.renders, 1);

    const closed = makeEnv({isOpen: false});
    await closed.pages.ensure({id: 's1'});
    assert.equal(closed.calls.renders, 0);
});

test('后端没有归档读取能力：返回 null 且不建缓存', async () => {
    const {pages, calls} = makeEnv({canRead: false});
    assert.equal(await pages.ensure({id: 's1'}), null);
    assert.equal(calls.read.length, 0);
    assert.equal(pages.stateOf('s1'), undefined);
});

test('drop：整理把归档搬走后整键作废', async () => {
    const {pages} = makeEnv({page: Promise.resolve({messages: [fixture('a')], total: 1})});
    const session = {id: 's1'}; await pages.ensure(session);
    assert.ok(pages.stateOf('s1'));
    pages.drop('s1');
    assert.equal(pages.stateOf('s1'), undefined);
});

// ---------- fillAll：打开会话时整段重放压缩前原文 ----------

test('fillAll：逐页读到底，中途不重绘、读完只重绘一次', async () => {
    const calls: any[] = [];
    let renders = 0;
    const all = [fixture('a'), fixture('b'), fixture('c'), fixture('d'), fixture('e')];
    const pages = createAIArchivePages({
        readPage: (id, offset, limit) => {
            calls.push({offset, limit});
            return Promise.resolve({messages: all.slice(offset, offset + limit), total: all.length});
        },
        limits: {pageSize: 2},
        canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => { renders += 1; }},
    });
    const state = await pages.fillAll({id: 's1', _archiveSidecarTotal: 5});
    assert.equal(state.messages.length, 5, '整段读回，不是只读第一页');
    assert.equal(calls.length, 3);
    assert.equal(renders, 1, '中间页不重绘，读完统一次');
});

test('fillAll：后端不再吐出更多时停手，且不会每次重绘都再打后端', async () => {
    let reads = 0;
    const pages = createAIArchivePages({
        readPage: () => {
            reads += 1;
            // total 虚高（99）但第二页返回空：旧后端 / 索引失配的典型形态
            return Promise.resolve({messages: reads === 1 ? [fixture('a')] : [], total: 99});
        },
        limits: {pageSize: 100},
        canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
    });
    const session = {id: 's1', _archiveSidecarTotal: 99};
    const state = await pages.fillAll(session);
    assert.equal(state.messages.length, 1);
    assert.equal(reads, 2, '一页有增量 + 一页空，立即停');
    // 消息流再次重绘还会问一次 fillAll：必须立刻返回，不再打后端
    await pages.fillAll(session);
    assert.equal(reads, 2);
});

test('fillAll：读失败不抛错，自动回放不再反复重试（手动读取仍可重试）', async () => {
    let reads = 0;
    const pages = createAIArchivePages({
        readPage: () => { reads += 1; return Promise.reject(new Error('磁盘忙')); },
        limits: {pageSize: 100},
        canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
    });
    const session = {id: 's1'};
    const state = await pages.fillAll(session);
    assert.equal(state.error, '磁盘忙');
    await pages.fillAll(session);
    assert.equal(reads, 1, '自动回放失败后不再自动重试');
    // 手动「读取更多」走 ensure：仍会重试（失败态允许重试）
    await pages.ensure(session);
    assert.equal(reads, 2);
});

test('drop fences old fills, including after the same ID opens as a different object', async () => {
    const first = deferred();
    const second = deferred();
    let reads = 0;
    const pages = createAIArchivePages({
        readPage: () => (++reads === 1 ? first.promise : second.promise),
        limits: {pageSize: 2}, canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
    });
    const pending = pages.fillAll({id: 's1', _archiveSidecarTotal: 2});
    await Promise.resolve();
    pages.drop('s1');
    const current = pages.fillAll({id: 's1', _archiveSidecarTotal: 2});
    second.resolve({messages: [fixture('n1'), fixture('n2')], total: 2});
    await current;
    first.resolve({messages: [fixture('old')], total: 2});
    assert.equal(await pending, null);
    assert.deepEqual(pages.stateOf('s1')?.messages.map(msg => msg._mid), ['n1', 'n2']);
    assert.equal(reads, 2, 'an invalidated fill must not issue a second IPC');
});

test('invalidated request holds the IPC slot until the actual reply', async () => {
    const a = deferred();
    const b = deferred();
    let reads = 0;
    const pages = createAIArchivePages({
        readPage: () => (++reads === 1 ? a.promise : b.promise),
        limits: {pageSize: 2}, canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 'visible'},
        ui: {renderMessages: () => {}},
    });
    const old1 = pages.ensure({id: 'old1'});
    const old2 = pages.ensure({id: 'old2'});
    await Promise.resolve();
    pages.drop('old1');
    pages.drop('old2');
    const current = pages.ensure({id: 'visible'});
    assert.equal(reads, 2, 'invalidated IPC is still running and must count');
    a.resolve({messages: [], total: 0});
    b.resolve({messages: [], total: 0});
    await Promise.all([old1, old2, current]);
    assert.equal(reads, 3);
});

test('invalidation does not mark a newer fill as already complete or render for it', async () => {
    const gate = deferred();
    let reads = 0;
    let paints = 0;
    const pages = createAIArchivePages({
        readPage: () => (++reads === 1 ? gate.promise : Promise.resolve({messages: [fixture('new')], total: 1})),
        limits: {pageSize: 100}, canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => { paints++; }},
    });
    const old = pages.fillAll({id: 's1', _archiveSidecarTotal: 9});
    await Promise.resolve();
    pages.drop('s1');
    gate.resolve({messages: [fixture('old')], total: 1});
    await old;
    const current = await pages.fillAll({id: 's1', _archiveSidecarTotal: 1});
    assert.equal(current?.messages[0]?._mid, 'new');
    assert.equal(paints, 1);
    assert.equal(reads, 2);
});

test('generation replacement restarts from zero, never mixes older event offsets or same-ID bodies', async () => {
    const offsets: number[] = [];
    let attempts = 0;
    const archive = createAIArchivePages({
        limits: {pageSize: 1}, canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
        readPage: async (_id, offset) => {
            offsets.push(offset);
            attempts++;
            if (attempts === 1) return {messages: [fixture('old')], total: 4, nextOffset: 2, complete: false, generation: 'old'};
            if (attempts === 2) return {messages: [fixture('stale-offset')], total: 3, nextOffset: 3, complete: true, generation: 'new'};
            return {messages: [fixture(offset ? 'second' : 'first')], total: 3, nextOffset: offset ? 3 : 2,
                complete: offset !== 0, generation: 'new'};
        },
    });
    const session = {id: 's1', _archiveSidecarTotal: 4};
    const state = await archive.fillAll(session);
    assert.deepEqual(offsets, [0, 2, 0, 2]);
    assert.equal(state?.complete, true, '事件游标到 EOF，即使一页可显示消息数不同');
    assert.deepEqual(state?.messages.map(x => x._mid), ['first', 'second']);
    assert.equal(archive.stateOf({id: 's1', _archiveSidecarTotal: 4}), undefined, '不展示同 ID 老实例');
});

test('consumer keeps a resolved page when its cache entry is reclaimed after a fast switch', async () => {
    let current = 's1';
    const result = deferred();
    const pages = createAIArchivePages({
        canRead: () => true, limits: {pageSize: 2, cacheBytes: 1},
        sessions: {isOpen: () => true, currentId: () => current, canEvict: () => true},
        ui: {renderMessages: () => {}}, readPage: () => result.promise,
    });
    const s = {id: 's1'};
    const pending = pages.ensure(s);
    current = 'other';
    result.resolve({messages: [fixture('a', 'whole page')], total: 1});
    const state = await pending;
    assert.equal(pages.stateOf(s), undefined, '冷页已从缓存回收');
    assert.equal(state?.messages[0]?.content, 'whole page', '真实消费者拿到完整结果');
});
