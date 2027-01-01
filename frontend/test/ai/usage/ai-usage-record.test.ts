// ai-usage-record.test.ts：usage 事实的单条上报（B31b）。
//
// 这层只负责「打包 + 调用 + 吞错」：去重在后端按幂等键（会话 + 消息时间戳）做，
// 所以本层重复调用两次就是两次调用——不能在这里自己判重（会漏掉崩溃补扫的合法重放）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {recordUsageFact} from '../../../src/ai/usage/ai-usage-record.ts';

function makeBackend(over: any = {}) {
    const calls = [];
    const backend = {
        AIUsageStatsRecord: over.api || function (payload) {
            calls.push(payload);
            return Promise.resolve(true);
        },
    };
    return {backend, calls};
}

const usage = (extra = {}) => ({
    promptTokens: 1200, completionTokens: 300, totalTokens: 1500,
    cachedTokens: 200, cacheWriteTokens: 50, ...extra,
});

test('完整一轮：字段按契约打包，缺的可选字段补 0', () => {
    const {backend, calls} = makeBackend();
    const before = Date.now();
    recordUsageFact(backend, 's1', {
        usage: usage(), ts: 1700000000000, model: 'deepseek-chat', modelAccount: '账号一',
        turnMs: 4200, modelMs: 3100, firstTokenMs: 800, statusCode: 200,
        transport: 'ws-delta', connectionReuse: 'reused', sentBytes: 1536,
    });
    assert.equal(calls.length, 1);
    const payload = JSON.parse(calls[0]);
    assert.deepEqual(payload, {
        sessionId: 's1',
        ts: 1700000000000,
        model: 'deepseek-chat',
        modelAccount: '账号一',
        // 账号唯一 id 与供应商随事实入库（统计按 id 归并，分组不参与）；缺省补空串
        accountId: '',
        provider: '',
        turnMs: 4200,
        modelMs: 3100,
        ttftMs: 800,
        statusCode: 200,
        transport: 'ws-delta', connectionReuse: 'reused', sentBytes: 1536,
        usageEstimated: false,
        usage: {promptTokens: 1200, completionTokens: 300, totalTokens: 1500, cachedTokens: 200, cacheWriteTokens: 50, reasoningTokens: 0},
    });
    assert.ok(before <= Date.now());
});

test('账号 id 与供应商随事实入库：同名账号不会被并成一条', () => {
    const {backend, calls} = makeBackend();
    recordUsageFact(backend, 's1', {
        usage: usage(), ts: 1700000000000, model: 'deepseek-chat', modelAccount: '同名',
        modelAccountId: 'profile-a', modelProvider: 'openai',
    });
    const payload = JSON.parse(calls[0]);
    assert.equal(payload.accountId, 'profile-a');
    assert.equal(payload.provider, 'openai');
});

test('缺字段：ts 回退当前时间，其余补 0，不产生 undefined', () => {
    const {backend, calls} = makeBackend();
    recordUsageFact(backend, 's1', {usage: {promptTokens: 10}});
    const payload = JSON.parse(calls[0]);
    assert.ok(typeof payload.ts === 'number' && payload.ts > 0);
    assert.equal(payload.model, '');
    assert.equal(payload.turnMs, 0);
    assert.equal(payload.ttftMs, 0);
    assert.equal(payload.transport, '');
    assert.equal(payload.connectionReuse, '');
    assert.equal(payload.sentBytes, 0);
    assert.deepEqual(payload.usage, {
        promptTokens: 10, completionTokens: 0, totalTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    });
});

test('推理 token：隐藏的按原值入库，思考文本可见时写 0（与 accumulateUsage 同口径）', () => {
    const {backend, calls} = makeBackend();
    recordUsageFact(backend, 's1', {usage: usage({reasoningTokens: 800}), ts: 1700000000000});
    recordUsageFact(backend, 's1', {usage: usage({reasoningTokens: 800}), reasoning: '想了一会儿', ts: 1700000000001});
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[0]).usage.reasoningTokens, 800, '思考不可见：推理量要留下，否则统计侧无从扣除');
    assert.equal(JSON.parse(calls[1]).usage.reasoningTokens, 0, '思考可见：耗时已在生成窗口内，再扣会重复');
});

