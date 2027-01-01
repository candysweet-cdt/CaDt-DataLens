import {makeReasoningOverride, reasoningFieldsFor, scopedReasoning, reasoningMenuKeys} from '../../../src/ai/core/ai-session-reasoning.ts';
import test from 'node:test';

test('派单思考：同模型并行关与高档走不同请求，旧配置不变，恢复后重验', async () => {
    const account = {id: 'a', provider: 'openai'};
    const entry = Object.freeze({id: 'm', model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'low', thinkingIntent: 'on' as const});
    const catalog: any = {v2Enabled: () => true, resolveV2: () => ({revision: 1, control: {effort: ['low', 'high'], off: 'thinking.disabled'}})};
    const hit = catalogHitForRequest(account, entry, catalog);
    const configs = await Promise.all(['none', 'high'].map(async level => {
        const session = {reasoningOverride: makeReasoningOverride(level, account, entry, catalog)};
        const effective = scopedReasoning(session, account, entry, hit, true);
        return configForModel(account, effective, undefined, hit);
    }));
    assert.equal(configs[0].catalogOffRequested, true);
    assert.equal(configs[1].reasoningEffort, 'high');
    assert.equal(configs[1].catalogOffRequested, false);
    assert.equal(scopedReasoning({}, account, entry, hit), entry);
    assert.equal(entry.reasoningEffort, 'low');
    for (const invalid of ['on', 'max', '', null, false]) assert.throws(() => makeReasoningOverride(invalid, account, entry, catalog), /可选.*high/);
    const session = {reasoningOverride: makeReasoningOverride('high', account, entry, catalog)};
    assert.throws(() => scopedReasoning(session, account, entry, v2Source('openai', {effort: ['low']}), true), /不再支持/);
});

test('reasoningFieldsFor：Anthropic none 视同关，预算抬高输出窗口有上限', () => {
    const anthropic = {provider: 'anthropic'};
    const entry = {model: 'claude-sonnet-4-6', outputWindow: 4096};
    assert.equal(reasoningFieldsFor(anthropic, entry, 'none', null).thinking, false, 'none 直接调用也按关处理');
    assert.equal(reasoningFieldsFor(anthropic, entry, 'off', null).thinking, false);
    const high: any = reasoningFieldsFor(anthropic, entry, 'high', null);
    assert.equal(high.thinking, true);
    assert.equal(high.thinkingBudget, 16000);
    assert.equal(high.outputWindow, 20096, '预算大于输出窗口时抬到预算上方');
    assert.ok(high.outputWindow <= OUTPUT_WINDOW_MAX, '抬升后的输出窗口不超客户端上限');
});

test('派单思考：独立开关、自动、Anthropic 预算及自定义键', () => {
    const account = {id: 'a', provider: 'openai'};
    const entry = {id: 'm', model: 'm', outputWindow: 4096};
    const toggle: any = {matchV1: () => ({thinkingToggle: true})};
    assert.deepEqual(reasoningMenuKeys({account, entry}, toggle), ['none', 'on']);
    assert.throws(() => makeReasoningOverride('high', account, entry, toggle));
    const custom = {...entry, reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON};
    const deep = makeReasoningOverride('deep', account, custom);
    assert.equal(scopedReasoning({reasoningOverride: deep}, account, custom, null).reasoningEffort, 'deep');
    const claude = {...account, provider: 'anthropic'};
    const high = makeReasoningOverride('high', claude, entry);
    const effective = scopedReasoning({reasoningOverride: high}, claude, entry, null);
    assert.equal(effective.thinkingBudget, 16000);
    assert.ok(effective.outputWindow > effective.thinkingBudget);
    assert.equal(makeReasoningOverride(undefined, claude, entry), undefined);
});
import {readImpls} from '../../_helpers/src-read.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.ts';
import {
    applyOutputWindowLimit,
    auxiliaryForcedOffRequest,
    catalogHitForRequest,
    catalogProjectionConsistentWithConfig,
    catalogV2SourceFromResolution,
    clampNumber,
    configForModel,
    configForProfileRequest,
    CTX_LIMIT_TIERS,
    ctxLimitTiersFor,
    decideCatalogV2Thinking,
    defaultModalities,
    effectiveContextWindow,
    findModelEntry,
    formatTokenAmount,
    migrateAccountModels,
    modelEntryOf,
    modelRefLabel,
    modelVideoInputEnabled,
    OUTPUT_WINDOW_MAX,
    newOpencodeSessionId,
    normalizeCtxLimit,
    normalizeModalities,
    normalizeModelEntry,
    normalizeThinkingIntent,
    parseTokenAmount,
    reasoningLevelInfo,
    redactAIConfigMirror,
    resolveModelId,
    resolveModelRef,
    resolveModelRefTarget,
    subAgentModelChoicesFrom,
    matchSubAgentModelChoice,
    thinkingOffBodyFor,
    thinkingToggleMode,
    toolHeartbeatIntervalMs,
    inferenceRequestConfig,
    withOpencodeSessionHeader,
    withoutCatalogOffRequested,
} from '../../../src/ai/core/ai-config-model.ts';
import {readPrivacyOwner} from '../../../src/core/ai-settings/privacy-policy.ts';
import {applyPluginAIPatch} from '../../../src/plugin/registries/plugin-ai-providers.ts';

test('WS 身份只在最后发送时投影：散账号与分组、插件、隐私、桥接和关闭开关', () => {
    for (const groupId of ['', 'g']) {
        const profile = normalizeProfile({id: 'actual', groupId, provider: 'responses', baseURL: 'https://api.example.test/v1',
            preferWebSocket: true, privacy: {enabled: true, level: 'l2'}}, 0)!;
        const base = configForModel(profile, {model: 'm'}, undefined, groupId ? v2Source('responses', null) : undefined);
        const patched = applyPluginAIPatch(withOpencodeSessionHeader(base, {opencodeSessionId: 'header'}), {
            extraHeaders: {'X-Test': 'ok'}, extraBody: {custom: 1}, preferWebSocket: true, wsPurpose: 'fake',
        });
        const hasWs = cfg => Object.keys(cfg).some(key => /^(preferWebSocket|wsSessionId|wsProfileId|wsPurpose)$/i.test(key));
        const send = (account = profile) => inferenceRequestConfig(patched, [account], 'child', 'subagent');
        const wire = send();
        assert.deepEqual(wire, {...patched, preferWebSocket: true, wsSessionId: 'child', wsProfileId: 'actual', wsPurpose: 'subagent'});
        assert.deepEqual(readPrivacyOwner(wire), {enabled: true, level: 'l2'});
        assert.equal(wire.accountId, groupId ? profile.id : '');
        assert.deepEqual(wire.extraHeaders, {'x-opencode-session': 'header', 'X-Test': 'ok'});
        assert.deepEqual(wire.extraBody, {custom: 1});
        assert.equal(hasWs(base) || hasWs(patched), false, '共享请求配置不能污染辅助任务');
        assert.equal(hasWs(inferenceRequestConfig(wire, [profile], 'child', null)), false);
        assert.equal(hasWs(inferenceRequestConfig(wire, [], 'child', 'chat')), false);
        assert.equal(hasWs(inferenceRequestConfig(wire, [profile], '', 'chat')), false);
        assert.equal(hasWs(send({...profile, pluginAI: true})), false);
        const virtual = configForModel({...profile, pluginAI: true}, {model: 'm'});
        assert.equal(hasWs(inferenceRequestConfig(virtual, [profile], 'child', 'subagent')), false);
        assert.equal(hasWs(inferenceRequestConfig(JSON.parse(JSON.stringify(patched)), [profile], 'child', 'chat')), false,
            '序列化后不可借账号分桶或普通字段重建发送身份');
        assert.equal(hasWs(send({...profile, baseURL: 'https://changed.test'})), false);
        for (const flag of [false, 'true', 1, null]) {
            const dirty = {...wire, PreferWebSocket: true, WSSESSIONID: 'fake'};
            assert.equal(hasWs(inferenceRequestConfig(dirty, [{...profile, preferWebSocket: flag as any}], 'child', 'chat')), false);
        }
    }
});

import {cloneProfileForGroup, normalizeProfile} from '../../../src/ai/config/ai-config-normalize.ts';
import {AI_PRESETS} from '../../../src/ai/core/ai-constants.ts';
import {PROVIDER_ICONS} from '../../../src/core/ai-settings/provider-icons.ts';

test('parseTokenAmount：支持 K / M / 纯数字 / 小数 / 千分位，非法返回 null', () => {
    assert.equal(parseTokenAmount('256K'), 262144);
    assert.equal(parseTokenAmount('131K'), 134144);
    assert.equal(parseTokenAmount('1M'), 1048576);
    assert.equal(parseTokenAmount('1.5M'), 1572864);
    assert.equal(parseTokenAmount('2m'), 2097152);
    assert.equal(parseTokenAmount('8k'), 8192);
    assert.equal(parseTokenAmount('4096'), 4096);
    assert.equal(parseTokenAmount(' 1,048,576 '), 1048576);
    assert.equal(parseTokenAmount(65536), 65536);
    assert.equal(parseTokenAmount(''), null);
    assert.equal(parseTokenAmount('abc'), null);
    assert.equal(parseTokenAmount('-5K'), null);
    assert.equal(parseTokenAmount('12KB'), null);
    assert.equal(parseTokenAmount('0'), null);
});

test('formatTokenAmount：统一 K/M 显示，小数与裸大整数不再回显', () => {
    // 二进制整数倍优先（档位口径）
    assert.equal(formatTokenAmount(262144), '256K');
    assert.equal(formatTokenAmount(131072), '128K');
    assert.equal(formatTokenAmount(1048576), '1M');
    assert.equal(formatTokenAmount(1572864), '1536K', '不整除 1M 时退回 K 显示');
    assert.equal(formatTokenAmount(4096), '4K');
    // 厂商十进制值：<1M 一律 xxxK，≥1M 用 M；不出现 0.96M / 裸 1000000
    assert.equal(formatTokenAmount(1000000), '1M', '填 1000000 与填 1M 回显一致');
    assert.equal(formatTokenAmount(960000), '960K', 'hy4 的 960000 显示成 960K 而非 0.96M');
    assert.equal(formatTokenAmount(5000), '5K', '小于 1M 的都显示成 xxxK');
    assert.equal(formatTokenAmount(1050000), '1.05M');
    assert.equal(formatTokenAmount(0), '');
    assert.equal(formatTokenAmount('bad'), '');
});

test('normalizeModalities：默认勾选文本+图像，非法输入收敛', () => {
    assert.deepEqual(normalizeModalities(null), defaultModalities());
    assert.deepEqual(normalizeModalities({}), {text: true, image: true, video: false, audio: false});
    assert.deepEqual(
        normalizeModalities({text: false, image: true, video: true, audio: 'yes'}),
        {text: false, image: true, video: true, audio: false});
});

test('modelVideoInputEnabled：协议非 openai 或模态位显式关闭即不支持视频输入', () => {
    const openai = {provider: 'openai'};
    const anthropic = {provider: 'anthropic'};
    const responses = {provider: 'responses'};
    const videoOn = {modalities: {video: true}};
    const videoOff = {modalities: {video: false}};
    // 唯一双门槛都过的组合：openai 协议 + 勾了视频输入
    assert.equal(modelVideoInputEnabled(openai, videoOn), true);
    // 协议门槛：Anthropic / Responses 即便勾了视频也不支持（传输层没有视频内容段）
    assert.equal(modelVideoInputEnabled(anthropic, videoOn), false);
    assert.equal(modelVideoInputEnabled(responses, videoOn), false);
    // 模态门槛：openai 协议但显式关视频
    assert.equal(modelVideoInputEnabled(openai, videoOff), false);
    // 缺省放行：字段未给时交给服务商判定，与执行守卫历史口径一致
    assert.equal(modelVideoInputEnabled(null, null), true);
    assert.equal(modelVideoInputEnabled(openai, {}), true);
    assert.equal(modelVideoInputEnabled({}, null), true);
});

test('normalizeModelEntry：独立保存会话默认档和轮次，旧配置继续跟随窗口', () => {
    const limits = {contextWindow: 1050000, defaultCtxLimit: 524288, roundLimit: 100};
    const entry = normalizeModelEntry(limits);
    assert.equal(entry.contextWindow, limits.contextWindow);
    assert.equal(entry.defaultCtxLimit, limits.defaultCtxLimit);
    assert.equal(entry.roundLimit, 100);
    assert.equal(normalizeModelEntry({}).defaultCtxLimit, undefined);
    assert.equal(normalizeModelEntry({roundLimit: -1}).roundLimit, undefined);
});

