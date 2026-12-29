// ai-external-tools 测试（v3）：来源归一化、能力槽后端列表、增量补丁、可用性判定与结果格式化。
//
// v3 形状：sources{} / capabilities{autoFallback, backends[]}；后端二选一
// {source,tool} 或 {builtin}。effectiveExternalMode 只输出 on | off。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    EXTERNAL_CAPABILITY_DEFAULT_TIMEOUT_MS,
    EXTERNAL_TIMEOUT_MAX_MS,
    EXTERNAL_TIMEOUT_MIN_MS,
    buildExternalToolsPatch,
    defaultExternalToolsConfig,
    defaultSearchCount,
    effectiveExternalMode,
    externalAvailableBackends,
    externalCapabilityUsable,
    externalSlotBackends,
    externalSlotTimeoutMs,
    externalToolsAvailability,
    formatAsrOutput,
    formatMcpSourceLine,
    formatOcrOutput,
    formatTtsOutput,
    normalizeExternalToolsConfig,
} from '../../../src/ai/tools/ai-external-tools.ts';

const builtinFetch = (name = 'fetcher') => ({autoFallback: false, backends: [{name, builtin: 'fetcher'}]});

test('默认配置（v3）：搜索 Bing / 抓取自写内置，其余槽为空；无账号派生视图', () => {
    const cfg = defaultExternalToolsConfig();
    assert.equal(cfg.version, 3);
    assert.deepEqual(cfg.sources, {});
    assert.equal(cfg.capabilities.search.backends.length, 1);
    assert.equal(cfg.capabilities.search.backends[0].builtin, 'bing');
    assert.equal(cfg.capabilities.fetch.backends[0].builtin, 'fetcher');
    for (const key of ['ocr', 'asr', 'translate', 'tts', 'image', 'video']) {
        assert.deepEqual(cfg.capabilities[key].backends, [], key + ' 默认应为空');
    }
    assert.equal('builtinProviders' in cfg, false);
    assert.equal('providers' in cfg, false);
    assert.equal('mcpBindings' in cfg, false);
    assert.equal(cfg.searchCount, 10);
});

test('normalize：解开 {config} 包裹、来源归一、后端列表与 rename/extra 保留', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {
                everything: {transport: 'stdio', command: ' npx ', args: ['-y', 'srv'], enabledTools: ['echo', 'search'], notes: '  自检  '},
                remote: {transport: 'http', url: 'https://x/mcp', enabledTools: []},
            },
            capabilities: {
                search: {autoFallback: true, backends: [
                    {name: 'ctx7', source: 'everything', tool: 'search', rename: {query: 'q'}, extra: {engine: 'google'}},
                    {name: 'bing', builtin: 'bing'},
                ]},
                tts: {backends: [{name: 'core', source: 'everything', tool: 'echo'}]},
            },
            searchCount: 999,
        },
    });
    assert.equal(cfg.searchCount, 50);
    assert.equal(cfg.sources.everything.command, 'npx');
    assert.equal(cfg.sources.everything.notes, '自检');
    assert.equal(cfg.sources.remote.transport, 'http');
    const search = cfg.capabilities.search;
    assert.equal(search.autoFallback, true);
    assert.equal(search.backends.length, 2);
    assert.equal(search.backends[0].rename.query, 'q');
    assert.equal(search.backends[0].extra.engine, 'google');
    assert.equal(cfg.capabilities.tts.backends.length, 1);
});

