// ai-archive-pages.test.ts —— 归档侧车分页读取的并发语义（B45）。
//
// 缺陷复现（修复前）：两个入口同时读同一会话的下一档时，第二个调用在 `loading` 为真时
// 直接返回 `{loading:true, messages:[]}`，调用方按这个结果算「还剩 N 条」，于是「更多」
// 按钮看起来没反应。现在同一页共享在途 Promise。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIArchivePages} from '../../../src/ai/session/ai-archive-pages.ts';

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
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
        pageSize: 100,
        canRead: () => state.canRead,
        sessions: {isOpen: () => state.isOpen, currentId: () => state.currentId},
        ui: {renderMessages: () => { calls.renders += 1; }},
    });
    return {pages, calls, state};
}

test('分页读取：首次按页大小读，total 取「已有 + 磁盘声明」的较大值', async () => {
    const {pages, calls} = makeEnv({page: Promise.resolve({messages: [{_mid: 'a'}, {_mid: 'b'}], total: 5})});
    const state = await pages.ensure({id: 's1', _archiveSidecarTotal: 5});
    assert.deepEqual(calls.read, [{id: 's1', offset: 0, limit: 100}]);
    assert.equal(state.messages.length, 2);
    assert.equal(state.total, 5);
    assert.equal(state.loading, false);
});

test('并发读同一页：共享在途 Promise，只读一次，两个调用都拿到两条', async () => {
    const gate = deferred();
    const {pages, calls} = makeEnv({page: gate.promise});
    const first = pages.ensure({id: 's1'});
    const second = pages.ensure({id: 's1'});
    gate.resolve({messages: [{_mid: 'a'}, {_mid: 'b'}], total: 2});
    const [a, b] = await Promise.all([first, second]);
    assert.equal(calls.read.length, 1, '第二次调用必须复用在途读取，不能再发一次');
    assert.equal(a.messages.length, 2);
    assert.equal(b.messages.length, 2, '第二个调用不许拿到空快照');
    assert.equal(b.total, 2);
});

test('已读满：不再发读取请求', async () => {
    const {pages, calls} = makeEnv({page: Promise.resolve({messages: [{_mid: 'a'}], total: 1})});
    await pages.ensure({id: 's1'});
    const again = await pages.ensure({id: 's1'});
    assert.equal(calls.read.length, 1);
    assert.equal(again.messages.length, 1);
});

test('读失败：记录 error 并复位 loading，下次还能重试', async () => {
    let attempt = 0;
    const pages = createAIArchivePages({
        readPage: () => {
            attempt += 1;
            return attempt === 1 ? Promise.reject(new Error('磁盘忙')) : Promise.resolve({messages: [{_mid: 'a'}], total: 1});
        },
        pageSize: 100,
        canRead: () => true,
        sessions: {isOpen: () => true, currentId: () => 's1'},
        ui: {renderMessages: () => {}},
    });
    const failed = await pages.ensure({id: 's1'});
    assert.equal(failed.error, '磁盘忙');
    assert.equal(failed.loading, false);
    const retried = await pages.ensure({id: 's1'});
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
    const {pages} = makeEnv({page: Promise.resolve({messages: [{_mid: 'a'}], total: 1})});
    await pages.ensure({id: 's1'});
    assert.ok(pages.stateOf('s1'));
    pages.drop('s1');
    assert.equal(pages.stateOf('s1'), undefined);
});

// ---------- fillAll：打开会话时整段重放压缩前原文 ----------

test('fillAll：逐页读到底，中途不重绘、读完只重绘一次', async () => {
    const calls: any[] = [];
    let renders = 0;
    const all = [{_mid: 'a'}, {_mid: 'b'}, {_mid: 'c'}, {_mid: 'd'}, {_mid: 'e'}];
    const pages = createAIArchivePages({
        readPage: (id, offset, limit) => {
            calls.push({offset, limit});
            return Promise.resolve({messages: all.slice(offset, offset + limit), total: all.length});
        },
        pageSize: 2,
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
            return Promise.resolve({messages: reads === 1 ? [{_mid: 'a'}] : [], total: 99});
        },
        pageSize: 100,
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
        pageSize: 100,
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
