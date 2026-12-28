// ai-session-new-data.test.ts —— 新会话数据形状的行为（B40）。
//
// 这几条规则原先只能靠源码切片断言：会话沙盒必须只读且不绑工作区、无工作区会话要持久、
// 多工作区下刻意不猜根、桌面控制默认值要被只读会话挡掉。搬进
// session/ai-session-new-data.ts 后可以真跑。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionNewData} from '../../../src/ai/session/ai-session-new-data.ts';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';

function makeEnv(overrides = {}) {
    const state = {
        config: {
            defaultScope: 'edit',
            defaultDesktopControl: false,
            activeProfileId: 'p1',
            activeModelId: 'm1',
            profiles: [{id: 'p1', models: [{id: 'm1'}, {id: 'm2'}]}],
        },
        ref: null,
        refThrows: false,
        bound: true,
        workspace: '/repo/a',
        multi: false,
        installed: 0,
    };
    Object.assign(state, overrides);
    const deps = {
        config: () => state.config,
        sessionModelRef: () => {
            if (state.refThrows) throw new Error('no session');
            return state.ref;
        },
        activeSessionBound: () => state.bound,
        workspace: () => state.workspace,
        multiWorkspace: () => state.multi,
        desktopInstalled: () => state.installed,
    };
    return {data: createAISessionNewData(deps), state};
}

test('普通会话：取默认档、绑窗口工作区、不带无工作区标记、不再产出 temp 字段', () => {
    const {data} = makeEnv();
    const session = data.build('需求 A');
    assert.equal(session.scope, 'edit');
    assert.equal(session.workspace, '/repo/a');
    assert.equal('temp' in session, false, '临时会话已移除：不再产出 temp 字段');
    assert.equal(session.noWorkspace, false);
    assert.equal(session.title, '需求 A');
    assert.equal(session._unsaved, true, '新会话必须带「未落盘」标记，meta 对账靠它区分新建与别处删除');
    assert.ok(session.id.startsWith('session-'));
    assert.ok(session.opencodeSessionId, 'OpenCode 会话标识必须一开始就有');
});

test('无工作区会话：只读 + 空 workspace + noWorkspace 标记 + 桌面控制默认关', () => {
    // 即便配置开着桌面控制、server 也装了，只读会话也必须从关开始
    const {data, state} = makeEnv();
    state.config = {...state.config, defaultDesktopControl: true};
    state.installed = 3;
    const session = data.build('', {noWorkspace: true});
    assert.equal(session.scope, 'read');
    assert.equal(session.workspace, '');
    assert.equal(session.noWorkspace, true);
    assert.equal(session.desktopEnabled, false);
    assert.equal('temp' in session, false, '无工作区会话不再带 temp 字段');
});

test('无工作区会话：忽略 scopeOverride（只读是硬规则，不是默认值）', () => {
    const {data} = makeEnv();
    const session = data.build('', {noWorkspace: true, scope: 'full'});
    assert.equal(session.scope, 'read');
});

test('无工作区会话：默认标题回落「新会话」', () => {
    const {data} = makeEnv();
    const session = data.build('', {noWorkspace: true});
    assert.equal(session.title, '新会话', '标题留空要回落，否则首条消息与 AI 标题都起不来');
});

test('多工作区：普通会话也不猜根（workspace 留空，由调用方补 viewRoot）', () => {
    const {data} = makeEnv();
    const multi = makeEnv({multi: true});
    assert.equal(multi.data.build('x').workspace, '');
    // 单工作区下仍按窗口工作区兜底
    assert.equal(data.build('x').workspace, '/repo/a');
});

test('scopeOverride：合法档位落值，非法档位回默认', () => {
    const {data} = makeEnv();
    assert.equal(data.build('x', {scope: 'auto'}).scope, 'auto');
    assert.equal(data.build('x', {scope: 'root'}).scope, 'edit', '非法档位不许直接落进会话');
    assert.equal(data.build('x', {scope: 'full'}).scope, 'full');
});

