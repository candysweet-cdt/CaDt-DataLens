// ai-aux-usage.test.ts：辅助模型调用（预测下一句 / 标题 / 分类器 / 压缩）的 Token 统计上报守卫。
//
// 口径：只上报 ai-done 里上游真实返回的 usage（不做本地估算）；按请求 id 幂等防重；
// callKind 落库后由 Go 端聚合成「按用途」维度，也可在请求日志按用途筛选。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    clearAuxUsageTracking,
    handleAuxUsageStreamEvent,
    trackAuxRequest,
} from '../../../src/ai/usage/ai-aux-usage.ts';
import {createAIAutoTitle} from '../../../src/ai/session/ai-auto-title.ts';
import {createAIAutoClassifier} from '../../../src/ai/security/ai-auto-classifier.ts';
import {callKindLabel} from '../../../src/settings/panes/usage-stats-model.ts';

function makeBackend() {
    const calls: string[] = [];
    const backend = {
        AIUsageStatsRecord(payload: string) {
            calls.push(payload);
            return Promise.resolve('');
        },
    };
    return {backend, calls};
}

const realUsage = {promptTokens: 800, completionTokens: 40, totalTokens: 840, cachedTokens: 100, reasoningTokens: 12};

test('五类辅助请求：拿到真实 usage 后按各自 callKind 上报一次，字段与主路径口径对齐', () => {
    clearAuxUsageTracking();
    const {backend, calls} = makeBackend();
    const kinds = ['predict', 'title', 'classifier', 'compact', 'advisor'] as const;
    for (const kind of kinds) {
        trackAuxRequest({
            id: 'req-' + kind, sessionId: 's1', kind, model: 'aux-model',
            modelAccount: '辅助账号', accountId: 'acc-1', provider: 'openai',
        });
        handleAuxUsageStreamEvent(backend, 'ai-chunk', {id: 'req-' + kind, delta: 'x'});
        handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'req-' + kind, finishReason: 'stop', statusCode: 200,
            transport: 'http', connectionReuse: 'new', sentBytes: 1199, usage: realUsage});
        // 终态重放不应重复上报
        handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'req-' + kind, finishReason: 'stop', statusCode: 200, usage: realUsage});
    }
    assert.equal(calls.length, 5);
    const byKind = new Map(calls.map((raw) => {
        const p = JSON.parse(raw);
        return [p.callKind, p];
    }));
    for (const kind of kinds) {
        const p: any = byKind.get(kind);
        assert.ok(p, '缺少 ' + kind + ' 上报');
        assert.equal(p.sessionId, 's1');
        assert.equal(p.messageId, 'aux:req-' + kind);
        assert.equal(p.model, 'aux-model');
        assert.equal(p.modelAccount, '辅助账号');
        assert.equal(p.accountId, 'acc-1');
        assert.equal(p.provider, 'openai');
        assert.equal(p.turnMs, 0, '辅助请求不抬高最长聊天时长');
        assert.ok(p.modelMs >= 0);
        assert.equal(p.statusCode, 200);
        assert.equal(p.transport, 'http');
        assert.equal(p.connectionReuse, 'new');
        assert.equal(p.sentBytes, 1199);
        assert.equal(p.usage.totalTokens, 840);
        assert.equal('usageEstimated' in p, false);
    }
    // 流过正文（思考外露）的分类器：隐藏推理量记 0（思考耗时已在生成窗口内）
});

