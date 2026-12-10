// ai-external-tools 测试（v2）：来源归一化、能力绑定、增量补丁、可用性判定与结果格式化。
//
// v2 形状：sources{} / capabilities{mode:builtin|source|off} / builtinProviders{}；
// 运行态判定 effectiveExternalMode 仍输出 builtin|provider|mcp|off（执行词汇不变）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildExternalToolsPatch,
    defaultExternalToolsConfig,
    defaultSearchCount,
    effectiveExternalMode,
    externalBoundProvider,
    externalCapabilityProviderReady,
    externalCapabilityUsable,
    externalProviderById,
    externalProviderReady,
    externalToolsAvailability,
    formatAsrOutput,
    formatMcpSourceLine,
    formatOcrOutput,
    formatTtsOutput,
    normalizeExternalToolsConfig,
} from '../../../src/ai/tools/ai-external-tools.ts';

test('默认配置（v2）：搜索 Bing / 抓取自写内置，OCR/TTS/ASR 关闭，无来源与账号', () => {
    const cfg = defaultExternalToolsConfig();
    assert.equal(cfg.version, 2);
    assert.deepEqual(cfg.sources, {});
    assert.deepEqual(cfg.builtinProviders, {});
    assert.equal(cfg.capabilities.search.mode, 'builtin');
    assert.equal(cfg.capabilities.search.builtin, 'bing');
    assert.equal(cfg.capabilities.fetch.builtin, 'fetcher');
    for (const key of ['ocr', 'tts', 'asr']) assert.equal(cfg.capabilities[key].mode, 'off');
    assert.equal(cfg.searchCount, 10);
});

test('normalize：解开 {config} 包裹、裁剪搜索条数、来源与账号归一', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {
                everything: {transport: 'stdio', command: ' npx ', args: ['-y', 'srv'], enabledTools: ['echo'], notes: '  自检  '},
                remote: {transport: 'http', url: 'https://x/mcp', enabledTools: []},
            },
            builtinProviders: {p1: {id: 'p1', name: ' 主账号 ', enabled: true, baseUrl: ' https://x/v1/tools ', keyRef: 'dpapi:builtin-p1'}},
            capabilities: {
                search: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'},
                ocr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'},
                tts: {mode: 'source', sourceId: 'everything', tool: 'speak'},
            },
            searchCount: 999,
        },
    });
    assert.equal(cfg.searchCount, 50);
    assert.equal(cfg.sources.everything.command, 'npx');
    assert.equal(cfg.sources.everything.notes, '自检');
    assert.equal(cfg.sources.remote.transport, 'http');
    assert.equal(cfg.sources.remote.url, 'https://x/mcp');
    assert.equal(cfg.builtinProviders.p1.name, '主账号');
    assert.equal(cfg.builtinProviders.p1.keyRef, 'dpapi:builtin-p1');
    assert.equal(cfg.builtinProviders.p1.apiKeySet, true);
    // 派生视图：providers 数组 + mcpBindings
    assert.equal(cfg.providers.length, 1);
    assert.equal(cfg.providers[0].id, 'p1');
    assert.equal(cfg.mcpBindings.tts, 'mcp__everything__speak');
    assert.equal(cfg.mcpBindings.search, '');
});

test('normalize：悬空引用清空（provider / source 都不存在 → 清空，不保留原值）', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {},
            builtinProviders: {},
            capabilities: {
                ocr: {mode: 'builtin', builtin: 'deepseek', providerId: 'ghost'},
                tts: {mode: 'source', sourceId: 'gone', tool: 'say'},
            },
        },
    });
    assert.equal(cfg.capabilities.ocr.providerId, '');
    assert.equal(cfg.capabilities.tts.sourceId, '');
    assert.equal(cfg.capabilities.tts.tool, '');
});

test('normalize：非法 mode 回落（搜索/抓取内置，其余 off）', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {version: 2, capabilities: {search: {mode: 'bogus'}, ocr: {mode: 'nope'}}},
    });
    assert.equal(cfg.capabilities.search.mode, 'builtin');
    assert.equal(cfg.capabilities.ocr.mode, 'off');
    // 不支持的 builtin：ocr 选 bing（非法）应被归一为 deepseek
    const cfg2 = normalizeExternalToolsConfig({
        config: {version: 2, capabilities: {ocr: {mode: 'builtin', builtin: 'bing'}}},
    });
    assert.equal(cfg2.capabilities.ocr.builtin, 'deepseek');
});

