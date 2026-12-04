// ai-session-new-data.test.mjs —— 新会话数据形状的行为（B40）。
//
// 这四条规则原先只能靠源码切片断言：临时会话必须只读且不绑工作区、无工作区会话要持久、
// 多工作区下刻意不猜根、桌面控制默认值要被只读会话挡掉。搬进
// session/ai-session-new-data.ts 后可以真跑。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionNewData} from '../../../src/ai/session/ai-session-new-data.ts';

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
        workspace: () => state.workspace,
        multiWorkspace: () => state.multi,
        desktopInstalled: () => state.installed,
    };
    return {data: createAISessionNewData(deps), state};
}

test('普通会话：取默认档、绑窗口工作区、不带临时/无工作区标记', () => {
    const {data} = makeEnv();
    const session = data.build('需求 A');
    assert.equal(session.scope, 'edit');
    assert.equal(session.workspace, '/repo/a');
    assert.equal(session.temp, false);
    assert.equal(session.noWorkspace, false);
    assert.equal(session.title, '需求 A');
    assert.equal(session._unsaved, true, '新会话必须带「未落盘」标记，meta 对账靠它区分新建与别处删除');
    assert.ok(session.id.startsWith('session-'));
    assert.ok(session.opencodeSessionId, 'OpenCode 会话标识必须一开始就有');
});

test('临时会话：只读 + 不绑工作区 + temp 标记 + 桌面控制默认关', () => {
    // 即便配置开着桌面控制、server 也装了，只读会话也必须从关开始
    const {data, state} = makeEnv();
    state.config = {...state.config, defaultDesktopControl: true};
    state.installed = 3;
    const session = data.build('x', {transient: true});
    assert.equal(session.scope, 'read');
    assert.equal(session.workspace, '');
    assert.equal(session.temp, true);
    assert.equal(session.desktopEnabled, false);
});

test('临时会话：忽略 scopeOverride（只读是硬规则，不是默认值）', () => {
    const {data} = makeEnv();
    const session = data.build('x', {transient: true, scope: 'full'});
    assert.equal(session.scope, 'read');
});

test('无工作区会话：只读 + 空 workspace + noWorkspace 标记（可持久，不设 temp）', () => {
    const {data} = makeEnv();
    const session = data.build('', {noWorkspace: true});
    assert.equal(session.scope, 'read');
    assert.equal(session.workspace, '');
    assert.equal(session.noWorkspace, true);
    assert.equal(session.temp, false, '无工作区会话要持久保留，不能带临时标记');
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
