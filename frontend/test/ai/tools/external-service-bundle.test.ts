// external-service-bundle：外部能力工具的执行链（v3：能力槽有序后端列表）。
//
// 回归重点：
//   ① 配置预载必须发生在读配置之前（每个 handler 首行 loadConfig）；
//   ② 链级审批一次覆盖整条链；
//   ③ model 点名 / autoFallback 往后切 / 结果注明已切换；
//   ④ 内置后端（bing / fetcher / webmt-*）由 bundle 自己执行，MCP 后端经 invokeBackend。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalServiceToolHandlers} from '../../../src/ai/tools/bundles/external-service-bundle.ts';
import {TTS_MAX_CHARS} from '../../../src/ai/tools/ai-external-tools.ts';

const bingBackend = {name: 'bing', builtin: 'bing'};
const fetcherBackend = {name: 'fetcher', builtin: 'fetcher'};
const mcpBackend = (name = 'mcp') => ({name, source: 'srv', tool: 'search'});

function make(opts: any = {}) {
    const calls: any = {load: 0, backends: [], approvals: [], read: []};
    const defaultChain = opts.chain || {backends: [bingBackend], autoFallback: false};
    const handlers = createExternalServiceToolHandlers({
        backend: opts.backend || {},
        loadConfig: async () => {
            calls.load += 1;
            return {};
        },
        config: () => ({}),
        capabilityChain: (capability: string) => (opts.chains && opts.chains[capability]) || defaultChain,
        approveCapabilityChain: async (capability: string, backends: any[]) => {
            calls.approvals.push({capability, backends});
            return opts.approval || '';
        },
        invokeBackend: async (backend: any, input: any) => {
            calls.backends.push({backend, input});
            if (opts.invoke) return opts.invoke(backend, input);
            return {ok: true, text: JSON.stringify({ok: true, text: '远端正文'})};
        },
        fileNameOf: (path: any) => String(path || '').split(/[\\/]/).pop(),
        gateWebTarget: async () => opts.blocked || '',
        resolveReadPathWithApproval: async (ctx: any, tool: string, path: any) => {
            calls.read.push({tool, path});
            return opts.unreadable ? {ok: false, message: '用户拒绝读取'} : {ok: true, path: path || 'D:/w/a.png'};
        },
        sessionScopeRoot: () => (opts.workspace === undefined ? 'D:/w' : opts.workspace),
    });
    return {handlers, calls};
}

test('五个 handler 进门先预载配置（查表早于主文件预载段）', async () => {
    const ctx = {session: {id: 's'}, toolMessage: {}};
    const {handlers, calls} = make({
        backend: {WebSearch: async () => ({results: []}), WebFetch: async () => ({title: 't'})},
        chains: {fetch: {backends: [fetcherBackend], autoFallback: false}},
    });
    await handlers.web_search({query: 'q'}, ctx);
    await handlers.web_fetch({url: 'https://a/b'}, ctx);
    await handlers.ocr({path: 'D:/w/a.png'}, ctx).catch(() => {});
    await handlers.text_to_speech({text: 'hi'}, ctx).catch(() => {});
    await handlers.transcribe_audio({path: 'D:/w/a.wav'}, ctx).catch(() => {});
    assert.equal(calls.load, 5, '每个 handler 都必须自己预载');
});

test('web_search：空查询拒绝；无可用后端报错；内置 Bing 执行', async () => {
    await assert.rejects(() => make({}).handlers.web_search({query: '  '}, {}), /搜索词为空/);
    await assert.rejects(
        () => make({chain: {backends: [], autoFallback: false}}).handlers.web_search({query: 'q'}, {}),
        /未配置可用后端/,
    );
    const {handlers} = make({
        backend: {WebSearch: async () => ({results: [{title: 'T', url: 'https://x', snippet: 'S'}]})},
    });
    const out = await handlers.web_search({query: 'q'}, {});
    assert.match(out, /T/);
    assert.doesNotMatch(out, /补搜/);
});

test('web_search：Bing 缩短搜索词时回显原词和实际搜索词', async () => {
    const {handlers} = make({
        backend: {WebSearch: async () => ({searchedQuery: '我与地坛 史铁生', results: [{title: '我与地坛'}]})},
    });
    const out = await handlers.web_search({query: '我与地坛 史铁生 散文 赏析'}, {});
    assert.match(out, /搜索「我与地坛 史铁生 散文 赏析」.*短词「我与地坛 史铁生」补搜/);
});

