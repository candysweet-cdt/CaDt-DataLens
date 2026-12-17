// reasoning-levels.test.ts：core/reasoning/levels.ts 的纯逻辑测试（档位枚举 + 模型族映射）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AUTO_REASONING_EFFORT,
    DEFAULT_REASONING_LEVELS,
    OPENAI_REASONING_LEVELS,
    REASONING_CUSTOM_MAX_LEVELS,
    REASONING_FAMILY_MAP,
    REASONING_LEVEL_ORDER,
    REASONING_LEVEL_TABLE,
    REASONING_MODES,
    bareModelId,
    isExplicitAutoReasoning,
    isOpenAIReasoningLevel,
    isReasoningLevel,
    normalizeReasoningEffortForMode,
    normalizeReasoningMode,
    openaiReasoningLabel,
    openaiReasoningTone,
    parseReasoningCustom,
    reasoningEffortWireFor,
    reasoningFamilyOf,
    reasoningLevelLabel,
    reasoningLevelsForModel,
    reasoningLevelTone,
    resolveReasoningLevel,
} from '../../src/core/reasoning/levels.ts';

test('档位枚举表：顺序与标签 / 配色 / 下发值', () => {
    assert.deepEqual(REASONING_LEVEL_ORDER, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(reasoningLevelLabel('none'), '关');
    assert.equal(reasoningLevelLabel('minimal'), '极低');
    assert.equal(reasoningLevelLabel('low'), '低');
    assert.equal(reasoningLevelLabel('medium'), '中');
    assert.equal(reasoningLevelLabel('high'), '高');
    assert.equal(reasoningLevelLabel('xhigh'), '极高');
    assert.equal(reasoningLevelLabel('max'), '最大');
    assert.equal(reasoningLevelTone('xhigh'), 'max');
    assert.equal(reasoningLevelTone('max'), 'max');
    assert.equal(reasoningLevelTone('none'), 'auto');
    assert.equal(reasoningLevelTone('bogus'), 'auto');
    assert.equal(REASONING_LEVEL_TABLE.xhigh.wire, 'xhigh');
    assert.equal(REASONING_LEVEL_TABLE.max.wire, 'max');
    assert.equal(REASONING_LEVEL_TABLE.none.wire, 'none');
    assert.equal(isReasoningLevel('xhigh'), true);
    assert.equal(isReasoningLevel('max'), true);
    assert.equal(isReasoningLevel('none'), true);
    assert.equal(isReasoningLevel('auto'), false);
    assert.equal(isReasoningLevel(''), false);
    assert.equal(isReasoningLevel(null), false);
    assert.equal(isReasoningLevel('toString'), false, '原型属性不算档位');
});

test('配置表档位：命中就按表的档位，未命中回落模型族默认', () => {
    // deepseek-v4-pro 的配置表档位是 high / max（不含 low/medium）
    assert.deepEqual(reasoningLevelsForModel('deepseek-v4-pro', ['high', 'max']), ['high', 'max']);
    assert.deepEqual(reasoningLevelsForModel('deepseek-v4-pro', ['max', 'high', 'bogus', 'high']), ['high', 'max'], '去重 / 丢非法 / 按低到高排序');
    assert.deepEqual(reasoningLevelsForModel('deepseek-v4-pro', []), DEFAULT_REASONING_LEVELS, '空表回落模型族默认');
    assert.deepEqual(reasoningLevelsForModel('gpt-6.3-astra', null), ['low', 'medium', 'high', 'xhigh'], '无表按模型族');
    assert.deepEqual(reasoningLevelsForModel('mystery-model', ['none', 'low', 'xhigh']), ['none', 'low', 'xhigh'], 'none 排最前');
    // 解析：表里有的档位直接可用；表里没有的向下降级；none 不参与降级
    assert.equal(resolveReasoningLevel('max', 'deepseek-v4-pro', ['high', 'max']), 'max');
    assert.equal(resolveReasoningLevel('xhigh', 'deepseek-v4-pro', ['high', 'max']), 'high', '不支持的档位向下取最近一档');
    assert.equal(resolveReasoningLevel('low', 'deepseek-v4-pro', ['high', 'max']), '', '没有更低档位 → 空串（自动）');
    assert.equal(resolveReasoningLevel('low', 'mystery-model', ['none', 'high']), '', '不把「关」当作降级目标');
    assert.equal(reasoningEffortWireFor('max', 'deepseek-v4-pro', ['high', 'max']), 'max');
    assert.equal(reasoningEffortWireFor('none', 'mystery-model', ['none', 'high']), 'none');
});

test('bareModelId：小写、去 vendor/ 前缀与路由后缀', () => {
    assert.equal(bareModelId(' GPT-6.3-Astra '), 'gpt-6.3-astra');
    assert.equal(bareModelId('openai/gpt-6.3-astra'), 'gpt-6.3-astra');
    assert.equal(bareModelId('openai/gpt-5.2:free'), 'gpt-5.2');
    assert.equal(bareModelId(null), '');
    assert.equal(bareModelId(''), '');
});

test('模型族映射：GPT 新系带「极高」，其余与未知默认低中高', () => {
    for (const model of ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.2', 'gpt-5.2-codex', 'gpt-5.6-sol', 'gpt-5.1-codex-max', 'openai/gpt-6.1-sol']) {
        assert.deepEqual(reasoningLevelsForModel(model), ['low', 'medium', 'high', 'xhigh'], model);
    }
    for (const model of ['gpt-5.1', 'gpt-5', 'gpt-5.1-codex', 'deepseek-v4-pro', 'claude-sonnet-5-5', '', null]) {
        assert.deepEqual(reasoningLevelsForModel(model), DEFAULT_REASONING_LEVELS, String(model));
    }
    assert.equal(reasoningFamilyOf('deepseek-v4-pro'), null);
    assert.equal(reasoningFamilyOf('gpt-6.3-astra'), REASONING_FAMILY_MAP[0]);
});

test('resolveReasoningLevel：非法回空串，模型不支持的档位向下取最近一档', () => {
    assert.equal(resolveReasoningLevel('xhigh', 'gpt-6.3-astra'), 'xhigh');
    assert.equal(resolveReasoningLevel('xhigh', 'deepseek-v4-pro'), 'high', '非 GPT 模型选极高 → 高');
    assert.equal(resolveReasoningLevel('low', 'deepseek-v4-pro'), 'low');
    assert.equal(resolveReasoningLevel('ultra', 'gpt-6.3-astra'), '');
    assert.equal(resolveReasoningLevel('', 'gpt-6.3-astra'), '');
    assert.equal(resolveReasoningLevel(null, 'gpt-6.3-astra'), '');
});

test('reasoningEffortWireFor：按模型族映射下发值，空串 = 不发字段', () => {
    assert.equal(reasoningEffortWireFor('xhigh', 'gpt-6.3-astra'), 'xhigh');
    assert.equal(reasoningEffortWireFor('high', 'gpt-6.3-astra'), 'high');
    assert.equal(reasoningEffortWireFor('xhigh', 'deepseek-v4-pro'), 'high');
    assert.equal(reasoningEffortWireFor('medium', 'deepseek-v4-pro'), 'medium');
    assert.equal(reasoningEffortWireFor('', 'gpt-6.3-astra'), '');
    assert.equal(reasoningEffortWireFor('ultra', 'gpt-6.3-astra'), '');
});

test('推理模式：枚举归一 + OpenAI 原生档位', () => {
    assert.deepEqual(REASONING_MODES.map((item) => item.id), ['default', 'openai', 'custom']);
    assert.equal(normalizeReasoningMode('openai'), 'openai');
    assert.equal(normalizeReasoningMode('custom'), 'custom');
    assert.equal(normalizeReasoningMode(''), 'default');
    assert.equal(normalizeReasoningMode('bogus'), 'default');
    assert.equal(normalizeReasoningMode(null), 'default');
    assert.deepEqual(OPENAI_REASONING_LEVELS, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(isOpenAIReasoningLevel('minimal'), true);
    assert.equal(isOpenAIReasoningLevel('none'), true);
    assert.equal(isOpenAIReasoningLevel('max'), true);
    assert.equal(isOpenAIReasoningLevel('ultra'), false);
    assert.equal(openaiReasoningLabel('minimal'), '极低');
    assert.equal(openaiReasoningLabel('xhigh'), '极高');
    assert.equal(openaiReasoningLabel('max'), '最大');
    assert.equal(openaiReasoningTone('none'), 'auto');
    assert.equal(openaiReasoningTone('minimal'), 'low');
    assert.equal(openaiReasoningTone('medium'), 'mid');
    assert.equal(openaiReasoningTone('xhigh'), 'max');
    assert.equal(openaiReasoningTone('max'), 'max');
    assert.equal(openaiReasoningTone('bogus'), 'auto');
});

test('parseReasoningCustom：合法 JSON 解析出档位 / 标签 / body', () => {
    const parsed = parseReasoningCustom(JSON.stringify({
        levels: [
            {id: 'low', label: '低', body: {reasoning_effort: 'low'}},
            {id: 'deep', body: {reasoning: {effort: 'high'}}},
        ],
    }));
    assert.equal(parsed.error, '');
    assert.deepEqual(parsed.levels, [
        {id: 'low', label: '低', body: {reasoning_effort: 'low'}},
        {id: 'deep', label: 'deep', body: {reasoning: {effort: 'high'}}},
    ]);
    const noBody = parseReasoningCustom('{"levels":[{"id":"off","label":"不设"}]}');
    assert.equal(noBody.error, '');
    assert.equal(noBody.levels[0].body, null);
});

test('parseReasoningCustom：空 / 坏 JSON / 缺 levels / 非法 id / 重复 / 保留字段都报中文错', () => {
    assert.match(parseReasoningCustom('').error, /请填写/);
    assert.match(parseReasoningCustom('{').error, /对象/);
    assert.match(parseReasoningCustom('[]').error, /对象/);
    assert.match(parseReasoningCustom('{}').error, /levels/);
    assert.match(parseReasoningCustom('{"levels":[]}').error, /至少/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"auto"}]}').error, /auto/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"bad id"}]}').error, /id/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"a"},{"id":"a"}]}').error, /重复/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"a","body":{"model":"x"}}]}').error, /不能覆盖/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"a","body":{"stream":true}}]}').error, /不能覆盖/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"a","body":[]}]}').error, /body/);
    const tooMany = {levels: Array.from({length: REASONING_CUSTOM_MAX_LEVELS + 1}, (_, i) => ({id: 'l' + i}))};
    assert.match(parseReasoningCustom(JSON.stringify(tooMany)).error, /最多/);
    assert.match(parseReasoningCustom('{"levels":[{"id":"a","label":"' + 'x'.repeat(9000) + '"}]}').error, /8 KB/);
});