test('normalize：非法后端丢弃（悬空来源 / 未勾选工具 / 内置不适用 / 二选一 / 重名）', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {src: {transport: 'stdio', command: 'x', enabledTools: ['search']}},
            capabilities: {
                search: {backends: [
                    {name: 'ok', source: 'src', tool: 'search'},
                    {name: 'gone', source: 'missing', tool: 'search'},
                    {name: 'not-on', source: 'src', tool: 'nope'},
                    {name: 'both', source: 'src', tool: 'search', builtin: 'bing'},
                    {name: 'dup', builtin: 'bing'},
                    {name: 'dup', builtin: 'bing'},
                ]},
                ocr: {backends: [{name: 'bing-ocr', builtin: 'bing'}]},
            },
        },
    });
    assert.equal(cfg.capabilities.search.backends.length, 2);
    assert.deepEqual(cfg.capabilities.search.backends.map((b) => b.name), ['ok', 'dup']);
    assert.deepEqual(cfg.capabilities.ocr.backends, []);
});

test('effectiveExternalMode（on/off）：内置恒可用，MCP 后端看快照，空列表关闭', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {src: {transport: 'stdio', command: 'x', enabledTools: ['search']}},
            capabilities: {
                search: {backends: [{name: 'src', source: 'src', tool: 'search'}]},
                fetch: {backends: [{name: 'fetcher', builtin: 'fetcher'}]},
                ocr: {backends: []},
                asr: {backends: [{name: 'gone', source: 'ghost', tool: 'x'}]},
            },
        },
    });
    assert.equal(effectiveExternalMode(cfg, 'search', ['mcp__src__search']), 'on', 'source 工具在快照');
    assert.equal(effectiveExternalMode(cfg, 'search', []), 'off', 'source 工具不在快照 → off');
    assert.equal(effectiveExternalMode(cfg, 'fetch', []), 'on', '内置后端恒可用');
    assert.equal(effectiveExternalMode(cfg, 'ocr', []), 'off', '空列表关闭');
    assert.equal(effectiveExternalMode(cfg, 'asr', []), 'off', '悬空后端被归一丢弃');
    assert.deepEqual(externalToolsAvailability(cfg, ['mcp__src__search']), {
        search: 'on', fetch: 'on', ocr: 'off', asr: 'off', translate: 'off', tts: 'off', image: 'off', video: 'off',
    });
});

test('externalAvailableBackends / externalSlotBackends：保持配置顺序、不可用只跳过', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {src: {transport: 'stdio', command: 'x', enabledTools: ['search']}},
            capabilities: {
                search: {backends: [
                    {name: 'mcp', source: 'src', tool: 'search'},
                    {name: 'bing', builtin: 'bing'},
                ]},
            },
        },
    });
    assert.deepEqual(externalSlotBackends(cfg, 'search').map((b) => b.name), ['mcp', 'bing']);
    assert.deepEqual(externalAvailableBackends(cfg, 'search', []).map((b) => b.name), ['bing']);
    assert.deepEqual(externalAvailableBackends(cfg, 'search', ['mcp__src__search']).map((b) => b.name), ['mcp', 'bing']);
});

test('buildExternalToolsPatch：来源按名 diff、能力槽整槽覆盖、无账号字段', () => {
    const base = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {
                a: {transport: 'stdio', command: 'npx', args: ['-y', 'a'], enabledTools: ['search']},
                b: {transport: 'stdio', command: 'npx', args: ['-y', 'b'], enabledTools: []},
            },
            capabilities: {
                search: {autoFallback: true, backends: [{name: 'a', source: 'a', tool: 'search'}]},
            },
            searchCount: 10,
        },
    });
    // 无改动 → 空补丁
    assert.deepEqual(buildExternalToolsPatch(base, base), {});

    // 改来源参数 → sources 里只带 a，且 tombstone:true（更新已有）
    const changedSrc = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {
                a: {transport: 'stdio', command: 'npx', args: ['-y', 'a', '--flag'], enabledTools: ['search']},
                b: {transport: 'stdio', command: 'npx', args: ['-y', 'b'], enabledTools: []},
            },
            capabilities: base.capabilities,
            searchCount: 10,
        },
    });
    const p1 = buildExternalToolsPatch(base, changedSrc);
    assert.ok(p1.sources && p1.sources.a && p1.sources.a.tombstone === true, '更新已有来源带 tombstone');
    assert.ok(!p1.sources.b, '未改动来源不进补丁');

    // 删来源 b → deletedSourceIds
    const removedSrc = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: {a: {transport: 'stdio', command: 'npx', args: ['-y', 'a'], enabledTools: ['search']}},
            capabilities: base.capabilities,
            searchCount: 10,
        },
    });
    assert.deepEqual(buildExternalToolsPatch(base, removedSrc).deletedSourceIds, ['b']);

    // 改能力槽 + 条数 → 整槽覆盖，不带任何账号字段
    const rebound = normalizeExternalToolsConfig({
        config: {
            version: 3,
            sources: base.sources,
            capabilities: {search: {autoFallback: false, backends: [{name: 'b', builtin: 'bing'}]}},
            searchCount: 12,
        },
    });
    const pb = buildExternalToolsPatch(base, rebound);
    assert.deepEqual(pb.capabilities, {search: {autoFallback: false, backends: [{name: 'b', builtin: 'bing'}]}});
    assert.equal(pb.searchCount, 12);
    assert.equal('builtinProviders' in pb, false);
    assert.equal('deletedProviderIds' in pb, false);
});

