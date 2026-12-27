// ai-session-hydration.test.ts —— 已水合会话的 LRU 淘汰挑选（纯函数）。
//
// 背景：session.messages 水合后原本永久驻留（点开过 / 被后台唤醒过 / 子代理会话跑过），
// 磁盘 638 MB 的数据驻留成 3 GB JS 对象（WebView2 renderer 实测 3.13 GB）。挑选规则必须
// 保守：受保护集合（当前查看 / 流式 / 审批 / 支线宿主 / 后台作业…）一条都不能动，
// 候选不够时宁可不淘汰。
import test from 'node:test';
import assert from 'node:assert/strict';

import {pickEvictable, BODY_DERIVED_KEYS} from '../../../src/ai/session/ai-session-hydration.ts';

// over 是可选的补丁袋（多数用例只需 id）
function session(id, over?: any) {
    return Object.assign({id, messages: [{role: 'user', content: 'x'}], archived: []}, over || {});
}

function pick(over) {
    return pickEvictable(Object.assign({
        sessions: [],
        max: 2,
        protectedIds: new Set(),
        accessOf: () => 0,
        canEvict: () => true,
    }, over || {}));
}

test('未超上限：不淘汰任何会话', () => {
    const sessions = [session('a'), session('b')];
    assert.deepEqual(pick({sessions, max: 2}), []);
});

test('占位（_stub）不计入已水合总数', () => {
    const sessions = [session('a'), session('b'), session('c', {_stub: true})];
    assert.deepEqual(pick({sessions, max: 2}), [], '占位本来就不占正文内存');
});

test('超上限：只淘汰超额条数，且最久未访问的在前', () => {
    const sessions = [session('a'), session('b'), session('c'), session('d')];
    const access = {a: 100, b: 400, c: 200, d: 300};
    const victims = pick({sessions, max: 2, accessOf: (id) => access[id] || 0});
    assert.deepEqual(victims.map((s) => s.id), ['a', 'c'], '按访问时间升序取前 2 条（超额 2 条）');
});

test('受保护会话即使最冷也不动，且不转嫁给候选', () => {
    const sessions = [session('a'), session('b'), session('c')];
    const access = {a: 1, b: 2, c: 3};
    // 上限 2、已水合 3 条 → 超额 1 条；最冷的 a 被保护 → 只能淘汰 b（不是「补足一条」去动 a）
    const victims = pick({sessions, max: 2, protectedIds: new Set(['a']), accessOf: (id) => access[id] || 0});
    assert.deepEqual(victims.map((s) => s.id), ['b']);
    // 全部受保护：一条都不淘汰（内存停在当前水位）
    const none = pick({sessions, max: 1, protectedIds: new Set(['a', 'b', 'c']), accessOf: (id) => access[id] || 0});
    assert.deepEqual(none, []);
});

test('canEvict 拒绝的会话不进候选（读取失败 / 写盘在途等）', () => {
    const sessions = [session('a'), session('b'), session('c')];
    const access = {a: 1, b: 2, c: 3};
    // 上限 1、已水合 3 条 → 超额 2 条；最冷的 a 被安全闸拒绝，只能由 b、c 顶上
    const victims = pick({
        sessions,
        max: 1,
        accessOf: (id) => access[id] || 0,
        canEvict: (s) => s.id !== 'a',
    });
    assert.deepEqual(victims.map((s) => s.id), ['b', 'c'], 'a 被安全闸拒绝，只能退而求其次');
    // 候选全被拒绝：一条都不淘汰（内存停在当前水位）
    assert.deepEqual(pick({sessions, max: 1, canEvict: () => false}), []);
});

test('没有访问记录时回落 updatedAt，再退回 0', () => {
    const sessions = [session('old', {updatedAt: 10}), session('new', {updatedAt: 900}), session('none')];
    const victims = pick({sessions, max: 2});
    assert.deepEqual(victims.map((s) => s.id), ['none'], '无任何时间线索的最冷');
});

test('BODY_DERIVED_KEYS 与 merge 模块同源（覆盖 5 个正文派生键）', () => {
    assert.deepEqual([...BODY_DERIVED_KEYS].sort(), ['archivedCount', 'endTs', 'messageCount', 'turnTs', 'v']);
});

test('空输入与非法参数安全', () => {
    assert.deepEqual(pick({sessions: null}), []);
    assert.deepEqual(pick({sessions: [], max: 3}), []);
    assert.deepEqual(pick({sessions: [session('a')], max: 0, canEvict: () => false}), []);
});

test('媒体预算只回收未保护的冷会话', () => {
    const sessions = ['a','b'].map(id => session(id,{messages:[{images:[{data:{length:60<<20}}]}]}));
    assert.deepEqual(pickEvictable({sessions,max:8,protectedIds:new Set(['a']),accessOf:()=>0,canEvict:()=>true}),[sessions[1]]);
});
