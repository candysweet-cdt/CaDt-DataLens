// ai-account-groups.test.ts —— 账号分组轮换运行时测试（docs/unfinished-plans/ai-api-key-rotation.md §3.2）。
// 覆盖：组成员表、会话跟随判定、sticky 粘住、401 失效换人、429 连击阈值、成功清零、全失效明确报 null。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    accountGroupById,
    accountGroupMembers,
    accountGroupRotates,
    sessionFollowingGroupId,
    createAccountRotation,
    groupCurrentMember,
    groupCurrentMemberId,
    setGroupCurrentMemberId,
    RATE_LIMIT_STRIKES,
} from '../../../src/ai/config/ai-account-groups.ts';

// 两成员组：A（key 正确）、B（key 故意填错），外加一个组外账号
const config = (): any => ({
    profiles: [
        {id: 'p-a', name: '账号A', groupId: 'g1', apiKey: 'ok', models: [{id: 'm1', model: 'x'}], lastModelId: 'm1'},
        {id: 'p-b', name: '账号B', groupId: 'g1', apiKey: 'bad', models: [{id: 'm1', model: 'x'}], lastModelId: 'm1'},
        {id: 'p-c', name: '组外账号', apiKey: 'solo', models: [{id: 'm1', model: 'x'}]},
    ],
    profileGroups: [{id: 'g1', name: '池'}],
});

test('accountGroupMembers：按 profiles 顺序取组成员，组外账号不混入', () => {
    const members = accountGroupMembers(config(), 'g1');
    assert.deepEqual(members.map((m: any) => m.id), ['p-a', 'p-b']);
    assert.deepEqual(accountGroupMembers(config(), ''), []);
    assert.deepEqual(accountGroupMembers(null, 'g1'), []);
});

test('accountGroupById / sessionFollowingGroupId：悬空组 id 按不跟随处理', () => {
    assert.equal(accountGroupById(config(), 'g1').name, '池');
    assert.equal(accountGroupById(config(), 'nope'), null);
    assert.equal(sessionFollowingGroupId({accountGroupId: 'g1'}, config()), 'g1');
    assert.equal(sessionFollowingGroupId({accountGroupId: 'gone'}, config()), '');
    assert.equal(sessionFollowingGroupId({}, config()), '');
    assert.equal(sessionFollowingGroupId(null, config()), '');
});

test('accountGroupRotates：缺省轮换；rotation=false 是纯分类组', () => {
    assert.equal(accountGroupRotates(config(), 'g1'), true, '旧配置没有 rotation 字段 → 默认轮换');
    const cfg = config();
    cfg.profileGroups = [{id: 'g1', name: '池', rotation: false}];
    assert.equal(accountGroupRotates(cfg, 'g1'), false);
});

test('非轮换组：selectMember 固定第一个可用成员，失效也不换（分类组不自动切）', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    cfg.profileGroups = [{id: 'g1', name: '池', rotation: false}];
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-a');
    rotation.markInvalid('g1', 'p-a', 'auth');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-b', 'A 失效后仍取「第一个可用」');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-b', '不会再自己绕回去');
});

test('sticky：游标成员可用就不切；游标失效后按顺序换下一个并粘住', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-a', '初始取第一个成员');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-a', '再次选择仍粘住 A');

    rotation.markInvalid('g1', 'p-a', 'auth');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-b', 'A 失效后切到 B');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-b', '切过去后粘住 B（不主动切回）');
});

test('switchFrom：环绕顺序找下一个可用者；重复标记幂等', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    assert.equal(rotation.switchFrom(cfg, 'g1', 'p-a').id, 'p-b');
    // A 重新「可用」（模拟重启前的另一条路径不适用——这里直接验证幂等标记）
    assert.equal(rotation.markInvalid('g1', 'p-a', 'auth'), false, '重复标记返回 false');
    // B 也失效：全失效
    assert.equal(rotation.switchFrom(cfg, 'g1', 'p-b'), null, '全部失效应明确返回 null（上层报错，不静默回落）');
});

