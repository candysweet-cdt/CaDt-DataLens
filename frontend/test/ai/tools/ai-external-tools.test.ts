// ai-external-tools 测试：来源矩阵归一化、可用性判定（off/provider/mcp/builtin）与结果格式化。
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
    externalToolsAvailability,
    formatAsrOutput,
    formatMcpSourceLine,
    formatOcrOutput,
    formatTtsOutput,
    normalizeExternalToolsConfig,
} from '../../../src/ai/tools/ai-external-tools.ts';

test('默认配置：搜索/抓取内置，OCR/TTS/ASR 关闭，无服务提供商', () => {
    const cfg = defaultExternalToolsConfig();
    assert.deepEqual(cfg.providers, []);
    assert.equal(cfg.capabilities.search.mode, 'builtin');
    assert.equal(cfg.capabilities.fetch.mode, 'builtin');
    for (const key of ['ocr', 'tts', 'asr']) assert.equal(cfg.capabilities[key].mode, 'off');
    assert.equal(cfg.searchCount, 10);
});

test('normalize：非法 mode 回落、搜索条数裁剪、绑定 trim、providerId 保留', () => {
    const cfg = normalizeExternalToolsConfig({
        providers: [
            {id: 'p1', name: ' 主账号 ', enabled: true, baseUrl: ' https://x/v1/tools ', apiKeySet: true},
        ],
        searchCount: 999,
        capabilities: {
            search: {mode: 'PROVIDER', providerId: 'p1'},
            ocr: {mode: 'builtin'},
            tts: {mode: 'mcp'},
            asr: {mode: 'bogus'},
        },
        mcpBindings: {tts: '  mcp__srv__say  ', asr: 42},
    });
    assert.equal(cfg.searchCount, 50);
    assert.equal(cfg.providers.length, 1);
    assert.equal(cfg.providers[0].name, '主账号');
    assert.equal(cfg.providers[0].baseUrl, 'https://x/v1/tools');
    assert.equal(cfg.capabilities.search.mode, 'provider');
    assert.equal(cfg.capabilities.search.providerId, 'p1');
    assert.equal(cfg.capabilities.ocr.mode, 'off');
    assert.equal(cfg.capabilities.tts.mode, 'mcp');
    assert.equal(cfg.capabilities.tts.providerId, '');
    assert.equal(cfg.capabilities.asr.mode, 'off');
    assert.equal(cfg.mcpBindings.tts, 'mcp__srv__say');
    assert.equal(cfg.mcpBindings.asr, '');
});

test('normalize：空/重复 id 补确定性 id（与 Go 同口径，归一化是纯函数）', () => {
    const raw = {
        providers: [
            {id: '', name: '甲', enabled: true, apiKeySet: true},
            {id: 'p1', name: '乙', enabled: true, apiKeySet: true},
            {id: 'p1', name: '丙重复', enabled: true, apiKeySet: true},
        ],
    };
    const a = normalizeExternalToolsConfig(raw);
    const b = normalizeExternalToolsConfig(raw);
    assert.deepEqual(a.providers.map((p: any) => p.id), b.providers.map((p: any) => p.id), '两次归一化 id 一致');
    assert.deepEqual(a.providers.map((p: any) => p.id), ['p-auto-1', 'p1', 'p-auto-3']);
    // 超上限截断到 20 家（与 Go maxProviders 同口径）
    const many = normalizeExternalToolsConfig({
        providers: Array.from({length: 25}, () => ({id: 'px', name: 'x', enabled: true})),
    });
    assert.equal(many.providers.length, 20);
});

test('normalize：旧单份配置（enabled/apiKeySet/baseUrl）合成一家并回填绑定', () => {
    const cfg = normalizeExternalToolsConfig({
        enabled: true,
        apiKeySet: true,
        baseUrl: 'https://api.deepseek.com/v1/tools',
        capabilities: {ocr: {mode: 'provider'}},
    });
    assert.equal(cfg.providers.length, 1);
    assert.equal(cfg.providers[0].enabled, true);
    assert.equal(cfg.providers[0].apiKeySet, true);
    assert.equal(cfg.capabilities.ocr.providerId, cfg.providers[0].id);
    assert.equal(effectiveExternalMode(cfg, 'ocr', []), 'provider');
});

