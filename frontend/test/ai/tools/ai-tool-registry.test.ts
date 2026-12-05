// ai-tool-registry.test.ts：工具执行注册表的机械不变量（tool-action-registry P1）。
// 覆盖：聚合查表 / 跨 bundle 重复键 throw / forwardEntries 标签转发核参。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIToolRegistry, forwardEntries} from '../../../src/ai/tools/ai-tool-registry.ts';

test('聚合：各 bundle 的键都能查到，查不到返回 undefined，has 对应成立', () => {
    const registry = createAIToolRegistry([
        {agent_tree: () => 'tree', agent_send: () => 'send'},
        {orchestration_plan: () => 'plan'},
    ]);
    // handler 签名要 (input, ctx)，本用例只验查表 → 补齐空实参
    assert.equal(registry.get('agent_tree')(undefined, undefined), 'tree');
    assert.equal(registry.get('orchestration_plan')(undefined, undefined), 'plan');
    assert.equal(registry.get('不存在'), undefined);
    assert.equal(registry.has('agent_send'), true);
    assert.equal(registry.has('不存在'), false);
});

test('跨 bundle 重复键 throw（双注册会让 switch 优先级掩盖注册表条目，机械不变量必须 throw）', () => {
    assert.throws(
        () => createAIToolRegistry([{session_list: () => 'a'}, {session_list: () => 'b'}]),
        /工具重复注册/,
    );
});

test('forwardEntries：键集 = labels 集合，调用时首参转发标签、二三参原样透传', () => {
    const calls = [];
    const run = (name, input, ctx) => calls.push([name, input, ctx]);
    const entries = forwardEntries(['agent_send', 'agent_stop'], run);
    assert.deepEqual(Object.keys(entries).sort(), ['agent_send', 'agent_stop']);
    const input = {sessions: 3};
    const ctx = {session: {id: 's1'}};
    entries.agent_send(input, ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'agent_send', 'run 的首参必须是标签本身');
    assert.equal(calls[0][1], input, 'input 原样透传');
    assert.equal(calls[0][2], ctx, 'ctx 原样透传');
});

test('forwardEntries：handler 返回 run 的返回值（薄转发不吞返回值）', () => {
    const entries = forwardEntries(['agent_stop'], (name) => name + '-ok');
    assert.equal(entries.agent_stop({}, null), 'agent_stop-ok');
});