test('normalizeModelEntry：字段 clamp 与回退', () => {
    const entry = normalizeModelEntry({
        id: 'm1',
        model: ' deepseek-chat ',
        contextWindow: '256K',
        outputWindow: 99999999,
        modalities: {image: false},
        reasoningEffort: 'ultra',
        thinkingBudget: 0,
    }, () => 'gen-1');
    assert.equal(entry.model, 'deepseek-chat');
    assert.equal(entry.contextWindow, 262144);
    assert.equal(entry.outputWindow, 2097152, '超限输出窗口收敛到上限');
    assert.deepEqual(entry.modalities, {text: true, image: false, video: false, audio: false});
    assert.equal(entry.reasoningEffort, '');
    assert.equal(entry.thinkingBudget, 1024);
    assert.equal(normalizeModelEntry({model: 'gpt-6.3-astra', reasoningEffort: 'xhigh'}, undefined).reasoningEffort, 'xhigh');
    const fallback = normalizeModelEntry(null, () => 'gen-2');
    assert.equal(fallback.id, 'gen-2');
    assert.equal(fallback.contextWindow, 262144, '读不到配置表时兜底 256K 上下文');
    assert.equal(fallback.outputWindow, 65536, '读不到配置表时兜底 64K 输出');
});

test('normalizeModelEntry：note 备注归一（trim + 缺字段空串）', () => {
    assert.equal(normalizeModelEntry({model: 'm', note: '  便宜  '}, undefined).note, '便宜');
    assert.equal(normalizeModelEntry({model: 'm'}, undefined).note, '', '缺字段 = 空串，零迁移');
    assert.equal(normalizeModelEntry({model: 'm', note: null}, undefined).note, '');
    assert.equal(normalizeModelEntry({model: 'm', note: '   '}, undefined).note, '', '纯空白归空串');
});

test('migrateAccountModels：旧版单模型 profile 迁移为首条目并镜像旧字段', () => {
    const account = {
        id: 'p1',
        model: 'deepseek-chat',
        maxTokens: 8192,
        contextWindow: 128000,
        reasoningEffort: 'high',
        thinking: false,
        thinkingBudget: 8000,
    };
    const models = migrateAccountModels(account, '', () => 'gen-1');
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'p1-m1');
    assert.equal(models[0].model, 'deepseek-chat');
    assert.equal(models[0].outputWindow, 8192);
    assert.equal(models[0].contextWindow, 128000);
    assert.deepEqual(models[0].modalities, {text: true, image: true, video: false, audio: false});
    // 旧字段镜像 = 激活（缺省首）条目
    assert.equal(account.model, 'deepseek-chat');
    assert.equal(account.maxTokens, 8192);
    assert.equal(account.contextWindow, 128000);
});

test('migrateAccountModels：已有 models 数组去重归一，镜像跟随激活条目', () => {
    // migrateAccountModels 会就地把旧版镜像字段（model / maxTokens / ...）写回 account，
    // 所以 account 必须按 any 声明，否则字面量类型里没有这些待验证的镜像键。
    const account: any = {
        id: 'p1',
        models: [
            {id: 'm1', model: 'deepseek-chat', contextWindow: '128K', outputWindow: '8K'},
            {id: 'm2', model: 'deepseek-reasoner', contextWindow: 131072, outputWindow: 65536, reasoningEffort: 'high'},
            'junk',
            {id: 'm1', model: 'dup'},
        ],
    };
    const models = migrateAccountModels(account, 'm2', () => 'gen-1');
    assert.equal(models.length, 2);
    assert.equal(models[0].contextWindow, 131072);
    assert.equal(models[0].outputWindow, 8192);
    assert.equal(models[1].reasoningEffort, 'high');
    // 镜像 = 激活条目 m2
    assert.equal(account.model, 'deepseek-reasoner');
    assert.equal(account.maxTokens, 65536);
    assert.equal(account.contextWindow, 131072);
    assert.equal(account.reasoningEffort, 'high');
});

test('modelEntryOf：精确匹配激活条目，缺省退回首条目', () => {
    const account = {models: [{id: 'm1', model: 'a'}, {id: 'm2', model: 'b'}]};
    assert.equal(modelEntryOf(account, 'm2').model, 'b');
    assert.equal(modelEntryOf(account, 'ghost').model, 'a');
    assert.equal(modelEntryOf(account, ''), modelEntryOf(account, ''));
    assert.equal(modelEntryOf(null, ''), null);
});

test('configForModel：连接字段取账号、模型字段取条目，Anthropic 强制 reasoning 为空', () => {
    const account = {
        provider: 'anthropic',
        baseURL: 'https://api.anthropic.com',
        apiKey: 'sk-1',
        temperature: 0.5,
        proxy: 'direct',
        extraHeaders: {'X-A': '1'},
    };
    const entry = {
        model: 'claude-x',
        outputWindow: 16384,
        thinking: true,
        thinkingBudget: 8000,
        reasoningEffort: 'high',
    };
    const cfg = configForModel(account, entry, undefined);
    assert.equal(cfg.provider, 'anthropic');
    assert.equal(cfg.baseURL, 'https://api.anthropic.com');
    assert.equal(cfg.model, 'claude-x');
    assert.equal(cfg.maxTokens, 16384);
    assert.equal(cfg.thinking, true);
    assert.equal(cfg.thinkingBudget, 8000);
    assert.equal(cfg.reasoningEffort, '');
    assert.deepEqual(cfg.extraHeaders, {'X-A': '1'});
    assert.equal(cfg.fullUrl, false);
    assert.deepEqual(cfg.extraBody, {});
    const fullAccount = {...account, fullUrl: true, extraBody: {temperature: 0.2}};
    const fullCfg = configForModel(fullAccount, entry, undefined);
    assert.equal(fullCfg.fullUrl, true);
    assert.deepEqual(fullCfg.extraBody, {temperature: 0.2});
    const openai = configForModel({provider: 'openai', baseURL: '', apiKey: ''}, {model: 'm', outputWindow: 4096, reasoningEffort: 'low'}, undefined);
    assert.equal(openai.reasoningEffort, 'low');
    assert.equal(openai.thinking, false);
});

test('configForModel：idleTimeoutSec 随请求下发，缺省 300 秒', () => {
    const account = {provider: 'openai', baseURL: 'https://x.test/v1', apiKey: 'k'};
    const entry = {model: 'm', outputWindow: 4096};
    assert.equal(configForModel(account, entry, 300).idleTimeoutSec, 300);
    assert.equal(configForModel(account, entry, 3600).idleTimeoutSec, 3600);
    // 缺省 / 非法值回落到 300 秒，与 Go 侧默认值一致。（第三个参数在 src 签名里是必填位，
    // 但实现按 undefined 回落，故显式传 undefined 走缺省分支。）
    assert.equal(configForModel(account, entry, undefined).idleTimeoutSec, 300);
    assert.equal(configForModel(account, entry, 0).idleTimeoutSec, 300);
    assert.equal(configForModel(account, entry, 'bad').idleTimeoutSec, 300);
});

test('reasoningLevelInfo：openai 系按 reasoningEffort 推导；缺省 / 未设置按自动', () => {
    const account = {provider: 'openai'};
    assert.deepEqual(
        {...reasoningLevelInfo(account, {reasoningEffort: 'medium'})},
        {value: 'medium', label: '中', options: [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高']], tone: 'mid'});
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'low'}).label, '低');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'high'}).tone, 'high');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: ''}).value, 'auto', '空串 / 未设置按自动');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'ultra'}).value, 'auto', '非法值也回自动');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'auto'}).value, 'auto');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'auto'}).label, '自动');
    assert.equal(reasoningLevelInfo(account, {reasoningEffort: 'auto'}).tone, 'auto');
    assert.equal(reasoningLevelInfo(account, null).value, 'auto', '无条目兜底自动');
    assert.equal(reasoningLevelInfo(null, null).value, 'auto', '无账号兜底自动');
    // Responses 协议同 openai 系
    assert.equal(reasoningLevelInfo({provider: 'responses'}, {reasoningEffort: 'high'}).value, 'high');
});