test('effectiveExternalMode：按能力绑定的那家判可用（多家并存互不影响）', () => {
    const cfg = normalizeExternalToolsConfig({
        providers: [
            {id: 'p1', name: '主账号', enabled: true, apiKeySet: true},
            {id: 'p2', name: '备用', enabled: true, apiKeySet: false},
            {id: 'p3', name: '停用', enabled: false, apiKeySet: true},
        ],
        capabilities: {
            ocr: {mode: 'provider', providerId: 'p1'},
            tts: {mode: 'provider', providerId: 'p2'},
            asr: {mode: 'provider', providerId: 'p3'},
            search: {mode: 'mcp'},
        },
        mcpBindings: {search: 'mcp__a__search'},
    });
    assert.equal(effectiveExternalMode(cfg, 'ocr', []), 'provider', '绑 p1 就绪');
    assert.equal(effectiveExternalMode(cfg, 'tts', []), 'off', '绑 p2 缺 Key');
    assert.equal(effectiveExternalMode(cfg, 'asr', []), 'off', '绑 p3 未启用');
    assert.equal(effectiveExternalMode(cfg, 'search', ['mcp__a__search']), 'mcp');
    assert.equal(effectiveExternalMode(cfg, 'fetch', []), 'builtin', '未配置的能力保持内置默认');
    assert.equal(externalBoundProvider(cfg, 'ocr')?.id, 'p1');
    assert.equal(externalCapabilityProviderReady(cfg, 'ocr'), true);
    assert.equal(externalCapabilityProviderReady(cfg, 'tts'), false);
    // 绑定被删：能力回落 off（不自动换商）
    const gone = normalizeExternalToolsConfig({
        providers: [{id: 'p9', name: '别的', enabled: true, apiKeySet: true}],
        capabilities: {ocr: {mode: 'provider', providerId: 'p1'}},
    });
    assert.equal(externalBoundProvider(gone, 'ocr'), null);
    assert.equal(effectiveExternalMode(gone, 'ocr', []), 'off');
    assert.deepEqual(externalToolsAvailability(cfg, ['mcp__a__search']), {
        search: 'mcp', fetch: 'builtin', ocr: 'provider', tts: 'off', asr: 'off',
    });
});

