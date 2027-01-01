// 顾问：会话选型、独立请求、严格隐私与一次性结算。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIAdvisorRuntime} from '../../../src/ai/tools/ai-advisor-runtime.ts';
import {createAIAdvisorHost} from '../../../src/ai/tools/ai-advisor-host.ts';
import {supportsAdvisorSession} from '../../../src/ai/core/ai-advisor-model.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {buildSessionMeta, encodeMessageEvent, replaySessionLog} from '../../../src/ai/session/ai-session-store.ts';
import {createSessionDiskStore} from '../../../src/ai/session/ai-session-disk.ts';
import {mergeLoadedSessions, overlayHydrated} from '../../../src/ai/session/ai-session-merge.ts';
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
    const toolMessage: any = {};
    await assert.rejects(runtime.consult({question: ''}, {session: baseSession, stream, toolMessage}), /明确的问题/);
    assert.equal(toolMessage.advisorName, undefined);
    const answer = runtime.consult({question: '方案 A 还是 B？', context: 'A 更快，B 更稳。'},
        {session: {...baseSession, advisorModelRef: 'a|m'}, stream, toolMessage});
    assert.equal(toolMessage.advisorName, target.modelName);
    assert.equal(toolMessage.advisorRef, 'a|m');
    assert.equal(normalizeMessage({role: 'tool', name: 'consult_advisor', ...toolMessage})?.advisorSessionId, 's1');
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

test('顾问超时跟随 Go 的空闲超时事件结算（不另设总期限）；格式非法和预算超限不发起', async () => {
    for (const message of ['AI 响应超时（300 秒无数据）', 'AI 流式响应停滞（300 秒无有效输出）']) {
        let sends = 0;
        const stopped: string[] = [];
        const ids: string[] = [];
        const runtime = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target,
            send: (id) => { sends++; ids.push(id); return new Promise(() => {}); }, stop: id => { stopped.push(id); }});
        const pending = runtime.consult({question: '卡住'}, {session: {id: 's', messages: []}, stream: {sessionId: 's'}});
        const rejected = assert.rejects(pending, /顾问咨询超时/);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(ids.length, 1);
        assert.equal(runtime.handleStreamEvent('ai-error', {id: ids[0], message}), true);
        await rejected;
        assert.deepEqual(stopped, []);
        assert.equal(sends, 1);
    }
    const next = createAIAdvisorRuntime({ownsTurn: () => true, target: () => target, send: () => { throw new Error('不应发送'); }, stop: () => {}});
    await assert.rejects(next.consult({question: ''}, {session: {id: 's'}, stream: {sessionId: 's'}}), /明确的问题/);
    await assert.rejects(next.consult({question: '长'.repeat(24001)}, {session: {id: 's'}, stream: {sessionId: 's'}}), /过长/);
});

function hostFixture(readArchiveTail?: (id: string, cap: number) => Promise<unknown[]>) {
    const main: any = {id: 'a1', name: '主账号', provider: 'openai', baseURL: 'https://main.invalid', apiKey: '', temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'main', models: [
        {id: 'main', model: 'fast', contextWindow: 16000, outputWindow: 4096},
    ]};
    const advisor = {...main, id: 'a2', name: '强模型账号', baseURL: 'https://advisor.invalid',
        systemPromptInject: '不应带出的主账号指令', extraBody: {store: true, previous_response_id: 'resp-main', tools: [{name: 'bad'}], max_tokens: 999999, model: 'override', custom: '保留'},
        privacy: {enabled: true, level: 'l3' as const}, models: [{id: 'strong', model: 'strong-pro', contextWindow: 32000, outputWindow: 4096}]};
    const config = {profiles: [main, advisor], profileGroups: [], idleTimeoutSec: 60} as any;
    const sent: any[] = [];
    const host = createAIAdvisorHost({config: () => config, mainModel: () => ({profile: main, entry: main.models[0]}),
        catalog: null, ownsTurn: () => true, readArchiveTail,
        sendChat: (id, cfg, messages) => { sent.push({id, cfg, messages}); }, stopChat: () => {}});
    return {host, sent, config, main, advisor};
}

// 模拟工具轮真实的消息入列、终帧和结果落盘。每次都是同一会话的新用户回合。
async function consult(fixture: ReturnType<typeof hostFixture>, session: any, question: string, reply: string) {
    const {host, sent} = fixture;
    const toolMessage: any = {role: 'tool', name: 'consult_advisor', status: 'running',
        arguments: JSON.stringify({question: '绝不能从原始参数重建'}), content: ''};
    session.messages.push(toolMessage);
    const pending = host.consult({question, context: '背景-' + question}, {session, toolMessage, stream: {sessionId: session.id}});
    if (session._archiveSidecarTotal) await new Promise(resolve => setImmediate(resolve));
    const request = sent.at(-1);
    host.handleStreamEvent('ai-chunk', {id: request.id, delta: reply});
    host.handleStreamEvent('ai-done', {id: request.id, finishReason: 'stop'});
    toolMessage.content = await pending;
    toolMessage.status = 'done';
    return request.messages;
}

