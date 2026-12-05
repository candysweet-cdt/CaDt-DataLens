// ai-session-merge.test.ts —— 磁盘全量重读与内存会话的合并（元数据保活）纯函数测试。
//
// 背景：打开面板触发的 loadAll 会把所有会话正文重放一遍（秒级），这段窗口里用户改名 /
// 置顶 / 归档 / 改分组 / 清未读只写内存，等 next 到达时被磁盘版本整份覆盖。判定依据是
// store 在 writeMetaIfChanged 里打的 `_metaWrittenAt`：只有「本轮读盘开始之后」被本窗口
// 写过的会话才保留内存 meta，正文基线一律用磁盘的。
import test from 'node:test';
import assert from 'node:assert/strict';

import {mergeLoadedSessions, overlayHydrated} from '../../../src/ai/session/ai-session-merge.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';

const metaOf = (session) => buildSessionMeta(session);

// 说明：src 的 mergeLoadedSessions 返回类型标成 Array<object>（比实际窄的对象字面量宽），
// 测试要读 title / pinned / messages 这些字段，所以在接收变量上标 any；断言内容一处未改。
function memorySession(over: any = {}) {
    return Object.assign({
        id: 's1',
        title: '内存标题',
        pinned: true,
        group: '内存分组',
        unread: '',
        archivedAt: 0,
        workspace: 'D:/w',
        scope: 'edit',
        messages: [{role: 'user', content: 'm1', _mid: 'mid1'}],
        archived: [],
        _mids: ['mid1'],
        _metaWrittenAt: 2000,
    }, over || {});
}

function diskSession(over: any = {}) {
    return Object.assign({
        id: 's1',
        title: '磁盘标题',
        pinned: false,
        group: '',
        unread: 'done',
        archivedAt: 0,
        workspace: 'D:/w',
        scope: 'read',
        messages: [{role: 'user', content: 'm1', _mid: 'mid1'}, {role: 'assistant', content: 'a1', _mid: 'mid2'}],
        archived: [],
        _mids: ['mid1', 'mid2'],
    }, over || {});
}

test('读盘开始之后写过 meta 的会话：保留内存元数据', () => {
    const memory = [memorySession()];
    // mergeLoadedSessions 的返回类型标成 Array<object>（见文件头说明），读字段的接收变量一律标 any。
    const next: any = mergeLoadedSessions(memory, [diskSession()], {readStartedAt: 1000, metaOf});
    assert.equal(next[0].title, '内存标题');
    assert.equal(next[0].pinned, true);
    assert.equal(next[0].group, '内存分组');
    assert.equal(next[0].unread, '', '刚清掉的未读不能被磁盘版本复活');
});

test('读盘开始之前写的（或从没写过）：用磁盘版本（不能回滚另一窗口的改动）', () => {
    // 同一条 mergeLoadedSessions（返回 Array<object>）：读 title 的接收变量标 any。
    const tooEarly: any = mergeLoadedSessions([memorySession({_metaWrittenAt: 500})], [diskSession()], {readStartedAt: 1000, metaOf});
    assert.equal(tooEarly[0].title, '磁盘标题');
    const never: any = mergeLoadedSessions([memorySession({_metaWrittenAt: 0})], [diskSession()], {readStartedAt: 1000, metaOf});
    assert.equal(never[0].title, '磁盘标题');
});

test('正文派生字段一律用磁盘：条数 / 时间键 / schema 版本', () => {
    const memory = [memorySession()];
    const disk = diskSession();
    disk.messageCount = 2;
    disk.archivedCount = 0;
    disk.turnTs = 111;
    disk.endTs = 222;
    disk.v = 1;
    const next: any = mergeLoadedSessions(memory, [disk], {readStartedAt: 1000, metaOf});
    assert.equal(next[0].messageCount, 2, '正文条数以磁盘重放结果为准（内存可能落后）');
    assert.equal(next[0].turnTs, 111);
    assert.equal(next[0].endTs, 222);
    assert.equal(next[0].v, 1);
});

test('正文与写入基线不被内存污染（messages / _mids 保持磁盘版本）', () => {
    const memory = [memorySession()];
    const disk = diskSession();
    const next: any = mergeLoadedSessions(memory, [disk], {readStartedAt: 1000, metaOf});
    assert.equal(next[0].messages.length, 2, '磁盘正文更权威');
    assert.deepEqual(next[0]._mids, ['mid1', 'mid2']);
});

test('磁盘上没有的会话不受影响（别处删了就不复活）', () => {
    const memory = [memorySession({id: 'gone'})];
    const next: any = mergeLoadedSessions(memory, [diskSession({id: 's1'})], {readStartedAt: 1000, metaOf});
    assert.deepEqual(next.map((s) => s.id), ['s1']);
});