test('上游未回或全 0 usage：当场估算直写库带 usageEstimated=true，绝不写回 assistant 消息字段', () => {
    const {backend, calls} = makeBackend();
    for (const u of [null, {promptTokens: 0, completionTokens: 0, totalTokens: 0}]) {
        const assistant: any = {
            usage: u, status: 'done', ts: 1700000000000, model: 'gpt-6.3-astra',
            modelAccount: 'ChatGPT', content: '这是一段本地估算用的输出正文', reasoning: '',
            modelMs: 6000, firstTokenMs: 900, statusCode: 200,
            transport: 'http', connectionReuse: 'new', sentBytes: 4123,
        };
        recordUsageFact(backend, 's1', assistant, {promptTokens: 50000, toolCalls: []});
        assert.equal(assistant.usage, u, 'assistant.usage 不得被估算覆盖');
        assert.equal('usageEstimated' in assistant, false, 'assistant 消息不得被写上 usageEstimated 落盘标记');
    }
    assert.equal(calls.length, 2);
    for (const raw of calls) {
        const p = JSON.parse(raw);
        assert.equal(p.usageEstimated, true);
        assert.equal(p.usage.promptTokens, 50000);
        assert.ok(p.usage.totalTokens >= 50000);
        assert.equal(p.modelMs, 6000);
        assert.equal(p.transport, 'http');
        assert.equal(p.connectionReuse, 'new');
        assert.equal(p.sentBytes, 4123);
    }
});

test('上游真实非 0 usage 优先于估算（usageEstimated=false）', () => {
    const {backend, calls} = makeBackend();
    recordUsageFact(backend, 's1', {usage: usage(), status: 'done', ts: 1}, {promptTokens: 99999});
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0]).usageEstimated, false);
});

test('无 usage 且无输入估算 hint / 报错 / 取消 / 带旧 usageEstimated 字段：一律不调后端', () => {
    const {backend, calls} = makeBackend();
    recordUsageFact(backend, 's1', {usage: null, status: 'done', model: 'm', content: 'x'}, {promptTokens: 0});
    recordUsageFact(backend, 's1', {usage: null, status: 'done', model: 'm', content: 'x'});
    recordUsageFact(backend, 's1', {usage: null, status: 'error', error: '401'}, {promptTokens: 100});
    recordUsageFact(backend, 's1', {usage: null, error: '网关错误'}, {promptTokens: 100});
    recordUsageFact(backend, 's1', {usage: null, status: 'stopped', model: 'm'}, {promptTokens: 100});
    recordUsageFact(backend, 's1', {usage: null, status: 'done', model: 'm'}, {promptTokens: 100, stopped: true});
    recordUsageFact(backend, 's1', {usage: usage(), usageEstimated: true, ts: 1});
    recordUsageFact(backend, 's1', null, {promptTokens: 100});
    recordUsageFact(backend, '', {usage: usage()});
    assert.equal(calls.length, 0);
});

test('后端不支持用量统计（旧构建）：静默返回', () => {
    recordUsageFact({}, 's1', {usage: usage()});
    recordUsageFact(null, 's1', {usage: usage()});
});

test('后端同步抛错：吞掉，不影响流式收尾', () => {
    const backend = {AIUsageStatsRecord() { throw new Error('ipc-down'); }};
    recordUsageFact(backend, 's1', {usage: usage()});
});

test('后端返回 reject 的 Promise：吞掉，不产生未处理拒绝', async () => {
    let captured = null;
    const backend = {AIUsageStatsRecord() { return {then() { return this; }, catch(fn) { captured = fn; return this; }}; }};
    recordUsageFact(backend, 's1', {usage: usage()});
    assert.equal(typeof captured, 'function', '必须挂 catch');
    captured(new Error('nope'));
});

test('同一轮重复上报：本层不判重（去重由后端按幂等键做）', () => {
    const {backend, calls} = makeBackend();
    const assistant = {usage: usage(), ts: 1700000000000};
    recordUsageFact(backend, 's1', assistant);
    recordUsageFact(backend, 's1', assistant);
    assert.equal(calls.length, 2, '崩溃补扫会重放同一条，本层拦掉就漏数据');
    assert.equal(JSON.parse(calls[0]).ts, JSON.parse(calls[1]).ts, '幂等键一致，后端据此去重');
});
