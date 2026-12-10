// external-service-bundle：外部能力来源五工具（B9 从 executeToolInner 的 switch 抽出）。
//
// 这一族的回归风险不在格式化（那些纯函数各有自己的测试），而在**两处顺序**：
//   ① 配置预载必须发生在读 config 之前——注册表查表早于主文件那段预载，bundle 得自己补，
//      漏了就会拿默认配置判模式（用户关掉的通道静默照跑）；
//   ② mode 的三条分支（mcp / provider / 内置）与两条审批口不可互换，回退文案不许合并。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalServiceToolHandlers} from '../../../src/ai/tools/bundles/external-service-bundle.ts';
import {TTS_MAX_CHARS} from '../../../src/ai/tools/ai-external-tools.ts';

const BINDINGS = {search: 'srv/search', fetch: 'srv/fetch', ocr: 'srv/ocr', tts: 'srv/tts', asr: 'srv/asr'};

function make(opts: any = {}) {
    const calls: any = {load: 0, mcp: [], upload: [], write: [], read: [], asr: []};
    const config = {mcpBindings: BINDINGS, baseUrl: 'https://api.example.com/v1'};
    const handlers = createExternalServiceToolHandlers({
        backend: opts.backend || {},
        // 预载成「第一次读 config 之前」发生：计数即证据
        loadConfig: async () => {
            calls.load += 1;
            return config;
        },
        config: () => opts.config || config,
        modeOf: (capability) => (opts.modes && opts.modes[capability]) || 'builtin',
        providerHost: () => 'api.example.com',
        fileNameOf: (path) => String(path || '').split(/[\\/]/).pop(),
        gateWebTarget: async () => opts.blocked || '',
        resolveReadPathWithApproval: async (ctx, tool, path) => {
            calls.read.push({tool, path});
            return opts.unreadable ? {ok: false, message: '用户拒绝读取'} : {ok: true, path: path || 'D:/w/a.png'};
        },
        sessionScopeRoot: () => (opts.workspace === undefined ? 'D:/w' : opts.workspace),
        invokeExternalMcp: async (capability, params) => {
            calls.mcp.push({capability, params});
            return opts.mcp || {ok: true, text: '远端正文'};
        },
        approveProviderUpload: async () => {
            calls.upload.push(1);
            return opts.uploadDenied || '';
        },
        approveExternalWrite: async () => {
            calls.write.push(1);
            return opts.writeDenied || '';
        },
    });
    // transcribe_audio 的后端调用要能观察到 wavBase64
    if (opts.backend && opts.backend.ExternalASR) {
        const inner = opts.backend.ExternalASR;
        opts.backend.ExternalASR = async (...args) => {
            calls.asr.push(args);
            return inner(...args);
        };
    }
    return {handlers, calls};
}

test('五个 handler 进门先预载配置（注册表查表早于主文件预载段）', async () => {
    const ctx = {session: {id: 's'}, toolMessage: {}};
    const builtin = {WebSearch: async () => ({results: []}), WebFetch: async () => ({title: 't'}), ExternalASR: async () => ({text: 'x'})};
    const {handlers, calls} = make({backend: builtin, modes: {tts: 'builtin', ocr: 'provider'}});
    // 每个 handler 都会走到「读过 config 之后」的分支：只要 load 计数涨到 5 就说明没漏
    await handlers.web_search({query: 'q'}, ctx);
    await handlers.web_fetch({url: 'https://a/b'}, ctx);
    await handlers.ocr({path: 'D:/w/a.png'}, ctx).catch(() => {});
    await handlers.text_to_speech({text: 'hi'}, ctx).catch(() => {});
    await handlers.transcribe_audio({path: 'D:/w/a.wav'}, ctx).catch(() => {});
    assert.equal(calls.load, 5, '每个 handler 都必须自己预载：查表发生在主文件预载段之前');
});

test('web_search：空查询拒绝；off 档指向设置入口', async () => {
    await assert.rejects(() => make({}).handlers.web_search({query: '  '}, {}), /搜索词为空/);
    await assert.rejects(
        () => make({modes: {search: 'off'}}).handlers.web_search({query: 'q'}, {}),
        /网页搜索已被用户关闭（应用页面 → 外部工具）/,
    );
});

test('web_search：mcp 档回来源行 + 正文；provider 失败回退内置并注明', async () => {
    const mcpOut = await make({modes: {search: 'mcp'}}).handlers.web_search({query: 'q', maxResults: 3}, {});
    assert.match(mcpOut, /来源：工具来源（MCP）.*srv\/search/);
    assert.match(mcpOut, /远端正文/);

    const {handlers, calls} = make({
        modes: {search: 'provider'},
        backend: {
            ExternalSearch: async () => {
                throw new Error('boom');
            },
            WebSearch: async (query) => {
                calls.search = query;
                return {results: [{title: 'T', url: 'https://x', snippet: 'S'}]};
            },
        },
    });
    const out = await handlers.web_search({query: 'q'}, {});
    assert.match(out, /已回退内置 Bing/);
    assert.match(out, /外部搜索失败（boom）/);
    assert.equal(calls.search, 'q', '回退后必须真的走内置通道');
});

