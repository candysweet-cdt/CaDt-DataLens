// ai-config-groups.test.ts —— 账号分组（docs/unfinished-plans/ai-api-key-rotation.md）的
// 配置模型测试：groupId 透传与孤儿回收、profileGroups 归一、cloneProfileForGroup 克隆、
// profileGroups 的三方合并、镜像无密钥且保留 groupId。
import test from 'node:test';
import assert from 'node:assert/strict';

import {normalizeAIConfig, normalizeProfile, cloneProfileForGroup}
    from '../../../src/ai/config/ai-config-normalize.ts';
import {mergeAIConfig} from '../../../src/ai/core/ai-config-merge.ts';
import {redactAIConfigMirror} from '../../../src/ai/core/ai-config-model.ts';

// 最小可用 profile 原料：归一化要求 models[] 至少一条（migrateAccountModels 会兜底生成）
const rawProfile = (overrides: any = {}) => ({
    id: 'p1',
    name: '账号一',
    provider: 'openai',
    baseURL: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'demo-model',
    ...overrides,
});

test('normalizeProfile 透传 groupId；非法值归空', () => {
    assert.equal(normalizeProfile(rawProfile({groupId: 'g1'}), 0).groupId, 'g1');
    assert.equal(normalizeProfile(rawProfile(), 0).groupId, '');
    // 数字同 id 字段口径转字符串（aiTextOf）
    assert.equal(normalizeProfile(rawProfile({groupId: 42}), 0).groupId, '42');
});

test('profileGroups 归一：坏条目丢弃、重复 id 去重、缺名兜底', () => {
    const config = normalizeAIConfig({
        profileGroups: [
            {id: 'g1', name: ' DeepSeek 池 '},
            {id: 'g1', name: '重复组'},
            {name: '没有 id'},
            null,
            {id: 'g2'},
        ],
    });
    assert.deepEqual(config.profileGroups, [
        {id: 'g1', name: 'DeepSeek 池', rotation: true, currentMemberId: '', models: [], lastModelId: ''},
        {id: 'g2', name: '账号分组', rotation: true, currentMemberId: '', models: [], lastModelId: ''},
    ]);
});

test('旧配置读盘零迁移：没有分组字段时 profileGroups 为空、profile groupId 为空', () => {
    const config = normalizeAIConfig({profiles: [rawProfile()]});
    assert.deepEqual(config.profileGroups, []);
    assert.equal(config.profiles[0].groupId, '');
});

test('孤儿成员回收：groupId 指向的组不存在时清空，成员退回普通账号', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({groupId: 'gone'}), rawProfile({id: 'p2', groupId: 'g1'})],
        profileGroups: [{id: 'g1', name: '存活组'}],
    });
    assert.equal(config.profiles[0].groupId, '', '组已被删的成员要退回普通账号');
    assert.equal(config.profiles[1].groupId, 'g1');
});

test('组没有成员是合法中间态：空组不删', () => {
    const config = normalizeAIConfig({profileGroups: [{id: 'g-empty', name: '刚建组'}]});
    assert.equal(config.profileGroups.length, 1);
});

test('cloneProfileForGroup：换 id、标 groupId、深拷贝不共享引用', () => {
    const template = normalizeProfile(rawProfile({models: [{id: 'm1', model: 'x', rpm: 3}]}), 0);
    const clone = cloneProfileForGroup(template, 'g1');
    assert.ok(clone);
    assert.notEqual(clone.id, template.id, '成员必须有自己的 id');
    assert.equal(clone.groupId, 'g1');
    assert.equal(clone.name, template.name);
    assert.equal(clone.apiKey, template.apiKey, '其余字段原样保留（key 由调用方随后覆盖）');
    // 深拷贝：改克隆不影响模板
    clone.models[0].rpm = 9;
    assert.equal(template.models[0].rpm, 3);
    // 两个克隆互不串 id
    assert.notEqual(cloneProfileForGroup(template, 'g1').id, clone.id);
});

test('cloneProfileForGroup：非法输入返回 null，groupId 归一成字符串', () => {
    assert.equal(cloneProfileForGroup(null, 'g1'), null);
    assert.equal(cloneProfileForGroup('nope', 'g1'), null);
    const clone = cloneProfileForGroup(rawProfile(), undefined as any);
    assert.equal(clone.groupId, '');
});

test('解散分组：删组注册项 + 清成员 groupId 后，配置仍是合法旧格式', () => {
    const before = normalizeAIConfig({
        profiles: [rawProfile(), rawProfile({id: 'p2', groupId: 'g1'})],
        profileGroups: [{id: 'g1', name: '组'}],
    });
    // 模拟解散动作：删组 + 清标记
    const dissolved = {
        ...before,
        profileGroups: before.profileGroups.filter((g: any) => g.id !== 'g1'),
        profiles: before.profiles.map((p: any) => ({...p, groupId: ''})),
    };
    const after = normalizeAIConfig(dissolved);
    assert.deepEqual(after.profileGroups, []);
    assert.deepEqual(after.profiles.map((p: any) => p.groupId), ['', '']);
    assert.equal(after.profiles.length, 2, '成员账号保留');
});

