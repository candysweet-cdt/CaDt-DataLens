import assert from 'node:assert/strict';
import test from 'node:test';
import {createAIContextBudget} from '../../../src/ai/chat/ai-context-budget.ts';
import {estimateApiMessagesContext} from '../../../src/ai/chat/ai-token-estimate.ts';
import {aiEstimateToolsTokens} from '../../../src/ai/core/ai-constants.ts';

function make() {
    const a = {id: 'A'}, b = {id: 'B'};
    const state = {current: a, active: a, busy: false, open: true, disposed: false, attachments: ['a'], fail: false};
    const calls: unknown[] = [];
    const jobs = new Map<string, Promise<void>>();
    const times = new Map<string, number>();
    const cache = new Map<string, string>();
    const budget = createAIContextBudget({
        getSettings: () => ({aiContextSlim: true}),
        contextWindowOf: () => 128000,
        tools: session => [{name: session?.planMode ? 'plan' : 'read'}],
        sessions: {current: () => state.current, busy: () => state.busy, byId: id => id === 'A' ? state.active : b},
        cache: {
            cachedAt: id => times.get(id!) || 0,
            remember: (id, bundle) => {
                times.set(id!, Date.now());
                cache.set(id!, bundle!.text!);
            },
            jobOf: id => jobs.get(id!),
            setJob: (id, job) => { jobs.set(id, job); },
            dropJob: (id, job) => { if (jobs.get(id) === job) jobs.delete(id); },
        },
        view: {
            isOpen: () => state.open, disposed: () => state.disposed, attachments: () => state.attachments,
            assemble: async (session, items) => {
                if (state.fail) throw new Error('模拟估算失败');
                calls.push(['assemble', session.id, ...items]);
                return {text: items.join('/')};
            },
            refresh: () => { calls.push(['refresh', state.current.id]); },
        },
    });
    return {a, b, budget, state, jobs, times, calls, cache};
}

test('预算：每会话合并在途请求，A→B 在同个微任务前换附件也不会串用；只刷新前台', async () => {
    const {b, budget, state, jobs, calls, cache} = make();
    const first = budget.refreshSystemPromptEstimate();
    assert.equal(budget.refreshSystemPromptEstimate(true), first);
    state.current = b;
    state.attachments[0] = 'b';
    const other = budget.refreshSystemPromptEstimate();
    assert.notEqual(first, other);
    await Promise.all([first, other]);
    assert.deepEqual(calls, [['assemble', 'A', 'a'], ['assemble', 'B', 'b'], ['refresh', 'B']]);
    assert.deepEqual([...cache], [['A', 'a'], ['B', 'b']]);
    assert.equal(jobs.size, 0);
    await budget.refreshSystemPromptEstimate();
    assert.equal(calls.length, 3, '两秒内不重复组装');
    await budget.refreshSystemPromptEstimate(true);
    assert.equal(calls.length, 5, '强制刷新不走两秒缓存');
});

test('预算：失败可以重试，面板关闭或生成时不开始，迟到任务不覆盖新请求、同 id 替换或销毁', async () => {
    const {budget, state, jobs, calls, times, cache} = make();
    state.open = false;
    await budget.refreshSystemPromptEstimate(true);
    state.open = true;
    state.busy = true;
    await budget.refreshSystemPromptEstimate(true);
    assert.equal(calls.length, 0);
    state.busy = false;
    state.fail = true;
    await budget.refreshSystemPromptEstimate(true);
    assert.equal(jobs.size, 0);
    state.fail = false;
    const original = budget.refreshSystemPromptEstimate(true);
    cache.set('A', 'real'); times.set('A', 42);
    await original;
    for (const mutate of [(s: typeof state) => { s.busy = true; }, (s: typeof state) => { s.active = {id: 'A'}; },
        (s: typeof state) => { s.disposed = true; }]) {
        const late = budget.refreshSystemPromptEstimate(true);
        mutate(state);
        await late;
        state.busy = false; state.active = state.current;
    }
    assert.equal(calls.length, 4);
    assert.equal(jobs.size, 0);
    assert.equal(cache.get('A'), 'real');
});

test('buildApiMessages：compact 后摘要之外回注任务清单（未压缩 / 全完成时不注）', () => {
    const {budget} = make();
    const todos = [{content: '实现', status: 'in_progress'}, {content: '验证', status: 'pending'}];
    const compacted = {id: 'A', summary: {text: '摘要'}, todos, messages: [{role: 'user', content: '继续'}]};
    const messages = budget.buildApiMessages(compacted, null, 'system');
    const summaryIdx = messages.findIndex((m: any) => String(m.content).includes('<conversation_summary>'));
    const todosIdx = messages.findIndex((m: any) => String(m.content).startsWith('<task_todos_reference>'));
    assert.ok(summaryIdx >= 0 && todosIdx > summaryIdx, '回注块排在摘要之后');
    assert.ok(messages[todosIdx].content.includes('1. [in_progress] "实现"'));
    assert.ok(messages[todosIdx].content.includes('todo_write'));
    // 未压缩（无 summary）：历史里看得到清单，不注
    const fresh = budget.buildApiMessages({id: 'A', todos, messages: [{role: 'user', content: '开始'}]}, null, 'system');
    assert.equal(fresh.some((m: any) => String(m.content).includes('<task_todos_reference>')), false);
    // 压缩过但清单全完成：不注
    const done = budget.buildApiMessages({id: 'A', summary: {text: '摘要'}, todos: [{content: '实现', status: 'completed'}],
        messages: [{role: 'user', content: '继续'}]}, null, 'system');
    assert.equal(done.some((m: any) => String(m.content).includes('<task_todos_reference>')), false);
});

test('预算：用真实组装器的实测锚点和增量，忽略压缩前 usage，诊断可还原原锚点', () => {
    const {budget} = make();
    const usage = {totalTokens: 7500};
    const session = {id: 'A', messages: [{role: 'user', content: 'first'}, {role: 'assistant', content: 'answer', usage},
        {role: 'user', content: 'another'}]};
    const original = JSON.stringify(session);
    const messages = budget.buildApiMessages(session, null, 'system');
    const saved = budget.anchor.get();
    assert.deepEqual(saved, {index: 2, usage});
    const estimate = estimateApiMessagesContext(messages, saved);
    assert.equal(estimate.measured, 7500);
    assert.ok(estimate.estimated > 0);
    budget.buildApiMessages({id: 'B', messages: [{role: 'assistant', content: 'old', usage: {...usage, preCompact: true}}]}, null, 'system');
    assert.equal(budget.anchor.get(), null);
    budget.anchor.set(saved);
    assert.equal(budget.anchor.get(), saved);
    assert.equal(budget.toolsTokenEstimate({...session, planMode: true}), aiEstimateToolsTokens([{name: 'plan'}]));
    assert.equal(JSON.stringify(session), original);
});
