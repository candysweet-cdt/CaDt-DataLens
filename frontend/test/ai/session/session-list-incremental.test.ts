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
    buildOrchMaps,
    isOrchGroupExpanded,
    orchChildrenOf,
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
    assert.deepEqual(sessionItemClassList({id: 'x'}, '', live('x'), true), ['ai-session-item', 'ai-session-orch-batch']);
    assert.deepEqual(sessionItemClassList({id: 'x'}, '', live('x'), false), ['ai-session-item'],
        '父会话已删除的批次子项回落普通条目');
});

test('sideBadgeOn：只认母会话仍在列表里的支线', () => {
    assert.equal(sideBadgeOn({sideOf: 'p'}, live('p')), true);
    assert.equal(sideBadgeOn({sideOf: 'p'}, live('other')), false);
    assert.equal(sideBadgeOn({sideOf: '  '}, live('')), false, '空白 sideOf 不算支线');
    assert.equal(sideBadgeOn(null, live('a')), false);
});

test('buildOrchMaps：父会话必须存在，只认 work / review', () => {
    const sessions = [
        {id: 'parent'},
        {id: 'work', orchestration: {role: 'work', parentSessionId: 'parent'}},
        {id: 'review', orchestration: {role: 'review', parentSessionId: 'parent'}},
        {id: 'orphan', orchestration: {role: 'work', parentSessionId: 'gone'}},
        {id: 'other', orchestration: {role: 'host', parentSessionId: 'parent'}},
    ];
    const {children, childOf} = buildOrchMaps(sessions, sessions);
    assert.deepEqual(children.get('parent')!.map((s: any) => s.id), ['work', 'review']);
    assert.equal(childOf.get('parent'), undefined);
    assert.equal(childOf.has('orphan'), false, '父会话不在列表里就回落普通会话');
    assert.equal(childOf.has('other'), false, '非 work/review 角色不挂靠');
});

test('isOrchGroupExpanded：显式态优先，失败批次默认展开', () => {
    const parent = {id: 'p', _orchestrationSummary: {failedWork: 0}};
    const children = [{_orchestrationBatchStatus: {status: 'done'}}];
    assert.equal(isOrchGroupExpanded(parent, children, () => undefined), false, '默认收起');
    assert.equal(isOrchGroupExpanded(parent, children, (id: string) => (id === 'p' ? true : undefined)), true, '用户展开过就展开');
    assert.equal(isOrchGroupExpanded({...parent, _orchestrationSummary: {failedWork: 1}}, children, () => undefined), true,
        '有失败批次默认展开');
    assert.equal(isOrchGroupExpanded(parent, [{_orchestrationBatchStatus: {status: 'blocked'}}], () => undefined), true,
        '卡住的批次默认可见');
    assert.equal(isOrchGroupExpanded({id: 'p', orchestration: {id: 'orch-1'}}, children, (id: string) => (id === 'orch-1' ? true : undefined)), true,
        '显式键优先用 orchestration.id');
});

test('orchChildrenOf：父会话存在才返回子项', () => {
    const sessions = [
        {id: 'parent'},
        {id: 'work', orchestration: {role: 'work', parentSessionId: 'parent'}},
    ];
    assert.deepEqual(orchChildrenOf(sessions, 'parent').map((s: any) => s.id), ['work']);
    assert.deepEqual(orchChildrenOf(sessions, 'gone'), []);
});
