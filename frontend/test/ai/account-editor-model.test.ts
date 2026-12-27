// account-editor-model.test.ts —— 模型账号编辑器共用纯函数口径测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    canUseEffortSegment, editorEffortOptions, formatTokenAmount, parseTokenAmount,
    editorWindowValue, exactTokenLabel, modelMetaLine, baseUrlPlaceholder, createDefaultEditorModel,
} from '../../src/core/ai-settings/account-editor-model.ts';

test('窗口 token 解析与格式化：K=1024、M=1048576，千分位提示', () => {
    assert.equal(parseTokenAmount('256K'), 262144);
    assert.equal(parseTokenAmount('1M'), 1048576);
    assert.equal(parseTokenAmount('1,048,576'), 1048576);
    assert.equal(parseTokenAmount('abc'), null);
    assert.equal(parseTokenAmount('0'), null);
    assert.equal(formatTokenAmount(262144), '256K');
    assert.equal(formatTokenAmount(1048576), '1M');
    assert.equal(formatTokenAmount(8000), '8K');
    assert.equal(formatTokenAmount(123456), '123.5K');
    assert.equal(editorWindowValue('99999999', 1, 2097152, 4096), 2097152);
    assert.equal(editorWindowValue('bad', 2048, 8388608, 65536), 65536);
    assert.equal(exactTokenLabel(262144), '262,144 tokens');
    assert.equal(exactTokenLabel(0), '—');
});

test('推理档位选项：default / openai / custom / anthropic 分协议产出', () => {
    const def = createDefaultEditorModel('m1');
    const basic = editorEffortOptions('openai', 'gpt-4o', def.reasoningMode, '');
    assert.equal(basic[0].value, '');
    assert.ok(basic.length <= 5 && canUseEffortSegment(basic), '低/中/高四档短标签可用分段器');
    const gptNew = editorEffortOptions('openai', 'gpt-5.2', 'default', '');
    assert.ok(gptNew.some(o => o.value === 'xhigh'), '新 GPT 家族带极高 xhigh 档');
    assert.ok(canUseEffortSegment(gptNew), '五档短标签仍可用分段器');
    const openaiMode = editorEffortOptions('openai', 'gpt-4o', 'openai', '');
    assert.ok(openaiMode.length > 5 && !canUseEffortSegment(openaiMode), 'openai 全量档位超 5 项回退下拉');
    assert.deepEqual(editorEffortOptions('anthropic', 'claude-sonnet-4', 'default', ''), [], 'Anthropic 不显示 reasoning_effort 分段器');
    const custom = editorEffortOptions('openai', 'm', 'custom', '{"levels":[{"id":"eco","label":"省"}]}');
    assert.equal(custom.length, 2);
    assert.ok(canUseEffortSegment(custom), '自定义两档短标签可用分段器');
    assert.ok(!canUseEffortSegment([{value: '', label: '非常长的自动标签'}]), '超长标签回退下拉');
    assert.equal(modelMetaLine({contextWindow: 262144, outputWindow: 65536, modalities: {text: true, image: true}}), '256K / 64K · 文本/图像');
    assert.equal(baseUrlPlaceholder('anthropic', false), 'https://api.anthropic.com');
});