test('buildExternalToolsPatch：清空槽 → backends: []（关闭）', () => {
    const base = normalizeExternalToolsConfig({config: {version: 3, capabilities: {fetch: {backends: [{name: 'fetcher', builtin: 'fetcher'}]}}}});
    const off = normalizeExternalToolsConfig({config: {version: 3, capabilities: {fetch: {backends: []}}}});
    const p = buildExternalToolsPatch(base, off);
    assert.deepEqual(p.capabilities, {fetch: {autoFallback: false, backends: []}});
});

test('externalCapabilityUsable：全档类能力按槽；tts/image/video 写档非计划', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            for (const cap of ['search', 'fetch', 'ocr', 'asr', 'translate']) {
                assert.equal(externalCapabilityUsable(cap, 'on', scope, planMode), true, cap + ' 全档');
            }
            assert.equal(externalCapabilityUsable('tts', 'on', scope, planMode), scope !== 'read' && !planMode);
            assert.equal(externalCapabilityUsable('image', 'on', scope, planMode), scope !== 'read' && !planMode);
            assert.equal(externalCapabilityUsable('video', 'on', scope, planMode), scope !== 'read' && !planMode);
            assert.equal(externalCapabilityUsable('search', 'off', scope, planMode), false);
        }
    }
});

test('defaultSearchCount：设置条数受单次上限 10 约束', () => {
    assert.equal(defaultSearchCount({searchCount: 50}), 10);
    assert.equal(defaultSearchCount({searchCount: 0}), 1);
    assert.equal(defaultSearchCount({searchCount: 7}), 7);
    assert.equal(defaultSearchCount(null), 10);
});

test('结果文案中性化：无厂商名、无写死单价；只有 result.price 时才显示费用', () => {
    const ocr = formatOcrOutput({
        pageCount: 2,
        pages: [
            {index: 0, text: '第一页', finishReason: 'stop'},
            {index: 1, text: '第二页', finishReason: 'length'},
        ],
    });
    assert.match(ocr, /^OCR（2 页）/);
    assert.doesNotMatch(ocr, /DeepSeek|¥0\.003/);
    assert.match(ocr, /--- 第 1 页 ---/);
    assert.match(ocr, /该页输出达到上限/);
    const ocrPriced = formatOcrOutput({pageCount: 2, pages: [{index: 0, text: 'a'}], price: {unit: 'page', amount: 0.0015}});
    assert.match(ocrPriced, /OCR（2 页，约 ¥0\.003）/);

    const big = formatOcrOutput({
        pageCount: 2,
        pages: [
            {index: 0, text: 'ok', finishReason: 'stop'},
            {index: 1, text: 'x'.repeat(41000), finishReason: 'stop'},
        ],
    });
    assert.match(big, /已省略第 2–2 页/);
    assert.match(big, /不自动重试/);

    const tts = formatTtsOutput({chars: 12, voice: 'tide', relPath: '.cadt/gen/tts/a.wav', bytes: 2048});
    assert.match(tts, /^语音合成（12 字符，voice=tide）/);
    assert.match(tts, /\.cadt\/gen\/tts\/a\.wav（2\.0 KB）/);
    const asr = formatAsrOutput({durationMs: 3200, text: '你好'});
    assert.match(asr, /^语音识别（0:03）/);
    assert.doesNotMatch(asr, /DeepSeek|¥0\.0007/);
    assert.match(asr, /你好/);
    assert.match(formatMcpSourceLine('mcp__srv__tool'), /^来源：mcp__srv__tool$/);
});