test('web_search：MCP 后端结果取 text；model 点名不存在时报可用清单', async () => {
    const {handlers, calls} = make({
        chain: {backends: [mcpBackend('ctx7'), bingBackend], autoFallback: false},
    });
    const out = await handlers.web_search({query: 'q', model: 'ctx7'}, {});
    assert.equal(out, '远端正文');
    assert.equal(calls.backends[0].input.model, undefined, 'model 只用于点名，不传给远端工具');
    assert.equal(calls.approvals.length, 1, '链级审批一次');
    assert.equal(calls.approvals[0].backends.length, 1, '从点名位置开始的候选链');
    await assert.rejects(
        () => handlers.web_search({query: 'q', model: 'nope'}, {}),
        /未找到后端「nope」；可用：ctx7、bing/,
    );
});

test('web_search：model 点名接受内置实现名；输出回显可点名的实际后端名', async () => {
    const namedBuiltin = {name: 'backend-2', builtin: 'bing'};
    const {handlers} = make({
        chain: {backends: [namedBuiltin, mcpBackend('search')], autoFallback: false},
        backend: {WebSearch: async () => ({results: [{title: 'T', url: 'https://x', snippet: 'S'}]})},
    });
    const out = await handlers.web_search({query: 'q', model: 'bing'}, {});
    assert.match(out, /后端 backend-2 · 内置 Bing/, '结果头要写出后端名，模型才知道 model 该填什么');
    assert.match(out, /T/);
    await assert.rejects(
        () => handlers.web_search({query: 'q', model: 'nope'}, {}),
        /未找到后端「nope」；可用：backend-2（内置 bing）、search/,
    );
});

test('web_search：autoFallback 开启时首个后端失败切到下一个，结果注明', async () => {
    const {handlers, calls} = make({
        chain: {backends: [mcpBackend('m'), bingBackend], autoFallback: true},
        invoke: async () => {
            throw new Error('连接超时');
        },
        backend: {WebSearch: async () => ({results: [{title: '内置结果', url: 'https://x', snippet: 'S'}]})},
    });
    const out = await handlers.web_search({query: 'q'}, {});
    assert.match(out, /第 1 个后端「srv\/search」失败（连接超时），已改用下一个/);
    assert.match(out, /内置结果/);
    assert.equal(calls.backends.length, 1, '只尝试到成功为止');
});

test('web_search：单选模式失败不切换，全部失败给摘要', async () => {
    const {handlers} = make({
        chain: {backends: [mcpBackend('m'), bingBackend], autoFallback: false},
        invoke: async () => {
            throw new Error('401 参数错误');
        },
        backend: {WebSearch: async () => ({results: [{title: '不该用', url: 'https://x', snippet: 'S'}]})},
    });
    await assert.rejects(() => handlers.web_search({query: 'q'}, {}), /401 参数错误/);
});

test('web_search：链级审批被拒时不调用任何后端', async () => {
    const {handlers, calls} = make({
        chain: {backends: [mcpBackend('m'), bingBackend], autoFallback: true},
        approval: '用户未允许调用外部能力：mcp__srv__search',
    });
    assert.equal(await handlers.web_search({query: 'q'}, {}), '用户未允许调用外部能力：mcp__srv__search');
    assert.equal(calls.backends.length, 0);
});

test('web_fetch：URL 非法直接拒绝；域名闸拦住时不抓取；内置抓取执行', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.web_fetch({url: 'file:///c:/a'}, {}), /URL 无效/);
    const blocked = make({blocked: '项目规则禁止访问该域名'});
    assert.equal(await blocked.handlers.web_fetch({url: 'https://a/b'}, {}), '项目规则禁止访问该域名');
    const ok = make({chain: {backends: [fetcherBackend], autoFallback: false}, backend: {WebFetch: async () => ({title: '内置页'})}});
    assert.match(await ok.handlers.web_fetch({url: 'https://a/b'}, {}), /内置页/);
});

