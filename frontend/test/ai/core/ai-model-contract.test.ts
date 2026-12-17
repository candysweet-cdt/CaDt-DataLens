// 模型账号的类型回归：与项目的 test/ 类型门一起编译，运行时再验证旧数据和分组行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAIConfig, normalizeProfile} from '../../../src/ai/config/ai-config-normalize.ts';
import {effectiveModelsOf, createAccountRotation} from '../../../src/ai/config/ai-account-groups.ts';
import {
    normalizeModelEntry,
    normalizeUsageConfig,
    subAgentModelChoicesFrom,
} from '../../../src/ai/core/ai-config-model.ts';
import {DEFAULT_IMAGE_LIMITS} from '../../../src/ai/tools/ai-image-policy.ts';
import type {AIAppProfile, AIProfileGroup} from '../../../src/ai/core/ai-contract-types.ts';
import type {AIModelSwitchNotesDeps} from '../../../src/ai/settings/ai-model-actions.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Config = ReturnType<typeof normalizeAIConfig>;
type Entry = ReturnType<typeof normalizeModelEntry>;
type Choice = ReturnType<typeof subAgentModelChoicesFrom>[number];
type SwitchNote = Parameters<AIModelSwitchNotesDeps['appendNote']>[1];

// 当类型退回 any / unknown 时，或下面的非法值可赋给目标时，编译直接失败。
export type AccountContractRegression = [
    Assert<Equal<Config['profiles'], AIAppProfile[]>>,
    Assert<Equal<Config['profileGroups'], AIProfileGroup[]>>,
    Assert<Equal<Config['profiles'][number]['temperature'], number>>,
    Assert<Equal<NonNullable<ReturnType<typeof normalizeProfile>>['id'], string>>,
    Assert<Equal<Entry['id'], string>>,
    Assert<Equal<Entry['outputWindow'], number>>,
    Assert<Equal<Entry['modalities']['video'], boolean>>,
    Assert<Equal<ReturnType<typeof normalizeUsageConfig>['extraFields'][string], string>>,
    Assert<Equal<typeof DEFAULT_IMAGE_LIMITS.maxImagePixels, number>>,
    Assert<Equal<Choice['ref'], string>>,
    Assert<Equal<SwitchNote['account'], string>>,
    Assert<'true' extends Config['notifySystem'] ? false : true>,
    Assert<'8' extends Config['toolParallelLiteRead'] ? false : true>,
    Assert<{from: string; to: string} extends SwitchNote ? false : true>,
    Assert<string extends Choice ? false : true>,
    Assert<{id: number; name: string} extends AIProfileGroup ? false : true>,
];

test('账号归一化：拒绝非对象；旧条目保留有效偏好并归一错误类型', () => {
    assert.equal(normalizeProfile(12, 0), null);
    const config = normalizeAIConfig({
        profiles: [null, {id: 'p', model: 'legacy', maxTokens: '4K'}],
        outputLanguage: 'wrong', askTimeoutAction: 15,
    });
    assert.equal(config.profiles.length, 1);
    assert.equal(config.profiles[0].models[0].model, 'legacy');
    assert.equal(config.profiles[0].models[0].outputWindow, 4096);
    assert.equal(config.outputLanguage, 'zh');
    assert.equal(config.askTimeoutAction, 'recommended');
    const entry = normalizeModelEntry({modalities: {image: 0, video: true}}, () => 'm');
    assert.deepEqual([entry.id, entry.modalities.image, entry.modalities.video], ['m', true, true]);
});

test('组内轮换不丢模型信息：存储的是引用串，发给模型选择器的是条目对象', () => {
    const config = normalizeAIConfig({
        profiles: [{id: 'a', groupId: 'g'}, {id: 'b', groupId: 'g'}],
        profileGroups: [{id: 'g', models: [{id: 'm', model: 'group-only'}]}],
        subAgentModelChoices: ['a|m', 'gone|m', 'a|m'],
    });
    assert.deepEqual(config.subAgentModelChoices, ['a|m']);
    const choices = subAgentModelChoicesFrom(config.subAgentModelChoices, config.profiles, config.profileGroups);
    assert.deepEqual(choices.map(({ref, model}) => [ref, model]), [['a|m', 'group-only']]);
    const rotation = createAccountRotation();
    const member = rotation.switchFrom(config, 'g', 'a');
    assert.equal(member?.id, 'b');
    assert.equal(effectiveModelsOf(config, member)[0].model, 'group-only');
});
