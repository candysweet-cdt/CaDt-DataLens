// 会话列表增量更新的执行面：条目类名单一来源（高亮 / 归档 / 支线 / 批次缩进）。
//
// 为什么单独测这个纯函数：增量更新最容易漏的是「只加新、不移旧」——切会话后旧条目仍带
// active，就是两个条目同时高亮；父会话删除后批次缩进残留，就是挂在不存在的父下。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionRowPool, syncSessionRows} from '../../../src/ai/session/session-list-rows.ts';

test('会话行增删只动差异，重排沿用旧节点且不重复插入', () => {
    const children: any[] = [];
    let writes = 0;
    const row = () => ({
        get nextElementSibling(): any { return children[children.indexOf(this)+1] ?? null; },
        remove() { writes++; children.splice(children.indexOf(this),1); },
    } as any);
    const host = {
        children, get firstElementChild() {return children[0] ?? null;},
        insertBefore(node:any, before:any) {
            writes++;
            if (children.includes(node)) children.splice(children.indexOf(node),1);
            children.splice(before ? children.indexOf(before) : children.length,0,node);
        },
    } as any;
    const a = row(), b = row(), c = row();
    children.push(a,b);
    syncSessionRows(host,[c,a,b]);
    assert.equal(writes,1);
    syncSessionRows(host,[c,a,b]);
    assert.equal(writes,1);
    syncSessionRows(host,[b,c]);
    assert.equal(writes,3);
    assert.equal(children.length,2);
    assert.equal(children[0],b);
    assert.equal(children[1],c);
});

test('同一会话的最近和正本分别领取，复杂行和已消费的行不会重复命中', () => {
    const row = (section:string) => ({dataset:{aiSessionId:'a',aiListSection:section}} as any);
    const recent = row('recent'), main = row('canonical'), other = row('tags');
    const doc = {createElement: () => ({ownerDocument:doc})};
    const list = {ownerDocument:doc,querySelectorAll:()=>[recent,main,other]} as any;
    const pool = createSessionRowPool(list,new WeakSet([recent,main]));
    const parent = {appendChild() {}} as any;
    assert.equal(pool.take(parent,'canonical','a'),main);
    assert.equal(pool.take(parent,'recent','a'),recent);
    assert.equal(pool.take(parent,'recent','a'),undefined);
    assert.equal(pool.take(parent,'tags','a'),undefined);
});
import {
    sessionItemClassList,
    sideBadgeOn,
} from '../../../src/ai/session/ai-session-list-incremental.ts';

const live = (...ids: string[]) => new Set(ids);

test('类名：当前会话才带 active，切走后旧条目必须丢', () => {
    const a = {id: 'a'};
    const b = {id: 'b'};
    assert.deepEqual(sessionItemClassList(a, 'a', live('a', 'b')), ['ai-session-item', 'active']);
    assert.deepEqual(sessionItemClassList(a, 'b', live('a', 'b')), ['ai-session-item'],
        '高亮切到别人后，旧条目不能再见 active');
    assert.deepEqual(sessionItemClassList(b, 'b', live('a', 'b')), ['ai-session-item', 'active']);
    assert.deepEqual(sessionItemClassList(a, '', live('a')), ['ai-session-item'], '无当前会话不高亮');
});

test('类名：归档 / 支线 / 批次缩进各自独立', () => {
    assert.deepEqual(sessionItemClassList({id: 'x', archivedAt: 1}, '', live('x')), ['ai-session-item', 'archived']);
    assert.deepEqual(sessionItemClassList({id: 'x', sideOf: 'p'}, '', live('x', 'p')),
        ['ai-session-item', 'ai-session-branch']);
    assert.deepEqual(sessionItemClassList({id: 'x', sideOf: 'gone'}, '', live('x')),
        ['ai-session-item'], '母会话不在就不加支线缩进');
});

test('sideBadgeOn：只认母会话仍在列表里的支线', () => {
    assert.equal(sideBadgeOn({sideOf: 'p'}, live('p')), true);
    assert.equal(sideBadgeOn({sideOf: 'p'}, live('other')), false);
    assert.equal(sideBadgeOn({sideOf: '  '}, live('')), false, '空白 sideOf 不算支线');
    assert.equal(sideBadgeOn(null, live('a')), false);
});
