import assert from 'node:assert/strict';
import test from 'node:test';
import {createAIContextBudget} from '../../../src/ai/chat/ai-context-budget.ts';
import {estimateApiMessagesContext} from '../../../src/ai/chat/ai-token-estimate.ts';
import {aiEstimateToolsTokens} from '../../../src/ai/core/ai-constants.ts';

import {compactTranscriptOf} from '../../../src/ai/chat/ai-compact.ts';
import {normalizeAppMessage} from '../../../src/ai/security/ai-app-message.ts';

function make(slim = true) {
    const a = {id: 'A'}, b = {id: 'B'};
    const state = {current: a, active: a, busy: false, open: true, disposed: false, attachments: ['a'], fail: false};
    const calls: unknown[] = [];
    const jobs = new Map<string, Promise<void>>();
    const times = new Map<string, number>();
    const cache = new Map<string, string>();
    const budget = createAIContextBudget({
        modelOf: () => 'current',
        getSettings: () => ({aiContextSlim: slim}),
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
            refresh: id => { calls.push(['refresh', id]); },
        },
    });
    return {a, b, budget, state, jobs, times, calls, cache};
}

test('请求和两种摘要共用通知策略，重载后混合批次的安全事件、用户输入不丢失', () => {
    const sep = '\n\n———\n\n';
    const parts = [['desktop-credential', '临时引用'], ['wipeguard', '停止写入'], ['session-user', '真实补充']];
    const app = normalizeAppMessage(JSON.parse(JSON.stringify({kind: 'subagent',
        parts: parts.map(([kind, value]) => ({kind, length: value.length}))})));
    const session = {messages: [
        {role: 'user', app: {kind: 'scope-warning'}, content: '过期权限告警'},
        {role: 'user', app: {kind: 'tool-failure'}, content: '过期探测'},
        {role: 'user', app: {kind: 'subagent-round'}, content: '过期催促'},
        {role: 'user', content: '【工具熔断】请解释这段文字'},
        {role: 'user', app: {kind: 'session'}, content: '协作内容'},
        {role: 'user', app, content: parts.map(p => p[1]).join(sep)},
        {role: 'assistant', content: '收到'},
    ]};
    for (const slim of [true, false]) {
        const {budget} = make(slim);
        const view = (end: number) => budget.buildApiMessages(session, end, 'system').map(m => m.content).join('\n');
        assert.match(view(6), /临时引用/);
        for (const text of [view(7), compactTranscriptOf(session), compactTranscriptOf(session, 10000, 7)]) {
            assert.doesNotMatch(text, /过期|临时引用/);
            assert.match(text, /停止写入/);
            assert.match(text, /真实补充/);
            assert.match(text, /请解释这段文字/);
            assert.match(text, /不代表用户授权/);
        }
    }
    assert.match(session.messages[5].content, /临时引用/);
});

test('TODO 催促仅最新且仍未完成时有效，临时注记不因失败请求而丢失', () => {
test('定向等待只消耗已报告的同批作业，保留其他退出结果', () => {
    const {budget} = make();
    const session = {messages: [
        {role: 'assistant', content: '', toolCalls: [{id: 'wait', name: 'wait_agent', arguments: '{}'}]},
        {role: 'tool', name: 'wait_agent', status: 'done', toolCallId: 'wait', content: '作业「bg-1」已结束（退出码 0）'},
        {role: 'user', app: {kind: 'bgjob'}, content: '［后台命令 · bg-1］重复完成回执'},
        {role: 'user', app: {kind: 'bgjob'}, content: '［后台命令 · bg-2］独立完成回执'},
    ]};
    const view = JSON.stringify(budget.buildApiMessages(session, null, 'system'));
    assert.doesNotMatch(view, /重复完成回执/);
    assert.match(view, /退出码 0.*独立完成回执/);
});

    const {budget} = make(false);
    const note = (content: string) => ({role: 'user', dedupeKey: 'task_todos_check', systemNote: true, content});
    const messages = [note('过期任务'), note('当前任务'), {role: 'user', systemNote: true, content: '临时提醒'},
        {role: 'assistant', status: 'error', content: '请求失败'}];
    const render = (status: string) => JSON.stringify(budget.buildApiMessages({messages, todos: [{status}]}, null, 'system'));
    assert.doesNotMatch(render('pending'), /过期任务/);
    assert.match(render('pending'), /当前任务.*临时提醒/);
    assert.doesNotMatch(render('completed'), /当前任务/);
});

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

test('换模型后不沿用旧模型的实测值，也不复活更早的同名模型锚点', () => {
    const {budget} = make();
    const messages = ['current','other','current'].map((model, i) =>
        ({role:'assistant', model, content:'answer', usage:{totalTokens:1000+i}}));
    budget.buildApiMessages({id:'A',messages},2,'system');
    assert.equal(budget.anchor.get(),null);
    budget.buildApiMessages({id:'A',messages},3,'system');
    assert.equal(budget.anchor.get()?.usage,messages[2].usage);
});

test('锚点护栏：上游 usage 与本地估算差得离谱就丢弃锚点，正常实测仍采信', () => {
    const {budget} = make();
    const big = 'x'.repeat(400000); // 估算 100,000 token
    const bogus = [
        {role: 'user', content: big},
        {role: 'assistant', content: 'ok', usage: {totalTokens: 300000}},
    ];
    budget.buildApiMessages({id: 'A', messages: bogus}, null, 'system');
    assert.equal(budget.anchor.get(), null, '实测 3 倍于本地估算 → 判不可信、退回纯估算');

    const sane = [
        {role: 'user', content: big},
        {role: 'assistant', content: 'ok', usage: {totalTokens: 120000}},
    ];
    budget.buildApiMessages({id: 'A', messages: sane}, null, 'system');
    assert.ok(budget.anchor.get(), '实测 1.2 倍于本地估算 → 仍是可信锚点');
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

test('面板还在 A，标签页 B 的刷新请求只估算 B',async()=>{
    const {budget,state,calls,cache}=make();
    await budget.refreshSystemPromptEstimate(true,'B');
    assert.equal(state.current.id,'A');
    assert.deepEqual(calls,[['assemble','B','a'],['refresh','B']]);
    assert.equal(cache.has('A'),false);
});