test('reasoningLevelInfo：GPT 新系多一档「极高」，非 GPT 模型的极高归一到高', () => {
    const account = {provider: 'openai'};
    const gpt = reasoningLevelInfo(account, {model: 'gpt-6.3-astra', reasoningEffort: 'xhigh'});
    assert.equal(gpt.value, 'xhigh');
    assert.equal(gpt.label, '极高');
    assert.equal(gpt.tone, 'max');
    assert.deepEqual(gpt.options, [
        ['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'],
    ]);
    const deepseek = reasoningLevelInfo(account, {model: 'deepseek-v4-pro', reasoningEffort: 'xhigh'});
    assert.equal(deepseek.value, 'high', '模型不支持的档位向下取最近一档');
    assert.equal(deepseek.label, '高');
    assert.deepEqual(deepseek.options, [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高']]);
});

test('configForModel：推理强度按模型族映射下发值', () => {
    const openai = {provider: 'openai', baseURL: '', apiKey: ''};
    const gpt = configForModel(openai, {model: 'gpt-6.3-astra', outputWindow: 4096, reasoningEffort: 'xhigh'}, undefined);
    assert.equal(gpt.reasoningEffort, 'xhigh');
    const deepseek = configForModel(openai, {model: 'deepseek-v4-pro', outputWindow: 4096, reasoningEffort: 'xhigh'}, undefined);
    assert.equal(deepseek.reasoningEffort, 'high', '不支持的极高降级为高，不发未知值');
    const unset = configForModel(openai, {model: 'deepseek-v4-pro', outputWindow: 4096, reasoningEffort: ''}, undefined);
    assert.equal(unset.reasoningEffort, '', '未设置按自动，不发字段');
    const auto = configForModel(openai, {model: 'deepseek-v4-pro', outputWindow: 4096, reasoningEffort: 'auto'}, undefined);
    assert.equal(auto.reasoningEffort, '', '显式自动也不发字段');
});

test('reasoningLevelInfo / configForModel：配置表 reasoningLevels 优先于模型族默认', () => {
    const account = {provider: 'openai', baseURL: '', apiKey: ''};
    const hit = {reasoningLevels: ['high', 'max']};
    const info = reasoningLevelInfo(account, {model: 'deepseek-v4-pro', reasoningEffort: 'max'}, hit);
    assert.equal(info.value, 'max');
    assert.equal(info.label, '最大');
    assert.deepEqual(info.options, [['auto', '自动'], ['high', '高'], ['max', '最大']]);
    const cfg = configForModel(account, {model: 'deepseek-v4-pro', outputWindow: 4096, reasoningEffort: 'max'}, undefined, hit);
    assert.equal(cfg.reasoningEffort, 'max');
    assert.deepEqual(cfg.reasoningLevels, ['high', 'max'], '配置表档位随请求下发（预测请求据此决定关思考 / 最低档）');
    const plain = reasoningLevelInfo(account, {model: 'deepseek-v4-pro', reasoningEffort: 'max'});
    assert.equal(plain.value, 'high', '没有配置表 → 模型族默认（low/medium/high）把 max 降级成 high');
    const plainCfg = configForModel(account, {model: 'deepseek-v4-pro', outputWindow: 4096, reasoningEffort: 'max'}, undefined);
    assert.equal(plainCfg.reasoningEffort, 'high');
    assert.equal(plainCfg.reasoningLevels, undefined, '未命中配置表不写字段 = 未知（预测按通用关思考）');
    const wideHit = {reasoningLevels: ['max', 'bogus', 'high', 'high', 'none']};
    assert.deepEqual(configForModel(account, {model: 'm', outputWindow: 4096}, undefined, wideHit).reasoningLevels, ['none', 'high', 'max'],
        '下发前同样归一：去重、丢未知、按低到高排序');
});

const CUSTOM_REASONING_JSON = JSON.stringify({
    levels: [
        {id: 'low', label: '低', body: {reasoning_effort: 'low'}},
        {id: 'deep', label: '深', body: {thinking: {type: 'enabled', budget_tokens: 16000}}},
    ],
});

test('normalizeModelEntry：推理模式与自定义 JSON 归一', () => {
    const legacy = normalizeModelEntry({model: 'old', reasoningEffort: 'high'}, undefined);
    assert.equal(legacy.reasoningMode, 'default', '旧条目缺 mode = default');
    assert.equal(legacy.reasoningEffort, 'high');
    assert.equal(legacy.reasoningCustom, '');
    const openai = normalizeModelEntry({model: 'gpt-6.3-astra', reasoningMode: 'openai', reasoningEffort: 'minimal'}, undefined);
    assert.equal(openai.reasoningMode, 'openai');
    assert.equal(openai.reasoningEffort, 'minimal', 'OpenAI 原生档位 minimal 保留');
    const custom = normalizeModelEntry({
        model: 'thinking-model', reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'deep',
    }, undefined);
    assert.equal(custom.reasoningMode, 'custom');
    assert.equal(custom.reasoningEffort, 'deep');
    assert.equal(custom.reasoningCustom, CUSTOM_REASONING_JSON);
    assert.equal(normalizeModelEntry({reasoningMode: 'custom', reasoningCustom: '{bad', reasoningEffort: 'deep'}, undefined).reasoningEffort, '');
    assert.equal(normalizeModelEntry({reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'high'}, undefined).reasoningEffort, '');
    assert.equal(normalizeModelEntry({reasoningMode: 'bogus', reasoningEffort: 'high'}, undefined).reasoningMode, 'default');
});

test('reasoningLevelInfo：OpenAI 原生模式与自定义 JSON 模式的选项 / 选中值', () => {
    const account = {provider: 'openai'};
    const openai = reasoningLevelInfo(account, {model: 'm', reasoningMode: 'openai', reasoningEffort: 'minimal'});
    assert.equal(openai.value, 'minimal');
    assert.equal(openai.label, '极低');
    assert.equal(openai.tone, 'low');
    assert.deepEqual(openai.options, [
        ['auto', '不设'], ['none', '关'], ['minimal', '极低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'], ['max', '最大'],
    ]);
    const openaiAuto = reasoningLevelInfo(account, {model: 'm', reasoningMode: 'openai', reasoningEffort: 'auto'});
    assert.equal(openaiAuto.value, 'auto');
    assert.equal(openaiAuto.label, '不设');
    assert.equal(openaiAuto.tone, 'auto');
    const openaiUnset = reasoningLevelInfo(account, {model: 'm', reasoningMode: 'openai', reasoningEffort: ''});
    assert.equal(openaiUnset.value, 'auto', '未设置按自动（不设）');
    assert.equal(openaiUnset.label, '不设');
    const custom = reasoningLevelInfo(account, {
        model: 'm', reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'deep',
    });
    assert.equal(custom.value, 'deep');
    assert.equal(custom.label, '深');
    assert.deepEqual(custom.options, [['auto', '自动'], ['low', '低'], ['deep', '深']]);
    const broken = reasoningLevelInfo(account, {model: 'm', reasoningMode: 'custom', reasoningCustom: '{bad', reasoningEffort: 'deep'});
    assert.equal(broken.value, 'auto');
    assert.deepEqual(broken.options, [['auto', '自动']]);
});

test('configForModel：OpenAI 预设走原生档位，自定义 JSON 走 reasoningBody', () => {
    const account = {provider: 'openai', baseURL: '', apiKey: ''};
    const openai = configForModel(account, {
        model: 'gpt-6.3-astra', outputWindow: 4096, reasoningMode: 'openai', reasoningEffort: 'minimal',
    }, undefined);
    assert.equal(openai.reasoningEffort, 'minimal');
    assert.deepEqual(openai.reasoningBody, {});
    const openaiUnset = configForModel(account, {
        model: 'gpt-6.3-astra', outputWindow: 4096, reasoningMode: 'openai', reasoningEffort: '',
    }, undefined);
    assert.equal(openaiUnset.reasoningEffort, '', '未设置默认不设，不发送');
    const openaiAuto = configForModel(account, {
        model: 'gpt-6.3-astra', outputWindow: 4096, reasoningMode: 'openai', reasoningEffort: 'auto',
    }, undefined);
    assert.equal(openaiAuto.reasoningEffort, '', '显式自动不发送');
    const custom = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'deep',
    }, undefined);
    assert.equal(custom.reasoningEffort, '', '自定义模式不额外发 reasoning_effort');
    assert.deepEqual(custom.reasoningBody, {thinking: {type: 'enabled', budget_tokens: 16000}});
    const noMatch = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'high',
    }, undefined);
    assert.deepEqual(noMatch.reasoningBody, {});
    const broken = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningMode: 'custom', reasoningCustom: '{bad', reasoningEffort: 'deep',
    }, undefined);
    assert.deepEqual(broken.reasoningBody, {}, '非法 JSON 绝不发请求补丁');
});