test('思考外露的辅助轮 reasoningTokens 记 0；未回 usage / 出错 / 用户停止 / 无关请求均不上报', () => {
    clearAuxUsageTracking();
    const {backend, calls} = makeBackend();
    trackAuxRequest({id: 'think-1', sessionId: 's', kind: 'classifier', model: 'm'});
    handleAuxUsageStreamEvent(backend, 'ai-think', {id: 'think-1', delta: '想一下'});
    handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'think-1', finishReason: 'stop', usage: realUsage});
    assert.equal(JSON.parse(calls[0]).usage.reasoningTokens, 0);

    trackAuxRequest({id: 'no-usage', sessionId: 's', kind: 'title', model: 'm'});
    handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'no-usage', finishReason: 'stop', usage: null});
    trackAuxRequest({id: 'err-1', sessionId: 's', kind: 'title', model: 'm'});
    handleAuxUsageStreamEvent(backend, 'ai-error', {id: 'err-1', message: '401'});
    trackAuxRequest({id: 'stop-1', sessionId: 's', kind: 'predict', model: 'm'});
    handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'stop-1', finishReason: 'stopped', usage: realUsage});
    handleAuxUsageStreamEvent(backend, 'ai-done', {id: 'never-registered', finishReason: 'stop', usage: realUsage});
    assert.equal(calls.length, 1);
});

test('接线端到端：自动标题与自动分类器发出的请求会被 trackAuxRequest 登记并捕获 token', async () => {
    clearAuxUsageTracking();
    const {backend, calls} = makeBackend();
    const titleCalls: any[] = [];
    const title = createAIAutoTitle({
        ui: {renderSessionList() {}} as any,
        getConfig: () => ({autoTitle: true}),
        sendChat: (id, cfg, messages) => {
            titleCalls.push({id, cfg, messages});
            return Promise.resolve();
        },
        sessionById: (id) => (id === 's1' ? session : null),
        sessionModelRef: () => ({profile: {id: 'pa', name: '主账号', provider: 'openai'}, entry: {model: 'm-main'}}),
        configForProfile: () => ({model: 'm-main', provider: 'openai'}),
        persistSessions: () => {},
        queueLogSave: () => {},
    });
    const session = {id: 's1', title: '帮我排查启动卡顿', messages: [{role: 'user', content: '帮我排查启动卡顿'}]};
    assert.equal(title.maybeAutoTitle(session), true);
    assert.equal(titleCalls.length, 1);
    handleAuxUsageStreamEvent(backend, 'ai-done', {id: titleCalls[0].id, finishReason: 'stop', statusCode: 200, usage: {promptTokens: 50, completionTokens: 6, totalTokens: 56}});
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0]).callKind, 'title');
    assert.equal(JSON.parse(calls[0]).usage.totalTokens, 56);

    clearAuxUsageTracking();
    calls.length = 0;
    const classifier = createAIAutoClassifier({
        sendChat: (id: string) => {
            setTimeout(() => {
                handleAuxUsageStreamEvent(backend, 'ai-done', {id, finishReason: 'stop', statusCode: 200, usage: {promptTokens: 90, completionTokens: 5, totalTokens: 95}});
                classifier.handleStreamEvent('ai-done', {id, finishReason: 'stop'});
            }, 0);
            return Promise.resolve();
        },
        getConfig: () => ({autoClassifier: true, profiles: []}),
        sessionModelRef: () => ({profile: {id: 'ca', name: '分类账号', provider: 'openai'}, entry: {model: 'cls-model'}}),
        configForProfile: () => ({model: 'cls-model', provider: 'openai'}),
        scopeRootOf: () => 'D:/ws',
        displayPath: (v: any) => String(v),
        displayRootLabel: (v: any) => String(v),
    });
    const verdict = await classifier.classify({id: 's2'}, 'ls -la', 'D:/ws');
    assert.equal(verdict.allow !== undefined, true);
    assert.equal(calls.length, 1);
    const cp = JSON.parse(calls[0]);
    assert.equal(cp.callKind, 'classifier');
    assert.equal(cp.model, 'cls-model');
    assert.equal(cp.usage.totalTokens, 95);
});

test('callKindLabel 与面板兜底结构一致', () => {
    assert.equal(callKindLabel('predict'), '预测下一句');
    assert.equal(callKindLabel('title'), '标题生成');
    assert.equal(callKindLabel('classifier'), '自动分类器');
    assert.equal(callKindLabel('compact'), '上下文压缩');
    assert.equal(callKindLabel('advisor'), '顾问咨询');
    assert.equal(callKindLabel(''), '');
    clearAuxUsageTracking();
});