test('同一顾问跨用户轮续聊，重载 JSONL 后保留原角色、脱敏问题、背景与顾问原答', async () => {
    const fixture = hostFixture();
    const session: any = {...baseSession, messages: [...baseSession.messages], advisorModelRef: 'a2|strong'};
    const first = await consult(fixture, session, '评估 A 与 B，电话 13800138000', '建议 B');
    assert.doesNotMatch(first[1].content, /13800138000/);
    const second = await consult(fixture, session, '它的成本呢？', '每月十元');
    assert.deepEqual(second.map(m => m.role), ['system', 'user', 'assistant', 'user']);
    assert.deepEqual(second[1], first[1]);
    assert.deepEqual(second[2], {role: 'assistant', content: '建议 B'});
    assert.match(second[3].content, /它的成本呢？/);
    const log = session.messages.map((m, i) => JSON.stringify(encodeMessageEvent(m, 'm' + i, i < 2))).join('\n') + '\n';
    const replay = replaySessionLog(log);
    const reopened = normalizeSession({...buildSessionMeta(session), messages: replay.messages, archived: replay.archived})!;
    const third = await consult(hostFixture(), reopened, '按年呢？', '一百二十元');
    assert.deepEqual(third.slice(1, 4), second.slice(1));
    assert.deepEqual(third[4], {role: 'assistant', content: '每月十元'});
    assert.doesNotMatch(JSON.stringify(third), /13800138000|原始参数|SENTINEL|仅供核实/);
});

test('顾问上下文跟随账号、条目、模型和会话，失败、中断与其他工具不会混入', async () => {
    const fixture = hostFixture();
    const session: any = {id: 's', advisorModelRef: 'a2|strong', messages: []};
    await consult(fixture, session, '第一问', '第一答');
    const first = session.messages[0];
    for (const patch of [{advisorSessionId: 'fork'}, {advisorRef: 'a3|strong'}, {advisorRef: 'a2|other'},
        {advisorName: '旧模型'}, {status: 'error'}, {status: 'running'}, {interrupted: true},
        {sideInherited: true}, {name: 'read_file'}, {advisorPrompt: undefined}, {persistBudgeted: true}]) {
        session.messages.push({...first, ...patch});
    }
    const next = await consult(fixture, session, '追问', '第二答');
    assert.equal(next.length, 4);
    assert.equal(next[2].content, '第一答');
    const fork = {...session, id: 'new', messages: [...session.messages]};
    assert.equal((await consult(fixture, fork, '新会话', '好')).length, 2);
    fixture.advisor.models[0].model = 'changed';
    assert.equal((await consult(fixture, session, '换模型', '好')).length, 2);
    fixture.advisor.models[0].model = 'strong-pro';
    const back = await consult(fixture, session, '切回来', '好');
    assert.deepEqual(back.filter(m => m.role === 'assistant').map(m => m.content), ['第一答', '第二答']);
});

test('重放时按新隐私策略复查双方文本，窗口不足只剔除最旧的整对问答', async () => {
    const fixture = hostFixture();
    fixture.advisor.privacy = {enabled: false, level: 'l1'};
    const session: any = {id: 's', advisorModelRef: 'a2|strong', messages: []};
    await consult(fixture, session, '旧'.repeat(900), '早期答复');
    await consult(fixture, session, '电话 13838385438', '回拨 13712345678');
    assert.match(session.messages[1].advisorPrompt, /13838385438/);
    session.privacyMode = 'on';
    session.privacyLevel = 'l1';
    // 给系统提示、脱敏声明和最近一对问答留 1012 tokens，首轮问题和背景合计超过 1350。
    fixture.advisor.models[0].contextWindow = 2100;
    const next = await consult(fixture, session, '继续 13912345678', '好的');
    assert.deepEqual(next.map(m => m.role), ['system', 'user', 'assistant', 'user']);
    assert.match(next[1].content, /电话/);
    assert.match(next[2].content, /回拨/);
    assert.doesNotMatch(JSON.stringify(next), /早期答复|13838385438|13712345678|13912345678/);
});

test('整理后从归档尾部续聊，等待归档时取消不会再发送', async () => {
    const session: any = {id: 's', advisorModelRef: 'a2|strong', messages: []};
    await consult(hostFixture(), session, '归档前', '早期答复');
    const event = JSON.stringify(encodeMessageEvent(session.messages.pop(), 'm1', true));
    session._archiveSidecarTotal = 1;
    const disk = createSessionDiskStore({backend: {
        AISessionReadArchive: async (_id, _offset, count) => ({total: 1, events: count ? [event] : []}),
    }, genId: () => 'id', onError: assert.fail, onTidy: () => {}});
    const fromArchive = await consult(hostFixture(disk.readArchiveTail), session, '归档后', '好');
    assert.equal(fromArchive[2].content, '早期答复');
    let resume: (messages: unknown[]) => void;
    const {host, sent} = hostFixture(() => new Promise(resolve => { resume = resolve; }));
    const answer = host.consult({question: '取消'}, {session, stream: {sessionId: 's'}});
    host.cancel('s');
    resume!([]);
    await assert.rejects(answer, /取消/);
    assert.equal(sent.length, 0);
});

