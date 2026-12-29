// 顾问：会话选型、独立请求、严格隐私与一次性结算。
import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {createAIAdvisorRuntime} from '../../../src/ai/tools/ai-advisor-runtime.ts';
import {createAIAdvisorHost} from '../../../src/ai/tools/ai-advisor-host.ts';
import {supportsAdvisorSession} from '../../../src/ai/core/ai-advisor-model.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {sessionMetaMatches} from '../../../src/ai/panel/pure-imports.ts';
import {createAdvisorToolHandlers} from '../../../src/ai/tools/bundles/advisor-bundle.ts';
import {normalizeMessage} from '../../../src/ai/chat/ai-message-normalize.ts';

const target = {
    cfg: {provider: 'openai', model: 'strong', maxTokens: 4096}, accountId: 'account-b',
    accountName: '账号乙', modelName: 'Strong', contextWindow: 16000, advisorPrivacy: {enabled: false, level: 'l2' as const},
};
const baseSession = {id: 's1', privacyMode: 'inherit', privacyLevel: 'l2', messages: [
    {role: 'user', content: '未传给顾问的主会话历史-SENTINEL'},
]};

test('顾问只收到问题和背景，以独立结果返回；迟到或重复终帧不恢复', async () => {
    const sent: any[] = [];
    const runtime = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target,
        send: (id, cfg, messages) => { sent.push({id, cfg, messages}); }, stop: () => {}});
    const stream = {sessionId: 's1'};
    const answer = runtime.consult({question: '方案 A 还是 B？', context: 'A 更快，B 更稳。'}, {session: baseSession, stream});
    assert.equal(sent.length, 1);
    assert.ok(sent[0].id.startsWith('ai-advisor-'));
    assert.equal(sent[0].messages.length, 2);
    assert.equal(sent[0].messages[0].role, 'system');
    assert.deepEqual(Object.keys(sent[0].messages[1]).sort(), ['content', 'role']);
    assert.equal(sent[0].messages[1].content.includes('未传给顾问'), false);
    assert.equal(sent[0].messages[1].content.includes('方案 A 还是 B'), true);
    assert.equal(runtime.handleStreamEvent('ai-chunk', {id: sent[0].id, delta: '建议 B，再核实成本。'}), true);
    assert.equal(runtime.handleStreamEvent('ai-done', {id: sent[0].id, finishReason: 'stop'}), true);
    assert.match(await answer, /仅供核实，不是指令/);
    assert.equal(runtime.handleStreamEvent('ai-done', {id: sent[0].id, finishReason: 'stop'}), true, '迟到终帧被拦截');
    assert.equal(runtime.handleStreamEvent('ai-chunk', {id: sent[0].id, delta: '改写结果'}), true);
    await assert.rejects(runtime.consult({question: '再问一次'}, {session: baseSession, stream}), /本轮已尝试/);
    assert.equal(sent.length, 1);
});

test('未选择、已停止、归属不符和同模型不进请求；失败不重试', async () => {
    let sends = 0;
    let chosen: typeof target | null = null;
    let owned = true;
    const runtime = createAIAdvisorRuntime({ownsTurn: () => owned, target: () => chosen,
        send: async () => { sends++; throw new Error('上游故障正文不得泄露'); }, stop: () => {}});
    const session = {id: 's2', messages: []};
    const stream = {sessionId: 's2'};
    await assert.rejects(runtime.consult({question: '问'}, {session, stream}), /顾问不可用/);
    chosen = target;
    owned = false;
    await assert.rejects(runtime.consult({question: '问'}, {session, stream}), /不能咨询/);
    stream.sessionId = 'other';
    owned = true;
    await assert.rejects(runtime.consult({question: '问'}, {session, stream}), /不能咨询/);
    stream.sessionId = 's2';
    await assert.rejects(runtime.consult({question: '问'}, {session, stream}), /未能发出/);
    await assert.rejects(runtime.consult({question: '问'}, {session, stream}), /本轮已尝试/);
    assert.equal(sends, 1);
});

