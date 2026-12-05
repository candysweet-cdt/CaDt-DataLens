// ai-session-registry.test.ts —— 会话注册表的行为测试。
//
// 这个模块是「sessions 数组的唯一写入口」的第一块砖（方案见
// docs/finished-plans/ai-panel-session-registry.md）。它的价值全在语义细节上：
// 「没命中就不写」「不自动去重」「读返回活引用」这三条如果实现走样，
// 现有 21 个写点的行为就会跟着变，而那种变化在源码切片断言里看不见。
//
// 造宿主用真实的 let + get/set 闭包，而不是 jest 风格的 spy——因为要验证的正是
// 「经 set 回写」这个契约，用假 set 测不出「原地改」和「整体替换」的区别。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionRegistry} from '../../../src/ai/session/ai-session-registry.ts';

/** 造一个和 ai-panel 里同形态的宿主：let 数组 + get/set 闭包。 */
function makeHost(initial = []) {
    let sessions = initial;
    const changes = [];
    const deps = {
        get: () => sessions,
        set: (next) => { sessions = next; },
        onChanged: (info) => { changes.push(info); },
    };
    return {
        registry: createSessionRegistry(deps),
        deps,
        changes,
        raw: () => sessions,
        /** 交换底层数组（模拟宿主自己赋值，用来验证注册表读的是活引用而不是快照）。 */
        swapTo: (next) => { sessions = next; },
    };
}

const s = (id, extra = {}) => ({id, title: 'T' + id, messages: [], ...extra});

// ---------- 构造期约定 ----------

test('构造：缺 get / set 直接抛错（漏传会让所有增删静默变成空操作）', () => {
    // 缺参是这条用例的被测点（构造期必须抛错）→ 非法 deps 按 any 传入
    assert.throws(() => createSessionRegistry({} as any), /deps\.get 与 deps\.set/);
    assert.throws(() => createSessionRegistry({get: () => []} as any), /deps\.get 与 deps\.set/);
    assert.throws(() => createSessionRegistry(null), /deps\.get 与 deps\.set/);
});

test('构造：onChanged 可选，不传也能正常增删', () => {
    let sessions = [];
    const registry = createSessionRegistry({get: () => sessions, set: (v) => { sessions = v; }});
    registry.add(s('a'));
    assert.equal(sessions.length, 1);
});

// ---------- 读：活引用与查找 ----------

test('读：list 返回**活引用**——宿主换掉底层数组后，下次读拿到新的那个', () => {
    const host = makeHost([s('a')]);
    assert.deepEqual(host.registry.list().map((x) => x.id), ['a']);

    host.swapTo([s('b'), s('c')]);
    assert.deepEqual(host.registry.list().map((x) => x.id), ['b', 'c'],
        '不能缓存数组快照，否则冷启动 / 热重读后读到旧数据');
});

test('读：list 返回的就是宿主那个数组本身（19 处调用点依赖数组身份）', () => {
    const host = makeHost([s('a')]);
    assert.equal(host.registry.list(), host.raw());
});

test('读：get 返回非数组时读成空列表，不抛错', () => {
    let sessions = null;
    const registry = createSessionRegistry({get: () => sessions, set: (v) => { sessions = v; }});
    assert.deepEqual(registry.list(), []);
    assert.equal(registry.count(), 0);
    assert.equal(registry.byId('a'), null);
});

test('byId：命中返回对象本身，未命中 / 空 id 返回 null（不用 undefined）', () => {
    const host = makeHost([s('a'), s('b')]);
    assert.equal(host.registry.byId('b').id, 'b');
    assert.equal(host.registry.byId('zzz'), null);
    assert.equal(host.registry.byId(''), null);
    assert.equal(host.registry.byId(null), null);
});

test('byId：列表里混进 null 条目也不炸（磁盘脏数据兜底）', () => {
    const host = makeHost([null, s('a')]);
    assert.equal(host.registry.byId('a').id, 'a');
    assert.equal(host.registry.byId('zzz'), null);
});

test('has：按对象身份判断，不是按 id', () => {
    const target = s('a');
    const host = makeHost([target]);
    assert.equal(host.registry.has(target), true);
    assert.equal(host.registry.has(s('a')), false, '同 id 的另一个对象不在列表里');
});

test('count：跟随宿主数组长度', () => {
    const host = makeHost([s('a'), s('b')]);
    assert.equal(host.registry.count(), 2);
    host.swapTo([]);
    assert.equal(host.registry.count(), 0);
});

// ---------- 写：add ----------

test('add：追加到末尾，并经 set 回写（不是原地 push）', () => {
    const host = makeHost([s('a')]);
    const before = host.raw();

    host.registry.add(s('b'));

    assert.deepEqual(host.raw().map((x) => x.id), ['a', 'b']);
    assert.notEqual(host.raw(), before, '走整体替换：原地 push 会让「写」有两套语义');
    assert.equal(before.length, 1, '旧数组不被改动');
});

test('add：**不自动去重**（现有 11 处 push 都没去重，擅自加会改掉既有行为）', () => {
    const target = s('a');
    const host = makeHost([target]);
    host.registry.add(target);
    assert.equal(host.raw().length, 2);
});