test('429 连击：未达阈值不切换，达阈值切换，成功清零', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    assert.equal(RATE_LIMIT_STRIKES, 2);
    assert.equal(rotation.noteRateLimited('g1', 'p-a'), false, '第一次 429 不切（Go 已退避重试过）');
    assert.equal(rotation.noteRateLimited('g1', 'p-a'), true, '连续第二次应触发切换');
    assert.equal(rotation.noteSuccess('g1', 'p-a'), undefined);
    assert.equal(rotation.noteRateLimited('g1', 'p-a'), false, '成功后连击清零，重新计');
});

test('snapshot：读口给出当前游标与失效名单（UI 红点数据源）', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    rotation.selectMember(cfg, 'g1');
    rotation.markInvalid('g1', 'p-b', 'rate');
    const snap = rotation.snapshot('g1');
    assert.equal(snap.currentId, 'p-a');
    assert.deepEqual(snap.invalid, [{id: 'p-b', reason: 'rate'}]);
});

test('selectMember：组内全失效返回 null；空组（无失效成员）返回唯一成员', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    rotation.markInvalid('g1', 'p-a', 'rate');
    rotation.markInvalid('g1', 'p-b', 'rate');
    assert.equal(rotation.selectMember(cfg, 'g1'), null);
    // 解散后成员退回普通账号：组空了同样返回 null
    const empty = {profiles: [{id: 'p-a', groupId: 'g2'}], profileGroups: [{id: 'g2', name: '空组'}]};
    assert.equal(rotation.selectMember(empty, 'g2').id, 'p-a', '空组（无失效成员）返回唯一成员');
});

// ===== 组内当前成员（内部选中）与外部选中解耦 =====

test('groupCurrentMemberId：组内当前成员优先，失效回第一个，空组为空串', () => {
    const cfg = config();
    assert.equal(groupCurrentMemberId(cfg, 'g1'), 'p-a', '没有 currentMemberId → 第一个成员');
    cfg.profileGroups[0].currentMemberId = 'p-b';
    assert.equal(groupCurrentMemberId(cfg, 'g1'), 'p-b', '组内当前成员优先于创建顺序');
    cfg.profileGroups[0].currentMemberId = 'gone';
    assert.equal(groupCurrentMemberId(cfg, 'g1'), 'p-a', '失效成员回第一个');
    assert.equal(groupCurrentMemberId(cfg, ''), '');
    const empty = {profiles: [], profileGroups: [{id: 'gx', name: '空组'}]};
    assert.equal(groupCurrentMemberId(empty, 'gx'), '');
});

test('groupCurrentMember / setGroupCurrentMemberId：成员对象与写入校验', () => {
    const cfg = config();
    assert.equal(groupCurrentMember(cfg, 'g1').id, 'p-a');
    assert.equal(setGroupCurrentMemberId(cfg, 'g1', 'p-b'), true);
    assert.equal(cfg.profileGroups[0].currentMemberId, 'p-b');
    assert.equal(setGroupCurrentMemberId(cfg, 'g1', 'p-c'), false, '组外账号不能设为组内当前成员');
    assert.equal(setGroupCurrentMemberId(cfg, 'nope', 'p-a'), false, '不存在的组返回 false');
    assert.equal(groupCurrentMember({profiles: [], profileGroups: [{id: 'gx', name: '空组'}]}, 'gx'), null);
});

test('selectMember 尊重组内当前成员：currentMemberId 指向的成员可用就用它，并回写组元数据', () => {
    const rotation = createAccountRotation();
    const cfg = config();
    cfg.profileGroups[0].currentMemberId = 'p-b';
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-b', '组内选中态优先于创建顺序');
    // 失效后自动切到下一个可用成员，并把组内当前成员同步过去
    rotation.markInvalid('g1', 'p-b', 'auth');
    assert.equal(rotation.selectMember(cfg, 'g1').id, 'p-a');
    assert.equal(cfg.profileGroups[0].currentMemberId, 'p-a', '自动切换要落到组内当前成员');
});