test('reasoningLevelInfo：anthropic 按 thinking/thinkingBudget 反推档位，档位表含「关」', () => {
    const account = {provider: 'anthropic'};
    const info = reasoningLevelInfo(account, {thinking: false, thinkingBudget: 8000});
    assert.equal(info.value, 'off');
    assert.equal(info.label, '关');
    assert.equal(info.tone, 'auto');
    assert.deepEqual(info.options, [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']]);
    // 预算反推沿用旧边界：≤2048 低、≤10000 中、其余高（缺省 8000 = 中）
    assert.equal(reasoningLevelInfo(account, {thinking: true, thinkingBudget: 1024}).value, 'low');
    assert.equal(reasoningLevelInfo(account, {thinking: true, thinkingBudget: 2048}).value, 'low');
    assert.equal(reasoningLevelInfo(account, {thinking: true, thinkingBudget: 8000}).value, 'medium');
    assert.equal(reasoningLevelInfo(account, {thinking: true, thinkingBudget: 10000}).value, 'medium');
    assert.equal(reasoningLevelInfo(account, {thinking: true, thinkingBudget: 16000}).value, 'high');
    assert.equal(reasoningLevelInfo(account, {thinking: true}).value, 'medium', '无预算按缺省 8000 归中');
    assert.equal(reasoningLevelInfo(account, null).value, 'off', '无条目兜底关');
});

test('resolveModelRef：新格式校验双 id，旧格式解析为首条目，失效回空', () => {
    const profiles = [
        {id: 'p1', models: [{id: 'm1', model: 'a'}, {id: 'm2', model: 'b'}]},
        {id: 'p2', models: [{id: 'm3', model: 'c'}]},
    ];
    assert.equal(resolveModelRef('p1|m2', profiles), 'p1|m2');
    assert.equal(resolveModelRef('p2', profiles), 'p2|m3', '旧格式解析为账号首条目');
    assert.equal(resolveModelRef('p1|ghost', profiles), '');
    assert.equal(resolveModelRef('ghost|m1', profiles), '');
    assert.equal(resolveModelRef('', profiles), '');
    assert.equal(resolveModelRef('p1|m2', null), '');
    assert.equal(resolveModelRef(null, profiles), '');
});

test('resolveModelRefTarget：解析出 {account, entry}，失效一律 null', () => {
    const profiles = [
        {id: 'p1', models: [{id: 'm1', model: 'a'}, {id: 'm2', model: 'b'}]},
        {id: 'p2', models: [{id: 'm3', model: 'c'}]},
    ];
    const hit = resolveModelRefTarget('p1|m2', profiles);
    assert.equal(hit.account.id, 'p1');
    assert.equal(hit.entry.id, 'm2');
    // 旧格式（纯账号 id）同样解析为首条目——与 resolveModelRef 的兼容口径一致
    assert.equal(resolveModelRefTarget('p2', profiles).entry.id, 'm3');
    assert.equal(resolveModelRefTarget('p1|ghost', profiles), null);
    assert.equal(resolveModelRefTarget('ghost|m1', profiles), null);
    assert.equal(resolveModelRefTarget('', profiles), null);
    assert.equal(resolveModelRefTarget('p1|m2', null), null);
});

test('subAgentModelChoicesFrom：解析候选、去重、失效剔除，标签取模型名 · 账号名', () => {
    const profiles = [
        {id: 'p1', name: '主账号', models: [{id: 'm1', model: 'a'}, {id: 'm2', model: 'b'}]},
        {id: 'p2', name: '备用', models: [{id: 'm3', model: 'c'}]},
    ];
    const choices = subAgentModelChoicesFrom(['p1|m2', 'p1|m2', 'p2|m3', 'ghost|m1', 'p1|ghost'], profiles);
    assert.deepEqual(choices.map((choice) => choice.ref), ['p1|m2', 'p2|m3'], '重复与失效引用都剔掉');
    assert.equal(choices[0].model, 'b');
    assert.equal(choices[0].label, 'b · 主账号');
    assert.deepEqual(subAgentModelChoicesFrom([], profiles), []);
    assert.deepEqual(subAgentModelChoicesFrom(null, profiles), []);
    assert.deepEqual(subAgentModelChoicesFrom(['p1|m1'], null), []);
});

test('subAgentModelChoicesFrom：候选个数不限（超过 3 个不截断）', () => {
    const profiles = [{
        id: 'p1', name: '主账号',
        models: ['m1', 'm2', 'm3', 'm4', 'm5'].map((id) => ({id, model: id})),
    }];
    const refs = ['p1|m1', 'p1|m2', 'p1|m3', 'p1|m4', 'p1|m5'];
    assert.deepEqual(subAgentModelChoicesFrom(refs, profiles).map((c) => c.ref), refs);
});

test('matchSubAgentModelChoice：ref 精确、模型名/标签唯一命中，歧义与未命中回 null', () => {
    const choices = [
        {ref: 'p1|m1', model: 'fast-model', label: 'fast-model · 主账号'},
        {ref: 'p2|m2', model: 'strong-model', label: 'strong-model · 备用'},
        {ref: 'p3|m3', model: 'fast-model', label: 'fast-model · 第三方'},
    ];
    assert.equal(matchSubAgentModelChoice('p2|m2', choices).ref, 'p2|m2', 'ref 精确命中');
    assert.equal(matchSubAgentModelChoice('strong-model', choices).ref, 'p2|m2', '模型名唯一命中');
    assert.equal(matchSubAgentModelChoice(' FAST-MODEL · 第三方 ', choices).ref, 'p3|m3', '标签唯一命中（大小写与空白容错）');
    assert.equal(matchSubAgentModelChoice('fast-model', choices), null, '两个候选同名模型时歧义，不猜');
    assert.equal(matchSubAgentModelChoice('ghost', choices), null, '未命中');
    assert.equal(matchSubAgentModelChoice('', choices), null, '空值');
    assert.equal(matchSubAgentModelChoice('p1|m1', []), null, '候选为空');
});

test('modelRefLabel：模型名 · 账号名；缺模型名退回账号名', () => {
    assert.equal(modelRefLabel({name: 'DeepSeek 账号'}, {model: 'deepseek-chat'}), 'deepseek-chat · DeepSeek 账号');
    assert.equal(modelRefLabel({name: 'deepseek-chat'}, {model: 'deepseek-chat'}), 'deepseek-chat');
    assert.equal(modelRefLabel({name: '备用'}, {model: ''}), '备用');
});

test('clampNumber：非数字回退、越界收敛', () => {
    assert.equal(clampNumber('128', 1, 100, 50), 100);
    assert.equal(clampNumber('bad', 1, 100, 50), 50);
    assert.equal(clampNumber('3.6', 1, 100, 50), 4);
});

test('normalizeCtxLimit：非有限数 / ≤0 归 0，其余取整并 clamp 到窗口上限', () => {
    assert.equal(normalizeCtxLimit(0), 0);
    assert.equal(normalizeCtxLimit(-5), 0);
    assert.equal(normalizeCtxLimit(null), 0);
    assert.equal(normalizeCtxLimit(undefined), 0);
    assert.equal(normalizeCtxLimit(''), 0);
    assert.equal(normalizeCtxLimit('bad'), 0);
    assert.equal(normalizeCtxLimit('256K'), 262144, '支持 K/M 字符串（读回旧 meta 时的容错）');
    assert.equal(normalizeCtxLimit(262143.6), 262144);
    assert.equal(normalizeCtxLimit(CTX_LIMIT_TIERS[2]), 1048576);
    assert.equal(normalizeCtxLimit(99999999), 8388608, '超过 CONTEXT_WINDOW_MAX 收敛');
});

test('effectiveContextWindow：上限只收窄不放大，0 = 不设限', () => {
    assert.equal(effectiveContextWindow(1048576, 0), 1048576);
    assert.equal(effectiveContextWindow(1048576, undefined), 1048576);
    assert.equal(effectiveContextWindow(1048576, 262144), 262144, '上限低于模型窗口时收窄');
    assert.equal(effectiveContextWindow(262144, 524288), 262144, '上限高于模型窗口时取模型窗口');
    assert.equal(effectiveContextWindow(262144, 262144), 262144, '上限等于模型窗口 = 不设限效果');
    assert.equal(effectiveContextWindow(128000, 'bad'), 128000, '非法上限回退模型窗口');
    assert.equal(effectiveContextWindow(0, 0), 0, '异常基线不放大为正数');
});

test('applyOutputWindowLimit：只降不升，超限时同步压低思考预算', () => {
    const entry = {model: 'sensenova-6.8-flash', outputWindow: 134144, thinkingBudget: 8000};
    assert.equal(applyOutputWindowLimit(entry, 131072), true);
    assert.equal(entry.outputWindow, 131072);
    assert.equal(entry.thinkingBudget, 8000, '预算未越界时保持原值');
    assert.equal(applyOutputWindowLimit(entry, 131072), false, '已在上界内不再改动');
    assert.equal(applyOutputWindowLimit(entry, 262144), false, '只降不升');

    const small = {outputWindow: 65536, thinkingBudget: 8000};
    assert.equal(applyOutputWindowLimit(small, 4096), true);
    assert.equal(small.outputWindow, 4096);
    assert.equal(small.thinkingBudget, 4095, '预算必须小于 maxTokens');

    assert.equal(applyOutputWindowLimit(null, 131072), false);
    assert.equal(applyOutputWindowLimit({outputWindow: 134144}, 0), false, '无效上限不回写');
    assert.equal(applyOutputWindowLimit({outputWindow: 134144}, 'bad'), false);
    assert.equal(applyOutputWindowLimit({}, 131072), false, '条目没有窗口值时不回写');
    const clamped = {outputWindow: 99999999};
    assert.equal(applyOutputWindowLimit(clamped, 99999999), true);
    assert.equal(clamped.outputWindow, 2097152, '超过 UI 上限时夹到 OUTPUT_WINDOW_MAX');
});

// 流式事件处理体的两个位置（B8）：ai-panel.ts 只保留前置认领链与查表分发，八个 name 的 case 体
// 在 ai/chat/ai-stream-event-handlers.ts 的 handler 表里。护栏按「case 分支 ∪ 表键」对账——
// 只扫主文件会让搬家后的接线整片逃过检查（见 .cadt/memory/guard-text-scan-vs-di.md）。
const readEventHandlers = () => readFileSync(new URL('../../../src/ai/chat/ai-stream-event-handlers.ts', import.meta.url), 'utf8');
const hasEventBranch = (panel, handlers, name) => panel.includes(`case '${name}':`) || handlers.includes(`'${name}':`);

test('接线护栏：max_tokens 自动降档事件跨 Go / main.js / ai-panel.ts 一致', () => {
    const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(read('../../../../internal/aitransport/types.go'), /EventParamAdjust\s*=\s*"ai-param-adjust"/);
    assert.match(readImpls(['main', 'ai-panel-events']), /'ai-param-adjust'/,
        'main.js 必须订阅降档事件，否则 Go 侧 emit 无人接收');
    assert.ok(hasEventBranch(stripTypes(read('../../../src/ai/ai-panel.ts')), readEventHandlers(), 'ai-param-adjust'),
        'ai-panel.ts（case 分支）或 ai-stream-event-handlers.ts（handler 表）缺 ai-param-adjust 的处理体');
    assert.match(stripTypes(read('../../../src/ai/ai-panel.ts')), /handleParamAdjust:\s*createOutputLimitFeedback\(/,
        '面板要把降档事件交给模型设置反馈端口');
    assert.match(stripTypes(read('../../../src/ai/config/ai-output-limit-feedback.ts')), /applyOutputWindowLimit\(/,
        '输出窗口回写必须走单一纯函数');
});

test('接线护栏：Go 侧每个 AI 流式事件都有 main.js 订阅与面板分支', () => {
    const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const names = [...read('../../../../internal/aitransport/types.go').matchAll(/\bEvent\w+\s*=\s*"([^"]+)"/g)]
        .map((m) => m[1]);
    assert.ok(names.length >= 7, '至少应解析出 chunk/think/toolcall/done/error/retry/param-adjust');
    const main = readImpls(['main', 'ai-panel-events']);
    const list = /for \(const eventName of \[([^\]]+)\]\)\s*\{\s*(?:rt\.EventsOn|(?:deps\.)?appEvents\.onApp)\(eventName/.exec(main);
    assert.ok(list, 'main.js 的 AI 事件订阅数组应存在');
    const panel = stripTypes(read('../../../src/ai/ai-panel.ts'));
    const handlers = readEventHandlers();
    for (const name of names) {
        assert.ok(list[1].includes(`'${name}'`), `main.js 未订阅 ${name}，Go 侧 emit 无人接收`);
        assert.ok(hasEventBranch(panel, handlers, name),
            `ai-panel.ts 的 case 分支与 ai-stream-event-handlers.ts 的 handler 表都没有 ${name}`);
    }
});

test('ctxLimitTiersFor：只保留严格小于模型窗口的档位，≤最小档时为空', () => {
    assert.deepEqual(CTX_LIMIT_TIERS, [262144, 524288, 1048576], '固定档位表：256K / 512K / 1M');
    assert.deepEqual(ctxLimitTiersFor(1048576), [262144, 524288], '1M 模型出 256K/512K 两档（1M=默认不重复出）');
    assert.deepEqual(ctxLimitTiersFor(524288), [262144], '512K 模型只出 256K 档');
    assert.deepEqual(ctxLimitTiersFor(262144), [], '256K 模型无可选档位 → 隐藏整个设置');
    assert.deepEqual(ctxLimitTiersFor(128000), [], '128K 默认窗口同样隐藏');
    assert.deepEqual(ctxLimitTiersFor(384 * 1024), [262144], '窗口在档位之间时保留更小的档');
    assert.deepEqual(ctxLimitTiersFor(0), []);
    assert.deepEqual(ctxLimitTiersFor('bad'), []);
});

test('ctxLimitTiersFor：自定义上限可回显和恢复默认，不改变其他会话的固定档位', () => {
    assert.deepEqual(ctxLimitTiersFor(128000, 65536), [65536]);
    assert.deepEqual(ctxLimitTiersFor(1048576, 393216), [262144, 393216, 524288]);
    assert.deepEqual(ctxLimitTiersFor(1048576, 262144), [262144, 524288]);
    assert.deepEqual(ctxLimitTiersFor(128000, 262144), []);
    assert.deepEqual(ctxLimitTiersFor(128000), []);
});

test('findModelEntry：严格按 id 命中，失效/空 id 返回 null（不做静默回落）', () => {
    const account = {models: [{id: 'a', model: 'm1'}, {id: 'b', model: 'm2'}]};
    assert.equal(findModelEntry(account, 'b').model, 'm2');
    assert.equal(findModelEntry(account, 'a').model, 'm1');
    assert.equal(findModelEntry(account, 'ghost'), null, '失效 id 必须返回 null，否则兜底恒真');
    assert.equal(findModelEntry(account, ''), null);
    assert.equal(findModelEntry(account, undefined), null);
    assert.equal(findModelEntry(null, 'a'), null);
    assert.equal(findModelEntry({}, 'a'), null);
    // 对照：modelEntryOf 保留「取可用条目」的回落语义，不能拿它做校验
    assert.equal(modelEntryOf(account, 'ghost').id, 'a');
});

test('resolveModelId：preferred → fallback → 首条目，失效 id 不写回', () => {
    const account = {models: [{id: 'a'}, {id: 'b'}, {id: 'c'}], lastModelId: 'b'};
    assert.equal(resolveModelId(account, 'c', 'b'), 'c', 'preferred 有效时优先');
    assert.equal(resolveModelId(account, 'ghost', 'b'), 'b', 'preferred 失效回账号记住的条目');
    assert.equal(resolveModelId(account, 'ghost', 'also-ghost'), 'a', '两者都失效回首条目');
    assert.equal(resolveModelId(account, '', 'b'), 'b');
    assert.equal(resolveModelId({models: []}, 'x', 'y'), '', '无条目返回空串');
    assert.equal(resolveModelId(null, 'x', 'y'), '');
});

test('新会话模型继承接线：继承当前会话在用的模型，切会话同步窗口默认', () => {
    // B40：数据构造与模型继承搬进 session/ai-session-new-data.ts，按新落点断言
    const src = readFileSync(new URL('../../../src/ai/session/ai-session-new-data.ts', import.meta.url), 'utf8');
    const createBlock = /function build\(title: string, sessionOpts\?: any\)[\s\S]*?ctxLimit:/.exec(src);
    assert.ok(createBlock, 'createSessionData 应存在');
    // 省略 model 覆盖（modelTarget 为空）时仍走 inherited；显式指定才用调用方给的账号/条目。
    assert.match(createBlock[0], /profileId: modelTarget \? .* : inherited\.profileId/, '新会话默认继承继承出来的账号');
    assert.match(createBlock[0], /modelId: modelTarget \? .* : inherited\.modelId/, '新会话默认继承继承出来的模型');
    assert.doesNotMatch(createBlock[0], /profileId:\s*aiTextOf\(config\.activeProfileId\)/,
        '不能只读窗口默认：config.active* 只是「上次显式切换」的结果，会与实际在用的模型脱节');
    // 继承来源：当前会话实际生效的账号+条目，缺失才回落窗口默认
    const inheritBlock = /function inheritModelRef\(\)[\s\S]*?\n    \}/.exec(src);
    assert.ok(inheritBlock, 'inheritModelRef 应存在');
    assert.match(inheritBlock[0], /sessionModelRef\(\)/, '继承来源必须是当前会话的模型引用');
    assert.match(inheritBlock[0], /aiTextOf\(config\.activeProfileId\)/, '无会话时回落窗口默认账号');
    assert.match(inheritBlock[0], /aiTextOf\(config\.activeModelId\)/, '无会话时回落窗口默认模型');
    // 切会话把窗口默认同步成该会话的模型，否则下一次新建又拿到旧值
    // syncActiveFromSession：面板只留薄转发，写回本体在 config/ai-group-host.ts
    const panelSrc = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    const syncBlock = /function syncActiveFromSession\(session\)[\s\S]*?\n    \}/.exec(panelSrc);
    assert.ok(syncBlock, 'syncActiveFromSession 应存在');
    assert.match(syncBlock[0], /sessionModelRef\(session\)/);
    assert.match(syncBlock[0], /accountGroupMod\.syncActiveFromSession\(/, '面板侧必须是薄转发');
    const groupHostSrc = readFileSync(new URL('../../../src/ai/config/ai-group-host.ts', import.meta.url), 'utf8');
    const syncImpl = /function syncActiveFromSession\(config[\s\S]*?\n    \}/.exec(groupHostSrc);
    assert.ok(syncImpl, '写回本体应在 config/ai-group-host.ts');
    assert.match(syncImpl[0], /config\.activeProfileId = ref\.profile\.id/);
    assert.match(syncImpl[0], /config\.activeModelId = ref\.entry\.id/);
    assert.match(syncImpl[0], /pluginAI/, '插件虚拟账号不能写进窗口默认（落盘就是悬空 id）');
    // 工作区分桶后 activeSessionId 经 setActiveSessionId 写（rememberActiveSession），不再直改 config；
    // 'switch-session' 来源标记让 switchSession 的改指不重复记 adopt（观测点收口在 setActiveSessionId）
    // 切换流程搬进 session/ai-session-navigation.ts（实现唯一），断言改指那里
    const navSrc = readFileSync(new URL('../../../src/ai/session/ai-session-navigation.ts', import.meta.url), 'utf8');
    assert.match(navSrc, /deps\.session\.setActive\(id, 'switch-session'\);[\s\S]{0,400}?deps\.session\.syncModel\(target\);\s*\n\s*deps\.saveConfig\(\);/,
        'switchSession 里必须在保存配置前同步窗口默认');
    // config 归一化已迁 ai/config/ai-config-normalize.ts（拆分）
    const cfgNorm = readFileSync(new URL('../../../src/ai/config/ai-config-normalize.ts', import.meta.url), 'utf8');
    assert.match(cfgNorm, /out\.activeModelId = resolveModelId\(activeAccount, out\.activeModelId, activeAccount\.lastModelId\)/,
        '配置归一化的激活模型兜底必须走 resolveModelId');
    assert.doesNotMatch(cfgNorm, /if \(!modelEntryOf\([^)]*\)\)/, '不得再用恒假的 modelEntryOf 做校验');
});

test('设置页模型选择接线：点模型行只切选中，星标 / 设为默认才写记住值，兜底用严格查找', () => {
    const src = readFileSync(new URL('../../../src/ai/settings/ai-model-settings.ts', import.meta.url), 'utf8');
    const rowsAt = src.indexOf('    function renderModelEntries(');
    const rowsEnd = src.indexOf('\n// ===== 条目增删改', rowsAt);
    assert.ok(rowsAt >= 0 && rowsEnd > rowsAt, 'renderModelEntries 区块可定位');
    const rowsBlock = src.slice(rowsAt, rowsEnd);
    const onSelect = rowsBlock.slice(rowsBlock.indexOf('onSelect: (id: string) => {'), rowsBlock.indexOf('onSetDefault:'));
    assert.ok(onSelect.includes('modelEditorState.entryId = id'), '点行切右侧选中条目');
    assert.doesNotMatch(onSelect, /rememberEffectiveModelId|activeModelId =|saveAIConfig\(\)/, '点行不写默认模型记忆也不落盘');
    const defAt = src.indexOf('    function setDefaultEditorEntry(');
    const defBlock = src.slice(defAt, src.indexOf('    function addEditorEntry(', defAt));
    assert.ok(defBlock.includes('rememberEffectiveModelId(getConfig(), profile, id)'), '设为默认写生效清单记住值');
    assert.ok(defBlock.includes('getConfig().activeModelId = id'), '当前账号设为默认同步窗口 activeModelId');
    assert.doesNotMatch(src, /if \(!modelEntryOf\([^)]*\)\)/, '设置页不得再用恒假校验');
});

test('newOpencodeSessionId：返回带前缀的稳定短串，两次生成不同', () => {
    const a = newOpencodeSessionId();
    const b = newOpencodeSessionId();
    assert.match(a, /^datalens-/);
    assert.notEqual(a, b);
});

test('withOpencodeSessionHeader：自动注入 / 用户值优先 / 无会话不注入', () => {
    const cfg = {provider: 'openai', baseURL: 'https://opencode.ai/inference/go/openai/v1', extraHeaders: {}};
    const session = {opencodeSessionId: 'datalens-abc'};

    // 有会话：注入稳定 ID
    const injected = withOpencodeSessionHeader(cfg, session);
    assert.equal(injected.extraHeaders['x-opencode-session'], 'datalens-abc');
    // 不改动入参
    assert.deepEqual(cfg.extraHeaders, {});

    // 用户手填过（任意大小写）：原样返回，保留用户的值，不额外注入小写 key
    const withUser = {provider: 'openai', extraHeaders: {'X-OpenCode-Session': 'my-own-id'}};
    const kept = withOpencodeSessionHeader(withUser, session);
    assert.equal(kept, withUser, '用户已设置该头时原样返回');
    assert.equal(kept.extraHeaders['X-OpenCode-Session'], 'my-own-id');
    assert.equal(kept.extraHeaders['x-opencode-session'], undefined);

    // 无会话身份：原样返回，不注入
    const noSession = withOpencodeSessionHeader(cfg, null);
    assert.equal(noSession.extraHeaders['x-opencode-session'], undefined);

    // 会话缺 opencodeSessionId（异常存量）：不注入
    const bare = withOpencodeSessionHeader(cfg, {id: 'session-1'});
    assert.equal(bare.extraHeaders['x-opencode-session'], undefined);
});


test('redactAIConfigMirror：镜像不落任何凭据（含 profile.proxy 的 userinfo）', () => {
    const cfg = {
        profiles: [{
            id: 'p1',
            apiKey: 'sk-top',
            proxy: 'http://user:p%40ss@proxy.host:8080',
            extraHeaders: {Authorization: 'Bearer sk-h'},
            usage: {apiKey: 'sk-usage', extraFields: {cookie: 'sid=1'}},
        }],
    };
    const mirror = JSON.parse(redactAIConfigMirror(JSON.stringify(cfg)));
    const p = mirror.profiles[0];
    assert.equal(p.apiKey, '');
    assert.equal(p.extraHeaders, undefined);
    assert.equal(p.usage.apiKey, '');
    assert.deepEqual(p.usage.extraFields, {});
    // 代理口令必须去掉，host/port 保留（否则镜像里的代理地址没法用于回退）
    assert.equal(p.proxy, 'http://proxy.host:8080');
    // 整体确认没有残留明文
    assert.ok(!JSON.stringify(mirror).includes('p%40ss'));
});

test('redactAIConfigMirror：无 proxy / 非字符串 proxy 不炸；坏 JSON 原样返回', () => {
    const noProxy = JSON.parse(redactAIConfigMirror(JSON.stringify({profiles: [{id: 'p', apiKey: 'k', proxy: ''}]})));
    assert.equal(noProxy.profiles[0].proxy, '');
    const odd = JSON.parse(redactAIConfigMirror(JSON.stringify({profiles: [{id: 'p', proxy: null}]})));
    assert.equal(odd.profiles[0].proxy, null);
    assert.equal(redactAIConfigMirror('not-json'), 'not-json');
});

test('toolHeartbeatIntervalMs：必须严格短于 Go 侧空闲看门狗，否则长工具调用被误杀', () => {
    // 失效形态是「周期 ≥ idle」：看门狗先到、流被 cancel(timeoutErr)，wait_agent / 长命令
    // 被判成「请求卡死」，而设置页「工具执行 / 等待用户回答期间不会误杀」的承诺正好破掉。
    // [30, 3600] 是 ai-config-normalize 与 Go 侧 resolveIdleTimeout 的共同钳位区间。
    for (const idleSec of [30, 31, 45, 60, 90, 135, 300, 600, 1800, 3600]) {
        const ms = toolHeartbeatIntervalMs(idleSec);
        assert.ok(ms < idleSec * 1000, 'idle=' + idleSec + 's 时心跳 ' + ms + 'ms 必须短于看门狗');
    }
});

test('toolHeartbeatIntervalMs：取 idle/3、上限 45s；缺省 / 非法回落 45s', () => {
    assert.equal(toolHeartbeatIntervalMs(30), 10000, 'idle 30s → 10s，留两拍余量');
    assert.equal(toolHeartbeatIntervalMs(45), 15000);
    assert.equal(toolHeartbeatIntervalMs(120), 40000);
    assert.equal(toolHeartbeatIntervalMs(135), 45000, 'idle/3 刚好顶到 45s');
    assert.equal(toolHeartbeatIntervalMs(300), 45000, '默认 300s 保持历史 45s，不无谓加速');
    assert.equal(toolHeartbeatIntervalMs(3600), 45000);
    // 这些输入只在配置读取失败时出现：上游已钳到 [30, 3600] 且缺省 300
    assert.equal(toolHeartbeatIntervalMs(undefined), 45000);
    assert.equal(toolHeartbeatIntervalMs(null), 45000);
    assert.equal(toolHeartbeatIntervalMs(''), 45000);
    assert.equal(toolHeartbeatIntervalMs(NaN), 45000);
    assert.equal(toolHeartbeatIntervalMs(0), 45000);
    assert.equal(toolHeartbeatIntervalMs(-5), 45000);
});

test('toolHeartbeatIntervalMs：两处心跳调用点都走派生，不许再写死 45000', () => {
    // 源码静态守卫：主会话工具轮与子代理各一处。任意一处写死都会在 idle ≤ 45s 时复现误杀，
    // 而这类回归只在「用户调过空闲超时 + 长工具调用」的组合下才看得见，单元测试覆盖不到。
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    for (const file of ['../../../src/ai/turn/ai-tool-round.ts', '../../../src/ai/agent/ai-subagents.ts']) {
        const src = read(file);
        assert.ok(src.includes('toolHeartbeatIntervalMs('), file + ' 必须用派生周期，不能写死');
        assert.ok(!src.includes('45000'), file + ' 不许再出现 45000 字面量（idle ≤ 45s 时会跑输 Go 看门狗）');
    }
});

test('thinkingToggleMode：只有 OpenAI 兼容且不走 reasoning_effort 的模型才显示思考开关', () => {
    assert.equal(thinkingToggleMode('anthropic', {thinkingToggle: true, reasoningEffort: false}), 'hidden', 'Anthropic 走扩展思考');
    assert.equal(thinkingToggleMode('responses', {thinkingToggle: true, reasoningEffort: false}), 'hidden');
    assert.equal(thinkingToggleMode('openai', null), 'hidden');
    assert.equal(thinkingToggleMode('openai', {thinkingToggle: true, reasoningEffort: false}), 'toggle');
    assert.equal(thinkingToggleMode('openai', {thinkingToggle: true}), 'toggle', '配置表未标 reasoningEffort 也按方言开关处理');
    assert.equal(thinkingToggleMode('openai', {thinkingToggle: false, reasoningEffort: false}), 'forced');
    assert.equal(thinkingToggleMode('openai', {thinkingToggle: true, reasoningEffort: true}), 'hidden', '走 reasoning_effort 档位的模型不显示方言开关');
    assert.equal(thinkingToggleMode('openai', {reasoningEffort: false}), 'hidden', '未标 thinkingToggle = 不知道');
});

test('thinkingOffBodyFor：按厂商标记给方言关闭字段，未知厂商返回 null', () => {
    assert.deepEqual(thinkingOffBodyFor({vendor: 'glm'}), {thinking: {type: 'disabled'}});
    assert.deepEqual(thinkingOffBodyFor({vendor: 'kimi'}), {thinking: {type: 'disabled'}});
    assert.deepEqual(thinkingOffBodyFor({vendor: 'xiaomi'}), {thinking: {type: 'disabled'}});
    assert.deepEqual(thinkingOffBodyFor({vendor: 'doubao'}), {thinking: {type: 'disabled'}});
    assert.deepEqual(thinkingOffBodyFor({vendor: 'qwen'}), {enable_thinking: false});
    assert.equal(thinkingOffBodyFor({vendor: 'google'}), null);
    assert.equal(thinkingOffBodyFor(null), null);
});

test('configForModel：thinkingToggle 驱动非 Anthropic 思考开关与 thinkingOff', () => {
    const account = {provider: 'openai', baseURL: '', apiKey: ''};
    const glmHit = {vendor: 'glm', reasoningEffort: false, thinkingToggle: true};
    const offCfg = configForModel(account, {model: 'glm-4.6', outputWindow: 4096}, undefined, glmHit);
    assert.equal(offCfg.thinking, false);
    assert.deepEqual(offCfg.thinkingOff, {thinking: {type: 'disabled'}}, '开关关着 → 下发厂商方言关闭字段');
    const onCfg = configForModel(account, {model: 'glm-4.6', outputWindow: 4096, thinking: true}, undefined, glmHit);
    assert.equal(onCfg.thinking, true, '开关开启 → 主轮不注入关闭字段（Go 只在 Thinking=false 时合并）');
    assert.deepEqual(onCfg.thinkingOff, {thinking: {type: 'disabled'}}, '可关模型始终带关闭片段，供预测请求按配置关思考');
    const qwenCfg = configForModel(account, {model: 'qwen3.7-plus', outputWindow: 4096}, undefined, {vendor: 'qwen', reasoningEffort: false, thinkingToggle: true});
    assert.deepEqual(qwenCfg.thinkingOff, {enable_thinking: false});
    const forcedCfg = configForModel(account, {model: 'glm-5.3', outputWindow: 4096, reasoningEffort: 'high'}, undefined, {vendor: 'glm', reasoningEffort: true, thinkingToggle: false, reasoningLevels: ['low', 'high', 'max']});
    assert.equal(forcedCfg.thinking, true, '强制开启思考的模型不注入关闭参数');
    assert.equal(forcedCfg.thinkingOff, undefined);
    const effortCfg = configForModel(account, {model: 'qwen3.8-flash', outputWindow: 4096, reasoningEffort: 'xhigh'}, undefined, {vendor: 'qwen', reasoningEffort: true, thinkingToggle: true, reasoningLevels: ['none', 'low', 'medium', 'xhigh']});
    assert.equal(effortCfg.reasoningEffort, 'xhigh');
    assert.equal(effortCfg.thinking, true, '选了推理档位就不再同时注入厂商关闭字段');
    assert.equal(effortCfg.thinkingOff, undefined, '档位表含 none 的模型走 effort=none，不叠方言片段');
    const autoCfg = configForModel(account, {model: 'qwen3.8-flash', outputWindow: 4096, reasoningEffort: 'auto'}, undefined, {vendor: 'qwen', reasoningEffort: true, thinkingToggle: true, reasoningLevels: ['none', 'low', 'medium', 'xhigh']});
    assert.equal(autoCfg.thinking, false);
    assert.equal(autoCfg.thinkingOff, undefined, '走 reasoning_effort 档位的模型由档位表控制，不额外发方言关闭字段');
    const anthropic = configForModel({provider: 'anthropic', baseURL: '', apiKey: ''}, {model: 'claude-x', outputWindow: 4096, thinking: true}, undefined, {vendor: 'glm', reasoningEffort: false, thinkingToggle: true});
    assert.equal(anthropic.thinking, true);
    assert.equal(anthropic.thinkingOff, undefined);
});

test('reasoningLevelInfo：方言开关模型的档位条展示 关 / 开', () => {
    const account = {provider: 'openai'};
    const hit = {vendor: 'glm', reasoningEffort: false, thinkingToggle: true};
    const off = reasoningLevelInfo(account, {model: 'glm-4.6'}, hit);
    assert.deepEqual(off.options, [['off', '关'], ['on', '开']]);
    assert.equal(off.value, 'off');
    assert.equal(off.label, '关');
    const on = reasoningLevelInfo(account, {model: 'glm-4.6', thinking: true}, hit);
    assert.equal(on.value, 'on');
    assert.equal(on.label, '开');
    const forced = reasoningLevelInfo(account, {model: 'kimi-k2.7-code'}, {vendor: 'kimi', reasoningEffort: false, thinkingToggle: false});
    assert.deepEqual(forced.options, [['on', '开']], '强制开启：只留「开」');
    assert.equal(forced.value, 'on');
    const anthropic = reasoningLevelInfo({provider: 'anthropic'}, {model: 'glm-4.6', thinking: false}, hit);
    assert.equal(anthropic.options.length, 4, 'Anthropic 账号仍走扩展思考档位');
});

test('reasoningLevelInfo：DeepSeek 混合模型在档位条里补「关」（独立开关，不走 effort=none）', () => {
    const hit = {vendor: 'deepseek', reasoningEffort: true, thinkingToggle: true, thinkingOffParam: 'thinking', reasoningLevels: ['low', 'high', 'max']};
    const account = {provider: 'openai'};
    const auto = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: ''}, hit);
    assert.deepEqual(auto.options, [['auto', '自动'], ['none', '关'], ['low', '低'], ['high', '高'], ['max', '最大']]);
    assert.equal(auto.value, 'auto');
    const off = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: 'none'}, hit);
    assert.equal(off.value, 'none');
    assert.equal(off.label, '关');
    assert.equal(off.tone, 'auto');
    const high = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: 'high'}, hit);
    assert.equal(high.value, 'high');
    assert.equal(high.label, '高');
    const responses = reasoningLevelInfo({provider: 'responses'}, {model: 'deepseek-v4.1-flash', reasoningEffort: 'none'}, hit);
    assert.equal(responses.value, 'none');
    assert.equal(responses.label, '关');
    // 非混合模型不受影响
    const plain = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: ''}, {vendor: 'deepseek', reasoningEffort: true, reasoningLevels: ['low', 'high', 'max']});
    assert.deepEqual(plain.options, [['auto', '自动'], ['low', '低'], ['high', '高'], ['max', '最大']]);
});