test('web_search：内置无结果给出下一步建议', async () => {
    const out = await make({
        modes: {search: 'builtin'},
        backend: {WebSearch: async () => ({results: []})},
    }).handlers.web_search({query: '怪词'}, {});
    assert.match(out, /没有找到结果/);
    assert.match(out, /web_fetch/);
});

test('web_fetch：URL 非法直接拒绝；域名闸拦住时不抓取', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.web_fetch({url: 'file:///c:/a'}, {}), /URL 无效/);
    const blocked = make({blocked: '项目规则禁止访问该域名'});
    const out = await blocked.handlers.web_fetch({url: 'https://a/b'}, {});
    assert.equal(out, '项目规则禁止访问该域名');
});

test('web_fetch：mcp 抓取失败回退内置并注明；provider 失败回退内置', async () => {
    const mcpFail = make({
        modes: {fetch: 'mcp'},
        mcp: {ok: false, message: '本地 MCP 拒绝'},
        backend: {WebFetch: async () => ({title: '内置页'})},
    });
    assert.equal(await mcpFail.handlers.web_fetch({url: 'https://a/b'}, {}), '本地 MCP 拒绝');

    const providerFail = make({
        modes: {fetch: 'provider'},
        backend: {
            ExternalFetch: async () => {
                throw new Error('timeout');
            },
            WebFetch: async () => ({title: '内置页'}),
        },
    });
    const out = await providerFail.handlers.web_fetch({url: 'https://a/b'}, {});
    assert.match(out, /已回退内置抓取/);
    assert.match(out, /外部抓取失败（timeout）/);
});

test('ocr：读路径被拒直接返回；provider 审批被拒不调后端；缺通道报错', async () => {
    const deniedRead = make({unreadable: true});
    const deniedText = await deniedRead.handlers.ocr({path: 'D:/x/a.png'}, {});
    assert.match(deniedText, /^【tool:error】code=DENY /, '拒绝类失败必须有前缀');
    assert.ok(deniedText.endsWith('用户拒绝读取'), '拒绝理由原文照搬');

    const deniedUpload = make({modes: {ocr: 'provider'}, uploadDenied: '用户取消了上传'});
    assert.equal(await deniedUpload.handlers.ocr({path: 'D:/w/a.png'}, {}), '用户取消了上传');
    assert.equal(deniedUpload.calls.upload.length, 1);

    await assert.rejects(
        () => make({modes: {ocr: 'provider'}}).handlers.ocr({path: 'D:/w/a.png'}, {}),
        /外部 OCR 通道不可用/,
    );
    await assert.rejects(
        () => make({modes: {ocr: 'off'}}).handlers.ocr({path: 'D:/w/a.png'}, {}),
        /OCR 未启用/,
    );
});

test('text_to_speech：空文本与超长拒绝；无工作区拒绝；成功写 targetPath', async () => {
    await assert.rejects(() => make({}).handlers.text_to_speech({text: ' '}, {}), /朗读文本为空/);
    await assert.rejects(
        () => make({}).handlers.text_to_speech({text: 'x'.repeat(TTS_MAX_CHARS + 1)}, {}),
        /字符，请分段后再试/,
    );
    await assert.rejects(() => make({workspace: ''}).handlers.text_to_speech({text: 'hi'}, {}), /当前没有工作区/);

    // toolMessage 桩：被测逻辑只往里写 targetPath，桩本身是空对象
    const msg: any = {};
    const {handlers, calls} = make({backend: {ExternalTTS: async () => ({path: 'D:/w/t.wav'})}});
    await handlers.text_to_speech({text: 'hi', voice: 'tide'}, {session: {}, toolMessage: msg});
    assert.equal(calls.write.length, 1, 'TTS 走「会写出新文件」的审批口');
    assert.equal(msg.targetPath, 'D:/w/t.wav');
});

test('transcribe_audio：直连扩名不转码；非直连缺转码通道报错；审批口是上传型', async () => {
    const direct = make({modes: {asr: 'provider'}, backend: {ExternalASR: async () => ({text: '转写'})}});
    await direct.handlers.transcribe_audio({path: 'D:/w/a.wav'}, {});
    assert.equal(direct.calls.asr[0][2], '', 'wav 直连：wavBase64 应为空串');
    assert.equal(direct.calls.upload.length, 1, 'ASR 走按上传计费的审批口');

    await assert.rejects(
        () => make({modes: {asr: 'provider'}, backend: {ExternalASR: async () => ({text: 'x'})}})
            .handlers.transcribe_audio({path: 'D:/w/a.mp3'}, {}),
        /当前版本不支持音频转码/,
    );
});
