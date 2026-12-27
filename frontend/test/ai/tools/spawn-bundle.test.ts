// spawn-bundle：spawn_agent 的执行体（B9 从 executeToolInner 的 switch 抽出）。
// 守卫点：两种派单模式不可混淆（background 只注册不等待、blocking 等结论），
// 以及能力面回执在未知 fs 档时必须写「只读」而不是「完全权限」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSpawnToolHandlers} from '../../../src/ai/tools/bundles/spawn-bundle.ts';

// opts 是逐例覆写的松散开关集合（默认 {} 会被推断成 {}，读键即报错）→ any。
function make(opts: any = {}) {
    const calls = {start: [], run: []};
    const handlers = createSpawnToolHandlers({
        start: async (ctx, input) => {
            calls.start.push(input);
            return {sub: opts.sub || {id: 'sub-1', name: '调查', depth: 1, maxRounds: 20, capabilities: {preset: 'host.default', fs: {mode: 'read-only'}}}};
        },
        run: async (ctx, input) => {
            calls.run.push(input);
            ctx.toolMessage.agent = opts.meta || {name: '调查', state: 'done', rounds: 3, ms: 4200};
            return opts.outcome || '结论正文';
        },
    });
    return {handlers, calls};
}

const ctx = () => ({session: {id: 's'}, toolMessage: {}});

test('阻塞与后台派单保留结构化错误、区分可重试与不可重试', async () => {
    for (const mode of ['background', 'blocking']) {
        for (const [message, expected] of [
            ['并发已达上限', /AGENT_BUSY retryable=yes/],
            ['父会话权限档不足', /AGENT_PERMISSION retryable=no/],
            ['子代理层级已达上限', /AGENT_DEPTH retryable=no/],
            ['【tool:error】code=SNAPSHOT_LINK retryable=no', /code=SNAPSHOT_LINK/],
            ['用户已停止生成', /^Error: 用户已停止生成$/],
        ] as const) {
            const fail = () => { throw new Error(message); };
            await assert.rejects(createSpawnToolHandlers({start: fail, run: fail}).spawn_agent({mode}, ctx()), expected);
        }
    }
});

test('默认工作区命令与文件编辑工具分别描述，完全权限不宣称沙箱', async () => {
    for (const mode of ['workspace-write', 'danger-full-access']) {
        const capabilities = {fs: {mode}, tools: {allow: ['run_command']}, execution: {command: 'sandboxed'}};
        const {handlers} = make({sub: {capabilities}});
        const out = await handlers.spawn_agent({mode: 'background'}, ctx());
        assert.match(out, /编辑工具 禁用/);
        assert.match(out, mode === 'workspace-write' ? /沙箱仅可写工作区/ : /不进 OS 沙箱/);
    }
});

test('派单空思考参数沿用模型默认，原始记录和有效档位不变', async () => {
    const {handlers, calls} = make();
    const input = {name: '调查', task: 't', mode: 'background', reasoning: '', isolation: 'worktree'};
    await handlers.spawn_agent(input, ctx());
    assert.equal(calls.start[0].reasoning, undefined);
    assert.equal(calls.start[0].isolation, 'worktree');
    assert.equal(input.reasoning, '');
    await handlers.spawn_agent({...input, mode: 'blocking', reasoning: 'none'}, ctx());
    assert.equal(calls.run[0].reasoning, 'none');
});

test('background：注册即返回回执，不进入阻塞派单', async () => {
    const {handlers, calls} = make({});
    const out = await handlers.spawn_agent({name: '调查', task: 't', mode: 'BACKGROUND'}, ctx());
    assert.equal(calls.start.length, 1);
    assert.equal(calls.run.length, 0, 'background 不许再走阻塞派单');
    assert.match(out, /已在后台并行派出子代理「调查」/);
    assert.match(out, /能力 host\.default · 只读/);
    assert.match(out, /wait_agent/);
});

test('background：能力快照缺 fs 时按只读兜底（不能报成完全权限）', async () => {
    const {handlers} = make({sub: {id: 'sub-2', name: '甲', depth: 1, maxRounds: 5, capabilities: {preset: 'host.full-write'}}});
    const out = await handlers.spawn_agent({name: '甲', task: 't', mode: 'background'}, ctx());
    assert.match(out, /只读/);
    assert.equal(/完全权限/.test(out), false);
});

test('background：maxRounds=0 的回执说「不限轮次」而不是「轮次上限 0」', async () => {
    const sub = {id: 'sub-0', name: '长跑', depth: 1, maxRounds: 0, capabilities: {preset: 'host.default', fs: {mode: 'read-only'}}};
    const {handlers} = make({sub});
    const out = await handlers.spawn_agent({name: '长跑', task: 't', mode: 'background', maxRounds: 0}, ctx());
    assert.match(out, /不限轮次/);
    assert.doesNotMatch(out, /每 200 轮/);
    assert.equal(/轮次上限 0/.test(out), false);
});

test('blocking：等结论并把终态拼进回执头', async () => {
    const {handlers, calls} = make({meta: {name: '审查', state: 'stopped', rounds: 2, ms: 1500, tokens: 88}});
    const out = await handlers.spawn_agent({name: '审查', task: 't'}, ctx());
    assert.equal(calls.run.length, 1, '省略 mode 时默认 blocking');
    assert.match(out, /子代理「审查」已被用户停止（轮次 2 · 用时 2s · 88 tokens）/);
    assert.match(out, /结论正文/);
});

test('缺少会话上下文直接拒绝（不回执假成功）', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.spawn_agent({name: 'x', task: 't'}, {}), /子代理缺少会话上下文 v2/);
});