test('configForModel：DeepSeek 关思考按协议下发（OpenAI 格式 thinking.type=disabled / Responses 格式 effort=none）', () => {
    const hit = {vendor: 'deepseek', reasoningEffort: true, thinkingToggle: true, thinkingOffParam: 'thinking', reasoningLevels: ['low', 'high', 'max']};
    const openai = {provider: 'openai', baseURL: '', apiKey: ''};
    const offCfg = configForModel(openai, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined, hit);
    assert.equal(offCfg.reasoningEffort, '', 'OpenAI 格式不发非法的 reasoning_effort=none');
    assert.equal(offCfg.thinking, false);
    assert.deepEqual(offCfg.thinkingOff, {thinking: {type: 'disabled'}});
    const lowCfg = configForModel(openai, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'low'}, undefined, hit);
    assert.equal(lowCfg.reasoningEffort, 'low');
    assert.equal(lowCfg.thinking, true, '主轮选了强度档位 → 不合并关闭参数');
    assert.deepEqual(lowCfg.thinkingOff, {thinking: {type: 'disabled'}}, '可关模型始终带关闭片段：预测请求据此关思考');
    const autoCfg = configForModel(openai, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: ''}, undefined, hit);
    assert.equal(autoCfg.reasoningEffort, '');
    assert.equal(autoCfg.thinking, true, '自动 = 不发送思考参数，不额外关闭');
    assert.deepEqual(autoCfg.thinkingOff, {thinking: {type: 'disabled'}});
    const responsesCfg = configForModel({provider: 'responses', baseURL: '', apiKey: ''}, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined, hit);
    assert.equal(responsesCfg.reasoningEffort, 'none');
    assert.equal(responsesCfg.thinking, false);
    assert.equal(responsesCfg.thinkingOff, undefined, 'Responses 的关闭由 reasoning.effort=none 表达');
    const responsesAuto = configForModel({provider: 'responses', baseURL: '', apiKey: ''}, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'low'}, undefined, hit);
    assert.deepEqual(responsesAuto.reasoningLevels, ['none', 'low', 'high', 'max'], 'Responses 可关（thinkingToggle）→ 档位表补 none，预测才能走 effort=none');
    const anthropicCfg = configForModel({provider: 'anthropic', baseURL: '', apiKey: ''}, {model: 'deepseek-v4.1-flash', outputWindow: 4096, thinking: false}, undefined, hit);
    assert.equal(anthropicCfg.thinking, false);
    assert.deepEqual(anthropicCfg.thinkingOff, {thinking: {type: 'disabled'}}, 'Anthropic 兼容端点也要显式关闭片段');
});