test('ocr：读路径被拒直接返回；无内置实现时报错；MCP 后端可执行', async () => {
    const denied = await make({unreadable: true}).handlers.ocr({path: 'D:/x/a.png'}, {});
    assert.match(denied, /^【tool:error】code=DENY /);
    await assert.rejects(
        () => make({chain: {backends: [{name: 'bing', builtin: 'bing'}], autoFallback: false}}).handlers.ocr({path: 'D:/w/a.png'}, {}),
        /OCR 没有内置实现/,
    );
    const {handlers, calls} = make({chain: {backends: [mcpBackend('ocr')], autoFallback: false}});
    assert.equal(await handlers.ocr({path: 'D:/w/a.png', purpose: 'rich_layout_recognition'}, {}), '远端正文');
    assert.equal(calls.backends[0].input.purpose, 'rich_layout_recognition');
    assert.equal(calls.backends[0].input.workspace, 'D:/w', 'workspace 宿主注入');
});

test('text_to_speech：空文本与超长拒绝；无工作区拒绝；MCP 后端结果原样返回', async () => {
    await assert.rejects(() => make({}).handlers.text_to_speech({text: ' '}, {}), /朗读文本为空/);
    await assert.rejects(
        () => make({}).handlers.text_to_speech({text: 'x'.repeat(TTS_MAX_CHARS + 1)}, {}),
        /字符，请分段后再试/,
    );
    await assert.rejects(
        () => make({workspace: '', chain: {backends: [mcpBackend('tts')], autoFallback: false}})
            .handlers.text_to_speech({text: 'hi'}, {}),
        /当前没有工作区/,
    );
    const {handlers, calls} = make({chain: {backends: [mcpBackend('tts')], autoFallback: false}});
    await handlers.text_to_speech({text: 'hi', voice: 'tide'}, {});
    assert.equal(calls.backends[0].input.voice, 'tide');
});

test('transcribe_audio：读授权后把路径交给后端', async () => {
    const {handlers, calls} = make({chain: {backends: [mcpBackend('asr')], autoFallback: false}});
    assert.equal(await handlers.transcribe_audio({path: 'D:/w/a.wav'}, {}), '远端正文');
    assert.equal(calls.backends[0].input.path, 'D:/w/a.wav');
});

test('translate_text：内置 webmt 引擎执行；缺目标语言拒绝', async () => {
    await assert.rejects(() => make({}).handlers.translate_text({text: 'hi'}, {}), /缺少目标语言/);
    const {handlers} = make({
        chain: {backends: [{name: 'webmt-google', builtin: 'webmt-google'}], autoFallback: false},
        backend: {WebMTTranslate: async () => ({text: '你好'})},
    });
    assert.equal(await handlers.translate_text({text: 'hi', targetLang: 'zh-CN'}, {}), '你好');
});

test('能力槽超时：内置与 MCP 后端都拿到该能力的超时预算', async () => {
    // 内置分支：超时作为第三个参数传给 WebSearch（Go 侧据此建 ctx，硬取消）。
    let seen: any = null;
    const builtin = make({
        backend: {
            WebSearch: async (_query: any, _max: any, timeoutMs: any) => {
                seen = timeoutMs;
                return {results: []};
            },
        },
    });
    await builtin.handlers.web_search({query: 'q'}, {});
    assert.equal(seen, 30000, '未配置时用能力默认 30 秒');

    // MCP 分支：预算随 input 下发，执行侧据此给 MCPCallTool 建 ctx。
    const mcp = make({chain: {backends: [mcpBackend('ctx7')], autoFallback: false}});
    await mcp.handlers.web_search({query: 'q'}, {});
    assert.equal(mcp.calls.backends[0].input.timeoutMs, 30000);
});

test('web_search：后端「走系统代理」作为第 4 参数传给 WebSearch（缺省 false）', async () => {
    const seen: any[] = [];
    const backend = {WebSearch: async (...args: any[]) => { seen.push(args); return {results: []}; }};
    await make({backend}).handlers.web_search({query: 'q'}, {});
    assert.equal(seen[0][3], false, '缺省仅直连');
    for (const systemProxy of [true, false]) {
        await make({backend, chain: {backends: [{name: 'bing', builtin: 'bing', systemProxy}], autoFallback: false}})
            .handlers.web_search({query: 'q'}, {});
    }
    assert.deepEqual(seen.map(args => args[3]), [false, true, false], '关闭后不沿用此前开启的代理设置');
});