test('三方合并：A 窗口建组、B 窗口解散另一个组，互不吞', () => {
    const base = {profileGroups: [{id: 'g0', name: '旧组'}]};
    const mine = {profileGroups: [{id: 'g0', name: '旧组'}, {id: 'gA', name: 'A 建的组'}]};
    const theirs = {profileGroups: []};
    const {config, conflicts} = mergeAIConfig(base, mine, theirs) as any;
    // g0：只有本窗口没动、磁盘删了 → 删生效；gA：本窗口新增 → 保留
    assert.deepEqual(config.profileGroups, [{id: 'gA', name: 'A 建的组'}]);
    assert.deepEqual(conflicts, []);
});

test('三方合并：两窗口同时改同一个组名 → 本窗口优先并报冲突', () => {
    const base = {profileGroups: [{id: 'g1', name: '原名'}]};
    const mine = {profileGroups: [{id: 'g1', name: '我这边的名'}]};
    const theirs = {profileGroups: [{id: 'g1', name: '磁盘的名'}]};
    const {config, conflicts} = mergeAIConfig(base, mine, theirs) as any;
    assert.deepEqual(config.profileGroups, [{id: 'g1', name: '我这边的名'}]);
    assert.deepEqual(conflicts, ['profileGroups:g1']);
});

test('镜像脱敏：groupId 不是敏感字段可以保留，apiKey 必须清空', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({groupId: 'g1'})],
        profileGroups: [{id: 'g1', name: '组'}],
    });
    const mirror = redactAIConfigMirror(JSON.stringify(config));
    const parsed = JSON.parse(mirror);
    const profile = parsed.profiles.find((p: any) => p.id === 'p1');
    assert.equal(profile.apiKey, '', '镜像不存密钥');
    assert.equal(profile.groupId, 'g1', '组关系要在镜像里可见（UI 列表分组展示依赖它）');
    assert.ok(!mirror.includes('sk-test'));
});

// ===== 外部选中（组）与组内当前成员（子账号）：两层选中 =====

test('activeGroupId：组存在且窗口默认选组时，activeProfileId 跟随组内当前成员', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({id: 'p1', groupId: 'g1'}), rawProfile({id: 'p2', groupId: 'g1'})],
        profileGroups: [{id: 'g1', name: '组', currentMemberId: 'p2'}],
        activeGroupId: 'g1',
        activeProfileId: 'p1',
    });
    assert.equal(config.activeGroupId, 'g1');
    assert.equal(config.activeProfileId, 'p2', '外部选中组时实际账号取组内当前成员');
    assert.equal(config.profileGroups[0].currentMemberId, 'p2');
});

test('组内当前成员校正：失效 / 缺失回第一个成员，空组为空串', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({id: 'p1', groupId: 'g1'}), rawProfile({id: 'p2', groupId: 'g1'})],
        profileGroups: [{id: 'g1', name: '组', currentMemberId: 'gone'}, {id: 'g2', name: '空组', currentMemberId: 'x'}],
    });
    assert.equal(config.profileGroups[0].currentMemberId, 'p1', '失效成员回第一个');
    assert.equal(config.profileGroups[1].currentMemberId, '', '空组没有成员 → 空串');
});

test('activeGroupId：指向不存在的组 / 空组 → 清空', () => {
    const gone = normalizeAIConfig({
        profiles: [rawProfile()],
        profileGroups: [{id: 'g1', name: '组'}],
        activeGroupId: 'nope',
    });
    assert.equal(gone.activeGroupId, '');
    assert.equal(gone.activeProfileId, 'p1');

    const empty = normalizeAIConfig({
        profiles: [rawProfile()],
        profileGroups: [{id: 'g1', name: '空组'}],
        activeGroupId: 'g1',
    });
    assert.equal(empty.activeGroupId, '', '空组没有实际账号，外部组选中清空');
});

// ===== 模型归分组：成员清单提升为分组清单，成员侧清空 =====

test('模型归分组迁移：第一个成员的清单提升为分组清单，成员侧清空', () => {
    const config = normalizeAIConfig({
        profiles: [
            rawProfile({id: 'p1', groupId: 'g1', models: [{id: 'm1', model: 'x'}, {id: 'm2', model: 'y'}], lastModelId: 'm2'}),
            rawProfile({id: 'p2', groupId: 'g1', models: [{id: 'm9', model: 'z'}]}),
        ],
        profileGroups: [{id: 'g1', name: '组'}],
    });
    const group = config.profileGroups[0];
    assert.deepEqual(group.models.map((m: any) => m.id), ['m1', 'm2'], '取第一个成员的清单');
    assert.equal(group.lastModelId, 'm2', '取来源成员记住的条目');
    assert.deepEqual(config.profiles[0].models, [], '成员侧清单清空（分组为唯一真源）');
    assert.deepEqual(config.profiles[1].models, []);
    assert.equal(config.profiles[0].lastModelId, '');
});

test('模型归分组：分组已有清单时不被成员清单覆盖，成员侧仍清空', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({id: 'p1', groupId: 'g1', models: [{id: 'old', model: 'old'}]})],
        profileGroups: [{id: 'g1', name: '组', models: [{id: 'gm1', model: 'g'}], lastModelId: 'gm1'}],
    });
    assert.deepEqual(config.profileGroups[0].models.map((m: any) => m.id), ['gm1']);
    assert.deepEqual(config.profiles[0].models, []);
});

test('模型归分组：散账号清单不动', () => {
    const config = normalizeAIConfig({
        profiles: [rawProfile({id: 'p1', models: [{id: 'm1', model: 'x'}]})],
        profileGroups: [],
    });
    assert.equal(config.profiles[0].models.length, 1);
    assert.equal(config.profiles[0].lastModelId, 'm1');
});