test('add：options.at 指定插入位置；越界或负值按追加处理', () => {
    const host = makeHost([s('a'), s('c')]);
    host.registry.add(s('b'), {at: 1});
    assert.deepEqual(host.raw().map((x) => x.id), ['a', 'b', 'c']);

    host.registry.add(s('d'), {at: 99});
    assert.deepEqual(host.raw().map((x) => x.id), ['a', 'b', 'c', 'd']);

    host.registry.add(s('e'), {at: -3});
    assert.deepEqual(host.raw().map((x) => x.id), ['a', 'b', 'c', 'd', 'e']);
});

test('add：空值不加也不写（返回当前列表，不触发 onChanged）', () => {
    const host = makeHost([s('a')]);
    host.registry.add(null);
    assert.equal(host.raw().length, 1);
    assert.equal(host.changes.length, 0);
});

// ---------- 写：removeById / removeWhere / remove ----------

test('removeById：命中则移除；未命中不写、不通知', () => {
    const host = makeHost([s('a'), s('b')]);

    host.registry.removeById('a');
    assert.deepEqual(host.raw().map((x) => x.id), ['b']);
    assert.equal(host.changes.length, 1);

    host.registry.removeById('zzz');
    assert.equal(host.changes.length, 1, '没命中就不该触发 onChanged（否则宿主白白重渲染）');
});

test('removeById：空 id 直接返回当前列表，不做任何写', () => {
    const host = makeHost([s('a')]);
    host.registry.removeById('');
    host.registry.removeById(null);
    assert.equal(host.raw().length, 1);
    assert.equal(host.changes.length, 0);
});

test('removeWhere：批量移除（清空 / 丢弃一组会话）', () => {
    const host = makeHost([s('a'), s('b'), s('c')]);

    host.registry.removeWhere((x) => x.id !== 'b');

    assert.deepEqual(host.raw().map((x) => x.id), ['b'], '只留下不符合条件的那个');
});

test('removeWhere：没有一条命中时不写（批量删除的空转保护）', () => {
    const host = makeHost([s('a')]);
    host.registry.removeWhere(() => false);
    assert.equal(host.changes.length, 0);
});

test('removeWhere：非函数入参安全返回', () => {
    const host = makeHost([s('a')]);
    host.registry.removeWhere(null);
    assert.equal(host.raw().length, 1);
});

test('remove：按对象身份移除（不是按 id）', () => {
    const target = s('a');
    const other = s('a');
    const host = makeHost([target, other]);

    host.registry.remove(target);

    assert.equal(host.raw().length, 1);
    assert.equal(host.raw()[0], other, '同 id 的另一个对象不该被误删');
});

test('remove：对象不在列表里时不写', () => {
    const host = makeHost([s('a')]);
    host.registry.remove(s('zzz'));
    assert.equal(host.changes.length, 0);
});

// ---------- 写：replaceAll ----------

test('replaceAll：整体替换（冷启动加载 / 磁盘热重读合并）', () => {
    const host = makeHost([s('a')]);
    host.registry.replaceAll([s('x'), s('y')]);
    assert.deepEqual(host.raw().map((x) => x.id), ['x', 'y']);
    assert.equal(host.changes[0].reason, 'replace');
});

test('replaceAll：非数组入参落成空列表（不让宿主拿到 undefined）', () => {
    const host = makeHost([s('a')]);
    host.registry.replaceAll(null);
    assert.deepEqual(host.raw(), []);
});

// ---------- 通知契约 ----------

test('onChanged：每次成功的写都带 reason 与条数，读不触发', () => {
    const host = makeHost([]);
    host.registry.add(s('a'));
    host.registry.byId('a');
    host.registry.list();
    host.registry.removeById('a');

    assert.deepEqual(host.changes.map((c) => c.reason), ['add', 'remove']);
    assert.deepEqual(host.changes.map((c) => c.count), [1, 0]);
});

test('onChanged 抛错不拦写：会话已经写进去了，通知失败不该回滚', () => {
    let sessions = [];
    const registry = createSessionRegistry({
        get: () => sessions,
        set: (v) => { sessions = v; },
        onChanged: () => { throw new Error('宿主重渲染炸了'); },
    });

    assert.doesNotThrow(() => registry.add(s('a')));
    assert.equal(sessions.length, 1, '写生效了');
});

// ---------- 组合场景（对应现有调用点的真实用法）----------

test('场景：切走的临时会话从列表里删掉，常规会话保留', () => {
    const host = makeHost([s('normal'), s('t1', {temp: true}), s('t2', {temp: true})]);

    host.registry.removeWhere((x) => x.temp === true && x.id === 't1');

    assert.deepEqual(host.raw().map((x) => x.id), ['normal', 't2']);
});

test('场景：磁盘合并 = 常规会话整体替换 + 临时会话接回尾部', () => {
    const host = makeHost([s('old-1'), s('t1', {temp: true})]);
    const fromDisk = [s('new-1'), s('new-2')];
    const keptTransient = host.registry.list().filter((x) => x.temp);


    host.registry.replaceAll(fromDisk.concat(keptTransient));

    assert.deepEqual(host.raw().map((x) => x.id), ['new-1', 'new-2', 't1']);
});