test('normalizeReasoningEffortForMode：按模式校验档位，auto 哨兵保留，其余归空串', () => {
    assert.equal(normalizeReasoningEffortForMode('default', 'xhigh'), 'xhigh');
    assert.equal(normalizeReasoningEffortForMode('default', 'minimal'), 'minimal');
    assert.equal(normalizeReasoningEffortForMode('default', 'bogus'), '');
    assert.equal(normalizeReasoningEffortForMode('default', AUTO_REASONING_EFFORT), AUTO_REASONING_EFFORT);
    assert.equal(isExplicitAutoReasoning('auto'), true);
    assert.equal(isExplicitAutoReasoning(''), false);
    assert.equal(normalizeReasoningEffortForMode('openai', 'minimal'), 'minimal');
    assert.equal(normalizeReasoningEffortForMode('openai', 'ultra'), '');
    const custom = '{"levels":[{"id":"low"},{"id":"deep"}]}';
    assert.equal(normalizeReasoningEffortForMode('custom', 'deep', custom), 'deep');
    assert.equal(normalizeReasoningEffortForMode('custom', 'high', custom), '');
    assert.equal(normalizeReasoningEffortForMode('custom', 'low', '{bad'), '');
    assert.equal(normalizeReasoningEffortForMode('custom', 'auto', custom), 'auto');
    assert.equal(normalizeReasoningEffortForMode('bogus', 'high'), 'high', '未知模式回退 default');
});