test('读归档时更换顾问会取消，收紧隐私策略对待发送的问答立即生效', async () => {
    const session = {id: 's', advisorModelRef: 'a2|strong', messages: [], _archiveSidecarTotal: 1};
    const fixture = hostFixture(async () => []);
    const {host, sent, advisor} = fixture;
    const answer = host.consult({question: '原问题'}, {session, stream: {sessionId: 's'}});
    session.advisorModelRef = 'a2|other';
    await assert.rejects(answer, /取消/);
    assert.equal(sent.length, 0);
    session.advisorModelRef = 'a2|strong';
    advisor.privacy = {enabled: false, level: 'l2'};
    const pending = consult(fixture, session, '电话 13800138000', '建议');
    advisor.privacy = {enabled: true, level: 'l3'};
    assert.doesNotMatch(JSON.stringify(await pending), /13800138000/);
});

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

test('顾问按自己的档位发请求，可跟随默认、关闭及启用扩展思考', async () => {
    const {host, sent, advisor} = hostFixture();
    const model = advisor.models[0];
    Object.assign(model, {reasoningMode: 'openai', reasoningEffort: 'medium'});
    async function request(level: string) {
        const session = {id: 's', advisorModelRef: 'a2|strong', advisorReasoningLevel: level,
            reasoningOverride: {profileId: 'a1', modelId: 'main', level: 'low'}};
        const pending = host.consult({question: '评估方案'}, {session, stream: {sessionId: 's'}});
        const {id, cfg} = sent.at(-1);
        host.handleStreamEvent('ai-chunk', {id, delta: '建议'});
        host.handleStreamEvent('ai-done', {id, finishReason: 'stop'});
        await pending;
        return cfg;
    }
    assert.equal((await request('high')).reasoningEffort, 'high');
    assert.equal((await request('auto')).reasoningEffort, '');
    assert.equal((await request('')).reasoningEffort, 'medium');
    assert.equal(model.reasoningEffort, 'medium', '不改共享模型');
    advisor.provider = 'anthropic';
    const cfg = await request('high');
    assert.equal(cfg.thinking, true);
    assert.equal(cfg.thinkingBudget, 16000);
    assert.equal(cfg.maxTokens, cfg.thinkingBudget + 1024);
    assert.equal((await request('none')).thinking, false);
    assert.equal(model.outputWindow, 4096);
});

test('顾问档位随引用保存，合并时保留待写入档位并接收其他窗口的清除', () => {
    const live = {id: 's', advisorModelRef: 'a1|m1', advisorReasoningLevel: 'high', messages: []};
    const meta = buildSessionMeta(live);
    assert.equal(normalizeSession(meta)?.advisorReasoningLevel, 'high');
    assert.equal(normalizeSession({...meta, advisorModelRef: ''})?.advisorReasoningLevel, '');
    const reset = {...meta, advisorReasoningLevel: ''};
    assert.equal(sessionMetaMatches(reset, live), false);
    const pending = {...live, _metaDisk: reset};
    const disk = {...reset};
    mergeLoadedSessions([pending], [disk], {metaOf: buildSessionMeta});
    assert.equal(disk.advisorReasoningLevel, 'high');
    overlayHydrated([pending], [reset]);
    assert.equal(pending.advisorReasoningLevel, 'high');
    const synced = {...live, _metaDisk: meta};
    overlayHydrated([synced], [reset]);
    assert.equal(synced.advisorReasoningLevel, '');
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
    assert.match(await blocked({question: '问'}, {session: {...session, mode: 'chat', workTools: true}}), /无法咨询/);
    assert.match(await blocked({question: '问'}, {session: {...session, planMode: true}}), /无法咨询/);
    assert.match(await blocked({question: '问'}, {session, agentDepth: 1}), /无法咨询/);
    assert.match(await blocked({question: ''}, {session}), /非空/);
    assert.equal(called, 0);
    const restored = normalizeMessage({role: 'tool', name: 'consult_advisor', advisorName: 'Strong', content: '建议'});
    assert.equal(restored?.advisorName, 'Strong');
    const unrelated = normalizeMessage({role: 'tool', name: 'read_file', advisorName: 'Injected', content: ''});
    assert.equal(unrelated?.advisorName, undefined);
});

test('历史聊天即使保存着有效顾问也不发请求', async () => {
    const {host, sent} = hostFixture();
    const session = {id: 's', mode: 'chat', advisorModelRef: 'a2|strong', workTools: true};
    assert.equal(host.available(session), false);
    await assert.rejects(host.consult({question: '问'}, {session, stream: {sessionId: 's'}}), /顾问不可用/);
    assert.equal(sent.length, 0);
    assert.equal(host.available({...session, mode: 'work'}), true);
});

test('同模型、失效引用、支线和子代理会话均不提供顾问', async () => {
    const {host} = hostFixture();
    assert.equal(host.available({id: 's', advisorModelRef: 'a1|main'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|gone'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', sideOf: 'parent'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', parentSessionId: 'parent'}), false);
    assert.equal(host.available({id: 's', advisorModelRef: 'a2|strong', archivedAt: 123}), false);
});