test('buildExternalToolsPatch：只发改动项（双窗口不覆盖的前提）', () => {
    const base = normalizeExternalToolsConfig({
        providers: [
            {id: 'p1', name: '一', enabled: true, baseUrl: 'https://a/v1/tools', apiKeySet: true},
            {id: 'p2', name: '二', enabled: true, baseUrl: 'https://b/v1/tools', apiKeySet: true},
        ],
        searchCount: 10,
        capabilities: {ocr: {mode: 'provider', providerId: 'p1'}},
        mcpBindings: {asr: ''},
    });
    // 无改动 → 空补丁（Go 侧 ApplyConfigPatch 原样保留）。
    assert.deepEqual(buildExternalToolsPatch(base, base), {});
    // 只改 p1 名字：补丁里只有 p1 一家，且 apiKey 发空串（保持原值）。
    const renamed = normalizeExternalToolsConfig({
        ...base,
        providers: base.providers.map((p: any) => (p.id === 'p1' ? {...p, name: '一改名'} : p)),
    });
    const p1 = buildExternalToolsPatch(base, renamed);
    assert.deepEqual(p1, {providers: [{id: 'p1', name: '一改名', enabled: true, baseUrl: 'https://a/v1/tools', apiKey: '', tombstone: true}]});
    // 新增 p3 带新 Key：新条目进 providers 且 Key 带上（直接构造 patch 入参形态，
    // 不经 normalize——掩码视图本来就不带 apiKey 明文，编辑弹窗输入的 Key 是在
    // patch.providers 条目上显式带的）。
    const added = {
        ...base,
        providers: [...base.providers, {id: 'p3', name: '三', enabled: true, baseUrl: '', apiKeySet: false, apiKey: 'sk-3'}],
    };
    assert.deepEqual(buildExternalToolsPatch(base, added), {
        providers: [{id: 'p3', name: '三', enabled: true, baseUrl: '', apiKey: 'sk-3'}],
    });
    // 删除 p2：只发 deletedProviderIds，不带 providers。
    const removed = normalizeExternalToolsConfig({
        ...base,
        providers: base.providers.filter((p: any) => p.id !== 'p2'),
    });
    assert.deepEqual(buildExternalToolsPatch(base, removed), {deletedProviderIds: ['p2']});
    // 改绑定 + 改 searchCount + 改 MCP 绑定：各发各的键，未动的 ocr 不带。
    const rebound = normalizeExternalToolsConfig({
        ...base,
        searchCount: 12,
        capabilities: {...base.capabilities, tts: {mode: 'provider', providerId: 'p2'}},
        mcpBindings: {...base.mcpBindings, asr: 'mcp__srv__hear'},
    });
    assert.deepEqual(buildExternalToolsPatch(base, rebound), {
        capabilities: {tts: {mode: 'provider', providerId: 'p2'}},
        mcpBindings: {asr: 'mcp__srv__hear'},
        searchCount: 12,
    });
});

test('buildExternalToolsPatch：已有条目填新 Key、切走 provider 不带 providerId、悬空绑定清空', () => {
    const base = normalizeExternalToolsConfig({
        providers: [{id: 'p1', name: '一', enabled: true, baseUrl: '', apiKeySet: false}],
        capabilities: {ocr: {mode: 'provider', providerId: 'p1'}},
    });
    // 已有条目首次填 Key：只改 Key 也要进补丁（!!typedKey 分支），且带 tombstone。
    const withKey = {
        ...base,
        providers: base.providers.map((p: any) => ({...p, apiKey: 'sk-new'})),
    };
    assert.deepEqual(buildExternalToolsPatch(base, withKey), {
        providers: [{id: 'p1', name: '一', enabled: true, baseUrl: '', apiKey: 'sk-new', tombstone: true}],
    });
    // 纯空白 Key 不算改动（与 Go trim 后保持原值同口径）。
    const blankKey = {
        ...base,
        providers: base.providers.map((p: any) => ({...p, apiKey: '   '})),
    };
    assert.deepEqual(buildExternalToolsPatch(base, blankKey), {});
    // provider → off：补丁只带 mode，不带 providerId。
    const turnedOff = normalizeExternalToolsConfig({
        ...base,
        capabilities: {...base.capabilities, ocr: {mode: 'off'}},
    });
    assert.deepEqual(buildExternalToolsPatch(base, turnedOff), {capabilities: {ocr: {mode: 'off'}}});
    // 悬空绑定归一化清空（与 Go 同口径）：providerId 指向不存在条目 → ''。
    const dangling = normalizeExternalToolsConfig({
        providers: [{id: 'p9', name: '别的', enabled: true, apiKeySet: true}],
        capabilities: {ocr: {mode: 'provider', providerId: 'p1'}},
    });
    assert.equal(dangling.capabilities.ocr.providerId, '');
    // 乐观更新路径：条目带明文 apiKey 时 apiKeySet 为 true（回读失败不误报待配置）。
    const optimistic = normalizeExternalToolsConfig({
        providers: [{id: 'p3', name: '三', enabled: true, apiKeySet: false, apiKey: 'sk-3'}],
    });
    assert.equal(optimistic.providers[0].apiKeySet, true);
});

test('externalCapabilityUsable：provider 全档、MCP 写档非计划、TTS 写档', () => {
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
    assert.equal(formatMcpSourceLine('mcp__srv__tool'), '来源：本地 MCP（mcp__srv__tool）');
});