test('能力槽超时：归一夹取、0 省略、默认值回落', () => {
    // 读路径宽容：0 / 非法 = 0（用默认）；低于 5 秒上抬到 5 秒；超 600 秒压到 600 秒。
    const cfg = normalizeExternalToolsConfig({
        capabilities: {
            search: {autoFallback: false, timeoutMs: 1200, backends: [{name: 'bing', builtin: 'bing'}]},
            fetch: {autoFallback: false, timeoutMs: 900000, backends: [{name: 'fetcher', builtin: 'fetcher'}]},
            ocr: {autoFallback: false, timeoutMs: 'bad', backends: []},
        },
    });
    assert.equal(cfg.capabilities.search.timeoutMs, EXTERNAL_TIMEOUT_MIN_MS);
    assert.equal(cfg.capabilities.fetch.timeoutMs, EXTERNAL_TIMEOUT_MAX_MS);
    assert.equal(cfg.capabilities.ocr.timeoutMs, 0);

    // 实际预算：显式值优先，缺省回落该能力的默认值（UI 与执行侧共用同一份）。
    assert.equal(externalSlotTimeoutMs(cfg, 'search'), EXTERNAL_TIMEOUT_MIN_MS);
    assert.equal(externalSlotTimeoutMs(cfg, 'ocr'), EXTERNAL_CAPABILITY_DEFAULT_TIMEOUT_MS.ocr);
    assert.equal(externalSlotTimeoutMs(cfg, 'asr'), 300000);

    // 线格式：显式值随槽下发；未配置时不产生 capabilities 补丁（旧配置不会被判成改过）。
    const changed = buildExternalToolsPatch(
        {capabilities: {search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing'}]}}},
        {capabilities: {search: {autoFallback: false, timeoutMs: 45000, backends: [{name: 'bing', builtin: 'bing'}]}}},
    );
    assert.equal(changed.capabilities.search.timeoutMs, 45000);
    const same = buildExternalToolsPatch(
        {capabilities: {search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing'}]}}},
        {capabilities: {search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing'}]}}},
    );
    assert.equal('capabilities' in same, false);
});

test('内置 bing 的 systemProxy（走系统代理）：归一保留、缺省不写、非 true 不保留', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 3,
            capabilities: {search: {backends: [
                {name: 'bing', builtin: 'bing', systemProxy: true},
                {name: 'plain', builtin: 'bing'},
                {name: 'weird', builtin: 'bing', systemProxy: 'yes'},
            ]}},
        },
    });
    const [bing, plain, weird] = cfg.capabilities.search.backends;
    assert.equal(bing.systemProxy, true);
    assert.equal('systemProxy' in plain, false, '缺省不保留字段');
    assert.equal('systemProxy' in weird, false, '只认布尔 true');

    // 线格式：只有 true 才写出 systemProxy；关时不产生 capabilities 补丁（旧配置不会被判成改过）。
    const on = {capabilities: {search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing', systemProxy: true}]}}};
    const off = {capabilities: {search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing'}]}}};
    assert.deepEqual(buildExternalToolsPatch(off, on).capabilities.search.backends[0].systemProxy, true);
    assert.equal('capabilities' in buildExternalToolsPatch(off, off), false);
});