test('缺 metaOf 时原样返回（防御：调用方漏传不能崩）', () => {
    const disk = diskSession();
    const next: any = mergeLoadedSessions([memorySession()], [disk], {readStartedAt: 1000});
    assert.equal(next[0], disk);
    assert.equal(next[0].title, '磁盘标题');
});

test('空输入安全', () => {
    assert.deepEqual(mergeLoadedSessions([], [], {readStartedAt: 1, metaOf}), []);
    assert.deepEqual(mergeLoadedSessions(null, [diskSession()], {readStartedAt: 1, metaOf}).length, 1);
});

// ---------- overlayHydrated：磁盘 meta 与内存已水合会话对齐 ----------
// 场景：reloadStoredAIState 以前 loadAll 把 550 个会话正文全读进内存（638 MB 磁盘 →
// 约 3 GB JS 对象）。改成「只读 meta（toStubs）+ 保留已水合会话正文」后，打开面板不再
// 全量水合；正文同步仍由 handleResourceChange → reloadSession 单会话负责。

function stubOf(over: any = {}) {
    return Object.assign({
        id: 's1',
        title: '磁盘标题',
        pinned: false,
        group: '',
        unread: 'done',
        scope: 'read',
        _stub: true,
        _metaDisk: {id: 's1', title: '磁盘标题'},
        _metaSig: 'disk-sig',
        _msgCount: 40,
        _archivedCount: 0,
        _turnTs: 11,
        _endTs: 22,
        messages: [],
        archived: [],
    }, over || {});
}

test('overlayHydrated：已水合会话保留内存对象（正文不动），只同步磁盘 meta', () => {
    const live = memorySession({title: '内存标题', pinned: true, group: '内存分组', _metaWrittenAt: 500});
    const stub = stubOf();
    const out = overlayHydrated([live], [stub], {readStartedAt: 1000});
    assert.equal(out[0], live, '同一对象：正文与索引原地保留，不新建');
    assert.equal(out[0].messages.length, 1, '正文不能被空 stub 顶掉');
    // 本轮读盘开始「之前」写过的 meta：以磁盘为准（别处可能改过）
    assert.equal(out[0].title, '磁盘标题');
    assert.equal(out[0].pinned, false);
    assert.equal(out[0].scope, 'read');
    assert.equal(out[0]._metaDisk, stub._metaDisk, '磁盘基线跟磁盘走');
    assert.equal(out[0]._metaSig, 'disk-sig');
    assert.equal(out[0]._stub, undefined, '不能把已水合会话打回占位');
});

test('overlayHydrated：本轮读盘开始之后写过的 meta 保留内存版本', () => {
    const live = memorySession({title: '刚改的标题', pinned: true, _metaWrittenAt: 2000});
    const out = overlayHydrated([live], [stubOf()], {readStartedAt: 1000});
    assert.equal(out[0].title, '刚改的标题');
    assert.equal(out[0].pinned, true);
    // 但磁盘基线仍然跟磁盘（下一次 writeMetaIfChanged 用它判「改过没有」）
    assert.equal(out[0]._metaSig, 'disk-sig');
});

test('overlayHydrated：正文派生键不被磁盘 meta 覆盖', () => {
    const live = memorySession();
    const out = overlayHydrated([live], [stubOf()], {readStartedAt: 1000});
    // stub 上的 _msgCount / _turnTs / _endTs 是占位缓存，绝不能盖到已水合会话上
    assert.equal(out[0]._msgCount, undefined);
    assert.equal(out[0]._turnTs, undefined);
    assert.equal(out[0]._endTs, undefined);
});

test('overlayHydrated：内存没有 / 内存也是占位时直接用磁盘 stub（不读正文）', () => {
    const stub = stubOf();
    assert.equal(overlayHydrated([], [stub], {readStartedAt: 1})[0], stub);
    const memoryStub = stubOf({_stub: true});
    assert.equal(overlayHydrated([memoryStub], [stub], {readStartedAt: 1})[0], stub);
});

test('overlayHydrated：顺序以磁盘 stub 列表为准（磁盘删掉的会话不复活）', () => {
    const a = memorySession({id: 'a'});
    const b = memorySession({id: 'b'});
    const out = overlayHydrated([a, b], [stubOf({id: 'a'})], {readStartedAt: 1});
    assert.deepEqual(out.map((s) => s.id), ['a']);
});

test('overlayHydrated：空输入安全', () => {
    assert.deepEqual(overlayHydrated([], [], {}), []);
    assert.deepEqual(overlayHydrated(null, [stubOf()], {}).length, 1);
});

