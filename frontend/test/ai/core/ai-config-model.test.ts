import test from 'node:test';
import {readImpls} from '../../_helpers/src-read.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.ts';
import {
    applyOutputWindowLimit,
    clampNumber,
    configForModel,
    CTX_LIMIT_TIERS,
    ctxLimitTiersFor,
    defaultModalities,
    effectiveContextWindow,
    findModelEntry,
    formatTokenAmount,
    migrateAccountModels,
    modelEntryOf,
    modelRefLabel,
    modelVideoInputEnabled,
    newOpencodeSessionId,
    normalizeCtxLimit,
    normalizeModalities,
    normalizeModelEntry,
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
    withOpencodeSessionHeader,
} from '../../../src/ai/core/ai-config-model.ts';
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

test('设置页模型选择接线：chip 点击同步生效清单记住值，兜底用严格查找', () => {
    const src = readFileSync(new URL('../../../src/ai/settings/ai-model-settings.ts', import.meta.url), 'utf8');
    // 编辑器条目 strip 的 chip（分组弹窗的条目 chip 在更前面，只切选中不写记住值，别误配）
    const chipBlock = /chip\.addEventListener\('click', \(\) => \{\s*\n\s*if \(modelEditorState\)[\s\S]*?\}\);/.exec(src);
    assert.ok(chipBlock, '条目 chip 点击处理应存在');
    // 模型归分组：记住值经 rememberEffectiveModelId 写（组内写分组 lastModelId，散账号写自己的）
    assert.match(chipBlock[0], /rememberEffectiveModelId\(getConfig\(\), profile, entry\.id\)/, '选条目必须同时写生效清单记住值');
    assert.match(chipBlock[0], /activeModelId = entry\.id/, '选条目必须写窗口选择');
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
    assert.equal(onCfg.thinking, true, '开关开启 → 不再注入关闭字段');
    assert.equal(onCfg.thinkingOff, undefined);
    const qwenCfg = configForModel(account, {model: 'qwen3.7-plus', outputWindow: 4096}, undefined, {vendor: 'qwen', reasoningEffort: false, thinkingToggle: true});
    assert.deepEqual(qwenCfg.thinkingOff, {enable_thinking: false});
    const forcedCfg = configForModel(account, {model: 'glm-5.3', outputWindow: 4096, reasoningEffort: 'high'}, undefined, {vendor: 'glm', reasoningEffort: true, thinkingToggle: false, reasoningLevels: ['low', 'high', 'max']});
    assert.equal(forcedCfg.thinking, true, '强制开启思考的模型不注入关闭参数');
    assert.equal(forcedCfg.thinkingOff, undefined);
    const effortCfg = configForModel(account, {model: 'qwen3.8-flash', outputWindow: 4096, reasoningEffort: 'xhigh'}, undefined, {vendor: 'qwen', reasoningEffort: true, thinkingToggle: true, reasoningLevels: ['none', 'low', 'medium', 'xhigh']});
    assert.equal(effortCfg.reasoningEffort, 'xhigh');
    assert.equal(effortCfg.thinking, true, '选了推理档位就不再同时注入厂商关闭字段');
    assert.equal(effortCfg.thinkingOff, undefined);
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
    assert.equal(lowCfg.thinking, true, '选了强度档位就不再注入关闭字段');
    assert.equal(lowCfg.thinkingOff, undefined);
    const autoCfg = configForModel(openai, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: ''}, undefined, hit);
    assert.equal(autoCfg.reasoningEffort, '');
    assert.equal(autoCfg.thinking, true, '自动 = 不发送思考参数，不额外关闭');
    assert.equal(autoCfg.thinkingOff, undefined);
    const responsesCfg = configForModel({provider: 'responses', baseURL: '', apiKey: ''}, {model: 'deepseek-v4.1-flash', outputWindow: 4096, reasoningEffort: 'none'}, undefined, hit);
    assert.equal(responsesCfg.reasoningEffort, 'none');
    assert.equal(responsesCfg.thinking, false);
    assert.equal(responsesCfg.thinkingOff, undefined, 'Responses 的关闭由 reasoning.effort=none 表达');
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