test('normalize：明文 Key 只认 dpapi 引用，其余丢弃（安全）', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {version: 2, builtinProviders: {
            p1: {id: 'p1', name: 'x', enabled: true, keyRef: 'sk-plaintext'},
            p2: {id: 'p2', name: 'y', enabled: true, keyRef: 'dpapi:builtin-p2'},
        }},
    });
    assert.equal(cfg.builtinProviders.p1.keyRef, '');
    assert.equal(cfg.builtinProviders.p1.apiKeySet, false);
    assert.equal(cfg.builtinProviders.p2.apiKeySet, true);
});

test('effectiveExternalMode：builtin 搜索/抓取、DeepSeek 账号就绪、source 工具在快照', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {src: {transport: 'stdio', command: 'x', enabledTools: ['search']}},
            builtinProviders: {
                p1: {id: 'p1', name: '就绪', enabled: true, keyRef: 'dpapi:builtin-p1'},
                p2: {id: 'p2', name: '缺Key', enabled: true},
                p3: {id: 'p3', name: '停用', enabled: false, keyRef: 'dpapi:builtin-p3'},
            },
            capabilities: {
                search: {mode: 'source', sourceId: 'src', tool: 'search'},
                fetch: {mode: 'builtin', builtin: 'fetcher'},
                ocr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'},
                tts: {mode: 'builtin', builtin: 'deepseek', providerId: 'p2'},
                asr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p3'},
            },
        },
    });
    assert.equal(effectiveExternalMode(cfg, 'search', ['mcp__src__search']), 'mcp', 'source 工具在快照');
    assert.equal(effectiveExternalMode(cfg, 'search', []), 'off', 'source 工具不在快照 → off');
    assert.equal(effectiveExternalMode(cfg, 'fetch', []), 'builtin', '内置抓取');
    assert.equal(effectiveExternalMode(cfg, 'ocr', []), 'provider', 'DeepSeek 账号就绪');
    assert.equal(effectiveExternalMode(cfg, 'tts', []), 'off', '缺 Key');
    assert.equal(effectiveExternalMode(cfg, 'asr', []), 'off', '账号停用');
    assert.equal(externalBoundProvider(cfg, 'ocr')?.id, 'p1');
    assert.equal(externalCapabilityProviderReady(cfg, 'ocr'), true);
    assert.equal(externalCapabilityProviderReady(cfg, 'tts'), false);
    assert.deepEqual(externalToolsAvailability(cfg, ['mcp__src__search']), {
        search: 'mcp', fetch: 'builtin', ocr: 'provider', tts: 'off', asr: 'off',
    });
});

test('externalProviderReady / externalProviderById：掩码就绪判定与按 id 取', () => {
    const cfg = normalizeExternalToolsConfig({
        config: {version: 2, builtinProviders: {p1: {id: 'p1', name: 'A', enabled: true, keyRef: 'dpapi:builtin-p1'}}},
    });
    assert.equal(externalProviderById(cfg, 'p1')?.name, 'A');
    assert.equal(externalProviderById(cfg, 'nope'), null);
    assert.equal(externalProviderReady(externalProviderById(cfg, 'p1')), true);
    assert.equal(externalProviderReady({enabled: true, apiKeySet: false}), false);
});

test('buildExternalToolsPatch：来源按名 upsert/删除、账号按 id upsert/删除、能力按键 diff', () => {
    const base = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {
                a: {transport: 'stdio', command: 'npx', args: ['-y', 'a'], enabledTools: ['t']},
                b: {transport: 'stdio', command: 'npx', args: ['-y', 'b'], enabledTools: []},
            },
            builtinProviders: {
                p1: {id: 'p1', name: '一', enabled: true, baseUrl: 'https://a/v1/tools', keyRef: 'dpapi:builtin-p1'},
            },
            capabilities: {ocr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'}},
            searchCount: 10,
        },
    });
    // 无改动 → 空补丁
    assert.deepEqual(buildExternalToolsPatch(base, base), {});

    // 改来源参数 → sources 里只带 a，且 tombstone:true（更新已有）
    const changedSrc = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {
                a: {transport: 'stdio', command: 'npx', args: ['-y', 'a', '--flag'], enabledTools: ['t']},
                b: {transport: 'stdio', command: 'npx', args: ['-y', 'b'], enabledTools: []},
            },
            builtinProviders: base.builtinProviders,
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
            version: 2,
            sources: {a: {transport: 'stdio', command: 'npx', args: ['-y', 'a'], enabledTools: ['t']}},
            builtinProviders: base.builtinProviders,
            capabilities: base.capabilities,
            searchCount: 10,
        },
    });
    assert.deepEqual(buildExternalToolsPatch(base, removedSrc).deletedSourceIds, ['b']);

    // 改账号名 → builtinProviders 带 tombstone、不带明文 Key
    const renamed = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: base.sources,
            builtinProviders: {p1: {id: 'p1', name: '一改名', enabled: true, baseUrl: 'https://a/v1/tools', keyRef: 'dpapi:builtin-p1'}},
            capabilities: base.capabilities,
            searchCount: 10,
        },
    });
    const pr = buildExternalToolsPatch(base, renamed);
    assert.deepEqual(pr.builtinProviders.p1, {id: 'p1', name: '一改名', enabled: true, baseUrl: 'https://a/v1/tools', tombstone: true});
    assert.ok(!('apiKey' in pr.builtinProviders.p1), '补丁不带明文 Key');

    // 改能力绑定 + 条数
    const rebound = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: base.sources,
            builtinProviders: base.builtinProviders,
            capabilities: {ocr: {mode: 'source', sourceId: 'a', tool: 't'}},
            searchCount: 12,
        },
    });
    const pb = buildExternalToolsPatch(base, rebound);
    assert.deepEqual(pb.capabilities, {ocr: {mode: 'source', sourceId: 'a', tool: 't'}});
    assert.equal(pb.searchCount, 12);
});