test('AI_PRESETS：id 唯一、协议合法、品牌图标均已注册、端点为 https 或本机', () => {
    const ids = new Set<string>();
    const endpoints = new Set<string>();
    assert.ok(AI_PRESETS.length >= 30, '预设目录应覆盖主流厂商与编程套餐');
    for (const preset of AI_PRESETS) {
        assert.ok(preset.id && !ids.has(preset.id), '预设 id 必须唯一：' + preset.id);
        ids.add(preset.id);
        assert.ok(['openai', 'anthropic', 'responses'].includes(preset.provider), '协议非法：' + preset.id);
        assert.ok(/^https:\/\//.test(preset.baseURL) || /^http:\/\/(localhost|127\.0\.0\.1)/.test(preset.baseURL),
            '端点必须是 https 或本机：' + preset.id);
        assert.ok(!endpoints.has(preset.provider + '|' + preset.baseURL), '同协议同端点重复：' + preset.id);
        endpoints.add(preset.provider + '|' + preset.baseURL);
        assert.ok(PROVIDER_ICONS[preset.brandIcon], '品牌图标未注册：' + preset.id + ' → ' + preset.brandIcon);
    }
});

// ===== 模型目录 v2：能力投影、菜单与纯决策（批次 C）=====
const v2Source = (protocol: 'openai' | 'responses' | 'anthropic', control: any, revision = 7) =>
    ({version: 2 as const, revision, protocol, control});
const v2Account = (provider = 'openai') => ({provider, baseURL: 'https://api.test/v1', apiKey: 'k', catalogPlatform: 'dashscope'});

test('configForModel v2：未命中也要给 effort=unknown 的最小投影，不混入 v1 字段', () => {
    const cfg = configForModel(v2Account(), {model: 'unknown-model', outputWindow: 4096}, undefined, v2Source('openai', null, 3));
    assert.deepEqual(cfg.catalogControl, {
        version: 2, revision: 3, protocol: 'openai', model: 'unknown-model', effort: 'unknown',
    });
    assert.equal(cfg.catalogOffRequested, false);
    assert.equal(cfg.thinkingOff, undefined, 'v2 不再下发 v1 关闭片段');
    assert.equal(cfg.reasoningLevels, undefined, 'v2 不把 none 混进档位表');
    assert.equal(cfg.reasoningEffort, '');
    assert.equal(cfg.thinking, false);
});

test('configForModel v2：默认模式投影（levels/off）、显式关用独立布尔、旧档位不支持时不换值', () => {
    const account = v2Account();
    const control = {effort: ['low', 'high', 'max'], off: 'thinking.disabled'};
    const hit = configForModel(account, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'max'}, undefined, v2Source('openai', control));
    assert.deepEqual(hit.catalogControl, {
        version: 2, revision: 7, protocol: 'openai', model: 'deepseek-v4.1-flash',
        effort: 'supported', levels: ['low', 'high', 'max'], off: 'thinking.disabled',
    });
    assert.equal(hit.reasoningEffort, 'max');
    assert.equal(hit.thinking, true);
    assert.equal(hit.catalogOffRequested, false);
    assert.equal(hit.thinkingOff, undefined);

    const off = configForModel(account, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined, v2Source('openai', control));
    assert.equal(off.catalogOffRequested, true, '默认模式用户选关 → 独立布尔');
    assert.equal(off.reasoningEffort, '');
    assert.equal(off.thinking, false);
    assert.equal(off.catalogControl.off, 'thinking.disabled');

    // 选中不再支持的旧档位：本次自动（不发别的值），投影不变
    const stale = configForModel(account, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'xhigh'}, undefined, v2Source('openai', control));
    assert.equal(stale.reasoningEffort, '', '不静默发送别的值');
    assert.equal(stale.catalogOffRequested, false);
    assert.equal(stale.thinking, false);

    // Responses：off=effort.none 显式关；档位表只传选中协议
    const resp = configForModel({provider: 'responses', baseURL: '', apiKey: ''},
        {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined,
        v2Source('responses', {effort: ['low', 'high', 'max'], off: 'effort.none'}));
    assert.equal(resp.catalogControl.protocol, 'responses');
    assert.equal(resp.catalogControl.off, 'effort.none');
    assert.equal(resp.catalogOffRequested, true);
    assert.equal(resp.reasoningEffort, '');
});

test('configForModel v2：Anthropic 只带 thinking/budget 三态与协议自身字段', () => {
    const account = {provider: 'anthropic', baseURL: '', apiKey: ''};
    const control = {thinking: true, budget: false, off: 'thinking.disabled'};
    const on = configForModel(account, {model: 'claude-opus-4-6', outputWindow: 4096, thinking: true, thinkingBudget: 8000}, undefined, v2Source('anthropic', control));
    assert.deepEqual(on.catalogControl, {
        version: 2, revision: 7, protocol: 'anthropic', model: 'claude-opus-4-6',
        effort: 'unknown', off: 'thinking.disabled', thinking: true, budget: false,
    });
    assert.equal(on.thinking, true);
    assert.equal(on.catalogOffRequested, false);
    assert.equal(on.reasoningEffort, '');
    assert.deepEqual(on.reasoningBody, {});

    const off = configForModel(account, {model: 'claude-opus-4-6', outputWindow: 4096, thinking: false}, undefined, v2Source('anthropic', control));
    assert.equal(off.thinking, false);
    assert.equal(off.catalogOffRequested, true, '默认模式选关且投影声明显式关闭编码');

    const unsupported = configForModel(account, {model: 'claude-opus-4-6', outputWindow: 4096, thinking: true}, undefined, v2Source('anthropic', {thinking: false}));
    assert.equal(unsupported.catalogControl.thinking, false);
    assert.equal(unsupported.thinking, false, '投影声明不支持扩展思考时不得下发 thinking');
    assert.equal(unsupported.catalogOffRequested, false, '未声明 off 不合成关闭');

    // 非 Anthropic 协议不携带 thinking/budget（Go validateCatalogControl 会拒绝）
    const chat = configForModel(v2Account(), {model: 'm', outputWindow: 4096}, undefined,
        v2Source('openai', {thinking: true, budget: true, effort: true, off: 'forbidden'} as any));
    assert.deepEqual(chat.catalogControl, {
        version: 2, revision: 7, protocol: 'openai', model: 'm', effort: 'supported', off: 'forbidden',
    });
});