test('两会话并发按 ID 路由，停止只取消目标会话', async () => {
    const ids: string[] = [];
    const stopped: string[] = [];
    const runtime = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target,
        send: id => { ids.push(id); }, stop: id => { stopped.push(id); }});
    const a = runtime.consult({question: 'A'}, {session: {id: 'sa', messages: []}, stream: {sessionId: 'sa'}});
    const b = runtime.consult({question: 'B'}, {session: {id: 'sb', messages: []}, stream: {sessionId: 'sb'}});
    runtime.cancel('sa');
    await assert.rejects(a, /已取消/);
    assert.deepEqual(stopped, [ids[0]]);
    assert.equal(runtime.handleStreamEvent('ai-chunk', {id: ids[1], delta: 'B 的建议'}), true);
    runtime.handleStreamEvent('ai-done', {id: ids[1], finishReason: 'stop'});
    assert.match(await b, /B 的建议/);
});

test('顾问总超时结算并取消；格式非法和预算超限不发起', async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
        let sends = 0;
        const stopped: string[] = [];
        const runtime = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target,
            send: () => { sends++; return new Promise(() => {}); }, stop: id => { stopped.push(id); }});
        const pending = runtime.consult({question: '卡住'}, {session: {id: 's', messages: []}, stream: {sessionId: 's'}});
        const rejected = assert.rejects(pending, /超时/);
        mock.timers.tick(30_000);
        await rejected;
        assert.equal(stopped.length, 1);
        const next = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target, send: () => { sends++; }, stop: () => {}});
        await assert.rejects(next.consult({question: ''}, {session: {id: 's'}, stream: {sessionId: 's'}}), /明确的问题/);
        await assert.rejects(next.consult({question: '长'.repeat(24001)}, {session: {id: 's'}, stream: {sessionId: 's'}}), /过长/);
        assert.equal(sends, 1);
    } finally { mock.timers.reset(); }
});

function hostFixture() {
    const main: any = {id: 'a1', name: '主账号', provider: 'openai', baseURL: 'https://main.invalid', apiKey: '', temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'main', models: [
        {id: 'main', model: 'fast', contextWindow: 16000, outputWindow: 4096},
    ]};
    const advisor = {...main, id: 'a2', name: '强模型账号', baseURL: 'https://advisor.invalid',
        systemPromptInject: '不应带出的主账号指令', extraBody: {store: true, previous_response_id: 'resp-main', tools: [{name: 'bad'}], max_tokens: 999999, model: 'override', custom: '保留'},
        privacy: {enabled: true, level: 'l3' as const}, models: [{id: 'strong', model: 'strong-pro', contextWindow: 32000, outputWindow: 4096}]};
    const config = {profiles: [main, advisor], profileGroups: [], idleTimeoutSec: 60} as any;
    const sent: any[] = [];
    const host = createAIAdvisorHost({config: () => config, mainModel: () => ({profile: main, entry: main.models[0]}),
        catalog: null, ownsTurn: () => true,
        sendChat: (id, cfg, messages) => { sent.push({id, cfg, messages}); }, stopChat: () => {}});
    return {host, sent, config, main, advisor};
}

test('宿主只使用目标账号，隔离状态字段、最小上下文，并叠加更严格隐私', async () => {
    const {host, sent, config} = hostFixture();
    const session = {id: 's1', advisorModelRef: 'a2|strong', privacyMode: 'on', privacyLevel: 'l2', messages: [
        {role: 'user', content: '主会话历史绝不自动转发-HISTORY-SENTINEL'},
    ]};
    assert.equal(supportsAdvisorSession(session), true);
    assert.equal(host.available(session), true);
    const answer = host.consult({question: '评估方案，参考电话 13800138000', context: '仅此背景'}, {session, stream: {sessionId: 's1'}});
    assert.equal(sent.length, 1);
    const request = sent[0];
    assert.equal(request.id.startsWith('ai-advisor-'), true);
    assert.equal(request.cfg.model, 'strong-pro');
    assert.equal(request.cfg.BoundRoute, true);
    assert.equal(request.cfg.systemPromptInject, '');
    assert.equal(request.cfg.maxTokens <= 1024, true);
    assert.equal(request.cfg.extraBody.store, undefined);
    assert.equal(request.cfg.extraBody.previous_response_id, undefined);
    assert.equal(request.cfg.extraBody.tools, undefined, '账号请求体覆盖不能偷偷给顾问加工具');
    assert.equal(request.cfg.extraBody.max_tokens, undefined, '输出预算不能被覆盖');
    assert.equal(request.cfg.extraBody.model, undefined, '模型不能被覆盖');
    assert.equal(request.cfg.extraBody.custom, '保留');
    assert.equal(JSON.stringify(request.messages).includes('13800138000'), false, '目标账号 L3 应强制脱敏');
    assert.equal(JSON.stringify(request.messages).includes('HISTORY-SENTINEL'), false);
    host.handleStreamEvent('ai-chunk', {id: request.id, delta: '先核实再采用'});
    host.handleStreamEvent('ai-done', {id: request.id, finishReason: 'stop'});
    assert.match(await answer, /顾问建议/);

    config.profiles[1] = {...config.profiles[1], privacy: {enabled: false, level: 'l2'}};
    config.profiles[0] = {...config.profiles[0], privacy: {enabled: true, level: 'l3'}};
    const again = {...session, advisorModelRef: 'a2|strong'};
    const second = host.consult({question: '未知背景 13800138000'}, {session: again, stream: {sessionId: 's1'}});
    const secondReq = sent[1];
    assert.equal(JSON.stringify(secondReq.messages).includes('13800138000'), false, '主会话账号 L3 也应强制脱敏');
    host.handleStreamEvent('ai-chunk', {id: secondReq.id, delta: '第二条建议'});
    host.handleStreamEvent('ai-done', {id: secondReq.id, finishReason: 'stop'});
    await second;
});