test('buildExternalToolsPatch：删账号 → deletedProviderIds；关闭能力只带 mode', () => {
    const base = normalizeExternalToolsConfig({
        config: {
            version: 2,
            sources: {},
            builtinProviders: {p1: {id: 'p1', name: '一', enabled: true, keyRef: 'dpapi:builtin-p1'}},
            capabilities: {ocr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'}},
        },
    });
    const noProvider = normalizeExternalToolsConfig({
        config: {version: 2, sources: {}, builtinProviders: {}, capabilities: {ocr: {mode: 'off'}}},
    });
    const p = buildExternalToolsPatch(base, noProvider);
    assert.deepEqual(p.deletedProviderIds, ['p1']);
    assert.deepEqual(p.capabilities, {ocr: {mode: 'off'}});
});

test('externalCapabilityUsable：builtin/provider 全档、MCP 写档非计划、TTS 写档', () => {
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        for (const planMode of [false, true]) {
            assert.equal(externalCapabilityUsable('ocr', 'provider', scope, planMode), true);
            assert.equal(externalCapabilityUsable('asr', 'provider', scope, planMode), true);
            assert.equal(externalCapabilityUsable('search', 'builtin', scope, planMode), true);
            assert.equal(externalCapabilityUsable('tts', 'provider', scope, planMode), scope !== 'read' && !planMode);
            assert.equal(externalCapabilityUsable('ocr', 'mcp', scope, planMode), scope !== 'read' && !planMode);
            assert.equal(externalCapabilityUsable('search', 'mcp', scope, planMode), scope !== 'read' && !planMode);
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

test('formatOcrOutput：来源与费用、逐页输出、超预算标注省略', () => {
    const text = formatOcrOutput({
        pageCount: 2,
        pages: [
            {index: 0, text: '第一页', finishReason: 'stop'},
            {index: 1, text: '第二页', finishReason: 'length'},
        ],
    });
    assert.match(text, /DeepSeek OCR（2 页，约 ¥0\.003）/);
    assert.match(text, /--- 第 1 页 ---/);
    assert.match(text, /该页输出达到上限/);
    const big = formatOcrOutput({
        pageCount: 2,
        pages: [
            {index: 0, text: 'ok', finishReason: 'stop'},
            {index: 1, text: 'x'.repeat(41000), finishReason: 'stop'},
        ],
    });
    assert.match(big, /已省略第 2–2 页/);
    assert.match(big, /不自动重试/);
});

test('formatTtsOutput / formatAsrOutput / MCP 来源行', () => {
    const tts = formatTtsOutput({chars: 12, voice: 'tide', relPath: '.cadt/gen/tts/a.wav', bytes: 2048});
    assert.match(tts, /DeepSeek TTS（12 字符，voice=tide）/);
    assert.match(tts, /\.cadt\/gen\/tts\/a\.wav（2\.0 KB）/);
    const asr = formatAsrOutput({durationMs: 3200, text: '你好'});
    assert.match(asr, /DeepSeek ASR（0:03，约 ¥0\.0007）/);
    assert.match(asr, /你好/);
    assert.match(formatMcpSourceLine('mcp__srv__tool'), /工具来源（MCP）.*mcp__srv__tool/);
});