test('模型继承：当前会话有 ref 时用 ref', () => {
    const {data, state} = makeEnv();
    state.ref = {profile: {id: 'p2'}, entry: {id: 'm9'}};
    state.config.profiles.push({id: 'p2', models: [{id: 'm9'}]});
    const session = data.build('x');
    assert.equal(session.profileId, 'p2');
    assert.equal(session.modelId, 'm9');
});

test('模型继承：活动会话已不在列表（删除后的兜底新建）时不继承兜底 ref，回落窗口默认', () => {
    // 回归：删除当前会话后 makeWithRoot() 兜底新建时 activeId 指向已删条目，
    // sessionModelRef() 退化成「列表第一条」旧会话（字母序），曾把 Qwen3.8-27B 传染给新会话。
    const {data, state} = makeEnv();
    state.ref = {profile: {id: 'p2'}, entry: {id: 'm9'}};
    state.config.profiles.push({id: 'p2', models: [{id: 'm9'}]});
    state.bound = false;
    const session = data.build('x');
    assert.equal(session.profileId, 'p1', '未命中活动会话时必须回落窗口默认账号');
    assert.equal(session.modelId, 'm1', '未命中活动会话时必须回落窗口默认条目');
    const target = data.inheritModelTarget();
    assert.equal(target.profile.id, 'p1', 'inheritModelTarget（复用空会话 repin）同口径');
    assert.equal(target.entry.id, 'm1');
});

test('模型继承：取不到当前会话模型时回落窗口默认（不抛）', () => {
    const {data, state} = makeEnv();
    state.refThrows = true;
    const session = data.build('x');
    assert.equal(session.profileId, 'p1');
    assert.equal(session.modelId, 'm1');
});

test('模型覆盖：调用方给了 account/entry 就用它（缺一半也不回落到另一半）', () => {
    const {data} = makeEnv();
    const withBoth = data.build('x', {model: {account: {id: 'p3'}, entry: {id: 'm4'}}});
    assert.equal(withBoth.profileId, 'p3');
    assert.equal(withBoth.modelId, 'm4');
    const accountOnly = data.build('x', {model: {account: {id: 'p3'}}});
    assert.equal(accountOnly.profileId, 'p3');
    assert.equal(accountOnly.modelId, '', '只给账号时条目留空，不回落到窗口默认条目');
});

test('桌面控制默认值：配置关闭或未安装都为 false，两者齐了才 true', () => {
    const off = makeEnv();
    assert.equal(off.data.build('x').desktopEnabled, false);

    const noServer = makeEnv();
    noServer.state.config = {...noServer.state.config, defaultDesktopControl: true};
    assert.equal(noServer.data.build('x').desktopEnabled, false);

    const both = makeEnv();
    both.state.config = {...both.state.config, defaultDesktopControl: true};
    both.state.installed = 1;
    assert.equal(both.data.build('x').desktopEnabled, true);
});

test('桌面控制默认值：会话级默认关（应用级开关默认开，但新会话仍需用户显式开启或申请）', () => {
    assert.equal(normalizeAIConfig({}).defaultDesktopControl, false, '未存过设置时会话级默认关');
    assert.equal(normalizeAIConfig({defaultDesktopControl: true}).defaultDesktopControl, true, '显式开启必须保留');
});

test('分组归一：trim 后落值，纯空白归未分组', () => {
    const {data} = makeEnv();
    assert.equal(data.build('x', {group: '重构'}).group, '重构');
    assert.equal(data.build('x', {group: '  重构  '}).group, '重构', '两端空白要 trim');
    assert.equal(data.build('x', {group: '   '}).group, '', '纯空白 = 移出分组');
    assert.equal(data.build('x').group, '', '不传分组时未分组');
});

test('inheritModelTarget：账号存在则给条目对象，找不到账号时条目为 null', () => {
    const {data, state} = makeEnv();
    const target = data.inheritModelTarget();
    assert.equal(target.profile.id, 'p1');
    assert.ok(target.entry);
    state.config = {...state.config, activeProfileId: 'gone'};
    assert.equal(data.inheritModelTarget().profile, null);
    assert.equal(data.inheritModelTarget().entry, null);
});