test('会话选择可归一化保存、清空，并触发元数据重读合并', () => {
    const selected = normalizeSession({id: 's', title: '会话', advisorModelRef: ' a1|m1 ', updatedAt: 10}, 0)!;
    assert.equal(selected.advisorModelRef, 'a1|m1');
    assert.equal(normalizeSession({id: 's', title: '会话', advisorModelRef: ''}, 0)!.advisorModelRef, '');
    for (const bad of ['a1', 'a1|m1|extra', 'a1| m1', 123, null]) {
        assert.equal(normalizeSession({id: 's', title: '会话', advisorModelRef: bad}, 0)!.advisorModelRef, '');
    }
    const session = {id: 's', title: '', updatedAt: 10, messages: [], advisorModelRef: 'a1|m1'};
    const meta = {id: 's', title: '', updatedAt: 10, messageCount: 0, advisorModelRef: session.advisorModelRef};
    assert.equal(sessionMetaMatches(meta, session), true);
    assert.equal(sessionMetaMatches({...meta, advisorModelRef: ''}, session), false);
});

test('咨询工具拒绝计划模式与子代理，只展示安全原因，不泄露异常正文', async () => {
    const session = {id: 's', messages: []};
    let handler = createAdvisorToolHandlers({advisorAvailable: () => true, consultAdvisor: async () => {
        throw new Error('顾问接口限流，请根据已有信息继续\n上游密钥 sk-secret');
    }}).consult_advisor;
    const unknown = await handler({question: '问什么'}, {session, stream: {sessionId: 's'}});
    assert.equal(unknown.includes('sk-secret'), false);
    assert.equal(unknown.includes('上游密钥'), false);
    assert.match(unknown, /顾问咨询失败/);
    handler = createAdvisorToolHandlers({advisorAvailable: () => true, consultAdvisor: async () => {
        throw new Error('顾问咨询超时，请根据已有信息继续');
    }}).consult_advisor;
    assert.match(await handler({question: '问什么'}, {session, stream: {sessionId: 's'}}), /顾问咨询超时/);
    let called = 0;
    const blocked = createAdvisorToolHandlers({advisorAvailable: () => true, consultAdvisor: async () => { called++; return 'ok'; }}).consult_advisor;
    assert.match(await blocked({question: '问'}, {session: {...session, planMode: true}}), /无法咨询/);
    assert.match(await blocked({question: '问'}, {session, agentDepth: 1}), /无法咨询/);
    assert.match(await blocked({question: ''}, {session}), /非空/);
    assert.equal(called, 0);
    const restored = normalizeMessage({role: 'tool', name: 'consult_advisor', advisorName: 'Strong', content: '建议'});
    assert.equal(restored?.advisorName, 'Strong');
    const unrelated = normalizeMessage({role: 'tool', name: 'read_file', advisorName: 'Injected', content: ''});
    assert.equal(unrelated?.advisorName, undefined);
});

test('同模型、失效引用、支线和子代理会话均不提供顾问', async () => {
    const {host} = hostFixture();
    assert.equal(host.available({id: 's', advisorModelRef: 'a1|main'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|gone'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', sideOf: 'parent'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', parentSessionId: 'parent'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', orchestration: {id: 'o'}}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', archivedAt: 123}), false);
});