test('configForModel v2：保留 openai 原生与 custom 映射优先级，不叠加目录参数', () => {
    const account = v2Account();
    const source = v2Source('openai', {effort: ['low', 'high'], off: 'thinking.disabled'});
    const nativeCfg = configForModel(account, {
        model: 'gpt-6.3-astra', outputWindow: 4096, reasoningMode: 'openai', reasoningEffort: 'minimal',
    }, undefined, source);
    assert.equal(nativeCfg.reasoningEffort, 'minimal', '原生模式值原样下发');
    assert.equal(nativeCfg.catalogOffRequested, false);
    assert.equal(nativeCfg.thinkingOff, undefined);
    assert.deepEqual(nativeCfg.catalogControl.levels, ['low', 'high'], '投影照实描述当前协议能力');

    const customCfg = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningMode: 'custom', reasoningCustom: CUSTOM_REASONING_JSON, reasoningEffort: 'deep',
    }, undefined, source);
    assert.equal(customCfg.reasoningEffort, '');
    assert.deepEqual(customCfg.reasoningBody, {thinking: {type: 'enabled', budget_tokens: 16000}});
    assert.equal(customCfg.thinking, true);
    assert.equal(customCfg.catalogOffRequested, false);
});

test('configForModel v2：thinkingIntent（auto/off/on）新选择优先于旧字段', () => {
    const account = v2Account();
    const source = v2Source('openai', {effort: ['low', 'high'], off: 'thinking.disabled'});
    const offIntent = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningEffort: 'high', thinkingIntent: 'off',
    }, undefined, source);
    assert.equal(offIntent.catalogOffRequested, true);
    assert.equal(offIntent.reasoningEffort, '');

    const autoIntent = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningEffort: 'high', thinkingIntent: 'auto',
    }, undefined, source);
    assert.equal(autoIntent.catalogOffRequested, false, '自动不注入参数');
    assert.equal(autoIntent.reasoningEffort, '');

    const onIntent = configForModel(account, {
        model: 'm', outputWindow: 4096, reasoningEffort: 'high', thinkingIntent: 'on',
    }, undefined, source);
    assert.equal(onIntent.catalogOffRequested, false);
    assert.equal(onIntent.reasoningEffort, 'high');
});

test('reasoningLevelInfo v2：菜单档位按能力投影呈现（数组 / true / false / 缺省 / forbidden）', () => {
    const account = {provider: 'openai'};
    const control = {effort: ['low', 'high', 'max'], off: 'thinking.disabled'};
    const hit = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: 'high'}, v2Source('openai', control));
    assert.deepEqual(hit.options, [['auto', '自动'], ['none', '关'], ['low', '低'], ['high', '高'], ['max', '最大']]);
    assert.equal(hit.value, 'high');
    assert.equal(hit.label, '高');

    const off = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: 'none'}, v2Source('openai', control));
    assert.equal(off.value, 'none');
    assert.equal(off.label, '关');

    const stale = reasoningLevelInfo(account, {model: 'deepseek-v4.1-flash', reasoningEffort: 'xhigh'}, v2Source('openai', control));
    assert.equal(stale.value, 'auto');
    assert.equal(stale.unavailable, true, '选中不再支持的旧档位');
    assert.equal(stale.label, '当前不可用，本次自动');

    const forbidden = reasoningLevelInfo(account, {model: 'glm-5.3', reasoningEffort: ''}, v2Source('openai', {effort: ['low', 'high', 'max'], off: 'forbidden'}));
    assert.deepEqual(forbidden.options, [['auto', '自动'], ['low', '低'], ['high', '高'], ['max', '最大']], 'forbidden 不合成「关」');
    const forbiddenNone = reasoningLevelInfo(account, {model: 'glm-5.3', reasoningEffort: 'none'}, v2Source('openai', {effort: ['low', 'high', 'max'], off: 'forbidden'}));
    assert.equal(forbiddenNone.value, 'auto');
    assert.equal(forbiddenNone.unavailable, true);

    const switchOnly = reasoningLevelInfo(account, {model: 'qwen3.7-plus', reasoningEffort: 'none'}, v2Source('openai', {effort: false, off: 'enable_thinking.false'}));
    assert.deepEqual(switchOnly.options, [['auto', '自动'], ['none', '关']], '只有开关时提供 自动 / 关');
    assert.equal(switchOnly.value, 'none');

    const effortFalse = reasoningLevelInfo(account, {model: 'qwen3.7-plus', reasoningEffort: 'low'}, v2Source('openai', {effort: false, off: 'enable_thinking.false'}));
    assert.equal(effortFalse.unavailable, true, '不支持调档时旧档位不可用');
    assert.deepEqual(effortFalse.options, [['auto', '自动'], ['none', '关']]);

    const effortTrue = reasoningLevelInfo(account, {model: 'gpt-6.3-astra', reasoningEffort: ''}, v2Source('openai', {effort: true, off: 'effort.none'}));
    assert.deepEqual(effortTrue.options, [['auto', '自动'], ['none', '关'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高']], 'effort=true 沿用族映射开启档并剔除 none');

    const unknown = reasoningLevelInfo(account, {model: 'some-private-model', reasoningEffort: ''}, v2Source('openai', {off: 'forbidden'}));
    assert.equal(unknown.value, 'auto', 'effort 缺省不自动指定档位');
    assert.deepEqual(unknown.options, [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高']], '保留手动入口，不合成关');
});

test('reasoningLevelInfo v2：Anthropic 开启入口按 thinking 支持显示', () => {
    const account = {provider: 'anthropic'};
    const supported = reasoningLevelInfo(account, {model: 'claude-opus-4-6', thinking: true, thinkingBudget: 8000}, v2Source('anthropic', {thinking: true, budget: true}));
    assert.deepEqual(supported.options, [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']]);
    assert.equal(supported.value, 'medium');
    const unsupported = reasoningLevelInfo(account, {model: 'claude-opus-4-6', thinking: true, thinkingBudget: 8000}, v2Source('anthropic', {thinking: false}));
    assert.deepEqual(unsupported.options, [['off', '关']], 'thinking 不支持时不显示开启入口');
    assert.equal(unsupported.unavailable, true);
    assert.equal(unsupported.label, '当前不可用，本次自动');
});

test('decideCatalogV2Thinking：菜单与请求共用同一个纯决策结果', () => {
    const source = v2Source('openai', {effort: ['low', 'high', 'max'], off: 'thinking.disabled'});
    const decision = decideCatalogV2Thinking({
        provider: 'openai', mode: 'default', rawEffort: 'max', model: 'deepseek-v4.1-flash',
        entry: {model: 'deepseek-v4.1-flash', reasoningEffort: 'max'},
        source,
    });
    assert.deepEqual(decision.projection, {
        version: 2, revision: 7, protocol: 'openai', model: 'deepseek-v4.1-flash',
        effort: 'supported', levels: ['low', 'high', 'max'], off: 'thinking.disabled',
    });
    assert.equal(decision.request.reasoningEffort, 'max');
    assert.equal(decision.request.thinking, true);
    assert.equal(decision.request.catalogOffRequested, false);
    assert.equal(decision.menu.value, 'max');
    assert.equal(decision.menu.label, '最大');
});

test('normalizeModelEntry / normalizeThinkingIntent：只保留显式意图，旧关字段由决策层解释', () => {
    assert.equal(normalizeThinkingIntent('off'), 'off');
    assert.equal(normalizeThinkingIntent('on'), 'on');
    assert.equal(normalizeThinkingIntent('auto'), 'auto');
    assert.equal(normalizeThinkingIntent('bogus'), '');
    assert.equal(normalizeModelEntry({model: 'm'}, undefined).thinkingIntent, '');
    assert.equal(normalizeModelEntry({model: 'm', thinkingIntent: 'auto'}, undefined).thinkingIntent, 'auto');
    assert.equal(normalizeModelEntry({model: 'm', thinkingIntent: 'off'}, undefined).thinkingIntent, 'off');
    // 不从 reasoningEffort='none' 派生落盘意图：否则后续只改 reasoningEffort 的选择会被旧意图盖住
    assert.equal(normalizeModelEntry({model: 'm', reasoningEffort: 'none'}, undefined).thinkingIntent, '', '旧关字段不落成显式意图');
    assert.equal(normalizeModelEntry({model: 'm', reasoningEffort: 'high'}, undefined).thinkingIntent, '');
});

test('catalogPlatform：账号归一化 / 克隆保留，只做 trim 不按 vendor / URL 猜平台', () => {
    const profile = normalizeProfile({
        id: 'p1', provider: 'openai', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        catalogPlatform: ' dashscope ', models: [{id: 'm1', model: 'qwen3.7-plus'}],
    }, 0);
    assert.equal(profile.catalogPlatform, 'dashscope');
    const guessed = normalizeProfile({id: 'p2', provider: 'qwen', baseURL: 'https://dashscope.aliyuncs.com/v1', models: [{id: 'm', model: 'x'}]}, 1);
    assert.equal(guessed.catalogPlatform, '', '不得按 vendor / 显示名 / URL 猜平台');
    const cloned = cloneProfileForGroup(profile, 'g1');
    assert.equal(cloned.catalogPlatform, 'dashscope', '克隆保留 catalogPlatform');
    assert.equal(normalizeProfile({id: 'p3', models: []}, 2).catalogPlatform, '');
});

test('catalogHitForRequest / configForProfileRequest：v2 查表带协议与平台，v1 回退保留', () => {
    const queries: any[] = [];
    const source = catalogHitForRequest(
        {provider: 'responses', catalogPlatform: 'dashscope'},
        {model: ' deepseek-v4.1-flash '},
        {
            v2Enabled: () => true,
            resolveV2: (query) => {
                queries.push(query);
                return {revision: 11, control: {effort: ['low', 'high'], off: 'effort.none'}};
            },
        },
    );
    assert.deepEqual(queries, [{modelId: 'deepseek-v4.1-flash', platform: 'dashscope', protocol: 'responses'}]);
    assert.deepEqual(source, {version: 2, revision: 11, protocol: 'responses', control: {effort: ['low', 'high'], off: 'effort.none'}});

    const v1 = catalogHitForRequest({provider: 'openai'}, {model: 'm1'}, {v2Enabled: () => false, matchV1: () => ({vendor: 'glm'})}) as any;
    assert.equal(v1?.vendor, 'glm');
    assert.equal(catalogHitForRequest(null, {model: 'm1'}, {v2Enabled: () => true, resolveV2: () => null}), null);

    const built = configForProfileRequest({
        profile: {id: 'p1', provider: 'openai', baseURL: 'https://x/v1', apiKey: 'k'},
        entry: null,
        fallbackEntry: {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'low'},
        idleTimeoutSec: 120,
        catalog: {v2Enabled: () => true, resolveV2: () => ({revision: 5, control: {effort: ['low', 'high'], off: 'forbidden'}})},
    });
    assert.equal(built.model, 'deepseek-v4.1-flash');
    assert.equal(built.reasoningEffort, 'low');
    assert.equal(built.idleTimeoutSec, 120);
    assert.deepEqual(built.catalogControl, {
        version: 2, revision: 5, protocol: 'openai', model: 'deepseek-v4.1-flash',
        effort: 'supported', levels: ['low', 'high'], off: 'forbidden',
    });
    const noProfile = configForProfileRequest({profile: null, entry: null, catalog: {v2Enabled: () => true}});
    assert.equal(noProfile.catalogControl, undefined);
});

test('catalogV2SourceFromResolution / catalogProjectionConsistentWithConfig：漂移拒绝', () => {
    const source = catalogV2SourceFromResolution({revision: 4, control: {effort: ['low']}}, 'RESPONSES');
    assert.deepEqual(source, {version: 2, revision: 4, protocol: 'responses', control: {effort: ['low']}});
    assert.equal(catalogV2SourceFromResolution(null, 'openai'), null);

    const cfg = configForModel(v2Account('responses'), {model: 'm1', outputWindow: 4096}, undefined,
        v2Source('responses', {effort: ['low', 'high'], off: 'effort.none'}));
    assert.equal(catalogProjectionConsistentWithConfig(cfg), true);
    assert.equal(catalogProjectionConsistentWithConfig({provider: 'openai', model: 'm1'}), true, 'v1 无投影视为一致');
    assert.equal(catalogProjectionConsistentWithConfig({...cfg, provider: 'openai'}), false, '协议漂移');
    assert.equal(catalogProjectionConsistentWithConfig({...cfg, model: 'other'}), false, '模型漂移');
    assert.equal(catalogProjectionConsistentWithConfig({...cfg, catalogControl: {...cfg.catalogControl, version: 1}}), false);
    assert.equal(catalogProjectionConsistentWithConfig(null), false);
});

test('withoutCatalogOffRequested：消费方清思考参数时清掉显式关闭意图，不改原配置', () => {
    const cfg = configForModel(v2Account(), {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined,
        v2Source('openai', {effort: ['low', 'high'], off: 'thinking.disabled'}));
    assert.equal(cfg.catalogOffRequested, true);
    const cleared = withoutCatalogOffRequested(cfg);
    assert.equal(cleared.catalogOffRequested, false);
    assert.equal(cfg.catalogOffRequested, true, '原配置不被原地修改');
    assert.equal(cleared.catalogControl?.off, 'thinking.disabled', '能力投影仍随请求保留');
    const plain = {model: 'm'};
    assert.equal(withoutCatalogOffRequested(plain), plain, '没有关闭意图时原样返回（不白拷贝）');
});

test('auxiliaryForcedOffRequest：v1 保持旧字段，v2 按投影可关 / 最低档 / 不发三态', () => {
    // v1（无 catalogControl）：标题传 'none'、分类器传 ''，行为与改前一致
    assert.deepEqual(auxiliaryForcedOffRequest({model: 'x'}, 'none'), {thinking: false, reasoningEffort: 'none'});
    assert.deepEqual(auxiliaryForcedOffRequest(null, ''), {thinking: false, reasoningEffort: ''});

    // v2 可关（协议有编码）：只置 catalogOffRequested，不发非法 reasoning_effort
    const closable = auxiliaryForcedOffRequest({
        provider: 'openai',
        catalogControl: {version: 2, revision: 3, protocol: 'openai', model: 'm', effort: 'supported', levels: ['low', 'high'], off: 'thinking.disabled'},
    }, 'none');
    assert.deepEqual(closable, {thinking: false, reasoningEffort: '', catalogOffRequested: true});
    const responsesClosable = auxiliaryForcedOffRequest({
        provider: 'responses',
        catalogControl: {version: 2, revision: 3, protocol: 'responses', model: 'm', effort: 'supported', levels: ['low', 'high'], off: 'effort.none'},
    }, 'none');
    assert.deepEqual(responsesClosable, {thinking: false, reasoningEffort: '', catalogOffRequested: true});
    const anthropicClosable = auxiliaryForcedOffRequest({
        provider: 'anthropic',
        catalogControl: {version: 2, revision: 3, protocol: 'anthropic', model: 'm', effort: 'unknown', off: 'thinking.disabled', thinking: true},
    }, 'none');
    assert.deepEqual(anthropicClosable, {thinking: false, reasoningEffort: '', catalogOffRequested: true});

    // v2 不可关但 levels 已知：取最低档（不是 none）
    const lowest = auxiliaryForcedOffRequest({
        provider: 'openai',
        catalogControl: {version: 2, revision: 3, protocol: 'openai', model: 'm', effort: 'supported', levels: ['low', 'high', 'max'], off: 'forbidden'},
    }, 'none');
    assert.deepEqual(lowest, {thinking: true, reasoningEffort: 'low', catalogOffRequested: false});

    // v2 unknown / 无 levels：不发思考字段
    const unknown = auxiliaryForcedOffRequest({
        provider: 'openai',
        catalogControl: {version: 2, revision: 3, protocol: 'openai', model: 'm', effort: 'unknown'},
    }, 'none');
    assert.deepEqual(unknown, {thinking: false, reasoningEffort: '', catalogOffRequested: false});
    const forbiddenNoLevels = auxiliaryForcedOffRequest({
        provider: 'openai',
        catalogControl: {version: 2, revision: 3, protocol: 'openai', model: 'm', effort: 'supported', off: 'forbidden'},
    }, 'none');
    assert.deepEqual(forbiddenNoLevels, {thinking: false, reasoningEffort: '', catalogOffRequested: false});
    // effort=false 且可关：仍走显式关闭（开关模型）
    const switchOnly = auxiliaryForcedOffRequest({
        provider: 'openai',
        catalogControl: {version: 2, revision: 3, protocol: 'openai', model: 'qwen3.7-plus', effort: 'unsupported', off: 'enable_thinking.false'},
    }, 'none');
    assert.deepEqual(switchOnly, {thinking: false, reasoningEffort: '', catalogOffRequested: true});
});

test('v2 开关模型（effort=false + enable_thinking.false）：chip 标签与档位写回的请求语义一致', () => {
    const profile = {provider: 'openai', catalogPlatform: ''};
    const control = {effort: false, off: 'enable_thinking.false'};
    const lookup = () => catalogHitForRequest(profile, {model: 'qwen3.7-plus'}, {
        v2Enabled: () => true,
        resolveV2: () => ({revision: 7, control}),
    });
    const entryModel = 'qwen3.7-plus';

    // 未设置 = 自动；菜单只有 自动 / 关（只开关模型）
    const infoAuto = reasoningLevelInfo(profile, {model: entryModel, reasoningEffort: ''}, lookup());
    assert.equal(infoAuto.value, 'auto');
    assert.equal(infoAuto.label, '自动');
    assert.deepEqual(infoAuto.options, [['auto', '自动'], ['none', '关']]);
    const cfgAuto = configForModel(profile, {model: entryModel, outputWindow: 4096, reasoningEffort: ''}, undefined, lookup());
    assert.equal(cfgAuto.catalogOffRequested, false);
    assert.equal(cfgAuto.reasoningEffort, '');

    // 写回（ai-model-actions 非 toggle 分支）写 reasoningEffort='none' → chip 显示关，请求走投影关闭编码
    const offEntry = {model: entryModel, outputWindow: 4096, reasoningEffort: 'none'};
    const infoOff = reasoningLevelInfo(profile, offEntry, lookup());
    assert.equal(infoOff.value, 'none');
    assert.equal(infoOff.label, '关');
    const cfgOff = configForModel(profile, offEntry, undefined, lookup());
    assert.equal(cfgOff.catalogOffRequested, true);
    assert.equal(cfgOff.catalogControl?.off, 'enable_thinking.false');
    assert.equal(cfgOff.reasoningEffort, '', '关闭走编码，不把 none 混进 reasoningEffort');

    // 自动（写回 'auto'）不注入任何思考参数
    const autoEntry = {model: entryModel, outputWindow: 4096, reasoningEffort: 'auto'};
    const cfgAutoEntry = configForModel(profile, autoEntry, undefined, lookup());
    assert.equal(cfgAutoEntry.catalogOffRequested, false);
    assert.equal(cfgAutoEntry.reasoningEffort, '');

    // 档位模型：关写 none → catalogOffRequested；档位写值 → reasoningEffort 原样；旧档位不可用 → 自动
    const levelControl = {effort: ['low', 'high'], off: 'thinking.disabled'};
    const levelLookup = () => catalogHitForRequest(profile, {model: 'deepseek-v4.1-flash'}, {
        v2Enabled: () => true,
        resolveV2: () => ({revision: 8, control: levelControl}),
    });
    const levelEntry = {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'high'};
    assert.equal(reasoningLevelInfo(profile, levelEntry, levelLookup()).label, '高');
    const cfgHigh = configForModel(profile, levelEntry, undefined, levelLookup());
    assert.equal(cfgHigh.reasoningEffort, 'high');
    assert.equal(cfgHigh.catalogOffRequested, false);
    const offLevel = {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'};
    assert.equal(reasoningLevelInfo(profile, offLevel, levelLookup()).label, '关');
    const cfgOffLevel = configForModel(profile, offLevel, undefined, levelLookup());
    assert.equal(cfgOffLevel.catalogOffRequested, true);
    assert.equal(cfgOffLevel.catalogControl?.off, 'thinking.disabled');
    const staleEntry = {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'max'};
    assert.equal(reasoningLevelInfo(profile, staleEntry, levelLookup()).label, '当前不可用，本次自动');
    const cfgStale = configForModel(profile, staleEntry, undefined, levelLookup());
    assert.equal(cfgStale.reasoningEffort, '');
    assert.equal(cfgStale.catalogOffRequested, false);
});

test('configForModel v2：旧独立开关（thinking:false）在只有开关的模型上按旧语义映射为关', () => {
    const profile = {provider: 'openai', catalogPlatform: ''};
    const source = v2Source('openai', {effort: false, off: 'enable_thinking.false'});
    const legacy = configForModel(profile, {model: 'qwen3.7-plus', outputWindow: 4096, thinking: false}, undefined, source);
    assert.equal(legacy.catalogOffRequested, true, '旧开关关 = 关');
    assert.equal(legacy.thinking, false);
    assert.equal(legacy.catalogControl?.off, 'enable_thinking.false');
    assert.equal(configForModel(profile, {model: 'qwen3.7-plus', outputWindow: 4096, thinking: true}, undefined, source).catalogOffRequested, false, '旧开关开不注入关闭');
    assert.equal(configForModel(profile, {model: 'qwen3.7-plus', outputWindow: 4096}, undefined, source).catalogOffRequested, false, '字段缺失视为自动');
    assert.equal(configForModel(profile, {model: 'qwen3.7-plus', outputWindow: 4096, thinking: false, thinkingIntent: 'auto'}, undefined, source).catalogOffRequested, false, '新意图 auto 优先');
    const levelSource = v2Source('openai', {effort: ['low', 'high'], off: 'thinking.disabled'});
    assert.equal(configForModel(profile, {model: 'm', outputWindow: 4096, thinking: false}, undefined, levelSource).catalogOffRequested, false, '有档位声明的模型不读旧独立开关');
    assert.equal(reasoningLevelInfo(profile, {model: 'qwen3.7-plus', thinking: false, reasoningEffort: ''}, source).value, 'none', '菜单同步显示关');
});

test('configForModel v2：normalizeModelEntry 归一化后的真实形态——纯开关模型默认关，有档位模型默认自动', () => {
    const profile = {provider: 'openai', catalogPlatform: ''};
    // 纯开关模型：归一化把缺省 thinking 落成布尔 false → 旧独立开关语义 = 关
    const switchEntry = normalizeModelEntry({model: 'qwen3.7-plus', outputWindow: 4096}, undefined);
    assert.equal(switchEntry.thinking, false);
    const switchCfg = configForModel(profile, switchEntry, undefined, v2Source('openai', {effort: false, off: 'enable_thinking.false'}));
    assert.equal(switchCfg.catalogOffRequested, true, '纯开关模型归一化默认关');
    assert.equal(switchCfg.catalogControl?.off, 'enable_thinking.false');
    // 新选择「自动」（写回 auto 哨兵）后归一化不丢值，且优先于旧开关字段
    const autoEntry = normalizeModelEntry({model: 'qwen3.7-plus', outputWindow: 4096, reasoningEffort: 'auto'}, undefined);
    assert.equal(autoEntry.reasoningEffort, 'auto');
    assert.equal(configForModel(profile, autoEntry, undefined, v2Source('openai', {effort: false, off: 'enable_thinking.false'})).catalogOffRequested, false);
    // 有档位声明的模型：归一化后 thinking 同样 false，但不读旧开关字段 → 自动
    const levelEntry = normalizeModelEntry({model: 'deepseek-v4.1-flash', outputWindow: 4096}, undefined);
    assert.equal(levelEntry.thinking, false);
    const levelCfg = configForModel(profile, levelEntry, undefined, v2Source('openai', {effort: ['low', 'high'], off: 'thinking.disabled'}));
    assert.equal(levelCfg.catalogOffRequested, false, '有档位声明默认自动');
    assert.equal(levelCfg.reasoningEffort, '');
});

test('接线护栏：ai-panel 的 catalogMatch（chip/留痕/写回）与 configForProfile 共用同一个 v2 感知目录源', () => {
    const panel = readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8');
    assert.match(panel, /const catalogLookupSource = \{[\s\S]*?v2Enabled: \(\) => modelCatalog\.v2Enabled\(\)[\s\S]*?resolveV2:[\s\S]*?modelCatalog\.resolve\(query\)[\s\S]*?matchV1: \(modelId: string\) => modelCatalog\.match\(modelId\)[\s\S]*?\};/,
        '目录查询源必须同一份（v2Enabled + resolve + v1 match）');
    assert.match(panel, /configForProfileRequest\(\{[\s\S]*?catalog: catalogLookupSource[\s\S]*?\}\)/, 'configForProfile 用共享目录源');
    assert.match(panel, /catalogMatch: \(modelId: string, profile\?: any, entry\?: any\) => catalogHitForRequest\(\s*profile \|\| null,\s*entry \|\| \{model: modelId\},\s*catalogLookupSource,?\s*\)/,
        'composer chip / 留痕 / 档位写回必须传三参并走 v2 感知查询');
    assert.doesNotMatch(panel, /catalogMatch:\s*\(modelId: string\) => modelCatalog\.match\(modelId\)/, '不得只传 modelId 退回 v1');
    assert.doesNotMatch(panel, /withoutCatalogOffRequested/, '自动标题改由辅助任务思考覆盖函数决定意图位，不再包清空');
});
